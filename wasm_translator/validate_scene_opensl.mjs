/** Focused verification of scene_opensl.mjs with fake memory + fake engine.
 *
 * No ELF, no WASM, no browser: this builds a tiny Unicorn-like engine over an
 * ArrayBuffer, installs the silent object model, and drives the exact guest
 * call sequence recovered from img+0xeb544..0xeb774 (vtable offsets included).
 * It checks pointer storage, interface identity, lifecycle, queue state and
 * that unknown interfaces / callbacks never get fabricated successes.
 */
import {
  installSceneOpenSL, SL_RESULT, SL_OBJECT_STATE, SL_PLAYSTATE,
  SL_TIME_UNKNOWN, SL_KIND, SL_VTBL, SL_IID_GOT,
} from "./scene_opensl.mjs";

const U = (v) => BigInt.asUintN(64, BigInt(v || 0));
const H = (v) => "0x" + U(v).toString(16);

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++; else { fail++; process.exitCode = 1; }
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};

// ---- fake guest engine ----------------------------------------------------
const SIZE = 0x00800000;
const buffer = new ArrayBuffer(SIZE);
const u8 = new Uint8Array(buffer);
const dv = new DataView(buffer);
const regs = Array.from({ length: 32 }, () => 0n);
const e = {
  buffer, u8, dv,
  mem_read(addr, n) {
    addr = Number(addr); n = Number(n);
    if (!Number.isSafeInteger(addr) || addr < 0 || addr + n > SIZE) return new Uint8Array(0);
    return u8.slice(addr, addr + n);
  },
  mem_write(addr, bytes) {
    addr = Number(addr);
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (addr >= 0 && addr + b.length <= SIZE) u8.set(b, addr);
  },
  reg_read_i64(r) { return regs[r] ?? 0n; },
  reg_write_i64(r, v) { regs[r] = BigInt.asIntN(64, BigInt(v)); },
  get64(addr) { return Number(dv.getBigUint64(Number(addr), true)); }, // guest ptrs are small
  get32(addr) { return dv.getUint32(Number(addr), true); },
  put32(addr, v) { dv.setUint32(Number(addr), v >>> 0, true); },
  put64(addr, v) { dv.setBigUint64(Number(addr), U(v), true); },
};

// Mirrors scene_runtime.mjs putData(): UUID bytes <- pointer variable <- GOT.
let bump = 0x00100000;
const alloc = (n) => {
  const p = bump;
  bump = (p + Math.max(16, (n + 15) & ~15)) & ~15;
  return p;
};
const freed = [];
const free = (addr) => freed.push(Number(addr));
const uuid = (a, b, c, d) => {
  const p = alloc(16);
  [a, b, c, d].forEach((v, i) => dv.setUint32(p + i * 4, v >>> 0, true));
  return p;
};
const uuidEngine = uuid(0x454e4731, 0x00010001, 0x9e3779b9, 0x00000001);
const uuidBq = uuid(0x42465131, 0x00010001, 0x9e3779b9, 0x00000003);
const uuidPlay = uuid(0x504c4159, 0x00010001, 0x9e3779b9, 0x00000002);
const iidVar = (uuidPtr) => {
  const p = alloc(8);
  e.put64(p, uuidPtr);
  return p;
};
const varEngine = iidVar(uuidEngine);
const varBq = iidVar(uuidBq);
const varPlay = iidVar(uuidPlay);
e.put64(SL_IID_GOT.SL_IID_ENGINE, varEngine);
e.put64(SL_IID_GOT.SL_IID_ANDROIDSIMPLEBUFFERQUEUE, varBq);
e.put64(SL_IID_GOT.SL_IID_PLAY, varPlay);

