// Offscreen puppeteer launcher for the coverage/probe harness.
//
// Two properties are required at once, and getting one of them wrong invalidates
// the measurement:
//   1. The window must NEVER appear over the user's other applications.
//   2. The renderer must not be throttled - an occluded/backgrounded window has
//      RAF and audio throttled, which is exactly what these probes measure.
// Hence: positioned offscreen AND occlusion/backgrounding switches disabled.
// Do not "simplify" this to headless: headless Chrome here is capped at ~30 s of
// useful runtime, far too short for a match sweep.
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";

const require = createRequire(import.meta.url);

// Resolve puppeteer-core without hardcoding one machine's npx cache path.
// Order: PB_PUPPETEER -> resolvable module -> newest npx cache entry.
function resolvePuppeteer() {
  const tried = [];
  if (process.env.PB_PUPPETEER) {
    tried.push(process.env.PB_PUPPETEER);
    return require(process.env.PB_PUPPETEER);
  }
  for (const c of ["puppeteer-core", "puppeteer"]) {
    try { return require(c); } catch (e) { tried.push(c); }
  }
  try {
    const npxRoot = path.join(process.env.HOME || "", ".npm", "_npx");
    for (const d of fs.readdirSync(npxRoot).sort().reverse()) {
      const p = path.join(npxRoot, d, "node_modules", "puppeteer-core", "lib", "puppeteer", "puppeteer-core.js");
      if (fs.existsSync(p)) { tried.push(p); return require(p); }
    }
  } catch (e) { tried.push("npx cache: " + (e && e.message || e)); }
  throw new Error("puppeteer-core not found. Set PB_PUPPETEER to the puppeteer-core entry point. Tried: " + tried.join(", "));
}

export const CHROME = process.env.PB_CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export const launch = (overrides = {}) => {
  const puppeteer = resolvePuppeteer();
  return puppeteer.launch({
    executablePath: CHROME,
    headless: false,
    args: [
      "--no-sandbox",
      "--autoplay-policy=no-user-gesture-required",
      "--window-position=-4000,-4000",     // offscreen: never covers user windows
      "--window-size=1280,760",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      "--no-first-run",
      "--no-default-browser-check",
    ],
    protocolTimeout: 900000,
    ...overrides,
  });
};
