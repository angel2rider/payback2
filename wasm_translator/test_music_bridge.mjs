#!/usr/bin/env node
/** Node regression gate for the Android music surface (W1.3 / P5).
 *
 * Boots the real pinned scene.wasm through createSceneRuntime() with a fake
 * HTMLAudioElement factory, then drives the same JNI entry the engine uses:
 * CallVoidMethodV(activity, GetMethodID("ANDROID_startMusic"/"ANDROID_stopMusic"),
 * va_list) -- the engine helper at img+0xe6a9c forwards an AAPCS64 va_list.
 *
 *   1. startMusic(-2) creates one element for web/audio/music.m4a, looping at
 *      volume 1.0, and calls play().
 *   2. stopMusic() pauses it.
 *   3. startMusic(-3) is the engine's stop sentinel (release, no warning).
 *   4. startMusic(-1) and startMusic(n >= 0) are unsupported device-library
 *      tracks: no playback, one scoped warning each (index 0 is the host
 *      playlist and plays the bundled file).
 *   5. A rejected play() (autoplay policy) warns and retries on gesture().
 *   6. The guest playlist list is [stop, all songs, "Payback music"]; selecting
 *      index 2 in the settings cell and running the guest music updater
 *      (f_ee3f8) maps to Java track 0 and plays the bundled file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fetchAssetsFromManifest } from "./asset_vfs.mjs";
import { createSceneRuntime } from "./scene_runtime.mjs";
import { K_ID } from "./jni_env_shim.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const TIMEOUT_MS = Number(process.env.PB_SCENE_BOOT_TIMEOUT_MS || 30000);
const CLASS = "net/apex_designs/payback2/PaybackActivity";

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

/** Minimal HTMLAudioElement stand-in: records every call the bridge makes. */
class FakeAudio {
  static instances = [];
  constructor(src) {
    this.src = src;
    this.loop = false;
    this.volume = 1;
    this.preload = "";
    this.paused = true;
    this.currentTime = 0;
    this.playCalls = 0;
    this.pauseCalls = 0;
    this.rejectNext = null;
    FakeAudio.instances.push(this);
  }
  play() {
    this.playCalls++;
    if (this.rejectNext) {
      const err = this.rejectNext;
      this.rejectNext = null;
      return Promise.reject(err);
    }
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.pauseCalls++;
    this.paused = true;
  }
}

const webUrl = new URL("web/", pathToFileURL(ROOT + path.sep));
const vfs = await fetchAssetsFromManifest(assetManifest, {
  fetchFn: fetchImpl,
  baseUrl: pathToFileURL(path.join(ROOT, "web/assets") + path.sep).href,
});
const runtime = await createSceneRuntime({
  wasmBytes, elfBytes, symbolMap, aliasMap, vfs,
  gl: makeMockGl(), onPresent: () => {}, strict: true, fetchImpl,
  width: 1920, height: 1080, webUrl,
  audioFactory: (src) => new FakeAudio(src),
  ...(process.env.PB_ALLOW_INSTRUMENTED === "1" ? { allowInstrumented: true } : {}),
});
// Opt-in diagnostic: PB_JNI_VOID_TRACE=1 logs every CallVoidMethodV method
// name and first int argument.  This is how the va_list parse is checked
// against the real guest helper (img+0xe6a9c) without a browser: boot calls
// ANDROID_StorePhrase with sequential ints, for example.
if (process.env.PB_JNI_VOID_TRACE === "1") {
  const vaAddr = [...runtime.jni.handlers.entries()]
    .find(([, h]) => h.name === "JNIEnv::CallVoidMethodV")[0];
  const handler = runtime.jni.handlers.get(vaAddr);
  const original = handler.fn;
  handler.fn = (a) => {
    const dv = new DataView(runtime.memory.buffer);
    const p = Number(BigInt.asUintN(64, BigInt(a[3] || 0)));
    let arg0 = null, grOffs = null;
    if (p && p + 32 <= dv.byteLength) {
      const stack = Number(dv.getBigUint64(p, true));
      const grTop = Number(dv.getBigUint64(p + 8, true));
      grOffs = dv.getInt32(p + 24, true);
      arg0 = dv.getInt32(grOffs < 0 ? grTop + grOffs : stack, true);
    }
    console.log(`VOIDV ${runtime.jni.refs.nameOf(a[2])} arg0=${arg0} grOffs=${grOffs}`);
    return original(a);
  };
}

