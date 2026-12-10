/* shims.c — import resolution: overrides first, then macOS libc via dlsym.
 *
 * Anything with subtle Bionic-vs-Darwin differences must be registered here
 * BEFORE pb_wire_imports() runs; everything else resolves straight to the
 * host symbol (AAPCS64 and Apple arm64 agree for non-variadic calls).
 */
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <netdb.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <time.h>
#include <unistd.h>

#include "pb.h"

/* ------------------------------------------------------------------ log */
void pb_log(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
}

/* ---------------------------------------------- missing-import stubs
 * Any import we cannot resolve gets a tiny ARM64 trampoline that names the
 * symbol and aborts, so a mis-wire is diagnosed in one run instead of a
 * pc=0 mystery.  The arena is a single anonymous executable page.
 */
static void pb_missing_import(uint64_t idx);

static struct { char name[96]; } g_missing_names[512];
static int  g_missing_n;
static uint32_t *g_stub_arena;
static int g_stub_arena_rx;

/* macOS refuses RWX anonymous mmap; write in RW, then flip to RX. */
static void stub_arena_prot(int rx)
{
    if (!g_stub_arena) return;
    if (rx == g_stub_arena_rx) return;
    if (mprotect(g_stub_arena, 0x4000, rx ? PROT_READ | PROT_EXEC : PROT_READ | PROT_WRITE) != 0)
        fprintf(stderr, "[missing] mprotect arena %d failed\n", rx);
    g_stub_arena_rx = rx;
}

static void *emit_missing_stub(int idx)
{
    if (!g_stub_arena) {
        g_stub_arena = mmap(NULL, 0x4000, PROT_READ | PROT_WRITE,
                            MAP_PRIVATE | MAP_ANON, -1, 0);
        if (g_stub_arena == MAP_FAILED) {
            fprintf(stderr, "[missing] cannot allocate stub arena\n");
            abort();
        }
    }
    stub_arena_prot(0);
    uint32_t *p = g_stub_arena + (size_t)idx * 8;      /* 32-byte stride */
    uint64_t h = (uint64_t)(uintptr_t)pb_missing_import;
    p[0] = 0xD2800010u | ((uint32_t)idx << 5);                       /* movz x16, #idx */
    p[1] = 0xD2800011u | ((uint32_t)((h >>  0) & 0xFFFF) << 5);      /* movz x17       */
    p[2] = 0xF2A00011u | ((uint32_t)((h >> 16) & 0xFFFF) << 5);      /* movk x17, lsl16*/
    p[3] = 0xF2C00011u | ((uint32_t)((h >> 32) & 0xFFFF) << 5);      /* movk x17, lsl32*/
    p[4] = 0xF2E00011u | ((uint32_t)((h >> 48) & 0xFFFF) << 5);      /* movk x17, lsl48*/
    p[5] = 0xAA1003E0u;                                              /* mov x0, x16    */
    p[6] = 0xD61F0220u;                                              /* br x17         */
    p[7] = 0xD503201Fu;                                              /* nop            */
    __builtin___clear_cache((char *)p, (char *)(p + 8));
    stub_arena_prot(1);
    return p;
}

static void pb_missing_import(uint64_t idx)
{
    if (idx < (uint64_t)g_missing_n)
        fprintf(stderr, "\n[missing] guest called unresolved import: %s\n", g_missing_names[idx].name);
    else
        fprintf(stderr, "\n[missing] guest called unresolved import #%llu\n", (unsigned long long)idx);
    fflush(stderr);
    abort();
}

/* ------------------------------------------------------------- registry */
typedef struct { const char *name; void *addr; bool is_data; } entry;
static entry reg[PB_MAX_IMPORTS];
static int  reg_n;
static char missing_seen[256][96];
static int  missing_n;

void pb_shim_register(const char *name, void *addr, bool is_data)
{
    if (reg_n >= PB_MAX_IMPORTS) { fprintf(stderr, "[shim] registry full at %s\n", name); return; }
    reg[reg_n].name = name;
    reg[reg_n].addr = addr;
    reg[reg_n].is_data = is_data;
    reg_n++;
}

static void *find_override(const char *name, bool *is_data)
{
    for (int i = 0; i < reg_n; i++)
        if (!strcmp(reg[i].name, name)) { *is_data = reg[i].is_data; return reg[i].addr; }
    return NULL;
}

