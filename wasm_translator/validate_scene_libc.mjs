#!/usr/bin/env node
/** Targeted Node validation for scene_libc.mjs (no browser, no native launch). */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSceneLibc } from './scene_libc.mjs';
import { AssetVFS } from './asset_vfs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const check = (name, fn) => {
  fn();
  console.log(`PASS ${name}`);
};

function makeEngine(buffer) {
  const regs = new BigInt64Array(32);
  return {
    memory: { buffer },
    reg_read_i64(r) { return regs[Number(r) & 31]; },
    reg_write_i64(r, v) { regs[Number(r) & 31] = BigInt.asIntN(64, BigInt(v)); },
    mem_read(addr, n) {
      const a = Number(addr), size = Number(n);
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(size) || a < 0 || size < 0 || a + size > buffer.length) return new Uint8Array(0);
      return new Uint8Array(buffer, a, size).slice();
    },
    mem_write(addr, bytes) {
      const a = Number(addr);
      const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (a < 0 || a + data.length > buffer.length) return false;
      new Uint8Array(buffer, a, data.length).set(data);
      return true;
    },
  };
}
function call(handlers, name, e, ...args) {
  for (let i = 0; i < args.length; i++) e.reg_write_i64(i, BigInt(args[i] ?? 0));
  return handlers[name](e);
}
function cstr(e, addr) {
  let s = '';
  const total = e.memory.buffer.byteLength;
  for (let p = Number(addr); p < total && s.length < 256; p++) {
    const b = e.mem_read(p, 1)[0];
    if (!b) break;
    s += String.fromCharCode(b);
  }
  return s;
}
function wstr(e, addr, text) { e.mem_write(addr, new TextEncoder().encode(text + '\0')); }

const heapBase = 0x06060000, heapEnd = 0x06100000;
const buffer = new ArrayBuffer(0x08000000);
const logs = [];
const NOW = 1700000000123;
const { alloc, free, handlers, stats } = createSceneLibc({
  memory: buffer, heapBase, heapEnd, onLog: (m) => logs.push(m), now: () => NOW,
});
const e = makeEngine(buffer);

check('alloc returns 16-byte aligned, distinct, writable blocks', () => {
  const a = alloc(100), b = alloc(1);
  assert.equal(a % 16, 0); assert.equal(b % 16, 0);
  assert.ok(b > a);
  e.mem_write(a, new Uint8Array(100).fill(0x5a));
  assert.deepEqual(e.mem_read(a, 100), new Uint8Array(100).fill(0x5a));
  free(a); free(b);
});

check('calloc zeroes and realloc preserves bytes', () => {
  const p = call(handlers, 'calloc', e, 32, 4);
  assert.ok(p);
  assert.deepEqual(e.mem_read(p, 128), new Uint8Array(128));
  e.mem_write(p, new Uint8Array([1, 2, 3, 4, 5]));
  const q = call(handlers, 'realloc', e, p, 256);
  assert.ok(q);
  assert.deepEqual(e.mem_read(q, 5), new Uint8Array([1, 2, 3, 4, 5]));
  assert.equal(call(handlers, 'realloc', e, 0x1234, 64), 0, 'foreign pointer fails');
  free(q);
});

check('free/reuse coalesces; exhaustion and posix_memalign errors are real', () => {
  const p = alloc(160), q = alloc(160);
  free(p);
  const r = alloc(160);
  assert.equal(r, p, 'freed block reused');
  free(q); free(r);
  assert.equal(alloc(heapEnd - heapBase + 16), 0);
  const memptr = 0x07000000;
  assert.equal(call(handlers, 'posix_memalign', e, memptr, 24, 64), 22, 'EINVAL');
  assert.equal(call(handlers, 'posix_memalign', e, memptr, 64, heapEnd - heapBase + 16), 12, 'ENOMEM');
  assert.equal(call(handlers, 'posix_memalign', e, memptr, 64, 128), 0);
  const ptr = Number(new DataView(e.mem_read(memptr, 8).buffer).getBigUint64(0, true));
  assert.equal(ptr % 64, 0, '64-byte aligned');
  free(ptr);
  assert.ok(stats().defragCount > 0);
});