// Host registration + bindTarget namespace (owned by the caller, not the shim).
const registered = new Map();
const bound = new Map();
const byAddress = new Map();
let nextTarget = 0x70000000;
const register = (name, fn) => { registered.set(name, fn); return true; };
const bindTarget = (name, fn) => {
  const addr = nextTarget;
  nextTarget += 8;
  bound.set(name, addr);
  byAddress.set(addr, { name, fn });
  return BigInt(addr);
};
const SL_PLT = 0x378910;
const pltNames = new Map([[SL_PLT, "slCreateEngine"]]);
let callbackAttempts = 0;
function hostCall(addr, ...args) {
  const a = Number(U(addr));
  if (a === 0xeb500) callbackAttempts++; // the engine's silent feeder callback
  for (let i = 0; i < 8; i++) regs[i] = U(args[i] ?? 0);
  const rec = byAddress.get(a);
  const name = rec?.name || pltNames.get(a);
  const fn = rec?.fn || registered.get(name);
  if (!fn) throw new Error(`unbound host target ${H(a)} (${name || "?"})`);
  const result = U(fn(e));
  regs[0] = BigInt.asIntN(64, result);
  return result;
}
/** read obj/cell vtbl -> slot -> host_call, exactly what `blr x8` does. */
const call = (self, offset, ...args) => {
  const target = e.get64(e.get64(self) + offset);
  return hostCall(target, self, ...args);
};
const methodName = (tbl, offset) => byAddress.get(e.get64(tbl + offset))?.name;

// ---- install --------------------------------------------------------------
const events = [];
const sl = installSceneOpenSL({
  engine: e, alloc, free, register, bindTarget, onEvent: (v) => events.push(v),
  interfaceIds: {
    SL_IID_ENGINE: uuidEngine,
    SL_IID_PLAY: uuidPlay,
    SL_IID_ANDROIDSIMPLEBUFFERQUEUE: uuidBq,
  },
});

check("install returns object model with all four vtables",
  sl.installed && [sl.vtables.object, sl.vtables.engine, sl.vtables.play, sl.vtables.bq]
    .every((v) => v > 0));
check("IID pointer identities include GOT pointer-variable aliases",
  sl.interfaceIds.SL_IID_ENGINE.uuid === U(uuidEngine) &&
  sl.interfaceIds.SL_IID_ENGINE.varAddr === U(varEngine) &&
  sl.interfaceIds.SL_IID_PLAY.varAddr === U(varPlay) &&
  sl.interfaceIds.SL_IID_ANDROIDSIMPLEBUFFERQUEUE.varAddr === U(varBq));
check("41 native vtable methods bound to unique guest addresses",
  sl.targets.size === 41 && bound.size === 41 &&
  new Set(sl.byAddress.keys()).size === 41 &&
  [...sl.byAddress.keys()].every((a) => a >= 0x70000000),
  `${sl.targets.size} methods`);
check("slCreateEngine registered by PLT name", registered.has("slCreateEngine"));

// ---- native offsets are preserved -----------------------------------------
check("SLObjectItf slot offsets (0x18 GetInterface, 0x30 Destroy)",
  methodName(sl.vtables.object, SL_VTBL.Object.GetInterface) === "SLObjectItf.GetInterface" &&
  methodName(sl.vtables.object, SL_VTBL.Object.Destroy) === "SLObjectItf.Destroy");
check("SLEngineItf slot offsets (0x10 player, 0x38 mix)",
  methodName(sl.vtables.engine, SL_VTBL.Engine.CreateAudioPlayer) === "SLEngineItf.CreateAudioPlayer" &&
  methodName(sl.vtables.engine, SL_VTBL.Engine.CreateOutputMix) === "SLEngineItf.CreateOutputMix" &&
  methodName(sl.vtables.engine, SL_VTBL.Engine.QuerySupportedInterfaces) === "SLEngineItf.QuerySupportedInterfaces");
check("SLPlayItf slot offsets (0x00 state, 0x20 callback, 0x58 period)",
  methodName(sl.vtables.play, 0x00) === "SLPlayItf.SetPlayState" &&
  methodName(sl.vtables.play, 0x20) === "SLPlayItf.RegisterCallback" &&
  methodName(sl.vtables.play, 0x58) === "SLPlayItf.GetPositionUpdatePeriod");
check("SLAndroidSimpleBufferQueueItf slot offsets (0x00 enqueue, 0x18 callback)",
  methodName(sl.vtables.bq, 0x00) === "SLAndroidSimpleBufferQueueItf.Enqueue" &&
  methodName(sl.vtables.bq, 0x18) === "SLAndroidSimpleBufferQueueItf.RegisterCallback");

