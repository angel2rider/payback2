/** Validate conditional-skip translation: raw 0xe4e6c..0xe4e84.
 *  cbz x19, 0xe4e74 ; str x20,[x19] ; ldp x20,x19,[sp,#0x10]
 *  ldp x29,x30,[sp],#0x20 ; ret
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };

const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "branch.wasm")), IMP);
const mem = new Uint8Array(instance.exports.memory.buffer);
const dv = new DataView(mem.buffer);
const SP = 0x14000000, X19 = 0x16000000;
dv.setBigUint64(SP + 0x10, 0xaaaaaaaaaaaaaaaan,true);
dv.setBigUint64(SP + 0x18, 0xbbbbbbbbbbbbbbbbn,true);
instance.exports.g31.value = BigInt(SP);

function run(x19) {
  dv.setBigUint64(SP + 0x10, 0xaaaaaaaaaaaaaaaan,true);
  dv.setBigUint64(SP + 0x18, 0xbbbbbbbbbbbbbbbbn,true);
  dv.setBigUint64(X19, 0n, true);
  instance.exports.g20.value = 0x12345678n;
  instance.exports.g19.value = BigInt(x19);
  instance.exports.g31.value = BigInt(SP);
  instance.exports.run(0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
  return {
    stored: dv.getUint32(X19, true),
    x20: BigInt.asUintN(64, instance.exports.g20.value),
    x19: BigInt.asUintN(64, instance.exports.g19.value),
    sp: instance.exports.g31.value,
  };
}

const skipped = run(0);   // cbz taken: str skipped, x20/x19 reloaded from stack
const executed = run(X19); // cbz not taken: str executes, then x20/x19 reloaded
const checks = [
  ["cbz taken -> no store", skipped.stored === 0],
  ["cbz taken -> X20 from stack", skipped.x20 === 0xaaaaaaaaaaaaaaaan],
  ["cbz taken -> X19 from stack", skipped.x19 === 0xbbbbbbbbbbbbbbbbn],
  ["cbz not taken -> store happened", executed.stored === 0x12345678],
  ["cbz not taken -> X20 from stack", executed.x20 === 0xaaaaaaaaaaaaaaaan],
  ["SP advanced by 0x20", skipped.sp === BigInt(SP + 0x20)],
];
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
}
