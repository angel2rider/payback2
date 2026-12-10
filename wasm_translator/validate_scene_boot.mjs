/** Strict staged validation of the real statically translated startup path.
 *
 * No synthetic shader/game/global-seed shortcuts: this drives the same
 * `createSceneRuntime()` the browser uses, in its strict mode.  Every stage is
 * reported with the traced guest PC; an unresolved host_call throws with its
 * address, name, stage, PC and LR so the earliest divergence is unambiguous.
 *
 *   node wasm_translator/validate_scene_boot.mjs
 *   PB_DEBUG_HOST=1 node ...   # also prints each host call
 */
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fetchAssetsFromManifest } from "./asset_vfs.mjs";
import { createSceneRuntime } from "./scene_runtime.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const read = (p) => fs.readFileSync(path.join(HERE, p));
if (!fs.existsSync(path.join(HERE, "symbol_map.json"))) {
  const gen = spawnSync("python3", ["make_symbol_map.py"], { cwd: HERE, encoding: "utf8" });
  if (gen.status !== 0) throw new Error(gen.stderr || gen.stdout || "make_symbol_map.py failed");
}
if (!fs.existsSync(path.join(HERE, "asset_manifest.json"))) {
  const gen = spawnSync("python3", ["assets_manifest.py"], { cwd: HERE, encoding: "utf8" });
  if (gen.status !== 0) throw new Error(gen.stderr || gen.stdout || "assets_manifest.py failed");
}
const TIMEOUT_MS = Number(process.env.PB_SCENE_BOOT_TIMEOUT_MS || 30000);
const CTORS = ["0x3741d4", "0x374458", "0x129274", "0x12d1f0", "0x305430",
  "0x317a1c", "0x321560", "0x33d248", "0x34a1cc"];
const LIFECYCLE = [
  ["onStartNative", "0x0"],
  ["onResumeNative", "0x0"],
  ["onWindowFocusChangedNative", "0x1"],
  ["onSurfaceCreatedNative", "0x60200040"],
  ["onSurfaceChangedNative", "0x60200040"],
];
const stringify = (value, spacing) => JSON.stringify(value,
  (_key, item) => typeof item === "bigint" ? `0x${item.toString(16)}` : item, spacing);

if (!Number.isSafeInteger(TIMEOUT_MS) || TIMEOUT_MS < 1 || TIMEOUT_MS > 0x7fffffff) {
  throw new RangeError("PB_SCENE_BOOT_TIMEOUT_MS must be a positive timer duration");
}

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
  if (!ok) process.exitCode = 1;
};

