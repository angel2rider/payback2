// A3 speech-path probe: what the .ama speech path and the objective/zone
// dispatcher actually look like at runtime.
//
// Node only (no browser, no audio device, no window). Boots the pinned
// scene.wasm through createSceneRuntime() with a mock GL, drives the menus with
// guest pointer events, then samples the guest structures that decide whether a
// speech clip can exist:
//
//   speech request ring   0x1425e10  (16 slots x 0x10, state byte at +8, clip s16 at +0xc)
//   ring count/cursors    0x1425dec (count), 0x3a7034 (read), 0x3a7038 (write)
//   speech tick gate      0x3a702c  (must be 2) and state 0x1425de4
//   speech stream handle  0x38e118 -> 0x14057d8 holds the live .ama stream
//   objective zone table  0x2497e30  (count 0x2496cf8, stride 0x24)
//   dispatcher call gate  *(0x38df10)+4 must be 8 or -1 (site 0x18f3ac)
//   player object         i64(0x1526a38 + i16(0x1528a40 + i32(0x1563d08)*0x108 + 0xb4) * 8)
//                         position s32 pairs at +4/+8 (11 fractional bits),
//                         type byte +0x1733, group +0x16e4, state +0x164c
//
// Addresses are guest virtual addresses of the pinned engine
// 400228b6…66b7fd; re-derive them from the disassembly before trusting them
// against a different engine build.
//
// usage:
//   node tools/cover/a3_speech_probe.mjs                       # known-good Brawl route
//   PB_ROUTE=mission node tools/cover/a3_speech_probe.mjs      # menu cell that entered a zone-mission
//   PB_INJECT=1 PB_ROUTE=mission node tools/cover/a3_speech_probe.mjs
//     ^ diagnostic positive control: writes ONE request into the speech ring
//       exactly as the guest enqueue 0x131b30 does (state 2, clip 86, speaker =
//       the live player object) to show the guest's own path builder, asset
//       open and stream slot working. This is NOT a guest trigger and must
//       never be reported as one.
//
// Output is one JSON line per sample ("S {...}") plus "SPEECHOPENS" listing the
// .ama paths the guest opened. All-zero samples are meaningless without the
// mission-object/zone markers in the same line.
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO = path.resolve(HERE, "../..");
const W = path.join(REPO, "wasm_translator");
const { createSceneRuntime } = await import(pathToFileURL(path.join(W, "scene_runtime.mjs")).href);
const { fetchAssetsFromManifest } = await import(pathToFileURL(path.join(W, "asset_vfs.mjs")).href);

const symbolMap = JSON.parse(fs.readFileSync(path.join(W, "symbol_map.json"), "utf8"));
const aliasMap = JSON.parse(fs.readFileSync(path.join(W, "alias_map.json"), "utf8"));
const wasmBytes = fs.readFileSync(process.env.PB_SCENE_WASM || path.join(W, "scene.wasm"));
const elfBytes = fs.readFileSync(path.join(REPO, "web/engine/libpayback2.so"));
const assetManifest = JSON.parse(fs.readFileSync(path.join(W, "asset_manifest.json"), "utf8"));

const fetchImpl = async (url) => {
  const u = new URL(String(url), pathToFileURL(W + "/"));
  const p = u.protocol === "file:" ? decodeURIComponent(u.pathname) : path.join(REPO, u.pathname);
  return {
    ok: true, status: 200,
    text: () => Promise.resolve(fs.readFileSync(p, "utf8")),
    arrayBuffer: async () => {
      const b = fs.readFileSync(p);
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
  };
};

class FakeAudio {
  constructor(src) { this.src = src; this.loop = false; this.volume = 1; this.paused = true; this.currentTime = 0; }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  addEventListener() {}
  removeEventListener() {}
}

function makeMockGl() {
  let nextObj = 1;
  const base = {
    canvas: { width: 1920, height: 1080 },
    drawingBufferWidth: 1920, drawingBufferHeight: 1080,
    getError: () => 0, checkFramebufferStatus: () => 0x8CD5,
    getShaderParameter: () => true, getProgramParameter: () => true,
    getShaderInfoLog: () => "", getProgramInfoLog: () => "",
    getString: () => "WebGL 2.0 Mock", getSupportedExtensions: () => [],
    getParameter: (p) => {
      if (p === 0x86A3) return [];
      if (p === 0x86A2) return 0;
      if (p === 0x0D3A) return [4096, 4096];
      if (p === 0x0BA2 || p === 0x0C10) return [0, 0, 1920, 1080];
      if (p === 0x8869) return 16;
      if (p === 0x0D33) return 4096;
      if (p === 0x8872 || p === 0x8B4D) return 16;
      return 0;
    },
    getUniformLocation: () => ({ id: nextObj++ }), getAttribLocation: () => 0,
    createShader: () => ({ id: nextObj++ }), createProgram: () => ({ id: nextObj++ }),
    createBuffer: () => ({ id: nextObj++ }), createTexture: () => ({ id: nextObj++ }),
    createFramebuffer: () => ({ id: nextObj++ }), createRenderbuffer: () => ({ id: nextObj++ }),
    createVertexArray: () => ({ id: nextObj++ }), isContextLost: () => false,
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === "string" && /^[A-Z0-9_]+$/.test(prop)) return 0;
      return () => 0;
    },
  });
}

