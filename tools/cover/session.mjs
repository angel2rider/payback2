// Reusable coverage session. Phases are JSON on argv[2]; every input is real input.
import { launch } from "./launch.mjs";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const plan = JSON.parse(process.argv[2] || '{"matches":1,"seconds":60}');
const browser = await launch(); const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 760 });
await page.goto("http://127.0.0.1:8011/web/translated/index.html?allowInstrumented=1", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => (window.__PB_STATIC?.provenance?.presents || 0) > 25, { timeout: 240000 });
const pos = async (gx, gy) => page.evaluate(([x, y]) => { const b = document.querySelector("#gl").getBoundingClientRect();
  return [b.left + x / 1920 * b.width, b.top + y / 1080 * b.height]; }, [gx, gy]);
const click = async (gx, gy, wait = 1200) => { const [x, y] = await pos(gx, gy); await page.mouse.click(x, y); await sleep(wait); };
const move = async (gx, gy) => { const [x, y] = await pos(gx, gy); await page.mouse.move(x, y); };
const key = async (k, ms) => { await page.keyboard.down(k); await sleep(ms); await page.keyboard.up(k); };
const stats = () => page.evaluate(() => { const q = window.__PB_STATIC.runtime.stats.openSLQueue, a = window.__PB_STATIC.runtime.audio || {};
  return { nz: q.pcmNonzeroSamples, pumps: a.pumps || 0, presents: window.__PB_STATIC.provenance.presents }; });
await page.mouse.click(640, 380); await sleep(900);
// menu sweep: hover the whole button band, then activate
for (const gy of (plan.menuRows || [100,104,124,160,200,240])) for (const gx of (plan.menuCols || [1700,1740,1500,1200,900])) { await move(gx, gy); await sleep(120); }
for (const [x, y] of [[1740,104],[1620,124],[1730,95],[1730,106]]) await click(x, y);
await sleep(2500);
for (let m = 0; m < (plan.matches || 1); m++) {
  if (m > 0) { for (const [x, y] of [[960,540],[1740,104],[1620,124],[1730,95],[1730,106]]) await click(x, y); await sleep(2000); }
  const t0 = Date.now(); const secs = (plan.seconds || 60) * 1000;
  while (Date.now() - t0 < secs) {
    for (const [k, ms] of [["KeyW",500],["KeyD",400],["Space",300],["KeyS",350],["KeyA",450],["Space",300]]) {
      if (Date.now() - t0 > secs) break; await key(k, ms); }
    await move(600 + (Date.now()/7)%900, 400 + (Date.now()/11)%300); await sleep(150); }
  if (plan.pause) { await key("Escape", 400); await sleep(2000); await click(960, 620, 1500); await sleep(1500); }
}
console.log("S_STATS " + JSON.stringify(await stats()));
const cov = await page.evaluate(() => { const th = window.__PB_STATIC.runtime.threads, agg = {};
  for (const t of th.all()) { const raw = t.raw || {};
    for (const k in raw) { if (!k.startsWith("cov_")) continue; let v = 0;
      try { v = Number(raw[k].value); } catch (_) {}
      if (!(k in agg) || v > agg[k]) agg[k] = v; } }
  const cov = {}; let n = 0; for (const k in agg) if (agg[k] > 0) { cov[k.slice(4)] = agg[k]; n++; }
  return { present: Object.keys(agg).length, covered: n, cov, unresolved: window.__PB_STATIC.runtime.stats.unresolved.length }; });
console.log("S_N " + JSON.stringify({ present: cov.present, covered: cov.covered, unresolved: cov.unresolved }));
const fs = await import("node:fs"); fs.writeFileSync(process.argv[3] || "tools/cover/.out/hits.json", JSON.stringify(cov.cov));
await browser.close().catch(()=>{});
