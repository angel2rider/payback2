#!/usr/bin/env node
/** Node regression gate for browser lifecycle / background recovery
 * (M3.5 desktop-scoped + W1.3 music pause-on-hide; R4.5 coverage audit).
 *
 * Part 1 drives createMusicBridge() directly with a fake HTMLAudioElement:
 *   1. pauseForBackground() pauses a playing element in place (no rewind)
 *      and resumeFromBackground() restores it, preserving currentTime.
 *   2. A stopped or never-started bridge is not started by resume.
 *   3. pause/resume are idempotent (no extra play()/pause() calls).
 *   4. A play() blocked before hiding stays pending for a real gesture;
 *      resumeFromBackground() alone does not retry it.
 *   5. A guest stopMusic() while background-paused wins (no resurrection).
 *   6. A guest startMusic() while background-paused is deferred to resume.
 *
 * Part 2 boots the real pinned scene.wasm through createSceneRuntime():
 *   7. runtime.saveState() + music pause/resume cycle does not throw,
 *      corrupt the persisted save, or fault the guest.
 *
 * Scope limit: this is Node/host evidence only. Real mobile browsers,
 * real tab-hide audio behaviour and WebGL context-loss recovery on a GPU
 * still require the manual/device routes in
 * docs/verification/M3_5_LIFECYCLE_RECOVERY.md.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fetchAssetsFromManifest } from "./asset_vfs.mjs";
import { createMusicBridge } from "./music_bridge.mjs";
import { createSceneRuntime } from "./scene_runtime.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const TIMEOUT_MS = Number(process.env.PB_SCENE_BOOT_TIMEOUT_MS || 30000);
const EXPECTED_SAVE_BYTES = 26744;
const tick = () => delay(0);

const checks = [];
function pass(name, detail = "") {
  checks.push(name);
  console.log("PASS " + name + (detail ? ": " + detail : ""));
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

function makeBridge() {
  const made = [];
  const bridge = createMusicBridge({
    src: "fake://music.m4a",
    audioFactory: (src) => {
      const el = new FakeAudio(src);
      made.push(el);
      return el;
    },
  });
  return { bridge, made };
}

// --- Part 1: bridge lifecycle -------------------------------------------------

// 1. Playing -> background pause -> resume restores in place (no rewind).
{
  const { bridge, made } = makeBridge();
  assert.equal(bridge.startMusic(-2), true);
  await tick();
  const el = made.at(-1);
  assert.ok(el, "startMusic must create the element");
  assert.equal(el.paused, false, "music playing before hide");
  el.currentTime = 12.5;
  const paused = bridge.pauseForBackground();
  assert.deepEqual({ paused: paused.paused, wasPlaying: paused.wasPlaying },
    { paused: true, wasPlaying: true });
  assert.equal(el.paused, true, "background pause pauses the element");
  assert.equal(el.currentTime, 12.5, "background pause does not rewind");
  const t = bridge.telemetry();
  assert.equal(t.state, "background-paused");
  assert.equal(t.track, -2, "desired track is remembered while hidden");
  assert.equal(t.backgroundPaused, true);
  assert.equal(t.backgroundWasPlaying, true);
  pass("playing music pauses in place on background (no rewind)");

  // 3 (playing half). Idempotent pause/resume: no extra play/pause calls.
  const plays0 = el.playCalls;
  const pauses0 = el.pauseCalls;
  const again = bridge.pauseForBackground();
  assert.equal(again.paused, false);
  assert.equal(again.already, true);
  assert.equal(el.pauseCalls, pauses0, "second pauseForBackground is a no-op");
  const resumed = bridge.resumeFromBackground();
  assert.equal(resumed.resumed, true, "resume restores a was-playing bridge");
  await tick();
  assert.equal(el.paused, false, "music playing again after resume");
  assert.equal(el.playCalls, plays0 + 1, "resume calls play() exactly once");
  assert.equal(el.currentTime, 12.5, "resume does not rewind");
  const resumed2 = bridge.resumeFromBackground();
  assert.equal(resumed2.resumed, false, "second resume is a no-op");
  assert.equal(el.playCalls, plays0 + 1, "second resume does not call play()");
  assert.equal(bridge.telemetry().backgroundResumes, 1);
  assert.equal(bridge.telemetry().backgroundPauses, 1);
  pass("background pause/resume are idempotent and restore playback once");

  // 2 (stopped half). Stopped music must not be started by resume.
  bridge.stopMusic();
  assert.equal(el.paused, true);
  assert.equal(el.currentTime, 0, "stopMusic rewinds (existing behaviour)");
  const plays1 = el.playCalls;
  const pauses1 = el.pauseCalls;
  const p2 = bridge.pauseForBackground();
  assert.equal(p2.wasPlaying, false);
  assert.equal(el.pauseCalls, pauses1, "pausing a stopped bridge calls no pause()");
  const r2 = bridge.resumeFromBackground();
  assert.equal(r2.resumed, false, "resume must not start stopped music");
  assert.equal(el.playCalls, plays1, "resume after stop calls no play()");
  assert.equal(el.paused, true, "stopped music stays stopped after resume");
  pass("resume does not start music that was stopped before hide");
}

// 2 (never-started half). No element is even created for an idle bridge.
{
  const { bridge, made } = makeBridge();
  bridge.pauseForBackground();
  const r = bridge.resumeFromBackground();
  assert.equal(r.resumed, false);
  assert.equal(made.length, 0, "idle bridge creates no element on bg cycle");
  assert.equal(bridge.telemetry().state, "idle");
  pass("never-started bridge stays silent across a background cycle");
}

// 4. Blocked play() stays pending for a real gesture; resume must not retry.
{
  const { bridge, made } = makeBridge();
  bridge.startMusic(-2);
  const el = made.at(-1);
  el.rejectNext = Object.assign(new Error("play() failed"), { name: "NotAllowedError" });
  // Re-request now that the rejection is armed on the live element.
  bridge.stopMusic();
  bridge.startMusic(-2);
  await tick();
  await tick();
  assert.equal(bridge.telemetry().state, "pending-gesture");
  const plays = el.playCalls;
  const p = bridge.pauseForBackground();
  assert.equal(p.wasPlaying, false, "blocked (never played) is not was-playing");
  const r = bridge.resumeFromBackground();
  assert.equal(r.resumed, false);
  assert.equal(el.playCalls, plays, "resume does not retry a blocked play()");
  bridge.gesture();
  await tick();
  assert.equal(el.paused, false, "a real gesture still unlocks pending music");
  assert.equal(el.playCalls, plays + 1);
  pass("blocked autoplay waits for a gesture, not for tab visibility");

  // 5. Guest stop while background-paused wins over the remembered state.
  bridge.pauseForBackground();
  assert.equal(el.paused, true);
  bridge.stopMusic();
  const plays2 = el.playCalls;
  const r2 = bridge.resumeFromBackground();
  assert.equal(r2.resumed, false, "stop while hidden must not resurrect");
  assert.equal(el.playCalls, plays2);
  assert.equal(el.paused, true);
  pass("stopMusic while background-paused is not resurrected on resume");

  // 6. Guest start while background-paused is deferred until resume.
  bridge.startMusic(-2);
  await tick();
  assert.equal(el.paused, false);
  bridge.pauseForBackground();
  const plays3 = el.playCalls;
  bridge.startMusic(-2);
  assert.equal(el.paused, true, "start while hidden does not play in background");
  assert.equal(el.playCalls, plays3, "deferred start calls no play() yet");
  const r3 = bridge.resumeFromBackground();
  assert.equal(r3.resumed, true, "deferred guest start plays on visible");
  await tick();
  assert.equal(el.paused, false);
  assert.equal(el.playCalls, plays3 + 1);
  pass("startMusic while hidden is deferred and plays on resume");
}

// --- Part 2: real runtime saveState() + pause/resume cycle --------------------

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
        timer = setTimeout(() => reject(new Error(name + " timed out after " + TIMEOUT_MS + " ms")), TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function makePersistStore() {
  const files = new Map();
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
      if (p === 0x86A3) return [];
      if (p === 0x86A2) return 0;
      if (p === 0x0D3A) return [4096, 4096];
      if (p === 0x0BA2 || p === 0x0C10) return [0, 0, 1920, 1080];
      if (p === 0x8869) return 16;
      if (p === 0x0D33) return 4096;
      if (p === 0x8872 || p === 0x8B4D) return 16;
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

const store = makePersistStore();
const vfs = await fetchAssetsFromManifest(assetManifest, {
  fetchFn: fetchImpl,
  baseUrl: pathToFileURL(path.join(ROOT, "web/assets") + path.sep).href,
});
const runtime = await createSceneRuntime({
  wasmBytes, elfBytes, symbolMap, aliasMap, vfs,
  gl: makeMockGl(), onPresent: () => {}, strict: true, fetchImpl,
  width: 1920, height: 1080,
  webUrl: new URL("web/", pathToFileURL(ROOT + path.sep)),
  persist: store,
  audioFactory: (src) => new FakeAudio(src),
  ...(process.env.PB_ALLOW_INSTRUMENTED === "1" ? { allowInstrumented: true } : {}),
});
try {
  await withDeadline("boot", () => runtime.boot());
  await withDeadline("step", () => runtime.step());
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

  const music = runtime.music;
  assert.ok(music, "runtime must expose the music bridge");
  assert.equal(typeof music.pauseForBackground, "function");
  assert.equal(typeof music.resumeFromBackground, "function");

  // Normalize boot-time music requests, then play via the bridge surface.
  music.stopMusic();
  music.startMusic(-2);
  await tick();
  const el = FakeAudio.instances.at(-1);
  assert.ok(el, "runtime music bridge must create its element");
  assert.equal(el.paused, false, "runtime music playing before save cycle");

  // 7a. saveState() alone works and writes the documented save files.
  await withDeadline("saveState-before-hide", () => runtime.saveState());
  assert.equal(runtime.firstFailure(), null);
  assert.equal(store.files.get("Payback.ini")?.length, EXPECTED_SAVE_BYTES);
  assert.equal(store.files.get("Backup.sav")?.length, EXPECTED_SAVE_BYTES);

  // 7b. Hidden-tab cycle: pause music, save again while paused.
  const p = music.pauseForBackground();
  assert.equal(p.wasPlaying, true);
  assert.equal(el.paused, true, "runtime music paused on background");
  assert.equal(music.telemetry().state, "background-paused");
  const savesBefore = store.events.filter((e) => e.op === "save").length;
  await withDeadline("saveState-while-hidden", () => runtime.saveState());
  assert.equal(runtime.firstFailure(), null, "save while bg-paused must not fault");
  assert.ok(store.events.filter((e) => e.op === "save").length > savesBefore,
    "saveState while bg-paused still persists");
  assert.equal(store.files.get("Payback.ini").length, EXPECTED_SAVE_BYTES,
    "save while bg-paused is not corrupted");

  // 7c. Visible again: resume restores playback, runtime stays healthy.
  const plays = el.playCalls;
  const r = music.resumeFromBackground();
  assert.equal(r.resumed, true);
  await tick();
  assert.equal(el.paused, false, "runtime music resumed on foreground");
  assert.equal(el.playCalls, plays + 1);

  // 7d. Stopped music stays stopped across a bg cycle; save still works.
  music.stopMusic();
  const plays2 = el.playCalls;
  music.pauseForBackground();
  const r2 = music.resumeFromBackground();
  assert.equal(r2.resumed, false);
  assert.equal(el.playCalls, plays2, "resume must not restart stopped runtime music");
  assert.equal(el.paused, true);
  await withDeadline("saveState-after-cycle", () => runtime.saveState());
  assert.equal(runtime.firstFailure(), null, "pause/resume+save cycle must not fault");
  assert.equal(store.files.get("Payback.ini").length, EXPECTED_SAVE_BYTES);
  assert.equal(store.files.get("Backup.sav").length, EXPECTED_SAVE_BYTES);
  pass("saveState + music pause/resume cycle persists and does not fault",
    "saveStates=" + runtime.stats.saveStates);
} finally {
  runtime.dispose();
}

console.log("ALL LIFECYCLE RECOVERY CHECKS PASSED (" + checks.length + "/" + checks.length + ")");