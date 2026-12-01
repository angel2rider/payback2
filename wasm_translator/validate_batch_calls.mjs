/** Validate that translate_batch.py lowers an internal `bl` to a WASM `call`.
 *
 * Uses the existing callfuncs.bin fixture: function 0 at 0x0 bls into
 * function 1 at 0x20.  host_call is replaced with a counter: any invocation
 * means the call was incorrectly treated as external.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let hostCalls = 0;
const IMP = { env: { host_call: (addr, ...r) => { hostCalls++; return r[0] + r[1]; } } };
const wasm = fs.readFileSync(path.join(HERE, "batch_calls.wasm"));
await WebAssembly.compile(wasm);
const { instance } = await WebAssembly.instantiate(wasm, IMP);
const ex = instance.exports;

const caller = (a, b) => Number(ex.f_0(BigInt(a), BigInt(b), 0n, 0n, 0n, 0n, 0n, 0n));
const callee = (a, b) => Number(ex.f_20(BigInt(a), BigInt(b), 0n, 0n, 0n, 0n, 0n, 0n));
const viaDispatch = (a, b) => Number(ex.dispatch(0n, BigInt(a), BigInt(b), 0n, 0n, 0n, 0n, 0n, 0n));

const checks = [
  ["callee(3,4) == 7", callee(3, 4) === 7],
  ["caller(10,5) == 16 (internal bl)", caller(10, 5) === 16],
  ["caller(1,2) == 7", caller(1, 2) === 7],
  ["dispatch(0,10,5) == 16", viaDispatch(10, 5) === 16],
  ["host_call never used for internal bl", hostCalls === 0],
];

// A `bl` to an address that is NOT included in the batch must still go
// through env.host_call with the guest address and X0..X7.
const extWasm = fs.readFileSync(path.join(HERE, "batch_hostcall.wasm"));
await WebAssembly.compile(extWasm);
const { instance: ext } = await WebAssembly.instantiate(extWasm, IMP);
const extResult = Number(ext.exports.f_0(10n, 0n, 0n, 0n, 0n, 0n, 0n, 0n));
checks.push(["external bl -> host_call(0x38, 10, 5) == 15", extResult === 15]);
checks.push(["host_call used exactly once for external bl", hostCalls === 1]);
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
}
