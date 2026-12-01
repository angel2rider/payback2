/** Validate host_call dispatch through a real shim (memset). */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHostAdapter } from "./host_adapter.mjs";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const bytes = fs.readFileSync(path.join(HERE, "hostmem.wasm"));
const mod = await WebAssembly.compile(bytes);
let instance;
const host = (addr, ...regs) => createHostAdapter(instance, { "0x200": "memset" })(addr, ...regs);
instance = await WebAssembly.instantiate(mod, { env: { host_call: host } });
instance.exports.run(0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const mem = new Uint8Array(instance.exports.memory.buffer);
const dst = 0x15000000;
const filled = Array.from(mem.subarray(dst, dst + 8));
const ok = filled.every(b => b === 0x41);
console.log(`${ok ? "PASS" : "FAIL"} host_call dispatched to memset (${filled.map(b=>b.toString(16)).join(" ")})`);
if (!ok) process.exitCode = 1;
