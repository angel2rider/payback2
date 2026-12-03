/** scene_opensl.mjs — silent OpenSL ES 1.0 object model for the static port.
 *
 * Runtime-facing contract
 * -----------------------
 * This module is a *separate, scoped* shim: it does not touch scene_runtime.mjs
 * or the browser emulator.  The translated engine imports exactly one OpenSL
 * symbol (`slCreateEngine`, PLT 0x378910); every other call goes through a
 * vtable pointer we hand back.  We reproduce port/src/opensles_shim.c
 * faithfully, but every function pointer in a guest-visible vtable is a real
 * *guest callable address* obtained from `bindTarget`, so a translated `blr`
 * (lowered to `host_call(target, X0..X7)`) reaches a host handler with the
 * original AArch64 argument registers.  No native JS function object is ever
 * stored in guest memory.
 *
 * Verified call sites (raw img+0xeb544..0xeb774, see the C header comment):
 *   0xeb588 bl slCreateEngine(0x378910)
 *   0xeb59c Realize            object_vtbl[0x00]
 *   0xeb5c0 GetInterface       object_vtbl[0x18]  IID from GOT 0x38dc68 (ENGINE)
 *   0xeb5e8 CreateOutputMix    engine_vtbl[0x38]
 *   0xeb600 Realize            object_vtbl[0x00]  (mix)
 *   0xeb69c CreateAudioPlayer  engine_vtbl[0x10]  IID from GOT 0x38dc70 (BQ)
 *   0xeb6b0 Realize            object_vtbl[0x00]  (player)
 *   0xeb6d8 GetInterface       object_vtbl[0x18]  IID from GOT 0x38dc78 (PLAY)
 *   0xeb6f8 GetInterface       object_vtbl[0x18]  IID = BQ (x19)
 *   0xeb714 BQ RegisterCallback play/BQ cell + 0x18 (cb=0xeb500, ctx=0)
 *   0xeb728 PLAY SetPlayState   play cell + 0x00 (3 = PLAYING)
 *   0xeb744 BQ Enqueue          bq cell + 0x00 (4096 bytes)
 * So these offsets are part of the ABI and are exported as `SL_VTBL` below.
 *
 * Install from the scene runtime *after* the OpenSL data GOT slots have been
 * written (scene_runtime.mjs `putData(0x38dc68/70/78, uuid, true)`):
 *
 *   const sl = installSceneOpenSL({
 *     engine: adapter.engine,                 // Unicorn-like mem/reg access
 *     alloc: (n) => allocator(n),             // guest allocator (returns ptr)
 *     free: libc?.free,                       // used only by sl.dispose()
 *     register: adapter.register,             // name -> handler(e)
 *     bindTarget: (name, handler) => addr,    // MUST return a unique guest address
 *     interfaceIds: {                         // UUID *pointers* (value of the
 *       SL_IID_ENGINE: 0x...,                 //   pointer variable behind the GOT)
 *       SL_IID_PLAY: 0x...,
 *       SL_IID_ANDROIDSIMPLEBUFFERQUEUE: 0x...,
 *     },
 *   });
 *
 * `bindTarget` owns the callable-address namespace: this module never invents
 * an address for a method, it only stores whatever bindTarget returns at the
 * native slot offset.  Duplicate addresses are rejected.  `register` receives
 * `slCreateEngine` plus every named vtable method so a symbol-map dispatcher
 * can also resolve them by name.  `interfaceIds` are compared by *exact
 * pointer identity* only (the native `iid_is` accepts the UUID pointer or the
 * address of the pointer variable behind the GOT).  Missing IDs throw; an
 * unknown IID returns SL_RESULT_FEATURE_UNSUPPORTED with a NULL out-param —
 * there is deliberately no fake success path.
 *
 * Audio capture (this module never talks to an audio device)
 * ----------------------------------------------------------
 * `eng_CreateAudioPlayer` parses the engine's own SLDataSource: an
 * SLDataLocator_AndroidSimpleBufferQueue (type 0x800007bd, numBuffers) plus an
 * SLDataFormat_PCM (formatType, numChannels, samplesPerSec in milliHz,
 * bitsPerSample, containerSize, channelMask, endianness).  Measured values at
 * img+0xeb604 are 2 channels / 44 100 000 milliHz / 16 bits / 16-bit container
 * / mask 3 / little endian, numBuffers 2.  If those pointers are unusable the
 * shim falls back to 44100 Hz, 16-bit, stereo and says so in
 * `queue.format.sourceOfTruth`.
 *
 * `bq_Enqueue` copies `size` bytes out of the guest buffer through the
 * injected engine accessor (`engine.mem_read`), measures them (byte count,
 * nonzero-sample ratio, RMS) and forwards them to `onPcm`, which the scene
 * runtime wires to wasm_translator/scene_audio.mjs (ring buffer + WebAudio).
 * The object model itself stays silent: it never invokes the registered
 * completion callback.  The runtime's `pumpAudio()` does that under its own
 * fault guard, and reports it through `noteCallbackFired()`.
 *
 * Browser-safe: no node: imports, no filesystem access, no Web Audio usage.
 */

/** SLint32 result codes (OpenSLES.h / port/src/opensles_shim.c). */
export const SL_RESULT = Object.freeze({
  SUCCESS: 0x00000000,
  PARAMETER_INVALID: 0x00000002,
  MEMORY_FAILURE: 0x00000004,
  FEATURE_UNSUPPORTED: 0x0000000c,
});

/** SLObjectItf state values. */
export const SL_OBJECT_STATE = Object.freeze({ UNREALIZED: 1, REALIZED: 2 });

/** SLPlayItf play states (1..3 are the 1.0 constants; native stores any u32). */
export const SL_PLAYSTATE = Object.freeze({ STOPPED: 1, PAUSED: 2, PLAYING: 3 });

export const SL_TIME_UNKNOWN = 0xffffffff;

/** SLDataLocator / SLDataFormat tags used by the engine's own data source
 *  (read straight out of img+0xeb604, see the header comment). */
