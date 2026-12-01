/** ELF64 loader + constructor discovery for the translated engine.
 *
 * The binary is linked at vaddr 0, so PT_LOAD p_vaddr is also the guest address.
 * Unlike the earlier inline loaders this maps p_memsz (not just p_filesz),
 * zero-fills .bss, validates the destination, and reads .init_array *after*
 * relocations (the on-disk entries are zero; R_AARCH64_RELATIVE fills them,
 * exactly as port/src/elf_load.c pb_finish() observes).
 *
 * Browser-safe: no node: imports.
 */
import { applyRelocations, ORACLE_GOT_SLOTS, parseElf64 } from "./relocate.mjs";

const PT_LOAD = 1;
const SHT_INIT_ARRAY = 14;
const STT_OBJECT = 1;
const MAX_LOAD = 0x100000000;

function asBytes(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new TypeError("elfBytes must be an ArrayBuffer or typed-array view");
}

/** @returns {{segments:Array, initArray:number[], entry:bigint, dv:DataView}} */
export function loadElfSegments(memory, elfBytes, options = {}) {
  const elf = asBytes(elfBytes);
  const dv = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
  if (elf.length < 64 || dv.getUint32(0, true) !== 0x464c457f ||
      dv.getUint8(4) !== 2 || dv.getUint8(5) !== 1) {
    throw new Error("not a little-endian ELF64 image");
  }
  const memView = new Uint8Array(memory.buffer, memory.byteOffset ?? 0, memory.byteLength);
  const memDv = memory instanceof DataView
    ? memory
    : new DataView(memView.buffer, memView.byteOffset, memView.byteLength);

  const phoff = Number(dv.getBigUint64(0x20, true));
  const phentsize = dv.getUint16(0x36, true);
  const phnum = dv.getUint16(0x38, true);
  const segments = [];
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phentsize;
    if (o + phentsize > elf.length || dv.getUint32(o, true) !== PT_LOAD) continue;
    const off = Number(dv.getBigUint64(o + 0x08, true));
    const va = Number(dv.getBigUint64(o + 0x10, true));
    const filesz = Number(dv.getBigUint64(o + 0x20, true));
    const memsz = Number(dv.getBigUint64(o + 0x28, true));
    if (!Number.isSafeInteger(va) || !Number.isSafeInteger(memsz) ||
        va < 0 || memsz < filesz || va + memsz > MAX_LOAD) {
      throw new Error(`invalid PT_LOAD #${i}: va=0x${va.toString(16)} memsz=${memsz}`);
    }
    if (va + memsz > memView.length) {
      throw new Error(`PT_LOAD #${i} (0x${va.toString(16)}..0x${(va + memsz).toString(16)}) ` +
        `does not fit in ${memView.length} bytes of linear memory`);
    }
    if (off + filesz > elf.length) {
      throw new Error(`PT_LOAD #${i} file range out of bounds`);
    }
    memView.set(elf.subarray(off, off + filesz), va);
    if (memsz > filesz) memView.fill(0, va + filesz, va + memsz);
    segments.push({ index: i, offset: off, vaddr: va, filesz, memsz, end: va + memsz });
  }
  if (!segments.length) throw new Error("ELF has no PT_LOAD segments");

  // Guest NULL dereferences must read zero, not the ELF header at vaddr 0.
  if (options.zeroNullPage !== false) memView.fill(0, 0, Math.min(0x1000, memView.length));

  return { segments, dv: memDv, elf, entry: dv.getBigUint64(0x18, true) };
}

/** Locate .init_array (section headers survive in this binary). */
export function findInitArray(elfBytes) {
  const elf = asBytes(elfBytes);
  const dv = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
  const shoff = Number(dv.getBigUint64(0x28, true));
  const shentsize = dv.getUint16(0x3a, true);
  const shnum = dv.getUint16(0x3c, true);
  const shstrndx = dv.getUint16(0x3e, true);
  if (!shoff || !shentsize || !shnum || shstrndx >= shnum) return null;
  const sh = (i) => shoff + i * shentsize;
  const strOff = Number(dv.getBigUint64(sh(shstrndx) + 0x18, true));
  for (let i = 0; i < shnum; i++) {
    const o = sh(i);
    const nameOff = dv.getUint32(o, true);
    let name = "";
    for (let p = strOff + nameOff; p < elf.length && p < strOff + nameOff + 64; p++) {
      if (!elf[p]) break;
      name += String.fromCharCode(elf[p]);
    }
    const type = dv.getUint32(o + 4, true);
    if (name !== ".init_array" && type !== SHT_INIT_ARRAY) continue;
    const addr = Number(dv.getBigUint64(o + 0x10, true));
    const size = Number(dv.getBigUint64(o + 0x20, true));
    return { addr, count: Math.floor(size / 8), section: name };
  }
  return null;
}

