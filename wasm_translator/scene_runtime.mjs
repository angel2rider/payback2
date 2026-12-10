/** One startup/runtime path for the statically translated Payback 2 engine.
 *
 * Both Node and the browser use this module.  It owns the full native boot
 * order recovered from port/src/main.c:
 *
 *   ELF PT_LOAD (with .bss) -> relocations -> .init_array ctors -> JNI_OnLoad
 *   -> seed PairIP anchors *after* JNI_OnLoad -> initializeNativeCode
 *   -> the five PaybackActivity lifecycle natives -> game thread/event loop.
 *
 * `createSceneRuntime(...)` returns an object with separated phases:
 *   boot()                async; normal init + lifecycle (no game-loop work)
 *   step()                only real engine work (thread/render) once available
 *   dispatchPointer/Key   feed the real GameActivity input bridge + looper
 *   stats / dispose       reporting and cleanup
 *
 * Strict mode (used by validate_scene_boot.mjs) throws on any unresolved guest
 * call with the guest address, host-call name, stage, traced PC and LR, rather
 * than silently returning zero.  Browser callers can leave it off.
 *
 * Browser-safe: no node: imports and no filesystem access.
 */
import { createHostAdapter, createEngine } from "./host_adapter.mjs";
import { installAllBridges } from "./browser_shim_registry.mjs";
import { AssetVFS } from "./asset_vfs.mjs";
import { buildFakeJniEnv, createJniShims, K_OBJ,
  JNI_FLOAT_RETURN_SLOTS, JNI_DOUBLE_RETURN_SLOTS } from "./jni_env_shim.mjs";
import { createPlatformShims } from "./platform_shims.mjs";
import { loadAndRelocate, readElfBindings } from "./elf_loader.mjs";
import { createMusicBridge } from "./music_bridge.mjs";

/** Guest-address layout.  All values are outside the ELF image (0..0x24da9f0)
 *  and outside the stack (0x0f000000..0x10000000). */
export const SCENE_LAYOUT = Object.freeze({
  env: 0x02800000,
  vm: 0x02800800,
  vtable: 0x02801000,
  vmVtable: 0x02801800,
  klass: 0x02802000,
  methodId: 0x02802080,
  assetManager: 0x02803000,
  assetVtable: 0x02803800,
  stringArena: 0x02860000,
  stringArenaSize: 0x00020000,
  fakeJniBase: 0x70000000,
  fakeVmBase: 0x70010000,
  refBase: 0x60200000,
  refStride: 0x10,
  refFirst: 0x40,
  pc: 0x06030000,               // written by translate_cfg.py --trace-pc

  looper: 0x02810000,
  window: 0x02820000,
  activity: 0x02830000,
  tlsBase: 0x0d000000,
  tlsSize: 0x00010000,
  errno: 0x0d001000,
  pipeBase: 0x02840000,
  stringScratch: 0x02850000,

  amHolder: 0x02880000,
  inputSurface: 0x60200040,     // jobject passed to onSurface* callbacks
  sFBase: 0x02890000,           // Bionic __sF: 3 × 0x98, outside the libc heap
  vfsBase: 0x02a00000,
  // Legacy path keeps the old PC-trace page at 0x06030000 clear.
  heapBase: 0x06400000,
  heapSize: 0x01000000,
  stackLow: 0x0f000000,
  sp: 0x10000000,
});

/** 384 MiB fixed-memory layout for the full scene ABI (scheduler-owned). */
export const SCENE_ABI_LAYOUT = Object.freeze({
  heapBase: 0x03000000,
  heapSize: 0x10000000,         // 256 MiB, shared with the libc asset allocator
  tlsBase: 0x13000000,
  tlsSize: 0x00040000,          // 12 threads × >=0x1000 stride
  stackLow: 0x14000000,
  sp: 0x17000000,               // dispatch region starts at/above 0x17000000
});

/** Translated internal functions reached through host_call (address -> export).
 *  The scene compiler adds exports as ranges grow; missing ones are reported,
 *  never treated as a successful no-op in strict mode. */
export const DEFAULT_INTERNAL_CALLS = Object.freeze({
  0xe60e8: "f_e60e8",           // PairIP oracle check, first consumer of [0x3b2120]
  0xe6b38: "f_e6b38",           // input-pump flag helper
  0xecf84: "f_ecf84",           // android_main event loop / game thread
  0x320334: "f_320334",        // game pthread entry (started by real pthread_create)
  0x31f290: "f_31f290",        // GameActivity_onCreate
  0x37ac40: "f_31f290",        // its PLT stub
  0xeb1f0: "f_eb1f0",          // renderer (only when the engine itself calls it)
  0x1160e4: "f_1160e4",        // scene renderer
  0x31d8b0: "f_31d8b0",        // Game SDK pre-call (vtable slot 0x320)
  0xea384: "f_ea384",          // GameActivity input pump -> input bridge overrides
});

/** Oracle GOT holes are recovered by elf_loader.readElfBindings()
 *  (ORACLE_GOT_SLOTS in relocate.mjs); no duplicate table lives here. */

const u64 = (v) => BigInt.asUintN(64, BigInt(v || 0));
const num = (v) => Number(BigInt.asIntN(64, BigInt(v || 0)));
const asView = (v) => {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  throw new TypeError("expected ArrayBuffer or typed array");
};

export class UnknownGuestCallError extends Error {
  constructor(info) {
    const loc = `addr=0x${info.addr.toString(16)} name=${info.name || "?"} ` +
      `stage=${info.stage} pc=${info.pc} lr=${info.lr} x0=0x${info.x0}`;
    super(`unresolved guest host_call: ${loc}${info.detail ? ` (${info.detail})` : ""}`);
    this.name = "UnknownGuestCallError";
    Object.assign(this, info);
  }
}

/** Raised when the single-realm (non-thread) ABI reaches pthread_cond_wait.
 *  This is the exact point where a native condition wait requires the shared-
 *  memory / JSPI thread runtime; it must never be silently treated as a no-op. */
export class ConditionWaitError extends Error {
  constructor(info) {
    super(`sync ABI reached pthread_cond_wait: stage=${info.stage} ` +
      `caller=${info.caller} pc=${info.pc} cond=0x${info.cond} mutex=0x${info.mutex}`);
    this.name = "ConditionWaitError";
    Object.assign(this, info);
  }
}

/** Diagnostic-export prefixes emitted by instrumented translations
 *  (translate_cfg.py PB_CFG_COVER -> cov_*, PB_CFG_INDWATCH -> indw_*,
 *  PB_CFG_WATCH -> watch_/watchlr_/watchx0_/watchx8_/watchx14_/watchx25_*).
 *  Instrumented modules are valid for coverage tooling but are refused in
 *  production by default; `opts.allowInstrumented === true` is the only bypass. */
export const INSTRUMENTED_EXPORT_PREFIXES = Object.freeze([
  "cov_", "indw_", "pb_instrumented",
  "watch_", "watchlr_", "watchx0_", "watchx8_", "watchx14_", "watchx25_",
]);

/** Bounded caps for the instrumentation record: a hostile module cannot
 *  inflate stats/provenance with an unbounded name list. */
const INSTRUMENTATION_MAX_NAMES = 32;
const INSTRUMENTATION_NAME_MAX_LEN = 128;

/** The instrumentation prefix an exported symbol name carries, or null. */
export function instrumentedExportPrefix(name) {
  if (typeof name !== "string") return null;
  for (const p of INSTRUMENTED_EXPORT_PREFIXES) if (name.startsWith(p)) return p;
  return null;
}

/** Scan `WebAssembly.Module.exports(module)` output for diagnostic exports.
 *  Pure and bounded; returns a JSON-safe summary for stats/provenance. */
export function scanInstrumentation(moduleExports, { allowInstrumented = false } = {}) {
  const list = Array.isArray(moduleExports) ? moduleExports : [];
  const counts = Object.create(null);
  for (const p of INSTRUMENTED_EXPORT_PREFIXES) counts[p] = 0;
  const names = [];
  let instrumentedExports = 0;
  let namesTruncated = false;
  for (const entry of list) {
    const name = typeof entry?.name === "string" ? entry.name : "";
    const prefix = instrumentedExportPrefix(name);
    if (!prefix) continue;
    instrumentedExports++;
    counts[prefix]++;
    if (names.length < INSTRUMENTATION_MAX_NAMES) {
      names.push({
        name: name.length > INSTRUMENTATION_NAME_MAX_LEN
          ? name.slice(0, INSTRUMENTATION_NAME_MAX_LEN) + "…" : name,
        kind: typeof entry?.kind === "string" ? entry.kind : null,
        prefix,
      });
    } else {
      namesTruncated = true;
    }
  }
  return {
    instrumented: instrumentedExports > 0,
    allowed: instrumentedExports === 0 || allowInstrumented === true,
    allowInstrumented: allowInstrumented === true,
    totalExports: list.length,
    instrumentedExports,
    counts: { ...counts },
    names,
    namesTruncated,
    maxNames: INSTRUMENTATION_MAX_NAMES,
    prefixes: [...INSTRUMENTED_EXPORT_PREFIXES],
  };
}

/** Raised when an instrumented module is used without allowInstrumented===true. */
export class InstrumentedModuleError extends Error {
  constructor(instrumentation) {
    const found = Object.entries(instrumentation?.counts || {})
      .filter(([, n]) => n > 0).map(([p, n]) => `${p}=${n}`).join(", ");
    super(
      `refusing instrumented scene.wasm: ${instrumentation?.instrumentedExports ?? 0} ` +
      `diagnostic export(s) [${found}]; instrumented builds ` +
      `(${INSTRUMENTED_EXPORT_PREFIXES.join("/")}*) are not production-safe. ` +
      `Rebuild a clean module or pass allowInstrumented===true ` +
      `(opts.allowInstrumented; browser ?allowInstrumented=1; ` +
      `validate_scene_boot PB_ALLOW_INSTRUMENTED=1).`);
    this.name = "InstrumentedModuleError";
    this.instrumentation = instrumentation;
  }
}

class BudgetError extends Error {
  constructor(label) {
    super(`${label} host-call budget exhausted`);
    this.name = "BudgetError";
  }
}

/** Native pb_call8 passes 8 i64 words: env, activity, game, a0..a3, trailing 0. */
const LIFECYCLE = Object.freeze([
  ["onStartNative", "f_31d0a8", [0n, 0n, 0n, 0n, 0n]],
  ["onResumeNative", "f_31d0c0", [0n, 0n, 0n, 0n, 0n]],
  ["onWindowFocusChangedNative", "f_31d1dc", [1n, 0n, 0n, 0n, 0n]],
  ["onSurfaceCreatedNative", "f_31d1fc", [0n, 0n, 0n, 0n, 0n]],
  ["onSurfaceChangedNative", "f_31d264", [0n, 0n, 0n, 0n, 0n]],
]);

/** Pacing predicate for the audio pump.  Pure so the unit test can drive it
 *  with a fake clock instead of a live engine:
 *   - sink running: feed by playback depth, not by wall clock (the AudioContext
 *     clock is the only honest "how much is left" signal);
 *   - sink not running (no gesture yet / no AudioContext): one block per
 *     buffer duration of wall clock. */
export function audioPumpDue({
  now = 0, nextDue = 0, durationMs = 23.22, sinkRunning = false,
  bufferedFrames = 0, targetFrames = 0,
} = {}) {
  if (sinkRunning) return bufferedFrames < targetFrames;
  return Number(now) + 0.5 >= Number(nextDue || 0);
}

/** Next wall-clock deadline for the pump.  Steady state keeps the phase (one
 *  buffer per duration, no drift), while a stall longer than one buffer
 *  restarts from `now` so a backgrounded tab never bursts on return. */
export function nextAudioDue({ now = 0, nextDue = 0, durationMs = 23.22 } = {}) {
  const dur = Number(durationMs) > 0 ? Number(durationMs) : 23.22;
  const t = Number(now) || 0;
  const prev = Number(nextDue) || 0;
  if (!prev || t - prev > dur) return t + dur;
  return prev + dur;
}

/** Fault policy for one failed guest callback.  A real guest fault (trap /
 *  unreachable / bad memory access) disables the pump immediately; anything
 *  else has to fail three times in a row. */
export function audioFaultPolicy(error, consecutiveErrors = 1) {
  const message = error && error.message ? error.message : String(error ?? "");
  const fault = (typeof WebAssembly !== "undefined" && error instanceof WebAssembly.RuntimeError) ||
    (error && error.trap_pc != null) ||
    /unreachable|out of bounds|trap|memory access|not exported/i.test(message);
  if (fault) return { fault: true, disable: true, reason: `guest fault: ${message}` };
  if (consecutiveErrors >= 3) {
    return { fault: false, disable: true,
      reason: `${consecutiveErrors} consecutive callback errors: ${message}` };
  }
  return { fault: false, disable: false, reason: null };
}

