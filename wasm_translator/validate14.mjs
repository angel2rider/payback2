/** Validate imported host_call from translated bl. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "hostcall.wasm")), IMP);
const r = Number(instance.exports.run(10n, 0n, 0n, 0n, 0n, 0n, 0n, 0n));
console.log(`${r === 15 ? "PASS" : "FAIL"} host_call returns 10+5 = 15 (got ${r})`);
if (r !== 15) process.exitCode = 1;
