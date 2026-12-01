/** Diagnose/split one captured straight-line native block; no embedded payload. */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import MUnicorn from "@alexaltea/unicorn-js/aarch64";
const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const input = process.argv[2];
if (!input) throw new Error("Supply a local ignored guest fault snapshot");
const snapshot = JSON.parse(fs.readFileSync(path.resolve(input), "utf8"));
const worker = fs.readFileSync(path.join(WEB_DIR, "wasm_engine_worker.js"), "utf8");
const file = fs.readFileSync(path.join(WEB_DIR, "engine", "libpayback2.so"));
function original(address, size) {
  const phoff = Number(file.readBigUInt64LE(0x20));
  for (let i = 0; i < file.readUInt16LE(0x38); i++) {
    const p = phoff + i * file.readUInt16LE(0x36);
    if (file.readUInt32LE(p) !== 1) continue;
    const va = Number(file.readBigUInt64LE(p + 0x10));
    if (address >= va && address + size <= va + Number(file.readBigUInt64LE(p + 0x20))) {
      const off = Number(file.readBigUInt64LE(p + 8)) + address - va;
      return file.subarray(off, off + size);
    }
  }
  throw new Error("Original instruction range is not file-backed");
}
function word(bytes) { return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true); }
function encode(value) { const bytes = new Uint8Array(4); new DataView(bytes.buffer).setUint32(0, value >>> 0, true); return bytes; }
function branch(from, to) {
  const displacement = to - from;
  assert.ok(displacement % 4 === 0);
  assert.ok(displacement >= -0x8000000 && displacement < 0x8000000);
  return encode(0x14000000 | ((displacement / 4) & 0x3ffffff));
}
const resume = Number(BigInt(snapshot.context.gp[32]));
const afterCopy = process.env.PB_BLOCK_PHASE === "after-copy";
const start = afterCopy ? 0x101daddc : resume;
const end = afterCopy ? 0x101db010 : 0x101dadd8;
assert.ok(resume >= 0x101dac7c && resume < 0x101dadd8, "Snapshot must resume within the observed first native block");
const splits = afterCopy
  ? [0x1dae1c, 0x1dae58, 0x1daea0, 0x1daee0, 0x1daf50, 0x1daf78, 0x1dafbc, 0x1daff0]
  : [0x1dacb0, 0x1dace0, 0x1dad18, 0x1dad34, 0x1dad4c, 0x1dad70, 0x1dad94, 0x1dadb8];
