import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

// The production bridge is a classic Worker script, not an ESM/CommonJS module.
// Exercise it in a fresh VM without DOM, Unicorn, assets, or a browser.
const source = fs.readFileSync(new URL('../input_bridge.js', import.meta.url), 'utf8');
function fixture(options = {}) {
  const context = vm.createContext({ performance: { now: () => 1000 } });
  vm.runInContext(source, context, { filename: 'input_bridge.js' });
  const api = context.PaybackInputBridge;
  const buffer = new ArrayBuffer(4 * 1024 * 1024);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let allocated = 0x1000;
  const writes = [];
  const memory = {
    alloc(size) {
      const start = allocated;
      allocated = Math.ceil((allocated + size) / 16) * 16;
      assert.ok(allocated <= bytes.length);
      return start;
    },
    read(address, size) {
      assert.ok(Number.isSafeInteger(address) && address >= 0 && address + size <= bytes.length);
      return bytes.slice(address, address + size);
    },
    write(address, input) {
      assert.ok(Number.isSafeInteger(address) && address >= 0 && address + input.length <= bytes.length);
      writes.push({ address, size: input.length });
      bytes.set(input, address);
    },
  };
  const state = api.createState();
  const bridge = api.create({ memory, state, ...options });
  const u64 = p => view.getBigUint64(p, true);
  const i32 = p => view.getInt32(p, true);
  const f32 = p => view.getFloat32(p, true);
  const header = address => ({
    motion: Number(u64(address)), motionCount: Number(u64(address + 8)),
    motionCapacity: Number(u64(address + 0x10)), key: Number(u64(address + 0x18)),
    keyCount: Number(u64(address + 0x20)), keyCapacity: Number(u64(address + 0x28)),
  });
  return { api, context, bridge, state, memory, buffer, bytes, view, writes, u64, i32, f32, header };
}
function clear(f, address) {
  assert.equal(f.bridge.clearMotionEvents(address), true);
  assert.equal(f.bridge.clearKeyEvents(address), true);
}

test('scene split publishes a burst DOWN/UP as two ordered swaps', () => {
  const f = fixture({ splitContactTransitions: true });
  assert.equal(f.bridge.enqueuePointer({ type: 'down', x: 1730, y: 95, timeStampMs: 1 }), true);
  assert.equal(f.bridge.enqueuePointer({ type: 'up', x: 1730, y: 95, timeStampMs: 2 }), true);
  assert.equal(f.state.pendingMotion.length, 2);
  const first = f.header(f.bridge.swapInputBuffers());
  assert.equal(first.motionCount, 1);
  assert.equal(f.i32(first.motion + 8), 0); // DOWN only
  assert.equal(f.state.pendingMotion.length, 1);
  const second = f.header(f.bridge.swapInputBuffers());
  assert.equal(second.motionCount, 1);
  assert.equal(f.i32(second.motion + 8), 1); // UP, original payload/timing
  assert.equal(f.u64(second.motion + 0x10), 2000000n);
  assert.equal(f.state.pendingMotion.length, 0);
});

test('scene split keeps distinct contacts together and moves in order', () => {
  const f = fixture({ splitContactTransitions: true });
  assert.equal(f.bridge.enqueuePointer({ pointerId: 1, type: 'down', x: 10, y: 10 }), true);
  assert.equal(f.bridge.enqueuePointer({ pointerId: 2, type: 'down', x: 20, y: 20 }), true);
  assert.equal(f.bridge.enqueuePointer({ pointerId: 1, type: 'move', x: 12, y: 12 }), true);
  assert.equal(f.bridge.enqueuePointer({ pointerId: 1, type: 'up', x: 12, y: 12 }), true);
  assert.equal(f.bridge.enqueuePointer({ pointerId: 2, type: 'up', x: 20, y: 20 }), true);
  const first = f.header(f.bridge.swapInputBuffers());
  assert.equal(first.motionCount, 3);
  assert.equal(f.i32(first.motion + 8), 0); // DOWN id 0
  assert.equal(f.i32(first.motion + 0x6e0 + 8), 5 | (1 << 8)); // POINTER_DOWN id 1
  assert.equal(f.i32(first.motion + 2 * 0x6e0 + 8), 2); // MOVE, not an edge
  assert.equal(f.state.pendingMotion.length, 2);
  const second = f.header(f.bridge.swapInputBuffers());
  assert.equal(second.motionCount, 2);
  assert.equal(f.i32(second.motion + 8), 6); // POINTER_UP id 0 (other contact still down)
  assert.equal(f.i32(second.motion + 0x6e0 + 8), 1); // UP id 1 (last contact)
  assert.equal(f.state.pendingMotion.length, 0);
});

