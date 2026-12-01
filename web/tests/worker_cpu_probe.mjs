/** Execute the actual classic worker under Node with local assets and no GPU.
 * This isolates CPU/WASM behavior; it is NOT proof of browser rendering.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import MUnicorn from "@alexaltea/unicorn-js/aarch64";

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tickLimit = Number(process.env.PB_PROBE_TICKS || 220);
const timeoutMs = Number(process.env.PB_PROBE_TIMEOUT_MS || 600000);
const timers = new Set();
let context, finishing = false;
function finish(reason, exitCode) {
  if (finishing) return;
  finishing = true;
  for (const timer of timers) clearTimeout(timer);
  setImmediate(() => {
    try {
      console.log("[CPU probe report]", vm.runInContext(`JSON.stringify({
        reason: ${JSON.stringify(reason)}, tick: loopTickCount,
        pc: "0x" + engine.reg_read_i64(uc.ARM64_REG_PC).toString(16),
        nativeHeapPtr: "0x" + readBigUInt64LE(engine.mem_read(0x60000080, 8), 0).toString(16),
        jsHeapPtr: "0x" + heapPtr.toString(16), heapLimit: "0x" + currentHeapLimit.toString(16),
        lastFault: self.lastGuestFault || null
      })`, context));
      if (exitCode && process.env.PB_CAPTURE_FAULT === "1") {
        const state = JSON.parse(vm.runInContext(`JSON.stringify({
          context: saveGuestContext(), fault: self.lastGuestFault,
          simdEntries: Array.from(simdOpMap).filter(([address]) => address >= Number(BASE_ADDR + 0x1d9000n) && address < Number(BASE_ADDR + 0x1e0000n)),
          memories: [
            { address: Number(BASE_ADDR + 0x1d9000n), size: 0x7000 },
            { address: Number(BASE_ADDR + 0x245b000n), size: 0x20000 },
            { address: 0x705f0000, size: 0x10000 }
          ].map(region => ({ ...region, bytes: Array.from(engine.mem_read(region.address, region.size)) }))
        }, (key, value) => typeof value === 'bigint' ? '0x' + BigInt.asUintN(64, value).toString(16) : value)`, context));
        const dumpDirectory = path.resolve(WEB_DIR, "..", "oracle_dumps");
        fs.mkdirSync(dumpDirectory, { recursive: true });
        const dumpPath = path.join(dumpDirectory, `web_fault_${Date.now()}.json`);
        for (const region of state.memories) {
          region.data = Buffer.from(region.bytes).toString("base64");
          delete region.bytes;
        }
        fs.writeFileSync(dumpPath, JSON.stringify(state, null, 2), { flag: "wx" });
        console.log("[CPU probe fault capture]", dumpPath);
      }
      vm.runInContext("isRunning = false; engine.close();", context);
    } catch (error) { console.error("[CPU probe cleanup]", error); }
    process.exitCode = exitCode;
  });
}
class LocalXHR {
  open(method, url, async) { this.url = url; }
  send() {
    const filePath = path.resolve(WEB_DIR, decodeURIComponent(this.url));
    if (!filePath.startsWith(WEB_DIR + path.sep)) throw new Error("Asset request outside web directory");
    try {
      const bytes = fs.readFileSync(filePath);
      this.response = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      this.status = 200;
    } catch { this.status = 404; this.response = new ArrayBuffer(0); }
  }
}
context = vm.createContext({
  console, MUnicorn, TextDecoder, TextEncoder, XMLHttpRequest: LocalXHR,
  importScripts() {},
  fetch: async url => {
    const bytes = fs.readFileSync(path.resolve(WEB_DIR, url));
    return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  },
  setTimeout(fn, delay) {
    if (finishing) return 0;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (finishing) return;
      fn();
      if (vm.runInContext("loopTickCount", context) >= tickLimit) finish("tick-limit", 0);
    }, delay);
    timers.add(timer);
    return timer;
  },
  clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); },
  postMessage(message) {
    if (message.type === "READY") queueMicrotask(() => context.onmessage({ data: { type: "START" } }));
    if (message.type === "ERROR") finish(message.error, 1);
    if (message.type === "STATUS") console.log("[CPU probe status]", message.message);
  }
});
context.self = context;
const workerSource = fs.readFileSync(path.join(WEB_DIR, "wasm_engine_worker.js"), "utf8");
console.log("[CPU probe identity] Worker SHA256", createHash("sha256").update(workerSource).digest("hex"));
vm.runInContext(fs.readFileSync(path.join(WEB_DIR, "input_bridge.js"), "utf8"), context);
vm.runInContext(fs.readFileSync(path.join(WEB_DIR, "gles_bridge.js"), "utf8"), context);
vm.runInContext(fs.readFileSync(path.join(WEB_DIR, "math_bridge.js"), "utf8"), context);
vm.runInContext(fs.readFileSync(path.join(WEB_DIR, "client_index_bridge.js"), "utf8"), context);
vm.runInContext(workerSource, context, { filename: "wasm_engine_worker.js" });
// A no-GPU probe cannot satisfy real framebuffer/capability queries. Preserve
// only the worker's legacy benign query model to traverse CPU initialization;
// every rendering conclusion still requires the independent browser probe.
vm.runInContext(`{
  const install = self.installGlesBridge;
  self.installGlesBridge = options => {
    const names = ['glCheckFramebufferStatus', 'glGetString', 'glGetIntegerv', 'glGetShaderiv', 'glGetProgramiv'];
    const modeled = new Map(names.map(name => [name, trampMap.get(shims.get(name)).handler]));
    const bridge = install(options);
    for (const [name, handler] of modeled) replaceShim(name, handler);
    return bridge;
  };
}`, context);
console.log("[CPU probe model] No GPU; modeled GL success/capability queries only, not rendering validation");
const deadline = setTimeout(() => finish("timeout", 1), timeoutMs);
timers.add(deadline);
await context.onmessage({ data: { type: "INIT" } });