/**
 * @param {object} opts
 * @param {ArrayBuffer|Uint8Array} opts.wasmBytes translated engine module
 * @param {ArrayBuffer|Uint8Array} opts.elfBytes  libpayback2.so
 * @param {object} [opts.symbolMap] address(name) -> name map
 * @param {object} [opts.aliasMap]  oracle-hole PLT address -> name map
 * @param {import('./asset_vfs.mjs').AssetVFS} [opts.vfs] prefetched asset VFS
 * @param {object|null} [opts.gl] injected WebGL2 context (browser)
 * @param {boolean} [opts.strict] fail on unknown guest calls
 * @param {boolean} [opts.installBridges] install GLES/math/input bridges (default true)
 * @param {Function} [opts.fetchImpl] file-backed fetch for Node bridge loading
 * @param {string|URL} [opts.webUrl] base URL for bridge scripts
 * @param {object} [opts.internalCalls] extra address -> export name/function map
 * @param {object} [opts.layout] guest layout overrides
 * @param {boolean} [opts.allowInstrumented] allow diagnostic cov_/indw_/watch_*
 *   exports; `=== true` is the ONLY bypass of the production instrumentation
 *   guard.  Bounded details are recorded in stats.instrumentation regardless.
 * @param {string} [opts.musicSrc] served URL of the bundled music track
 *   (default `audio/music.m4a` under opts.webUrl)
 * @param {Function} [opts.audioFactory] injected HTMLAudioElement factory for
 *   the music bridge (tests); browser default is `new Audio(src)`
 * @param {boolean} [opts.musicPlaylists=true] expose the bundled track as one
 *   Android-style MediaStore playlist so the guest music options can select it
 */