check('memory aliases and core string calls work on real guest memory', () => {
  const dst = 0x02000000, src = 0x02010000;
  assert.equal(call(handlers, '__memset_aarch64', e, dst, 0x41, 32), dst);
  assert.deepEqual(e.mem_read(dst, 3), new Uint8Array([0x41, 0x41, 0x41]));
  wstr(e, src, 'payback');
  assert.equal(call(handlers, '__memcpy_aarch64_simd', e, dst, src, 8), dst);
  assert.equal(cstr(e, dst), 'payback');
  assert.equal(call(handlers, '__memcmp_aarch64', e, dst, src, 8), 0);
  assert.equal(call(handlers, 'strlen', e, src), 7);
  assert.equal(call(handlers, 'strcmp', e, src, dst), 0);
  assert.equal(Number(call(handlers, 'strtol', e, src, 0, 10)), 0);
  wstr(e, src, '0x2a rest');
  const end = 0x02020000;
  assert.equal(Number(call(handlers, 'strtol', e, src, end, 0)), 42);
  const restPtr = Number(new DataView(e.mem_read(end, 8).buffer).getBigUint64(0, true));
  assert.equal(cstr(e, restPtr).trimStart(), 'rest');
  wstr(e, src, 'hello');
  const dup = call(handlers, 'strdup', e, src);
  assert.ok(dup);
  assert.equal(cstr(e, dup), 'hello');
});

check('snprintf formats bounded output and reports full length', () => {
  const out = 0x02100000, fmt = 0x02110000;
  wstr(e, fmt, '%d-%d');
  const n = call(handlers, 'snprintf', e, out, 8, fmt, 7, 42);
  assert.equal(n, 4);
  assert.equal(cstr(e, out), '7-42');
});

const prefilledCString = (addr, bytes = 64) => e.mem_write(addr, new Uint8Array(bytes).fill(0xa5));

check('sprintf %s dereferences the calling engine and NUL-terminates over stale bytes', () => {
  const out = 0x02210000, fmt = 0x02211000, name = 0x02212000;
  wstr(e, fmt, 'Data/Maps/6.%s');
  wstr(e, name, 'cmap');
  const expected = 'Data/Maps/6.cmap';
  prefilledCString(out);
  const n = call(handlers, 'sprintf', e, out, fmt, name);
  assert.equal(n, expected.length);
  assert.equal(cstr(e, out), expected);
  assert.equal(e.mem_read(out + expected.length, 1)[0], 0, 'trailing NUL written');
  assert.equal(e.mem_read(out + expected.length + 1, 1)[0], 0xa5, 'stale byte beyond NUL untouched');
});

check('sprintf formats the exact Data/Maps/%d.cmap asset name', () => {
  const out = 0x02240000, fmt = 0x02241000;
  wstr(e, fmt, 'Data/Maps/%d.cmap');
  prefilledCString(out);
  const n = call(handlers, 'sprintf', e, out, fmt, 6);
  assert.equal(n, 'Data/Maps/6.cmap'.length);
  assert.equal(cstr(e, out), 'Data/Maps/6.cmap');
});

check('sprintf joins %s/%s filenames and counts Latin-1 bytes, not UTF-8', () => {
  const out = 0x02250000, fmt = 0x02251000, dir = 0x02252000, file = 0x02253000;
  wstr(e, fmt, '%s/%s');
  wstr(e, dir, 'Data/Maps');
  e.mem_write(file, [0x36, 0x2e, 0x80, 0]); // '6.' + one raw 0x80 byte
  prefilledCString(out);
  const n = call(handlers, 'sprintf', e, out, fmt, dir, file);
  assert.equal(n, 'Data/Maps/6.'.length + 1, 'one byte for 0x80');
  assert.deepEqual(Array.from(e.mem_read(out, n + 2)),
    [...Array.from('Data/Maps/6.').map((c) => c.charCodeAt(0)), 0x80, 0, 0xa5]);
});

check('snprintf truncates to n-1 chars, writes NUL and returns would-be length', () => {
  const out = 0x02220000, fmt = 0x02221000, name = 0x02222000;
  wstr(e, fmt, '%s');
  wstr(e, name, 'Data/Maps/6.ref.pak');
  const expected = 'Data/Maps/6.ref.pak';
  prefilledCString(out);
  const n = call(handlers, 'snprintf', e, out, 8, fmt, name);
  assert.equal(n, expected.length, 'would-be length returned');
  assert.equal(cstr(e, out), expected.slice(0, 7), 'truncated to n-1 chars');
  assert.equal(e.mem_read(out + 7, 1)[0], 0, 'NUL at out[n-1]');
  assert.equal(e.mem_read(out + 8, 1)[0], 0xa5, 'stale byte beyond capacity untouched');
  const zero = 0x02230000;
  e.mem_write(zero, [0x5a]);
  assert.equal(call(handlers, 'snprintf', e, zero, 0, fmt, name), expected.length);
  assert.equal(e.mem_read(zero, 1)[0], 0x5a, 'n=0 writes nothing');
});