export const SL_LOCATOR = Object.freeze({
  OUTPUTMIX: 0x00000004,
  ANDROIDSIMPLEBUFFERQUEUE: 0x800007bd,
});
export const SL_DATAFORMAT = Object.freeze({
  PCM: 0x00000001,
  PCM_EX: 0x00000002,        // same field offsets for channels/rate/bits
});
export const SL_BYTEORDER = Object.freeze({ BIGENDIAN: 1, LITTLEENDIAN: 2 });

/** Format used when the guest data source cannot be parsed.  It is the real
 *  measured format of this engine, not a guess about the game: 4096 bytes =
 *  1024 frames ≈ 23.2 ms of 44.1 kHz 16-bit stereo. */
export const SL_FALLBACK_FORMAT = Object.freeze({
  numChannels: 2, samplesPerSec: 44100, bitsPerSample: 16,
  containerSize: 16, channelMask: 3, endianness: SL_BYTEORDER.LITTLEENDIAN,
  numBuffers: 2, formatType: SL_DATAFORMAT.PCM_EX,
});

/** Internal object kinds (never guest-visible, mirrors the C enum). */
export const SL_KIND = Object.freeze({ ENGINE: 1, MIX: 2, PLAYER: 3 });

/** Byte offsets of every guest-visible vtable slot.  Do not renumber: the
 *  engine's `ldr x8,[x8,#off] / blr x8` sites depend on these exact values. */
export const SL_VTBL = Object.freeze({
  Object: Object.freeze({
    Realize: 0x00, Resume: 0x08, GetState: 0x10, GetInterface: 0x18,
    RegisterCallback: 0x20, AbortAsyncOperation: 0x28, Destroy: 0x30,
    SetPriority: 0x38, GetPriority: 0x40, SetLossOfControlInterfaces: 0x48,
  }),
  Engine: Object.freeze({
    CreateLEDDevice: 0x00, CreateVibraDevice: 0x08,
    CreateAudioPlayer: 0x10, CreateAudioRecorder: 0x18,
    CreateMidiPlayer: 0x20, CreateListener: 0x28, Create3DGroup: 0x30,
    CreateOutputMix: 0x38, CreateMetadataExtractor: 0x40,
    CreateExtensionObject: 0x48, QueryNumSupportedInterfaces: 0x50,
    QuerySupportedInterfaces: 0x58, QueryNumSupportedExtensions: 0x60,
  }),
  Play: Object.freeze({
    SetPlayState: 0x00, GetPlayState: 0x08, GetDuration: 0x10,
    GetPosition: 0x18, RegisterCallback: 0x20, SetCallbackEventsMask: 0x28,
    GetCallbackEventsMask: 0x30, SetMarkerPosition: 0x38,
    ClearMarkerPosition: 0x40, GetMarkerPosition: 0x48,
    SetPositionUpdatePeriod: 0x50, GetPositionUpdatePeriod: 0x58,
    SetPosition: 0x60, SetPositionPad: 0x68,
  }),
  BufferQueue: Object.freeze({
    Enqueue: 0x00, Clear: 0x08, GetState: 0x10, RegisterCallback: 0x18,
  }),
});

/** GOT slots written by scene_runtime.mjs (address-of-pointer-variable form).
 *  Used only to discover the pointer-variable alias for exact identity checks;
 *  no address here is used as a callable target. */
export const SL_IID_GOT = Object.freeze({
  SL_IID_ENGINE: 0x38dc68,
  SL_IID_ANDROIDSIMPLEBUFFERQUEUE: 0x38dc70,
  SL_IID_PLAY: 0x38dc78,
});

export const SL_IID_KEYS = Object.freeze([
  "SL_IID_ENGINE", "SL_IID_PLAY", "SL_IID_ANDROIDSIMPLEBUFFERQUEUE",
]);

const big = (v) => {
  try { return BigInt(v === undefined || v === null ? 0 : v); }
  catch { return 0n; }
};
const U64 = (v) => BigInt.asUintN(64, big(v));
const ADDR = (v) => {
  const n = Number(U64(v));
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(`guest address out of range: ${String(v)}`);
  }
  return n;
};

/** Normalise an interface-ID key: accept ENGINE / SL_IID_ENGINE / BQ. */
function iidKey(name) {
  let k = String(name || "");
  if (k.startsWith("SL_IID_")) k = k.slice(7);
  if (k === "BQ" || k === "ANDROID_SIMPLE_BUFFER_QUEUE") {
    k = "ANDROIDSIMPLEBUFFERQUEUE";
  }
  return "SL_IID_" + k;
}

/**
 * Install the silent object model.
 *
 * @param {object} opts
 * @param {object} opts.engine Unicorn-like engine (mem_read/mem_write/reg_*)
 * @param {(n:number)=>number|bigint} opts.alloc guest allocator
 * @param {(addr:number)=>void} [opts.free] used by dispose() only
 * @param {(name:string, fn:Function)=>*} opts.register host handler registry
 * @param {(name:string, fn:Function)=>number|bigint} opts.bindTarget returns a
 *        unique guest callable address for a method; the caller wires it into
 *        the host_call dispatcher
 * @param {object} opts.interfaceIds SL_IID_* -> UUID pointer (already written
 *        into guest memory by the scene runtime)
 * @param {object} [opts.gotSlots] override SL_IID_GOT lookup slots
 * @param {(entry:object)=>void} [opts.onEvent] observability hook
 * @returns {object} install handle (vtables, cells, targets, stats, dispatch)
 */