export async function createSceneRuntime(opts = {}) {
  if (!opts.wasmBytes || !opts.elfBytes) {
    throw new TypeError("createSceneRuntime needs wasmBytes and elfBytes");
  }
  let L = { ...SCENE_LAYOUT, ...(opts.layout || {}) };
  const strict = !!opts.strict;
  // FPS A/B tunables (see docs/verification/FPS_ROOT_CAUSE_AB.md). Quantum
  // defaults to the measured baseline (4096 CFG blocks/yield). callTraceMode
  // "on" (default) records every host call into the ring + per-thread
  // lastHost + bootCalls + uniqueNames exactly as before; "off" skips all
  // recording (callCount/exportCallIndex counters still advance); "sample16"
  // records every 16th call (boot-stage calls always recorded). Diagnostic
  // only via run_v2 ?telemetry= unless a caller passes opts explicitly.
  const callTraceMode = (opts.callTraceMode === "off" || opts.callTraceMode === "sample16")
    ? opts.callTraceMode : "on";
  const audioTelemetryLight = opts.audioTelemetryLight === true;
  const internalCalls = { ...DEFAULT_INTERNAL_CALLS, ...(opts.internalCalls || {}) };
  const stats = {
    stages: [], calls: [], bootCalls: [], callCount: 0, uniqueNames: new Set(), logs: [],
    errors: [], warnings: [], missingExports: [], unresolved: [], conditions: [],
    pc: "0x0", game: 0n, lifecycle: [], threads: [], renderCalls: 0,
    assetMisses: 0, inputEvents: 0, stage: "create",
    // Asset byte flow.  Two counters are enough to answer "is the guest still
    // pulling data out of the VFS" for any phase - which is how the in-match
    // music question gets settled without guessing at the mixer again.
    assetReadCalls: 0, assetReadBytes: 0,
    wakeups: 0, polls: 0, looperEvents: 0, presents: 0,
    pipe: { writes: 0, reads: 0, registeredWrites: 0, gameThreadReads: 0,
      sampleCount: 0, samples: [], fds: [] },
    looper: { polls: 0, events: 0, gameThreadPolls: 0, gameThreadEvents: 0,
      sampleCount: 0, registered: [], samples: [] },
    input: { pointer: 0, key: 0, looperQueued: 0, motionConsumed: 0,
      keyConsumed: 0, dispatchCount: 0, clearCount: 0, swapCount: 0,
      gameClearCount: 0, dispatches: [], clears: [], gameClears: [], swaps: [] },
    joins: [], spawns: [], openSLEvents: [],
    // Bounded instrumentation scan (see scanInstrumentation); null until the
    // module is compiled.  Clean modules record an empty, instrumented:false scan.
    instrumentation: null,
    quantum: opts.quantum ?? 4096, callTraceMode, audioTelemetryLight,
  };
  // Native SYS_gettid is never 0, and must stay distinct from pthread handles.
  const threadTids = new Map();
  let nextTid = 0x100;
  const tidFor = (key) => {
    if (!threadTids.has(key)) threadTids.set(key, nextTid++);
    return threadTids.get(key);
  };
  const errnoWrite = (engine, code) => {
    const ptr = Number(errnoFor(engine));
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, code, true);
    engine.mem_write(ptr, b);
  };

  const MAX_SAMPLES = 256;
  const MAX_CALLS = 8192;
  // Host-call trace ring (audit R4.2 finding F3/H3): a true ring buffer with
  // preallocated, reused slots instead of a per-call object allocation plus
  // an O(MAX_CALLS) Array.shift() on every call once full. stats.calls is a
  // read-only chronological view over the ring (oldest -> newest), so all
  // existing readers (slice(-N) tails, filter/map, for-of, length, numeric
  // indexing, JSON) keep exactly their previous observable semantics; only
  // the storage and the hot-path cost change. Diagnostic reads materialise
  // a snapshot array on demand -- recordCall never does.
  const callRing = new Array(MAX_CALLS);
  for (let i = 0; i < MAX_CALLS; i++) {
    callRing[i] = { addr: 0, name: null, pc: null, stage: null, caller: null,
      threadTag: null, callIndex: 0 };
  }
  let callRingHead = 0; // next slot to write; oldest live slot once full
  let callRingLen = 0;
  const callAt = (i) => callRing[(callRingLen < MAX_CALLS ? i : callRingHead + i) % MAX_CALLS];
  const callSnapshot = () => {
    const out = new Array(callRingLen);
    for (let i = 0; i < callRingLen; i++) out[i] = callAt(i);
    return out;
  };
  const isCallIndex = (prop) => typeof prop === "string" && prop !== "" &&
    String(Number(prop)) === prop && Number.isInteger(Number(prop)) && Number(prop) >= 0;
  stats.calls = new Proxy([], {
    get(target, prop) {
      if (prop === "length") return callRingLen;
      if (prop === Symbol.iterator) {
        return function* () { for (let i = 0; i < callRingLen; i++) yield callAt(i); };
      }
      if (isCallIndex(prop)) {
        const i = Number(prop);
        return i < callRingLen ? callAt(i) : undefined;
      }
      const value = target[prop];
      if (typeof value === "function" && prop !== "constructor") {
        // Read methods (slice/map/filter/at/...) delegate to a chronological
        // snapshot, so they return plain arrays with the old ordering.
        return (...args) => callSnapshot()[prop](...args);
      }
      return value;
    },
    has(target, prop) {
      if (prop === "length") return true;
      if (isCallIndex(prop)) return Number(prop) < callRingLen;
      return Reflect.has(target, prop);
    },
    ownKeys() {
      const keys = ["length"];
      for (let i = 0; i < callRingLen; i++) keys.push(String(i));
      return keys;
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === "length") {
        return { value: callRingLen, writable: true, enumerable: false, configurable: false };
      }
      if (isCallIndex(prop) && Number(prop) < callRingLen) {
        return { value: callAt(Number(prop)), writable: true, enumerable: true, configurable: true };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    set() { return false; },
  });
  const BOOT_STAGES = new Set(["ctors", "jni_onload", "anchors", "initialize", "lifecycle"]);
  const pushSample = (array, value, counterPath) => {
    const parts = counterPath.split(".");
    let obj = stats;
    for (const p of parts.slice(0, -1)) obj = obj[p];
    obj[parts[parts.length - 1]] = (obj[parts[parts.length - 1]] || 0) + 1;
    // Rolling window: a fast render must not pin the first 256 empty clears.
    if (array.length >= MAX_SAMPLES) array.shift();
    array.push(value);
  };

  let errorSeq = 0;
  const recordError = (info) => {
    const entry = { seq: ++errorSeq, ...info };
    stats.errors.push(entry);
    return entry;
  };
  let stage = "create";
  let currentExport = null;
  let exportCallIndex = 0;
  const setStage = (name) => {
    stage = name;
    stats.stage = name;
    if (stats.stages[stats.stages.length - 1] !== name) stats.stages.push(name);
  };
  let activeTag = null;
  // Direct thread-record lookup (audit H3 follow-up): recordCall runs at
  // ~100k calls/s in-match, so the per-call stats.threads.find scan is
  // replaced by a Map keyed by thread id plus a last-current-thread cache.
  // noteThread() populates the Map with the same record objects that live in
  // stats.threads, so entry/status mutations stay visible through both.
  const threadRecById = new Map();
  let cachedThreadId = null;
  let cachedThreadRec = null;
  const recForCurrentThread = () => {
    if (!currentThread) return null;
    const id = String(currentThread.id);
    if (id === cachedThreadId && cachedThreadRec) return cachedThreadRec;
    let rec = threadRecById.get(id);
    if (!rec) {
      rec = stats.threads.find((t) => t.id === id) || null;
      if (rec) threadRecById.set(id, rec);
    }
    if (rec) { cachedThreadId = id; cachedThreadRec = rec; }
    return rec;
  };
  const threadTagOf = () => {
    // The actual thread identity wins: a callMain/activeTag may still be
    // suspended while a child instance dispatches a host call.
    if (currentThread) {
      const rec = recForCurrentThread();
      return rec?.entry || `thread:${currentThread.id}`;
    }
    return activeTag || currentExport || null;
  };
  const recordCall = (addr, name, pc, engine) => {
    stats.callCount++;
    const callIndex = ++exportCallIndex;
    // Telemetry ceiling experiment (FPS_ROOT_CAUSE_AB): "off" records
    // nothing (counters above still advance); "sample16" records every
    // 16th call plus every boot-stage call. Default "on" is unchanged.
    if (callTraceMode === "off") return;
    if (callTraceMode === "sample16" && callIndex % 16 !== 0 && !BOOT_STAGES.has(stage)) return;
    const thread = recForCurrentThread();
    // Reuse the ring slot in place: no per-call allocation, no shift/memmove.
    // A slot object is overwritten once the ring wraps (MAX_CALLS calls
    // later), so retained references are only valid within the live window;
    // bootCalls (below) and thread.lastHost take their own copies.
    const call = callRing[callRingHead];
    call.addr = Number(addr);
    call.name = name;
    call.pc = pc;
    call.stage = stage;
    call.caller = currentExport;
    call.threadTag = thread ? thread.entry || `thread:${thread.id}` : threadTagOf();
    call.callIndex = callIndex;
    callRingHead++;
    if (callRingHead >= MAX_CALLS) callRingHead = 0;
    if (callRingLen < MAX_CALLS) callRingLen++;
    // Keep the last call even when a busy thread fills the shared trace while
    // this thread is suspended inside a host import. The per-thread object
    // is allocated once and mutated in place (bounded allocation).
    if (thread) {
      const lastHost = thread.lastHost || (thread.lastHost = {});
      lastHost.addr = call.addr;
      lastHost.name = call.name;
      lastHost.pc = call.pc;
      lastHost.stage = call.stage;
      lastHost.caller = call.caller;
      lastHost.threadTag = call.threadTag;
      lastHost.callIndex = call.callIndex;
      lastHost.lr = "0x" + u64(engine.reg_read_i64(30)).toString(16);
      lastHost.x0 = "0x" + u64(engine.reg_read_i64(0)).toString(16);
    }
    // Preserve boot-order evidence even after a long render fills the tail.
    // A copy is pushed because the ring slot will be reused and mutated.
    if (BOOT_STAGES.has(stage) && stats.bootCalls.length < 2048) stats.bootCalls.push({ ...call });
    if (name) stats.uniqueNames.add(name);
  };
  const pcHex = (view) => {
    if (!view || L.pc + 8 > view.byteLength) return "0x0";
    try { return "0x" + view.getBigUint64(L.pc, true).toString(16); } catch { return "0x0"; }
  };
  // Full scene ABI emits a per-instance exported `guest_pc` global; the legacy
  // build only has the shared memory trace page at 0x06030000.
  let currentThread = null;
  const pcOf = () => {
    const exports = currentThread?.raw || currentThread?.instance?.exports;
    if (exports?.guest_pc) return "0x" + u64(exports.guest_pc.value).toString(16);
    if (threadMode === "scene_threads" && threads?.main?.raw?.guest_pc) {
      return "0x" + u64(threads.main.raw.guest_pc.value).toString(16);
    }
    return pcHex(dv);
  };

  // ---- ABI choice happens before instantiation -----------------------------
  // Scene ABI modules import env.memory/env.yield; they must run ONLY through
  // the shared scheduler (one instance per native thread, one ordinary
  // WebAssembly.Memory).  Legacy modules instantiate exactly once here.
  let adapter = null;
  let dispatch = () => { throw new Error("host_call before runtime is ready"); };
  const host = (...args) => dispatch(...args);
  const module = await WebAssembly.compile(asView(opts.wasmBytes));
  // ---- production instrumentation guard -----------------------------------
  // An instrumented build (cov_*/indw_*/watch_* diagnostic exports emitted by
  // translate_cfg.py) must never silently boot in production.
  // opts.allowInstrumented === true is the ONLY bypass; the bounded scan is
  // recorded in stats.instrumentation regardless.  Clean modules are unaffected.
  const allowInstrumented = opts.allowInstrumented === true;
  const instrumentation = scanInstrumentation(WebAssembly.Module.exports(module),
    { allowInstrumented });
  stats.instrumentation = instrumentation;
  if (!instrumentation.allowed) throw new InstrumentedModuleError(instrumentation);
  const imports = WebAssembly.Module.imports(module);
  const hasImport = (name, kind) => imports.some((i) =>
    i.module === "env" && i.name === name && i.kind === kind);
  stats.abi = {
    sharedMemory: hasImport("memory", "memory"),
    yield: hasImport("yield", "function"),
    dispatch: hasImport("dispatch", "function"),
  };
  const wantsSceneAbi = stats.abi.sharedMemory || stats.abi.yield;
  if (wantsSceneAbi && !opts.layout) Object.assign(L, SCENE_ABI_LAYOUT);
  stats.layout = L;
  let threads = null;
  let threadMode = "legacy-sync";
  let instance, ex, memory, engineInstance, threadEngine = null, opensl = null;
  const noteThread = (t, phase, extra = {}) => {
    if (!t) return null;
    const id = String(t.id);
    let rec = stats.threads.find((x) => x.id === id);
    if (!rec) { rec = { id, phases: [] }; stats.threads.push(rec); }
    threadRecById.set(id, rec);
    // Phase names stay plain: validate_scene_boot.mjs matches them with
    // phases.includes("spawn"/"exit"), and suffixing a timestamp onto the string
    // silently hid the game thread from the gate, which then reported a lifecycle
    // timeout rather than a phase-format error.  Timings live beside them in
    // phaseMs, which is what the race diagnosis needs anyway.
    if (!rec.phases.includes(phase)) {
      rec.phases.push(phase);
      if (!rec.phaseMs) rec.phaseMs = {};
      rec.phaseMs[phase] = Math.round(performance.now());
    }
    if (t.tls != null) rec.tls = "0x" + BigInt(t.tls).toString(16);
    if (t.stack) {
      rec.stack = {
        base: "0x" + BigInt(t.stack.base).toString(16),
        top: "0x" + BigInt(t.stack.top).toString(16),
        size: Number(t.stack.size),
        slot: t.stack.slot ?? null,
      };
    }
    if (t.status) rec.status = t.status;
    if (t.kind) rec.kind = t.kind;
    Object.assign(rec, extra);
    return rec;
  };

  if (wantsSceneAbi) {
    if (!stats.abi.sharedMemory || !stats.abi.yield) {
      throw new Error("incomplete scene ABI: both env.memory and env.yield are required");
    }
    let threadsMod;
    try { threadsMod = await import("./scene_threads.mjs"); }
    catch (e) {
      throw new Error(`scene ABI requires scene_threads.mjs: ${e.message}`);
    }
    if (typeof threadsMod.createSceneThreads !== "function") {
      throw new Error("scene_threads.mjs does not export createSceneThreads");
    }
    memory = opts.sharedMemory || new WebAssembly.Memory({ initial: 6144, maximum: 6144 });
    threads = await threadsMod.createSceneThreads({
      module, memory, createEngine,
      hostCall: (thread, ...regs) => hostForThread(thread, ...regs),
      stackBase: opts.stackBase ?? L.stackLow,
      stackSize: opts.stackSize ?? 0x00400000, // 4 MiB × 12 => 0x14000000..0x17000000
      tlsBase: opts.tlsBase ?? L.tlsBase,
      tlsStride: opts.tlsStride ?? 0x1000,
      quantum: opts.quantum ?? 4096,
      onError: (err, t, phase) => {
        const pc = t?.raw?.guest_pc ? "0x" + u64(t.raw.guest_pc.value).toString(16) : pcOf();
        const trapPc = t?.raw?.trap_pc ? "0x" + u64(t.raw.trap_pc.value).toString(16)
          : (err?.trap_pc != null ? "0x" + u64(err.trap_pc).toString(16) : null);
        recordError({ stage, name: phase || "threads",
          threadId: t?.id != null ? String(t.id) : null,
          pc, trapPc, message: err?.message || String(err) });
      },
      onThread: (t, phase) => noteThread(t, phase || "unknown"),
    });
    threadMode = "scene_threads";
    stats.threadMode = threadMode;
    stats.sceneThreadsModule = threadsMod;
    instance = threads.main.instance;
    ex = threads.main.raw || instance.exports;
    memory = instance.exports.memory || memory;
    threadEngine = threads.main.engine;
    engineInstance = instance;
  } else {
    if (opts.threads === true) {
      throw new Error("scene_threads requested but module has no scene ABI imports");
    }
    const envImports = { host_call: host };
    instance = await WebAssembly.instantiate(module, { env: envImports });
    ex = instance.exports;
    memory = ex.memory;
    if (!memory || !ex.g31) {
      throw new Error("translated module must export memory and g31");
    }
    // Keep live global bindings: a Proxy overrides only `memory`.
    engineInstance = {
      exports: new Proxy(ex, {
        get(target, prop, receiver) {
          return prop === "memory" ? memory : Reflect.get(target, prop, receiver);
        },
      }),
    };
  }
  const dv = new DataView(memory.buffer);

  // ---- allocator: replaced by scene_libc when that helper is available ----
  // Legacy fallback is a bounded bump allocator: never cycles back over a
  // live heap, which would silently corrupt jstrings/GL buffers.
  let heap = L.heapBase;
  const bumpAlloc = (n) => {
    const size = Math.max(16, (Number(n) + 15) & ~15);
    if (heap + size > L.heapBase + L.heapSize) {
      throw new Error("guest heap exhausted; scene_libc allocator required");
    }
    const p = heap;
    heap += size;
    return p;
  };
  let allocator = bumpAlloc;
  const alloc = (n) => allocator(n);

  adapter = createHostAdapter(engineInstance, { ...(opts.symbolMap || {}), ...(opts.aliasMap || {}) }, {
    engine: threadEngine || undefined,
    alloc,
    onError: (name, err) => {
      recordError({ stage, name, message: err?.message || String(err) });
    },
    unknown: (addr, engine, name) => {
      const info = {
        addr: Number(u64(addr)), name, stage, pc: pcOf(),
        caller: currentExport, callIndex: exportCallIndex,
        lr: "0x" + u64(engine.reg_read_i64(30)).toString(16),
        x0: u64(engine.reg_read_i64(0)).toString(16),
        detail: "no registered platform/JNI/asset shim",
      };
      stats.unresolved.push(info);
      if (strict) throw new UnknownGuestCallError(info);
      stats.warnings.push(`unresolved 0x${info.addr.toString(16)} (${name || "?"})`);
      return 0n;
    },
  });
  // Recover PLT target addresses for imports missing from symbol_map.json
  // (malloc/free/strdup/pthread_create are PairIP oracle holes).
  const elfBindings = readElfBindings(opts.elfBytes);
  Object.assign(adapter.symbolMap, elfBindings.pltAliases);
  stats.pltAliases = Object.keys(elfBindings.pltAliases).length;

  adapter.register("_Znwm", (e) => alloc(e.reg_read_i64(0)));
  adapter.register("_Znam", (e) => alloc(e.reg_read_i64(0)));
  adapter.register("_ZdlPv", () => 0n);
  adapter.register("_ZdaPv", () => 0n);
  adapter.register("malloc", (e) => alloc(e.reg_read_i64(0)));
  adapter.register("free", () => 0n);
  // port/src/shims.c shim_syscall(): SYS_gettid=178 is a real per-thread id;
  // every other number sets ENOSYS and returns -1.
  adapter.register("syscall", (e) => {
    const nr = num(e.reg_read_i64(0));
    if (nr === 178) {
      const key = currentThread?.id != null ? `t${currentThread.id}` : "main";
      return BigInt(tidFor(key));
    }
    errnoWrite(e, 38); // ENOSYS
    return -1n;
  });
  adapter.register("nice", () => 0n);
  adapter.register("strerror_r", (e) => {
    const err = num(e.reg_read_i64(0));
    const buf = num(e.reg_read_i64(1));
    const n = num(e.reg_read_i64(2));
    const messages = { 38: "Function not implemented", 22: "Invalid argument",
      2: "No such file or directory", 13: "Permission denied" };
    const text = propBytes.encode(messages[err] ?? "Unknown error");
    if (buf && n > 0) {
      e.mem_write(buf, text.subarray(0, Math.min(text.length, n - 1)));
      e.mem_write(buf + Math.min(text.length, n - 1), new Uint8Array(1));
      return BigInt(buf); // GNU variant returns char*
    }
    return 0n;
  });
  // port/src/shims.c shim_getauxval(): no Linux auxv is available, returns 0
  // for every type (including AT_HWCAP=16 read by the first constructor).
  adapter.register("getauxval", () => 0n);
  // port/src/shims.c shim_sysconf(): Linux/bionic numbering, -1 default.
  // Bionic uint32_t arc4random(void): no arguments, full 32-bit entropy.
  // WebCrypto is available in both current Node and browsers; no seed, no
  // Math.random fallback, no network.  Injection is for deterministic tests.
  const randomU32 = (() => {
    if (typeof opts.randomU32 === "function") {
      return () => Number(opts.randomU32()) >>> 0;
    }
    const webCrypto = globalThis.crypto;
    if (!webCrypto || typeof webCrypto.getRandomValues !== "function") {
      throw new Error("arc4random requires WebCrypto getRandomValues (or opts.randomU32)");
    }
    const word = new Uint32Array(1);
    return () => { webCrypto.getRandomValues(word); return word[0] >>> 0; };
  })();
  adapter.register("arc4random", () => BigInt(randomU32()));
  adapter.register("sysconf", (e) => {
    const name = Number(BigInt.asUintN(32, e.reg_read_i64(0)));
    switch (name) {
      case 39: return 16384n;       // _SC_PAGESIZE
      case 96: case 97: return 8n;  // _SC_NPROCESSORS_CONF / ONLN
      case 98: return 1048576n;     // _SC_PHYS_PAGES
      case 4: return 1024n;         // _SC_OPEN_MAX
      default: return -1n;
    }
  });
  // port/src/shims.c shim_system_property_get(): ro.arch is deliberately
  // empty (native's proven-safe ctor path); the rest are standard values.
  const androidProps = {
    "ro.arch": "",
    "ro.product.cpu.abi": "arm64-v8a",
    "ro.product.cpu.abilist": "arm64-v8a,armeabi-v7a,armeabi",
    "ro.product.model": "Mac", "ro.product.manufacturer": "Apple",
    "ro.product.brand": "apple", "ro.product.name": "mac",
    "ro.product.device": "mac", "ro.build.version.sdk": "34",
    "ro.build.version.release": "14", "ro.build.version.codename": "REL",
    "ro.hardware": "apple", "ro.board.platform": "apple",
    "ro.debuggable": "0", "ro.secure": "1", "ro.serialno": "PBNATIVE0001",
    "ro.build.fingerprint": "apple/mac/mac:14/UP1A/1:user/release-keys",
    "ro.build.type": "user", "ro.build.tags": "release-keys",
    "gsm.version.baseband": "", "net.dns1": "",
  };
  const propBytes = new TextEncoder();
  adapter.register("__system_property_get", (e) => {
    const out = num(e.reg_read_i64(1));
    if (out) e.mem_write(out, new Uint8Array(1));
    const name = new TextDecoder().decode(cstrAt(e, e.reg_read_i64(0), 256));
    const value = androidProps[name];
    if (value === undefined) return 0n;
    const bytes = propBytes.encode(value).subarray(0, 91);
    if (out) e.mem_write(out, bytes);
    if (out) e.mem_write(out + bytes.length, new Uint8Array(1));
    return BigInt(bytes.length);
  });

  // libc++ std::string (NDK, 64-bit): short form byte0 = len<<1 with data at
  // +1; long form data pointer at +0, size at +8, capacity at +16.  The engine
  // calls assign(char const*) while reading Java strings; without it the
  // constructor is handed an uninitialised string object.
  const cstrAt = (e, ptr, max = 0x10000) => {
    const bytes = e.mem_read(num(ptr), max);
    let end = 0;
    while (end < bytes.length && bytes[end]) end++;
    return bytes.subarray(0, end);
  };
  const stringAssign = (e, append = false) => {
    const self = num(e.reg_read_i64(0));
    const src = num(e.reg_read_i64(1));
    if (!self) return 0n;
    const bytes = cstrAt(e, src);
    const old = e.mem_read(self, 32);
    const oldDv = new DataView(old.buffer, old.byteOffset, 32);
    const wasShort = !(oldDv.getBigUint64(0, true) & 1n);
    const oldSize = wasShort ? (oldDv.getUint8(0) >> 1) : Number(oldDv.getBigUint64(8, true));
    const oldPtr = wasShort ? self + 1 : Number(oldDv.getBigUint64(0, true));
    const len = append ? oldSize + bytes.length : bytes.length;
    if (len <= 22) {
      const b = new Uint8Array(24);
      b[0] = len << 1;
      b.set(bytes, append ? oldSize + 1 : 1);
      b[len + 1] = 0;
      e.mem_write(self, b);
    } else {
      const p = alloc(len + 1);
      const b = new Uint8Array(len + 1);
      if (append && oldSize) b.set(e.mem_read(oldPtr, oldSize), 0);
      b.set(bytes, append ? oldSize : 0);
      e.mem_write(p, b);
      const head = new Uint8Array(24);
      const h = new DataView(head.buffer);
      h.setBigUint64(0, BigInt(p), true);
      h.setBigUint64(8, BigInt(len), true);
      h.setBigUint64(16, BigInt(len), true);
      e.mem_write(self, head);
    }
    return BigInt(self);
  };
  for (const [name, fn] of [
    ["_ZNSt6__ndk112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6assignEPKc",
      (e) => stringAssign(e, false)],
    ["_ZNSt6__ndk112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEC1EPKc",
      (e) => stringAssign(e, false)],
    ["_ZNSt6__ndk112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEC2EPKc",
      (e) => stringAssign(e, false)],
    ["_ZNSt6__ndk112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6appendEPKc",
      (e) => stringAssign(e, true)],
  ]) adapter.register(name, fn);

  // ---- VFS + optional scene_libc allocator (shared by JNI, bridges, assets) --
  // Save persistence: the engine writes /files/Backup.sav and /files/Payback.ini with
  // fopen("wb") during play and reads them with fopen("rb") at the next boot.  Without a
  // backend the in-memory libc files die with the page, so that boot-time read returns NULL
  // and the engine's save/config parser never runs.  localStorage is the smallest durable
  // store that survives a reload; opt out with ?saves=0 or globalThis.__PB_SAVES = 0.
  const savesEnabled = opts.saves !== false &&
    (globalThis.__PB_SAVES !== 0) &&
    !/[?&]saves=0(&|$)/.test(String(globalThis.location?.search || ""));
  const saveStore = (() => {
    if (!savesEnabled) return null;
    if (opts.persist) return opts.persist;
    const PREFIX = "pbvfs:", INDEX = PREFIX + "__paths";
    const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); };
    const unb64 = (t) => { const s = atob(t); const u8 = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i); return u8; };
    return {
      loadAll() {
        const out = [];
        try {
          const paths = JSON.parse(localStorage.getItem(INDEX) || "[]");
          for (const p of paths) { const v = localStorage.getItem(PREFIX + p); if (v) out.push([p, unb64(v)]); }
        } catch (_) { stats.warnings.push("save store unavailable; saves are session-only"); }
        return out;
      },
      save(path, bytes) {
        try {
          const paths = JSON.parse(localStorage.getItem(INDEX) || "[]");
          if (!paths.includes(path)) { paths.push(path); localStorage.setItem(INDEX, JSON.stringify(paths)); }
          localStorage.setItem(PREFIX + path, b64(bytes));
        } catch (e) { stats.warnings.push(`save persist failed: ${e.message}`); }
      },
      delete(path) {
        try {
          localStorage.removeItem(PREFIX + path);
          const paths = JSON.parse(localStorage.getItem(INDEX) || "[]").filter((p) => p !== path);
          localStorage.setItem(INDEX, JSON.stringify(paths));
        } catch (e) { stats.warnings.push(`save delete failed: ${e.message}`); }
      },
    };
  })();
  const vfs = opts.vfs || new AssetVFS({ bufferBase: L.vfsBase, engine: adapter.engine });
  vfs.setEngine(adapter.engine);
  let libc = null;
  let sFBase = 0;
  if (opts.libc !== false) {
    try {
      const mod = await import("./scene_libc.mjs");
      if (typeof mod.createSceneLibc === "function") {
        // Bionic __sF is three 0x98-byte FILE objects (stdin/stdout/stderr).
        // Reserve low static storage, never the libc heap cursor, so future
        // allocations cannot alias the FILE handles.
        sFBase = L.sFBase ?? 0x02890000;
        new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)
          .fill(0, sFBase, sFBase + 3 * 0x98);
        libc = mod.createSceneLibc({
          memory, heapBase: L.heapBase, heapEnd: L.heapBase + L.heapSize,
          vfs, sFBase, persist: saveStore,
          onLog: (entry) => stats.logs.push(entry),
          now: opts.now,
          // Bionic condvar deadlines use CLOCK_MONOTONIC, not wall clock.
          monotonicMs: threads?.monotonicMs,
          // qsort must call the real guest comparator on the calling instance.
          threads,
        });
        if (typeof libc.alloc === "function") allocator = libc.alloc;
        if (typeof vfs.setBufferAllocator === "function" && typeof libc.free === "function") {
          vfs.setBufferAllocator(libc.alloc, libc.free);
        }
        stats.libcMode = "scene_libc";
        stats.sFBase = "0x" + sFBase.toString(16);
      }
    } catch (e) {
      stats.libcMode = "legacy-bump";
      stats.warnings.push(`scene_libc unavailable: ${e.message}`);
    }
  } else {
    stats.libcMode = "legacy-bump";
  }

  // ---- music: the activity's MediaPlayer surface (ANDROID_startMusic) ----
  // Declared here because both the music bridge and the OpenSL sink honour it.
  const audioEnabled = opts.audio !== false;
  // The engine invokes ANDROID_startMusic(int)/ANDROID_stopMusic() through JNI
  // CallVoidMethod.  Only the bundled res/raw/music.m4a is served by this port;
  // device-library tracks are unsupported and reported.  The bridge is inert in
  // Node (no Audio), and a blocked autoplay retries on the next user gesture.
  const musicSrc = opts.musicSrc || (opts.webUrl
    ? new URL("audio/music.m4a", opts.webUrl).href
    : "web/audio/music.m4a");
  const music = createMusicBridge({
    src: musicSrc,
    enabled: audioEnabled,
    audioFactory: opts.audioFactory,
    gestureTarget: typeof window !== "undefined" ? window : null,
    onWarn: (message) => stats.warnings.push(`music: ${message}`),
  });
  // The port ships exactly one Android-style playlist so the guest's music
  // options row can select the bundled track through real input.  Opt out with
  // opts.musicPlaylists === false (the guest then keeps its two synthetic
  // entries).  Default: enabled.
  const musicPlaylists = opts.musicPlaylists !== false;

  // ---- JNI: canonical 233-slot table, native-style objects/strings ---------
  const handles = buildFakeJniEnv(dv, { layout: L,
    className: "net/apex_designs/payback2/PaybackActivity" });
  const jniUnknown = [];
  const jni = createJniShims({ handles, memory: dv, refs: undefined, music,
    config: {
      ...(musicPlaylists ? {
        hostPlaylists: [{ name: "Payback music", id: 1 }],
        readPermissionProcessed: true,
      } : {}),
      ...(opts.jniConfig?.density === undefined ? { density: 2.625 * ((opts.width ?? 1920) / 1920) } : {}),
      ...(opts.jniConfig || {}),
      strict: strict || !!opts.jniConfig?.strict,
    },
    onUnknown: (u) => {
      jniUnknown.push(u);
      const entry = { ...u, stage, pc: pcOf(), caller: currentExport,
        callIndex: exportCallIndex, detail: `unmodeled JNI target ${u.name}` };
      if (strict) recordError(entry);
    },
    alloc: (n) => allocator(n), free: libc?.free });
  const refs = jni.refs;
  // Register JNI targets in the adapter so host-call bookkeeping sees a name,
  // while the dispatcher itself calls the JNI shim directly (no AAsset shadow).
  for (const addr of jni.targets) {
    const name = jni.nameFor(addr);
    const target = Number(addr);
    adapter.symbolMap["0x" + target.toString(16)] = name;
    adapter.register(name, (e) => {
      const regs = [];
      for (let i = 0; i < 8; i++) regs.push(e.reg_read_i64(i));
      const result = jni(target, regs);
      return result === undefined ? 0n : result;
    });
  }

  // ---- platform shims (ALooper / TLS / errno / threads / window) ----------
  const platform = createPlatformShims({ engine: adapter.engine, layout: L,
    width: opts.width, height: opts.height, alloc: (n) => allocator(n), free: libc?.free,
    onLog: (entry) => {
      stats.logs.push(entry);
      if (stats.logs.length > 512) stats.logs.shift();
    },
    onConditionWait: (info) => {
      const entry = { ...info, stage, caller: currentExport,
        callIndex: exportCallIndex, pc: pcOf() };
      stats.conditions.push({ seq: ++errorSeq, ...entry });
      if (strict) throw new ConditionWaitError(entry);
      stats.warnings.push(`sync condition wait at ${entry.pc} in ${entry.caller}`);
      return 0n;
    } });
  platform.install(adapter);
  // libc owns real clocks/stdio/errno; it must win over platform defaults.
  if (libc?.handlers) {
    for (const [name, fn] of Object.entries(libc.handlers)) {
      if (typeof fn === "function") adapter.register(name, fn);
    }
  }
  // Thread-specific errno lives in the calling thread's Bionic TCB (+0x10).
  const errnoFor = (e) => {
    const t = threads?.getByEngine?.(e);
    return BigInt(t ? Number(t.tls) + 0x10 : L.errno);
  };
  adapter.register("__errno", (e) => errnoFor(e));
  adapter.register("__errno_location", (e) => errnoFor(e));

  // ---- VFS-backed AAsset handlers registered *after* all JNI stubs --------
  const assetNames = [
    "AAssetManager_open", "AAsset_getLength", "AAsset_getRemainingLength",
    "AAsset_read", "AAsset_seek64", "AAsset_close", "AAsset_getBuffer",
    "AAssetManager_fromJava",
  ];
  const installAssetShims = (register) => {
    const cstr = (e, reg) => {
      const bytes = e.mem_read(num(e.reg_read_i64(reg)), 4096);
      let end = 0;
      while (end < bytes.length && bytes[end]) end++;
      return new TextDecoder().decode(bytes.subarray(0, end));
    };
    register("AAssetManager_fromJava", () => BigInt(L.assetManager));
    // ?traceAssets=1 records every open with the length we then serve.  A music
    // file that opens successfully but reports a short or zero length produces
    // silence with no miss and no error anywhere, which is the failure mode the
    // in-match search has to rule out before touching the mixer again.
    const traceAssets = /[?&]traceAssets=1(&|$)/.test(globalThis.location?.search || "");
    const noteAsset = (path, handle) => {
      if (!traceAssets) return;
      if (!stats.assetOpens) stats.assetOpens = [];
      if (stats.assetOpens.length >= 512) return; // bounded: this is a trace, not a log
      stats.assetOpens.push({ path, length: handle ? Number(vfs.length(handle)) : -1 });
    };
    register("AAssetManager_open", (e) => {
      const path = cstr(e, 1);
      const h = vfs.open(path);
      if (!h) stats.assetMisses++;
      noteAsset(path, h);
      return h ? BigInt(h) : 0n;
    });
    register("AAsset_getLength", (e) => BigInt(vfs.length(num(e.reg_read_i64(0)))));
    register("AAsset_getRemainingLength", (e) => BigInt(vfs.remaining(num(e.reg_read_i64(0)))));
    // Counted at the guest boundary: `n` is what the guest was told it got, so
    // the totals describe the engine's view of its assets, not our copy path.
    // Bytes read per file, not just in aggregate.  A serializer that stalls shows
    // up here as a file stuck short of its length, which no aggregate counter can
    // tell apart from a file that was simply never opened.
    const noteReadPath = (handle, n) => {
      if (!(n > 0)) return;
      const path = vfs.handles?.get?.(handle)?.path;
      if (!path) return;
      if (!stats.assetReadByPath) stats.assetReadByPath = Object.create(null);
      stats.assetReadByPath[path] = (stats.assetReadByPath[path] || 0) + n;
    };
    const countedRead = (e) => {
      const handle = num(e.reg_read_i64(0));
      const n = vfs.readToWasm(adapter.engine, handle,
        num(e.reg_read_i64(1)), num(e.reg_read_i64(2)));
      stats.assetReadCalls++;
      if (n > 0) { stats.assetReadBytes += n; noteReadPath(handle, n); }
      return BigInt(n);
    };
    register("AAsset_read", countedRead);
    register("AAsset_seek64", (e) => BigInt(vfs.seek(num(e.reg_read_i64(0)),
      num(e.reg_read_i64(1)), num(e.reg_read_i64(2)))));
    register("AAsset_close", (e) => { vfs.close(num(e.reg_read_i64(0))); return 0n; });
    register("AAsset_getBuffer", (e) => BigInt(vfs.dataPointer(num(e.reg_read_i64(0)))));
    // Internal PairIP asset wrappers are host-called on the shader path.
    register("PB_AAsset_open_wrapper", (e) => {
      const path = cstr(e, 0);
      const h = vfs.open(path);
      if (!h) stats.assetMisses++;
      return h ? BigInt(h) : 0n;
    });
    register("PB_AAsset_length_wrapper", (e) => BigInt(vfs.length(num(e.reg_read_i64(0)))));
    register("PB_AAsset_read_wrapper", countedRead);
    register("PB_AAsset_close_wrapper", (e) => { vfs.close(num(e.reg_read_i64(0))); return 0n; });
  };
  installAssetShims(adapter.register);

  // ---- real GLES/math/input bridges (browser-safe installer) --------------
  let bridges = null;
  if (opts.installBridges !== false) {
    // One authoritative present hook: record stats and forward both the
    // top-level observer and bridgeOptions.onPresent (deduped).  The registry
    // prefers options.onPresent over its top-level alias, so override both
    // with the same wrapper; a bridge option can never replace the recorder.
    const presentObservers = [];
    for (const fn of [opts.onPresent, opts.bridgeOptions?.onPresent]) {
      if (typeof fn === "function" && !presentObservers.includes(fn)) presentObservers.push(fn);
    }
    const presentSink = (info) => {
      stats.presents++;
      stats.lastPresent = info;
      for (const fn of presentObservers) fn(info);
    };
    const wantsPresentHook = presentObservers.length > 0 || (strict && !opts.gl);
    bridges = await installAllBridges({
      register: adapter.register, engine: adapter.engine, uc: adapter.uc,
      gl: opts.gl ?? null,
      fetchImpl: opts.fetchImpl,
      webUrl: opts.webUrl,
      // Graphics bridge owns the real eglSwapBuffers hook; onPresent fires
      // only on a genuine guest swap (never on a timer or a synthetic call).
      onPresent: wantsPresentHook ? presentSink : undefined,
      onDraw: opts.onDraw,
      onClientDraw: opts.onClientDraw,
      guestAlloc: (n) => allocator(n),
      options: {
        ...(opts.bridgeOptions || {}),
        onPresent: wantsPresentHook ? presentSink : undefined,
        alloc: (n) => allocator(n),
        guestAlloc: (n) => allocator(n),
        inputArenaBase: opts.inputArenaBase ?? L.heapBase + L.heapSize + 0x100000,
        // JSPI/scene_threads consumes one frame's pointer buffer at a time;
        // split DOWN/UP transitions so a real 120 ms tap is visible.
        splitContactTransitions: threadMode === "scene_threads",
      },
    });
    // Re-install asset shims last: a bridge must never shadow the real VFS.
    installAssetShims(adapter.register);
  }

  // ---- imported data symbols: allocate real storage before relocations ----
  // The guest double-dereferences these GOT slots; a callable placeholder is
  // never valid.  The resolver below binds them by symbol name.
  const dataAddresses = new Map();
  const guard = new Uint8Array(8);
  new DataView(guard.buffer).setBigUint64(0, 0xdeadbeefcafebaben, true);
  const guardAddr = Number(allocator(8));
  adapter.engine.mem_write(guardAddr, guard);
  dataAddresses.set("__stack_chk_guard", guardAddr);
  dataAddresses.set("__sF", sFBase || L.sFBase);

  const uuidBytes = (a, b, c, d) => {
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    [a, b, c, d].forEach((v, i) => view.setUint32(i * 4, v, true));
    return bytes;
  };
  for (const [name, words] of [
    ["SL_IID_ENGINE", [0x454e4731, 0x00010001, 0x9e3779b9, 0x00000001]],
    ["SL_IID_ANDROIDSIMPLEBUFFERQUEUE", [0x42465131, 0x00010001, 0x9e3779b9, 0x00000003]],
    ["SL_IID_PLAY", [0x504c4159, 0x00010001, 0x9e3779b9, 0x00000002]],
  ]) {
    const p = Number(allocator(16));
    adapter.engine.mem_write(p, uuidBytes(...words));
    // Native GOT holds the address of a pointer variable whose value is UUID.
    const varAddr = Number(allocator(8));
    dv.setBigUint64(varAddr, BigInt(p), true);
    dataAddresses.set(name, varAddr);
  }
  stats.dataGot = Object.fromEntries([...dataAddresses]
    .map(([name, addr]) => [name, "0x" + addr.toString(16)]));

  // Canonical name -> address resolver: prefer a real PLT stub; only fall back
  // to a GOT address when no stub exists (e.g. the weak ExecuteProgram slot).
  const resolver = new Map();
  const knownTargets = { __cxa_thread_atexit_impl: 0x37ce80 };
  for (const imp of elfBindings.imports) {
    if (imp.data) {
      if (dataAddresses.has(imp.name)) resolver.set(imp.name, dataAddresses.get(imp.name));
      continue;
    }
    if (knownTargets[imp.name] !== undefined) {
      resolver.set(imp.name, knownTargets[imp.name]);
      continue;
    }
    if (imp.plt || !resolver.has(imp.name)) resolver.set(imp.name, imp.plt ?? imp.got);
    // Weak/undefined slots have no PLT: host_call can only arrive at the GOT
    // address, so give that exact address a name too.
    if (!imp.plt && !adapter.symbolMap["0x" + imp.got.toString(16)]) {
      adapter.symbolMap["0x" + imp.got.toString(16)] = imp.name;
    }
  }
  adapter.symbolMap["0x37ce80"] = "__cxa_thread_atexit_impl";
  adapter.register("__cxa_thread_atexit_impl", () => 0n);

  // ---- ELF image + relocations -------------------------------------------
  const elf = loadAndRelocate({ memory, elfBytes: opts.elfBytes, resolver, options: {
    zeroNullPage: opts.zeroNullPage !== false,
  } });
  stats.relocations = elf.reloc;
  stats.segments = elf.segments.length;
  if (elf.reloc.failed || elf.reloc.unresolved) {
    recordError({ stage: "relocate", message:
      `${elf.reloc.failed} failed, ${elf.reloc.unresolved} unresolved relocations` });
  }

  // ---- dispatcher: internal translated calls, callbacks, strict unknowns --
  let threadRunning = false;
  let threadCalls = 0;
  const THREAD_BUDGET = opts.threadBudget ?? 600;
  const callExport = (name, args, budgetKind) => {
    const fn = typeof name === "function" ? name : ex[name];
    if (typeof fn !== "function") return null;
    if (budgetKind === "thread" && threadRunning && ++threadCalls > THREAD_BUDGET) {
      throw new BudgetError("thread");
    }
    const previous = currentExport;
    currentExport = typeof name === "string" ? name : "translated-callback";
    let result;
    try {
      result = fn(...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => args[i] ?? 0n));
    } finally {
      currentExport = previous;
    }
    return ex.g0?.value ?? u64(result);
  };

  function failGuest(detail, addr, name, engine = adapter.engine) {
    const info = {
      addr: Number(addr), name, stage, pc: pcOf(),
      caller: currentExport, callIndex: exportCallIndex,
      lr: "0x" + u64(engine.reg_read_i64(30)).toString(16),
      x0: u64(engine.reg_read_i64(0)).toString(16),
      regs: [0, 1, 2, 3, 4, 5, 6, 7, 8, 22, 30]
        .map((r) => `x${r}=0x${u64(engine.reg_read_i64(r)).toString(16)}`),
      detail,
    };
    stats.unresolved.push({ seq: ++errorSeq, ...info });
    if (strict) throw new UnknownGuestCallError(info);
    stats.warnings.push(`unresolved 0x${Number(addr).toString(16)} (${name || "?"}): ${detail}`);
    return 0n;
  }

  /** JNI float/double results live in S0/D0 (AAPCS64), never X0.  The shim
   *  itself still returns the IEEE bits through its JS return value so the
   *  legacy validators keep working; only the runtime ABI moves the bits. */
  function writeJniResult(engine, addr, result) {
    const a = BigInt(addr);
    const base = BigInt(L.fakeJniBase);
    if (a >= base && a < base + 0x1000n) {
      const slot = Number(a - base) / 8;
      if (JNI_FLOAT_RETURN_SLOTS.has(slot)) {
        engine.reg_write_i64(adapter.uc.ARM64_REG_S0, result);
        return;
      }
      if (JNI_DOUBLE_RETURN_SLOTS.has(slot)) {
        engine.reg_write_i64(adapter.uc.ARM64_REG_D0, result);
        return;
      }
    }
    engine.reg_write_i64(0, result);
  }

  // One resolver/trace context for both the legacy sync path and scene_threads.
  // `finalize` accepts a thenable so async host handlers (JSPI) are mapped to
  // i64 after resolution; u64(Promise) is never called.
  const isThenable = (v) => !!v && typeof v.then === "function";
  const finalize = (engine, addr, raw) => {
    if (isThenable(raw)) {
      return Promise.resolve(raw).then((v) => {
        writeJniResult(engine, addr, u64(v));
        return u64(v);
      });
    }
    writeJniResult(engine, addr, u64(raw));
    return u64(raw);
  };

  function dispatchCore(addr, regs, engine, thread) {
    addr = Number(u64(addr));
    const name = adapter.lookup(addr) || jni.nameFor(addr) || "?";
    stats.pc = pcOf();
    for (let i = 0; i < 8; i++) engine.reg_write_i64(i, regs[i] ?? 0n);
    recordCall(addr, name, stats.pc, engine);

    if (Object.prototype.hasOwnProperty.call(internalCalls, addr)) {
      const target = internalCalls[addr];
      const detail = !target
        ? `known internal routine 0x${addr.toString(16)} has no translated body`
        : `internal routine 0x${addr.toString(16)} -> ${target} is not exported`;
      if (!target) return failGuest(detail, addr, name, engine);
      const texports = thread?.instance?.exports || ex;
      const fn = typeof target === "function" ? target : texports[target];
      if (typeof fn !== "function") return failGuest(detail, addr, name, engine);
      const previous = currentExport;
      currentExport = typeof target === "string" ? target : "translated-callback";
      let result;
      try {
        result = fn(...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => regs[i] ?? 0n));
      } catch (e) {
        recordError({ stage, name, message: e.message });
        throw e; // strict and browser paths both surface the real fault
      } finally {
        currentExport = previous;
      }
      return isThenable(result)
        ? result.then((v) => texports.g0?.value ?? u64(v))
        : (texports.g0?.value ?? u64(result));
    }

    // JNI fake vtables are handled before the adapter so their PLT-numbered
    // AAsset handlers can never shadow a VFS-backed AAsset* shim.
    const isJni = (addr >= L.fakeJniBase && addr < L.fakeJniBase + 0x1000) ||
                  (addr >= L.fakeVmBase && addr < L.fakeVmBase + 0x1000);
    let jniResult;
    try {
      jniResult = isJni ? jni(addr, regs) : undefined;
    } catch (e) {
      recordError({ stage, name, addr, pc: pcOf(), caller: currentExport,
        callIndex: exportCallIndex, phase: "jni", message: e.message });
      throw e;
    }
    if (jniResult !== undefined && jniResult !== null) return u64(jniResult);
    if (name && typeof adapter.handlers[name] === "function") {
      try { return adapter.handlers[name](engine) ?? 0n; }
      catch (e) { recordError({ stage, name, message: e.message }); throw e; }
    }
    return failGuest("no registered platform/JNI/asset shim", addr, name, engine);
  }

  const dispatcher = (addr, ...regs) =>
    finalize(adapter.engine, addr, dispatchCore(addr, regs, adapter.engine, null));

  // scene_threads was selected earlier for scene-ABI modules; legacy modules
  // keep the synchronous resolver.  One shared host resolver/trace context.
  const hostForThread = (thread, addr, ...regs) => {
    const engine = thread?.engine || adapter.engine;
    const previous = currentThread;
    currentThread = thread || null;
    try {
      return finalize(engine, addr, dispatchCore(addr, regs, engine, thread));
    } finally {
      currentThread = previous;
    }
  };

  dispatch = dispatcher; // legacy env.host_call closure

  // Prefer the ELF's own __emutls_get_address body when the compiler emitted
  // it (0x37ad90 PLT -> f_373eac); otherwise the platform TLS shim stands in.
  if (typeof ex.f_373eac === "function") {
    internalCalls[0x37ad90] = "f_373eac";
    stats.emutls = "guest f_373eac";
  } else {
    stats.emutls = "platform shim";
  }
  // 0x37ad80 is a defined function at 0x373c88 (__cxa_thread_atexit): run it
  // when emitted so it reaches the weak __cxa_thread_atexit_impl shim.
  if (typeof ex.f_373c88 === "function") internalCalls[0x37ad80] = "f_373c88";

  if (threadMode === "scene_threads") {
    const mod = stats.sceneThreadsModule;
    const spawn = threads.spawn?.bind(threads);
    if (spawn) {
      threads.spawn = (entry, arg, spawnOpts) => {
        const t = spawn(entry, arg, spawnOpts);
        noteThread(t, "spawn", {
          entry: typeof entry === "string" ? entry : "0x" + Number(entry).toString(16),
          arg: "0x" + Number(arg ?? 0).toString(16),
          detached: !!spawnOpts?.detached,
        });
        return t;
      };
    }
    if (typeof mod?.createSceneThreadShims === "function") {
      const shims = mod.createSceneThreadShims({ threads, stats });
      if (typeof shims?.install === "function") shims.install(adapter);
      else if (shims?.handlers) {
        for (const [name, fn] of Object.entries(shims.handlers)) {
          if (typeof fn === "function") adapter.register(name, fn);
        }
      } else if (typeof shims === "function") shims(adapter.register);
      else if (shims && typeof shims === "object") {
        for (const [name, fn] of Object.entries(shims)) {
          if (typeof fn === "function") adapter.register(name, fn);
        }
      }
    }
  }

  // Observable wake/looper/input/join evidence for strict Node and Chromium.
  const instrument = (name, wrap) => {
    const old = adapter.handlers[name];
    if (typeof old === "function") adapter.register(name, wrap(old));
  };
  const isGameTag = (tag) => tag === "0x320334" || tag === "f_320334";
  instrument("ALooper_addFd", (old) => (e) => {
    const fd = num(e.reg_read_i64(1));
    const ident = num(e.reg_read_i64(2));
    const result = old(e);
    stats.looper.registered.push({ fd, ident, events: num(e.reg_read_i64(3)),
      data: "0x" + u64(e.reg_read_i64(5)).toString(16),
      threadTag: threadTagOf(), result: "0x" + u64(result).toString(16) });
    return result;
  });
  instrument("pipe", (old) => (e) => {
    const p = num(e.reg_read_i64(0));
    const tag = threadTagOf();
    const result = old(e);
    if (Number(result) >= 0 && p) {
      try {
        const b = e.mem_read(p, 8);
        if (b.length === 8) {
          const view = new DataView(b.buffer, b.byteOffset, 8);
          stats.pipe.fds.push({ readFd: view.getInt32(0, true),
            writeFd: view.getInt32(4, true), result: Number(result), threadTag: tag });
        }
      } catch { /* pipe output is optional */ }
    }
    return result;
  });
  instrument("ALooper_wake", (old) => (e) => { stats.wakeups++; return old(e); });
  const pairForWrite = (fd) => stats.pipe.fds.find((p) => p.writeFd === fd);
  const pairForRead = (fd) => stats.pipe.fds.find((p) => p.readFd === fd);
  const registrationFor = (fd) => stats.looper.registered.find((r) => r.fd === fd);
  const guestCount = (e, ptr, offset) => {
    try {
      const b = e.mem_read(Number(ptr) + offset, 8);
      return b.length === 8 ? Number(new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0, true)) : null;
    } catch { return null; }
  };
  const managedSlot = (ptr) => {
    const p = u64(ptr);
    return (bridges?.input?.slots || []).find((s) => BigInt(s.address) === p) || null;
  };

  instrument("write", (old) => (e) => {
    const fd = num(e.reg_read_i64(0));
    const count = num(e.reg_read_i64(2));
    const tag = threadTagOf();
    // The writer is the WRITE end; match it to its registered READ peer.
    const pair = pairForWrite(fd);
    const reg = pair ? registrationFor(pair.readFd) : null;
    const result = old(e);
    stats.pipe.writes++;
    const finish = (v) => {
      if (Number(v) > 0) {
        stats.wakeups++;
        if (pair && reg) stats.pipe.registeredWrites++;
        stats.pipe.last = { fd, peerReadFd: pair?.readFd ?? null,
          ident: reg?.ident ?? null, count, result: Number(v), threadTag: tag };
      }
      return v;
    };
    return isThenable(result) ? result.then(finish) : finish(result);
  });
  instrument("read", (old) => (e) => {
    const fd = num(e.reg_read_i64(0));
    const count = num(e.reg_read_i64(2));
    const tag = threadTagOf();
    const threadId = currentThread?.id != null ? String(currentThread.id) : null;
    const pair = pairForRead(fd);
    const reg = registrationFor(fd);
    const result = old(e);
    const finish = (v) => {
      if (Number(v) > 0) {
        stats.pipe.reads++;
        const eligible = !!pair && !!reg && Number(reg.result) === 1 && isGameTag(tag);
        stats.pipe.lastRead = { fd, ident: reg?.ident ?? null, count: Number(v),
          registered: !!reg, threadTag: tag, eligibleForGameLoop: eligible };
        if (eligible) {
          stats.pipe.gameThreadReads++;
          pushSample(stats.pipe.samples, { fd, ident: reg.ident, bytes: Number(v),
            threadTag: tag, threadId }, "pipe.sampleCount");
        }
      }
      return v;
    };
    return isThenable(result) ? result.then(finish) : finish(result);
  });
  for (const pollName of ["ALooper_pollOnce", "ALooper_pollAll"]) {
    instrument(pollName, (old) => (e) => {
      stats.polls++;
      stats.looper.polls++;
      const tag = threadTagOf();
      const threadId = currentThread?.id != null ? String(currentThread.id) : null;
      // Native poll (0xed090): X1 is NULL, the source pointer arrives in
      // *X3 (void **outData).  Capture X3 before the JSPI suspension.
      const outData = e.reg_read_i64(3);
      const finish = (v) => {
        if (Number(v) === 1) {
          stats.looper.events++;
          let source = 0n;
          if (outData) {
            try {
              const b = e.mem_read(Number(outData), 8);
              if (b.length === 8) source = new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0, true);
            } catch { /* no source published */ }
          }
          const reg = source ? stats.looper.registered.find((r) => BigInt(r.data) === source) : null;
          const pair = reg ? pairForRead(reg.fd) : null;
          const verified = !!reg && !!pair && Number(reg.result) === 1;
          pushSample(stats.looper.samples, { fd: reg?.fd ?? null, ident: reg?.ident ?? null,
            data: "0x" + source.toString(16), matchedAddFd: !!reg,
            pairVerified: verified, threadTag: tag, threadId }, "looper.sampleCount");
          if (verified && isGameTag(tag)) {
            stats.looper.gameThreadPolls++;
            stats.looper.gameThreadEvents++;
          }
        }
        return v;
      };
      const result = old(e);
      return isThenable(result) ? result.then(finish) : finish(result);
    });
  }
  for (const clearName of ["android_app_clear_motion_events",
    "android_app_clear_key_events"]) {
    instrument(clearName, (old) => (e) => {
      const tag = threadTagOf();
      const threadId = currentThread?.id != null ? String(currentThread.id) : null;
      const ptr = e.reg_read_i64(0);
      const slot = managedSlot(ptr);
      const offset = clearName === "android_app_clear_key_events" ? 0x20 : 8;
      const before = slot ? guestCount(e, ptr, offset) : null;
      const result = old(e);
      const after = slot ? guestCount(e, ptr, offset) : null;
      const success = Number(result) === 1 && !!slot && Number(before) > 0 && after === 0;
      // Cumulative consumption is game-thread proof; bounded clears remain
      // recorded for every thread so diagnostics are not restricted.
      if (success && isGameTag(tag)) {
        if (offset === 8) stats.input.motionConsumed += Number(before);
        else stats.input.keyConsumed += Number(before);
        pushSample(stats.input.gameClears, { name: clearName, slot: "0x" + u64(ptr).toString(16),
          before, after, threadTag: tag, threadId }, "input.gameClearCount");
      }
      pushSample(stats.input.clears, { name: clearName, slot: "0x" + u64(ptr).toString(16),
        managed: !!slot, before, after, result: Number(result), success, threadTag: tag },
        "input.clearCount");
      return result;
    });
  }
  instrument("android_app_swap_input_buffers", (old) => (e) => {
    const tag = threadTagOf();
    const result = old(e);
    const finish = (v) => {
      const address = Number(v);
      const slot = managedSlot(BigInt(address));
      pushSample(stats.input.swaps, { slot: "0x" + address.toString(16), managed: !!slot,
        motion: slot ? guestCount(e, address, 8) : null,
        keys: slot ? guestCount(e, address, 0x20) : null, threadTag: tag },
        "input.swapCount");
      return v;
    };
    return isThenable(result) ? result.then(finish) : finish(result);
  });
  instrument("pthread_create", (old) => (e) => {
    const out = num(e.reg_read_i64(0));
    const entry = e.reg_read_i64(2), arg = e.reg_read_i64(3);
    const result = old(e);
    if (result === 0n && out) {
      stats.spawns.push({ handle: Number(dv.getBigUint64(out, true)),
        entry: "0x" + u64(entry).toString(16),
        arg: "0x" + u64(arg).toString(16), phase: "pthread_create" });
    }
    return result;
  });
  instrument("pthread_join", (old) => (e) => {
    const handle = Number(e.reg_read_i64(0));
    const id = handle >= 0x1000 ? handle - 0x1000 : handle;
    const tag = threadTagOf();
    const callerThreadId = currentThread?.id != null ? String(currentThread.id) : null;
    const result = old(e);
    const finish = (v) => {
      const spawn = stats.spawns.find((s) => s.handle === handle);
      const rec = { handle: "0x" + handle.toString(16), id,
        entry: spawn?.entry || stats.threads.find((t) => String(t.id) === String(id))?.entry || null,
        result: "0x" + u64(v).toString(16), threadTag: tag, phase: "join",
        threadId: callerThreadId };
      stats.joins.push(rec);
      return v;
    };
    return isThenable(result) ? result.then(finish, (err) => { throw err; }) : finish(result);
  });

  // ---- OpenSL ES object model + PCM capture (native port parity) ----------
  // The sink module is imported here (not at file scope) so the Node validator
  // and the legacy ABI never pay for it; importing it creates no AudioContext.
  let audioModule = null;
  if (audioEnabled) {
    try { audioModule = await import("./scene_audio.mjs"); }
    catch (e) { stats.warnings.push(`scene_audio.mjs unavailable: ${e.message}`); }
  }
  if (opts.opensl !== false) {
    try {
      const mod = await import("./scene_opensl.mjs");
      const interfaceIds = {};
      for (const [name, varAddr] of dataAddresses) {
        if (name.startsWith("SL_IID_")) {
          interfaceIds[name] = Number(dv.getBigUint64(varAddr, true));
        }
      }
      let nextTarget = 0x78010000;
      const targets = new Map();
      const bindTarget = (name, handler) => {
        if (!targets.has(name)) {
          const addr = nextTarget++;
          targets.set(name, addr);
          adapter.symbolMap["0x" + addr.toString(16)] = name;
          adapter.register(name, handler);
        }
        return targets.get(name);
      };
      opensl = mod.installSceneOpenSL({
        engine: adapter.engine,
        alloc: (n) => allocator(n),
        free: libc?.free,
        register: adapter.register,
        bindTarget,
        interfaceIds,
        onEvent: (entry) => stats.openSLEvents.push(entry),
        // ?traceSL=1 counts every OpenSL vtable entry so the in-match call mix
        // can be compared against the native track's PB_TRACE_SL log.
        trace: /[?&]traceSL=1(&|$)/.test(globalThis.location?.search || ""),
        // ?poison=1 enables the buffer-poison probe, which WRITES into guest
        // memory.  Deliberately separate from traceSL so a counting-only run can
        // never mutate guest state.
        poison: /[?&]poison=1(&|$)/.test(globalThis.location?.search || ""),
        // Every Enqueue's bytes are copied out of guest memory and land in the
        // sink's ring buffer before the guest can reuse the static block.
        // With ?audio=0 there is no consumer, so the model keeps its historical
        // silent behaviour: no PCM copy, no callback, no AudioContext.
        onPcm: audioEnabled ? (bytes, format) => { deliverPcm(bytes, format); } : null,
      });
      stats.openSL = "installed";
      stats.openSLQueue = opensl.stats;
      stats.openSLTargets = Object.keys(elfBindings.pltAliases)
        .filter((a) => elfBindings.pltAliases[a] === "slCreateEngine");
    } catch (e) {
      stats.openSL = `unavailable: ${e.message}`;
    }
  }

  // ---- audio pump: fire the guest buffer-queue callback so the mixer refills
  // Measured engine shape (img+0xeb500): the registered completion callback
  // ignores its arguments, mixes one block into a static buffer and tail-calls
  // Enqueue(cell, buffer, 4096).  Nothing else ever refills the queue, so the
  // engine stays stuck on its one boot block until this pump runs.
  const audio = {
    enabled: audioEnabled,
    // ?enginedrive=1 - see AUDIO_INPUT_COMPLETION.md (experimental, default off).
    // URL flag, or a global set by an init script before the engine boots
    // (the harness drops the query string on some navigations - measured).
    // Default ON: the silent OpenSL stub is replaced by the engine's own mixer.
    // Opt out with ?enginedrive=0 or globalThis.__PB_ENGINEDRIVE = 0 (used by the
    // pre-existing probing paths that expect the historical silent behaviour).
    engineDrive: (globalThis.__PB_ENGINEDRIVE !== 0 && !/[?&]enginedrive=0(&|$)/.test(globalThis.location?.search || "")),
    sink: null,
    sinkError: null,
    worker: null,
    pumping: false,
    pumps: 0,
    errors: 0,
    consecutiveErrors: 0,
    faults: 0,
    disabled: false,
    disabledReason: null,
    nextDue: 0,
    lastPumpAt: 0,
    lastResult: null,
    // Lead kept in the sink.  The pump refills when the depth drops below
    // (targetBuffers - 1) buffers, so the steady-state depth stays 2..3
    // buffers (~46-70 ms): enough cushion for a 20 ms rAF jitter, not enough
    // lead to be heard as input lag.
    targetBuffers: 3,
    callbackName: null,
    thread: null,
    cpuBudgetMs: 400,
  };
  const audioTelemetry = {
    state: audioEnabled ? "idle" : "off",
    enqueues: 0, callbacksFired: 0, bytesFed: 0, rms: 0, errors: 0,
    disabledReason: null, format: null, formatSource: null,
    bufferDurationMs: 0, pumps: 0, sink: null, thread: null,
  };
  const nowMs = () => (typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now() : Date.now());

  /** Lazy sink construction.  First PCM block decides the real format, and in
   *  Node (no AudioContext) this is an inert ring buffer plus telemetry. */
  function ensureAudioSink(format) {
    if (!audioEnabled || audio.sink || !audioModule) return audio.sink;
    try {
      audio.sink = audioModule.createAudioSink({
        enabled: true,
        sampleRate: format?.samplesPerSec || 44100,
        channels: format?.numChannels || 2,
        bitsPerSample: format?.bitsPerSample || 16,
      });
    } catch (e) {
      audio.sinkError = e.message || String(e);
      stats.warnings.push(`audio sink unavailable: ${audio.sinkError}`);
      audioModule = null;
    }
    return audio.sink;
  }
  function deliverPcm(bytes, format) {
    const sink = ensureAudioSink(format);
    if (!sink) return;
    try { sink.push(bytes, format?.bitsPerSample || 16); }
    catch (e) { audioTelemetry.sinkError = e.message || String(e); }
  }
  function refreshAudioTelemetry() {
    const q = opensl?.queueState?.() || null;
    const sinkT = audio.sink?.telemetry?.() || null;
    audioTelemetry.state = !audioEnabled ? "off"
      : audio.disabled ? "disabled"
        : (audio.callbackFired || 0) > 0 && sinkT?.state === "running" ? "running"
          : (audio.pumps > 0 ? "pumping" : "idle");
    audioTelemetry.enqueues = opensl?.stats.enqueues || 0;
    audioTelemetry.callbacksFired = opensl?.stats.callbacksFired || 0;
    audioTelemetry.bytesFed = opensl?.stats.pcmBytes || 0;
    audioTelemetry.rms = opensl?.stats.pcmLastRms || 0;
    audioTelemetry.nonzeroRatio = opensl?.stats.pcmLastNonzeroRatio || 0;
    audioTelemetry.errors = audio.errors;
    audioTelemetry.disabledReason = audio.disabledReason;
    audioTelemetry.pumps = audio.pumps;
    audioTelemetry.format = q?.format || null;
    audioTelemetry.formatSource = q?.formatSource
      || (audioTelemetry.format ? "parsed" : null);
    audioTelemetry.bufferDurationMs = q?.bufferDurationMs || 0;
    audioTelemetry.sink = sinkT;
    audioTelemetry.thread = audio.thread;
    audioTelemetry.worker = audio.worker ? String(audio.worker.id ?? "?") : null;
    audioTelemetry.music = music.telemetry();
    return audioTelemetry;
  }

  /** The callback must run on an instance that is not mid-flight.  The game
   *  thread holds its instance for the whole process lifetime (its single
   *  top-level invocation never completes), so `threads.invoke(gameThread,...)`
   *  would queue forever and `invokeNested` there would clobber the suspended
   *  stack frame's globals.  A dedicated idle worker instance shares the same
   *  linear memory (so the mixer sees the real engine state) with its own
   *  stack/TLS — the same mechanism pthread_create uses for native threads. */
  function ensurePumpThread() {
    if (audio.worker) return audio.worker;
    const worker = threads.createWorker();
    audio.worker = worker;
    audio.thread = { id: String(worker.id), kind: "worker", reason: "game thread is mid-invocation" };
    noteThread(worker, "worker", { entry: "audio-pump", purpose: "SLAndroidSimpleBufferQueueItf callback" });
    return worker;
  }
  function disableAudio(reason) {
    if (audio.disabled) return;
    audio.disabled = true;
    audio.disabledReason = reason;
    stats.warnings.push(`audio pump disabled: ${reason}`);
    event({ type: "AudioPumpDisabled", reason });
  }
  function event(entry) { stats.openSLEvents.push(entry); }

  async function invokeGuestCallback(queueState) {
    const cb = Number(queueState.callback);
    const name = "f_" + cb.toString(16);
    if (typeof ex[name] !== "function") {
      throw new Error(`guest callback 0x${cb.toString(16)} (${name}) is not exported`);
    }
    audio.callbackName = name;
    const worker = ensurePumpThread();
    const call = threads.invoke(worker, cb, queueState.cell, queueState.context);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("callback timed out")), audio.cpuBudgetMs);
      if (typeof timer.unref === "function") timer.unref();
    });
    try { return await Promise.race([call, timeout]); }
    finally { clearTimeout(timer); }
  }

  /** Drive one buffer-queue completion callback, paced by the real buffer
   *  duration.  Called from the page's animation frame loop; hard-guarded so a
   *  guest fault can never stop presentation or input. */
  function pumpAudio() {
    const status = (pumped, reason) => {
      // audioTelemetryLight (?pumpLight=1): not-due calls skip the refresh
      // (opensl.queueState() x2 + sink/music telemetry per rAF). Pumped
      // calls always refresh; refreshAudio()/run_v2 getAudio() refresh on
      // demand, so probe-facing telemetry stays fresh.
      if (!(audioTelemetryLight && !pumped)) refreshAudioTelemetry();
      return { pumped, reason, audio: audioTelemetry };
    };
    if (!audioEnabled) return status(false, "disabled by ?audio=0");
    if (audio.disabled) return status(false, audio.disabledReason || "disabled");
    if (threadMode !== "scene_threads" || !threads) {
      disableAudio("scene_threads runtime required (threadMode=" + threadMode + ")");
      return status(false, audio.disabledReason);
    }
    if (!opensl) return status(false, "OpenSL not installed");
    const queueState = opensl.queueState();
    if (!queueState.callbackRegistered || !queueState.callback) {
      return status(false, "no buffer-queue callback registered");
    }
    if (audio.pumping) return status(false, "callback in flight");

    const now = nowMs();
    const durMs = Number(queueState.bufferDurationMs) || 23.22;
    const sink = audio.sink;
    const sinkRunning = !!(sink && sink.running);
    // Before the first gesture there is nothing to hear and everything pushed
    // is discarded at resume(): keep the engine's audio clock ticking at a
    // token rate instead of burning 43 mixer runs per second for silence.
    const paceMs = sinkRunning || !sink ? durMs : Math.max(durMs, 250);
    const targetFrames = Math.max(1, audio.targetBuffers) * (durMs / 1000) *
      (queueState.format?.samplesPerSec || 44100);
    // Refill only when the sink would starve within one block.  A deeper
    // trigger ("below two blocks") makes the rAF cadence push one block *per
    // frame* (~55/s instead of 43/s) and slowly overruns playback.
    const blockFrames = Number(queueState.framesPerBuffer) || 1024;
    const due = audioPumpDue({
      now, nextDue: audio.nextDue, durationMs: paceMs, sinkRunning,
      bufferedFrames: sinkRunning ? sink.bufferedFrames() : 0,
      targetFrames: Math.max(1, targetFrames - blockFrames),
    });
    if (!due) return status(false, sinkRunning ? "sink buffered" : "not due");
    audio.nextDue = nextAudioDue({ now, nextDue: audio.nextDue, durationMs: paceMs });
    // EXPERIMENTAL (?enginedrive=1): drive the engine's own single-voice mixer
    // entry with the engine's own arguments (id 0x20, rate 0xac44 - the values the
    // level-start jingle passes).  Measured to produce live PCM (tempNonzero
    // 894/1024, nz +7,720 in 3 s) when invoked directly.  Fire-and-forget and
    // single-flight so the pump's pacing is untouched whether or not it resolves.
    audioTelemetry.engineDriveFlag = !!audio.engineDrive;
    // Top the sink up whenever it is starving - before the first gesture there is
    // no sink, and once the gesture lands sinkRunning flips true, which is exactly
    // when the drive must KEEP running (the previous `!sinkRunning` guard fired 8
    // times and then switched itself off at the moment audio was meant to flow).
    const driveNeeded = sinkRunning ? (sink.bufferedFrames() < blockFrames) : true;
    if (audio.engineDrive && !audio.engineDriveBusy && driveNeeded) {
      const th = threads.all().find((t) => t.id === "2") || threads.all()[0];
      if (th && typeof threads.invoke === "function") {
        audio.engineDriveBusy = true;
        audio.engineDriveCalls = (audio.engineDriveCalls || 0) + 1;
        Promise.resolve(threads.invoke(th, 0x130a54, 0x20, 0xac44))
          .catch(() => { audio.engineDriveFails = (audio.engineDriveFails || 0) + 1; })
          .finally(() => { audio.engineDriveBusy = false; });
        // Mirror onto the telemetry facade - runtime.audio is audioTelemetry, a
        // DIFFERENT object from the internal audio state these counters live on.
        audioTelemetry.engineDrive = true;
        audioTelemetry.engineDriveCalls = audio.engineDriveCalls;
        audioTelemetry.engineDriveFails = audio.engineDriveFails || 0;
      }
    }
    audio.pumping = true;
    audio.pumps++;
    audio.lastPumpAt = now;
    invokeGuestCallback(queueState).then((value) => {
      audio.consecutiveErrors = 0;
      audio.callbackFired = (audio.callbackFired || 0) + 1;
      audio.lastResult = "0x" + u64(value).toString(16);
      opensl.noteCallbackFired();
    }, (e) => {
      audio.errors++;
      audio.consecutiveErrors++;
      const verdict = audioFaultPolicy(e, audio.consecutiveErrors);
      if (verdict.fault) audio.faults++;
      if (verdict.disable) {
        disableAudio(`${audio.callbackName}: ${verdict.reason}`);
      }
    }).finally(() => {
      audio.pumping = false;
      refreshAudioTelemetry();
    });
    return status(true, null);
  }

  /** Create/resume the AudioContext.  The page calls this from the first
   *  pointerdown/keydown; without a gesture the ring still records PCM. */
  function resumeAudio() {
    // A real user gesture also unlocks the music element (autoplay policy).
    music.gesture();
    if (!audioEnabled) return Promise.resolve(false);
    const sink = audio.sink || ensureAudioSink(opensl?.queueState?.()?.format);
    if (!sink) return Promise.resolve(false);
    return Promise.resolve(sink.resume()).catch(() => false).finally(() => {
      refreshAudioTelemetry();
    });
  }
  refreshAudioTelemetry();

  /** One async call path for both ABIs.  Names and numeric guest addresses are
   *  both accepted; the legacy path resolves an address to its export name. */
  const callMain = async (nameOrAddress, ...args) => {
    const name = typeof nameOrAddress === "string" ? nameOrAddress
      : "f_" + Number(nameOrAddress).toString(16);
    const previousTag = activeTag;
    activeTag = name;
    try {
      if (threadMode === "scene_threads") {
        const previous = currentThread;
        currentThread = threads.main;
        try { return await threads.callMain(name, ...args); }
        finally { currentThread = previous; }
      }
      return callExport(name, args);
    } finally { activeTag = previousTag; }
  };

  const issuerId = () => (threadMode === "scene_threads" && threads?.main?.id != null
    ? String(threads.main.id) : "main");

  /** Native lifecycle uses the same Java/main instance as init; the game
   *  thread already has its own instance, so no worker instance is used. */
  const callLifecycle = (nameOrAddress, ...args) => callMain(nameOrAddress, ...args);

  // ---- export/ctor bookkeeping -------------------------------------------
  const neededExports = ["f_eceac", "f_31c908", "f_31d0a8", "f_31d0c0",
    "f_31d0d8", "f_31d1dc", "f_31d1fc", "f_31d264"];
  for (const name of neededExports) {
    if (typeof ex[name] !== "function") stats.missingExports.push(name);
  }
  // Native runs 9 .init_array constructors before JNI_OnLoad.  They are only
  // callable when the compiler has emitted them as exports; report otherwise.
  const missingCtors = elf.constructors.filter((a) =>
    typeof ex["f_" + a.toString(16)] !== "function");
  if (missingCtors.length) {
    stats.missingCtors = missingCtors.map((a) => "0x" + a.toString(16));
    stats.warnings.push(`${missingCtors.length} constructor(s) not exported by this build`);
  }

  // ---- boot / step / input -------------------------------------------------
  let booted = false;
  const checkReturn = (label, value, want) => {
    if (want !== undefined && u64(value) !== u64(want)) {
      const info = { stage, addr: 0, name: label, pc: pcOf(),
        lr: "0x" + u64(adapter.engine.reg_read_i64(30)).toString(16),
        x0: u64(value).toString(16), detail: `expected 0x${u64(want).toString(16)}` };
      recordError(info);
      if (strict) throw new UnknownGuestCallError(info);
    }
    return u64(value);
  };

  async function boot() {
    if (booted) return stats;
    booted = true;
    if (threadMode !== "scene_threads") ex.g31.value = BigInt(L.sp);

    setStage("ctors");
    stats.ctors = [];
    for (const addr of elf.constructors) {
      const name = "f_" + addr.toString(16);
      if (typeof ex[name] !== "function") {
        stats.ctors.push({ addr: "0x" + addr.toString(16), status: "missing" });
        continue;
      }
      try {
        const issuer = issuerId();
        const r = await callMain(addr, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
        stats.ctors.push({ addr: "0x" + addr.toString(16), status: "ok",
          result: "0x" + u64(r).toString(16), threadId: issuer });
      } catch (e) {
        stats.ctors.push({ addr: "0x" + addr.toString(16), status: "error",
          threadId: issuerId(), message: e.message });
        recordError({ stage, name: "ctor", address: addr, message: e.message });
        if (strict) throw e;
      }
    }
    stats.ctorsComplete = stats.ctors.filter((c) => c.status === "ok").length;
    if (strict && threadMode === "scene_threads" && stats.ctorsComplete !== 9) {
      throw new Error(`only ${stats.ctorsComplete}/9 native constructors completed`);
    }

    setStage("jni_onload");
    if (typeof ex.f_eceac !== "function") {
      recordError({ stage, message: "JNI_OnLoad not translated" });
      if (strict) throw new Error("JNI_OnLoad not translated");
    } else {
      const issuer = issuerId();
      const r = await callMain("f_eceac", BigInt(L.vm), 0n, 0n, 0n, 0n, 0n, 0n, 0n);
      stats.jniOnLoad = checkReturn("JNI_OnLoad", r, 0x10006);
      stats.jniOnLoadRecord = { threadId: issuer,
        jniArg: "0x" + BigInt(L.vm).toString(16), // JavaVM* passed as X0
        result: "0x" + u64(r).toString(16) };
    }

    // Native main.c seeds these *after* JNI_OnLoad (lines 1136-1140).
    setStage("anchors");
    dv.setBigUint64(0x3b2120, BigInt(L.env), true);
    dv.setBigUint64(0x3b2208, 0x60200030n, true);
    dv.setBigUint64(0x3b2110, BigInt(handles.klass), true);
    dv.setBigUint64(0x3b2118, BigInt(L.vm), true);
    // Asset-loader ANativeActivity context (web worker's verified layout).
    dv.setBigUint64(L.amHolder + 0x10, BigInt(L.assetManager), true);
    dv.setBigUint64(0x3b2130, BigInt(L.amHolder), true);
    stats.anchors = Object.fromEntries([0x3b2110, 0x3b2118, 0x3b2120, 0x3b2130, 0x3b2208]
      .map((a) => ["0x" + a.toString(16), "0x" + dv.getBigUint64(a, true).toString(16)]));
    stats.jniDensity = opts.jniConfig?.density ?? 2.625 * ((opts.width ?? 1920) / 1920);

    setStage("initialize");
    if (typeof ex.f_31c908 !== "function") {
      recordError({ stage, message: "initializeNativeCode not translated" });
      if (strict) throw new Error("initializeNativeCode not translated");
      return stats;
    }
    const filesDir = refs.newString(opts.filesDir ?? "/files");
    const obbDir = refs.newString(opts.obbDir ?? "/obb");
    const extDir = refs.newString(opts.externalDir ?? "/external");
    const config = refs.mint(K_OBJ, "android/content/res/Configuration",
      "Configuration", "");
    const initIssuer = issuerId();
    const game = await callMain("f_31c908", BigInt(L.env), 0x60200010n,
      BigInt(filesDir), BigInt(obbDir), BigInt(extDir), BigInt(L.assetManager),
      0n, BigInt(config));
    stats.initRecord = { threadId: initIssuer,
      jniArg: "0x" + u64(BigInt(L.env)).toString(16) };
    stats.game = u64(game);
    if (!stats.game) {
      recordError({ stage, name: "initializeNativeCode",
        message: "returned a null Game pointer; check " +
          (stats.logs.slice(-3).map((l) => l.message).join(" | ") || "platform shims") });
      if (strict) throw new Error("initializeNativeCode returned null Game");
      return stats;
    }

    setStage("lifecycle");
    for (const [label, exportName, extra] of LIFECYCLE) {
      if (typeof ex[exportName] !== "function") {
        stats.missingExports.push(exportName);
        continue;
      }
      const surface = BigInt(L.inputSurface); // jobject, not ANativeWindow
      // Native main.c:1189 pb_call8(env, 0, game, a0..a3, 0): x1 stays 0.
      // Activity (0x60200010) was passed to initializeNativeCode; Surface
      // (0x60200040) is the x3 argument of the two surface callbacks.
      // ANativeWindow_fromSurface maps this jobject to L.window.
      const args = [BigInt(L.env), 0n, stats.game, ...extra];
      if (label === "onSurfaceCreatedNative") args[3] = surface;
      if (label === "onSurfaceChangedNative") {
        args[3] = surface;
        args[4] = BigInt(opts.width ?? 1920);
        args[5] = BigInt(opts.height ?? 1080);
        args[6] = 1n;
      }
      const lifecycleIssuer = issuerId();
      let value;
      try {
        value = await callLifecycle(exportName, ...args);
      } catch (e) {
        recordError({ stage, name: label, phase: "lifecycle", message: e.message });
        if (strict) throw e;
        value = 0n;
      }
      stats.lifecycle.push({ name: label, result: `0x${u64(value).toString(16)}`,
        threadId: lifecycleIssuer, x1: "0x0",
        jniArg: "0x" + u64(args[0]).toString(16),
        a0: "0x" + u64(args[3]).toString(16) });
      // No synthetic readiness flag: the native game thread learns about the
      // surface through its real looper/condvar (scheduler-owned in thread mode).
    }
    return stats;
  }

  async function step({ budget = THREAD_BUDGET } = {}) {
    if (!booted) throw new Error("call boot() before step()");
    setStage("step");
    if (threadMode === "scene_threads") {
      // The pthread_create shim already spawned the real 0x320334 thread on
      // its own JSPI instance.  Await genuine evidence that it started its
      // looper, with a bounded host-call budget; never synthesize that state.
      const game = stats.threads.find((t) => t.entry === "0x320334" ||
        t.fn === "320334") || stats.spawns.find((s) => s.entry === "0x320334");
      const startCalls = stats.callCount;
      let ticks = 0;
      while (ticks++ < 2000) {
        if (stats.looper.gameThreadEvents > 0) break;
        if (game && (game.status === "done" || game.status === "error")) break;
        if (stats.callCount - startCalls > budget) { stats.stepBudgetExhausted = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      stats.gameLoop = {
        entry: "0x320334",
        thread: game?.id ?? null,
        status: game?.status ?? (game ? "running" : "not-spawned"),
        polls: stats.looper.gameThreadPolls,
        events: stats.looper.gameThreadEvents,
        pipeReads: stats.pipe.gameThreadReads,
        awaitedTicks: ticks,
      };
      if (!stats.looper.gameThreadEvents && !stats.stepBudgetExhausted) {
        recordError({ stage, name: "game loop", phase: "step",
          message: "0x320334 did not reach a ready looper poll" });
      }
      stats.pc = pcOf();
      return stats;
    }
    const pending = platform.state.pendingThread;
    // The native game thread is started once by pthread_create.  A budget
    // abort cannot be resumed mid-WASM in this single-realm build, so never
    // restart it; report the partial state as the first failure instead.
    if (pending && typeof ex.f_320334 === "function" && !platform.state.threadStarted) {
      platform.state.threadStarted = true;
      threadCalls = 0;
      threadRunning = true;
      const previousTag = activeTag;
      activeTag = "0x320334";
      try {
        callExport("f_320334", [pending.arg, 0n, 0n, 0n, 0n, 0n, 0n, 0n], "thread");
        platform.state.threadStatus = "returned";
      } catch (e) {
        if (e.name !== "BudgetError") {
          platform.state.threadStatus = "failed";
          recordError({ stage, name: "game thread", message: e.message });
        } else {
          platform.state.threadStatus = "budget-exhausted";
          recordError({ stage, name: "game thread",
            message: `first ${threadCalls} host calls ran; continuation needs per-thread WASM state` });
        }
      } finally {
        activeTag = previousTag;
        threadRunning = false;
      }
      stats.threads.push({ fn: Number(pending.fn).toString(16), calls: threadCalls,
        status: platform.state.threadStatus });
    }
    stats.pc = pcOf();
    return stats;
  }

  function dispatchPointer(event = {}) {
    stats.inputEvents++;
    stats.input.pointer++;
    if (threadMode !== "scene_threads") platform.state.events.push({ type: "motion", ...event });
    if (threadMode !== "scene_threads") stats.input.looperQueued++;
    const record = { type: "motion", action: event.type ?? event.action,
      x: event.x, y: event.y, pointerId: event.pointerId,
      nonzero: Number.isFinite(event.x) && Number.isFinite(event.y) &&
        (Number(event.x) !== 0 || Number(event.y) !== 0),
      queued: true, threadTag: threadTagOf() };
    if (bridges?.input?.state) {
      record.pendingBefore = bridges.input.state.pendingMotion.length;
    }
    pushSample(stats.input.dispatches, record, "input.dispatchCount");
    try { bridges?.input?.enqueuePointer(event); } catch (e) {
      recordError({ stage: "input", message: e.message });
    }
    const motion = stats.input.dispatches[stats.input.dispatches.length - 1];
    if (motion && bridges?.input?.state) {
      motion.pendingAfter = bridges.input.state.pendingMotion.length;
      motion.accepted = motion.pendingAfter > motion.pendingBefore;
    }
    return stats.inputEvents;
  }

  function dispatchKey(event = {}) {
    stats.inputEvents++;
    stats.input.key++;
    if (threadMode !== "scene_threads") platform.state.events.push({ type: "key", ...event });
    if (threadMode !== "scene_threads") stats.input.looperQueued++;
    pushSample(stats.input.dispatches, { type: "key", action: event.action,
      keyCode: event.androidKeyCode ?? event.keyCode,
      nonzero: Number(event.androidKeyCode ?? event.keyCode) !== 0,
      queued: true, threadTag: threadTagOf() }, "input.dispatchCount");
    try { bridges?.input?.enqueueKey(event); } catch (e) {
      recordError({ stage: "input", message: e.message });
    }
    return stats.inputEvents;
  }

  let saveInFlight = null;
  async function saveState() {
    if (!booted || !stats.game || stats.disposed) return null;
    if (typeof ex.f_31d0d8 !== "function") return null;
    if (saveInFlight) return saveInFlight;
    const pending = (async () => {
      try {
        const value = await callLifecycle("f_31d0d8",
          BigInt(L.env), 0n, stats.game, 0n, 0n, 0n, 0n, 0n);
        stats.saveStates = (stats.saveStates || 0) + 1;
        return value;
      } catch (e) {
        if (stats.disposed || e?.name === "SceneThreadsDisposedError") return null;
        throw e;
      } finally {
        if (saveInFlight === pending) saveInFlight = null;
      }
    })();
    saveInFlight = pending;
    return pending;
  }

  function dispose() {
    try { vfs.closeAll?.(); } catch (e) { stats.warnings.push(`VFS closeAll: ${e.message}`); }
    try { music.dispose(); } catch { /* best effort teardown */ }
    try { audio.sink?.close?.(); } catch { /* best effort teardown */ }
    try { if (audio.worker) threads?.releaseWorker?.(audio.worker); } catch { /* already gone */ }
    audio.worker = null;
    threads?.dispose?.();
    for (const h of refs.refs.keys()) refs.delete(h);
    stats.disposed = true;
  }

  return {
    instance, engineInstance, exports: ex, memory, adapter, jni, platform,
    vfs, bridges, stats, layout: L, boot, step, saveState, dispatchPointer, dispatchKey, dispose,
    threads, opensl,
    // Audio: the pump fires the guest buffer-queue callback (guarded), the
    // telemetry object is the live, JSON-safe view a probe reads.
    pumpAudio, resumeAudio, refreshAudio: () => refreshAudioTelemetry(),
    audio: audioTelemetry,
    // Android music surface: startMusic/stopMusic/gesture/telemetry.
    music,
    /** Earliest recorded divergence, not merely the first array entry: a
     *  late generic ctor error must never hide an earlier unresolved guest
     *  call or condition wait. */
    firstFailure() {
      const all = [...stats.errors, ...stats.unresolved, ...stats.conditions];
      if (!all.length) return null;
      all.sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity));
      return all[0];
    },
    pc: () => pcOf(),
  };
}

export default createSceneRuntime;
