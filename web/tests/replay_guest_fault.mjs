/** Replay a caller-supplied local fault capture in a fresh Unicorn instance.
 * Dumps stay ignored in oracle_dumps; this script contains no game payloads.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import MUnicorn from "@alexaltea/unicorn-js/aarch64";

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const input = process.env.PB_REPLAY_DUMP || process.argv[2];
if (!input) throw new Error("Supply PB_REPLAY_DUMP or a local capture path");
const state = JSON.parse(fs.readFileSync(path.resolve(input), "utf8"));
const source = fs.readFileSync(path.join(WEB_DIR, "wasm_engine_worker.js"), "utf8");
const start = Number(process.env.PB_REPLAY_START || BigInt(state.context.gp[32]));
const end = Number(process.env.PB_REPLAY_END || 0x101dacb0);
for (const mode of ["brk", "native"]) {
  const uc = await MUnicorn();
  const engine = new uc.Unicorn(uc.ARCH_ARM64, uc.MODE_ARM);
  const sandbox = { self: {}, importScripts() {}, TextDecoder, TextEncoder, console,
    actualUc: uc, actualEngine: engine };
  const context = vm.createContext(sandbox);
  const run = code => vm.runInContext(code, context);
  run(source);
  run("uc=actualUc; engine=actualEngine;");
  try {
    for (const region of state.memories) {
      engine.mem_map(region.address, region.size, uc.PROT_ALL);
      engine.mem_write(region.address, region.data ? Buffer.from(region.data, "base64") : region.bytes);
    }
    const registers = run("getGuestRegList()");
    for (let index = 0; index < registers.length; index++) engine.reg_write_i64(registers[index], BigInt(state.context.gp[index]));
    engine.reg_write_i64(uc.ARM64_REG_FPCR, BigInt(state.context.fpcr));
    engine.reg_write_i64(uc.ARM64_REG_FPSR, BigInt(state.context.fpsr));
    const handle = uc.getValue(engine.handle_ptr, "*");
    for (let index = 0; index < 32; index++) {
      sandbox.pair = state.context.simd[index].map(BigInt);
      run(`writeReg128(${handle}, uc.ARM64_REG_Q${index}, pair);`);
    }
    sandbox.entries = state.simdEntries;
    run("for (const [address, metadata] of entries) simdOpMap.set(address, metadata);");
    if (process.env.PB_REPLAY_REWIND_SIMD === "1" && state.fault.lastSoundSimd && start <= 0x101dac78) {
      sandbox.vn = state.fault.lastSoundSimd.vn.map(BigInt);
      sandbox.vm = state.fault.lastSoundSimd.vm.map(BigInt);
      run(`writeReg128(${handle}, uc.ARM64_REG_Q1, vn); writeReg128(${handle}, uc.ARM64_REG_Q0, vm);`);
    }
    if (mode === "native") {
      engine.mem_write(0x101dac78, [0x20, 0x18, 0x00, 0x0e]);
      run("simdOpMap.delete(0x101dac78);");
    }
    run(`engine.hook_add(uc.HOOK_INTR, () => {
      const pc = Number(engine.reg_read_i64(uc.ARM64_REG_PC));
      const op = simdOpMap.get(pc);
      if (!op) throw new Error('Unmodeled interrupt at 0x' + pc.toString(16));
      const handle = uc.getValue(engine.handle_ptr, '*');
      const vn = readReg128(handle, uc['ARM64_REG_Q' + op.Rn]);
      let vd;
      if (op.type === 'permute') vd = emulate_permute(op.opcode,op.Q,op.size,vn,readReg128(handle,uc['ARM64_REG_Q'+op.Rm]));
      else if(op.type==='addv') vd=emulate_addv(op.Q,op.size,vn);
      else if(op.type==='cnt') vd=emulate_cnt(op.Q,vn);
      else if(op.type==='rev') vd=emulate_rev(op.revType,op.Q,op.size,vn);
      else if(op.type==='xtn') vd=emulate_xtn(op.Q,op.size,vn,op.Q?readReg128(handle,uc['ARM64_REG_Q'+op.Rd]):[0n,0n]);
      else throw new Error('Unmodeled SIMD '+op.type);
      writeReg128(handle,uc['ARM64_REG_Q'+op.Rd],vd);
      engine.reg_write_i64(uc.ARM64_REG_PC,BigInt(pc+4));
    });`);
    const trace = [];
    engine.hook_add(uc.HOOK_CODE, (handle, address) => trace.push("0x" + Number(address).toString(16)));
    engine.emu_start(start, end, 0, 1000);
    console.log("[fault replay]", mode, "completed", { pc: engine.reg_read_i64(uc.ARM64_REG_PC).toString(16), trace });
  } catch (error) {
    console.error("[fault replay]", mode, "failed", String(error), "PC", engine.reg_read_i64(uc.ARM64_REG_PC).toString(16));
    process.exitCode = 1;
  } finally {
    try { engine.close(); } catch (error) { console.warn("[fault replay cleanup]", String(error)); }
  }
}
