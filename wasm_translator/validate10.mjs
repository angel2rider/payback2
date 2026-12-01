/** Validate mul / udiv translation. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "mathfunc.wasm")), IMP);
instance.exports.run(0n, 6n, 3n, 0n, 0n, 0n, 0n, 0n);
const g0 = instance.exports.g0.value;
const checks = [["mul then udiv -> X0 == 2", g0 === 2n]];
for (const [n, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${n}`);
  if (!ok) process.exitCode = 1;
}
