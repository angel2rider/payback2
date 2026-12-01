#!/usr/bin/env node
/** Node validation for relocate.mjs and asset_vfs.mjs (no browser needed). */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyRelocations, parseElf64, ORACLE_GOT_SLOTS,
  R_AARCH64_ABS64, R_AARCH64_GLOB_DAT, R_AARCH64_JUMP_SLOT, R_AARCH64_RELATIVE,
} from './relocate.mjs';
import { loadAndRelocate, readElfBindings } from './elf_loader.mjs';
import {
  AssetVFS, BOOTSTRAP_ASSETS, normalizePath, fetchAssetsFromManifest,
} from './asset_vfs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const elfPath = path.join(root, 'web', 'engine', 'libpayback2.so');
const elfBytes = new Uint8Array(fs.readFileSync(elfPath));
const elf = parseElf64(elfBytes);
const dv = elf.view;

async function check(name, fn) {
  await fn();
  console.log(`PASS ${name}`);
}

// --- 1. Oracle-hole table must mirror the Unicorn worker exactly -----------
await check('oracle GOT table matches wasm_engine_worker.js', () => {
  const src = fs.readFileSync(path.join(root, 'web', 'wasm_engine_worker.js'), 'utf8');
  const block = src.slice(src.indexOf('const oracleHoles = ['), src.indexOf('];', src.indexOf('const oracleHoles = [')));
  const re = /\{\s*off:\s*(0x[0-9a-fA-F]+),\s*sym:\s*"([^"]+)"\s*\}/g;
  const expected = [];
  for (const m of block.matchAll(re)) expected.push([Number(m[1]), m[2]]);
  assert.equal(expected.length, ORACLE_GOT_SLOTS.length, 'oracle hole count');
  for (let i = 0; i < expected.length; i++) {
    assert.deepEqual(ORACLE_GOT_SLOTS[i], expected[i], `oracle hole #${i}`);
  }
});

// --- 2. Apply relocations to a fake ArrayBuffer ----------------------------
let maxOffset = 0;
for (const sec of elf.relaSections) {
  for (let ro = Number(sec.offset); ro + 24 <= Number(sec.offset) + Number(sec.size); ro += Number(sec.entsize) || 24) {
    maxOffset = Math.max(maxOffset, Number(dv.getBigUint64(ro, true)));
  }
}
const memoryBytes = new ArrayBuffer(Math.max(0x100000, maxOffset + 0x10000));
const mem = new Uint8Array(memoryBytes);
mem.fill(0xaa); // sentinel: untouched slots stay 0xaaaaaaaaaaaaaaaa
const out = new DataView(memoryBytes);
const SENTINEL = 0xaaaaaaaaaaaaaaaan;

const assigned = new Map();
function resolver(name) {
  if (!assigned.has(name)) assigned.set(name, 0x07000000 + (assigned.size + 1) * 0x100);
  return assigned.get(name);
}

const stats = applyRelocations(memoryBytes, elfBytes, 0, resolver);
await check('relocation counters are plausible', () => {
  assert.ok(stats.relative > 3000, `RELATIVE=${stats.relative}`);
  assert.ok(stats.abs64 > 0, `ABS64=${stats.abs64}`);
  assert.ok(stats.globDat > 100, `GLOB_DAT=${stats.globDat}`);
  assert.ok(stats.jumpSlot > 1000, `JUMP_SLOT=${stats.jumpSlot}`);
  assert.equal(stats.failed, 0, `failed writes=${stats.failed}`);
  console.log(`     stats: ${JSON.stringify(stats)}`);
});

await check('known GOT slots resolved through the resolver', () => {
  for (const [addr, name] of [
    [0x38fd10, 'glDrawArrays'],
    [0x38fd30, 'glDrawElements'],
    [0x38fb08, 'gettimeofday'], // PairIP oracle hole: no .rela entry
    [0x38fa80, 'AAssetManager_open'],
  ]) {
    const got = out.getBigUint64(addr, true);
    assert.notEqual(got, 0n, `${name} @ 0x${addr.toString(16)} is zero`);
    assert.equal(got, BigInt(resolver(name)), `${name} @ 0x${addr.toString(16)}`);
  }
});

