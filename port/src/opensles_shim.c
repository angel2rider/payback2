/* opensles_shim.c — minimal OpenSL ES 1.0 object model for the port.
 *
 * The engine only imports slCreateEngine; everything else goes through
 * vtables of objects we hand back.  Layouts below follow the Khronos
 * OpenSLES.h 1.0 structs, which the engine's call sites confirm:
 *   SLObjectItf_  Realize(0) Resume(8) GetState(0x10) GetInterface(0x18)
 *                 RegisterCallback(0x20) AbortAsyncOperation(0x28)
 *                 Destroy(0x30) SetPriority(0x38) GetPriority(0x40)
 *                 SetLossOfControlInterfaces(0x48)
 *   SLEngineItf_  CreateAudioPlayer(0x10) CreateOutputMix(0x38)
 *   SLPlayItf_    SetPlayState(0)
 *   SLAndroidSimpleBufferQueueItf_ Enqueue(0) Clear(8) GetState(0x10)
 *                 RegisterCallback(0x18)
 * (observed at img+0xeb544..0xeb774: engine creates OutputMix + a PCM
 *  AndroidSimpleBufferQueue player, registers a feeder callback, sets
 *  PLAYING and enqueues 4096 bytes.)
 *
 * v1 is SILENT: Enqueue accepts and counts buffers but no callback ever
 * fires, so the engine's feeder simply idles.  The whole game runs; audio
 * output is future work (CoreAudio sink behind the same object model).
 *
 * Interface-ID data symbols (SL_IID_ENGINE...) are PLT-style externals:
 * guest code does ldr x9,[got]; ldr x1,[x9] — so the GOT slot must hold
 * the ADDRESS of a pointer variable whose value is the UUID pointer.
 * We register &sl_iid_*_var as data; pb_relocate wires the slots, and
 * pb_opensl_fixup_slots() force-writes them post-wiring as a safety net.
 */
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <time.h>
#include <AudioToolbox/AudioToolbox.h>

#include "pb.h"

typedef uint32_t SLuint32;
typedef int32_t  SLint32;

#define SL_RESULT_SUCCESS              0x00000000u
#define SL_RESULT_PARAMETER_INVALID    0x00000002u
#define SL_RESULT_MEMORY_FAILURE       0x00000004u
#define SL_RESULT_FEATURE_UNSUPPORTED  0x0000000Cu
#define SL_OBJECT_STATE_UNREALIZED     0x00000001u
#define SL_OBJECT_STATE_REALIZED       0x00000002u
#define SL_PLAYSTATE_STOPPED           0x00000001u
#define SL_PLAYSTATE_PAUSED            0x00000002u
#define SL_PLAYSTATE_PLAYING           0x00000003u
#define SL_TIME_UNKNOWN                0xFFFFFFFFu

/* ------------------------------------------------ interface ID data vars */
/* UUID contents are ours alone (nothing compares them but this file); what
 * matters is that each SL_IID_* externally-visible variable holds a unique
 * non-NULL pointer, exactly like the real libOpenSLES. */
static const uint32_t sl_uuid_engine[4] = { 0x454e4731u, 0x00010001u, 0x9e3779b9u, 0x00000001u };
static const uint32_t sl_uuid_play[4]   = { 0x504c4159u, 0x00010001u, 0x9e3779b9u, 0x00000002u };
static const uint32_t sl_uuid_bq[4]     = { 0x42465131u, 0x00010001u, 0x9e3779b9u, 0x00000003u };

static const void *sl_iid_engine_var = sl_uuid_engine;
static const void *sl_iid_play_var   = sl_uuid_play;
static const void *sl_iid_bq_var     = sl_uuid_bq;

static int iid_is(const void *iid, const void *var_addr, const void *uuid)
{
    return iid == uuid || iid == var_addr;
}

/* --------------------------------------------------------- object model */
enum { K_ENGINE = 1, K_MIX = 2, K_PLAYER = 3 };
enum { MODE_OFF = 0, MODE_DEVICE = 1, MODE_TIMER = 2, MODE_PENDING = 3 };

typedef struct {
    const void *vtbl;
    SLuint32    state;
    SLuint32    kind;
} sl_obj;

