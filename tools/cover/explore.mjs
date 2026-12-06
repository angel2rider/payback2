// DFS content explorer: menus are byte-stable (measured), so a canvas hash is a
// reliable "new screen" oracle. Exploration and coverage dumping share one session.
import { launch } from "./launch.mjs";
import crypto from "node:crypto";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MAXSTATES = +(process.env.MAXSTATES || 40), DEPTH = +(process.env.DEPTH || 3);
const browser = await launch(); const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 760 });
await page.goto("http://127.0.0.1:8011/web/translated/index.html?allowInstrumented=1", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => (window.__PB_STATIC?.provenance?.presents || 0) > 25, { timeout: 240000 });
const pos = async (gx, gy) => page.evaluate(([x, y]) => { const b = document.querySelector("#gl").getBoundingClientRect();
  return [b.left + x / 1920 * b.width, b.top + y / 1080 * b.height]; }, [gx, gy]);
const hash = async () => { const b = await page.screenshot({ clip: { x: 400, y: 130, width: 500, height: 320 } });
  return crypto.createHash("sha1").update(b).digest("hex").slice(0, 10); };
const click = async (gx, gy, w = 600) => { const [x, y] = await pos(gx, gy); await page.mouse.click(x, y); await sleep(w); };
const key = async (k, w = 500) => { await page.keyboard.press(k); await sleep(w); };
await page.mouse.click(640, 380); await sleep(1800);
const seen = new Map(); const log = [];
let n = 0;
seen.set(await hash(), "root");
const PTS = []; for (const gy of [96, 130, 180, 240, 300, 380, 470, 560, 650, 740]) for (const gx of [960, 1400, 1740]) PTS.push([gx, gy]);
async function dfs(depth, path) {
  if (depth > DEPTH || n >= MAXSTATES) return;
  for (const [gx, gy] of PTS) {
    if (n >= MAXSTATES) return;
    await click(gx, gy);
    const h1 = await hash(); n++;
    if (!seen.has(h1)) { seen.set(h1, path.concat([[gx, gy]])); log.push({ depth, at: [gx, gy], h: h1 });
      await dfs(depth + 1, path.concat([[gx, gy]]));
      for (let i = 0; i < depth + 1; i++) await key("Escape", 350);
      await sleep(600);
    }
  }
}
await dfs(0, []);
// after exploring, let a match actually play for a while
const t0 = Date.now(); while (Date.now() - t0 < 40000) { await key("KeyW", 400); await key("Space", 250); await key("KeyD", 300); }
const cov = await page.evaluate(() => { const th = window.__PB_STATIC.runtime.threads, agg = {};
  for (const t of th.all()) { const raw = t.raw || {}; for (const k in raw) { if (!k.startsWith("cov_")) continue;
    let v = 0; try { v = Number(raw[k].value); } catch (_) {} if (!(k in agg) || v > agg[k]) agg[k] = v; } }
  const cov = {}; let c = 0; for (const k in agg) if (agg[k] > 0) { cov[k.slice(4)] = agg[k]; c++; }
  const q = window.__PB_STATIC.runtime.stats.openSLQueue;
  return { present: Object.keys(agg).length, covered: c, cov, nz: q.pcmNonzeroSamples,
    presents: window.__PB_STATIC.provenance.presents, unresolved: window.__PB_STATIC.runtime.stats.unresolved.length }; });
console.log("E_N " + JSON.stringify({ states: seen.size, clicks: n, present: cov.present, covered: cov.covered, nz: cov.nz, presents: cov.presents, unresolved: cov.unresolved }));
const fs = await import("node:fs"); fs.writeFileSync("tools/cover/.out/hits_explore.json", JSON.stringify(cov.cov));
fs.writeFileSync("tools/cover/.out/explore_log.json", JSON.stringify(log, null, 1));
await browser.close().catch(()=>{});