void *pb_shim_lookup(const char *name, bool *is_data)
{
    /* Never dlsym these into the guest: ABI or semantics differ. */
    static const char *poison[] = {
        "printf", "fprintf", "sprintf", "snprintf", "vsnprintf", "vfprintf",
        "vasprintf", "fscanf", "sscanf", "swprintf", "syslog",
        "__android_log_print", "__android_log_assert",
        "pthread_create", "pthread_join", "pthread_detach", "pthread_self",
        "pthread_attr_init", "pthread_attr_setdetachstate", "pthread_getschedparam",
        "pthread_mutex_init", "pthread_mutex_lock", "pthread_mutex_trylock",
        "pthread_mutex_unlock", "pthread_mutex_destroy", "pthread_mutexattr_init",
        "pthread_mutexattr_settype", "pthread_mutexattr_destroy",
        "pthread_cond_init", "pthread_cond_wait", "pthread_cond_timedwait",
        "pthread_cond_signal", "pthread_cond_broadcast", "pthread_cond_destroy",
        "pthread_rwlock_rdlock", "pthread_rwlock_wrlock", "pthread_rwlock_unlock",
        "pthread_once", "pthread_key_create", "pthread_key_delete",
        "pthread_setspecific", "pthread_getspecific",
        "fcntl", "open", "socket", "connect", "setsockopt", "getsockopt",
        "getaddrinfo", "freeaddrinfo", "send", "recv", "sendto", "recvfrom",
        "select", "ioctl", "getsockname", "getpeername",
        "sysconf", "getauxval", "syscall", "__errno",
        "android_set_abort_message", "strerror_r",
        "__memcpy_aarch64_simd", "__memset_aarch64", "__memcmp_aarch64",
        "__cxa_thread_atexit_impl", "__register_atfork", "__stack_chk_fail",
        "dl_iterate_phdr", "__sF", "slCreateEngine", "ExecuteProgram", "nice",
    };
    void *res = find_override(name, is_data);
    if (!res) {
        for (size_t i = 0; i < sizeof(poison) / sizeof(poison[0]); i++)
            if (!strcmp(poison[i], name)) { res = NULL; goto miss; }
        res = dlsym(RTLD_DEFAULT, name);
        if (res) { *is_data = false; return res; }
    } else {
        return res;
    }
miss:
    /* unresolved: remember the name, hand out a named abort trampoline */
    for (int k = 0; k < g_missing_n; k++)
        if (!strcmp(g_missing_names[k].name, name)) return emit_missing_stub(k);
    if (g_missing_n < 512) {
        snprintf(g_missing_names[g_missing_n].name, 96, "%s", name);
        if (missing_n < 256) snprintf(missing_seen[missing_n++], 96, "%s", name);
        void *stub = emit_missing_stub(g_missing_n);
        if (getenv("PB_TRACE_SHIM"))
            fprintf(stderr, "[shim] %s -> missing-stub %p\n", name, stub);
        g_missing_n++;
        return stub;
    }
    return NULL;
}

/* --------------------------------------------------- libc boundary bits */

/* (__errno is implemented in pthread_shim.c: Bionic TCB slot 2.) */

static void shim___stack_chk_fail(void)
{
    fprintf(stderr, "[guest] *** stack smashing detected ***\n");
    abort();
}

static int shim___cxa_thread_atexit_impl(void (*dtor)(void *), void *arg, void *dso)
{
    (void)dtor; (void)arg; (void)dso;
    return 0;
}

static int shim___register_atfork(void *prep, void *parent, void *child, void *dso)
{
    (void)prep; (void)parent; (void)child; (void)dso;
    return 0;
}

static int shim_dl_iterate_phdr(void *cb, void *data)
{
    (void)cb; (void)data;
    return 0;   /* "no objects" — limits libc++abi unwind search, returns cleanly */
}

static unsigned long shim_getauxval(unsigned long type)
{
    (void)type;
    return 0;
}

/* Linux vs Darwin constant translation for sysconf */
static long shim_sysconf(int name)
{
    /* Linux numbers (bionic): _SC_PAGESIZE=39, _SC_NPROCESSORS_CONF=96,
       _SC_NPROCESSORS_ONLN=97, _SC_PHYS_PAGES=98, _SC_OPEN_MAX=4? (bionic=4) */
    switch (name) {
    case 39: return 16384;      /* PAGESIZE */
    case 96: case 97: return 8; /* CPU counts */
    case 98: return (1 << 20);  /* PHYS_PAGES */
    case 4:  return 1024;       /* OPEN_MAX */
    default: return -1;
    }
}

static long shim_syscall(long nr, ...)
{
    /* bionic SYS_gettid = 178 */
    if (nr == 178) {
        uint64_t tid = 0;
        pthread_threadid_np(NULL, &tid);
        return (long)tid;
    }
    errno = ENOSYS;
    return -1;
}

static void shim_android_set_abort_message(const char *msg) { (void)msg; }

/* Allocation tracing (set PB_TRACE_ALLOC=1): logs the guest call site of
 * every malloc-family call so heap trouble can be pinned to engine code. */
static inline uint64_t sh_lr(void)
{
    uint64_t v;
    __asm__ volatile("mov %0, x30" : "=r"(v));
    return v;
}

static void sh_trace_alloc(const char *what, size_t n, const void *p)
{
    if (!getenv("PB_TRACE_ALLOC")) return;
    uint64_t lr = sh_lr();
    fprintf(stderr, "[alloc] %-7s(%9zu) = %p  from img+%#llx\n",
            what, n, p, (unsigned long long)(lr - (uint64_t)(uintptr_t)PB.base));
}

static void *sh_malloc(size_t n)
{
    void *p = malloc(n);
    sh_trace_alloc("malloc", n, p);
    return p;
}

static void *sh_calloc(size_t a, size_t b)
{
    void *p = calloc(a, b);
    sh_trace_alloc("calloc", a * b, p);
    return p;
}

static void *sh_realloc(void *q, size_t n)
{
    void *p = realloc(q, n);
    sh_trace_alloc("realloc", n, p);
    return p;
}

static void sh_free(void *p)
{
    if (getenv("PB_TRACE_ALLOC")) {
        uint64_t lr = sh_lr();
        fprintf(stderr, "[alloc] free   (%p)  from img+%#llx\n",
                p, (unsigned long long)(lr - (uint64_t)(uintptr_t)PB.base));
    }
    free(p);
}

/* Android system properties.  The engine reads "ro.arch" during ctors and
 * strtol()s it; the harness's empty answer took a proven-safe path, so that
 * is the default.  A few standard names get plausible values for later code. */
