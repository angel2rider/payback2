/** Android/platform shims for the translated engine, grounded in port/src/.
 *
 * The native harness (port/src/android_shim.c, pthread_shim.c, main.c) shows
 * that the engine needs real, *stable* objects for ALooper, ANativeWindow and
 * thread state — returning 0 makes `NativeCode`'s constructor log
 * "Unable to retrieve native ALooper" and destroy the Game object.  This module
 * supplies those objects plus TLS/errno/pipe/GameActivity behaviour inside
 * linear memory.  No DOM, no node: imports: usable in Node and the browser.
 *
 * Host-call handlers have the Unicorn-like signature `(engine) => value`;
 * `engine.reg_read_i64(n)` yields Xn as bigint and `mem_read/mem_write` access
 * guest memory.  Registering is the caller's job (`install(adapter)`).
 */

export const PLATFORM_LAYOUT = Object.freeze({
  looper: 0x02810000,
  window: 0x02820000,
  activity: 0x02830000,
  tlsBase: 0x0d000000,
  tlsSize: 0x00010000,
  errno: 0x0d001000,
  pipeBase: 0x02840000,
  stringScratch: 0x02850000,
  stackSlot: 0x0f000000,
});

const u64 = (v) => BigInt.asUintN(64, BigInt(v || 0));
const num = (v) => Number(BigInt.asIntN(64, BigInt(v || 0)));

function cString(e, ptr, max = 0x1000) {
  ptr = num(ptr);
  if (!ptr) return "";
  const bytes = e.mem_read(ptr, Math.min(max, 0x1000));
  let end = 0;
  while (end < bytes.length && bytes[end]) end++;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

function write64(e, addr, value) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, u64(value), true);
  e.mem_write(addr, b);
}

function read64(e, addr) {
  const b = e.mem_read(addr, 8);
  return b.length === 8 ? new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0, true) : 0n;
}

function write32(e, addr, value) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, Number(u64(value)) >>> 0, true);
  e.mem_write(addr, b);
}

/** Formatted __android_log_print line (the engine uses plain %s/%d/%x). */
export function formatAndroidLog(fmt, args, memRead = null) {
  let out = "";
  let i = 0;
  for (let p = 0; p < fmt.length; p++) {
    if (fmt[p] !== "%" || p + 1 >= fmt.length) { out += fmt[p]; continue; }
    let q = p + 1;
    while (q < fmt.length && "-+ #0123456789.l".includes(fmt[q])) q++;
    if (q === fmt.length) { out += fmt.slice(p); break; }
    const spec = fmt[q];
    if (spec === "%") { out += "%"; p = q; continue; }
    const v = args[i++];
    const bits = fmt.slice(p + 1, q).includes("l") ? 64 : 32;
    if (spec === "s") {
      out += v === undefined || num(v) === 0 || !memRead
        ? "(null)" : cString({ mem_read: memRead }, v);
    } else if (spec === "d" || spec === "i") out += BigInt.asIntN(bits, u64(v)).toString();
    else if (spec === "u") out += BigInt.asUintN(bits, u64(v)).toString();
    else if (spec === "x") out += BigInt.asUintN(bits, u64(v)).toString(16);
    else if (spec === "p") out += "0x" + u64(v).toString(16);
    else if (spec === "f") out += String(Number(v));
    else out += String(num(v));
    p = q;
  }
  return out;
}

/**
 * @param {object} args
 * @param {object} args.engine Unicorn-like engine
 * @param {object} [args.layout] overrides
 * @param {number} [args.width] native surface width in pixels
 * @param {number} [args.height] native surface height in pixels
 * @param {Function} [args.alloc] allocate guest AConfiguration storage
 * @param {Function} [args.free] free guest AConfiguration storage
 * @param {number[]} [args.logLevels] Android log priorities to record (default all)
 * @param {Function} [args.onThread] callback(fn, arg) for pthread_create
 * @param {Function} [args.onLog] callback({level, tag, message})
 */