test('classic global loads with injected memory and queue state', () => {
  const f = fixture();
  assert.equal(typeof f.context.PaybackInputBridge.create, 'function');
  assert.equal(f.bridge.state, f.state);
  assert.equal(f.bridge.slots.length, 2);
  assert.equal(f.api.ABI.motionSize, 0x6e0);
  assert.equal(f.api.ABI.keySize, 0x40);
  assert.equal(f.api.ABI.pointerSize, 0xd0);
  assert.equal(f.bridge.swapInputBuffers(), 0);
  for (const slot of f.bridge.slots) {
    const h = f.header(slot.address);
    assert.equal(h.motion, slot.motionAddress);
    assert.equal(h.key, slot.keyAddress);
    assert.equal(h.motionCapacity, 16);
    assert.equal(h.keyCapacity, 4);
    assert.equal(h.motionCount + h.keyCount, 0);
    assert.equal(slot.address % 8, 0);
  }
});

test('legacy down/up payloads encode exact motion ABI and nanoseconds', () => {
  const f = fixture();
  assert.equal(f.bridge.enqueuePointer({ type: 'down', x: 12.25, y: 34.5, timeStampMs: 1.25 }), true);
  assert.equal(f.bridge.enqueuePointer({ type: 'up', x: 15, y: 40, timeStampNs: 2000000n }), true);
  const h = f.header(f.bridge.swapInputBuffers());
  assert.equal(h.motionCount, 2);
  assert.equal(f.i32(h.motion), 0);
  assert.equal(f.i32(h.motion + 4), 0x1002);
  assert.equal(f.i32(h.motion + 8), 0);
  assert.equal(f.u64(h.motion + 0x10), 1250000n);
  assert.equal(f.u64(h.motion + 0x18), 1250000n);
  assert.equal(f.i32(h.motion + 0x38), 1);
  assert.equal(f.i32(h.motion + 0x3c), 0);
  assert.equal(f.i32(h.motion + 0x40), 1);
  assert.equal(f.f32(h.motion + 0x44), 12.25);
  assert.equal(f.f32(h.motion + 0x48), 34.5);
  assert.equal(f.f32(h.motion + 0x4c), 1);
  assert.equal(f.f32(h.motion + 0x3c + 0xc8), 12.25);
  assert.equal(f.f32(h.motion + 0x3c + 0xcc), 34.5);
  assert.equal(f.i32(h.motion + 0x6bc), 0);
  for (const offset of [0x6c0, 0x6c8, 0x6d0]) assert.equal(f.u64(h.motion + offset), 0n);
  assert.equal(f.f32(h.motion + 0x6d8), 1);
  assert.equal(f.f32(h.motion + 0x6dc), 1);
  const up = h.motion + 0x6e0;
  assert.equal(f.i32(up + 8), 1);
  assert.equal(f.u64(up + 0x10), 2000000n);
  assert.equal(f.u64(up + 0x18), 1250000n);
  assert.equal(f.f32(up + 0x4c), 0);
  assert.equal(f.state.pointers.size, 0);
  assert.equal(f.bridge.hasPending(), false);
});

