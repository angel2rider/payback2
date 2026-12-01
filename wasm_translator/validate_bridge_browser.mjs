/** Node-side validation of the *browser-safe* bridge path.
 *
 * Instantiates a minimal translated module, loads the real GLES/math/input
 * classic scripts through browser_shim_registry.mjs (using an injected
 * file-backed `fetch` so no browser is launched), and checks that:
 *   (a) glClearColor reaches the real GLES bridge with S0..S3 floats;
 *   (b) built-in strlen/strcpy/sinf handlers work on simple inputs;
 *   (c) alias_map.json resolves all 7 oracle-hole PLT stubs and dispatches one
 *       of them through host_call.
 *
 * Run: node validate_bridge_browser.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { createHostAdapter } from "./host_adapter.mjs";
import { fetchBridgeScript, installAllBridges } from "./browser_shim_registry.mjs";
import { createBrowserHostAdapter } from "./browser_host.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..", "web");
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? "  (" + detail + ")" : ""}`);
};

const symbols = JSON.parse(fs.readFileSync(path.join(HERE, "symbol_map.json"), "utf8"));
const EXPECTED_ALIASES = {
  0x378700: "sprintf",
  0x3787c0: "pthread_mutex_lock",
  0x3787d0: "pthread_mutex_unlock",
  0x378960: "ftell",
  0x378970: "fseek",
  0x378a90: "fwrite",
  0x378ab0: "rename",
};

// A file-backed stand-in for fetch(): the browser registry itself uses only
// fetch + eval, with no Node-specific imports.
const fileFetch = async url => {
  const file = new URL(url).pathname.split("/").pop();
  const source = fs.readFileSync(path.join(WEB, file), "utf8");
  return { ok: true, status: 200, text: async () => source };
};

// Two `bl`s: an aliased oracle-hole stub, then glClearColor@plt.
const bl = (target, pc) => {
  const word = (0x94000000 | (((target - pc) >>> 2) & 0x03FFFFFF)) >>> 0;
  return Buffer.from([word & 255, (word >>> 8) & 255, (word >>> 16) & 255, (word >>> 24) & 255]);
};
const bin = path.join(HERE, "bridge_browser.bin");
fs.writeFileSync(bin, Buffer.concat([
  bl(0x378700, 0),                    // sprintf (alias map)
  bl(0x378880, 4),                    // glClearColor@plt
]));
const tr = spawnSync("python3", ["translate.py", "--file", bin, "--address", "0",
  "--count", "2", "--out", "bridge_browser.wasm"], { cwd: HERE, encoding: "utf8" });
if (tr.status !== 0) throw new Error(tr.stderr || "translate.py failed");
console.log(tr.stdout.trim());

const mockGl = {
  calls: [],
  clearColor(...args) { this.calls.push(["clearColor", args]); },
  getParameter() { return null; },
  getError() { return 0; },
};

const reached = [];
const filterState = {};
let instance, adapter;
const host = (addr, ...regs) => {
  reached.push(adapter.lookup(addr));
  return adapter(addr, ...regs);
};
({ instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "bridge_browser.wasm")),
  { env: { host_call: host } }));
adapter = createHostAdapter(instance, symbols, {
  filterState,
  onError(name, err) { console.error(`[browser bridge ${name}]`, err.message); },
});

// ---- (c) alias map --------------------------------------------------------
let aliasesOk = true;
for (const [addr, expected] of Object.entries(EXPECTED_ALIASES)) {
  const got = adapter.lookup(Number(addr));
  if (got !== expected) {
    aliasesOk = false;
    console.log(`  alias ${addr}: expected ${expected}, got ${got}`);
  }
}
check("alias map resolves all 7 oracle-hole PLT stubs", aliasesOk,
  Object.entries(EXPECTED_ALIASES).map(([a, n]) => `${a}->${n}`).join(", "));
check("symbol map still wins over alias map", adapter.lookup(0x378880) === "glClearColor");

// ---- (b) built-in trivial handlers (before the math bridge overrides sinf) --
const enc = new TextEncoder();
const dec = new TextDecoder();
const sourceAddr = 0x1000;
const dstAddr = 0x2000;
adapter.engine.mem_write(sourceAddr, enc.encode("hello world\0"));

const length = Number(adapter(0x378790, BigInt(sourceAddr), 0n, 0n, 0n, 0n, 0n, 0n, 0n));
check("built-in strlen reads a guest C string", length === 11, `strlen = ${length}`);

const copied = Number(adapter(0x3787a0, BigInt(dstAddr), BigInt(sourceAddr),
  0n, 0n, 0n, 0n, 0n, 0n));
const copiedBytes = adapter.engine.mem_read(dstAddr, 12);
check("built-in strcpy copies bytes plus NUL",
  copied === dstAddr && dec.decode(copiedBytes.subarray(0, 11)) === "hello world" && copiedBytes[11] === 0,
  `return = ${copied}, memory = ${JSON.stringify(dec.decode(copiedBytes))}`);

instance.exports.s0.value = 0.5;
const sinResult = Number(adapter(0x378bd0, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n));
const sinValue = instance.exports.s0.value;
const expectedSin = Math.fround(Math.sin(0.5));
check("built-in sinf reads/writes S0 as f32",
  sinResult === 0 && Math.abs(sinValue - expectedSin) < 1e-7,
  `sinf(0.5) = ${sinValue}, expected ≈ ${expectedSin}`);

check("event-filter setters accept a callback pointer",
  Number(adapter(0x378a10, 0x1234n, 0n, 0n, 0n, 0n, 0n, 0n, 0n)) === 0 &&
  Number(adapter(0x378a20, 0x5678n, 0n, 0n, 0n, 0n, 0n, 0n, 0n)) === 0 &&
  filterState.keyFilter === 0x1234 && filterState.motionFilter === 0x5678,
  `key=0x${filterState.keyFilter?.toString(16)}, motion=0x${filterState.motionFilter?.toString(16)}`);

// ---- (a) real bridges loaded from classic scripts via fetch + private self --
const installed = await installAllBridges({
  register: adapter.register,
  engine: adapter.engine,
  uc: adapter.uc,
  gl: mockGl,
  fetchImpl: fileFetch,
});
check("browser registry installed real GLES/math/input shims",
  ["glClearColor", "powf", "android_app_swap_input_buffers"].every(
    name => installed.installedShims.includes(name)) &&
  typeof adapter.handlers.glClearColor === "function",
  `${installed.installedShims.length} shims installed`);

let sprintfCalls = 0;
adapter.register("sprintf", () => { sprintfCalls++; return 123; });

for (const [i, value] of [[0, 0.25], [1, 0.5], [2, 0.75], [3, 1]]) {
  instance.exports["s" + i].value = value;
}
const finalX0 = instance.exports.run(0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);

const color = mockGl.calls.find(c => c[0] === "clearColor");
const expected = [0.25, 0.5, 0.75, 1].map(Math.fround);
check("glClearColor reached the real GLES bridge", !!color,
  color ? color[1].join(", ") : "no clearColor call");
check("GLES bridge decoded S0..S3 floats",
  !!color && color[1].length === 4 && color[1].every((v, i) => v === expected[i]),
  color ? color[1].map(v => v.toFixed(4)).join(", ") : "n/a");
check("alias stub dispatched by name through host_call",
  sprintfCalls === 1 && reached.includes("sprintf") && reached.includes("glClearColor"),
  reached.join(" -> "));
check("run() returned the last host_call result", Number(finalX0) === 0, `X0 = ${finalX0}`);

// Also exercise the default global fetch() path, without any browser: a tiny
// local HTTP server serves the classic scripts to the browser registry.
const server = createServer((req, res) => {
  const name = new URL(req.url, "http://localhost").pathname.slice(1);
  const file = path.join(WEB, path.basename(name));
  try {
    res.writeHead(200, { "Content-Type": "text/javascript" });
    res.end(fs.readFileSync(file));
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
try {
  const base = `http://127.0.0.1:${server.address().port}/`;
  const root = await fetchBridgeScript("gles_bridge.js", { url: base });
  check("default fetch() loads a classic script in a private self",
    typeof root.installGlesBridge === "function" && root.globalThis === undefined,
    base);
} finally {
  await new Promise(resolve => server.close(resolve));
}

// The one-call browser helper wires the same path onto a fresh instance.
let wired;
const { instance: fresh } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "bridge_browser.wasm")),
  { env: { host_call: (addr, ...regs) => wired(addr, ...regs) } });
({ adapter: wired } = await createBrowserHostAdapter(fresh, symbols, {
  gl: mockGl, fetchImpl: fileFetch,
}));
const callsBefore = mockGl.calls.length;
for (const [i, value] of [[0, 1], [1, 0], [2, 0], [3, 1]]) fresh.exports["s" + i].value = value;
wired(0x378880, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("one-call browser helper dispatches through its host_call",
  mockGl.calls.length === callsBefore + 1 &&
  mockGl.calls.at(-1)[1].every((v, i) => v === [1, 0, 0, 1][i]),
  `clearColor args = ${mockGl.calls.at(-1)?.[1].join(", ")}`);

const failed = checks.filter(c => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) process.exitCode = 1;
