// Breadth sweep: menus are byte-stable so hashing is a clean oracle (measured).
// Every input here is a real DOM input event the engine consumes itself.
import { launch } from "/tmp/pbtools/launch.mjs";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await launch(); const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 760 });
await page.goto("http://127.0.0.1:8011/web/translated/index.html", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => (window.__PB_STATIC?.provenance?.presents || 0) > 25, { timeout: 240000 });
import { makeNav } from "/tmp/pbtools-c/nav.mjs";
const { pos, click } = makeNav(page, sleep);
const key = async (k, ms=260) => { try { await page.keyboard.down(k); await sleep(ms); await page.keyboard.up(k); } catch(_){} };
const nav = makeNav(page, sleep);
const tries = await nav.enterMatch();
console.log("M_ENTER tries=" + tries);
const KEYS = "KeyW KeyA KeyS KeyD Space ShiftLeft KeyE KeyF KeyQ KeyR KeyC KeyV KeyB KeyG KeyH KeyJ KeyK KeyL KeyM KeyN KeyO KeyP KeyT KeyU KeyX KeyY KeyZ Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 ArrowUp ArrowDown ArrowLeft ArrowRight".split(" ");
const inMatch = () => page.evaluate(() => { const dv = new DataView(window.__PB_STATIC.runtime.memory.buffer);
  return dv.getInt16(0x3a7000, true) > 10; });
if (!(await inMatch())) { console.log("M_NOT_IN_MATCH"); await browser.close().catch(()=>{}); process.exit(2); }
const t0 = Date.now();
let i = 0, lost = 0;
while (Date.now() - t0 < 70000) {
  await key(KEYS[i++ % KEYS.length]);
  const [x, y] = await pos(400 + (i*137)%1200, 300 + (i*211)%500);
  await page.mouse.move(x, y); await sleep(60);
  if (i % 17 === 0) { await page.mouse.down({ button: "left" }); await sleep(200); await page.mouse.up({ button: "left" }); }
  if (i % 23 === 0) { await page.mouse.down({ button: "right" }); await sleep(200); await page.mouse.up({ button: "right" }); }
  if (i % 29 === 0) await page.mouse.wheel({ deltaY: i % 2 ? -240 : 240 });
  if (i % 20 === 0 && !(await inMatch())) { lost++; break; }
}
if (process.env.PAUSE) { await key("Escape", 400); await sleep(1500); await click(960, 620, 1200); await sleep(1000); }
const cov = await page.evaluate(() => { const th = window.__PB_STATIC.runtime.threads, agg = {};
  for (const t of th.all()) { const raw = t.raw || {}; for (const k in raw) { if (!k.startsWith("cov_")) continue;
    let v = 0; try { v = Number(raw[k].value); } catch (_) {} if (!(k in agg) || v > agg[k]) agg[k] = v; } }
  const cov = {}; let c = 0; for (const k in agg) if (agg[k] > 0) { cov[k.slice(4)] = agg[k]; c++; }
  const q = window.__PB_STATIC.runtime.stats.openSLQueue;
  return { present: Object.keys(agg).length, covered: c, cov, nz: q.pcmNonzeroSamples,
    presents: window.__PB_STATIC.provenance.presents, unresolved: window.__PB_STATIC.runtime.stats.unresolved.length }; });
console.log("S_N " + JSON.stringify({ lost, present: cov.present, covered: cov.covered, nz: cov.nz, presents: cov.presents, unresolved: cov.unresolved }));
const fs = await import("node:fs"); fs.writeFileSync(process.argv[2] || "/tmp/pbtools-c/hits_sweep.json", JSON.stringify(cov.cov));
await browser.close().catch(()=>{});