typedef struct {
    sl_obj      base;                 /* MUST be first */
    const void *play_cell;
    const void *bq_cell;
    SLuint32    play_state;
    SLuint32    bq_count, bq_index;
    void       *play_cb, *play_ctx;
    void       *bq_cb, *bq_ctx;

    /* ---- CoreAudio output ------------------------------------------------
     * The engine hands us 4096-byte PCM blocks and expects the completion
     * callback to ask it for the next one, exactly as libOpenSLES does on
     * Android.  We therefore run a real AudioQueue and fire the guest feeder
     * from the queue's own thread (guest code is native here, through
     * pb_call, so this mirrors Android rather than simulating it).
     */
    int          fmt_channels, fmt_bits, fmt_rate;
    int          audio_ok;            /* queue running / PCM flowing */
    int          audio_tried;
    AudioQueueRef        aq;
    pthread_mutex_t      lock;
    AudioQueueBufferRef  free_bufs[8];
    int                  n_free;
    unsigned             buf_bytes;   /* bytes per AudioQueue buffer */
    unsigned long        cb_fired, buf_dropped, bytes_played;
    double               t_first, t_last;   /* first/last guest Enqueue */
    FILE                *wav;
    unsigned long        wav_bytes;
    unsigned             wav_rate;
    int                  wav_channels, wav_bits;
    /* Sink mode. 1 = CoreAudio device (real output). 2 = timer sink: no working
     * output device was available, so a thread we own paces the engine's feeder
     * at the true buffer duration and the PCM is still captured. Keeps the
     * audio proof runnable on a host whose device is wedged or absent, while
     * never pretending to play sound. */
    int                  audio_mode;
    volatile int         pump_stop;
    pthread_t            pump_tid;
    int                  pump_running;
} sl_player;

static void wav_close(sl_player *p);   /* defined with the CoreAudio sink */

static sl_obj g_engine;
static const void *engine_cell;       /* == engine_vtbl */

static int sl_trace_on(void)
{
    static int on = -1;
    if (on < 0) on = getenv("PB_TRACE_SL") ? 1 : 0;
    return on;
}
static unsigned sl_trace_left = 500;
#define TRACE_SL(...) do { \
        if (sl_trace_left && sl_trace_on()) { sl_trace_left--; pb_log(__VA_ARGS__); } \
    } while (0)

/* --------------------------------------------------- SLObjectItf methods */
static SLuint32 obj_Realize(void *self, SLuint32 async)
{
    (void)async;
    sl_obj *o = self;
    if (o) o->state = SL_OBJECT_STATE_REALIZED;
    TRACE_SL("[sl] Realize(kind=%u)\n", o ? o->kind : 0);
    return SL_RESULT_SUCCESS;
}

static SLuint32 obj_Resume(void *self, SLuint32 async)
{ (void)self; (void)async; return SL_RESULT_SUCCESS; }

static SLuint32 obj_GetState(void *self, SLuint32 *pState)
{
    if (pState) *pState = self ? ((sl_obj *)self)->state : SL_OBJECT_STATE_UNREALIZED;
    return SL_RESULT_SUCCESS;
}

static SLuint32 obj_GetInterface(void *self, const void *iid, void **out)
{
    sl_obj *o = self;
    if (!out) return SL_RESULT_PARAMETER_INVALID;
    if (o && o->kind == K_ENGINE && iid_is(iid, &sl_iid_engine_var, sl_uuid_engine)) {
        *out = (void *)&engine_cell;
        TRACE_SL("[sl] GetInterface(engine, ENGINE)\n");
        return SL_RESULT_SUCCESS;
    }
    if (o && o->kind == K_PLAYER) {
        sl_player *p = self;
        if (iid_is(iid, &sl_iid_play_var, sl_uuid_play)) {
            *out = (void *)&p->play_cell;
            TRACE_SL("[sl] GetInterface(player, PLAY)\n");
            return SL_RESULT_SUCCESS;
        }
        if (iid_is(iid, &sl_iid_bq_var, sl_uuid_bq)) {
            *out = (void *)&p->bq_cell;
            TRACE_SL("[sl] GetInterface(player, ANDROIDSIMPLEBUFFERQUEUE)\n");
            return SL_RESULT_SUCCESS;
        }
    }
    TRACE_SL("[sl] GetInterface(kind=%u iid=%p) -> unsupported\n", o ? o->kind : 0, iid);
    return SL_RESULT_FEATURE_UNSUPPORTED;
}

static SLuint32 obj_RegisterCallback(void *self, void *cb, void *ctx)
{ (void)self; (void)cb; (void)ctx; return SL_RESULT_SUCCESS; }

static void obj_AbortAsyncOperation(void *self) { (void)self; }

static SLuint32 obj_Destroy(void *self)
{
    sl_obj *o = self;
    if (o) o->state = 0;     /* leak: simpler than free() across guest threads */
    TRACE_SL("[sl] Destroy(kind=%u)\n", o ? o->kind : 0);
    return SL_RESULT_SUCCESS;
}

static SLuint32 obj_SetPriority(void *self, SLint32 prio, SLuint32 preempt)
{ (void)self; (void)prio; (void)preempt; return SL_RESULT_SUCCESS; }

static SLuint32 obj_GetPriority(void *self, SLint32 *prio, SLuint32 *preempt)
{
    (void)self;
    if (prio) *prio = 0;
    if (preempt) *preempt = 0;
    return SL_RESULT_SUCCESS;
}

static SLuint32 obj_SetLossOfControlInterfaces(void *self, int16_t n, void *ids, SLuint32 en)
{ (void)self; (void)n; (void)ids; (void)en; return SL_RESULT_SUCCESS; }

