// One action per session: boot, unlock input, perform argv-specified actions, dump.
import { launch } from "/tmp/pbtools/launch.mjs";
import { makeNav, withTimeout } from "/tmp/pbtools-c/nav.mjs";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const actions = JSON.parse(process.argv[2] || "[]");
const browser = await launch(); const page = await browser.newPage();
try {
  await page.setViewport({ width: 1280, height: 760 });
  await page.goto("http://127.0.0.1:8011/web/translated/index.html", { waitUntil: "domcontentloaded" });
  await withTimeout(page.waitForFunction(() => (window.__PB_STATIC?.provenance?.presents || 0) > 25, { timeout: 90000 }), 100000, "boot");
  await sleep(1500);
  const nav = makeNav(page, sleep);
  try { await nav.click(640, 380, 900); } catch (_) {}
  for (const a of actions) {
    try {
      if (a.k) { await page.keyboard.press(a.k); }
      else if (a.c) { await nav.click(a.c[0], a.c[1], a.w || 600); }
      else if (a.h) { await page.keyboard.down(a.h[0]); await sleep(a.h[1] || 200); await page.keyboard.up(a.h[0]); }
    } catch (_) {}
    await sleep(a.s || 500);
  }
  const d = await withTimeout(page.evaluate(() => { const th = window.__PB_STATIC.runtime.threads, agg = {};
    for (const t of th.all()) { const raw = t.raw || {}; for (const k in raw) { if (!k.startsWith("cov_")) continue;
      let v = 0; try { v = Number(raw[k].value); } catch (_) {} if (!(k in agg) || v > agg[k]) agg[k] = v; } }
    const cov = {}; let c = 0; for (const k in agg) if (agg[k] > 0) { cov[k.slice(4)] = agg[k]; c++; }
    const L = (window.__PB_STATIC.runtime.stats.logs || []).map(e => String(e.message || e));
    return { covered: c, present: Object.keys(agg).length, cov,
      hot: L.filter(t => /Photon|ExitGames|Multiplay|Connect|socket|Online/i.test(t)).slice(0, 4),
      unresolved: window.__PB_STATIC.runtime.stats.unresolved.length }; }), 20000, "dump");
  const fs = await import("node:fs"); fs.writeFileSync("/tmp/pbtools-c/hits_one.json", JSON.stringify(d.cov));
  console.log("ONE " + JSON.stringify({ covered: d.covered, hot: d.hot, unresolved: d.unresolved }));
} catch (e) { console.log("ONE_ERR " + (e && e.message || e)); }
finally { await browser.close().catch(()=>{}); }