// ---- engine object + pointer storage --------------------------------------
check("engine object stores vtbl pointer at +0, REALIZED state at +8, kind at +0xc",
  e.get64(sl.engine) === sl.vtables.object &&
  e.get32(sl.engine + 8) === SL_OBJECT_STATE.REALIZED &&
  e.get32(sl.engine + 0xc) === SL_KIND.ENGINE);
check("engine interface cell stores engine vtbl pointer", e.get64(sl.engineCell) === sl.vtables.engine);

const out = 0x00400000;
check("slCreateEngine writes engine object ptr and returns SUCCESS",
  hostCall(SL_PLT, out, 0, 0, 0, 0, 0) === BigInt(SL_RESULT.SUCCESS) &&
  e.get64(out) === sl.engine);
check("Realize(engine, async=0) succeeds",
  call(sl.engine, SL_VTBL.Object.Realize, 0) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(sl.engine + 8) === SL_OBJECT_STATE.REALIZED);

// ---- interface identity: exact pointers only ------------------------------
check("GetInterface(engine, ENGINE uuid) returns engine interface cell",
  call(sl.engine, SL_VTBL.Object.GetInterface, uuidEngine, out) === BigInt(SL_RESULT.SUCCESS) &&
  e.get64(out) === sl.engineCell);
check("GetInterface(engine, ENGINE pointer-variable address) also matches (native iid_is)",
  call(sl.engine, SL_VTBL.Object.GetInterface, varEngine, out) === BigInt(SL_RESULT.SUCCESS) &&
  e.get64(out) === sl.engineCell);
check("GetInterface(engine, PLAY uuid) is rejected, out NULL",
  call(sl.engine, SL_VTBL.Object.GetInterface, uuidPlay, out) === BigInt(SL_RESULT.FEATURE_UNSUPPORTED) &&
  e.get64(out) === 0);
check("GetInterface(engine, unknown pointer) is rejected, out NULL",
  call(sl.engine, SL_VTBL.Object.GetInterface, 0xdeadbeef, out) === BigInt(SL_RESULT.FEATURE_UNSUPPORTED) &&
  e.get64(out) === 0);
check("GetInterface(engine, ENGINE, NULL out) -> PARAMETER_INVALID",
  call(sl.engine, SL_VTBL.Object.GetInterface, uuidEngine, 0) === BigInt(SL_RESULT.PARAMETER_INVALID));

// ---- mix + player lifecycle ------------------------------------------------
const pMix = 0x00401000;
check("CreateOutputMix(NULL out) -> PARAMETER_INVALID",
  call(sl.engineCell, SL_VTBL.Engine.CreateOutputMix, 0, 0, 0, 0) === BigInt(SL_RESULT.PARAMETER_INVALID));
check("CreateOutputMix -> UNREALIZED mix with object vtbl",
  call(sl.engineCell, SL_VTBL.Engine.CreateOutputMix, pMix, 0, 0, 0) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(e.get64(pMix) + 8) === SL_OBJECT_STATE.UNREALIZED &&
  e.get64(e.get64(pMix)) === sl.vtables.object &&
  e.get32(e.get64(pMix) + 0xc) === SL_KIND.MIX);
const mix = e.get64(pMix);
check("Realize(mix) -> REALIZED",
  call(mix, SL_VTBL.Object.Realize, 0) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(mix + 8) === SL_OBJECT_STATE.REALIZED);

const pPlayer = 0x00402000;
check("CreateAudioPlayer -> player with play/bq interface cells",
  call(sl.engineCell, SL_VTBL.Engine.CreateAudioPlayer, pPlayer, 0, 0, 5, 0, 0) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(e.get64(pPlayer) + 0xc) === SL_KIND.PLAYER);
const player = e.get64(pPlayer);
const playCell = e.get64(player + 0x10);
const bqCell = e.get64(player + 0x18);
check("player cells store play/bq vtbl pointers in guest memory",
  e.get64(playCell) === sl.vtables.play && e.get64(bqCell) === sl.vtables.bq);
