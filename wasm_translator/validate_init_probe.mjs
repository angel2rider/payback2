/** Probe the translated initializeNativeCode boot path with JNI/libc shims.
 * Logs which PLT symbols the boot sequence actually needs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const symbols = JSON.parse(fs.readFileSync(path.join(HERE, "symbol_map.json"), "utf8"));
const SP = 0x05000000, ENV = 0x02000000, VTAB = 0x02001000;
let heap = 0x06060000;

const calls = [];
const host = (addr, ...regs) => {
  const key = "0x" + BigInt(addr).toString(16);
  const name = symbols[key] || symbols[String(addr)] || key;
  calls.push(name);
  const a0 = Number(BigInt.asUintN(64, regs[0]));
  if (addr >= 0x70000000n && addr < 0x70000800n) {
    const off = Number(addr - 0x70000000n);
    calls.push("JNI@0x" + off.toString(16));
    // String-returning JNI methods get a valid C string; everything else gets
    // a zeroed synthetic object, never a filled byte pattern.
    return (off === 0x548 || off === 0x550 || off === 0x6d8)
      ? 0x06020000n : 0x06040000n;
  }
  if (name === "_Znwm" || name === "_Znam") {
    const p = heap;
    heap = (heap + Math.max(16, (a0 + 15) & ~15)) | 0;
    return BigInt(p);
  }
  if (name === "ALooper_forThread") return 0x02020000n;
  if (name === "GameActivity_onCreate") return 0x06050000n;
  if (name === "GameTextInput_init") return 0x06050100n;
  if (key === "0x31d8b0") return 0x06050200n;
  if (name === "__emutls_get_address") return 0x06010000n; // zero byte
  if (name === "__errno") return 0x06010008n;
  return 0n;
};

const bytes = fs.readFileSync(path.join(HERE, process.env.PB_INIT_WASM || "init.wasm"));
const { instance } = await WebAssembly.instantiate(bytes, { env: { host_call: host } });
const ex = instance.exports;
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
mem.fill(0, 0, 0x1000); // guest NULL page: reads must yield zero, not ELF magic
const dv = new DataView(ex.memory.buffer);
dv.setBigUint64(ENV, BigInt(VTAB), true);
for (let off = 0; off < 0x800; off += 8)
  dv.setBigUint64(VTAB + off, BigInt(0x70000000 + off), true);
mem.fill(0x2f, 0x06020000, 0x06020100); // "/" filler, zero-terminated by default
ex.g31.value = BigInt(SP);

try {
  ex.f_31c908(BigInt(ENV), 0x02030010n, 0x02030020n, 0x02030030n,
              0x02030040n, 0x02030050n, 0n, 0x02030060n);
  console.log(`PASS translated initializeNativeCode ran without trapping; Game = 0x${ex.g0.value.toString(16)}`);
} catch (e) {
  console.log(`FAIL translated initializeNativeCode trapped: ${e.message}`);
  console.log(e.stack.split("\n").slice(0,3).join("\n"));
  console.log("last guest PC: 0x" + new DataView(ex.memory.buffer).getBigUint64(0x06030000, true).toString(16));
  console.log("x19=0x"+ex.g19.value.toString(16),"x8=0x"+ex.g8.value.toString(16),"x0=0x"+ex.g0.value.toString(16));
  process.exitCode = 1;
}
console.log(`last calls: ${calls.slice(-12).join(", ")}`);
console.log(`unique calls (${new Set(calls).size}): ${[...new Set(calls)].slice(0, 30).join(", ")}`);
