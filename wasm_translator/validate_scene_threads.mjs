/** JSPI/scheduler verification for scene_threads.mjs — no engine binary needed.
 *
 * Builds a real Wasm module that imports env.memory/host_call/yield, exports
 * register globals plus slice_budget/tls_base, and calls host_call from several
 * functions.  It fabricates no scene data and runs no game code.  All waits are
 * driven from *distinct worker instances* so a suspended main/game thread is
 * never clobbered by a second top-level invocation on the same instance.
 *
 * Optional: set SCENE_THREADS_WASM to a generated scene-ABI .wasm (e.g.
 * build_scene.py --profile fde ...) for a real generated-Wasm JSPI smoke test.
 */
import { readFileSync } from "node:fs";
import { createSceneThreads, createSceneThreadShims,
  SceneThreadsCapacityError, SceneThreadsDisposedError } from "./scene_threads.mjs";
import { createEngine } from "./host_adapter.mjs";
import { createSceneLibc } from "./scene_libc.mjs";

const U = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; };
const S = (n) => {
  let v = BigInt(n); const o = [];
  for (;;) {
    let b = Number(v & 0x7fn); v >>= 7n;
    if ((v === 0n && !(b & 0x40)) || (v === -1n && !!(b & 0x40))) { o.push(b); break; }
    o.push(b | 0x80);
  }
  return o;
};
const vec = (a) => [...U(a.length), ...a.flat()];
const str = (s) => { const b = [...new TextEncoder().encode(s)]; return [...U(b.length), ...b]; };
const sec = (id, p) => [id, ...U(p.length), ...p];
const i64 = 0x7e, i32 = 0x7f, f32 = 0x7d;

function syntheticModule() {
  const nine = [...U(9), ...Array(9).fill(i64)];
  const types = [
    [0x60, ...nine, ...U(1), i64],   // 0 host_call(addr, x0..x7) -> i64
    [0x60, ...U(0), ...U(0)],        // 1 yield() -> void
    [0x60, ...U(0), ...U(1), i64],   // 2 () -> i64
    [0x60, ...nine, ...U(1), i64],   // 3 call_guest(addr, x0..x7) -> i64
    [0x60, ...U(8), ...Array(8).fill(i64), ...U(1), i64], // 4 (x0..x7) -> i64
    [0x60, ...U(1), i32, ...U(1), i64],                  // 5 get_fp_bits(i32) -> i64
    [0x60, ...U(3), i32, i64, i32, ...U(0)],             // 6 set_fp_bits(i32,i64,i32)
    [0x60, ...U(2), i32, i64, ...U(0)],                  // 7 set_fp_high_bits(i32,i64)
    [0x60, ...U(8), ...Array(8).fill(i64), ...U(1), i64], // 8 qsort comparator (x0..x7)->i64
  ];
  const imports = vec([
    [...str("env"), ...str("memory"), 0x02, 0x00, ...U(128)],
    [...str("env"), ...str("host_call"), 0x00, ...U(0)],
    [...str("env"), ...str("yield"), 0x00, ...U(1)],
  ]);
  const funcs = vec([[2], [2], [2], [3], [2], [2], [4], [2], [2], [5], [6], [5], [7], [8]]);
  const g = (type, bytes) => [type, 0x01, ...bytes, 0x0b];
  const globals = vec([
    ...Array.from({ length: 32 }, () => g(i64, [0x42, ...S(0)])),
    ...Array.from({ length: 32 }, () => g(f32, [0x43, 0, 0, 0, 0])),
    g(i32, [0x41, ...S(1)]),   // slice_budget at 64
    g(i64, [0x42, ...S(0)]),   // tls_base at 65
    // v128 globals at 66..97 (full high/low SIMD state, like scene builds).
    ...Array.from({ length: 32 }, () => [0x7b, 0x01, 0xfd, 0x0c, ...Array(16).fill(0), 0x0b]),
    g(i64, [0x42, ...S(0)]),   // fp_lo at 98  (high/low helper backing)
    g(i64, [0x42, ...S(0)]),   // fp_hi at 99
  ]);
  // Function indices 0/1 are the imported host_call/yield; local funcs start at 2.
  const exports = vec([
    [...str("f_test"), 0x00, ...U(2)],
    [...str("f_yield"), 0x00, ...U(3)],
    [...str("f_wait"), 0x00, ...U(4)],
    [...str("call_guest"), 0x00, ...U(5)],
    [...str("f_once"), 0x00, ...U(6)],     // pthread_once / looper callback
    [...str("f_nested"), 0x00, ...U(7)],   // reentrant host_call
    [...str("f_args8"), 0x00, ...U(8)],    // AAPCS64 8-i64 export arity
    [...str("f_spin"), 0x00, ...U(9)],     // persistent yield/host_call loop
    [...str("f_simd"), 0x00, ...U(10)],    // writes v0, for nested snapshot test
    [...str("f_6001"), 0x00, ...U(6)],     // numeric alias used as pthread_once fn
    [...str("get_fp_bits"), 0x00, ...U(11)],
    [...str("set_fp_bits"), 0x00, ...U(12)],
    [...str("get_fp_high_bits"), 0x00, ...U(13)],
    [...str("set_fp_high_bits"), 0x00, ...U(14)],
    [...str("f_6002"), 0x00, ...U(15)],    // qsort comparator: i32 [x0] - i32 [x1]
    ...Array.from({ length: 32 }, (_, i) => [...str("g" + i), 0x03, ...U(i)]),
    ...Array.from({ length: 32 }, (_, i) => [...str("s" + i), 0x03, ...U(32 + i)]),
    [...str("slice_budget"), 0x03, ...U(64)],
    [...str("tls_base"), 0x03, ...U(65)],
    ...Array.from({ length: 32 }, (_, i) => [...str("v" + i), 0x03, ...U(66 + i)]),
  ]);
  const callHost = (addr) => [
    0x42, ...S(addr),
    ...Array.from({ length: 8 }, (_, i) => [0x23, ...U(i)]).flat(),
    0x10, ...U(0), 0x24, ...U(0), 0x23, ...U(0), 0x0b,
  ];
  const bodies = vec([
    [...U(0), ...callHost(0x1234)],                                  // 0 f_test
    [...U(0), 0x10, ...U(1), 0x23, ...U(0), 0x0b],                   // 1 f_yield
    [...U(0), ...callHost(0x2222)],                                  // 2 f_wait
    [...U(0), ...Array.from({ length: 9 }, (_, i) => [0x20, ...U(i)]).flat(), 0x10, ...U(0), 0x0b], // 3 call_guest
    [...U(0), ...callHost(0x4444)],                                  // 4 f_once
    [...U(0), ...callHost(0x3333)],                                  // 5 f_nested
    [...U(0), 0x42, ...S(0x8888), ...Array.from({ length: 8 }, (_, i) => [0x20, ...U(i)]).flat(),
      0x10, ...U(0), 0x24, 0, 0x23, 0, 0x0b],                        // 6 f_args8
    [...U(0), 0x03, 0x40, 0x10, ...U(1), 0x42, ...S(0x6666),
      ...Array(8).fill([0x42, 0]).flat(), 0x10, ...U(0), 0x1a, 0x0c, 0x00, 0x0b,
      0x42, 0, 0x0b],                                                // 7 f_spin
    [...U(0), 0xfd, 0x0c, ...Array(16).fill(0x11), 0x24, ...U(66),
      0x42, ...S(0x0123456789abcdefn), 0x24, ...U(98),
      0x42, ...S(0x00fedcba98765432n), 0x24, ...U(99),
      ...callHost(0x4444)],                                          // 8 f_simd
    [...U(0), 0x23, ...U(98), 0x0b],                                 // 9 get_fp_bits
    [...U(0), 0x20, 1, 0x24, ...U(98), 0x42, 0, 0x24, ...U(99), 0x0b], // 10 set_fp_bits
    [...U(0), 0x23, ...U(99), 0x0b],                                 // 11 get_fp_high_bits
    [...U(0), 0x20, 1, 0x24, ...U(99), 0x0b],                        // 12 set_fp_high_bits
    [...U(0), 0x20, 0, 0xa7, 0x28, 2, 0, 0xac,
      0x20, 1, 0xa7, 0x28, 2, 0, 0xac, 0x7d, 0x24, 0,
      0x42, ...S(0xdeadbeefn), 0x24, 10, 0x23, 0, 0x0b],            // 13 qsort comparator
  ].map((b) => [...U(b.length), ...b]));
  const bytes = new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...sec(1, vec(types)), ...sec(2, imports), ...sec(3, funcs),
    ...sec(5, vec([[0x00, ...U(128)]])), ...sec(6, globals), ...sec(7, exports),
    ...sec(10, bodies),
  ]);
  return new WebAssembly.Module(bytes);
}