export function installSceneOpenSL({
  engine, alloc, free, register, bindTarget, interfaceIds,
  gotSlots, onEvent, onPcm, readGuest, maxBlockBytes = 1 << 20, trace = false,
  scheduleAfter = (ms, fn) => setTimeout(fn, ms), poison = false,
} = {}) {
  if (!engine || typeof engine.mem_write !== "function" ||
      typeof engine.mem_read !== "function" ||
      typeof engine.reg_read_i64 !== "function") {
    throw new TypeError("installSceneOpenSL needs a Unicorn-like engine");
  }
  if (typeof alloc !== "function" || typeof register !== "function" ||
      typeof bindTarget !== "function") {
    throw new TypeError("installSceneOpenSL needs alloc, register and bindTarget");
  }
  if (!interfaceIds || typeof interfaceIds !== "object") {
    throw new TypeError("installSceneOpenSL needs interfaceIds (SL_IID_* -> UUID pointer)");
  }
  const freeFn = typeof free === "function" ? free : null;
  const slots = { ...SL_IID_GOT, ...(gotSlots || {}) };
  const event = (type, detail) => {
    if (typeof onEvent === "function") onEvent({ type, ...detail });
  };
  // Engine accessor for guest bytes.  `engine.mem_read` is the injected
  // Unicorn-like accessor the runtime already hands to every shim; a caller
  // may override it (tests use an ArrayBuffer-backed fake with the same shape).
  const memRead = typeof readGuest === "function"
    ? readGuest
    : (addr, n) => engine.mem_read(Number(addr), Number(n));
  const sinkPcm = typeof onPcm === "function" ? onPcm : null;
  const MAX_BLOCK = Number.isFinite(maxBlockBytes) && maxBlockBytes > 0
    ? Math.floor(maxBlockBytes) : (1 << 20);
  const readU32 = (addr) => {
    try {
      const b = memRead(Number(addr), 4);
      if (!b || b.length < 4) return null;
      return new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
    } catch { return null; }
  };
  const readPtr = (addr) => {
    try {
      const b = memRead(Number(addr), 8);
      if (!b || b.length < 8) return null;
      return Number(new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0, true));
    } catch { return null; }
  };

  // ---- interface IDs: exact pointer identities only ------------------------
  const ids = Object.create(null);
  const seen = new Set();
  for (const [rawName, rawValue] of Object.entries(interfaceIds)) {
    const name = iidKey(rawName);
    if (!SL_IID_KEYS.includes(name)) continue; // extra IDs are simply unsupported
    const uuid = U64(rawValue);
    if (!uuid) throw new TypeError(`${name} must be a non-zero UUID pointer`);
    if (seen.has(name)) throw new TypeError(`duplicate ${name}`);
    seen.add(name);
    // Native iid_is() also accepts &sl_iid_*_var.  scene_runtime stores that
    // address in the GOT; recover it by one dereference and require the value
    // to match the UUID pointer exactly (no guessing / no near matches).
    let varAddr = null;
    const got = slots[name];
    if (got) {
      try {
        const g = engine.mem_read(ADDR(got), 8);
        if (g && g.length === 8) {
          const candidate = U64(new DataView(g.buffer, g.byteOffset, 8).getBigUint64(0, true));
          if (candidate) {
            const v = engine.mem_read(ADDR(candidate), 8);
            if (v && v.length === 8 &&
                U64(new DataView(v.buffer, v.byteOffset, 8).getBigUint64(0, true)) === uuid) {
              varAddr = candidate;
            }
          }
        }
      } catch { /* engine may be a minimal fake: UUID pointer alone still works */ }
    }
    ids[name] = { uuid, varAddr };
  }
  for (const name of SL_IID_KEYS) {
    if (!ids[name]) throw new TypeError(`installSceneOpenSL missing ${name}`);
  }
  const iidIs = (iid, name) => {
    const rec = ids[name];
    const a = U64(iid);
    return a === rec.uuid || (rec.varAddr !== null && a === rec.varAddr);
  };

  // ---- guest memory helpers ------------------------------------------------
  const allocations = new Set();
  function allocate(size) {
    const p = ADDR(alloc(Math.max(1, size)));
    if (!p) throw new Error("OpenSL guest allocation returned NULL");
    allocations.add(p);
    return p;
  }
  function put64(addr, value) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, U64(value), true);
    engine.mem_write(Number(addr), b);
  }
  function put32(addr, value) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, Number(BigInt.asUintN(32, big(value))), true);
    engine.mem_write(Number(addr), b);
  }
  const argsOf = (e) => Array.from({ length: 8 }, (_, i) => U64(e.reg_read_i64(i)));

  // ---- object table (C layout mirrored into guest memory) ------------------
  // sl_obj: vtbl @0, state @8, kind @0xc.
  // sl_player: base(16), play_cell @0x10, bq_cell @0x18, play_state @0x20,
  //   bq_count @0x24, bq_index @0x28, pad @0x2c, play_cb @0x30, play_ctx @0x38,
  //   bq_cb @0x40, bq_ctx @0x48.
  const OBJ_SIZE = 0x10;
  const PLAYER_SIZE = 0x50;
  const CELL_SIZE = 8;
  const objects = new Map();   // guest addr -> record
  const cells = new Map();     // guest addr (cell) -> { kind, owner, vtbl }
  const targets = new Map();   // method name -> guest address
  const byAddress = new Map(); // guest address -> { name, fn }
  const handlers = new Map();  // method name -> fn
  const stats = {
    createEngine: 0, createMix: 0, createPlayer: 0,
    interfacesGranted: 0, interfacesRejected: 0, unsupported: 0,
    realize: 0, destroy: 0, enqueues: 0, clears: 0,
    callbacksRegistered: 0, callbacksFired: 0, // fired only by runtime.pumpAudio()
    playStateWrites: 0,
    // PCM capture (bytes copied out of the guest buffer by bq_Enqueue).
    pcmBlocks: 0, pcmBytes: 0, pcmSamples: 0, pcmNonzeroSamples: 0,
    pcmLastRms: 0, pcmLastNonzeroRatio: 0, pcmLastFrames: 0,
    pcmReadFailures: 0,
    // Per-method call counts, filled only when the runtime asks for them
    // (?traceSL=1).  The in-match call mix is the cheapest way to see which
    // OpenSL method a silent path stops reaching, so it is worth keeping.
    slCalls: trace ? Object.create(null) : null,
  };

  // ---- audio format recovered from the engine's own SLDataSource -----------
  // The guest producer state the runtime's pump needs; filled in by
  // CreateAudioPlayer (format) and Enqueue/RegisterCallback (queue identity).
  const queue = {
    /** Registered completion callback (guest address) and its context. */
    callback: 0n, context: 0n, callbackRegistered: false,
    /** Buffer-queue interface cell the callback tail-calls Enqueue on. */
    cell: 0n, player: 0n,
    /** Last buffer handed to Enqueue (the engine reuses one static block). */
    bufferPtr: 0, bufferSize: 0,
    format: { ...SL_FALLBACK_FORMAT },
    formatSource: "fallback: CreateAudioPlayer data source not parsed",
    bytesPerFrame: 4,
    framesPerBuffer: 1024,
    bufferDurationMs: 23.22,
  };
  const formatIsUsable = (f) => !!f &&
    Number.isInteger(f.numChannels) && f.numChannels >= 1 && f.numChannels <= 8 &&
    Number.isInteger(f.samplesPerSecMilliHz) &&
    f.samplesPerSecMilliHz >= 8000000 && f.samplesPerSecMilliHz <= 192000000 &&
    [8, 16, 32].includes(f.bitsPerSample);
  /** Parse {pLocator,pFormat} (SLDataSource) into queue.format.  Returns a
   *  short status string; never throws and never invents a format.  The guest
   *  carries SL millisecond-hertz; `samplesPerSec` is normalised to Hz because
   *  every consumer (AudioContext, buffer duration) works in Hz, and the raw
   *  value stays available as `samplesPerSecMilliHz`. */
  function parseAudioSource(pSrc) {
    const src = Number(pSrc) || 0;
    if (!src) return "fallback: NULL SLDataSource";
    const pLocator = readPtr(src);
    const pFormat = readPtr(src + 8);
    if (!pLocator || !pFormat) return "fallback: unreadable SLDataSource";
    const locatorType = readU32(pLocator);
    const numBuffers = readU32(pLocator + 4);
    const formatType = readU32(pFormat);
    const numChannels = readU32(pFormat + 4);
    const samplesPerSecMilliHz = readU32(pFormat + 8);
    const bitsPerSample = readU32(pFormat + 12);
    const containerSize = readU32(pFormat + 16);
    const channelMask = readU32(pFormat + 20);
    const endianness = readU32(pFormat + 24);
    const parsed = {
      numChannels, samplesPerSecMilliHz, bitsPerSample, containerSize,
      containerChannelMask: channelMask, endianness, numBuffers, formatType,
      locatorType,
    };
    if (!formatIsUsable(parsed)) {
      return `fallback: implausible SLDataFormat_PCM ${JSON.stringify(parsed)}`;
    }
    queue.format = {
      ...parsed,
      samplesPerSec: Math.round(samplesPerSecMilliHz / 1000),
    };
    queue.bytesPerFrame = Math.max(1, numChannels * Math.max(8, bitsPerSample) / 8);
    queue.framesPerBuffer = 0; // known from the first Enqueue size
    queue.bufferDurationMs = 0;
    queue.locatorType = locatorType ?? null;
    queue.numBuffers = numBuffers ?? null;
    queue.formatType = formatType ?? null;
    return "parsed";
  }
  function noteBufferSize(size) {
    const sizeN = Number(size) || 0;
    if (sizeN <= 0) return;
    queue.framesPerBuffer = Math.max(1, Math.floor(sizeN / queue.bytesPerFrame));
    queue.bufferDurationMs = queue.framesPerBuffer / (queue.format.samplesPerSec / 1000);
  }

  function objectOf(self) { return objects.get(U64(self)) || null; }
  function cellOf(self) { return cells.get(U64(self)) || null; }

  function newObject(kind, vtbl, state = SL_OBJECT_STATE.UNREALIZED) {
    const addr = allocate(kind === SL_KIND.PLAYER ? PLAYER_SIZE : OBJ_SIZE);
    const rec = {
      addr, kind, state, vtbl, playCell: 0, bqCell: 0,
      playState: SL_PLAYSTATE.STOPPED, bqCount: 0, bqIndex: 0,
      playCb: 0n, playCtx: 0n, bqCb: 0n, bqCtx: 0n, destroyed: false,
    };
    objects.set(U64(addr), rec);
    put64(addr + 0x00, vtbl);
    put32(addr + 0x08, state);
    put32(addr + 0x0c, kind);
    if (kind === SL_KIND.PLAYER) {
      put32(addr + 0x20, rec.playState);
      put32(addr + 0x24, 0);
      put32(addr + 0x28, 0);
    }
    return rec;
  }

  function newCell(kind, owner, vtbl) {
    const addr = allocate(CELL_SIZE);
    cells.set(U64(addr), { kind, owner, vtbl });
    put64(addr, vtbl); // guest loads the interface vtable with ldr xN,[cell]
    return addr;
  }

  // ---- SLObjectItf methods -------------------------------------------------
  function obj_Realize(e) {
    const a = argsOf(e);
    const o = objectOf(a[0]);
    if (o) { o.state = SL_OBJECT_STATE.REALIZED; put32(o.addr + 8, o.state); }
    stats.realize++;
    event("Realize", { kind: o?.kind ?? 0 });
    return SL_RESULT.SUCCESS;
  }
  function obj_Resume() { return SL_RESULT.SUCCESS; }
  function obj_GetState(e) {
    const a = argsOf(e);
    const o = objectOf(a[0]);
    if (a[1]) put32(a[1], o ? o.state : SL_OBJECT_STATE.UNREALIZED);
    return SL_RESULT.SUCCESS;
  }
  function obj_GetInterface(e) {
    const a = argsOf(e);
    const [self, iid, out] = a;
    if (!out) return SL_RESULT.PARAMETER_INVALID;
    const o = objectOf(self);
    if (o && o.kind === SL_KIND.ENGINE && iidIs(iid, "SL_IID_ENGINE")) {
      put64(out, engineCell);
      stats.interfacesGranted++;
      event("GetInterface", { kind: o.kind, iid: "ENGINE" });
      return SL_RESULT.SUCCESS;
    }
    if (o && o.kind === SL_KIND.PLAYER) {
      if (iidIs(iid, "SL_IID_PLAY")) {
        put64(out, o.playCell);
        stats.interfacesGranted++;
        event("GetInterface", { kind: o.kind, iid: "PLAY" });
        return SL_RESULT.SUCCESS;
      }
      if (iidIs(iid, "SL_IID_ANDROIDSIMPLEBUFFERQUEUE")) {
        put64(out, o.bqCell);
        stats.interfacesGranted++;
        event("GetInterface", { kind: o.kind, iid: "ANDROIDSIMPLEBUFFERQUEUE" });
        return SL_RESULT.SUCCESS;
      }
    }
    // No fake success for an unknown IID or the wrong object kind.
    put64(out, 0n);
    stats.interfacesRejected++;
    event("GetInterface", { kind: o?.kind ?? 0, iid: "0x" + iid.toString(16), result: "unsupported" });
    return SL_RESULT.FEATURE_UNSUPPORTED;
  }
  function obj_RegisterCallback() { return SL_RESULT.SUCCESS; }
  function obj_AbortAsyncOperation() { return SL_RESULT.SUCCESS; }
  function obj_Destroy(e) {
    const a = argsOf(e);
    const o = objectOf(a[0]);
    if (o) {
      o.state = 0;         // native leaks the allocation across guest threads
      o.destroyed = true;  // bookkeeping only; stale calls still behave natively
      put32(o.addr + 8, 0);
    }
    stats.destroy++;
    event("Destroy", { kind: o?.kind ?? 0 });
    return SL_RESULT.SUCCESS;
  }
  function obj_SetPriority() { return SL_RESULT.SUCCESS; }
  function obj_GetPriority(e) {
    const a = argsOf(e);
    if (a[1]) put32(a[1], 0);
    if (a[2]) put32(a[2], 0);
    return SL_RESULT.SUCCESS;
  }
  function obj_SetLossOfControlInterfaces() { return SL_RESULT.SUCCESS; }

  const OBJECT_METHODS = [
    ["Realize", obj_Realize], ["Resume", obj_Resume],
    ["GetState", obj_GetState], ["GetInterface", obj_GetInterface],
    ["RegisterCallback", obj_RegisterCallback],
    ["AbortAsyncOperation", obj_AbortAsyncOperation],
    ["Destroy", obj_Destroy], ["SetPriority", obj_SetPriority],
    ["GetPriority", obj_GetPriority],
    ["SetLossOfControlInterfaces", obj_SetLossOfControlInterfaces],
  ];

  // ---- SLEngineItf methods -------------------------------------------------
  function engUnsupported(e) {
    const a = argsOf(e);
    if (a[1]) put64(a[1], 0n);
    stats.unsupported++;
    return SL_RESULT.FEATURE_UNSUPPORTED;
  }
  function eng_CreateAudioPlayer(e) {
    const a = argsOf(e);
    const pPlayer = a[1];
    if (!pPlayer) return SL_RESULT.PARAMETER_INVALID;
    let p;
    try { p = newObject(SL_KIND.PLAYER, objectVtbl); }
    catch { return SL_RESULT.MEMORY_FAILURE; }
    p.playCell = newCell("play", p.addr, playVtbl);
    p.bqCell = newCell("bq", p.addr, bqVtbl);
    put64(p.addr + 0x10, p.playCell);
    put64(p.addr + 0x18, p.bqCell);
    put64(pPlayer, p.addr);
    // a[2] = const SLDataSource* (a[3] is the SLDataSink; its OutputMix
    // locator carries no PCM format).  The engine passes both from
    // img+0xeb604 as described in the header comment.
    const source = parseAudioSource(a[2]);
    queue.formatSource = source;
    queue.player = p.addr;
    queue.cell = p.bqCell;
    stats.createPlayer++;
    event("CreateAudioPlayer", { addr: p.addr, formatSource: source,
      numChannels: queue.format.numChannels,
      samplesPerSec: queue.format.samplesPerSec,
      bitsPerSample: queue.format.bitsPerSample,
      numBuffers: queue.format.numBuffers ?? null });
    return SL_RESULT.SUCCESS;
  }
  function eng_CreateOutputMix(e) {
    const a = argsOf(e);
    const pMix = a[1];
    if (!pMix) return SL_RESULT.PARAMETER_INVALID;
    let m;
    try { m = newObject(SL_KIND.MIX, objectVtbl); }
    catch { return SL_RESULT.MEMORY_FAILURE; }
    put64(pMix, m.addr);
    stats.createMix++;
    event("CreateOutputMix", { addr: m.addr });
    return SL_RESULT.SUCCESS;
  }
  function eng_QueryNumSupportedInterfaces(e) {
    const a = argsOf(e);
    if (a[1]) put32(a[1], 3);
    return SL_RESULT.SUCCESS;
  }
  function eng_QuerySupportedInterfaces(e) {
    const a = argsOf(e);
    if (!a[2] || a[1] >= 3n) return SL_RESULT.PARAMETER_INVALID;
    const order = ["SL_IID_ENGINE", "SL_IID_PLAY", "SL_IID_ANDROIDSIMPLEBUFFERQUEUE"];
    put64(a[2], ids[order[Number(a[1])]].uuid);
    return SL_RESULT.SUCCESS;
  }
  const ENGINE_METHODS = [
    ["CreateLEDDevice", engUnsupported],
    ["CreateVibraDevice", engUnsupported],
    ["CreateAudioPlayer", eng_CreateAudioPlayer],
    ["CreateAudioRecorder", engUnsupported],
    ["CreateMidiPlayer", engUnsupported],
    ["CreateListener", engUnsupported],
    ["Create3DGroup", engUnsupported],
    ["CreateOutputMix", eng_CreateOutputMix],
    ["CreateMetadataExtractor", engUnsupported],
    ["CreateExtensionObject", engUnsupported],
    ["QueryNumSupportedInterfaces", eng_QueryNumSupportedInterfaces],
    ["QuerySupportedInterfaces", eng_QuerySupportedInterfaces],
    ["QueryNumSupportedExtensions", engUnsupported],
  ];

  // ---- SLPlayItf methods ---------------------------------------------------
  function playerFromCell(self) {
    const c = cellOf(self);
    return c ? objects.get(U64(c.owner)) || null : null;
  }
  function play_SetPlayState(e) {
    const a = argsOf(e);
    const p = playerFromCell(a[0]);
    if (p) { p.playState = a[1]; put32(p.addr + 0x20, Number(a[1])); }
    stats.playStateWrites++;
    event("SetPlayState", { state: String(a[1]) });
    return SL_RESULT.SUCCESS;
  }
  function play_GetPlayState(e) {
    const a = argsOf(e);
    const p = playerFromCell(a[0]);
    if (a[1]) put32(a[1], p ? p.playState : SL_PLAYSTATE.STOPPED);
    return SL_RESULT.SUCCESS;
  }
  function play_GetDuration(e) {
    const a = argsOf(e);
    if (a[1]) put32(a[1], SL_TIME_UNKNOWN);
    return SL_RESULT.SUCCESS;
  }
  function play_GetPosition(e) {
    const a = argsOf(e);
    if (a[1]) put32(a[1], 0);
    return SL_RESULT.SUCCESS;
  }
  function play_RegisterCallback(e) {
    const a = argsOf(e);
    const p = playerFromCell(a[0]);
    if (p) {
      p.playCb = a[1]; p.playCtx = a[2];
      put64(p.addr + 0x30, a[1]); put64(p.addr + 0x38, a[2]);
    }
    stats.callbacksRegistered++; // stored, never invoked
    event("PlayRegisterCallback", { cb: "0x" + a[1].toString(16) });
    return SL_RESULT.SUCCESS;
  }
  function play_SetCallbackEventsMask() { return SL_RESULT.SUCCESS; }
  function play_GetCallbackEventsMask(e) {
    const a = argsOf(e);
    if (a[1]) put32(a[1], 0);
    return SL_RESULT.SUCCESS;
  }
  function play_SetMarkerPosition() { return SL_RESULT.SUCCESS; }
  function play_ClearMarkerPosition() { return SL_RESULT.SUCCESS; }
  function play_GetMarkerPosition(e) {
    const a = argsOf(e);
    if (a[1]) put32(a[1], 0);
    return SL_RESULT.SUCCESS;
  }
  function play_SetPositionUpdatePeriod() { return SL_RESULT.SUCCESS; }
  function play_GetPositionUpdatePeriod(e) {
    const a = argsOf(e);
    if (a[1]) put32(a[1], 1000);
    return SL_RESULT.SUCCESS;
  }
  function play_SetPosition() { return SL_RESULT.SUCCESS; }
  const PLAY_METHODS = [
    ["SetPlayState", play_SetPlayState], ["GetPlayState", play_GetPlayState],
    ["GetDuration", play_GetDuration], ["GetPosition", play_GetPosition],
    ["RegisterCallback", play_RegisterCallback],
    ["SetCallbackEventsMask", play_SetCallbackEventsMask],
    ["GetCallbackEventsMask", play_GetCallbackEventsMask],
    ["SetMarkerPosition", play_SetMarkerPosition],
    ["ClearMarkerPosition", play_ClearMarkerPosition],
    ["GetMarkerPosition", play_GetMarkerPosition],
    ["SetPositionUpdatePeriod", play_SetPositionUpdatePeriod],
    ["GetPositionUpdatePeriod", play_GetPositionUpdatePeriod],
    ["SetPosition", play_SetPosition],
    ["SetPositionPad", play_SetPosition], // 1.1 pad slot, same as native
  ];

  // ---- SLAndroidSimpleBufferQueueItf methods -------------------------------
  /** Measure one PCM block and forward it to the sink.  The block is copied
   *  out of guest memory here and nowhere else: the engine reuses the same
   *  static buffer for every Enqueue, so a late read would see a refilled
   *  block rather than the one that was enqueued. */
  function captureBlock(ptrU64, sizeU64) {
    // No PCM consumer (plain Node validator, ?audio=0): stay exactly as silent
    // and as cheap as the model was before audio existed - no copy, no scan.
    if (!sinkPcm) return null;
    const size = Math.min(Number(sizeU64) || 0, MAX_BLOCK);
    const ptr = Number(ptrU64) || 0;
    if (!size || !ptr) { stats.pcmReadFailures++; return null; }
    let bytes;
    try { bytes = memRead(ptr, size); }
    catch (e) { stats.pcmReadFailures++; queue.lastError = `mem_read: ${e.message || e}`; return null; }
    if (!bytes || bytes.length !== size) {
      stats.pcmReadFailures++;
      queue.lastError = `short read ${bytes ? bytes.length : 0}/${size} at 0x${ptr.toString(16)}`;
      return null;
    }
    const block = bytes instanceof Uint8Array ? new Uint8Array(bytes) : new Uint8Array(bytes);
    const bits = queue.format.bitsPerSample;
    let samples = 0, nonzero = 0, sumSq = 0;
    if (bits === 8) {
      for (let i = 0; i < block.length; i++) {
        const v = (block[i] - 128) / 128;
        if (v !== 0) nonzero++;
        sumSq += v * v;
        samples++;
      }
    } else {
      const count = Math.floor(block.length / 2);
      const bdv = new DataView(block.buffer, block.byteOffset, count * 2);
      for (let i = 0; i < count; i++) {
        const v = bdv.getInt16(i * 2, true) / 32768;
        if (v !== 0) nonzero++;
        sumSq += v * v;
        samples++;
      }
    }
    const rms = samples ? Math.sqrt(sumSq / samples) : 0;
    stats.pcmBlocks++;
    stats.pcmBytes += block.length;
    stats.pcmSamples += samples;
    stats.pcmNonzeroSamples += nonzero;
    stats.pcmLastRms = rms;
    stats.pcmLastNonzeroRatio = samples ? nonzero / samples : 0;
    stats.pcmLastFrames = Math.floor(samples / queue.format.numChannels);
    queue.bufferPtr = ptr;
    queue.bufferSize = block.length;
    noteBufferSize(block.length);
    if (sinkPcm) {
      try { sinkPcm(block, queue.format); }
      catch (e) { queue.lastError = `onPcm: ${e.message || e}`; }
    }
    return block;
  }

  const reuseAuthority = new Map(); // buffer address -> last sequence that enqueued it
  // Buffers this probe has written 0xAA into.  A poisoned buffer that the guest
  // never rewrites gets enqueued later with the pattern still in it, and counting
  // that as audio would be the instrument inventing the very signal it is meant to
  // measure - so poisoned addresses are excluded from every audio statistic until
  // the guest rewrites them.
  const poisonedSet = new Set();

  function bq_Enqueue(e) {
    const a = argsOf(e);
    const p = playerFromCell(a[0]);
    if (p) { p.bqCount++; put32(p.addr + 0x24, p.bqCount); }
    stats.enqueues++;
    // a[1] = buffer address, a[2] = size in bytes (verified at img+0xeb730).
    const contaminated = poisonedSet.delete(String(a[1]));
    if (contaminated) stats.pcmSkippedPoison = (stats.pcmSkippedPoison || 0) + 1;
    const block = contaminated ? null : captureBlock(a[1], a[2]);
    // Who is enqueuing?  x30 at entry is the guest return address, so this names
    // the exact mixer call site that drives playback.  Native plays music and web
    // does not despite an identical OpenSL call mix, so the remaining candidate is
    // a *different mixer* running, and the caller PC settles that in one run
    // instead of another round of guessing at the fork byte.
    try {
      const ra = Number(engine.reg_read_i64(30)) >>> 0;
      if (!stats.enqueueCallers) stats.enqueueCallers = Object.create(null);
      const key = "0x" + ra.toString(16);
      stats.enqueueCallers[key] = (stats.enqueueCallers[key] || 0) + 1;
    } catch { /* return address unavailable; counting is best-effort */ }
    event("Enqueue", { bytes: String(a[2]),
      nonzero: block ? Number(stats.pcmLastNonzeroRatio.toFixed(6)) : null,
      rms: block ? Number(stats.pcmLastRms.toFixed(6)) : null });
    // Does the guest fill this buffer AFTER enqueueing it?  We capture at Enqueue,
    // so a producer that mixes during the completion callback would look exactly
    // like silence: every block we ever measure reads zero while the game is
    // happily making sound.  Re-reading the same address shortly afterwards
    // separates "the mixer produces nothing" from "I measured the wrong moment",
    // and those two have completely different fixes.
    // Poison probe (?traceSL=1): after enqueueing, overwrite the buffer with 0xAA
    // and see whether the guest ever writes it back. Zeros at Enqueue are
    // ambiguous - the guest may be mixing silence, or may never touch this memory
    // at all - and those two need different fixes. If the pattern survives, the
    // producer is writing somewhere else (or not running); if it is gone, the guest
    // really is mixing zeros into the very buffer it hands us.
    // Needs its own flag, not just ?traceSL=1: this writes into guest memory, so it
    // must never be reachable by a run that only meant to count call sites.
    if (block && poison && a[2] && (stats.enqueues % 43) === 0) {
      const paddr = Number(a[1]), plen = Math.min(Number(a[2]), 8192);
      scheduleAfter(100, () => {
        try {
          const fill = new Uint8Array(plen).fill(0xaa);
          engine.mem_write(paddr, fill);
          poisonedSet.add(String(paddr));
          stats.poisonFills = (stats.poisonFills || 0) + 1;
          scheduleAfter(200, () => {
            try {
              const back = engine.mem_read(paddr, plen);
              let kept = 0;
              for (let i = 0; i < back.length; i++) if (back[i] === 0xaa) kept++;
              stats.poisonLastKept = kept;
              stats.poisonLastLen = plen;
              stats.poisonTotal = (stats.poisonTotal || 0) + 1;
              if (kept === plen) stats.poisonUntouched = (stats.poisonUntouched || 0) + 1;
              else if (kept === 0) stats.poisonFullyOverwritten = (stats.poisonFullyOverwritten || 0) + 1;
            } catch { /* buffer unmapped */ }
          });
        } catch { /* buffer unmapped */ }
      });
    }
    // Opt-in only (?traceSL=1): one timer per block at 43 blocks/s is real
    // overhead, and this instrument exists to answer a question, not to run in
    // every session.
    if (block && trace) {
      const addr = a[1], bytes = a[2], seq = stats.enqueues;
      // Reuse guard: OpenSL buffers cycle every ~23 ms, so by the time the late
      // read happens the guest may already have refilled this address with the
      // NEXT block.  Counting that as "data appeared after enqueue" is exactly the
      // false positive that would send me rewriting a capture path that is
      // actually correct - so only sample when no later enqueue touched the
      // address, and keep the discarded samples visible rather than dropping them.
      reuseAuthority.set(String(addr), seq);
      scheduleAfter(200, () => {
        if (reuseAuthority.get(String(addr)) !== seq) { stats.pcmLateReused = (stats.pcmLateReused || 0) + 1; return; }
        let late = null;
        try { late = captureBlock(addr, bytes); } catch { /* buffer gone */ }
        if (!late || !late.length) return;
        let count = 0;
        for (let i = 0; i + 1 < late.length; i += 2) if (late[i] || late[i + 1]) count++;
        stats.pcmLateSamples = count;
        stats.pcmLateNonzero = count;
        stats.pcmLateStable = (stats.pcmLateStable || 0) + 1;
        if (count > 0) stats.pcmLateStableHits = (stats.pcmLateStableHits || 0) + 1;
      });
    }
    return SL_RESULT.SUCCESS; // the completion callback is runtime.pumpAudio()'s job
  }
  function bq_Clear(e) {
    const a = argsOf(e);
    const p = playerFromCell(a[0]);
    if (p) { p.bqCount = 0; put32(p.addr + 0x24, 0); }
    stats.clears++;
    return SL_RESULT.SUCCESS;
  }
  function bq_GetState(e) {
    const a = argsOf(e);
    const p = playerFromCell(a[0]);
    if (a[1]) {
      put32(a[1], p ? p.bqCount : 0);
      put32(a[1] + 4n, p ? p.bqIndex : 0);
    }
    return SL_RESULT.SUCCESS;
  }
  function bq_RegisterCallback(e) {
    const a = argsOf(e);
    const p = playerFromCell(a[0]);
    if (p) {
      p.bqCb = a[1]; p.bqCtx = a[2];
      put64(p.addr + 0x40, a[1]); put64(p.addr + 0x48, a[2]);
      queue.callback = a[1];
      queue.context = a[2];
      queue.cell = a[0];
      queue.callbackRegistered = a[1] !== 0n;
    }
    stats.callbacksRegistered++;
    event("BQRegisterCallback", { cb: "0x" + a[1].toString(16), ctx: "0x" + a[2].toString(16) });
    return SL_RESULT.SUCCESS;
  }
  const BQ_METHODS = [
    ["Enqueue", bq_Enqueue], ["Clear", bq_Clear],
    ["GetState", bq_GetState], ["RegisterCallback", bq_RegisterCallback],
  ];

  // ---- build guest vtables (slots are bindTarget addresses, at native offsets)
  function buildVtbl(label, methods) {
    const addr = allocate(methods.length * 8);
    methods.forEach(([method, fn], index) => {
      const name = `${label}.${method}`;
      if (stats.slCalls) {
        const inner = fn;
        fn = (e) => {
          stats.slCalls[name] = (stats.slCalls[name] || 0) + 1;
          return inner(e);
        };
      }
      const target = ADDR(bindTarget(name, fn));
      if (!target) throw new Error(`bindTarget returned NULL for ${name}`);
      const prev = byAddress.get(target);
      if (prev && prev.name !== name) {
        throw new Error(`bindTarget reused address 0x${target.toString(16)} for ${prev.name} and ${name}`);
      }
      byAddress.set(target, { name, fn });
      targets.set(name, target);
      handlers.set(name, fn);
      register(name, fn); // name-based dispatch is a convenience, not the namespace
      put64(addr + index * 8, target);
    });
    return addr;
  }

  const objectVtbl = buildVtbl("SLObjectItf", OBJECT_METHODS);
  const engineVtbl = buildVtbl("SLEngineItf", ENGINE_METHODS);
  const playVtbl = buildVtbl("SLPlayItf", PLAY_METHODS);
  const bqVtbl = buildVtbl("SLAndroidSimpleBufferQueueItf", BQ_METHODS);

  const engineObject = newObject(SL_KIND.ENGINE, objectVtbl, SL_OBJECT_STATE.REALIZED);
  const engineCell = newCell("engine", engineObject.addr, engineVtbl);

  // ---- slCreateEngine: the only imported OpenSL symbol ----------------------
  function slCreateEngine(e) {
    const a = argsOf(e);
    if (!a[0]) return SL_RESULT.PARAMETER_INVALID;
    put64(a[0], engineObject.addr);
    stats.createEngine++;
    event("slCreateEngine", { engine: "0x" + engineObject.addr.toString(16) });
    return SL_RESULT.SUCCESS;
  }
  register("slCreateEngine", slCreateEngine);
  handlers.set("slCreateEngine", slCreateEngine);

  /** Optional direct dispatch for a bindTarget address (tests / hosts that do
   *  not have a PLT map).  Production should route through host_call. */
  function dispatch(addr, e = engine) {
    const rec = byAddress.get(U64(addr));
    return rec ? rec.fn(e) : undefined;
  }

  /** The runtime's pump calls this after a successful guest callback.  It only
   *  records telemetry: nothing here invokes guest code. */
  function noteCallbackFired(info = {}) {
    stats.callbacksFired++;
    if (info.error) queue.lastError = String(info.error);
    return stats.callbacksFired;
  }

  /** Read-only view for the runtime pump / probes. */
  function queueState() {
    return {
      callback: queue.callback,
      context: queue.context,
      cell: queue.cell,
      player: queue.player,
      callbackRegistered: queue.callbackRegistered &&
        queue.callback !== 0n && stats.playStateWrites > 0,
      bufferPtr: queue.bufferPtr,
      bufferSize: queue.bufferSize,
      frameBytes: queue.bytesPerFrame,
      framesPerBuffer: queue.framesPerBuffer,
      bufferDurationMs: queue.bufferDurationMs,
      format: { ...queue.format },
      formatSource: queue.formatSource,
      lastError: queue.lastError ?? null,
    };
  }

  function dispose() {
    if (!freeFn) return false;
    for (const p of allocations) {
      try { freeFn(p); } catch { /* teardown is best-effort */ }
    }
    allocations.clear();
    return true;
  }

  function describe() {
    const at = (v) => "0x" + Number(U64(v)).toString(16);
    return [
      "silent OpenSL ES 1.0 object model (port/src/opensles_shim.c semantics)",
      `  slCreateEngine -> ${at(engineObject.addr)} (state REALIZED)`,
      `  object vtbl ${at(objectVtbl)} engine vtbl ${at(engineVtbl)}`,
      `  play vtbl ${at(playVtbl)} bq vtbl ${at(bqVtbl)}`,
      `  ${targets.size} guest callable methods via bindTarget; completion callback runs only via runtime.pumpAudio()`,
      ...SL_IID_KEYS.map((k) => `  ${k}: uuid ${at(ids[k].uuid)} var ${ids[k].varAddr === null ? "-" : at(ids[k].varAddr)}`),
    ].join("\n");
  }

  return {
    installed: true,
    engine: engineObject.addr,
    engineCell,
    vtables: Object.freeze({
      object: objectVtbl, engine: engineVtbl, play: playVtbl, bq: bqVtbl,
    }),
    stats, interfaceIds: ids, targets, byAddress, handlers, queue,
    slCreateEngine, dispatch, dispose, describe,
    noteCallbackFired, queueState,
  };
}

export default installSceneOpenSL;
