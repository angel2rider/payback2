/**
 * Bounded libc layer for the statically translated Payback 2 scene.
 *
 * Entry API (share this with the runtime/platform workers):
 *   import { createSceneLibc } from "./scene_libc.mjs";
 *   const { alloc, free, handlers } = createSceneLibc({
 *     memory,                 // ArrayBuffer / typed view / WebAssembly.Memory
 *     heapBase: 0x06060000,   // inclusive, 16-byte aligned
 *     heapEnd:   0x0a000000,  // exclusive
 *     vfs,                    // immutable asset VFS (asset_vfs.mjs compatible)
 *     onLog: (msg) => {},     // libc/file trace sink
 *     now: () => Date.now(),  // milliseconds since epoch
 *   });
 *   for (const [name, fn] of Object.entries(handlers)) adapter.register(name, fn);
 *
 * Handlers have the host-adapter signature `(engine) => number`, where engine
 * exposes reg_read_i64 / reg_write_i64 / mem_read / mem_write. Every memory
 * access takes a *fresh* view of the fixed (non-growing) linear memory, so a
 * swapped WebAssembly.Memory buffer is handled without stale references.
 *
 * Native evidence (port/src/shims.c, port/src/stdio.c, PB_TRACE_FILE=1 clean
 * headless run): the engine allocates through malloc/calloc/realloc,
 * dispatches __memcpy_aarch64_simd / __memset_aarch64 / __memcmp_aarch64, and
 * performs stdio on immutable assets plus *named platform files* under the
 * files dir (Backup.sav, Payback.ini, receivedURL.dat). A clean headless boot
 * takes ~3.2s and only opens "<files>/receivedURL.dat" with mode "wb".
 *
 * Deliberately NOT here: ALooper/pipe/fcntl/socket/thread (platform worker),
 * JNI/Android shims (runtime worker). No result is hardcoded to succeed:
 * missing read-only files, failed allocations and write-protected assets all
 * return their real C-style failure values.
 *
 * Browser-safe: no `node:` imports, no filesystem access, no browser launch.
 */

const ALIGN = 16;
const DEFAULT_MAX_STRING = 0x4000;
const DEFAULT_MAX_FILE = 0x02000000; // 32 MiB per platform file
const FILE_TOKEN_BASE = 0x7f000000;
const FILE_TOKEN_STRIDE = 0x40;
const BIONIC_FILE_SIZE = 0x98;       // port/src/stdio.c

const EINVAL = 22;
const ENOMEM = 12;
const ENOENT = 2;

