/**
 * Static browser entry for the translated Payback 2 scene.
 *
 * There is no emulator and no inline renderer here. This page only:
 *   1. loads the real engine artifacts (scene.wasm, ELF, symbol/alias maps,
 *      decrypted assets) from the repository over loopback HTTP,
 *   2. creates the real WebGL context that the translated engine will own,
 *   3. hands everything to wasm_translator/scene_runtime.mjs::createSceneRuntime,
 *   4. boots it, drives step(), and forwards ordinary DOM pointer/key input.
 *
 * The runtime owns shader compilation, buffers and presentation. If any piece
 * is missing or fails, the page says exactly what failed; it never substitutes
 * a synthetic triangle, seeded memory or a procedural gradient.
 */

import { evaluateEvidence } from "./evidence_gates.mjs";
import { createDesktopControls, VIRTUAL_IDS, createEscapeGate, ignoreRepeatedEscape, isModifiedKeyEvent } from "./desktop_controls.mjs";
import { createGamepadControls } from "./gamepad_controls.mjs";

// ---------------------------------------------------------------------------
// Repo-root-relative artifact URLs (works when the HTTP root is the repo root,
// which is what refresh_and_test.sh starts). Derived from this module so the
// page location itself is not assumed.
// ---------------------------------------------------------------------------
const REPO_ROOT = new URL("../../", import.meta.url);
const artifactURL = (p) => new URL(p, REPO_ROOT).href;

const URLS = {
  wasm: artifactURL("wasm_translator/scene.wasm"),
  runtime: artifactURL("wasm_translator/scene_runtime.mjs"),
  elf: artifactURL("web/engine/libpayback2.so"),
  symbols: artifactURL("wasm_translator/symbol_map.json"),
  aliases: artifactURL("wasm_translator/alias_map.json"),
  manifest: artifactURL("wasm_translator/asset_manifest.json"),
  assetsBase: artifactURL("web/assets/"),
};

// Diagnostic URL switches (off by default; normal render stays tied to real
// guest presentations). ?noStep=1 boots without driving engine work;
// ?stepBudget=N bounds each slice during diagnosis. expectedSha256 is supplied
// by refresh_and_test.sh from the built artifact. The strict Node report can
// also pin the runtime and asset manifest for the same build.
const QUERY = new URLSearchParams(location.search);
const NO_STEP = QUERY.get("noStep") === "1";
const STEP_BUDGET = Number(QUERY.get("stepBudget") || 250000);
// FPS A/B tunables (defaults = current behaviour; see
// docs/verification/FPS_ROOT_CAUSE_AB.md). ?quantum=N overrides the guest
// slice quantum (CFG blocks per yield); ?telemetry=off|sample16 reduces the
// host-call trace ring in scene_runtime (counters are always counted);
// ?pumpLight=1 skips the audio telemetry refresh on not-due pump calls.
const _quantum = Number(QUERY.get("quantum"));
const QUANTUM = Number.isInteger(_quantum) && _quantum > 0 ? _quantum : null;
const _telemetry = QUERY.get("telemetry");
const CALL_TRACE_MODE = (_telemetry === "off" || _telemetry === "sample16") ? _telemetry : null;
const PUMP_LIGHT = QUERY.get("pumpLight") === "1";
// Audio pump trigger (F5 phase 1, opt-in; default OFF = pump from frame()
// exactly as before). ?pumpTimer=1 moves the trigger to a step-quiescent
// 12 ms timer (see the pump-timer block at the visibilitychange handler);
// pumpAudio() in scene_runtime.mjs is unchanged in both modes.
const PUMP_TIMER = QUERY.get("pumpTimer") === "1";
// FPS meter + adaptive quality governor (docs/verification/FPS_GOVERNOR.md).
// The <=2Hz meter is DEFAULT ON (status line + fixed #fpshud HUD, updated in
// the same throttled block; see docs/verification/FPS_METER_VISIBILITY_FIX.md).
// ?fps=0 turns it off (HUD hidden; the gap ring is then not allocated unless
// the governor itself needs it).
// ?resScale=N (0.4..1) fixes the boot-time backing scale (applied in
// index.html before the GL context exists; also the governor's ceiling).
// ?governor=0 disables the governor (default on). No safe mid-session
// backing resize exists (onSurfaceChangedNative is boot-only; changing
// canvas.width clears the drawing buffer under stale guest FBOs), so the
// governor steps CSS size immediately (compositor relief only; guest render
// cost unchanged) and stores a pending backing scale in sessionStorage that
// the next boot applies at that safe boundary.
const FPS_METER = QUERY.get("fps") !== "0";
// WebGL MSAA: default OFF. The guest EGL layer requested 0 samples in the
// audit, and true MSAA resolve at multi-thousand-pixel backings (e.g.
// 3760x2116 on Retina) is a real per-frame GPU cost; ?aa=1 opts back in.
const ANTIALIAS = QUERY.get("aa") === "1";
const GOVERNOR_ON = QUERY.get("governor") !== "0";
const _resScale = Number(QUERY.get("resScale"));
const RES_SCALE_MANUAL = QUERY.get("resScale") != null && Number.isFinite(_resScale)
  ? Math.min(1, Math.max(0.4, _resScale)) : null;
const BOOT_INFO = (typeof window !== "undefined" && window.__PB_BOOT__) || {};
const BOOT_SCALE = RES_SCALE_MANUAL ?? (Number.isFinite(BOOT_INFO.resScale) ? BOOT_INFO.resScale : 1);
const GOV_STEPS = [1, 0.85, 0.7, 0.55];
const gapRing = (FPS_METER || GOVERNOR_ON) ? new Float32Array(256) : null;
let gapIdx = 0, gapCount = 0, lastPresentPerf = null;
let govStepIdx = 0, govBadSince = null, govGoodSince = null;
const presentHistory = []; // {t, n} at <=2Hz ticks, only when meter/governor on
// ?audio=0 restores the pre-existing silent OpenSL path exactly: the object
// model still counts buffers, nothing is copied out and no callback fires.
const AUDIO_ENABLED = QUERY.get("audio") !== "0";
// Production instrumentation guard: a scene.wasm built with diagnostic
// cov_*/indw_*/watch_* exports is refused unless explicitly opted in.
// ?allowInstrumented=1 is the ONLY bypass (off by default).
const ALLOW_INSTRUMENTED = QUERY.get("allowInstrumented") === "1";
// HQ texture substitution (opt-in enhancement, NOT shipped-guest fidelity:
// the guest only ever requests base .amct names; see
// docs/verification/GRAPHICS_HQ_TEXTURES.md). ?hqTextures=1 (alias ?hq=1)
// forces it on, ?hqTextures=0 / ?hq=0 forces it off. With NO param it is
// now OFF (param-only): the former DPR>=1.5 auto-on was removed after a
// real-window report of severe lag — its headless cost measured on
// SwiftShader (-3% presents) does not transfer to real GPUs, while its
// startup/memory costs (4096x4096 uploads, ~+53 MB heap, doubled match
// entry) are real everywhere. See FPS_METER_VISIBILITY_FIX.md.
// asset_vfs.mjs is the only substitute site.
const HQ_PARAM = QUERY.get("hqTextures") ?? QUERY.get("hq");
const HQ_AUTO = false; // retained provenance field; auto-on removed (above)
const HQ_TEXTURES = HQ_PARAM != null ? HQ_PARAM === "1" : false;
const EXPECTED_SHA = (QUERY.get("expectedSha256") || "").toLowerCase();
const EXPECTED_RUNTIME_SHA = (QUERY.get("expectedRuntimeSha256") || "").toLowerCase();
const EXPECTED_MANIFEST_SHA = (QUERY.get("expectedManifestSha256") || "").toLowerCase();
const EXPECTED_ASSET_COUNT = 841; // exact manifest count validated by strict Node

// ---------------------------------------------------------------------------
// Small UI helpers: always give a real status and a real error, never a vague
// "running" that could be mistaken for a working scene.
// ---------------------------------------------------------------------------
const statusEl = document.getElementById("status");
const stageEl = document.getElementById("stage");
const logEl = document.getElementById("log");
const framesEl = document.getElementById("frames");
const hudEl = document.getElementById("fpshud"); // fixed HUD; null with a stale cached index.html
const canvas = document.getElementById("gl");

