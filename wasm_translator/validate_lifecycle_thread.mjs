/** End-to-end translated boot chain: JNI_OnLoad -> initializeNativeCode. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const symbols = JSON.parse(fs.readFileSync(path.join(HERE, "symbol_map.json"), "utf8"));
const SP = 0x05000000, ENV = 0x02000000, VTAB = 0x02001000;
let heap = 0x06060000;
const calls = [];
let ex, memdv; // set after instantiation; allows re-entrant host_call -> translated function

const host = (addr, ...regs) => {
  const key = "0x" + BigInt(addr).toString(16);
  const name = symbols[key] || key;
  if (addr === undefined || addr === null) { console.log("BAD host addr", addr, regs.length); throw new Error("bad"); }
  if (calls.length < 2000) calls.push(String(name));
  const a0 = Number(BigInt.asUintN(64, regs[0]));
  if (name === "_Znwm" || name === "_Znam") {
    const p = heap;
    heap = (heap + Math.max(16, (a0 + 15) & ~15)) | 0;
    return BigInt(p);
  }
  if (addr >= 0x70000000n && addr < 0x70000800n) {
    const off = Number(addr - 0x70000000n);
    calls.push("JNI@0x" + off.toString(16));
    if (off === 0x30) return 0n; // JNI GetJavaVM -> JNI_OK for JNI_OnLoad
    return (off === 0x548 || off === 0x550 || off === 0x6d8)
      ? 0x06020000n : 0x06040000n;
  }
  // sincosf(float x, float* s, float* c) -- real math shim behaviour.
  if (addr === 0x378bb0n) {
    const f = new DataView(new ArrayBuffer(4));
    f.setUint32(0, Number(BigInt.asUintN(32, regs[0])), true);
    const x = f.getFloat32(0, true);
    const sp = Number(regs[1]), cp = Number(regs[2]);
    if (sp >= 0 && sp + 4 <= mem.length) memdv.setFloat32(sp, Math.sin(x), true);
    if (cp >= 0 && cp + 4 <= mem.length) memdv.setFloat32(cp, Math.cos(x), true);
    return 0n;
  }
  if (name === "sincosf" || name === "sinf" || name === "cosf" || name === "powf") {
    const f = new DataView(new ArrayBuffer(4));
    f.setUint32(0, Number(BigInt.asUintN(32, regs[0])), true);
    const x = f.getFloat32(0, true);
    const y = name === "powf" ? Math.pow(x, 2) : (name === "cosf" ? Math.cos(x) : Math.sin(x));
    f.setFloat32(0, y, true);
    return BigInt(f.getUint32(0, true));
  }
  // slCreateEngine-like async init: emulate the worker setting its ready flag.
  if (addr === 0x378930n) {
    console.log("PTHREAD_CREATE fn=0x" + regs[2].toString(16) + " arg=0x" + regs[3].toString(16) + " out=0x" + regs[0].toString(16));
    const flag = Number(regs[0]) + 0x20;
    if (flag >= 0 && flag + 4 <= mem.length) memdv.setUint32(flag, 1, true);
    return 0n;
  }
  if (name === "ALooper_forThread") return 0x02020000n;
  if (addr === 0x37ac40n) {
    calls.push("GameActivity_onCreate(real)");
    return ex.f_31f290(...regs);
  }
  if (name === "GameTextInput_init") return 0x06050100n;
  if (key === "0x31d8b0") return 0x06050200n;
  if (name === "__emutls_get_address") return 0x06010000n;
  if (name === "__errno") return 0x06010008n;
  return 0n;
};

const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "lifecycle.wasm")), { env: { host_call: host } });
ex = instance.exports;
memdv = new DataView(ex.memory.buffer);
const mem = new Uint8Array(ex.memory.buffer);
const elf = fs.readFileSync(path.join(HERE, "../web/engine/libpayback2.so"));
const phoff = Number(elf.readBigUInt64LE(0x20));
const n = elf.readUInt16LE(0x38), es = elf.readUInt16LE(0x36);
for (let i = 0; i < n; i++) {
  const o = phoff + i * es;
  if (elf.readUInt32LE(o) !== 1) continue;
  const off = Number(elf.readBigUInt64LE(o + 8));
  const va = Number(elf.readBigUInt64LE(o + 16));
  const sz = Number(elf.readBigUInt64LE(o + 32));
  if (va + sz < mem.length) mem.set(elf.subarray(off, off + sz), va);
}
mem.fill(0, 0, 0x1000);
const dv = new DataView(ex.memory.buffer);
dv.setBigUint64(ENV, BigInt(VTAB), true);
for (let off = 0; off < 0x800; off += 8)
  dv.setBigUint64(VTAB + off, BigInt(0x70000000 + off), true);
mem.fill(0x2f, 0x06020000, 0x06020100);
ex.g31.value = BigInt(SP);

const check = (name, ok) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
};

const env = BigInt(ENV);
ex.f_eceac(env, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("JNI_OnLoad returned 0x10006", ex.g0.value === 0x10006n);
ex.f_31c908(env, 0x02030010n, 0x02030020n, 0x02030030n,
            0x02030040n, 0x02030050n, 0n, 0x02030060n);
check("initializeNativeCode returned a Game pointer", ex.g0.value !== 0n);
check("chain reached GameActivity_onCreate", calls.includes("GameActivity_onCreate"));
check("chain reached AAssetManager_fromJava", calls.includes("AAssetManager_fromJava"));
check("no stack-canary failure", !calls.includes("__stack_chk_fail"));
const game = ex.g0.value;
const Z = 0n;
const steps = [
  ["f_31d0a8", [env, Z, game, Z, Z, Z, Z, Z]],
  ["f_31d0c0", [env, Z, game, Z, Z, Z, Z, Z]],
  ["f_31d1dc", [env, Z, game, 1n, Z, Z, Z, Z]],
  ["f_31d1fc", [env, Z, game, 0x60200040n, Z, Z, Z, Z]],
  ["f_31d264", [env, Z, game, 0x60200040n, 1920n, 1080n, 1n, Z]],
];
for (const [fn, args] of steps) {
  let ok = true;
  try { ex[fn](...args); } catch (e) { ok = false; console.log(`  trap in ${fn}: ${e.message}`); }
  check(`lifecycle ${fn} ran`, ok);
}
check("lifecycle reached GL/asset host calls", calls.some(c => /gl|egl|AAsset/i.test(c)));
console.log(`  Game = 0x${game.toString(16)}; ${calls.length} host calls, ${new Set(calls).size} unique`);
console.log("  final calls:", [...new Set(calls)].slice(-14).join(", "));
