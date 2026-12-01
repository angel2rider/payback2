/** Browser-safe counterpart of shim_registry.mjs: fetch the real web/* bridge
 * classic scripts and register their handlers with a host adapter.
 *
 * No `node:` imports, no filesystem access, no browser launch. Each script is
 * fetched with `fetch` (injectable via `fetchImpl` for tests/Node) and evaluated
 * with a private `self` object, so nothing leaks into the page's global scope.
 * The WebGL context is supplied by the caller through `gl`; a null context is
 * allowed by the bridges (void calls no-op, queries return zero).
 *
 * Usage / startup registration contract:
 *   const bridges = await installAllBridges({
 *     register: adapter.register, engine: adapter.engine, uc: adapter.uc,
 *     gl: canvas.getContext("webgl2"),
 *     onPresent: info => host.onPresent(info),   // optional; installs eglSwapBuffers
 *     onDraw: info => host.countDraw(info),      // optional; legacy draw counters
 *     onClientDraw: info => host.countIndices(info), // optional client-index notice
 *     options: { guestAlloc, bridgeOptions..., onPresent, onDraw, onClientDraw },
 *   });
 *
 * Order matters: GLES (including the 12 imported EGL symbols) must be installed
 * before the guest calls eglInitialize or any GL entry point; client-index
 * staging is installed immediately afterwards and chains to the GLES
 * glDrawElements handler via getShimHandler, so it must precede the first draw.
 * eglSwapBuffers is only claimed by the bridge when onPresent is supplied;
 * otherwise the legacy worker keeps its own present/postMessage pipeline.
 */
import { createUnicornConstants } from "./engine_constants.mjs";

export { createUnicornConstants };

/** Default location of the classic scripts, relative to this module. */
export const WEB_URL = new URL("../web/", import.meta.url);

function resolveFetch(fetchImpl) {
  if (typeof fetchImpl === "function") return fetchImpl;
  if (typeof globalThis.fetch === "function") return globalThis.fetch;
  throw new TypeError("fetchBridgeScript needs fetch (or options.fetchImpl)");
}

/** Fetch + evaluate one classic bridge script in an isolated `self`.
 *
 * The IIFE at the bottom of each bridge picks `self` when it exists, so the
 * installer functions land on the returned private object.
 */
export async function fetchBridgeScript(file, { url = WEB_URL, fetchImpl } = {}) {
  const fetcher = resolveFetch(fetchImpl);
  const target = new URL(file, url).href;
  const response = await fetcher(target);
  if (!response || !response.ok) {
    throw new Error(`failed to fetch ${target}: ${response ? response.status : "no response"}`);
  }
  const source = await response.text();
  const root = {};
  new Function("self", `${source}\nreturn self;`)(root);
  return root;
}

/** Alias mirroring shim_registry.mjs's loader name (also async here). */
export const loadBridgeScript = fetchBridgeScript;

const GLES_MAPS = ["glTextures", "glBuffers", "glShaders", "glPrograms",
  "glFramebuffers", "glRenderbuffers", "glUniformLocs"];

/** Install the real GLES + math bridges through `register(name, fn)`.
 *
 * @param {object} args
 * @param {(name: string, fn: Function) => boolean} args.register replaceShim sink
 * @param {object} args.engine WASM-backed Unicorn-like engine (from the adapter)
 * @param {object} [args.uc] register constants (created if omitted)
 * @param {object|null} [args.gl] injected WebGL context (null => no-op bridge)
 * @param {Function} [args.fetchImpl] alternative fetch (Node tests: file-backed)
 * @param {string|URL} [args.webUrl] base URL for the bridge scripts
 * @param {object} [args.options] forwarded installer options (Maps, limits, alloc,
 *   onPresent, onDraw)
 * @param {Function} [args.onPresent] optional top-level alias for options.onPresent;
 *   when supplied, the bridge owns eglSwapBuffers and fires on real guest swaps
 * @param {Function} [args.onDraw] optional top-level alias for options.onDraw
 * @param {Function} [args.onClientDraw] optional top-level alias for options.onClientDraw
 * @param {Function} [args.guestAlloc] optional top-level alias for options.guestAlloc;
 *   required for the bridge's truthful glGetString/EGL string handlers
 */