check('strncpy keeps fixed-byte semantics with no implicit NUL', () => {
  const dst = 0x02270000, src = 0x02271000;
  wstr(e, src, 'abc');
  prefilledCString(dst);
  assert.equal(call(handlers, 'strncpy', e, dst, src, 5), dst);
  assert.deepEqual(Array.from(e.mem_read(dst, 6)), [97, 98, 99, 0, 0, 0xa5]);
});

check('strcpy/strcat/strdup terminate and append using the same C-string writer', () => {
  const dst = 0x02260000, src = 0x02261000;
  wstr(e, src, 'cmap');
  prefilledCString(dst);
  assert.equal(call(handlers, 'strcpy', e, dst, src), dst);
  assert.equal(cstr(e, dst), 'cmap');
  assert.equal(e.mem_read(dst + 5, 1)[0], 0xa5, 'stale byte past NUL untouched');
  wstr(e, dst, 'Data/Maps/6.');
  assert.equal(call(handlers, 'strcat', e, dst, src), dst);
  assert.equal(cstr(e, dst), 'Data/Maps/6.cmap');
  const dup = call(handlers, 'strdup', e, dst);
  assert.ok(dup && cstr(e, dup) === 'Data/Maps/6.cmap');
});

check('clock shims use injected now(), no hardcoded clock', () => {
  assert.equal(call(handlers, 'time', e, 0), Math.floor(NOW / 1000));
  const tv = 0x02200000;
  assert.equal(call(handlers, 'gettimeofday', e, tv, 0), 0);
  const d = new DataView(e.mem_read(tv, 16).buffer);
  assert.equal(d.getBigInt64(0, true), BigInt(Math.floor(NOW / 1000)));
  assert.equal(d.getBigInt64(8, true), BigInt((NOW % 1000) * 1000));
  assert.equal(call(handlers, 'clock_gettime', e, 1, tv + 16), 0);
  // Default CLOCK_MONOTONIC is elapsed since libc creation (injected now() is
  // constant here), so the wall-clock seconds/ns must not leak into it.
  const m = new DataView(e.mem_read(tv + 16, 16).buffer);
  assert.equal(m.getBigInt64(0, true), 0n);
  assert.equal(m.getBigInt64(8, true), 0n);
});

check('clock_gettime uses injected monotonicMs seconds/ns; wall clocks stay wall', () => {
  const INJECTED = 1234567.25; // 1234 s + 567250000 ns
  const injected = createSceneLibc({
    memory: buffer, heapBase, heapEnd, now: () => NOW, monotonicMs: () => INJECTED,
  });
  const tv = 0x02400000;
  assert.equal(call(injected.handlers, 'clock_gettime', e, 1, tv), 0);
  const mono = new DataView(e.mem_read(tv, 16).buffer);
  assert.equal(mono.getBigInt64(0, true), 1234n);
  assert.equal(mono.getBigInt64(8, true), 567250000n);
  // CLOCK_REALTIME (0) and time/gettimeofday remain on the wall clock.
  assert.equal(call(injected.handlers, 'clock_gettime', e, 0, tv + 16), 0);
  const real = new DataView(e.mem_read(tv + 16, 16).buffer);
  assert.equal(real.getBigInt64(0, true), BigInt(Math.floor(NOW / 1000)));
  assert.equal(real.getBigInt64(8, true), BigInt((NOW % 1000) * 1e6));
  assert.equal(call(injected.handlers, 'time', e, 0), Math.floor(NOW / 1000));
  assert.equal(call(injected.handlers, 'gettimeofday', e, tv + 32, 0), 0);
  const wall = new DataView(e.mem_read(tv + 32, 16).buffer);
  assert.equal(wall.getBigInt64(0, true), BigInt(Math.floor(NOW / 1000)));
  assert.equal(wall.getBigInt64(8, true), BigInt((NOW % 1000) * 1000));
});

// --- stdio with real VFS asset + native-named platform files ---------------
const shaderRel = 'Data/Shaders/Glyph_Vertex.glsl';
const shader = new Uint8Array(fs.readFileSync(path.join(ROOT, 'web', 'assets', shaderRel)));
const vfs = new AssetVFS();
vfs.register(shaderRel, shader);
const libc = createSceneLibc({
  memory: buffer, heapBase, heapEnd, vfs, onLog: (m) => logs.push(m), now: () => NOW,
});
const h = libc.handlers;

