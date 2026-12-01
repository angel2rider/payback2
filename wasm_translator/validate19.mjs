/** 500-instruction real engine function translates and instantiates. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (a, ...r) => r[0] + r[1] } };
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "big500.wasm")), IMP);
const ok = typeof instance.exports.run === "function";
console.log(`${ok ? "PASS" : "FAIL"} 500-instruction engine function compiles`);
if (!ok) process.exitCode = 1;
