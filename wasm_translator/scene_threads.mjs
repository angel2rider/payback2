/** scene_threads.mjs — persistent static-WASM guest threads over one shared memory.
 *
 * This is deliberately a *separate* module: it does not modify the compiler,
 * platform shims, scene runtime or browser drivers.  Every guest thread is its
 * own WebAssembly.Instance instantiated from the same compiled module, with
 * `env.memory` imported (one JS-realm linear memory, no SharedArrayBuffer and
 * no COOP/COEP requirement).  Registers (Wasm globals), stack slot and Bionic
 * TLS block are per instance; the guest stack pointer is g31.  Instances are
 * created with async WebAssembly.instantiate (Chrome's synchronous limit for
 * large modules); each thread's handle/id is published synchronously and
 * `thread.ready` gates guest calls.
 *
 * JSPI: `env.host_call` and `env.yield` are `WebAssembly.Suspending` imports.
 * A host handler may return a Promise (real cond/mutex/pipe/looper wait); the
 * top-level exports are wrapped with `WebAssembly.promising`, so every call
 * returns a Promise.  There is no JS spin loop and the game thread is *not*
 * restarted: one spawn, one call, one completion.
 *
 * Scheduler rules (all verified against port/src/{android,pthread}_shim.c):
 *  - macrotask yielding uses MessageChannel in the browser (setImmediate /
 *    setTimeout are only Node / last-resort fallbacks), never a microtask;
 *  - one instance has exactly one in-flight top-level invocation.  `invoke()`
 *    serialises per instance so two callers can never clobber its globals or
 *    stack; reentrant guest callbacks from host handlers go through
 *    `invokeNested()` which snapshots/restores every mutable global;
 *  - stacks are a bounded pool of native-sized 4 MiB slots, reused only after
 *    a thread is joined or detached.  The runtime supplies `stackBase` and
 *    either `stackSize`/`slots` or `stackEnd`; TLS comes from a second bounded
 *    pool addressed by `tlsBase + tlsSlot * tlsStride`;
 *  - all waits are real Promises with cancellation on dispose, negative i64
 *    timeouts (W0 == -1) mean "wait forever", and no event is fabricated.
 *
 * Usage (compiler emits imported env.memory, env.host_call, env.yield, plus
 * mutable globals slice_budget: i32 and tls_base: i64):
 *
 *   const threads = await createSceneThreads({ module, memory, createEngine,
 *     hostCall: (thread, addr, ...x) => shims[lookup(addr)](thread.engine),
 *     stackBase, stackEnd, tlsBase, tlsStride, quantum: 64 });
 *   Object.assign(shims, createSceneThreadShims({ threads }));
 *   await threads.callMain("f_31c908", ...);
 *   const worker = threads.createWorker();      // distinct context, no entry
 *   await threads.invoke(worker, "f_ecf84", ...); // never clobbers main/game
 *
 * The host_call dispatcher receives the actual thread as its first argument.
 * POSIX/Android shims below recover the calling thread from the engine object
 * (see `getByEngine`) so a single handler table can serve all instances.
 */

const I64 = (v) => {
  if (typeof v === "bigint") return BigInt.asIntN(64, v);
  const n = Number(v);
  return BigInt.asIntN(64, BigInt(Number.isFinite(n) ? Math.trunc(n) : 0));
};
const I32 = (v) => Number(BigInt.asIntN(32, I64(v)));
/** AAPCS32 int arguments are sign-extended from 32 bits even when the compiler
 *  zero-extends Wn into Xn (e.g. W0 = -1 arrives as 0x00000000ffffffff). */
const I32_I64 = (v) => BigInt.asIntN(32, I64(v));
const thenable = (v) => v !== null && (typeof v === "object" || typeof v === "function") &&
  typeof v.then === "function";
const hex = (v) => {
  try { return BigInt(v).toString(16); }
  catch { return String(v); }
};

/** Node has setImmediate, browsers do not.  MessageChannel.postMessage is a
 *  real macrotask in both, so it is the primary mechanism; fall back to
 *  setTimeout(0) and only then to a microtask (no browser hits that path). */
const macrotask = (() => {
  if (typeof MessageChannel === "function") {
    try {
      const ch = new MessageChannel();
      const queue = [];
      let pending = false;
      ch.port1.onmessage = () => {
        const job = queue.shift();
        if (job && !job.cancelled) {
          try { job.fn(); } catch (e) { setTimeout(() => { throw e; }, 0); }
        }
        if (queue.length) ch.port2.postMessage(0);
        else {
          pending = false;
          if (typeof ch.port1.unref === "function") ch.port1.unref();
          if (typeof ch.port2.unref === "function") ch.port2.unref();
        }
      };
      if (typeof ch.port1.unref === "function") ch.port1.unref();
      if (typeof ch.port2.unref === "function") ch.port2.unref();
      return {
        kind: "messagechannel",
        post(fn) {
          const job = { fn, cancelled: false };
          queue.push(job);
          if (typeof ch.port1.ref === "function") ch.port1.ref();
          if (typeof ch.port2.ref === "function") ch.port2.ref();
          if (!pending) { pending = true; ch.port2.postMessage(0); }
          return { cancel() { job.cancelled = true; } };
        },
      };
    } catch { /* fall through */ }
  }
  if (typeof setImmediate === "function")
    return { kind: "setImmediate", post(fn) {
      const id = setImmediate(fn);
      return { cancel() { clearImmediate(id); } };
    } };
  if (typeof setTimeout === "function")
    return { kind: "setTimeout", post(fn) {
      const id = setTimeout(fn, 0);
      return { cancel() { clearTimeout(id); } };
    } };
  return { kind: "microtask", post: () => ({ cancel() {} }) };
})();

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Write/read a little-endian integer through the engine view. */
function writeInt(engine, addr, value, bytes = 8) {
  const out = new Uint8Array(bytes);
  let v = BigInt.asUintN(bytes * 8, BigInt(value));
  for (let i = 0; i < bytes; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
  engine.mem_write(Number(addr), out);
}
function readInt(engine, addr, bytes = 8) {
  const b = engine.mem_read(Number(addr), bytes);
  let v = 0n;
  for (let i = bytes - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i] || 0);
  return v;
}

export class SceneThreadsCapacityError extends Error {
  constructor(message = "no free guest stack/TLS slot") {
    super(message);
    this.name = "SceneThreadsCapacityError";
    this.code = "EAGAIN";
    this.errno = 11;
  }
}

/** Teardown is not a guest fault.  In-flight calls settle with this error so
 *  a persistent game loop cannot be reported as an earlier scene crash. */
export class SceneThreadsDisposedError extends Error {
  constructor(message = "scene threads disposed") {
    super(message);
    this.name = "SceneThreadsDisposedError";
    this.code = "ECANCELED";
    this.errno = 125;
  }
}
const isTeardown = (e) => e instanceof SceneThreadsDisposedError || e?.code === "ECANCELED";

