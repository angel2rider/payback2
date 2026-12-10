/**
 * Synchronous in-memory asset VFS for the statically translated browser demo.
 *
 * Browser-safe ES module: no `node:` imports. Assets are prefetched (async)
 * into a Map before the translated engine runs; all AAsset* calls made by the
 * guest are then answered synchronously from that Map, mirroring the worker's
 * fetchAssetSync/openAssets implementation in web/wasm_engine_worker.js.
 */

/** The paths the GL/menu bootstrap touches before the full asset tree loads. */
export const BOOTSTRAP_ASSETS = [
  "Data/Shaders/Glyph_Vertex.glsl",
  "Data/Shaders/Glyph_Fragment.glsl",
  "Data/Shaders/PostProcess_Vertex.glsl",
  "Data/Shaders/PostProcess_Fragment.glsl",
  "Data/Additional/Glyphs/FE_Small_High.amct",
  "Data/Additional/Glyphs/FE_Small_High.dat",
  "Data/Additional/Glyphs/FE_Large_High.amct",
  "Data/Additional/Glyphs/FE_Large_High.dat",
  "Data/Additional/Phrases_data.dat",
  "Data/Additional/Phrases_main.dat",
  "Data/Additional/Phrases_level.dat",
  "Data/Additional/charPresets.dat",
  "Data/Maps/MapTextures/Alpha_Diff_0.amct",
  "Data/Maps/MapTextures/Info.dat",
  "Data/Additional/ObjCharacterMaleDiffuse.amct",
  "Data/Additional/ObjCharacterMaleSpecMask.amct",
  "Data/Additional/ObjCharacterFemaleDiffuse.amct",
  "Data/Additional/ObjCharacterFemaleSpecMask.amct",
  "Data/Additional/TexGroupAlpha_0.amct",
  "Data/Additional/water.amct",
  "Data/Additional/earth.amct",
  "Data/Additional/SkinDetail.amct",
  "Data/Additional/Particle/Additive.amct",
  "Data/Additional/Particle/Alpha.amct",
  "Data/Additional/burnt_diff.amct",
  "Data/Additional/SoundData.dat",
  "Backup.sav",
  "SaveGame.sav",
];

/** Strip the prefixes the guest uses for AAssetManager paths. */
export function normalizePath(path) {
  if (path == null) return "";
  let s = String(path).trim().replace(/\\/g, "/");
  while (s.startsWith("/") || s.startsWith("./")) {
    s = s.startsWith("/") ? s.slice(1) : s.slice(2);
  }
  if (s.startsWith("assets/")) s = s.slice(7);
  if (s.startsWith("files/")) s = s.slice(6);
  while (s.startsWith("./")) s = s.slice(2);
  return s;
}

function asUint8Array(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes == null) return new Uint8Array(0);
  throw new TypeError("asset bytes must be an ArrayBuffer or typed-array view");
}

function toNumber(value) {
  if (typeof value === "bigint") return Number(BigInt.asIntN(64, value));
  return Number(value) || 0;
}

export class AssetVFS {
  /**
   * @param {{engine?:object, memory?:ArrayBuffer|ArrayBufferView,
   *          bufferBase?:number, startHandle?:number}} [options]
   */
  constructor(options = {}) {
    this.files = new Map();          // normalized path -> Uint8Array
    this.handles = new Map();        // handle -> open asset and its guest buffer
    this.engine = options.engine || null;
    this.memory = options.memory || null;
    this.bufferBase = options.bufferBase ?? 0x02800000;
    this._bufferNext = this.bufferBase;
    this._nextHandle = options.startHandle ?? 0x60500010;
  }

  setEngine(engine) { this.engine = engine; return this; }

  setBufferAllocator(alloc, free) {
    if (typeof alloc !== "function" || typeof free !== "function") {
      throw new TypeError("asset buffers require both alloc and free");
    }
    this.bufferAllocator = { alloc, free };
    return this;
  }

  get count() { return this.files.size; }

  register(path, bytes) {
    const key = normalizePath(path);
    if (!key) return false;
    this.files.set(key, asUint8Array(bytes));
    return true;
  }