function alignUp(value, alignment) {
  const a = Math.max(1, alignment | 0);
  return Math.ceil(value / a) * a;
}
function toNum(v) {
  if (typeof v === "bigint") return Number(BigInt.asIntN(64, v));
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function isPowerOfTwo(n) { return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0; }

function viewOf(memory) {
  if (memory instanceof ArrayBuffer) return new Uint8Array(memory);
  if (ArrayBuffer.isView(memory)) {
    return new Uint8Array(memory.buffer, memory.byteOffset ?? 0, memory.byteLength);
  }
  if (memory && memory.buffer instanceof ArrayBuffer) return new Uint8Array(memory.buffer);
  throw new TypeError("scene libc needs an ArrayBuffer, typed view or WebAssembly.Memory");
}

/** Normalize an Android host path to the key used by the asset VFS / file map. */
function pathKey(path) {
  if (!path) return "";
  let s = String(path).trim().replace(/\\/g, "/");
  while (s.startsWith("/") || s.startsWith("./")) s = s.startsWith("/") ? s.slice(1) : s.slice(2);
  if (s.startsWith("files/")) s = s.slice(6);
  if (s.startsWith("assets/")) s = s.slice(7);
  while (s.startsWith("./")) s = s.slice(2);
  // The files dir passed as a jstring can be absolute with a temp prefix;
  // take the last "files/" segment if present (native evidence: receivedURL.dat).
  const marker = s.lastIndexOf("files/");
  if (marker >= 0) s = s.slice(marker + 6);
  return s;
}

export function createSceneLibc(options = {}) {
  const {
    vfs = null,
    onLog = () => {},
    now = () => Date.now(),
    // Optional scheduler monotonic clock (ms).  When the scene ABI is active
    // the runtime passes threads.monotonicMs so guest CLOCK_MONOTONIC deadlines
    // match pthread_cond_timedwait's deadline comparison.  Omitted => elapsed
    // since libc creation, as before.
    monotonicMs = null,
    // Scene-thread registry: qsort calls the guest comparator through the
    // calling instance's JSPI nested-call support (real guest code, no copy).
    threads = null,
    maxStringBytes = DEFAULT_MAX_STRING,
    maxFileBytes = DEFAULT_MAX_FILE,
    sFBase = 0,
    // Optional save persistence: { loadAll(): [path, Uint8Array][], save(path, Uint8Array): void, delete?(path): void }.
    // delete is optional: remove/unlink/rename call it (guarded) when present so a deleted
    // save does not resurrect on the next boot; loadAll/save-only stores keep working.
    // The engine writes its own /files/*.sav and *.ini through fopen("wb")+fwrite and
    // reads them back with fopen("rb") on the NEXT boot.  Without a backend those bytes
    // die with the page, so the boot-time save parser (a 34,847-instruction switch) can
    // never run.  Callers supply storage (localStorage / IndexedDB); this layer only
    // hydrates the file map at init and flushes on fflush/fclose.
    persist = null,
  } = options;

  const firstView = options.memory ? viewOf(options.memory) : null;
  const heapBase = alignUp(toNum(options.heapBase ?? 0x06060000), ALIGN);
  // The real game heap needs up to ~256 MiB. Prefer a full 256 MiB arena when
  // the supplied linear memory can hold it; fall back to the memory tail.
  const usableEnd = firstView ? firstView.length - 0x1000 : heapBase + 0x10000000;
  const defaultEnd = Math.max(heapBase + 0x100000,
    Math.min(heapBase + 0x10000000, usableEnd));
  const heapEnd = alignUp(toNum(options.heapEnd ?? defaultEnd), ALIGN);
  if (heapEnd <= heapBase + ALIGN * 4) throw new RangeError("heapEnd must exceed heapBase");

  // Fixed, non-growing memory: create one if the caller omitted it.
  let backing = options.memory || new ArrayBuffer(heapEnd);
  const view = () => viewOf(backing);
  const inHeap = (addr, size = 0) => Number.isSafeInteger(addr) && addr >= heapBase &&
    addr + size <= heapEnd && addr + size >= 0;

  // Engine view used by the direct alloc()/free() API. Handlers normally get
  // the host adapter's engine, which has the same shape.
  const registers = new BigInt64Array(32);
  const localEngine = {
    reg_read_i64(r) { return registers[Number(r) & 31] ?? 0n; },
    reg_write_i64(r, v) { registers[Number(r) & 31] = BigInt.asIntN(64, BigInt(v)); },
    mem_read(addr, n) {
      const u = view();
      const a = toNum(addr), size = toNum(n);
      if (a < 0 || size < 0 || a + size > u.length) return new Uint8Array(0);
      return u.slice(a, a + size);
    },
    mem_write(addr, bytes) {
      const u = view();
      const a = toNum(addr);
      const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
      if (a < 0 || a + data.length > u.length) return false;
      u.set(data, a);
      return true;
    },
  };

  // ---------------------------------------------------------------- heap ---
  // Bounded heap with a sorted free list and an O(1) live-by-pointer map.
  // Metadata lives in JS, never in guest memory. The free list shrinks when
  // adjacent holes coalesce or when the top block is reclaimed by rolling the
  // bump cursor back, so a long-running 256 MiB scene does not accumulate one
  // JS object per live allocation in a scan path.
  //
  // freeList: [{ start, size }] sorted by start, disjoint, 16-byte multiples.
  // live:     Map<userPtr, { start, end, ptr, size }>
  // cursor:   start of virgin heap space (everything >= cursor is unused).
  const freeList = [];
  const live = new Map();
  let cursor = heapBase;
  let defragCount = 0;

  function insertFree(start, size) {
    if (size < ALIGN) return;
    let i = 0;
    while (i < freeList.length && freeList[i].start < start) i++;
    freeList.splice(i, 0, { start, size });
  }

  function coalesce() {
    for (let i = freeList.length - 1; i > 0; i--) {
      const a = freeList[i - 1], b = freeList[i];
      if (a.start + a.size === b.start) {
        a.size += b.size;
        freeList.splice(i, 1);
        defragCount++;
      }
    }
    // Reclaim the top hole into virgin space.
    const top = freeList[freeList.length - 1];
    if (top && top.start + top.size === cursor) {
      cursor = top.start;
      freeList.pop();
      defragCount++;
    }
  }

  function take(size, alignment) {
    const want = toNum(size);
    if (!Number.isSafeInteger(want) || want < 0 || want > heapEnd - heapBase) return 0;
    const aligned = Math.max(ALIGN, alignUp(want, ALIGN));
    const align = Math.max(ALIGN, alignment);

    for (let i = 0; i < freeList.length; i++) {
      const gap = freeList[i];
      const ptr = alignUp(gap.start, align);
      const end = ptr + aligned;
      const padding = ptr - gap.start;
      const gapEnd = gap.start + gap.size;
      if (end > gapEnd) continue;
      freeList.splice(i, 1);
      if (padding >= ALIGN) insertFree(gap.start, padding);
      const slack = gapEnd - end;
      if (slack >= ALIGN) insertFree(end, slack);
      live.set(ptr, { start: ptr, end, ptr, size: want });
      return ptr;
    }

    const ptr = alignUp(cursor, align);
    if (ptr + aligned > heapEnd) return 0;
    const block = { start: cursor, end: ptr + aligned, ptr, size: want };
    cursor = block.end;
    live.set(ptr, block);
    return ptr;
  }

  function release(addr) {
    const p = toNum(addr);
    if (!p) return false;
    const block = live.get(p);
    if (!block) return false; // free(0) / double free / foreign pointer: no-op
    live.delete(p);
    if (block.end === cursor) cursor = block.start;
    else insertFree(block.start, block.end - block.start);
    coalesce();
    return true;
  }

  function alloc(size) { return take(toNum(size), ALIGN); }
  function free(addr) { release(addr); return 0; }

  function blockOf(addr) { return live.get(toNum(addr)) || null; }

  // ------------------------------------------------------------ file layer ---
  const files = new Map();      // normalized platform path -> { bytes, size }
  let persistErrors = 0;
  if (persist && typeof persist.loadAll === "function") {
    onLog("[libc] persist backend attached");
    try {
      for (const [rawPath, rawBytes] of persist.loadAll() || []) {
        const key = pathKey(rawPath);
        if (!key || !rawBytes || !rawBytes.length) continue;
        const bytes = rawBytes instanceof Uint8Array ? rawBytes
          : rawBytes instanceof ArrayBuffer ? new Uint8Array(rawBytes)
          : ArrayBuffer.isView(rawBytes) ? new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
          : Uint8Array.from(rawBytes);
        files.set(key, { bytes, size: bytes.length });
        onLog(`[libc] persist restored ${key} (${bytes.length} bytes)`);
      }
    } catch (e) {
      persistErrors++;
      onLog(`[libc] persist.loadAll failed: ${e.message}`);
    }
  }
  function persistDelete(key) {
    if (!persist || typeof persist.delete !== "function") return;
    try { persist.delete(key); }
    catch (e) { persistErrors++; onLog(`[libc] persist.delete(${key}) failed: ${e.message}`); }
  }
  function flushPersist(st) {
    if (!persist || !st || st.kind !== "file" || !st.file) return;
    // Detached handle (its file was removed/renamed/replaced): never resurrect
    // the old path. Truncate/rewrite keep the same entry object, so they pass.
    if (files.get(st.path) !== st.file) return;
    if (st.file.size <= 0) { persistDelete(st.path); return; }
    if (typeof persist.save !== "function") return;
    try { persist.save(st.path, st.file.bytes.slice(0, st.file.size)); }
    catch (e) { persistErrors++; onLog(`[libc] persist.save(${st.path}) failed: ${e.message}`); }
  }
  const openFiles = new Map();  // FILE* token -> state
  let syncLogged = false;
  function flushAllPersist() {
    // flushPersist itself guards detached handles (removed/renamed paths).
    for (const st of openFiles.values()) flushPersist(st);
  }
  const sinkStates = new Map(); // Bionic __sF tokens keep persistent EOF/error flags
  let nextToken = FILE_TOKEN_BASE;

  function assetBytes(path) {
    if (!vfs) return null;
    const normalized = pathKey(path);
    if (vfs.has && (vfs.has(path) || vfs.has(normalized))) {
      if (typeof vfs.getBuffer === "function") {
        // VFS has no path->bytes getter; open a handle and take a snapshot view.
        const h = vfs.open(path) || vfs.open(normalized);
        if (!h) return null;
        const bytes = vfs.getBuffer(h);
        if (vfs.close) vfs.close(h);
        return bytes instanceof Uint8Array ? bytes : null;
      }
    }
    return null;
  }

  function newToken(state, path, mode) {
    const token = nextToken;
    nextToken += FILE_TOKEN_STRIDE;
    openFiles.set(token, state);
    onLog(`[libc] fopen("${path}", "${mode}") -> ${token.toString(16)} (${state.kind})`);
    return token;
  }

  /** Native fopen semantics: r/r+ need an existing file, w truncates, a appends,
   *  and immutable VFS assets reject any write intent (including r+). */
  function makeFile(path, mode) {
    const key = pathKey(path);
    if (!key || !/^[rwa][+b]*$/.test(mode)) return null;
    const first = mode[0];
    const readMode = first === "r";
    const writeMode = first === "w";
    const append = first === "a";
    const plus = mode.includes("+");
    const writeIntent = writeMode || append || plus;

    const asset = assetBytes(path);
    if (asset) {
      if (writeIntent) return null;             // assets are immutable
      return newToken({ kind: "asset", bytes: asset, pos: 0, writable: false,
                        readable: true, appendOnly: false, eof: false, error: 0,
                        path: key }, path, mode);
    }

    let f = files.get(key);
    if (!f && (readMode || (plus && !writeMode && !append))) return null;
    if (writeMode) {
      if (!f) { f = { bytes: new Uint8Array(Math.min(256, maxFileBytes)), size: 0 }; files.set(key, f); }
      f.size = 0;                                // "w" truncates the logical size
    } else if (!f) {
      f = { bytes: new Uint8Array(Math.min(256, maxFileBytes)), size: 0 }; files.set(key, f);
    }
    return newToken({ kind: "file", file: f, pos: append ? f.size : 0,
                      writable: writeIntent, readable: !writeMode || plus,
                      appendOnly: append, eof: false, error: 0, path: key }, path, mode);
  }

  function sinkState(name, readable) {
    return { kind: "sink", name, path: name, pos: 0, readable, writable: !readable,
             appendOnly: true, eof: false, error: 0 };
  }
  function stdioState(handle) {
    const h = toNum(handle);
    if (!h) return null;
    if (sFBase) {
      if (!sinkStates.has(h)) {
        if (h === sFBase) sinkStates.set(h, sinkState("stdin", true));
        else if (h === sFBase + BIONIC_FILE_SIZE) sinkStates.set(h, sinkState("stdout", false));
        else if (h === sFBase + BIONIC_FILE_SIZE * 2) sinkStates.set(h, sinkState("stderr", false));
      }
      if (sinkStates.has(h)) return sinkStates.get(h);
    }
    return openFiles.get(h) || null;
  }

  function ensureCapacity(f, needed) {
    if (needed <= f.bytes.length) return true;
    if (needed > maxFileBytes) return false;
    let cap = f.bytes.length || 256;
    while (cap < needed) cap = Math.min(maxFileBytes, cap * 2);
    const grown = new Uint8Array(cap);
    grown.set(f.bytes.subarray(0, f.size));
    f.bytes = grown;
    return true;
  }

  // ------------------------------------------------------------- strings ---
  function cString(e, addr, limit = maxStringBytes) {
    const a = toNum(addr);
    if (!Number.isSafeInteger(a) || a < 0) return "";
    const out = [];
    for (let i = 0; i < limit; i++) {
      const b = e.mem_read(a + i, 1)[0];
      if (b === undefined || b === 0) break;
      out.push(b);
    }
    let s = "";
    for (let i = 0; i < out.length; i += 4096) {
      s += String.fromCharCode.apply(null, out.slice(i, i + 4096));
    }
    return s;
  }
  function readBytes(e, addr, n) {
    const a = toNum(addr), size = toNum(n);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) return null;
    const bytes = e.mem_read(a, size);
    return bytes && bytes.length === size ? bytes : null;
  }

  // cString() maps each guest byte to one char via String.fromCharCode, so the
  // inverse must be byte-for-byte Latin-1.  TextEncoder would UTF-8-expand
  // bytes >= 0x80 and make printf length counts wrong.
  function latin1Bytes(text) {
    const s = String(text);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }
  /** The single C-string writer: payload + terminating NUL within capacity.
   *  Returns bytes written excluding NUL, or -1 when the write failed. */
  function putCString(e, addr, text, capacity = maxStringBytes) {
    const a = toNum(addr);
    if (!Number.isSafeInteger(a) || a < 0 || capacity <= 0) return -1;
    const bytes = latin1Bytes(text);
    const room = Math.min(bytes.length, capacity - 1);
    const out = new Uint8Array(room + 1);
    out.set(bytes.subarray(0, room));
    out[room] = 0;
    return e.mem_write(a, out) ? room : -1;
  }

  // Minimal AAPCS64-compatible printf formatter (no varargs ABI guesswork).
  // `e` is the *calling* engine: %s dereferences guest memory through it.
  function format(e, fmt, args) {
    let out = "", i = 0, ai = 0;
    const str = String(fmt);
    while (i < str.length) {
      if (str[i] !== "%") { out += str[i++]; continue; }
      if (str[i + 1] === "%") { out += "%"; i += 2; continue; }
      i++;
      let flags = "";
      while ("-+ #0".includes(str[i]) && i < str.length) flags += str[i++];
      let width = "";
      while (/[0-9]/.test(str[i] || "") && i < str.length) width += str[i++];
      let prec = "";
      if (str[i] === ".") {
        i++;
        while (/[0-9]/.test(str[i] || "") && i < str.length) prec += str[i++];
      }
      let len = "";
      if (str[i] === "l") { len = "l"; i++; if (str[i] === "l") { len = "ll"; i++; } }
      else if (str[i] === "z" || str[i] === "j" || str[i] === "t") { len = str[i++]; }
      const spec = str[i++] || "";
      const v = args[ai++];
      const w = parseInt(width || "0", 10);
      const p = prec === "" ? -1 : parseInt(prec || "0", 10);
      let text;
      switch (spec) {
        case "s": {
          const ptr = v == null ? 0 : toNum(v);
          text = ptr === 0 ? "(null)" : cString(e, ptr, p >= 0 ? p : maxStringBytes);
          if (p >= 0) text = text.slice(0, p);
          break;
        }
        case "c": text = String.fromCharCode(toNum(v) & 0xff); break;
        case "d": case "i": text = String(toNum(v) | 0); break;
        case "u": text = String(BigInt.asUintN(32, BigInt(toNum(v)))); break;
        case "x": text = BigInt.asUintN(32, BigInt(toNum(v))).toString(16); break;
        case "X": text = BigInt.asUintN(32, BigInt(toNum(v))).toString(16).toUpperCase(); break;
        case "o": text = BigInt.asUintN(32, BigInt(toNum(v))).toString(8); break;
        case "p": text = "0x" + BigInt.asUintN(64, BigInt(toNum(v))).toString(16); break;
        case "f": case "F": text = Number(v || 0).toFixed(p < 0 ? 6 : p); break;
        case "e": case "E": text = Number(v || 0).toExponential(p < 0 ? 6 : p); break;
        case "g": case "G": text = String(Number(v || 0)); break;
        default: text = "%" + flags + width + (p >= 0 ? "." + prec : "") + len + spec; break;
      }
      if (w > text.length) text = (flags.includes("-") ? text.padEnd(w, " ") : text.padStart(w, flags.includes("0") ? "0" : " "));
      out += text;
    }
    return out;
  }

  function parseNumber(e, addr, endptr, base) {
    const s = cString(e, addr, 256).trim();
    let b = base === 0 ? (/^0[xX]/.test(s) ? 16 : /^0/.test(s) ? 8 : 10) : base;
    if (b < 2 || b > 36) b = 10;
    let i = 0, sign = 1;
    if (s[i] === "+" || s[i] === "-") { if (s[i] === "-") sign = -1; i++; }
    if (b === 16 && /^0[xX]/.test(s.slice(i))) i += 2;
    const digits = [];
    while (i < s.length) {
      const c = s[i];
      const d = /[0-9]/.test(c) ? c.charCodeAt(0) - 48 :
                /[a-fA-F]/.test(c) ? c.toLowerCase().charCodeAt(0) - 87 : -1;
      if (d < 0 || d >= b) break;
      digits.push(d); i++;
    }
    if (!digits.length) { i = 0; sign = 1; }
    let value = 0n;
    for (const d of digits) value = value * BigInt(b) + BigInt(d);
    if (sign < 0) value = -value;
    if (endptr && toNum(endptr)) e.mem_write(toNum(endptr), new Uint8Array(new BigUint64Array([BigInt(toNum(addr) + i)]).buffer));
    return value;
  }

  // ---------------------------------------------------------------- clock ---
  const startedMs = now();
  const monotonic = () => typeof monotonicMs === "function" ? monotonicMs() : now() - startedMs;
  let randState = 1;

  function timespec(e, addr, ms) {
    if (!toNum(addr)) return 0;
    const sec = Math.floor(ms / 1000);
    const nsec = Math.floor((ms % 1000) * 1e6);
    const b = new DataView(new ArrayBuffer(16));
    b.setBigInt64(0, BigInt(sec), true);
    b.setBigInt64(8, BigInt(nsec), true);
    e.mem_write(addr, new Uint8Array(b.buffer));
    return 0;
  }

  // -------------------------------------------------------------- handlers ---
  const handlers = {
    // ---- allocator -------------------------------------------------------
    malloc(e) { return alloc(toNum(e.reg_read_i64(0))); },
    calloc(e) {
      const n = toNum(e.reg_read_i64(0)) * toNum(e.reg_read_i64(1));
      const p = alloc(n);
      if (p) {
        const u = view();
        const b = blockOf(p);
        if (b) u.fill(0, p, p + Math.min(b.size, Math.max(0, n)));
      }
      return p;
    },
    realloc(e) {
      const p = toNum(e.reg_read_i64(0));
      const n = toNum(e.reg_read_i64(1));
      if (!p) return alloc(n);
      const b = blockOf(p);
      if (!b) return 0;
      if (n === 0) { release(p); return 0; }
      const copy = readBytes(e, p, Math.min(b.size, n));
      const q = alloc(n);
      if (!q) return 0; // preserve the old block on failure
      if (copy && copy.length) e.mem_write(q, copy);
      release(p);
      return q;
    },
    free(e) { release(e.reg_read_i64(0)); return 0; },
    posix_memalign(e) {
      const memptr = toNum(e.reg_read_i64(0));
      const alignment = toNum(e.reg_read_i64(1));
      const size = toNum(e.reg_read_i64(2));
      if (!memptr || !isPowerOfTwo(alignment) || alignment < 8 || alignment % 8 !== 0) return EINVAL;
      const p = take(size, alignment);
      if (!p) return ENOMEM;
      const b = new DataView(new ArrayBuffer(8));
      b.setBigUint64(0, BigInt(p), true);
      e.mem_write(memptr, new Uint8Array(b.buffer));
      return 0;
    },
    memalign(e) { return take(toNum(e.reg_read_i64(1)), Math.max(8, toNum(e.reg_read_i64(0)))); },
    aligned_alloc(e) { return take(toNum(e.reg_read_i64(1)), Math.max(8, toNum(e.reg_read_i64(0)))); },
    __errno() {
      if (!handlers.__errnoSlot) handlers.__errnoSlot = alloc(4);
      return handlers.__errnoSlot || 0;
    },

    // ---- memory / string -------------------------------------------------
    memset(e) {
      const dst = toNum(e.reg_read_i64(0));
      const c = Number(BigInt.asUintN(8, e.reg_read_i64(1))) & 0xff;
      const n = toNum(e.reg_read_i64(2));
      if (n < 0 || n > maxFileBytes || dst < 0) return 0;
      const u = view();
      if (dst + n > u.length) return 0;
      u.fill(c, dst, dst + n);
      return dst;
    },
    __memset_aarch64(e) { return handlers.memset(e); },
    memcpy(e) {
      const dst = toNum(e.reg_read_i64(0));
      const src = toNum(e.reg_read_i64(1));
      const n = toNum(e.reg_read_i64(2));
      const bytes = readBytes(e, src, n);
      if (!bytes || dst < 0) return 0;
      e.mem_write(dst, bytes);
      return dst;
    },
    __memcpy_aarch64_simd(e) { return handlers.memcpy(e); },
    memmove(e) {
      const dst = toNum(e.reg_read_i64(0));
      const src = toNum(e.reg_read_i64(1));
      const n = toNum(e.reg_read_i64(2));
      const bytes = readBytes(e, src, n);
      if (!bytes || dst < 0) return 0;
      e.mem_write(dst, bytes);
      return dst;
    },
    memcmp(e) {
      const a = readBytes(e, e.reg_read_i64(0), toNum(e.reg_read_i64(2)));
      const b = readBytes(e, e.reg_read_i64(1), toNum(e.reg_read_i64(2)));
      if (!a || !b) return 0;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
      return 0;
    },
    __memcmp_aarch64(e) { return handlers.memcmp(e); },
    memchr(e) {
      const n = toNum(e.reg_read_i64(2));
      const bytes = readBytes(e, e.reg_read_i64(0), Math.min(n, maxStringBytes));
      if (!bytes) return 0;
      const c = Number(BigInt.asUintN(8, e.reg_read_i64(1))) & 0xff;
      const i = bytes.indexOf(c);
      return i < 0 ? 0 : toNum(e.reg_read_i64(0)) + i;
    },
    strlen(e) { return cString(e, e.reg_read_i64(0)).length; },
    strnlen(e) { return cString(e, e.reg_read_i64(0), toNum(e.reg_read_i64(1))).length; },
    strcmp(e) {
      const a = cString(e, e.reg_read_i64(0));
      const b = cString(e, e.reg_read_i64(1));
      for (let i = 0; i < Math.min(a.length, b.length); i++) {
        if (a.charCodeAt(i) !== b.charCodeAt(i)) return a.charCodeAt(i) - b.charCodeAt(i);
      }
      return a.length - b.length;
    },
    strncmp(e) {
      const n = toNum(e.reg_read_i64(2));
      const a = cString(e, e.reg_read_i64(0), n + 1);
      const b = cString(e, e.reg_read_i64(1), n + 1);
      for (let i = 0; i < Math.min(n, a.length, b.length); i++) {
        if (a.charCodeAt(i) !== b.charCodeAt(i)) return a.charCodeAt(i) - b.charCodeAt(i);
      }
      return Math.min(a.length, n) - Math.min(b.length, n);
    },
    strcpy(e) {
      const d = toNum(e.reg_read_i64(0));
      const s = cString(e, e.reg_read_i64(1));
      putCString(e, d, s, s.length + 1);
      return d;
    },
    strncpy(e) {
      // Fixed-byte copy: no NUL is appended, even when src is shorter than n.
      const n = toNum(e.reg_read_i64(2));
      const src = cString(e, e.reg_read_i64(1), n);
      const dst = toNum(e.reg_read_i64(0));
      const bytes = new Uint8Array(n);
      bytes.set(latin1Bytes(src).subarray(0, n));
      if (toNum(e.reg_read_i64(0))) e.mem_write(dst, bytes);
      return dst;
    },
    strcat(e) {
      const d = toNum(e.reg_read_i64(0));
      const tail = cString(e, e.reg_read_i64(1));
      putCString(e, d + cString(e, d).length, tail, tail.length + 1);
      return d;
    },
    strncat(e) {
      const d = toNum(e.reg_read_i64(0));
      const tail = cString(e, e.reg_read_i64(1), toNum(e.reg_read_i64(2)));
      putCString(e, d + cString(e, d).length, tail, tail.length + 1);
      return d;
    },
    strchr(e) {
      const p = toNum(e.reg_read_i64(0));
      const i = cString(e, p).indexOf(String.fromCharCode(toNum(e.reg_read_i64(1)) & 0xff));
      return i < 0 ? 0 : p + i;
    },
    strrchr(e) {
      const p = toNum(e.reg_read_i64(0));
      const i = cString(e, p).lastIndexOf(String.fromCharCode(toNum(e.reg_read_i64(1)) & 0xff));
      return i < 0 ? 0 : p + i;
    },
    strstr(e) {
      const p = toNum(e.reg_read_i64(0));
      const i = cString(e, p).indexOf(cString(e, e.reg_read_i64(1)));
      return i < 0 ? 0 : p + i;
    },
    strdup(e) {
      const s = cString(e, e.reg_read_i64(0));
      const p = alloc(s.length + 1);
      if (p) putCString(e, p, s, s.length + 1);
      return p;
    },
    strndup(e) {
      const s = cString(e, e.reg_read_i64(0), toNum(e.reg_read_i64(1)));
      const p = alloc(s.length + 1);
      if (p) putCString(e, p, s, s.length + 1);
      return p;
    },
    wcslen(e) {
      const n = toNum(e.reg_read_i64(0));
      const bytes = readBytes(e, n, maxStringBytes);
      if (!bytes) return 0;
      let i = 0;
      while (i + 3 < bytes.length && (bytes[i] || bytes[i + 1] || bytes[i + 2] || bytes[i + 3])) i += 4;
      return i / 4;
    },
    wcscpy(e) {
      const n = handlers.wcslen(e) * 4 + 4;
      const bytes = readBytes(e, e.reg_read_i64(1), n);
      if (!bytes || !e.mem_write(e.reg_read_i64(0), bytes)) return 0;
      return toNum(e.reg_read_i64(0));
    },
    wcscmp(e) {
      const a = readBytes(e, e.reg_read_i64(0), 1024) || new Uint8Array(0);
      const b = readBytes(e, e.reg_read_i64(1), 1024) || new Uint8Array(0);
      for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
      return 0;
    },
    atoi(e) { return Number(parseNumber(e, e.reg_read_i64(0), 0, 10)); },
    atol(e) { return Number(parseNumber(e, e.reg_read_i64(0), 0, 10)); },
    strtol(e) { return handlers.__parseLong(e, 32); },
    strtoll(e) { return handlers.__parseLong(e, 64); },
    strtoul(e) { return handlers.__parseUlong(e); },
    strtoull(e) { return handlers.__parseUlong(e); },
    __parseLong(e, bits) {
      // C: strtol(const char* X0, char** X1, int base X2)
      const v = parseNumber(e, e.reg_read_i64(0), e.reg_read_i64(1), toNum(e.reg_read_i64(2)));
      return BigInt.asIntN(bits, v);
    },
    __parseUlong(e) {
      return BigInt.asUintN(64, parseNumber(e, e.reg_read_i64(0), e.reg_read_i64(1), toNum(e.reg_read_i64(2))));
    },
    async qsort(e) {
      const nRaw = BigInt.asUintN(64, e.reg_read_i64(1));
      if (nRaw < 2n) return 0;
      const sizeRaw = BigInt.asUintN(64, e.reg_read_i64(2));
      const n = Number(nRaw), size = Number(sizeRaw);
      if (!Number.isSafeInteger(n) || n > 0x100000 ||
          !Number.isSafeInteger(size) || size === 0 || size > maxFileBytes)
        throw new RangeError(`qsort invalid size: n=${nRaw} size=${sizeRaw}`);
      const total = n * size;
      if (!Number.isSafeInteger(total) || total > maxFileBytes)
        throw new RangeError(`qsort array too large: ${nRaw} * ${sizeRaw}`);
      const base = toNum(e.reg_read_i64(0));
      const cmp = e.reg_read_i64(3);
      if (!Number.isSafeInteger(base) || base <= 0 || cmp === 0n)
        throw new RangeError("qsort invalid base or comparator");
      const bytes = e.mem_read(base, total);
      if (!bytes || bytes.length !== total)
        throw new RangeError(`qsort array 0x${base.toString(16)}+${total} is not mapped`);
      const thread = threads?.getByEngine(e);
      if (!thread) throw new Error("qsort needs the calling scene thread's nested guest calls");
      // Sort the original guest addresses so comparisons never need relocated
      // copies. Commit the resulting permutation only after all calls succeed:
      // mergeSort returns the order only on success, so a comparator throw
      // rejects before the mem_write below, exactly as the per-compare path.
      const mergeSort = async (callCompare) => {
        const compare = async (a, b) =>
          Number(BigInt.asIntN(32, await callCompare(BigInt(a), BigInt(b))));
        let order = Array.from({ length: n }, (_, i) => base + i * size);
        let scratch = new Array(n);
        for (let width = 1; width < n; width *= 2) {
          for (let left = 0; left < n; left += 2 * width) {
            const mid = Math.min(left + width, n), right = Math.min(left + 2 * width, n);
            let i = left, j = mid, k = left;
            while (i < mid && j < right) {
              const c = await compare(order[i], order[j]);
              scratch[k++] = c <= 0 ? order[i++] : order[j++];
            }
            while (i < mid) scratch[k++] = order[i++];
            while (j < right) scratch[k++] = order[j++];
          }
          [order, scratch] = [scratch, order];
        }
        return order;
      };
      // F4 Phase B: one snapshot for the whole sort (see invokeNestedBatch).
      // Thread stubs without nestedBatch keep the per-compare fallback.
      let order;
      if (typeof thread.nestedBatch === "function") {
        order = await thread.nestedBatch("qsort", cmp, (call) => mergeSort(call));
      } else {
        const callCompare = async (...args) => BigInt.asIntN(64, await (thread.nestedTagged
          ? thread.nestedTagged("qsort", cmp, ...args)
          : thread.nested(cmp, ...args)));
        order = await mergeSort(callCompare);
      }
      const out = new Uint8Array(total);
      for (let i = 0; i < n; i++) {
        const off = order[i] - base;
        out.set(bytes.subarray(off, off + size), i * size);
      }
      if (!e.mem_write(base, out)) throw new RangeError("qsort result could not be written to guest memory");
      return 0;
    },
    strtod(e) { return Number(cString(e, e.reg_read_i64(0))); },
    strtof(e) { return Math.fround(Number(cString(e, e.reg_read_i64(0)))); },
    abs(e) { return Math.abs(toNum(e.reg_read_i64(0))); },
    labs(e) { return Math.abs(toNum(e.reg_read_i64(0))); },
    llabs(e) { return BigInt(Math.abs(toNum(e.reg_read_i64(0)))); },
    strerror() { return handlers.__errnoSlot || alloc(4); },
    strerror_r(e) {
      const s = "Unknown error";
      putCString(e, e.reg_read_i64(1), s, toNum(e.reg_read_i64(2)));
      return toNum(e.reg_read_i64(1)); // GNU variant returns char*
    },

    // ---- printf (evidence-driven subset) ---------------------------------
    sprintf(e) {
      const text = format(e, cString(e, e.reg_read_i64(1)),
        Array.from({ length: 8 }, (_, i) => e.reg_read_i64(i + 2)));
      return putCString(e, e.reg_read_i64(0), text);
    },
    snprintf(e) {
      const n = toNum(e.reg_read_i64(1));
      const text = format(e, cString(e, e.reg_read_i64(2)),
        Array.from({ length: 6 }, (_, i) => e.reg_read_i64(i + 3)));
      if (n > 0) putCString(e, e.reg_read_i64(0), text, n);
      return latin1Bytes(text).length; // native snprintf returns would-be byte length
    },
    printf(e) {
      const text = format(e, cString(e, e.reg_read_i64(0)),
        Array.from({ length: 7 }, (_, i) => e.reg_read_i64(i + 1)));
      onLog("[libc printf] " + text);
      return text.length;
    },
    fprintf(e) {
      const st = stdioState(e.reg_read_i64(0));
      const text = format(e, cString(e, e.reg_read_i64(1)),
        Array.from({ length: 6 }, (_, i) => e.reg_read_i64(i + 2)));
      onLog(`[libc fprintf ${st ? st.path : "?"}] ${text}`);
      return text.length;
    },

    // ---- clock / random ---------------------------------------------------
    time(e) {
      const sec = Math.floor(now() / 1000);
      if (toNum(e.reg_read_i64(0))) {
        const b = new DataView(new ArrayBuffer(8));
        b.setBigInt64(0, BigInt(sec), true);
        e.mem_write(e.reg_read_i64(0), new Uint8Array(b.buffer));
      }
      return sec;
    },
    gettimeofday(e) {
      const ms = now();
      if (toNum(e.reg_read_i64(0))) {
        const b = new DataView(new ArrayBuffer(16));
        b.setBigInt64(0, BigInt(Math.floor(ms / 1000)), true);
        b.setBigInt64(8, BigInt((ms % 1000) * 1000), true);
        e.mem_write(e.reg_read_i64(0), new Uint8Array(b.buffer));
      }
      if (toNum(e.reg_read_i64(1))) timespec(e, e.reg_read_i64(1), ms);
      return 0;
    },
    clock_gettime(e) {
      const id = toNum(e.reg_read_i64(0));
      return timespec(e, e.reg_read_i64(1), id === 1 || id === 2 ? monotonic() : now());
    },
    srand(e) { randState = toNum(e.reg_read_i64(0)) || 1; return 0; },
    rand() { randState = (Math.imul(randState, 1103515245) + 12345) & 0x7fffffff; return randState; },

    // ---- stdio ------------------------------------------------------------
    fopen(e) {
      const path = cString(e, e.reg_read_i64(0));
      const mode = cString(e, e.reg_read_i64(1)) || "r";
      const token = makeFile(path, mode);
      if (!token) onLog(`[libc] fopen("${path}", "${mode}") -> NULL`);
      return token || 0;
    },
    fclose(e) {
      const token = toNum(e.reg_read_i64(0));
      const st = openFiles.get(token);
      flushPersist(st);
      return openFiles.delete(token) ? 0 : -1;
    },
    fflush(e) {
      if (e) flushPersist(openFiles.get(toNum(e.reg_read_i64(0))));
      return 0;
    },
    // sync(void) — the guest's only call site (pc 0x1cb3b4, PLT 0x379690 ->
    // GOT 0x3900f0 "sync") sets up no argument and overwrites x0 with 0
    // immediately after (mov w0,wzr at 0x1cb3b8), so the return is unused.
    // Durability point: every byte this layer persists already goes through
    // flushPersist on fflush/fclose, so syncing is flushing all open files.
    sync() {
      flushAllPersist();
      if (!syncLogged) { syncLogged = true; onLog("[libc] sync()"); }
      return 0;
    },
    // No fd table exists in this layer (fileno() above is a stub), and there
    // is no guest call site for either name; treat them as the same
    // durability point rather than guessing an fd -> FILE* mapping.
    fsync() { return handlers.sync(); },
    fdatasync() { return handlers.sync(); },
    feof(e) {
      const st = stdioState(e.reg_read_i64(0));
      return st && st.eof ? 1 : 0;
    },
    ferror(e) {
      const st = stdioState(e.reg_read_i64(0));
      return st ? (st.error ? 1 : 0) : 1;
    },
    fileno(e) { return stdioState(e.reg_read_i64(0)) ? 1 : -1; },
    ftell(e) {
      const st = stdioState(e.reg_read_i64(0));
      return st ? st.pos : -1;
    },
    ftello(e) { return handlers.ftell(e); },
    fseek(e) {
      const st = stdioState(e.reg_read_i64(0));
      if (!st) return -1;
      const off = toNum(e.reg_read_i64(1));
      const whence = toNum(e.reg_read_i64(2));
      if (whence !== 0 && whence !== 1 && whence !== 2) return -1;
      const size = st.kind === "asset" ? st.bytes.length : st.kind === "file" ? st.file.size : 0;
      let pos = whence === 1 ? st.pos + off : whence === 2 ? size + off : off;
      if (pos < 0 || (st.kind === "sink" && pos > size)) return -1;
      st.pos = pos;
      st.eof = false;                            // fseek clears the EOF flag
      return 0;
    },
    fseeko(e) { return handlers.fseek(e); },
    rewind(e) {
      const st = stdioState(e.reg_read_i64(0));
      if (!st) return 0;
      st.pos = 0;
      st.eof = false;
      return 0;
    },
    fread(e) {
      const st = stdioState(e.reg_read_i64(3));
      if (!st) return 0;
      if (!st.readable) { st.error = 1; return 0; }
      const size = toNum(e.reg_read_i64(1));
      const count = toNum(e.reg_read_i64(2));
      if (size <= 0 || count <= 0) return 0;
      const total = size * count;
      const want = Number.isSafeInteger(total) ? Math.min(total, maxFileBytes) : maxFileBytes;
      if (st.kind === "sink") { st.eof = true; return 0; }
      const bytes = st.kind === "asset" ? st.bytes : st.file.bytes.subarray(0, st.file.size);
      const available = Math.max(0, bytes.length - st.pos);
      const n = Math.min(want, available);
      if (n > 0) {
        // Partial trailing bytes are stored and consumed, like libc fread;
        // only complete items are counted in the return value.
        e.mem_write(e.reg_read_i64(0), bytes.subarray(st.pos, st.pos + n));
        st.pos += n;
      }
      if (n < want) st.eof = true;
      return Math.floor(n / size);
    },
    fwrite(e) {
      const st = stdioState(e.reg_read_i64(3));
      if (!st) return 0;
      if (!st.writable) { st.error = 1; return 0; }
      const size = toNum(e.reg_read_i64(1));
      const count = toNum(e.reg_read_i64(2));
      if (size <= 0 || count <= 0) return 0;
      const bytes = readBytes(e, e.reg_read_i64(0), size * count);
      if (!bytes) { st.error = 1; return 0; }
      if (st.appendOnly && st.kind === "file") st.pos = st.file.size;
      if (st.kind === "sink") {
        onLog(`[libc write ${st.path}] ` + bytes.slice(0, 512).toString("utf8"));
        st.pos += bytes.length;
        return count;
      }
      const f = st.file;
      const needed = Math.max(f.size, st.pos + bytes.length);
      if (!ensureCapacity(f, needed)) { st.error = 1; return 0; }
      f.bytes.set(bytes, st.pos);
      f.size = Math.max(f.size, st.pos + bytes.length);
      st.pos += bytes.length;
      return count;
    },
    fgetc(e) {
      const st = stdioState(e.reg_read_i64(0));
      if (!st) return -1;
      if (!st.readable) { st.error = 1; return -1; }
      if (st.kind === "sink") { st.eof = true; return -1; }
      const bytes = st.kind === "asset" ? st.bytes : st.file.bytes.subarray(0, st.file.size);
      if (st.pos < bytes.length) { st.eof = false; return bytes[st.pos++]; }
      st.eof = true;
      return -1;
    },
    getc(e) { return handlers.fgetc(e); },
    fputc(e) {
      const st = stdioState(e.reg_read_i64(1));
      if (!st) return -1;
      if (!st.writable) { st.error = 1; return -1; }
      const byte = toNum(e.reg_read_i64(0)) & 0xff;
      if (st.kind === "sink") { onLog(`[libc putc ${st.path}] ${String.fromCharCode(byte)}`); return byte; }
      if (st.appendOnly) st.pos = st.file.size;
      const needed = Math.max(st.file.size, st.pos + 1);
      if (!ensureCapacity(st.file, needed)) { st.error = 1; return -1; }
      st.file.bytes[st.pos++] = byte;
      st.file.size = Math.max(st.file.size, st.pos);
      return byte;
    },
    putc(e) { return handlers.fputc(e); },
    ungetc(e) {
      const st = stdioState(e.reg_read_i64(1));
      if (!st || st.pos <= 0) return -1;
      st.pos--;
      st.eof = false;
      return toNum(e.reg_read_i64(0)) & 0xff;
    },
    fgets(e) {
      const st = stdioState(e.reg_read_i64(2));
      if (!st) return 0;
      if (!st.readable) { st.error = 1; return 0; }
      const n = toNum(e.reg_read_i64(1));
      if (n <= 1) return 0;
      if (st.kind === "sink") { st.eof = true; return 0; }
      const bytes = st.kind === "asset" ? st.bytes : st.file.bytes.subarray(0, st.file.size);
      if (st.pos >= bytes.length) { st.eof = true; return 0; }
      const dst = toNum(e.reg_read_i64(0));
      let end = st.pos;
      while (end < bytes.length && end - st.pos < n - 1 && bytes[end] !== 10) end++;
      if (bytes[end] === 10) end++;
      const line = bytes.subarray(st.pos, end);
      e.mem_write(dst, line);
      e.mem_write(dst + line.length, new Uint8Array([0]));
      st.pos = end;
      if (end >= bytes.length && (end === st.pos || bytes[end - 1] !== 10)) st.eof = true;
      return dst;
    },
    fputs(e) {
      const st = stdioState(e.reg_read_i64(1));
      const s = cString(e, e.reg_read_i64(0));
      if (!st) return -1;
      if (!st.writable) { st.error = 1; return -1; }
      if (st.kind === "sink") { onLog(`[libc fputs ${st.path}] ${s}`); return 0; }
      if (st.appendOnly) st.pos = st.file.size;
      const bytes = new TextEncoder().encode(s);
      const needed = Math.max(st.file.size, st.pos + bytes.length);
      if (!ensureCapacity(st.file, needed)) { st.error = 1; return -1; }
      st.file.bytes.set(bytes, st.pos);
      st.pos += bytes.length;
      st.file.size = Math.max(st.file.size, st.pos);
      return 0;
    },
    setvbuf() { return 0; },
    remove(e) {
      const key = pathKey(cString(e, e.reg_read_i64(0)));
      if (!key || assetBytes(key)) return -1; // VFS assets are immutable
      const existed = files.delete(key);
      if (existed) persistDelete(key);
      onLog(`[libc remove("${key}")] -> ${existed ? 0 : -1}`);
      return existed ? 0 : -1;
    },
    unlink(e) { return handlers.remove(e); },
    rename(e) {
      const from = pathKey(cString(e, e.reg_read_i64(0)));
      const to = pathKey(cString(e, e.reg_read_i64(1)));
      if (!from || !to || assetBytes(from) || assetBytes(to)) return -1;
      const f = files.get(from);
      if (!f) return -1;
      files.delete(from);
      files.set(to, f);
      persistDelete(from);
      if (f.size > 0 && persist && typeof persist.save === "function") {
        try { persist.save(to, f.bytes.slice(0, f.size)); }
        catch (e) { persistErrors++; onLog(`[libc] persist.save(${to}) failed: ${e.message}`); }
      }
      onLog(`[libc rename("${from}", "${to}")] -> 0`);
      return 0;
    },
  };

  function stats() {
    return {
      heapBase, heapEnd, cursor, defragCount,
      used: live.size,
      freeBlocks: freeList.length,
      openFiles: openFiles.size, platformFiles: files.size,
    };
  }

  return { alloc, free, handlers, stats, engine: localEngine,
           setMemory(next) { backing = next; return this; } };
}

export default createSceneLibc;
