#!/usr/bin/env node
/**
 * Mobile / touch acceptance harness for the statically translated Payback 2 scene.
 *
 * This is EMULATION, not a device. It answers "what breaks on phone-class
 * configurations?", not "does this work on an iPhone".
 *
 * PROVEN by this harness (measured, recorded in the JSON report):
 *   - the page boots the 384 MiB Wasm scene and presents frames under a mobile
 *     viewport / DPR / touch-emulation configuration in Chrome on this machine;
 *   - DOM `pointerdown` events reach the page with pointerType "touch" and the
 *     page's own pointer path forwards them to runtime.dispatchPointer;
 *   - the guest game thread CONSUMES those touch events: cumulative
 *     motionConsumed / gameClearCount advance with a fresh successful managed
 *     clear on the tagged game thread (not merely "an event was sent");
 *   - the canvas actually changed away from the boot/welcome frame and is
 *     animating, i.e. the menu was left, with the measured deltas recorded;
 *   - JS heap, WebAssembly.Memory size and fetched-asset bytes;
 *   - console errors, page errors, failed requests, WebGL context loss.
 *
 * NOT PROVEN here:
 *   - real GPU/driver behaviour, real compositor scheduling, thermal or battery
 *     throttling, real digitizer latency and multi-touch jitter;
 *   - iOS Safari / WebKit at all. The "ios-approx" profile is Chrome with an
 *     iPad UA + touch emulation; it only approximates WebKit's viewport and
 *     input shape. WebKit-only limits (per-tab memory cap, Wasm memory growth
 *     policy, JIT/Wasm compile timing, SharedArrayBuffer/COOP rules) cannot be
 *     proven on this machine and are listed as open risks in the report.
 *
 * Nothing in the page is modified and no gate is weakened: the only additions
 * are PASSIVE observers installed with evaluateOnNewDocument (event-type
 * counters and a `webglcontextlost` flag) that never dispatch, draw or mutate
 * state. page.mouse is never used for navigation — the menu route and the
 * D-pad drag are driven exclusively through page.touchscreen / CDP touch.
 *
 * TWO SESSIONS PER PROFILE (measured host constraint, not a shortcut):
 * on the machine this harness was developed on, every headless Chrome process
 * is terminated ~30 s after launch — reproduced with the game page, with
 * about:blank and with a bare CLI launch, so the browser reaper is the host,
 * not the page. Each profile is therefore measured in two independent
 * sessions, each comfortably inside that window, and both are recorded in the
 * report under `sessions` with their wall-clock duration:
 *   session "perf"        : boot -> fixed fps window -> memory/environment,
 *                           running at the profile's CPU-throttle rate;
 *   session "interaction" : boot -> touch-only menu route -> touch drag on the
 *                           D-pad -> after-route frame proof, at 1x speed
 *                           (event-path facts, not timing facts).
 * Set PB_SINGLE_SESSION=1 where the host does not reap the browser to run a
 * single session per profile; the JSON then reports one session entry.
 *
 * Usage:
 *   node web/translated/mobile_acceptance.mjs [--profiles=id,id] [--cpu-rate=N]
 *     [--url=...] [--fps-window-ms=15000] [--boot-timeout-ms=240000]
 *     [--session-budget-ms=28500] [--steady-fps-ms=3000] [--route-settle-ms=8000]
 * Exit code: 0 only when every selected profile passes its hard gates
 * (boot, first frame, touch route, steering consumption).
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const options = Object.fromEntries(process.argv.slice(2).map(arg => {
  const [key, ...value] = arg.replace(/^--/, "").split("=");
  return [key, value.join("=") || "true"];
}));

const SCRATCH = process.env.PB_SCRATCH_DIR || path.join(os.tmpdir(), "opencode", "payback-mobile");
const SHOTS = path.join(SCRATCH, "shots");
const REPORT = path.resolve(SCRATCH, options.report || "mobile_acceptance_report.json");
const URL_ = options.url || process.env.PB_STATIC_URL ||
  "http://127.0.0.1:8011/web/translated/index.html";
const BOOT_TIMEOUT_MS = Number(options["boot-timeout-ms"] || 240000);
const FPS_WINDOW_MS = Number(options["fps-window-ms"] || 15000);
const TAP_HOLD_MS = Number(options["tap-hold-ms"] || 120);
const TAP_SETTLE_MS = Number(options["tap-settle-ms"] || 1800);
const TAP_CONSUME_TIMEOUT_MS = Number(options["tap-consume-timeout-ms"] || 10000);
// Native B6 gesture shape, identical to the desktop harness: 1.6 s hold, six
// ~30 ms interpolated moves, 200 ms before release.
const DRAG_HOLD_MS = Number(options["drag-hold-ms"] || 1600);
const DRAG_MOVES = Number(options["drag-moves"] || 6);
const DRAG_MOVE_MS = Number(options["drag-move-ms"] || 30);
const DRAG_RELEASE_MS = Number(options["drag-release-ms"] || 200);
const MIN_DRAG_MOTION_RECORDS = 3;
const ONLY = options.profiles ? options.profiles.split(",").map(s => s.trim()) : null;
const CPU_RATE_OVERRIDE = options["cpu-rate"] ? Number(options["cpu-rate"]) : null;
// "Left the menu" evidence floors. Both numbers are reported per profile so a
// reader can audit them instead of trusting the boolean.
const MENU_DELTA_RMS_MIN = Number(options["menu-delta-min"] || 18);
const ANIMATION_RMS_MIN = Number(options["animation-delta-min"] || 2);
// Post-route settle budget: the level streams in after the last tap and the
// canvas is legitimately black while it does, so the "left the menu" proof is
// polled instead of sampled once.
const ROUTE_SETTLE_MS = Number(options["route-settle-ms"] || 8000);
const ROUTE_SETTLE_STEP_MS = Number(options["route-settle-step-ms"] || 600);
// Short post-route present window: it distinguishes "renders nothing" from
// "the boot fps window landed inside the level-load stall" without eating
// the whole session budget.
const STEADY_FPS_MS = Number(options["steady-fps-ms"] || 3000);

// Known-good menu route (game-space 1920x1080, same as the desktop harness).
const ROUTE = [
  { id: "welcome", label: "dismiss-welcome", game: [960, 540] },
  { id: "play", label: "play", game: [1740, 104] },
  { id: "campaign", label: "campaign", game: [1620, 124] },
  { id: "crook", label: "crook", game: [1730, 95] },
  { id: "one_man_army", label: "one-man-army", game: [1730, 106] },
  { id: "how_to_play", label: "dismiss-how-to-play", game: [960, 540] },
  { id: "tank_controls", label: "dismiss-tank-controls", game: [960, 540] },
];
// On-screen D-pad "up" drag from the native B6 captures.
const STEER = { from: [194, 755], to: [194, 655] };

const ANDROID_UA = "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36";
const LOWEND_UA = "Mozilla/5.0 (Linux; Android 11; SM-A032F) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36";
const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const IPAD_UA = "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";

const PROFILES = [
  { id: "android-midrange", label: "Android Chrome, mid-range phone (412x915 @2.625x)",
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true },
    ua: ANDROID_UA, cpuRate: 4, approximation: false },
  { id: "android-lowend", label: "Small low-end device (360x640 @3x)",
    viewport: { width: 360, height: 640, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
    ua: LOWEND_UA, cpuRate: 6, approximation: false },
  { id: "desktop-touch", label: "Desktop-touch hybrid (1280x720, desktop UA)",
    viewport: { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: true },
    ua: DESKTOP_UA, cpuRate: 1, approximation: false },
  { id: "ios-approx", label: "iPad UA + touch, 1180x820 (Chrome approximation, NOT WebKit)",
    viewport: { width: 1180, height: 820, deviceScaleFactor: 2, isMobile: false, hasTouch: true },
    ua: IPAD_UA, cpuRate: 2, approximation: true },
];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const rms = (a, b) => {
  if (!a || !b || a.length !== b.length || !a.length) return null;
  let sum = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; sum += d * d; }
  return +Math.sqrt(sum / a.length).toFixed(2);
};
const mib = bytes => (bytes == null ? null : +(bytes / 1048576).toFixed(1));

// --- Browser driver discovery: same policy as acceptance.mjs (nothing is
// downloaded and no machine-specific driver path is baked into this file) ----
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
const EXTRA_CHROME_ARGS = (process.env.PB_CHROME_FLAGS || "").split(/\s+/).filter(Boolean);
// --- Passive page observers -------------------------------------------------
// Installed before any page script runs. They only count event types/pointer
// types and record WebGL context loss; they never dispatch or mutate state.
function installObservers() {
  const obs = { pointerTypes: {}, touchEvents: {}, webglContextLost: 0 };
  window.__PB_MOBILE_OBS = obs;
  const bump = (bag, key) => { bag[key] = (bag[key] || 0) + 1; };
  for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
    window.addEventListener(type, (event) => {
      bump(obs.pointerTypes, `${type}:${event.pointerType || "none"}`);
    }, true);
  }
  for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
    window.addEventListener(type, () => { bump(obs.touchEvents, type); }, true);
  }
  // webglcontextlost does not bubble, so listen in the capture phase on window.
  window.addEventListener("webglcontextlost", () => { obs.webglContextLost++; }, true);
}

/** Read the real canvas into a 64x36 luma grid plus HUD/blank diagnostics.
 *  The GL context is created with preserveDrawingBuffer, so drawImage sees the
 *  presented frame. Purely observational. */
