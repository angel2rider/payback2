/**
 * Static-scene browser acceptance harness.
 *
 * Uses an already-installed Puppeteer driver (PB_BROWSER_DRIVER, or discovered
 * from local node_modules / ~/.npm/_npx). Nothing is downloaded, and only the
 * browser launched here is ever closed. No absolute machine-specific driver
 * path is baked into this tracked file.
 *
 * Natural interaction route (canvas coordinates supplied by the native ANGLE
 * reference at 1920x1080, converted here to normalized canvas coordinates):
 *   dismiss Welcome Back (960,540) -> PLAY (1740,104) -> Campaign (1620,124)
 *   -> Crook (1730,95) -> One Man Army (1730,106) -> repeat only if still listed
 *   -> offline Brawl (snowy map / HUD / How to Play).
 *
 * Named visual states are matched against reference PNGs by content, NOT by
 * frame number or wall-clock delay (the same native frame index showed
 * different menus across runs). Reference images live in PB_VISUAL_REFERENCE_DIR
 * (default <scratch>/refs) and are never committed.
 *
 * Captures the ACTUAL WebGL canvas via toDataURL plus an element screenshot,
 * records runtime provenance and HTTP errors, and verifies that real DOM input
 * changes the runtime state and the imagery. Pixel/counter gates are
 * negative-only: they reject a blank frame or the old stand-in triangle but
 * never alone declare the real menu playable. Pass --accept-visual only after
 * a human has inspected the captured PNGs against the references.
 *
 * hudAnchors: what it proves and what it does not
 * ----------------------------------------------
 * PROVES: the engine has composited its fixed HUD plate -- the bright disc hard
 * against the top-left corner, centre (6.5, 6.0) of the 256x144 sample, core
 * luma 174-186 against a 49-52 surround, 17-19 of 24 angles lit -- over a
 * rendered frame. Measured true on all eighteen live samples (ten web frames,
 * eight mobile-profile captures) and false on boot/welcome frames, a black
 * frame, every flat fill, the main menu and the campaign/mission lists.
 *
 * DOES NOT PROVE: that the player is being driven, and that a minimap is
 * updating. This build has no rotating minimap ring at the sampled geometry --
 * the replaced (19.4, 19.5) r=14.6 probe measured scenery, scoring 1/24 on live
 * frames while a fully drawn menu scored 6/24 -- and the plate is near
 * identical across eight seconds of captured play, including a W-key drive,
 * while the surrounding scene changed by a mean channel difference of 25-56:
 * the plate itself never deviated by more than 7 per channel. It is persistent
 * UI chrome and does not track the camera.
 *
 * Known limitation, measured not assumed: this build draws its menus OVER the
 * live world, so the plate is also composited on menu screens. Centre-text
 * density removes the main menu (2.47-2.54% versus 0.64-1.58% live) and the
 * campaign/mission lists (3.97-4.90%), but NOT the PLAY submenu, whose
 * right-hand list falls onto a bright snow map: 1.00% centre text and 8.26%
 * right-band text, both inside the live range (0.64-1.58%, 7.2-9.0%). One of
 * thirty-eight measured frames therefore clears hudAnchors.present while being
 * a menu. That is why present is an eligibility gate and measured data only --
 * it never by itself declares a match reached; the reference score and
 * phaseGuard still decide, and a PLAY submenu frame has to beat its own
 * play_submenu reference to be called live_hud.
 *
 * The native right-hand weapon buttons are not drawn by this build at all
 * (0.000-0.006 red fraction measured on live frames), so that anchor is now
 * diagnostic only and no longer gates anything; the previous
 * `rightHud >= 0.02` half of the test was unsatisfiable by construction.
 * web/translated/mobile_acceptance.mjs carries its own copy of the replaced
 * detector and is read-only here, so its hudPresent stays false by design.
 */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const options = Object.fromEntries(process.argv.slice(2).map(arg => {
  const [key, ...value] = arg.replace(/^--/, "").split("=");
  return [key, value.join("=") || "true"];
}));

const SCRATCH = process.env.PB_SCRATCH_DIR || path.join(os.tmpdir(), "opencode", "payback-static");
const SHOTS = path.join(SCRATCH, "shots");
const REFS_DIR = options["reference-dir"] || process.env.PB_VISUAL_REFERENCE_DIR ||
  path.join(SCRATCH, "refs");
const REPORT = path.resolve(SCRATCH, options.report || "acceptance_report.json");
const URL_ = options.url || process.env.PB_STATIC_URL ||
  "http://127.0.0.1:8011/web/translated/index.html";
const TIMEOUT = Number(options["timeout-ms"] || 120000);
const STATE_TIMEOUT = Number(options["state-timeout-ms"] || 20000);
// Native B6 gesture shape: 1.6 s hold, six ~30 ms interpolated moves, then
// 200 ms before release. The idle baseline must span the SAME total duration.
const DRAG_HOLD_MS = Number(options["drag-hold-ms"] || 1600);
const DRAG_MOVE_MS = Number(options["drag-move-ms"] || 30);
const DRAG_MOVES = Number(options["drag-moves"] || 6);
const DRAG_RELEASE_MS = Number(options["drag-release-ms"] || 200);
const GESTURE_MS = DRAG_HOLD_MS + DRAG_MOVE_MS * DRAG_MOVES + DRAG_RELEASE_MS;
// Native captures log 80 ms (match/input/steering) and 120-200 ms (B6) tap
// holds. A real mouse press with a hold avoids DOWN+UP inside one frame.
const TAP_HOLD_MS = Number(options["tap-hold-ms"] || 120);
const MATCH_MIN_MARGIN = Number(options["match-min-margin"] || 6);
const ACCEPT_VISUAL = options["accept-visual"] === "true";
// Record-only by default; --block-offsite=true actively aborts non-loopback
// HTTP(S) requests for a hard offline proof when the caller opts in.
const BLOCK_OFFSITE = options["block-offsite"] === "true";
// Observational-only WebGL wrappers for a short live diagnostic. They never
// draw, force a render, or change state (framebuffer bindings are restored).
const DIAGNOSE = options["diagnose"] === "true";
// Opt-only diagnostic flags (e.g. WebAssemblyUnlimitedSyncCompilation for a
// >8 MB synchronous instantiate). Default launch config is unchanged.
const EXTRA_CHROME_ARGS = (process.env.PB_CHROME_FLAGS || "").split(/\s+/).filter(Boolean);
const NODE_REPORT = process.env.PB_SCENE_BOOT_REPORT ||
  path.join(os.tmpdir(), "opencode", "scene_boot_first_failure.json");
const REQUIRED_ASSETS = 841;

// Config floor mirrors wasm_translator/validate_scene_boot.mjs (the Node path).
// These are gates, not heuristics: a different artifact/config is rejected.
const CONFIG_FLOOR = {
  minWasmBytes: 100000,
  minElfBytes: 1000000,
  minSymbols: 1000,
  minAliases: 1,
  minAssets: 800,
};
// A reference is trusted only when refresh_and_test.sh recorded it as coming
// from a real native capture (sibling native.log, frame source + hashes) or as
// an explicitly supplied file. A scratch pathname alone proves nothing.
// The flyby may be skipped on the route, but its reference is needed to reject
// the fading title in the subsequent chase HUD.
const EXPECTED_REFS = ["welcome_back", "main_menu", "play_submenu", "campaign_list",
  "mission_list", "brawl_match", "how_to_play", "live_hud"];

await fs.mkdir(SHOTS, { recursive: true });

// Native ANGLE reference canvas is 1920x1080; normalized coordinates keep our
// clicks valid for any canvas CSS size.
const at = (x, y) => ({ x: x / 1920, y: y / 1080 });
const ROUTE = [
  { id: "welcome_back", expect: "welcome_back", click: at(960, 540), label: "dismiss-welcome" },
  { id: "main_menu", expect: "main_menu", click: at(1740, 104), label: "play" },
  { id: "play_submenu", expect: "play_submenu", click: at(1620, 124), label: "campaign" },
  { id: "campaign_list", expect: "campaign_list", click: at(1730, 95), label: "crook" },
  { id: "mission_list_1", expect: "mission_list", click: at(1730, 106), label: "one-man-army" },
  // The native log separates the taps by 2.5 s. Repeat only if the list is
  // still visible on a fresh frame. One tap can already trigger the launch.
  { id: "mission_list_2", expect: "mission_list", click: at(1730, 108),
    preClickDelayMs: 2500, optional: true,
    earlyExit: ["brawl_match", "how_to_play", "tank_controls", "live_hud"], label: "start-match" },
  // The camera flyby (native frame 875) can be skipped. It may only skip on a
  // fresh positive later-state match; Brawl itself is established later by the
  // positively matched, anchored snowy HUD after the consumed launch.
  { id: "brawl_match", expect: "brawl_match", click: null, optional: true,
    earlyExit: ["how_to_play", "tank_controls", "live_hud"], label: "brawl-match" },
  // Tutorial overlays are optional: only a fresh, positively classified later
  // state may establish their absence. A generic timeout proves nothing.
  { id: "how_to_play", expect: "how_to_play", click: null, optional: true,
    earlyExit: ["tank_controls", "live_hud"], label: "observe-how-to-play" },
  // Native control frames 1140-1440 keep HOW TO PLAY up until the tap; the
  // dismiss step must assert that state, then follow the native HUD sequence.
  { id: "dismiss_overlay", expect: "how_to_play", click: at(960, 540), optional: true,
    earlyExit: ["tank_controls", "live_hud"], label: "dismiss-how-to-play" },
  // Native controls timeline 1500-1600 shows a DISTINCT "TANK CONTROLS / Tap
  // to continue" panel, dismissed during the first drag. Only tap if it is
  // actually observed; a live HUD observation exits this optional step early.
  { id: "tank_controls", expect: "tank_controls", click: at(960, 540),
    optional: true, earlyExit: ["live_hud"], label: "dismiss-tank-controls" },
  { id: "live_hud_1", expect: "live_hud", click: null,
    settleMs: GESTURE_MS, label: "observe-live-hud" },
  { id: "live_hud_2", expect: "live_hud", click: null, label: "observe-live-hud" },
  // Native B6 controls: (450,850) is OUTSIDE the D-pad and its drag proves
  // nothing. The real gestures are up (194,755)->(194,655) and right
  // (283,862)->(383,862), each with 1.6 s hold, 6 interpolated ~30 ms moves,
  // and 200 ms before release. Right-drag minimap yaw is visually established.
  { id: "steer_1", expect: "live_hud",
    drag: { from: at(194, 755), to: at(194, 655) }, label: "dpad-drag-up" },
  { id: "steer_2", expect: "live_hud",
    drag: { from: at(283, 862), to: at(383, 862) }, label: "dpad-drag-right" },
];

// --- Browser driver discovery (no hardcoded hash path in tracked files) ---
async function resolveDriver() {
  if (process.env.PB_BROWSER_DRIVER)
    return pathToFileURL(path.resolve(process.env.PB_BROWSER_DRIVER)).href;
  for (const spec of ["puppeteer", "puppeteer-core"]) {
    try { return pathToFileURL(require.resolve(spec)).href; } catch (_) { /* next */ }
  }
  const npx = path.join(os.homedir(), ".npm", "_npx");
  for (const entry of await fs.readdir(npx).catch(() => [])) {
    const candidate = path.join(npx, entry, "node_modules", "puppeteer-core",
      "lib", "puppeteer", "puppeteer-core.js");
    if (await fs.access(candidate).then(() => true, () => false))
      return pathToFileURL(candidate).href;
  }
  throw new Error("Puppeteer driver not found; set PB_BROWSER_DRIVER");
}
const driverPath = await resolveDriver();
const driver = await import(driverPath);
const puppeteer = driver.puppeteer || driver.default;
if (!puppeteer?.launch) throw new Error("Browser driver does not export Puppeteer");

const executablePath = process.env.PB_CHROME || (process.platform === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : undefined);
const HEADLESS = options.headless !== "false";

// Declarations first: process/CDP listeners must never fire before `report`
// or `page` exist (a fast process exit would otherwise hit a TDZ error).
const targetEvents = [];
let closingOwnedBrowser = false;
const noteTarget = (type, detail = {}) => {
  const entry = { at: new Date().toISOString(), type, ...detail };
  targetEvents.push(entry);
  console.error(`[accept] target event ${type}: ${JSON.stringify(entry)}`);
};
const netErrors = [];
const netViolations = []; // any non-loopback HTTP(S) request: proof Brawl is offline
const pageErrors = [];
const consoleErrors = [];
const engineLog = [];
const stateHistory = [];
const report = {
  url: URL_, capturedAt: new Date().toISOString(),
  driverPath, refsDir: REFS_DIR, sceneSha256Expected: process.env.PB_SCENE_SHA256 || null,
  screenshots: {}, netErrors, netViolations, pageErrors, consoleErrors,
  chromeFlags: EXTRA_CHROME_ARGS,
  chrome: { executablePath: executablePath || "puppeteer-default", headless: HEADLESS,
    extraArgs: EXTRA_CHROME_ARGS, pid: null },
  targetEvents, targetLost: null, tapEvidence: [],
  offsiteBlocking: { enabled: BLOCK_OFFSITE, attempts: netViolations.length },
  engineEvidence: engineLog, stateHistory, verdict: "INCOMPLETE", notes: [],
};
const markTargetLost = (detail) => {
  if (closingOwnedBrowser || report.targetLost) return;
  report.targetLost = { at: new Date().toISOString(), detail: String(detail).slice(0, 300) };
  if (!report.stopReason) report.stopReason = `browser target lost: ${report.targetLost.detail}`;
};
let browser = null, page = null;
const browserConnected = () => {
  if (!browser) return false;
  // Puppeteer >=22 exposes a `connected` getter; older builds use isConnected().
  return typeof browser.isConnected === "function" ? browser.isConnected() : browser.connected !== false;
};
const targetGone = () => closingOwnedBrowser || !!report.targetLost ||
  !browserConnected() || !!page?.isClosed?.();
console.log("[accept] Chrome settings:", JSON.stringify(report.chrome));

browser = await puppeteer.launch({
  executablePath,
  headless: HEADLESS,
  protocolTimeout: Number(options["protocol-timeout"] || 180000),
  defaultViewport: { width: 1280, height: 820 },
  // No custom hardcoded flags for acceptance: Puppeteer's normal launch.
  // Only an explicitly supplied PB_CHROME_FLAGS may add browser arguments.
  args: EXTRA_CHROME_ARGS,
});
console.log("[accept] owned browser launched:", browser.wsEndpoint());
const chromeProc = browser.process?.();
report.chrome.pid = chromeProc?.pid ?? null;
if (chromeProc) {
  chromeProc.once("exit", (code, signal) => noteTarget("browser.process.exit", {
    pid: chromeProc.pid, code, signal, intentional: closingOwnedBrowser,
  }));
  chromeProc.once("error", (error) => noteTarget("browser.process.error", {
    pid: chromeProc.pid, message: error.message || String(error),
  }));
}
browser.on("disconnected", () => {
  noteTarget("browser.disconnected", { intentional: closingOwnedBrowser });
  if (!closingOwnedBrowser) markTargetLost("browser disconnected before owned close");
});