static int shim_system_property_get(const char *name, char *value)
{
    static const struct { const char *n, *v; } props[] = {
        { "ro.arch",                    "" },
        { "ro.product.cpu.abi",         "arm64-v8a" },
        { "ro.product.cpu.abilist",     "arm64-v8a,armeabi-v7a,armeabi" },
        { "ro.product.model",           "Mac" },
        { "ro.product.manufacturer",    "Apple" },
        { "ro.product.brand",           "apple" },
        { "ro.product.name",            "mac" },
        { "ro.product.device",          "mac" },
        { "ro.build.version.sdk",       "34" },
        { "ro.build.version.release",   "14" },
        { "ro.build.version.codename",  "REL" },
        { "ro.hardware",                "apple" },
        { "ro.board.platform",          "apple" },
        { "ro.debuggable",              "0" },
        { "ro.secure",                  "1" },
        { "ro.serialno",                "PBNATIVE0001" },
        { "ro.build.fingerprint",       "apple/mac/mac:14/UP1A/1:user/release-keys" },
        { "ro.build.type",              "user" },
        { "ro.build.tags",              "release-keys" },
        { "gsm.version.baseband",       "" },
        { "net.dns1",                   "" },
    };
    if (value) value[0] = 0;
    if (!name) return 0;
    for (size_t i = 0; i < sizeof(props) / sizeof(props[0]); i++) {
        if (!strcmp(props[i].n, name)) {
            size_t n = strlen(props[i].v);
            if (n > 91) n = 91;
            memcpy(value, props[i].v, n);
            value[n] = 0;
            return (int)n;
        }
    }
    return 0;
}

static int shim_strerror_r(int err, char *buf, size_t n)
{
    /* GNU variant: engine expects the RETURN VALUE to be a char* */
    const char *s = strerror(err);
    if (n) { snprintf(buf, n, "%s", s); return (int)(intptr_t)buf; }
    return (int)(intptr_t)s;
}

static int shim_nice(int inc) { (void)inc; return 0; }

/* macOS names these __sincos/__sincosf with an out-parameter shape */
static void shim_sincos(double x, double *s, double *c) { *s = sin(x); *c = cos(x); }
static void shim_sincosf(float x, float *s, float *c) { *s = sinf(x); *c = cosf(x); }

/* string routines Bionic exports with arch-specific names */
static void *shim_memcpy_aarch64_simd(void *d, const void *s, size_t n) { return memcpy(d, s, n); }
static void *shim_memset_aarch64(void *d, int c, size_t n) { return memset(d, c, n); }
static int   shim_memcmp_aarch64(const void *a, const void *b, size_t n) { return memcmp(a, b, n); }

/* fd flag translation: Linux -> Darwin (and back for F_GETFL results) */
#define L_O_CREAT    0x40
#define L_O_TRUNC    0x200
#define L_O_APPEND   0x400
#define L_O_NONBLOCK 0x800
#define L_O_EXCL     0x80
#define L_O_CLOEXEC  0x80000

static int l2d_flags(int lf)
{
    int df = lf & 3;
    if (lf & L_O_CREAT)    df |= O_CREAT;
    if (lf & L_O_TRUNC)    df |= O_TRUNC;
    if (lf & L_O_APPEND)   df |= O_APPEND;
    if (lf & L_O_NONBLOCK) df |= O_NONBLOCK;
    if (lf & L_O_EXCL)     df |= O_EXCL;
    if (lf & L_O_CLOEXEC)  df |= O_CLOEXEC;
    return df;
}

static int d2l_flags(int df)
{
    int lf = df & 3;
    if (df & O_CREAT)    lf |= L_O_CREAT;
    if (df & O_TRUNC)    lf |= L_O_TRUNC;
    if (df & O_APPEND)   lf |= L_O_APPEND;
    if (df & O_NONBLOCK) lf |= L_O_NONBLOCK;
    if (df & O_EXCL)     lf |= L_O_EXCL;
    if (df & O_CLOEXEC)  lf |= L_O_CLOEXEC;
    return lf;
}

static int shim_open(const char *path, int flags, int mode)
{
    return open(path, l2d_flags(flags), mode);
}

static int shim_pipe(int fds[2])
{
    return pipe(fds);
}

static int shim_fcntl(int fd, int cmd, void *arg)
{
    /* F_GETFL/F_SETFL only need flag translation; other cmds pass through */
    if (cmd == 3) { int r = fcntl(fd, F_GETFL, arg); return r < 0 ? r : d2l_flags(r); } /* F_GETFL */
    if (cmd == 4) { return fcntl(fd, F_SETFL, l2d_flags((int)(intptr_t)arg)); }        /* F_SETFL */
    return fcntl(fd, cmd, arg);
}

/* ---- network transport (Phase 0/1, AUDIT_MULTIPLAYER_NETWORKING.md) ----
 * The guest Photon SDK is a plain POSIX socket client: socket/connect/
 * send/recv/select/ioctl/setsockopt/getaddrinfo (oracle_holes.h), plus
 * close@LIBC (dlsym host fd, intentionally left alone: fds are host fds).
 * htons/ntohs/inet_* are not imported by the guest (verified against nm -D
 * undefined symbols + oracle holes) and stay on the dlsym path: pure
 * functions, no errno, identical semantics on same-endian hosts.
 *
 * Darwin and Bionic differ in ways that silently break the guest if host
 * results are handed back verbatim, so every call below translates:
 *  - sockaddr: Linux family is a LE16 at +0; Darwin sa_len at +0, family +1.
 *  - AF_INET6: Linux 10, Darwin 30. SOCK_NONBLOCK/SOCK_CLOEXEC bits in type.
 *  - SOL_SOCKET: Linux 1, Darwin 0xffff; SO_* optnames renumbered.
 *  - errno: Darwin numbering (EAGAIN=35...) is stored in the host TLS slot,
 *    but the guest reads __errno() (Bionic TCB slot, pthread_shim.c) and
 *    compares against Linux codes (EAGAIN=11, ENETUNREACH=101, ...; see
 *    PhotonConnect::sendBuffer @0x325d34). net_fail() translates.
 *  - addrinfo: guest PhotonConnect::getAddrInfo @0x325f84 reads
 *    ai_family@+4 and ai_addr@+0x20 from the first result node, then
 *    rewrites the port itself (service is passed NULL). Darwin addrinfo
 *    has ai_addr@+0x18, so we synthesise the guest layout (below) and
 *    free the Darwin list before returning. shim_freeaddrinfo() frees
 *    only this synthesised shape.
 */