check("player starts STOPPED with empty queue",
  e.get32(player + 0x20) === SL_PLAYSTATE.STOPPED &&
  e.get32(player + 0x24) === 0 && e.get32(player + 0x28) === 0);
check("Realize(player) -> REALIZED",
  call(player, SL_VTBL.Object.Realize, 0) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(player + 8) === SL_OBJECT_STATE.REALIZED);
check("GetInterface(player, PLAY) -> play cell",
  call(player, SL_VTBL.Object.GetInterface, uuidPlay, out) === BigInt(SL_RESULT.SUCCESS) &&
  e.get64(out) === playCell);
check("GetInterface(player, BQ) -> bq cell",
  call(player, SL_VTBL.Object.GetInterface, uuidBq, out) === BigInt(SL_RESULT.SUCCESS) &&
  e.get64(out) === bqCell);
check("GetInterface(player, ENGINE) rejected (no fake success)",
  call(player, SL_VTBL.Object.GetInterface, uuidEngine, out) === BigInt(SL_RESULT.FEATURE_UNSUPPORTED) &&
  e.get64(out) === 0);

// ---- silent queue + play state --------------------------------------------
check("BQ RegisterCallback stores cb/ctx at player +0x40/+0x48",
  call(bqCell, SL_VTBL.BufferQueue.RegisterCallback, 0xeb500, 0) === BigInt(SL_RESULT.SUCCESS) &&
  e.get64(player + 0x40) === 0xeb500);
check("Enqueue(4096 bytes) twice increments count only",
  call(bqCell, SL_VTBL.BufferQueue.Enqueue, 0x6000, 4096) === BigInt(SL_RESULT.SUCCESS) &&
  call(bqCell, SL_VTBL.BufferQueue.Enqueue, 0x6000, 4096) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(player + 0x24) === 2);
const st = 0x00403000;
check("BQ GetState writes [count,index]",
  call(bqCell, SL_VTBL.BufferQueue.GetState, st) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(st) === 2 && e.get32(st + 4) === 0);
check("BQ Clear resets count",
  call(bqCell, SL_VTBL.BufferQueue.Clear) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(player + 0x24) === 0 &&
  call(bqCell, SL_VTBL.BufferQueue.GetState, st) === BigInt(SL_RESULT.SUCCESS) && e.get32(st) === 0);
check("silent model never invokes the registered feeder callback",
  callbackAttempts === 0 && sl.stats.callbacksFired === 0 && sl.stats.callbacksRegistered === 1);
check("SetPlayState(PLAYING) / GetPlayState",
  call(playCell, SL_VTBL.Play.SetPlayState, SL_PLAYSTATE.PLAYING) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(player + 0x20) === SL_PLAYSTATE.PLAYING &&
  call(playCell, SL_VTBL.Play.GetPlayState, st) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(st) === SL_PLAYSTATE.PLAYING);
check("Play GetDuration=SL_TIME_UNKNOWN, GetPosition=0, GetPositionUpdatePeriod=1000",
  call(playCell, SL_VTBL.Play.GetDuration, st) === BigInt(SL_RESULT.SUCCESS) && e.get32(st) === SL_TIME_UNKNOWN &&
  call(playCell, SL_VTBL.Play.GetPosition, st) === BigInt(SL_RESULT.SUCCESS) && e.get32(st) === 0 &&
  call(playCell, SL_VTBL.Play.GetPositionUpdatePeriod, st) === BigInt(SL_RESULT.SUCCESS) && e.get32(st) === 1000);
check("Play RegisterCallback stores cb/ctx at player +0x30/+0x38",
  call(playCell, SL_VTBL.Play.RegisterCallback, 0xeb500, 0x11) === BigInt(SL_RESULT.SUCCESS) &&
  e.get64(player + 0x30) === 0xeb500 && e.get64(player + 0x38) === 0x11);

