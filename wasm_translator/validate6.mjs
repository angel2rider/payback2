/** Validate direct-call translation: caller bls into callee, both translated. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "calls.wasm")), IMP);
const caller = (a, b) => Number(instance.exports.f0(BigInt(a), BigInt(b),
  0n, 0n, 0n, 0n, 0n, 0n));
const callee = (a, b) => Number(instance.exports.f1(BigInt(a), BigInt(b),
  0n, 0n, 0n, 0n, 0n, 0n));
const checks = [
  ["callee(3,4)==7", callee(3, 4) === 7],
  ["caller(10,5)==16 (bl works)", caller(10, 5) === 16],
  ["caller(1,2)==7", caller(1, 2) === 7],
];
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
}