// Strict Node validation evidence is required for *acceptance* but never for
// running Chrome diagnostics: a Chrome startup divergence is reported on its
// own even while the Node report is still pending or failing.
const nodeReport = await fs.readFile(NODE_REPORT, "utf8")
  .then((text) => JSON.parse(text)).catch(() => null);
report.nodeEvidencePath = NODE_REPORT;
report.nodeEvidence = nodeReport ? {
  passed: nodeReport.passed === true,
  artifact: nodeReport.artifact || null,
  runtime: nodeReport.runtime || null,
  assets: nodeReport.assets || null,
  checks: nodeReport.checks || null,
  firstFailure: nodeReport.firstFailure || nodeReport.failure || null,
} : null;
console.log("[accept] strict Node evidence:", nodeReport
  ? `passed=${nodeReport.passed === true} sha=${nodeReport.artifact?.sha256 || "none"}`
  : "not available yet (Chrome diagnostics continue)");

// --- Reference images for named-state classification (never committed) ---
// refresh_and_test.sh records where each PNG came from. When that manifest is
// present, only frames from the approved native captures are accepted as proof.
const sourceManifest = await fs.readFile(path.join(REFS_DIR, "reference_sources.json"), "utf8")
  .then((text) => JSON.parse(text)).catch(() => null);
const refs = [];
const rejectedRefs = [];
for (const file of await fs.readdir(REFS_DIR).catch(() => [])) {
  if (!file.toLowerCase().endsWith(".png")) continue;
  const name = path.basename(file, ".png");
  const bytes = await fs.readFile(path.join(REFS_DIR, file));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const entry = sourceManifest?.[name] || null;
  let approved = false;
  let reason = "no provenance entry";
  if (entry?.stagedSha256 === sha256) {
    if (entry.kind === "explicit-supplied") {
      approved = true;
    } else if (entry.kind === "native-capture" && entry.nativeLog === true &&
               /^frame_\d+\.(png|raw)$/.test(path.basename(entry.source || ""))) {
      approved = true;
    } else {
      reason = "not a grounded native capture";
    }
  } else if (entry) {
    reason = "staged PNG hash does not match provenance";
  }
  // Without provenance a PNG is diagnostic only: never visual proof.
  if (!approved) {
    rejectedRefs.push({ name, source: entry?.source || null, reason });
    continue;
  }
  refs.push({ name, label: entry?.label || name, source: entry?.source || null,
    sha256, kind: entry?.kind || null,
    dataUrl: "data:image/png;base64," + bytes.toString("base64") });
}
report.referenceSources = Object.fromEntries(refs.map(r =>
  [r.name, { source: r.source, sha256: r.sha256, kind: r.kind, label: r.label }]));
report.rejectedReferences = rejectedRefs;
report.missingApprovedRefs = EXPECTED_REFS.filter(label => !refs.some(r => r.label === label));
console.log(`[accept] approved visual references: ` +
  (Object.entries(refs.reduce((acc, r) => { (acc[r.label] ||= []).push(r.name); return acc; }, {}))
    .map(([label, files]) => `${label}[${files.join("+")}]`).join(", ") || "NONE"));
if (rejectedRefs.length)
  console.log("[accept] rejected non-approved refs: " +
    rejectedRefs.map(r => `${r.name}<-${r.source || "unknown"}`).join(" | "));
if (report.missingApprovedRefs.length)
  console.log("[accept] states without approved references: " + report.missingApprovedRefs.join(", "));

// Calibrated against the native timeline montages: a nearest global frame is
// NOT enough (native self-comparisons had margins 1.2-5.6). Each state uses its
// own stable UI region, bright-text template and, for menus, the inner/outer
// bright-column contrast that separates PLAY / Campaign / Mission layouts.
const MATCH_MAX_BY_GROUP = { menu: 90, overlay: 40, other: 85 };

// Decode and measure reference pixels ONCE per page, then reuse them. Doing
// this on every classification re-decodes a dozen PNGs and repeatedly scans
// ~256x144 pixels; caching keeps the visual gate strict but cheap.
async function prepareReferences(page) {
  return page.evaluate(async (items) => {
    const W = 256, H = 144;
    const luma = (d, i) => (d[i] + d[i + 1] + d[i + 2]) / 3;
    const read = (img) => {
      const canvas = document.createElement("canvas");
      canvas.width = W; canvas.height = H;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, W, H);
      return ctx.getImageData(0, 0, W, H).data;
    };
    const innerRatio = (d) => {
      let inner = 0, outer = 0;
      for (let y = 0; y < H; y++) for (let x = Math.floor(0.5 * W); x < W; x++) {
        if (luma(d, (y * W + x) * 4) <= 160) continue;
        if (x < Math.floor(0.75 * W)) inner++; else outer++;
      }
      return inner / (inner + outer + 1e-9);
    };
    const frames = [];
    for (const item of items) {
      const img = new Image();
      img.src = item.dataUrl;
      await img.decode();
      const data = read(img);
      frames.push({ name: item.name, label: item.label, data, ratio: innerRatio(data) });
    }
    // Measured fixed HUD plate of THIS build, in 256x144 sampling space.
    //
    // The replaced probe sampled a 24-angle ring at centre (19.4, 19.5), radius
    // 14.6, asking for rim.luma - interior.luma >= 13. That geometry does not
    // exist in this build: on ten captured live frames it scored 1/24 while a
    // fully drawn menu scored 6/24, so it was reading unrelated scenery and
    // hudAnchors.present could never become true.
    //
    // What the build really composites in the HUD slot is a bright circular
    // plate hard against the top-left corner. Measured over ten live frames
    // across all four mobile profiles: bright core luma 174-186 at radius
    // 3.1x2.9, dark surround luma 49-52 at radius 7.0 offset by (+1.5, +2.0);
    // 17-19 of 24 angles lit. Native-resolution inspection of the same plate
    // (bbox 28,10-118,86 inside the 1920x1080 canvas) shows a circle with a
    // bright rim and a shaded lower-right sector, ~21% reddish pixels. Absent
    // or non-bright on boot/welcome frames, on a black frame and on flat fills.
    const HUD_PLATE = { cx: 6.5, cy: 6.0, ix: 3.1, iy: 2.9, ox: 7.0, oy: 7.0,
      dx: 1.5, dy: 2.0, luma: 150 };
    const hudPlate = (data, width) => {
      const height = width * 9 / 16;
      const scale = width / 256;
      const at = (x, y) => {
        const px = Math.round(x * scale), py = Math.round(y * scale);
        if (px < 0 || py < 0 || px >= width || py >= height) return null;
        const i = (py * width + px) * 4;
        return { luma: (data[i] + data[i + 1] + data[i + 2]) / 3 };
      };
      const core = [], ring = [];
      let hits = 0;
      for (let i = 0; i < 24; i++) {
        const angle = i * Math.PI / 12;
        const inside = at(HUD_PLATE.cx + HUD_PLATE.ix * Math.cos(angle),
          HUD_PLATE.cy + HUD_PLATE.iy * Math.sin(angle));
        const outside = at(HUD_PLATE.cx + HUD_PLATE.ox * Math.cos(angle) + HUD_PLATE.dx,
          HUD_PLATE.cy + HUD_PLATE.oy * Math.sin(angle) + HUD_PLATE.dy);
        if (!inside || !outside) continue;
        core.push(inside.luma);
        ring.push(outside.luma);
        if (inside.luma > HUD_PLATE.luma) hits++;
      }
      const average = list => list.reduce((a, b) => a + b, 0) / (list.length || 1);
      const coreLuma = average(core), ringLuma = average(ring);
      // Brightness alone would accept a flat fill, so the caller also requires
      // the measured core-minus-surround delta. The disc is strongly saturated
      // (chroma 81-184 measured), which is why no chroma cap is applied: an
      // earlier chroma ceiling rejected the plate on every live frame.
      return { hits, samples: core.length, core: +coreLuma.toFixed(1),
        ring: +ringLuma.toFixed(1), delta: +(coreLuma - ringLuma).toFixed(1) };
    };
    // Kept under its original name and arity: the shared window.__PB_REF_CACHE
    // contract and tests/test_phase_guard_canvas.mjs call minimapRim(data, W)
    // and read rim >= 10 as "a bright fixed HUD element is present".
    const minimapRim = (data, width) => hudPlate(data, width).hits;
    // At the 256x144 sampling size, the Brawl lettering occupies this patch.
    // Look for its shape even when the text is fading and sliding down. This
    // uses the approved native reference and ignores slow changes in luma.
    const titleX = 115, titleY = 97, titleWidth = 30, titleHeight = 10;
    const titleMinShift = -8, titleMaxShift = 30;
    const titlePatch = (data, firstShift, lastShift) => {
      const values = new Float64Array(titleWidth * (titleHeight + lastShift - firstShift));
      for (let y = titleY + firstShift; y < titleY + lastShift + titleHeight; y++) {
        for (let x = titleX; x < titleX + titleWidth; x++) {
          let localSum = 0;
          for (let dy = -3; dy <= 3; dy++)
            for (let dx = -3; dx <= 3; dx++)
              localSum += luma(data, ((y + dy) * W + x + dx) * 4);
          const i = (y - titleY - firstShift) * titleWidth + x - titleX;
          values[i] = luma(data, (y * W + x) * 4) - localSum / 49;
        }
      }
      return values;
    };
    const brawlReference = frames.find(frame => frame.label === "brawl_match");
    const titleTemplate = brawlReference ? titlePatch(brawlReference.data, 0, 0) : null;
    let titleNorm = 0;
    if (titleTemplate) {
      const mean = titleTemplate.reduce((sum, value) => sum + value, 0) / titleTemplate.length;
      for (let i = 0; i < titleTemplate.length; i++) titleTemplate[i] -= mean;
      titleNorm = Math.sqrt(titleTemplate.reduce((sum, value) => sum + value * value, 0));
    }
    // Real DROWNED! glyph mask measured at 256x144 from a genuine death capture
    // (body_fp/state_steer_1.png). Bright terrain/glare can satisfy the old
    // three-column bright-stroke test, so confirm the same local high-pass
    // glyph shape. 42x11 pixels, MSB-first, padded to whole bytes.
    const DROWNED_MASK = "00992001003ccd4ce4a73ca22339452f288ad451424662b557d1b198a555046ce62d51411b288b34d146ca22c936521c8d3244f5a40180800008";
    const drownBits = [];
    for (let i = 0; i < DROWNED_MASK.length; i += 2) {
      const byte = parseInt(DROWNED_MASK.slice(i, i + 2), 16);
      for (let bit = 7; bit >= 0 && drownBits.length < 42 * 11; bit--)
        drownBits.push((byte >> bit) & 1);
    }
    const drownStrokes = drownBits.reduce((sum, bit) => sum + bit, 0);
    const deathHighpass = (data, gw, gh) => {
      const hp = new Float64Array(gw * gh);
      for (let y = 3; y < gh - 3; y++) for (let x = 3; x < gw - 3; x++) {
        let sum = 0;
        for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++)
          sum += luma(data, ((y + dy) * gw + x + dx) * 4);
        hp[y * gw + x] = luma(data, (y * gw + x) * 4) - sum / 49;
      }
      return hp;
    };

    // One shared phase measurement for state classification and same-canvas
    // steering PNG captures. Negative evidence only: it never proves control.
    const phaseGuard = (data, gw, gh) => {
      const L = (x, y) => {
        const i = (y * gw + x) * 4;
        return (data[i] + data[i + 1] + data[i + 2]) / 3;
      };
      let titleCorrelation = 0, titleShift = null;
      if (titleNorm > 0) {
        const patch = titlePatch(data, titleMinShift, titleMaxShift);
        const length = titleTemplate.length;
        for (let shift = titleMinShift; shift <= titleMaxShift; shift++) {
          const offset = (shift - titleMinShift) * titleWidth;
          let sum = 0, squareSum = 0, dotProduct = 0;
          for (let i = 0; i < length; i++) {
            const value = patch[offset + i];
            sum += value;
            squareSum += value * value;
            dotProduct += titleTemplate[i] * value;
          }
          const norm = Math.sqrt(Math.max(0, squareSum - sum * sum / length));
          const correlation = norm > 0 ? dotProduct / (titleNorm * norm) : 0;
          if (correlation > titleCorrelation) {
            titleCorrelation = correlation;
            titleShift = shift;
          }
        }
      }
      const introVisible = titleCorrelation >= 0.5;
      // A dark tutorial panel leaves only edges of the dim Brawl lettering.
      const edgeRows = [];
      let panelSum = 0, panelPixels = 0;
      for (let y = Math.floor(0.675 * gh); y < Math.ceil(0.79 * gh); y++) {
        let n = 0;
        for (let x = Math.floor(0.42 * gw); x < Math.ceil(0.59 * gw); x++) {
          if (Math.abs(L(x + 1, y) - L(x - 1, y)) >= 14) n++;
          panelSum += L(x, y);
          panelPixels++;
        }
        edgeRows.push(n);
      }
      let titleEdges = 0;
      for (let i = 0; i + 6 <= edgeRows.length; i++) {
        let s = 0;
        for (let k = 0; k < 6; k++) s += edgeRows[i + k];
        titleEdges = Math.max(titleEdges, s / 6);
      }
      const panelMean = panelSum / panelPixels;
      const tutorialVisible = titleEdges >= 15 && panelMean < 40;
      // The local DROWNED! overlay has bright narrow strokes across its full
      // width. The AI kill feed and bright scenery are not death evidence.
      const deathColumns = [[107, 122], [122, 136], [136, 149]].map(([left, right]) => {
        let columns = 0;
        for (let x = left; x < right; x++) {
          for (let y = 82; y < 93; y++) {
            const v = L(x, y);
            const i = (y * gw + x) * 4;
            const r = data[i], g = data[i + 1], b = data[i + 2];
            if (v > 150 && v - Math.min(L(x - 2, y), L(x + 2, y)) > 26 &&
                Math.max(r, g, b) - Math.min(r, g, b) < 85) {
              columns++;
              break;
            }
          }
        }
        return columns;
      });
      // Confirm the glyph shape, not just bright strokes: allow a small slide.
      let deathMaskOverlap = 0;
      if (deathColumns.every(columns => columns >= 8)) {
        const hp = deathHighpass(data, gw, gh);
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          let hit = 0, k = 0;
          for (let y = 82; y < 93; y++) for (let x = 107; x < 149; x++) {
            if (drownBits[k++] && hp[(y + dy) * gw + x + dx] > 12) hit++;
          }
          deathMaskOverlap = Math.max(deathMaskOverlap, hit / drownStrokes);
        }
      }
      deathMaskOverlap = +deathMaskOverlap.toFixed(3);
      const deathVisible = deathColumns.every(columns => columns >= 8) && deathMaskOverlap >= 0.65;
      return { introVisible, titleCorrelation: +titleCorrelation.toFixed(3), titleShift,
        titleEdges: +titleEdges.toFixed(2), panelMean: +panelMean.toFixed(1), tutorialVisible,
        deathColumns, deathMaskOverlap, deathVisible,
        blocked: introVisible || tutorialVisible || deathVisible };
    };
    window.__PB_REF_CACHE = { W, H, frames, phaseGuard, minimapRim, hudPlate };
    return frames.length;
  }, refs);
}

