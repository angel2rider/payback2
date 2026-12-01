/** Validate sxtw / ubfx aliases. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "aliasfunc.wasm")), IMP);
instance.exports.run(0n, 0xffffffffn, 0n, 0x12345678n, 0n, 0n, 0n, 0n);
const checks = [
  ["sxtw x0 == -1", BigInt.asIntN(64, instance.exports.g0.value) === -1n],
  ["ubfx x2 == 0x12345678", instance.exports.g2.value === 0x12345678n],
];
for (const [n, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${n}`);
  if (!ok) process.exitCode = 1;
}
