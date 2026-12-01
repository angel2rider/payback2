/** One-shot browser check for the static-translation demo page. */
const puppeteer = (await import(process.env.PB_BROWSER_DRIVER)).default;
const browser = await puppeteer.launch({
  executablePath: process.env.PB_CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  args: ["--no-sandbox"],
});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text());  });
  await page.goto("http://127.0.0.1:8000/translated/index.html", { waitUntil: "load" });
  await page.waitForFunction(() => {
    const s = document.getElementById("status");
    return s && (s.textContent === "TRANSLATED BOOT OK" || s.textContent === "FAILED");
  }, { timeout: 30000 });
  const status = await page.$eval("#status", el => el.textContent);
  const frames = await page.$eval("#frames", el => el.textContent);
  const log = await page.$eval("#log", el => el.textContent);
  console.log(status === "TRANSLATED BOOT OK" ? "PASS browser static boot" : "FAIL browser static boot");
  console.log(frames !== "frames: 0" ? "PASS translated renderer produced GL frames (" + frames + ")" : "FAIL no GL frames");
  console.log(log.split("\n").slice(0, 10).join("\n"));
  if (errors.length) console.log("browser errors:", errors.slice(0, 5).join(" | "));
  if (status !== "TRANSLATED BOOT OK" || errors.length) process.exitCode = 1;
} finally {
  await browser.close();
}