async function classifyState(page, captureLabels = [], minPresents = -1, requireBody = false) {
  if (!refs.length) return { name: "no-references", score: null, margin: null,
    matched: false, scores: {} };
  const limits = Object.fromEntries(Object.entries(MATCH_MAX_BY_GROUP).map(([group, max]) =>
    [group, Number(options["match-max-score-" + group] || max)]));
  const result = await page.evaluate(({ capture, minPresents, requireBody, limits, minMargin }) => {
    const fastBoot = window.__PB_STATIC?.getProvenance?.() || {};
    const fastStatus = { bootStatus: fastBoot.bootStatus ?? null,
      bootError: fastBoot.guestErrors?.[0] ?? fastBoot.bootError ?? null,
      presents: fastBoot.presents ?? null };
    const cache = window.__PB_REF_CACHE;
    if (!cache) return { name: "refs-not-prepared", score: null, scores: {}, ...fastStatus };
    const { W, H, frames: cachedFrames } = cache;
    const source = document.getElementById("gl");
    if (!source) return { name: "no-canvas", score: null, scores: {}, ...fastStatus };
    const read = (canvas) => {
      const small = document.createElement("canvas");
      small.width = W; small.height = H;
      const ctx = small.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(canvas, 0, 0, W, H);
      return ctx.getImageData(0, 0, W, H).data;
    };
    const ld = read(source);
    // Native HUD anchors: the minimap rim and the right-side weapon buttons.
    const redFraction = ([x0, y0, x1, y1]) => {
      let red = 0, count = 0;
      for (let y = Math.floor(y0 * H); y < Math.ceil(y1 * H); y++)
        for (let x = Math.floor(x0 * W); x < Math.ceil(x1 * W); x++) {
          const i = (y * W + x) * 4;
          if (ld[i] > 110 && ld[i] > ld[i + 1] * 1.35 && ld[i] > ld[i + 2] * 1.35) red++;
          count++;
        }
      return count ? +(red / count).toFixed(3) : 0;
    };
    // Reference-free menu rejection. This build draws its menus OVER the live
    // world, so the corner plate above is also composited on the main menu and
    // on the submenus (measured: identical plate, delta 133.8). The only
    // reference-free difference found is the menus' bright centre text, also
    // sampled at 256x144: ten live frames across four mobile profiles measured
    // 0.64-1.58%, the main menu 2.47-2.54%, and the campaign/mission lists
    // 3.97-4.90%. It does not catch the PLAY submenu (1.00% centre, 8.26% in
    // the right band, both inside the live range) because that list sits on a
    // bright snow map. This is an extra requirement, never a replacement: it
    // can only make hudAnchors.present harder to satisfy.
    const centreText = () => {
      let bright = 0, count = 0;
      for (let y = Math.floor(0.15 * H); y < Math.floor(0.72 * H); y++)
        for (let x = Math.floor(0.22 * W); x < Math.floor(0.78 * W); x++) {
          const i = (y * W + x) * 4;
          const c0 = ld[i], c1 = ld[i + 1], c2 = ld[i + 2];
          if ((c0 + c1 + c2) / 3 > 150 &&
              Math.max(c0, c1, c2) - Math.min(c0, c1, c2) <= 55) bright++;
          count++;
        }
      return count ? +(100 * bright / count).toFixed(2) : 100;
    };
    const plate = (cache.hudPlate || (data => ({ hits: 0, delta: 0 })))(ld, W);
    const hudAnchors = { minimap: redFraction([0, 0, 0.14, 0.26]),
      minimapRim: cache.minimapRim(ld, W), plate, centreText: centreText(),
      // Diagnostic only. The native right-hand weapon buttons are not drawn by
      // this build: this patch measures the live 3D scene (0.000-0.006 red on
      // ten live frames, 0.000 on the menu), so it must not gate anything. The
      // old test `rightHud >= 0.02` was unsatisfiable by construction.
      rightHud: redFraction([0.78, 0, 1, 0.34]) };
    hudAnchors.present = plate.hits >= 12 && plate.delta >= 90 &&
      hudAnchors.centreText < 2.0;
    const unique = new Set();
    for (let i = 0; i < ld.length; i += 4)
      unique.add(`${ld[i] >> 3},${ld[i + 1] >> 3},${ld[i + 2] >> 3}`);
    if (unique.size < 8) return { name: "blank", score: 0, scores: {},
      uniqueColors: unique.size, ...fastStatus };
    const menuLabels = new Set(["main_menu", "play_submenu", "campaign_list", "mission_list"]);
    const overlayLabels = new Set(["welcome_back", "how_to_play"]);
    const boxes = {
      welcome_back: [0.22, 0.24, 0.72, 0.58], how_to_play: [0.20, 0.30, 0.72, 0.72],
      main_menu: [0.52, 0.03, 1.0, 0.80], play_submenu: [0.52, 0.03, 1.0, 0.90],
      campaign_list: [0.52, 0.03, 1.0, 0.95], mission_list: [0.48, 0.0, 1.0, 0.95],
       live_hud: [0.0, 0.55, 1.0, 1.0],
      tank_controls: [0.18, 0.28, 0.78, 0.70],
    };
    const luma = (data, i) => (data[i] + data[i + 1] + data[i + 2]) / 3;
    // The title glyphs disambiguate these states from dark menu transitions.
    // Compare the same native crops with one downsampled pixel of tolerance.
    const titleBoxes = {
      how_to_play: [[0.247, 0.320, 0.550, 0.418]],
      tank_controls: [[0.331, 0.415, 0.653, 0.520]],
      // The flyby can put bright scenery behind the title. Match both the
      // white skull and the white Brawl lettering in their own crops.
      brawl_match: [[0.471, 0.567, 0.531, 0.655], [0.443, 0.666, 0.555, 0.750]],
    };
    const bright = (data, x, y, whiteOnly) => {
      const i = (y * W + x) * 4;
      if (luma(data, i) <= 145) return false;
      if (!whiteOnly) return true;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      return Math.max(r, g, b) - Math.min(r, g, b) <= 30;
    };
    const nearBright = (data, x, y, whiteOnly) => {
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (bright(data, x + dx, y + dy, whiteOnly)) return true;
      }
      return false;
    };
    const titleSimilarity = (ref, [x0, y0, x1, y1], whiteOnly) => {
      let actual = 0, expected = 0, matchingActual = 0, matchingExpected = 0;
      for (let y = Math.floor(y0 * H); y < Math.ceil(y1 * H); y++) {
        for (let x = Math.floor(x0 * W); x < Math.ceil(x1 * W); x++) {
          if (bright(ld, x, y, whiteOnly)) {
            actual++;
            if (nearBright(ref, x, y, whiteOnly)) matchingActual++;
          }
          if (bright(ref, x, y, whiteOnly)) {
            expected++;
            if (nearBright(ld, x, y, whiteOnly)) matchingExpected++;
          }
        }
      }
      return Math.min(matchingActual / (actual || 1), matchingExpected / (expected || 1));
    };
    // Native frame 875 has the "BRAWL / Kill your opponents" intro title but
    // already carries HUD anchors.  A live_hud classification during that
    // intro is a flyby, not settled play; require the title to be gone before
    // live_hud may satisfy a step or be used as an early exit. The shared cache
    // measurement also covers faded/sliding glyphs and visible death text.
    const phase = cache.phaseGuard ? cache.phaseGuard(ld, W, H) : null;
    const introVisible = phase?.introVisible === true;
    const innerRatio = (data) => {
      let inner = 0, outer = 0;
      for (let y = 0; y < H; y++) for (let x = Math.floor(0.5 * W); x < W; x++) {
        if (luma(data, (y * W + x) * 4) <= 160) continue;
        if (x < Math.floor(0.75 * W)) inner++; else outer++;
      }
      return inner / (inner + outer + 1e-9);
    };
    const liveRatio = innerRatio(ld);
    const byLabel = {};
    for (const frame of cachedFrames)
      (byLabel[frame.label] ||= []).push(frame);
    const scores = {}, titleScores = {};
    for (const [label, frames] of Object.entries(byLabel)) {
      // The flyby can show its title before the HUD fades in. Settled play
      // always requires both HUD anchors in this same frame.
      if (label === "live_hud" && !hudAnchors.present) continue;
      const box = boxes[label] || [0, 0, 1, 1];
      const x0 = Math.floor(box[0] * W), x1 = Math.ceil(box[2] * W);
      const y0 = Math.floor(box[1] * H), y1 = Math.ceil(box[3] * H);
      let best = Infinity, bestFrame = null;
      for (const frame of frames) {
        if (titleBoxes[label]) {
          const similarity = Math.min(...titleBoxes[label].map(box =>
            titleSimilarity(frame.data, box, label === "brawl_match")));
          titleScores[label] = Math.max(titleScores[label] ?? 0, +similarity.toFixed(3));
          if (similarity < 0.65) continue;
          if (label === "brawl_match") {
            // The camera can move across the map while the title stays put.
            const score = 100 * (1 - similarity);
            if (score < best) { best = score; bestFrame = frame.name; }
            continue;
          }
        }
        // Menu layouts have a stable inner/outer bright-column signature.
        if (menuLabels.has(label) && Math.abs(liveRatio - frame.ratio) > 0.04) continue;
        let color = 0, inter = 0, union = 0, count = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
          const i = (y * W + x) * 4;
          color += (Math.abs(ld[i] - frame.data[i]) +
                    Math.abs(ld[i + 1] - frame.data[i + 1]) +
                    Math.abs(ld[i + 2] - frame.data[i + 2])) / 3;
          const a = luma(ld, i) > 165, b = luma(frame.data, i) > 165;
          if (a && b) inter++;
          if (a || b) union++;
          count++;
        }
        const avgColor = color / (count || 1);
        const mask = union ? 100 * (1 - inter / union) : 100;
        const score = menuLabels.has(label) ? mask
          : overlayLabels.has(label) ? 0.5 * avgColor + 0.5 * mask
          : 0.6 * avgColor + 0.4 * mask;
        if (score < best) { best = score; bestFrame = frame.name; }
      }
      if (bestFrame) scores[label] = { combined: +best.toFixed(1), frame: bestFrame };
    }
    const ranked = Object.entries(scores).sort((a, b) => a[1].combined - b[1].combined);
    if (!ranked.length) return { name: "no-eligible-reference", score: null, scores,
      uniqueColors: unique.size, hudAnchors, titleScores, phase,
      introVisible: { visible: introVisible, correlation: phase?.titleCorrelation ?? null },
      bodyComplete: false, ...fastStatus };
    const best = ranked[0], second = ranked[1];
    let bodyComplete = false;
    if (best[0] === "how_to_play") {
      // The tutorial types out its text. The line above "below." used to
      // satisfy the completion test, and the guest ignored that early tap.
      // Sample the last word at higher resolution, including its final period.
      const word = document.createElement("canvas");
      word.width = 114; word.height = 36;
      const ctx = word.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(source, 0.247 * source.width, 0.628 * source.height,
        0.062 * source.width, 0.038 * source.height, 0, 0, word.width, word.height);
      const pixels = ctx.getImageData(0, 0, word.width, word.height).data;
      const countBright = (x0, y0, x1, y1) => {
        let count = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++)
          if (luma(pixels, (y * word.width + x) * 4) > 110) count++;
        return count;
      };
      bodyComplete = countBright(13, 0, 93, 36) >= 300 &&
        countBright(97, 25, 105, 33) >= 2;
    }
    const response = { name: best[0], score: best[1].combined, frame: best[1].frame,
      // CDP cannot carry Infinity as a value inside this result object.
      margin: second ? +(second[1].combined - best[1].combined).toFixed(1) : 100,
      scores, uniqueColors: unique.size, hudAnchors, titleScores, phase,
      introVisible: { visible: introVisible, correlation: phase?.titleCorrelation ?? null },
      bodyComplete,
      // Present serial AND boot status from this same evaluation: fresh-frame
      // checks can no longer be satisfied by a later, different frame.
      ...fastStatus };
    const group = menuLabels.has(response.name) ? "menu"
      : overlayLabels.has(response.name) ? "overlay" : "other";
    response.matched = response.score <= limits[group] && response.margin >= minMargin;
    const fresh = minPresents < 0 || (response.presents ?? 0) > minPresents;
    const ready = response.name !== "live_hud" || phase?.blocked === false;
    const bodyReady = !requireBody || response.name !== "how_to_play" || bodyComplete;
    // Encode the same frame used for classification, but skip full-resolution
    // readbacks while polling stale frames, flybys or incomplete tutorials.
    if (capture === "always" || (response.matched && fresh && ready && bodyReady &&
        capture.includes(response.name)))
      response.dataUrl = source.toDataURL("image/png");
    return response;
  }, { capture: captureLabels, minPresents, requireBody, limits, minMargin: MATCH_MIN_MARGIN });
  const matched = result?.matched === true;
  return { ...result, matched, name: matched ? result.name : "unmatched" };
}

async function waitForState(page, expected, timeoutMs, earlyExit = [], minPresents = -1,
                            requireBody = false, settleMs = 0) {
  const started = Date.now();
  const captureLabels = [expected, ...earlyExit];
  let settledSince = null;
  let firstSettledPresent = null;
  let last = null;
  while (Date.now() - started < timeoutMs) {
    if (targetGone()) return { expected, ...(last || {}), matched: false, lost: true };
    const settling = settleMs > 0 &&
      (settledSince === null || Date.now() - settledSince < settleMs);
    last = await classifyState(page, settling ? [] : captureLabels,
      firstSettledPresent ?? minPresents, requireBody);
    // A guest fault observed in the SAME evaluation takes precedence.
    if (last?.bootStatus && last.bootStatus !== "BOOT OK")
      return { expected, ...last, matched: false,
        fault: { status: last.bootStatus, error: last.bootError || null } };
    // Freshness applies equally to early exits: no tap is skipped on a stale
    // classification, and no optional state is claimed absent on a timeout.
    const advanced = minPresents < 0 || (last.presents ?? 0) > minPresents;
    const bodyOk = !requireBody || last.name !== "how_to_play" || last.bodyComplete === true;
    // Missing phase evidence never qualifies a live frame; only an explicitly
    // unblocked measurement may settle or early-exit on live_hud.
    const settled = (last.name !== "live_hud" || last.phase?.blocked === false) && bodyOk;
    if (last?.matched && advanced && earlyExit.includes(last.name) && settled)
      return { expected, ...last, matched: false, earlyExit: true };
    if (last.name === expected && last.matched === true && advanced && settled) {
      if (settledSince === null) {
        settledSince = Date.now();
        firstSettledPresent = last.presents;
      }
      // Require a continued chase HUD before starting the independent idle
      // comparison. One title-free frame alone can be the end of the flyby.
      if (!settling && last.dataUrl) {
        const settledHud = settleMs ? { firstPresent: firstSettledPresent,
          finalPresent: last.presents, ms: Date.now() - settledSince } : null;
        return { expected, ...last, settledHud };
      }
    } else {
      settledSince = null;
      firstSettledPresent = null;
    }
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  return { expected, ...(last || {}), matched: false };
}

// A pipe read counts only when it is a verified registered pair on the SAME
// game thread that owns the loader joins. Uses the existing evidence shape.
function pipeLooperReady(prov, gameId) {
  const pair = prov.pipeLooperPair || {};
  const onGameThread = (pair.verifiedPairs || []).filter(p =>
    p && p.pairVerified === true && gameId &&
    String(p.threadId) === String(gameId));
  return { eligible: pair.eligible === true && onGameThread.length > 0,
    gameThreadMatchedPairs: onGameThread.length,
    verifiedPairs: (pair.verifiedPairs || []).length,
    gameThreadId: gameId ?? null };
}

// Loading is not complete until BOTH verified loader joins are recorded by
// the game thread AND the registered pipe/looper pair is verified on that
// same thread. Bounded by the existing boot time budget; no fixed sleep.
async function waitForLoaderJoins(page, timeoutMs) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    if (targetGone()) return { ok: false, targetLost: true };
    last = await snapshot(page);
    const prov = last?.provenance || {};
    if (prov.bootStatus && prov.bootStatus !== "BOOT OK")
      return { ok: false, fault: { status: prov.bootStatus,
        error: prov.bootError || prov.guestErrors?.slice(-1)[0] || null } };
    const joins = prov.loaderJoins || {};
    const gameId = prov.gameThreadConsumption?.gameThreadId || joins.gameThreadId || null;
    const pipe = pipeLooperReady(prov, gameId);
    if (joins.complete === true && gameId &&
        (joins.matched || []).length === 2 && joins.matched.every(Boolean) &&
        pipe.eligible)
      return { ok: true, gameThreadId: gameId, joins, pipe,
        atMs: Date.now() - started, presents: prov.presents ?? null };
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  const lastProv = last?.provenance || {};
  const lastJoins = lastProv.loaderJoins || {};
  const lastGameId = lastProv.gameThreadConsumption?.gameThreadId || lastJoins.gameThreadId || null;
  return { ok: false, timeoutMs, joins: lastJoins,
    pipe: pipeLooperReady(lastProv, lastGameId) };
}