check('VFS assets are readable but immutable through stdio', () => {
  const pathPtr = 0x02300000, modePtr = pathPtr + 0x100, dst = pathPtr + 0x200;
  wstr(e, pathPtr, shaderRel);
  wstr(e, modePtr, 'rb');
  const f = call(h, 'fopen', e, pathPtr, modePtr);
  assert.ok(f, 'real asset opens');
  assert.equal(call(h, 'ftell', e, f), 0);
  const read = call(h, 'fread', e, dst, 1, shader.length, f);
  assert.equal(read, shader.length);
  assert.deepEqual(e.mem_read(dst, shader.length), shader);
  assert.equal(call(h, 'fseek', e, f, 4, 0), 0);
  assert.equal(call(h, 'fgetc', e, f), shader[4]);
  assert.equal(call(h, 'fwrite', e, dst, 1, 8, f), 0, 'asset writes fail');
  assert.equal(call(h, 'fclose', e, f), 0);
  assert.equal(logs.some((l) => l.includes('fopen("' + shaderRel + '"')), true);
});

check('missing platform file fails to read; clean-save writes and reopens', () => {
  const p = 0x02400000, mode = p + 0x100, payload = p + 0x200;
  wstr(e, p, '/files/Backup.sav'); wstr(e, mode, 'rb');
  assert.equal(call(h, 'fopen', e, p, mode), 0, 'missing read file is NULL');
  wstr(e, mode, 'wb');
  const f = call(h, 'fopen', e, p, mode);
  assert.ok(f, 'create succeeds');
  const bytes = new Uint8Array([1, 2, 3, 4, 0, 6]);
  e.mem_write(payload, bytes);
  assert.equal(call(h, 'fwrite', e, payload, 1, bytes.length, f), bytes.length);
  assert.equal(call(h, 'fclose', e, f), 0);
  wstr(e, mode, 'rb');
  const g = call(h, 'fopen', e, p, mode);
  const back = 0x02401000;
  assert.equal(call(h, 'fread', e, back, 1, bytes.length, g), bytes.length);
  assert.deepEqual(e.mem_read(back, bytes.length), bytes);
  assert.equal(call(h, 'fclose', e, g), 0);
});

check('rename/remove operate only on platform files (native names)', () => {
  const a = 0x02500000, b = a + 0x100;
  wstr(e, a, '/files/Payback.ini'); wstr(e, b, 'wb');
  const f = call(h, 'fopen', e, a, b);
  assert.ok(f);
  call(h, 'fclose', e, f);
  wstr(e, b, '/files/receivedURL.dat');
  assert.equal(call(h, 'rename', e, a, b), 0);
  wstr(e, a, shaderRel);
  assert.equal(call(h, 'remove', e, a), -1, 'VFS asset cannot be removed');
  wstr(e, a, '/files/receivedURL.dat');
  assert.equal(call(h, 'remove', e, a), 0);
  assert.equal(call(h, 'remove', e, a), -1, 'second remove fails');
  wstr(e, a, 'Data/Shaders/Glyph_Vertex.glsl');
  wstr(e, b, 'rb');
  assert.ok(call(h, 'fopen', e, a, b), 'real asset still opens read-only');
});

