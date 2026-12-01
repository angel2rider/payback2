/** Load the real web/* bridge shims and register them with a host adapter.
 *
 * The bridge modules are classic scripts (they assign `root.installGlesBridge`
 * etc. where `root` is `self` or `globalThis`). We evaluate each one with a
 * private `self` object so nothing leaks into Node's global scope, then call
 * its installer with a `replaceShim(name, handler)` callback wired to the
 * adapter's handler table.
 *
 * Nothing in this module touches the DOM or launches a browser. GL is an
 * injected mock/null object; the bridges already define no-op behaviour for a
 * missing context.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createUnicornConstants } from "./engine_constants.mjs";

export { createUnicornConstants };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..", "web");

/** Evaluate a classic-script bridge in an isolated `self` namespace. */
export function loadBridgeScript(file, webDir = WEB) {
  const source = fs.readFileSync(path.join(webDir, file), "utf8");
  const root = {};
  // The IIFE at the bottom of each bridge picks `self` when it exists.
  new Function("self", `${source}\nreturn self;`)(root);
  return root;
}

const GLES_MAPS = ["glTextures", "glBuffers", "glShaders", "glPrograms",
  "glFramebuffers", "glRenderbuffers", "glUniformLocs"];

/** Install the real GLES + math bridges through `register(name, fn)`.
 *
 * @param {object} args
 * @param {(name: string, fn: Function) => boolean} args.register replaceShim sink
 * @param {object} args.engine WASM-backed Unicorn-like engine (from the adapter)
 * @param {object} [args.uc] register constants (created if omitted)
 * @param {object|null} [args.gl] webgl-like object (null => no-op/query-zero mode)
 * @param {object} [args.options] forwarded installer options (Maps, limits, alloc)
 */
export function installBridges({ register, engine, uc = createUnicornConstants(), gl = null, options = {} }) {
  if (typeof register !== "function" || !engine) {
    throw new TypeError("installBridges requires register() and an engine");
  }
  const installed = [];
  const result = {};

  const gles = loadBridgeScript("gles_bridge.js", options.webDir || WEB).installGlesBridge;
  if (typeof gles !== "function") throw new Error("gles_bridge.js did not export installGlesBridge");
  const glesOptions = { engine, uc, gl, replaceShim(name, fn) { register(name, fn); installed.push(name); } };
  for (const name of GLES_MAPS) glesOptions[name] = options[name] || new Map();
  glesOptions.glVertexArrays = options.glVertexArrays || new Map();
  for (const key of ["webgl2", "warn", "maxTransferBytes", "maxStringBytes", "guestAlloc"]) {
    if (options[key] !== undefined) glesOptions[key] = options[key];
  }
  result.gles = gles(glesOptions);

  const math = loadBridgeScript("math_bridge.js", options.webDir || WEB).installMathBridge;
  if (typeof math !== "function") throw new Error("math_bridge.js did not export installMathBridge");
  const mathOptions = { engine, uc, replaceShim(name, fn) { register(name, fn); installed.push(name); } };
  for (const key of ["readCString", "maxStringBytes"]) {
    if (options[key] !== undefined) mathOptions[key] = options[key];
  }
  result.math = math(mathOptions);

  result.installedShims = Object.freeze(installed);
  return result;
}

/** Expose the real GameActivity input bridge as three host_call shims.
 *
 * `PaybackInputBridge.create` wants a small memory interface instead of an
 * Unicorn engine, so we adapt `engine.mem_read/mem_write` and add a bump
 * allocator over the WASM heap (or use options.alloc / options.allocBase).
 */
export function installInputBridge({ register, engine, options = {} }) {
  const root = loadBridgeScript("input_bridge.js", options.webDir || WEB);
  if (!root.PaybackInputBridge || typeof root.PaybackInputBridge.create !== "function") {
    throw new Error("input_bridge.js did not export PaybackInputBridge.create");
  }
  let next = options.inputArenaBase ?? 0x1F000000;
  const memory = {
    read(ptr, size) { return new Uint8Array(engine.mem_read(Number(ptr), Number(size))); },
    write(ptr, bytes) { engine.mem_write(Number(ptr), bytes); },
    alloc(size) {
      if (typeof options.alloc === "function") return options.alloc(size);
      const ptr = Math.ceil(next / 8) * 8;
      next = ptr + size;
      return ptr;
    },
  };
  const input = root.PaybackInputBridge.create({
    memory,
    state: options.inputState,
    motionCapacity: options.motionCapacity,
    keyCapacity: options.keyCapacity,
    maxPendingMotion: options.maxPendingMotion,
    maxPendingKeys: options.maxPendingKeys,
    width: options.width,
    height: options.height,
    clock: options.clock,
  });
  const names = [
    ["android_app_swap_input_buffers", e => input.swapInputBuffers()],
    ["android_app_clear_motion_events", e => input.clearMotionEvents(e.reg_read_i64(0)) ? 1 : 0],
    ["android_app_clear_key_events", e => input.clearKeyEvents(e.reg_read_i64(0)) ? 1 : 0],
  ];
  const installed = [];
  for (const [name, handler] of names) {
    register(name, handler);
    installed.push(name);
  }
  return { input, installedShims: Object.freeze(installed) };
}

/** Convenience: install every shipped bridge and return their handles. */
export function installAllBridges(args) {
  const gles = installBridges(args);
  const input = installInputBridge(args);
  return {
    ...gles,
    ...input,
    installedShims: Object.freeze([...gles.installedShims, ...input.installedShims]),
  };
}
