// Headless FPS probe for the P8/F1-F6 measurement pass (browser track).
//
// One reproducible run per invocation with identical instrumentation in every
// arm, so an alternating A/B is comparable. Measures guest EGL swap
// ("presents") timestamps at the runtime sink, rAF cadence, longtasks, host-call
// rate, audio callback cadence, step-budget adaptation and nested-snapshot
// counters.
//
// HEADLESS ONLY, and headless "presents/s" is a swap-submission proxy, never
// displayed FPS (no vsync/backpressure; see AUDIT_R4_2_FPS_LAG.md H6). A
// headless page detaches at ~30 s of page time on this host (measured
// 2026-12-23: CDP evaluate fails at t=30 s), so every window is trimmed
// against PAGE_BUDGET_MS and the run reports the page-time markers it reached.
// A run whose positive control fails is INSTRUMENT-FAILED, not a null result.
//
// usage: node tools/cover/p8_fps_probe.mjs <armLabel> <queryString> [outfile]
//   e.g. node tools/cover/p8_fps_probe.mjs base_1 ""
//        node tools/cover/p8_fps_probe.mjs pump_1 "?pumpTimer=1"
// summarise: node tools/cover/p8_fps_summarize.mjs <dir> <filename-prefix>
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const REPO = process.env.PB_REPO || decodeURIComponent(new URL("../../", import.meta.url).pathname).replace(/\/$/, "");
const LAUNCH = path.join(REPO, "tools/cover/launch.mjs");
const NAV = path.join(REPO, "tools/cover/nav.mjs");