/** Read relocated ctor addresses from guest memory. */
export function readConstructors(dv, elfBytes) {
  const info = findInitArray(elfBytes);
  if (!info) return [];
  const out = [];
  for (let i = 0; i < info.count; i++) {
    const addr = Number(dv.getBigUint64(info.addr + i * 8, true));
    if (addr) out.push(addr);
  }
  return out;
}

/** Recover PLT aliases and identify each external function or data slot.
 * The Android image's relocation list omits some GOT slots, so each PLT must
 * be matched by its encoded GOT address rather than its position in the list.
 */
export function readElfBindings(elfBytes, extraGotNames = Object.fromEntries(ORACLE_GOT_SLOTS)) {
  const elf = parseElf64(elfBytes);
  const dv = elf.view;
  const slots = new Map();
  for (const [got, name] of Object.entries(extraGotNames)) {
    if (name) slots.set(Number(got), { name, defined: false, data: false });
  }
  for (const section of elf.relaSections) {
    const start = Number(section.offset);
    const end = Math.min(dv.byteLength, start + Number(section.size));
    const stride = Number(section.entsize) || 24;
    if (stride < 24) continue;
    for (let off = start; off + 24 <= end; off += stride) {
      const sym = elf.symbol(Number(dv.getBigUint64(off + 8, true) >> 32n));
      if (!sym?.name) continue;
      const got = Number(dv.getBigUint64(off, true));
      slots.set(got, { name: sym.name, defined: sym.shndx !== 0, data: sym.type === STT_OBJECT });
    }
  }
  const pltAliases = {};
  const pltByGot = new Map();
  for (const section of elf.sections) {
    if (section.name !== ".plt" && section.name !== ".plt.sec") continue;
    const start = Number(section.offset);
    const end = Math.min(dv.byteLength, start + Number(section.size));
    for (let off = start; off + 16 <= end; off += 16) {
      const w0 = dv.getUint32(off, true);
      const w1 = dv.getUint32(off + 4, true);
      const tail = dv.getUint32(off + 12, true);
      if (((w0 & 0x9f00001f) >>> 0) !== 0x90000010 ||
          ((w1 & 0xffc003ff) >>> 0) !== 0xf9400211 || tail !== 0xd61f0220) continue;
      const pc = Number(section.addr) + off - start;
      const immlo = (w0 >> 29) & 3;
      const immhi = (w0 >> 5) & 0x7ffff;
      let imm = (immhi << 2) | immlo;
      if (imm & 0x100000) imm -= 0x200000;
      const page = pc - (pc % 4096) + imm * 4096;
      const got = page + (((w1 >> 10) & 0xfff) << 3);
      const slot = slots.get(got);
      if (!slot) continue;
      pltAliases["0x" + pc.toString(16)] = slot.name;
      if (!pltByGot.has(got)) pltByGot.set(got, pc);
    }
  }
  const imports = [];
  for (const [got, slot] of slots) {
    if (!slot.defined) imports.push({ name: slot.name, data: slot.data, got, plt: pltByGot.get(got) });
  }
  return { pltAliases, imports };
}

export function buildPltAliases(elfBytes, extraGotNames = {}) {
  return readElfBindings(elfBytes, extraGotNames).pltAliases;
}

/** Map + relocate + return diagnostics.  Throws on an unmapped segment. */
export function loadAndRelocate({ memory, elfBytes, symbolMap = {}, aliasMap = {},
  resolver = { ...symbolMap, ...aliasMap }, base = 0, options = {} }) {
  const loaded = loadElfSegments(memory, elfBytes, options);
  const reloc = applyRelocations(loaded.dv, loaded.elf, base, resolver);
  return { ...loaded, reloc, constructors: readConstructors(loaded.dv, elfBytes) };
}
