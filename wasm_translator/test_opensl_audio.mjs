/** test_opensl_audio.mjs — unit tests for OpenSL format/PCM capture, the ring
 *  buffer, the WebAudio sink's no-op mode, pump pacing and fault policy.
 *
 * No ELF, no WASM, no browser and no audio device: a fake Unicorn-like engine
 * backs a plain ArrayBuffer, and the guest sequence is the one recovered from
 * the real image (img+0xeb544..0xeb774):
 *
 *   slCreateEngine -> Realize -> GetInterface(ENGINE) -> CreateOutputMix
 *   -> Realize -> CreateAudioPlayer(SLDataSource{locator,format})
 *   -> Realize -> GetInterface(PLAY) -> GetInterface(BQ)
 *   -> BQ.RegisterCallback(cb=0xeb500, ctx=0) -> PLAY.SetPlayState(3)
 *   -> BQ.Enqueue(buf, 4096)                     (once, at boot)
 *
 * The real guest callback at img+0xeb500 mixes a block and tail-calls
 * Enqueue(cell, 0x3b2590, 0x1000); the fake callback below does exactly that
 * through the same vtable dispatch, so firing it is what the runtime's
 * pumpAudio() does.
 *
 *   node wasm_translator/test_opensl_audio.mjs
 */
import {
  installSceneOpenSL, SL_RESULT, SL_VTBL, SL_IID_GOT, SL_LOCATOR,
  SL_FALLBACK_FORMAT,
} from "./scene_opensl.mjs";
import {
  createAudioSink, PcmRing, AUDIO_STATE, WORKLET_SOURCE,
} from "./scene_audio.mjs";
import { audioPumpDue, nextAudioDue, audioFaultPolicy } from "./scene_runtime.mjs";

const U = (v) => BigInt.asUintN(64, BigInt(v || 0));
const H = (v) => "0x" + U(v).toString(16);
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++; else { fail++; process.exitCode = 1; }
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

// ---------------------------------------------------------------------------
// Fake guest engine (same shape the runtime hands to every shim)
// ---------------------------------------------------------------------------
function makeEnv(size = 0x00800000) {
  const buffer = new ArrayBuffer(size);
  const u8 = new Uint8Array(buffer);
  const dv = new DataView(buffer);
  const regs = Array.from({ length: 32 }, () => 0n);
  const e = {
    buffer, u8, dv,
    mem_read(addr, n) {
      addr = Number(addr); n = Number(n);
      if (!Number.isSafeInteger(addr) || addr < 0 || addr + n > size) return new Uint8Array(0);
      return u8.slice(addr, addr + n);
    },
    mem_write(addr, bytes) {
      const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (addr >= 0 && addr + b.length <= size) u8.set(b, addr);
    },
    reg_read_i64(r) { return regs[r] ?? 0n; },
    reg_write_i64(r, v) { regs[r] = BigInt.asIntN(64, BigInt(v)); },
  };
  let bump = 0x00100000;
  const alloc = (n) => {
    const p = bump;
    bump = (p + Math.max(16, (n + 15) & ~15)) & ~15;
    return p;
  };
  const put64 = (addr, v) => dv.setBigUint64(Number(addr), U(v), true);
  const put32 = (addr, v) => dv.setUint32(Number(addr), v >>> 0, true);
  const get64 = (addr) => Number(dv.getBigUint64(Number(addr), true));
  const get32 = (addr) => dv.getUint32(Number(addr), true);
  const registered = new Map();
  const byAddress = new Map();
  let nextTarget = 0x70000000;
  const register = (name, fn) => { registered.set(name, fn); return true; };
  const bindTarget = (name, fn) => {
    if (!byAddress.has(name)) {
      byAddress.set(name, { addr: nextTarget, fn });
      nextTarget += 8;
    }
    return byAddress.get(name).addr;
  };
  const PLT = new Map([[0x378910, "slCreateEngine"]]);
  // Extra host-callable guest addresses (0xeb500 = the engine's own callback).
  const guest = new Map();
  function hostCall(addr, ...args) {
    const a = Number(U(addr));
    for (let i = 0; i < 8; i++) regs[i] = U(args[i] ?? 0);
    if (guest.has(a)) return U(guest.get(a)(...args));
    const name = PLT.get(a) ||
      [...byAddress.values()].find((v) => v.addr === a)?.name;
    const fn = [...byAddress.values()].find((v) => v.addr === a)?.fn ||
      registered.get(name);
    if (!fn) throw new Error(`unbound host target ${H(a)} (${name || "?"})`);
    const result = U(fn(e));
    regs[0] = BigInt.asIntN(64, result);
    return result;
  }
  const call = (self, offset, ...args) =>
    hostCall(get64(get64(self) + offset), self, ...args);
  return { e, dv, put64, put32, get64, get32, alloc, register, bindTarget,
    hostCall, call, guest, registered, byAddress };
}