function setStatus(text, cls = "") {
  statusEl.textContent = text;
  statusEl.className = cls;
}
function setStage(stage) {
  provenance.stage = stage;
  if (stageEl) stageEl.textContent = `stage: ${stage}`;
}
function log(msg) {
  const line = document.createElement("div");
  line.textContent = msg;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
  console.log("[static] " + msg);
}
function fail(phase, err) {
  const message = err && err.message ? err.message : String(err);
  stopped = true;
  setStatus(`STARTUP FAILED — ${phase}: ${message}`, "bad");
  setStage(`failed: ${phase}`);
  log(`ERROR [${phase}] ${message}`);
  if (err && err.stack) log(`stack: ${err.stack}`);
  provenance.bootStatus = "FAILED";
  provenance.failurePhase = phase;
  provenance.bootError = message;
  return null;
}

const provenance = {
  entry: "web/translated/run_v2.mjs",
  runtimeModule: URLS.runtime,
  wasmUrl: URLS.wasm,
  elfUrl: URLS.elf,
  symbolUrl: URLS.symbols,
  aliasUrl: URLS.aliases,
  manifestUrl: URLS.manifest,
  assetsBase: URLS.assetsBase,
  bootStatus: "PENDING",
  stage: "loading",
  bootError: null,
  failurePhase: null,
  expectedSha256: EXPECTED_SHA || null,
  expectedRuntimeSha256: EXPECTED_RUNTIME_SHA || null,
  expectedManifestSha256: EXPECTED_MANIFEST_SHA || null,
  runtimeIntegrity: null,
  runtimeModuleBound: false,
  shaValidated: null,
  configChecks: null,
  configValid: null,
  abiChecks: null,
  abiValid: null,
  unhandledErrors: [],
  wasmSha256: null,
  manifestSha256: null,
  runtimeSha256: null,
  wasmBytes: 0,
  elfBytes: 0,
  symbolCount: 0,
  aliasCount: 0,
  assetCount: 0,
  assetFailures: 0,
  hqTexturesEnabled: HQ_TEXTURES,
  hqTexturesAutoEligible: HQ_AUTO,
  fpsMeterEnabled: FPS_METER,
  pumpTimerEnabled: PUMP_TIMER,
  pumpTimer: null, // live counters once the ?pumpTimer=1 chain starts
  governorEnabled: GOVERNOR_ON,
  resScaleBoot: BOOT_SCALE,
  resScaleManual: RES_SCALE_MANUAL,
  fpsMeter: null,
  fpsGovernor: GOVERNOR_ON ? { enabled: true, stepIndex: 0, cssScale: 1,
    bootScale: BOOT_SCALE, pendingBackingScale: BOOT_SCALE,
    badSince: null, goodSince: null } : { enabled: false },
  hqTextureSubstitutions: 0,
  hqTextureExtraBytes: 0,
  canvas: null,
  presents: 0,
  lastPresentAt: null,
  steps: 0,
  inputEvents: { pointer: 0, key: 0, pointerDown: 0, pointerMove: 0,
    pointerUp: 0, pointerCancel: 0 },
  inputDispatches: [],
  // Production instrumentation guard state: ?allowInstrumented=1 opt-in plus
  // bounded scan of diagnostic cov_*/indw_*/watch_* exports (scene_runtime).
  allowInstrumented: ALLOW_INSTRUMENTED,
  instrumentation: null,
  // Evidence below comes straight from the runtime owner's stats schema.
  // Never substitute draw/present counters for consumed guest input.
  gameThreadConsumption: { dispatches: 0, looperQueued: 0, nonemptyClears: 0,
    clearsTotal: 0, sample: [] },
  registeredPipeRead: { writes: 0, registeredWrites: 0, reads: 0,
    lastRead: null, eligible: false },
  loaderJoins: { spawns: 0, joins: [], gameThreadJoins: 0 },
  pointerCapture: { acquired: 0, released: 0, lost: 0, active: 0 },
  runtimeState: null,
  // WebGL context loss is recorded, never reported as recovered: this page
  // cannot rebuild guest GL objects (see the webglcontextlost handler).
  webglContextLost: false,
  webglContextRestored: false,
};
window.__PB_STATIC = {
  provenance,
  getProvenance: () => {
    // The persistent guest thread progresses independently of animation frames.
    if (provenance.bootStatus === "BOOT OK")
      checkRuntimeHealth(window.__PB_STATIC.runtime?.stats);
    return structuredClone(provenance);
  },
  // Bounded, JSON-safe state summary for the harness. The full runtime (with
  // BigInts, Sets and thousands of call records) stays available on
  // window.__PB_STATIC.runtime for diagnostics; copying it every snapshot is
  // neither safe to serialize nor useful for change detection.
  getState: () => {
    const r = window.__PB_STATIC.runtime;
    if (!r) return null;
    const stats = r.stats || {};
    const safe = (value) => {
      try { return typeof value === "bigint" ? value.toString()
        : value instanceof Set ? [...value].slice(0, 16).map(safe)
        : Array.isArray(value) ? value.slice(0, 16).map(safe)
        : value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).slice(0, 16).map(([k, v]) => [k, safe(v)]))
          : value;
    } catch (_) { return null; }
    };
    return safe({
      stage: stats.stage,
      callCount: stats.callCount,
      inputEvents: stats.inputEvents,
      motionConsumed: stats.input?.motionConsumed || 0,
      gameClearCount: stats.input?.gameClearCount || 0,
      presents: stats.presents || 0,
      lifecycle: (stats.lifecycle || []).length,
      lifecycleLast: (stats.lifecycle || []).slice(-2),
      errors: (stats.errors || []).length,
      firstFailure: typeof r.firstFailure === "function" ? r.firstFailure() : null,
      threads: (stats.threads || []).length,
      looperEvents: stats.looper?.gameThreadEvents || 0,
      pipeReads: stats.pipe?.gameThreadReads || 0,
    });
  },
  setStage: (stage) => setStage(String(stage)),
  // Audio telemetry: live object, refreshed from the shim + sink counters.
  getAudio: () => {
    const r = window.__PB_STATIC.runtime;
    if (r && typeof r.refreshAudio === "function") {
      try { r.refreshAudio(); } catch (_) { /* telemetry stays readable */ }
    }
    return window.__PB_STATIC.audio || null;
  },
  runtime: null,
};

function checkRuntimeHealth(stats) {
  if (!stats) return true;
  Object.assign(provenance, evaluateEvidence(stats));
  // Bounded instrumentation scan recorded by scene_runtime (never synthesized).
  provenance.instrumentation = stats.instrumentation ?? provenance.instrumentation ?? null;
  // Bounded samples of what actually entered runtime.dispatchPointer.
  provenance.inputDispatches = (stats.input?.dispatches || []).slice(-12).map((d) => ({
    type: d.type || d.action || null, x: d.x ?? null, y: d.y ?? null,
    pointerId: d.pointerId ?? null, nonzero: d.nonzero ?? null,
    pendingBefore: d.pendingBefore ?? null, accepted: d.accepted ?? null,
    threadTag: d.threadTag || null,
  }));
  const firstError = stats.errors?.[0];
  const openSLQueue = stats.openSLQueue;
  if (openSLQueue) {
    // Audio counters straight from the OpenSL shim (same object the runtime
    // pump mutates), never recomputed here.
    const live = window.__PB_STATIC?.audio;
    provenance.audio = {
      state: live?.state ?? null,
      enqueues: openSLQueue.enqueues || 0,
      callbacksFired: openSLQueue.callbacksFired || 0,
      pcmBlocks: openSLQueue.pcmBlocks || 0,
      pcmBytes: openSLQueue.pcmBytes || 0,
      rms: openSLQueue.pcmLastRms || 0,
      nonzeroRatio: openSLQueue.pcmLastNonzeroRatio || 0,
      readFailures: openSLQueue.pcmReadFailures || 0,
      bufferDurationMs: live?.bufferDurationMs ?? null,
      format: live?.format || null,
      formatSource: live?.formatSource || null,
      disabledReason: live?.disabledReason ?? null,
      sink: live?.sink ? {
        state: live.sink.state, worklet: live.sink.worklet,
        framesFed: live.sink.framesFed, underruns: live.sink.underruns,
        droppedFrames: live.sink.droppedFrames,
      } : null,
    };
  }
  if (firstError) {
    if (!stopped) {
      // Keep the engine's recent OpenSL and GL calls with a recorded guest fault.
      provenance.openSLEvents = (stats.openSLEvents || []).slice(-12);
      provenance.lastGlCalls = (stats.calls || [])
        .filter((c) => /(^gl[A-Z]|EGL|egl|GL_)/.test(c.name || ""))
        .slice(-12)
        .map((c) => ({ name: c.name, pc: c.pc, stage: c.stage, threadTag: c.threadTag || null }));
      try { provenance.guestErrors = JSON.parse(JSON.stringify(stats.errors.slice(-8))); }
      catch (_) { provenance.guestErrors = [{ message: String(firstError.message || firstError) }]; }
      recordRuntimeError("guest/thread", firstError);
    }
    return false;
  }
  const partial = stats.threads?.find((t) => t.partial);
  if (partial && !provenance.threadPartial) {
    provenance.threadPartial = partial;
    log(`thread partial (budget): ${JSON.stringify(partial)}`);
  }
  return true;
}