const store = (() => { const files = new Map(); return {
  loadAll: () => [...files.entries()].map(([k, v]) => [k, v.slice()]),
  save: (p, b) => files.set(p, Uint8Array.from(b)),
  delete: (p) => files.delete(p),
}; })();

const vfs = await fetchAssetsFromManifest(assetManifest, {
  fetchFn: fetchImpl, baseUrl: pathToFileURL(path.join(REPO, "web/assets") + path.sep).href,
});
const rt = await createSceneRuntime({
  wasmBytes, elfBytes, symbolMap, aliasMap, vfs,
  gl: makeMockGl(), onPresent: () => {}, strict: true, fetchImpl,
  width: 1920, height: 1080,
  webUrl: new URL("web/", pathToFileURL(REPO + path.sep)),
  persist: store, audioFactory: (src) => new FakeAudio(src),
});

const speechOpens = [];
const guestOpen = vfs.open.bind(vfs);
vfs.open = (p) => { if (/speech/i.test(String(p))) speechOpens.push(String(p)); return guestOpen(p); };

const dv = () => new DataView(rt.memory.buffer, 0, rt.memory.buffer.byteLength);
const ok = (a, n) => Number.isFinite(a) && a >= 0 && a + n <= rt.memory.buffer.byteLength;
const u8 = (a) => (ok(a, 1) ? dv().getUint8(a) : null);
const i16 = (a) => (ok(a, 2) ? dv().getInt16(a, true) : null);
const i32 = (a) => (ok(a, 4) ? dv().getInt32(a, true) : null);
const p64 = (a) => (ok(a, 8) ? Number(dv().getBigUint64(a, true)) : null);

const ZONE_TABLE = 0x2497e30, ZONE_COUNT = 0x2496cf8, ZONE_IDX = 0x3afee9c;
const RING = 0x1425e10, RING_COUNT = 0x1425dec, RING_W = 0x3a7038, RING_R = 0x3a7034;
const SPEECH_STATE = 0x1425de4, SPEECH_GATE = 0x3a702c, STREAM_GOT = 0x38e118;
const SLOT_BASE = 0x1528a40, OBJ_TABLE = 0x1526a38, MISSION_OBJ_GOT = 0x38df10;

const streamPtr = () => { const cell = p64(STREAM_GOT); return cell === null ? null : p64(cell); };

function playerObj() {
  const idx = i32(0x1563d08);
  if (idx === null || idx < 0 || idx > 4096) return { idx, obj: null };
  const slot = SLOT_BASE + idx * 0x108;
  const entIdx = i16(slot + 0xb4);
  if (entIdx === null || entIdx < 0 || entIdx > 65535) return { idx, entIdx, obj: null };
  const obj = p64(OBJ_TABLE + entIdx * 8);
  return { idx, entIdx, obj: ok(obj, 0x1800) ? obj : null };
}

const zones = () => {
  const n = Math.max(0, Math.min(99, i16(ZONE_COUNT) || 0));
  const entries = [];
  for (let i = 0; i < n; i++) {
    const e = ZONE_TABLE + i * 0x24;
    entries.push({ id: i32(e), kind: i32(e + 4), x: i32(e + 8), y: i32(e + 12),
      f10: i32(e + 0x10), flag: u8(e + 0x14), kind2: i32(e + 0x18), timer: i32(e + 0x1c) });
  }
  return { n, idx: i32(ZONE_IDX), entries };
};