/** Build the engine's real SLDataLocator_AndroidSimpleBufferQueue + PCM format
 *  in guest memory and return the SLDataSource pointer. */
function makeDataSource(env, {
  locatorType = SL_LOCATOR.ANDROIDSIMPLEBUFFERQUEUE, numBuffers = 2,
  formatType = 2, channels = 2, milliHz = 44100000, bits = 16,
  container = 16, mask = 3, endian = 2,
} = {}) {
  const { alloc, put32 } = env;
  const locator = alloc(16);
  put32(locator, locatorType);
  put32(locator + 4, numBuffers);
  const format = alloc(32);
  put32(format, formatType);
  put32(format + 4, channels);
  put32(format + 8, milliHz);
  put32(format + 12, bits);
  put32(format + 16, container);
  put32(format + 20, mask);
  put32(format + 24, endian);
  const src = alloc(16);
  env.put64(src, locator);
  env.put64(src + 8, format);
  return src;
}

/** Install the shim and recreate the full guest OpenSL sequence.
 *  Returns everything a test needs. */
function bootOpenSL({ source, sourceOptions, onPcm, readGuest } = {}) {
  const env = makeEnv();
  const SRC = source === "null" ? 0
    : (source || makeDataSource(env, sourceOptions || {}));
  const freed = [];
  const events = [];
  const sl = installSceneOpenSL({
    engine: env.e,
    alloc: env.alloc,
    free: (a) => freed.push(Number(a)),
    register: env.register,
    bindTarget: env.bindTarget,
    onEvent: (v) => events.push(v),
    onPcm,
    readGuest,
    interfaceIds: {
      SL_IID_ENGINE: 0x00130000,
      SL_IID_PLAY: 0x00130010,
      SL_IID_ANDROIDSIMPLEBUFFERQUEUE: 0x00130020,
    },
  });
  // The engine's own guest callback (img+0xeb500): mix one 4096-byte block
  // into the static buffer, then tail-call Enqueue(cell, buffer, 4096).
  const BUF = 0x00400000;
  const SIZE = 4096;
  env.guest.set(0xeb500, () => {
    env.call(env.get64(BUF + 0x1000), SL_VTBL.BufferQueue.Enqueue, BUF, SIZE);
    return 0n;
  });
  // Boot sequence, argument for argument like img+0xeb544..0xeb744.
  const pEngineOut = 0x00200000, pMixOut = 0x00200010, pPlayerOut = 0x00200020;
  const pPlayOut = 0x00200030, pBqOut = 0x00200040;
  const pSinkLocator = 0x00200050, pSink = 0x00200060;
  env.put64(pSinkLocator, SL_LOCATOR.OUTPUTMIX);
  env.put32(pSinkLocator + 4, 0);
  env.put64(pSinkLocator + 8, 0);
  env.put64(pSink, pSinkLocator);
  env.put64(pSink + 8, 0);
  env.hostCall(0x378910, pEngineOut, 0, 0, 0, 0, 0);            // slCreateEngine
  const engine = env.get64(pEngineOut);
  env.call(engine, SL_VTBL.Object.Realize, 0);
  env.call(engine, SL_VTBL.Object.GetInterface, 0x00130000, pEngineOut + 8);
  const engineCell = env.get64(pEngineOut + 8);
  env.call(engineCell, SL_VTBL.Engine.CreateOutputMix, pMixOut, 0, 0, 0);
  env.call(env.get64(pMixOut), SL_VTBL.Object.Realize, 0);
  const playerOut = pPlayerOut;
  env.call(engineCell, SL_VTBL.Engine.CreateAudioPlayer,
    playerOut, SRC, pSink, 1, 0x00200100, 0x00200110);
  const player = env.get64(playerOut);
  env.call(player, SL_VTBL.Object.Realize, 0);
  env.call(player, SL_VTBL.Object.GetInterface, 0x00130010, pPlayOut);
  env.call(player, SL_VTBL.Object.GetInterface, 0x00130020, pBqOut);
  const playCell = env.get64(pPlayOut), bqCell = env.get64(pBqOut);
  env.call(bqCell, SL_VTBL.BufferQueue.RegisterCallback, 0xeb500, 0);
  env.call(playCell, SL_VTBL.Play.SetPlayState, 3);
  // Buffer-queue cell + buffer pointers live in the engine's static area.
  env.put64(BUF + 0x1000, bqCell);
  env.call(bqCell, SL_VTBL.BufferQueue.Enqueue, BUF, SIZE);                // boot enqueue
  return { env, sl, engine, player, playCell, bqCell, BUF, SIZE, freed, events, SRC };
}