await withDeadline("boot", () => runtime.boot());
await withDeadline("step", () => runtime.step());
// Let the menu loop present a few frames: if the guest requests music during
// startup, the va_list parse runs against a real guest call.
const stop = new AbortController();
try {
  await withDeadline("menu-loop-ready", async () => {
    while (!stop.signal.aborted && runtime.stats.presents < 5) {
      await delay(20, undefined, { signal: stop.signal });
    }
  });
} finally {
  stop.abort();
}
assert.equal(runtime.firstFailure(), null, "boot/step must have no failure");

// Drive the installed JNI handler exactly as the guest does.  The engine's
// helper (img+0xe6a9c) fetches the method with GetMethodID and forwards its own
// AAPCS64 va_list to CallVoidMethodV (slot 62).  The va_list below has the same
// shape the helper builds: __gr_offs is negative, so the int argument is read
// from __gr_top + __gr_offs.  Method IDs are minted with the same name/sig.
const handlerAddr = (name) => {
  const hit = [...runtime.jni.handlers.entries()].find(([, h]) => h.name === name);
  assert.ok(hit, `${name} must be installed`);
  return hit[0];
};
const callVoidVAddr = handlerAddr("JNIEnv::CallVoidMethodV");
const refs = runtime.jni.refs;
const SCRATCH = refs.arena + refs.arenaSize - 0x100;
// The GP save area must not overlap the 32-byte va_list at SCRATCH.
const GR_TOP = SCRATCH + 0x80;
function callVoidV(name, arg = 0, sig = "(I)V") {
  const dv = new DataView(runtime.memory.buffer);
  dv.setBigUint64(SCRATCH, 0n, true);                  // __stack
  dv.setBigUint64(SCRATCH + 8, BigInt(GR_TOP), true);  // __gr_top
  dv.setBigUint64(SCRATCH + 16, 0n, true);             // __vr_top
  dv.setInt32(SCRATCH + 24, -0x28, true);              // __gr_offs
  dv.setInt32(SCRATCH + 28, -0x80, true);              // __vr_offs
  dv.setInt32(GR_TOP - 0x28, arg, true);               // first GP argument
  const mid = refs.mint(K_ID, CLASS, name, sig, true);
  runtime.jni(callVoidVAddr, [0n, 0n, BigInt(mid), BigInt(SCRATCH)]);
}
const callStart = (track) => callVoidV("ANDROID_startMusic", track);
const callStop = () => callVoidV("ANDROID_stopMusic", 0, "()V");
const tick = () => delay(0);

const checks = [];
function pass(name, detail = "") {
  checks.push(name);
  console.log(`PASS ${name}${detail ? ": " + detail : ""}`);
}
const musicWarnings = () =>
  runtime.stats.warnings.filter((w) => String(w).startsWith("music:"));

const music = runtime.music;
assert.ok(music, "runtime must expose the music bridge");
// If the guest asked for music during boot, the va_list parse above already ran
// against a real guest call.  Record it (do not assume it happens: menus may
// not request music in this configuration) before normalizing state.
const bootMusic = music.telemetry();
if (bootMusic.requested.length) {
  console.log(`INFO guest music requests during boot: ${bootMusic.requested.join(",")}`);
}
// Normalize whatever the menu boot requested, then measure from a clean state.
music.stopMusic();
const existing = FakeAudio.instances.at(-1) || null;
const basePlays = existing?.playCalls || 0;
const basePauses = existing?.pauseCalls || 0;

// 1. Bundled track: one looping element at volume 1.0, played.
callStart(-2);
await tick();
const el = FakeAudio.instances.at(-1);
assert.ok(el, "startMusic(-2) must create the audio element");
assert.equal(el.src, new URL("audio/music.m4a", webUrl).href, "bundled music URL");
assert.equal(el.loop, true, "bundled music loops");
assert.equal(el.volume, 1, "bundled music volume is 1.0");
assert.equal(el.playCalls, basePlays + 1, "startMusic(-2) calls play() once");
assert.equal(el.paused, false, "bundled music is playing");
pass("startMusic(-2) plays web/audio/music.m4a looping at volume 1.0");

// 2. stopMusic pauses.
callStop();
assert.equal(el.pauseCalls, basePauses + 1, "stopMusic calls pause() once");
assert.equal(el.paused, true, "stopMusic leaves the element paused");
pass("stopMusic pauses playback");

// 3. -3 is the engine's stop sentinel: release, but no unsupported warning.
const warnBefore = musicWarnings().length;
callStart(-2);
await tick();
const playsBeforeSentinel = el.playCalls;
callStart(-3);
assert.equal(el.paused, true, "startMusic(-3) releases/stops the player");
assert.equal(el.playCalls, playsBeforeSentinel, "startMusic(-3) starts nothing");
assert.equal(musicWarnings().length, warnBefore,
  "startMusic(-3) is a stop, not an unsupported device track");