await check('R_AARCH64_RELATIVE writes base + addend', () => {
  let checked = 0;
  for (const sec of elf.relaSections) {
    for (let ro = Number(sec.offset); ro + 24 <= Number(sec.offset) + Number(sec.size); ro += Number(sec.entsize) || 24) {
      const info = dv.getBigUint64(ro + 8, true);
      if (Number(info & 0xffffffffn) !== R_AARCH64_RELATIVE) continue;
      const addr = Number(dv.getBigUint64(ro, true));
      const addend = dv.getBigInt64(ro + 16, true);
      assert.equal(out.getBigUint64(addr, true), BigInt.asUintN(64, addend),
        `RELATIVE @ 0x${addr.toString(16)}`);
      if (++checked >= 8) return;
    }
  }
  assert.ok(checked > 0);
});

await check('defined-symbol relocations write S + A', () => {
  let checked = 0;
  for (const sec of elf.relaSections) {
    for (let ro = Number(sec.offset); ro + 24 <= Number(sec.offset) + Number(sec.size); ro += Number(sec.entsize) || 24) {
      const info = dv.getBigUint64(ro + 8, true);
      const rtype = Number(info & 0xffffffffn);
      const symidx = Number(info >> 32n);
      if (![R_AARCH64_ABS64, R_AARCH64_GLOB_DAT, R_AARCH64_JUMP_SLOT].includes(rtype) || !symidx) continue;
      const sym = elf.symbol(symidx);
      if (!sym || sym.shndx === 0) continue;
      const addr = Number(dv.getBigUint64(ro, true));
      const addend = dv.getBigInt64(ro + 16, true);
      const expected = sym.shndx === 0xfff1 ? sym.value + addend : sym.value + addend; // base = 0
      assert.equal(out.getBigUint64(addr, true), BigInt.asUintN(64, expected),
        `${sym.name} @ 0x${addr.toString(16)}`);
      if (++checked >= 8) return;
    }
  }
  assert.ok(checked > 0);
});

await check('STN_UNDEF symbol relocations leave their slots untouched', () => {
  // RELATIVE entries legitimately carry symidx 0 and must be applied; only
  // ABS64/GLOB_DAT/JUMP_SLOT with symidx 0 are skipped (no name, no value).
  const skipped = [];
  const counts = new Map();
  for (const sec of elf.relaSections) {
    for (let ro = Number(sec.offset); ro + 24 <= Number(sec.offset) + Number(sec.size); ro += Number(sec.entsize) || 24) {
      const info = dv.getBigUint64(ro + 8, true);
      const addr = Number(dv.getBigUint64(ro, true));
      counts.set(addr, (counts.get(addr) || 0) + 1);
      const rtype = Number(info & 0xffffffffn);
      if (info >> 32n === 0n && [R_AARCH64_ABS64, R_AARCH64_GLOB_DAT, R_AARCH64_JUMP_SLOT].includes(rtype)) {
        skipped.push(addr);
      }
    }
  }
  let checked = 0;
  for (const addr of skipped) {
    if (counts.get(addr) !== 1) continue; // another relocation legitimately owns the slot
    assert.equal(out.getBigUint64(addr, true), SENTINEL,
      `STN_UNDEF slot @ 0x${addr.toString(16)} was written`);
    checked++;
  }
  console.log(`     checked ${checked} STN_UNDEF slots (of ${skipped.length} total)`);
});

await check('address-keyed alias maps work as name resolvers', () => {
  const alias = JSON.parse(fs.readFileSync(path.join(here, 'alias_map.json'), 'utf8'));
  const memAlias = new ArrayBuffer(0x3a0000);
  applyRelocations(memAlias, elfBytes, 0, alias);
  const d = new DataView(memAlias);
  assert.equal(d.getBigUint64(0x38f928, true), 0x378700n, 'sprintf oracle hole');
  assert.equal(d.getBigUint64(0x38f988, true), 0x3787c0n, 'pthread_mutex_lock oracle hole');
  assert.equal(d.getBigUint64(0x38fd10, true), 0n, 'unknown imports stay zero');
});