static const uintptr_t object_vtbl[10] = {
    (uintptr_t)obj_Realize,
    (uintptr_t)obj_Resume,
    (uintptr_t)obj_GetState,
    (uintptr_t)obj_GetInterface,
    (uintptr_t)obj_RegisterCallback,
    (uintptr_t)obj_AbortAsyncOperation,
    (uintptr_t)obj_Destroy,
    (uintptr_t)obj_SetPriority,
    (uintptr_t)obj_GetPriority,
    (uintptr_t)obj_SetLossOfControlInterfaces,
};

static const uintptr_t play_vtbl[14];   /* defined below (used by CreateAudioPlayer) */
static const uintptr_t bq_vtbl[4];

/* ---------------------------------------------------- SLEngineItf methods */
static SLuint32 eng_unsupported(void *self, void **out)
{
    (void)self;
    if (out) *out = NULL;
    return SL_RESULT_FEATURE_UNSUPPORTED;
}

static SLuint32 eng_CreateOutputMix(void *self, void **pMix, SLuint32 n,
                                    const void *iids, const void *req)
{
    (void)self; (void)n; (void)iids; (void)req;
    if (!pMix) return SL_RESULT_PARAMETER_INVALID;
    sl_obj *m = calloc(1, sizeof *m);
    if (!m) return SL_RESULT_MEMORY_FAILURE;
    m->vtbl = object_vtbl;
    m->state = SL_OBJECT_STATE_UNREALIZED;
    m->kind = K_MIX;
    *pMix = m;
    TRACE_SL("[sl] CreateOutputMix -> %p\n", (void *)m);
    return SL_RESULT_SUCCESS;
}

/* SLDataSource { void *pLocator; void *pFormat; } — both point at guest
 * memory, which is ordinary host memory in this port, so they can be read
 * directly. The format lets the device run at the engine's own rate instead
 * of us guessing one. */
static void player_parse_format(sl_player *p, void *src)
{
    if (!src) return;
    void **ds = (void **)src;
    void *fmt = ds[1];
    if (!fmt) return;
    const SLuint32 *f = (const SLuint32 *)fmt;
    if (f[0] != 2u) return;                        /* SL_ANDROID_DATAFORMAT_PCM */
    SLuint32 ch = f[1], microHz = f[2], bits = f[3];
    if (ch < 1 || ch > 8) return;
    p->fmt_channels = (int)ch;
    p->fmt_bits = bits >= 8 && bits <= 32 ? (int)bits : 16;
    p->fmt_rate = microHz >= 8000000u && microHz <= 192000000u ? (int)(microHz / 1000u) : 44100;
    TRACE_SL("[sl] player format: %d ch, %d bit, %d Hz\n",
             p->fmt_channels, p->fmt_bits, p->fmt_rate);
}

static void player_wav_atexit(void);

static void *g_wav_player;   /* single player for the process lifetime */
static void *g_audio_player; /* same object, for orderly sink shutdown */

static double sl_now_s(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec * 1e-9;
}

static void player_wav_atexit(void)
{
    if (!g_wav_player) return;
    sl_player *p = (sl_player *)g_wav_player;
    wav_close(p);
    /* Contract line asserted by port/tests/verify_native_audio.sh: the guest
     * feeder must have been re-entered once per device completion, at the
     * buffer cadence (4096 B @ 44100/16/2 = 23.22 ms -> ~43/s). */
    double span = p->t_last - p->t_first;
    const char *mode = p->audio_mode == MODE_DEVICE ? "device" :
                       p->audio_mode == MODE_TIMER  ? "timer"  : "none";
    pb_log("[sl] audio: enqueues=%lu callbacks=%lu dropped=%lu bytes=%lu "
           "device=%s span=%.3fs rate=%.2f/s\n",
           (unsigned long)p->bq_count, p->cb_fired, p->buf_dropped,
           p->bytes_played, mode, span, span > 0.05 ? (double)p->cb_fired / span : 0.0);
}

static SLuint32 eng_CreateAudioPlayer(void *self, void **pPlayer, void *src,
                                      void *snk, SLuint32 n, const void *iids,
                                      const void *req)
{
    (void)self; (void)snk; (void)n; (void)iids; (void)req;
    if (!pPlayer) return SL_RESULT_PARAMETER_INVALID;
    sl_player *p = calloc(1, sizeof *p);
    if (!p) return SL_RESULT_MEMORY_FAILURE;
    p->base.vtbl = object_vtbl;
    p->base.state = SL_OBJECT_STATE_UNREALIZED;
    p->base.kind = K_PLAYER;
    p->play_cell = play_vtbl;
    p->bq_cell = bq_vtbl;
    p->play_state = SL_PLAYSTATE_STOPPED;
    pthread_mutex_init(&p->lock, NULL);
    player_parse_format(p, src);
    if (!g_wav_player) { g_wav_player = p; g_audio_player = p; atexit(player_wav_atexit); }
    *pPlayer = &p->base;
    TRACE_SL("[sl] CreateAudioPlayer -> %p\n", (void *)&p->base);
    return SL_RESULT_SUCCESS;
}