pass("startMusic(-3) stops without a device-library warning");

// 4. Device-library tracks are unsupported, warned once each, never played.
const playsBeforeDevice = el.playCalls;
callStart(-1);
callStart(3);
await tick();
assert.equal(el.playCalls, playsBeforeDevice, "device tracks must not play");
const deviceWarnings = musicWarnings().filter((w) => w.includes("device music library"));
assert.ok(deviceWarnings.some((w) => w.includes("track -1")), "warns for -1");
assert.ok(deviceWarnings.some((w) => w.includes("track 3")), "warns for 3");
callStart(-1);
assert.equal(musicWarnings().filter((w) => w.includes("track -1")).length, 1,
  "repeated requests do not spam the warning");
pass("-1 and >=0 are unsupported with one scoped warning each");

// 5. Autoplay policy: rejected play() warns, gesture() retries.
el.rejectNext = Object.assign(new Error("play() failed"), { name: "NotAllowedError" });
callStart(-2);
await tick();
assert.ok(musicWarnings().some((w) => w.includes("blocked") && w.includes("gesture")),
  "a blocked play() records a retry warning");
const blockedPlays = el.playCalls;
await runtime.resumeAudio(); // the same entry point the page calls on a gesture
await tick();
assert.equal(el.playCalls, blockedPlays + 1, "gesture retries the play()");
assert.equal(el.paused, false, "music plays after the gesture");
pass("blocked autoplay warns and retries on the next gesture");

// 6. Guest playlist selection.  The rebuilt list is
//    [stop, all device songs, "Payback music"]; settings+0x1c0 holds the
//    selected list index, and f_ee3f8 maps n=2 to Java track 0.
const view = () => new DataView(runtime.memory.buffer);
const listDeadline = Date.now() + 5000;
while (view().getInt32(0x3b0ae8, true) < 3 && Date.now() < listDeadline) await delay(10);
const dv = view();
const listBase = Number(dv.getBigUint64(0x3b0ae0, true));
const listCount = dv.getInt32(0x3b0ae8, true);
assert.equal(listCount, 3, "two synthetic entries + one host playlist");
// Each 0x18-byte entry is { char name[16]; int64 id; } (measured layout).
const entry = (i) => {
  const off = listBase + i * 0x18;
  let name = "";
  for (let k = 0; k < 16; k++) {
    const b = dv.getUint8(off + k);
    if (!b) break;
    name += String.fromCharCode(b);
  }
  return { name, id: dv.getBigUint64(off + 0x10, true) };
};
assert.equal(entry(2).name, "Payback music", "host playlist name in the guest list");
assert.equal(entry(2).id, 1n, "host playlist id in the guest list");
const settingsPtr = Number(dv.getBigUint64(0x38dad0, true));
const musicIndexAddr = settingsPtr + 0x1c0;
assert.ok(dv.getInt32(musicIndexAddr, true) >= 0 &&
  dv.getInt32(musicIndexAddr, true) <= 2, "settings readout is a valid list index");
// The OPTIONS row 4 right arrow writes this cell; simulate the selection.
dv.setInt32(musicIndexAddr, 2, true);
assert.equal(dv.getInt32(musicIndexAddr, true), 2, "settings readout");
music.stopMusic();
const playsBeforePlaylist = el.playCalls;
await runtime.threads.callMain("f_ee3f8", 0n);
await tick();
assert.equal(el.playCalls, playsBeforePlaylist + 1,
  "guest n=2 selects Java track 0 and calls play()");
assert.equal(el.paused, false, "playlist selection plays the bundled file");
assert.equal(el.loop, true, "playlist selection keeps looping");
assert.equal(el.volume, 1, "playlist selection keeps volume 1.0");
pass('guest playlist n=2 -> track 0 plays "Payback music"');

// 7. Telemetry exposes the bridge.
runtime.refreshAudio();
assert.equal(runtime.audio.music?.track, 0, "telemetry track (host playlist index)");
assert.equal(runtime.audio.music?.state, "playing", "telemetry state");
assert.equal(runtime.audio.music?.loop, true, "telemetry loop");
pass("audio telemetry exposes the music bridge state");

// 8. The served asset is the documented extraction, when present.
const musicFile = path.join(ROOT, "web/audio/music.m4a");
if (fs.existsSync(musicFile)) {
  assert.equal(fs.statSync(musicFile).size, 1601847,
    "web/audio/music.m4a must be the documented 1,601,847-byte extraction");
  pass("served music.m4a is the documented 1,601,847-byte extraction");
}

runtime.dispose();
console.log(`ALL MUSIC BRIDGE CHECKS PASSED (${checks.length}/${checks.length})`);