extern int *pb_errno_ptr(void);   /* pthread_shim.c: guest TCB errno slot */

static int d2l_errno(int de)
{
    switch (de) {
    case 35: return 11;    /* EAGAIN/EWOULDBLOCK */
    case 36: return 115;   /* EINPROGRESS */
    case 37: return 114;   /* EALREADY */
    case 47: return 97;    /* EAFNOSUPPORT */
    case 48: return 98;    /* EADDRINUSE */
    case 49: return 99;    /* EADDRNOTAVAIL */
    case 50: return 100;   /* ENETDOWN */
    case 51: return 101;   /* ENETUNREACH */
    case 54: return 104;   /* ECONNRESET */
    case 56: return 106;   /* EISCONN */
    case 57: return 107;   /* ENOTCONN */
    case 40: return 90;    /* EMSGSIZE */
    case 60: return 110;   /* ETIMEDOUT */
    case 61: return 111;   /* ECONNREFUSED */
    default: return de;    /* small codes (EINTR, EINVAL, EBADF, EPIPE...) agree */
    }
}

/* On failure publish the Linux errno where the guest looks (__errno slot).
 * If there is no guest TCB that slot IS the host errno; otherwise restore
 * the host errno so host library code keeps seeing Darwin codes. */
static int net_fail(void)
{
    int de = errno;
    int le = d2l_errno(de);
    int *g = pb_errno_ptr();
    if (g) *g = le;
    if (!g || g != &errno) errno = de;
    return -1;
}

/* ------------------------------------------------ network sinkhole
 * PB_NET_SINKHOLE=1 (default OFF, read once): fail-closed guard that must
 * be set BEFORE any guest run with PB_NET_TEST=1. Non-loopback names are
 * never handed to the host resolver (synthesised loopback result instead)
 * and non-loopback connect/sendto destinations are refused with
 * ENETUNREACH before any host connect()/sendto() call. Loopback and NULL
 * names pass through unchanged. This branches strictly before the host
 * calls below; see port/tests/verify_native_net.sh. */
static int pb_sinkhole_cached;
static void pb_net_sinkhole_init(void)
{
    const char *e = getenv("PB_NET_SINKHOLE");
    pb_sinkhole_cached = (e && e[0] == '1' && e[1] == '\0') ? 1 : 0;
}
static int pb_net_sinkhole(void)
{
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    pthread_once(&once, pb_net_sinkhole_init);
    return pb_sinkhole_cached;
}

/* Loopback iff "localhost"/"*.localhost" (trailing dot ok), a numeric
 * 127.0.0.0/8 literal, ::1, or ::ffff:127.x. Uses inet_pton only (no DNS). */
static int pb_net_node_is_loopback(const char *node)
{
    if (!node) return 1;
    char buf[128];
    size_t n = strlen(node);
    if (node[0] == '[' && n > 2 && node[n - 1] == ']') { node++; n -= 2; }
    if (n >= sizeof buf) return 0;      /* over-long name: not loopback */
    memcpy(buf, node, n);
    buf[n] = 0;
    while (n > 1 && buf[n - 1] == '.') buf[--n] = 0;   /* trailing dot(s) */
    char low[128];
    size_t i;
    for (i = 0; i < n; i++) {
        char c = buf[i];
        low[i] = (c >= 'A' && c <= 'Z') ? (char)(c + 32) : c;
    }
    low[n] = 0;
    if (!strcmp(low, "localhost")) return 1;
    if (n > 10 && !strcmp(low + n - 10, ".localhost")) return 1;
    uint8_t ab[16];
    if (inet_pton(AF_INET, buf, ab) == 1) return ab[0] == 127;
    if (inet_pton(AF_INET6, buf, ab) == 1) {
        int allzero = 1;
        for (i = 0; i < 15; i++) if (ab[i]) allzero = 0;
        if (allzero && ab[15] == 1) return 1;                       /* ::1 */
        int mapped = 1;
        for (i = 0; i < 10; i++) if (ab[i]) mapped = 0;
        if (mapped && ab[10] == 0xff && ab[11] == 0xff && ab[12] == 127) return 1;
    }
    return 0;
}

static int pb_net_v6_is_loopback(const uint8_t *a)
{
    int i, allzero = 1;
    for (i = 0; i < 15; i++) if (a[i]) allzero = 0;
    if (allzero && a[15] == 1) return 1;                            /* ::1 */
    int mapped = 1;
    for (i = 0; i < 10; i++) if (a[i]) mapped = 0;
    return mapped && a[10] == 0xff && a[11] == 0xff && a[12] == 127;
}

/* Decode a Linux-layout sockaddr. Returns 1 only in sinkhole mode when
 * the destination is a non-loopback AF_INET/AF_INET6 address (unknown
 * families, e.g. AF_UNIX, have no IP egress and pass through). Fills
 * fam_out/port_out/ipbuf for logging when it returns 1. */
static int pb_net_sinkhole_blocked_sockaddr(const void *addr, unsigned len,
                                            int *fam_out, unsigned *port_out,
                                            char *ipbuf, size_t ipbuflen)
{
    if (!pb_net_sinkhole() || !addr || len < 2) return 0;
    const uint8_t *s = addr;
    int fam = s[0] | (s[1] << 8);
    unsigned port = len >= 4 ? (unsigned)((s[2] << 8) | s[3]) : 0;
    if (fam == 2 && len >= 8) {
        if (s[4] == 127) return 0;
        if (fam_out) *fam_out = fam;
        if (port_out) *port_out = port;
        if (ipbuf && ipbuflen) inet_ntop(AF_INET, s + 4, ipbuf, (socklen_t)ipbuflen);
        return 1;
    }
    if (fam == 10 && len >= 24) {
        if (pb_net_v6_is_loopback(s + 8)) return 0;
        if (fam_out) *fam_out = fam;
        if (port_out) *port_out = port;
        if (ipbuf && ipbuflen) inet_ntop(AF_INET6, s + 8, ipbuf, (socklen_t)ipbuflen);
        return 1;
    }
    return 0;
}