test('coordinates, pressure, geometry and tool fields stay bounded', () => {
  const f = fixture({ width: 100, height: 50 });
  assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerId: 500, pointerType: 'pen',
    x: -200, y: 500, rawX: -10, rawY: 100, pressure: 8, width: 200000,
    height: -1, size: 3, orientation: 10, buttons: 2 }), true);
  const h = f.header(f.bridge.swapInputBuffers());
  const p = h.motion + 0x3c;
  assert.equal(f.i32(p + 4), 2);
  assert.equal(f.f32(p + 8), 0);
  assert.equal(f.f32(p + 12), 49);
  assert.equal(f.f32(p + 16), 1);
  assert.equal(f.f32(p + 20), 1);
  assert.equal(f.f32(p + 24), 65535);
  assert.equal(f.f32(p + 28), 0);
  assert.ok(Math.abs(f.f32(p + 40) - Math.PI) < 1e-6);
  assert.equal(f.i32(h.motion + 0x2c), 2);
  assert.equal(f.f32(p + 0xc8), 0);
  assert.equal(f.f32(p + 0xcc), 49);
  assert.equal(f.bridge.enqueuePointer({ type: 'move', pointerId: 500, x: NaN, y: 0 }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'move', pointerId: 500, x: 1, y: Infinity }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'move', pointerId: 500, x: 1, y: 2, pressure: NaN }), false);
  assert.equal(f.state.pendingMotion.length, 0);
  assert.equal(f.state.pointers.get(500).x, 0);
});

test('multiple contacts have stable remapped IDs and encoded action indices', () => {
  const f = fixture();
  for (const [pointerId, x] of [[80000, 10], [2, 20], [999, 30]]) {
    assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerId, x, y: 40, timeStampMs: x }), true);
  }
  assert.equal(f.bridge.enqueuePointer({ type: 'up', pointerId: 2, x: 22, y: 42 }), true);
  assert.equal(f.bridge.enqueuePointer({ type: 'move', pointerId: 999, x: 31, y: 41 }), true);
  const h = f.header(f.bridge.swapInputBuffers());
  assert.equal(h.motionCount, 5);
  assert.equal(f.i32(h.motion + 8), 0);
  assert.equal(f.i32(h.motion + 0x6e0 + 8), 5 | (1 << 8));
  assert.equal(f.i32(h.motion + 2 * 0x6e0 + 8), 5 | (2 << 8));
  const up = h.motion + 3 * 0x6e0;
  assert.equal(f.i32(up + 8), 6 | (1 << 8));
  assert.equal(f.i32(up + 0x38), 3);
  const move = h.motion + 4 * 0x6e0;
  assert.equal(f.i32(move + 8), 2);
  assert.equal(f.i32(move + 0x38), 2);
  assert.equal(f.i32(move + 0x3c), 0);
  assert.equal(f.i32(move + 0x3c + 0xd0), 2); // Removing index 1 must not rename ID 2.
  assert.equal(f.f32(move + 0x44 + 0xd0), 31);
  assert.equal(f.u64(move + 0x18), 10000000n); // Gesture's first DOWN, not latest contact.
});

test('eight-contact limit rejects ninth atomically and CANCEL ends all contacts', () => {
  const f = fixture();
  for (let i = 0; i < 8; i++) {
    assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerId: i + 100, x: i, y: i }), true);
  }
  assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerId: 9999, x: 1, y: 1 }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerId: 100, x: 1, y: 1 }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'up', pointerId: 9999, x: 1, y: 1 }), false);
  assert.equal(f.state.pointers.size, 8);
  assert.equal(f.state.pendingMotion.length, 8);
  assert.equal(f.bridge.enqueuePointer({ type: 'cancel' }), true);
  assert.equal(f.state.pointers.size, 0);
  assert.equal(f.state.pendingMotion.length, 16);
  for (let i = 0; i < 8; i++) {
    assert.equal(f.state.pendingMotion[8 + i].action, 3);
    assert.equal(f.state.pendingMotion[8 + i].pointers.length, 1);
    assert.equal(f.state.pendingMotion[8 + i].pointers[0].id, i);
  }
  assert.equal(f.bridge.enqueuePointer({ type: 'move', x: 1, y: 1 }), false); // No phantom hover drag.
  assert.equal(f.bridge.enqueuePointer({ type: 'cancel' }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerId: 9999, x: 1, y: 1 }), true);
  assert.equal(f.state.pointers.get(9999).id, 0);
});