async function withDeadline(name, run) {
  let timer;
  try {
    return await Promise.race([run(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${name} timed out after ${TIMEOUT_MS} ms`)),
        TIMEOUT_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

const gameThreads = (stats) => stats.threads.filter(({ entry, phases }) =>
  entry === "0x320334" && phases.includes("spawn"));
const mainThread = (stats) => stats?.threads.find(({ id }) => id === "0");

function independentStacks(game, main) {
  if (!game.stack || !main.stack) return false;
  const gameBase = BigInt(game.stack.base), mainBase = BigInt(main.stack.base);
  const gameEnd = gameBase + BigInt(game.stack.size), mainEnd = mainBase + BigInt(main.stack.size);
  const gameTop = BigInt(game.stack.top), mainTop = BigInt(main.stack.top);
  return gameBase < gameTop && gameTop < gameEnd && mainBase < mainTop && mainTop < mainEnd &&
    (gameEnd <= mainBase || mainEnd <= gameBase);
}

function hasGamePipeEvent(stats) {
  const game = gameThreads(stats)[0];
  if (!game || !stats.looper.gameThreadEvents || !stats.pipe.gameThreadReads) return false;
  return stats.looper.samples.some((event) => event.pairVerified && event.matchedAddFd &&
    event.threadId === game.id && stats.pipe.samples.some((read) =>
      read.threadId === game.id && read.fd === event.fd && read.ident === event.ident && read.bytes > 0));
}

const symbolMap = JSON.parse(read("symbol_map.json").toString("utf8"));
const aliasMap = JSON.parse(read("alias_map.json").toString("utf8"));
const wasmPath = process.env.PB_SCENE_WASM || path.join(HERE, "scene.wasm");
const wasmBytes = fs.readFileSync(wasmPath);
const wasmSha256 = createHash("sha256").update(wasmBytes).digest("hex");
const runtimeBytes = read("scene_runtime.mjs");
const runtimeSha256 = createHash("sha256").update(runtimeBytes).digest("hex");
const elfBytes = fs.readFileSync(path.join(ROOT, "web/engine/libpayback2.so"));
console.log(`  scene.wasm sha256=${wasmSha256} (${wasmBytes.length} bytes)`);

// Browser-safe bridge scripts fetched from the filesystem (Node only).
const fetchImpl = async (url) => {
  const u = new URL(String(url), pathToFileURL(HERE + "/"));
  const p = u.protocol === "file:" ? fileURLToPath(u) : path.join(ROOT, u.pathname);
  return {
    ok: true, status: 200,
    text: () => Promise.resolve(fs.readFileSync(p, "utf8")),
    arrayBuffer: async () => {
      const bytes = fs.readFileSync(p);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
};

const manifestBytes = read("asset_manifest.json");
const assetManifest = JSON.parse(manifestBytes);
const assetManifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
const assetErrors = [];
const vfs = await fetchAssetsFromManifest(assetManifest, {
  fetchFn: fetchImpl,
  baseUrl: pathToFileURL(path.join(ROOT, "web/assets") + path.sep).href,
  onError: (err, asset) => assetErrors.push(`${asset}: ${err.message}`),
});
const declaredAssets = (assetManifest.assets ?? assetManifest).length;
check("all 841 browser assets loaded", declaredAssets === 841 && vfs.count === 841 &&
  !assetErrors.length,
  `${vfs.count}/${declaredAssets} files${assetErrors.length ? "; " + assetErrors[0] : ""}`);

let runtime;
let bootFailure = null, stepFailure = null;
try {
  runtime = await createSceneRuntime({
    wasmBytes, elfBytes, symbolMap, aliasMap, vfs,
    gl: null, strict: true, fetchImpl,
    width: 1920, height: 1080,
    // Instrumented builds (cov_*/indw_*/watch_* diagnostic exports) are refused
    // by default; PB_ALLOW_INSTRUMENTED=1 is the ONLY bypass (coverage tooling).
    ...(process.env.PB_ALLOW_INSTRUMENTED === "1" ? { allowInstrumented: true } : {}),
  });
  check("seven ELF PT_LOAD segments mapped", runtime.stats.segments === 7,
    `${runtime.stats.segments} segments`);
  check("all 6815 relocations applied", runtime.stats.relocations.total === 6815 &&
    runtime.stats.relocations.failed === 0 &&
    runtime.stats.relocations.unresolved === 0,
    JSON.stringify(runtime.stats.relocations));
  console.log(`  ctor addresses: ${(runtime.stats.missingCtors || []).join(", ") || "none missing"}`);
  console.log(`  missing exports: ${runtime.stats.missingExports.join(", ") || "none"}`);
  console.log(`  ABI mode: ${runtime.stats.threadMode} (${JSON.stringify(runtime.stats.abi)})`);
  console.log(`  recovered PLT aliases: ${runtime.stats.pltAliases}; libc: ${runtime.stats.libcMode}`);
  await withDeadline("native startup callbacks", () => runtime.boot());
  console.log(`  stages: ${runtime.stats.stages.join(" -> ")}`);
  console.log(`  JNI anchors: ${JSON.stringify(runtime.stats.anchors || {})}; density=${runtime.stats.jniDensity}`);
  console.log(`  boot calls: ${runtime.stats.callCount}, PC ${runtime.pc()}`);
  console.log(`  JNI_OnLoad: 0x${runtime.stats.jniOnLoad?.toString(16) ?? "?"}`);
  console.log(`  Game: 0x${runtime.stats.game.toString(16)}`);
  console.log(`  lifecycle: ${runtime.stats.lifecycle.map(s => s.name + "=" + s.result).join(", ")}`);
  console.log(`  logs: ${runtime.stats.logs.map(l => `[${l.tag}] ${l.message}`).slice(-8).join(" | ")}`);
  if (process.env.PB_DEBUG_HOST) {
    console.log(`  host calls: ${runtime.stats.calls.map(c =>
      `${c.stage}:${c.name}@0x${c.addr.toString(16)}`).slice(0, 120).join(", ")}`);
  }
} catch (e) {
  bootFailure = e;
  console.log(`FAIL boot threw: ${e.name}: ${e.message}`);
  if (runtime) {
    console.log(`  stage at failure: ${runtime.stats.stage}, PC ${runtime.pc()}`);
    console.log(`  last host calls: ${runtime.stats.calls.slice(-12).map(c =>
      `${c.stage}:${c.name}@0x${c.addr.toString(16)}`).join(", ")}`);
    console.log(`  last logs: ${runtime.stats.logs.slice(-6).map(l => l.message).join(" | ")}`);
  }
}
check("boot completed without unresolved guest call", !bootFailure,
  bootFailure ? `${bootFailure.name}: ${bootFailure.message}` : "");
check("shared-memory static scene ABI with JSPI", runtime?.stats.threadMode === "scene_threads" &&
  runtime.stats.abi.sharedMemory && runtime.stats.abi.yield);
const main = mainThread(runtime?.stats);
const ctors = runtime?.stats.ctors ?? [];
const completedCtors = ctors.filter(({ status }) => status === "ok").length;
check("all nine constructors completed in native order on the main instance", !!main &&
  ctors.length === CTORS.length && ctors.every(({ addr, status, threadId }, i) =>
    addr === CTORS[i] && status === "ok" && threadId === main.id), `${completedCtors}/9`);
const stages = runtime?.stats.stages ?? [];
const onLoad = stages.indexOf("jni_onload");
const jniOnLoad = runtime?.stats.jniOnLoadRecord;
check("one JNI_OnLoad(JavaVM) returned 0x10006 on the main instance", !!main &&
  runtime.stats.jniOnLoad === 0x10006n && jniOnLoad?.threadId === main.id &&
  jniOnLoad.jniArg === `0x${runtime.layout.vm.toString(16)}` &&
  stages.lastIndexOf("jni_onload") === onLoad && onLoad > stages.indexOf("ctors"),
  `0x${runtime?.stats.jniOnLoad?.toString(16) ?? "?"}`);
const anchors = runtime?.stats.anchors;
check("native post-load anchors installed before initialization", !!anchors &&
  stages.indexOf("anchors") > onLoad && stages.indexOf("initialize") > stages.indexOf("anchors") &&
  anchors["0x3b2120"] === `0x${runtime.layout.env.toString(16)}` &&
  anchors["0x3b2208"] === "0x60200030");
check("initializeNativeCode returned a Game on the main instance", !!main && !!runtime.stats.game &&
  runtime.stats.initRecord?.threadId === main.id &&
  runtime.stats.initRecord.jniArg === `0x${runtime.layout.env.toString(16)}`,
  `0x${runtime?.stats.game?.toString(16) ?? "0"}`);
const lifecycle = runtime?.stats.lifecycle ?? [];
const lifecycleErrors = runtime?.stats.errors.filter(({ stage }) => stage === "lifecycle") ?? [];
check("all five lifecycle natives completed in native order on the main instance", !!main &&
  lifecycle.length === LIFECYCLE.length &&
  lifecycle.every(({ name, threadId, jniArg, x1, a0 }, i) =>
    name === LIFECYCLE[i][0] && threadId === main.id &&
    jniArg === `0x${runtime.layout.env.toString(16)}` && x1 === "0x0" && a0 === LIFECYCLE[i][1]) &&
  !lifecycleErrors.length,
  `${lifecycle.length}/5`);
check("no stack-canary failure", !!runtime && !runtime.stats.uniqueNames.has("__stack_chk_fail"));
check("emutls/errno shims registered", !!runtime?.adapter.handlers.__emutls_get_address &&
  !!runtime?.adapter.handlers.__errno);
check("VFS-backed AAsset shims installed", ["AAssetManager_open", "AAsset_read", "AAsset_close"]
  .every(n => typeof runtime?.adapter.handlers[n] === "function"),
  `${runtime?.stats.assetMisses ?? 0} misses`);

if (runtime && !bootFailure) {
  try {
    await withDeadline("game-thread step", () => runtime.step());
    if (runtime.stats.threadMode === "scene_threads") {
      const stop = new AbortController();
      try {
        await withDeadline("game-thread lifecycle pipe read", async () => {
          while (!stop.signal.aborted && !runtime.firstFailure() && !hasGamePipeEvent(runtime.stats)) {
            await delay(10, undefined, { signal: stop.signal });
          }
        });
      } finally {
        stop.abort();
      }
    }
    console.log(`  step calls: ${runtime.stats.callCount} total, PC ${runtime.pc()}`);
  } catch (e) {
    stepFailure = e;
    console.log(`FAIL step threw: ${e.name}: ${e.message}`);
  }
  console.log(`  threads: ${stringify(runtime.stats.threads)}`);
  const { looper, pipe } = runtime.stats;
  console.log(`  game-thread registered pipe: ${looper.gameThreadEvents} polls, ${pipe.gameThreadReads} reads`);
  const liveGame = gameThreads(runtime.stats);
  check("one game pthread remains running on its own instance, stack and TLS", liveGame.length === 1 &&
    !!main && liveGame[0].id !== main.id && liveGame[0].tls && liveGame[0].tls !== main.tls &&
    independentStacks(liveGame[0], main) && liveGame[0].status === "running" &&
    !liveGame[0].phases.includes("exit"));
  check("game pthread polled and read its registered command pipe", !stepFailure &&
    hasGamePipeEvent(runtime.stats), stepFailure?.message || "");
}
const unresolved = runtime?.stats.unresolved || [];
console.log(`  unresolved host calls: ${unresolved.length ? JSON.stringify(unresolved.slice(0, 8)) : "none"}`);
console.log(`  unique host names: ${[...(runtime?.stats.uniqueNames || [])].slice(0, 60).join(", ")}`);
const firstFailure = runtime?.firstFailure() || (bootFailure || stepFailure
  ? { name: (bootFailure || stepFailure).name,
      message: (bootFailure || stepFailure).message,
      stage: runtime?.stats.stage || "create", pc: runtime?.pc?.() || "0x0" }
  : null);
if (firstFailure) {
  console.log(`  first failure evidence: ${stringify(firstFailure)}`);
  process.exitCode = 1;
}

// Persist the exact divergence so the compiler/scheduler owners can work from
// one artifact-independent record, even when the current Wasm fails to compile.
const report = {
  generatedAt: new Date().toISOString(),
  artifact: { path: path.resolve(wasmPath), sha256: wasmSha256, bytes: wasmBytes.length },
  runtime: { sha256: runtimeSha256, bytes: runtimeBytes.length },
  assets: { manifestSha256: assetManifestSha256, declared: declaredAssets, loaded: vfs.count },
  abi: runtime?.stats.abi || null,
  mode: runtime?.stats.threadMode || null,
  // Bounded instrumentation scan (scene_runtime); allowInstrumented provenance.
  instrumentation: runtime?.stats.instrumentation ?? bootFailure?.instrumentation ?? null,
  allowInstrumented: process.env.PB_ALLOW_INSTRUMENTED === "1",
  passed: checks.every(({ ok }) => ok) && !firstFailure,
  checks,
  firstFailure,
  unresolved: unresolved.slice(0, 16),
  ctors,
  jniOnLoad: jniOnLoad || null,
  initialize: runtime?.stats.initRecord || null,
  lifecycle,
  anchors: anchors || null,
  threads: runtime?.stats.threads || [],
  looper: runtime?.stats.looper || null,
  pipe: runtime?.stats.pipe || null,
  joins: runtime?.stats.joins || [],
  lastCalls: (runtime?.stats.calls || []).slice(-16),
};
const reportPath = process.env.PB_SCENE_BOOT_REPORT ||
  path.join(tmpdir(), "opencode", "scene_boot_first_failure.json");
try {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, stringify(report, 2));
  console.log(`  startup report: ${reportPath}`);
} catch (e) {
  console.error(`  could not persist report: ${e.message}`);
  process.exitCode = 1;
}
if (runtime) runtime.dispose();