/* sockets: AF_INET6 10 (linux) -> 30 (darwin); SOCK_NONBLOCK/CLOEXEC in type */
static int shim_socket(int domain, int type, int protocol)
{
    int nonblock = 0, cloexec = 0;
    if (type & 0x800)   { nonblock = 1; type &= ~0x800; }    /* SOCK_NONBLOCK */
    if (type & 0x80000) { cloexec = 1; type &= ~0x80000; }   /* SOCK_CLOEXEC */
    if (pb_net_sinkhole())
        pb_log("[net-sinkhole] socket domain=%d type=%d protocol=%d\n",
               domain, type, protocol);
    int d = domain == 10 ? 30 : domain;
    int fd = socket(d, type, protocol);
    if (fd < 0) return net_fail();
    if (nonblock) fcntl(fd, F_SETFL, O_NONBLOCK);
    if (cloexec)  fcntl(fd, F_SETFD, FD_CLOEXEC);
    return fd;
}

/* sockaddr Linux <-> BSD (sa_len at [0], family at [1] on Darwin) */
static void l2d_sockaddr(void *dst, const void *src, unsigned len)
{
    uint8_t *d = dst;
    const uint8_t *s = src;
    uint16_t fam = (uint16_t)(s[0] | (s[1] << 8));
    if (fam == 10) fam = 30;
    memset(d, 0, len);
    if (len < 2) return;
    d[0] = (uint8_t)len;
    d[1] = (uint8_t)fam;
    if (len >= 4) { d[2] = s[2]; d[3] = s[3]; }
    if (len > 4) {
        unsigned n = len - 4, cap = fam == 30 ? 24 : 12;
        if (n > cap) n = cap;
        memcpy(d + 4, s + 4, n);
    }
}

/* Darwin sockaddr -> guest (Linux) layout. *len_inout is the guest buffer
 * capacity on entry, the Linux length (16 v4 / 28 v6) on success. */
static void d2l_sockaddr(void *dst, const void *src, unsigned dlen,
                         unsigned *len_inout)
{
    const uint8_t *s = src;
    uint8_t *d = dst;
    unsigned cap = len_inout ? *len_inout : dlen;
    uint16_t fam = dlen >= 2 ? s[1] : 0;
    unsigned llen = fam == 30 ? 28 : fam == 2 ? 16 : dlen;
    unsigned n = cap < llen ? cap : llen;
    if (n > dlen) n = dlen;
    memset(d, 0, n);
    if (n >= 2) { d[0] = (uint8_t)(fam == 30 ? 10 : fam); d[1] = 0; }
    if (n > 2) memcpy(d + 2, s + 2, n - 2);
    if (len_inout) *len_inout = cap < llen ? cap : llen;
}

static int shim_connect(int fd, const void *addr, unsigned len)
{
    uint8_t buf[128];
    if (len > sizeof(buf) || len < 2) { errno = EINVAL; return net_fail(); }
    /* Sinkhole: refuse BEFORE any host connect() (covers numeric IP
     * literals that bypassed getaddrinfo too). */
    {
        int fam = 0; unsigned port = 0; char ip[64] = "?";
        if (pb_net_sinkhole_blocked_sockaddr(addr, len, &fam, &port, ip, sizeof ip)) {
            pb_log("[net-sinkhole] connect BLOCKED fd=%d family=%d ip=%s port=%u\n",
                   fd, fam, ip, port);
            errno = ENETUNREACH;    /* Darwin 51 -> Linux 101 via net_fail */
            return net_fail();
        }
    }
    l2d_sockaddr(buf, addr, len);
    int rc = connect(fd, (const struct sockaddr *)buf, len);
    return rc < 0 ? net_fail() : rc;
}

static ssize_t shim_send(int fd, const void *buf, size_t len, int flags)
{
    ssize_t rc = send(fd, buf, len, flags);
    return rc < 0 ? (ssize_t)net_fail() : rc;
}

static ssize_t shim_recv(int fd, void *buf, size_t len, int flags)
{
    ssize_t rc = recv(fd, buf, len, flags);
    return rc < 0 ? (ssize_t)net_fail() : rc;
}

static ssize_t shim_sendto(int fd, const void *buf, size_t len, int flags,
                           const void *addr, unsigned alen)
{
    uint8_t tmp[128];
    const struct sockaddr *sa = NULL;
    if (addr) {
        if (alen > sizeof(tmp) || alen < 2) { errno = EINVAL; return (ssize_t)net_fail(); }
        /* Sinkhole: refuse BEFORE any host sendto(). */
        {
            int fam = 0; unsigned port = 0; char ip[64] = "?";
            if (pb_net_sinkhole_blocked_sockaddr(addr, alen, &fam, &port, ip, sizeof ip)) {
                pb_log("[net-sinkhole] sendto BLOCKED fd=%d family=%d ip=%s port=%u\n",
                       fd, fam, ip, port);
                errno = ENETUNREACH;    /* Darwin 51 -> Linux 101 via net_fail */
                return (ssize_t)net_fail();
            }
        }
        l2d_sockaddr(tmp, addr, alen);
        sa = (const struct sockaddr *)tmp;
    }
    ssize_t rc = sendto(fd, buf, len, flags, sa, addr ? alen : 0);
    return rc < 0 ? (ssize_t)net_fail() : rc;
}