test('contact-specific CANCEL and cancelAll match the native one-ID consumer', () => {
  const f = fixture();
  f.bridge.enqueuePointer({ type: 'down', pointerId: 100, x: 10, y: 20 });
  f.bridge.enqueuePointer({ type: 'down', pointerId: 200, x: 30, y: 40 });
  assert.equal(f.bridge.enqueuePointer({ type: 'cancel', pointerId: 200 }), true);
  assert.equal(f.state.pointers.size, 1);
  assert.equal(f.state.pointers.has(100), true);
  assert.equal(f.state.pendingMotion[2].action, 3);
  assert.equal(f.state.pendingMotion[2].pointers.length, 1);
  assert.equal(f.state.pendingMotion[2].pointers[0].id, 1);
  assert.equal(f.bridge.enqueuePointer({ type: 'cancel', pointerId: 999 }), false);
  assert.equal(f.bridge.cancelAll({ pointerId: 999 }), 1); // cancelAll never narrows to a DOM ID.
  const h = f.header(f.bridge.swapInputBuffers());
  assert.equal(h.motionCount, 4);
  for (const [index, expectedId] of [[2, 1], [3, 0]]) {
    const record = h.motion + index * 0x6e0;
    assert.equal(f.i32(record + 8), 3);
    assert.equal(f.i32(record + 0x38), 1);
    assert.equal(f.i32(record + 0x3c), expectedId);
  }
  assert.equal(f.state.pointers.size, 0);
});

test('surface resize clamps every active contact for subsequent snapshots', () => {
  const f = fixture({ width: 100, height: 50 });
  f.bridge.enqueuePointer({ type: 'down', pointerId: 1, x: 80, y: 40 });
  f.bridge.enqueuePointer({ type: 'down', pointerId: 2, x: 90, y: 45 });
  f.bridge.setSurfaceSize(10, 20);
  assert.equal(f.bridge.enqueuePointer({ type: 'move', pointerId: 2, x: 2, y: 3 }), true);
  const move = f.state.pendingMotion[2];
  assert.equal(move.pointers[0].x, 9);
  assert.equal(move.pointers[0].y, 19);
  assert.equal(move.pointers[1].x, 2);
  assert.equal(move.pointers[1].y, 3);
  assert.equal(f.state.pendingMotion[0].pointers[0].x, 80); // Already-queued events are immutable snapshots.
});