check('persist delete/save on remove/rename/unlink; detached fclose does not resurrect', () => {
  const calls = [];
  const data = new Map();
  const persist = {
    loadAll: () => [...data.entries()].map(([k, v]) => [k, v.slice()]),
    save: (p, bytes) => { const c = Uint8Array.from(bytes); calls.push(['save', p, c]); data.set(p, c); },
    delete: (p) => { calls.push(['delete', p]); data.delete(p); },
  };
  const lc = createSceneLibc({
    memory: buffer, heapBase: 0x06620000, heapEnd: 0x06630000, persist, now: () => NOW,
  });
  const lh = lc.handlers;
  const le = makeEngine(buffer);
  const a = 0x02510000, b = a + 0x100, payload = a + 0x200, mode = a + 0x300;
  const seed = (name, bytes) => {
    wstr(le, a, '/files/' + name); wstr(le, mode, 'wb');
    const f = call(lh, 'fopen', le, a, mode);
    assert.ok(f, 'seed fopen ' + name);
    le.mem_write(payload, bytes);
    assert.equal(call(lh, 'fwrite', le, payload, 1, bytes.length, f), bytes.length);
    assert.equal(call(lh, 'fclose', le, f), 0);
  };
  // seed -> rename: delete(from) + save(to), old key gone ("resurrect every boot" fix)
  seed('Seed.sav', new Uint8Array([9, 8, 7]));
  assert.deepEqual(data.get('Seed.sav'), new Uint8Array([9, 8, 7]));
  calls.length = 0;
  wstr(le, b, '/files/Renamed.sav');
  assert.equal(call(lh, 'rename', le, a, b), 0);
  assert.ok(calls.some((x) => x[0] === 'delete' && x[1] === 'Seed.sav'), 'rename deletes persisted from');
  assert.ok(calls.some((x) => x[0] === 'save' && x[1] === 'Renamed.sav'
    && x[2].length === 3 && x[2][0] === 9), 'rename saves persisted to');
  assert.ok(!data.has('Seed.sav') && data.has('Renamed.sav'));
  // detached handle: open+write, remove while open, then fclose must not re-save
  wstr(le, a, '/files/Renamed.sav'); wstr(le, mode, 'wb');
  const g = call(lh, 'fopen', le, a, mode);
  assert.ok(g);
  le.mem_write(payload, new Uint8Array([1, 1]));
  assert.equal(call(lh, 'fwrite', le, payload, 1, 2, g), 2);
  calls.length = 0;
  assert.equal(call(lh, 'remove', le, a), 0);
  assert.ok(calls.some((x) => x[0] === 'delete' && x[1] === 'Renamed.sav'), 'remove deletes persisted key');
  assert.ok(!data.has('Renamed.sav'));
  calls.length = 0;
  assert.equal(call(lh, 'fclose', le, g), 0);
  assert.ok(!calls.some((x) => x[0] === 'save'), 'detached fclose must not re-save after remove');
  assert.ok(!data.has('Renamed.sav'), 'detached fclose must not resurrect the deleted save');
  // unlink aliases remove (incl. persisted delete)
  seed('Second.sav', new Uint8Array([5]));
  calls.length = 0;
  wstr(le, a, '/files/Second.sav');
  assert.equal(call(lh, 'unlink', le, a), 0);
  assert.ok(calls.some((x) => x[0] === 'delete' && x[1] === 'Second.sav'), 'unlink deletes persisted key');
  assert.ok(!data.has('Second.sav'));
  assert.equal(call(lh, 'unlink', le, a), -1, 'second unlink fails');
  // truncate-to-empty flush deletes the persisted copy (no stale bytes on reboot)
  seed('Third.sav', new Uint8Array([4, 4]));
  calls.length = 0;
  wstr(le, a, '/files/Third.sav'); wstr(le, mode, 'wb');
  const t = call(lh, 'fopen', le, a, mode);
  assert.ok(t);
  assert.equal(call(lh, 'fclose', le, t), 0);
  assert.ok(calls.some((x) => x[0] === 'delete' && x[1] === 'Third.sav'), 'empty flush deletes persisted key');
  assert.ok(!data.has('Third.sav'));
  // reboot in validator terms: a fresh libc over the same store restores none of the deleted files
  const lc2 = createSceneLibc({
    memory: buffer, heapBase: 0x06620000, heapEnd: 0x06630000, persist, now: () => NOW,
  });
  wstr(le, a, '/files/Renamed.sav'); wstr(le, mode, 'rb');
  assert.equal(call(lc2.handlers, 'fopen', le, a, mode), 0, 'deleted save does not resurrect on reboot');
});

check('persist without delete: remove/rename/unlink do not crash', () => {
  const data = new Map();
  const persist = {
    loadAll: () => [...data.entries()].map(([k, v]) => [k, v.slice()]),
    save: (p, bytes) => data.set(p, Uint8Array.from(bytes)),
    // deliberately no delete: guarded calls must no-op
  };
  const lc = createSceneLibc({
    memory: buffer, heapBase: 0x06620000, heapEnd: 0x06630000, persist, now: () => NOW,
  });
  const lh = lc.handlers;
  const le = makeEngine(buffer);
  const a = 0x02520000, b = a + 0x100, mode = a + 0x200, payload = a + 0x300;
  wstr(le, a, '/files/Only.sav'); wstr(le, mode, 'wb');
  const f = call(lh, 'fopen', le, a, mode);
  assert.ok(f);
  le.mem_write(payload, new Uint8Array([2]));
  call(lh, 'fwrite', le, payload, 1, 1, f);
  assert.equal(call(lh, 'fclose', le, f), 0);
  wstr(le, b, '/files/Only2.sav');
  assert.equal(call(lh, 'rename', le, a, b), 0);
  wstr(le, a, '/files/Only2.sav');
  assert.equal(call(lh, 'unlink', le, a), 0);
  assert.equal(call(lh, 'remove', le, a), -1);
});

