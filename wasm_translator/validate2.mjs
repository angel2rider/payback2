/** Validate the epilogue translation: raw 0xe65b8..0xe65d0. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "epilogue.wasm")), IMP);
const mem = new Uint8Array(instance.exports.memory.buffer);
const dv = new DataView(mem.buffer);
const SP = 0x14000000;
const vals = [0x1111111111111111n, 0x2222222222222222n, 0x3333333333333333n,
  0x4444444444444444n, 0x5555555555555555n, 0x6666666666666666n];
for (let i = 0; i < vals.length; i++) dv.setBigUint64(SP + i * 8, vals[i], true);

instance.exports.g31.value = BigInt(SP);
instance.exports.run(0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const g = i => instance.exports["g" + i].value;
const checks = [
  ["X0 == 0", g(0) === 0n],
  ["X20 == [SP+0x20]", g(20) === vals[4]],
  ["X19 == [SP+0x28]", g(19) === vals[5]],
  ["X22 == [SP+0x10]", g(22) === vals[2]],
  ["X21 == [SP+0x18]", g(21) === vals[3]],
  ["X29 == [SP]", g(29) === vals[0]],
  ["X30 == [SP+8]", g(30) === vals[1]],
  ["SP advanced by 0x30", g(31) === BigInt(SP + 0x30)],
];
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
}