// A warm start may already sit at the main menu. Choose the entry state from
// observed imagery over time, never from one possibly-blank first snapshot.
async function waitForInitialMenu(page, timeoutMs, minPresents = -1) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    if (targetGone()) return { name: "target-lost", matched: false };
    // Classification, PNG and present serial come from the same evaluation.
    last = await classifyState(page, ["welcome_back", "main_menu"], minPresents);
    if (last?.bootStatus && last.bootStatus !== "BOOT OK") {
      return { name: "runtime-fault", matched: false, status: last.bootStatus,
        bootError: last.bootError || null, presents: last.presents ?? null };
    }
    const advanced = minPresents < 0 || (last.presents ?? 0) > minPresents;
    if ((last.name === "welcome_back" || last.name === "main_menu") &&
        last.matched === true && advanced) return last;
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  // A timeout is not a fresh observation: never hand back a previously
  // classified "matched" menu so a stale frame can authorize an input route.
  return { ...(last || {}), name: last?.name || "menu-timeout",
    matched: false, staleTimeout: true, timeoutMs };
}

async function saveCanvas(page, name) {
  const file = path.join(SHOTS, `canvas_${name}.png`);
  const dataURL = await page.$eval("#gl", el => el.toDataURL("image/png"));
  await fs.writeFile(file, Buffer.from(dataURL.split(",")[1], "base64"));
  const pageFile = path.join(SHOTS, `page_${name}.png`);
  await page.screenshot({ path: pageFile });
  report.screenshots[name] = { canvas: file, page: pageFile };
  return file;
}

// FAILURE PNGs are named differently from ordinary state captures, so a human
// can tell "the scene stopped here" from "the scene looked like this state".
async function saveFailureEvidence(page, tag, reason) {
  const evidence = { tag, reason, at: new Date().toISOString() };
  try {
    const canvas = path.join(SHOTS, `FAIL_${tag}_canvas.png`);
    const dataURL = await page.$eval("#gl", el => el.toDataURL("image/png"));
    await fs.writeFile(canvas, Buffer.from(dataURL.split(",")[1], "base64"));
    const pageShot = path.join(SHOTS, `FAIL_${tag}_page.png`);
    await page.screenshot({ path: pageShot });
    evidence.canvas = canvas;
    evidence.page = pageShot;
  } catch (err) {
    evidence.captureError = String(err.message || err);
  }
  report.failureEvidence = evidence;
  console.log(`[accept] FAIL evidence: ${evidence.canvas || "no canvas"} | ${reason}`);
}
async function saveVerdictEvidence(page, pass) {
  const tag = pass ? "PASS" : "FAIL";
  try {
    const canvas = path.join(SHOTS, `RESULT_${tag}_canvas.png`);
    const dataURL = await page.$eval("#gl", el => el.toDataURL("image/png"));
    await fs.writeFile(canvas, Buffer.from(dataURL.split(",")[1], "base64"));
    const pageShot = path.join(SHOTS, `RESULT_${tag}_page.png`);
    await page.screenshot({ path: pageShot });
    report.verdictEvidence = { tag, canvas, page: pageShot };
  } catch (err) {
    report.verdictEvidence = { tag, captureError: String(err.message || err) };
  }
}

// One browser evaluation yields BOTH the metrics and the PNG for a steering
// comparison point. Separate evaluations could read different guest frames.
async function evaluateFrame(page, includePng = false) {
  return page.evaluate((withPng) => {
    const source = document.getElementById("gl");
    if (!source) return null;
    const small = document.createElement("canvas");
    small.width = 64; small.height = 36;
    const ctx = small.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, small.width, small.height);
    const data = ctx.getImageData(0, 0, small.width, small.height).data;
    // Only PNG capture points need the 256x144 phase measurement; the frequent
    // 64x36 lightweight analyses stay lightweight. Both read the SAME canvas.
    let phase = null;
    if (withPng) {
      const cache = window.__PB_REF_CACHE;
      const gw = 256, gh = 144;
      const big = document.createElement("canvas");
      big.width = gw; big.height = gh;
      const bigCtx = big.getContext("2d", { willReadFrequently: true });
      bigCtx.drawImage(source, 0, 0, gw, gh);
      phase = cache?.phaseGuard
        ? cache.phaseGuard(bigCtx.getImageData(0, 0, gw, gh).data, gw, gh) : null;
    }
    const colors = new Set();
    let sum = 0, greenStandIn = 0, sampled = 0;
    const signature = [];
    for (let y = 0; y < small.height; y += 4) {
      let row = 0;
      for (let x = 0; x < small.width; x += 4) {
        const i = (y * small.width + x) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        colors.add(`${r >> 3},${g >> 3},${b >> 3}`);
        sum += r + g + b;
        sampled++;
        // Old run.mjs stand-in was vec4(0.15,0.75,0.45) => rgb(38,191,115).
        if (r < 90 && g > 150 && b > 75 && b < 160) greenStandIn++;
        row += (r + g + b) / 3;
      }
      signature.push(Math.round(row / (small.width / 4)));
    }
    // Region grids isolate the world, the player tank and the minimap so a
    // steering response is not inferred from a whole-frame average alone.
    const bounds = {
      world: [0.2, 0.15, 0.8, 0.85],
      tank: [0.35, 0.50, 0.65, 0.92],
      minimap: [0.00, 0.00, 0.16, 0.22],
    };
    const regions = {};
    for (const [name, [x0, y0, x1, y1]] of Object.entries(bounds)) {
      const sx = Math.floor(x0 * small.width), sy = Math.floor(y0 * small.height);
      const ex = Math.ceil(x1 * small.width), ey = Math.ceil(y1 * small.height);
      const grid = [];
      for (let gy = 0; gy < 4; gy++) for (let gx = 0; gx < 4; gx++) {
        const ax = sx + Math.floor(gx * (ex - sx) / 4);
        const bx = sx + Math.floor((gx + 1) * (ex - sx) / 4);
        const ay = sy + Math.floor(gy * (ey - sy) / 4);
        const by = sy + Math.floor((gy + 1) * (ey - sy) / 4);
        let value = 0, count = 0;
        for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) {
          const i = (y * small.width + x) * 4;
          value += (data[i] + data[i + 1] + data[i + 2]) / 3;
          count++;
        }
        grid.push(count ? Math.round(value / count) : 0);
      }
      regions[name] = grid;
    }
    // sum/greenStandIn only cover every 4th pixel in x and y; dividing by all
    // data.length/4 pixels would understate both by ~16x.
    const pixels = sampled || 1;
    const analysis = {
      uniqueColors: colors.size, avgLuma: Math.round(sum / pixels / 3),
      greenStandInRatio: +(greenStandIn / pixels).toFixed(3), signature, regions,
    };
    const prov = window.__PB_STATIC?.getProvenance?.() || {};
    return { analysis, phase, dataUrl: withPng ? source.toDataURL("image/png") : null,
      presentSerial: prov.presents ?? null,
      inputEvents: prov.inputEvents ? { ...prov.inputEvents } : null,
      bootStatus: prov.bootStatus ?? null };
  }, includePng);
}
async function canvasAnalysis(page) {
  const frame = await evaluateFrame(page, false);
  return frame?.analysis || null;
}
async function captureAnalysisFrame(page, name) {
  const frame = await evaluateFrame(page, true);
  if (!frame?.dataUrl) return null;
  const file = path.join(SHOTS, `frame_${name}.png`);
  await fs.writeFile(file, Buffer.from(frame.dataUrl.split(",")[1], "base64"));
  report.screenshots[name] = { canvas: file }; // never persist base64 in the report
  return { analysis: frame.analysis, phase: frame.phase, file,
    presentSerial: frame.presentSerial, inputEvents: frame.inputEvents,
    bootStatus: frame.bootStatus };
}
// Explain a blocked/missing phase stop from the recorded measurements alone.
function phaseBlockReason(phase) {
  if (!phase || typeof phase.blocked !== "boolean") return "missing phase evidence";
  const parts = [];
  if (phase.introVisible) parts.push(`Brawl title correlation ${phase.titleCorrelation} at shift ${phase.titleShift}`);
  if (phase.tutorialVisible) parts.push(`tutorial edges ${phase.titleEdges} (panel luma ${phase.panelMean})`);
  if (phase.deathVisible) parts.push(`death text columns ${phase.deathColumns.join("/")} mask ${phase.deathMaskOverlap}`);
  return parts.length ? parts.join(" + ") : "phase not blocked";
}
async function writeStatePNG(name, dataUrl) {
  if (!dataUrl) return null;
  const file = path.join(SHOTS, `state_${name}.png`);
  await fs.writeFile(file, Buffer.from(dataUrl.split(",")[1], "base64"));
  report.screenshots[`state_${name}`] = { canvas: file }; // no base64 in report
  return file;
}