// --- follow-up regressions -------------------------------------------------
check('free list splits, coalesces and reclaims the heap tail', () => {
  const small = createSceneLibc({ memory: buffer, heapBase: 0x06600000, heapEnd: 0x06610000 });
  const a = small.alloc(256), b = small.alloc(256), c = small.alloc(256);
  assert.ok(a && b && c);
  small.free(b);                       // one middle hole
  assert.equal(small.stats().freeBlocks, 1);
  small.free(c);                       // coalesces with tail -> cursor rolls back
  assert.equal(small.stats().freeBlocks, 0);
  assert.equal(small.stats().cursor, b, 'middle hole + tail both reclaimed');
  small.free(a);                       // final top block reclaimed too
  assert.equal(small.stats().cursor, 0x06600000);
  assert.equal(small.stats().used, 0);
  assert.ok(small.stats().defragCount >= 1);

  const d = small.alloc(256);
  assert.equal(d, a, 'hole reused after coalescing');
  small.free(d);
});

check('freeing a split allocation does not duplicate the free-list remainder', () => {
  const small = createSceneLibc({ memory: buffer, heapBase: 0x06600000, heapEnd: 0x06610000 });
  const eh = makeEngine(buffer);
  const hole = small.alloc(128);
  const neighbor = small.alloc(16);       // Keeps the hole below the heap tail.
  small.free(hole);
  const temporary = small.alloc(16);
  assert.equal(temporary, hole);
  small.free(temporary);

  const object = small.alloc(80);
  assert.equal(object, hole);
  const cell = small.alloc(8);
  assert.ok(cell >= object + 80 && cell + 8 <= neighbor);
  const objectBytes = new Uint8Array(80).fill(0xa5);
  eh.mem_write(object, objectBytes);
  eh.mem_write(cell, new Uint8Array(8).fill(0x5a));
  assert.deepEqual(eh.mem_read(object, 80), objectBytes);
});

check('aligned allocations stay aligned; failed realloc keeps old bytes', () => {
  const small = createSceneLibc({ memory: buffer, heapBase: 0x06700000, heapEnd: 0x06710000 });
  const eh = makeEngine(buffer);
  const mp = 0x07010000;
  assert.equal(call(small.handlers, 'posix_memalign', eh, mp, 256, 512), 0);
  const p = Number(new DataView(eh.mem_read(mp, 8).buffer).getBigUint64(0, true));
  assert.equal(p % 256, 0);
  eh.mem_write(p, new Uint8Array([9, 8, 7, 6]));
  assert.equal(call(small.handlers, 'realloc', eh, p, 0x20000000), 0, 'exhausted realloc fails');
  assert.deepEqual(eh.mem_read(p, 4), new Uint8Array([9, 8, 7, 6]), 'old bytes intact');
  small.free(p);
});

check('default heap spans 256 MiB and many blocks free without list growth', () => {
  const bigBuffer = new ArrayBuffer(0x18000000);
  const big = createSceneLibc({ memory: bigBuffer, heapBase: 0x06060000 });
  const s0 = big.stats();
  assert.ok(s0.heapEnd - s0.heapBase >= 0x10000000, 'at least 256 MiB');
  const ptrs = [];
  for (let i = 0; i < 1000; i++) ptrs.push(big.alloc(65536));
  assert.equal(big.stats().used, 1000);
  for (const p of ptrs) big.free(p);
  assert.equal(big.stats().used, 0);
  assert.equal(big.stats().freeBlocks, 0, 'holes coalesced / tail reclaimed');
  assert.equal(big.stats().cursor, s0.heapBase);
});

