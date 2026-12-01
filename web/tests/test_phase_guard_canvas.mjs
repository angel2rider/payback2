/**
 * Narrow regression check for the acceptance phase guard.
 *
 * Verifies that the EXACT guard shipped in web/translated/acceptance.mjs, when
 * fed real Chromium canvas drawImage(256x144) samples of the saved fixtures,
 * still blocks the false Brawl-title and drowning captures and still leaves
 * the genuine native post-title frames and the known falling/pre-overlay
 * limitation unblocked. No live game, server, port, profile or --accept-visual
 * is involved: every fixture is loaded from a file as a data: URL.
 *
 * Usage:
 *   PB_PHASE_FIXTURES=/path/measurements.json \
 *   PB_PHASE_TITLE_REF=/path/brawl_match.png \
 *   PB_PHASE_EXTRA_FIXTURES=/path/fixtures.json node web/tests/test_phase_guard_canvas.mjs
 *
 * The approved native Brawl ref MUST come from PB_PHASE_TITLE_REF or from an
 * extra-manifest entry with role:"reference"; no historical run path is baked in.
 */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, "..", "..");
const ACCEPTANCE = process.env.PB_PHASE_ACCEPTANCE ||
  path.join(ROOT, "web", "translated", "acceptance.mjs");
const MANIFEST = process.env.PB_PHASE_FIXTURES || null;
const EXTRA_PATH = process.env.PB_PHASE_EXTRA_FIXTURES || null;

// The 12 saved fixtures and the outcome the guard must produce. `why` is the
// human-readable reason; it is also printed so the known limitation stays
// visible rather than being silently reclassified as a pass.
const EXPECT = [
  ["wasm_fp", "state_live_hud_1.png", true, "false Brawl title (intro flyby)"],
  ["wasm_fp", "state_live_hud_2.png", true, "false Brawl title (slid)"],
  ["body_fp", "state_live_hud_1.png", false, "KNOWN LIMITATION: falling/pre-overlay frame"],
  ["body_fp", "state_live_hud_2.png", false, "KNOWN LIMITATION: falling/pre-overlay frame"],
  ["body_fp", "state_steer_1.png", true, "drowning overlay (DROWNED!)"],
  ["body_fp", "frame_idle_before_steer_1.png", true, "drowning overlay, idle before"],
  ["body_fp", "frame_idle_after_steer_1.png", true, "drowning overlay, idle after"],
  ["body_fp", "frame_steer_before_steer_1.png", true, "drowning overlay, before gesture"],
  ["body_fp", "frame_steer_after_steer_1.png", true, "drowning overlay, after gesture"],
  ["native_post_title", "live_hud.png", false, "genuine native post-title HUD"],
  ["native_post_title", "steered_hud.png", false, "genuine native steered HUD"],
  ["old_intro_ref", "live_hud.png", true, "BRAWL flyby title (not post-title)"],
];

// Evaluate the exact browser callback, which closes over the Brawl reference.
function extractPrepareCallback(source) {
  const start = source.indexOf("async function prepareReferences(page) {");
  const end = source.indexOf("\n}\n", start);
  if (start < 0 || end < 0) throw new Error("prepareReferences not found in " + ACCEPTANCE);
  return source.slice(start, end + 2);
}

async function resolveDriver() {
  if (process.env.PB_BROWSER_DRIVER) return pathToFileURL(path.resolve(process.env.PB_BROWSER_DRIVER)).href;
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

const prepareSource = extractPrepareCallback(await fs.readFile(ACCEPTANCE, "utf8"));
const manifest = MANIFEST ? JSON.parse(await fs.readFile(MANIFEST, "utf8")) : {};
const extra = EXTRA_PATH
  ? (JSON.parse(await fs.readFile(EXTRA_PATH, "utf8")).fixtures || []) : [];
const titleReference = process.env.PB_PHASE_TITLE_REF ||
  extra.find(fixture => fixture.role === "reference")?.path;
if (!titleReference) throw new Error("approved Brawl ref required: set PB_PHASE_TITLE_REF or add role:\"reference\" to PB_PHASE_EXTRA_FIXTURES");
const png = async file => "data:image/png;base64," + (await fs.readFile(file)).toString("base64");
const refs = [{ name: "brawl_match", label: "brawl_match", dataUrl: await png(titleReference) }];
const fixtures = [];
for (const [group, name, expectedBlocked, why] of EXPECT) {
  const file = manifest[group]?.[name]?.path;
  if (!file) continue; // 12-case manifest is optional when extra fixtures are supplied
  const outcome = why.startsWith("drowning overlay") ? "death" : expectedBlocked ? "intro" : "N/A";
  fixtures.push({ id: `${group}/${name}`, dataUrl: await png(file), expectedBlocked, outcome, why });
}
for (const fixture of extra) {
  if (fixture.role !== "reference")
    fixtures.push({ ...fixture, dataUrl: await png(fixture.path) });
}

const driverPath = await resolveDriver();
const driver = await import(driverPath);
const puppeteer = driver.puppeteer || driver.default;
if (!puppeteer?.launch) throw new Error("Browser driver does not export Puppeteer");
const browser = await puppeteer.launch({
  executablePath: process.env.PB_CHROME || (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : undefined),
  headless: true,
});
let failures = 0;
try {
  const page = await browser.newPage();
  const prepare = new Function("refs", "return (" + prepareSource + ")")(refs);
  await prepare(page);
  const results = await page.evaluate(async (fixtures) => {
    const { W, H, phaseGuard, minimapRim } = window.__PB_REF_CACHE;
    const out = [];
    for (const f of fixtures) {
      const img = new Image();
      img.src = f.dataUrl;
      await img.decode();
      // Same canvas path the acceptance harness uses for gesture PNGs.
      const canvas = document.createElement("canvas");
      canvas.width = 256; canvas.height = 144;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, W, H);
      const data = ctx.getImageData(0, 0, W, H).data;
      out.push({ id: f.id, phase: phaseGuard(data, W, H), rim: minimapRim(data, W) });
    }
    return out;
  }, fixtures);
  if (!fixtures.length) throw new Error("no fixtures: supply PB_PHASE_FIXTURES and/or PB_PHASE_EXTRA_FIXTURES");

  console.log("fixture".padEnd(46), "blocked", "title", "death columns", "mask", "rim", "why");
  for (const { id, phase, rim } of results) {
    const f = fixtures.find(fixture => fixture.id === id);
    const ok = (f.expectedBlocked == null || phase.blocked === f.expectedBlocked) &&
      (f.outcome !== "intro" || phase.introVisible) &&
      (f.outcome !== "death" || phase.deathVisible) &&
      (f.outcome !== "no-death" || !phase.deathVisible) &&
      (f.maxDeathMask == null || phase.deathMaskOverlap < f.maxDeathMask) &&
      (f.outcome !== "blocked" || phase.blocked) &&
      (f.minimapPresent == null || (rim >= 10) === f.minimapPresent);
    if (!ok) failures++;
    console.log((ok ? "PASS " : "FAIL ") + id.padEnd(40), String(phase.blocked).padEnd(7),
      String(phase.titleCorrelation).padEnd(6), phase.deathColumns.join("/").padEnd(13),
      String(phase.deathMaskOverlap).padEnd(5),
      String(rim).padEnd(3), f.why);
  }
  console.log(failures ? `FAILED (${failures} mismatches)` : `PASS: ${results.length}/${results.length} Chromium canvas fixtures`);
  if (failures) process.exitCode = 1;
} finally {
  await browser.close();
}