await check('bare-hex symbol maps work as name resolvers', () => {
  const memMap = new ArrayBuffer(0x3a0000);
  applyRelocations(memMap, elfBytes, 0, { '378ed0': 'glDrawArrays' });
  assert.equal(new DataView(memMap).getBigUint64(0x38fd10, true), 0x378ed0n);
});

await check('scene ELF bindings resolve exact PLTs, imported data and all nine constructors', () => {
  const { pltAliases, imports } = readElfBindings(elfBytes);
  const resolver = new Map();
  let nextData = 0x02890000;
  for (const { name, data, got, plt } of imports) {
    if (data) {
      resolver.set(name, nextData);
      nextData += 0x200;
    } else if (plt !== undefined || !resolver.has(name)) {
      resolver.set(name, plt ?? got);
    }
  }
  assert.equal(pltAliases['0x378930'], 'pthread_create');
  assert.equal(pltAliases['0x378850'], 'android_app_swap_input_buffers');
  assert.equal(pltAliases['0x37ac40'], 'GameActivity_onCreate');
  assert.equal(pltAliases['0x37ad90'], '__emutls_get_address');

  const memory = new WebAssembly.Memory({ initial: 0x250 });
  const { dv, constructors, reloc, segments } = loadAndRelocate({ memory, elfBytes, resolver });
  assert.equal(segments.length, 7);
  assert.deepEqual(constructors, [0x3741d4, 0x374458, 0x129274, 0x12d1f0, 0x305430,
    0x317a1c, 0x321560, 0x33d248, 0x34a1cc]);
  assert.equal(reloc.unresolved, 0);
  assert.equal(reloc.failed, 0);
  assert.equal(dv.getBigUint64(0x38fa40, true), 0x378930n); // pthread_create
  assert.equal(dv.getBigUint64(0x390bc8, true), 0x31f290n); // defined GameActivity_onCreate
  assert.equal(dv.getBigUint64(0x390c70, true), 0x373eacn); // defined __emutls_get_address
  assert.equal(dv.getBigUint64(0x38f780, true), 0x37ce80n); // __cxa_thread_atexit_impl
  assert.equal(dv.getBigUint64(0x38f778, true), BigInt(resolver.get('__sF')));
  assert.equal(dv.getBigUint64(0x24b8000, true), BigInt(resolver.get('ExecuteProgram')));
});

// --- 2b. Synthetic ELF: symidx 0 / SHN_UNDEF / SHN_ABS / non-zero base -----
function makeSyntheticElf() {
  const shoff = 0x100, dynsymOff = 0x200, dynstrOff = 0x300, relaOff = 0x400;
  const buf = new ArrayBuffer(0x500);
  const u8 = new Uint8Array(buf), d = new DataView(buf);
  u8.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  d.setUint16(0x10, 3, true); d.setUint16(0x12, 183, true);
  d.setBigUint64(0x28, BigInt(shoff), true);
  d.setUint16(0x3a, 64, true); d.setUint16(0x3c, 4, true); d.setUint16(0x3e, 0, true);
  const section = (i, type, off, size, link, entsize) => {
    const o = shoff + i * 64;
    d.setUint32(o + 4, type, true);
    d.setBigUint64(o + 0x18, BigInt(off), true);
    d.setBigUint64(o + 0x20, BigInt(size), true);
    d.setUint32(o + 0x28, link, true);
    d.setBigUint64(o + 0x38, BigInt(entsize), true);
  };
  const strings = ['\0missing_sym\0abs_sym\0defined_sym\0'];
  const s = strings[0];
  const nm = (name) => s.indexOf(name);
  u8.set(new TextEncoder().encode(s), dynstrOff);
  section(1, 11, dynsymOff, 4 * 24, 2, 24);
  section(2, 3, dynstrOff, s.length, 0, 0);
  section(3, 4, relaOff, 5 * 24, 1, 24);
  const sym = (idx, nameOff, shndx, value) => {
    const o = dynsymOff + idx * 24;
    d.setUint32(o, nameOff, true);
    d.setUint16(o + 6, shndx, true);
    d.setBigUint64(o + 8, BigInt(value), true);
  };
  sym(1, nm('missing_sym'), 0, 0);        // SHN_UNDEF import
  sym(2, nm('abs_sym'), 0xfff1, 0x1234);  // SHN_ABS
  sym(3, nm('defined_sym'), 5, 0x2222);   // ordinary defined symbol
  const rel = (i, addr, type, symidx, addend) => {
    const o = relaOff + i * 24;
    d.setBigUint64(o, BigInt(addr), true);
    d.setBigUint64(o + 8, (BigInt(symidx) << 32n) | BigInt(type), true);
    d.setBigInt64(o + 16, BigInt(addend), true);
  };
  rel(0, 0x1000, R_AARCH64_GLOB_DAT, 0, 0);
  rel(1, 0x1008, R_AARCH64_JUMP_SLOT, 1, 7);
  rel(2, 0x1010, R_AARCH64_ABS64, 2, 3);
  rel(3, 0x1018, R_AARCH64_GLOB_DAT, 3, 1);
  rel(4, 0x1020, R_AARCH64_RELATIVE, 0, 0x55);
  return buf;
}