check('fopen truncates on w, rejects writes on r, and rejects write intent on assets', () => {
  const s = createSceneLibc({ memory: buffer, vfs, onLog: (m) => logs.push(m) });
  const eh = makeEngine(buffer);
  const p = 0x02a00000, mode = p + 0x100, data = p + 0x200;
  wstr(eh, p, 'Trunc.sav'); wstr(eh, mode, 'wb');
  const f = call(s.handlers, 'fopen', eh, p, mode);
  eh.mem_write(data, new Uint8Array(64).fill(7));
  assert.equal(call(s.handlers, 'fwrite', eh, data, 1, 64, f), 64);
  call(s.handlers, 'fclose', eh, f);

  wstr(eh, mode, 'wb');
  const f2 = call(s.handlers, 'fopen', eh, p, mode);
  assert.equal(call(s.handlers, 'ftell', eh, f2), 0);
  const back = p + 0x400;
  assert.equal(call(s.handlers, 'fread', eh, back, 1, 64, f2), 0, 'w truncated logical size');
  eh.mem_write(data, new Uint8Array([1, 2, 3, 4]));
  assert.equal(call(s.handlers, 'fwrite', eh, data, 1, 4, f2), 4);
  call(s.handlers, 'fclose', eh, f2);

  wstr(eh, mode, 'rb');
  const f3 = call(s.handlers, 'fopen', eh, p, mode);
  assert.ok(f3);
  assert.equal(call(s.handlers, 'fwrite', eh, data, 1, 1, f3), 0, 'r cannot write');
  assert.equal(call(s.handlers, 'ferror', eh, f3), 1);
  call(s.handlers, 'fclose', eh, f3);

  const a = s.stats().platformFiles;
  wstr(eh, p, shaderRel);
  for (const m of ['wb', 'ab', 'r+']) {
    wstr(eh, mode, m);
    assert.equal(call(s.handlers, 'fopen', eh, p, mode), 0, `asset rejects ${m}`);
  }
  assert.equal(s.stats().platformFiles, a, 'no platform file created for assets');
});

check('partial fread, EOF, r+ and append behave like native stdio', () => {
  const s = createSceneLibc({ memory: buffer });
  const eh = makeEngine(buffer);
  const p = 0x02b00000, mode = p + 0x100, data = p + 0x200;

  wstr(eh, p, 'Five.sav'); wstr(eh, mode, 'wb');
  let f = call(s.handlers, 'fopen', eh, p, mode);
  eh.mem_write(data, new Uint8Array([1, 2, 3, 4, 5]));
  call(s.handlers, 'fwrite', eh, data, 1, 5, f);
  call(s.handlers, 'fclose', eh, f);

  wstr(eh, mode, 'rb');
  f = call(s.handlers, 'fopen', eh, p, mode);
  const out = p + 0x400;
  assert.equal(call(s.handlers, 'fread', eh, out, 4, 2, f), 1, 'one complete item');
  assert.deepEqual(eh.mem_read(out, 5), new Uint8Array([1, 2, 3, 4, 5]), 'partial bytes copied');
  assert.equal(call(s.handlers, 'ftell', eh, f), 5);
  assert.equal(call(s.handlers, 'feof', eh, f), 1);
  assert.equal(call(s.handlers, 'fread', eh, out, 4, 2, f), 0);
  call(s.handlers, 'fclose', eh, f);

  wstr(eh, p, 'Missing.sav'); wstr(eh, mode, 'r+');
  assert.equal(call(s.handlers, 'fopen', eh, p, mode), 0, 'r+ needs an existing file');
  wstr(eh, p, 'Five.sav');
  f = call(s.handlers, 'fopen', eh, p, mode);
  assert.ok(f);
  assert.equal(call(s.handlers, 'fseek', eh, f, 1, 0), 0);
  eh.mem_write(data, new Uint8Array([0xaa, 0xbb]));
  assert.equal(call(s.handlers, 'fwrite', eh, data, 1, 2, f), 2, 'r+ writes in place');
  call(s.handlers, 'fclose', eh, f);
  wstr(eh, mode, 'rb');
  f = call(s.handlers, 'fopen', eh, p, mode);
  const checkBuf = p + 0x600;
  call(s.handlers, 'fread', eh, checkBuf, 1, 5, f);
  assert.deepEqual(eh.mem_read(checkBuf, 5), new Uint8Array([1, 0xaa, 0xbb, 4, 5]));
  call(s.handlers, 'fclose', eh, f);

  wstr(eh, mode, 'ab');
  f = call(s.handlers, 'fopen', eh, p, mode);
  assert.equal(call(s.handlers, 'fseek', eh, f, 0, 0), 0);
  eh.mem_write(data, new Uint8Array([0xcc]));
  assert.equal(call(s.handlers, 'fwrite', eh, data, 1, 1, f), 1);
  assert.equal(call(s.handlers, 'ftell', eh, f), 6, 'a appends despite fseek');
  call(s.handlers, 'fclose', eh, f);
});

