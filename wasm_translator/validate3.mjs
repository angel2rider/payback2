/** Validate cmp/csel translation: raw 0x128588..0x1285a0.
 *  adrp x8, 0x13f9000; ldrb w8,[x8,#0x744]; cmp w8,#0
 *  mov w8,#2; csel w0,w8,wzr,ne; ret
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };

async function run(byte) {
  const { instance } = await WebAssembly.instantiate(
    fs.readFileSync(path.join(HERE, "csel.wasm")), IMP);
  const mem = new Uint8Array(instance.exports.memory.buffer);
  mem[0x13f9744] = byte;
  instance.exports.run(0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
  return { x0: instance.exports.g0.value, x8: instance.exports.g8.value };
}

const zero = await run(0);
const nonzero = await run(7);
const checks = [
  ["byte=0 -> X0=0", zero.x0 === 0n],
  ["byte=0 -> X8=2", zero.x8 === 2n],
  ["byte!=0 -> X0=2", nonzero.x0 === 2n],
  ["byte!=0 -> X8=2", nonzero.x8 === 2n],
];
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
}
