/** A 40-instruction real engine function translates to a valid WASM module. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const mod = await WebAssembly.compile(
  fs.readFileSync(path.join(HERE, "big.wasm")), IMP);
const ok = WebAssembly.Module.exports(mod).length > 30;
console.log(`${ok ? "PASS" : "FAIL"} 40-instruction real function compiles`);
if (!ok) process.exitCode = 1;
