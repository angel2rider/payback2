/** Validate the emitted WASM against hand-computed AArch64 semantics.
 *
 * Function translated: libpayback2.so raw 0xe4f5c..0xe4f74
 *   str  w8, [x2, #0x18]
 *   ldur w8, [x0, #0x1d]
 *   rev  w8, w8
 *   str  w8, [x2, #0x1c]
 *   mov  w8, #1
 *   mov  w0, w8
 *
 * Expected with X0=0x10050000, X2=0x12000200, byte [X0+0x1d]=0x12:
 *   [X2+0x18] = 0, [X2+0x1c] = 0x12000000, X0 = 1
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const wasm = fs.readFileSync(path.join(HERE, "demo.wasm"));
const { instance } = await WebAssembly.instantiate(wasm, IMP);
const mem = new Uint8Array(instance.exports.memory.buffer);

const X0 = 0x10050000, X2 = 0x12000200;
mem[X0 + 0x1d] = 0x12;
const regs = [X0, 0, X2, 0, 0, 0, 0, 0];
const result = instance.exports.run(...regs.map(v => BigInt(v)));

const u32 = addr => new DataView(mem.buffer).getUint32(addr, true);
const checks = [
  ["X0 == 1", Number(BigInt.asUintN(32, result)) === 1],
  ["[X2+0x18] == 0", u32(X2 + 0x18) === 0],
  ["[X2+0x1c] == 0x12000000", u32(X2 + 0x1c) === 0x12000000],
];
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
}