test('Android key-code mapping and exact key record fields', () => {
  const f = fixture();
  for (const [code, expected] of [['Escape', 4], ['BrowserBack', 4], ['ArrowUp', 19],
    ['ArrowLeft', 21], ['Enter', 66], ['KeyA', 29], ['KeyZ', 54], ['Digit0', 7],
    ['Digit9', 16], ['Numpad0', 144], ['Numpad9', 153], ['F1', 131], ['F12', 142]]) {
    assert.equal(f.api.keyCodeFor(code), expected);
  }
  for (const code of ['Unknown', '__proto__', 'constructor', 'Keya', 'Digit10', 'F13', 4]) {
    assert.equal(f.api.keyCodeFor(code), null);
  }
  assert.equal(f.bridge.enqueueKey({ code: 'Escape', isDown: true, timeStampNs: 500n,
    ctrlKey: true, shiftKey: true, flags: 7, scanCode: 12 }), true);
  assert.equal(f.bridge.enqueueKey({ code: 'Escape', isDown: false, timeStampNs: 1000n,
    ctrlKey: true }), true);
  const h = f.header(f.bridge.swapInputBuffers());
  assert.equal(h.keyCount, 2);
  assert.equal(f.i32(h.key), 0);
  assert.equal(f.i32(h.key + 4), 0x101);
  assert.equal(f.i32(h.key + 8), 0);
  assert.equal(f.u64(h.key + 0x10), 500n);
  assert.equal(f.u64(h.key + 0x18), 500n);
  assert.equal(f.i32(h.key + 0x20), 7);
  assert.equal(f.i32(h.key + 0x24), 0x1001);
  assert.equal(f.i32(h.key + 0x28), 0x1001);
  assert.equal(f.i32(h.key + 0x2c), 0);
  assert.equal(f.i32(h.key + 0x30), 4);
  assert.equal(f.i32(h.key + 0x34), 12);
  assert.equal(f.i32(h.key + 0x40 + 8), 1); // Native pump handles BACK on UP, not DOWN.
  assert.equal(f.u64(h.key + 0x40 + 0x18), 500n);
});

test('key repeats retain down time, coalesce and encode Unicode without sharing touch state', () => {
  const f = fixture();
  assert.equal(f.bridge.enqueuePointer({ type: 'down', x: 10, y: 10, timeStampNs: 10n }), true);
  assert.equal(f.bridge.enqueueKey({ code: 'KeyA', key: 'a', isDown: true, timeStampNs: 20n }), true);
  assert.equal(f.bridge.enqueueKey({ code: 'KeyA', key: 'A', isDown: true, repeat: true, timeStampNs: 30n }), true);
  assert.equal(f.bridge.enqueueKey({ code: 'KeyA', key: 'A', isDown: true, repeat: true, timeStampNs: 40n }), true);
  assert.equal(f.bridge.enqueueKey({ code: 'KeyA', isDown: false, timeStampNs: 50n }), true);
  assert.equal(f.state.pendingKeys.length, 3);
  assert.equal(f.state.stats.coalescedKeys, 1);
  const h = f.header(f.bridge.swapInputBuffers());
  assert.equal(f.u64(h.motion + 0x18), 10n);
  assert.equal(f.u64(h.key + 0x18), 20n);
  const repeated = h.key + 0x40;
  assert.equal(f.i32(repeated + 0x2c), 2);
  assert.equal(f.i32(repeated + 0x38), 65);
  assert.equal(f.u64(repeated + 0x10), 40n);
  assert.equal(f.u64(repeated + 0x18), 20n);
  assert.equal(f.i32(h.key + 2 * 0x40 + 0x2c), 0);
});

test('times clamp backward arrivals and reject negative/overflow timestamps', () => {
  const f = fixture();
  assert.equal(f.bridge.enqueueKey({ code: 'Space', isDown: true, timeStampNs: 10000000000000000n }), true);
  assert.equal(f.bridge.enqueueKey({ code: 'Space', isDown: false, timeStampNs: 1n }), true);
  assert.equal(f.state.pendingKeys[1].eventTimeNs, 10000000000000000n);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', x: 1, y: 2, timeStampMs: -1 }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', x: 1, y: 2, timeStampNs: 0x8000000000000000n }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', x: 1, y: 2, timeStampNs: Number.MAX_SAFE_INTEGER + 1 }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', x: 1, y: 2, timeStampMs: '10' }), false);
  assert.equal(f.state.pointers.size, 0);
  assert.equal(f.state.pendingMotion.length, 0);
});

