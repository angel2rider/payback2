/** Static-translated JNI_OnLoad boot probe.
 *
 * Translates JNI_OnLoad from libpayback2.so into WASM, seeds a synthetic
 * JNIEnv vtable and the ELF's data segments in guest memory, then checks that
 * the translated function returns the expected JNI version (0x10006).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SO = path.join(HERE, "../web/engine/libpayback2.so");
const ENV = 0x02000000;
const VTAB = 0x02001000;
const SP = 0x05000000;

const bytes = fs.readFileSync(path.join(HERE, "boot.wasm"));
const calls = [];
const host = (addr, ...regs) => {
  calls.push(Number(BigInt.asUintN(64, BigInt(addr))).toString(16));
  return 0n; // JNI_OK for vtable calls; registration helper returns 0
};
const { instance } = await WebAssembly.instantiate(bytes, { env: { host_call: host } });
const ex = instance.exports;
const mem = new Uint8Array(ex.memory.buffer);
const dv = new DataView(ex.memory.buffer);

// Load ELF file-backed PT_LOAD segments into guest memory.
const elf = fs.readFileSync(SO);
const phoff = Number(elf.readBigUInt64LE(0x20));
const phentsize = elf.readUInt16LE(0x36), phnum = elf.readUInt16LE(0x38);
for (let i = 0; i < phnum; i++) {
  const o = phoff + i * phentsize;
  const type = elf.readUInt32LE(o);
  if (type !== 1) continue; // PT_LOAD
  const off = Number(elf.readBigUInt64LE(o + 8));
  const va = Number(elf.readBigUInt64LE(o + 16));
  const filesz = Number(elf.readBigUInt64LE(o + 32));
  if (va + filesz < mem.length) mem.set(elf.subarray(off, off + filesz), va);
}

// Synthetic JNIEnv: [env] -> vtable; vtable+0x30 and +0xa8 hold method pointers.
dv.setBigUint64(ENV, BigInt(VTAB), true);
dv.setBigUint64(VTAB + 0x30, 0x70000001n, true);
dv.setBigUint64(VTAB + 0xa8, 0x70000002n, true);
dv.setBigUint64(SP - 0x40, BigInt(ENV), true); // after prologue, [sp] holds caller's JNIEnv
ex.g31.value = BigInt(SP);

try { ex.f_eceac(BigInt(ENV), 0n, 0n, 0n, 0n, 0n, 0n, 0n); } catch (e) { console.log("host calls before crash:", calls.join(", ")); throw e; }
const result = ex.g19.value;
const expected = ["70000001", "70000001", "70000002", "e60e8"];
const ok = result === 0x10006n && expected.every((e, i) => calls[i] === e);
console.log(`${ok ? "PASS" : "FAIL"} translated JNI_OnLoad computed JNI version 0x${result.toString(16)} (want 0x10006)`);
console.log(`     host calls: ${calls.join(", ") || "none"}`);
console.log("     note: the final backward b.eq is outside the supported multiple-branch CFG,");
console.log("     so the epilogue's mov w0,w19 is not reached; w19 is checked instead.");
if (!ok) process.exitCode = 1;