async function frameSample(page) {
  return page.evaluate(() => {
    const src = document.getElementById("gl");
    if (!src) return { available: false };
    const W = 64, H = 36;
    const small = document.createElement("canvas");
    small.width = W; small.height = H;
    const ctx = small.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(src, 0, 0, W, H);
    const data = ctx.getImageData(0, 0, W, H).data;
    const grid = new Array(W * H);
    let sum = 0;
    const colors = new Set();
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      const luma = (data[i] + data[i + 1] + data[i + 2]) / 3;
      grid[p] = Math.round(luma);
      sum += luma;
      colors.add(`${data[i] >> 4},${data[i + 1] >> 4},${data[i + 2] >> 4}`);
    }
    // HUD anchors on a 256x144 read, geometry copied from acceptance.mjs: the
    // native minimap rim and the right-side weapon buttons.
    const W2 = 256, H2 = 144;
    const c2 = document.createElement("canvas");
    c2.width = W2; c2.height = H2;
    const ctx2 = c2.getContext("2d", { willReadFrequently: true });
    ctx2.drawImage(src, 0, 0, W2, H2);
    const e = ctx2.getImageData(0, 0, W2, H2).data;
    const lumaAt = (x, y) => {
      const i = (Math.round(y) * W2 + Math.round(x)) * 4;
      const ch = [e[i], e[i + 1], e[i + 2]];
      return { luma: (ch[0] + ch[1] + ch[2]) / 3, chroma: Math.max(...ch) - Math.min(...ch) };
    };
    const rimHits = (cx, cy, r) => {
      let hits = 0;
      for (let i = 0; i < 24; i++) {
        const a = i * Math.PI / 12, x = Math.cos(a), y = Math.sin(a);
        const rim = lumaAt(cx + r * x, cy + r * y);
        const inner = lumaAt(cx + (r - 2.2) * x, cy + (r - 2.2) * y);
        if (rim.chroma < 65 && rim.luma - inner.luma >= 13) hits++;
      }
      return hits;
    };
    const redFraction = ([x0, y0, x1, y1]) => {
      let red = 0, count = 0;
      for (let y = Math.floor(y0 * H2); y < Math.ceil(y1 * H2); y++) {
        for (let x = Math.floor(x0 * W2); x < Math.ceil(x1 * W2); x++) {
          const i = (y * W2 + x) * 4;
          if (e[i] > 110 && e[i] > e[i + 1] * 1.35 && e[i] > e[i + 2] * 1.35) red++;
          count++;
        }
      }
      return count ? +(red / count).toFixed(3) : 0;
    };
    const minimapRim = rimHits(19.4, 19.5, 14.6);
    const rightHud = redFraction([0.78, 0, 1, 0.34]);
    // The engine composites a bright saturated plate hard against the top-left
    // corner. The (19.4,19.5) r=14.6 ring above turned out to read scenery (it
    // scored higher on menus than on gameplay), so it stays only as the legacy
    // diagnostic it proved to be. Geometry and thresholds match
    // web/translated/acceptance.mjs, where they were measured: core luma
    // 173-184 over a 49-52 surround, 17-19 of 24 angles lit, on live frames.
    const HUD_PLATE = { cx: 6.5, cy: 6.0, ix: 3.1, iy: 2.9, ox: 7.0, oy: 7.0,
      dx: 1.5, dy: 2.0, luma: 150 };
    const hudPlate = () => {
      const at = (x, y) => {
        const px = Math.round(x), py = Math.round(y);
        if (px < 0 || py < 0 || px >= W2 || py >= H2) return null;
        const i = (py * W2 + px) * 4;
        return (e[i] + e[i + 1] + e[i + 2]) / 3;
      };
      const core = [], ring = [];
      let hits = 0;
      for (let i = 0; i < 24; i++) {
        const a = i * Math.PI / 12;
        const inside = at(HUD_PLATE.cx + HUD_PLATE.ix * Math.cos(a),
          HUD_PLATE.cy + HUD_PLATE.iy * Math.sin(a));
        const outside = at(HUD_PLATE.cx + HUD_PLATE.ox * Math.cos(a) + HUD_PLATE.dx,
          HUD_PLATE.cy + HUD_PLATE.oy * Math.sin(a) + HUD_PLATE.dy);
        if (inside === null || outside === null) continue;
        core.push(inside);
        ring.push(outside);
        if (inside > HUD_PLATE.luma) hits++;
      }
      const avg = l => l.reduce((x, y) => x + y, 0) / (l.length || 1);
      const c = avg(core), r = avg(ring);
      return { hits, core: +c.toFixed(1), ring: +r.toFixed(1), delta: +(c - r).toFixed(1) };
    };
    const plate = hudPlate();
    // Diagnostic only: where is the brightest ring in the top-left quadrant?
    // Reported when the native rim geometry above does not fire.
    let ringBest = { cx: null, cy: null, r: null, hits: 0 };
    for (let cx = 8; cx <= 44; cx += 2) {
      for (let cy = 8; cy <= 44; cy += 2) {
        for (let r = 8; r <= 22; r += 1) {
          const hits = rimHits(cx, cy, r);
          if (hits > ringBest.hits) ringBest = { cx, cy, r, hits };
        }
      }
    }
    return {
      available: true, grid, width: W, height: H,
      meanLuma: +(sum / (W * H)).toFixed(1), uniqueColors: colors.size,
      hud: { minimapRim, rightHud, plate, present: plate.hits >= 12 && plate.delta >= 90 },
      ringBest,
      canvas: { backingStore: [src.width, src.height],
        css: (() => { const b = src.getBoundingClientRect();
          return [+b.x.toFixed(1), +b.y.toFixed(1), +b.width.toFixed(1), +b.height.toFixed(1)]; })() },
    };
  });
}
/** Guest-side input evidence, taken from the runtime owner's own schema.
 *  `gameThreadConsumption` is the authoritative record: dispatches that the
 *  tagged game thread actually drained, with successful managed-buffer clears.
 *  Pointer counters alone are NOT used as input proof. */