const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
  if (!ok) process.exitCode = 1;
};
const skip = (name, why) => console.log(`SKIP ${name}: ${why}`);
// Evidenced safe guest export: onStartNative with X2=0 skips JNI callbacks and
// returns X0 (see NATIVE_PORT_HANDOFF.md and scene_runtime.mjs lifecycle table).
const SAFE_EXPORT = "f_31d0a8";
const I64 = (v) => (typeof v === "bigint" ? v : BigInt(Math.trunc(Number(v) || 0)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const module = syntheticModule();
const memory = new WebAssembly.Memory({ initial: 128 });
const dv = new DataView(memory.buffer);
const ADDR = {
  MUTEX_INIT: 0x1000, MUTEX_LOCK: 0x1001, MUTEX_UNLOCK: 0x1002,
  MUTEX_TRYLOCK: 0x1003, MUTEXATTR_INIT: 0x1004, MUTEXATTR_SETTYPE: 0x1005,
  COND_INIT: 0x1010, COND_WAIT: 0x1011, COND_SIGNAL: 0x1012,
  COND_TIMEDWAIT: 0x1013,
  JOIN: 0x1020, DETACH: 0x1021, SELF: 0x1022, ONCE: 0x1023,
  PIPE: 0x1030, WRITE: 0x1031, READ: 0x1032, CLOSE: 0x1033,
  ADD_FD: 0x1040, POLL: 0x1041, WAKE: 0x1042,
  KEY_CREATE: 0x1050, KEY_SET: 0x1051, KEY_GET: 0x1052,
  QSORT: 0x1060,
};
const NAMES = {
  MUTEX_INIT: "pthread_mutex_init", MUTEX_LOCK: "pthread_mutex_lock",
  MUTEX_UNLOCK: "pthread_mutex_unlock", MUTEX_TRYLOCK: "pthread_mutex_trylock",
  MUTEXATTR_INIT: "pthread_mutexattr_init", MUTEXATTR_SETTYPE: "pthread_mutexattr_settype",
  COND_INIT: "pthread_cond_init",
  COND_WAIT: "pthread_cond_wait", COND_SIGNAL: "pthread_cond_signal",
  COND_TIMEDWAIT: "pthread_cond_timedwait",
  JOIN: "pthread_join", DETACH: "pthread_detach", SELF: "pthread_self",
  ONCE: "pthread_once", PIPE: "pipe", WRITE: "write", READ: "read",
  CLOSE: "close", ADD_FD: "ALooper_addFd", POLL: "ALooper_pollOnce",
  WAKE: "ALooper_wake", KEY_CREATE: "pthread_key_create",
  KEY_SET: "pthread_setspecific", KEY_GET: "pthread_getspecific",
  QSORT: "qsort",
};
const byAddr = new Map(Object.entries(ADDR).map(([k, v]) => [v, NAMES[k]]));
const calls = [];
const errors = [];
let onceCalls = 0, spinTicks = 0;
let shims = {}, threads;
const hostCall = (thread, addr, ...regs) => {
  calls.push({ id: thread.id, addr: Number(addr), regs });
  const a = Number(addr);
  if (a === 0x1234) return I64(regs[0] + 1n);
  if (a === 0x2222) return new Promise((res) => setTimeout(() => res(99n), 20));
  if (a === 0x3333) return new Promise((res) => {
    // f_simd writes v0 during the nested call; its high/low SIMD state must
    // be restored before this suspended caller resumes.
    threads.invokeNested(thread, "f_simd", []).then((v) => res(123n + v),
      (e) => { console.log(`  [nested error] ${e?.message || e}`); res(-1n); });
  });
  if (a === 0x4444) return I64(++onceCalls);
  if (a === 0x6666) return I64(++spinTicks);
  if (a === 0x8888) return regs.slice(0, 8).reduce((s, v) => s + I64(v), 0n);
  if (a === ADDR.QSORT) return qsortHandler?.(thread.engine) ?? 0n;
  const name = byAddr.get(a);
  const fn = name && shims[name];
  return fn ? fn(thread.engine) : 0n;
};

// 6 slots => main plus five simultaneous worker contexts (>= native minimum).
const STACK_BASE = 0x00400000, STACK_SIZE = 0x00040000;
threads = await createSceneThreads({
  module, memory, createEngine, hostCall,
  stackBase: STACK_BASE, stackSize: STACK_SIZE,
  stackEnd: STACK_BASE + 6 * STACK_SIZE,
  tlsBase: 0x00500000, tlsStride: 0x00001000,
  quantum: 8,
  onError: (e, t, stage) => {
    errors.push({ stage, name: e?.name, message: e?.message || String(e) });
    console.log(`  [error ${stage}] ${e?.name}: ${e?.message || e}`);
  },
});
shims = createSceneThreadShims({ threads });
let qsortHandler = null;
// qsort is exercised through the real scene_libc handler and the real nested
// guest-call path; its heap stays below the synthetic TLS block.
const libc = createSceneLibc({
  memory, heapBase: 0x00400000, heapEnd: 0x00480000, threads, now: () => 0,
});
qsortHandler = libc.handlers.qsort;

check("six bounded stack slots (>=5 workers) derived from stackEnd",
  threads.capacity === 6 && threads.stackSize === BigInt(STACK_SIZE) &&
  threads.freeSlots().stack === 5, `capacity=${threads.capacity}`);
check("macrotask yield is not a microtask",
  threads.macrotaskKind !== "microtask", threads.macrotaskKind);

check("main thread is id 0 with distinct stack/TLS",
  threads.main.id === 0n && threads.main.tls === 0x00500000n &&
  threads.main.stack.top > BigInt(STACK_BASE));
const canary = threads.main.engine.mem_read(0x00500000 + 0x28, 8);
check("Bionic canary written at tls+0x28", canary.some((b) => b !== 0));
check("tls_base global seeded", threads.main.exports.tls_base.value === threads.main.tls);
check("per-thread errno slot starts zero", threads.getErrno(threads.main) === 0);
threads.setErrno(threads.main, 110);
check("per-thread errno is per instance and TCB-backed",
  threads.getErrno(threads.main) === 110 &&
  threads.main.engine.mem_read(0x00500000 + 0x10, 4)[0] === 110);
threads.setErrno(threads.main, 0);

threads.main.engine.reg_write_i64(0, 41n);
const r1 = await threads.callMain("f_test");
check("host_call reaches main with X0 result", r1 === 42n &&
  calls.some((c) => c.id === 0n && c.addr === 0x1234), `got ${r1}`);

const child = threads.spawn("f_yield", 0, { detached: false });
check("spawn returns child with id and pending completion",
  child.id === 1n && child.completion instanceof Promise && threads.get(1n) === child);
await child.ready; // instance is asynchronous; handle/id were published synchronously
child.engine.reg_write_i64(0, 7n);
const r2 = await threads.invoke(child, "f_test");
check("child has isolated globals and actual context", r2 === 8n &&
  calls.some((c) => c.id === 1n && c.addr === 0x1234) &&
  threads.main.engine.reg_read_i64(0) === 42n, `child=${r2}`);
check("child stack and TLS differ from main",
  child.stack.top !== threads.main.stack.top && child.tls !== threads.main.tls);
await child.completion;
check("child completion resolves and slot is retained until join",
  child.status === "done" && !child.released);

threads.main.exports.slice_budget.value = 1;
await threads.callMain("f_yield");
check("yield resets compiler slice_budget", threads.main.exports.slice_budget.value === 8);

const t0 = Date.now();
const r3 = await threads.callMain("f_wait");
check("suspending host_call awaits a real Promise", r3 === 99n && Date.now() - t0 >= 15,
  `got ${r3} in ${Date.now() - t0}ms`);

// Reentrant callback: host handler calls a guest export on the suspended
// instance; its global writes must be restored before the caller resumes.
threads.main.engine.reg_write_i64(1, 999n);
const beforeNested = onceCalls;
const nested = await threads.callMain("f_nested");
check("reentrant invokeNested restores clobbered globals (incl. FP high/low)",
  nested === BigInt(123 + beforeNested + 1) && onceCalls === beforeNested + 1 &&
  threads.main.raw.g1.value === 999n &&
  threads.main.raw.get_fp_bits(0) === 0n && threads.main.raw.get_fp_high_bits(0) === 0n,
  `ret=${nested} g1=${threads.main.raw.g1.value}`);

// Explicit full-state snapshot/restore, including both v128 halves exposed
// through the compiler's get/set_fp_bits helpers (V8 blocks .value on v128).
const snap = threads.snapshotRegisters(threads.main);
const originalG0 = threads.main.raw.g0.value;
threads.main.raw.set_fp_bits(0, 0x0123456789abcdefn, 64);
threads.main.raw.set_fp_high_bits(0, 0x00fedcba98765432n);
threads.main.raw.g0.value = -77n;
threads.restoreRegisters(snap);
check("snapshotRegisters restores full v128 high/low state",
  threads.main.raw.get_fp_bits(0) === 0n && threads.main.raw.get_fp_high_bits(0) === 0n &&
  threads.main.raw.g0.value === originalG0,
  `lo=${threads.main.raw.get_fp_bits(0)} hi=${threads.main.raw.get_fp_high_bits(0)}`);

// AAPCS64: 8-i64 export arity, with padding for fewer supplied args.
const arity = await threads.callMain("f_args8", 1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n);
const padded = await threads.callMain("f_args8", 1n, 2n);
check("8-i64 export arity and zero padding work", arity === 36n && padded === 3n,
  `arity=${arity} padded=${padded}`);

// Two in-flight top-level calls on one instance are serialised, never mixed.
const slowWorker = threads.createWorker();
const first = threads.invoke(slowWorker, "f_wait");
await sleep(2);
let secondDone = false;
const second = threads.invoke(slowWorker, "f_test").then((v) => { secondDone = true; return v; });
await sleep(5);
check("second top-level call on one instance queues instead of clobbering", !secondDone);
threads.main.engine.reg_write_i64(0, 5n);
const mainFast = await threads.callMain("f_test");
check("another instance keeps running while a worker is suspended", mainFast === 6n);
const firstValue = await first, secondValue = await second;
check("queued call completes after the suspended one",
  firstValue === 99n && secondValue === 100n, `first=${firstValue} second=${secondValue}`);
threads.releaseWorker(slowWorker);

// Mutex: a worker blocks on a lock held by main.
const M = 0x3000;
await threads.callMain("call_guest", ADDR.MUTEX_INIT, M, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
await threads.callMain("call_guest", ADDR.MUTEX_LOCK, M, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const mutexWorker = threads.createWorker();
const lockResult = threads.invoke(mutexWorker, "call_guest", ADDR.MUTEX_LOCK, M,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
await sleep(10);
let lockDone = false;
lockResult.then(() => { lockDone = true; });
check("mutex lock suspends while held", !lockDone);
await threads.callMain("call_guest", ADDR.MUTEX_UNLOCK, M, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
await lockResult;
check("mutex lock resumes after unlock", lockDone);
await threads.invoke(mutexWorker, "call_guest", ADDR.MUTEX_UNLOCK, M,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
threads.releaseWorker(mutexWorker);

// Native PTHREAD_MUTEX_NORMAL has no owner check: the guest's asset thread
// unlocks a gate held by the game thread.  Verify foreign unlock + handoff.
const MN = 0x3300;
await threads.callMain("call_guest", ADDR.MUTEX_INIT, MN, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
await threads.callMain("call_guest", ADDR.MUTEX_LOCK, MN, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const handoffWaiter = threads.createWorker(), foreignUnlocker = threads.createWorker();
const handoffCall = threads.invoke(handoffWaiter, "call_guest", ADDR.MUTEX_LOCK, MN,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
await sleep(10);
let handedOff = false;
handoffCall.then(() => { handedOff = true; });
check("worker blocks on the default mutex held by main", !handedOff);
const foreignResult = await threads.invoke(foreignUnlocker, "call_guest", ADDR.MUTEX_UNLOCK, MN,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
await handoffCall;
check("native default mutex accepts foreign unlock and hands off to waiter",
  foreignResult === 0n && handedOff, `unlock=${foreignResult}`);
const handoffUnlock = await threads.invoke(handoffWaiter, "call_guest", ADDR.MUTEX_UNLOCK, MN,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
const reTry = await threads.callMain("call_guest", ADDR.MUTEX_TRYLOCK, MN,
  0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("handoff owner unlocks and main can trylock the released gate",
  handoffUnlock === 0n && reTry === 0n, `unlock=${handoffUnlock} trylock=${reTry}`);
await threads.callMain("call_guest", ADDR.MUTEX_UNLOCK, MN, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
threads.releaseWorker(handoffWaiter);
threads.releaseWorker(foreignUnlocker);

// Guarded types keep native owner enforcement (positive EPERM).
const ATTR = 0x3400, MR = 0x3410;
await threads.callMain("call_guest", ADDR.MUTEXATTR_INIT, ATTR, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
await threads.callMain("call_guest", ADDR.MUTEXATTR_SETTYPE, ATTR, 1n, 0n, 0n, 0n, 0n, 0n, 0n);
await threads.callMain("call_guest", ADDR.MUTEX_INIT, MR, ATTR, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
await threads.callMain("call_guest", ADDR.MUTEX_LOCK, MR, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const guardedWorker = threads.createWorker();
await guardedWorker.ready; // the instance/engine is published asynchronously
threads.setErrno(guardedWorker, 77); // sentinel: pthread_mutex_unlock must not touch errno
const denied = await threads.invoke(guardedWorker, "call_guest", ADDR.MUTEX_UNLOCK, MR,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
const errnoAfter = threads.getErrno(guardedWorker);
const foreignTry = await threads.invoke(guardedWorker, "call_guest", ADDR.MUTEX_TRYLOCK, MR,
  0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const ownerRelock = await threads.callMain("call_guest", ADDR.MUTEX_LOCK, MR,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("recursive mutex rejects a foreign unlock with positive EPERM and errno unchanged",
  denied === 1n && errnoAfter === 77, `unlock=${denied} errno=${errnoAfter}`);
check("recursive mutex stays EBUSY for a foreign trylock but re-locks for its owner",
  foreignTry === 16n && ownerRelock === 0n,
  `foreignTry=${foreignTry} ownerRelock=${ownerRelock}`);
// Recursive depth 2 -> 1 -> released.
await threads.callMain("call_guest", ADDR.MUTEX_UNLOCK, MR, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
await threads.callMain("call_guest", ADDR.MUTEX_UNLOCK, MR, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
threads.releaseWorker(guardedWorker);

// pthread_once: two concurrent callers, one real guest callback.
const onceA = threads.createWorker(), onceB = threads.createWorker();
const beforeOnce = onceCalls;
const onceResults = await Promise.all([
  threads.invoke(onceA, "call_guest", ADDR.ONCE, 0x8000, 0x6001n,
    0n, 0n, 0n, 0n, 0n, 0n),
  threads.invoke(onceB, "call_guest", ADDR.ONCE, 0x8000, 0x6001n,
    0n, 0n, 0n, 0n, 0n, 0n),
]);
check("pthread_once runs the guest callback exactly once",
  onceCalls === beforeOnce + 1 && onceResults.every((v) => v === 0n),
  `delta=${onceCalls - beforeOnce}`);
threads.releaseWorker(onceA);
threads.releaseWorker(onceB);

// Cond: main waits; a distinct worker signals (no write on the waiting main).
const C = 0x4000;
await threads.callMain("call_guest", ADDR.COND_INIT, C, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
await threads.callMain("call_guest", ADDR.MUTEX_LOCK, M, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const waited = threads.callMain("call_guest", ADDR.COND_WAIT, C, M, 0n, 0n, 0n, 0n, 0n, 0n);
await sleep(10);
let condDone = false;
waited.then(() => { condDone = true; });
check("cond_wait suspends until signal", !condDone);
const condSignal = threads.createWorker();
await threads.invoke(condSignal, "call_guest", ADDR.COND_SIGNAL, C, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
await waited;
check("cond_wait resumes after signal and reacquires mutex", condDone);
await threads.callMain("call_guest", ADDR.MUTEX_UNLOCK, M, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
threads.releaseWorker(condSignal);

// Timed wait uses the same monotonic clock the guest uses for its deadline.
const CT = 0x4200, TS = 0xa000;
await threads.callMain("call_guest", ADDR.COND_INIT, CT, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
await threads.callMain("call_guest", ADDR.MUTEX_LOCK, M, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const deadline = threads.monotonicMs() + 30;
dv.setBigInt64(TS, BigInt(Math.floor(deadline / 1000)), true);
dv.setBigInt64(TS + 8, BigInt(Math.round((deadline % 1000) * 1e6)), true);
const twStart = Date.now();
const timed = threads.callMain("call_guest", ADDR.COND_TIMEDWAIT, CT, M, TS,
  0n, 0n, 0n, 0n, 0n, 0n);
await sleep(5);
let timedDone = false;
timed.then(() => { timedDone = true; });
check("cond_timedwait suspends before the monotonic deadline", !timedDone);
check("cond_timedwait returns Bionic ETIMEDOUT", await timed === 110n &&
  Date.now() - twStart >= 20, `${Date.now() - twStart}ms`);
await threads.callMain("call_guest", ADDR.MUTEX_UNLOCK, M, 0n, 0n, 0n, 0n, 0n, 0n, 0n);

// Join: a joiner waits on a child completion and the child slot is reused.
const joinerResult = threads.callMain("call_guest", ADDR.JOIN, child.id, 0x6000n,
  0n, 0n, 0n, 0n, 0n, 0n);
await joinerResult;
check("pthread_join resolves after child completion and releases its slot",
  child.released && threads.freeSlots().stack >= 1);

// Detached threads free their slot at exit; bad fds set the caller's errno.
const freeBeforeDetached = threads.freeSlots().stack;
const detached = threads.spawn("f_yield", 0, { detached: true });
await detached.completion;
check("detached thread releases its slot on exit", detached.released &&
  threads.freeSlots().stack === freeBeforeDetached);
threads.setErrno(threads.main, 0);
const badFd = await threads.callMain("call_guest", ADDR.READ, 9999n, 0x9000n, 1n,
  0n, 0n, 0n, 0n, 0n);
check("bad pipe fd fails with EBADF in the caller's TCB errno",
  badFd === -1n && threads.getErrno(threads.main) === 9);
threads.setErrno(threads.main, 0);

// pthread_setspecific/getspecific are per-thread, not per shared memory.
const KEY_OUT = 0x6500;
await threads.callMain("call_guest", ADDR.KEY_CREATE, KEY_OUT, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const key = dv.getUint32(KEY_OUT, true);
const tsdA = threads.createWorker(), tsdB = threads.createWorker();
await threads.invoke(tsdA, "call_guest", ADDR.KEY_SET, key, 0x1111n, 0n, 0n, 0n, 0n, 0n, 0n);
await threads.invoke(tsdB, "call_guest", ADDR.KEY_SET, key, 0x2222n, 0n, 0n, 0n, 0n, 0n, 0n);
const tsdAValue = await threads.invoke(tsdA, "call_guest", ADDR.KEY_GET, key,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
const tsdBValue = await threads.invoke(tsdB, "call_guest", ADDR.KEY_GET, key,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("pthread TSD is isolated per thread", key > 0 && tsdAValue === 0x1111n &&
  tsdBValue === 0x2222n, `key=${key} a=${tsdAValue} b=${tsdBValue}`);
threads.releaseWorker(tsdA);
threads.releaseWorker(tsdB);

// qsort: comparator 0x233844-equivalent (f_6002) reads two guest i32 lanes,
// returns their difference, and clobbers g7 to prove nested state restoration.
const QSORT_BASE = 0x00410000, QSORT_CMP = 0x6002n;
const qsortValues = [5, 1, 4, 2, 3];
qsortValues.forEach((v, i) => dv.setInt32(QSORT_BASE + i * 4, v, true));
threads.main.engine.reg_write_i64(10, 0x1234n); // comparator clobbers g10
threads.main.engine.reg_write_i64(11, 0x5678n); // untouched by the 8-arg ABI
threads.setErrno(threads.main, 55);
await threads.callMain("call_guest", ADDR.QSORT, QSORT_BASE, qsortValues.length, 4,
  QSORT_CMP, 0n, 0n, 0n, 0n);
check("qsort calls the real nested guest comparator and sorts guest memory",
  [0, 1, 2, 3, 4].every((i) => dv.getInt32(QSORT_BASE + i * 4, true) === i + 1),
  Array.from({ length: 5 }, (_, i) => dv.getInt32(QSORT_BASE + i * 4, true)).join(","));
check("nested qsort comparator preserves registers and per-thread errno",
  threads.main.engine.reg_read_i64(10) === 0x1234n &&
  threads.main.engine.reg_read_i64(11) === 0x5678n &&
  threads.getErrno(threads.main) === 55,
  `g10=${threads.main.engine.reg_read_i64(10)} g11=${threads.main.engine.reg_read_i64(11)} errno=${threads.getErrno(threads.main)}`);
dv.setInt32(QSORT_BASE, 42, true);
await threads.callMain("call_guest", ADDR.QSORT, QSORT_BASE, 1, 4, QSORT_CMP,
  0n, 0n, 0n, 0n);
check("qsort zero/one element is a trivial no-op", dv.getInt32(QSORT_BASE, true) === 42);

// Pipes: two independent waiters (read + looper) share endpoint.pipe.waiters.
const PIPE = 0x7000;
await threads.callMain("call_guest", ADDR.PIPE, PIPE, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const rfd = dv.getInt32(PIPE, true), wfd = dv.getInt32(PIPE + 4, true);
check("pipe returns two distinct fds", rfd > 0 && wfd > 0 && rfd !== wfd);
const reader = threads.createWorker(), poller = threads.createWorker(), writer = threads.createWorker();
await threads.invoke(reader, "call_guest", ADDR.ADD_FD, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n); // no-op
await threads.invoke(poller, "call_guest", ADDR.ADD_FD, 0n, rfd, 77n, 1n, 0n, 0x8888n, 0n, 0n);
check("registering an empty pipe does not manufacture readability",
  await threads.invoke(poller, "call_guest", ADDR.POLL, 0n) === -3n);
const readP = threads.invoke(reader, "call_guest", ADDR.READ, rfd, 0x9000n, 2n,
  0n, 0n, 0n, 0n, 0n, 0n);
const pollP = threads.invoke(poller, "call_guest", ADDR.POLL, -1n, 0x6010n, 0x6014n, 0x6020n,
  0n, 0n, 0n, 0n);
let readDone = false, pollDone = false;
readP.then(() => { readDone = true; });
pollP.then(() => { pollDone = true; });
const emptyWrite = await threads.invoke(writer, "call_guest", ADDR.WRITE, wfd, 0n, 0n);
await sleep(10);
check("zero-byte pipe writes leave both waiters asleep", emptyWrite === 0n && !readDone && !pollDone);
const payload = 0x9000;
new Uint8Array(memory.buffer).set([0x41, 0x42], payload);
await threads.invoke(writer, "call_guest", ADDR.WRITE, wfd, payload, 2n, 0n, 0n, 0n, 0n, 0n);
const readLen = await readP;
const ident = await pollP;
check("one write wakes both independent waiters", readDone && pollDone &&
  readLen === 2n && new Uint8Array(memory.buffer).subarray(payload, payload + 2)[0] === 0x41);
check("ALooper returns ident, outFd gets the fd (not the ident)",
  ident === 77n && dv.getInt32(0x6010, true) === rfd &&
  dv.getInt32(0x6014, true) === 1 && dv.getBigUint64(0x6020, true) === 0x8888n,
  `ret=${ident} outFd=${dv.getInt32(0x6010, true)} rfd=${rfd}`);
threads.releaseWorker(reader);
threads.releaseWorker(poller);
threads.releaseWorker(writer);

// Signed i64 timeout semantics: W0 = -1 must not become +4294967295.
const infinite = threads.createWorker();
const originalSetTimeout = globalThis.setTimeout;
const delays = [];
globalThis.setTimeout = (fn, ms, ...rest) => { delays.push(ms); return originalSetTimeout(fn, ms, ...rest); };
const infinitePoll = threads.invoke(infinite, "call_guest", ADDR.POLL, -1n, 0n, 0n, 0n,
  0n, 0n, 0n, 0n);
await sleep(10);
globalThis.setTimeout = originalSetTimeout;
check("pollOnce(-1) starts no timeout timer", !delays.some((ms) => ms > 1000), `delays=${delays}`);
const waker = threads.createWorker();
await threads.invoke(waker, "call_guest", ADDR.WAKE,
  infinite.tls + 0x200n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("pollOnce(-1) wakes with ALOOPER_POLL_WAKE", await infinitePoll === -1n);
threads.releaseWorker(infinite);
threads.releaseWorker(waker);
check("pollOnce(0) returns ALOOPER_POLL_TIMEOUT immediately",
  await threads.callMain("call_guest", ADDR.POLL, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n) === -3n);
const tStart = Date.now();
check("pollOnce(positive) enforces a real timer",
  await threads.callMain("call_guest", ADDR.POLL, 20n, 0n, 0n, 0n, 0n, 0n, 0n, 0n) === -3n &&
  Date.now() - tStart >= 15, `${Date.now() - tStart}ms`);

// AAPCS int args: W0 = -1 may arrive zero-extended as 0xffffffff (raw X0).
const zeroExt = threads.createWorker();
const zDelays = [], zSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => { zDelays.push(ms); return zSetTimeout(fn, ms, ...rest); };
const zeroPoll = threads.invoke(zeroExt, "call_guest", ADDR.POLL, 0xffffffffn,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
await sleep(10);
globalThis.setTimeout = zSetTimeout;
check("raw zero-extended W0=-1 is sign-extended (no 49-day timer)",
  !zDelays.some((ms) => ms > 1000), `delays=${zDelays}`);
const zWaker = threads.createWorker();
await threads.invoke(zWaker, "call_guest", ADDR.WAKE,
  zeroExt.tls + 0x200n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("zero-extended W0 poll wakes as infinite wait", await zeroPoll === -1n);
threads.releaseWorker(zeroExt);
threads.releaseWorker(zWaker);

// X0 is the timeout, never a looper handle: poll uses the caller's looper.
const PIPE2 = 0x7100;
await threads.callMain("call_guest", ADDR.PIPE, PIPE2, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const rfd2 = dv.getInt32(PIPE2, true), wfd2 = dv.getInt32(PIPE2 + 4, true);
const looperA = threads.createWorker(), looperB = threads.createWorker();
const writerB = threads.createWorker(), wakerB = threads.createWorker();
await threads.invoke(looperA, "call_guest", ADDR.ADD_FD,
  0n, rfd2, 91n, 1n, 0n, 0x9999n, 0n, 0n);
const bPoll = threads.invoke(looperB, "call_guest", ADDR.POLL, looperA.tls + 0x200n,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
await sleep(10);
let bDone = false;
bPoll.then(() => { bDone = true; });
const payload2 = 0x9100;
new Uint8Array(memory.buffer).set([0x5a], payload2);
await threads.invoke(writerB, "call_guest", ADDR.WRITE, wfd2, payload2, 1n,
  0n, 0n, 0n, 0n, 0n);
await sleep(10);
check("pollOnce watches the caller's looper, not X0 as a looper pointer", !bDone);
await threads.invoke(wakerB, "call_guest", ADDR.WAKE,
  looperB.tls + 0x200n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("caller's looper poll wakes on explicit ALooper_wake", await bPoll === -1n);
const aPoll = threads.invoke(looperA, "call_guest", ADDR.POLL, 0n,
  0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("registered fd wakes the looper that added it", await aPoll === 91n);
for (const t of [looperA, looperB, writerB, wakerB]) threads.releaseWorker(t);

// Pending-ready edges: a worker released before its async instance resolves
// must not re-register a recycled slot; joins must wait through instantiation.
const early = threads.createWorker();
threads.releaseWorker(early);
const pendingSpawn = threads.spawn("f_test", 0, { detached: false });
const published = threads.get(pendingSpawn.id) === pendingSpawn;
const joinedPending = await threads.joinThread(pendingSpawn);
const reusedEarly = threads.createWorker();
await reusedEarly.ready;
check("join waits for pending instantiation and release-before-ready is safe",
  published && joinedPending === 1n && early.released &&
  !!reusedEarly.engine && threads.getByEngine(reusedEarly.engine) === reusedEarly,
  `published=${published} joined=${joinedPending}`);
threads.releaseWorker(reusedEarly);

// Capacity: five simultaneous worker slots, sixth fails, reuse after release.
for (const t of [...threads.all()]) if (t !== threads.main && t.release) threads.releaseWorker(t);
const five = Array.from({ length: 5 }, () => threads.createWorker());
await Promise.all(five.map((t) => t.ready));
check("five simultaneous worker contexts fit in the bounded pool",
  five.every((t) => t.engine) && threads.freeSlots().stack === 0);
let capErr = null;
try { threads.createWorker(); } catch (e) { capErr = e; }
check("sixth context raises EAGAIN capacity error",
  capErr instanceof SceneThreadsCapacityError && capErr.errno === 11);
threads.releaseWorker(five[2]);
const reused = threads.createWorker();
await reused.ready;
check("released stack/TLS slots are reused", reused.engine && threads.freeSlots().stack === 0);
for (const t of five) threads.releaseWorker(t);
threads.releaseWorker(reused);

// Real generated scene-ABI module (compiler owner's artifact).  An explicitly
// supplied artifact is a required check: invalid means FAIL, never SKIP.
const explicitArtifact = Boolean(process.env.SCENE_THREADS_WASM);
const realPath = process.env.SCENE_THREADS_WASM ||
  (() => { try { readFileSync(new URL("./scene.wasm", import.meta.url)); return "scene.wasm"; } catch { return null; } })();
const readArtifact = (p) => readFileSync(p.startsWith("/") ? p : new URL(p, import.meta.url));
let artifactError = null, realModule = null;
if (realPath) {
  try {
    realModule = new WebAssembly.Module(readArtifact(realPath));
    const imports = WebAssembly.Module.imports(realModule);
    const names = WebAssembly.Module.exports(realModule).map((e) => e.name);
    if (!imports.some((i) => i.module === "env" && i.name === "memory") ||
        !imports.some((i) => i.module === "env" && i.name === "yield"))
      throw new Error("artifact lacks env.memory/env.yield scene ABI");
    if (!names.includes(SAFE_EXPORT))
      throw new Error(`artifact lacks evidenced safe export ${SAFE_EXPORT}`);
  } catch (e) { artifactError = e; realModule = null; }
}
if (!realPath && !explicitArtifact) {
  skip("real generated Wasm JSPI instance runs",
    "set SCENE_THREADS_WASM to a build_scene.py artifact with env.memory/env.yield");
} else if (artifactError) {
  const detail = `${realPath}: ${artifactError.message}`;
  if (explicitArtifact) check("explicit scene-ABI artifact is valid", false, detail);
  else skip("real generated Wasm JSPI instance runs", `invalid default artifact: ${detail}`);
} else {
  const realMemory = new WebAssembly.Memory({ initial: 6144, maximum: 6144 });
  const real = await createSceneThreads({
    module: realModule, memory: realMemory, createEngine,
    hostCall: () => 0n, stackBase: 0x14000000, stackEnd: 0x17000000,
    tlsBase: 0x13000000, tlsStride: 0x1000,
  });
  try {
    const input = 0x5eedn;
    const value = await Promise.race([
      // X2 = 0: evidenced path that skips callbacks and returns input X0.
      real.callMain(SAFE_EXPORT, input, 0n, 0n, 0n, 0n, 0n, 0n, 0n),
      sleep(500).then(() => { throw new Error("generated call timed out"); }),
    ]);
    check("real generated Wasm JSPI ABI call via f_31d0a8 returns X0",
      value === input && real.main.exports.tls_base.value === real.main.tls &&
      real.main.raw[SAFE_EXPORT].length === 8,
      `${SAFE_EXPORT} -> ${value}, arity=${real.main.raw[SAFE_EXPORT].length}`);
    if (typeof real.main.raw.get_fp_high_bits === "function" &&
        typeof real.main.raw.set_fp_high_bits === "function") {
      const rx = real.main.raw;
      const low = (i) => 0x0123456789abc000n + BigInt(i);
      const high = (i) => 0x00fedcba98765000n + BigInt(i);
      // Focused regression: setting the high half must not clear a nonzero low.
      rx.set_fp_bits(6, low(6), 64);
      rx.set_fp_high_bits(6, high(6));
      const lowPreserved = rx.get_fp_bits(6) === low(6) &&
        rx.get_fp_high_bits(6) === high(6);
      check("set_fp_high_bits preserves a nonzero low lane (real artifact)",
        lowPreserved, `lo=${rx.get_fp_bits(6)} hi=${rx.get_fp_high_bits(6)}`);

      // Full nonzero round trip across both halves of every SIMD lane.
      for (let i = 0; i < 32; i++) {
        rx.set_fp_bits(i, low(i), 64);
        rx.set_fp_high_bits(i, high(i));
      }
      const beforeLo = Array.from({ length: 32 }, (_, i) => rx.get_fp_bits(i));
      const beforeHi = Array.from({ length: 32 }, (_, i) => rx.get_fp_high_bits(i));
      const beforeG0 = rx.g0.value;
      const fullSnap = real.snapshotRegisters(real.main);
      for (let i = 0; i < 32; i++) {
        rx.set_fp_bits(i, low(i) + 0x1000n, 64);
        rx.set_fp_high_bits(i, high(i) + 0x1000n);
      }
      rx.g0.value = -77n;
      real.restoreRegisters(fullSnap);
      const afterLo = Array.from({ length: 32 }, (_, i) => rx.get_fp_bits(i));
      const afterHi = Array.from({ length: 32 }, (_, i) => rx.get_fp_high_bits(i));
      check("full nonzero register snapshot/restore across both halves",
        lowPreserved &&
        beforeLo.every((v) => v !== 0n) && beforeHi.every((v) => v !== 0n) &&
        afterLo.every((v, i) => v === beforeLo[i]) &&
        afterHi.every((v, i) => v === beforeHi[i]) && rx.g0.value === beforeG0,
        `lane6 lo=${afterLo[6]} hi=${afterHi[6]} g0=${rx.g0.value}`);
    } else {
      check("real artifact exports high/low SIMD snapshot helpers", false,
        "missing get_fp_high_bits/set_fp_high_bits");
    }
  } catch (e) { check("real generated Wasm JSPI ABI call via f_31d0a8 returns X0", false, e.message); }
  real.dispose();
}

// Teardown: a suspended cond waiter and a persistent yield/host_call loop must
// both stop, settle as ECANCELED, and never be reported as a guest fault.
const C2 = 0x4100;
await threads.callMain("call_guest", ADDR.COND_INIT, C2, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
await threads.callMain("call_guest", ADDR.MUTEX_LOCK, M, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const stuck = threads.callMain("call_guest", ADDR.COND_WAIT, C2, M, 0n, 0n, 0n, 0n, 0n, 0n);
const spin = threads.createWorker();
const spinCall = threads.invoke(spin, "f_spin");
await sleep(10);
check("persistent guest loop yields before teardown", spinTicks > 0, `ticks=${spinTicks}`);
const ticksAtDispose = spinTicks;
threads.dispose();
let stuckErr, spinErr;
try { await stuck; } catch (e) { stuckErr = e; }
try { await spinCall; } catch (e) { spinErr = e; }
check("dispose cancels waits and in-flight calls as ECANCELED, not a game fault",
  threads.disposed && threads.main.status === "disposed" &&
  stuckErr instanceof SceneThreadsDisposedError && spinErr instanceof SceneThreadsDisposedError &&
  !errors.some((e) => e.name === "SceneThreadsDisposedError"),
  `stuck=${stuckErr?.code} spin=${spinErr?.code}`);
await sleep(15);
check("no yield/host_call callbacks run after dispose", spinTicks === ticksAtDispose,
  `before=${ticksAtDispose} after=${spinTicks}`);
