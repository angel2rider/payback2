/** End-to-end check: translated `bl #plt` -> host_call -> REAL web bridge shim.
 *
 * Builds a two-instruction AArch64 test blob (bl glClearColor@plt, bl powf@plt),
 * translates it with the project's translate.py, resolves the PLT targets from
 * symbol_map.json, instantiates the WASM with the full adapter, installs the
 * actual gles_bridge.js / math_bridge.js handlers, and checks that:
 *   - glClearColor reached the GLES bridge and called the injected mock GL;
 *   - powf reached the math bridge and wrote S0 = 2 ** 10 = 1024.
 *
 * No browser is launched. Run: node validate_bridges.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHostAdapter } from "./host_adapter.mjs";
import { installBridges, installInputBridge } from "./shim_registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? "  (" + detail + ")" : ""}`);
};

if (!fs.existsSync(path.join(HERE, "symbol_map.json"))) {
  const gen = spawnSync("python3", ["make_symbol_map.py"], { cwd: HERE, encoding: "utf8" });
  if (gen.status !== 0) throw new Error(gen.stderr || "make_symbol_map.py failed");
}
const symbols = JSON.parse(fs.readFileSync(path.join(HERE, "symbol_map.json"), "utf8"));
const GLES_ADDR = 0x378880; // glClearColor@plt from the ELF PLT/GOT map
const MATH_ADDR = 0x379610; // powf@plt
check("PLT map resolves glClearColor", symbols["0x" + GLES_ADDR.toString(16)] === "glClearColor",
  `0x${GLES_ADDR.toString(16)} -> ${symbols["0x" + GLES_ADDR.toString(16)]}`);
check("PLT map resolves powf", symbols["0x" + MATH_ADDR.toString(16)] === "powf",
  `0x${MATH_ADDR.toString(16)} -> ${symbols["0x" + MATH_ADDR.toString(16)]}`);

// AArch64 `bl` = 0x94000000 | (signed imm26 = (target - pc) / 4).
const bl = (target, pc) => {
  const word = (0x94000000 | (((target - pc) >>> 2) & 0x03FFFFFF)) >>> 0;
  return Buffer.from([word & 255, (word >>> 8) & 255, (word >>> 16) & 255, (word >>> 24) & 255]);
};
const bin = path.join(HERE, "bridge_call.bin");
fs.writeFileSync(bin, Buffer.concat([bl(GLES_ADDR, 0), bl(MATH_ADDR, 4)]));
const tr = spawnSync("python3", ["translate.py", "--file", bin, "--address", "0",
  "--count", "2", "--out", "bridge_call.wasm"], { cwd: HERE, encoding: "utf8" });
if (tr.status !== 0) throw new Error(tr.stderr || "translate.py failed");
console.log(tr.stdout.trim());

const mockGl = {
  calls: [],
  clearColor(...args) { this.calls.push(["clearColor", args]); },
  getParameter() { return null; },
  getError() { return 0; },
};
const reached = [];
let instance, adapter;
const wrapped = (addr, ...regs) => {
  reached.push(adapter.lookup(addr));
  return adapter(addr, ...regs);
};
({ instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "bridge_call.wasm")),
  { env: { host_call: wrapped } }));
adapter = createHostAdapter(instance, symbols, {
  onError(name, err) { console.error(`[bridge ${name}]`, err.message); },
});

// Install the real classic-script bridges through the adapter's register().
const installed = installBridges({
  register: adapter.register,
  engine: adapter.engine,
  uc: adapter.uc,
  gl: mockGl,
});
check("real GLES bridge registered glClearColor",
  typeof adapter.handlers.glClearColor === "function");
check("real math bridge registered powf", typeof adapter.handlers.powf === "function");
check("installer reported both shim families",
  installed.installedShims.includes("glClearColor") &&
  installed.installedShims.includes("powf"),
  `${installed.installedShims.length} shims installed`);

// Also wire the input bridge (separate installer, no GL needed).
const inputBridge = installInputBridge({ register: adapter.register, engine: adapter.engine });
check("real input bridge registered swap-input shim",
  typeof adapter.handlers.android_app_swap_input_buffers === "function" &&
  inputBridge.installedShims.length === 3);

// S0..S3 are the AAPCS64 float args for glClearColor; S0/S1 are powf's args.
for (const [i, value] of [[0, 2], [1, 10], [2, 0.5], [3, 1]]) {
  instance.exports["s" + i].value = value;
}
instance.exports.run(0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);

const color = mockGl.calls.find(c => c[0] === "clearColor");
check("glClearColor reached the GLES bridge handler", !!color,
  color ? color[1].join(", ") : "no clearColor call");
check("GLES bridge arguments decoded from S0..S3",
  !!color && color[1].length === 4 && color[1].every((v, i) => v === [2, 10, 0.5, 1][i]));
const power = instance.exports.s0.value;
check("powf reached the math bridge handler", Math.abs(power - 1024) < 0.001,
  `S0 = ${power}`);
check("both PLT names dispatched through host_call", reached.includes("glClearColor") && reached.includes("powf"),
  reached.join(" -> "));

// Exercise the input bridge through host_call as well (not just registration).
const INPUT_SWAP = 0x378850; // android_app_swap_input_buffers@plt
const INPUT_CLEAR_KEYS = symbols["0x" + INPUT_SWAP.toString(16)] &&
  Object.keys(symbols).find(k => k.startsWith("0x") &&
    symbols[k] === "android_app_clear_key_events" && Number(k) > INPUT_SWAP);
inputBridge.input.enqueueKey({ isDown: true, androidKeyCode: 66 });
check("input bridge has a pending key", inputBridge.input.hasPending());
const slot = Number(adapter(INPUT_SWAP, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n));
check("swap-input shim returned an input buffer", slot > 0, `slot = 0x${slot.toString(16)}`);
check("input bridge consumed the pending key", !inputBridge.input.hasPending());
if (INPUT_CLEAR_KEYS) {
  const cleared = Number(adapter(Number(INPUT_CLEAR_KEYS), BigInt(slot), 0n, 0n, 0n, 0n, 0n, 0n, 0n));
  check("clear-key-events shim reached the input bridge", cleared === 1, `X0 = ${cleared}`);
}

const failed = checks.filter(c => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) process.exitCode = 1;