await check('synthetic ELF handles STN_UNDEF, SHN_UNDEF, SHN_ABS and base bias', () => {
  const synthetic = makeSyntheticElf();
  const mem2 = new ArrayBuffer(0x3000);
  const u2 = new Uint8Array(mem2); u2.fill(0xaa);
  const d2 = new DataView(mem2);
  const st = applyRelocations(mem2, synthetic, 0x1000, () => 0x7000, { oracleHoles: false });
  // target address = base + r_offset
  assert.equal(d2.getBigUint64(0x2000, true), 0xaaaaaaaaaaaaaaaan, 'symidx 0 must be skipped');
  assert.equal(d2.getBigUint64(0x2008, true), 0x7007n, 'undefined JUMP_SLOT = resolver + A');
  assert.equal(d2.getBigUint64(0x2010, true), 0x1237n, 'SHN_ABS = S + A (no base)');
  assert.equal(d2.getBigUint64(0x2018, true), 0x3223n, 'defined GLOB_DAT = base + S + A');
  assert.equal(d2.getBigUint64(0x2020, true), 0x1055n, 'RELATIVE with symidx 0 = base + A');
  assert.equal(st.unresolved, 0);

  const mem3 = new ArrayBuffer(0x3000);
  const st3 = applyRelocations(mem3, synthetic, 0, null, { oracleHoles: false });
  assert.equal(new DataView(mem3).getBigUint64(0x1008, true), 7n, 'default resolver is 0');
  assert.equal(st3.unresolved, 1);
});

// --- 3. Asset VFS against a real shader file ------------------------------
const shaderRel = 'Data/Shaders/Glyph_Vertex.glsl';
const shaderBytes = new Uint8Array(fs.readFileSync(path.join(root, 'web', 'assets', shaderRel)));
const vfs = new AssetVFS();
vfs.registerAsset(shaderRel, shaderBytes);