  registerAsset(path, bytes) { return this.register(path, bytes); }

  has(path) { return this.files.has(normalizePath(path)); }

  /** Open a registered asset. Missing *.sav files behave as empty save files. */
  open(path) {
    const key = normalizePath(path);
    if (!key) return 0;
    if (!this.files.has(key)) {
      if (/\.sav$/i.test(key)) this.files.set(key, new Uint8Array(0));
      else return 0;
    }
    const handle = this._nextHandle;
    this._nextHandle += 16;
    this.handles.set(handle, { path: key, data: this.files.get(key), pos: 0, guestPtr: 0 });
    return handle;
  }

  _get(handle) {
    return typeof handle === "number" || typeof handle === "bigint"
      ? this.handles.get(toNumber(handle)) : null;
  }

  length(handle) {
    const asset = this._get(handle);
    return asset ? asset.data.length : 0;
  }

  remaining(handle) {
    const asset = this._get(handle);
    return asset ? Math.max(0, asset.data.length - asset.pos) : 0;
  }

  /**
   * Read into a typed array (or into linear memory when dst is an address and
   * an engine/memory was supplied). Returns the number of bytes read.
   */
  read(handle, dst, count = 0) {
    const asset = this._get(handle);
    if (!asset) return 0;
    const n = Math.max(0, Math.min(toNumber(count), asset.data.length - asset.pos));
    if (n === 0) return 0;
    const chunk = asset.data.subarray(asset.pos, asset.pos + n);
    if (dst == null) {
      asset.pos += n;
      return chunk.slice();
    }
    if (typeof dst === "number" || typeof dst === "bigint") {
      if (!this._writeMemory(toNumber(dst), chunk)) return 0;
      asset.pos += n;
      return n;
    }
    if (ArrayBuffer.isView(dst)) {
      const out = new Uint8Array(dst.buffer, dst.byteOffset, dst.byteLength);
      out.set(chunk, 0);
      asset.pos += n;
      return n;
    }
    return 0;
  }

  /** Explicit engine variant used by the AAsset_read shim in run_v2.mjs. */
  readToWasm(engine, handle, dst, count) {
    const asset = this._get(handle);
    if (!asset) return 0;
    if (engine && !this.engine) this.engine = engine;
    const n = Math.max(0, Math.min(toNumber(count), asset.data.length - asset.pos));
    if (n === 0) return 0;
    const chunk = asset.data.subarray(asset.pos, asset.pos + n);
    if (!this._writeMemory(toNumber(dst), chunk, engine || this.engine)) return 0;
    asset.pos += n;
    return n;
  }

  seek(handle, off, whence = 0) {
    const asset = this._get(handle);
    if (!asset) return -1;
    const delta = toNumber(off);
    let pos = delta;
    if (whence === 1 || whence === "cur") pos = asset.pos + delta;
    else if (whence === 2 || whence === "end") pos = asset.data.length + delta;
    asset.pos = Math.max(0, Math.min(pos, asset.data.length));
    return asset.pos;
  }

  close(handle) {
    const asset = this._get(handle);
    if (!asset) return -1;
    this.handles.delete(toNumber(handle));
    asset.releaseBuffer?.(asset.guestPtr);
    return 0;
  }

  closeAll() {
    for (const handle of this.handles.keys()) this.close(handle);
  }

  /** Full asset bytes (AAsset_getBuffer equivalent at the JS level). */
  getBuffer(handle) {
    const asset = this._get(handle);
    return asset ? asset.data : null;
  }

  /** Guest address of a stable in-memory copy (AAsset_getBuffer shim). */
  dataPointer(handle) {
    const asset = this._get(handle);
    if (!asset) return 0;
    if (asset.guestPtr) return asset.guestPtr;
    const mem = this._memoryView();
    if (!mem) return 0;
    const size = asset.data.length + 1;
    const allocator = this.bufferAllocator;
    const ptr = allocator ? Number(allocator.alloc(size)) : this._bufferNext;
    if (!Number.isSafeInteger(ptr) || ptr <= 0) return 0;
    if (ptr + size > mem.length) {
      allocator?.free(ptr);
      return 0;
    }
    mem.set(asset.data, ptr);
    mem[ptr + asset.data.length] = 0;
    asset.guestPtr = ptr;
    if (allocator) asset.releaseBuffer = allocator.free;
    else this._bufferNext += Math.ceil(size / 16) * 16;
    return ptr;
  }