static ssize_t shim_recvfrom(int fd, void *buf, size_t len, int flags,
                             void *addr, unsigned *alen)
{
    uint8_t tmp[128];
    struct sockaddr *sa = addr ? (struct sockaddr *)tmp : NULL;
    socklen_t sl = addr ? (socklen_t)sizeof(tmp) : 0;
    ssize_t rc = recvfrom(fd, buf, len, flags, sa, addr ? &sl : NULL);
    if (rc < 0) return (ssize_t)net_fail();
    if (addr) d2l_sockaddr(addr, tmp, sl, alen);
    return rc;
}

static int shim_getsockname(int fd, void *addr, unsigned *alen)
{
    uint8_t tmp[128];
    socklen_t sl = sizeof(tmp);
    int rc = getsockname(fd, (struct sockaddr *)tmp, &sl);
    if (rc < 0) return net_fail();
    if (addr) d2l_sockaddr(addr, tmp, sl, alen);
    return 0;
}

static int shim_getpeername(int fd, void *addr, unsigned *alen)
{
    uint8_t tmp[128];
    socklen_t sl = sizeof(tmp);
    int rc = getpeername(fd, (struct sockaddr *)tmp, &sl);
    if (rc < 0) return net_fail();
    if (addr) d2l_sockaddr(addr, tmp, sl, alen);
    return 0;
}

/* Linux SOL_SOCKET=1 / SO_* -> Darwin SOL_SOCKET=0xffff / SO_*.
 * Other levels (IPPROTO_IP=0, IPPROTO_TCP=6, IPPROTO_UDP=17) agree. */
static void l2d_sockopt(int level_g, int opt_g, int *level_d, int *opt_d)
{
    *level_d = level_g; *opt_d = opt_g;
    if (level_g != 1) return;
    *level_d = SOL_SOCKET;
    switch (opt_g) {
    case 2:  *opt_d = SO_REUSEADDR; break;  /* 2 -> 0x0004 */
    case 3:  *opt_d = SO_TYPE;      break;  /* 3 -> 0x1008 */
    case 4:  *opt_d = SO_ERROR;     break;  /* 4 -> 0x1007 */
    case 5:  *opt_d = SO_DONTROUTE; break;  /* 5 -> 0x0010 */
    case 6:  *opt_d = SO_BROADCAST; break;  /* 6 -> 0x0020 */
    case 7:  *opt_d = SO_SNDBUF;    break;  /* 7 -> 0x1001 */
    case 8:  *opt_d = SO_RCVBUF;    break;  /* 8 -> 0x1002 */
    case 9:  *opt_d = SO_KEEPALIVE; break;  /* 9 -> 0x0008 */
    case 10: *opt_d = SO_OOBINLINE; break;  /* 10 -> 0x0100 */
    case 13: *opt_d = SO_LINGER;    break;  /* 13 -> 0x0080 */
    case 15: *opt_d = SO_REUSEPORT; break;  /* 15 -> 0x0200 */
    case 18: *opt_d = SO_RCVLOWAT;  break;  /* 18 -> 0x1004 */
    case 19: *opt_d = SO_SNDLOWAT;  break;  /* 19 -> 0x1003 */
    case 20: *opt_d = SO_RCVTIMEO;  break;  /* 20 -> 0x1006, timeval layout agrees */
    case 21: *opt_d = SO_SNDTIMEO;  break;  /* 21 -> 0x1005 */
    default: break;
    }
}

static int shim_setsockopt(int fd, int level, int opt, const void *val, unsigned len)
{
    int ld, od;
    l2d_sockopt(level, opt, &ld, &od);
    int rc = setsockopt(fd, ld, od, val, len);
    return rc < 0 ? net_fail() : rc;
}

static int shim_getsockopt(int fd, int level, int opt, void *val, unsigned *len)
{
    int ld, od;
    socklen_t sl = len ? (socklen_t)*len : 0;
    l2d_sockopt(level, opt, &ld, &od);
    int rc = getsockopt(fd, ld, od, val, &sl);
    if (rc < 0) return net_fail();
    if (len) *len = sl;
    /* SO_ERROR hands back an errno: translate Darwin -> Linux numbering. */
    if (level == 1 && opt == 4 && val && sl >= (socklen_t)sizeof(int))
        *(int *)val = d2l_errno(*(int *)val);
    return 0;
}

/* Guest fd_set bit layout (fd/64 word, fd%64 bit) is byte-identical to
 * Darwin's for fd < 1024, and the guest timeval layout agrees, so sets
 * pass through; only the nfds bound and errno need care. */
static int shim_select(int nfds, void *r, void *w, void *x, void *tv)
{
    if (nfds < 0 || nfds > 1024) { errno = EINVAL; return net_fail(); }
    int rc = select(nfds, (fd_set *)r, (fd_set *)w, (fd_set *)x, (struct timeval *)tv);
    return rc < 0 ? net_fail() : rc;
}

/* Linux ioctl codes the guest uses (TConnect::checkConnection @0x3367b8
 * issues FIONREAD=0x541b): translate to the Darwin request word. */
static int shim_ioctl(int fd, unsigned long req_g, void *arg)
{
    unsigned long req = req_g;
    switch (req_g) {
    case 0x541BU: req = FIONREAD;  break;
    case 0x5421U: req = FIONBIO;   break;
    case 0x5451U: req = FIOCLEX;   break;
    case 0x5452U: req = FIONCLEX;  break;
    default: break;
    }
    int rc = ioctl(fd, req, arg);
    return rc < 0 ? net_fail() : rc;
}

