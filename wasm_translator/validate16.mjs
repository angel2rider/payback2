/** A 100-instruction real engine function translates to a valid WASM module. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (a, ...r) => r[0] + r[1] } };
const mod = await WebAssembly.compile(
  fs.readFileSync(path.join(HERE, "big100.wasm")));
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "big100.wasm")), IMP);
const ok = typeof instance.exports.run === "function" &&
  WebAssembly.Module.exports(mod).some(e => e.name === "g31");
console.log(`${ok ? "PASS" : "FAIL"} 100-instruction engine function compiles`);
if (!ok) process.exitCode = 1;
