/** JNI_OnLoad via the CFG translator: the final return value must be correct. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENV = 0x02000000, VTAB = 0x02001000, SP = 0x05000000;
const calls = [];
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "boot_cfg.wasm")),
  { env: { host_call: (a, ...r) => { calls.push(a.toString(16)); return 0n; } } });
const ex = instance.exports;
const mem = new Uint8Array(ex.memory.buffer);
const dv = new DataView(ex.memory.buffer);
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
dv.setBigUint64(ENV, BigInt(VTAB), true);
dv.setBigUint64(VTAB + 0x30, 0x70000001n, true);
dv.setBigUint64(VTAB + 0xa8, 0x70000002n, true);
dv.setBigUint64(SP - 0x40, BigInt(ENV), true);
ex.g31.value = BigInt(SP);
ex.f_eceac(BigInt(ENV), 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const result = ex.g0.value;
const ok = result === 0x10006n;
console.log(`${ok ? "PASS" : "FAIL"} CFG-translated JNI_OnLoad returned 0x${result.toString(16)} (want 0x10006)`);
console.log(`     host calls: ${calls.join(", ") || "none"}`);
if (!ok) process.exitCode = 1;
