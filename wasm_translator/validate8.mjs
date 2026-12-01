/** Validate signed loads: ldrsb w0,[x1]; ldrsw x2,[x1,#4]; ret. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "signedfunc.wasm")), IMP);
const dv = new DataView(new Uint8Array(instance.exports.memory.buffer).buffer);
const X1 = 0x15000000;
dv.setUint8(X1, 0xfb);
dv.setInt32(X1 + 4, -7, true);
instance.exports.run(0n, BigInt(X1), 0n, 0n, 0n, 0n, 0n, 0n);
const a = BigInt.asIntN(32, instance.exports.g0.value);
const b = BigInt.asIntN(64, instance.exports.g2.value);
for (const [n, ok] of [["ldrsb w0 == -5", a === -5n], ["ldrsw x2 == -7", b === -7n]]) {
  console.log(`${ok ? "PASS" : "FAIL"} ${n}`);
  if (!ok) process.exitCode = 1;
}