static SLuint32 eng_QueryNumSupportedInterfaces(void *self, SLuint32 *n)
{
    (void)self;
    if (n) *n = 3;
    return SL_RESULT_SUCCESS;
}

static SLuint32 eng_QuerySupportedInterfaces(void *self, SLuint32 idx, void **iid)
{
    static const void *ids[3];
    ids[0] = sl_uuid_engine;
    ids[1] = sl_uuid_play;
    ids[2] = sl_uuid_bq;
    (void)self;
    if (iid && idx < 3) { *iid = (void *)ids[idx]; return SL_RESULT_SUCCESS; }
    return SL_RESULT_PARAMETER_INVALID;
}

static const uintptr_t engine_vtbl[13] = {
    (uintptr_t)eng_unsupported, /* CreateLEDDevice        */
    (uintptr_t)eng_unsupported, /* CreateVibraDevice      */
    (uintptr_t)eng_CreateAudioPlayer,
    (uintptr_t)eng_unsupported, /* CreateAudioRecorder    */
    (uintptr_t)eng_unsupported, /* CreateMidiPlayer       */
    (uintptr_t)eng_unsupported, /* CreateListener         */
    (uintptr_t)eng_unsupported, /* Create3DGroup          */
    (uintptr_t)eng_CreateOutputMix,
    (uintptr_t)eng_unsupported, /* CreateMetadataExtractor*/
    (uintptr_t)eng_unsupported, /* CreateExtensionObject  */
    (uintptr_t)eng_QueryNumSupportedInterfaces,
    (uintptr_t)eng_QuerySupportedInterfaces,
    (uintptr_t)eng_unsupported, /* QueryNumSupportedExtensions (1.1) */
};

/* ------------------------------------------------------ SLPlayItf methods */
#define PLAYER_OF_PLAY(cell) ((sl_player *)((char *)(cell) - offsetof(sl_player, play_cell)))
#define PLAYER_OF_BQ(cell)   ((sl_player *)((char *)(cell) - offsetof(sl_player, bq_cell)))

/* ------------------------------------------------------- CoreAudio output */
/* PB_SL_WAV=/path.wav captures exactly the PCM handed to the device, which is
 * how the native audio gate proves real (non-silent) output without a speaker.
 * PB_AUDIO=0 keeps the old silent-object behaviour (no device is opened). */
static int sl_audio_disabled(void)
{
    const char *v = getenv("PB_AUDIO");
    return v && *v == '0';
}

static void wav_put32(unsigned char *p, unsigned v)
{
    p[0] = (unsigned char)v; p[1] = (unsigned char)(v >> 8);
    p[2] = (unsigned char)(v >> 16); p[3] = (unsigned char)(v >> 24);
}

static void wav_open(sl_player *p, int channels, int bits, int rate)
{
    const char *path = getenv("PB_SL_WAV");
    if (!path || !*path || p->wav) return;
    p->wav = fopen(path, "wb");
    if (!p->wav) { pb_log("[sl] audio: cannot open %s\n", path); return; }
    unsigned char h[44];
    memset(h, 0, sizeof h);
    memcpy(h + 0, "RIFF", 4);
    memcpy(h + 8, "WAVEfmt ", 8);
    wav_put32(h + 16, 16);                    /* fmt chunk size          */
    h[20] = 1; h[21] = 0;                     /* PCM                     */
    h[22] = (unsigned char)channels;
    h[23] = 0;
    wav_put32(h + 24, (unsigned)rate);
    wav_put32(h + 28, (unsigned)(rate * channels * bits / 8));
    h[32] = (unsigned char)(channels * bits / 8);
    h[33] = 0;
    h[34] = (unsigned char)bits;
    h[35] = 0;
    memcpy(h + 36, "data", 4);
    fwrite(h, 1, sizeof h, p->wav);
    p->wav_bytes = 0;
    p->wav_rate = (unsigned)rate;
    p->wav_channels = channels;
    p->wav_bits = bits;
    pb_log("[sl] audio: capturing to %s (%d ch, %d bit, %d Hz)\n",
           path, channels, bits, rate);
}

static void wav_write(sl_player *p, const void *data, unsigned bytes)
{
    if (!p->wav) return;
    if (fwrite(data, 1, bytes, p->wav) == bytes) p->wav_bytes += bytes;
}