const ring = () => {
  const n = i16(RING_COUNT) || 0;
  const slots = [];
  for (let i = 0; i < Math.max(0, Math.min(16, n + 1)); i++) {
    const s = RING + i * 0x10;
    const state = u8(s + 8);
    if (state) slots.push({ i, state, clip: i16(s + 0xc), b9: u8(s + 9) });
  }
  return { n, w: i32(RING_W), r: i32(RING_R), tickState: i16(SPEECH_STATE),
    gate: u8(SPEECH_GATE), stream: streamPtr(), slots };
};

function sample(tag) {
  const p = playerObj();
  const mo = p64(MISSION_OBJ_GOT);
  const player = p.obj ? {
    x: i32(p.obj + 4) / 2048, y: i32(p.obj + 8) / 2048,
    type: u8(p.obj + 0x1733), group: i16(p.obj + 0x16e4), state: i16(p.obj + 0x164c),
  } : null;
  console.log("S " + JSON.stringify({ tag, presents: rt.stats.presents,
    soundHighWater: i16(0x3a7000),
    missionType: mo ? i32(mo + 4) : null,
    player: player && { ...player, obj: "0x" + p.obj.toString(16) },
    zones: zones(), ring: ring() }));
}

const click = async (x, y, hold = 60) => {
  rt.dispatchPointer({ type: "down", pointerId: 1, x, y, timeStamp: Date.now() });
  await delay(hold);
  rt.dispatchPointer({ type: "up", pointerId: 1, x, y, timeStamp: Date.now() });
  await delay(120);
};

await rt.boot();
await rt.step();
const booted = Date.now();
while (rt.stats.presents < 30 && Date.now() - booted < 60000) await delay(50);
sample("boot");

const route = process.env.PB_ROUTE || "brawl";
if (route === "brawl") {
  await click(960, 540); sample("dismiss");
  await click(1740, 104); sample("play");
  await click(1620, 124); sample("campaign");
  await click(1730, 95); sample("crook");
  await click(1730, 106); sample("mission");
  await delay(2500); sample("entry");
} else {
  await click(960, 540); sample("dismiss");
  await click(1740, 104); sample("play");
  await click(1620, 215); sample("submenu");
  await click(1730, 95); sample("mission");
  await delay(2500); sample("entry");
}

if (process.env.PB_INJECT === "1") {
  let p = playerObj();
  for (let i = 0; i < 60 && !(p && p.obj); i++) { await delay(100); p = playerObj(); }
  const obj = (p && p.obj) || 0;
  // The path builder takes its first two %d arguments from two global ints;
  // zero them so the path matches the Story clip form (00-<clip>.wav.ama).
  dv().setInt32(0x3afe90, 0, true);
  dv().setInt32(0x3afe94, 0, true);
  const w = i32(RING_W) | 0;
  const nw = (w > 14) ? 0 : w + 1;
  dv().setInt32(RING_W, nw, true);
  const slot = RING + nw * 0x10;
  dv().setBigUint64(slot, BigInt(obj), true);
  dv().setUint8(slot + 8, 2);       // state 2 = play requested
  dv().setUint8(slot + 9, 1);
  dv().setUint8(slot + 0xa, 0);
  dv().setInt16(slot + 0xc, Number(process.env.PB_CLIP || 86), true);
  dv().setInt16(RING_COUNT, (i16(RING_COUNT) | 0) + 1, true);
  console.log("INJECT " + JSON.stringify({ speaker: "0x" + Number(obj).toString(16),
    slot: "0x" + slot.toString(16), tickGate: u8(SPEECH_GATE), tickState: i16(SPEECH_STATE) }));
  for (let i = 0; i < 12; i++) { await delay(300); sample("inj" + i); }
}

rt.dispatchPointer({ type: "down", pointerId: 2, x: 194, y: 862, timeStamp: Date.now() });
await delay(80);
rt.dispatchPointer({ type: "move", pointerId: 2, x: 194, y: 660, timeStamp: Date.now() });
for (let i = 0; i < 14; i++) { await delay(400); sample("stick" + i); }
rt.dispatchPointer({ type: "up", pointerId: 2, x: 194, y: 660, timeStamp: Date.now() });
await delay(400); sample("release");

console.log("SPEECHOPENS " + JSON.stringify(speechOpens));
console.log("ERRORS " + JSON.stringify(rt.stats.errors.slice(0, 4)));
process.exit(0);