  /** Read a NUL-terminated string from engine memory at register `reg`. */
  readCString(engine, reg) {
    const e = engine || this.engine;
    if (!e) return "";
    if (engine && !this.engine) this.engine = engine;
    const addr = typeof reg === "number" && reg >= 0 && reg <= 31 && e.reg_read_i64
      ? Number(e.reg_read_i64(reg)) : toNumber(reg);
    const bytes = e.mem_read ? e.mem_read(addr, 4096) : this._memoryView()?.subarray(addr, addr + 4096);
    if (!bytes) return "";
    let end = 0;
    while (end < bytes.length && bytes[end] !== 0) end++;
    return new TextDecoder().decode(bytes.subarray(0, end));
  }

  _memoryView() {
    if (this.memory instanceof ArrayBuffer) return new Uint8Array(this.memory);
    if (ArrayBuffer.isView(this.memory)) {
      return new Uint8Array(this.memory.buffer, this.memory.byteOffset, this.memory.byteLength);
    }
    const e = this.engine;
    const buffer = e && (e.buffer || (e.memory && e.memory.buffer));
    if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
    return null;
  }

  _writeMemory(dst, bytes, engine = this.engine) {
    if (!Number.isSafeInteger(dst) || dst < 0) return false;
    if (engine && typeof engine.mem_write === "function") {
      return engine.mem_write(dst, bytes) !== false;
    }
    const mem = this._memoryView();
    if (!mem || dst + bytes.length > mem.length) return false;
    mem.set(bytes, dst);
    return true;
  }
}

const defaultVfs = new AssetVFS();

/** Top-level wrappers over the default VFS (simple functional API). */
export function registerAsset(path, bytes) { return defaultVfs.register(path, bytes); }
export function open(path) { return defaultVfs.open(path); }
export function read(handle, dst, count) { return defaultVfs.read(handle, dst, count); }
export function length(handle) { return defaultVfs.length(handle); }
export function remaining(handle) { return defaultVfs.remaining(handle); }
export function seek(handle, off, whence) { return defaultVfs.seek(handle, off, whence); }
export function close(handle) { return defaultVfs.close(handle); }
export function getBuffer(handle) { return defaultVfs.getBuffer(handle); }
export function readToWasm(engine, handle, dst, count) {
  return defaultVfs.readToWasm(engine, handle, dst, count);
}
export function getAssetVFS() { return defaultVfs; }

/**
 * HQ texture sibling for a base texture path, or null when none applies.
 *
 * Opt-in enhancement only (see docs/verification/GRAPHICS_HQ_TEXTURES.md):
 * the shipped guest never requests `_hq` files, so substituting them is a
 * deliberate deviation from the original asset choice, applied at this fetch
 * layer only. The guest still opens the base path. Restricted to `.amct`
 * texture containers so non-texture assets are never rewritten.
 */
export function hqSiblingPath(path) {
  if (typeof path !== "string" || !/\.amct$/i.test(path)) return null;
  if (/_hq\.amct$/i.test(path)) return null;
  return path.replace(/\.amct$/i, "_hq.amct");
}

/**
 * Plan HQ substitutions for a manifest: one record per base `.amct` entry
 * whose `<name>_hq.amct` sibling is also listed in the manifest.
 */
export function resolveHqSubstitutions(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const byPath = new Map();
  for (const entry of list) {
    const p = typeof entry === "string" ? entry : entry?.path;
    if (p) byPath.set(normalizePath(p), entry);
  }
  const out = [];
  for (const entry of list) {
    const p = typeof entry === "string" ? entry : entry?.path;
    if (!p) continue;
    const sibling = hqSiblingPath(p);
    if (!sibling) continue;
    const hqEntry = byPath.get(normalizePath(sibling));
    if (!hqEntry) continue;
    out.push({
      basePath: p,
      hqPath: typeof hqEntry === "string" ? hqEntry : hqEntry.path,
      baseSize: typeof entry === "string" ? undefined : entry?.size,
      hqSize: typeof hqEntry === "string" ? undefined : hqEntry?.size,
    });
  }
  return out;
}