async function consumption(page) {
  return page.evaluate(() => {
    const api = window.__PB_STATIC;
    const prov = api?.getProvenance?.() || null;
    const runtime = api?.runtime;
    const input = runtime?.bridges?.input;
    const buffer = runtime?.memory?.buffer;
    let drained = null, slots = null;
    try {
      const view = buffer ? new DataView(buffer) : null;
      slots = input?.slots?.length ?? null;
      drained = !!(view && input && typeof input.hasPending === "function" &&
        !input.hasPending() &&
        input.slots.every(slot => view.getBigUint64(slot.address + 8, true) === 0n));
    } catch (_) { /* diagnostics only */ }
    return {
      bootStatus: prov?.bootStatus ?? null,
      presents: prov?.presents ?? 0,
      gameThread: prov?.gameThreadConsumption ?? null,
      pageInputEvents: prov?.inputEvents ?? null,
      statsInput: {
        pointer: runtime?.stats?.input?.pointer ?? 0,
        key: runtime?.stats?.input?.key ?? 0,
        dispatchCount: runtime?.stats?.input?.dispatchCount ?? 0,
        gameClearCount: runtime?.stats?.input?.gameClearCount ?? 0,
        motionConsumed: runtime?.stats?.input?.motionConsumed ?? 0,
      },
      queue: { hasPending: typeof input?.hasPending === "function" ? !!input.hasPending() : null,
        slots, drained },
    };
  }).catch(() => null);
}

/** Wait until the guest consumed at least `minMotion` more motion records than
 *  `before`, with a fresh successful motion clear on the same game-thread id. */
async function waitForConsumption(page, before, minMotion = 1, timeoutMs = 6000) {
  const started = Date.now();
  let after = before;
  while (Date.now() - started < timeoutMs) {
    const current = await consumption(page);
    after = current;
    const a = current?.gameThread, b = before?.gameThread;
    const freshClear = !!a?.latestMotionClear && a.latestMotionClear.threadId === a.gameThreadId &&
      a.latestMotionClear.sequence > (b?.latestMotionClear?.sequence ?? 0);
    if (current?.bootStatus === "BOOT OK" && b && a && a.gameThreadId === b.gameThreadId &&
        a.dispatches > b.dispatches &&
        a.motionConsumed - b.motionConsumed >= minMotion &&
        a.gameClearCount > b.gameClearCount && freshClear)
      return { ok: true, waitedMs: Date.now() - started, after: current };
    await sleep(100);
  }
  return { ok: false, waitedMs: Date.now() - started, after };
}