static void wav_close(sl_player *p)
{
    if (!p->wav) return;
    unsigned char b[4];
    long end = ftell(p->wav);
    if (end > 44) {
        unsigned data = (unsigned)(end - 44);
        wav_put32(b, 36u + data);
        fseek(p->wav, 4, SEEK_SET); fwrite(b, 1, 4, p->wav);
        wav_put32(b, data);
        fseek(p->wav, 40, SEEK_SET); fwrite(b, 1, 4, p->wav);
    }
    fclose(p->wav);
    p->wav = NULL;
}

/* The queue asks for the next block here. This is the OpenSL contract: the
 * completion callback is what makes the engine produce audio at all. */
static void aq_output_cb(void *user, AudioQueueRef q, AudioQueueBufferRef b)
{
    sl_player *p = (sl_player *)user;
    p->cb_fired++;
    pthread_mutex_lock(&p->lock);
    if (p->n_free < (int)(sizeof p->free_bufs / sizeof p->free_bufs[0]))
        p->free_bufs[p->n_free++] = b;
    void *cb = p->bq_cb, *cell = p->bq_cell, *ctx = p->bq_ctx;
    pthread_mutex_unlock(&p->lock);

    if (cb && p->audio_mode == MODE_DEVICE)
        pb_call(cb, (uint64_t)(uintptr_t)cell, (uint64_t)(uintptr_t)ctx, 0, 0);

    /* If the feeder did not take the buffer back (no callback registered, or
     * it declined), keep the queue alive with silence rather than dying. */
    pthread_mutex_lock(&p->lock);
    int consumed = 1;
    for (int i = 0; i < p->n_free; i++)
        if (p->free_bufs[i] == b) { consumed = 0; break; }
    if (!consumed) {
        for (int i = 0; i < p->n_free; i++)
            if (p->free_bufs[i] == b) {
                p->free_bufs[i] = p->free_bufs[--p->n_free];
                break;
            }
    }
    pthread_mutex_unlock(&p->lock);
    if (!consumed) {
        memset(b->mAudioData, 0, b->mAudioDataByteSize);
        AudioQueueEnqueueBuffer(q, b, 0, NULL);
    }
}

/* Timer sink: pace the engine's own feeder at the buffer duration without any
 * device. The engine cannot tell this from a real queue - it is asked for one
 * block per block-duration and its PCM is captured - so the feeder/format/copy
 * path stays verified on a host whose audio device is absent or wedged. */
static unsigned p_frames_per_block(sl_player *p)
{
    unsigned bpf = (unsigned)(p->fmt_channels > 0 ? p->fmt_channels : 2) *
                   (unsigned)(p->fmt_bits > 0 ? p->fmt_bits : 16) / 8;
    unsigned b = 4096;
    if (bpf && b % bpf) b += bpf - (b % bpf);
    return bpf ? b / bpf : 1024;
}

static void *timer_pump_thread(void *arg)
{
    sl_player *p = (sl_player *)arg;
    unsigned rate = (unsigned)(p->fmt_rate > 0 ? p->fmt_rate : 44100);
    double per_block_us = 1e6 * (double)p_frames_per_block(p) / (double)rate;
    /* Pace against absolute deadlines: a fixed sleep would add the guest
     * callback's own cost to every block and drift the feeder slow (measured
     * 36.9/s instead of 43.07/s).  Deadlines keep the long-run cadence exact,
     * and a stall is repaid at most one block later so we never burst. */
    double next_us = sl_now_s() * 1e6;
    while (!p->pump_stop) {
        void *cb = p->bq_cb;
        if (cb) pb_call(cb, (uint64_t)(uintptr_t)p->bq_cell,
                        (uint64_t)(uintptr_t)p->bq_ctx, 0, 0);
        p->cb_fired++;
        double now_us = sl_now_s() * 1e6;
        if (next_us < now_us - per_block_us) next_us = now_us;
        double wait_us = next_us + per_block_us - now_us;
        next_us += per_block_us;
        if (wait_us <= 0.0) continue;
        struct timespec ts;
        ts.tv_sec = (time_t)(wait_us / 1e6);
        ts.tv_nsec = (long)((wait_us - (double)ts.tv_sec * 1e6) * 1000.0);
        nanosleep(&ts, NULL);
    }
    return NULL;
}

#define DEVICE_SETUP_BUDGET_US 300000

/* Device setup runs on its own thread: a wedged or absent output device must
 * never stall the guest. The caller returns after a short budget, and if the
 * device has not come up by then the timer sink takes over the feeder so the
 * engine keeps producing audio either way. */