// ---- remaining object slots + engine queries ------------------------------
check("Object GetState/GetPriority/Resume/SetPriority return native defaults",
  call(player, SL_VTBL.Object.GetState, st) === BigInt(SL_RESULT.SUCCESS) && e.get32(st) === SL_OBJECT_STATE.REALIZED &&
  call(player, SL_VTBL.Object.GetPriority, st, st + 4) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(st) === 0 && e.get32(st + 4) === 0 &&
  call(player, SL_VTBL.Object.Resume, 0) === BigInt(SL_RESULT.SUCCESS) &&
  call(player, SL_VTBL.Object.SetPriority, 5, 0) === BigInt(SL_RESULT.SUCCESS) &&
  call(player, SL_VTBL.Object.RegisterCallback, 0, 0) === BigInt(SL_RESULT.SUCCESS) &&
  call(player, SL_VTBL.Object.AbortAsyncOperation) === BigInt(SL_RESULT.SUCCESS) &&
  call(player, SL_VTBL.Object.SetLossOfControlInterfaces, 0, 0, 0) === BigInt(SL_RESULT.SUCCESS));
check("Engine QueryNumSupportedInterfaces=3 and QuerySupportedInterfaces returns the 3 UUIDs",
  call(sl.engineCell, SL_VTBL.Engine.QueryNumSupportedInterfaces, st) === BigInt(SL_RESULT.SUCCESS) && e.get32(st) === 3 &&
  call(sl.engineCell, SL_VTBL.Engine.QuerySupportedInterfaces, 0, out) === BigInt(SL_RESULT.SUCCESS) && e.get64(out) === uuidEngine &&
  call(sl.engineCell, SL_VTBL.Engine.QuerySupportedInterfaces, 1, out) === BigInt(SL_RESULT.SUCCESS) && e.get64(out) === uuidPlay &&
  call(sl.engineCell, SL_VTBL.Engine.QuerySupportedInterfaces, 2, out) === BigInt(SL_RESULT.SUCCESS) && e.get64(out) === uuidBq &&
  call(sl.engineCell, SL_VTBL.Engine.QuerySupportedInterfaces, 3, out) === BigInt(SL_RESULT.PARAMETER_INVALID));
check("unsupported engine factory returns FEATURE_UNSUPPORTED with NULL out",
  call(sl.engineCell, SL_VTBL.Engine.CreateLEDDevice, out) === BigInt(SL_RESULT.FEATURE_UNSUPPORTED) && e.get64(out) === 0);
check("Destroy(player) sets state 0 (native leak semantics)",
  call(player, SL_VTBL.Object.Destroy) === BigInt(SL_RESULT.SUCCESS) &&
  e.get32(player + 8) === 0 && sl.stats.destroy === 1);
check("stats track the driven sequence",
  sl.stats.createEngine === 1 && sl.stats.createMix === 1 && sl.stats.createPlayer === 1 &&
  sl.stats.enqueues === 2 && sl.stats.clears === 1 && sl.stats.playStateWrites === 1 &&
  sl.stats.interfacesGranted === 4 && sl.stats.interfacesRejected === 3 && sl.stats.unsupported === 1,
  JSON.stringify(sl.stats));

// ---- install-time failures are loud ---------------------------------------
let missingThrew = false;
try {
  installSceneOpenSL({
    engine: e, alloc, register, bindTarget,
    interfaceIds: { SL_IID_ENGINE: uuidEngine, SL_IID_PLAY: uuidPlay },
  });
} catch { missingThrew = true; }
check("missing SL_IID_* throws instead of assuming an interface", missingThrew);

let duplicateThrew = false;
try {
  installSceneOpenSL({
    engine: e, alloc, register, bindTarget: () => 0x70000000, // same guest address
    interfaceIds: {
      SL_IID_ENGINE: uuidEngine, SL_IID_PLAY: uuidPlay,
      SL_IID_ANDROIDSIMPLEBUFFERQUEUE: uuidBq,
    },
  });
} catch { duplicateThrew = true; }
check("bindTarget address collisions are rejected", duplicateThrew);

check("dispose() releases guest allocations through free()",
  sl.dispose() === true && freed.length > 0, `${freed.length} freed`);

console.log(`\n${pass} PASS, ${fail} FAIL — scene_opensl.mjs`);
