/**
 * Real-browser diagnostic runner. Uses an already-installed Puppeteer driver;
 * no browser or npm packages are downloaded by this script.
 * PB_BROWSER_DRIVER may point to a module exporting `puppeteer` or a default.
 * PB_CHROME selects the browser executable. The launched browser is owned and
 * always closed; this never attaches to or closes a user's existing browser.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const options = Object.fromEntries(process.argv.slice(2).map(arg => {
  const [key, ...value] = arg.replace(/^--/, "").split("=");
  return [key, value.join("=") || "true"];
}));
const flags = Object.entries(options).filter(([k]) => ["skipHuffman", "bitmapOverlay"].includes(k))
  .map(([k, v]) => `${k}=${v}`).join("&");
const url = options.url || "http://127.0.0.1:8000/" + (flags ? "?" + flags : "");
const durationMs = Number(options["duration-ms"] || 360000);
const stopOnError = options["stop-on-error"] !== "false";
const screenshot = path.resolve(WEB_DIR, options.screenshot || "screenshot_browser_probe.png");
const reportPath = path.resolve(WEB_DIR, options.report || "browser_probe_report.log");
function errorRecord(error, depth = 0) {
  if (!error || depth > 5) return error ? String(error) : null;
  return { name: error.name, message: error.message || String(error), stack: error.stack,
    cause: error.cause ? errorRecord(error.cause, depth + 1) : null };
}
const driverPath = process.env.PB_BROWSER_DRIVER;
const driver = driverPath
  ? await import(pathToFileURL(path.resolve(driverPath)).href)
  : await import("puppeteer");
const puppeteer = driver.puppeteer || driver.default;
if (!puppeteer?.launch) throw new Error("Browser driver must export Puppeteer");
const executablePath = process.env.PB_CHROME || (process.platform === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  : undefined);
const browser = await puppeteer.launch({
  executablePath,
  dumpio: options.dumpio === "true",
  protocolTimeout: Number(options["protocol-timeout"] || 600000),
  headless: options.headless !== "false",
  defaultViewport: { width: 1280, height: 820 },
  args: ["--disable-background-timer-throttling", "--disable-renderer-backgrounding",
    "--autoplay-policy=no-user-gesture-required",
    ...(options.port ? [`--remote-debugging-port=${Number(options.port)}`] : [])]
});
console.log("[probe] Owned browser:", browser.wsEndpoint());
browser.on("disconnected", () => console.warn("[probe] Browser disconnected"));
browser.process()?.on("exit", (code, signal) => console.warn("[probe] Browser process exit", { code, signal }));
let outcome = "timeout";
let cleanupStarted = false;
try {
  const page = await browser.newPage();
  page.on("console", message => console.log(`[browser ${message.type()}] ${message.text()}`));
  page.on("pageerror", error => console.error("[browser page error]", error.stack));
  page.on("error", error => console.error("[browser renderer error]", error.stack));
  page.on("requestfailed", request => console.warn("[browser request failed]", request.url(), request.failure()?.errorText));
  await page.evaluateOnNewDocument(() => {
    window.__PB_MESSAGES = [];
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", event => {
          window.__PB_MESSAGES.push(event.data);
          if (window.__PB_MESSAGES.length > 2000) window.__PB_MESSAGES.shift();
        });
      }
    };
  });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  console.log("[probe] Page loaded:", page.url());
  console.log("[probe phase] Wait begins", new Date().toISOString(), { durationMs, stopOnError });
  try {
    const result = await page.waitForFunction((stop, minFrames) => {
      const messages = window.__PB_MESSAGES || [];
      if (stop && messages.some(message => message.type === "ERROR")) return "engine-error";
      if (minFrames && messages.filter(message => message.type === "PRESENT_FRAME").length >= minFrames) return "frames";
      return false;
    }, { timeout: durationMs, polling: 250 }, stopOnError, Number(options["min-frames"] || 0));
    outcome = await result.jsonValue();
  } catch (error) {
    console.warn("[probe phase] Wait rejected", new Date().toISOString(), error.name, error.message);
    if (error.name !== "TimeoutError") {
      outcome = "browser-disconnected";
      await fs.writeFile(reportPath, JSON.stringify({ url, outcome, error: errorRecord(error),
        browserConnected: browser.connected, pageClosed: page.isClosed(), cleanupStarted,
        childExitCode: browser.process()?.exitCode, childSignalCode: browser.process()?.signalCode,
        capturedAt: new Date().toISOString() }, null, 2));
      throw error;
    }
  }
  console.log("[probe phase] Capturing worker state", new Date().toISOString(), outcome);
  const autoFaultSnapshot = await page.evaluate(() =>
    window.__PB_MESSAGES.find(m => m.type === "FAULT_SNAPSHOT")?.snapshot || null);
  const telemetry = await page.evaluate(() =>
    window.__PB_MESSAGES.filter(m => m.type === "TELEMETRY"));
  if (telemetry.length) {
    console.log("[probe telemetry]", JSON.stringify(telemetry.slice(-6)));
    await fs.writeFile(path.resolve(WEB_DIR, options.telemetry || "telemetry.json"),
      JSON.stringify(telemetry, null, 2) + "\n");
  }
  const state = options["no-state"] ? { skipped: true } : await page.evaluate(async (wantSnapshot) => {
    const app = window.app;
    const hud = document.getElementById("status-badge")?.textContent;
    if (!app?.worker) return { hud, worker: null };
    const payload = `JSON.stringify({
      isRunning, tick: loopTickCount, draws: drawCallCount,
      pc: "0x" + engine.reg_read_i64(uc.ARM64_REG_PC).toString(16),
      gamePc: "0x" + (gameThreadContext?.gp?.[32] || 0n).toString(16),
      loadFlags: { busy: engine.mem_read(0x12464eb5, 1)[0], ready: engine.mem_read(0x12464eb8, 1)[0] },
      appPtr: "0x" + (gameHandle ? Number(gameHandle).toString(16) : "0"),
      nativeHeapPtr: "0x" + readBigUInt64LE(engine.mem_read(0x60000080, 8), 0).toString(16),
      jsHeapPtr: "0x" + heapPtr.toString(16), heapLimit: "0x" + currentHeapLimit.toString(16),
      wasmMemoryBytes: uc.HEAPU8?.byteLength ?? null,
      backgroundThreads: guestThreads.slice(1).map(t => ({
        fn: "0x" + t.fn.toString(16), active: t.active,
        pc: "0x" + (t.ctx?.gp?.[32] || 0n).toString(16)
      })),
      lastFault: self.lastGuestFault || null,
      inputStats: inputBridge?.state?.stats || null,
      graphicsStats: glesBridge?.stats || null,
      clientIndexStats: clientIndexBridge?.stats || null,
      lastGraphicsDiagnostic: self.lastGraphicsDiagnostic || null,
      drawStats: typeof drawStats === 'undefined' ? null : drawStats,
      drawDiagnostics: typeof drawDiagnostics === 'undefined' ? null : drawDiagnostics,
      swapDiagnostics: typeof swapDiagnostics === 'undefined' ? null : swapDiagnostics,
      mathStats: mathBridge?.stats || null,
      pixelSample: (() => {
        if (!gl) return null;
        const bytes = new Uint8Array(16 * 16 * 4);
        gl.readPixels(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2),
          16, 16, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        const colors = new Set();
        for (let i = 0; i < bytes.length; i += 4) colors.add(Array.from(bytes.subarray(i, i + 4)).join(","));
        return { uniqueColors: colors.size, firstPixel: Array.from(bytes.subarray(0, 4)), glError: gl.getError() };
      })()
    })`;
    const askWorker = (payload, timeoutMs = 10000) => new Promise(resolve => {
      const timer = setTimeout(() => { app.worker.removeEventListener("message", onMessage); resolve({ timeout: true }); }, timeoutMs);
      function onMessage(event) {
        if (event.data.type !== "EVAL_RESULT") return;
        clearTimeout(timer);
        app.worker.removeEventListener("message", onMessage);
        resolve(event.data);
      }
      app.worker.addEventListener("message", onMessage);
      app.worker.postMessage({ type: "EVAL", payload });
    });
    const worker = await askWorker(payload);
    let replaySnapshot = null;
    if (wantSnapshot) {
      const answer = await askWorker("JSON.stringify(self.lastFaultSnapshot || makeReplaySnapshot())", 20000);
      replaySnapshot = answer.result ? JSON.parse(answer.result) : answer;
    }
    const displayCanvases = Array.from(document.querySelectorAll("canvas")).map(c => {
      const sample = { width: c.width, height: c.height, cssWidth: c.clientWidth, cssHeight: c.clientHeight };
      try {
        const ctx = c.getContext("2d");
        if (ctx) {
          const px = ctx.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data;
          sample.centerPixel = Array.from(px);
        }
      } catch (e) { sample.error = e.message; }
      return sample;
    });
    return {
      hud, worker, displayCanvases, replaySnapshot,
      faultSnapshot: window.__PB_MESSAGES.find(m => m.type === "FAULT_SNAPSHOT")?.snapshot || null,
      errors: window.__PB_MESSAGES.filter(message => message.type === "ERROR"),
      diagnostics: window.__PB_MESSAGES.filter(message => message.type === "DIAGNOSTIC"),
      presentations: window.__PB_MESSAGES.filter(message => message.type === "PRESENT_FRAME").length
    };
  }, !!options.snapshot);
  await page.screenshot({ path: screenshot, fullPage: true });
  if (autoFaultSnapshot) {
    const snapshotPath = path.resolve(WEB_DIR, options.snapshot || "auto_fault_snapshot.json");
    await fs.writeFile(snapshotPath, JSON.stringify(autoFaultSnapshot, null, 2) + "\n");
    console.log("[probe auto-snapshot]", snapshotPath);
  }
  if (state?.faultSnapshot) {
    const snapshotPath = path.resolve(WEB_DIR, options.snapshot || "auto_fault_snapshot.json");
    await fs.writeFile(snapshotPath, JSON.stringify(state.faultSnapshot, null, 2) + "\n");
    console.log("[probe auto-snapshot]", snapshotPath);
    delete state.faultSnapshot;
  }
  if (state?.replaySnapshot) {
    const snapshotPath = path.resolve(WEB_DIR, options.snapshot);
    await fs.writeFile(snapshotPath, JSON.stringify(state.replaySnapshot, null, 2) + "\n");
    console.log("[probe snapshot]", snapshotPath);
    delete state.replaySnapshot; // keep the report small
  }
  const report = { url: page.url(), outcome, state, screenshot, capturedAt: new Date().toISOString() };
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  console.log("[probe report]", JSON.stringify(report));
  if (options["require-frames"] === "true" && state.presentations < Number(options["min-frames"] || 1)) process.exitCode = 1;
} finally {
  cleanupStarted = true;
  await browser.close();
  console.log("[probe] Owned browser closed");
}