check('sFBase wires stdin/stdout/stderr tokens without touching file map', () => {
  const base = 0x03000000;
  const s = createSceneLibc({ memory: buffer, sFBase: base, onLog: (m) => logs.push(m) });
  const eh = makeEngine(buffer);
  const before = s.stats().platformFiles;
  assert.equal(call(s.handlers, 'fgetc', eh, base), -1, 'stdin is readable but empty');
  assert.equal(call(s.handlers, 'feof', eh, base), 1);
  assert.equal(call(s.handlers, 'fputc', eh, 65, base), -1, 'stdin is not writable');
  assert.equal(call(s.handlers, 'ferror', eh, base), 1);
  const text = 0x02c00000;
  wstr(eh, text, 'trace');
  assert.equal(call(s.handlers, 'fputs', eh, text, base + 0x98), 0, 'stdout sink accepts writes');
  assert.equal(logs.some((l) => l.includes('[libc fputs stdout] trace')), true);
  assert.equal(s.stats().platformFiles, before);
});

check('sync/fsync/fdatasync flush open files, return 0, respect detached handles', () => {
  const data = new Map();
  const calls = [];
  const slog = [];
  const persist = {
    loadAll: () => [...data.entries()].map(([k, v]) => [k, v.slice()]),
    save: (p, bytes) => { const c = Uint8Array.from(bytes); calls.push(['save', p, c]); data.set(p, c); },
    delete: (p) => { calls.push(['delete', p]); data.delete(p); },
  };
  const lc = createSceneLibc({
    memory: buffer, heapBase: 0x06640000, heapEnd: 0x06650000, persist,
    now: () => NOW, onLog: (m) => slog.push(m),
  });
  const lh = lc.handlers;
  const le = makeEngine(buffer);
  assert.equal(typeof lh.sync, 'function', 'sync handler exists');
  assert.equal(typeof lh.fsync, 'function', 'fsync handler exists');
  assert.equal(typeof lh.fdatasync, 'function', 'fdatasync handler exists');
  // sync() with nothing open (and a stale garbage x0, as at pc 0x1cb3b4) is a no-op success
  assert.equal(call(lh, 'sync', le, 0xdeadbeef), 0);
  const a = 0x02530000, b = a + 0x100, payload = a + 0x200, mode = a + 0x300;
  const openWrite = (name, bytes) => {
    wstr(le, a, '/files/' + name); wstr(le, mode, 'wb');
    const f = call(lh, 'fopen', le, a, mode);
    assert.ok(f, 'open ' + name);
    le.mem_write(payload, bytes);
    assert.equal(call(lh, 'fwrite', le, payload, 1, bytes.length, f), bytes.length);
    return f;
  };
  const f1 = openWrite('Sync.sav', new Uint8Array([7, 7, 7]));
  const f2 = openWrite('Sync2.sav', new Uint8Array([8, 8]));
  calls.length = 0;
  // still open (no fclose/fflush): sync() must flush every open file
  assert.equal(call(lh, 'sync', le, 0xdeadbeef), 0, 'sync returns 0');
  assert.deepEqual(data.get('Sync.sav'), new Uint8Array([7, 7, 7]), 'sync flushed Sync.sav');
  assert.deepEqual(data.get('Sync2.sav'), new Uint8Array([8, 8]), 'sync flushed Sync2.sav');
  // fsync/fdatasync are the same durability point here and never fail on a bad fd
  calls.length = 0;
  le.mem_write(payload, new Uint8Array([9]));
  assert.equal(call(lh, 'fwrite', le, payload, 1, 1, f1), 1);
  assert.equal(call(lh, 'fsync', le, 99999), 0, 'fsync returns 0 for an unmapped fd');
  assert.deepEqual(data.get('Sync.sav'), new Uint8Array([7, 7, 7, 9]), 'fsync flushed the open file');
  assert.equal(call(lh, 'fdatasync', le, 99999), 0, 'fdatasync returns 0');
  assert.equal(slog.filter((l) => l === '[libc] sync()').length, 1, 'sync logs once');
  // detached handle: removed while open, sync must not resurrect the persisted key
  wstr(le, a, '/files/Sync.sav');
  assert.equal(call(lh, 'remove', le, a), 0);
  assert.ok(!data.has('Sync.sav'));
  calls.length = 0;
  assert.equal(call(lh, 'sync', le), 0);
  assert.ok(!calls.some((x) => x[0] === 'save' && x[1] === 'Sync.sav'), 'sync does not resurrect a detached handle');
  assert.ok(!data.has('Sync.sav'));
  assert.equal(call(lh, 'fclose', le, f1), 0);
  assert.equal(call(lh, 'fclose', le, f2), 0);
});

console.log('validate_scene_libc: ALL CHECKS PASSED');
