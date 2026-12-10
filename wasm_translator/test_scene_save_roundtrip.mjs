#!/usr/bin/env node
/** Durable Node regression gate for browser save write + reload round-trip.
 *
 * Exercises the real pinned scene.wasm + createSceneRuntime() + scene_libc
 * persistence backend:
 *   1. Clean boot -> runtime.saveState() (onSaveInstanceStateNative 0x31d0d8 ->
 *      APP_CMD_SAVE_STATE 0xc -> 0x1575b8 -> 0x210b58 -> 0x1da718 -> 0xef7ec)
 *      writes 26,744-byte Payback.ini and Backup.sav.
 *   2. Fresh runtime boot with the same persist store restores both files at
 *      boot (0x1eb340) and can saveState() again.
 *   3. Corrupt/short persisted bytes do not crash boot and are cleanly
 *      rewritten by saveState().
 *   4. saves: false opts out of persist loadAll/save completely.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fetchAssetsFromManifest } from "./asset_vfs.mjs";
import { createSceneRuntime } from "./scene_runtime.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const TIMEOUT_MS = Number(process.env.PB_SCENE_BOOT_TIMEOUT_MS || 30000);
const EXPECTED_SAVE_BYTES = 26744;

if (!fs.existsSync(path.join(HERE, "symbol_map.json"))) {
  const gen = spawnSync("python3", ["make_symbol_map.py"], { cwd: HERE, encoding: "utf8" });
  if (gen.status !== 0) throw new Error(gen.stderr || gen.stdout || "make_symbol_map.py failed");
}
if (!fs.existsSync(path.join(HERE, "asset_manifest.json"))) {
  const gen = spawnSync("python3", ["assets_manifest.py"], { cwd: HERE, encoding: "utf8" });
  if (gen.status !== 0) throw new Error(gen.stderr || gen.stdout || "assets_manifest.py failed");
}

const symbolMap = JSON.parse(fs.readFileSync(path.join(HERE, "symbol_map.json"), "utf8"));
const aliasMap = JSON.parse(fs.readFileSync(path.join(HERE, "alias_map.json"), "utf8"));
const wasmBytes = fs.readFileSync(process.env.PB_SCENE_WASM || path.join(HERE, "scene.wasm"));
const elfBytes = fs.readFileSync(path.join(ROOT, "web/engine/libpayback2.so"));
const assetManifest = JSON.parse(fs.readFileSync(path.join(HERE, "asset_manifest.json"), "utf8"));

const fetchImpl = async (url) => {
  const u = new URL(String(url), pathToFileURL(HERE + "/"));
  const p = u.protocol === "file:" ? fileURLToPath(u) : path.join(ROOT, u.pathname);
  return {
    ok: true,
    status: 200,
    text: () => Promise.resolve(fs.readFileSync(p, "utf8")),
    arrayBuffer: async () => {
      const bytes = fs.readFileSync(p);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
};

async function withDeadline(name, run) {
  let timer;
  try {
    return await Promise.race([
      run(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${name} timed out after ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function makePersistStore(seed = {}) {
  const files = new Map();
  for (const [k, v] of Object.entries(seed)) files.set(k, Uint8Array.from(v));
  const events = [];
  return {
    files,
    events,
    loadAll() {
      events.push({ op: "loadAll", keys: [...files.keys()] });
      return [...files.entries()].map(([k, v]) => [k, v.slice()]);
    },
    save(filePath, bytes) {
      const copy = Uint8Array.from(bytes);
      files.set(filePath, copy);
      events.push({ op: "save", path: filePath, bytes: copy.length });
    },
  };
}

function makeMockGl() {
  let nextObj = 1;
  const base = {
    canvas: { width: 1920, height: 1080 },
    drawingBufferWidth: 1920,
    drawingBufferHeight: 1080,
    getError: () => 0,
    checkFramebufferStatus: () => 0x8CD5,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getShaderInfoLog: () => "",
    getProgramInfoLog: () => "",
    getString: () => "WebGL 2.0 Mock",
    getSupportedExtensions: () => [],
    getParameter: (p) => {
      if (p === 0x86A3) return []; // COMPRESSED_TEXTURE_FORMATS
      if (p === 0x86A2) return 0;  // NUM_COMPRESSED_TEXTURE_FORMATS
      if (p === 0x0D3A) return [4096, 4096]; // MAX_VIEWPORT_DIMS
      if (p === 0x0BA2 || p === 0x0C10) return [0, 0, 1920, 1080]; // VIEWPORT / SCISSOR_BOX
      if (p === 0x8869) return 16; // MAX_VERTEX_ATTRIBS
      if (p === 0x0D33) return 4096; // MAX_TEXTURE_SIZE
      if (p === 0x8872 || p === 0x8B4D) return 16; // MAX_TEXTURE_IMAGE_UNITS / COMBINED
      return 0;
    },
    getUniformLocation: () => ({ id: nextObj++ }),
    getAttribLocation: () => 0,
    createShader: () => ({ id: nextObj++ }),
    createProgram: () => ({ id: nextObj++ }),
    createBuffer: () => ({ id: nextObj++ }),
    createTexture: () => ({ id: nextObj++ }),
    createFramebuffer: () => ({ id: nextObj++ }),
    createRenderbuffer: () => ({ id: nextObj++ }),
    createVertexArray: () => ({ id: nextObj++ }),
    isContextLost: () => false,
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === "string" && /^[A-Z0-9_]+$/.test(prop)) return 0;
      return () => 0;
    },
  });
}

async function bootRuntime(persist, extraOpts = {}) {
  const vfs = await fetchAssetsFromManifest(assetManifest, {
    fetchFn: fetchImpl,
    baseUrl: pathToFileURL(path.join(ROOT, "web/assets") + path.sep).href,
  });
  const runtime = await createSceneRuntime({
    wasmBytes,
    elfBytes,
    symbolMap,
    aliasMap,
    vfs,
    gl: makeMockGl(),
    onPresent: () => {},
    strict: true,
    fetchImpl,
    width: 1920,
    height: 1080,
    persist,
    ...(process.env.PB_ALLOW_INSTRUMENTED === "1" ? { allowInstrumented: true } : {}),
    ...extraOpts,
  });
  await withDeadline("boot", () => runtime.boot());
  await withDeadline("step", () => runtime.step());
  const stop = new AbortController();
  try {
    await withDeadline("menu-loop-ready", async () => {
      while (!stop.signal.aborted && !runtime.firstFailure() && runtime.stats.presents < 5) {
        await delay(20, undefined, { signal: stop.signal });
      }
    });
  } finally {
    stop.abort();
  }
  assert.equal(runtime.firstFailure(), null, "boot/step must have no failure");
  return runtime;
}

const checks = [];
function pass(name, detail = "") {
  checks.push(name);
  console.log(`PASS ${name}${detail ? ": " + detail : ""}`);
}

// 1. Clean boot + explicit saveState() write
const store = makePersistStore();
const rt1 = await bootRuntime(store);
try {
  const savesBefore = store.events.filter((e) => e.op === "save").length;
  const ret = await withDeadline("saveState-1", () => rt1.saveState());
  assert.equal(ret, 0n, "onSaveInstanceStateNative returns 0 in menu state");
  assert.equal(rt1.stats.saveStates, 1);
  assert.equal(rt1.firstFailure(), null);
  const savesAfter = store.events.filter((e) => e.op === "save");
  assert.ok(savesAfter.length > savesBefore, "saveState must invoke persist.save");
  for (const name of ["Payback.ini", "Backup.sav"]) {
    const buf = store.files.get(name);
    assert.ok(buf instanceof Uint8Array, `missing ${name}`);
    assert.equal(buf.length, EXPECTED_SAVE_BYTES, `${name} byte length`);
  }
  pass("clean boot + saveState writes 26744-byte Payback.ini and Backup.sav",
    `persist_saves=${savesAfter.length}`);
} finally {
  rt1.dispose();
}

// 2. Fresh runtime boot restores persisted saves and supports repeated saveState()
const rt2 = await bootRuntime(store);
try {
  const logText = (l) => (typeof l === "string" ? l : String(l?.message || ""));
  assert.ok(rt2.stats.logs.some((l) => logText(l).includes("persist restored Payback.ini (26744 bytes)")),
    "boot2 must restore Payback.ini");
  assert.ok(rt2.stats.logs.some((l) => logText(l).includes("persist restored Backup.sav (26744 bytes)")),
    "boot2 must restore Backup.sav");
  assert.ok(rt2.stats.logs.some((l) => logText(l).includes("fopen(") &&
    (logText(l).includes("Backup.sav") || logText(l).includes("Payback.ini")) &&
    logText(l).includes('"rb"')),
    "boot2 guest must open restored save file for reading");
  assert.ok(!rt2.stats.logs.some((l) => logText(l).includes("SETTINGS_ReadSaveBuffer")),
    "valid persisted save must deserialize without version error");
  const savesBefore = store.events.filter((e) => e.op === "save").length;
  await withDeadline("saveState-2", () => rt2.saveState());
  assert.equal(rt2.stats.saveStates, 1);
  assert.equal(rt2.firstFailure(), null);
  const savesAfter = store.events.filter((e) => e.op === "save").length;
  assert.ok(savesAfter > savesBefore, "second saveState must persist again");
  assert.equal(store.files.get("Payback.ini").length, EXPECTED_SAVE_BYTES);
  assert.equal(store.files.get("Backup.sav").length, EXPECTED_SAVE_BYTES);
  pass("reload restores persisted saves and repeated saveState succeeds",
    `persist_saves=${savesAfter}`);
} finally {
  rt2.dispose();
}

// 3. Corrupt/short persisted bytes do not crash boot and recover on saveState()
const corruptStore = makePersistStore({
  "Payback.ini": new Uint8Array(37).fill(0xa5),
  "Backup.sav": new Uint8Array(19).fill(0x5a),
});
const rtCorrupt = await bootRuntime(corruptStore);
try {
  await withDeadline("saveState-corrupt", () => rtCorrupt.saveState());
  assert.equal(rtCorrupt.firstFailure(), null);
  assert.equal(corruptStore.files.get("Payback.ini").length, EXPECTED_SAVE_BYTES);
  assert.equal(corruptStore.files.get("Backup.sav").length, EXPECTED_SAVE_BYTES);
  pass("corrupt persisted saves recover cleanly without guest fault");
} finally {
  rtCorrupt.dispose();
}

// 4. saves: false completely disables persist loadAll/save
const disabledStore = makePersistStore();
const rtDisabled = await bootRuntime(disabledStore, { saves: false });
try {
  await withDeadline("saveState-disabled", () => rtDisabled.saveState());
  assert.equal(disabledStore.events.length, 0, "saves:false must not touch persist");
  pass("saves:false opts out of persist loadAll and save");
} finally {
  rtDisabled.dispose();
}

console.log(`ALL SAVE ROUND-TRIP CHECKS PASSED (${checks.length}/${checks.length})`);