// A JSPI boot/step can reject *asynchronously* (suspended host calls settle
// after boot() resolves). Those rejections must end as an explicit failure,
// never as a live-looking scene. The frame loop checks `stopped` every tick.
let stopped = false;
let onFault = null;
function recordRuntimeError(phase, err) {
  const message = err && err.message ? err.message : String(err);
  if (provenance.bootStatus === "RUNTIME ERROR") return false;
  stopped = true;
  setStatus(`RUNTIME ERROR — ${phase}: ${message}`, "bad");
  setStage(`failed: ${phase}`);
  provenance.bootStatus = "RUNTIME ERROR";
  provenance.failurePhase = phase;
  provenance.bootError = message;
  provenance.unhandledErrors.push(`${phase}: ${message}`);
  log(`ERROR [${phase}] ${message}`);
  if (err && err.stack) log(`stack: ${err.stack}`);
  if (onFault) onFault(phase);
  return true;
}
window.addEventListener("unhandledrejection", (event) => {
  event.preventDefault();
  recordRuntimeError("unhandledrejection", event.reason);
});
window.addEventListener("error", (event) => {
  if (event.error) recordRuntimeError("window.error", event.error);
});

async function fetchBuffer(url, label) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status} ${url}`);
  return response.arrayBuffer();
}
async function fetchJSON(url, label) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status} ${url}`);
  return response.json();
}

