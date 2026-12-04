// Full profile: boot 1 plays and writes the engine's save, reload, boot 2 parses it,
// enters a match and plays. All input is real; counters are exported wasm i64 globals.
import { launch } from "/tmp/pbtools/launch.mjs";
import { makeNav } from "/tmp/pbtools-c/nav.mjs";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = process.argv[2] || "/tmp/pbtools-c/ab_out.json";
const browser = await launch(); const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 760 });
const dump = () => page.evaluate(() => { const th = window.__PB_STATIC.runtime.threads, agg = {};
  for (const t of th.all()) { const raw = t.raw || {}; for (const k in raw) { if (!k.startsWith("cov_")) continue;
    let v = 0; try { v = Number(raw[k].value); } catch (_) {} if (!(k in agg) || v > agg[k]) agg[k] = v; } }
  const cov = {}; let c = 0; for (const k in agg) if (agg[k] > 0) { cov[k.slice(4)] = agg[k]; c++; }
  const L = (window.__PB_STATIC.runtime.stats.logs || []).map(e => String(e.message || e));
  return { present: Object.keys(agg).length, covered: c, cov, restored: L.filter(t => t.includes("persist restored")).length,
    unresolved: window.__PB_STATIC.runtime.stats.unresolved.length, presents: window.__PB_STATIC.provenance.presents }; });
const boot = async () => {
  await page.goto("http://127.0.0.1:8011/web/translated/index.html", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => (window.__PB_STATIC?.provenance?.presents || 0) > 25, { timeout: 240000 });
  await sleep(2500); };
const play = async (n) => { for (let i = 0; i < n; i++) { await page.keyboard.down("KeyW"); await sleep(200);
  await page.keyboard.up("KeyW"); await page.keyboard.press("Space"); await sleep(110); } };
await boot(); const nav = makeNav(page, sleep); await nav.enterMatch(); await play(70);
const a = await dump(); console.log("T_B1 " + JSON.stringify({ covered: a.covered, presents: a.presents }));
await boot(); const nav2 = makeNav(page, sleep); const t2 = await nav2.enterMatch(); await play(90);
await sleep(1500); const b = await dump();
console.log("T_B2 " + JSON.stringify({ tries: t2, covered: b.covered, present: b.present,
  restored: b.restored, unresolved: b.unresolved, presents: b.presents }));
const fs = await import("node:fs"); fs.writeFileSync("" + OUT + "", JSON.stringify(b.cov));
await browser.close().catch(()=>{});