test('double buffers are borrowed until both event counts are cleared', () => {
  const f = fixture({ motionCapacity: 1, keyCapacity: 1 });
  f.bridge.enqueuePointer({ type: 'down', x: 1, y: 1 });
  f.bridge.enqueueKey({ code: 'Escape', isDown: true });
  f.bridge.enqueuePointer({ type: 'up', x: 1, y: 1 });
  f.bridge.enqueueKey({ code: 'Escape', isDown: false });
  const first = f.bridge.swapInputBuffers(), second = f.bridge.swapInputBuffers();
  assert.notEqual(first, 0);
  assert.notEqual(second, 0);
  assert.notEqual(first, second);
  const firstSnapshot = f.bytes.slice(first, first + f.bridge.slots[0].size);
  f.bridge.enqueuePointer({ type: 'down', x: 2, y: 2 });
  assert.equal(f.bridge.swapInputBuffers(), 0);
  assert.deepEqual(f.bytes.slice(first, first + f.bridge.slots[0].size), firstSnapshot);
  assert.equal(f.bridge.clearMotionEvents(first), true);
  assert.equal(f.bridge.swapInputBuffers(), 0); // Key count still borrowed.
  assert.equal(f.bridge.clearKeyEvents(first), true);
  assert.equal(f.bridge.swapInputBuffers(), first);
  assert.equal(f.bridge.clearMotionEvents(0x999), false);
  assert.equal(f.bridge.clearKeyEvents(0x999n), false);
  clear(f, first); clear(f, second);
});

test('guest/native count clearing is recognized without extra host release bookkeeping', () => {
  const f = fixture({ motionCapacity: 1 });
  f.bridge.enqueuePointer({ type: 'down', x: 1, y: 1 });
  const first = f.bridge.swapInputBuffers();
  f.bridge.enqueuePointer({ type: 'up', x: 1, y: 1 });
  const second = f.bridge.swapInputBuffers();
  f.view.setBigUint64(first + 8, 0n, true); // Simulate native clear_motion's count store.
  f.bridge.enqueuePointer({ type: 'down', x: 3, y: 3 });
  assert.equal(f.bridge.swapInputBuffers(), first);
  assert.equal(f.header(second).motionCount, 1);
});

test('bounded pending queues reserve releases rather than losing UP on overflow', () => {
  const f = fixture({ maxPendingMotion: 4, maxPendingKeys: 2 });
  assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerId: 1, x: 1, y: 1 }), true);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerId: 2, x: 2, y: 2 }), true);
  assert.equal(f.bridge.enqueuePointer({ type: 'move', pointerId: 1, x: 3, y: 3 }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerId: 3, x: 3, y: 3 }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'up', pointerId: 1 }), true);
  assert.equal(f.bridge.enqueuePointer({ type: 'up', pointerId: 2 }), true);
  assert.equal(f.state.pendingMotion.length, 4);
  assert.equal(f.state.pointers.size, 0);
  assert.equal(f.bridge.enqueueKey({ code: 'Escape', isDown: true }), true);
  assert.equal(f.bridge.enqueueKey({ code: 'Escape', isDown: true, repeat: true }), false);
  assert.equal(f.bridge.enqueueKey({ code: 'Space', isDown: true }), false);
  assert.equal(f.bridge.enqueueKey({ code: 'Escape', isDown: false }), true);
  assert.equal(f.state.pendingKeys.length, 2);
  assert.equal(f.state.keys.size, 0);
});

test('MOVE coalescing preserves transitions and latest all-contact coordinates', () => {
  const f = fixture();
  f.bridge.enqueuePointer({ type: 'down', x: 1, y: 1 });
  for (let x = 2; x <= 50; x++) assert.equal(f.bridge.enqueuePointer({ type: 'move', x, y: x }), true);
  f.bridge.enqueuePointer({ type: 'up', x: 50, y: 50 });
  assert.equal(f.state.pendingMotion.length, 3);
  assert.equal(f.state.stats.coalescedMotion, 48);
  assert.equal(f.state.pendingMotion[1].pointers[0].x, 50);
  assert.equal(f.state.pendingMotion[0].pointers[0].x, 1);
});

