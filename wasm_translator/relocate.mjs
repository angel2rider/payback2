/**
 * ELF64 little-endian dynamic relocations for the static AArch64 -> WASM port.
 *
 * Browser-safe ES module: no `node:` imports, no filesystem access. The caller
 * supplies the ELF bytes (fetched from ../engine/libpayback2.so) and a writable
 * WASM linear-memory view. Addresses are raw ELF virtual addresses: the
 * translator maps PT_LOAD at vaddr == linear-memory offset, so the load bias
 * (`base`) defaults to 0. Pass a non-zero bias when using a relocated image.
 *
 * Mirrors web/wasm_engine_worker.js::loadElfAndRelocate (Unicorn) but writes
 * through an abstract memory writer instead of engine.mem_write():
 *   - R_AARCH64_RELATIVE (1027): base + addend
 *   - R_AARCH64_ABS64    (257):  S + A (undefined -> resolver(name) + A)
 *   - R_AARCH64_GLOB_DAT (1025): S + A
 *   - R_AARCH64_JUMP_SLOT(1026): S + A
 * plus the 126 "PairIP oracle hole" GOT slots the worker seeds by symbol name
 * (e.g. gettimeofday at 0x38fb08, which has no .rela entry). Those are written
 * only when the resolver returns a non-zero address; relocations are applied
 * afterwards so they always win on overlap, exactly as in the worker.
 */

export const R_AARCH64_ABS64 = 257;
export const R_AARCH64_GLOB_DAT = 1025;
export const R_AARCH64_JUMP_SLOT = 1026;
export const R_AARCH64_RELATIVE = 1027;

const SHT_SYMTAB = 2;
const SHT_RELA = 4;
const SHT_DYNSYM = 11;
const SHN_UNDEF = 0;
const SHN_ABS = 0xfff1;
const U64_MASK = 0xffffffffffffffffn;

