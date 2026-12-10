/** Compiler-side structural validation of a scene ABI artifact.
 *
 * This deliberately does not run the game: the runtime owner owns boot
 * semantics.  It verifies the exact ABI the compiler promises, module validity
 * under V8, real export arities, and that dispatching a *proven absent* address
 * forwards exactly nine positional i64 values to the imported host handler.
 *
 * Default target is the full scene.wasm; set PB_SCENE_WASM (or
 * SCENE_THREADS_WASM) to validate a bounded build_scene.py artifact instead.
 */
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
  if (!ok) process.exitCode = 1;
};

const envArtifact = process.env.PB_SCENE_WASM || process.env.SCENE_THREADS_WASM || null;
const artifactPath = envArtifact
  ? (path.isAbsolute(envArtifact) ? envArtifact
    : fs.existsSync(envArtifact) ? path.resolve(envArtifact) : path.resolve(ROOT, envArtifact))
  : path.join(HERE, "scene.wasm");
const bounded = Boolean(envArtifact);
let bytes;
try { bytes = fs.readFileSync(artifactPath); }
catch (e) { check("scene artifact readable", false, `${artifactPath}: ${e.message}`); process.exit(1); }
const label = path.basename(artifactPath);
let mod;
const t0 = Date.now();
try {
  mod = await WebAssembly.compile(bytes);
  check(`${label} validates in V8`, true,
    `${bytes.length} bytes, ${Date.now() - t0} ms, sha256=${createHash("sha256").update(bytes).digest("hex")}`);
} catch (e) {
  check(`${label} validates in V8`, false, e.message);
  process.exit(1);
}

const imports = WebAssembly.Module.imports(mod);
const exports = WebAssembly.Module.exports(mod);
const inames = imports.map((i) => `${i.module}.${i.name}`);
const enames = exports.map((e) => e.name);
const diagnosticExports = enames.filter((name) =>
  /^(cov_|indw_|pb_instrumented|watch_|watchlr_|watchx0_|watchx8_|watchx14_|watchx25_)/.test(name));
const allowInstrumented = process.env.PB_ALLOW_INSTRUMENTED === "1";
check("artifact instrumentation policy",
  allowInstrumented || diagnosticExports.length === 0,
  allowInstrumented
    ? `explicitly allowed ${diagnosticExports.length} diagnostic exports`
    : `${diagnosticExports.length} diagnostic exports (set PB_ALLOW_INSTRUMENTED=1 only for coverage/probe artifacts)`);
check("env.host_call ABI", inames.includes("env.host_call"));
check("env.memory shared import", inames.includes("env.memory"));
check("env.yield import", inames.includes("env.yield"));
const hostImport = imports.find((i) => i.name === "host_call");
check("host_call keeps (addr,x0..x7) signature",
  hostImport?.kind === "function", JSON.stringify(hostImport));
for (const name of ["memory", "call_guest", "dispatch", "get_fp_bits",
                    "set_fp_bits", "get_fp_high_bits", "set_fp_high_bits",
                    "tls_base", "slice_budget", "guest_pc",
                    "trap_pc", "last_unknown", "unknown_count",
                    "f_eceac", "f_31c908", "f_31d0a8", "f_eb1f0", "f_1160e4"]) {
  if (!bounded || !name.startsWith("f_") || name === "f_31d0a8") {
    check(`export ${name}`, enames.includes(name));
  }
}
const funcs = exports.filter((e) => e.kind === "function").length;
check(bounded ? "bounded FDE function exports" : "full FDE function exports",
  bounded ? funcs > 0 : funcs > 4700, `${funcs} functions`);

// An address outside the guest's memory32 image cannot be an FDE, PLT alias,
// or host address bound to an Android import.
const probe = 0x100000000n;
check("forwarding probe lies outside the guest code address space",
  !enames.includes(`f_${probe.toString(16)}`), `0x${probe.toString(16)}`);

const memory = new WebAssembly.Memory({ initial: 6144 });
const calls = [];
const instance = await WebAssembly.instantiate(mod, {
  env: {
    memory,
    yield: () => {},
    // Capture every positional value, not just the address.
    host_call: (addr, ...regs) => { calls.push([addr, ...regs]); return 0n; },
  },
});
check("instantiates with scheduler env", !!instance);
const ex = instance.exports;
ex.g31.value = 0x10000000n;
check("slice_budget mutable i32", ex.slice_budget.value === 0);
ex.slice_budget.value = 42;
check("slice_budget writable", ex.slice_budget.value === 42);
ex.tls_base.value = 0x06000000n;
check("tls_base writable", ex.tls_base.value === 0x06000000n);
check("guest_pc per instance", ex.guest_pc.value === 0n);
check("trap_pc starts clean", ex.trap_pc.value === 0n);
check("get/set_fp_bits round-trip", (() => {
  ex.set_fp_bits(7, 0x123456789abcdef0n, 64);
  return ex.get_fp_bits(7) === 0x123456789abcdef0n;
})());
check("set_fp_bits width=32 masks", (() => {
  ex.set_fp_bits(9, 0xffffffffffffffffn, 32);
  return ex.get_fp_bits(9) === 0xffffffffn;
})());
check("set_fp_high_bits preserves nonzero low lane (real artifact)", (() => {
  if (typeof ex.set_fp_high_bits !== "function" || typeof ex.get_fp_high_bits !== "function")
    return false;
  const lo = 0x0123456789abcdefn, hi = 0x00fedcba98765432n;
  ex.set_fp_bits(11, lo, 64);
  ex.set_fp_high_bits(11, hi);
  return ex.get_fp_bits(11) === lo && ex.get_fp_high_bits(11) === hi;
})());