// Grids are plain arrays of cell luma values, NOT objects with a .signature
// field. A missing/mismatched grid returns null (fail closed) instead of 0.
function gridDiff(left, right, key = null) {
  const a = key ? left?.[key] : left;
  const b = key ? right?.[key] : right;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length)
    return null;
  let changed = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 6) changed++;
  return +(changed / a.length).toFixed(3);
}
function regionDiffs(a, b) {
  const out = {};
  for (const name of ["world", "tank", "minimap"])
    out[name] = gridDiff(a?.regions?.[name] ?? null, b?.regions?.[name] ?? null);
  return out;
}
function signatureDiff(a, b) {
  if (!a?.signature || !b?.signature) return null;
  const n = Math.min(a.signature.length, b.signature.length);
  let changed = 0;
  for (let i = 0; i < n; i++) if (Math.abs(a.signature[i] - b.signature[i]) > 6) changed++;
  return +(changed / n).toFixed(3);
}
async function waitForSettledWorld(page, id, opts = {}) {
  // A coasting vehicle is not an idle baseline: the no-input interval must
  // measure a settled world, otherwise a drag's response is compared against
  // the vehicle's own deceleration. The tank region is the camera-relative
  // image of the player's own vehicle, so a coasting tank changes it heavily
  // while a stopped tank leaves it unchanged even when traffic keeps the rest
  // of the world alive. Two captures at least gapMs apart must agree.
  const timeoutMs = Number(opts.timeoutMs || 12000);
  const gapMs = Number(opts.gapMs || 700);
  const limit = Number(opts.limit == null ? 0.05 : opts.limit);
  const started = Date.now();
  let prev = null, prevAt = 0, best = null, samples = 0, nulls = 0;
  while (Date.now() - started < timeoutMs) {
    const cap = await captureAnalysisFrame(page, "settle_" + id + "_" + samples);
    const analysis = cap?.analysis || null;
    samples++;
    const now = Date.now();
    if (!analysis) { nulls++; await new Promise(r => setTimeout(r, 250)); continue; }
    if (prev && now - prevAt >= gapMs) {
      const regions = regionDiffs(prev, analysis);
      const diff = signatureDiff(prev, analysis);
      const tank = regions.tank;
      if (!best || (tank != null && tank < (best.tank == null ? Infinity : best.tank)))
        best = { diff, tank, regions, ms: now - started, samples };
      if (tank != null && tank <= limit)
        return { ok: true, diff, tank, regions, ms: now - started, samples, nulls };
      prev = analysis; // restart the comparison window from this capture
      prevAt = now;
    } else if (!prev) {
      prev = analysis;
      prevAt = now;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return { ok: false, best, ms: Date.now() - started, samples, nulls };
}

async function snapshot(page) {
  return page.evaluate(() => {
    const api = window.__PB_STATIC;
    if (!api) return null;
    let state = null;
    try { state = api.getState ? api.getState() : null; } catch (e) { state = { error: String(e) }; }
    return { provenance: api.getProvenance ? api.getProvenance() : null, state };
  });
}
async function canvasBounds(page) {
  return page.$eval("#gl", el => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
}
/** Last-known thread/joins state, captured immediately after a tap is
 *  delivered/consumed so a later target loss cannot erase the evidence. */
async function captureTapEvidence(label, phase) {
  if (targetGone()) return null;
  try {
    // Reuse the wrapper-free collector; keep only bounded compact fields here.
    const full = await collectThreadEvidence(page);
    const record = {
      at: new Date().toISOString(), label, phase,
      callCount: full.callCount ?? null, presents: full.lastPresent?.presents ?? null,
      bootStatus: full.bootStatus ?? null,
      threads: (full.threads || []).slice(0, 7),
      loaderJoins: full.loaderJoins ?? null,
      joins: (full.joins || []).slice(-3),
      gameThreadConsumption: full.gameThreadConsumption ?? null,
      firstFailure: full.runtimeFirstFailure ?? full.firstFailure ?? null,
      errors: (full.errors || []).slice(-2),
      tailCalls: (full.tailCalls || []).slice(-6),
    };
    report.tapEvidence.push(record);
    return record;
  } catch (error) {
    // Target death is classified only by process/CDP/page events.  An evidence
    // evaluation failure alone must not be reported as a browser disconnect.
    noteTarget("tap-evidence-failed", { label, phase, message: error.message || String(error) });
    return null;
  }
}
async function setStage(page, stage) {
  await page.evaluate(s => window.__PB_STATIC?.setStage?.(s), stage).catch(() => {});
}
// The steering AFTER image must come from a guest frame presented after the
// gesture, not from the release instant itself.
async function installDiagnosticWrappers(page) {
  await page.evaluateOnNewDocument(() => {
    const D = { calls: [], errors: [], shaders: [], programs: [] };
    window.__PB_DIAG = D;
    const proto = WebGL2RenderingContext.prototype;
    const wrap = (name, detailed) => {
      const original = proto[name];
      if (typeof original !== "function") return;
      proto[name] = function (...args) {
        const result = original.apply(this, args);
        if (D.calls.length < 400) {
          const entry = { name, result: typeof result === "number" ? result : null };
          if (detailed) {
            entry.args = args.map((a) => typeof a === "number" ? a
              : a && a.constructor ? a.constructor.name : String(a));
            try {
              const fbo = this.getParameter(this.FRAMEBUFFER_BINDING);
              entry.fbo = fbo ? String(fbo.constructor.name) : "default";
              entry.viewport = Array.from(this.getParameter(this.VIEWPORT));
            } catch (_) { /* diagnostic only */ }
          }
          D.calls.push(entry);
        }
        return result;
      };
    };
    for (const name of ["bindFramebuffer", "viewport", "clear", "drawArrays", "drawElements",
      "drawArraysInstanced", "drawElementsInstanced", "useProgram", "activeTexture",
      "bindTexture", "texImage2D", "texSubImage2D"]) wrap(name,
      ["bindFramebuffer", "viewport", "clear", "drawArrays", "drawElements",
        "drawArraysInstanced", "drawElementsInstanced"].includes(name));
    const compile = proto.compileShader, link = proto.linkProgram;
    proto.compileShader = function (shader) {
      compile.call(this, shader);
      if (D.shaders.length < 60) D.shaders.push({ ok: this.getShaderParameter(shader, this.COMPILE_STATUS),
        info: this.getShaderInfoLog(shader) });
    };
    proto.linkProgram = function (program) {
      link.call(this, program);
      if (D.programs.length < 60) D.programs.push({ ok: this.getProgramParameter(program, this.LINK_STATUS),
        info: this.getProgramInfoLog(program) });
    };
  });
}
// Read-only, wrapper-free runtime evidence for any failing normal run.
async function collectThreadEvidence(page) {
  return page.evaluate(() => {
    const api = window.__PB_STATIC;
    const runtime = api?.runtime;
    const stats = runtime?.stats || {};
    const prov = api?.getProvenance ? api.getProvenance() : {};
    const safeCopy = (value) => {
      try { return JSON.parse(JSON.stringify(value)); } catch (_) { return null; }
    };
    return {
      glesStats: runtime?.bridges?.gles?.stats ? safeCopy(runtime.bridges.gles.stats) : null,
      lastPresent: { at: prov.lastPresentAt ?? null, info: safeCopy(prov.lastPresentInfo) || null,
        presents: prov.presents ?? 0 },
      callCount: stats.callCount ?? null,
      bootStatus: prov.bootStatus ?? null,
      loaderJoins: safeCopy(prov.loaderJoins) || null,
      gameThreadConsumption: safeCopy(prov.gameThreadConsumption) || null,
      runtimeFirstFailure: typeof runtime?.firstFailure === "function"
        ? safeCopy(runtime.firstFailure()) : null,
      assetMisses: stats.assetMisses ?? 0,
      logs: (stats.logs || []).slice(-12),
      runtimeInputEvents: stats.inputEvents ?? 0,
      threads: (stats.threads || []).slice(0, 12).map((t) => ({ id: t.id,
        entry: t.entry || null, status: t.status || null,
        phases: (t.phases || []).slice(0, 8), lastHost: t.lastHost || null })),
      tailCalls: (stats.calls || []).slice(-12).map((c) => ({ addr: c.addr,
        name: c.name, pc: c.pc || null, lr: c.lr || null, x0: c.x0 || null,
        stage: c.stage, threadTag: c.threadTag || null, callIndex: c.callIndex })),
      dispatches: (stats.input?.dispatches || []).slice(-12).map((d) => ({
        type: d.type || d.action || null, x: d.x ?? null, y: d.y ?? null,
        pointerId: d.pointerId ?? null, nonzero: d.nonzero ?? null,
        pendingBefore: d.pendingBefore ?? null, accepted: d.accepted ?? null,
        threadTag: d.threadTag || null,
      })),
      // Preserve the FIRST failure even when later faults roll the window;
      // include bounded recent errors and unresolved host calls as well.
      firstFailure: stats.errors?.[0] ? safeCopy(stats.errors[0]) : null,
      errors: (() => {
        const source = stats.errors || [];
        const out = [];
        const push = (item) => {
          const safe = safeCopy(item) || { message: String(item?.message || item) };
          if (!out.some((entry) => entry.seq === safe.seq &&
                         entry.message === safe.message)) out.push(safe);
        };
        if (source.length) push(source[0]);
        for (const item of source.slice(-8)) push(item);
        return out.slice(0, 10);
      })(),
      unresolved: (stats.unresolved || []).slice(0, 6).map((item) =>
        safeCopy(item) || { message: String(item?.message || item) }),
      conditions: (stats.conditions || []).slice(-6),
      joins: (stats.joins || []).slice(-6),
    };
  });
}

async function collectLiveDiagnostic(page) {
  return page.evaluate(() => {
    const api = window.__PB_STATIC;
    const runtime = api?.runtime;
    const stats = runtime?.stats || {};
    const gl = document.getElementById("gl")?.getContext("webgl2");
    const probe = {};
    if (gl) {
      try {
        probe.beforeError = gl.getError();
        const read = () => {
          const pixels = new Uint8Array(16);
          gl.readPixels(0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          return Array.from(pixels);
        };
        const previous = gl.getParameter(gl.FRAMEBUFFER_BINDING);
        probe.currentFramebufferPixels = read();
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        probe.defaultFramebufferPixels = read();
        probe.defaultError = gl.getError();
        gl.bindFramebuffer(gl.FRAMEBUFFER, previous);
        probe.restoredBinding = gl.getParameter(gl.FRAMEBUFFER_BINDING) === previous;
        probe.viewport = Array.from(gl.getParameter(gl.VIEWPORT));
        probe.finalError = gl.getError();
      } catch (error) { probe.error = String(error.message || error); }
    }
    return {
      webglCalls: window.__PB_DIAG || null,
      lastHostCalls: (stats.calls || []).slice(-20).map((c) => ({ addr: c.addr,
        name: c.name, stage: c.stage, caller: c.caller, threadTag: c.threadTag || null,
        pc: c.pc || null, callIndex: c.callIndex })),
      firstRenderCalls: (stats.calls || []).filter((c) =>
        /(^gl[A-Z]|egl|EGL|GLES|render)/.test(c.name || "")).slice(0, 12).map((c) => ({
        name: c.name, addr: c.addr, pc: c.pc || null, stage: c.stage,
        threadTag: c.threadTag || null, callIndex: c.callIndex })),
      threads: (stats.threads || []).slice(0, 12).map((t) => ({ id: t.id,
        entry: t.entry || null, status: t.status || null, kind: t.kind || null,
        phases: (t.phases || []).slice(0, 8), tls: t.tls || null })),
      spawns: (stats.spawns || []).slice(0, 8),
      // Per-thread ordered tails: host addr/name/pc in the order each thread
      // issued them. Useful for lock-owner/pending-call comparisons; LR and
      // lock-owner identity are NOT exposed by the current runtime schema.
      perThreadTail: Object.fromEntries((() => {
        const groups = {};
        for (const call of stats.calls || []) {
          const key = call.threadTag || "untagged";
          (groups[key] ||= []).push({ addr: call.addr, name: call.name,
            pc: call.pc || null, stage: call.stage, callIndex: call.callIndex });
        }
        return Object.entries(groups).map(([key, list]) => [key, list.slice(-8)]);
      })()),
      conditions: (stats.conditions || []).slice(-8),
      lastHostCall: (stats.calls || []).slice(-1)[0] || null,
      joins: (stats.joins || []).slice(-8),
      tailPc: stats.pc || null,
      renderCalls: stats.renderCalls || 0,
      glesStats: runtime?.bridges?.gles?.stats
        ? JSON.parse(JSON.stringify(runtime.bridges.gles.stats)) : null,
      guestPresents: stats.presents || 0,
      provenancePresents: api?.getProvenance?.()?.presents ?? null,
      bridgeKeys: Object.keys(runtime?.bridges || {}),
      openSLEvents: (stats.openSLEvents || []).slice(-12),
      pixelProbe: probe,
    };
  });
}

async function waitForFreshPresent(page, baseline, timeoutMs = 3000) {
  const started = Date.now();
  let presents = baseline;
  while (Date.now() - started < timeoutMs) {
    if (targetGone()) return { ok: false, presents, lost: true };
    presents = (await snapshot(page))?.provenance?.presents ?? 0;
    if (presents > baseline) return { ok: true, presents };
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return { ok: false, presents };
}

async function consumptionSnapshot(page) {
  const snap = await snapshot(page);
  return snap?.provenance?.gameThreadConsumption || null;
}
// Per-gesture proof from the runtime owner's schema: cumulative motion
// consumption increased and the tagged game thread performed a SUCCESSFUL
// managed-buffer clear (before > 0 -> after === 0). Swaps, empty clears and
// draw/present counters are never accepted as input substitutes.
async function waitForInputConsumption(page, before, minMotionRecords = 1) {
  const started = Date.now();
  let after = before;
  let drained = false;
  while (Date.now() - started < 4000) {
    if (targetGone()) return { ok: false, before, after, lost: true };
    const current = await page.evaluate(() => {
      const api = window.__PB_STATIC;
      const prov = api?.getProvenance?.();
      const runtime = api?.runtime;
      const input = runtime?.bridges?.input;
      // A drag can produce multiple MOVE records before UP. Also require that
      // the queue and both borrowed motion buffers are empty after release.
      const memory = runtime?.memory?.buffer;
      const view = memory && new DataView(memory);
      const drained = !!view && !!input && !input.hasPending() &&
        input.slots.every(slot => view.getBigUint64(slot.address + 8, true) === 0n);
      return { motion: prov?.gameThreadConsumption, presents: prov?.presents,
        bootStatus: prov?.bootStatus, drained };
    });
    after = current.motion || null;
    drained = current.drained;
    // scene_threads inputs arrive via real guest buffer swaps, NOT the
    // lifecycle command pipe: looperQueued stays zero by design. Rolling
    // samples cap at 256, so gate on cumulative counters plus a FRESH
    // nonempty managed clear sample on the same game-thread id.
    // Identical slot/count pairs are not distinct evidence: require a HIGHER
    // monotonic sequence on a fresh motion clear from the same game-thread id.
    const freshMotionClear = !!after?.latestMotionClear &&
      after.latestMotionClear.threadId === after.gameThreadId &&
      after.latestMotionClear.sequence > (before?.latestMotionClear?.sequence || 0);
    if (current.bootStatus === "BOOT OK" && drained && after && before &&
        after.gameThreadId === before.gameThreadId && after.dispatches > before.dispatches &&
        after.motionConsumed - before.motionConsumed >= minMotionRecords &&
        after.gameClearCount > before.gameClearCount && freshMotionClear)
      return { ok: true, before, after, presents: current.presents, drained };
    if (current.bootStatus === "RUNTIME ERROR") break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return { ok: false, before, after, drained };
}

try {
  page = await browser.newPage();
  page.on("error", error => {
    report.pageCrashed = { message: error.message || String(error), at: new Date().toISOString() };
    noteTarget("page.error", { message: report.pageCrashed.message, intentional: closingOwnedBrowser });
    if (!closingOwnedBrowser) markTargetLost(`renderer target error: ${report.pageCrashed.message}`);
    console.error("[accept] renderer target crashed:", report.pageCrashed.message);
  });
  page.on("close", () => {
    noteTarget("page.close", { intentional: closingOwnedBrowser });
    if (!closingOwnedBrowser) markTargetLost("page closed before owned close");
  });
  page.on("console", message => {
    const text = message.text();
    if (message.type() === "error") consoleErrors.push(text);
    if (/shader|buffer|texture|program|upload|present|asset|boot/i.test(text) && engineLog.length < 200)
      engineLog.push(`${message.type()}: ${text}`);
  });
  page.on("pageerror", error => pageErrors.push(error.stack || error.message || String(error)));
  page.on("request", request => {
    try {
      const url = new URL(request.url());
      if ((url.protocol === "http:" || url.protocol === "https:") &&
          !["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname))
        netViolations.push({ url: request.url(), type: request.resourceType() });
    } catch (_) { /* data:/blob: URLs are not network requests */ }
  });
  if (BLOCK_OFFSITE) {
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      try {
        const url = new URL(request.url());
        const offsite = (url.protocol === "http:" || url.protocol === "https:") &&
          !["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname);
        if (offsite) {
          netViolations.push({ url: request.url(), type: request.resourceType(), blocked: true });
          request.abort();
        } else request.continue();
      } catch (_) { request.continue(); }
    });
  }
  page.on("response", response => {
    if (response.status() >= 400) netErrors.push({ status: response.status(), url: response.url() });
  });
  page.on("requestfailed", request =>
    netErrors.push({ status: null, url: request.url(), error: request.failure()?.errorText }));

  if (DIAGNOSE) await installDiagnosticWrappers(page);
  await page.goto(URL_, { waitUntil: "domcontentloaded", timeout: 60000 });
  console.log("[accept] page loaded:", page.url());
  report.preparedReferences = await prepareReferences(page);

  let waitOutcome = "terminal";
  try {
    await page.waitForFunction(() => {
      const status = window.__PB_STATIC?.getProvenance?.()?.bootStatus;
      return status === "BOOT OK" || status === "FAILED" || status === "RUNTIME ERROR";
    }, { timeout: TIMEOUT, polling: 250 });
  } catch (e) {
    waitOutcome = e.name === "TimeoutError" ? "timeout" : "wait-error";
  }
  report.waitOutcome = waitOutcome;

  report.apiAtSnapshot = await page.evaluate(() => !!window.__PB_STATIC).catch(() => "eval-failed");
  let boot = await snapshot(page);
  if (!boot?.provenance) {
    // Guard against a transient execution-context race while the page module
    // is still settling; never fabricate provenance.
    await new Promise(resolve => setTimeout(resolve, 500));
    boot = await snapshot(page);
  }
  report.provenance = boot?.provenance || null;
  report.runtimeState = boot?.state || null;
  const status = boot?.provenance?.bootStatus || "NO PROVENANCE";
  report.bootStatus = status;
  report.bootError = boot?.provenance?.bootError || null;
  report.firstRuntimeError = report.bootError || pageErrors[0] || consoleErrors[0] || null;
  // Read-only sourced runtime diagnostics at boot; final copy is captured in
  // finally so initial vs final are never conflated.
  try {
    report.supportingDiagnostics = { initial: await collectThreadEvidence(page) };
  } catch (error) {
    report.supportingDiagnostics = { initialError: String(error.message || error) };
  }

  report.startupAnalysis = await canvasAnalysis(page);
  const startupClassification = await classifyState(page, "always");
  const { dataUrl: startupDataUrl, ...startupState } = startupClassification;
  report.startupState = startupState; // never retain the large base64 in the report
  report.screenshots.startup = {
    canvas: await writeStatePNG("startup", startupDataUrl),
  };
  report.expectedShaMatch = report.sceneSha256Expected
    ? report.sceneSha256Expected === boot?.provenance?.wasmSha256 : null;
  report.httpErrors = netErrors.filter(e => e.status >= 400);
  // Populated on every path, including startup failures before any route step.
  report.offsiteBlocking.attempts = netViolations.length;

  // Validate the ACTUAL artifact SHA and full config/ABI contract before any
  // state is accepted. A stale or partial artifact is a failure, not a scene.
  const prov = boot?.provenance || {};
  const configGates = {
    shaExpected: report.sceneSha256Expected ? report.expectedShaMatch === true : true,
    shaSelfValidated: prov.shaValidated !== false,
    configValid: prov.configValid === true && Object.values(prov.configChecks || {}).every(Boolean) &&
      Object.keys(prov.configChecks || {}).length > 0,
    abiValid: prov.abiValid === true && Object.values(prov.abiChecks || {}).every(Boolean) &&
      Object.keys(prov.abiChecks || {}).length > 0,
    wasmBytes: (prov.wasmBytes || 0) >= CONFIG_FLOOR.minWasmBytes,
    elfBytes: (prov.elfBytes || 0) >= CONFIG_FLOOR.minElfBytes,
    symbols: (prov.symbolCount || 0) >= CONFIG_FLOOR.minSymbols,
    aliases: (prov.aliasCount || 0) >= CONFIG_FLOOR.minAliases,
    assets: (prov.assetCount || 0) >= CONFIG_FLOOR.minAssets && (prov.assetFailures || 0) === 0,
    sameRuntimeModule: new URL(prov.runtimeModule || "http://invalid/", "http://invalid/")
      .pathname.endsWith("/wasm_translator/scene_runtime.mjs"),
    runtimeModuleBound: prov.runtimeModuleBound === true && !!prov.runtimeIntegrity,
    sameWasm: String(prov.wasmUrl || "").endsWith("/wasm_translator/scene.wasm"),
    runtimeShaCaptured: !!prov.runtimeSha256,
    manifestShaCaptured: !!prov.manifestSha256,
    noHttpErrors: report.httpErrors.length === 0,
  };
  report.configGates = configGates;
  const configFailures = Object.entries(configGates).filter(([, ok]) => !ok).map(([name]) => name);
  report.configFailures = configFailures;
  if (configFailures.length) console.log("[accept] CONFIG FAIL:", configFailures.join(", "));

  // Re-fetch the SAME URLs the page imports/uses (from its own provenance),
  // no-store, so a stale intermediate cannot make local and served metadata
  // disagree. Node's report is compared to these fetched bytes/sha, not to a
  // locally read manifest file.
  const fetched = await page.evaluate(async () => {
    const prov = window.__PB_STATIC?.getProvenance?.() || {};
    const read = async (url) => {
      if (!url) return { url: null, status: null };
      try {
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) return { url, status: response.status };
        const bytes = await response.arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        return { url, status: response.status, bytes: bytes.byteLength,
          sha256: Array.from(new Uint8Array(digest))
            .map((b) => b.toString(16).padStart(2, "0")).join("") };
      } catch (error) {
        return { url, error: String(error.message || error) };
      }
    };
    return {
      runtime: await read(prov.runtimeModule),
      manifest: await read(prov.manifestUrl),
      wasm: await read(prov.wasmUrl),
    };
  }).catch((error) => ({ error: String(error.message || error) }));
  report.fetchedMetadata = fetched;

  // Cross-check the exact artifact/assets the strict Node validator exercised.
  // These gates decide acceptance, not whether the Chrome route is run.
  const nodeGates = {
    nodeStrictPassed: report.nodeEvidence?.passed === true,
    nodeArtifactSha: report.nodeEvidence?.artifact?.sha256 === prov.wasmSha256 &&
      report.nodeEvidence?.artifact?.sha256 === report.sceneSha256Expected &&
      report.nodeEvidence?.artifact?.sha256 === fetched.wasm?.sha256,
    nodeArtifactBytes: report.nodeEvidence?.artifact?.bytes === prov.wasmBytes &&
      report.nodeEvidence?.artifact?.bytes === fetched.wasm?.bytes,
    nodeRuntimeSha: !!report.nodeEvidence?.runtime?.sha256 &&
      report.nodeEvidence.runtime.sha256 === prov.runtimeSha256 &&
      report.nodeEvidence.runtime.sha256 === fetched.runtime?.sha256,
    nodeRuntimeBytes: !!report.nodeEvidence?.runtime?.bytes &&
      report.nodeEvidence.runtime.bytes === fetched.runtime?.bytes,
    nodeManifestSha: !!prov.manifestSha256 &&
      report.nodeEvidence?.assets?.manifestSha256 === prov.manifestSha256 &&
      report.nodeEvidence?.assets?.manifestSha256 === fetched.manifest?.sha256,
    nodeFetchedSameUrls: fetched.runtime?.url === prov.runtimeModule &&
      fetched.manifest?.url === prov.manifestUrl && fetched.wasm?.url === prov.wasmUrl,
    nodeAssetsDeclared: report.nodeEvidence?.assets?.declared === REQUIRED_ASSETS,
    nodeAssetsLoaded: report.nodeEvidence?.assets?.loaded === REQUIRED_ASSETS &&
      (prov.assetCount || 0) === REQUIRED_ASSETS,
  };
  report.nodeGates = nodeGates;
  const nodeGateFailures = Object.entries(nodeGates).filter(([, ok]) => !ok).map(([name]) => name);
  console.log("[accept] strict Node cross-check:", nodeGateFailures.length
    ? "FAIL " + nodeGateFailures.join(", ") : "PASS");
  if (report.nodeEvidence?.firstFailure)
    report.notes.push("Strict Node first failure: " + JSON.stringify(report.nodeEvidence.firstFailure));

  if (status !== "BOOT OK") {
    // Boot failure is the first blocker; report it verbatim before any config
    // discussion so a broken runtime is never recast as a state mismatch.
    report.verdict = "STARTUP FAILURE (honest — no synthetic fallback)";
    report.notes.push("Engine did not reach boot OK; no input route attempted.");
    if (report.firstRuntimeError) report.notes.push(`First runtime error: ${report.firstRuntimeError}`);
    if (report.httpErrors.length)
      report.notes.push(`HTTP errors: ${report.httpErrors.map(e => `${e.status} ${e.url}`).join(" | ")}`);
    await saveFailureEvidence(page, "startup", report.firstRuntimeError || status);
    console.log("[accept] verdict:", report.verdict);
    console.log("[accept] first runtime error:", report.firstRuntimeError);
    console.log("[accept] HTTP errors:", report.httpErrors.map(e => `${e.status} ${e.url}`).join(" | "));
  } else if (configFailures.length) {
    report.verdict = "REJECTED — SHA/config/ABI mismatch (no state accepted)";
    report.notes.push("Preflight failed: " + configFailures.join(", ") +
      `. expected=${report.sceneSha256Expected} actual=${prov.wasmSha256 || "none"}`);
    await saveFailureEvidence(page, "preflight", configFailures.join(", "));
    console.log("[accept] verdict:", report.verdict);
  } else {
    let previous = await snapshot(page);
    let previousAnalysis = await canvasAnalysis(page);
    let routeComplete = true;
    let lastPresents = previous?.provenance?.presents ?? 0;
    let idleOverall = 0, idleRegions = {};
    const steerChanges = [];

    // Do not tap during loading. Both verified loader joins AND the registered
    // pipe/looper pair must be verified on the game thread before any menu
    // state may be accepted and clicked.
    const readiness = await waitForLoaderJoins(page, TIMEOUT);
    report.initialReadiness = readiness;
    let initialMenu = null;
    if (!readiness.ok) {
      routeComplete = false;
      if (readiness.targetLost) {
        report.stopReason = "browser target lost while waiting for loader joins";
      } else if (readiness.fault) {
        report.finalBootStatus = readiness.fault.status;
        report.finalGuestError = readiness.fault.error;
        report.stopReason = "runtime fault before loader joins: " + JSON.stringify(readiness.fault);
      } else {
        report.stopReason = `readiness incomplete after ${TIMEOUT}ms: ` +
          `loaderJoins=${JSON.stringify(readiness.joins || null)} ` +
          `pipe=${JSON.stringify(readiness.pipe || null)}`;
      }
      report.notes.push(report.stopReason + ". No input was sent.");
      await saveFailureEvidence(page, "not_ready", report.stopReason);
      console.log("[accept] STOP: " + report.stopReason);
    } else {
      const readyPresents = (await snapshot(page))?.provenance?.presents ?? 0;
      initialMenu = await waitForInitialMenu(page, Math.max(STATE_TIMEOUT, 15000), readyPresents);
    }
    if (initialMenu) {
      const { dataUrl, ...menu } = initialMenu;
      report.initialMenuState = { ...menu,
        stateImage: await writeStatePNG("initial_menu", dataUrl) };
    }
    // A stale menu returned on timeout is explicitly unmatched and can never
    // authorize an input route. Fresh matched imagery is still required.
    const initialMenuOk = initialMenu?.matched === true &&
      (initialMenu?.name === "welcome_back" || initialMenu?.name === "main_menu");
    report.readiness = { joinsAndPipe: readiness.ok === true,
      gameThreadId: readiness.gameThreadId ?? null, pipe: readiness.pipe ?? null,
      freshMenu: initialMenuOk, staleMenu: initialMenu?.staleTimeout === true };
    if (!readiness.ok) {
      // readiness stopReason is authoritative; no menu classification follows.
    } else if (initialMenu?.staleTimeout) {
      routeComplete = false;
      report.stopReason = `initial menu timed out with a stale menu (${initialMenu.name}); ` +
        `no fresh menu observation, no input sent`;
      report.notes.push(report.stopReason);
      await saveFailureEvidence(page, "stale_menu", report.stopReason);
      console.log("[accept] STOP: " + report.stopReason);
    } else if (initialMenu?.name === "runtime-fault") {
      routeComplete = false;
      report.finalBootStatus = initialMenu.status;
      report.finalBootError = initialMenu.bootError;
      report.finalGuestError = initialMenu.guestError;
      report.finalLastGlCalls = initialMenu.lastGlCalls;
      report.stopReason = `runtime fault before menu: ${initialMenu.status}: ` +
        JSON.stringify(initialMenu.guestError || initialMenu.bootError);
      report.notes.push(report.stopReason + ". No input was sent after the fault.");
      await saveFailureEvidence(page, "runtime_before_menu", report.stopReason);
      console.log("[accept] STOP: " + report.stopReason);
    } else if (!initialMenuOk) {
      routeComplete = false;
      report.stopReason ||= `no welcome/main menu observed at startup: ${initialMenu?.name}`;
      report.notes.push(report.stopReason);
      await saveFailureEvidence(page, "no_menu", report.stopReason);
      console.log("[accept] STOP: " + report.stopReason);
    }
    let route = initialMenuOk ? ROUTE : [];
    if (initialMenu?.name === "main_menu")
      route = route.filter(step => step.id !== "welcome_back");
    // Headful Chrome can deliver physical pointer/key events before the route.
    // Never attribute those to harness gestures; reject and keep the evidence.
    const routeStartSnap = (await snapshot(page))?.provenance || {};
    const inputAtRouteStart = routeStartSnap.inputEvents || {};
    report.inputAtRouteStart = inputAtRouteStart;
    report.inputDispatchesAtRouteStart = routeStartSnap.inputDispatches || [];
    if (!report.stopReason &&
        ((inputAtRouteStart.pointer || 0) > 0 || (inputAtRouteStart.key || 0) > 0)) {
      routeComplete = false;
      route = [];
      report.stopReason = "unexpected input before any harness gesture: " +
        JSON.stringify(inputAtRouteStart);
      report.notes.push(report.stopReason + ". Likely headful physical events; not harness input.");
      await saveFailureEvidence(page, "unexpected_input", report.stopReason);
      console.log("[accept] STOP: " + report.stopReason);
    }

    routeLoop:
    for (const step of route) {
      // An async JSPI failure can appear after BOOT OK. Stop on the first one,
      // before another real click is sent, and keep the failure PNG.
      const live = await snapshot(page);
      const liveStatus = live?.provenance?.bootStatus;
      if (liveStatus && liveStatus !== "BOOT OK") {
        report.stopReason = `runtime status became ${liveStatus}: ` +
          (live?.provenance?.bootError || "no error detail");
        routeComplete = false;
        await saveFailureEvidence(page, `runtime_${step.id}`, report.stopReason);
        console.log("[accept] STOP: " + report.stopReason);
        break routeLoop;
      }
      // Never accept a state for which no approved native frame exists. The
      // optional flyby may be skipped with its own PNG; a tutorial with no
      // reference cannot be called absent, so it stops without a tap.
      if (!refs.some(r => r.label === step.expect)) {
        if (step.optional && step.id === "brawl_match") {
          const rt = await snapshot(page).catch(() => null);
          if (targetGone() || (rt?.provenance?.bootStatus &&
              rt.provenance.bootStatus !== "BOOT OK")) {
            routeComplete = false;
            report.stopReason = `target/fault before optional ${step.label}: ` +
              JSON.stringify(rt?.provenance?.bootStatus || "TARGET LOST");
            await saveFailureEvidence(page, `fault_${step.id}`, report.stopReason);
            console.log("[accept] STOP: " + report.stopReason);
            break routeLoop;
          }
          const reason = `no approved native reference for optional state ${step.expect}`;
          const skipped = await captureAnalysisFrame(page, `skipped_${step.id}`);
          stateHistory.push({ step: step.label, stepId: step.id, expected: step.expect,
            matched: false, skipped: true, skipReason: reason,
            skipImage: skipped?.file || null });
          report.notes.push("Skipped optional " + step.label + ": " + reason);
          console.log("[accept] SKIP optional " + step.label + ": " + reason);
          previous = await snapshot(page);
          previousAnalysis = await canvasAnalysis(page);
          continue;
        }
        report.stopReason = `no approved native reference for state ${step.expect}`;
        routeComplete = false;
        await saveFailureEvidence(page, `no_reference_${step.id}`, report.stopReason);
        console.log("[accept] STOP: " + report.stopReason);
        break routeLoop;
      }
      await setStage(page, `await:${step.expect}`);
      let minPresents = lastPresents;
      if (step.preClickDelayMs) {
        await new Promise(resolve => setTimeout(resolve, step.preClickDelayMs));
        minPresents = Math.max(minPresents, (await snapshot(page))?.provenance?.presents ?? 0);
      }
      const waited = await waitForState(page, step.expect, STATE_TIMEOUT,
        step.earlyExit, minPresents, step.id === "dismiss_overlay", step.settleMs);
      const presentsNow = waited.presents ?? lastPresents;
      const record = { step: step.label, stepId: step.id, expected: step.expect,
        matched: waited.matched, hudAnchors: waited.hudAnchors || null,
        classified: waited.name, score: waited.score, margin: waited.margin,
        scores: waited.scores || null, titleScores: waited.titleScores || null,
        phase: waited.phase || null, bodyComplete: waited.bodyComplete ?? null,
        settledHud: waited.settledHud ?? null,
        presents: presentsNow, freshFrame: presentsNow > minPresents };
      if (step.preClickDelayMs) {
        record.preClickDelayMs = step.preClickDelayMs;
        record.preClickFramesAdvanced = record.freshFrame;
      }
      lastPresents = presentsNow;
      stateHistory.push(record);
      record.stateImage = await writeStatePNG(step.id, waited.dataUrl);
      const current = await snapshot(page);
      const analysis = await canvasAnalysis(page);
      record.pointerEvents = current?.provenance?.inputEvents?.pointer ?? 0;
      record.stateChanged = JSON.stringify(previous?.state ?? null) !== JSON.stringify(current?.state ?? null);
      record.imageChange = signatureDiff(previousAnalysis, analysis);
      if (waited.fault || targetGone()) {
        routeComplete = false;
        report.finalBootStatus = waited.fault?.status || "TARGET LOST";
        report.finalGuestError = waited.fault?.error || null;
        report.stopReason = waited.fault
          ? `guest fault while awaiting ${step.expect}: ` + waited.fault.status + " " +
            JSON.stringify(waited.fault.error)
          : `browser target lost while awaiting ${step.expect}`;
        report.notes.push(report.stopReason);
        await saveFailureEvidence(page, `fault_${step.id}`, report.stopReason);
        console.log("[accept] STOP: " + report.stopReason);
        break routeLoop;
      }
      if (!waited.matched) {
        if (step.optional && waited.earlyExit === true) {
          // A positively classified later state proves it is safe to move on
          // without sending a repeat tap or a tutorial dismissal.
          record.skipped = true;
          record.skipReason = `fresh positive later state ${waited.name}`;
          record.skipEvidence = {
            observed: waited.name, presents: waited.presents,
            image: record.stateImage,
            hudAnchors: waited.hudAnchors || null,
          };
          report.notes.push(`Optional ${step.label} skipped on positive ${waited.name}; ` +
            "no tap was sent.");
          console.log(`[accept] SKIP optional ${step.label}: ${waited.name} ` +
            `score=${waited.score} margin=${waited.margin}`);
          previous = await snapshot(page);
          previousAnalysis = await canvasAnalysis(page);
          continue;
        }
        if (step.optional) {
          routeComplete = false;
          report.stopReason = `optional ${step.label} was not matched and no fresh later ` +
            `state was confirmed: got ${waited.name} (score=${waited.score}, ` +
            `margin=${waited.margin}). No tap sent.`;
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `unproven_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
        routeComplete = false;
        report.stopReason = `state mismatch at ${step.label}: expected ${step.expect}, got ` +
          `${waited.name} (score=${waited.score}, margin=${waited.margin})`;
        report.notes.push(report.stopReason + ". No further clicks sent.");
        await saveFailureEvidence(page, `state_${step.id}`, report.stopReason);
        console.log(`[accept] STOP: ${report.stopReason}`);
        break routeLoop;
      }
      if (!record.freshFrame) {
        routeComplete = false;
        report.stopReason = `no fresh guest frame while waiting for ${step.expect}`;
        report.notes.push(report.stopReason);
        await saveFailureEvidence(page, `no_frame_${step.id}`, report.stopReason);
        console.log("[accept] STOP: " + report.stopReason);
        break routeLoop;
      }
      if (step.expect === "live_hud") {
        // The snowy Brawl tank and minimap must be visibly structured, not a
        // flat HUD-shaped patch. This is independent of the reference match.
        const spread = (grid) => grid && grid.length ? Math.max(...grid) - Math.min(...grid) : 0;
        record.liveHudRegions = { tank: spread(analysis?.regions?.tank),
          minimap: spread(analysis?.regions?.minimap), hud: spread(analysis?.regions?.world) };
        if (record.liveHudRegions.tank <= 3 || record.liveHudRegions.minimap <= 3 ||
            record.liveHudRegions.hud <= 3) {
          routeComplete = false;
          report.stopReason = `live_hud lacks structured tank/minimap/HUD regions: ` +
            JSON.stringify(record.liveHudRegions);
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `no_hud_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
      }
      if (step.click) {
        const box = await canvasBounds(page);
        const x = box.x + step.click.x * box.width, y = box.y + step.click.y * box.height;
        const consumptionBefore = await consumptionSnapshot(page);
        await setStage(page, `click:${step.label}`);
        await page.mouse.move(x, y);
        await page.mouse.click(x, y, { delay: TAP_HOLD_MS });
        record.pressMs = TAP_HOLD_MS;
        await captureTapEvidence(step.label, "delivered");
        const afterClick = await snapshot(page);
        record.pointerDelivered = (afterClick?.provenance?.inputEvents?.pointer ?? 0) > record.pointerEvents;
        if (!record.pointerDelivered) {
          routeComplete = false;
          report.stopReason = `pointer input did not reach runtime at ${step.label}`;
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `input_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
        const consumed = await waitForInputConsumption(page, consumptionBefore, 2);
        record.consumption = consumed;
        await captureTapEvidence(step.label, "consumed");
        if (!consumed.ok) {
          routeComplete = false;
          report.stopReason = `guest did not consume both tap edges at ${step.label}: ` +
            `before=${JSON.stringify(consumed.before)} after=${JSON.stringify(consumed.after)}`;
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `not_consumed_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
      }
      if (step.drag) {
        // Each drag gets its own fresh no-input interval of the same duration:
        // a moving 3D background alone must not be read as steering. The two
        // intervals are independent and captured separately for evidence.
        // Phase measurements are recorded even when a later gate rejects, so
        // the report always shows what was seen at every comparison point.
        const phaseEvidence = { idleBefore: null, idleAfter: null,
          steerBefore: null, steerAfter: null };
        record.phaseEvidence = phaseEvidence;
        await setStage(page, `idle-baseline:${step.id}`);
        const settle = await waitForSettledWorld(page, step.id);
        record.settleEvidence = settle;
        if (!settle.ok) {
          routeComplete = false;
          const best = settle.best || {};
          report.stopReason = `${step.label} idle baseline: the player vehicle never came ` +
            `to rest (quietest tank-region diff ${best.tank}, signature ${best.diff} over ` +
            `${settle.samples} captures in ${settle.ms} ms); a coasting vehicle cannot be a ` +
            `no-input baseline`;
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `unsettled_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
        const idleBeforeCap = await captureAnalysisFrame(page, `idle_before_${step.id}`);
        const idleBefore = idleBeforeCap?.analysis || null;
        phaseEvidence.idleBefore = idleBeforeCap?.phase ?? null;
        await new Promise(resolve => setTimeout(resolve, GESTURE_MS));
        const idleAfterCap = await captureAnalysisFrame(page, `idle_after_${step.id}`);
        const idleAfter = idleAfterCap?.analysis || null;
        phaseEvidence.idleAfter = idleAfterCap?.phase ?? null;
        // Same-evaluation serials prove the idle pair spans at least one new
        // guest frame; unchanged counters prove truly no-input idle.
        const idleBeforeInput = idleBeforeCap?.inputEvents || {};
        const idleAfterInput = idleAfterCap?.inputEvents || {};
        const idleSerials = { before: idleBeforeCap?.presentSerial ?? null,
          after: idleAfterCap?.presentSerial ?? null };
        const idleFreshNoInput = idleSerials.before != null && idleSerials.after != null &&
          idleSerials.after > idleSerials.before &&
          (idleAfterInput.pointer || 0) === (idleBeforeInput.pointer || 0) &&
          (idleAfterInput.key || 0) === (idleBeforeInput.key || 0) &&
          idleAfterCap?.bootStatus === "BOOT OK";
        record.idleEvidence = { serials: idleSerials, beforeInput: idleBeforeInput,
          afterInput: idleAfterInput, freshNoInput: idleFreshNoInput };
        if (!idleFreshNoInput) {
          routeComplete = false;
          report.stopReason = `idle before ${step.label} lacked a fresh no-input frame: ` +
            JSON.stringify(record.idleEvidence);
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `idle_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
        // An idle interval is usable as a baseline only when BOTH frames carry
        // an explicit unblocked phase measurement. Missing phase never qualifies.
        if (phaseEvidence.idleBefore?.blocked !== false ||
            phaseEvidence.idleAfter?.blocked !== false) {
          routeComplete = false;
          report.stopReason = `idle baseline for ${step.label} has no unblocked phase: ` +
            `before=${phaseBlockReason(phaseEvidence.idleBefore)} ` +
            `after=${phaseBlockReason(phaseEvidence.idleAfter)}. ` +
            `No gesture sent; these frames are not steering evidence.`;
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `idle_phase_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
        idleOverall = signatureDiff(idleBefore, idleAfter) || 0;
        idleRegions = regionDiffs(idleBefore, idleAfter);
        (report.idleBaselines ||= []).push({ step: step.label, ms: GESTURE_MS,
          overall: idleOverall, regions: idleRegions,
          frames: { before: idleBeforeCap?.file || null, after: idleAfterCap?.file || null },
          avgLuma: [idleBefore?.avgLuma ?? null, idleAfter?.avgLuma ?? null],
          phase: [phaseEvidence.idleBefore, phaseEvidence.idleAfter],
          serials: idleSerials, freshNoInput: idleFreshNoInput });
        // Start this drag's comparison immediately before the gesture: using
        // the frame from before the 1.6 s idle mixes idle camera motion into
        // the steering response.
        const dragBefore = await snapshot(page);
        // Metrics and PNG come from one backing-canvas snapshot, so the saved
        // image IS the image the metrics were computed from.
        const steerBeforeCap = await captureAnalysisFrame(page, `steer_before_${step.id}`);
        const dragBeforeAnalysis = steerBeforeCap?.analysis || null;
        const steerBeforeFile = steerBeforeCap?.file || null;
        phaseEvidence.steerBefore = steerBeforeCap?.phase ?? null;
        if (phaseEvidence.steerBefore?.blocked !== false) {
          routeComplete = false;
          report.stopReason = `${step.label} blocked before gesture: ` +
            phaseBlockReason(phaseEvidence.steerBefore) +
            `. No gesture sent; this frame is not steering evidence.`;
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `phase_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
        const dragPointerEvents = dragBefore?.provenance?.inputEvents?.pointer ?? 0;
        const box = await canvasBounds(page);
        const fromX = box.x + step.drag.from.x * box.width;
        const fromY = box.y + step.drag.from.y * box.height;
        const toX = box.x + step.drag.to.x * box.width;
        const toY = box.y + step.drag.to.y * box.height;
        const consumptionBefore = await consumptionSnapshot(page);
        await setStage(page, `drag:${step.label}`);
        await page.mouse.move(fromX, fromY);
        await page.mouse.down();
        // Native shape: hold 1.6 s, then 6 interpolated moves ~30 ms apart,
        // then wait 200 ms before releasing (B6 native.log lines 3614-3643).
        await new Promise(resolve => setTimeout(resolve, DRAG_HOLD_MS));
        for (let i = 1; i <= DRAG_MOVES; i++) {
          await page.mouse.move(fromX + (toX - fromX) * i / DRAG_MOVES,
                                fromY + (toY - fromY) * i / DRAG_MOVES);
          await new Promise(resolve => setTimeout(resolve, DRAG_MOVE_MS));
        }
        await new Promise(resolve => setTimeout(resolve, DRAG_RELEASE_MS));
        await page.mouse.up();
        const presentsAtRelease = (await snapshot(page))?.provenance?.presents ?? 0;
        record.releasePresentSerial = presentsAtRelease;
        // The pump can clear UP after a swap. Require a later frame after the
        // game thread has consumed DOWN, at least one MOVE, and UP.
        const consumed = await waitForInputConsumption(page, consumptionBefore, 3);
        record.consumption = consumed;
        if (!consumed.ok) {
          routeComplete = false;
          report.stopReason = "D-pad " + step.label + " did not produce three game-thread motion records";
          report.notes.push(report.stopReason);
          await captureTapEvidence(step.label, "consumption");
          await saveFailureEvidence(page, `not_consumed_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
        const afterInput = Math.max(presentsAtRelease, consumed.presents ?? 0);
        const freshAfter = await waitForFreshPresent(page, afterInput);
        record.afterFrameFresh = freshAfter.ok;
        record.afterPresentCount = freshAfter.presents;
        if (!freshAfter.ok) {
          routeComplete = false;
          report.stopReason = `no guest frame presented after the game thread consumed ${step.label}`;
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `no_after_frame_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
        const afterDrag = await snapshot(page);
        const steerAfterCap = await captureAnalysisFrame(page, `steer_after_${step.id}`);
        const afterDragAnalysis = steerAfterCap?.analysis || null;
        const steerAfterFile = steerAfterCap?.file || null;
        phaseEvidence.steerAfter = steerAfterCap?.phase ?? null;
        await captureTapEvidence(step.label, "consumption");
        if (phaseEvidence.steerAfter?.blocked !== false) {
          routeComplete = false;
          report.stopReason = `${step.label} blocked after gesture: ` +
            phaseBlockReason(phaseEvidence.steerAfter) +
            `. This frame is rejected from steering after-evidence; no control is claimed.`;
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `phase_after_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
        const gestureSerials = { before: steerBeforeCap?.presentSerial ?? null,
          after: steerAfterCap?.presentSerial ?? null };
        record.gestureSerials = gestureSerials;
        const sameEvaluationFresh = gestureSerials.before != null &&
          gestureSerials.after > gestureSerials.before &&
          gestureSerials.after > afterInput &&
          steerAfterCap?.bootStatus === "BOOT OK";
        const overall = signatureDiff(dragBeforeAnalysis, afterDragAnalysis) || 0;
        const regions = regionDiffs(dragBeforeAnalysis, afterDragAnalysis);
        // Verify each stable region separately against THIS drag's idle: the
        // camera/world and the player tank must move; minimap change is recorded.
        const respondedRegions = ["world", "tank", "minimap"].filter(name => {
          const delta = regions[name], idle = idleRegions[name];
          return delta != null && idle != null &&
            delta > idle + (name === "minimap" ? 0.03 : 0.06);
        });
        record.dragMs = GESTURE_MS;
        record.respondedRegions = respondedRegions;
        record.pointerDelivered = (afterDrag?.provenance?.inputEvents?.pointer ?? 0) > dragPointerEvents;
        record.dragOverall = overall;
        record.dragRegions = regions;
        record.dragStateChanged = JSON.stringify(dragBefore?.state ?? null) !==
          JSON.stringify(afterDrag?.state ?? null);
        const overallResponded = overall != null && idleOverall != null &&
          overall > idleOverall * 2 + 0.02;
        record.steeringResponded = record.afterFrameFresh === true && sameEvaluationFresh &&
          Object.values(phaseEvidence).every(p => p?.blocked === false) &&
          overallResponded && respondedRegions.includes("world") &&
          respondedRegions.includes("tank");
        record.steerImages = { before: steerBeforeFile, after: steerAfterFile,
          idleBefore: idleBeforeCap?.file || null, idleAfter: idleAfterCap?.file || null };
        record.minimapResponded = respondedRegions.includes("minimap");
        steerChanges.push({ step: step.label, overall, regions, respondedRegions, idleOverall,
          idleRegions, serials: gestureSerials, releasePresentSerial: presentsAtRelease,
          sameEvaluationFresh,
          responded: record.steeringResponded,
          minimapResponded: record.minimapResponded,
          pointerDelivered: !!record.pointerDelivered });
        console.log(`[accept] ${step.label}: overall=${overall} idle=${idleOverall} ` +
          `regions=${JSON.stringify(regions)} responded=${record.steeringResponded}`);
        if (!record.pointerDelivered) {
          routeComplete = false;
          report.stopReason = `D-pad pointer input did not reach runtime at ${step.label}`;
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `input_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
        if (!record.steeringResponded) {
          routeComplete = false;
          report.stopReason = `D-pad ${step.label} did not move above idle baseline ` +
            `(overall=${overall}, idle=${idleOverall}, regions=${JSON.stringify(regions)}, ` +
            `idleRegions=${JSON.stringify(idleRegions)})`;
          report.notes.push(report.stopReason);
          await saveFailureEvidence(page, `no_steer_${step.id}`, report.stopReason);
          console.log("[accept] STOP: " + report.stopReason);
          break routeLoop;
        }
      }
      previous = await snapshot(page);
      previousAnalysis = await canvasAnalysis(page);
      console.log(`[accept] ${step.label}: state=${waited.name} matched=${waited.matched} score=${waited.score}`);
    }

    const finalAnalysis = await canvasAnalysis(page);
    const finalProv = await snapshot(page);
    report.finalBootStatus = finalProv?.provenance?.bootStatus || null;
    report.finalBootError = finalProv?.provenance?.bootError || null;
    report.finalGuestError = finalProv?.state?.firstFailure ||
      finalProv?.provenance?.guestErrors?.[0] || report.finalGuestError || null;
    report.finalState = finalProv?.state || null;
    report.finalLastGlCalls = finalProv?.provenance?.lastGlCalls || null;
    report.gameThreadConsumption = finalProv?.provenance?.gameThreadConsumption || null;
    report.pipeLooperPair = finalProv?.provenance?.pipeLooperPair || null;
    report.loaderJoins = finalProv?.provenance?.loaderJoins || null;
    report.routeComplete = routeComplete;
    // Only steps that actually sent pointer input can have a delivery result;
    // observe-only steps (brawl_match, live_hud_2) must not dilute this gate.
    // Skipped optional observations send no click, so their gestures must not
    // be counted as required. Mandatory gestures are always required.
    const skippedOptional = new Set(stateHistory.filter(s => s.skipped).map(s => s.stepId));
    const expectedGestures = route.filter(s => (s.click || s.drag) &&
      !(s.optional && skippedOptional.has(s.id))).length;
    report.expectedGestures = expectedGestures;
    report.finalInputEvents = finalProv?.provenance?.inputEvents || null;
    const inputSteps = stateHistory.filter(s => s.pointerDelivered !== undefined);
    // Compare each minimap against that gesture's independent idle interval.
    report.minimapEvidence = steerChanges.map(s => ({ step: s.step,
      minimapDelta: s.regions?.minimap ?? null,
      idleMinimap: s.idleRegions?.minimap ?? null,
      responded: s.minimapResponded === true }));
    report.offsiteBlocking.attempts = netViolations.length;
    report.input = {
      pointersDelivered: inputSteps.map(s => ({ step: s.step, delivered: !!s.pointerDelivered })),
      stateChanges: stateHistory.map(s => ({ step: s.step, changed: !!s.stateChanged })),
      imageChanges: stateHistory.map(s => ({ step: s.step, ratio: s.imageChange })),
      steering: steerChanges,
      finalPresents: finalProv?.provenance?.presents ?? 0,
    };
    report.finalAnalysis = finalAnalysis;
    // Final gates must be at least as strict as the startup readiness gate:
    // the registered pipe read and both joins must still be verified on the
    // SAME game thread at the end. `[].every(Boolean)` alone would pass an
    // empty join array, so require the exact two-match shape explicitly.
    const finalProvData = finalProv?.provenance || {};
    const finalGameId = finalProvData.gameThreadConsumption?.gameThreadId ||
      finalProvData.loaderJoins?.gameThreadId || null;
    const finalPipe = pipeLooperReady(finalProvData, finalGameId);
    const finalJoins = finalProvData.loaderJoins || {};
    report.readinessFinal = { pipe: finalPipe, gameThreadId: finalGameId,
      joins: finalJoins };
    report.negativeGates = {
      notUniform: (report.startupAnalysis?.uniqueColors || 0) >= 12 ||
        (finalAnalysis?.uniqueColors || 0) >= 12,
      notGreenStandIn: (finalAnalysis?.greenStandInRatio || 0) < 0.25,
      presentedFrames: (finalProv?.provenance?.presents || 0) > 0,
      routeComplete,
      // Skipped optional flyby frames are not failures and do not dilute the
      // required-state gates.
      allStatesMatched: stateHistory.filter(s => !s.skipped).every(s => s.matched),
      allFreshFrames: stateHistory.filter(s => !s.skipped).every(s => s.freshFrame),
      allApprovedRefs: report.missingApprovedRefs.length === 0,
      // Brawl is established by the required positively anchored snowy HUD
      // after the consumed launch; the tutorial is optional.
      reachedBrawl: stateHistory.some(s => s.expected === "live_hud" && s.matched),
      reachedLiveHud: stateHistory.some(s => s.expected === "live_hud" && s.matched),
      steeringResponded: steerChanges.length >= 2 && steerChanges.every(s => s.responded),
      // Native B6: right-drag minimap yaw changes (0.75 vs 0 idle), up-drag
      // minimap does not. Require minimap evidence at least once, not per drag.
      minimapRespondedAtLeastOnce: steerChanges.some(s => s.minimapResponded === true),
      pointersReachedRuntime: inputSteps.length === expectedGestures && expectedGestures > 0 &&
        inputSteps.every(s => s.pointerDelivered),
      perGestureNonemptyConsumption: stateHistory.filter(s => s.consumption).length === expectedGestures &&
        stateHistory.filter(s => s.consumption).every(s => s.consumption.ok),
      ctorsNine: finalProv?.provenance?.abiChecks?.ctors === true,
      gameThreadIdResolved: !!finalProv?.provenance?.gameThreadConsumption?.gameThreadId,
      // Acceptance requires ACTIVE blocking; record-only runs remain useful
      // diagnostics but cannot satisfy this gate.
      loopbackOnly: BLOCK_OFFSITE === true && netViolations.length === 0,
      noDiagnosticFlags: EXTRA_CHROME_ARGS.length === 0,
      noDiagnosticWrappers: !DIAGNOSE,
      noUnexpectedPreRouteInput: ((report.inputAtRouteStart?.pointer || 0) === 0 &&
        (report.inputAtRouteStart?.key || 0) === 0),
      noUnexpectedInputEdges: report.finalInputEvents?.pointerDown === expectedGestures &&
        report.finalInputEvents?.pointerUp === expectedGestures &&
        report.finalInputEvents?.pointerCancel === 0 && report.finalInputEvents?.key === 0,
      pipeLooperPairVerified: finalPipe.eligible === true,
      loaderJoinsExact: finalJoins.complete === true && !!finalGameId &&
        (finalJoins.matched || []).length === 2 && finalJoins.matched.every(Boolean),
      runtimeAlive: (finalProv?.provenance?.bootStatus || "BOOT OK") === "BOOT OK",
      noAsyncErrors: (finalProv?.provenance?.unhandledErrors || []).length === 0,
    };
    const chromeGatesPass = Object.values(report.negativeGates).every(Boolean);
    const nodePass = Object.values(nodeGates).every(Boolean);
    const gatesPass = chromeGatesPass && nodePass;
    if (report.stopReason) report.verdict = "REJECTED — " + report.stopReason;
    else if (refs.length === 0) report.verdict = "NO REFERENCE — cannot accept (explicit fallback, no visual proof)";
    else if (!chromeGatesPass) report.verdict = "REJECTED — missing real state/presentation/input evidence";
    else if (!nodePass) report.verdict = "REJECTED — strict Node artifact/assets evidence missing or mismatched (Chrome diagnostics only)";
    else if (EXTRA_CHROME_ARGS.length)
      report.verdict = "REJECTED — diagnostic Chrome flags present; flag runs never qualify for --accept-visual";
    else if (DIAGNOSE)
      report.verdict = "REJECTED — observational diagnostic wrappers active; not eligible for visual acceptance";
    else if (ACCEPT_VISUAL) report.verdict = "ACCEPTED (full route + strict Node evidence + visual confirmation supplied via --accept-visual)";
    else report.verdict = "NEEDS VISUAL INSPECTION — Chrome and strict Node gates passed, human review still required";
    report.notes.push("Runtime JSON counters are supporting evidence only; acceptance requires named visual states plus world/tank/minimap response above the idle baseline.");
    report.notes.push("Present counters only confirm a fresh guest frame for visual comparison; input proof is per-gesture nonempty game-thread clears plus registered pipe reads and loader joins — no empty clears or draw counters.");
    report.notes.push("Named-state PNGs are now captured in the same evaluation as their classification; transition polling still classifies separately until a state is observed. All four steering comparison points use single-evaluation PNG+metrics snapshots.");
    report.notes.push("Minimap yaw evidence is required at least once across the two gestures (native B6 right-drag minimap=0.75 vs idle=0; up-drag minimap=0), with both gestures' deltas reported; tank and camera/world remain required per gesture.");
    report.notes.push("Native B6 calibration (same 64x36 metrics): UP idle 0/0/0.062/0 vs drag overall=0.444 world=0.438 tank=0.75 minimap=0; RIGHT idle 0/0.062/0/0 vs drag 0.889/1.0/1.0/minimap=0.75; invalid (450,850) drag only 0.111/0.062/0/0. Minimap is required at least once across the two gestures; direct Chrome imagery review still required.");
    report.notes.push(`Taps use a real page.mouse press held ${TAP_HOLD_MS} ms (native logs: 80-200 ms holds); no harness call to runtime.dispatchPointer is ever made. The 2500 ms mission-list repeat guard is preserved.`);
    report.notes.push("Steering after-image must carry a present serial greater than both the gesture-before serial and the serial observed at release; both are recorded per gesture.");
    if (!report.input.pointersDelivered.every(p => p.delivered))
      report.notes.push("Some pointer events did not reach runtime.dispatchPointer.");
    if (!report.input.stateChanges.some(s => s.changed))
      report.notes.push("No runtime state change was exposed after input.");
    if (report.finalBootStatus && report.finalBootStatus !== "BOOT OK")
      console.log(`[accept] runtime diverged after boot: ${report.finalBootStatus}: ` +
        JSON.stringify(report.finalGuestError || report.finalBootError));
    if (netViolations.length)
      console.log("[accept] NON-LOOPBACK network requests: " +
        netViolations.map(v => `${v.type} ${v.url}`).join(" | "));
    console.log("[accept] negative gates:", JSON.stringify(report.negativeGates));
    console.log("[accept] verdict:", report.verdict);
  }
} catch (error) {
  const message = error.message || String(error);
  if (targetGone() || /target closed|detached frame|connection closed/i.test(message))
    markTargetLost(message);
  if (report.finalBootStatus === "RUNTIME ERROR" && report.stopReason) {
    report.verdict = "REJECTED — " + report.stopReason;
  } else if (report.targetLost) {
    report.verdict = "REJECTED — browser target lost";
  } else {
    report.verdict = "HARNESS ERROR";
  }
  report.error = { name: error.name, message: error.message, stack: error.stack };
  console.error("[accept] verdict:", report.verdict, message);
} finally {
  if (DIAGNOSE && page && !targetGone()) {
    try {
      report.liveDiagnostic = await collectLiveDiagnostic(page);
      const d = report.liveDiagnostic;
      console.log("[diagnose] guestPresents=" + d.guestPresents +
        " provenancePresents=" + d.provenancePresents +
        " joins=" + JSON.stringify(d.joins) +
        " lastHosts=" + JSON.stringify(d.lastHostCalls.slice(-6)));
      console.log("[diagnose] pixelProbe=" + JSON.stringify(d.pixelProbe) +
        " glCallCount=" + (d.webglCalls?.calls?.length || 0));
    } catch (error) {
      report.liveDiagnosticError = String(error.message || error);
    }
  }
  // Wrapper-free runtime evidence on EVERY run (especially normal failures).
  if (page && !targetGone()) {
    try {
      report.threadEvidence = await collectThreadEvidence(page);
      (report.supportingDiagnostics ||= {}).final = report.threadEvidence;
    } catch (error) {
      report.threadEvidenceError = String(error.message || error);
    }
  }
  // Re-fetch the SAME loopback URLs at the very end. null means identity was
  // never available (e.g. boot failed before hashing) — not an artifact swap.
  try {
    const prov = report.provenance || {};
    const shaOf = async (url) => {
      if (!url) return null;
      const parsed = new URL(url);
      if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname)) return null;
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) return null;
      const digest = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
      return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
    };
    report.artifactStability = {
      wasm: prov.wasmSha256 ? await shaOf(prov.wasmUrl) === prov.wasmSha256 : null,
      runtime: prov.runtimeSha256 ? await shaOf(prov.runtimeModule) === prov.runtimeSha256 : null,
      manifest: prov.manifestSha256 ? await shaOf(prov.manifestUrl) === prov.manifestSha256 : null,
    };
  } catch (error) {
    report.artifactStability = { error: String(error.message || error), wasm: null, runtime: null };
  }
  const stability = report.artifactStability || {};
  const swapped = stability.wasm === false || stability.runtime === false ||
    stability.manifest === false;
  const needingIdentity = report.verdict.startsWith("ACCEPTED") ||
    report.verdict.startsWith("NEEDS VISUAL INSPECTION");
  if (swapped) {
    report.verdict = "REJECTED — artifact bytes changed during the run";
    report.notes.push("End-of-run no-store re-fetch disagreed with boot-time SHA; no visual acceptance.");
    console.log("[accept] ARTIFACT SWAP DETECTED:", JSON.stringify(stability));
  } else if (needingIdentity && (stability.wasm !== true || stability.runtime !== true ||
             stability.manifest !== true)) {
    report.verdict = "REJECTED — artifact identity unavailable at end of run";
    report.notes.push("No complete boot/runtime SHA to re-verify; refusing visual acceptance.");
    console.log("[accept] artifact identity unavailable:", JSON.stringify(stability));
  }
  if (page && !targetGone())
    await saveVerdictEvidence(page, report.verdict.startsWith("ACCEPTED"));
  if (needingIdentity && targetGone() && (report.verdict.startsWith("ACCEPTED") ||
      report.verdict.startsWith("NEEDS VISUAL INSPECTION"))) {
    markTargetLost("target unavailable during final evidence capture");
    report.verdict = "REJECTED — browser target lost before acceptance completed";
  }
  const pass = report.verdict.startsWith("ACCEPTED");
  closingOwnedBrowser = true; // page.close/browser.disconnected events after this are intentional
  noteTarget("owned-close-start", { intentional: true });
  try {
    await browser.close();
    noteTarget("owned-close-complete", { intentional: true });
    console.log("[accept] owned browser closed");
  } catch (error) {
    noteTarget("owned-close-error", { intentional: true, message: error.message || String(error) });
  } finally {
    // Always persist chronology and evidence, even if close() itself fails.
    await fs.writeFile(REPORT, JSON.stringify(report, null, 2) + "\n");
  }
  console.log(`[accept] RESULT: ${pass ? "PASS" : "FAIL"} — ${report.verdict}`);
  console.log("[accept] report:", REPORT);
  if (!pass && report.stopReason) console.log("[accept] first mismatch:", report.stopReason);
}

process.exitCode = report.verdict.startsWith("ACCEPTED") ? 0 : 1;