// ---------------------------------------------------------------------------
// Boot sequence
// ---------------------------------------------------------------------------
async function start() {
  setStatus("BOOTING — loading real engine artifacts", "pending");
  setStage("loading-artifacts");
  log(`entry: ${provenance.entry}`);

  if (!canvas) return fail("canvas", new Error("#gl canvas missing"));
  if (!globalThis.crypto?.subtle)
    return fail("Web Crypto", new Error("Use HTTPS when opening this launcher from another device"));
  if (typeof globalThis.WebAssembly?.Suspending !== "function" ||
      typeof globalThis.WebAssembly?.promising !== "function")
    return fail("JSPI", new Error("This browser does not support WebAssembly JavaScript Promise Integration"));
  // The GLES shim targets WebGL2 specifically; do not silently fall back.
  const gl = canvas.getContext("webgl2", { preserveDrawingBuffer: true, alpha: false, antialias: ANTIALIAS });
  if (!gl) return fail("webgl2", new Error("WebGL2 context unavailable (required by the GLES shim)"));
  canvas.style.touchAction = "none";
  provenance.canvas = { width: canvas.width, height: canvas.height, webgl2: true, antialias: ANTIALIAS };
  log(`WebGL context ready (${canvas.width}x${canvas.height}, webgl2=${provenance.canvas.webgl2}, antialias=${ANTIALIAS})`);

  // Load every artifact the engine actually needs BEFORE importing the runtime.
  // That way a missing runtime module cannot mask broken asset paths: the
  // acceptance harness can prove all engine URLs are 200 and isolate the one
  // remaining wiring error.
  let wasmBytes, elfBytes, symbolMap, aliasMap, manifestBytes;
  try {
    [wasmBytes, elfBytes, symbolMap, aliasMap, manifestBytes] = await Promise.all([
      fetchBuffer(URLS.wasm, "scene.wasm"),
      fetchBuffer(URLS.elf, "libpayback2.so"),
      fetchJSON(URLS.symbols, "symbol_map.json"),
      fetchJSON(URLS.aliases, "alias_map.json"),
      fetchBuffer(URLS.manifest, "asset_manifest.json"),
    ]);
  } catch (err) {
    return fail("artifact fetch", err);
  }
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
    const digest = await crypto.subtle.digest("SHA-256", manifestBytes);
    provenance.manifestSha256 = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    log(`asset_manifest.json sha256=${provenance.manifestSha256}`);
  } catch (err) {
    return fail("manifest parse", err);
  }
  if (EXPECTED_MANIFEST_SHA && provenance.manifestSha256 !== EXPECTED_MANIFEST_SHA)
    return fail("manifest SHA-256 validation", new Error(
      `expected ${EXPECTED_MANIFEST_SHA}, served ${provenance.manifestSha256}`));
  provenance.wasmBytes = wasmBytes.byteLength;
  provenance.elfBytes = elfBytes.byteLength;
  provenance.symbolCount = Object.keys(symbolMap || {}).length;
  provenance.aliasCount = Object.keys(aliasMap || {}).length;
  log(`artifacts: wasm=${wasmBytes.byteLength}B elf=${elfBytes.byteLength}B ` +
      `symbols=${provenance.symbolCount} aliases=${provenance.aliasCount}`);
  try {
    const digest = await crypto.subtle.digest("SHA-256", wasmBytes);
    provenance.wasmSha256 = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    log(`scene.wasm sha256=${provenance.wasmSha256}`);
  } catch (err) {
    return fail("sha256 digest", err);
  }
  // The launcher must run *exactly* the artifact the harness measured. A stale
  // server/cache must not silently produce a passing-looking scene.
  if (EXPECTED_SHA) {
    provenance.shaValidated = provenance.wasmSha256 === EXPECTED_SHA;
    if (!provenance.shaValidated)
      return fail("sha256 validation", new Error(
        `expected ${EXPECTED_SHA}, served ${provenance.wasmSha256}`));
    log(`scene.wasm sha256 validated against expectedSha256`);
  }

  // Prefetch real decrypted assets into the synchronous VFS. Failures are
  // counted and surfaced; no placeholder bytes are ever registered.
  let fetchAssetsFromManifest;
  try {
    ({ fetchAssetsFromManifest } = await import("../../wasm_translator/asset_vfs.mjs"));
  } catch (err) {
    return fail("vfs import", err);
  }
  const entries = Array.isArray(manifest) ? manifest : (manifest && manifest.assets) || [];
  const assetErrors = [];
  // Same helper, manifest layout, fetch path and declared-size check as the
  // strict Node validator: a truncated or wrong-size local asset is an error.
  const vfs = await fetchAssetsFromManifest(manifest, {
    fetchFn: fetch,
    baseUrl: URLS.assetsBase,
    hqTextures: HQ_TEXTURES,
    onError: (err, asset) => {
      provenance.assetFailures++;
      assetErrors.push(`${asset}: ${err?.message || err}`);
    },
  });
  provenance.assetCount = vfs.count;
  provenance.hqTextureSubstitutions = (vfs.hqSubstitutions || []).length;
  provenance.hqTextureExtraBytes = (vfs.hqSubstitutions || []).reduce(
    (sum, s) => sum + ((s.hqSize ?? 0) - (s.baseSize ?? 0)), 0);
  provenance.assetErrors = assetErrors.slice(0, 8);
  setStage("vfs-ready");
  log(`VFS: ${vfs.count} real assets, ${provenance.assetFailures} fetch failures`);
  if (HQ_TEXTURES) log(`HQ textures: ${provenance.hqTextureSubstitutions} base .amct paths served from _hq siblings (+${provenance.hqTextureExtraBytes} manifest bytes; guest still opens base paths)`);
  if (assetErrors.length) log(`first asset error: ${assetErrors[0]}`);
  if (vfs.count === 0)
    return fail("assets", new Error("no engine assets were loaded; refusing to boot"));

  // Config parity with the Node-side scene boot happens BEFORE the runtime is
  // imported: same real Wasm/ELF/symbol/alias maps and complete asset set, or
  // the launcher reports the exact failed field instead of booting something.
  provenance.configChecks = {
    wasmNonEmpty: wasmBytes.byteLength > 100000,
    elfNonEmpty: elfBytes.byteLength > 1000000,
    symbols: provenance.symbolCount > 1000,
    aliases: provenance.aliasCount > 0,
    manifestAssets: entries.length === EXPECTED_ASSET_COUNT,
    assetsComplete: provenance.assetFailures === 0 && vfs.count === EXPECTED_ASSET_COUNT,
  };
  provenance.configValid = Object.values(provenance.configChecks).every(Boolean);
  if (!provenance.configValid)
    return fail("config validation", new Error(JSON.stringify(provenance.configChecks)));
  log("artifact config validated (Wasm/ELF/maps/assets match Node scene ABI)");

  // Bind the module the browser actually EVALUATES, not just a separately
  // fetched copy: preload the exact same-origin URL with an SRI integrity,
  // then import that exact URL (digest query defeats a stale module cache).
  // Relative imports inside the runtime and its import.meta.url stay intact.
  let runtimeURL = null;
  try {
    const sourceResponse = await fetch(URLS.runtime, { cache: "no-store" });
    if (!sourceResponse.ok)
      throw new Error(`HTTP ${sourceResponse.status} ${URLS.runtime}`);
    const sourceBytes = await sourceResponse.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", sourceBytes));
    const hex = Array.from(digest).map((b) => b.toString(16).padStart(2, "0")).join("");
    if (EXPECTED_RUNTIME_SHA && hex !== EXPECTED_RUNTIME_SHA)
      throw new Error(`expected runtime sha256 ${EXPECTED_RUNTIME_SHA}, served ${hex}`);
    const integrity = "sha256-" + btoa(Array.from(digest)
      .map((b) => String.fromCharCode(b)).join(""));
    runtimeURL = `${URLS.runtime}?sha256=${hex}`;
    const link = document.createElement("link");
    link.rel = "modulepreload";
    link.href = runtimeURL;
    link.integrity = integrity;
    document.head.appendChild(link);
    await new Promise((resolve, reject) => {
      link.onload = resolve;
      link.onerror = () => reject(new Error(`modulepreload integrity/load failed for ${runtimeURL}`));
    });
    provenance.runtimeModule = runtimeURL;
    provenance.runtimeSha256 = hex;
    provenance.runtimeIntegrity = integrity;
    provenance.runtimeModuleBound = true;
    log(`scene_runtime.mjs modulepreload bound sha256=${hex}`);
  } catch (err) {
    return fail("runtime source binding", err);
  }

  // Import the exact preloaded URL; the module graph is the SRI-checked graph.
  let createSceneRuntime;
  try {
    const mod = await import(runtimeURL);
    createSceneRuntime = mod.createSceneRuntime ||
      (mod.default && mod.default.createSceneRuntime) ||
      (typeof mod.default === "function" ? mod.default : null);
  } catch (err) {
    return fail("runtime import", err);
  }
  if (typeof createSceneRuntime !== "function")
    return fail("runtime import", new Error("createSceneRuntime export is not a function"));
  log("createSceneRuntime imported from SRI-bound scene_runtime.mjs");

  let lastPresentUiAt = 0;
  let desktopControlsInstance = null;
  // Governor step application: CSS canvas downscale now (compositor relief
  // only — guest backing/GL cost unchanged, by design; see header note) plus
  // a pending backing scale persisted for the next boot boundary, where
  // index.html applies it before the GL context/guest surface exist.
  function applyGovernorStep(now) {
    const scale = GOV_STEPS[govStepIdx];
    canvas.style.width = scale === 1 ? "" : `${scale * 100}%`;
    canvas.style.height = "auto";
    const pending = Math.min(1, Math.max(0.4, BOOT_SCALE * scale));
    try { sessionStorage.setItem("pb_pendingResScale", String(pending)); } catch (_) {}
    if (provenance.fpsGovernor) {
      provenance.fpsGovernor.stepIndex = govStepIdx;
      provenance.fpsGovernor.cssScale = scale;
      provenance.fpsGovernor.pendingBackingScale = pending;
      provenance.fpsGovernor.badSince = govBadSince;
      provenance.fpsGovernor.goodSince = govGoodSince;
    }
    log(`fps governor: step ${govStepIdx} cssScale=${scale} pendingBackingScale=${pending} (backing applies next boot; guest render cost unchanged by CSS step)`);
  }
  function onPresent(info) {
    // After context loss guest threads may still swap on the dead context;
    // those are not presentations and must not overwrite the reload status.
    if (provenance.webglContextLost) return;
    desktopControlsInstance?.onPresent?.(performance.now());
    provenance.presents++;
    const now = performance.now();
    provenance.lastPresentAt = now;
    if (gapRing) {
      if (lastPresentPerf != null) {
        gapRing[gapIdx % 256] = now - lastPresentPerf;
        gapIdx++;
        if (gapCount < 256) gapCount++;
      }
      lastPresentPerf = now;
    }
    if (info && typeof info === "object") provenance.lastPresentInfo = info;
    // Presentation is real guest work, but repainting the DOM at 50 fps adds
    // noise and cost. Counters stay exact; UI text is throttled.
    if (now - lastPresentUiAt >= 500) {
      lastPresentUiAt = now;
      let meterText = `presents: ${provenance.presents}`;
      if (gapRing && gapCount >= 8) {
        const gaps = Array.from(gapRing.subarray(0, gapCount)).sort((a, b) => a - b);
        const gapP95 = gaps[Math.min(gaps.length - 1, Math.floor(0.95 * gaps.length))];
        const gapMax = gaps[gaps.length - 1];
        presentHistory.push({ t: now, n: provenance.presents });
        while (presentHistory.length > 1 && now - presentHistory[0].t > 1000)
          presentHistory.shift();
        const oldest = presentHistory[0];
        const perSec = oldest && now > oldest.t
          ? (provenance.presents - oldest.n) * 1000 / (now - oldest.t) : 0;
        if (FPS_METER) {
          provenance.fpsMeter = {
            presentsPerSec: Math.round(perSec * 10) / 10,
            gapP95Ms: Math.round(gapP95 * 10) / 10,
            gapMaxMs: Math.round(gapMax * 10) / 10,
            backing: `${canvas.width}x${canvas.height}`,
            cssScale: GOV_STEPS[govStepIdx],
            hq: HQ_TEXTURES,
            quantum: QUANTUM ?? 4096,
            governorStep: GOVERNOR_ON ? govStepIdx : null,
          };
          meterText += ` | ${provenance.fpsMeter.presentsPerSec}/s gap95 ${provenance.fpsMeter.gapP95Ms}ms max ${provenance.fpsMeter.gapMaxMs}ms ${canvas.width}x${canvas.height} HQ${HQ_TEXTURES ? "on" : "off"} q${QUANTUM ?? 4096} gov${GOVERNOR_ON ? GOV_STEPS[govStepIdx] : "off"}`;
          // Fixed HUD (default on, same <=2Hz throttle): #frames sits below
          // the canvas and is routinely off-screen, so mirror the meter here.
          if (hudEl) {
            hudEl.hidden = false;
            hudEl.textContent =
              `${provenance.fpsMeter.presentsPerSec} presents/s gap95 ${provenance.fpsMeter.gapP95Ms}ms max ${provenance.fpsMeter.gapMaxMs}ms` + String.fromCharCode(10) +
              `${canvas.width}x${canvas.height} HQ${HQ_TEXTURES ? "on" : "off"} gov${GOVERNOR_ON ? GOV_STEPS[govStepIdx] : "off"} presents ${provenance.presents}`;
          }
        }
        if (GOVERNOR_ON && provenance.fpsGovernor) {
          // Hysteresis: step down only after >=2s sustained p95 > 25ms;
          // step up only after >=5s sustained p95 < 14ms, never above the
          // boot/manual scale (step index 0). 14-25ms is a dead zone.
          if (gapP95 > 25) {
            govGoodSince = null;
            if (govBadSince == null) govBadSince = now;
            if (now - govBadSince >= 2000 && govStepIdx < GOV_STEPS.length - 1) {
              govStepIdx++;
              govBadSince = null;
              applyGovernorStep(now);
            }
          } else if (gapP95 < 14) {
            govBadSince = null;
            if (govGoodSince == null) govGoodSince = now;
            if (now - govGoodSince >= 5000 && govStepIdx > 0) {
              govStepIdx--;
              govGoodSince = null;
              applyGovernorStep(now);
            }
          } else { govBadSince = null; govGoodSince = null; }
          provenance.fpsGovernor.badSince = govBadSince;
          provenance.fpsGovernor.goodSince = govGoodSince;
          if (presentHistory.length > 8) presentHistory.splice(0, presentHistory.length - 8);
        }
      } else if (gapRing) {
        presentHistory.push({ t: now, n: provenance.presents });
        if (presentHistory.length > 8) presentHistory.splice(0, presentHistory.length - 8);
      }
      if (framesEl) framesEl.textContent = meterText;
      setStage(`presented:${provenance.presents}`);
      if (provenance.bootStatus === "BOOT OK" && !statusEl.textContent.startsWith("SCENE PRESENTING"))
        setStatus("SCENE PRESENTING — forwards pointer/key to the engine", "ok");
    }
  }

  let runtime;
  try {
    runtime = await createSceneRuntime({
      wasmBytes, elfBytes, symbolMap, aliasMap, vfs, gl, onPresent,
      strict: true,
      width: canvas.width, height: canvas.height,
      // ?audio=0 keeps the historical silent OpenSL sink (no PCM copy, no
      // completion callback, no AudioContext).
      audio: AUDIO_ENABLED,
      // The runtime forwards bridgeOptions into the GLES bridge, where
      // onPresent fires only on a real eglSwapBuffers from the guest.
      bridgeOptions: { onPresent, width: canvas.width, height: canvas.height },
      webUrl: new URL("web/", REPO_ROOT),
      canvas, baseURL: REPO_ROOT.href, log: (m) => log(`[runtime] ${m}`),
      // ?allowInstrumented=1 is the ONLY bypass of the instrumentation guard;
      // passed only when explicitly requested (strict `=== "1"`).
      ...(ALLOW_INSTRUMENTED ? { allowInstrumented: true } : {}),
      ...(QUANTUM ? { quantum: QUANTUM } : {}),
      ...(CALL_TRACE_MODE ? { callTraceMode: CALL_TRACE_MODE } : {}),
      ...(PUMP_LIGHT ? { audioTelemetryLight: true } : {}),
    });
  } catch (err) {
    // InstrumentedModuleError carries a bounded scan; preserve it in provenance.
    if (err?.instrumentation) provenance.instrumentation = err.instrumentation;
    return fail("createSceneRuntime", err);
  }
  if (!runtime || typeof runtime !== "object")
    return fail("createSceneRuntime", new Error("runtime object was not returned"));
  provenance.instrumentation = runtime.stats?.instrumentation ?? null;
  window.__PB_STATIC.runtime = runtime;
  // Live audio telemetry object owned by the runtime (state, enqueues,
  // callbacksFired, bytesFed, rms, errors, disabledReason). Nothing in it is a
  // snapshot: a probe reads the same object the runtime updates.
  window.__PB_STATIC.audio = runtime.audio ||
    { state: AUDIO_ENABLED ? "unavailable" : "off", enqueues: 0, callbacksFired: 0,
      bytesFed: 0, rms: 0, errors: 0, disabledReason: "runtime exposes no audio telemetry" };
  log("createSceneRuntime returned; methods: " +
      ["boot", "step", "dispatchPointer", "dispatchKey", "pumpAudio", "resumeAudio"]
        .filter((m) => typeof runtime[m] === "function").join(", ") +
      `; audio=${AUDIO_ENABLED ? "enabled" : "off (?audio=0)"}`);

  provenance.bootStatus = "BOOTING";
  setStage("engine-boot");
  setStatus("BOOTING — engine boot()", "pending");
  let bootStats = null;
  try {
    if (typeof runtime.boot !== "function")
      throw new Error("runtime.boot() is not implemented");
    await runtime.boot();
    bootStats = runtime.stats || null;
  } catch (err) {
    return fail("runtime.boot()", err);
  }

  // A resolved boot() is not proof of a usable game: require the same full
  // scene ABI checks the Node path uses (validate_scene_boot.mjs) — mapped ELF
  // segments, clean relocations, JNI_OnLoad 0x10006, a real Game pointer and
  // all five lifecycle callbacks — plus no missing exports or recorded errors.
  const bootProblems = [];
  if (!bootStats) {
    bootProblems.push("runtime.stats missing");
  } else {
    let gameOk = false;
    try { gameOk = !!bootStats.game && BigInt(bootStats.game) !== 0n; } catch (_) { /* invalid */ }
    let jniOk = false;
    try { jniOk = BigInt(bootStats.jniOnLoad) === 0x10006n; } catch (_) { /* invalid */ }
    const lifecycleCount = bootStats.lifecycle?.length || 0;
    const ctors = bootStats.ctors || [];
    provenance.abiChecks = {
      segments: (bootStats.segments || 0) >= 7,
      relocations: bootStats.relocations?.failed === 0,
      ctors: bootStats.ctorsComplete === 9 && ctors.length === 9 &&
        ctors.every(c => c.status === "ok"),
      jniOnLoad: jniOk,
      game: gameOk,
      lifecycle: lifecycleCount === 5,
      missingExports: (bootStats.missingExports?.length || 0) === 0,
      noErrors: (bootStats.errors?.length || 0) === 0,
    };
    provenance.abiValid = Object.values(provenance.abiChecks).every(Boolean);
    for (const [name, ok] of Object.entries(provenance.abiChecks))
      if (!ok) bootProblems.push(`ABI ${name} failed`);
    provenance.bootStats = {
      game: String(bootStats.game), lifecycle: lifecycleCount,
      jniOnLoad: String(bootStats.jniOnLoad),
      segments: bootStats.segments,
      ctorsComplete: bootStats.ctorsComplete,
      ctors: ctors.map(c => ({ addr: c.addr, status: c.status })),
      callCount: bootStats.callCount, stages: bootStats.stages?.slice(-8) || [],
      relocations: bootStats.relocations || null,
      missingExports: bootStats.missingExports || [],
      errors: (bootStats.errors || []).slice(0, 5),
    };
  }
  if (typeof runtime.firstFailure === "function") {
    const first = runtime.firstFailure();
    if (first) bootProblems.push(`firstFailure: ${first.message || JSON.stringify(first)}`);
  }
  if (bootProblems.length)
    return fail("boot/ABI validation", new Error(bootProblems.join("; ")));

  provenance.bootStatus = "BOOT OK";
  setStage("boot-ok-waiting-present");
  setStatus("BOOT OK — starting frame loop", "ok");
  log("runtime.boot() completed");
  checkRuntimeHealth(runtime.stats);

  // Wire ordinary DOM input into the runtime. The event objects are plain and
  // include both DOM fields and Android-style action names; no synthetic guest
  // memory or private test hooks are involved.
  let desktopControls = null;
  let captureRequested = false;
  let lockGeneration = 0;
  let cleaningCapture = false;
  const escapeGate = createEscapeGate();
  function captureActive() {
    return !!desktopControls && desktopControls.active && captureRequested &&
      document.pointerLockElement === canvas && document.hasFocus() !== false &&
      !stopped && !runtime.stats?.disposed;
  }
  const rectOf = () => canvas.getBoundingClientRect();
  function pointerEvent(e) {
    const rect = rectOf();
    const type = e.type === "pointerdown" ? "down" :
                 e.type === "pointerup" ? "up" :
                 e.type === "pointercancel" ? "cancel" : "move";
    const action = type.toUpperCase();
    const rawType = e.pointerType || "mouse";
    const pointerType = ["mouse", "touch", "pen"].includes(rawType) ? rawType : "mouse";
    return {
      // input_bridge.js requires lowercase down/move/up/cancel and surface
      // pixel coordinates; the extra DOM fields are kept for diagnostics.
      type, action, pointerId: e.pointerId ?? 0, pointerType,
      isPrimary: e.isPrimary !== false,
      x: (e.clientX - rect.left) * (canvas.width / rect.width),
      y: (e.clientY - rect.top) * (canvas.height / rect.height),
      clientX: e.clientX, clientY: e.clientY,
      cssWidth: rect.width, cssHeight: rect.height,
      surfaceWidth: canvas.width, surfaceHeight: canvas.height,
      button: e.button ?? 0, buttons: e.buttons ?? 0,
      pressure: e.pressure ?? (type === "up" ? 0 : 1), timeStamp: e.timeStamp,
    };
  }
  function keyEvent(e) {
    return {
      // enqueueKey requires an explicit boolean isDown and a DOM code.
      type: e.type, isDown: e.type === "keydown",
      action: e.type === "keydown" ? "DOWN" : "UP",
      key: e.key, code: e.code, keyCode: e.keyCode || 0,
      repeat: !!e.repeat, ctrlKey: !!e.ctrlKey, shiftKey: !!e.shiftKey,
      altKey: !!e.altKey, metaKey: !!e.metaKey, timeStamp: e.timeStamp,
    };
  }
  const activePointers = new Map(); // pointerId -> { x, y, pointerType }
  const handledEvents = new WeakSet(); // canvas + window listeners must not double-dispatch
  function releaseCapture(pointerId) {
    try {
      canvas.releasePointerCapture?.(Number(pointerId));
      provenance.pointerCapture.released++;
    } catch (_) { /* already released / never captured */ }
    provenance.pointerCapture.active = activePointers.size;
  }
  function forwardPointer(e) {
    if (handledEvents.has(e)) return;
    handledEvents.add(e);
    // While gameplay mouse capture is active, real pointer events belong to the
    // desktop-control layer (aim/fire), never to the menu/menu-touch path.
    if (captureActive()) return;
    if (typeof runtime.dispatchPointer !== "function") return;
    const payload = pointerEvent(e);
    if (payload.type === "down") {
      if (payload.pointerType === "mouse" && payload.button !== 0) return;
      try { canvas.focus({ preventScroll: true }); } catch (_) { /* window keys still land */ }
      activePointers.set(payload.pointerId,
        { x: payload.x, y: payload.y, pointerType: payload.pointerType });
      try {
        canvas.setPointerCapture?.(e.pointerId);
        provenance.pointerCapture.acquired++;
      } catch (_) { /* pointer not capturable; window up/cancel fallback still applies */ }
      provenance.inputEvents.pointerDown++;
    } else if (payload.type === "up" || payload.type === "cancel") {
      if (!activePointers.delete(payload.pointerId)) return;
      releaseCapture(payload.pointerId);
      if (payload.type === "up") provenance.inputEvents.pointerUp++;
      else provenance.inputEvents.pointerCancel++;
    } else {
      // Move only belongs to a pointer that went down on this canvas: stray
      // hovering must never be interpreted as steering.
      if (!activePointers.has(payload.pointerId)) return;
      const last = activePointers.get(payload.pointerId);
      last.x = payload.x; last.y = payload.y;
      provenance.inputEvents.pointerMove++;
    }
    provenance.pointerCapture.active = activePointers.size;
    setStage(`input:pointer:${payload.action}`);
    provenance.inputEvents.pointer++;
    try { runtime.dispatchPointer(payload); }
    catch (err) { log(`dispatchPointer error: ${err.message || err}`); }
  }
  function cancelActivePointers(reason) {
    if (typeof runtime.dispatchPointer !== "function" || !activePointers.size) return;
    setStage(`input:cancel:${reason}`);
    for (const [pointerId, pos] of activePointers) {
      provenance.inputEvents.pointer++;
      provenance.inputEvents.pointerCancel++;
      try {
        runtime.dispatchPointer({
          type: "cancel", action: "CANCEL", pointerId,
          pointerType: pos.pointerType || "mouse", x: pos.x, y: pos.y, pressure: 0,
          reason, timeStamp: performance.now(),
        });
      } catch (err) { log(`dispatchPointer(cancel) error: ${err.message || err}`); }
      releaseCapture(pointerId);
    }
    activePointers.clear();
    provenance.pointerCapture.active = 0;
  }
  function onLostCapture(e) {
    // Browser revoked capture (e.g. OS gesture): never leave a stuck down.
    if (!activePointers.has(e.pointerId)) return;
    provenance.pointerCapture.lost++;
    cancelActivePointers("lostpointercapture");
  }
  function forwardKey(e) {
    if (ignoreRepeatedEscape(e)) {
      e.preventDefault();
      return;
    }
    const modified = isModifiedKeyEvent(e);
    if (modified) {
      // Modifier combinations are ordinary menu shortcuts: release any held
      // movement, then forward the key normally (never as captured WASD).
      desktopControls?.releaseKeys?.(e.timeStamp, 'modifier');
    }
    // WASD/arrows steer via the virtual D-pad contact whenever the scene is
    // presenting, regardless of pointer lock or which element (body, button,
    // canvas) holds focus: this listener is window-level, so keys reach here
    // anyway, and forwarding them raw as Android keys does not move the
    // in-game D-pad. Pointer lock remains required only for mouse aim/fire.
    // Real text inputs (none in the game UI) keep their keys untouched.
    const target = e.target;
    const inTextInput = !!target && (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" || target.tagName === "SELECT" ||
      target.isContentEditable);
    if (!modified && !inTextInput && desktopControls?.isKey?.(e.code) &&
        provenance.presents > 0 && !stopped && !runtime.stats?.disposed) {
      e.preventDefault();
      if (e.repeat) return; // held contact stays down until keyup/blur cleanup
      if (e.type === "keydown") {
        if (!desktopControls.active) desktopControls.enable();
        desktopControls.keyDown(e.code, e.timeStamp);
      } else {
        desktopControls.keyUp(e.code, e.timeStamp);
      }
      return;
    }
    if (e.code === "Escape") {
      if (e.type === "keydown") {
        // Ordinary press outside capture owns its keyup (Android BACK).
        escapeGate.keydown(captureRequested);
        if (captureRequested) {
          cleanupDesktop("escape");
          e.preventDefault();
          return;
        }
      } else if (!escapeGate.keyup()) {
        // Unpaired keyup (browser consumed the down, or lock dropped first).
        e.preventDefault();
        return;
      }
    }
    if (e.code === "Space" && !inTextInput && provenance.presents > 0)
      e.preventDefault(); // stop page scroll / focused-button activation
    if (typeof runtime.dispatchKey !== "function") return;
    setStage(`input:key:${keyEvent(e).action}`);
    provenance.inputEvents.key++;
    try { runtime.dispatchKey(keyEvent(e)); }
    catch (err) { log(`dispatchKey error: ${err.message || err}`); }
  }
  for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"])
    canvas.addEventListener(type, forwardPointer);
  // Up/cancel on the window covers a pointer released outside the canvas when
  // setPointerCapture was unavailable; WeakSet prevents duplicate delivery.
  for (const type of ["pointerup", "pointercancel"])
    window.addEventListener(type, forwardPointer);
  canvas.addEventListener("lostpointercapture", onLostCapture);
  for (const type of ["keydown", "keyup"])
    window.addEventListener(type, forwardKey);

  // Audio may only start inside a real user gesture, so the sink is created
  // (and the AudioContext resumed) on the first pointerdown/keydown and never
  // before.  Without a gesture the ring buffer still records PCM and the
  // engine keeps mixing; there is simply no output device yet.
  let audioGestureDone = false;
  function resumeAudioOnGesture(kind) {
    if (audioGestureDone) return;
    audioGestureDone = true;
    window.removeEventListener("pointerdown", onAudioGesture, true);
    window.removeEventListener("keydown", onAudioGesture, true);
    if (typeof runtime?.resumeAudio !== "function") return;
    Promise.resolve(runtime.resumeAudio()).then((ok) => {
      const audio = window.__PB_STATIC.audio;
      log(`audio resume (${kind}) -> ${ok ? "running" : "not running"}` +
        (audio && audio.state ? `; state=${audio.state}` : ""));
    }).catch((err) => log(`audio resume failed: ${err.message || err}`));
  }
  function onAudioGesture(e) { resumeAudioOnGesture(e.type); }
  window.addEventListener("pointerdown", onAudioGesture, true);
  window.addEventListener("keydown", onAudioGesture, true);
  window.addEventListener("blur", () => {
    cancelActivePointers("blur");
    escapeGate.clear();
    cleanupDesktop("blur");
  });
  // ?pumpTimer=1 (opt-in, default OFF): step-quiescent timer pump (F5
  // phase 1). Only the trigger moves out of frame(); runtime.pumpAudio()
  // itself is unchanged. The 12 ms poll skips while a runtime.step() slice
  // is in flight (`stepping` -- declared here so this gate and frame() share
  // one flag) and retries after ~4 ms, so the guest callback never fires
  // mid-step but no longer waits for the next rAF after settle. Suspended
  // while hidden (pending tick cleared, no ticks at all), resumed on
  // visible by the visibilitychange handler below, and stopped for good
  // when stopped / context-lost / disposed. Never starts when audio is
  // disabled (?audio=0), preserving that contract.
  let stepping = false;
  let pumpTimerId = null;
  let pumpTimerSuspended = false;
  const pumpTimerStats = { ticks: 0, calls: 0, skippedStepping: 0, skippedHidden: 0, errors: 0 };
  function pumpTimerTerminal() {
    return stopped || provenance.webglContextLost || !!runtime?.stats?.disposed;
  }
  function schedulePumpTimer(delayMs) {
    if (!PUMP_TIMER || !AUDIO_ENABLED || pumpTimerSuspended || pumpTimerId != null) return;
    if (pumpTimerTerminal()) return;
    pumpTimerId = setTimeout(pumpTimerTick, delayMs);
  }
  function pumpTimerTick() {
    pumpTimerId = null;
    if (pumpTimerTerminal()) return; // terminal: chain ends, never rescheduled
    pumpTimerStats.ticks++;
    if (pumpTimerSuspended || document.hidden) {
      pumpTimerStats.skippedHidden++;
      pumpTimerSuspended = true; // the visible transition restarts the chain
      return;
    }
    if (stepping) {
      pumpTimerStats.skippedStepping++;
      schedulePumpTimer(4);
      return;
    }
    if (typeof runtime?.pumpAudio === "function") {
      pumpTimerStats.calls++;
      try { runtime.pumpAudio(); }
      catch (err) { pumpTimerStats.errors++; log(`pumpAudio (timer) error: ${err.message || err}`); }
    }
    schedulePumpTimer(12);
  }
  function startPumpTimer() {
    if (!PUMP_TIMER) return;
    if (!AUDIO_ENABLED) { log("audio pump timer: not started (?audio=0)"); return; }
    if (typeof runtime?.pumpAudio !== "function") return;
    provenance.pumpTimer = pumpTimerStats;
    pumpTimerSuspended = document.hidden;
    log("audio pump timer: ?pumpTimer=1 step-quiescent 12ms poll (pump removed from frame())");
    schedulePumpTimer(12);
  }
  function suspendPumpTimer() {
    pumpTimerSuspended = true;
    if (pumpTimerId != null) { clearTimeout(pumpTimerId); pumpTimerId = null; }
  }
  function resumePumpTimer() {
    pumpTimerSuspended = false;
    schedulePumpTimer(12);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      suspendPumpTimer(); // ?pumpTimer=1 chain halts while hidden (no ticks)
      cancelActivePointers("hidden");
      escapeGate.clear();
      cleanupDesktop("hidden");
      // Bundled music must not keep playing in a background tab.  The bridge
      // remembers whether it was playing (and where), without rewinding.
      try { runtime?.music?.pauseForBackground?.(); }
      catch (err) { log(`music pause (hidden) failed: ${err?.message || err}`); }
      if (!stopped && typeof runtime?.saveState === "function") {
        runtime.saveState().catch((err) => log(`saveState (hidden) failed: ${err?.message || err}`));
      }
    } else if (!stopped) {
      resumePumpTimer(); // ?pumpTimer=1 chain restarts (no-op if already running)
      // Visible again.  Resume the Web Audio sink first (it may have been
      // suspended while hidden; only if a gesture ever unlocked it), then
      // restore music only if it was playing before the hide -- the bridge
      // no-ops for stopped/idle music and never starts it here.  Visibility
      // is not a user gesture, so a blocked play() still waits for one.
      if (audioGestureDone && typeof runtime?.resumeAudio === "function") {
        Promise.resolve(runtime.resumeAudio()).catch((err) =>
          log(`audio resume (visible) failed: ${err?.message || err}`));
      }
      try {
        const resumed = runtime?.music?.resumeFromBackground?.();
        if (resumed?.resumed) log("music resumed (visible)");
      } catch (err) { log(`music resume (visible) failed: ${err?.message || err}`); }
    }
  });
  // WebGL context loss (GPU reset / resource pressure): the browser may fire
  // "restored", but every guest shader/program/buffer/texture created before
  // the loss is invalid and this page does not re-initialise the guest, so
  // rendering cannot honestly recover in place.  Fail cleanly instead of
  // stepping a broken scene or claiming recovery: stop stepping, release
  // input/capture, pause music, best-effort save, and tell the user to reload.
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault(); // lets the browser fire "restored"; not a recovery
    provenance.webglContextLost = true;
    stopped = true;
    setStatus("WEBGL CONTEXT LOST — reload the page to recover", "bad");
    setStage("failed: webgl-context-lost");
    log("WebGL context lost: guest GL state is invalid and is NOT rebuilt " +
      "by this page; reload required to recover");
    cancelActivePointers("webgl-context-lost");
    escapeGate.clear();
    cleanupDesktop("webgl-context-lost");
    try { runtime?.music?.pauseForBackground?.(); }
    catch (err) { log(`music pause (webgl-context-lost) failed: ${err?.message || err}`); }
    if (typeof runtime?.saveState === "function") {
      runtime.saveState().catch((err) => log(`saveState (webgl-context-lost) failed: ${err?.message || err}`));
    }
  });
  canvas.addEventListener("webglcontextrestored", () => {
    provenance.webglContextRestored = true;
    // Honest no-op: the restored context has none of the guest's objects.
    // Do not resume stepping, input or music as if nothing happened.
    log("WebGL context restored by browser, but guest GL objects were NOT " +
      "rebuilt and the guest was not re-initialised; reload required to recover");
    setStage("failed: webgl-context-lost");
  });
  // Immediate-unload save race (S2): saveState() cannot complete inside an
  // unload handler. It awaits JSPI microtasks plus a MessageChannel
  // macrotask that wakes the guest game thread (the serializer's
  // synchronous localStorage write happens only after that resume;
  // measured saveState() latency here is ~5-20 ms while the page stays
  // alive). A real reload/close tears the JS context down before that
  // macrotask normally runs -- headless probe evidence: pbvfs absent in
  // the next document after a pagehide/beforeunload-triggered save,
  // present only when the handler was given event-loop turns. So:
  // (1) kick off best-effort on beforeunload/pagehide (occasionally wins
  // when navigation prep grants turns), and (2) debounce-save while
  // visible after input activity settles, so guest state is usually
  // already persisted before any unload arrives. Changes made inside
  // the debounce window before an immediate unload remain losable --
  // that limitation is asserted, not hidden, by
  // wasm_translator/test_pagehide_save.mjs.
  const IDLE_SAVE_MS = 1500;
  let idleSaveTimer = null;
  function kickUnloadSave() {
    if (!stopped && typeof runtime?.saveState === "function") {
      runtime.saveState().catch(() => {});
    }
  }
  function scheduleIdleSave() {
    if (document.hidden) return; // visibilitychange(hidden) already saves
    if (idleSaveTimer) clearTimeout(idleSaveTimer);
    idleSaveTimer = setTimeout(() => {
      idleSaveTimer = null;
      if (!document.hidden) kickUnloadSave();
    }, IDLE_SAVE_MS);
  }
  window.addEventListener("pointerup", scheduleIdleSave);
  window.addEventListener("keydown", scheduleIdleSave);
  window.addEventListener("beforeunload", kickUnloadSave);
  window.addEventListener("pagehide", kickUnloadSave);
  canvas.tabIndex = 0;
  log("pointer capture + down/move/up/cancel + key listeners wired (touch-action:none)");

  // Explicit desktop opt-in for mouse aim/fire (pointer lock); the WASD steer
  // contact is additionally allowed without lock (see forwardKey). Aim/fire
  // virtual contacts still require captureActive(); releases always pass so a
  // contact can never stick down when capture ends.
  function desktopDispatch(payload) {
    if (!runtime || typeof runtime.dispatchPointer !== "function") return false;
    if (stopped || runtime.stats?.disposed) return false;
    const release = payload.type === "up" || payload.type === "cancel";
    const isSteer = payload.pointerId === VIRTUAL_IDS.move;
    if (!release && !isSteer && !captureActive()) return false;
    // desktop_controls.mjs emits contacts in fixed 1920x1080 reference
    // coordinates, but the guest input bridge is sized to the ACTUAL canvas
    // backing (canvas.width/height). At any other backing (Retina
    // 3760x2116, ?resScale=0.55 -> 1280x720, governor pending scale on next
    // boot) unscaled D-pad/aim/fire points land on the wrong guest pixels
    // and WASD steering misses the stick. Rescale to backing pixels at this
    // single dispatch seam (covers WASD and gamepad contacts alike).
    const scaled = (canvas.width !== 1920 || canvas.height !== 1080) &&
        Number.isFinite(payload.x) && Number.isFinite(payload.y)
      ? { ...payload,
          x: Math.round(payload.x * canvas.width / 1920),
          y: Math.round(payload.y * canvas.height / 1080) }
      : payload;
    try {
      runtime.dispatchPointer(scaled);
      return true;
    } catch (err) {
      log(`desktop dispatchPointer error: ${err && err.message ? err.message : err}`);
      return false;
    }
  }
  desktopControlsInstance = desktopControls = createDesktopControls({
    dispatch: desktopDispatch,
  });
  const desktopButton = document.getElementById("desktop-controls");
  function syncDesktopButton() {
    if (!desktopButton) return;
    const on = captureActive();
    desktopButton.textContent = on ? "Disable mouse + WASD" : "Enable mouse + WASD";
    desktopButton.classList.toggle("active", on);
    desktopButton.setAttribute("aria-pressed", String(on));
  }
  // Single cleanup path for lock loss, blur, faults, Escape and button toggle.
  function cleanupDesktop(reason) {
    if (!desktopControls || cleaningCapture) return;
    cleaningCapture = true;
    lockGeneration++;
    const now = performance.now();
    desktopControls.disable(now, reason); // emits releases before the gate closes
    captureRequested = false;
    if (document.pointerLockElement === canvas) {
      try { document.exitPointerLock?.(); } catch (_) { /* already released */ }
    }
    syncDesktopButton();
    cleaningCapture = false;
    log(`desktop capture released (${reason}); normal menu/touch input restored`);
  }
  onFault = (phase) => cleanupDesktop(`fault:${phase}`);
  if (desktopButton) {
    desktopButton.hidden = false; // revealed only after boot
    desktopButton.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (captureActive()) { cleanupDesktop("button"); return; }
      if (!desktopControls || stopped || typeof canvas.requestPointerLock !== "function") {
        log("desktop capture unavailable: pointer lock is not supported");
        return;
      }
      captureRequested = true;
      const generation = ++lockGeneration;
      let request;
      try {
        // Pointer lock does not move keyboard focus. Leave the toolbar button
        // so Enter/Space cannot toggle capture while the game receives keys.
        try { desktopButton.blur(); } catch (_) { /* focus move below still applies */ }
        canvas.focus({ preventScroll: true });
        request = canvas.requestPointerLock();
      }
      catch (err) {
        captureRequested = false;
        log(`pointer lock request failed: ${err.message || err}`);
        cleanupDesktop("lock-failed");
        return;
      }
      const onLocked = () => {
        // Single confirmation path is pointerlockchange; here we only discard a
        // lock that resolves after a cleanup, fault or newer request.
        if (!captureRequested || generation !== lockGeneration || stopped ||
            document.pointerLockElement !== canvas) {
          if (document.pointerLockElement === canvas) {
            try { document.exitPointerLock?.(); } catch (_) { /* ignored */ }
          }
        }
      };
      if (request && typeof request.then === "function") {
        request.then(onLocked, (err) => {
          log(`pointer lock rejected: ${err && err.message ? err.message : err}`);
          if (generation === lockGeneration) cleanupDesktop("lock-rejected");
        });
      } else {
        onLocked();
      }
    });
  }
  document.addEventListener("pointerlockerror", () => {
    cleanupDesktop("lock-error");
  });
  document.addEventListener("pointerlockchange", () => {
    if (document.pointerLockElement !== canvas) {
      if (captureRequested || (desktopControls && desktopControls.active))
        cleanupDesktop("lock-lost");
      return;
    }
    if (!captureRequested || stopped) {
      try { document.exitPointerLock?.(); } catch (_) { /* ignored */ }
      return;
    }
    cancelActivePointers("pointer-lock"); // release pre-existing menu/touch contacts
    escapeGate.clear();
    desktopControls.enable();
    syncDesktopButton();
    requestAnimationFrame(() => {
      if (captureActive()) desktopControls.armFire();
    });
  });
  document.addEventListener("mousemove", (e) => {
    if (!captureActive() || (!e.movementX && !e.movementY)) return;
    desktopControls.aim(e.movementX || 0, e.movementY || 0, e.timeStamp);
  });
  document.addEventListener("mousedown", (e) => {
    if (!captureActive() || e.target !== canvas) return;
    if (e.button === 0) desktopControls.fireDown(e.timeStamp);
    else if (e.button === 2) desktopControls.aimDown(e.timeStamp);
    else return;
    e.preventDefault();
  });
  document.addEventListener("mouseup", (e) => {
    if (!captureActive()) return;
    if (e.button === 0) desktopControls.fireUp(e.timeStamp);
    else if (e.button === 2) desktopControls.aimUp(e.timeStamp);
  });
  document.addEventListener("contextmenu", (e) => {
    if (captureActive()) e.preventDefault();
  });
  syncDesktopButton();

  // ---- Gamepad -----------------------------------------------------------
  // Polled independently of pointer lock, but every emitted contact is gated by
  // captureActive(): a pad can never steer the menus. Start requests the same
  // mouse+WASD capture the toolbar button owns, so there is one capture path.
  const gamepadControls = createGamepadControls({
    controls: desktopControls,
    isActive: captureActive,
    requestActivation: () => { if (desktopButton && !captureActive()) desktopButton.click(); },
    log,
  });
  window.__PB_STATIC.gamepad = gamepadControls;
  gamepadControls.start();
  log(`gamepad controls: ${gamepadControls.status.supported ? "polling" : "API unavailable"}`);

  // Continuous stepping keeps the JSPI runtime progressing; presentation is
  // still signalled only by real guest EGL swaps through onPresent. step() is
  // async (JSPI can suspend for thousands of ticks): only one slice may be in
  // flight, and the next rAF is scheduled only after it settles.
  // (`stepping` itself is declared above, next to the pump-timer gate.)
  async function frame() {
    if (stopped || stepping) return;
    stepping = true;
    let healthy = true;
    try {
      if (typeof runtime.step === "function") {
        await runtime.step({ budget: STEP_BUDGET });
        provenance.steps++;
        healthy = checkRuntimeHealth(runtime.stats);
      }
      // Drive the guest buffer-queue completion callback so the engine's mixer
      // refills its OpenSL queue.  The runtime paces itself from the real
      // buffer duration (23.2 ms for 4096 bytes at 44.1 kHz/16-bit/stereo), so
      // calling it every frame does not mean pumping every frame.  It is a
      // hard-guarded shell: it never throws and disables itself on a fault.
      // NOTE (F5 phase 1): a prior ungated timer pump was tried and reverted
      // in the FPS optimization pass (no measured gain, in-match audio tails
      // degraded; see docs/verification/FPS_OPTIMIZATION_IMPLEMENTATION.md).
      // Two trigger modes, pumpAudio() itself unchanged in both:
      //  - default (OFF): pumped here, after step() settles (rAF/settle-gated).
      //  - ?pumpTimer=1: removed from frame(); the step-quiescent 12 ms timer
      //    above is the only trigger -- it skips while `stepping`, so the
      //    guest callback still never fires mid-step, but pumping no longer
      //    waits for the next rAF after settle.
      if (!PUMP_TIMER && typeof runtime.pumpAudio === "function") {
        try { runtime.pumpAudio(); } catch (err) { log(`pumpAudio error: ${err.message || err}`); }
      }
    } catch (err) {
      recordRuntimeError("step()", err);
      healthy = false;
    } finally {
      stepping = false;
    }
    if (healthy && !stopped) requestAnimationFrame(frame);
  }
  if (!NO_STEP) {
    requestAnimationFrame(frame);
    startPumpTimer(); // after BOOT OK (above); no-op unless ?pumpTimer=1
  } else log("diagnostic noStep=1: engine step loop disabled");
}

start().catch((err) => fail("unhandled startup", err));
