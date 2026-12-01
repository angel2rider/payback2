/** Narrow real-Unicorn comparison: native UZP1 vs worker BRK emulation. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import MUnicorn from "@alexaltea/unicorn-js/aarch64";

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(WEB_DIR, "wasm_engine_worker.js"), "utf8");
const file = fs.readFileSync(path.join(WEB_DIR, "engine", "libpayback2.so"));
function vaBytes(address, length) {
  const phoff = Number(file.readBigUInt64LE(0x20));
  for (let index = 0; index < file.readUInt16LE(0x38); index++) {
    const off = phoff + index * file.readUInt16LE(0x36);
    if (file.readUInt32LE(off) !== 1) continue;
    const va = Number(file.readBigUInt64LE(off + 0x10));
    const size = Number(file.readBigUInt64LE(off + 0x20));
    if (address >= va && address + length <= va + size) {
      const pos = Number(file.readBigUInt64LE(off + 8)) + address - va;
      return file.subarray(pos, pos + length);
    }
  }
  throw new Error("Instruction range is not file-backed");
}
const start = 0x101dac78, end = 0x101dacb0;
const instructions = vaBytes(0x1dac78, end - start);
for (const mode of ["native", "brk"]) {
  for (const pattern of [0, 0xff, 0x80, 0x17]) {
    const uc = await MUnicorn();
    const engine = new uc.Unicorn(uc.ARCH_ARM64, uc.MODE_ARM);
    const ctx = vm.createContext({ self: {}, importScripts() {}, TextDecoder, TextEncoder,
      console, actualUc: uc, actualEngine: engine });
    vm.runInContext(source, ctx);
    const run = text => vm.runInContext(text, ctx);
    run("uc = actualUc; engine = actualEngine;");
    try {
      engine.mem_map(0x101da000, 0x2000, uc.PROT_ALL);
      engine.mem_map(0x1245b000, 0x20000, uc.PROT_ALL);
      engine.mem_map(0x705f0000, 0x10000, uc.PROT_ALL);
      engine.mem_write(start, instructions);
      const registers = { SP: 0x705f7fb0, X9: 0xad, X10: 0x1245b22c,
        X11: 0x1245b284, X20: 0x1245b0b0, X22: 0x705f7fc0, X26: 0x705f8134 };
      for (const [name, value] of Object.entries(registers)) engine.reg_write_i64(uc[`ARM64_REG_${name}`], BigInt(value));
      const bytes = Uint8Array.from({ length: 16 }, (_, index) => (pattern + index) & 255);
      const view = new DataView(bytes.buffer);
      for (let index = 0; index < 4; index++) {
        ctx.low = view.getBigUint64(0, true) + BigInt(index);
        ctx.high = view.getBigUint64(8, true);
        run(`writeReg128(uc.getValue(engine.handle_ptr, '*'), uc.ARM64_REG_Q${index}, [low, high]);`);
      }
      if (mode === "brk") {
        engine.mem_write(start, [0x00, 0x00, 0x20, 0xd4]);
        run(`engine.hook_add(uc.HOOK_INTR, () => {
          const handle = uc.getValue(engine.handle_ptr, '*');
          const vn = readReg128(handle, uc.ARM64_REG_Q1);
          const vm = readReg128(handle, uc.ARM64_REG_Q0);
          writeReg128(handle, uc.ARM64_REG_Q0, emulate_permute(1, 0, 0, vn, vm));
          engine.reg_write_i64(uc.ARM64_REG_PC, ${start + 4}n);
        });`);
      }
      engine.emu_start(start, end, 0, 100);
      assert.equal(engine.mem_read(0x705f7fb0 + 0x227, 1)[0], 0xad);
      console.log(`[SIMD resume] ${mode}, pattern 0x${pattern.toString(16)}: executed following sound stores/loads`);
    } finally {
      try { engine.close(); } catch (error) { console.warn("[SIMD cleanup]", String(error)); }
    }
  }
}
