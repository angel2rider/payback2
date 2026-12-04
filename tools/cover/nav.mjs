// Navigation with assertion. Entering a match is timing-sensitive: the same clicks
// that work after a 1500 ms settle do nothing if issued 400 ms early. So we retry and
// verify against an engine-owned marker instead of assuming.
// Every await is bounded: a stuck CDP call must fail the step, not the round.
export const withTimeout = (p, ms, label) => Promise.race([
  p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout: " + label + " after " + ms + " ms")), ms)),
]);
export function makeNav(page, sleep) {
  const pos = async (gx, gy) => page.evaluate(([x, y]) => { const b = document.querySelector("#gl").getBoundingClientRect();
    return [b.left + x / 1920 * b.width, b.top + y / 1080 * b.height]; }, [gx, gy]);
  const click = async (gx, gy, w = 900) => { const [x, y] = await pos(gx, gy);
    await withTimeout(page.mouse.click(x, y), 15000, "mouse.click"); await sleep(w); };
  const state = () => withTimeout(page.evaluate(() => { const dv = new DataView(window.__PB_STATIC.runtime.memory.buffer);
    return { count: dv.getInt16(0x3a7000, true), ctr: dv.getInt16(0x1425d48, true),
      presents: window.__PB_STATIC.provenance.presents }; }), 15000, "state");
  const inMatch = async () => (await state()).count > 10;
  async function enterMatch(tries = 16) {
    for (let t = 0; t < tries; t++) {
      if (await inMatch()) return t;
      await click(640, 380, 700);                       // dismiss splash / any overlay
      await click(1740, 104, 900); await click(1620, 124, 900);
      await click(1730, 95, 900);  await click(1730, 106, 900);
      await click(960, 540, 1400);                      // confirm / start
      await sleep(800);
    }
    return -1;
  }
  return { pos, click, state, inMatch, enterMatch };
}
