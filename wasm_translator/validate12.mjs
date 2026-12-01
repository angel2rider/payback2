/** Validate a real engine loop: raw 0xe4d94..0xe4da8 (array scan). */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "realloop.wasm")), IMP);
const dv = new DataView(new Uint8Array(instance.exports.memory.buffer).buffer);
const BASE = 0x15000000;
for (let i = 0; i < 8; i++) dv.setUint32(BASE + i * 4, i === 2 ? 99 : 0, true);
instance.exports.g9.value = BigInt(BASE);
instance.exports.g8.value = 0n;   // index
instance.exports.g22.value = 10n; // limit
instance.exports.run(0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const idx = Number(instance.exports.g8.value);
const found = Number(instance.exports.g10.value);
const checks = [["scan stops at index 2", idx === 2], ["found value 99", found === 99]];
for (const [n, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${n}`);
  if (!ok) process.exitCode = 1;
}