export async function installBridges({
  register, engine, uc = createUnicornConstants(), gl = null, options = {},
  onPresent, onDraw, onClientDraw, guestAlloc, fetchImpl, webUrl = WEB_URL,
}) {
  if (typeof register !== "function" || !engine) {
    throw new TypeError("installBridges requires register() and an engine");
  }
  const rootUrl = options.webUrl || webUrl;
  const installed = [];
  const result = {};
  const handlers = new Map(); // name -> current trampoline handler, for chaining.
  const sink = (name, fn) => {
    register(name, fn);
    handlers.set(name, fn);
    if (!installed.includes(name)) installed.push(name);
  };

  const glesRoot = await fetchBridgeScript("gles_bridge.js", { url: rootUrl, fetchImpl });
  const gles = glesRoot.installGlesBridge;
  if (typeof gles !== "function") throw new Error("gles_bridge.js did not export installGlesBridge");
  const glesOptions = {
    engine, uc, gl: gl ?? options.gl ?? null, replaceShim: sink,
  };
  for (const name of GLES_MAPS) glesOptions[name] = options[name] || new Map();
  glesOptions.glVertexArrays = options.glVertexArrays || new Map();
  for (const key of ["webgl2", "warn", "maxTransferBytes", "maxStringBytes", "guestAlloc"]) {
    if (options[key] !== undefined) glesOptions[key] = options[key];
  }
  // Presentation is an opt-in EGL hook (top-level or inside options).
  if (onPresent !== undefined || options.onPresent !== undefined) {
    glesOptions.onPresent = options.onPresent ?? onPresent;
  }
  if (onDraw !== undefined || options.onDraw !== undefined) {
    glesOptions.onDraw = options.onDraw ?? onDraw;
  }
  if (guestAlloc !== undefined || options.guestAlloc !== undefined) {
    glesOptions.guestAlloc = options.guestAlloc ?? guestAlloc;
  }
  result.gles = gles(glesOptions);

  // Client-index staging wraps the GLES glDrawElements handler (chained via
  // getShimHandler) and must be in place before the first guest draw.
  const clientRoot = await fetchBridgeScript("client_index_bridge.js", { url: rootUrl, fetchImpl });
  const installClient = clientRoot.installClientIndexBridge;
  if (typeof installClient !== "function") {
    throw new Error("client_index_bridge.js did not export installClientIndexBridge");
  }
  const clientOptions = {
    engine, uc, gl, replaceShim: sink, getShimHandler: name => handlers.get(name),
  };
  if (options.clientIndexMaxBytes !== undefined) {
    clientOptions.maxTransferBytes = options.clientIndexMaxBytes;
  }
  const clientDraw = options.onClientDraw ?? onClientDraw;
  if (clientDraw !== undefined) clientOptions.onClientDraw = clientDraw;
  result.clientIndex = installClient(clientOptions);

  const mathRoot = await fetchBridgeScript("math_bridge.js", { url: rootUrl, fetchImpl });
  const math = mathRoot.installMathBridge;
  if (typeof math !== "function") throw new Error("math_bridge.js did not export installMathBridge");
  const mathOptions = { engine, uc, replaceShim: sink };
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
 * allocator over the WASM heap (or use options.alloc / options.inputArenaBase).
 */
export async function installInputBridge({
  register, engine, options = {}, fetchImpl, webUrl = WEB_URL,
}) {
  const root = await fetchBridgeScript("input_bridge.js", {
    url: options.webUrl || webUrl, fetchImpl,
  });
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
    splitContactTransitions: options.splitContactTransitions === true,
    width: options.width,
    height: options.height,
    clock: options.clock,
  });
  const names = [
    ["android_app_swap_input_buffers", () => input.swapInputBuffers()],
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
export async function installAllBridges(args) {
  const [gles, input] = await Promise.all([installBridges(args), installInputBridge(args)]);
  return {
    ...gles,
    ...input,
    installedShims: Object.freeze([...gles.installedShims, ...input.installedShims]),
  };
}