const silence = (n) => new Uint8Array(n);
const ramp = (samples) => {
  const b = new Uint8Array(samples * 2);
  const dv = new DataView(b.buffer);
  for (let i = 0; i < samples; i++) dv.setInt16(i * 2, ((i % 400) - 200) * 101, true);
  return b;
};

// ---------------------------------------------------------------------------
// 1. Format capture from the engine's own SLDataSource
// ---------------------------------------------------------------------------
{
  const captured = [];
  const { sl, env, BUF, SIZE } = bootOpenSL({ onPcm: (bytes, fmt) => captured.push({ bytes, fmt }) });
  const q = sl.queueState();
  check("SLDataFormat_PCM parsed: 2 ch / 44 100 000 milliHz / 16 bits",
    q.format.numChannels === 2 && q.format.samplesPerSec === 44100 &&
    q.format.samplesPerSecMilliHz === 44100000 && q.format.bitsPerSample === 16,
    JSON.stringify(q.format));
  check("SLDataLocator_AndroidSimpleBufferQueue parsed: type 0x800007bd, numBuffers 2",
    q.format.locatorType === SL_LOCATOR.ANDROIDSIMPLEBUFFERQUEUE &&
    q.format.numBuffers === 2 &&
    q.format.formatType === 2 && q.format.containerSize === 16 &&
    q.format.channelMask === undefined && q.format.containerChannelMask === 3,
    JSON.stringify({ t: q.format.locatorType, n: q.format.numBuffers }));
  check("formatSource says 'parsed' and the queue identity is the real cell",
    q.formatSource === "parsed" && q.callback === U(0xeb500) &&
    q.callbackRegistered === true && q.cell === U(env.get64(BUF + 0x1000)),
    `cb=${H(q.callback)} registered=${q.callbackRegistered}`);
  check("buffer duration derives from size/format: 4096 B = 1024 frames = 23.22 ms",
    q.framesPerBuffer === 1024 && near(q.bufferDurationMs, 1024 / 44.1, 1e-6),
    `${q.framesPerBuffer} frames / ${q.bufferDurationMs.toFixed(3)} ms`);
  check("boot Enqueue captured one block through onPcm",
    captured.length === 1 && captured[0].bytes.length === SIZE &&
    captured[0].fmt.bitsPerSample === 16,
    `${captured.length} blocks, ${captured[0]?.bytes.length} bytes`);
  check("BQ RegisterCallback recorded cb/ctx and the player ignored them",
    env.get64(sl.queue.cell) !== 0 && q.context === U(0));
}

// ---- fallback when the data source is unparseable -------------------------
{
  const { sl } = bootOpenSL({ source: "null", onPcm: () => {} });
  const q = sl.queueState();
  check("NULL SLDataSource -> documented fallback (44100/16/stereo) and says so",
    q.formatSource.startsWith("fallback") &&
    q.format.samplesPerSec === SL_FALLBACK_FORMAT.samplesPerSec &&
    q.format.numChannels === SL_FALLBACK_FORMAT.numChannels &&
    q.format.bitsPerSample === SL_FALLBACK_FORMAT.bitsPerSample,
    q.formatSource);
  check("fallback still derives the real duration from the enqueued size",
    q.framesPerBuffer === 1024 && near(q.bufferDurationMs, 1024 / 44.1, 1e-6),
    `${q.bufferDurationMs.toFixed(3)} ms`);
}
{
  const { sl } = bootOpenSL({ sourceOptions: { channels: 0 } });
  check("implausible SLDataFormat_PCM (0 channels) is rejected, not believed",
    sl.queueState().formatSource.startsWith("fallback"),
    sl.queueState().formatSource);
}
{
  // mono / 48 kHz / 8-bit: duration must follow the *real* format
  const { sl, BUF, env } = bootOpenSL({
    sourceOptions: { channels: 1, milliHz: 48000000, bits: 8, container: 8, mask: 4 },
    onPcm: () => {},
  });
  env.call(env.get64(BUF + 0x1000), SL_VTBL.BufferQueue.Enqueue, BUF, 4096);
  const q = sl.queueState();
  check("mono/48 kHz/8-bit format parsed and paced from its own rate",
    q.format.numChannels === 1 && q.format.samplesPerSec === 48000 &&
    q.format.bitsPerSample === 8 && q.framesPerBuffer === 4096 &&
    near(q.bufferDurationMs, 4096 / 48, 1e-6),
    `${q.framesPerBuffer} frames / ${q.bufferDurationMs.toFixed(3)} ms`);
}