/** (GOT offset, symbol name) pairs recovered from the Unicorn worker. */
export const ORACLE_GOT_SLOTS = [
  [0x38f928, "sprintf"], [0x38f930, "puts"],
  [0x38f940, "__memset_aarch64"], [0x38f948, "realloc"],
  [0x38f950, "malloc"], [0x38f958, "free"],
  [0x38f960, "__memcpy_aarch64_simd"], [0x38f968, "strdup"],
  [0x38f980, "strncpy"], [0x38f988, "pthread_mutex_lock"],
  [0x38f990, "pthread_mutex_unlock"], [0x38f9a8, "exit"],
  [0x38f9f8, "usleep"], [0x38fa38, "time"],
  [0x38fa40, "pthread_create"], [0x38fa48, "pthread_detach"],
  [0x38fa50, "fopen"], [0x38fa58, "ftell"],
  [0x38fa60, "fseek"], [0x38fa68, "fread"],
  [0x38fa70, "fclose"], [0x38fa78, "remove"],
  [0x38faa8, "fscanf"], [0x38faf0, "fwrite"],
  [0x38fb00, "rename"], [0x38fb08, "gettimeofday"],
  [0x38fb10, "rand"], [0x38fb18, "strcat"],
  [0x38fb20, "snprintf"], [0x38fb28, "pthread_mutex_trylock"],
  [0x38fb78, "pthread_attr_init"], [0x38fb80, "pthread_cond_wait"],
  [0x38fb88, "__memcmp_aarch64"], [0x38fba0, "calloc"],
  [0x38fba8, "pthread_cond_signal"], [0x38fbb0, "arc4random"],
  [0x38fc88, "strstr"], [0x38fd60, "pthread_join"],
  [0x38fd90, "sched_yield"], [0x38fdb0, "wcslen"],
  [0x38fdb8, "strcspn"], [0x38fdc0, "atoi"],
  [0x38fe18, "strtok"], [0x38fe20, "strcasecmp"],
  [0x38ff78, "wcscpy"], [0x390010, "wcscmp"],
  [0x390050, "qsort"], [0x390078, "pthread_mutexattr_init"],
  [0x390080, "pthread_mutexattr_settype"], [0x390088, "pthread_mutex_init"],
  [0x3900c8, "sleep"], [0x3900d8, "srand"],
  [0x3900e0, "nice"], [0x3900f0, "sync"],
  [0x390100, "__memcpy_aarch64_simd"], [0x390108, "pthread_self"],
  [0x390110, "pthread_getschedparam"], [0x390118, "pthread_attr_setdetachstate"],
  [0x390c90, "fcntl"], [0x390c98, "pipe"],
  [0x390ca0, "read"], [0x390ca8, "strerror"],
  [0x390cb0, "write"], [0x390cd0, "strtoll"],
  [0x390d08, "abort"], [0x390d20, "pthread_cond_broadcast"],
  [0x390d28, "pthread_cond_destroy"], [0x390d30, "pthread_cond_init"],
  [0x390d38, "pthread_mutex_destroy"], [0x3914d0, "send"],
  [0x3914e0, "getaddrinfo"], [0x3914e8, "freeaddrinfo"],
  [0x3914f0, "recv"], [0x3914f8, "setsockopt"],
  [0x391500, "ioctl"], [0x391568, "select"],
  [0x3919e8, "localtime"], [0x3919f0, "strftime"],
  [0x391b18, "strpbrk"], [0x391b98, "fflush"],
  [0x391ba0, "strtoull"], [0x391ba8, "strtod"],
  [0x391bb0, "strtof"], [0x391bb8, "strtol"],
  [0x391bc0, "swprintf"], [0x391bc8, "posix_memalign"],
  [0x391bd0, "pthread_rwlock_rdlock"], [0x391bd8, "wcstod"],
  [0x391be0, "wcstof"], [0x391be8, "wmemchr"],
  [0x391bf0, "pthread_mutexattr_destroy"], [0x391bf8, "wcstol"],
  [0x391c00, "openlog"], [0x391c08, "pthread_rwlock_unlock"],
  [0x391c10, "vasprintf"], [0x391c18, "sysconf"],
  [0x391c28, "vfprintf"], [0x391c30, "pthread_setspecific"],
  [0x391c38, "fprintf"], [0x391c40, "pthread_rwlock_wrlock"],
  [0x391c48, "closelog"], [0x391c50, "strtold"],
  [0x391c58, "android_set_abort_message"], [0x391c60, "strtoul"],
  [0x391c68, "pthread_key_delete"], [0x391c70, "pthread_getspecific"],
  [0x391c78, "fputc"], [0x391c80, "syslog"],
  [0x391c88, "pthread_key_create"], [0x391c90, "wcstoull"],
  [0x391c98, "getauxval"], [0x391ca0, "nanosleep"],
  [0x391ca8, "wcstold"], [0x391cb0, "wmemcmp"],
  [0x391cb8, "pthread_cond_timedwait"], [0x391cc0, "wcstoll"],
  [0x391cc8, "pthread_once"], [0x391cd0, "syscall"],
  [0x391cd8, "strerror_r"], [0x391ce0, "wcstoul"],
];

function elfView(bytes) {
  if (bytes instanceof ArrayBuffer) {
    return { u8: new Uint8Array(bytes), dv: new DataView(bytes) };
  }
  if (ArrayBuffer.isView(bytes)) {
    return {
      u8: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      dv: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    };
  }
  if (bytes && bytes.buffer instanceof ArrayBuffer) return elfView(bytes.buffer);
  throw new TypeError("elfBytes must be an ArrayBuffer or typed-array view");
}

function cString(u8, offset) {
  let end = offset;
  while (end < u8.length && u8[end] !== 0) end++;
  return new TextDecoder().decode(u8.subarray(offset, end));
}

