/** Validate scalar FP translation: scvtf / fmul / fadd. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "fpfunc.wasm")), IMP);
instance.exports.run(3n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const checks = [
  ["s0 == 3", instance.exports.s0.value === 3],
  ["s1 == 9", instance.exports.s1.value === 9],
  ["s2 == 12", instance.exports.s2.value === 12],
];
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
}