// ---------------------------------------------------------------------------
// 2. PCM copy + telemetry (bytes are read out of guest memory)
// ---------------------------------------------------------------------------
{
  const captured = [];
  const { env, sl, BUF, SIZE } = bootOpenSL({ onPcm: (b) => captured.push(new Uint8Array(b)) });
  const pcm = ramp(SIZE / 2);
  env.e.mem_write(BUF, pcm);
  env.call(env.get64(BUF + 0x1000), SL_VTBL.BufferQueue.Enqueue, BUF, SIZE);
  const copy = captured.at(-1);
  let identical = copy && copy.length === pcm.length;
  for (let i = 0; identical && i < pcm.length; i++) if (copy[i] !== pcm[i]) identical = false;
  check("Enqueue copies the guest block byte-for-byte into the sink", !!identical,
    `${copy?.length} bytes`);
  // Independent reference measurement of the same bytes.
  let nonzero = 0, sumSq = 0, n = 0;
  const dv = new DataView(pcm.buffer);
  for (let i = 0; i < pcm.length / 2; i++) {
    const v = dv.getInt16(i * 2, true) / 32768;
    if (v !== 0) nonzero++;
    sumSq += v * v;
    n++;
  }
  const refRms = Math.sqrt(sumSq / n), refRatio = nonzero / n;
  check("telemetry RMS / nonzero ratio match an independent measurement",
    near(sl.stats.pcmLastRms, refRms, 1e-12) &&
    near(sl.stats.pcmLastNonzeroRatio, refRatio, 1e-12) &&
    sl.stats.pcmSamples === 2 * n && sl.stats.pcmBytes === 4096 * 2,
    `rms=${sl.stats.pcmLastRms.toFixed(6)} ref=${refRms.toFixed(6)} ratio=${sl.stats.pcmLastNonzeroRatio.toFixed(3)}`);
  check("telemetry counts blocks, frames and keeps the buffer identity",
    sl.stats.pcmBlocks === 2 && sl.stats.pcmLastFrames === 1024 &&
    sl.queue.bufferPtr === BUF && sl.queue.bufferSize === SIZE,
    `blocks=${sl.stats.pcmBlocks} ptr=${H(sl.queue.bufferPtr)}`);
}
{
  const captured = [];
  const { env, sl, BUF, SIZE } = bootOpenSL({ onPcm: (b) => captured.push(b) });
  env.e.mem_write(BUF, silence(SIZE));
  env.call(env.get64(BUF + 0x1000), SL_VTBL.BufferQueue.Enqueue, BUF, SIZE);
  check("all-zero block reports rms 0 and nonzero ratio 0 (honest silence)",
    sl.stats.pcmLastRms === 0 && sl.stats.pcmLastNonzeroRatio === 0,
    `rms=${sl.stats.pcmLastRms}`);
}
{
  const captured = [];
  const { env, sl, BUF } = bootOpenSL({ onPcm: (b) => captured.push(b) });
  const before = captured.length;
  env.call(env.get64(BUF + 0x1000), SL_VTBL.BufferQueue.Enqueue, 0x7ffffff0, 4096); // outside memory
  check("unreadable buffer increments pcmReadFailures instead of throwing",
    sl.stats.pcmReadFailures === 1 && captured.length === before,
    `failures=${sl.stats.pcmReadFailures}`);
}