static void *device_setup_thread(void *arg)
{
    sl_player *p = (sl_player *)arg;

    AudioStreamBasicDescription f;
    memset(&f, 0, sizeof f);
    f.mSampleRate = p->fmt_rate > 0 ? p->fmt_rate : 44100.0;
    f.mFormatID = kAudioFormatLinearPCM;
    f.mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked;
    f.mChannelsPerFrame = (UInt32)p->fmt_channels;
    f.mBitsPerChannel = (UInt32)(p->fmt_bits > 0 ? p->fmt_bits : 16);
    f.mBytesPerFrame = f.mChannelsPerFrame * f.mBitsPerChannel / 8;
    f.mFramesPerPacket = 1;
    f.mBytesPerPacket = f.mBytesPerFrame;

    AudioQueueRef q = NULL;
    OSStatus st = AudioQueueNewOutput(&f, aq_output_cb, p, NULL, NULL, 0, &q);
    if (st != noErr || !q) {
        pb_log("[sl] audio: AudioQueueNewOutput failed (%d)\n", (int)st);
        if (p->audio_mode == MODE_PENDING) p->audio_mode = MODE_TIMER;
        return NULL;
    }
    unsigned buf_bytes = 4096;
    if (f.mBytesPerFrame && buf_bytes % f.mBytesPerFrame)
        buf_bytes += f.mBytesPerFrame - (buf_bytes % f.mBytesPerFrame);
    AudioQueueBufferRef bufs[4] = {0};
    int n = 0;
    for (int i = 0; i < 4; i++) {
        AudioQueueBufferRef b = NULL;
        if (AudioQueueAllocateBuffer(q, buf_bytes, &b) != noErr || !b) break;
        memset(b->mAudioData, 0, b->mAudioDataByteSize);
        b->mAudioDataByteSize = buf_bytes;
        bufs[n++] = b;
    }
    if (!n) {
        pb_log("[sl] audio: AudioQueueAllocateBuffer failed\n");
        AudioQueueDispose(q, 1);
        if (p->audio_mode == MODE_PENDING) p->audio_mode = MODE_TIMER;
        return NULL;
    }
    pthread_mutex_lock(&p->lock);
    p->aq = q;
    p->buf_bytes = buf_bytes;
    for (int i = 0; i < n; i++) p->free_bufs[p->n_free++] = bufs[i];
    pthread_mutex_unlock(&p->lock);

    AudioQueueBufferRef seed = NULL;
    pthread_mutex_lock(&p->lock);
    if (p->n_free > 0) seed = p->free_bufs[--p->n_free];
    pthread_mutex_unlock(&p->lock);
    if (seed) AudioQueueEnqueueBuffer(q, seed, 0, NULL);

    if (p->audio_mode == MODE_TIMER) {          /* the watchdog won the race */
        pthread_mutex_lock(&p->lock);
        p->aq = NULL;
        p->n_free = 0;
        pthread_mutex_unlock(&p->lock);
        AudioQueueDispose(q, 1);
        pb_log("[sl] audio: device came up after the budget — timer sink stays in charge\n");
        return NULL;
    }
    pthread_mutex_lock(&p->lock);
    p->audio_mode = MODE_DEVICE;
    pthread_mutex_unlock(&p->lock);

    st = AudioQueueStart(q, NULL);
    if (st != noErr) {
        pb_log("[sl] audio: AudioQueueStart failed (%d)\n", (int)st);
        pthread_mutex_lock(&p->lock);
        p->aq = NULL;
        p->n_free = 0;
        p->audio_mode = MODE_TIMER;
        pthread_mutex_unlock(&p->lock);
        AudioQueueDispose(q, 1);
        return NULL;
    }
    pb_log("[sl] audio: playing %d ch @ %d Hz (%d bit), %u-byte buffers (CoreAudio)\n",
           p->fmt_channels, p->fmt_rate > 0 ? p->fmt_rate : 44100,
           p->fmt_bits > 0 ? p->fmt_bits : 16, p->buf_bytes);
    return NULL;
}

static int audio_start(sl_player *p)
{
    if (p->audio_tried) return p->audio_ok;
    p->audio_tried = 1;
    if (sl_audio_disabled() || p->fmt_channels <= 0) return 0;

    p->buf_bytes = (unsigned)p_frames_per_block(p) *
                   (unsigned)p->fmt_channels * (unsigned)(p->fmt_bits > 0 ? p->fmt_bits : 16) / 8;
    wav_open(p, p->fmt_channels, p->fmt_bits > 0 ? p->fmt_bits : 16,
             p->fmt_rate > 0 ? p->fmt_rate : 44100);

    p->audio_mode = MODE_PENDING;
    pthread_t t;
    if (pthread_create(&t, NULL, device_setup_thread, p) != 0) {
        pb_log("[sl] audio: setup thread could not start — staying silent\n");
        p->audio_mode = MODE_OFF;
        return 0;
    }
    pthread_detach(t);

    /* Never block the guest on the device: give it a short budget, then drive
     * the feeder from our own paced thread. */
    for (int i = 0; i < DEVICE_SETUP_BUDGET_US / 10000 && p->audio_mode == MODE_PENDING; i++)
        usleep(10000);

    if (p->audio_mode == MODE_PENDING) {
        p->audio_mode = MODE_TIMER;
        p->pump_stop = 0;
        if (pthread_create(&p->pump_tid, NULL, timer_pump_thread, p) != 0) {
            p->audio_mode = MODE_OFF;
            pb_log("[sl] audio: timer sink thread could not start — staying silent\n");
            return 0;
        }
        p->pump_running = 1;
        pb_log("[sl] audio: no output device within %d ms — timer sink at %d ch @ %d Hz, "
               "%d frames/block\n", DEVICE_SETUP_BUDGET_US / 1000, p->fmt_channels,
               p->fmt_rate > 0 ? p->fmt_rate : 44100, (int)p_frames_per_block(p));
    }
    p->audio_ok = 1;
    return 1;
}