/** Game-space (1920x1080) point -> page CSS pixel, after centring the canvas. */
async function pointFor(page, gameX, gameY) {
  return page.evaluate(([x, y]) => {
    const canvas = document.querySelector("#gl");
    canvas.scrollIntoView({ block: "center", inline: "center" });
    const rect = canvas.getBoundingClientRect();
    return { x: rect.left + (x / 1920) * rect.width, y: rect.top + (y / 1080) * rect.height,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
  }, [gameX, gameY]);
}

/** Touch tap (CDP touch), no mouse involved. */
async function touchTap(page, gameX, gameY) {
  const point = await pointFor(page, gameX, gameY);
  await page.touchscreen.touchStart(point.x, point.y);
  await sleep(TAP_HOLD_MS);
  await page.touchscreen.touchEnd();
  return point;
}

/** Proportion of the 64x36 grid that changed between two samples (0..1). */
const changedFraction = (a, b, threshold = 6) => {
  if (!a?.grid || !b?.grid || a.grid.length !== b.grid.length) return null;
  let changed = 0;
  for (let i = 0; i < a.grid.length; i++) if (Math.abs(a.grid[i] - b.grid[i]) > threshold) changed++;
  return +(changed / a.grid.length).toFixed(3);
};
/** Device/environment + memory accounting, read from the live page. */
async function environmentProbe(page) {
  return page.evaluate(() => {
    const runtime = window.__PB_STATIC?.runtime;
    let wasm = null;
    try {
      const memory = runtime?.memory;
      const buffer = memory?.buffer;
      if (buffer) wasm = { bytes: buffer.byteLength, pages: buffer.byteLength / 65536 };
    } catch (_) { /* diagnostics only */ }
    let assetBytes = 0, assetCount = 0, totalBytes = 0, totalCount = 0;
    for (const entry of performance.getEntriesByType("resource")) {
      const size = entry.encodedBodySize || entry.transferSize || 0;
      const name = entry.name;
      if (/\.(mjs|js|html|css)$/.test(name.split("?")[0])) continue;
      totalBytes += size; totalCount++;
      if (/\/(assets|native_shims|web\/assets)\//.test(name)) { assetBytes += size; assetCount++; }
    }
    let gl = null;
    try {
      // Same canvas -> the SAME context; no new context is created.
      const ctx = document.getElementById("gl")?.getContext("webgl2");
      if (ctx) {
        const dbg = ctx.getExtension("WEBGL_debug_renderer_info");
        gl = {
          vendor: dbg ? ctx.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : ctx.getParameter(ctx.VENDOR),
          renderer: dbg ? ctx.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : ctx.getParameter(ctx.RENDERER),
          version: ctx.getParameter(ctx.VERSION),
          maxTextureSize: ctx.getParameter(ctx.MAX_TEXTURE_SIZE),
          lost: ctx.isContextLost(),
        };
      }
    } catch (_) { /* diagnostics only */ }
    const perf = performance.memory;
    return {
      ua: navigator.userAgent,
      dpr: devicePixelRatio,
      viewport: { innerWidth, innerHeight, screen: [screen.width, screen.height] },
      hardwareConcurrency: navigator.hardwareConcurrency ?? null,
      deviceMemoryGB: navigator.deviceMemory ?? null,
      maxTouchPoints: navigator.maxTouchPoints ?? null,
      wasm,
      assets: { count: assetCount, bytes: assetBytes },
      otherResources: { count: totalCount - assetCount, bytes: totalBytes - assetBytes },
      jsHeap: perf ? { used: perf.usedJSHeapSize, total: perf.totalJSHeapSize,
        limit: perf.jsHeapSizeLimit } : null,
      gl,
      observatory: window.__PB_MOBILE_OBS || null,
    };
  }).catch(() => null);
}

/** Fixed reservation the runtime commits at create time (scene_runtime.mjs
 *  uses initial = maximum = 6144 pages = 384 MiB) and the asset payload the
 *  page must fetch before the first frame. */
const FIXED_WASM_MIB = 384;
const ASSET_MIB_REFERENCE = 107;

function memoryBudget(env) {
  const wasmMiB = env?.wasm ? mib(env.wasm.bytes) : null;
  const assetsMiB = env?.assets ? mib(env.assets.bytes) : null;
  const heapMiB = env?.jsHeap ? mib(env.jsHeap.used) : null;
  const heapLimitMiB = env?.jsHeap ? mib(env.jsHeap.limit) : null;
  // Assets are decoded into ArrayBuffers held by the page, so they are part of
  // the JS heap: the sum is an upper bound, the max is a lower bound.
  const lowerMiB = wasmMiB != null && heapMiB != null ? +(wasmMiB + Math.max(heapMiB, assetsMiB || 0)).toFixed(1) : null;
  const upperMiB = wasmMiB != null ? +(wasmMiB + (heapMiB || 0) + (assetsMiB || 0)).toFixed(1) : null;
  // Rules of thumb for real hardware, NOT measured here: a current Android
  // Chrome renderer is normally allowed ~1.5-2 GiB; older iOS Safari tabs have
  // been killed well below 1 GiB. Both are stated as assumptions.
  const assumptions = { androidRendererBudgetMiB: 1536, oldIOSWebKitTabBudgetMiB: 1024 };
  return { wasmReservationMiB: wasmMiB, assetPayloadMiB: assetsMiB, jsHeapUsedMiB: heapMiB,
    jsHeapLimitMiB: heapLimitMiB, footprintLowerBoundMiB: lowerMiB, footprintUpperBoundMiB: upperMiB,
    assumptions, fitsAndroidBudget: upperMiB != null ? upperMiB <= assumptions.androidRendererBudgetMiB : null,
    fitsOldIOSBudget: upperMiB != null ? upperMiB <= assumptions.oldIOSWebKitTabBudgetMiB : null };
}

async function saveShot(page, profileId, tag, result) {
  const file = path.join(SHOTS, `${profileId}-${tag}.png`);
  try {
    await page.screenshot({ path: file, captureBeyondViewport: false });
    result.screenshots[tag] = file;
    return file;
  } catch (error) {
    result.notes.push(`screenshot ${tag} failed: ${error.message || error}`);
    return null;
  }
}
function newResult(profile) {
  return {
    id: profile.id, label: profile.label, approximation: !!profile.approximation,
    url: URL_, viewport: profile.viewport, ua: profile.ua || null,
    cpuThrottleRate: null, interactionCpuRate: null, startedAt: new Date().toISOString(),
    gates: {}, notes: [], screenshots: {},
    errors: { console: [], page: [], requests: [] },
    sessions: [], boot: null, fps: null, touch: null, steering: null, memory: null, environment: null,
  };
}

// One browser session. The host this harness was written on terminates any
// headless Chrome ~30 s after launch (reproduced with about:blank and with a
// bare CLI launch, so it is the host, not the page), therefore a profile is
// measured in two independent sessions, each far inside that budget:
//   session A: boot + fixed fps window + memory/environment
//   session B: boot + touch-only menu route + touch drag steering proof
// PB_SINGLE_SESSION=1 keeps one browser for both phases (only viable where the
// host does not reap the browser).
async function openSession(profile, rate, result) {
  const session = {
    cpuRate: rate, openedAt: Date.now(), closed: false, disconnectedAt: null,
    bootMs: null, firstFrameMs: null, bootStatus: null,
  };
  const browser = await puppeteer.launch({
    executablePath, headless: process.env.PB_HEADFUL !== "1", protocolTimeout: 600000,
    args: ["--autoplay-policy=no-user-gesture-required", "--no-sandbox", ...EXTRA_CHROME_ARGS],
  });
  const page = await browser.newPage();
  await page.setViewport(profile.viewport);
  if (profile.ua) await page.setUserAgent(profile.ua);
  await page.evaluateOnNewDocument(installObservers);
  page.on("console", message => {
    if (result.errors.console.length >= 60) return;
    const type = message.type();
    if (type !== "error" && type !== "warning") return;
    result.errors.console.push({ type, text: message.text().slice(0, 300) });
  });
  page.on("pageerror", error => {
    if (result.errors.page.length < 20) result.errors.page.push(String(error).slice(0, 300));
  });
  page.on("error", error => {
    result.errors.page.push(`renderer crash: ${String(error && error.message || error).slice(0, 200)}`);
    result.crashed = true;
  });
  page.on("requestfailed", request => {
    if (result.errors.requests.length < 40)
      result.errors.requests.push({ url: request.url().slice(-120),
        error: request.failure()?.errorText ?? null });
  });
  if (rate && rate !== 1) {
    // CDP main-thread multiplier: the only "slow phone" lever available here.
    // It does NOT model a mobile GPU, memory bandwidth, thermal state or battery.
    try {
      const cdp = await page.createCDPSession();
      await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    } catch (error) {
      session.cpuRate = 1;
      result.notes.push(`Emulation.setCPUThrottlingRate(${rate}) unavailable: ${error.message || error}`);
    }
  }
  browser.on("disconnected", () => {
    session.disconnectedAt = Date.now();
    session.closed = true;
    // Distinguishes "the host reaped the browser" (the ~30 s cap) from the
    // harness closing it on purpose, so the report cannot hide a reaper kill.
    if (!session.expectedClose) session.reapedByHost = true;
  });
  session.browser = browser;
  session.page = page;
  session.close = async () => {
    session.expectedClose = true;
    session.closed = true;
    await browser.close().catch(() => {});
    session.durationMs = Date.now() - session.openedAt;
    result.sessions.push({ id: session.id, cpuRate: session.cpuRate,
      durationMs: session.durationMs, reapedByHost: !!session.reapedByHost });
  };
  return session;
}

async function bootEngine(session, result, tag) {
  const page = session.page;
  const startedAt = Date.now();
  // Polling a throttled renderer competes with the engine's own load work, so
  // the probe interval scales with the throttle: 250 ms unthrottled, 1.5 s at
  // 6x. Starving a 6x-throttled page with 250 ms evaluates can keep it from
  // ever reporting BOOT OK, which would look like a page failure.
  const pollMs = Math.round(250 * Math.max(1, Math.min(session.cpuRate || 1, 6)));
  await page.goto(URL_, { waitUntil: "domcontentloaded", timeout: 120000 });
  let bootMs = null, firstFrameMs = null, bootStatus = null, lastSnap = null;
  while (Date.now() - startedAt < BOOT_TIMEOUT_MS) {
    const snap = await page.evaluate(() => {
      let firstFailure = null;
      try { firstFailure = window.__PB_STATIC?.runtime?.firstFailure?.() || null; } catch (_) { /* none */ }
      return { boot: window.__PB_STATIC?.provenance?.bootStatus ?? null,
        presents: window.__PB_STATIC?.provenance?.presents ?? 0,
        errors: (window.__PB_STATIC?.provenance?.bootStats?.errors || []).slice(0, 3),
        firstFailure };
    }).catch(() => null);
    if (!snap) break;
    lastSnap = snap;
    bootStatus = snap.boot;
    if (snap.boot === "BOOT OK" && bootMs == null) bootMs = Date.now() - startedAt;
    if (snap.presents > 0 && firstFrameMs == null) firstFrameMs = Date.now() - startedAt;
    if (bootMs != null && firstFrameMs != null) break;
    if (session.closed) break;
    await sleep(pollMs);
  }
  session.bootMs = bootMs;
  session.firstFrameMs = firstFrameMs;
  session.bootStatus = bootStatus;
  return { bootStatus, bootMs, firstFrameMs, firstFailure: lastSnap?.firstFailure ?? null,
    bootErrors: lastSnap?.errors ?? [] };
}

// Phase A: boot, fixed presents window, memory + environment numbers.
async function perfPhase(profile, result, session) {
  const page = session.page;
  const boot = await bootEngine(session, result, "perf");
  result.boot = boot;
  result.cpuThrottleRate = session.cpuRate;
  result.gates.boot = boot.bootStatus === "BOOT OK";
  result.gates.firstFrame = boot.firstFrameMs != null;
  if (!result.gates.boot || !result.gates.firstFrame) {
    await saveShot(page, profile.id, "boot-failure", result);
    result.notes.push(`hard gate: boot=${boot.bootStatus} firstFrameMs=${boot.firstFrameMs}; ` +
      `see ${result.screenshots["boot-failure"] || "no screenshot"}`);
    return false;
  }
  const presentsOf = () => page.evaluate(() => window.__PB_STATIC?.provenance?.presents ?? 0);
  const presentsStart = await presentsOf();
  const windowStart = Date.now();
  await sleep(FPS_WINDOW_MS);
  const presentsEnd = await presentsOf();
  const windowSeconds = (Date.now() - windowStart) / 1000;
  result.fps = { presentsStart, presentsEnd, windowSeconds: +windowSeconds.toFixed(2),
    fps: +((presentsEnd - presentsStart) / windowSeconds).toFixed(1),
    cpuThrottleRate: session.cpuRate };
  const welcome = await frameSample(page);
  await saveShot(page, profile.id, "welcome", result);
  result.frames = {
    welcome: { meanLuma: welcome?.meanLuma ?? null, hud: welcome?.hud ?? null,
      uniqueColors: welcome?.uniqueColors ?? null, ringBest: welcome?.ringBest ?? null,
      canvas: welcome?.canvas ?? null },
  };
  const env = await environmentProbe(page);
  result.environment = env;
  result.memory = memoryBudget(env);
  return true;
}

// Phase B: touch-only menu route, then a real touch drag on the D-pad, then a
// frame sample that has to prove the menu was left.
async function interactionPhase(profile, result, session) {
  const page = session.page;
  const boot = await bootEngine(session, result, "interaction");
  result.interactionCpuRate = session.cpuRate;
  result.bootInteraction = boot;
  if (!result.gates.boot) result.gates.boot = boot.bootStatus === "BOOT OK";
  if (!result.gates.firstFrame) result.gates.firstFrame = boot.firstFrameMs != null;
  if (boot.bootStatus !== "BOOT OK" || boot.firstFrameMs == null) {
    await saveShot(page, profile.id, "boot-failure-interaction", result);
    result.notes.push("interaction session could not boot: " +
      `boot=${boot.bootStatus} firstFrameMs=${boot.firstFrameMs}`);
    return;
  }
  const welcome = await frameSample(page);
  if (!result.frames) result.frames = {};
  result.frames.welcomeInteraction = { meanLuma: welcome?.meanLuma ?? null,
    hud: welcome?.hud ?? null, canvas: welcome?.canvas ?? null };
  // The host reaps the browser ~30 s after launch, so the interaction phase
  // works to an explicit deadline instead of discovering the cap mid-gesture.
  const defaultBudgetMs = process.env.PB_HEADFUL === "1" ? 90000 : 28500;
  const deadline = session.openedAt + Number(options["session-budget-ms"] || defaultBudgetMs);
  const remaining = () => deadline - Date.now();
  const readPresents = () => page.evaluate(() => window.__PB_STATIC?.provenance?.presents ?? 0);
  // The budget exists to finish a gesture before the ~30 s cap this host puts on
  // headless Chrome; PB_HEADFUL=1 sessions live longer, so the budget grows too.
  result.sessionBudgetMs = Number(options["session-budget-ms"] || defaultBudgetMs);
  result.deadlineHit = false;

  const route = [];
  result.touch = { steps: route, routeCompleted: false };
  let routeFailed = false;
  for (const step of ROUTE) {
    if (remaining() < 6000) {
      result.deadlineHit = true;
      result.notes.push(`route stopped before "${step.id}": session budget ` +
        `${result.sessionBudgetMs}ms exhausted (host browser cap)`);
      routeFailed = true;
      break;
    }
    const before = await consumption(page);
    const pointerDownBefore = before?.pageInputEvents?.pointerDown ?? 0;
    const point = await touchTap(page, step.game[0], step.game[1]);
    const consumed = await waitForConsumption(page, before, 1, TAP_CONSUME_TIMEOUT_MS);
    const after = consumed.after;
    const record = {
      id: step.id, label: step.label, gamePoint: step.game,
      pagePoint: [+point.x.toFixed(1), +point.y.toFixed(1)], canvasRect: point.rect,
      pagePointerDownBefore: pointerDownBefore,
      pagePointerDownAfter: after?.pageInputEvents?.pointerDown ?? null,
      pagePointerDownAccepted: (after?.pageInputEvents?.pointerDown ?? 0) > pointerDownBefore,
      consumed: consumed.ok, consumeWaitedMs: consumed.waitedMs,
      dispatches: [before?.gameThread?.dispatches ?? null, after?.gameThread?.dispatches ?? null],
      motionConsumed: [before?.gameThread?.motionConsumed ?? null, after?.gameThread?.motionConsumed ?? null],
      gameClearCount: [before?.gameThread?.gameClearCount ?? null, after?.gameThread?.gameClearCount ?? null],
      latestMotionClear: after?.gameThread?.latestMotionClear ?? null,
      queueDrained: after?.queue?.drained ?? null,
      presentsAfter: after?.presents ?? null,
    };
    route.push(record);
    if (!record.consumed || !record.pagePointerDownAccepted) {
      routeFailed = true;
      record.failure = session.closed ? "browser session ended during this tap"
        : "touch tap was not accepted+consumed";
      await saveShot(page, profile.id, `route-fail-${step.id}`, result);
      result.notes.push(`touch route stalled at "${step.id}" (${step.label}): ` +
        `consumed=${record.consumed} pointerDownAccepted=${record.pagePointerDownAccepted}` +
        `${session.closed ? " (browser session ended)" : ""}; ` +
        `screenshot ${result.screenshots[`route-fail-${step.id}`] || "unavailable"}`);
      break;
    }
    await sleep(TAP_SETTLE_MS);
  }

  const afterRoute = await frameSample(page);
  await sleep(700);
  const afterRoute2 = await frameSample(page);
  await saveShot(page, profile.id, "after-route", result);
  const menuDeltaRms = welcome?.grid && afterRoute?.grid ? rms(welcome.grid, afterRoute.grid) : null;
  const animationRms = afterRoute?.grid && afterRoute2?.grid ? rms(afterRoute.grid, afterRoute2.grid) : null;
  const hudPresent = !!(afterRoute?.hud?.present || afterRoute2?.hud?.present);
  // Leaving the menu is proven by the native HUD anchors when they fire, else
  // by "the frame is far from the welcome frame AND it is animating".
  let leftMenu = hudPresent ||
    ((menuDeltaRms ?? 0) >= MENU_DELTA_RMS_MIN && (animationRms ?? 0) >= ANIMATION_RMS_MIN);
  // The level loads asynchronously after the last tap: the canvas legitimately
  // goes black (meanLuma 0) and brightens a second or two later, so one pair of
  // samples can land inside that window and read "still in the menu". Keep
  // sampling until the proof appears or the budget runs out; the gate is not
  // relaxed, just given time to observe the transition.
  let settleMs = 0;
  while (!leftMenu && !session.closed && settleMs < ROUTE_SETTLE_MS && remaining() > 5000) {
    await sleep(ROUTE_SETTLE_STEP_MS);
    settleMs += ROUTE_SETTLE_STEP_MS;
    const s1 = await frameSample(page);
    const s2 = await frameSample(page);
    const delta = welcome?.grid && s1?.grid ? rms(welcome.grid, s1.grid) : 0;
    const anim = s1?.grid && s2?.grid ? rms(s1.grid, s2.grid) : 0;
    if (s1?.hud?.present || s2?.hud?.present ||
        ((delta ?? 0) >= MENU_DELTA_RMS_MIN && (anim ?? 0) >= ANIMATION_RMS_MIN)) {
      leftMenu = true;
      result.frames.settledAfterMs = settleMs;
      result.frames.settleSample = { meanLuma: s1?.meanLuma ?? null, hud: s1?.hud ?? null,
        menuDeltaRms: delta, animationRms: anim };
      await saveShot(page, profile.id, "after-route-settled", result);
      break;
    }
  }
  result.frames.afterRoute = { meanLuma: afterRoute?.meanLuma ?? null,
    meanLumaAfter700ms: afterRoute2?.meanLuma ?? null, hud: afterRoute?.hud ?? null,
    ringBest: afterRoute?.ringBest ?? null, uniqueColors: afterRoute?.uniqueColors ?? null,
    menuDeltaRms, animationRms,
    changedFraction: changedFraction(afterRoute, afterRoute2) };
  Object.assign(result.touch, { menuDeltaRms, animationRms, hudPresent, leftMenu,
    thresholds: { menuDeltaRms: MENU_DELTA_RMS_MIN, animationRms: ANIMATION_RMS_MIN },
    routeCompleted: !routeFailed && route.length === ROUTE.length });
  result.gates.touchRoute = !routeFailed && route.length === ROUTE.length &&
    route.every(step => step.consumed && step.pagePointerDownAccepted) && leftMenu;
  if (!result.gates.touchRoute && leftMenu === false) {
    result.notes.push(`frames did not prove the menu was left: menuDeltaRms=${menuDeltaRms} ` +
      `animationRms=${animationRms} hudPresent=${hudPresent}; ` +
      `screenshot ${result.screenshots["after-route"] || "unavailable"}`);
  }
  if (routeFailed || session.closed) return;

  // ---- D-pad steering proof: a real touch drag, guest consumption required ----
  if (remaining() < 5000) {
    result.deadlineHit = true;
    result.notes.push("steering gesture skipped: session budget exhausted before the drag " +
      "(host browser cap), not a steering failure");
    return;
  }
  const steerBefore = await consumption(page);
  const preDragFrame = await frameSample(page);
  const from = await pointFor(page, STEER.from[0], STEER.from[1]);
  const to = await pointFor(page, STEER.to[0], STEER.to[1]);
  const gestureStart = Date.now();
  await page.touchscreen.touchStart(from.x, from.y);
  await sleep(DRAG_HOLD_MS);
  for (let i = 1; i <= DRAG_MOVES; i++) {
    await page.touchscreen.touchMove(
      from.x + (to.x - from.x) * i / DRAG_MOVES,
      from.y + (to.y - from.y) * i / DRAG_MOVES);
    await sleep(DRAG_MOVE_MS);
  }
  await sleep(DRAG_RELEASE_MS);
  await page.touchscreen.touchEnd();
  const gestureMs = Date.now() - gestureStart;
  const steerConsumed = await waitForConsumption(page, steerBefore, MIN_DRAG_MOTION_RECORDS, 8000);
  const postDragFrame = await frameSample(page);
  await saveShot(page, profile.id, "after-steer", result);
  const steerAfter = steerConsumed.after;
  result.steering = {
    from: STEER.from, to: STEER.to, holdMs: DRAG_HOLD_MS, moves: DRAG_MOVES,
    gestureMs,
    motionConsumed: [steerBefore?.gameThread?.motionConsumed ?? null,
      steerAfter?.gameThread?.motionConsumed ?? null],
    motionDelta: (steerAfter?.gameThread?.motionConsumed ?? 0) - (steerBefore?.gameThread?.motionConsumed ?? 0),
    dispatches: [steerBefore?.gameThread?.dispatches ?? null, steerAfter?.gameThread?.dispatches ?? null],
    gameClearCount: [steerBefore?.gameThread?.gameClearCount ?? null,
      steerAfter?.gameThread?.gameClearCount ?? null],
    latestMotionClear: steerAfter?.gameThread?.latestMotionClear ?? null,
    gameThreadId: steerAfter?.gameThread?.gameThreadId ?? null,
    queueDrained: steerAfter?.queue?.drained ?? null,
    consumeWaitedMs: steerConsumed.waitedMs,
    consumed: steerConsumed.ok, requiredMotionRecords: MIN_DRAG_MOTION_RECORDS,
    viewDeltaRms: preDragFrame?.grid && postDragFrame?.grid
      ? rms(preDragFrame.grid, postDragFrame.grid) : null,
  };
  result.gates.steerConsumption = steerConsumed.ok;
  if (!steerConsumed.ok) {
    result.notes.push("hard gate: D-pad drag was not consumed by the game thread " +
      `(motionDelta=${result.steering.motionDelta}, required ${MIN_DRAG_MOTION_RECORDS}); ` +
      `screenshot ${result.screenshots["after-steer"] || "unavailable"}`);
  }

  // Steady-state frame rate, sampled LAST: it is informational, so it must not
  // consume budget the interaction gates need. The boot fps window can land
  // inside the level-load stall (the cooperative guest step legitimately blocks
  // for seconds), so both numbers are reported.
  if (remaining() > 1500) {
    const steadyStart = await readPresents();
    const steadyT0 = Date.now();
    const steadyBudget = Math.max(300, Math.min(STEADY_FPS_MS, FPS_WINDOW_MS, remaining() - 800));
    await sleep(steadyBudget);
    const steadyEnd = await readPresents();
    const steadySeconds = Math.max(1, (Date.now() - steadyT0) / 1000);
    result.fpsSteady = { presentsStart: steadyStart, presentsEnd: steadyEnd,
      windowSeconds: +steadySeconds.toFixed(2),
      fps: +((steadyEnd - steadyStart) / steadySeconds).toFixed(1),
      sampledAfterInteractions: true };
  }
  const env = await environmentProbe(page);
  result.environmentInteraction = env;
  result.memoryInteraction = memoryBudget(env);
  const observatory = env?.observatory ?? null;
  const pointerTypes = observatory?.pointerTypes ?? {};
  const downEntries = Object.entries(pointerTypes).filter(([key]) => key.startsWith("pointerdown:"));
  const touchDowns = downEntries.reduce((sum, [, v]) => sum + v, 0);
  const nonTouchDowns = downEntries.filter(([key]) => !key.endsWith(":touch"))
    .reduce((sum, [, v]) => sum + v, 0);
  result.touchProof = {
    mouseApiUsed: false,
    observedPointerDownByType: pointerTypes,
    observedTouchEvents: observatory?.touchEvents ?? null,
    pointerDownTotal: touchDowns,
    nonTouchPointerDownTotal: nonTouchDowns,
    webglContextLostEvents: observatory?.webglContextLost ?? 0,
  };
  result.gates.webglContextAlive = !(env?.gl?.lost === true) && (observatory?.webglContextLost ?? 0) === 0;
  result.gates.noPageErrors = result.errors.page.length === 0;
}

async function runProfile(profile) {
  const result = newResult(profile);
  const perfRate = profile.cpuRate ?? 1;
  // Phase A: performance + memory numbers under this profile's throttle.
  let session = null;
  try {
    session = await openSession(profile, perfRate, result);
    session.id = "perf";
    await perfPhase(profile, result, session);
  } catch (error) {
    result.error = String(error && error.message ? error.message : error).slice(0, 400);
    result.notes.push(`perf session aborted: ${result.error}`);
  } finally {
    await session?.close().catch(() => {});
  }
  // Phase B: interaction proof at full speed. Steering/touch mapping are
  // event-path facts, not timing facts, so throttling them would only add
  // flakiness; the throttled numbers live in phase A.
  const single = process.env.PB_SINGLE_SESSION === "1" && session && !session.closed;
  try {
    const interactionSession = single ? session : await openSession(profile, 1, result);
    interactionSession.id = "interaction";
    await interactionPhase(profile, result, interactionSession);
    if (!single) await interactionSession.close().catch(() => {});
  } catch (error) {
    result.error = result.error || String(error && error.message ? error.message : error).slice(0, 400);
    result.notes.push(`interaction session aborted: ${String(error && error.message || error).slice(0, 300)}`);
  }
  result.passed = ["boot", "firstFrame", "touchRoute", "steerConsumption"].every(key => result.gates[key]);
  return result;
}

await fs.mkdir(SHOTS, { recursive: true });
const selected = ONLY ? PROFILES.filter(profile => ONLY.includes(profile.id)) : PROFILES;
if (!selected.length) {
  console.error(`[mobile] no profile matched --profiles=${ONLY?.join(",")}; ` +
    `known ids: ${PROFILES.map(p => p.id).join(", ")}`);
  process.exit(2);
}

const results = [];
for (const profile of selected) {
  console.log(`[mobile] running ${profile.id} — ${profile.label}`);
  const result = await runProfile(profile);
  results.push(result);
  const gates = result.gates;
  console.log(`[mobile]   boot=${gates.boot ? "ok" : "FAIL"} ` +
    `firstFrame=${gates.firstFrame ? "ok" : "FAIL"} ` +
    `touchRoute=${gates.touchRoute ? "ok" : "FAIL"} ` +
    `steer=${gates.steerConsumption ? "ok" : "FAIL"} ` +
    `fps=${result.fps?.fps ?? "-"} steadyFps=${result.fpsSteady?.fps ?? "-"} ` +
    `ttf=${result.boot?.firstFrameMs ?? "-"}ms` +
    (result.error ? ` error=${result.error}` : ""));
}

const HARD_GATES = ["boot", "firstFrame", "touchRoute", "steerConsumption"];
const failed = results.filter(result => result.error ||
  HARD_GATES.some(key => result.gates[key] !== true));
const report = {
  harness: "web/translated/mobile_acceptance.mjs",
  url: URL_,
  generatedAt: new Date().toISOString(),
  driverPath,
  chromeExecutable: executablePath || "puppeteer-default",
  cpuThrottling: "CDP Emulation.setCPUThrottlingRate (main-thread multiplier only; " +
    "it does not model a phone GPU, memory bandwidth, thermals or battery)",
  honesty: {
    proven: [
      "engine boots the 384 MiB Wasm scene and presents frames under each emulated viewport/DPR/touch configuration (Chrome, this machine)",
      "the touch menu route is delivered as real DOM pointer events with pointerType 'touch' and forwarded by the page's own pointer path to runtime.dispatchPointer",
      "the guest game thread consumes those touch events (cumulative motionConsumed / gameClearCount plus a fresh successful motion clear on the tagged game thread)",
      "the canvas leaves the boot/welcome frame and animates (recorded RMS deltas and HUD anchor numbers)",
      "JS heap, WebAssembly.Memory size, fetched asset bytes, console/page/network errors and WebGL context-loss events",
    ],
    notProven: [
      "real GPU/driver behaviour and real compositor scheduling",
      "real touch digitizer latency, jitter and multi-touch gestures",
      "thermal throttling and battery behaviour over a long session",
      "iOS Safari / WebKit: the ios-approx profile is Chrome with an iPad UA plus touch emulation and only approximates viewport and input shape",
      "WebKit-only limits: per-tab memory cap, Wasm memory growth policy, JIT/Wasm compile timing, SharedArrayBuffer/COOP rules",
    ],
  },
  profiles: results,
  summary: {
    selected: selected.map(profile => profile.id),
    passed: results.filter(result => !failed.includes(result)).map(result => result.id),
    failed: failed.map(result => result.id),
    hardGates: HARD_GATES,
  },
};
await fs.writeFile(REPORT, JSON.stringify(report, null, 2));

const pad = (value, width) => String(value).padEnd(width);
const yesNo = value => (value === true ? "ok" : value === false ? "FAIL" : "n/a");
console.log("\nPROFILE            CPU  BOOT  TTF     PRESENTS/15s   FPS   TOUCH-ROUTE  STEER  MEM(mem/asset/heap)  ERRORS");
for (const result of results) {
  const memory = result.memory;
  const memText = memory && memory.wasmReservationMiB != null
    ? `${memory.wasmReservationMiB}/${memory.assetPayloadMiB ?? "?"}/${memory.jsHeapUsedMiB ?? "?"} MiB`
    : "-";
  console.log(
    pad(result.id, 18),
    pad(`${result.cpuThrottleRate ?? 1}x`, 4),
    pad(yesNo(result.gates.boot), 5),
    pad(result.boot?.firstFrameMs != null ? `${(result.boot.firstFrameMs / 1000).toFixed(1)}s` : "-", 7),
    pad(result.fps ? `${result.fps.presentsEnd - result.fps.presentsStart} in ${result.fps.windowSeconds}s` : "-", 14),
    pad(result.fps?.fps ?? "-", 5),
    pad(yesNo(result.gates.touchRoute), 12),
    pad(yesNo(result.gates.steerConsumption), 6),
    pad(memText, 19),
    pad(`${result.errors.console.length}c/${result.errors.page.length}p/${result.errors.requests.length}r`, 6),
  );
}
console.log("\nDETAIL");
for (const result of results) {
  const touch = result.touch;
  const steer = result.steering;
  console.log(`${result.id}: ${result.label}`);
  if (result.boot) console.log(`  boot: ${result.boot.bootStatus} firstFrame=${result.boot.firstFrameMs}ms ` +
    `bootOkAt=${result.boot.bootMs ?? "-"}ms`);
  if (result.fps) console.log(`  presents: ${result.fps.presentsStart} -> ${result.fps.presentsEnd} ` +
    `over ${result.fps.windowSeconds}s => ${result.fps.fps} fps`);
  if (touch) console.log(`  touch route: ${touch.steps.length}/${ROUTE.length} taps consumed via touch; ` +
    `menuDeltaRms=${touch.menuDeltaRms} animationRms=${touch.animationRms} ` +
    `hudAnchors=${touch.hudPresent} leftMenu=${touch.leftMenu}`);
  if (steer) console.log(`  steer: motionConsumed +${steer.motionDelta} ` +
    `(need ${MIN_DRAG_MOTION_RECORDS}), clears ${steer.gameClearCount?.[0]}->${steer.gameClearCount?.[1]}, ` +
    `queueDrained=${steer.queueDrained}, consumed=${steer.consumed}, gestureMs=${steer.gestureMs}`);
  if (result.memory) console.log(`  memory: wasm reservation ${result.memory.wasmReservationMiB} MiB, ` +
    `assets ${result.memory.assetPayloadMiB} MiB, jsHeap ${result.memory.jsHeapUsedMiB} MiB ` +
    `(limit ${result.memory.jsHeapLimitMiB} MiB), footprint ${result.memory.footprintLowerBoundMiB}-` +
    `${result.memory.footprintUpperBoundMiB} MiB`);
  if (result.touchProof) console.log(`  pointer events observed: ` +
    `${JSON.stringify(result.touchProof.observedPointerDownByType)} ` +
    `contextLost=${result.touchProof.webglContextLostEvents}`);
  if (result.environment?.gl) console.log(`  gl: ${result.environment.gl.vendor} / ${result.environment.gl.renderer}`);
  for (const note of result.notes) console.log(`  note: ${note}`);
}
console.log(`\nreport: ${REPORT}`);
console.log(`screenshots: ${SHOTS}`);
console.log(failed.length
  ? `RESULT: FAIL (${failed.map(result => result.id).join(", ")})`
  : `RESULT: PASS (${results.map(result => result.id).join(", ")})`);
process.exit(failed.length ? 1 : 0);
