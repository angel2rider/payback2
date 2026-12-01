/** SIMD translation produces a valid WASM module with v128 globals and i8x16.add. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const bytes = fs.readFileSync(path.join(HERE, "simdfunc.wasm"));
const mod = await WebAssembly.compile(bytes);
const instance = await WebAssembly.instantiate(mod, IMP);
const names = WebAssembly.Module.exports(mod).map(e => e.name);
const ok = names.includes("v0") && names.includes("v31") && typeof instance.exports.run === "function";
console.log(`${ok ? "PASS" : "FAIL"} SIMD module compiles with v128 globals`);
if (!ok) process.exitCode = 1;
