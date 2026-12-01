/** Retired diagnostic: the worker no longer defines splitNativeBlockAt,
 *  encodeNativeBranch or nextBlockThunk (speculative Unicorn block-splitting).
 *  Its invocation was removed from package.json test:unit.  Exact replacement:
 *  tests/test_native_compare_block.js, which compares native vs split-block
 *  execution of the FCOMP range with bounds-checked branch emission.  This
 *  file is kept for provenance only; its helpers no longer exist. */
import assert from "node:assert/strict";
import { createWorkerFixture } from "./worker_fixture.js";
const { run, engine } = createWorkerFixture();
run("setupMemory();");
function decodeBranch(bytes, pc) {
  const word = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  assert.equal((word & 0xfc000000) >>> 0, 0x14000000);
  const immediate = word & 0x03ffffff;
  return pc + (immediate & 0x02000000 ? immediate - 0x04000000 : immediate) * 4;
}
const source = 0x101dacb0;
const instruction = Uint8Array.from([0xe8, 0x43, 0x02, 0xb9]); // str w8,[sp,#0x240]
engine.mem_write(source, instruction);
const thunk = run(`splitNativeBlockAt(${source})`);
assert.equal(thunk, 0x14000000);
assert.equal(decodeBranch(engine.mem_read(source, 4), source), thunk);
assert.deepEqual(Array.from(engine.mem_read(thunk, 4)), Array.from(instruction));
assert.equal(decodeBranch(engine.mem_read(thunk + 4, 4), thunk + 4), source + 4);
assert.equal(run("nextBlockThunk"), thunk + 8);
assert.throws(() => run("encodeNativeBranch(0x10000000,0x71000000)"), /outside/);
assert.throws(() => run("encodeNativeBranch(0x10000001,0x10000010)"), /outside/);
for (const word of [0x90000000, 0x58000000, 0x14000000, 0x3d800000, 0x31000000, 0xad400000, 0xad800000]) {
  const bytes = new Uint8Array(4); new DataView(bytes.buffer).setUint32(0, word, true);
  engine.mem_write(source + 4, bytes);
  assert.throws(() => run(`splitNativeBlockAt(${source + 4})`), /Unsafe/);
}
const add = new Uint8Array(4); new DataView(add.buffer).setUint32(0, 0x11003d2a, true);
engine.mem_write(source + 8, add);
const addThunk = run(`splitNativeBlockAt(${source + 8})`);
assert.deepEqual(Array.from(engine.mem_read(addThunk, 4)), Array.from(add));
assert.equal(decodeBranch(engine.mem_read(addThunk + 4, 4), addThunk + 4), source + 12);
const pair = new Uint8Array(4); new DataView(pair.buffer).setUint32(0, 0xad014127, true);
engine.mem_write(source + 16, pair);
const pairThunk = run(`splitNativeBlockAt(${source + 16})`);
assert.deepEqual(Array.from(engine.mem_read(pairThunk, 4)), Array.from(pair));
assert.equal(decodeBranch(engine.mem_read(pairThunk + 4, 4), pairThunk + 4), source + 20);
const fpStore = new Uint8Array(4); new DataView(fpStore.buffer).setUint32(0, 0xbd004000, true);
engine.mem_write(source + 24, fpStore);
const fpThunk = run(`splitNativeBlockAt(${source + 24})`);
assert.deepEqual(Array.from(engine.mem_read(fpThunk, 4)), Array.from(fpStore));
assert.equal(decodeBranch(engine.mem_read(fpThunk + 4, 4), fpThunk + 4), source + 28);
console.log("[native block splits] Exact GPR/ADD/Q-store/S-D copies and unsafe-op rejection pass");