/* Guest addrinfo shape PhotonConnect::getAddrInfo @0x325fd4 reads:
 * family@+4, addr@+0x20 (v6 fields at +0/+8/+16/+24 from ai_addr, v4
 * first 16 bytes). ai_next@+48 synthesised; guest uses the first node. */
typedef struct pb_gaddrinfo {
    int32_t  flags;             /* +0  */
    int32_t  family;            /* +4  Linux numbering (2 / 10) */
    int32_t  socktype;          /* +8  */
    int32_t  protocol;          /* +12 */
    uint32_t addrlen;           /* +16 Linux length (16 / 28) */
    uint32_t pad0;              /* +20 */
    void    *pad1;              /* +24 */
    void    *ai_addr;           /* +32 Linux-layout sockaddr copy */
    char    *canonname;         /* +40 */
    struct pb_gaddrinfo *next;  /* +48 */
} pb_gaddrinfo;

static void pb_guest_freeaddrinfo_list(void *res)
{
    pb_gaddrinfo *a = res;
    while (a) {
        pb_gaddrinfo *nx = a->next;
        free(a->ai_addr);
        free(a->canonname);
        free(a);
        a = nx;
    }
}

/* Darwin EAI_* (positive, netdb.h) -> Bionic/Linux EAI_* (negative). */
static int d2l_eai(int e)
{
    switch (e) {
    case EAI_NONAME:    return -2;
    case EAI_AGAIN:     return -3;
    case EAI_FAIL:      return -4;
    case EAI_FAMILY:    return -5;
    case EAI_SOCKTYPE:  return -6;
    case EAI_SERVICE:   return -8;
    case EAI_SYSTEM:    return -11;
    case EAI_MEMORY:    return -12;
    case EAI_BADFLAGS:  return -1;
    case EAI_NODATA:    return -2;   /* approximate: guest tests only != 0 */
    case EAI_ADDRFAMILY: return -5;
    case EAI_BADHINTS:  return -1;
    case EAI_PROTOCOL:  return -5;
    case EAI_OVERFLOW:  return -12;
    default:            return -2;
    }
}

/* Linux/Bionic AI_* bits (Bionic netdb.h) -> Darwin AI_* bits. */
static int l2d_ai_flags(int gf)
{
    int f = 0;
    if (gf & 0x0001) f |= AI_PASSIVE;
    if (gf & 0x0002) f |= AI_CANONNAME;
    if (gf & 0x0004) f |= AI_NUMERICHOST;
    if (gf & 0x0008) f |= AI_V4MAPPED;
    if (gf & 0x0010) f |= AI_ALL;
    if (gf & 0x0020) f |= AI_ADDRCONFIG;
    if (gf & 0x0400) f |= AI_NUMERICSERV;
    return f;
}

/* Sinkhole synth: one Bionic-layout node for 127.0.0.1 (or ::1 when the
 * hints demand AF_INET6) without ever calling the host resolver. A
 * non-numeric service name yields port 0 (no host services lookup). */
static int pb_net_sinkhole_synth(const char *node, const char *service, int v6,
                                 int socktype, int protocol, int want_canon,
                                 void **res)
{
    unsigned port = 0;
    if (service) {
        char *end = NULL;
        long v = strtol(service, &end, 10);
        if (end && end != service && *end == '\0' && v >= 0 && v <= 65535)
            port = (unsigned)v;
    }
    pb_gaddrinfo *g = calloc(1, sizeof *g);
    if (!g) return -12;               /* EAI_MEMORY */
    unsigned llen = v6 ? 28 : 16;
    uint8_t *sa = calloc(1, llen);
    if (!sa) { free(g); return -12; }
    sa[0] = (uint8_t)(v6 ? 10 : 2); sa[1] = 0;
    sa[2] = (uint8_t)(port >> 8); sa[3] = (uint8_t)port;
    if (v6) sa[8 + 15] = 1;                       /* ::1 at +8 */
    else { sa[4] = 127; sa[5] = 0; sa[6] = 0; sa[7] = 1; }
    g->family = v6 ? 10 : 2;
    g->socktype = socktype & 0xF;
    g->protocol = protocol;
    g->addrlen = llen;
    g->ai_addr = sa;
    if (want_canon && node) g->canonname = strdup(node);
    *res = g;
    return 0;
}

