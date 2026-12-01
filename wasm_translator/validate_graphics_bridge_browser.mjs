/** Focused browser-registry graphics wiring check (no browser, no game boot).
 *
 * Verifies the startup contract for the static scene path:
 *   - all 12 imported EGL symbols are registered before first use,
 *   - client-index staging wraps the GLES glDrawElements handler and reports
 *     through onClientDraw,
 *   - onDraw observes real draws and onPresent fires only from eglSwapBuffers.
 *
 * Run: node validate_graphics_bridge_browser.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installBridges, createUnicornConstants } from "./browser_shim_registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..", "web");
const fetchImpl = async url => ({
  ok: true,
  text: async () => await fs.readFile(path.join(WEB, path.basename(new URL(url).pathname)), "utf8"),
});
const uc = createUnicornConstants();
const memory = new Uint8Array(1 << 20);
const regs = new Map();
const engine = {
  mem_read: (a, n) => memory.slice(a, a + n),
  mem_write: (a, bytes) => memory.set(bytes, a),
  reg_read_i64: r => regs.get(r) || 0n,
  reg_read_i32: r => Number(BigInt.asIntN(32, regs.get(r) || 0n)),
  reg_write_i64() {},
};
const glCalls = [];
const gl = {
  drawingBufferWidth: 640, drawingBufferHeight: 480,
  DEPTH_BITS: 24, STENCIL_BITS: 8, MAX_TEXTURE_SIZE: 4096,
  getContextAttributes: () => ({ depth: true, stencil: true, antialias: false, samples: 0 }),
  getParameter: p => p === 0x8895 ? null : null,
  getExtension: () => null, getError: () => 0,
  createBuffer: () => ({ buffer: true }), bindBuffer() {}, bufferData() {},
  drawArrays: (...args) => glCalls.push(["drawArrays", ...args]),
  drawElements: (...args) => glCalls.push(["drawElements", ...args]),
};
const shims = new Map();
const draws = [], presents = [], clientDraws = [];
const installed = await installBridges({
  register: (name, handler) => shims.set(name, handler),
  engine, uc, gl, fetchImpl,
  onDraw: info => draws.push(info),
  onPresent: info => presents.push(info),
  onClientDraw: info => clientDraws.push(info),
});

const EGL_NAMES = ["eglGetDisplay", "eglInitialize", "eglChooseConfig", "eglGetConfigAttrib",
  "eglCreateWindowSurface", "eglCreateContext", "eglMakeCurrent", "eglQuerySurface",
  "eglDestroySurface", "eglDestroyContext", "eglTerminate", "eglSwapBuffers"];
assert.ok(EGL_NAMES.every(name => shims.has(name)), "all imported EGL names registered");
assert.ok(installed.clientIndex, "client index staging registered");
assert.equal(installed.installedShims.length, new Set(installed.installedShims).size);

const setX = (i, value) => regs.set(uc["ARM64_REG_X" + i], BigInt(value));
setX(0, 4); setX(1, 3); setX(2, 0x1403); setX(3, 0x8000);
memory.set(new Uint8Array([0, 0, 1, 0, 2, 0]), 0x8000);
assert.equal(shims.get("glDrawElements")(engine), 0);
assert.deepEqual(glCalls.at(-1), ["drawElements", 4, 3, 0x1403, 0]);
assert.equal(clientDraws.length, 1, "onClientDraw observed staged client indices");

setX(0, 4); setX(1, 0); setX(2, 3);
shims.get("glDrawArrays")(engine);
assert.deepEqual(JSON.parse(JSON.stringify(draws.at(-1))),
  { kind: "arrays", mode: 4, first: 0, count: 3 });

assert.equal(shims.get("eglSwapBuffers")(engine), 1);
assert.equal(presents.length, 1);
assert.deepEqual(JSON.parse(JSON.stringify(presents[0])),
  { frame: 1, draws: installed.gles.stats.draws });
console.log("[graphics bridge registry] EGL + client-index + draw/present hooks pass");
