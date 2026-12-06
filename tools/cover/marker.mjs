// One session, three reads of the list the 0x1db0ec door depends on.
import { launch } from "./launch.mjs";
import { makeNav, withTimeout } from "./nav.mjs";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fs = await import("node:fs");
const log = (s) => { console.log(s); fs.appendFileSync("tools/cover/.out/marker.log", s + "\n"); };
const browser = await launch(); const page = await browser.newPage();
const read = async (tag) => {
  try {
    const v = await withTimeout(page.evaluate(() => { const dv = new DataView(window.__PB_STATIC.runtime.memory.buffer);
      return { count: dv.getInt32(0x24624f4, true), p0: dv.getUint32(0x24627b8, true),
        gameCount: dv.getInt16(0x3a7000, true), ctr: dv.getInt16(0x1425d48, true),
        presents: window.__PB_STATIC.provenance.presents }; }), 15000, "read");
    log("M " + JSON.stringify({ tag, ...v }));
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
  for (let i = 0; i < 30; i++) { try { await page.keyboard.down("KeyW"); await sleep(180); await page.keyboard.up("KeyW"); await page.keyboard.press("Space"); } catch (_) {} await sleep(90); }
  await read("played");
  const d = await withTimeout(page.evaluate(() => { const th = window.__PB_STATIC.runtime.threads, agg = {};
    for (const t of th.all()) { const raw = t.raw || {}; for (const k in raw) { if (!k.startsWith("cov_")) continue;
      let v = 0; try { v = Number(raw[k].value); } catch (_) {} if (!(k in agg) || v > agg[k]) agg[k] = v; } }
    const cov = {}; let c = 0; for (const k in agg) if (agg[k] > 0) { cov[k.slice(4)] = agg[k]; c++; }
    return { covered: c, cov, unresolved: window.__PB_STATIC.runtime.stats.unresolved.length }; }), 20000, "dump");
  fs.writeFileSync("tools/cover/.out/hits_marker.json", JSON.stringify(d.cov));
  log("M_COV " + JSON.stringify({ covered: d.covered, unresolved: d.unresolved }));
} catch (e) { log("M_FATAL " + (e && e.message || e)); }
finally { await browser.close().catch(()=>{}); }
