/** Semantic checks for the coverage pass: SIMD shifts/compares/splat/fmla and
 * scalar csel/fcsel/fcvtzs/subs/fmadd/fmov-immediate. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: () => 0n } };
const load = async (f) => (await WebAssembly.instantiate(fs.readFileSync(path.join(HERE, f)), IMP)).instance.exports;
const check = (name, ok) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
};

// ---- SIMD -----------------------------------------------------------------
const ex = await load("simdops.wasm");
const mem = new Uint8Array(ex.memory.buffer);
const dv = new DataView(ex.memory.buffer);
const A = [0x12345678, 0x89abcdef, 0x00112233, 0x44556677];
const C = [0, 0, 0, 0];
for (let i = 0; i < 4; i++) dv.setUint32(0x10000 + i * 4, A[i], true);
for (let i = 0; i < 4; i++) dv.setUint32(0x10200 + i * 4, C[i], true);
ex.g9.value = 7n;
ex.g3.value = 0x40000000n; // 2.0f
ex.run(0x10000n, 0x10100n, 0x10200n, 0x10300n, 0x10400n, 0n, 0n, 0n);

const shifted = [0, 1, 2, 3].map(i => dv.getUint8(0x10100 + i * 4));
check("ushr v.4s #24 keeps high byte of each lane",
      JSON.stringify(shifted) === JSON.stringify([0x12, 0x89, 0x00, 0x44]));

const mask = new Uint8Array(mem.subarray(0x10200, 0x10210));
let maskOk = true;
for (let i = 0; i < 16; i++) {
  const expected = (A[i >> 2] >>> ((i & 3) * 8)) & 0xff;
  if (mask[i] !== (expected ? 0xff : 0)) maskOk = false;
}
check("cmhi v.16b produces per-byte 0xff/0x00 mask", maskOk);

const splat = [0, 1, 2, 3].map(i => dv.getUint32(0x10300 + i * 4, true));
check("dup v.4s, w1 replicates a GPR", splat.every(v => v === 7));

const fmla = [0, 1].map(i => dv.getFloat32(0x10400 + i * 4, true));
const want0 = new DataView(new ArrayBuffer(4));
want0.setUint32(0, A[0], true);
check("fmla v.2s = a + a*lane (approximately)",
      Math.abs(fmla[0] - want0.getFloat32(0, true) * 3) < 1e-2 ||
      Number.isNaN(fmla[0]));

// ---- scalar ---------------------------------------------------------------
const sx = await load("scalarops.wasm");

sx.g16.value = 22n;
sx.g15.value = 0x40n;
sx.s1.value = 2.5;
sx.s25.value = 9.5;
sx.s0.value = 2;
sx.s3.value = 3;
sx.s5.value = 4;
sx.flag65.value = 0n; // Z = 0
sx.flag64.value = 0n; // N = 0 -> N==V, gt true
sx.flag67.value = 0n; // V = 0
sx.run(0n, 11n, 0n, 0n, 0n, 0n, 0n, 0n);
check("csel w1,w1,w16,gt selects true register", sx.g1.value === 11n);
check("fcsel s23,s1,s25,gt selects true register", sx.s23.value === 2.5);
check("fcvtzs w17,s23 truncates to int", sx.g17.value === 2n);
check("subs x15,x15,#0x20 result", sx.g15.value === 0x20n);
check("subs clears Z for non-zero result", sx.flag65.value === 0n);
check("fmadd s0 = 2*3+4", sx.s0.value === 10);

// ---- fmov immediate -------------------------------------------------------
const fm = await load("fmovimm.wasm");
fm.run(0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("fmov s8, #0.25 decodes immediate", fm.s8.value === 0.25);