test('focus-loss cancellation releases touch and independently held keys', () => {
  const f = fixture();
  f.bridge.enqueuePointer({ type: 'down', x: 1, y: 1 });
  f.bridge.enqueueKey({ code: 'KeyA', isDown: true });
  f.bridge.enqueueKey({ code: 'KeyB', isDown: true });
  assert.equal(f.bridge.cancelAll({ timeStampNs: 2000000000n }), 3);
  assert.equal(f.state.pointers.size + f.state.keys.size, 0);
  assert.equal(f.state.pendingMotion[1].action, 3);
  assert.equal(f.state.pendingKeys[2].action, 1);
  assert.equal(f.state.pendingKeys[3].action, 1);
});

test('short reads/corruption/write failures fail without consuming pending events', () => {
  const f = fixture();
  f.bridge.enqueuePointer({ type: 'down', x: 1, y: 1 });
  const originalRead = f.memory.read;
  f.memory.read = () => new Uint8Array(4);
  assert.throws(() => f.bridge.swapInputBuffers(), /short input header/);
  assert.equal(f.state.pendingMotion.length, 1);
  f.memory.read = originalRead;
  f.view.setBigUint64(f.bridge.slots[0].address + 0x10, 999n, true);
  assert.throws(() => f.bridge.swapInputBuffers(), /ownership\/capacity/);
  f.view.setBigUint64(f.bridge.slots[0].address + 0x10, 16n, true);
  const originalWrite = f.memory.write;
  f.memory.write = () => { throw new Error('injected write failure'); };
  assert.throws(() => f.bridge.swapInputBuffers(), /injected write failure/);
  assert.equal(f.state.pendingMotion.length, 1);
  assert.equal(f.header(f.bridge.slots[0].address).motionCount, 0);
  f.memory.write = originalWrite;
  assert.notEqual(f.bridge.swapInputBuffers(), 0);
});

test('invalid configuration/unknown input never writes out of owned arenas', () => {
  const f = fixture();
  assert.throws(() => f.api.create({ memory: f.memory, motionCapacity: 0 }), /motion capacity/);
  assert.throws(() => f.api.create({ memory: f.memory, keyCapacity: 257 }), /key capacity/);
  assert.throws(() => f.api.create({ memory: f.memory, width: Infinity }), /width/);
  assert.throws(() => f.api.create({ memory: { ...f.memory, alloc: () => Number.MAX_SAFE_INTEGER } }), /overflows/);
  assert.throws(() => f.api.create({ memory: { ...f.memory, alloc: () => 1 } }), /aligned/);
  assert.throws(() => f.api.create({ memory: { ...f.memory, alloc: () => 0x400 } }), /overlap/);
  assert.equal(f.bridge.enqueueKey({ code: 'UnmappedKey', isDown: true }), false);
  assert.equal(f.bridge.enqueueKey({ code: 'Escape', isDown: 'true' }), false);
  assert.equal(f.bridge.enqueueKey({ androidKeyCode: -1, isDown: true }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerId: -1, x: 1, y: 2 }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerType: '__proto__', x: 1, y: 2 }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', pointerType: 'constructor', x: 1, y: 2 }), false);
  assert.equal(f.bridge.enqueuePointer({ type: 'hover', x: 1, y: 2 }), false);
  f.bridge.setSurfaceSize(10, 20);
  assert.throws(() => f.bridge.setSurfaceSize(0, 20), /width/);
  assert.equal(f.bridge.enqueuePointer({ type: 'down', x: 100, y: 100 }), true);
  const h = f.header(f.bridge.swapInputBuffers());
  assert.equal(f.f32(h.motion + 0x44), 9);
  assert.equal(f.f32(h.motion + 0x48), 19);
  for (const write of f.writes) {
    assert.ok(write.address >= 0 && write.address + write.size <= f.bytes.length);
  }
});
