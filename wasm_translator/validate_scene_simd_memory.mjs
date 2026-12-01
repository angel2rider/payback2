/** Differential validation of scene_simd_memory.py against native AArch64.
 *
 * Real structure load/store PCs from the shipped ELF are relocated into an
 * isolated Wasm module built with the canonical lowerer chain; Unicorn executes
 * the identical instruction bytes with the same registers/memory and is the
 * independent oracle.  Vector state is compared through get/set_fp_bits, so no
 * JS access to v128 globals is needed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'package.json'));
const MUnicorn = require('@alexaltea/unicorn-js/aarch64').default ?? require('@alexaltea/unicorn-js/aarch64');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PCS = [
  0xf0b18,  // ld1 {v0.2d, v1.2d, v2.2d}, [x8]
  0xf0b3c,  // st1 {v0.2d, v1.2d, v2.2d}, [x8]
  0x285528, // ld2 {v24.4s, v25.4s}, [x8], #32
  0xff158,  // ld4 {v0.4s..v3.4s}, [x14], #64
  0xf0448,  // st3 {v22.16b, v23.16b, v24.16b}, [x13], #48
  0xfefcc,  // st4 {v4.4s..v7.4s}, [x16], #64
  0x14f4cc, // ld1r {v0.2s}, [x8]
  0x2deab4, // ld4 {v0.b..v3.b}[0], [x16], x8   (register post-index)
  0x2ee484, // st2 {v0.8b, v1.8b}, [x8]
  0x1a2710, // ld3 {v0.4s, v1.4s, v2.4s}, [x13], #48
  0x2def10, // ld4 lane [0], [x16], #4
  0x2dfc14, // st3 lane [0], [x9]
];
const PY = `
import json, sys
sys.path.insert(0, ${JSON.stringify(HERE)})
import translate as T, translate_cfg as C, scene_scalar, scene_fp
import scene_simd_memory as SM
from capstone import Cs, CS_ARCH_ARM64, CS_MODE_LITTLE_ENDIAN
so = ${JSON.stringify(path.resolve(HERE, '..', 'web', 'engine', 'libpayback2.so'))}
segs = T.load_segments(so)
md = Cs(CS_ARCH_ARM64, CS_MODE_LITTLE_ENDIAN); md.detail = True
pcs = json.loads(sys.argv[2])
T.SCENE_ABI = True; T.TLS_GLOBAL = C.G_TLS_BASE
T.SCENE_LOWERERS = [SM.lower, scene_scalar.lower, scene_fp.lower]
start, data, meta = 0x1000, bytearray(0x1000 + 4 * len(pcs)), []
for index, pc in enumerate(pcs):
    raw = T.bytes_at(segs, pc, 4)
    addr = start + index * 4
    data[addr:addr + 4] = raw
    ins = next(md.disasm(raw, pc))
    regs, letter, count, lane, base, disp, post = SM._parse(ins)
    meta.append(dict(pc=pc, addr=addr, raw=list(raw), mnemonic=ins.mnemonic,
                     op_str=ins.op_str, regs=regs, letter=letter, count=count,
                     lane=lane, base=base, disp=disp, post=post,
                     store=ins.mnemonic.startswith('st')))
module = C.build_module([(m['addr'], 1) for m in meta], bytes(data),
                        scene_abi=True, internal_calls=True, trap_unsupported=True)
open(sys.argv[1], 'wb').write(module)
print(json.dumps(meta))
`;
const modulePath = path.join(os.tmpdir(), `scene_simd_memory_${process.pid}.wasm`);
const stdout = execFileSync('python3', ['-c', PY, modulePath, JSON.stringify(PCS)],
  { cwd: HERE, maxBuffer: 16 << 20, encoding: 'utf8' });
const meta = JSON.parse(stdout.split('\n').filter((l) => l.startsWith('[')).at(-1));
let instance;
try {
  instance = await WebAssembly.instantiate(new WebAssembly.Module(fs.readFileSync(modulePath)), {
    env: { memory: new WebAssembly.Memory({ initial: 6144, maximum: 6144 }), yield: () => {}, host_call: () => 0n },
  });
} finally { fs.rmSync(modulePath, { force: true }); }

const mem = instance.exports.memory;
const uc = await MUnicorn();
const scratch = uc._malloc(16);
const width = { b: 1, h: 2, s: 4, d: 8 };
const baseAddr = 0x01000000, codeAddr = 0x1000;
const handle = (engine) => uc.getValue(engine.handle_ptr, '*');
function writeQ(engine, i, low, high) {
  for (const [offset, value] of [[0, low], [8, high]]) {
    for (const half of [0, 4]) {
      const word = Number((value >> BigInt(half * 8)) & 0xffffffffn);
      uc.setValue(scratch + offset + half, word, 'i32');
    }
  }
  uc.ccall('uc_reg_write', 'number', ['pointer', 'number', 'pointer'],
    [handle(engine), uc[`ARM64_REG_Q${i}`], scratch]);
}
function readQ(engine, i) {
  uc.ccall('uc_reg_read', 'number', ['pointer', 'number', 'pointer'],
    [handle(engine), uc[`ARM64_REG_Q${i}`], scratch]);
  return [0, 1].map((half) => {
    const a = BigInt(uc.getValue(scratch + half * 8, 'i32'));
    const b = BigInt(uc.getValue(scratch + half * 8 + 4, 'i32'));
    return BigInt.asUintN(64, (b << 32n) | (a & 0xffffffffn));
  });
}
const fillBytes = (n) => Array.from({ length: n }, (_, i) => (i * 37 + 11) & 255);

for (const m of meta) {
  const fn = instance.exports[`f_${m.addr.toString(16)}`];
  assert.equal(typeof fn, 'function', `lowerer missing ${m.mnemonic} at 0x${m.pc.toString(16)}`);
  const size = width[m.letter];
  const total = m.regs.length * (m.lane === null ? m.count * size : size);
  const input = Buffer.from(fillBytes(Math.max(total, 64)));
  const preVectors = m.regs.map((r, k) => [
    BigInt(`0x${'12'.repeat(8)}`) + BigInt(k), BigInt(`0x${'ab'.repeat(8)}`) + BigInt(k),
  ]);

  // Wasm side.
  const wm = new Uint8Array(mem.buffer);
  wm.set(input, baseAddr);
  for (const [k, r] of m.regs.entries()) {
    instance.exports.set_fp_bits(r, preVectors[k][0], 64);
    instance.exports.set_fp_high_bits(r, preVectors[k][1]);
  }
  instance.exports[`g${m.base.replace(/^x/, '')}`].value = BigInt(baseAddr);
  if (m.post && !m.post.startsWith('#'))
    instance.exports[`g${m.post.replace(/^x/, '')}`].value = 4n;
  fn(0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
  const wasmMem = Array.from(wm.subarray(baseAddr, baseAddr + Math.max(total, 16)));
  const wasmVectors = m.regs.map((r) => [
    BigInt.asUintN(64, instance.exports.get_fp_bits(r)),
    BigInt.asUintN(64, instance.exports.get_fp_high_bits(r)),
  ]);
  const wasmBase = BigInt.asUintN(64, instance.exports[`g${m.base.replace(/^x/, '')}`].value);

  // Native oracle side.
  const engine = new uc.Unicorn(uc.ARCH_ARM64, uc.MODE_ARM);
  try {
    engine.mem_map(codeAddr, 0x1000, uc.PROT_ALL);
    engine.mem_map(baseAddr, 0x1000, uc.PROT_ALL);
    engine.mem_write(codeAddr, Uint8Array.from(m.raw));
    engine.mem_write(baseAddr, input);
    engine.reg_write_i64(uc[`ARM64_REG_${m.base.toUpperCase()}`], BigInt(baseAddr));
    if (m.post && !m.post.startsWith('#'))
      engine.reg_write_i64(uc[`ARM64_REG_${m.post.toUpperCase()}`], 4n);
    for (const [k, r] of m.regs.entries()) writeQ(engine, r, preVectors[k][0], preVectors[k][1]);
    engine.emu_start(codeAddr, codeAddr + 4, 0, 1);
    const nativeMem = Array.from(engine.mem_read(baseAddr, Math.max(total, 16)));
    const nativeVectors = m.regs.map((r) => readQ(engine, r));
    const nativeBase = BigInt.asUintN(64, engine.reg_read_i64(uc[`ARM64_REG_${m.base.toUpperCase()}`]));

    const label = `0x${m.pc.toString(16)} ${m.mnemonic} ${m.op_str}`;
    assert.deepEqual(wasmMem, nativeMem, `${label}: linear memory`);
    assert.deepEqual(wasmVectors, nativeVectors, `${label}: vector registers`);
    assert.equal(wasmBase, nativeBase, `${label}: post-index base`);
  } finally { engine.close(); }
  console.log(`PASS 0x${m.pc.toString(16)} ${m.mnemonic} (${m.op_str})`);
}
console.log(`[scene_simd_memory] ${meta.length} real-PC differential cases agree with native AArch64`);