/* The frame loop has stopped: park the sink BEFORE the process tears down the
 * guest, so no thread is left inside guest code, and finish the WAV header. */
void pb_opensl_audio_shutdown(void)
{
    sl_player *p = g_audio_player;
    if (!p) return;
    p->pump_stop = 1;
    if (p->aq) {
        AudioQueueStop(p->aq, 1);
        AudioQueueDispose(p->aq, 1);
        p->aq = NULL;
    }
    if (p->wav) wav_close(p);
}

static SLuint32 play_SetPlayState(void *self, SLuint32 st)
{
    sl_player *p = PLAYER_OF_PLAY(self);
    p->play_state = st;
    TRACE_SL("[sl] SetPlayState(%u)\n", st);
    if (st == SL_PLAYSTATE_PLAYING) audio_start(p);
    else if (p->aq && st == SL_PLAYSTATE_PAUSED) AudioQueuePause(p->aq);
    else if (p->aq && st == SL_PLAYSTATE_STOPPED) AudioQueueStop(p->aq, 0);
    return SL_RESULT_SUCCESS;
}

static SLuint32 play_GetPlayState(void *self, SLuint32 *st)
{
    if (st) *st = PLAYER_OF_PLAY(self)->play_state;
    return SL_RESULT_SUCCESS;
}

static SLuint32 play_GetDuration(void *self, SLuint32 *d)
{
    (void)self;
    if (d) *d = SL_TIME_UNKNOWN;
    return SL_RESULT_SUCCESS;
}

static SLuint32 play_GetPosition(void *self, SLuint32 *p)
{
    (void)self;
    if (p) *p = 0;
    return SL_RESULT_SUCCESS;
}

static SLuint32 play_RegisterCallback(void *self, void *cb, void *ctx)
{
    sl_player *p = PLAYER_OF_PLAY(self);
    p->play_cb = cb;
    p->play_ctx = ctx;
    TRACE_SL("[sl] Play RegisterCallback cb=%p\n", cb);
    return SL_RESULT_SUCCESS;
}

static SLuint32 play_SetCallbackEventsMask(void *self, SLuint32 m)
{ (void)self; (void)m; return SL_RESULT_SUCCESS; }

static SLuint32 play_GetCallbackEventsMask(void *self, SLuint32 *m)
{ (void)self; if (m) *m = 0; return SL_RESULT_SUCCESS; }

static SLuint32 play_SetMarkerPosition(void *self, SLuint32 p)
{ (void)self; (void)p; return SL_RESULT_SUCCESS; }

static SLuint32 play_ClearMarkerPosition(void *self)
{ (void)self; return SL_RESULT_SUCCESS; }

static SLuint32 play_GetMarkerPosition(void *self, SLuint32 *p)
{ (void)self; if (p) *p = 0; return SL_RESULT_SUCCESS; }

static SLuint32 play_SetPositionUpdatePeriod(void *self, SLuint32 ms)
{ (void)self; (void)ms; return SL_RESULT_SUCCESS; }

static SLuint32 play_GetPositionUpdatePeriod(void *self, SLuint32 *ms)
{ (void)self; if (ms) *ms = 1000; return SL_RESULT_SUCCESS; }

static SLuint32 play_SetPosition(void *self, SLuint32 pos)
{ (void)self; (void)pos; return SL_RESULT_SUCCESS; }

static const uintptr_t play_vtbl[14] = {
    (uintptr_t)play_SetPlayState,
    (uintptr_t)play_GetPlayState,
    (uintptr_t)play_GetDuration,
    (uintptr_t)play_GetPosition,
    (uintptr_t)play_RegisterCallback,
    (uintptr_t)play_SetCallbackEventsMask,
    (uintptr_t)play_GetCallbackEventsMask,
    (uintptr_t)play_SetMarkerPosition,
    (uintptr_t)play_ClearMarkerPosition,
    (uintptr_t)play_GetMarkerPosition,
    (uintptr_t)play_SetPositionUpdatePeriod,
    (uintptr_t)play_GetPositionUpdatePeriod,
    (uintptr_t)play_SetPosition,
    (uintptr_t)play_SetPosition,      /* pad: 1.1 has one more slot */
};

