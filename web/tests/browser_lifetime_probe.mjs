/**
 * Own one Chrome on about:blank for 60-90 seconds (headless by default).
 * Isolates driver/process lifetime from Payback/WASM/GPU game work.
 * Uses only the already-installed named Puppeteer export. Never connects to an
 * existing browser; only its own browser is closed in finally.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const directory = path.dirname(fileURLToPath(import.meta.url));
const driverPath = '/Users/thegt/.npm/_npx/15c61037b1978c83/node_modules/chrome-devtools-mcp/build/src/third_party/index.js';
const executablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const durationArg = process.argv.find(arg => arg.startsWith('--duration-ms='));
const durationMs = durationArg ? Number(durationArg.slice('--duration-ms='.length)) : 75000;
const modeArg = process.argv.find(arg => arg.startsWith('--mode='));
const mode = modeArg ? modeArg.slice('--mode='.length) : 'wait-for-function';
const headlessArg = process.argv.find(arg => arg.startsWith('--headless='));
const headlessValue = headlessArg ? headlessArg.slice('--headless='.length) : 'true';
if (!['true', 'false'].includes(headlessValue)) throw new RangeError('headless must be true or false');
const headless = headlessValue === 'true';
if (!['wait-for-function', 'node-poll'].includes(mode)) throw new RangeError('Unsupported idle probe mode');
if (!Number.isSafeInteger(durationMs) || durationMs < 60000 || durationMs > 90000) {
  throw new RangeError('Idle-only duration must be 60000..90000 milliseconds');
}
const logPath = path.join(directory, `browser_lifetime_idle-${process.pid}.log`);
const logFd = fs.openSync(logPath, 'wx');
const started = performance.now();
let phase = 'starting';
let cleanupStarted = false;
let browser;
let heartbeat;
const rows = [];
function record(event, details = {}) {
  const row = { at: new Date().toISOString(), elapsedMs: Math.round(performance.now() - started),
    phase, event, ...details };
  rows.push(row);
  const line = JSON.stringify(row) + '\n';
  fs.writeSync(logFd, line);
  process.stdout.write(line);
}
function errorDetails(error) {
  if (!error) return null;
  return { name: error.name, message: error.message, stack: error.stack,
    cause: error.cause ? errorDetails(error.cause) : undefined };
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => record('driver-process-signal', { signal }));
}
process.on('beforeExit', code => record('driver-before-exit', { code }));
process.on('exit', code => record('driver-exit', { code }));
process.on('uncaughtExceptionMonitor', (error, origin) => record('uncaught-exception', { origin, error: errorDetails(error) }));
process.on('unhandledRejection', reason => record('unhandled-rejection', { error: errorDetails(reason) }));
record('start', { nodePid: process.pid, ppid: process.ppid, node: process.version,
  driverPath, executablePath, logPath, durationMs, mode, headless, target: 'about:blank' });

let outcome = 'not-started';
try {
  const { puppeteer } = await import(pathToFileURL(driverPath).href);
  if (!puppeteer?.launch) throw new Error('Installed module has no named Puppeteer launch');
  phase = 'launch';
  browser = await puppeteer.launch({
    executablePath, headless, protocolTimeout: 600000,
    defaultViewport: { width: 1280, height: 820 },
    args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--autoplay-policy=no-user-gesture-required'],
    logger: name => (...parts) => {
      const text = parts.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join(' ');
      if (/Browser\.close|Trying to kill|onExit|Launching |Launched |targetDestroyed|targetCrashed|Inspector\.detached/.test(text)) {
        record('driver-log', { name, text });
      }
    },
  });
  const child = browser.process();
  record('launched', { pid: child?.pid, endpoint: browser.wsEndpoint(),
    spawnargs: child?.spawnargs, version: await browser.version() });
  browser.on('disconnected', () => record('browser-disconnected', { cleanupStarted,
    childExitCode: child?.exitCode, childSignalCode: child?.signalCode }));
  child?.on('exit', (code, signal) => record('browser-process-exit', { code, signal, cleanupStarted }));
  child?.on('close', (code, signal) => record('browser-process-close', { code, signal, cleanupStarted }));
  child?.stderr?.on('data', data => record('browser-stderr', { text: data.toString() }));
  const close = browser.close.bind(browser);
  browser.close = async () => {
    record('browser-close-invoked', { cleanupStarted, stack: new Error('Owned browser close call').stack });
    return close();
  };
  browser.on('targetdestroyed', target => record('target-destroyed', { type: target.type(), url: target.url(), cleanupStarted }));
  const rootSession = await browser.target().createCDPSession();
  rootSession.on('Target.targetCrashed', details => record('target-crashed', details));
  await rootSession.send('Target.setDiscoverTargets', { discover: true });
  async function processInfo(label) {
    try { record('owned-process-info', { label, ...(await rootSession.send('SystemInfo.getProcessInfo')) }); }
    catch (error) { record('process-info-error', { label, error: errorDetails(error) }); }
  }
  await processInfo('after-launch');
  const page = await browser.newPage();
  page.on('close', () => record('page-close', { cleanupStarted }));
  page.on('error', error => record('renderer-error', { error: errorDetails(error) }));
  page.on('pageerror', error => record('page-error', { error: errorDetails(error) }));
  page.on('framedetached', frame => record('frame-detached', { url: frame.url(), cleanupStarted }));
  await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 60000 });
  phase = 'idle-wait';
  record('wait-begins', { durationMs, mode, url: page.url() });
  heartbeat = setInterval(() => record('heartbeat', { browserConnected: browser.connected,
    pageClosed: page.isClosed(), childExitCode: child?.exitCode,
    childSignalCode: child?.signalCode, driverMemory: process.memoryUsage() }), 5000);
  const idleStarted = performance.now();
  try {
    if (mode === 'node-poll') {
      while (performance.now() - idleStarted < durationMs) {
        const sample = await page.evaluate(() => ({ href: location.href, time: performance.now(), ready: document.readyState }));
        record('short-evaluate', { sample });
        await processInfo('during-node-poll');
        await new Promise(resolve => setTimeout(resolve, Math.min(5000,
          Math.max(0, durationMs - (performance.now() - idleStarted)))));
      }
      outcome = browser.connected && !page.isClosed() ? 'idle-duration-survived' : 'unexpected-early-rejection';
      if (outcome !== 'idle-duration-survived') process.exitCode = 1;
    } else {
      await page.waitForFunction(() => false, { timeout: durationMs, polling: 250 });
      outcome = 'unexpected-predicate-resolution';
    }
  } catch (error) {
    const elapsed = Math.round(performance.now() - idleStarted);
    record('wait-rejected', { idleElapsedMs: elapsed, error: errorDetails(error) });
    outcome = error.name === 'TimeoutError' && elapsed >= durationMs - 500 && browser.connected && !page.isClosed()
      ? 'idle-duration-survived' : 'unexpected-early-rejection';
    if (outcome !== 'idle-duration-survived') process.exitCode = 1;
    await processInfo('after-wait-rejected');
  }
  phase = 'after-wait';
  record('result', { outcome, browserConnected: browser.connected, pageClosed: page.isClosed(),
    childExitCode: child?.exitCode, childSignalCode: child?.signalCode });
} catch (error) {
  outcome = 'probe-error';
  process.exitCode = 1;
  record('probe-error', { error: errorDetails(error) });
} finally {
  clearInterval(heartbeat);
  cleanupStarted = true;
  phase = 'intentional-cleanup';
  record('cleanup-begins', { outcome, browserConnected: browser?.connected });
  if (browser) {
    try { await browser.close(); }
    catch (error) { record('cleanup-error', { error: errorDetails(error) }); process.exitCode = 1; }
  }
  phase = 'complete';
  record('complete', { outcome, logPath, rows: rows.length, exitCode: process.exitCode || 0 });
}