static int shim_getaddrinfo(const char *node, const char *service, const void *hints,
                            void **res)
{
    if (!res) return -1;             /* EAI_BADFLAGS */
    *res = NULL;
    struct addrinfo dh;
    memset(&dh, 0, sizeof dh);
    int want_canon = 0;
    int32_t gf_flags = 0, gf_family = 0, gf_sock = 0, gf_proto = 0;
    if (hints) {
        /* guest hints use the same field offsets as the result nodes */
        memcpy(&gf_flags, (const char *)hints, 4);
        memcpy(&gf_family, (const char *)hints + 4, 4);
        memcpy(&gf_sock, (const char *)hints + 8, 4);
        memcpy(&gf_proto, (const char *)hints + 12, 4);
        dh.ai_flags = l2d_ai_flags(gf_flags);
        want_canon = (gf_flags & 0x0002) != 0;
        dh.ai_family = gf_family == 10 ? AF_INET6 : gf_family;
        dh.ai_socktype = gf_sock & 0xF;   /* strip SOCK_NONBLOCK/CLOEXEC bits */
        dh.ai_protocol = gf_proto;
    }
    /* Sinkhole: synthesise a loopback result BEFORE the host resolver.
     * Loopback and NULL names pass through unchanged below. */
    if (pb_net_sinkhole() && node && !pb_net_node_is_loopback(node)) {
        pb_log("[net-sinkhole] getaddrinfo BLOCKED node=%s service=%s family=%d socktype=%d protocol=%d -> synth %s\n",
               node, service ? service : "(null)", gf_family, gf_sock, gf_proto,
               gf_family == 10 ? "::1" : "127.0.0.1");
        return pb_net_sinkhole_synth(node, service, gf_family == 10,
                                     gf_sock, gf_proto, want_canon, res);
    }
    struct addrinfo *host = NULL;
    /* Real host resolver (POSIX getaddrinfo is thread-safe, no static
     * buffers). Loopback/numeric names need no external network. */
    int rc = getaddrinfo(node, service, hints ? &dh : NULL, &host);
    if (rc != 0) return d2l_eai(rc);
    pb_gaddrinfo *head = NULL, **tail = &head;
    for (struct addrinfo *a = host; a; a = a->ai_next) {
        pb_gaddrinfo *g = calloc(1, sizeof *g);
        if (!g || !a->ai_addr || a->ai_addrlen == 0) {
            free(g);
            pb_guest_freeaddrinfo_list(head);
            freeaddrinfo(host);
            return -12;               /* EAI_MEMORY */
        }
        unsigned llen = a->ai_addrlen;
        uint8_t *sa = malloc(llen);
        if (!sa) {
            free(g);
            pb_guest_freeaddrinfo_list(head);
            freeaddrinfo(host);
            return -12;
        }
        memcpy(sa, a->ai_addr, llen);
        /* first two bytes: Darwin [sa_len, family] -> Linux LE16 family */
        uint16_t fam = a->ai_family == AF_INET6 ? 10 : (uint16_t)a->ai_family;
        sa[0] = (uint8_t)fam; sa[1] = (uint8_t)(fam >> 8);
        g->family = fam;
        g->socktype = a->ai_socktype;
        g->protocol = a->ai_protocol;
        g->addrlen = llen;
        g->ai_addr = sa;
        if (a->ai_canonname && (want_canon || !head))
            g->canonname = strdup(a->ai_canonname);
        *tail = g;
        tail = &g->next;
    }
    freeaddrinfo(host);
    *res = head;
    return head ? 0 : -2;
}

static void shim_freeaddrinfo(void *res)
{
    if (res) pb_guest_freeaddrinfo_list(res);
}

void pb_shim_install_libc(void)
{
    pb_shim_register("__stack_chk_fail", (void *)shim___stack_chk_fail, false);
    pb_shim_register("__cxa_thread_atexit_impl", (void *)shim___cxa_thread_atexit_impl, false);
    pb_shim_register("__register_atfork", (void *)shim___register_atfork, false);
    pb_shim_register("dl_iterate_phdr", (void *)shim_dl_iterate_phdr, false);
    pb_shim_register("getauxval", (void *)shim_getauxval, false);
    pb_shim_register("sysconf", (void *)shim_sysconf, false);
    pb_shim_register("syscall", (void *)shim_syscall, false);
    pb_shim_register("android_set_abort_message", (void *)shim_android_set_abort_message, false);
    pb_shim_register("strerror_r", (void *)shim_strerror_r, false);
    pb_shim_register("nice", (void *)shim_nice, false);
    pb_shim_register("__memcpy_aarch64_simd", (void *)shim_memcpy_aarch64_simd, false);
    pb_shim_register("__memset_aarch64", (void *)shim_memset_aarch64, false);
    pb_shim_register("__memcmp_aarch64", (void *)shim_memcmp_aarch64, false);
    pb_shim_register("open", (void *)shim_open, false);
    pb_shim_register("pipe", (void *)shim_pipe, false);
    pb_shim_register("fcntl", (void *)shim_fcntl, false);
    pb_shim_register("socket", (void *)shim_socket, false);
    pb_shim_register("connect", (void *)shim_connect, false);
    pb_shim_register("getaddrinfo", (void *)shim_getaddrinfo, false);
    pb_shim_register("freeaddrinfo", (void *)shim_freeaddrinfo, false);
    pb_shim_register("setsockopt", (void *)shim_setsockopt, false);
    pb_shim_register("getsockopt", (void *)shim_getsockopt, false);
    pb_shim_register("send", (void *)shim_send, false);
    pb_shim_register("recv", (void *)shim_recv, false);
    pb_shim_register("sendto", (void *)shim_sendto, false);
    pb_shim_register("recvfrom", (void *)shim_recvfrom, false);
    pb_shim_register("select", (void *)shim_select, false);
    pb_shim_register("ioctl", (void *)shim_ioctl, false);
    pb_shim_register("getsockname", (void *)shim_getsockname, false);
    pb_shim_register("getpeername", (void *)shim_getpeername, false);
    pb_shim_register("nice", (void *)shim_nice, false);
    pb_shim_register("__system_property_get", (void *)shim_system_property_get, false);
    pb_shim_register("malloc", (void *)sh_malloc, false);
    pb_shim_register("calloc", (void *)sh_calloc, false);
    pb_shim_register("realloc", (void *)sh_realloc, false);
    pb_shim_register("free", (void *)sh_free, false);
    pb_shim_register("sincos", (void *)shim_sincos, false);
    pb_shim_register("sincosf", (void *)shim_sincosf, false);
}

/* PairIP VM entry — must never execute (plaintext .text). */
static uint64_t execute_program(void) { fprintf(stderr, "[stub] ExecuteProgram called!\n"); return 0; }

/* OpenSL ES object model lives in opensles_shim.c (pb_shim_install_opensl). */

void pb_shim_install_stubs(void)
{
    pb_shim_register("ExecuteProgram", (void *)execute_program, false);
}

void pb_shim_report_missing(void)
{
    if (missing_n == 0) { pb_log("[shim] all imports resolved\n"); return; }
    pb_log("[shim] %d UNRESOLVED imports:\n", missing_n);
    for (int i = 0; i < missing_n; i++) pb_log("    %s\n", missing_seen[i]);
}
