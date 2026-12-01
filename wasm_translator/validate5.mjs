/** Validate backward-branch loop translation: mov w0,#3; sub w0,w0,#1; cbnz w0,loop; ret. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "loop.wasm")), IMP);
const checks = [];
for (const start of [3n, 1n]) {
  const r = instance.exports.run(start, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
  checks.push([`start=${start} -> X0=0`, r === 0n]);
}
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
}
