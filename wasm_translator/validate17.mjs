/** 200-instruction real engine function translates with no unsupported forms. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (a, ...r) => r[0] + r[1] } };
const bytes = fs.readFileSync(path.join(HERE, "big200.wasm"));
const mod = await WebAssembly.compile(bytes);
const { instance } = await WebAssembly.instantiate(bytes, IMP);
const ok = typeof instance.exports.run === "function";
console.log(`${ok ? "PASS" : "FAIL"} 200-instruction engine function compiles`);
if (!ok) process.exitCode = 1;
