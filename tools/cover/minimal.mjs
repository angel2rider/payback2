import { launch } from "/tmp/pbtools/launch.mjs";
import { withTimeout } from "/tmp/pbtools-c/nav.mjs";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await launch(); const page = await browser.newPage();
try {
  await page.setViewport({ width: 1280, height: 760 });
  await page.goto("http://127.0.0.1:8011/web/translated/index.html", { waitUntil: "domcontentloaded" });
  await withTimeout(page.waitForFunction(() => (window.__PB_STATIC?.provenance?.presents || 0) > 25, { timeout: 90000 }), 100000, "boot");
  await sleep(2000);
  const d = await withTimeout(page.evaluate(() => { const th = window.__PB_STATIC.runtime.threads, agg = {};
    for (const t of th.all()) { const raw = t.raw || {}; for (const k in raw) { if (!k.startsWith("cov_")) continue;
      let v = 0; try { v = Number(raw[k].value); } catch (_) {} if (!(k in agg) || v > agg[k]) agg[k] = v; } }
    const cov = {}; let c = 0; for (const k in agg) if (agg[k] > 0) { cov[k.slice(4)] = agg[k]; c++; }
    return { covered: c, present: Object.keys(agg).length, cov,
      unresolved: window.__PB_STATIC.runtime.stats.unresolved.length }; }), 20000, "dump");
  const fs = await import("node:fs"); fs.writeFileSync("/tmp/pbtools-c/hits_boot.json", JSON.stringify(d.cov));
  console.log("MIN " + JSON.stringify({ covered: d.covered, present: d.present, unresolved: d.unresolved }));
} catch (e) { console.log("MIN_ERR " + (e && e.message || e)); }
finally { await browser.close().catch(()=>{}); }