/** Parse just enough ELF64-LE metadata to walk section headers and symbols. */
export function parseElf64(bytes) {
  const { u8, dv } = elfView(bytes);
  if (u8.length < 64 || u8[0] !== 0x7f || u8[1] !== 0x45 || u8[2] !== 0x4c || u8[3] !== 0x46) {
    throw new Error("not an ELF file");
  }
  if (u8[4] !== 2 || u8[5] !== 1) throw new Error("only ELF64 little-endian is supported");

  const shoff = Number(dv.getBigUint64(0x28, true));
  const shentsize = dv.getUint16(0x3a, true);
  const shnum = dv.getUint16(0x3c, true);
  const shstrndx = dv.getUint16(0x3e, true);
  if (!shoff || !shentsize || !shnum) throw new Error("ELF has no section headers");

  const at = (i) => shoff + i * shentsize;
  let names = new Uint8Array(0);
  if (shstrndx < shnum) {
    const noff = Number(dv.getBigUint64(at(shstrndx) + 0x18, true));
    const nsize = Number(dv.getBigUint64(at(shstrndx) + 0x20, true));
    names = u8.subarray(noff, noff + nsize);
  }

  const sections = [];
  for (let i = 0; i < shnum; i++) {
    const o = at(i);
    sections.push({
      index: i,
      name: shstrndx < shnum ? cString(names, dv.getUint32(o, true)) : "",
      type: dv.getUint32(o + 0x04, true),
      addr: dv.getBigUint64(o + 0x10, true),
      offset: dv.getBigUint64(o + 0x18, true),
      size: dv.getBigUint64(o + 0x20, true),
      link: dv.getUint32(o + 0x28, true),
      entsize: dv.getBigUint64(o + 0x38, true),
    });
  }

  const symSection = sections.find((s) => s.type === SHT_DYNSYM) ||
                     sections.find((s) => s.type === SHT_SYMTAB);
  let symbols = new Uint8Array(0);
  let strings = new Uint8Array(0);
  let symdv = null;
  if (symSection) {
    const so = Number(symSection.offset);
    const ss = Number(symSection.size);
    symbols = u8.subarray(so, so + ss);
    symdv = new DataView(symbols.buffer, symbols.byteOffset, symbols.byteLength);
    const strSection = sections[symSection.link];
    if (strSection) {
      const sto = Number(strSection.offset);
      strings = u8.subarray(sto, sto + Number(strSection.size));
    }
  }
  const symcount = Math.floor(symbols.length / 24);

  function symbolName(index) {
    if (index === 0 || index >= symcount || !symdv) return "";
    return cString(strings, symdv.getUint32(index * 24, true));
  }
  function symbol(index) {
    if (index === 0 || index >= symcount || !symdv) return null;
    return {
      name: symbolName(index),
      type: symdv.getUint8(index * 24 + 4) & 0x0f,
      shndx: symdv.getUint16(index * 24 + 6, true),
      value: symdv.getBigUint64(index * 24 + 8, true),
      size: symdv.getBigUint64(index * 24 + 16, true),
    };
  }

  const relaSections = sections.filter((s) => s.type === SHT_RELA &&
    (!s.name || s.name === ".rela.dyn" || s.name === ".rela.plt"));

  return { bytes: u8, view: dv, sections, relaSections, symSection, symbols, strings, symcount, symbolName, symbol };
}

/** Wrap the various memory shapes used by the demo as a 64-bit writer. */
function memoryWriter(memory) {
  if (memory instanceof DataView) {
    return (addr, value) => memory.setBigUint64(Number(addr), value & U64_MASK, true);
  }
  if (memory instanceof ArrayBuffer) {
    const dv = new DataView(memory);
    return (addr, value) => dv.setBigUint64(Number(addr), value & U64_MASK, true);
  }
  if (ArrayBuffer.isView(memory)) {
    const dv = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
    return (addr, value) => dv.setBigUint64(Number(addr), value & U64_MASK, true);
  }
  if (memory && typeof memory.mem_write === "function") {
    const scratch = new DataView(new ArrayBuffer(8));
    return (addr, value) => {
      scratch.setBigUint64(0, value & U64_MASK, true);
      if (memory.mem_write(Number(addr), new Uint8Array(scratch.buffer)) === false) {
        throw new RangeError(`relocation destination 0x${addr.toString(16)} is out of bounds`);
      }
    };
  }
  if (memory && memory.buffer instanceof ArrayBuffer) {
    const dv = new DataView(memory.buffer);
    return (addr, value) => dv.setBigUint64(Number(addr), value & U64_MASK, true);
  }
  throw new TypeError("memory must be an ArrayBuffer/typed view/DataView or an engine with mem_write");
}

function toBigInt(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string") {
    try { return BigInt(value); } catch { return 0n; }
  }
  return 0n;
}

