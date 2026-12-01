/** Background workers get bounded, explicitly mapped, non-aliasing stacks. */
import assert from 'node:assert/strict';
import { createWorkerFixture } from './worker_fixture.js';

const BG_BASE = 0x79000000, BG_SIZE = 0x100000, BG_SLOTS = 32, BG_END = BG_BASE + BG_SLOTS * BG_SIZE;
const MAIN_STACK = [0x70000000, 0x800000];      // STACK_BASE / STACK_SIZE
const GAME_STACK = [0x70400000, 0x200000];      // THREAD_STACK_BASE / THREAD_STACK_SIZE
const RESERVED = [
  MAIN_STACK, GAME_STACK, [0x10000000, 0x2800000], [0x20000000, 0x40000000],
  [0x60000000, 0x2000000], [0x71000000, 0x200000], [0x71fff000, 0x1000],
  [0x78000000, 0x10000], [0x00300000, 0x100000],
];
function fixture() {
  const f = createWorkerFixture();
  f.run('setupMemory(); installAllShims();');
  return f;
}
const { run, engine, uc, mapCalls, regions } = fixture();
const mainSp = BigInt(MAIN_STACK[0] + MAIN_STACK[1] - 0x1000);
function spawn(fn, arg = 0) {
  engine.reg_write_i64(uc.ARM64_REG_X0, 0x60002000n);
  engine.reg_write_i64(uc.ARM64_REG_X2, BigInt(fn));
  engine.reg_write_i64(uc.ARM64_REG_X3, BigInt(arg));
  return run("trampMap.get(shims.get('pthread_create')).handler(engine)");
}
function value(expr) { return run(expr); }

assert.equal(spawn(0x10320334, 0x60003000), 0); // first = game thread, no bg stack
const seen = new Set([mainSp]);
for (let i = 1; i <= BG_SLOTS; i++) {
  const fn = 0x10200000 + i * 4;
  assert.equal(spawn(fn, i), 0);
  const base = BG_BASE + (i - 1) * BG_SIZE;
  const sp = value(`guestThreads[${i}].ctx.gp[31]`);
  assert.equal(sp, BigInt(base + BG_SIZE - 0x1000), `slot ${i} SP`);
  assert.equal(value(`guestThreads[${i}].bgStackBase`), base);
  assert.equal(value(`guestThreads[${i}].bgStackSlot`), i - 1);
  // Every real slot is mapped once, and only inside the bounded bg region.
  assert.equal(mapCalls.filter(([a, s]) => a === base && s === BG_SIZE).length, 1,
    `slot ${i} mapped exactly once`);
  assert.ok(base >= BG_BASE && base + BG_SIZE <= BG_END, `slot ${i} inside bounded region`);
  // No overlap with ELF, heap, JNI, trampolines, stop page, TLS or stub page.
  for (const [start, size] of RESERVED)
    assert.ok(base + BG_SIZE <= start || base >= start + size,
      `slot ${i} 0x${base.toString(16)} overlaps 0x${start.toString(16)}`);
  for (const [start, size] of regions) {
    if (start >= BG_BASE && start + size <= BG_END) continue;
    assert.ok(base + BG_SIZE <= start || base >= start + size, 'no live map overlap');
  }
  // Distinct from the main/game stack and from every other worker slot.
  assert.ok(!seen.has(sp), `slot ${i} aliases another stack`);
  seen.add(sp);
  assert.notEqual(sp, mainSp, `slot ${i} aliases main stack`);
  assert.equal(value(`guestThreads[${i}].ctx.gp[32]`), BigInt(fn));
  assert.equal(value(`guestThreads[${i}].ctx.gp[0]`), BigInt(i));
}

// Exhaustion: no extra thread, no extra mapping, EAGAIN (11).
const count = value('guestThreads.length'), maps = mapCalls.length;
assert.equal(spawn(0x10200000), 11);
assert.equal(value('guestThreads.length'), count);
assert.equal(mapCalls.length, maps);

// Completion releases a slot: the next spawn reuses it without a new mapping.
run('guestThreads[1].active = false; releaseBackgroundStack(guestThreads[1]);');
assert.equal(spawn(0x10200100, 33), 0);
assert.equal(value('guestThreads[33].ctx.gp[31]'), BigInt(BG_BASE + BG_SIZE - 0x1000));
assert.equal(value('guestThreads[33].bgStackSlot'), 0);
assert.equal(mapCalls.length, maps, 'reused slot is already mapped');
assert.equal(mapCalls.filter(([a, s]) => a === BG_BASE && s === BG_SIZE).length, 1);

// Failures to map a slot are EAGAIN too, with no leaked thread record.
const fresh = fixture();
fresh.engine.reg_write_i64(fresh.uc.ARM64_REG_X0, 0x60002000n);
fresh.engine.reg_write_i64(fresh.uc.ARM64_REG_X2, 0x10320334n);
assert.equal(fresh.run("trampMap.get(shims.get('pthread_create')).handler(engine)"), 0);
fresh.engine.failMapping = true;
fresh.engine.reg_write_i64(fresh.uc.ARM64_REG_X2, 0x10200000n);
const mapsBeforeFail = fresh.mapCalls.length;
assert.equal(fresh.run("trampMap.get(shims.get('pthread_create')).handler(engine)"), 11);
assert.equal(fresh.run('guestThreads.length'), 1);
assert.equal(fresh.mapCalls.length, mapsBeforeFail);
console.log('[thread stacks] 32 bounded mapped slots, no aliasing/overlap, exhaustion, reuse and map-failure EAGAIN pass');