export async function createSceneThreads({
  module, memory, createEngine, hostCall,
  stackBase = 0x08000000, stackSize = 0x00400000, stackEnd, slots,
  tlsBase = 0x09000000, tlsStride = 0x00001000, tlsSize, tlsSlots,
  quantum = 4096, onError, onThread, monotonicMs, collectNestedStats,
} = {}) {
  if (!module || !memory || typeof createEngine !== "function" || typeof hostCall !== "function")
    throw new TypeError("createSceneThreads needs module, memory, createEngine and hostCall");
  // Raw bytes compile asynchronously too: a synchronous WebAssembly.Module
  // construction of the full scene can exceed Chrome's main-thread limit.
  const compiled = module instanceof WebAssembly.Module ? module : await WebAssembly.compile(module);

  const stackSizeB = BigInt(stackSize);
  if (stackSizeB <= 0n) throw new RangeError("stackSize must be positive");
  let capacity = slots;
  if (stackEnd != null) {
    const span = BigInt(stackEnd) - BigInt(stackBase);
    if (span <= 0n) throw new RangeError("stackEnd must be above stackBase");
    capacity = Number(span / stackSizeB);
  }
  capacity = Number.isFinite(capacity) && capacity > 0 ? Math.max(1, Math.floor(capacity)) : 12;
  const tlsStrideB = BigInt(tlsStride);
  if (tlsStrideB <= 0n) throw new RangeError("tlsStride must be positive");
  const tlsCapacity = Number.isFinite(tlsSlots) && tlsSlots > 0 ? Math.floor(tlsSlots)
    : tlsSize != null ? Math.max(1, Number(BigInt(tlsSize) / tlsStrideB)) : capacity;

  const freeStack = Array.from({ length: capacity }, (_, i) => i).reverse();
  const freeTls = Array.from({ length: tlsCapacity }, (_, i) => i).reverse();
  const byId = new Map();
  const byEngine = new Map();
  const wakeHooks = new Set();
  const exitHooks = new Set();
  const yieldCancels = new Set();
  const disposal = deferred();
  disposal.promise.catch(() => { /* every in-flight caller sees the same error */ });
  let disposed = false;
  let nextId = 1n;
  const clock = typeof monotonicMs === "function" ? monotonicMs
    : () => (typeof performance !== "undefined" && performance.now)
      ? performance.now() : Date.now();

  // F4 Exp1 attribution (additive, opt-in): per-caller invokeNested counts.
  // Enabled by collectNestedStats option or ?nestedStats=1; off by default
  // (one cached boolean check here, no per-call flag work when disabled).
  const nestedStatsEnabled = collectNestedStats !== undefined ? !!collectNestedStats
    : (() => { try { return !!(globalThis.location &&
        new URLSearchParams(globalThis.location.search).has("nestedStats")); }
      catch { return false; } })();
  const nestedCallerStats = { qsort: 0, looper: 0, pthread_once: 0, other: 0,
    total: 0, snapshotAcquires: 0, snapshotRestores: 0 };

  function take(list, what) {
    if (!list.length) {
      const err = new SceneThreadsCapacityError(`no free ${what} slot (capacity ${capacity})`);
      onError?.(err, null, "capacity");
      throw err;
    }
    return list.pop();
  }

  const scalarGlobals = new WeakMap();
  function snapshotBindings(raw) {
    let bindings = scalarGlobals.get(raw);
    if (!bindings) {
      bindings = [];
      for (const [key, global] of Object.entries(raw)) {
        if (!(global instanceof WebAssembly.Global)) continue;
        // The JS API cannot access v128 globals or set immutable globals.
        // Resolve accessible bindings once; each snapshot still reads live values.
        try {
          global.value = global.value;
          bindings.push([key, global]);
        } catch { /* v128 is handled by the FP helpers */ }
      }
      scalarGlobals.set(raw, bindings);
    }
    return bindings;
  }

  /** Snapshot/restore all mutable globals of one instance.  A reentrant guest
   *  callback runs on a fresh Wasm stack but globals are per *instance*, so a
   *  restore is required before the suspended caller resumes. */
  function snapshotGlobals(thread) {
    const ex = thread.raw;
    const snap = snapshotBindings(ex).map(([key, global]) => [key, global, global.value]);
    const getLow = ex.get_fp_bits, setLow = ex.set_fp_bits;
    const getHigh = ex.get_fp_high_bits, setHigh = ex.set_fp_high_bits;
    if ([getLow, setLow, getHigh, setHigh].every((f) => typeof f === "function")) {
      const low = [], high = [];
      for (let i = 0; i < 32; i++) {
        low.push(I64(getLow(i)));
        high.push(I64(getHigh(i)));
      }
      snap.push(["__fp_bank", { setLow, setHigh }, { low, high }]);
    }
    return snap;
  }
  function restoreGlobals(snap) {
    for (const [key, target, value] of snap) {
      if (key === "__fp_bank") {
        // set_fp_bits writes the low lane and zeroes the high lane, so the
        // one canonical v128 bank restores low first, then high.
        for (let i = 0; i < value.low.length; i++) {
          target.setLow(i, value.low[i], 64);
          target.setHigh(i, value.high[i]);
        }
      } else target.value = value;
    }
  }

  // Pooled snapshot frames for the hot invokeNested path (audit H4: ~24% of
  // entry CPU was snapshot/restore allocation).  The legacy array snapshot
  // above is retained unchanged for the public snapshotRegisters API, whose
  // callers may retain the snapshot; invokeNested instead reuses a per-thread
  // pool of flat frames (globals/values arrays + a preallocated 32-lane FP
  // bank).  A frame is held out of the pool for the whole nested call, so a
  // reentrant invokeNested on the same thread acquires a different frame and
  // can never clobber the suspended caller's saved values.
  function acquireSnapshotFrame(thread, bindings) {
    if (nestedStatsEnabled) nestedCallerStats.snapshotAcquires++;
    const pool = thread._snapPool || (thread._snapPool = []);
    const frame = pool.pop() || {
      globals: new Array(bindings.length),
      values: new Array(bindings.length),
      fpLow: new Array(32),
      fpHigh: new Array(32),
      count: 0,
      hasFp: false,
      bindingsRef: null,
      getLow: null, getHigh: null, setLow: null, setHigh: null,
    };
    if (frame.bindingsRef !== bindings) {
      // First use of this pooled frame. Pools are per-thread and a thread's
      // bindings are stable for its lifetime (snapshotBindings caches per
      // raw exports), so the Global objects and FP helper functions are
      // resolved once here instead of re-walking the [key, global] tuples
      // and re-reading four export properties on every acquire. Pure
      // code-cost reduction: the values read/restored and their order are
      // unchanged (see docs/verification/FPS_ROOT_CAUSE_AB.md arm 3).
      frame.globals.length = bindings.length;
      frame.values.length = bindings.length;
      for (let i = 0; i < bindings.length; i++) frame.globals[i] = bindings[i][1];
      frame.bindingsRef = bindings;
      const ex = thread.raw;
      const getLow = ex.get_fp_bits, setLow = ex.set_fp_bits;
      const getHigh = ex.get_fp_high_bits, setHigh = ex.set_fp_high_bits;
      if (typeof getLow === "function" && typeof setLow === "function" &&
          typeof getHigh === "function" && typeof setHigh === "function") {
        frame.hasFp = true;
        frame.getLow = getLow;
        frame.getHigh = getHigh;
        frame.setLow = setLow;
        frame.setHigh = setHigh;
      } else {
        frame.hasFp = false;
        frame.getLow = frame.getHigh = frame.setLow = frame.setHigh = null;
      }
    }
    frame.count = bindings.length;
    for (let i = 0; i < bindings.length; i++) frame.values[i] = frame.globals[i].value;
    if (frame.hasFp) {
      for (let i = 0; i < 32; i++) {
        frame.fpLow[i] = I64(frame.getLow(i));
        frame.fpHigh[i] = I64(frame.getHigh(i));
      }
    }
    return frame;
  }
  function restoreSnapshotFrame(frame) {
    if (nestedStatsEnabled) nestedCallerStats.snapshotRestores++;
    for (let i = 0; i < frame.count; i++) frame.globals[i].value = frame.values[i];
    if (frame.hasFp) {
      // Same ordering contract as restoreGlobals: low lane first, then high.
      for (let i = 0; i < 32; i++) {
        frame.setLow(i, frame.fpLow[i], 64);
        frame.setHigh(i, frame.fpHigh[i]);
      }
    }
  }
  function releaseSnapshotFrame(thread, frame) {
    const pool = thread._snapPool || (thread._snapPool = []);
    if (pool.length < 8) pool.push(frame);
  }

  /** A posted yield is a macrotask, but during teardown it must not run and
   *  resume the guest: that would restart a persistent loop forever. */
  function yieldPromise(thread) {
    return new Promise((resolve) => {
      if (disposed) return; // never resolve: the Wasm stack stays suspended
      const handle = macrotask.post(() => {
        yieldCancels.delete(handle);
        if (disposed) return;
        if (thread?.exports?.slice_budget && quantum) thread.exports.slice_budget.value = quantum | 0;
        resolve();
      });
      yieldCancels.add(handle);
    });
  }

  function makeThread(main) {
    const id = main ? 0n : nextId++;
    const stackSlot = take(freeStack, "stack");
    let tlsSlot;
    try { tlsSlot = take(freeTls, "TLS"); }
    catch (e) { freeStack.push(stackSlot); throw e; }
    const tls = BigInt(tlsBase) + BigInt(tlsSlot) * tlsStrideB;
    const base = BigInt(stackBase) + BigInt(stackSlot) * stackSizeB;
    const top = (base + stackSizeB - 16n) & ~15n;
    let threadDeferred;
    const thread = {
      id, main, tls, tlsSlot, detached: false, status: "running",
      stack: { base, top, size: stackSizeB, slot: stackSlot },
      completion: (threadDeferred = deferred()).promise,
      exitValue: 0n,
      activeDepth: 0,
      tail: Promise.resolve(),
      released: false,
      dtors: [],
      invoke: (name, ...args) => invoke(thread, name, ...args),
      nested: (name, ...args) => invokeNested(thread, name, args),
      nestedTagged: (caller, name, ...args) => invokeNested(thread, name, args, caller),
      nestedBatch: (caller, name, run) => invokeNestedBatch(thread, name, caller, run),
      toString: () => `thread#${id}`,
    };
    thread.completion.catch(() => { /* joiner, if any, sees the rejection */ });
    thread._completion = threadDeferred; // retained as a deferred for teardown
    // Publish the handle/id synchronously; pthread_create writes its guest
    // handle immediately after spawn() returns.
    byId.set(id, thread);

    // A Promise returned by a suspending import suspends the Wasm stack rather
    // than spinning JS; sync handlers stay on the fast path.
    const hostImport = new WebAssembly.Suspending((addr, ...regs) => {
      // Once disposed, never resume the guest.  Resolving with a value would
      // let a persistent game loop call host_call/yield again and spin.
      if (disposed) return new Promise(() => {});
      // Same ABI as host_adapter.mjs: X0..X7 are visible to shims through the
      // exported globals, and X0 receives the result.
      for (let i = 0; i < 8; i++) thread.engine?.reg_write_i64(i, regs[i] ?? 0n);
      const finish = (v) => {
        const out = I64(v);
        thread.engine?.reg_write_i64(0, out);
        return out;
      };
      let r;
      try { r = hostCall(thread, addr, ...regs); }
      catch (e) {
        if (!isTeardown(e)) { thread.status = "error"; onError?.(e, thread, "host_call"); }
        throw e;
      }
      return thenable(r) ? Promise.resolve(r).then(finish) : finish(r);
    });
    const yieldImport = new WebAssembly.Suspending(() => yieldPromise(thread));

    // Asynchronous instantiation is mandatory: Chrome's main thread rejects a
    // synchronous WebAssembly.Instance of a large (>8 MiB) module.  The thread
    // shell (id/TLS/stack/handle) is already published synchronously above;
    // only the JSPI instance and its exports arrive on `thread.ready`.
    const finish = (instance) => {
      if (disposed) throw new SceneThreadsDisposedError();
      // releaseWorker() may have run before the async instance resolved,
      // recycling this stack/TLS slot.  Never re-register or initialise it.
      if (thread.released) {
        throw new SceneThreadsDisposedError("thread released before instance was ready");
      }
      // createEngine() reads instance.exports.memory; our modules import it.
      const engine = createEngine({ exports: { ...instance.exports, memory } }, { memory });
      const exports = { ...instance.exports };
      for (const key of Object.keys(exports)) {
        if (typeof exports[key] === "function") exports[key] = WebAssembly.promising(exports[key]);
      }
      thread.instance = instance;
      thread.raw = instance.exports;
      thread.engine = engine;
      thread.exports = exports;

      engine.reg_write_i64(31, top); // SP
      engine.reg_write_i64(29, top); // FP
      engine.reg_write_i64(30, 0n);  // LR
      if (exports.tls_base) exports.tls_base.value = I64(tls);
      // Bionic TCB: +0 self, +8 tid, +0x10 errno, +0x18/+0x20 GL slots,
      // +0x28 stack canary.  Mirrors portable pthread_shim.c's guest_tcb.
      writeInt(engine, tls + 0x00n, tls + 0x40n);
      writeInt(engine, tls + 0x08n, id, 4);
      writeInt(engine, tls + 0x10n, 0, 4);
      writeInt(engine, tls + 0x18n, 0);
      writeInt(engine, tls + 0x20n, 0);
      writeInt(engine, tls + 0x28n, (0x9e3779b97f4a7c15n ^ (id * 0x9e3779b1n)) | 1n);
      if (exports.slice_budget && quantum) exports.slice_budget.value = quantum | 0;

      byEngine.set(engine, thread);
      onThread?.(thread, "create");
      return thread;
    };
    thread.ready = WebAssembly.instantiate(compiled, {
      env: { memory, host_call: hostImport, yield: yieldImport },
    }).then(finish);
    thread.ready.catch((e) => {
      if (!isTeardown(e)) { thread.status = "error"; onError?.(e, thread, "instantiate"); }
    });
    return thread;
  }

  function resolveName(thread, nameOrAddress) {
    const name = typeof nameOrAddress === "string" ? nameOrAddress : "f_" + hex(nameOrAddress);
    const fn = thread.exports[name];
    if (typeof fn !== "function") throw new Error(`no guest export ${name}`);
    return fn;
  }

  /** Wasm calls reject fewer args than the export declares (ToBigInt(undefined)
   *  throws).  Pad from the *raw* export's .length (the promising wrapper keeps
   *  it) so both 0/9-param fixtures and the 8-param scene ABI accept one arg. */
  function callArgs(thread, nameOrAddress, args) {
    const name = typeof nameOrAddress === "string" ? nameOrAddress : "f_" + hex(nameOrAddress);
    const raw = thread.raw[name];
    const out = args.map(I64);
    if (typeof raw === "function") for (let i = out.length; i < raw.length; i++) out.push(0n);
    return out;
  }

  /** One in-flight top-level call per instance.  Later callers queue.  The
   *  public call settles on disposal even though the suspended Wasm stack is
   *  intentionally abandoned (no callback can restart it after teardown). */
  function serialize(thread, fn) {
    const prev = thread.tail;
    let release;
    thread.tail = new Promise((r) => { release = r; });
    const work = (async () => {
      let entered = false;
      try {
        await prev;
        await thread.ready;
        if (disposed) throw new SceneThreadsDisposedError();
        if (thread.released) throw new Error(`thread ${thread.id} resources released`);
        entered = true;
        thread.activeDepth++;
        return await fn();
      } finally {
        // A rejected ready/instantiation must not wedge the invocation queue.
        if (entered) thread.activeDepth--;
        release();
      }
    })();
    work.catch(() => {}); // the race below is the observable rejection
    return Promise.race([work, disposal.promise]);
  }

  function invoke(thread, nameOrAddress, ...args) {
    if (disposed) throw new SceneThreadsDisposedError();
    return serialize(thread, () => {
      const fn = resolveName(thread, nameOrAddress);
      return Promise.resolve(fn(...callArgs(thread, nameOrAddress, args)));
    }).then(I64).catch((e) => {
      if (!isTeardown(e)) onError?.(e, thread, "invoke");
      throw e;
    });
  }

  /** Reentrant callback from inside a host handler of the same thread. */
  async function invokeNested(thread, nameOrAddress, args = [], caller = "other") {
    if (disposed) throw new SceneThreadsDisposedError();
    if (nestedStatsEnabled) {
      nestedCallerStats[caller === "qsort" || caller === "looper" ||
        caller === "pthread_once" ? caller : "other"]++;
      nestedCallerStats.total++;
    }
    await thread.ready;
    const fn = resolveName(thread, nameOrAddress);
    const frame = acquireSnapshotFrame(thread, snapshotBindings(thread.raw));
    try { return I64(await fn(...callArgs(thread, nameOrAddress, args))); }
    finally {
      try { restoreSnapshotFrame(frame); }
      finally { releaseSnapshotFrame(thread, frame); }
    }
  }

  /** Batch form of invokeNested for a host handler that calls the same guest
   *  function many times in a row (qsort's comparator): ONE pooled snapshot
   *  frame is acquired before `run` and restored/released in a finally,
   *  however many `call(...)` invocations `run` makes, instead of one
   *  acquire/restore pair per call.  Sound because the handler's own state
   *  lives in JS (qsort's heap `order[]`), not in guest registers, and each
   *  guest call re-enters through the ABI (explicit X0/X1 args padded by
   *  callArgs, result read from X0): a conforming comparator neither reads
   *  incoming caller-saved registers nor depends on a previous comparator's
   *  clobbers, which the single restore discards.  Linear memory (incl. the
   *  TLS errno slot) is shared and was never snapshotted, as before.  A
   *  nested call *inside* a comparator (recursive qsort, looper, ...) goes
   *  through invokeNested, acquires a different pooled frame, snapshots the
   *  then-current mid-comparator globals and restores exactly those; the
   *  outer frame's saved caller values stay untouched.  Stats: each `call`
   *  still counts as one nested call for `caller`; snapshotAcquires/Restores
   *  collapse to one per batch. */
  async function invokeNestedBatch(thread, nameOrAddress, caller, run) {
    if (disposed) throw new SceneThreadsDisposedError();
    if (typeof run !== "function")
      throw new TypeError("invokeNestedBatch needs a run callback");
    await thread.ready;
    const fn = resolveName(thread, nameOrAddress);
    const frame = acquireSnapshotFrame(thread, snapshotBindings(thread.raw));
    try {
      const call = async (...args) => {
        if (disposed) throw new SceneThreadsDisposedError();
        if (nestedStatsEnabled) {
          nestedCallerStats[caller === "qsort" || caller === "looper" ||
            caller === "pthread_once" ? caller : "other"]++;
          nestedCallerStats.total++;
        }
        return I64(await fn(...callArgs(thread, nameOrAddress, args)));
      };
      return await run(call);
    } finally {
      try { restoreSnapshotFrame(frame); }
      finally { releaseSnapshotFrame(thread, frame); }
    }
  }

  function releaseThread(thread) {
    if (thread.released) return;
    thread.released = true;
    freeStack.push(thread.stack.slot);
    freeTls.push(thread.tlsSlot);
    byEngine.delete(thread.engine);
  }

  async function runExitHooks(thread) {
    for (const fn of [...exitHooks]) {
      try { await fn(thread); }
      catch (e) { onError?.(e, thread, "exit-hook"); }
    }
  }

  function spawn(entry, arg = 0, { detached = false, args } = {}) {
    if (disposed) throw new SceneThreadsDisposedError();
    let thread;
    try { thread = makeThread(false); }
    catch (e) { onError?.(e, null, "spawn"); throw e; }
    thread.detached = detached;
    const params = args ?? [arg];
    const done = deferred();
    thread.completion = done.promise;
    thread._completion = done;
    thread.completion.catch(() => {});
    // The handle/id are already published; the guest entry starts only after
    // the asynchronous instance is ready.  `invoke` awaits the same promise.
    thread.ready
      .then(() => invoke(thread, entry, ...params))
      .then(async (value) => {
        thread.exitValue = I64(value);
        await runExitHooks(thread);
        thread.status = "done";
        done.resolve(thread.exitValue);
        onThread?.(thread, "exit");
        if (thread.detached) releaseThread(thread);
      })
      .catch((e) => {
        thread.status = isTeardown(e) ? "disposed" : "error";
        done.reject(e);
        if (!isTeardown(e)) onError?.(e, thread, "run");
        if (thread.detached) releaseThread(thread);
      });
    onThread?.(thread, "spawn");
    return thread;
  }

  /** A distinct, idle instance for a top-level call that must not clobber a
   *  suspended game thread (lifecycle callbacks, test writers, ...). */
  function createWorker() {
    if (disposed) throw new SceneThreadsDisposedError();
    const thread = makeThread(false);
    thread.detached = true;
    thread.kind = "worker";
    const done = deferred();
    thread.completion = done.promise;
    thread._completion = done;
    thread.completion.catch(() => {});
    thread.release = () => {
      if (thread.status === "running") { thread.status = "done"; done.resolve(I64(0)); }
      releaseThread(thread);
    };
    onThread?.(thread, "worker");
    return thread;
  }
  function releaseWorker(thread) { thread?.release?.(); }

  const main = makeThread(true);
  await main.ready;

  function getErrno(thread) {
    if (!thread?.engine) return 0;
    return I32(readInt(thread.engine, thread.tls + 0x10n, 4));
  }
  function setErrno(thread, value) {
    if (thread?.engine) writeInt(thread.engine, thread.tls + 0x10n, I32(value), 4);
  }

  return {
    main,
    callMain: (name, ...args) => invoke(main, name, ...args),
    invoke,
    invokeNested,
    invokeNestedBatch,
    nestedStats: () => ({ enabled: nestedStatsEnabled, ...nestedCallerStats }),
    resetNestedStats: () => { for (const k of Object.keys(nestedCallerStats)) nestedCallerStats[k] = 0; },
    spawn,
    createWorker,
    releaseWorker,
    releaseThread,
    joinThread: async (thread) => {
      const value = await thread.completion;
      releaseThread(thread);
      return value;
    },
    detachThread: (thread) => {
      thread.detached = true;
      if (thread.status === "done" || thread.status === "error") releaseThread(thread);
    },
    get: (id) => byId.get(BigInt(id)),
    getByEngine: (engine) => byEngine.get(engine),
    all: () => [...byId.values()],
    freeSlots: () => ({ stack: freeStack.length, tls: freeTls.length }),
    capacity,
    tlsCapacity,
    stackSize: stackSizeB,
    tlsStride: tlsStrideB,
    macrotaskKind: macrotask.kind,
    monotonicMs: clock,
    getErrno,
    setErrno,
    /** Full per-instance state (i64/f32/v128 globals + high/low FP/SIMD lanes)
     *  used around reentrant callbacks; exposed for direct verification. */
    snapshotRegisters: snapshotGlobals,
    restoreRegisters: restoreGlobals,
    yieldTask: () => yieldPromise(),
    _registerWakeHook(fn) {
      wakeHooks.add(fn);
      if (disposed) { try { fn(); } catch { /* best effort */ } }
      return () => wakeHooks.delete(fn);
    },
    _registerExitHook(fn) {
      exitHooks.add(fn);
      return () => exitHooks.delete(fn);
    },
    get disposed() { return disposed; },
    dispose() {
      if (disposed) return;
      disposed = true;
      // Cancel queued yields first: a posted callback must never resume a
      // persistent guest after teardown (that would spin or look like a fault).
      for (const handle of [...yieldCancels]) { yieldCancels.delete(handle); handle.cancel(); }
      for (const hook of [...wakeHooks]) { try { hook(); } catch { /* best-effort wake */ } }
      wakeHooks.clear();
      disposal.reject(new SceneThreadsDisposedError());
      for (const t of byId.values()) {
        if (t.status === "running") {
          t.status = "disposed";
          try { t._completion?.reject?.(new SceneThreadsDisposedError()); } catch { /* already settled */ }
          t.completion?.catch?.(() => {});
        }
        if (t.release) t.release();
        else releaseThread(t);
      }
      byEngine.clear();
    },
  };
}