const originalBytes = original(resume - 0x10000000, end - resume);
let reference;
let referenceStack;
for (const mode of ["single-step", "native-block", "split-block", "one-instruction-thunks"]) {
  const uc = await MUnicorn(), engine = new uc.Unicorn(uc.ARCH_ARM64, uc.MODE_ARM);
  const sandbox = { self: {}, importScripts() {}, TextEncoder, TextDecoder, console, actualUc: uc, actualEngine: engine };
  const context = vm.createContext(sandbox), run = source => vm.runInContext(source, context);
  run(worker); run("uc=actualUc; engine=actualEngine;");
  try {
    for (const region of snapshot.memories) {
      engine.mem_map(region.address, region.size, uc.PROT_ALL);
      engine.mem_write(region.address, region.data ? Buffer.from(region.data, "base64") : region.bytes);
    }
    engine.mem_write(resume, originalBytes);
    const registers = run("getGuestRegList()");
    for (let i = 0; i < registers.length; i++) engine.reg_write_i64(registers[i], BigInt(snapshot.context.gp[i]));
    engine.reg_write_i64(uc.ARM64_REG_FPCR, BigInt(snapshot.context.fpcr));
    engine.reg_write_i64(uc.ARM64_REG_FPSR, BigInt(snapshot.context.fpsr));
    const handle = uc.getValue(engine.handle_ptr, "*");
    for (let i = 0; i < 32; i++) {
      sandbox.pair = snapshot.context.simd[i].map(BigInt);
      run(`writeReg128(${handle},uc.ARM64_REG_Q${i},pair)`);
    }
    if (afterCopy) {
      // Reconstruct the next state by executing ORIGINAL prior instructions
      // and the native memcpy helper, never by seeding fabricated message data.
      for (let pc = resume; pc < 0x101dadd8; pc += 4) {
        engine.emu_start(pc, pc + 4, 0, 1);
        assert.equal(engine.reg_read_i64(uc.ARM64_REG_PC), BigInt(pc + 4));
      }
      engine.mem_map(0x71000000, 0x1000, uc.PROT_ALL);
      engine.mem_write(0x71000070, run("NATIVE_MEMCPY_ARM64"));
      engine.reg_write_i64(uc.ARM64_REG_LR, BigInt(start));
      engine.emu_start(0x71000070, start, 0, 100000);
      assert.equal(engine.reg_read_i64(uc.ARM64_REG_PC), BigInt(start));
      assert.equal(engine.reg_read_i64(uc.ARM64_REG_X0), 0x705f82e4n);
      assert.equal(engine.reg_read_i64(uc.ARM64_REG_X1), 0x1245cbb8n);
      assert.equal(engine.reg_read_i64(uc.ARM64_REG_X2), 0n);
      assert.equal(engine.reg_read_i64(uc.ARM64_REG_X3), 0x705f9be4n);
    }
    if (mode === "split-block" || mode === "one-instruction-thunks") {
      engine.mem_map(0x12700000, 0x1000, uc.PROT_ALL);
      let thunk = 0x12700000;
      const sites = mode === "split-block" ? splits : Array.from({ length: (end - start) / 4 }, (_, i) => start - 0x10000000 + i * 4);
      for (const raw of sites) {
        const address = 0x10000000 + raw, instruction = original(raw, 4);
        const decoded = word(instruction);
        if (mode === "split-block") assert.ok((decoded & 0x3b000000) === 0x39000000, "Only PC-independent scalar unsigned-offset loads/stores may move");
        else assert.ok((decoded & 0x1f000000) !== 0x10000000 &&
          (decoded & 0x7c000000) !== 0x14000000 && (decoded & 0x3b000000) !== 0x18000000,
          "No PC-relative/address/literal/branch instruction may move");
        engine.mem_write(thunk, instruction);
        engine.mem_write(thunk + 4, branch(thunk + 4, address + 4));
        engine.mem_write(address, branch(address, thunk));
        thunk += 8;
      }
    }
    if (mode === "single-step") {
      for (let pc = start; pc < end; pc += 4) {
        engine.emu_start(pc, pc + 4, 0, 1);
        assert.equal(engine.reg_read_i64(uc.ARM64_REG_PC), BigInt(pc + 4), "Reference instruction must actually execute");
      }
    } else engine.emu_start(start, end, 0, 1000);
    const result = {
      gp: Array.from(registers, reg => "0x" + BigInt.asUintN(64, engine.reg_read_i64(reg)).toString(16)),
      simd: Array.from({ length: 32 }, (_, i) => Array.from(run(`readReg128(${handle},uc.ARM64_REG_Q${i})`), value => "0x" + BigInt.asUintN(64,value).toString(16))),
      stackHash: createHash("sha256").update(engine.mem_read(0x705f0000, 0x10000)).digest("hex"),
      dataHash: createHash("sha256").update(engine.mem_read(0x1245b000, 0x20000)).digest("hex"),
      fpcr: engine.reg_read_i64(uc.ARM64_REG_FPCR).toString(16),
      fpsr: engine.reg_read_i64(uc.ARM64_REG_FPSR).toString(16)
    };
    const stack = engine.mem_read(0x705f0000, 0x10000);
    if (mode === "single-step") { reference = result; referenceStack = stack; }
    if (mode === "split-block" || mode === "one-instruction-thunks") {
      const gpDiffs = result.gp.flatMap((value, i) => value === reference.gp[i] ? [] : [{ i, expected: reference.gp[i], actual: value }]);
      const vectorDiffs = result.simd.flatMap((value, i) => JSON.stringify(value) === JSON.stringify(reference.simd[i]) ? [] : [{ i, expected: reference.simd[i], actual: value }]);
      const byteDiffs = Array.from(stack).flatMap((value, i) => value === referenceStack[i] ? [] : [{ address: "0x" + (0x705f0000 + i).toString(16), expected: referenceStack[i], actual: value }]);
      console.log("[translation differences]", mode, { gpDiffs, vectorDiffs, stackByteCount: byteDiffs.length, firstStackBytes: byteDiffs.slice(0, 16) });
      assert.deepEqual(result, reference, "Split block must preserve all captured registers and data bytes");
    }
    console.log("[translation block]", mode, "PASS", { stackHash: result.stackHash, dataHash: result.dataHash });
  } catch (error) {
    console.log("[translation block]", mode, "FAIL", String(error), "PC=0x" + engine.reg_read_i64(uc.ARM64_REG_PC).toString(16));
    if (mode !== "native-block") process.exitCode = 1;
  } finally {
    try { engine.close(); } catch (error) { console.warn("[translation cleanup]", String(error)); }
  }
}
