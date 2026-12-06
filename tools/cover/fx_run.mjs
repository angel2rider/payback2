// Fixture: prove PB_CFG_INDWATCH fires on a KNOWN indirect target.
// guest 0x1000: movz x1,#0x1040 ; br x1        guest 0x1040: ret
// Watching 0x1040 -> expect indw_total == 1 and indw_1040 == 1.
import fs from "node:fs";
const wasm = fs.readFileSync("tools/cover/.out/fx.wasm");
const mem = new WebAssembly.Memory({ initial: 6144 });
let calls = 0, yields = 0;
const env = { host_call: (addr) => { calls++; return 7n; }, yield: () => { yields++; }, memory: mem };
const { instance } = await WebAssembly.instantiate(wasm, { env });
const e = instance.exports;
const rd = (n) => { const g = e[n]; return g ? Number(g.value) : null; };
const before = { total: rd("indw_total"), hit: rd("indw_1040") };
e.call_guest(0x1000n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const after = { total: rd("indw_total"), hit: rd("indw_1040"), first: rd("indw_first"), firsthex: "0x" + rd("indw_first").toString(16), tmin: "0x" + rd("indw_tmin").toString(16), tmax: "0x" + rd("indw_tmax").toString(16) };
console.log("FX " + JSON.stringify({ before, after, hostCalls: calls, yields }));
const ok = after.hit > 0 && after.tmax === "0x1040" && after.tmin === "0x1040";
console.log(ok ? "FX_PASS" : "FX_FAIL");