const arm = process.argv[2] || "base";
const query = process.argv[3] || "";
const outFile = process.argv[4] || null;
const PAGE_BUDGET_MS = Number(process.env.PB_PAGE_BUDGET_MS || 24500);
const MENU_MS = Number(process.env.PB_MENU_MS || 1500);
const MATCH_MS = Number(process.env.PB_MATCH_MS || 5000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitReady(port, ms = 15000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/web/translated/index.html`, { method: "HEAD" });
      if (r.ok) return true;
    } catch (_) { /* not up yet */ }
    await sleep(100);
  }
  return false;
}

const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.floor(p * s.length));
  return Math.round(s[i] * 100) / 100;
};
const stats = (arr) => {
  if (!arr.length) return { n: 0 };
  const sum = arr.reduce((a, b) => a + b, 0);
  const mean = sum / arr.length;
  const sd = Math.sqrt(arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length);
  return { n: arr.length, p50: pct(arr, 0.5), p95: pct(arr, 0.95),
    max: Math.round(Math.max(...arr) * 100) / 100, mean: Math.round(mean * 100) / 100,
    sd: Math.round(sd * 100) / 100 };
};
const inWin = (stamps, t0, t1) => stamps.filter((t) => t > t0 && t <= t1);
const rate = (arr, t0, t1) => (t1 > t0 ? Math.round((arr.length * 1000 / (t1 - t0)) * 10) / 10 : 0);
const gapsBetween = (stamps, t0, t1) => {
  const w = inWin(stamps, t0, t1);
  const out = [];
  for (let i = 1; i < w.length; i++) out.push(w[i] - w[i - 1]);
  return out;
};
const buckets = (stamps, t0, t1) => {
  const n = Math.max(1, Math.round((t1 - t0) / 1000));
  const out = new Array(n).fill(0);
  for (const t of stamps) {
    if (t <= t0 || t > t1) continue;
    out[Math.min(n - 1, Math.floor((t - t0) / 1000))]++;
  }
  return out;
};
const rafGaps = (raf, t0, t1) => {
  const w = raf.filter((t) => t > t0 && t <= t1);
  const out = [];
  for (let i = 1; i < w.length; i++) out.push(w[i] - w[i - 1]);
  return out;
};

const result = {
  arm, query, startedAt: new Date().toISOString(), ok: false, error: null,
  pageErrors: [], consoleErrors: [], notes: [],
  host: { cpus: os.cpus().length, loadavg: os.loadavg().map((v) => Math.round(v * 100) / 100),
    freeMemMB: Math.round(os.freemem() / 1048576), totalMemMB: Math.round(os.totalmem() / 1048576) },
  scene: null, menu: null, entry: null, match: null, nested: null, marks: null,
  wallMs: null, wasmSha256: null,
};

let server = null, browser = null;
const tStart = Date.now();

try {
  const port = await freePort();
  server = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"],
    { cwd: REPO, stdio: "ignore" });
  if (!(await waitReady(port))) throw new Error("http server did not come up on " + port);

  const { launch } = await import(LAUNCH);
  browser = await launch({ headless: true });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 760 });
  page.on("pageerror", (e) => result.pageErrors.push(String((e && e.message) || e)));
  page.on("console", (m) => { if (m.type() === "error") result.consoleErrors.push(m.text()); });

  const url = `http://127.0.0.1:${port}/web/translated/index.html${query}`;
  result.url = url;
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });

  let bootMs = null;
  const bootT0 = Date.now();
  while (Date.now() - bootT0 < 15000) {
    const st = await page.evaluate(() => {
      const p = window.__PB_STATIC && window.__PB_STATIC.provenance;
      return p ? { boot: p.bootStatus, t: performance.now() } : null;
    }).catch(() => null);
    if (st && st.boot === "BOOT OK") { bootMs = Date.now() - bootT0; break; }
    await sleep(100);
  }
  if (bootMs == null) throw new Error("BOOT OK not reached within 15 s");

  // Instrumentation: one timestamp per guest EGL swap. run_v2's onPresent does
  // provenance.presents++ (get then set), so the accessor fires once per swap.
  await page.evaluate(() => {
    const P = window.__PB_STATIC.provenance;
    const stamps = [];
    let value = P.presents;
    Object.defineProperty(P, "presents", {
      configurable: true,
      get() { return value; },
      set(v) { value = v; stamps.push(performance.now()); },
    });
    const raf = [];
    const rafTick = (t) => { raf.push(t); requestAnimationFrame(rafTick); };
    requestAnimationFrame(rafTick);
    const longtasks = [];
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) longtasks.push({ t: Math.round(e.startTime), d: Math.round(e.duration) });
      }).observe({ entryTypes: ["longtask"] });
    } catch (_) { /* observer unavailable */ }
    const samples = [];
    const sampleTick = () => {
      try {
        const R = window.__PB_STATIC.runtime;
        const a = window.__PB_STATIC.getAudio();
        samples.push({
          t: performance.now(),
          calls: (R && R.stats && R.stats.callCount) || 0,
          cb: a ? a.callbacksFired : null,
          enq: a ? a.enqueues || 0 : null,
          heap: performance.memory ? performance.memory.usedJSHeapSize : null,
          ticks: P.pumpTimer ? P.pumpTimer.ticks : null,
        });
      } catch (_) { /* telemetry read must never break the sampler */ }
      setTimeout(sampleTick, 250);
    };
    setTimeout(sampleTick, 250);
    window.__PB_PROBE = { stamps, raf, longtasks, samples };
  });

  // ---- Menu window -------------------------------------------------------
  await sleep(800);
  const menuT0 = await page.evaluate(() => performance.now());
  await sleep(MENU_MS);
  const menuT1 = await page.evaluate(() => performance.now());

  // ---- Match entry (F1) --------------------------------------------------
  const { makeNav } = await import(NAV);
  const nav = makeNav(page, sleep);
  const entryT0 = await page.evaluate(() => performance.now());
  const entryTry = await nav.enterMatch();
  const entryT1 = await page.evaluate(() => performance.now());
  const entered = entryTry >= 0;

  // ---- In-match window (F2), trimmed to the headless page budget ---------
  let matchT0 = null, matchT1 = null, trimmed = false;
  if (entered) {
    const nowT = await page.evaluate(() => performance.now());
    const room = PAGE_BUDGET_MS - nowT - 600;
    const want = Math.min(MATCH_MS, room);
    if (want >= 1500) {
      await sleep(500);
      matchT0 = await page.evaluate(() => performance.now());
      trimmed = want < MATCH_MS;
      await sleep(want);
      matchT1 = await page.evaluate(() => performance.now());
    } else {
      result.notes.push(`match window skipped: only ${Math.round(room)} ms of page budget left`);
    }
  }

  const snap = await page.evaluate(() => {
    const P = window.__PB_STATIC.provenance;
    const R = window.__PB_STATIC.runtime;
    const s = R && R.stats ? R.stats : {};
    let nested = null;
    try { nested = typeof R.nestedStats === "function" ? R.nestedStats() : null; } catch (_) {}
    let audio = null;
    try { audio = window.__PB_STATIC.getAudio(); } catch (_) {}
    return {
      now: performance.now(),
      stamps: window.__PB_PROBE.stamps.slice(),
      raf: window.__PB_PROBE.raf.slice(),
      longtasks: window.__PB_PROBE.longtasks.slice(),
      callCount: s.callCount || 0,
      threads: (s.threads || []).length,
      threadStates: (s.threads || []).map((t) => `${t.tag ?? t.id}:${t.state}`).join(","),
      errors: (s.errors || []).length,
      firstFailure: typeof R.firstFailure === "function" ? R.firstFailure() : null,
      wasmSha256: P.wasmSha256 || null,
      wasmBytes: P.wasmBytes || 0,
      stepBudget: P.stepBudget ? { current: P.stepBudget.current, slices: P.stepBudget.slices,
        minMs: P.stepBudget.minMs, maxMs: P.stepBudget.maxMs } : null,
      pumpTimerEnabled: P.pumpTimerEnabled, pumpTimer: P.pumpTimer ? { ...P.pumpTimer } : null,
      audio: audio ? { state: audio.state, callbacksFired: audio.callbacksFired, enqueues: audio.enqueues,
        pcmBlocks: audio.pcmBlocks, bufferDurationMs: audio.bufferDurationMs,
        sink: audio.sink ? { state: audio.sink.state, worklet: audio.sink.worklet,
          framesFed: audio.sink.framesFed, underruns: audio.sink.underruns } : null } : null,
      samples: window.__PB_PROBE.samples.slice(),
      nested,
      fpsMeter: P.fpsMeter ? { ...P.fpsMeter } : null,
      presents: P.presents,
      heap: performance.memory ? performance.memory.usedJSHeapSize : null,
    };
  });

  result.wasmSha256 = snap.wasmSha256;
  result.marks = { boot: Math.round(bootMs), menuT0: Math.round(menuT0), menuT1: Math.round(menuT1),
    entryT0: Math.round(entryT0), entryT1: Math.round(entryT1),
    matchT0: matchT0 && Math.round(matchT0), matchT1: matchT1 && Math.round(matchT1),
    finalNow: Math.round(snap.now) };
  result.scene = { wasmBytes: snap.wasmBytes, threads: snap.threads, threadStates: snap.threadStates,
    errors: snap.errors, firstFailure: snap.firstFailure, stepped: snap.stepBudget ? snap.stepBudget.slices : null,
    stepBudget: snap.stepBudget, pumpTimerEnabled: snap.pumpTimerEnabled, pumpTimer: snap.pumpTimer,
    audio: snap.audio, heapAfter: snap.heap };
  result.nested = snap.nested;
  result.instrument = { presentsSetterCount: snap.stamps.length, presentsValue: snap.presents,
    fpsMeter: snap.fpsMeter };

  const stamps = snap.stamps;
  const mkMenu = () => ({
    windowMs: Math.round(menuT1 - menuT0),
    presents: inWin(stamps, menuT0, menuT1).length,
    perSec: rate(inWin(stamps, menuT0, menuT1), menuT0, menuT1),
    buckets: buckets(stamps, menuT0, menuT1),
    gaps: stats(gapsBetween(stamps, menuT0, menuT1)),
    rafGaps: stats(rafGaps(snap.raf, menuT0, menuT1)),
  });
  result.menu = mkMenu();

  result.entry = {
    ms: Math.round(entryT1 - entryT0),
    try: entryTry,
    presents: inWin(stamps, entryT0, entryT1).length,
    perSec: rate(inWin(stamps, entryT0, entryT1), entryT0, entryT1),
    gaps: stats(gapsBetween(stamps, entryT0, entryT1)),
    longtasks: snap.longtasks.filter((l) => l.t >= entryT0 && l.t <= entryT1)
      .sort((a, b) => b.d - a.d).slice(0, 6),
    calls: snap.callCount,
  };

  if (matchT0 && matchT1) {
    result.match = {
      windowMs: Math.round(matchT1 - matchT0), trimmed,
      presents: inWin(stamps, matchT0, matchT1).length,
      perSec: rate(inWin(stamps, matchT0, matchT1), matchT0, matchT1),
      buckets: buckets(stamps, matchT0, matchT1),
      gaps: stats(gapsBetween(stamps, matchT0, matchT1)),
      rafGaps: stats(rafGaps(snap.raf, matchT0, matchT1)),
      longtasks: snap.longtasks.filter((l) => l.t >= matchT0 && l.t <= matchT1)
        .sort((a, b) => b.d - a.d).slice(0, 6),
    };
  }
  result.calls = { total: snap.callCount, threadCount: snap.threads };
  const samples = snap.samples || [];
  const seg = (t0, t1) => {
    const w = samples.filter((s) => s.t > t0 && s.t <= t1);
    if (w.length < 2) return null;
    const dt = (w[w.length - 1].t - w[0].t) / 1000;
    const d = (k) => (w[w.length - 1][k] != null && w[0][k] != null
      ? Math.round(((w[w.length - 1][k] - w[0][k]) / dt) * 10) / 10 : null);
    return { samples: w.length, callsPerSec: d("calls"), audioCallbacksPerSec: d("cb"),
      enqueuesPerSec: d("enq"), timerTicksPerSec: d("ticks"),
      heapMB: w.map((s) => (s.heap ? Math.round(s.heap / 1048576) : null)) };
  };
  result.rates = {
    menu: seg(menuT0, menuT1),
    entry: seg(entryT0, entryT1),
    match: matchT0 && matchT1 ? seg(matchT0, matchT1) : null,
  };

  // Positive control: the instrument must have seen presents in every window
  // it reports. A run failing this is INSTRUMENT-FAILED, not a null result.
  const failed = [];
  if (result.menu.presents < 20) failed.push("menu");
  if (result.entry.presents < 5) failed.push("entry");
  if (entered && result.match && result.match.presents < 20) failed.push("match");
  if (entered && !result.match) failed.push("match-missing");
  result.positiveControl = { pass: failed.length === 0 && entered, failed };
  if (!entered) result.notes.push("enterMatch() did not confirm entry");
  if (result.pageErrors.length || result.consoleErrors.length) result.notes.push("page/console errors present");
  result.ok = result.positiveControl.pass && !result.pageErrors.length;
} catch (err) {
  result.error = String((err && err.stack) || err);
} finally {
  try { if (browser) await browser.close(); } catch (_) {}
  try { if (server) server.kill("SIGKILL"); } catch (_) {}
  result.wallMs = Date.now() - tStart;
}

const line = JSON.stringify(result);
console.log(line);
if (outFile) fs.writeFileSync(outFile, line + "\n");
process.exit(result.ok ? 0 : 3);
