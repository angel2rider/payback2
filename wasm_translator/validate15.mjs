/** Validate blr (indirect call) -> host_call with register target. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "indirect.wasm")), IMP);
const r = Number(instance.exports.run(10n, 0n, 0n, 0n, 0n, 0n, 0n, 0n));
const ok = r === 266; // host sees X0=10, X1=0x100(target) -> 10+256
console.log(`${ok ? "PASS" : "FAIL"} blr calls host_call with target 0x100 (got ${r})`);
if (!ok) process.exitCode = 1;