/**
 * Fetch every asset listed in an emitted asset_manifest.json into a VFS.
 * Entries may be `{path, size}` objects or plain path strings.
 *
 * Options:
 * - `hqTextures` (alias `hqVariants`): when true, a base `.amct` entry with
 *   a `_hq.amct` sibling in the manifest is fetched from the sibling's URL,
 *   size-checked against the sibling's manifest record, and registered under
 *   the base path. The sibling entry itself registers the same shared bytes
 *   under its own path, so the VFS entry count is unchanged and no bytes are
 *   fetched or stored twice. Default false (library/Node use stays faithful
 *   to the shipped guest's base-texture choice).
 */
export async function fetchAssetsFromManifest(manifest, options = {}) {
  const vfs = options.vfs || new AssetVFS();
  const fetchFn = options.fetchFn || globalThis.fetch;
  const baseUrl = (options.baseUrl ?? "/assets/").replace(/\/?$/, "/");
  const onError = options.onError || ((err) => {
    if (typeof console !== "undefined" && console.warn) console.warn("[vfs] fetch failed", err);
  });
  const hqEnabled = options.hqTextures ?? options.hqVariants ?? false;
  const entries = Array.isArray(manifest) ? manifest : (manifest.assets || []);
  const substitutions = hqEnabled ? resolveHqSubstitutions(entries) : [];
  const subByBase = new Map(substitutions.map((s) => [normalizePath(s.basePath), s]));
  const entryByNormalized = new Map();
  for (const e of entries) {
    const p = typeof e === "string" ? e : e?.path;
    if (p) entryByNormalized.set(normalizePath(p), e);
  }
  // One fetch per distinct source path: a substituted base entry and its
  // `_hq` entry share the same Uint8Array, so storage is not duplicated.
  const fetchCache = new Map();
  const fetchSource = (sourceEntry, sourcePath) => {
    const key = normalizePath(sourcePath);
    if (!fetchCache.has(key)) {
      fetchCache.set(key, (async () => {
        const response = await fetchFn(baseUrl + encodeURI(sourcePath));
        if (!response || !response.ok && response.status !== 0) throw new Error("HTTP " + response?.status);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const expected = typeof sourceEntry === "string" ? undefined : sourceEntry?.size;
        if (expected !== undefined && bytes.byteLength !== expected) {
          throw new Error("expected " + expected + " bytes, received " + bytes.byteLength);
        }
        return bytes;
      })());
    }
    return fetchCache.get(key);
  };
  const applied = [];
  await Promise.all(entries.map(async (entry) => {
    const path = typeof entry === "string" ? entry : entry?.path;
    if (!path) return;
    const sub = hqEnabled ? subByBase.get(normalizePath(path)) : null;
    const sourcePath = sub ? sub.hqPath : path;
    const sourceEntry = sub ? entryByNormalized.get(normalizePath(sub.hqPath)) : entry;
    try {
      const bytes = await fetchSource(sourceEntry, sourcePath);
      vfs.register(path, bytes);
      if (sub) applied.push({ ...sub });
    } catch (err) { onError(err, path); }
  }));
  applied.sort((a, b) => a.basePath.localeCompare(b.basePath));
  vfs.hqTexturesEnabled = Boolean(hqEnabled);
  vfs.hqSubstitutions = applied;
  return vfs;
}

/** Convenience: fetch the manifest JSON itself, then all of its assets. */
export async function loadManifest(vfs, manifestUrl = "/asset_manifest.json", options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const response = await fetchFn(manifestUrl);
  if (!response || (!response.ok && response.status !== 0)) throw new Error("manifest fetch failed");
  const manifest = await response.json();
  return fetchAssetsFromManifest(manifest, { ...options, vfs });
}

export default AssetVFS;