// Real (not name-only) arities: dispatcher takes addr + X0..X7, guest FDEs X0..X7.
check("call_guest/dispatch export arity is 9 i64s",
  ex.call_guest.length === 9 && (typeof ex.dispatch !== "function" || ex.dispatch.length === 9),
  `call_guest=${ex.call_guest.length} dispatch=${ex.dispatch?.length}`);
const safeName = "f_31d0a8";
check("guest FDE export arity is 8 i64s",
  typeof ex[safeName] === "function" && ex[safeName].length === 8,
  `${safeName} arity=${ex[safeName]?.length}`);
if (enames.includes("f_31d0a8")) {
  const ret = ex.f_31d0a8(0x5eedn, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
  check("evidenced safe export f_31d0a8 returns X0 with X2=0",
    BigInt(ret) === 0x5eedn, `got ${ret}`);
}

// Dispatch a proven-absent address through the 9-i64 host_call import.
const before = Number(ex.unknown_count.value);
const sent = [probe, 0x11n, 0x22n, 0x33n, 0x44n, 0x55n, 0x66n, 0x77n, 0x88n];
ex.call_guest(...sent);
const got = calls.at(-1);
check("dense dispatch records unknown + forwards 9 positional i64 values",
  ex.last_unknown.value === probe && Number(ex.unknown_count.value) === before + 1 &&
  Array.isArray(got) && got.length === 9 && got.every((v, i) => v === sent[i]),
  `last_unknown=0x${ex.last_unknown.value.toString(16)} captured=${got?.length}`);

// Focused scheduler-quantum regression. scheduler_loop.wasm is produced by
// run_all.sh from scheduler_loop.bin, a real AArch64 loop (mov/bl/sub/cbnz/ret)
// translated by the CURRENT translate_cfg.py -- no JS stand-in for the bug.
// The JSPI scheduler sets slice_budget=4 in a macrotask before resume; the
// compiler must not overwrite it with BLOCK_QUANTUM=1024 afterwards.
try {
  const loopWasm = path.join(HERE, "scheduler_loop.wasm");
  if (!fs.existsSync(loopWasm)) {
    const loopBin = path.join(HERE, "scheduler_loop.bin");
    const fix = spawnSync("python3", ["make_test_fixtures.py", "scheduler_loop.bin"],
      { cwd: HERE, encoding: "utf8" });
    if (fix.status !== 0) throw new Error(fix.stderr || fix.stdout || "make_test_fixtures.py failed");
    const tr = spawnSync("python3", [
      "translate_cfg.py", "--file", loopBin, "--ranges", "0:5",
      "--out", loopWasm, "--scene-abi", "--preserve-state", "--internal-calls",
    ], { cwd: HERE, encoding: "utf8" });
    if (tr.status !== 0) throw new Error(tr.stderr || tr.stdout || "scheduler_loop build failed");
  }
  const loopMod = await WebAssembly.compile(fs.readFileSync(loopWasm));
  const callLoop = async (jspi) => {
    const events = [];
    let budget = null;
    const env = {
      memory: new WebAssembly.Memory({ initial: 6144 }),
      host_call: (_addr, ...regs) => {
        events.push({ k: "host", b: budget.value });
        return regs[0];
      },
    };
    if (jspi) {
      env.yield = new WebAssembly.Suspending(() => {
        events.push({ k: "yield", b: budget.value });
        return new Promise((resolve) => setImmediate(() => {
          budget.value = 4; // configured quantum, as scene_threads does
          events.push({ k: "set", b: budget.value });
          resolve();
        }));
      });
    } else {
      env.yield = () => events.push({ k: "yield", b: budget.value });
    }
    const inst = await WebAssembly.instantiate(loopMod, { env });
    budget = inst.exports.slice_budget;
    budget.value = 4;
    const fn = jspi ? WebAssembly.promising(inst.exports.f_0) : inst.exports.f_0;
    const value = await fn(0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
    const after = [];
    for (let i = 0; i + 1 < events.length; i++)
      if (events[i].k === "set" && events[i + 1].k === "host") after.push(events[i + 1].b);
    return { value: String(value),
      entries: events.filter(e => e.k === "yield").map(e => e.b), after, final: budget.value };
  };
  const j = await callLoop(true), s = await callLoop(false);
  const zero = (r) => r.entries.length > 0 && r.entries.every(v => v === 0);
  check("scheduler_loop: zero observable at yield entry", zero(j) && zero(s),
    `jspi=${JSON.stringify(j.entries)} sync=${JSON.stringify(s.entries)}`);
  check("scheduler_loop: JSPI preserves configured quantum", j.after.length > 0 &&
    j.after.every(v => v === 4), JSON.stringify(j.after));
  check("scheduler_loop: sync fallback keeps legacy seed", s.final > 0 &&
    s.final <= 1024 && zero(s), `final=${s.final}`);
  check("scheduler_loop: same translated-loop result", j.value === s.value,
    `jspi=${j.value} sync=${s.value}`);
} catch (e) { check("scheduler_loop focused regression", false, e.message); }
