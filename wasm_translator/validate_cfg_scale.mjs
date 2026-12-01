/** A 5000-instruction real engine region compiles as one CFG WASM module. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const bytes = fs.readFileSync(path.join(HERE, "cfg5000.wasm"));
await WebAssembly.compile(bytes);
console.log(`PASS 5000-instruction CFG module compiles (${bytes.length} bytes)`);
