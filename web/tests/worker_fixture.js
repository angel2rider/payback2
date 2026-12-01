/** Sparse mock for testing the actual classic worker without allocating WASM. */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

export const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export function createWorkerFixture() {
  const pages = new Map();
  const regions = [];
  const regs = new Map();
  const mapCalls = [];
  const constructorCalls = [];
  const hooks = [];
  const messages = [];
  const uc = new Proxy({ PROT_ALL: 7, HOOK_INTR: 1, HOOK_CODE: 2, HOOK_MEM_INVALID: 1008 }, {
    get(target, key) { return key in target ? target[key] : String(key); }
  });
  function checkMapped(address, size) {
    if (!Number.isSafeInteger(address) || address < 0 || !Number.isSafeInteger(size) || size < 0 ||
        !regions.some(([start, length]) => address >= start && address + size <= start + length)) {
      throw new Error(`Unmapped mock range 0x${address.toString(16)} + ${size}`);
    }
  }
  const engine = {
    failMapping: false,
    mem_map(address, size) {
      if (this.failMapping) throw new Error("Injected map failure");
      mapCalls.push([address, size]);
      regions.push([address, size]);
    },
    mem_write(address, data) {
      checkMapped(address, data.length);
      for (let offset = 0; offset < data.length;) {
        const cursor = address + offset;
        const pageAddress = Math.floor(cursor / 4096) * 4096;
        let page = pages.get(pageAddress);
        if (!page) { page = new Uint8Array(4096); pages.set(pageAddress, page); }
        const amount = Math.min(data.length - offset, 4096 - (cursor - pageAddress));
        page.set(data.slice(offset, offset + amount), cursor - pageAddress);
        offset += amount;
      }
    },
    mem_read(address, size) {
      checkMapped(address, size);
      const output = new Uint8Array(size);
      for (let i = 0; i < size; i++) {
        const cursor = address + i;
        const pageAddress = Math.floor(cursor / 4096) * 4096;
        output[i] = pages.get(pageAddress)?.[cursor - pageAddress] || 0;
      }
      return output;
    },
    reg_write_i64(register, value) { regs.set(register, BigInt(value)); },
    reg_read_i64(register) { return regs.get(register) || 0n; },
    reg_read_i32(register) { return Number(BigInt.asIntN(32, regs.get(register) || 0n)); },
    hook_add(...args) { hooks.push(args); },
    emu_start(address, stop) { constructorCalls.push(address); regs.set(uc.ARM64_REG_PC, BigInt(stop)); },
    emu_stop() {}, close() {}
  };
  const sandbox = { console: { log() {}, warn() {}, error() {} }, TextEncoder, TextDecoder,
    importScripts() {}, postMessage(message) { messages.push(message); },
    mockUc: uc, mockEngine: engine };
  sandbox.self = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(WEB_DIR, "input_bridge.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(WEB_DIR, "gles_bridge.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(WEB_DIR, "math_bridge.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(WEB_DIR, "client_index_bridge.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(WEB_DIR, "wasm_engine_worker.js"), "utf8"), context);
  const run = source => vm.runInContext(source, context);
  run("uc = mockUc; engine = mockEngine;");
  return { context, engine, uc, regs, pages, regions, mapCalls, constructorCalls, hooks, messages, run };
}
