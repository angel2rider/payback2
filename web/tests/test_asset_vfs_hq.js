/** HQ texture substitution in asset_vfs.mjs (fixture manifest, no assets). */
import assert from "node:assert/strict";
import {
  AssetVFS, fetchAssetsFromManifest, hqSiblingPath, resolveHqSubstitutions,
} from "../../wasm_translator/asset_vfs.mjs";

const BASE = "Data/Maps/MapTextures/Opaque_Diff_0.amct";
const HQ = "Data/Maps/MapTextures/Opaque_Diff_0_hq.amct";
const ALPHA = "Data/Additional/TexGroupAlpha_0.amct";
const ALPHA_HQ = "Data/Additional/TexGroupAlpha_0_hq.amct";
const NO_SIB = "Data/Additional/NoSibling.amct";
const GLSL = "Data/Shaders/foo.glsl";
const TXT = "Data/Additional/notes.txt";
const TXT_HQ = "Data/Additional/notes_hq.txt";

const bytesByPath = new Map([
  [BASE, "AAA"],
  [HQ, "BBBBB"],
  [ALPHA, "CCCC"],
  [ALPHA_HQ, "DDDDDD"],
  [NO_SIB, "EE"],
  [GLSL, "FFFF"],
  [TXT, "GG"],
  [TXT_HQ, "HHHHHHH"],
]);
const manifest = [...bytesByPath.keys()].map((p) => ({ path: p, size: bytesByPath.get(p).length }));

function fakeFetch(calls) {
  return async (url) => {
    calls.push(url);
    const rel = decodeURIComponent(url).replace(/^\/assets\//, "");
    const text = bytesByPath.get(rel);
    if (text === undefined) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    const buf = new TextEncoder().encode(text).buffer;
    return { ok: true, status: 200, arrayBuffer: async () => buf.slice(0) };
  };
}
const text = (vfs, p) => new TextDecoder().decode(vfs.files.get(p));

// Pure planning.
assert.equal(hqSiblingPath(BASE), HQ);
assert.equal(hqSiblingPath(HQ), null);
assert.equal(hqSiblingPath(TXT), null);
assert.equal(hqSiblingPath(GLSL), null);
const subs = resolveHqSubstitutions(manifest);
assert.deepEqual(subs.map((s) => s.basePath).sort(), [ALPHA, BASE].sort());
assert.equal(subs.find((s) => s.basePath === BASE).hqSize, 5);
assert.equal(subs.find((s) => s.basePath === BASE).baseSize, 3);
console.log("[hq] resolveHqSubstitutions maps only .amct bases with manifest _hq siblings");

// Default OFF (Node/library): base bytes under base paths, every entry fetched.
{
  const calls = [];
  const vfs = await fetchAssetsFromManifest(manifest, { fetchFn: fakeFetch(calls), baseUrl: "/assets/" });
  assert.equal(vfs.count, manifest.length);
  assert.equal(vfs.hqSubstitutions.length, 0);
  assert.equal(text(vfs, BASE), "AAA");
  assert.equal(text(vfs, HQ), "BBBBB");
  assert.ok(calls.some((u) => u.endsWith(encodeURI(BASE))), "base fetched when off");
  console.log("[hq] default off: base textures served faithfully");
}

// Explicit disable beats the alias.
{
  const calls = [];
  const vfs = await fetchAssetsFromManifest(manifest, {
    fetchFn: fakeFetch(calls), baseUrl: "/assets/", hqTextures: false, hqVariants: true,
  });
  assert.equal(text(vfs, BASE), "AAA");
  console.log("[hq] hqTextures:false disables substitution");
}

// ON: _hq bytes registered under base path; count unchanged; one shared fetch.
{
  const calls = [];
  const vfs = await fetchAssetsFromManifest(manifest, {
    fetchFn: fakeFetch(calls), baseUrl: "/assets/", hqTextures: true,
  });
  assert.equal(vfs.count, manifest.length, "VFS entry count unchanged at 841-style parity");
  assert.equal(text(vfs, BASE), "BBBBB");
  assert.equal(text(vfs, ALPHA), "DDDDDD");
  assert.equal(text(vfs, NO_SIB), "EE", "unmatched .amct untouched");
  assert.equal(text(vfs, GLSL), "FFFF", "non-texture untouched");
  assert.equal(text(vfs, TXT), "GG", "non-.amct with _hq sibling untouched");
  assert.ok(vfs.files.get(BASE) === vfs.files.get(HQ), "base and _hq share one Uint8Array");
  assert.equal(calls.filter((u) => u.endsWith(encodeURI(HQ))).length, 1, "_hq fetched once");
  assert.equal(calls.filter((u) => u.endsWith(encodeURI(BASE))).length, 0, "base URL not fetched");
  assert.equal(vfs.hqSubstitutions.length, 2);
  const h = vfs.open(BASE);
  assert.equal(vfs.length(h), 5, "guest opening base path sees the _hq length");
  console.log("[hq] on: _hq bytes under base paths, count/shared-fetch preserved");
}

// Alias hqVariants also enables.
{
  const vfs = await fetchAssetsFromManifest(manifest, {
    fetchFn: fakeFetch([]), baseUrl: "/assets/", hqVariants: true,
  });
  assert.equal(text(vfs, BASE), "BBBBB");
  console.log("[hq] hqVariants alias enables substitution");
}

// Size check uses the _hq record: short _hq bytes fail the base entry, not quietly register.
{
  const bad = manifest.map((e) => e.path === HQ ? { ...e, size: 99 } : e);
  const errors = [];
  const vfs = await fetchAssetsFromManifest(bad, {
    fetchFn: fakeFetch([]), baseUrl: "/assets/", hqTextures: true,
    onError: (err, p) => errors.push(p),
  });
  assert.ok(errors.includes(BASE), "base entry reported on _hq size mismatch");
  assert.ok(!vfs.files.has(BASE), "mismatched base not registered");
  console.log("[hq] size check uses the _hq manifest record");
}

// String-entry manifests (no sizes) still substitute.
{
  const vfs = await fetchAssetsFromManifest([...bytesByPath.keys()], {
    fetchFn: fakeFetch([]), baseUrl: "/assets/", hqTextures: true,
  });
  assert.equal(text(vfs, BASE), "BBBBB");
  assert.equal(vfs.hqSubstitutions[0].hqSize, undefined);
  console.log("[hq] string-entry manifest substitutes without sizes");
}

console.log("[hq] test_asset_vfs_hq: ALL CHECKS PASSED");