/** POSIX / Android shims for the thread runtime.  Each handler receives the
 *  engine of the *calling* guest thread; the caller is recovered through
 *  `threads.getByEngine`.  Waiters are Promises, so host_call suspends the
 *  Wasm stack instead of spinning in JS.  The looper keeps the fd/ident/data
 *  recorded by the guest — no synthetic INIT_WINDOW or render event is made.
 */
export function createSceneThreadShims({ threads, stats = null } = {}) {
  if (!threads || typeof threads.getByEngine !== "function")
    throw new TypeError("createSceneThreadShims needs a threads registry");
  // Optional sink for creation-outcome counters.  Passed in rather than taken
  // from `this`, so the numbers land in the runtime's telemetry instead of
  // disappearing into a method receiver that has no such field.
  const shimStats = stats && typeof stats === "object" ? stats : null;
  const mutexes = new Map();
  const mutexAttrs = new Map();
  const conds = new Map();
  // Condition-variable clock domains.  POSIX defaults a cond var to
  // CLOCK_REALTIME, and the guest computes its absolute deadline with
  // clock_gettime in whatever domain the attr chose.  We serve CLOCK_REALTIME as
  // epoch and CLOCK_MONOTONIC as uptime (scene_libc.mjs:763), so subtracting a
  // REALTIME deadline from uptime yielded a wait of roughly fifty years and a
  // parked worker simply never woke again - the exact "plays a burst, then goes
  // silent forever" shape seen in-match.  The clock is therefore recorded per
  // cond var instead of assumed.
  const condAttrs = new Map();
  const CLOCK_MONOTONIC = 1, CLOCK_MONOTONIC_RAW = 4;
  const isMonoClock = (id) => id === CLOCK_MONOTONIC || id === CLOCK_MONOTONIC_RAW || id === 2;
  const MAX_COND_WAIT_MS = 60000;
  const pipes = new Map();
  const loopers = new Map();
  const rwlocks = new Map();
  const onces = new Map();
  const attrs = new Map();
  const keys = new Map();
  const tlsValues = new Map();
  const cancels = new Set();
  let nextFd = 100, nextKey = 1;

  const caller = (engine) => {
    const t = threads.getByEngine(engine);
    if (!t) throw new Error("host shim called with unregistered engine");
    return t;
  };
  const err = (t, code) => { threads.setErrno?.(t, code); return I64(-1); };
  const addCancel = (fn) => { cancels.add(fn); return () => { if (cancels.delete(fn)) fn(); }; };
  const cancelAll = () => {
    for (const fn of [...cancels]) { cancels.delete(fn); try { fn(); } catch { /* cleanup */ } }
  };
  function timer(ms, fn) {
    let id;
    const cancel = () => { clearTimeout(id); cancels.delete(cancel); };
    cancels.add(cancel);
    id = setTimeout(() => { cancels.delete(cancel); fn(); }, Math.max(0, ms));
    return cancel;
  }
  const sleepMs = (ms) => new Promise((resolve) => timer(ms, resolve));
  const yieldTask = () => threads.yieldTask?.() ?? new Promise((r) => setTimeout(r, 0));

  const mutexFor = (addr, create = true) => {
    let m = mutexes.get(addr);
    if (!m && create) {
      m = { addr, type: 0, locked: false, owner: null, depth: 0, waiters: [] };
      mutexes.set(addr, m);
    }
    return m;
  };
  const condFor = (addr) => {
    let c = conds.get(addr);
    if (!c) { c = { waiters: new Set() }; conds.set(addr, c); }
    return c;
  };
  const rwFor = (addr) => {
    let w = rwlocks.get(addr);
    if (!w) { w = { writer: false, readers: 0 }; rwlocks.set(addr, w); }
    return w;
  };
  const looperByHandle = new Map();
  const looperFor = (t) => {
    let L = loopers.get(t.id);
    if (!L) {
      L = { fds: [], waiters: new Set(), wake: false, handle: t.tls + 0x200n };
      loopers.set(t.id, L);
      looperByHandle.set(L.handle, L);
    }
    return L;
  };
  /** Native ALooper_* take an explicit looper pointer; ALooper_wake is often
   *  called from another thread, so resolve that handle before falling back to
   *  the calling thread's own looper. */
  const looperArg = (engine, t) => {
    const handle = engine.reg_read_i64(0);
    return handle ? looperByHandle.get(handle) ?? looperFor(t) : looperFor(t);
  };
  /** Pipe waiters always live on the shared endpoint.pipe, never on the
   *  endpoint record itself (which only holds { kind, fd, pipe }). */
  const waitersOf = (endpoint) => endpoint?.pipe?.waiters ?? null;
  const endpoint = (fd, kind) => {
    const e = pipes.get(fd);
    return e && e.kind === kind ? e : null;
  };

  function lockMutex(t, addr) {
    const m = mutexFor(addr);
    if (!m.locked) { m.locked = true; m.owner = t; m.depth = 1; return I64(0); }
    if (m.owner === t) {
      if (m.type === 1) { m.depth++; return I64(0); }   // recursive
      if (m.type === 2) return I64(35);                 // EDEADLK
    }
    return new Promise((resolve) => {
      const w = {
        finish: (v = 0) => {
          const i = m.waiters.indexOf(w);
          if (i >= 0) m.waiters.splice(i, 1);
          if (v === 0) { m.locked = true; m.owner = t; m.depth = 1; }
          resolve(I64(v));
        },
      };
      m.waiters.push(w);
    });
  }
  function unlockMutex(t, addr) {
    const m = mutexFor(addr, false);
    if (!m || !m.locked) return I64(0);
    if (m.owner !== t && m.type !== 0) {
      // Darwin: RECURSIVE/ERRORCHECK reject a foreign unlock.  The error is
      // returned directly; pthread_mutex_unlock does not set errno.
      return I64(1); // EPERM, positive as in the native pthread API
    }
    // Native PTHREAD_MUTEX_NORMAL has no owner check: another thread may
    // unlock it (the engine's loader gate relies on this).  Fall through to
    // the same handoff/release path, clearing the recorded owner.
    if (m.type === 1 && m.owner === t && m.depth > 1) { m.depth--; return I64(0); }
    const next = m.waiters.shift();
    if (next) next.finish(0);
    else { m.locked = false; m.owner = null; m.depth = 0; }
    return I64(0);
  }

  function wakeAll() {
    for (const m of mutexes.values()) for (const w of m.waiters.splice(0)) w.finish?.(0);
    for (const c of conds.values()) for (const w of [...c.waiters]) w.finish?.(0);
    // A looper waiter is registered on both its looper and endpoint.pipe;
    // settle it as POLL_ERROR first, then drain any plain read waiters.
    for (const L of loopers.values()) for (const w of [...L.waiters]) w.finish?.(-4); // POLL_ERROR
    for (const p of pipes.values()) {
      const ws = p.pipe.waiters;
      for (const w of [...ws]) w.finish?.(0);
    }
    for (const o of onces.values()) for (const w of [...o.waiters]) w.finish?.(0);
    cancelAll();
  }
  threads._registerWakeHook?.(wakeAll);

  // Exit-time key destructors, matching thread_tramp() in pthread_shim.c.
  threads._registerExitHook?.((t) => {
    const values = tlsValues.get(t.id);
    if (!values) return;
    for (const [key, value] of [...values]) {
      const k = keys.get(key);
      if (k?.dtor && value) {
        values.set(key, 0n);
        threads.invoke(t, k.dtor, [value]).catch(() => {});
      }
    }
  });

  function readReady(p, count) {
    if (!p.chunks.length) return null;
    const buf = new Uint8Array(Math.min(count, p.chunks[0].length));
    buf.set(p.chunks[0].subarray(0, buf.length));
    if (buf.length === p.chunks[0].length) p.chunks.shift();
    else p.chunks[0] = p.chunks[0].subarray(buf.length);
    return buf;
  }
  function wakePipe(p) {
    for (const w of [...p.waiters]) w.wake?.();
  }

  function looperScan(L) {
    for (const r of L.fds) {
      if (!(r.events & 1)) continue; // ALOOPER_EVENT_INPUT only; no fabricated event
      const e = endpoint(r.fd, "r");
      // A generation counter makes the readability sticky for this registration
      // even when another waiter (e.g. read()) consumes the bytes first: both
      // waiters are independent observers of the same real write.
      if (e && (e.pipe.chunks.length || e.pipe.generation > r.seen))
        return { reg: r, events: 1 };
    }
    return null;
  }
  function emitLooper(t, hit, outs) {
    const e = endpoint(hit.reg.fd, "r");
    hit.reg.seen = e ? e.pipe.generation : -1;
    if (outs.fd) writeInt(t.engine, outs.fd, hit.reg.fd, 4);    // fd, not ident
    if (outs.events) writeInt(t.engine, outs.events, hit.events, 4);
    if (outs.data) writeInt(t.engine, outs.data, hit.reg.data);
    if (hit.reg.cb)
      return Promise.resolve(threads.invokeNested(t, hit.reg.cb,
        [I64(hit.reg.fd), I64(hit.events), hit.reg.data], "looper")).then(I64);
    return I64(hit.reg.ident);
  }

  const handlers = {
    __errno: (engine) => I64(caller(engine).tls + 0x10n),

    pthread_self: (engine) => I64(caller(engine).id),
    pthread_equal: (engine) => I64(engine.reg_read_i64(0) === engine.reg_read_i64(1) ? 1 : 0),
    pthread_attr_init: (engine) => { attrs.set(Number(engine.reg_read_i64(0)), { detach: 0 }); return I64(0); },
    pthread_attr_destroy: (engine) => { attrs.delete(Number(engine.reg_read_i64(0))); return I64(0); },
    pthread_attr_setdetachstate: (engine) => {
      const a = attrs.get(Number(engine.reg_read_i64(0))) || {};
      a.detach = Number(engine.reg_read_i64(1));
      attrs.set(Number(engine.reg_read_i64(0)), a);
      return I64(0);
    },
    pthread_attr_getstacksize: (engine) => {
      const out = Number(engine.reg_read_i64(1));
      if (out) writeInt(caller(engine).engine, out, threads.stackSize ?? 0x400000n);
      return I64(0);
    },
    pthread_attr_setstacksize: (engine) => {
      // Native forces 4 MiB regardless, so this is a no-op - but the requested
      // size is worth recording: a guest asking for more than our slot size and
      // then silently skipping work (an music-decode worker that never runs) is
      // indistinguishable from a missing call without it.
      const req = Number(engine.reg_read_i64(1));
      const st = shimStats;
      if (st) {
        st.pthreadStackReqs = st.pthreadStackReqs || Object.create(null);
        st.pthreadStackReqs[req] = (st.pthreadStackReqs[req] || 0) + 1;
      }
      return I64(0);
    },
    pthread_create: (engine) => {
      const t = caller(engine);
      const out = Number(engine.reg_read_i64(0));
      const attr = Number(engine.reg_read_i64(1));
      const entry = engine.reg_read_i64(2);
      const arg = engine.reg_read_i64(3);
      const st = shimStats;
      if (st) st.pthreadCreate = (st.pthreadCreate || 0) + 1;
      try {
        const child = threads.spawn(entry, arg, { detached: attrs.get(attr)?.detach === 1 });
        writeInt(engine, out, child.id);
        if (st) st.pthreadCreateOk = (st.pthreadCreateOk || 0) + 1;
        return I64(0);
      } catch (e) {
        if (st) {
          st.pthreadCreateFailed = (st.pthreadCreateFailed || 0) + 1;
          st.pthreadLastCreateError = String(e?.message || e).slice(0, 120);
        }
        threads.setErrno?.(t, e?.errno ?? 11);
        return I64(-1); // EAGAIN on slot exhaustion
      }
    },
    pthread_join: async (engine) => {
      const t = caller(engine);
      const child = threads.get(engine.reg_read_i64(0));
      if (!child || child === t) return err(t, child === t ? 35 : 3); // EDEADLK / ESRCH
      // A spawned thread keeps its stack/TLS slot until join or detach.
      const value = await threads.joinThread(child);
      const out = Number(engine.reg_read_i64(1));
      if (out) writeInt(engine, out, value);
      return I64(0);
    },
    pthread_detach: (engine) => {
      const t = threads.get(engine.reg_read_i64(0));
      if (!t) return err(caller(engine), 3);
      threads.detachThread?.(t);
      return I64(0);
    },
    pthread_getschedparam: (engine) => {
      const e = caller(engine).engine;
      const policy = Number(engine.reg_read_i64(1));
      const param = Number(engine.reg_read_i64(2));
      if (policy) writeInt(e, policy, 0, 4);      // SCHED_OTHER
      if (param) writeInt(e, param, 0, 4);        // sched_priority
      return I64(0);
    },

    pthread_mutex_init: (engine) => {
      const a = mutexAttrs.get(Number(engine.reg_read_i64(1))) ?? 0;
      mutexes.set(Number(engine.reg_read_i64(0)),
        { addr: Number(engine.reg_read_i64(0)), type: a, locked: false, owner: null, depth: 0, waiters: [] });
      return I64(0);
    },
    pthread_mutex_destroy: (engine) => { mutexes.delete(Number(engine.reg_read_i64(0))); return I64(0); },
    pthread_mutex_lock: (engine) => lockMutex(caller(engine), Number(engine.reg_read_i64(0))),
    pthread_mutex_trylock: (engine) => {
      const t = caller(engine), m = mutexFor(Number(engine.reg_read_i64(0)));
      if (m.locked) { threads.setErrno?.(t, 16); return I64(16); } // EBUSY
      m.locked = true; m.owner = t; m.depth = 1;
      return I64(0);
    },
    pthread_mutex_unlock: (engine) => unlockMutex(caller(engine), Number(engine.reg_read_i64(0))),
    pthread_mutexattr_init: (engine) => { mutexAttrs.set(Number(engine.reg_read_i64(0)), 0); return I64(0); },
    pthread_mutexattr_settype: (engine) => { mutexAttrs.set(Number(engine.reg_read_i64(0)), Number(engine.reg_read_i64(1))); return I64(0); },
    pthread_mutexattr_destroy: (engine) => { mutexAttrs.delete(Number(engine.reg_read_i64(0))); return I64(0); },

    pthread_condattr_init: (engine) => {
      condAttrs.set(Number(engine.reg_read_i64(0)), { clock: 0 }); // CLOCK_REALTIME
      return I64(0);
    },
    pthread_condattr_destroy: (engine) => { condAttrs.delete(Number(engine.reg_read_i64(0))); return I64(0); },
    pthread_condattr_setclock: (engine) => {
      const rec = condAttrs.get(Number(engine.reg_read_i64(0)));
      const clock = Number(engine.reg_read_i64(1));
      if (rec) rec.clock = clock; else condAttrs.set(Number(engine.reg_read_i64(0)), { clock });
      return I64(0);
    },
    pthread_condattr_getclock: (engine) => {
      const out = Number(engine.reg_read_i64(1));
      if (out) writeInt(engine, out, condAttrs.get(Number(engine.reg_read_i64(0)))?.clock ?? 0, 4);
      return I64(0);
    },
    pthread_cond_init: (engine) => {
      const addr = Number(engine.reg_read_i64(0));
      const attr = Number(engine.reg_read_i64(1));
      const clock = attr ? (condAttrs.get(attr)?.clock ?? 0) : 0;
      conds.set(addr, { waiters: new Set(), clock });
      return I64(0);
    },
    pthread_cond_destroy: (engine) => { conds.delete(Number(engine.reg_read_i64(0))); return I64(0); },
    pthread_cond_wait: (engine) => {
      const t = caller(engine);
      const c = condFor(Number(engine.reg_read_i64(0)));
      const mutexAddr = Number(engine.reg_read_i64(1));
      unlockMutex(t, mutexAddr);
      return new Promise((resolve) => {
        const w = {
          finish: async (v = 0) => {
            c.waiters.delete(w);
            const rc = await lockMutex(t, mutexAddr);
            resolve(I64(v || Number(rc)));
          },
        };
        c.waiters.add(w);
      });
    },
    pthread_cond_signal: (engine) => {
      const c = condFor(Number(engine.reg_read_i64(0)));
      c.waiters.values().next().value?.finish?.(0);
      return I64(0);
    },
    pthread_cond_broadcast: (engine) => {
      const c = condFor(Number(engine.reg_read_i64(0)));
      for (const w of [...c.waiters]) w.finish?.(0);
      return I64(0);
    },
    pthread_cond_timedwait: (engine) => {
      const t = caller(engine);
      const c = condFor(Number(engine.reg_read_i64(0)));
      const mutexAddr = Number(engine.reg_read_i64(1));
      unlockMutex(t, mutexAddr);
      return new Promise((resolve) => {
        let done = false, stop = null;
        const w = {
          finish: async (v = 0) => {
            if (done) return;
            done = true;
            stop?.();
            c.waiters.delete(w);
            const rc = await lockMutex(t, mutexAddr);
            resolve(I64(v || Number(rc)));
          },
        };
        c.waiters.add(w);
        // Absolute deadline at X2, in the domain the cond var was initialised
        // with.  Comparing it against the wrong clock is not a small error: the
        // two domains differ by the epoch, so the waiter is parked for decades
        // and never runs again.
        const req = Number(engine.reg_read_i64(2));
        const sec = req ? Number(readInt(engine, req, 8)) : 0;
        const nsec = req ? Number(readInt(engine, req + 8, 8)) : 0;
        let waitMs = Infinity;
        if (req) {
          const deadlineMs = sec * 1000 + nsec / 1e6;
          // Which clock did the guest build this deadline with?  Epoch-scale
          // seconds can only be CLOCK_REALTIME, and anything not explicitly
          // monotonic defaults to REALTIME per POSIX.  Trusting the magnitude
          // first matters because a cond var initialised without an attr cannot
          // be told apart from one that asked for monotonic, and guessing wrong
          // parks the waiter for decades.
          // Magnitude decides, and it decides alone: an epoch deadline is
          // ~1.79e9 s while an uptime deadline is tens of thousands of seconds,
          // so the two can never be confused.  Letting the recorded attr override
          // this was wrong - a cond var initialised with a null attr records
          // clock 0 (REALTIME), and treating a genuinely monotonic deadline as
          // REALTIME collapses the wait to max(0, tiny - epoch) = 0, which spins
          // the waiter and timed out the lifecycle pipe.
          const realtime = sec > 1e9;
          waitMs = Math.max(0, deadlineMs - (realtime ? Date.now() : threads.monotonicMs()));
          if (waitMs > MAX_COND_WAIT_MS) {
            // Cap it: a wrong-domain deadline must cost one stalled tick, never
            // dead audio.  Recorded once, with the raw number, so the guest's
            // clock choice stays diagnosable instead of being silently absorbed.
            if (shimStats && !shimStats.condWaitClamped) {
              shimStats.condWaitClamped = 1;
              shimStats.condWaitClampLog = {
                requestedMs: Math.round(waitMs), clock: c.clock ?? 0, realtime,
              };
            }
            waitMs = MAX_COND_WAIT_MS;
          }
        }
        stop = timer(waitMs, () => w.finish(110)); // ETIMEDOUT
      });
    },
    pthread_rwlock_rdlock: (engine) => { rwFor(Number(engine.reg_read_i64(0))).readers++; return I64(0); },
    pthread_rwlock_wrlock: (engine) => { rwFor(Number(engine.reg_read_i64(0))).writer = true; return I64(0); },
    pthread_rwlock_unlock: (engine) => {
      const w = rwFor(Number(engine.reg_read_i64(0)));
      if (w.writer) w.writer = false; else if (w.readers) w.readers--;
      return I64(0);
    },

    pthread_once: (engine) => {
      const t = caller(engine);
      const addr = Number(engine.reg_read_i64(0));
      const fn = engine.reg_read_i64(1);
      let o = onces.get(addr);
      if (!o) { o = { state: "new", fn, owner: null, waiters: new Set() }; onces.set(addr, o); }
      if (o.state === "done") return I64(0);
      if (o.state === "running") {
        if (o.owner === t) return I64(0);
        return new Promise((resolve) => {
          const w = { finish: (v = 0) => { o.waiters.delete(w); resolve(I64(v)); } };
          o.waiters.add(w);
        });
      }
      o.state = "running"; o.owner = t; o.fn = fn;
      return Promise.resolve()
        .then(() => threads.invokeNested(t, fn, [], "pthread_once"))
        .then(() => { o.state = "done"; for (const w of [...o.waiters]) w.finish(0); return I64(0); })
        .catch((e) => {
          o.state = "new"; o.owner = null;
          for (const w of [...o.waiters]) w.finish(0);
          throw e;
        });
    },

    pthread_key_create: (engine) => {
      const key = nextKey++;
      keys.set(key, { dtor: Number(engine.reg_read_i64(1)) });
      writeInt(engine, Number(engine.reg_read_i64(0)), key, 4);
      return I64(0);
    },
    pthread_key_delete: (engine) => {
      keys.delete(Number(engine.reg_read_i64(0)));
      for (const m of tlsValues.values()) m.delete(Number(engine.reg_read_i64(0)));
      return I64(0);
    },
    pthread_setspecific: (engine) => {
      const t = caller(engine);
      let m = tlsValues.get(t.id);
      if (!m) { m = new Map(); tlsValues.set(t.id, m); }
      m.set(Number(engine.reg_read_i64(0)), engine.reg_read_i64(1));
      return I64(0);
    },
    pthread_getspecific: (engine) =>
      I64(tlsValues.get(caller(engine).id)?.get(Number(engine.reg_read_i64(0))) ?? 0n),

    sleep: async (engine) => { await sleepMs(Number(engine.reg_read_i64(0)) * 1000); return I64(0); },
    usleep: async (engine) => { await sleepMs(Number(engine.reg_read_i64(0)) / 1000); return I64(0); },
    nanosleep: async (engine) => {
      const req = Number(engine.reg_read_i64(0));
      const sec = req ? Number(readInt(engine, req, 8)) : 0;
      const nsec = req ? Number(readInt(engine, req + 8, 8)) : 0;
      await sleepMs(sec * 1000 + nsec / 1e6);
      return I64(0);
    },
    sched_yield: async () => { await yieldTask(); return I64(0); },

    pipe: (engine) => {
      const rfd = nextFd++, wfd = nextFd++;
      const p = { chunks: [], waiters: new Set(), generation: 0, rClosed: false, wClosed: false };
      pipes.set(rfd, { kind: "r", fd: rfd, pipe: p });
      pipes.set(wfd, { kind: "w", fd: wfd, pipe: p });
      const out = Number(engine.reg_read_i64(0));
      writeInt(engine, out, rfd, 4);
      writeInt(engine, out + 4, wfd, 4);
      return I64(0);
    },
    fcntl: (engine) => {
      const fd = Number(engine.reg_read_i64(0));
      const cmd = Number(engine.reg_read_i64(1));
      if (cmd === 3) return I64(0x800); // F_GETFL: O_NONBLOCK is implicit
      return I64(0);
    },
    close: (engine) => {
      const t = caller(engine);
      const fd = Number(engine.reg_read_i64(0));
      const e = pipes.get(fd);
      if (!e) return err(t, 9); // EBADF
      pipes.delete(fd);
      if (e.kind === "w") e.pipe.wClosed = true;
      else e.pipe.rClosed = true;
      wakePipe(e.pipe);
      return I64(0);
    },
    write: (engine) => {
      const t = caller(engine);
      const fd = Number(engine.reg_read_i64(0));
      const e = endpoint(fd, "w");
      if (!e) return err(t, 9); // EBADF
      if (e.pipe.rClosed) return err(t, 32); // EPIPE
      const count = Number(engine.reg_read_i64(2));
      if (count === 0) return I64(0);
      const bytes = engine.mem_read(Number(engine.reg_read_i64(1)), count);
      e.pipe.chunks.push(new Uint8Array(bytes));
      e.pipe.generation++;
      wakePipe(e.pipe);
      return I64(bytes.length);
    },
    read: (engine) => {
      const t = caller(engine);
      const fd = Number(engine.reg_read_i64(0));
      const e = endpoint(fd, "r");
      if (!e) return err(t, 9);
      const count = Number(engine.reg_read_i64(2));
      if (count === 0) return I64(0);
      const buf = Number(engine.reg_read_i64(1));
      const ready = readReady(e.pipe, count);
      if (ready) { engine.mem_write(buf, ready); return I64(ready.length); }
      if (e.pipe.wClosed) return I64(0); // EOF
      return new Promise((resolve) => {
        let done = false;
        const w = {
          finish: (v = 0) => {
            if (done) return;
            done = true;
            e.pipe.waiters.delete(w);
            resolve(I64(v));
          },
          wake: () => {
            const b = readReady(e.pipe, count);
            if (b) { engine.mem_write(buf, b); w.finish(b.length); }
          },
        };
        e.pipe.waiters.add(w); // endpoint.pipe.waiters — never endpoint.waiters
      });
    },

    ALooper_prepare: (engine) => { looperFor(caller(engine)); return I64(caller(engine).tls + 0x200n); },
    ALooper_forThread: (engine) => { looperFor(caller(engine)); return I64(caller(engine).tls + 0x200n); },
    ALooper_acquire: () => I64(0),
    ALooper_release: () => I64(0),
    ALooper_addFd: (engine) => {
      const L = looperArg(engine, caller(engine));
      const fd = Number(engine.reg_read_i64(1));
      L.fds.push({
        fd, ident: Number(engine.reg_read_i64(2)),
        events: Number(engine.reg_read_i64(3)), cb: engine.reg_read_i64(4),
        data: engine.reg_read_i64(5), seen: endpoint(fd, "r")?.pipe.generation ?? 0,
      });
      return I64(1);
    },
    ALooper_removeFd: (engine) => {
      const L = looperArg(engine, caller(engine));
      const fd = Number(engine.reg_read_i64(1));
      const i = L.fds.findIndex((r) => r.fd === fd);
      if (i < 0) return I64(-1);
      L.fds.splice(i, 1);
      return I64(1);
    },
    ALooper_wake: (engine) => {
      const L = looperArg(engine, caller(engine));
      L.wake = true;
      for (const w of [...L.waiters]) w.finish?.(-1); // ALOOPER_POLL_WAKE
      return I64(0);
    },
    ALooper_pollOnce: (engine) => {
      const t = caller(engine);
      // X0 is the timeout, NOT a looper pointer: poll always uses the calling
      // thread's looper (native looper_cur(1)).  Only addFd/removeFd/wake take
      // an explicit looper handle.
      const L = looperFor(t);
      // W0 is a *signed 32-bit* int.  The compiler may zero-extend -1 to
      // 0x00000000ffffffff; sign-extend so it stays infinite, never a ~49-day
      // positive timer.
      const timeout = I32_I64(engine.reg_read_i64(0));
      // Capture output pointers now: another call on this thread may overwrite
      // the register globals before a suspended poll is woken.
      const outs = {
        fd: Number(engine.reg_read_i64(1)),
        events: Number(engine.reg_read_i64(2)),
        data: Number(engine.reg_read_i64(3)),
      };
      if (L.wake) { L.wake = false; return I64(-1); }
      const hit = looperScan(L);
      if (hit) return emitLooper(t, hit, outs);
      if (timeout === 0n) return I64(-3); // ALOOPER_POLL_TIMEOUT
      return new Promise((resolve) => {
        let done = false, stop = null;
        const unregister = () => {
          L.waiters.delete(w);
          for (const r of L.fds) waitersOf(pipes.get(r.fd))?.delete?.(w);
        };
        const w = {
          finish(v) {
            if (done) return;
            done = true;
            stop?.();
            unregister();
            resolve(I64(v));
          },
          wake() {
            const h = looperScan(L);
            if (h) Promise.resolve(emitLooper(t, h, outs)).then((v) => w.finish(v), (e) => w.finish(-4));
          },
        };
        L.waiters.add(w);
        for (const r of L.fds) {
          const ws = waitersOf(pipes.get(r.fd));
          ws?.add?.(w); // endpoint.pipe.waiters
        }
        if (timeout > 0n) stop = timer(Number(timeout), () => w.finish(-3));
      });
    },
    ALooper_pollAll: async (engine) => {
      for (;;) {
        const r = await handlers.ALooper_pollOnce(engine);
        if (I64(r) !== I64(-2)) return r; // ALOOPER_POLL_CALLBACK
      }
    },
  };
  return Object.freeze(handlers);
}

export default createSceneThreads;
