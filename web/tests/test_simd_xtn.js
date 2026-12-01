/** XTN/XTN2: 24-case differential, canonical scene_fp lowering vs native Unicorn.
 *
 * No emulator-side XTN hack.  The Wasm under test is produced at test time from
 * translate_cfg.build_module with the real scene_scalar + scene_fp lowerers;
 * the oracle is Unicorn executing the identical AArch64 instruction forms.
 * Inputs include saturated-looking bytes (0x00/0x7f/0x80/0xff) so plain XTN
 * truncation, not just sign handling, is exercised at every width.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import MUnicorn from '@alexaltea/unicorn-js/aarch64';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRANSLATOR = path.resolve(WEB_DIR, '..', 'wasm_translator');
const CASES = [];
for (let size = 0; size <= 2; size++) for (const Q of [0, 1]) CASES.push({ size, Q });
const addrOf = (index) => 0x1000 + index * 0x40;
const xtnWord = (size, Q) => (0x0e212820 | (size << 22) | (Q << 30)) >>> 0;

// Build one module with all six canonical lowered forms; trap if any form is
// still unsupported instead of silently passing an unverified case.
const PY = `
import struct, sys
sys.path.insert(0, ${JSON.stringify(TRANSLATOR)})
import translate as T, translate_cfg as C, scene_scalar, scene_fp
T.SCENE_ABI = True
T.SCENE_LOWERERS = [scene_scalar.lower, scene_fp.lower]
cases = [(s, q) for s in range(3) for q in (0, 1)]
ranges, data = [], bytearray()
for index, (size, Q) in enumerate(cases):
    start = ${addrOf(0)} + index * 0x40
    words = (0x3dc00001, 0x3dc00040,
             (0x0e212820 | (size << 22) | (Q << 30)) & 0xffffffff,
             0x3d800020, 0xd65f03c0)
    # ldr q1,[x0]; ldr q0,[x2] (old low half for XTN2); xtn[2] v0,v1;
    # str q0,[x1]; ret
    if len(data) < start + 20: data.extend(b'\\0' * (start + 20 - len(data)))
    data[start:start + 20] = struct.pack('<5I', *words)
    ranges.append((start, 5))
module = C.build_module(ranges, bytes(data), scene_abi=False, internal_calls=False,
                        trap_unsupported=True)
open(sys.argv[1], 'wb').write(module)
`;
const modulePath = path.join(os.tmpdir(), `scene_xtn_${process.pid}.wasm`);
try {
  execFileSync('python3', ['-c', PY, modulePath], { cwd: WEB_DIR, maxBuffer: 8 << 20 });
} catch (error) {
  console.error(String(error.stderr || error.message));
  throw new Error('canonical scene_fp XTN lowering is unavailable', { cause: error });
}
let instance;
try {
  instance = await WebAssembly.instantiate(new WebAssembly.Module(fs.readFileSync(modulePath)), {
    env: { host_call: () => 0n },
  });
} finally {
  fs.rmSync(modulePath, { force: true });
}

const SRC = 0x10000, DST = 0x20000, PREV = 0x30000, CODE = 0x10213000;
const sat = [0x00, 0x7f, 0x80, 0xff];
const patternBytes = (pattern) =>
  Array.from({ length: 16 }, (_, i) => sat[(i + pattern) % 4] ^ (pattern === 3 && i % 4 === 1 ? 0x7f : 0));
const previousBytes = (Q) => Q
  ? [0xff, 0x00, 0x7f, 0x80, 0x01, 0xfe, 0x7f, 0x00, 0xaa, 0x55, 0xff, 0x80, 0x7f, 0x00, 0x80, 0xff]
  : new Array(16).fill(0);

const uc = await MUnicorn();
for (const [index, { size, Q }] of CASES.entries()) {
    const name = `f_${addrOf(index).toString(16)}`;
    const fn = instance.exports[name];
    assert.equal(typeof fn, 'function', `canonical lowerer missing ${name}`);
    assert.equal(fn.length, 8, `${name} must take X0..X7`);

    const code = new Uint8Array(20);
    code.set([0x01, 0x00, 0xc0, 0x3d], 0);       // ldr q1, [x0]
    code.set([0x40, 0x00, 0xc0, 0x3d], 4);       // ldr q0, [x2] (prior low half)
    new DataView(code.buffer).setUint32(8, xtnWord(size, Q), true);
    code.set([0x20, 0x00, 0x80, 0x3d], 12);      // str q0, [x1]
    code.set([0xc0, 0x03, 0x5f, 0xd6], 16);      // ret
    const previous = previousBytes(Q);

    for (let pattern = 0; pattern < 4; pattern++) {
      const input = patternBytes(pattern);
      const label = `XTN size=${size} Q=${Q} pattern=${pattern}`;
      const wasmMem = new Uint8Array(instance.exports.memory.buffer);
      wasmMem.set(input, SRC);
      wasmMem.set(previous, PREV);
      fn(BigInt(SRC), BigInt(DST), BigInt(PREV), 0n, 0n, 0n, 0n, 0n);
      const lowered = Array.from(wasmMem.subarray(DST, DST + 16));

      // Fresh oracle per case: this Unicorn build retains stale SIMD state
      // across emu_start calls, which would invalidate XTN2 comparisons.
      const engine = new uc.Unicorn(uc.ARCH_ARM64, uc.MODE_ARM);
      try {
        for (const address of [CODE, SRC, DST, PREV]) engine.mem_map(address, 0x1000, uc.PROT_ALL);
        engine.mem_write(CODE, code);
        engine.mem_write(SRC, input);
        engine.mem_write(PREV, previous);
        engine.reg_write_i64(uc.ARM64_REG_X0, SRC);
        engine.reg_write_i64(uc.ARM64_REG_X1, DST);
        engine.reg_write_i64(uc.ARM64_REG_X2, PREV);
        engine.reg_write_i64(uc.ARM64_REG_LR, BigInt(CODE + 16));
        engine.emu_start(CODE, 0, 0, 5);
        const native = Array.from(engine.mem_read(DST, 16));
        assert.deepEqual(lowered, native, `${label}: scene_fp vs native AArch64`);
      } finally { engine.close(); }
      if (Q) assert.deepEqual(lowered.slice(0, 8), previous.slice(0, 8), `${label}: XTN2 preserves low half`);
      else assert.ok(lowered.slice(8).every((v) => v === 0), `${label}: XTN clears high half`);
    }
  }
console.log('[XTN] 24 canonical scene_fp/native differential cases agree, including saturated truncation inputs');