await check('VFS opens, reads and seeks a real shader', () => {
  assert.equal(vfs.count, 1);
  const h = vfs.open('/assets/' + shaderRel);
  assert.notEqual(h, 0);
  assert.equal(vfs.length(h), shaderBytes.length);
  assert.equal(vfs.remaining(h), shaderBytes.length);
  const dst = new Uint8Array(shaderBytes.length + 32);
  assert.equal(vfs.read(h, dst, shaderBytes.length + 32), shaderBytes.length);
  assert.deepEqual(dst.subarray(0, shaderBytes.length), shaderBytes);
  assert.equal(vfs.remaining(h), 0);
  assert.equal(vfs.seek(h, 4, 0), 4);
  const part = new Uint8Array(8);
  assert.equal(vfs.read(h, part, 8), 8);
  assert.deepEqual(part, shaderBytes.subarray(4, 12));
  assert.equal(vfs.seek(h, -4, 2), shaderBytes.length - 4);
  assert.deepEqual(vfs.getBuffer(h), shaderBytes);
  assert.equal(vfs.close(h), 0);
  assert.equal(vfs.open(shaderRel.replace(/.*\//, '')), 0, 'unknown path must fail');
});

await check('VFS readToWasm writes through an engine-like object', () => {
  const target = new Uint8Array(0x2000);
  const engine = { mem_write(addr, bytes) { target.set(bytes, Number(addr)); } };
  const h = vfs.open(shaderRel);
  const n = vfs.readToWasm(engine, h, 0x1000, 24);
  assert.equal(n, 24);
  assert.deepEqual(target.subarray(0x1000, 0x1018), shaderBytes.subarray(0, 24));
  vfs.close(h);
});

await check('VFS owns its guest buffer until close, including the trailing NUL', () => {
  const heap = new Uint8Array(shaderBytes.length + 128).fill(0xff);
  const released = [];
  const buffered = new AssetVFS({ memory: heap });
  buffered.registerAsset(shaderRel, shaderBytes);
  let allocations = 0;
  buffered.setBufferAllocator((size) => {
    assert.equal(size, shaderBytes.length + 1);
    allocations++;
    return 32;
  }, (ptr) => released.push(ptr));
  const h = buffered.open(shaderRel);
  assert.equal(buffered.dataPointer(h), 32);
  assert.equal(buffered.dataPointer(h), 32);
  assert.equal(allocations, 1);
  assert.deepEqual(heap.subarray(32, 32 + shaderBytes.length), shaderBytes);
  assert.equal(heap[32 + shaderBytes.length], 0);
  assert.deepEqual(released, []);
  buffered.closeAll();
  assert.deepEqual(released, [32]);
  assert.equal(buffered.dataPointer(h), 0);
});

await check('VFS supports *.sav and path normalization', () => {
  assert.equal(normalizePath('/assets/Data/Shaders/Glyph_Vertex.glsl'), shaderRel);
  assert.equal(normalizePath('./files/Backup.sav'), 'Backup.sav');
  const h = vfs.open('/files/Backup.sav');
  assert.notEqual(h, 0);
  assert.equal(vfs.length(h), 0);
  assert.equal(vfs.read(h, new Uint8Array(8), 8), 0);
  vfs.close(h);
});

// --- 4. Manifest generation output ----------------------------------------
await check('scene.wasm compiles and exports the engine entry points', async () => {
  const mod = await WebAssembly.compile(fs.readFileSync(path.join(here, 'scene.wasm')));
  const names = WebAssembly.Module.exports(mod).map((e) => e.name);
  for (const fn of ['f_eceac', 'f_18b968', 'f_111b70', 'f_1119bc', 'f_111840',
                    'f_31c908', 'f_eb1f0', 'f_1160e4']) {
    assert.ok(names.includes(fn), `missing exported function ${fn}`);
  }
});

await check('asset_manifest.json covers bootstrap paths and real sizes', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(here, 'asset_manifest.json'), 'utf8'));
  assert.ok(Array.isArray(manifest) && manifest.length > 500);
  const byPath = new Map(manifest.map((e) => [e.path, e.size]));
  for (const rel of BOOTSTRAP_ASSETS.filter((p) => !p.endsWith('.sav'))) {
    assert.ok(byPath.has(rel), `manifest missing ${rel}`);
  }
  for (const rel of [shaderRel, 'Data/Additional/SoundData.dat']) {
    assert.equal(byPath.get(rel), fs.statSync(path.join(root, 'web', 'assets', rel)).size, rel);
  }
  // Exercise the browser helper with a disk-backed fetchFn (no browser).
  const sample = manifest.filter((e) => e.path.endsWith('.glsl')).slice(0, 2);
  const fetched = await fetchAssetsFromManifest(sample, {
    vfs: new AssetVFS(),
    baseUrl: 'file://assets/',
    fetchFn: async (url) => {
      const rel = url.slice('file://assets/'.length);
      const bytes = fs.readFileSync(path.join(root, 'web', 'assets', rel));
      return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
    },
  });
  assert.equal(fetched.count, sample.length);
  for (const entry of sample) assert.equal(fetched.length(fetched.open(entry.path)), entry.size);
});

console.log('validate_reloc: ALL CHECKS PASSED');