export function createPlatformShims({ engine, layout: layoutOverride, onThread,
  onLog, logLevels, width = 1920, height = 1080, alloc, free } = {}) {
  if (!engine) throw new TypeError("createPlatformShims needs an engine");
  const L = { ...PLATFORM_LAYOUT, ...(layoutOverride || {}) };
  const state = {
    looper: 0,                  // lazily prepared by ALooper_forThread (native pb_looper)
    looperPrepared: false,
    window: Number(L.window),
    tlsNext: Number(L.tlsBase) + 0x100,
    fds: [],
    addedFds: new Map(),
    looperEvents: [],
    nextFd: 100,
    pendingThread: null,
    threadSeq: 0,
    windowReady: false,
    surfaceReady: false,
    events: [],
    logs: [],
    errnoValue: 0,
    initWindowSent: false,
  };
  const handlers = {};
  const define = (name, fn) => { handlers[name] = fn; };

  // ---- TLS (AArch64 TPIDR_EL0 rewrites / libc++ emutls) -------------------
  define("__emutls_get_address", (e) => {
    const key = num(e.reg_read_i64(0));
    if (!state.tlsSlots) state.tlsSlots = new Map();
    if (!state.tlsSlots.has(key)) {
      const p = state.tlsNext;
      state.tlsNext = (state.tlsNext + 0x80) & ~0x7f;
      if (state.tlsNext >= L.tlsBase + L.tlsSize) state.tlsNext = L.tlsBase + 0x100;
      e.mem_write(p, new Uint8Array(0x80));
      state.tlsSlots.set(key, p);
    }
    return BigInt(state.tlsSlots.get(key));
  });
  define("__cxa_thread_atexit", () => 0n);
  define("__errno", () => BigInt(L.errno));
  define("__errno_location", () => BigInt(L.errno));

  // ---- ALooper (port/src/android_shim.c) ---------------------------------
  const looperForThread = () => {
    if (!state.looperPrepared) {
      state.looper = Number(L.looper);
      state.looperPrepared = true;
    }
    return BigInt(state.looper);
  };
  define("ALooper_prepare", looperForThread);
  define("ALooper_forThread", looperForThread);
  define("ALooper_acquire", () => 0n);
  define("ALooper_release", () => 0n);
  define("ALooper_addFd", (e) => {
    state.addedFds.set(num(e.reg_read_i64(1)), {
      ident: num(e.reg_read_i64(2)),
      events: num(e.reg_read_i64(3)),
      data: e.reg_read_i64(5),
    });
    return 1n;
  });
  define("ALooper_removeFd", (e) => {
    state.addedFds.delete(num(e.reg_read_i64(1)));
    return 1n;
  });
  define("ALooper_wake", () => 0n);
  define("ALooper_pollAll", (e) => poll(e));
  define("ALooper_pollOnce", (e) => poll(e));

  function poll(e) {
    // Real pipe-backed looper semantics (port/src/android_shim.c): an event
    // exists only when somebody wrote to a registered fd.  We never fabricate
    // APP_CMD_INIT_WINDOW or a source->process target here — the engine owns
    // those.  With no event this returns ALOOPER_EVENT_NONE immediately; a
    // genuinely blocking wait would need JSPI at the host boundary, which is
    // only introduced if the traced boot actually reaches one.
    const ev = state.looperEvents.shift();
    if (!ev) return -1n;
    const outFd = num(e.reg_read_i64(1));
    const outEvents = num(e.reg_read_i64(2));
    const outData = num(e.reg_read_i64(3));
    if (outFd) write32(e, outFd, ev.fd);
    if (outEvents) write32(e, outEvents, ev.events);
    if (outData) write64(e, outData, ev.data);
    return 1n; // ALOOPER_EVENT_INPUT
  }

  // ---- ANativeWindow (port/src/main.c lifecycle) -------------------------
  define("ANativeWindow_fromSurface", () => BigInt(state.window));
  define("ANativeWindow_acquire", () => 0n);
  define("ANativeWindow_release", () => 0n);
  define("ANativeWindow_getWidth", () => BigInt(width));
  define("ANativeWindow_getHeight", () => BigInt(height));
  define("ANativeWindow_setBuffersGeometry", () => 0n);
  define("android_app_set_key_event_filter", () => 0n);
  define("android_app_set_motion_event_filter", () => 0n);
  define("android_app_swap_input_buffers", () => 0n);
  define("android_app_clear_motion_events", () => 0n);
  define("android_app_clear_key_events", () => 0n);

  // The configuration and sensor behavior matches port/src/android_shim.c.
  const language = new Uint8Array([0x65, 0x6e, 0]);
  const country = new Uint8Array([0x47, 0x42, 0]);
  define("AConfiguration_new", (e) => {
    const ptr = alloc?.(8) ?? 0;
    if (ptr) {
      e.mem_write(Number(ptr), language);
      e.mem_write(Number(ptr) + 4, country);
    }
    return BigInt(ptr);
  });
  define("AConfiguration_delete", (e) => { free?.(num(e.reg_read_i64(0))); return 0n; });
  define("AConfiguration_fromAssetManager", () => 0n);
  define("AConfiguration_getLanguage", (e) => {
    const ptr = num(e.reg_read_i64(1));
    if (ptr) e.mem_write(ptr, language);
    return 0n;
  });
  define("AConfiguration_getCountry", (e) => {
    const ptr = num(e.reg_read_i64(1));
    if (ptr) e.mem_write(ptr, country);
    return 0n;
  });
  for (const name of ["ASensorManager_getInstance", "ASensorManager_getDefaultSensor",
    "ASensorManager_createEventQueue", "ASensorEventQueue_disableSensor",
    "ASensorEventQueue_enableSensor", "ASensorEventQueue_setEventRate", "ASensorEventQueue_getEvents"]) {
    define(name, () => 0n);
  }

  // ---- threads (port/src/pthread_shim.c) ---------------------------------
  define("pthread_create", (e) => {
    const out = num(e.reg_read_i64(0));
    const fn = e.reg_read_i64(2);
    const arg = e.reg_read_i64(3);
    const id = ++state.threadSeq;
    if (out) write64(e, out, 0x1000n + BigInt(id));
    state.pendingThread = { fn, arg, id };
    onThread?.(fn, arg);
    return 0n;
  });
  define("pthread_detach", () => 0n);
  define("pthread_join", () => 0n);
  define("pthread_equal", (e) => (e.reg_read_i64(0) === e.reg_read_i64(1) ? 1n : 0n));
  define("pthread_mutex_init", () => 0n);
  define("pthread_mutex_lock", () => 0n);
  define("pthread_mutex_unlock", () => 0n);
  define("pthread_mutex_destroy", () => 0n);
  define("pthread_cond_init", () => 0n);
  define("pthread_cond_wait", () => 0n);
  define("pthread_cond_signal", () => 0n);
  define("pthread_cond_broadcast", () => 0n);
  define("pthread_once", () => 0n);
  define("pthread_setspecific", () => 0n);
  define("pthread_getspecific", () => 0n);
  define("pthread_key_create", () => 0n);
  define("pthread_self", () => 0x1000n);
  define("sched_yield", () => 0n);

  // ---- libc glue needed by the engine's work queue -----------------------
  define("pipe", (e) => {
    const p = num(e.reg_read_i64(0));
    if (!p) return u64(-1);
    const r = state.nextFd, w = state.nextFd + 1;
    state.nextFd += 2;
    write32(e, p, r);
    write32(e, p + 4, w);
    state.fds.push(r, w);
    return 0n;
  });
  define("pipe2", (e) => handlers.pipe(e));
  define("fcntl", () => 0n);
  define("read", (e) => {
    // One byte per pending pipe event; matches the non-blocking worker shim.
    const fd = num(e.reg_read_i64(0));
    if (!state.addedFds.has(fd) || !state.looperEvents.length) return 0n;
    state.looperEvents.shift();
    return BigInt(num(e.reg_read_i64(2)) > 0 ? 1 : 0);
  });
  define("write", (e) => {
    const fd = num(e.reg_read_i64(0));
    const entry = state.addedFds.get(fd);
    if (entry && state.looperEvents.length < 64) {
      state.looperEvents.push({ fd, ident: entry.ident, events: entry.events, data: entry.data });
    }
    return e.reg_read_i64(2);
  });
  define("nanosleep", () => 0n);
  define("usleep", () => 0n);
  define("strerror", () => BigInt(L.stringScratch));
  define("gettid", () => 0x7bn);
  define("getpid", () => 0x7an);
  // Real clock_gettime/gettimeofday/time come from scene_libc; installing a
  // constant here used to make gameplay see a frozen clock.
  define("__cxa_atexit", () => 0n);
  define("abort", () => { throw new Error("guest abort()"); });
  define("__stack_chk_fail", () => { throw new Error("guest stack canary check failed"); });

  // ---- Android logging ----------------------------------------------------
  define("__android_log_print", (e) => {
    const level = num(e.reg_read_i64(0));
    const tag = cString(e, e.reg_read_i64(1), 256);
    const fmt = cString(e, e.reg_read_i64(2), 2048);
    const args = [e.reg_read_i64(3), e.reg_read_i64(4), e.reg_read_i64(5), e.reg_read_i64(6)];
    const msg = formatAndroidLog(fmt, args, e.mem_read.bind(e));
    const entry = { level, tag, message: msg };
    if (!logLevels || logLevels.includes(level)) {
      state.logs.push(entry);
      if (state.logs.length > 512) state.logs.shift();
      onLog?.(entry);
    }
    return 0n;
  });

  function install(adapter) {
    for (const [name, fn] of Object.entries(handlers)) adapter.register(name, fn);
    return handlers;
  }

  return { layout: L, state, handlers, install, poll };
}
