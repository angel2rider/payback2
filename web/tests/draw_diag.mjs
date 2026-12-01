/** Query the running emulator worker for GLES draw/swap diagnostics.
 *
 * Usage: start `python3 -m http.server 8000` in web/, then:
 *   PB_BROWSER_DRIVER=<puppeteer-core> node tests/draw_diag.mjs
 */
const puppeteer = (await import(process.env.PB_BROWSER_DRIVER)).default;
const browser = await puppeteer.launch({
  executablePath: process.env.PB_CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true, args: ["--no-sandbox"],
});
try {
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:8000/", { waitUntil: "load" });
  await new Promise(r => setTimeout(r, 12000));
  const result = await page.evaluate(() => {
    const w = window.app?.worker;
    if (!w) return { error: "no worker handle" };
    return new Promise(resolve => {
      const h = e => {
        if (e.data?.type !== "EVAL_RESULT") return;
        w.removeEventListener("message", h);
        resolve(e.data.result);
      };
      w.addEventListener("message", h);
      w.postMessage({ type: "EVAL", payload:
        'JSON.stringify({stats:drawStats,draws:drawCallCount,tick:loopTickCount,' +
        'swaps:swapDiagnostics.slice(0,3),arrays:drawDiagnostics.length})' });
    });
  });
  console.log(String(result).slice(0, 4000));
} finally { await browser.close(); }
