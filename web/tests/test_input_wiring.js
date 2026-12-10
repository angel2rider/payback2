/** Guard against the input bridge being created but never used. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const worker = fs.readFileSync(path.join(webDir, "wasm_engine_worker.js"), "utf8");
const app = fs.readFileSync(path.join(webDir, "app.js"), "utf8");

for (const token of [
  "inputBridge = self.PaybackInputBridge.create(",
  'registerShim("android_app_swap_input_buffers"',
  'registerShim("android_app_clear_motion_events"',
  'registerShim("android_app_clear_key_events"',
  "inputBridge?.enqueuePointer(payload)",
  "inputBridge?.enqueueKey(payload)",
  "inputBridge?.cancelAll()",
  'type === "RESIZE"'
]) {
  assert.ok(worker.includes(token), `worker must contain: ${token}`);
}
assert.ok(app.includes('type: "CANCEL_INPUT"'), "app must cancel held input on blur");
assert.ok(app.includes('type: "RESIZE"'), "app must forward resize events");

// Behavioral check: token presence is not enough. Drive the real app.js
// handlers in a tiny fake DOM and verify the worker messages they emit.
const listeners = { window: {}, document: {}, canvas: {} };
function add(target, type, fn) { (listeners[target][type] ||= []).push(fn); }
function element() {
  return { style: {}, textContent: "", width: 1920, height: 1080,
    addEventListener: (type, fn) => add("canvas", type, fn),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }) };
}
const sandbox = {
  console, performance: { now: () => 0 }, requestAnimationFrame() {},
  GraphicsBackend: class {}, AudioSink: class {}, VirtualFileSystem: class {},
  document: {
    hidden: false,
    addEventListener: (type, fn) => add("document", type, fn),
    getElementById: () => element(),
  },
};
sandbox.window = {
  addEventListener: (type, fn) => add("window", type, fn),
  removeEventListener() {},
};
sandbox.self = sandbox;
const context = vm.createContext(sandbox);
const appSource = app
  .replace(/^import .*?;\s*$/gm, "")
  .replace(/const app = new PaybackWebApp\(\);[\s\S]*$/, "");
vm.runInContext(appSource, context, { filename: "app.js" });
vm.runInContext(`
  const app = new PaybackWebApp();
  self.posted = [];
  app.worker = { postMessage: message => self.posted.push(message) };
  app.setupInputHandlers();
`, context);
const posted = () => JSON.parse(JSON.stringify(context.self.posted.splice(0)));
function fire(target, type) { for (const fn of listeners[target][type] || []) fn({}); }

assert.ok(listeners.window.blur?.length, "app must register a blur handler");
fire("window", "blur");
assert.deepEqual(posted(), [{ type: "CANCEL_INPUT" }]);
sandbox.document.hidden = true;
fire("document", "visibilitychange");
assert.deepEqual(posted(), [{ type: "CANCEL_INPUT" }]);
sandbox.document.hidden = false;
fire("document", "visibilitychange");
assert.deepEqual(posted(), []);
assert.ok(listeners.window.resize?.length, "app must register a resize handler");
fire("window", "resize");
assert.deepEqual(posted(), [{ type: "RESIZE", payload: { width: 1920, height: 1080 } }]);
assert.ok(listeners.canvas.pointercancel?.length, "app must release a cancelled pointer");
for (const fn of listeners.canvas.pointercancel) {
  fn({ clientX: 10, clientY: 20 });
}
assert.deepEqual(posted(), [{ type: "POINTER", payload: { x: 10, y: 20, type: "cancel" } }]);
// Translated-scene WASD regression: WASD/arrows must steer via the virtual
// D-pad contact whenever presenting, without pointer lock. Previously they
// only steered under captureActive() (pointer lock); outside it they were
// forwarded as raw Android keys, which the in-match driving path ignores.
const runV2 = fs.readFileSync(path.join(webDir, "translated", "run_v2.mjs"), "utf8");
for (const token of [
  "desktopControls?.isKey?.(e.code)",
  "provenance.presents > 0",
  "if (!desktopControls.active) desktopControls.enable();",
  "payload.pointerId === VIRTUAL_IDS.move",
  "desktopButton.blur()",
  'e.code === "Space"',
]) {
  assert.ok(runV2.includes(token), `run_v2 WASD steer wiring must contain: ${token}`);
}
assert.ok(!runV2.includes("if (!modified && captureActive()) {\n      if (desktopControls.isKey(e.code))"),
  "WASD steering must not be gated on pointer-lock capture");
console.log("[input wiring] bridge, GOT shims, event routing, real blur/cancel, resize are connected");