// ---------------------------------------------------------------------------
// 3. Ring buffer math
// ---------------------------------------------------------------------------
{
  const ring = new PcmRing({ channels: 2, capacityFrames: 1024 });
  const samples = new Int16Array([100, -100, 32767, -32768]);
  const frames = ring.write(new Uint8Array(samples.buffer));
  const out = ring.read(2);
  check("ring writes/reads interleaved stereo and converts to float32",
    frames === 2 && ring.availableFrames === 0 && out.length === 4 &&
    near(out[0], 100 / 32768, 1e-9) && near(out[1], -100 / 32768, 1e-9) &&
    near(out[2], 32767 / 32768, 1e-9) && near(out[3], -1, 1e-9),
    Array.from(out).join(","));
}
{
  const ring = new PcmRing({ channels: 1, capacityFrames: 100 });
  const rampFrames = (start, count) => {
    const b = new Uint8Array(count * 2);
    const dv = new DataView(b.buffer);
    for (let i = 0; i < count; i++) dv.setInt16(i * 2, start + i, true);
    return b;
  };
  ring.write(rampFrames(0, 150));
  const first = ring.read(1)[0] * 32768;
  check("ring overflow drops the oldest frames, keeps the newest",
    ring.availableFrames === 99,
    `available=${ring.availableFrames} dropped=${ring.droppedFrames}`);
  check("oldest surviving frame is frame 50 after a 150-frame overflow",
    Math.round(first) === 50 && ring.droppedFrames === 50,
    `first=${Math.round(first)} dropped=${ring.droppedFrames}`);
}
{
  const ring = new PcmRing({ channels: 1, capacityFrames: 16 });
  ring.write(new Uint8Array([255, 128, 0]), 8);
  const out = ring.read(3);
  check("8-bit PCM path converts unsigned bytes around 128",
    near(out[0], 127 / 128, 1e-9) && near(out[1], 0, 1e-12) && near(out[2], -1, 1e-9),
    Array.from(out).map((v) => v.toFixed(4)).join(","));
}

