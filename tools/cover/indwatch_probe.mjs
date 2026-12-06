// Stage D10: do the 40 no-static-referrer functions get entered via INDIRECT dispatch?
// Reads PB_CFG_INDWATCH counters (indw_<hex> exported i64 globals), not guest memory.
import { launch } from "./launch.mjs";
import { makeNav, withTimeout } from "./nav.mjs";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fs = await import("node:fs");
const log = (s) => { console.log(s); fs.appendFileSync("tools/cover/.out/indwatch.log", s + "\n"); };
const browser = await launch(); const page = await browser.newPage();
const read = async (tag) => {
  try {
    const v = await withTimeout(page.evaluate(() => { const dv = new DataView(window.__PB_STATIC.runtime.memory.buffer);
      return { count: dv.getInt32(0x24624f4, true), p0: dv.getUint32(0x24627b8, true),
        gameCount: dv.getInt16(0x3a7000, true), ctr: dv.getInt16(0x1425d48, true),
        presents: window.__PB_STATIC.provenance.presents }; }), 15000, "read");
    const iw = await withTimeout(page.evaluate(() => { const th = window.__PB_STATIC.runtime.threads, agg = {};
      for (const t of th.all()) { const raw = t.raw || {}; for (const k in raw) { if (!k.startsWith("indw_")) continue;
        let x = 0; try { x = Number(raw[k].value); } catch (_) {} if (!(k in agg) || x > agg[k]) agg[k] = x; } }
      const hit = {}; let total = 0, first = 0, last = 0, tmin = 0, tmax = 0; for (const k in agg) { if (k === "indw_total") { total = agg[k]; continue; } if (k === "indw_first") { first = agg[k]; continue; } if (k === "indw_last") { last = agg[k]; continue; } if (k === "indw_tmin") { tmin = agg[k]; continue; } if (k === "indw_tmax") { tmax = agg[k]; continue; } if (agg[k] > 0) hit[k.slice(5)] = agg[k]; }
      return { n: Object.keys(hit).length, hit, total, first: first >>> 0, last: last >>> 0, tmin: tmin >>> 0, tmax: tmax >>> 0 }; }), 15000, "indw");
    log("M " + JSON.stringify({ tag, ...v, indw_total: iw.total, first: "0x" + iw.first.toString(16), tmin: "0x" + iw.tmin.toString(16), tmax: "0x" + iw.tmax.toString(16), indw_hit: iw.n, indw: iw.hit }));
  } catch (e) { log("M_ERR " + tag + " " + (e && e.message || e)); }
};
try {
  await page.setViewport({ width: 1280, height: 760 });
  await page.goto("http://127.0.0.1:8011/web/translated/index.html?allowInstrumented=1", { waitUntil: "domcontentloaded" });
  await withTimeout(page.waitForFunction(() => (window.__PB_STATIC?.provenance?.presents || 0) > 25, { timeout: 90000 }), 100000, "boot");
  await read("boot");
  const nav = makeNav(page, sleep);
  try { await nav.click(640, 380, 900); } catch (_) {}
  await read("menu");
  const t = await nav.enterMatch(10);
  await read("match tries=" + t);
  for (let i = 0; i < 6; i++) { try { await page.keyboard.down("KeyW"); await sleep(150); await page.keyboard.up("KeyW"); } catch (_) {} await sleep(80); }
  await read("played");
  const d = await withTimeout(page.evaluate(() => { const th = window.__PB_STATIC.runtime.threads, agg = {};
    for (const t of th.all()) { const raw = t.raw || {}; for (const k in raw) { if (!k.startsWith("indw_")) continue;
      let v = 0; try { v = Number(raw[k].value); } catch (_) {} if (!(k in agg) || v > agg[k]) agg[k] = v; } }
    const cov = {}; let c = 0; for (const k in agg) if (agg[k] > 0) { cov[k.slice(4)] = agg[k]; c++; }
    return { covered: c, cov, unresolved: window.__PB_STATIC.runtime.stats.unresolved.length }; }), 20000, "dump");
  fs.writeFileSync("tools/cover/.out/indwatch_hits.json", JSON.stringify(d.cov));
  log("INDW_COV " + JSON.stringify({ hit: d.covered, unresolved: d.unresolved }));
} catch (e) { log("M_FATAL " + (e && e.message || e)); }
finally { await browser.close().catch(()=>{}); }
