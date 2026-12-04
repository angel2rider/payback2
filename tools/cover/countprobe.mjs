// Count probe: does any menu action raise the gate count at 0x24624f4?
// The struct at 0x24624f0 is an ARRAY (refs are madd x8,x22,x8,x21). Element 0's fields
// +0x10..+0x33 are initialised by covered code, but the COUNT at element+4 stays 0 at boot
// and at menu. Whatever raises it is the door to 0x1db0ec (16,494 insns). So: click the
// menu everywhere, read the count after every action, and log the FIRST action that moves it.
import { launch } from "/tmp/pbtools/launch.mjs";
import { makeNav } from "/tmp/pbtools-c/nav.mjs";
import fs from "node:fs";
const LOG = process.argv[2] || "/tmp/pbtools-c/countprobe.log";
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.writeFileSync(LOG, "");
const log = o => { const l = JSON.stringify(o); console.log(l); fs.appendFileSync(LOG, l + "\n"); };
const browser = await launch();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 760 });
  // Read the gate struct directly from guest memory, plus liveness markers.
  const st = () => page.evaluate(() => {
    const dv = new DataView(window.__PB_STATIC.runtime.memory.buffer);
    return { count: dv.getInt16(0x3a7000, true), ctr: dv.getInt16(0x1425d48, true),
      presents: window.__PB_STATIC.provenance.presents,
      g4: dv.getInt32(0x24624f4, true), g0: dv.getInt32(0x24624f0, true),
      f16: dv.getInt32(0x2462504, true), f26: dv.getInt32(0x246250e, true),
      f30: dv.getInt32(0x2462530, true) }; });
  const boot = async () => {
    await page.goto("http://127.0.0.1:8011/web/translated/index.html", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => (window.__PB_STATIC?.provenance?.presents || 0) > 25, { timeout: 240000 });
    await sleep(2500);
  };
  await boot();
  const nav = makeNav(page, sleep);
  const base = await st();
  log({ t: "boot", ...base });
  // Grid sweep of the menu surface: 4 rows x 5 columns over the button band.
  const xs = [640, 760, 960, 1160, 1320], ys = [300, 380, 460, 540, 620];
  let moved = null, n = 0;
  for (const y of ys) for (const x of xs) {
    await nav.click(x, y, 800); n++;
    const s = await st();
    if (s.g4 !== base.g4) { moved = { t: "count_moved", x, y, ...s }; break; }
    if (n % 5 === 0) log({ t: "sweep", n, x, y, ctr: s.ctr, presents: s.presents, g4: s.g4 });
    if (s.ctr !== base.ctr) log({ t: "screen_changed", n, x, y, ctr: s.ctr, g4: s.g4 });
    if (s.count > 40) { log({ t: "in_match_sweep", n, x, y, ...s }); break; }  // left the menu; stop
  }
  log(moved || { t: "sweep_done", clicks: n, g4: (await st()).g4 });
  // Match path: enter and play, sampling the gate throughout.
  const tries = await nav.enterMatch();
  log({ t: "match", tries, ...(await st()) });
  for (let i = 0; i < 60; i++) {
    await page.keyboard.down("KeyW"); await sleep(200); await page.keyboard.up("KeyW");
    await page.keyboard.press("Space"); await sleep(110);
    if (i % 10 === 9) log({ t: "play", i, ...(await st()) });
  }
  log({ t: "final", ...(await st()) });
} catch (e) {
  log({ t: "error", e: String(e && e.message || e) });
} finally {
  await browser.close().catch(() => {});
}