/* ------------------------------------- SLAndroidSimpleBufferQueueItf methods */
static SLuint32 bq_Enqueue(void *self, const void *buf, SLuint32 size)
{
    sl_player *p = PLAYER_OF_BQ(self);
    p->bq_count++;
    p->t_last = sl_now_s();
    if (p->bq_count == 1) p->t_first = p->t_last;
    TRACE_SL("[sl] BQ Enqueue(%u bytes, queued=%u)\n", size, p->bq_count);
    if (!buf || !size) return SL_RESULT_SUCCESS;

    /* The engine reuses one buffer for every block, so the PCM must be copied
     * out now; it is never safe to read `buf` after this returns. */
    if (p->audio_mode == MODE_TIMER) {
        /* No device: account for and capture exactly what the engine produced,
         * so the feeder/PCM path stays measurable on any host. */
        p->bytes_played += size;
        wav_write(p, buf, size);
        return SL_RESULT_SUCCESS;
    }
    if (!p->aq) {
        /* Fully silent mode (PB_AUDIO=0): count the call and nothing else. */
        return SL_RESULT_SUCCESS;
    }
    pthread_mutex_lock(&p->lock);
    AudioQueueBufferRef b = NULL;
    if (p->n_free > 0) b = p->free_bufs[--p->n_free];
    pthread_mutex_unlock(&p->lock);
    if (!b) { p->buf_dropped++; return SL_RESULT_SUCCESS; }

    unsigned n = size <= p->buf_bytes ? size : p->buf_bytes;
    memcpy(b->mAudioData, buf, n);
    if (n < p->buf_bytes) memset((char *)b->mAudioData + n, 0, p->buf_bytes - n);
    b->mAudioDataByteSize = p->buf_bytes;
    p->bytes_played += n;
    wav_write(p, buf, n);
    AudioQueueEnqueueBuffer(p->aq, b, 0, NULL);
    return SL_RESULT_SUCCESS;
}

static SLuint32 bq_Clear(void *self)
{
    PLAYER_OF_BQ(self)->bq_count = 0;
    return SL_RESULT_SUCCESS;
}

static SLuint32 bq_GetState(void *self, SLuint32 *st)
{
    sl_player *p = PLAYER_OF_BQ(self);
    if (st) { st[0] = p->bq_count; st[1] = p->bq_index; }
    return SL_RESULT_SUCCESS;
}

static SLuint32 bq_RegisterCallback(void *self, void *cb, void *ctx)
{
    sl_player *p = PLAYER_OF_BQ(self);
    p->bq_cb = cb;
    p->bq_ctx = ctx;
    TRACE_SL("[sl] BQ RegisterCallback cb=%p ctx=%p\n", cb, ctx);
    return SL_RESULT_SUCCESS;
}

static const uintptr_t bq_vtbl[4] = {
    (uintptr_t)bq_Enqueue,
    (uintptr_t)bq_Clear,
    (uintptr_t)bq_GetState,
    (uintptr_t)bq_RegisterCallback,
};

/* ------------------------------------------------------------- slCreateEngine */
static SLuint32 sh_slCreateEngine(void **pEngine, SLuint32 nOpt,
                                  const void *opts, SLuint32 nIf,
                                  const void *iids, const void *req)
{
    (void)nOpt; (void)opts; (void)nIf; (void)iids; (void)req;
    if (!pEngine) return SL_RESULT_PARAMETER_INVALID;
    *pEngine = &g_engine;
    TRACE_SL("[sl] slCreateEngine -> %p\n", (void *)&g_engine);
    return SL_RESULT_SUCCESS;
}

/* ----------------------------------------------------------------- install */
void pb_shim_install_opensl(void)
{
    g_engine.vtbl = object_vtbl;
    g_engine.state = SL_OBJECT_STATE_REALIZED;
    g_engine.kind = K_ENGINE;
    engine_cell = engine_vtbl;

    pb_shim_register("slCreateEngine", (void *)sh_slCreateEngine, false);
    pb_shim_register("SL_IID_ENGINE", (void *)&sl_iid_engine_var, true);
    pb_shim_register("SL_IID_PLAY", (void *)&sl_iid_play_var, true);
    pb_shim_register("SL_IID_ANDROIDSIMPLEBUFFERQUEUE", (void *)&sl_iid_bq_var, true);
    pb_log("[opensl] OpenSL ES object model installed; sink mode device-with-timer-fallback\n");
}

/* The engine's SL_IID_* GOT slots (reloc-wired to the &vars above already;
 * force-written here so the double-deref can never see stale content). */
void pb_opensl_fixup_slots(void)
{
    if (!PB.base) return;
    *(uint64_t *)(PB.base + 0x38dc68) = (uint64_t)(uintptr_t)&sl_iid_engine_var;
    *(uint64_t *)(PB.base + 0x38dc70) = (uint64_t)(uintptr_t)&sl_iid_bq_var;
    *(uint64_t *)(PB.base + 0x38dc78) = (uint64_t)(uintptr_t)&sl_iid_play_var;
}