// ---------------------------------------------------------------------------
// 4. Sink is a construct-on-anywhere no-op without WebAudio
// ---------------------------------------------------------------------------
{
  const sink = createAudioSink({ sampleRate: 44100, channels: 2 });
  check("sink without AudioContext is inert but reports honestly",
    sink.state === AUDIO_STATE.UNAVAILABLE && sink.stats.reason === "no AudioContext in this realm",
    sink.state);
  const frames = sink.push(ramp(2048));
  const t = sink.telemetry();
  check("inert sink still records PCM in its ring (bytes/frames telemetry)",
    frames === 1024 && t.bytesFed === 4096 && t.framesFed === 1024 &&
    t.ringAvailableFrames === 1024 && t.state === AUDIO_STATE.UNAVAILABLE,
    `frames=${frames} bytes=${t.bytesFed}`);
  const ok = await sink.resume();
  check("resume() on an inert sink resolves false and does not throw", ok === false);
  sink.close();
}
{
  const sink = createAudioSink({ enabled: false });
  const frames = sink.push(ramp(2048));
  check("?audio=0 style disabled sink is a hard no-op",
    sink.state === AUDIO_STATE.OFF && frames === 0 &&
    sink.telemetry().bytesFed === 0, sink.state);
}
{
  // ScriptProcessor fallback with a fake AudioContext: exercises the same
  // postChunk counter the AudioWorklet path uses (a transferred ArrayBuffer
  // is detached on the sender side, which used to zero that counter).
  class FakeCtx {
    constructor() {
      this.state = "running"; this.sampleRate = 44100; this.currentTime = 0;
      this.destination = {}; this.processors = [];
    }
    async resume() { this.state = "running"; }
    createScriptProcessor(quantum, inCh, outCh) {
      const proc = { quantum, inCh, outCh, connect() {}, disconnect() {},
        onaudioprocess: null };
      this.processors.push(proc);
      return proc;
    }
    close() { this.state = "closed"; }
  }
  const ctx = new FakeCtx();
  const sink = createAudioSink({ sampleRate: 44100, channels: 2,
    audioContextCtor: function () { return ctx; } });
  const resumed = await sink.resume();
  const frames = sink.push(ramp(2048));
  const t = sink.telemetry();
  check("scriptprocessor fallback counts posted frames (transfer-safe counter)",
    resumed === true && frames === 1024 && t.worklet === "scriptprocessor" &&
    t.framesPosted === 1024 && t.bufferedFrames === 1024,
    `posted=${t.framesPosted} buffered=${t.bufferedFrames}`);
  sink.close();
  check("closed sink stops accepting new audio",
    sink.state === AUDIO_STATE.CLOSED && sink.push(ramp(2048)) === 0);
}
{
  check("worklet source registers a processor and never touches the network",
    /registerProcessor\(\s*["']pb-audio-sink["']/.test(WORKLET_SOURCE) &&
    !/import\s|fetch\(|https?:/.test(WORKLET_SOURCE));
}

// ---------------------------------------------------------------------------
// 5. Callback cadence (the real pacing helpers the pump uses)
// ---------------------------------------------------------------------------
{
  const durMs = 4096 / 4 / 44.1;               // 23.22 ms per 4096-byte block
  let now = 0, nextDue = 0, pumps = 0, minGap = Infinity, last = -Infinity;
  const frameMs = 1000 / 55;                   // ~55 fps rAF loop
  for (let t = 0; t < 1000; t += frameMs) {
    now = t;
    if (!audioPumpDue({ now, nextDue, durationMs: durMs })) continue;
    nextDue = nextAudioDue({ now, nextDue, durationMs: durMs });
    pumps++;
    if (last >= 0) minGap = Math.min(minGap, now - last);
    last = now;
  }
  check("wall-clock pacing yields ~43 callbacks per second at 23.22 ms/buffer",
    pumps >= 41 && pumps <= 44, `${pumps} pumps in 1000 simulated ms`);
  check("no two callbacks are closer than half a buffer (never a burst)",
    minGap >= durMs * 0.5 - 0.5, `min gap ${minGap.toFixed(2)} ms`);
  check("a long stall does not trigger catch-up burst",
    nextAudioDue({ now: 5000, nextDue: 100, durationMs: durMs }) >= 5000 + durMs * 0.5);
}
{
  const due = (bufferedFrames) => audioPumpDue({ sinkRunning: true, bufferedFrames,
    targetFrames: 2 * 1024, now: 1e9, nextDue: 1e9, durationMs: 23.22 });
  check("a running sink is fed by playback depth, not by wall clock",
    due(0) === true && due(2047) === true && due(2048) === false, "target 2048 frames");
}

// ---------------------------------------------------------------------------
// 6. Fault auto-disable policy
// ---------------------------------------------------------------------------
{
  const trap = new WebAssembly.RuntimeError("unreachable executed");
  const p1 = audioFaultPolicy(trap, 1);
  check("a guest trap disables the pump on the first occurrence",
    p1.disable === true && p1.fault === true, p1.reason);
  const p2 = audioFaultPolicy({ message: "oob", trap_pc: 0xeb510n }, 1);
  check("an error carrying trap_pc counts as a guest fault", p2.disable === true);
  const p3 = audioFaultPolicy(new Error("callback timed out"), 1);
  const p4 = audioFaultPolicy(new Error("callback timed out"), 2);
  const p5 = audioFaultPolicy(new Error("callback timed out"), 3);
  check("ordinary errors need 3 consecutive failures before disabling",
    !p3.disable && !p4.disable && p5.disable, JSON.stringify([p3, p4, p5]));
  const p6 = audioFaultPolicy(new Error("guest callback 0xeb500 (f_eb500) is not exported"), 1);
  check("a missing translated callback disables immediately (never a silent no-op)",
    p6.disable === true && p6.fault === true);
}

// ---------------------------------------------------------------------------
// 7. End-to-end: firing the guest callback grows enqueues and produces PCM
// ---------------------------------------------------------------------------
{
  const captured = [];
  const { env, sl, BUF, SIZE, bqCell } = bootOpenSL({
    onPcm: (b) => captured.push(new Uint8Array(b)),
  });
  const pcm = ramp(SIZE / 2);
  env.e.mem_write(BUF, pcm);
  const before = sl.stats.enqueues;
  // What runtime.pumpAudio() does: call the registered guest callback address.
  for (let i = 0; i < 5; i++) env.hostCall(Number(sl.queueState().callback), U(bqCell), U(0));
  check("five pumped callbacks produce five fresh Enqueues (queue keeps refilling)",
    sl.stats.enqueues === before + 5,
    `${before} -> ${sl.stats.enqueues}`);
  check("every pumped block reached the sink with real PCM",
    captured.length >= 6 && sl.stats.pcmBytes === captured.length * SIZE &&
    sl.stats.pcmLastRms > 0.01,
    `${captured.length} blocks, rms=${sl.stats.pcmLastRms.toFixed(4)}`);
  sl.noteCallbackFired();
  check("noteCallbackFired() is the only callback counter (model stays passive)",
    sl.stats.callbacksFired === 1);
  check("queueState() exposes everything the pump needs",
    ["callback", "context", "cell", "bufferDurationMs", "framesPerBuffer", "format"]
      .every((k) => k in sl.queueState()));
}

console.log(`\n${pass} PASS, ${fail} FAIL — scene_opensl/scene_audio audio capture`);
