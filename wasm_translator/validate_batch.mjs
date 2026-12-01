/** Validate the batch-translated module (translate_batch.py -> batch.wasm).
 *
 * Five real libpayback2.so functions are included in one module:
 *   0xe4f5c (rev/store), 0xe65b8 (epilogue), 0x128588 (cmp/csel),
 *   0xe4e6c (cbz/branch) and 0x101800 (larger integer region).
 *
 * The semantic checks are the same ones used by validate.mjs, validate2.mjs,
 * validate3.mjs and validate4.mjs, but invoked through the batch module's
 * `dispatch(addr, a0..a7)` export (each function is also exported as f_<addr>).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: (addr, ...r) => r[0] + r[1] } };
const wasm = fs.readFileSync(path.join(HERE, "batch.wasm"));
const mod = await WebAssembly.compile(wasm);
const { instance } = await WebAssembly.instantiate(wasm, IMP);
const ex = instance.exports;
const mem = new Uint8Array(ex.memory.buffer);
const dv = new DataView(ex.memory.buffer);

const results = [];
function check(name, ok) {
  results.push([name, !!ok]);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
}

const g = i => ex["g" + i].value;
const setg = (i, v) => { ex["g" + i].value = BigInt(v); };
const regs = a => a.map(v => BigInt(v));
function call(addr, args = [0, 0, 0, 0, 0, 0, 0, 0]) {
  return ex.dispatch(BigInt(addr), ...regs(args));
}
const u32 = addr => dv.getUint32(addr, true);

// ---- structure / dispatch table --------------------------------------------
const addrs = [0xe4f5c, 0xe65b8, 0x128588, 0xe4e6c, 0x101800];
check("module instantiates with one export per function",
  addrs.every(a => typeof ex["f_" + a.toString(16)] === "function") &&
  typeof ex.dispatch === "function");
check("func_count == 5", Number(ex.func_count.value) === addrs.length);
const base = Number(ex.dispatch_table_base.value);
check("dispatch table lists guest addresses in order",
  addrs.every((a, i) => dv.getBigUint64(base + i * 8, true) === BigInt(a)));

// ---- 0xe4f5c: rev w8, store bytes (validate.mjs) ---------------------------
{
  const X0 = 0x10050000, X2 = 0x12000200;
  mem[X0 + 0x1d] = 0x12;
  const r = call(0xe4f5c, [X0, 0, X2, 0, 0, 0, 0, 0]);
  check("0xe4f5c: X0 == 1", Number(BigInt.asUintN(32, r)) === 1);
  check("0xe4f5c: [X2+0x18] == 0", u32(X2 + 0x18) === 0);
  check("0xe4f5c: [X2+0x1c] == 0x12000000", u32(X2 + 0x1c) === 0x12000000);
}

// ---- 0xe65b8: epilogue (validate2.mjs) ------------------------------------
{
  const SP = 0x14000000;
  const vals = [0x1111111111111111n, 0x2222222222222222n, 0x3333333333333333n,
    0x4444444444444444n, 0x5555555555555555n, 0x6666666666666666n];
  vals.forEach((v, i) => dv.setBigUint64(SP + i * 8, v, true));
  setg(31, SP);
  call(0xe65b8);
  check("0xe65b8: X0 == 0", g(0) === 0n);
  check("0xe65b8: X20 == [SP+0x20]", g(20) === vals[4]);
  check("0xe65b8: X19 == [SP+0x28]", g(19) === vals[5]);
  check("0xe65b8: X22 == [SP+0x10]", g(22) === vals[2]);
  check("0xe65b8: X21 == [SP+0x18]", g(21) === vals[3]);
  check("0xe65b8: X29 == [SP]", g(29) === vals[0]);
  check("0xe65b8: X30 == [SP+8]", g(30) === vals[1]);
  check("0xe65b8: SP advanced by 0x30", g(31) === BigInt(SP + 0x30));
}

// ---- 0x128588: cmp/csel (validate3.mjs) -----------------------------------
function csel(byte) {
  mem[0x13f9744] = byte;
  call(0x128588);
  return { x0: g(0), x8: g(8) };
}
{
  const zero = csel(0), nonzero = csel(7);
  check("0x128588: byte=0 -> X0=0", zero.x0 === 0n);
  check("0x128588: byte=0 -> X8=2", zero.x8 === 2n);
  check("0x128588: byte!=0 -> X0=2", nonzero.x0 === 2n);
  check("0x128588: byte!=0 -> X8=2", nonzero.x8 === 2n);
}

// ---- 0xe4e6c: cbz/branch (validate4.mjs) ----------------------------------
{
  const SP = 0x14000000, X19 = 0x16000000;
  function run(x19) {
    dv.setBigUint64(SP + 0x10, 0xaaaaaaaaaaaaaaaan, true);
    dv.setBigUint64(SP + 0x18, 0xbbbbbbbbbbbbbbbbn, true);
    dv.setBigUint64(X19, 0n, true);
    setg(20, 0x12345678);
    setg(19, x19);
    setg(31, SP);
    call(0xe4e6c);
    return {
      stored: u32(X19),
      x20: BigInt.asUintN(64, g(20)),
      x19: BigInt.asUintN(64, g(19)),
      sp: g(31),
    };
  }
  const skipped = run(0), executed = run(X19);
  check("0xe4e6c: cbz taken -> no store", skipped.stored === 0);
  check("0xe4e6c: cbz taken -> X20 from stack", skipped.x20 === 0xaaaaaaaaaaaaaaaan);
  check("0xe4e6c: cbz taken -> X19 from stack", skipped.x19 === 0xbbbbbbbbbbbbbbbbn);
  check("0xe4e6c: cbz not taken -> store happened", executed.stored === 0x12345678);
  check("0xe4e6c: cbz not taken -> X20 from stack", executed.x20 === 0xaaaaaaaaaaaaaaaan);
  check("0xe4e6c: SP advanced by 0x20", skipped.sp === BigInt(SP + 0x20));
}

// ---- 0x101800: larger integer region executes without trapping ------------
{
  const SP = 0x14000000;
  setg(29, SP);
  setg(31, SP);
  dv.setBigUint64(SP - 0x10, 0n, true);
  dv.setBigUint64(0x28, 0n, true);
  let threw = false;
  try { call(0x101800); } catch (e) { threw = true; }
  check("0x101800: 8-instruction region executes", !threw);
}

console.log(`\n${results.filter(r => r[1]).length}/${results.length} checks passed`);