function makeResolver(resolver) {
  if (typeof resolver === "function") return (name) => toBigInt(resolver(name));
  if (resolver instanceof Map) return (name) => toBigInt(resolver.get(name));
  if (resolver && typeof resolver === "object") {
    if (typeof resolver.resolve === "function") return (name) => toBigInt(resolver.resolve(name));
    if (resolver.symbols instanceof Map) return (name) => toBigInt(resolver.symbols.get(name));
    if (resolver.symbols) return (name) => toBigInt(resolver.symbols[name]);
    // The demo passes alias_map.json / symbol_map.json, which are keyed by
    // PLT address ("0x...") with symbol names as values. Invert that shape
    // so name -> address works without changing the caller.
    const reversed = new Map();
    for (const [key, value] of Object.entries(resolver)) {
      // symbol_map.json uses bare hex keys; alias_map.json uses "0x" keys.
      if (/^(?:0x)?[0-9a-f]+$/i.test(key) && typeof value === "string") {
        reversed.set(value, key.startsWith("0x") ? key : "0x" + key);
      }
    }
    if (reversed.size) return (name) => toBigInt(reversed.get(name) ?? resolver[name]);
    return (name) => toBigInt(resolver[name]);
  }
  return () => 0n;
}

/**
 * Apply ELF dynamic relocations into WASM linear memory.
 *
 * @param {ArrayBuffer|ArrayBufferView|DataView|{mem_write:Function}} memory
 * @param {ArrayBuffer|ArrayBufferView} elfBytes
 * @param {number|bigint} base load bias (0 for the translator's raw vaddrs)
 * @param {Function|Map|Object} [resolver] import-name -> guest address; default 0.
 *   Address-keyed maps (alias_map.json / symbol_map.json, "0x..." -> name) are
 *   inverted automatically.
 * @returns {{relative:number,abs64:number,globDat:number,jumpSlot:number,
 *            oracle:number,defined:number,unresolved:number,skipped:number,
 *            failed:number,total:number}}
 */
export function applyRelocations(memory, elfBytes, base = 0, resolver = null, options = {}) {
  if (base && typeof base === "object") {
    options = base;
    resolver = base.resolver ?? options.resolver ?? null;
    base = base.base ?? 0;
  }
  const bias = toBigInt(base);
  const resolve = makeResolver(resolver ?? options.resolver ?? null);
  const write = memoryWriter(memory);
  const elf = parseElf64(elfBytes);
  const stats = {
    relative: 0, abs64: 0, globDat: 0, jumpSlot: 0, oracle: 0,
    defined: 0, unresolved: 0, skipped: 0, failed: 0, total: 0,
  };

  function put(addr, value) {
    stats.total++;
    try { write(bias + BigInt(addr), BigInt(value)); }
    catch { stats.failed++; }
  }

  // Oracle holes first (as the worker does); real relocations override them.
  if (options.oracleHoles !== false) {
    for (const [off, name] of ORACLE_GOT_SLOTS) {
      const address = resolve(name);
      if (!address) continue; // no shim -> leave the slot untouched
      put(off, address);
      stats.oracle++;
    }
  }

  for (const sec of elf.relaSections) {
    const size = Number(sec.size);
    const entsize = Number(sec.entsize) || 24;
    if (entsize < 24) continue;
    const dv = elf.view;
    const start = Number(sec.offset);
    for (let ro = start; ro + 24 <= start + size; ro += entsize) {
      const rOffset = dv.getBigUint64(ro, true);
      const rInfo = dv.getBigUint64(ro + 8, true);
      const rAddend = dv.getBigInt64(ro + 16, true);
      const rType = Number(rInfo & 0xffffffffn);
      const symidx = Number(rInfo >> 32n);

      if (rType === R_AARCH64_RELATIVE) {
        put(rOffset, bias + rAddend);
        stats.relative++;
        continue;
      }
      if (rType !== R_AARCH64_ABS64 && rType !== R_AARCH64_GLOB_DAT && rType !== R_AARCH64_JUMP_SLOT) {
        stats.skipped++;
        continue;
      }
      if (rType === R_AARCH64_ABS64) stats.abs64++;
      else if (rType === R_AARCH64_GLOB_DAT) stats.globDat++;
      else stats.jumpSlot++;

      // STN_UNDEF (symidx 0) has no name and no value: leave the slot as-is.
      if (symidx === 0 || symidx >= elf.symcount) { stats.skipped++; continue; }
      const sym = elf.symbol(symidx);
      if (!sym) { stats.skipped++; continue; }

      if (sym.shndx !== SHN_UNDEF) {
        const s = sym.shndx === SHN_ABS ? sym.value : bias + sym.value;
        put(rOffset, s + rAddend);
        stats.defined++;
      } else {
        const address = resolve(sym.name || elf.symbolName(symidx));
        if (!address) stats.unresolved++;
        put(rOffset, address + rAddend);
      }
    }
  }
  return stats;
}

export default applyRelocations;
