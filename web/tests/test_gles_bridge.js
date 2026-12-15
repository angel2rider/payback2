/** Node VM mock regressions: no game binary, browser, server, or packages needed. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = fs.readFileSync(path.join(WEB_DIR, "gles_bridge.js"), "utf8");
const G = {
  UB: 0x1401, BYTE: 0x1400, US: 0x1403, SHORT: 0x1402,
  UI: 0x1405, INT: 0x1404, FLOAT: 0x1406, HALF: 0x140b, HALF_OES: 0x8d61,
  RGB: 0x1907, RGBA: 0x1908, ALPHA: 0x1906, L: 0x1909, LA: 0x190a,
  RED: 0x1903, RG: 0x8227, RED_INTEGER: 0x8d94, RGBA_INTEGER: 0x8d99,
  DEPTH: 0x1902, DEPTH_STENCIL: 0x84f9, RGB8: 0x8051, RGBA8: 0x8058,
  RGBA16F: 0x881a, RGBA32F: 0x8814, RGB565: 0x8363,
  RGBA4444: 0x8033, RGBA5551: 0x8034, U24_8: 0x84fa,
  U2_10_10_10: 0x8368, U10_11_11: 0x8c3b, U5_9_9_9: 0x8c3e,
  PACK: 0x0d05, UNPACK: 0x0cf5, PACK_ROW: 0x0d02,
  PACK_ROWS: 0x0d03, PACK_PIXELS: 0x0d04, UNPACK_ROW: 0x0cf2,
  UNPACK_ROWS: 0x0cf3, UNPACK_PIXELS: 0x0cf4,
  PACK_BUFFER: 0x88eb, UNPACK_BUFFER: 0x88ec,
  PACK_BINDING: 0x88ed, UNPACK_BINDING: 0x88ef,
  COMPRESSED: 0x86a3, ETC1: 0x8d64, ETC2: 0x9274, TEX2D: 0x0de1,
  MAX_ATTRIBS: 0x8869, CURRENT_PROGRAM: 0x8b8d, ACTIVE_ATTRIBUTES: 0x8b89,
  INVALID_ENUM: 0x0500, INVALID_VALUE: 0x0501,
  INVALID_OPERATION: 0x0502, OUT_OF_MEMORY: 0x0505,
};

function fixture(config = {}) {
  const uc = { ARM64_REG_SP: "SP" };
  for (let i = 0; i < 9; i++) uc[`ARM64_REG_X${i}`] = `X${i}`;
  for (let i = 0; i < 4; i++) uc[`ARM64_REG_S${i}`] = `S${i}`;
  const memory = new Uint8Array(1024 * 1024);
  const reads = [], writes = [], registers = new Map();
  const engine = {
    reg_read_i64: reg => registers.get(reg) || 0n,
    reg_read_i32: reg => Number(BigInt.asIntN(32, registers.get(reg) || 0n)),
    mem_read(address, size) {
      assert.ok(Number.isSafeInteger(address) && address >= 0);
      assert.ok(Number.isSafeInteger(size) && size >= 0);
      if (address + size > memory.length) throw new RangeError("mock unmapped memory");
      reads.push([address, size]);
      return memory.slice(address, address + size);
    },
    mem_write(address, bytes) {
      if (address < 0 || address + bytes.length > memory.length) throw new RangeError("mock unmapped memory");
      writes.push([address, Array.from(bytes)]);
      memory.set(bytes, address);
    },
  };
  const calls = [], warnings = [], nativeErrors = [];
  let nextGlObject = 1;
  const presentHooks = [], drawHooks = [];
  const parameters = new Map([
    [G.PACK, 4], [G.UNPACK, 4], [G.PACK_ROW, 0], [G.PACK_ROWS, 0],
    [G.PACK_PIXELS, 0], [G.UNPACK_ROW, 0], [G.UNPACK_ROWS, 0], [G.UNPACK_PIXELS, 0],
    [G.PACK_BINDING, null], [G.UNPACK_BINDING, null],
    [G.MAX_ATTRIBS, config.maxAttribs === undefined ? 16 : config.maxAttribs],
    [G.CURRENT_PROGRAM, null],
  ]);
  if (config.parameters) for (const [pname, value] of config.parameters) parameters.set(pname, value);
  function record(method, args) {
    calls.push({ method, args: args.map(arg => ArrayBuffer.isView(arg) ? arg.slice() : arg) });
  }
  const gl = {};
  for (const method of ["clearColor", "clearDepth", "depthRange", "lineWidth", "polygonOffset",
    "blendColor", "texParameterf", "sampleCoverage", "texSubImage2D", "compressedTexImage2D",
    "generateMipmap", "bufferData", "bufferSubData", "deleteTexture", "deleteBuffer",
    "deleteShader", "deleteProgram", "deleteFramebuffer", "deleteRenderbuffer", "colorMask",
    "blendFuncSeparate", "blendEquation", "blendEquationSeparate", "clearStencil", "stencilFunc",
    "stencilFuncSeparate", "stencilMask", "stencilMaskSeparate", "stencilOp", "stencilOpSeparate",
    "bindAttribLocation", "shaderSource", "compileShader", "attachShader", "detachShader",
    "linkProgram", "validateProgram", "useProgram", "drawArrays", "drawElements",
    "clear", "flush", "finish", "bindTexture", "bindFramebuffer", "bindRenderbuffer",
    "activeTexture", "texParameteri", "framebufferTexture2D", "renderbufferStorage",
    "framebufferRenderbuffer", "enable", "disable", "blendFunc", "depthMask",
    "cullFace", "frontFace", "scissor", "depthFunc", "viewport",
    "enableVertexAttribArray", "disableVertexAttribArray", "vertexAttribPointer",
    ...[1, 2, 3, 4].flatMap(n => [`uniform${n}f`, `uniform${n}i`,
      `uniform${n}fv`, `uniform${n}iv`]), ...[2, 3, 4].map(n => `uniformMatrix${n}fv`)]) {
    gl[method] = (...args) => record(method, args);
  }
  gl.createShader = type => { record("createShader", [type]); return { glShader: type, token: nextGlObject++ }; };
  gl.createProgram = () => { record("createProgram", []); return { glProgram: true, token: nextGlObject++ }; };
  gl.createBuffer = () => { record("createBuffer", []); return { glBuffer: true, token: nextGlObject++ }; };
  for (const [name, kind] of [["createTexture", "glTexture"], ["createFramebuffer", "glFramebuffer"],
    ["createRenderbuffer", "glRenderbuffer"]]) {
    gl[name] = () => { record(name, []); return { [kind]: true, token: nextGlObject++ }; };
  }
  gl.getAttribLocation = (program, name) => {
    record("getAttribLocation", [program, name]);
    return config.attribLocations?.[name] ?? -1;
  };
  gl.drawingBufferWidth = config.width ?? 1920;
  gl.drawingBufferHeight = config.height ?? 1080;
  gl.DEPTH_BITS = 0x0d56; gl.STENCIL_BITS = 0x0d57; gl.MAX_TEXTURE_SIZE = 0x0d33;
  gl.getContextAttributes = () => config.contextAttributes ||
    { alpha: false, depth: true, stencil: true, antialias: false, samples: 0 };
  gl.texImage2D = (...args) => {
    record("texImage2D", args);
    if (config.textureThrow) throw new Error("mock texture upload failure");
  };
  gl.pixelStorei = (pname, value) => { record("pixelStorei", [pname, value]); parameters.set(pname, value); };
  gl.bindBuffer = (target, object) => {
    record("bindBuffer", [target, object]);
    if (target === G.PACK_BUFFER) parameters.set(G.PACK_BINDING, object);
    if (target === G.UNPACK_BUFFER) parameters.set(G.UNPACK_BINDING, object);
  };
  gl.getParameter = pname => pname === G.COMPRESSED ? new Uint32Array(config.formats || []) : parameters.get(pname) ?? null;
  gl.getExtension = name => { record("getExtension", [name]); return config.extensions?.[name] || null; };
  gl.getUniformLocation = (program, name) => {
    record("getUniformLocation", [program, name]);
    return Object.hasOwn(config, "uniformLocation") ? config.uniformLocation : { program, name };
  };
  gl.checkFramebufferStatus = target => {
    record("checkFramebufferStatus", [target]); return config.framebufferStatus ?? 0x8cd5;
  };
  gl.getShaderParameter = (object, pname) => {
    record("getShaderParameter", [object, pname]);
    if ([0x8b84, 0x8b88].includes(pname)) throw new Error("invalid WebGL shader query enum");
    return config.shaderParameters?.get(pname) ?? true;
  };
  gl.getProgramParameter = (object, pname) => {
    record("getProgramParameter", [object, pname]);
    if ([0x8b84, 0x8b87, 0x8b8a].includes(pname)) throw new Error("invalid WebGL program query enum");
    if (pname === 0x8b86) return config.activeUniforms?.length || 0;
    if (pname === 0x8b89) return config.activeAttributes?.length || 0;
    return config.programParameters?.get(pname) ?? true;
  };
  gl.getShaderInfoLog = () => config.shaderLog || "";
  gl.getProgramInfoLog = () => config.programLog || "";
  gl.getShaderSource = () => config.shaderSource || "";
  gl.getActiveUniform = (_program, i) => config.activeUniforms?.[i] || null;
  gl.getActiveAttrib = (_program, i) => config.activeAttributes?.[i] || null;
  gl.getError = () => nativeErrors.shift() || 0;
  gl.readPixels = (...args) => {
    const destination = args.at(-1);
    if (config.onReadPixels) config.onReadPixels(destination, parameters);
    else if (ArrayBuffer.isView(destination)) {
      const bytes = new Uint8Array(destination.buffer, destination.byteOffset, destination.byteLength);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i + 1) & 255;
    }
    if (config.readError) nativeErrors.push(config.readError);
    record("readPixels", args);
  };
  const validVaos = new Set();
  let nextObject = 1;
  if (config.webgl2 !== false) {
    gl.texStorage2D = () => {};
    gl.createVertexArray = () => { const object = { vao: nextObject++ }; record("createVertexArray", [object]); return object; };
    gl.bindVertexArray = object => { if (object) validVaos.add(object); record("bindVertexArray", [object]); };
    gl.deleteVertexArray = object => { validVaos.delete(object); record("deleteVertexArray", [object]); };
    gl.isVertexArray = object => validVaos.has(object);
  }
  const maps = Object.fromEntries(["glTextures", "glBuffers", "glShaders", "glPrograms",
    "glFramebuffers", "glRenderbuffers", "glUniformLocs"].map(name => [name, new Map()]));
  if (config.maps) for (const [name, entries] of Object.entries(config.maps)) maps[name] = new Map(entries);
  const shims = new Map([["glClearColor", () => { throw new Error("old shim was not replaced"); }]]);
  const options = { engine, uc, gl: config.noGl ? null : gl, ...maps,
    replaceShim: (name, handler) => shims.set(name, handler), warn: message => warnings.push(message) };
  for (const name of ["maxTransferBytes", "maxStringBytes", "glVertexArrays", "guestAlloc"]) {
    if (config[name] !== undefined) options[name] = config[name];
  }
  if (typeof config.onPresent === "function") {
    options.onPresent = info => { presentHooks.push(info); config.onPresent(info); };
  }
  if (typeof config.onDraw === "function") {
    options.onDraw = info => { drawHooks.push(info); config.onDraw(info); };
  }
  const context = vm.createContext({ self: {}, TextDecoder, TextEncoder, console,
    Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array,
    ArrayBuffer, DataView });
  vm.runInContext(SOURCE, context, { filename: "gles_bridge.js" });
  const install = context.self.installGlesBridge;
  const bridge = install(options);
  function bytes(address, values) { memory.set(values, address); }
  function typed(address, values, Ctor = Float32Array) {
    const data = new Ctor(values);
    bytes(address, new Uint8Array(data.buffer));
  }
  function text(address, value) { bytes(address, new TextEncoder().encode(value + "\0")); }
  function invoke(name, { x = [], s = [], stack = 0 } = {}) {
    for (let i = 0; i < 9; i++) registers.set(`X${i}`, 0xaaaaaaaa00000000n | BigInt(0x123400 + i));
    for (let i = 0; i < x.length; i++) registers.set(`X${i}`, BigInt.asUintN(64, BigInt(x[i])));
    for (let i = 0; i < 4; i++) {
      const scratch = new DataView(new ArrayBuffer(4));
      scratch.setFloat32(0, s[i] ?? 0, true);
      registers.set(`S${i}`, BigInt(scratch.getUint32(0, true)));
    }
    registers.set("SP", 0x200n);
    new DataView(memory.buffer).setBigUint64(0x200, BigInt(stack), true);
    assert.ok(shims.has(name), `missing ${name}`);
    return shims.get(name)(engine);
  }
  function last(method) { const result = calls.filter(call => call.method === method).at(-1); assert.ok(result, `no ${method} call`); return result.args; }
  function only(method) { return calls.filter(call => call.method === method); }
  function store(pname, value) { invoke("glPixelStorei", { x: [pname, value] }); }
  function tex({ format = G.RGB, type = G.UB, width = 3, height = 2, data = 0x2000, internal = format } = {}) {
    return invoke("glTexImage2D", { x: [G.TEX2D, 0, internal, width, height, 0, format, type, 0xdead], stack: data });
  }
  function compressed({ width = 4, height = 4, size = Math.ceil(width / 4) * Math.ceil(height / 4) * 8,
    data = 0x3000, format = G.ETC1 } = {}) {
    return invoke("glCompressedTexImage2D", { x: [G.TEX2D, 0, format, width, height, 0, size, data] });
  }
  return { install, options, bridge, shims, engine, uc, maps, gl, memory, registers,
    reads, writes, calls, warnings, nativeErrors, parameters, presentHooks, drawHooks,
    bytes, typed, text, invoke, last, only, store, tex, compressed };
}

function block(high, low = 0) {
  const bytes = new Uint8Array(8), view = new DataView(bytes.buffer);
  view.setUint32(0, high >>> 0, false); view.setUint32(4, low >>> 0, false);
  return bytes;
}
function selectors(get) {
  let low = 0;
  for (let x = 0; x < 4; x++) for (let y = 0; y < 4; y++) {
    const k = x * 4 + y, value = get(x, y);
    low |= (value & 1) << k; low |= ((value >>> 1) & 1) << (k + 16);
  }
  return low >>> 0;
}
const modifiers = [[2, 8, -2, -8], [5, 17, -5, -17], [9, 29, -9, -29],
  [13, 42, -13, -42], [18, 60, -18, -60], [24, 80, -24, -80],
  [33, 106, -33, -106], [47, 183, -47, -183]];
const clamp = value => Math.max(0, Math.min(255, value));

// Interface / AAPCS64 float and integer register classes.
test("classic script exposes an installer and replaces existing shims", () => {
  const f = fixture();
  assert.equal(typeof f.install, "function");
  assert.ok(f.bridge.installedShims.includes("glClearColor"));
  assert.ok(f.bridge.installedShims.includes("glCompressedTexImage2D"));
  assert.equal(new Set(f.bridge.installedShims).size, f.bridge.installedShims.length);
  f.invoke("glClearColor", { s: [0.125, 0.25, 0.5, 1] });
  assert.deepEqual(f.last("clearColor"), [0.125, 0.25, 0.5, 1]);
  assert.throws(() => f.install({}), /requires engine/);
  assert.throws(() => f.install({ ...f.options, glTextures: undefined }), /glTextures/);
});
for (const [name, method, values] of [
  ["glClearColor", "clearColor", [0.125, -0.25, 0.75, 1]],
  ["glClearDepthf", "clearDepth", [0.375]], ["glDepthRangef", "depthRange", [0.25, 0.875]],
  ["glLineWidth", "lineWidth", [1.5]], ["glPolygonOffset", "polygonOffset", [-2.5, 0.5]],
  ["glBlendColor", "blendColor", [0.125, 0.25, 0.5, 0.75]],
]) test(`${name} takes raw S lanes, not poisoned integer registers`, () => {
  const f = fixture(); f.invoke(name, { s: values }); assert.deepEqual(f.last(method), values);
});
test("mixed texParameterf and sampleCoverage keep separate FP/GP argument cursors", () => {
  const f = fixture();
  f.invoke("glTexParameterf", { x: [G.TEX2D, 0x2801, 123456], s: [1.25] });
  assert.deepEqual(f.last("texParameterf"), [G.TEX2D, 0x2801, 1.25]);
  f.invoke("glSampleCoverage", { x: [1], s: [0.625] });
  assert.deepEqual(f.last("sampleCoverage"), [0.625, true]);
});
test("S-lane reading supports the i64 binding fallback and IEEE special values", () => {
  const f = fixture(); delete f.engine.reg_read_i32;
  f.invoke("glClearColor", { s: [-0, Infinity, -Infinity, NaN] });
  const args = f.last("clearColor");
  assert.ok(Object.is(args[0], -0)); assert.equal(args[1], Infinity);
  assert.equal(args[2], -Infinity); assert.ok(Number.isNaN(args[3]));
});
for (let n = 1; n <= 4; n++) test(`glUniform${n}f reads S0..S${n - 1} and glUniform${n}i sign-extends GLint`, () => {
  const f = fixture({ maps: { glUniformLocs: [[7, { location: 7 }]] } });
  const values = [0.125, -0.5, 0.75, 1.25].slice(0, n);
  f.invoke(`glUniform${n}f`, { x: [7, 999, 999, 999, 999], s: values });
  assert.deepEqual(f.last(`uniform${n}f`), [f.maps.glUniformLocs.get(7), ...values]);
  const ints = [-1, -2, 3, -4].slice(0, n);
  f.invoke(`glUniform${n}i`, { x: [7, ...ints] });
  assert.deepEqual(f.last(`uniform${n}i`), [f.maps.glUniformLocs.get(7), ...ints]);
});
test("uniform vectors use count*components and safely copy unaligned guest memory", () => {
  const f = fixture({ maps: { glUniformLocs: [[7, 0]] } }); // Location object is not tested for truthiness.
  for (let n = 1; n <= 4; n++) for (const kind of ["f", "i"]) {
    const values = Array.from({ length: n * 2 }, (_, i) => kind === "f" ? i / 4 - 1 : -i - 1);
    f.typed(0x4003, values, kind === "f" ? Float32Array : Int32Array);
    f.invoke(`glUniform${n}${kind}v`, { x: [7, 2, 0x4003] });
    const [loc, data] = f.last(`uniform${n}${kind}v`);
    assert.equal(loc, 0); assert.deepEqual(Array.from(data), values);
    assert.equal(data.constructor.name, kind === "f" ? "Float32Array" : "Int32Array");
    assert.deepEqual(f.reads.at(-1), [0x4003, n * 2 * 4]);
  }
});
test("location -1 and zero counts are no-ops; invalid locations/counts report GL errors", () => {
  const f = fixture({ maps: { glUniformLocs: [[1, {}]] } });
  f.invoke("glUniform4fv", { x: [-1, 0x7fffffff, 0xffff] });
  f.invoke("glUniform4fv", { x: [1, 0, 0] });
  assert.equal(f.reads.length, 0); assert.equal(f.only("uniform4fv").length, 0);
  f.invoke("glUniform4fv", { x: [1, -1, 0] });
  assert.equal(f.invoke("glGetError"), G.INVALID_VALUE);
  f.invoke("glUniform1f", { x: [999], s: [1] });
  assert.equal(f.invoke("glGetError"), G.INVALID_OPERATION);
  assert.equal(f.invoke("glGetError"), 0);
});
// Measured in headless Chrome against the real game: MAX_VERTEX_ATTRIBS is 16
// and the engine feeds glGetAttribLocation's result straight into the
// attribute-array calls without checking it. A name the shader compiler
// optimised away has no location, so the value is -1 (0xffffffff) and WebGL
// rejects it with INVALID_VALUE -- every frame, in three separate calls, until
// the context refuses to report errors at all. No attribute exists to enable,
// point at, or disable, so dropping the call leaves driver state exactly as a
// failing call would, without poisoning the error flag.
test("out-of-range vertex-attribute indices are dropped, counted and reported once", () => {
  const program = { program: 7 };
  const f = fixture({ maps: { glPrograms: [[7, program]] }, parameters: [[G.CURRENT_PROGRAM, program]] });
  for (const name of ["glEnableVertexAttribArray", "glDisableVertexAttribArray"]) {
    const method = name.replace("gl", "");
    f.invoke(name, { x: [-1] });               // glGetAttribLocation absent name
    f.invoke(name, { x: [0xffffffff] });       // same value, unsigned spelling
    f.invoke(name, { x: [16] });               // >= MAX_VERTEX_ATTRIBS
    assert.equal(f.only(method).length, 0, `${name} must not reach WebGL with an impossible index`);
  }
  f.invoke("glVertexAttribPointer", { x: [-1, 4, G.FLOAT, 1, 40, 0x2000] });
  assert.equal(f.only("vertexAttribPointer").length, 0);
  assert.equal(f.invoke("glGetError"), 0, "a dropped no-op must not fabricate a GL error");
  assert.equal(f.bridge.stats.invalidAttribIndices, 7, "every drop is counted");
  // Reported once per (call, index) -- never per frame.
  assert.equal(f.warnings.filter(w => /dropped: that location belongs to no attribute/.test(w)).length, 5);
  assert.ok(f.warnings.some(w => /MAX_VERTEX_ATTRIBS=16/.test(w) && /program 7/.test(w)),
    "the report names the limit and the bound program");

  // Legal generic attribute locations still reach WebGL untouched.
  f.invoke("glEnableVertexAttribArray", { x: [3] });
  f.invoke("glDisableVertexAttribArray", { x: [15] });
  f.invoke("glVertexAttribPointer", { x: [3, 4, G.FLOAT, 1, 40, 0x2000] });
  assert.deepEqual(f.last("enableVertexAttribArray"), [3]);
  assert.deepEqual(f.last("disableVertexAttribArray"), [15]);
  assert.deepEqual(f.last("vertexAttribPointer"), [3, 4, G.FLOAT, true, 40, 0x2000]);
  assert.equal(f.bridge.stats.invalidAttribIndices, 7, "legal calls do not bump the counter");
});
test("without a readable MAX_VERTEX_ATTRIBS the bridge forwards indices unchanged", () => {
  // No GL context: nothing to call, nothing to guard, and no invented limit.
  const headless = fixture({ noGl: true });
  headless.invoke("glEnableVertexAttribArray", { x: [-1] });
  assert.equal(headless.bridge.stats.invalidAttribIndices, undefined);
  // A context that cannot report the limit keeps the pre-existing pass-through.
  const f = fixture({ maxAttribs: 0 });
  f.invoke("glEnableVertexAttribArray", { x: [-1] });
  assert.deepEqual(f.last("enableVertexAttribArray"), [0xffffffff]);
});
test("matrix vectors use full count, and reject GLES-invalid transpose", () => {
  const f = fixture({ maps: { glUniformLocs: [[1, {}]] } });
  for (const n of [2, 3, 4]) {
    const values = Array.from({ length: 2 * n * n }, (_, i) => i / 4);
    f.typed(0x4000, values);
    f.invoke(`glUniformMatrix${n}fv`, { x: [1, 2, 0, 0x4000] });
    const args = f.last(`uniformMatrix${n}fv`);
    assert.equal(args[1], false); assert.deepEqual(Array.from(args[2]), values);
  }
  const before = f.reads.length;
  f.invoke("glUniformMatrix4fv", { x: [1, 1, 1, 0x4000] });
  assert.equal(f.reads.length, before); assert.equal(f.invoke("glGetError"), G.INVALID_VALUE);
});
test("new uniform tokens do not collide; program deletion retires owned tokens", () => {
  const program = { program: 9 };
  const f = fixture({ maps: { glPrograms: [[9, program]], glUniformLocs: [[1, {}], [3, {}]] } });
  f.text(0x5000, "uTint");
  const a = f.invoke("glGetUniformLocation", { x: [9, 0x5000] });
  const b = f.invoke("glGetUniformLocation", { x: [9, 0x5000] });
  assert.deepEqual([a, b], [2, 4]);
  f.invoke("glDeleteProgram", { x: [9] });
  assert.deepEqual([...f.maps.glUniformLocs.keys()], [1, 3]);
  assert.equal(f.maps.glPrograms.has(9), false); assert.equal(f.last("deleteProgram")[0], program);
  assert.equal(f.invoke("glGetUniformLocation", { x: [9, 0x5000] }), -1);
});

// Texture memory layout, format/type constructors, and stack arguments.
test("glTexImage2D takes ninth argument at SP and reads padded RGB rows without trailing padding", () => {
  const f = fixture(); const bytes = Array.from({ length: 21 }, (_, i) => i + 1);
  f.bytes(0x2000, bytes); f.tex();
  const args = f.last("texImage2D");
  assert.deepEqual(args.slice(0, 8), [G.TEX2D, 0, G.RGB, 3, 2, 0, G.RGB, G.UB]);
  assert.deepEqual(Array.from(args[8]), bytes);
  assert.deepEqual(f.reads, [[0x200, 8], [0x2000, 21]]);
});
test("null texture data allocates storage and never reads address zero or X8", () => {
  const f = fixture(); f.tex({ data: 0 });
  assert.equal(f.last("texImage2D")[8], null); assert.deepEqual(f.reads, [[0x200, 8]]);
});
for (const [format, type, ctor, length, normalizedType] of [
  [G.RGB, G.RGB565, Uint16Array, 14, G.RGB565],
  [G.RGBA, G.RGBA4444, Uint16Array, 14, G.RGBA4444],
  [G.RGBA, G.RGBA5551, Uint16Array, 14, G.RGBA5551],
  [G.RGBA, G.FLOAT, Float32Array, 96, G.FLOAT],
  [G.RG, G.SHORT, Int16Array, 24, G.SHORT],
  [G.RED_INTEGER, G.INT, Int32Array, 24, G.INT],
  [G.RGBA_INTEGER, G.UI, Uint32Array, 96, G.UI],
  [G.RGBA, G.HALF_OES, Uint16Array, 48, G.HALF],
  [G.DEPTH, G.US, Uint16Array, 14, G.US],
  [G.DEPTH_STENCIL, G.U24_8, Uint32Array, 24, G.U24_8],
  [G.RGBA, G.U2_10_10_10, Uint32Array, 24, G.U2_10_10_10],
  [G.RGB, G.U10_11_11, Uint32Array, 24, G.U10_11_11],
  [G.RGB, G.U5_9_9_9, Uint32Array, 24, G.U5_9_9_9],
]) test(`pixel transfer format 0x${format.toString(16)}, type 0x${type.toString(16)} has the right byte size/view`, () => {
  const f = fixture(); f.tex({ format, type });
  const args = f.last("texImage2D");
  assert.equal(args[8].constructor.name, ctor.name); assert.equal(args[8].byteLength, length);
  assert.equal(args[7], normalizedType); assert.deepEqual(f.reads.at(-1), [0x2000, length]);
});
test("UNPACK_ALIGNMENT and row length/skips drive client-memory read extent", () => {
  const f = fixture(); f.store(G.UNPACK, 1); f.tex();
  assert.equal(f.last("texImage2D")[8].byteLength, 18);
  f.store(G.UNPACK, 4); f.store(G.UNPACK_ROW, 5);
  f.store(G.UNPACK_ROWS, 1); f.store(G.UNPACK_PIXELS, 1);
  f.tex({ width: 2 });
  assert.deepEqual(f.reads.at(-1), [0x2000, 41]); // 19-byte prefix + 16-byte stride + 6 texel bytes.
  f.store(G.UNPACK, 3); assert.equal(f.invoke("glGetError"), G.INVALID_VALUE);
  assert.equal(f.parameters.get(G.UNPACK), 4);
});
test("TexSubImage2D has the same ninth-on-stack ABI and packed pixel sizing", () => {
  const f = fixture(); f.typed(0x2200, [1, 2, 3, 0x9999, 4, 5, 6], Uint16Array);
  f.invoke("glTexSubImage2D", { x: [G.TEX2D, 2, 4, 8, 3, 2, G.RGB, G.RGB565, 0xdead], stack: 0x2200 });
  const args = f.last("texSubImage2D");
  assert.deepEqual(args.slice(0, 8), [G.TEX2D, 2, 4, 8, 3, 2, G.RGB, G.RGB565]);
  assert.deepEqual(Array.from(args[8]), [1, 2, 3, 0x9999, 4, 5, 6]);
  assert.deepEqual(f.reads, [[0x200, 8], [0x2200, 14]]);
});
test("WebGL2 luminance-alpha expands to shader-compatible RGBA and restores unpack state", () => {
  const f = fixture(); f.bytes(0x2000, [10, 20, 30, 40, 50, 60, 0xee, 0xee, 70, 80, 90, 100, 110, 120]);
  f.tex({ format: G.LA });
  const args = f.last("texImage2D");
  assert.equal(args[2], G.RGBA8); assert.equal(args[6], G.RGBA);
  assert.deepEqual(Array.from(args[8]), [10, 10, 10, 20, 30, 30, 30, 40, 50, 50, 50, 60,
    70, 70, 70, 80, 90, 90, 90, 100, 110, 110, 110, 120]);
  assert.equal(f.parameters.get(G.UNPACK), 4);
  assert.deepEqual(f.only("pixelStorei").map(call => call.args), [[G.UNPACK, 1], [G.UNPACK, 4]]);
  f.invoke("glTexSubImage2D", { x: [G.TEX2D, 0, 0, 0, 3, 2, G.LA, G.UB], stack: 0x2000 });
  assert.equal(f.last("texSubImage2D")[6], G.RGBA);
});
test("legacy alpha, float luminance, and half-float luminance preserve sample semantics", () => {
  const f = fixture(); f.bytes(0x2000, [7]);
  f.tex({ format: G.ALPHA, width: 1, height: 1 });
  assert.deepEqual(Array.from(f.last("texImage2D")[8]), [0, 0, 0, 7]);
  f.typed(0x2000, [0.375]); f.tex({ format: G.L, type: G.FLOAT, width: 1, height: 1 });
  assert.equal(f.last("texImage2D")[2], G.RGBA32F);
  assert.deepEqual(Array.from(f.last("texImage2D")[8]), [0.375, 0.375, 0.375, 1]);
  f.typed(0x2000, [0x3800], Uint16Array); f.tex({ format: G.L, type: G.HALF_OES, width: 1, height: 1 });
  assert.equal(f.last("texImage2D")[2], G.RGBA16F);
  assert.deepEqual(Array.from(f.last("texImage2D")[8]), [0x3800, 0x3800, 0x3800, 0x3c00]);
});
test("WebGL1 keeps legacy formats and sizes luminance-alpha as two components", () => {
  const f = fixture({ webgl2: false }); f.tex({ format: G.LA });
  const args = f.last("texImage2D");
  assert.equal(args[2], G.LA); assert.equal(args[6], G.LA); assert.equal(args[8].byteLength, 14);
});
test("bad pixel format/type combinations fail explicitly instead of guessing RGBA", () => {
  const f = fixture(); f.tex({ format: G.RGBA, type: G.RGB565 });
  assert.equal(f.invoke("glGetError"), G.INVALID_OPERATION);
  f.tex({ format: 0xffff }); assert.equal(f.invoke("glGetError"), G.INVALID_ENUM);
  f.tex({ type: 0xffff }); assert.equal(f.invoke("glGetError"), G.INVALID_ENUM);
  assert.equal(f.only("texImage2D").length, 0); assert.equal(f.reads.length, 0);
});

// Compressed textures: real ETC1 byte decoding, not a blank-texture shim.
test("ETC1 is uploaded directly as ETC2 only when WebGL advertises the format", () => {
  const f = fixture({ formats: [G.ETC2] }); const data = [...block(0), ...block(0)];
  f.bytes(0x3000, data); f.compressed({ width: 8 });
  const args = f.last("compressedTexImage2D");
  assert.deepEqual(args.slice(0, 6), [G.TEX2D, 0, G.ETC2, 8, 4, 0]);
  assert.deepEqual(Array.from(args[6]), data); assert.deepEqual(f.reads, [[0x3000, 16]]);
  assert.equal(f.bridge.stats.etc1GpuUploads, 1); assert.equal(f.only("texImage2D").length, 0);
  assert.ok(f.only("getExtension").some(call => call.args[0] === "WEBGL_compressed_texture_etc"));
});
test("native ETC1 and other advertised compressed formats stay on GPU", () => {
  const f = fixture({ formats: [G.ETC1, 0x83f3] }); f.compressed();
  assert.equal(f.last("compressedTexImage2D")[2], G.ETC1);
  f.compressed({ format: 0x83f3, size: 16 }); assert.equal(f.last("compressedTexImage2D")[2], 0x83f3);
});
test("CPU ETC1 individual mode, selector bit order, subblocks, and clamp are exact", () => {
  const f = fixture(); const select = (x, y) => (x + 2 * y) % 4;
  const high = (3 << 28) | (10 << 24) | (7 << 20) | (4 << 16) | (1 << 12) | (15 << 8) | (1 << 2);
  f.bytes(0x3000, block(high, selectors(select)));
  f.store(G.UNPACK, 8); f.store(G.UNPACK_ROW, 9); f.store(G.UNPACK_ROWS, 2); f.store(G.UNPACK_PIXELS, 1);
  f.compressed(); const args = f.last("texImage2D");
  assert.deepEqual(args.slice(0, 8), [G.TEX2D, 0, G.RGB8, 4, 4, 0, G.RGB, G.UB]);
  const expected = [];
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
    const base = x < 2 ? [51, 119, 17] : [170, 68, 255];
    const delta = modifiers[x < 2 ? 0 : 1][select(x, y)]; expected.push(...base.map(v => clamp(v + delta)));
  }
  assert.deepEqual(Array.from(args[8]), expected);
  assert.equal(f.parameters.get(G.UNPACK), 8); assert.equal(f.parameters.get(G.UNPACK_ROW), 9);
  assert.equal(f.parameters.get(G.UNPACK_ROWS), 2); assert.equal(f.parameters.get(G.UNPACK_PIXELS), 1);
  assert.equal(f.bridge.stats.etc1CpuUploads, 1); assert.equal(f.only("compressedTexImage2D").length, 0);
});
test("CPU ETC1 differential mode handles signed deltas, flip, and cropped block edges", () => {
  const f = fixture(); const select = (x, y) => (x + y) % 4;
  const high = (10 << 27) | (5 << 24) | (20 << 19) | (2 << 16) | (4 << 11) |
    (4 << 8) | (6 << 5) | (7 << 2) | 3;
  f.bytes(0x3000, block(high, selectors(select))); f.compressed({ width: 3, height: 3 });
  const expected = [];
  for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) {
    const base5 = y < 2 ? [10, 20, 4] : [7, 22, 0];
    const delta = modifiers[y < 2 ? 6 : 7][select(x, y)];
    expected.push(...base5.map(v => clamp(((v << 3) | (v >>> 2)) + delta)));
  }
  assert.deepEqual(Array.from(f.last("texImage2D")[8]), expected);
});
test("CPU ETC1 traverses multiple blocks in clipped, non-multiple-of-four images", () => {
  const f = fixture(); const data = [];
  for (const color of [1, 2, 3, 4]) {
    const high = (color << 28) | (color << 24) | (color << 20) | (color << 16) | (color << 12) | (color << 8);
    data.push(...block(high));
  }
  f.bytes(0x3000, data); f.compressed({ width: 5, height: 5 });
  const rgb = f.last("texImage2D")[8]; assert.equal(rgb.length, 75);
  const pixel = (x, y) => Array.from(rgb.slice((y * 5 + x) * 3, (y * 5 + x + 1) * 3));
  assert.deepEqual(pixel(0, 0), [19, 19, 19]); assert.deepEqual(pixel(4, 0), [36, 36, 36]);
  assert.deepEqual(pixel(0, 4), [53, 53, 53]); assert.deepEqual(pixel(4, 4), [70, 70, 70]);
});
test("WebGL1 CPU ETC1 uses unsized RGB rather than unsupported RGB8", () => {
  const f = fixture({ webgl2: false }); f.compressed();
  assert.equal(f.last("texImage2D")[2], G.RGB);
});
test("malformed ETC1 and unknown unsupported compression produce errors, not no-op success", () => {
  const f = fixture(); f.compressed({ size: 7 }); assert.equal(f.invoke("glGetError"), G.INVALID_VALUE);
  assert.equal(f.reads.length, 0);
  f.bytes(0x3000, block((7 << 24) | 2)); // R base 0, differential -1: illegal in ETC1.
  f.compressed(); assert.equal(f.invoke("glGetError"), G.INVALID_VALUE);
  f.compressed({ format: 0x83f3 }); assert.equal(f.invoke("glGetError"), G.INVALID_ENUM);
  assert.equal(f.only("texImage2D").length, 0); assert.equal(f.only("compressedTexImage2D").length, 0);
});
test("temporary unpack changes restore on host upload exceptions; mipmaps dispatch", () => {
  const f = fixture({ textureThrow: true }); f.store(G.UNPACK, 8); f.store(G.UNPACK_ROW, 5);
  assert.throws(() => f.compressed(), /mock texture upload failure/);
  assert.equal(f.parameters.get(G.UNPACK), 8); assert.equal(f.parameters.get(G.UNPACK_ROW), 5);
  f.invoke("glGenerateMipmap", { x: [G.TEX2D] }); assert.deepEqual(f.last("generateMipmap"), [G.TEX2D]);
});

// Readback writes only requested texels, preserving guest skips and padding.
test("RGB readback scatters rows at PACK_ALIGNMENT while leaving padding intact", () => {
  const f = fixture(); f.memory.fill(0xee, 0x6000, 0x6020);
  f.invoke("glReadPixels", { x: [-2, 3, 3, 2, G.RGB, G.UB, 0x6000] });
  assert.deepEqual(f.last("readPixels").slice(0, 6), [-2, 3, 3, 2, G.RGB, G.UB]);
  assert.equal(f.last("readPixels")[6].byteLength, 18);
  assert.deepEqual([...f.memory.slice(0x6000, 0x6015)], [1, 2, 3, 4, 5, 6, 7, 8, 9,
    0xee, 0xee, 0xee, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  assert.deepEqual(f.writes.map(([addr, bytes]) => [addr, bytes.length]), [[0x6000, 9], [0x600c, 9]]);
  assert.equal(f.parameters.get(G.PACK), 4); assert.equal(f.bridge.stats.readbacks, 1);
});
test("readback supports PACK row length and skipped rows/pixels without writing the prefix", () => {
  const f = fixture(); f.memory.fill(0xee, 0x6000, 0x6060);
  f.store(G.PACK_ROW, 5); f.store(G.PACK_ROWS, 1); f.store(G.PACK_PIXELS, 1);
  f.invoke("glReadPixels", { x: [0, 0, 2, 2, G.RGB, G.UB, 0x6000] });
  assert.deepEqual(f.writes.map(([addr, bytes]) => [addr, bytes.length]), [[0x6013, 6], [0x6023, 6]]);
  assert.deepEqual([...f.memory.slice(0x6000, 0x6013)], Array(19).fill(0xee));
  assert.deepEqual([...f.memory.slice(0x6013, 0x6019)], [1, 2, 3, 4, 5, 6]);
  assert.equal(f.parameters.get(G.PACK_ROW), 5); assert.equal(f.parameters.get(G.PACK_ROWS), 1);
  assert.equal(f.parameters.get(G.PACK_PIXELS), 1);
});
test("packed and float readbacks use correct typed arrays and little-endian bytes", () => {
  const f = fixture({ onReadPixels: values => {
    if (values instanceof Uint16Array) values.set([0x1122, 0x3344, 0x5566, 0x7788, 0x99aa, 0xbbcc]);
    else values.set([0.125, 0.25, 0.5, 1]);
  } });
  f.memory.fill(0xee, 0x6000, 0x6020);
  f.invoke("glReadPixels", { x: [0, 0, 3, 2, G.RGB, G.RGB565, 0x6000] });
  assert.equal(f.last("readPixels")[6].constructor.name, "Uint16Array");
  assert.deepEqual([...f.memory.slice(0x6000, 0x600e)], [0x22, 0x11, 0x44, 0x33, 0x66, 0x55,
    0xee, 0xee, 0x88, 0x77, 0xaa, 0x99, 0xcc, 0xbb]);
  f.invoke("glReadPixels", { x: [0, 0, 1, 1, G.RGBA, G.FLOAT, 0x6100] });
  assert.equal(f.last("readPixels")[6].constructor.name, "Float32Array");
  assert.deepEqual([...new Float32Array(f.memory.slice(0x6100, 0x6110).buffer)], [0.125, 0.25, 0.5, 1]);
});
test("failed readback preserves destination, restores PACK state, and preserves prior driver errors", () => {
  const f = fixture({ readError: G.INVALID_OPERATION }); f.nativeErrors.push(G.INVALID_ENUM);
  f.memory.fill(0xee, 0x6000, 0x6020); f.store(G.PACK, 8);
  f.invoke("glReadPixels", { x: [0, 0, 1, 1, G.RGBA, G.UB, 0x6000] });
  assert.equal(f.writes.length, 0); assert.equal(f.parameters.get(G.PACK), 8);
  assert.deepEqual([...f.memory.slice(0x6000, 0x6004)], Array(4).fill(0xee));
  assert.equal(f.invoke("glGetError"), G.INVALID_ENUM);
  assert.equal(f.invoke("glGetError"), G.INVALID_OPERATION); assert.equal(f.invoke("glGetError"), 0);
});
test("zero-sized readbacks and oversized transfers do not access guest memory", () => {
  const f = fixture({ maxTransferBytes: 32 });
  f.invoke("glReadPixels", { x: [0, 0, 0, 1, G.RGBA, G.UB, 0] });
  f.invoke("glReadPixels", { x: [0, 0, 0x7fffffff, 0x7fffffff, G.RGBA, G.UB, 0x6000] });
  assert.equal(f.invoke("glGetError"), G.OUT_OF_MEMORY);
  assert.equal(f.reads.length, 0); assert.equal(f.writes.length, 0);
  f.compressed(); assert.equal(f.invoke("glGetError"), G.OUT_OF_MEMORY); // RGB decode = 48 bytes.
});

// Deletion, GL state, VAOs, and attribute binding.
test("batch deletes treat names as GLuint, ignore zero/unknown/duplicate IDs, and retire maps", () => {
  const id = 0x80000003;
  for (const [name, mapName, method] of [
    ["glDeleteTextures", "glTextures", "deleteTexture"], ["glDeleteBuffers", "glBuffers", "deleteBuffer"],
    ["glDeleteFramebuffers", "glFramebuffers", "deleteFramebuffer"],
    ["glDeleteRenderbuffers", "glRenderbuffers", "deleteRenderbuffer"],
  ]) {
    const object = { id }, f = fixture({ maps: { [mapName]: [[id, object]] } });
    f.typed(0x7000, [0, id, id, 123], Uint32Array);
    f.invoke(name, { x: [4, 0x7000] });
    assert.equal(f.maps[mapName].size, 0); assert.equal(f.only(method).length, 1);
    assert.equal(f.last(method)[0], object);
    const reads = f.reads.length; f.invoke(name, { x: [0, 0] }); assert.equal(f.reads.length, reads);
    f.invoke(name, { x: [-1, 0] }); assert.equal(f.invoke("glGetError"), G.INVALID_VALUE);
  }
});
test("shader deletion retires one handle; headless deletion still retires resources", () => {
  const shader = { shader: 8 }, f = fixture({ maps: { glShaders: [[8, shader]] } });
  f.invoke("glDeleteShader", { x: [8] }); assert.equal(f.last("deleteShader")[0], shader);
  assert.equal(f.maps.glShaders.size, 0); f.invoke("glDeleteShader", { x: [0] });
  const headless = fixture({ noGl: true, maps: { glTextures: [[1, {}]] } });
  headless.typed(0x7000, [1], Uint32Array); headless.invoke("glDeleteTextures", { x: [1, 0x7000] });
  assert.equal(headless.maps.glTextures.size, 0); headless.invoke("glClearColor");
  assert.equal(headless.only("clearColor").length, 0);
});
test("color masks, stencil references/masks, and separate blending keep signed/boolean ABI", () => {
  const f = fixture();
  f.invoke("glColorMask", { x: [1, 0, -1, 0x100] });
  assert.deepEqual(f.last("colorMask"), [true, false, true, false]);
  f.invoke("glBlendFuncSeparate", { x: [0x302, 0x303, 1, 0] });
  assert.deepEqual(f.last("blendFuncSeparate"), [0x302, 0x303, 1, 0]);
  f.invoke("glStencilFunc", { x: [0x202, -5, -1] });
  assert.deepEqual(f.last("stencilFunc"), [0x202, -5, 0xffffffff]);
  f.invoke("glStencilFuncSeparate", { x: [0x405, 0x202, -7, -1] });
  assert.deepEqual(f.last("stencilFuncSeparate"), [0x405, 0x202, -7, 0xffffffff]);
  for (const [name, method, args] of [
    ["glClearStencil", "clearStencil", [-3]], ["glStencilMask", "stencilMask", [0xffffffff]],
    ["glStencilMaskSeparate", "stencilMaskSeparate", [0x405, 0xffffffff]],
    ["glStencilOp", "stencilOp", [0x1e00, 0x1e01, 0x1e02]],
    ["glStencilOpSeparate", "stencilOpSeparate", [0x405, 0x1e00, 0x1e01, 0x1e02]],
    ["glBlendEquation", "blendEquation", [0x8006]],
    ["glBlendEquationSeparate", "blendEquationSeparate", [0x8006, 0x800a]],
  ]) { f.invoke(name, { x: args }); assert.deepEqual(f.last(method), args); }
});
test("bindAttribLocation resolves the existing program and UTF-8 guest name", () => {
  const program = { program: 5 }, f = fixture({ maps: { glPrograms: [[5, program]] } });
  f.text(0x5000, "aPosition"); f.invoke("glBindAttribLocation", { x: [5, 3, 0x5000] });
  assert.deepEqual(f.last("bindAttribLocation"), [program, 3, "aPosition"]);
});
test("VAO core and OES aliases share an isolated, non-colliding handle map", () => {
  const existing = { existing: true }, map = new Map([[1, existing]]);
  const f = fixture({ glVertexArrays: map }); f.invoke("glGenVertexArrays", { x: [2, 0x7000] });
  const ids = new DataView(f.memory.buffer); assert.deepEqual([ids.getUint32(0x7000, true), ids.getUint32(0x7004, true)], [2, 3]);
  assert.equal(f.bridge.glVertexArrays, map); assert.equal(map.get(1), existing);
  f.invoke("glBindVertexArrayOES", { x: [2] }); assert.equal(f.invoke("glIsVertexArray", { x: [2] }), 1);
  f.invoke("glBindVertexArray", { x: [0] }); assert.equal(f.last("bindVertexArray")[0], null);
  f.typed(0x7100, [2, 0, 999, 2], Uint32Array); f.invoke("glDeleteVertexArraysOES", { x: [4, 0x7100] });
  assert.equal(map.has(2), false); assert.equal(f.only("deleteVertexArray").length, 1);
  assert.equal(f.invoke("glIsVertexArrayOES", { x: [2] }), 0);
  f.invoke("glBindVertexArray", { x: [99] }); assert.equal(f.invoke("glGetError"), G.INVALID_OPERATION);
});
test("VAOs use the OES extension backend on WebGL1", () => {
  const bound = new Set(), calls = [];
  const ext = {
    createVertexArrayOES: () => ({ vao: 1 }),
    bindVertexArrayOES: object => { if (object) bound.add(object); calls.push(["bind", object]); },
    deleteVertexArrayOES: object => { bound.delete(object); calls.push(["delete", object]); },
    isVertexArrayOES: object => bound.has(object),
  };
  const f = fixture({ webgl2: false, extensions: { OES_vertex_array_object: ext } });
  f.invoke("glGenVertexArraysOES", { x: [1, 0x7000] }); f.invoke("glBindVertexArray", { x: [1] });
  assert.equal(f.invoke("glIsVertexArrayOES", { x: [1] }), 1);
  f.typed(0x7100, [1], Uint32Array); f.invoke("glDeleteVertexArrays", { x: [1, 0x7100] });
  assert.deepEqual(calls.map(call => call[0]), ["bind", "delete"]);
});
test("buffer uploads distinguish allocation from data and reject negative wide sizes/offsets", () => {
  const f = fixture(); f.bytes(0x2000, [1, 2, 3, 4]);
  f.invoke("glBufferData", { x: [0x8892, 4, 0x2000, 0x88e4] });
  assert.deepEqual(Array.from(f.last("bufferData")[1]), [1, 2, 3, 4]);
  f.invoke("glBufferData", { x: [0x8892, 16, 0, 0x88e4] });
  assert.equal(f.last("bufferData")[1], 16);
  f.invoke("glBufferSubData", { x: [0x8892, 7, 4, 0x2000] });
  assert.deepEqual(f.last("bufferSubData").slice(0, 2), [0x8892, 7]);
  f.invoke("glBufferData", { x: [0x8892, -1, 0, 0x88e4] }); assert.equal(f.invoke("glGetError"), G.INVALID_VALUE);
  f.invoke("glBufferSubData", { x: [0x8892, -1, 4, 0x2000] }); assert.equal(f.invoke("glGetError"), G.INVALID_VALUE);
});
test("PBO pixel transfers pass offsets, not guest-memory pointers; deleting buffers clears bindings", () => {
  const object = { buffer: 1 }, f = fixture({ formats: [G.ETC2], maps: { glBuffers: [[1, object]] } });
  f.invoke("glBindBuffer", { x: [G.UNPACK_BUFFER, 1] }); f.tex({ data: 0 });
  assert.equal(f.last("texImage2D")[8], 0); assert.deepEqual(f.reads, [[0x200, 8]]);
  f.compressed({ data: 12 });
  assert.deepEqual(f.last("compressedTexImage2D"), [G.TEX2D, 0, G.ETC2, 4, 4, 0, 8, 12]);
  f.invoke("glBindBuffer", { x: [G.PACK_BUFFER, 1] });
  f.invoke("glReadPixels", { x: [0, 0, 1, 1, G.RGBA, G.UB, 7] });
  assert.equal(f.last("readPixels")[6], 7); assert.equal(f.writes.length, 0);
  f.typed(0x7000, [1], Uint32Array); f.invoke("glDeleteBuffers", { x: [1, 0x7000] });
  f.tex({ data: 0 }); assert.equal(f.last("texImage2D")[8], null);
});
test("CPU ETC1 refuses unsupported PBO fallback instead of reading an offset as a pointer", () => {
  const f = fixture({ maps: { glBuffers: [[1, {}]] } }); f.invoke("glBindBuffer", { x: [G.UNPACK_BUFFER, 1] });
  f.compressed({ data: 8 }); assert.equal(f.invoke("glGetError"), G.INVALID_OPERATION);
  assert.equal(f.reads.length, 0); assert.equal(f.only("texImage2D").length, 0);
});
test("unsafe 64-bit pointers fail without truncation or a guessed blank upload", () => {
  const f = fixture(); f.tex({ data: 0x20000000000001n });
  assert.equal(f.invoke("glGetError"), G.INVALID_VALUE); assert.deepEqual(f.reads, [[0x200, 8]]);
  assert.equal(f.only("texImage2D").length, 0);
});
test("uniform queries return -1 for absent/null/unterminated names, never a fake location zero", () => {
  const program = {};
  const f = fixture({ maps: { glPrograms: [[1, program]] }, maxStringBytes: 4 });
  assert.equal(f.invoke("glGetUniformLocation", { x: [1, 0] }), -1);
  assert.equal(f.invoke("glGetError"), G.INVALID_VALUE);
  f.bytes(0x5000, [65, 66, 67, 68, 69]);
  assert.equal(f.invoke("glGetUniformLocation", { x: [1, 0x5000] }), -1);
  assert.equal(f.invoke("glGetError"), G.INVALID_VALUE);
  assert.equal(f.maps.glUniformLocs.size, 0);
  const absent = fixture({ maps: { glPrograms: [[1, program]] }, uniformLocation: null });
  absent.text(0x5000, "missing");
  assert.equal(absent.invoke("glGetUniformLocation", { x: [1, 0x5000] }), -1);
  assert.equal(absent.maps.glUniformLocs.size, 0);
});
test("32-bit state arguments ignore undefined upper X-register bits", () => {
  const f = fixture();
  f.invoke("glStencilFunc", { x: [0xdeadbeef00000202n, 0x12345678fffffffbn, 0x12345678ffffffffn] });
  assert.deepEqual(f.last("stencilFunc"), [0x202, -5, 0xffffffff]);
});
test("host readback exceptions still restore temporary pixel-store state", () => {
  const f = fixture({ onReadPixels: () => { throw new Error("mock readback failure"); } });
  f.store(G.PACK, 8); f.store(G.PACK_ROW, 9); f.store(G.PACK_ROWS, 1);
  assert.throws(() => f.invoke("glReadPixels", { x: [0, 0, 1, 1, G.RGBA, G.UB, 0x6000] }), /mock readback failure/);
  assert.equal(f.parameters.get(G.PACK), 8); assert.equal(f.parameters.get(G.PACK_ROW), 9);
  assert.equal(f.parameters.get(G.PACK_ROWS), 1); assert.equal(f.writes.length, 0);
});

const Q = {
  FRAMEBUFFER: 0x8d40, INCOMPLETE_ATTACHMENT: 0x8cd6,
  ARRAY_BUFFER: 0x8894, ELEMENT_BUFFER: 0x8895, FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER: 0x8caa, RENDERBUFFER: 0x8ca7, TEX2D: 0x8069, TEXCUBE: 0x8514,
  PROGRAM: 0x8b8d, VAO: 0x85b5, MAX_TEXTURE: 0x0d33, VIEWPORT: 0x0ba2,
  MAX_VIEWPORT: 0x0d3a, COLOR_MASK: 0x0c23, CLEAR_COLOR: 0x0c22, LINE_RANGE: 0x846e,
  NUM_COMPRESSED: 0x86a2, NUM_SHADER_BINARY: 0x8df9, SHADER_BINARY: 0x8df8,
  VENDOR: 0x1f00, RENDERER: 0x1f01, VERSION: 0x1f02, EXTENSIONS: 0x1f03,
  GLSL: 0x8b8c, INFO_LENGTH: 0x8b84, SOURCE_LENGTH: 0x8b88,
  COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82, SHADER_TYPE: 0x8b4f,
  ACTIVE_UNIFORM_MAX: 0x8b87, ACTIVE_ATTRIBUTE_MAX: 0x8b8a,
};
function intsAt(f, address, length) {
  const view = new DataView(f.memory.buffer);
  return Array.from({ length }, (_, i) => view.getInt32(address + i * 4, true));
}
function integerQuery(f, pname, length = 1) {
  f.invoke("glGetIntegerv", { x: [pname, 0x8000] }); return intsAt(f, 0x8000, length);
}
function stringFixture(config = {}) {
  let next = 0x9000;
  const allocations = [];
  const f = fixture({ ...config, guestAlloc: size => {
    const address = next; next += Math.ceil(size / 16) * 16;
    allocations.push([address, size]); return BigInt(address);
  } });
  function string(pname) {
    const address = f.invoke("glGetString", { x: [pname] });
    assert.ok(address > 0);
    const end = f.memory.indexOf(0, address);
    return new TextDecoder().decode(f.memory.subarray(address, end));
  }
  return { f, string, allocations };
}

test("framebuffer status forwards the real driver result, including incompleteness", () => {
  const f = fixture({ framebufferStatus: Q.INCOMPLETE_ATTACHMENT });
  assert.equal(f.invoke("glCheckFramebufferStatus", { x: [Q.FRAMEBUFFER] }), Q.INCOMPLETE_ATTACHMENT);
  assert.deepEqual(f.last("checkFramebufferStatus"), [Q.FRAMEBUFFER]);
  const noGl = fixture({ noGl: true });
  assert.equal(noGl.invoke("glCheckFramebufferStatus", { x: [Q.FRAMEBUFFER] }), 0);
});
test("integer queries marshal actual numbers, booleans, typed vectors, and normalized float state", () => {
  const f = fixture({ parameters: [[Q.MAX_TEXTURE, 8192], [Q.VIEWPORT, new Int32Array([-3, 4, 1920, 1080])],
    [Q.MAX_VIEWPORT, new Uint32Array([16384, 16384])], [Q.COLOR_MASK, [true, false, true, false]],
    [Q.LINE_RANGE, new Float32Array([1, 4.25])], [Q.CLEAR_COLOR, new Float32Array([0, 0.5, 1, -1])],
    [G.PACK, 8]] });
  assert.deepEqual(integerQuery(f, Q.MAX_TEXTURE), [8192]);
  assert.deepEqual(integerQuery(f, Q.VIEWPORT, 4), [-3, 4, 1920, 1080]);
  assert.deepEqual(integerQuery(f, Q.MAX_VIEWPORT, 2), [16384, 16384]);
  assert.deepEqual(integerQuery(f, Q.COLOR_MASK, 4), [1, 0, 1, 0]);
  assert.deepEqual(integerQuery(f, Q.LINE_RANGE, 2), [1, 4]);
  assert.deepEqual(integerQuery(f, Q.CLEAR_COLOR, 4), [0, 1073741824, 2147483647, -2147483648]);
  assert.deepEqual(integerQuery(f, G.PACK), [8]);
});
test("binding queries reverse WebGL objects through the injected resource maps", () => {
  const buffer = {}, texture = {}, framebuffer = {}, renderbuffer = {}, program = {}, vao = {};
  const f = fixture({ glVertexArrays: new Map([[8, vao]]), maps: {
    glBuffers: [[0x80000003, buffer]], glTextures: [[4, texture]], glFramebuffers: [[5, framebuffer]],
    glRenderbuffers: [[6, renderbuffer]], glPrograms: [[7, program]],
  }, parameters: [[Q.ARRAY_BUFFER, buffer], [Q.ELEMENT_BUFFER, buffer], [G.PACK_BINDING, buffer],
    [G.UNPACK_BINDING, buffer], [Q.TEX2D, texture], [Q.TEXCUBE, texture],
    [Q.FRAMEBUFFER_BINDING, framebuffer], [Q.READ_FRAMEBUFFER, framebuffer],
    [Q.RENDERBUFFER, renderbuffer], [Q.PROGRAM, program], [Q.VAO, vao]] });
  for (const pname of [Q.ARRAY_BUFFER, Q.ELEMENT_BUFFER, G.PACK_BINDING, G.UNPACK_BINDING]) {
    integerQuery(f, pname); assert.equal(new DataView(f.memory.buffer).getUint32(0x8000, true), 0x80000003);
  }
  for (const [pname, id] of [[Q.TEX2D, 4], [Q.TEXCUBE, 4], [Q.FRAMEBUFFER_BINDING, 5],
    [Q.READ_FRAMEBUFFER, 5], [Q.RENDERBUFFER, 6], [Q.PROGRAM, 7], [Q.VAO, 8]]) {
    assert.deepEqual(integerQuery(f, pname), [id]);
  }
  f.parameters.set(Q.FRAMEBUFFER_BINDING, null);
  assert.deepEqual(integerQuery(f, Q.FRAMEBUFFER_BINDING), [0]);
});
test("unknown query enums/objects preserve output and report errors without duplicating driver flags", () => {
  const f = fixture({ parameters: [[Q.TEX2D, {}]] }); f.memory.fill(0xee, 0x8000, 0x8010);
  f.invoke("glGetIntegerv", { x: [Q.TEX2D, 0x8000] }); assert.equal(f.invoke("glGetError"), G.INVALID_OPERATION);
  f.nativeErrors.push(G.INVALID_ENUM);
  f.invoke("glGetIntegerv", { x: [0xffff, 0x8000] }); assert.equal(f.invoke("glGetError"), G.INVALID_ENUM);
  assert.equal(f.invoke("glGetError"), 0); assert.equal(f.writes.length, 0);
  assert.deepEqual([...f.memory.slice(0x8000, 0x8004)], [0xee, 0xee, 0xee, 0xee]);
});
test("compressed-format queries advertise CPU ETC1 alongside actual GPU formats", () => {
  const f = fixture({ formats: [G.ETC2, 0x83f3] });
  assert.deepEqual(integerQuery(f, Q.NUM_COMPRESSED), [3]);
  assert.deepEqual(integerQuery(f, G.COMPRESSED, 3), [G.ETC2, 0x83f3, G.ETC1]);
  assert.deepEqual(integerQuery(f, Q.NUM_SHADER_BINARY), [0]);
  const before = f.writes.length;
  f.invoke("glGetIntegerv", { x: [Q.SHADER_BINARY, 0] }); assert.equal(f.writes.length, before);
});
test("GLES string shims are optional; without guestAlloc the existing shim is preserved", () => {
  const f = fixture(); const old = () => 0x1234;
  f.shims.set("glGetString", old); f.install(f.options);
  assert.equal(f.shims.get("glGetString"), old);
  assert.equal(f.bridge.installedShims.includes("glGetString"), false);
});
test("version/vendor/renderer/GLSL strings are truthful and allocated once per enum", () => {
  const { f, string, allocations } = stringFixture({ parameters: [[Q.VENDOR, "Actual Vendor"], [Q.RENDERER, "Actual Renderer"]] });
  assert.equal(string(Q.VENDOR), "Actual Vendor"); assert.equal(string(Q.RENDERER), "Actual Renderer");
  assert.match(string(Q.VERSION), /^OpenGL ES 2\.0 .*WebGL 2\.0/);
  assert.match(string(Q.GLSL), /^OpenGL ES GLSL ES 1\.00/);
  const n = allocations.length, address = f.invoke("glGetString", { x: [Q.VERSION] });
  assert.equal(f.invoke("glGetString", { x: [Q.VERSION] }), address);
  assert.equal(allocations.length, n); assert.equal(n, 4);
  assert.equal(f.invoke("glGetString", { x: [0xffff] }), 0);
  assert.equal(f.invoke("glGetError"), G.INVALID_ENUM);
});
test("WebGL2 core features and CPU ETC1 are advertised without inventing unsupported extensions", () => {
  const { string } = stringFixture(); const names = new Set(string(Q.EXTENSIONS).split(" "));
  for (const name of ["GL_OES_compressed_ETC1_RGB8_texture", "GL_OES_standard_derivatives",
    "GL_OES_element_index_uint", "GL_OES_vertex_array_object", "GL_OES_texture_float",
    "GL_OES_texture_half_float", "GL_OES_depth_texture"]) assert.ok(names.has(name), name);
  assert.equal(names.has("GL_EXT_texture_filter_anisotropic"), false);
  assert.equal(names.has("GL_KHR_debug"), false);
  assert.equal(names.has("GL_OES_texture_float_linear"), false);
});
test("WebGL1 advertises only enabled extension mappings plus real CPU ETC1 fallback", () => {
  const { string } = stringFixture({ webgl2: false, extensions: {
    OES_standard_derivatives: {}, EXT_texture_filter_anisotropic: {}, WEBGL_compressed_texture_s3tc: {},
  } });
  const names = new Set(string(Q.EXTENSIONS).split(" "));
  assert.ok(names.has("GL_OES_compressed_ETC1_RGB8_texture"));
  assert.ok(names.has("GL_OES_standard_derivatives")); assert.ok(names.has("GL_EXT_texture_filter_anisotropic"));
  assert.ok(names.has("GL_EXT_texture_compression_s3tc"));
  assert.equal(names.has("GL_OES_element_index_uint"), false); assert.equal(names.has("GL_OES_vertex_array_object"), false);
  assert.match(string(Q.VERSION), /^OpenGL ES 2\.0 .*WebGL 1\.0/);
});
test("string allocation failure and absent GL contexts return null with a GL error", () => {
  const failed = fixture({ guestAlloc: () => 0 });
  assert.equal(failed.invoke("glGetString", { x: [Q.VERSION] }), 0);
  assert.equal(failed.invoke("glGetError"), G.OUT_OF_MEMORY);
  let allocations = 0; const noGl = fixture({ noGl: true, guestAlloc: () => { allocations++; return 0x9000; } });
  assert.equal(noGl.invoke("glGetString", { x: [Q.VERSION] }), 0);
  assert.equal(noGl.invoke("glGetError"), G.INVALID_OPERATION); assert.equal(allocations, 0);
});
test("INFO_LOG_LENGTH and shader source length use UTF-8 byte counts, not invalid WebGL enums", () => {
  const f = fixture({ maps: { glShaders: [[1, {}]], glPrograms: [[2, {}]] },
    shaderLog: "πFAIL", programLog: "LINK", shaderSource: "void main(){}",
    shaderParameters: new Map([[Q.COMPILE_STATUS, true], [Q.SHADER_TYPE, 0x8b31]]),
    programParameters: new Map([[Q.LINK_STATUS, false]]) });
  for (const [name, id, pname, expected] of [
    ["glGetShaderiv", 1, Q.INFO_LENGTH, 7], ["glGetProgramiv", 2, Q.INFO_LENGTH, 5],
    ["glGetShaderiv", 1, Q.SOURCE_LENGTH, 14], ["glGetShaderiv", 1, Q.COMPILE_STATUS, 1],
    ["glGetShaderiv", 1, Q.SHADER_TYPE, 0x8b31], ["glGetProgramiv", 2, Q.LINK_STATUS, 0],
  ]) { f.invoke(name, { x: [id, pname, 0x8000] }); assert.deepEqual(intsAt(f, 0x8000, 1), [expected]); }
  assert.equal(f.only("getShaderParameter").some(call => [Q.INFO_LENGTH, Q.SOURCE_LENGTH].includes(call.args[1])), false);
  assert.equal(f.only("getProgramParameter").some(call => call.args[1] === Q.INFO_LENGTH), false);
});
test("empty logs/source have length zero; active-name maxima are derived without invalid query enums", () => {
  const f = fixture({ maps: { glShaders: [[1, {}]], glPrograms: [[2, {}]] },
    activeUniforms: [{ name: "uTint" }, { name: "uLightPositions[0]" }],
    activeAttributes: [{ name: "aPos" }, { name: "aTextureCoordinate" }] });
  for (const [name, id, pname] of [["glGetShaderiv", 1, Q.INFO_LENGTH], ["glGetProgramiv", 2, Q.INFO_LENGTH],
    ["glGetShaderiv", 1, Q.SOURCE_LENGTH]]) {
    f.invoke(name, { x: [id, pname, 0x8000] }); assert.deepEqual(intsAt(f, 0x8000, 1), [0]);
  }
  for (const [pname, expected] of [[Q.ACTIVE_UNIFORM_MAX, "uLightPositions[0]".length + 1],
    [Q.ACTIVE_ATTRIBUTE_MAX, "aTextureCoordinate".length + 1]]) {
    f.invoke("glGetProgramiv", { x: [2, pname, 0x8000] }); assert.deepEqual(intsAt(f, 0x8000, 1), [expected]);
  }
});
test("info-log copies honor byte capacity, length out, null termination, and zero capacity", () => {
  const f = fixture({ maps: { glShaders: [[1, {}]], glPrograms: [[2, {}]] }, shaderLog: "πFAIL", programLog: "LINK" });
  f.memory.fill(0xee, 0x8100, 0x8120);
  f.invoke("glGetShaderInfoLog", { x: [1, 4, 0x8000, 0x8100] });
  assert.deepEqual(intsAt(f, 0x8000, 1), [3]);
  assert.deepEqual([...f.memory.slice(0x8100, 0x8105)], [0xcf, 0x80, 0x46, 0, 0xee]);
  f.invoke("glGetProgramInfoLog", { x: [2, 8, 0x8000, 0x8100] });
  assert.deepEqual(intsAt(f, 0x8000, 1), [4]);
  assert.deepEqual([...f.memory.slice(0x8100, 0x8105)], [76, 73, 78, 75, 0]);
  f.invoke("glGetProgramInfoLog", { x: [2, 0, 0x8000, 0] });
  assert.deepEqual(intsAt(f, 0x8000, 1), [0]);
});

// --- Real shader/program lifecycle, buffers, draws and present ---------------
const SHADER = { VERTEX: 0x8b31, FRAGMENT: 0x8b30, COMPILE: 0x8b81, LINK: 0x8b82 };
const RASTER = { COLOR_BUFFER_BIT: 0x4000, TRIANGLES: 4, US: 0x1403 };

function shaderStringArray(f, address, parts) {
  const view = new DataView(f.memory.buffer);
  parts.forEach(([, pointer], i) => view.setBigUint64(address + i * 8, BigInt(pointer), true));
  return address;
}
function sourceOf(f, capacity = 0x400) {
  f.invoke("glGetShaderSource", { x: [1, capacity, 0x8000, 0x8300] });
  const length = intsAt(f, 0x8000, 1)[0];
  return new TextDecoder().decode(f.memory.subarray(0x8300, 0x8300 + length));
}

test("glCreateShader/glShaderSource upload real GLSL ES 1.00 bytes with precision after directives", () => {
  const f = fixture();
  const source = "#version 100\n#extension GL_OES_standard_derivatives : enable\n" +
    "varying lowp vec2 uv;\nvoid main() { gl_FragColor = vec4(uv, 0.0, 1.0); }";
  f.text(0x4100, source);
  const strings = shaderStringArray(f, 0x4000, [[source.length, 0x4100]]);
  assert.equal(f.invoke("glCreateShader", { x: [SHADER.FRAGMENT] }), 1);
  assert.deepEqual(f.last("createShader"), [SHADER.FRAGMENT]);
  f.invoke("glShaderSource", { x: [1, 1, strings, 0] });
  const expected = "#version 100\n#extension GL_OES_standard_derivatives : enable\n" +
    "precision mediump float;\nvarying lowp vec2 uv;\nvoid main() { gl_FragColor = vec4(uv, 0.0, 1.0); }";
  assert.deepEqual(f.last("shaderSource"), [f.maps.glShaders.get(1), expected]);
  assert.equal(sourceOf(f), expected);
  assert.ok(expected.startsWith("#version 100")); // never rewritten to #version 300 es
  assert.ok(expected.includes("varying") && expected.includes("gl_FragColor"));
  assert.equal(f.invoke("glCompileShader", { x: [1] }), 0);
  assert.deepEqual(f.last("compileShader"), [f.maps.glShaders.get(1)]);
  assert.equal(f.bridge.stats.shaderCompiles, 1);
  f.invoke("glGetShaderiv", { x: [1, SHADER.COMPILE, 0x8000] });
  assert.deepEqual(intsAt(f, 0x8000, 1), [1]);
  assert.equal(f.invoke("glIsShader", { x: [1] }), 1);
  assert.equal(f.invoke("glIsShader", { x: [99] }), 0);
});

test("vertex source and existing precision declarations are preserved; length arrays strip terminators", () => {
  const f = fixture();
  const vertex = "uniform mat4 PTransform;\nattribute vec4 VS_Position;\nvarying vec2 uv;\n" +
    "void main() { gl_Position = PTransform * VS_Position; }";
  f.text(0x4100, vertex);
  shaderStringArray(f, 0x4000, [[vertex.length, 0x4100]]);
  f.invoke("glCreateShader", { x: [SHADER.VERTEX] });
  f.invoke("glShaderSource", { x: [1, 1, 0x4000, 0] });
  assert.deepEqual(f.last("shaderSource"), [f.maps.glShaders.get(1), vertex]);

  const declared = "precision highp float;\nvoid main() { gl_FragColor = vec4(1.0); }";
  f.text(0x4200, declared);
  shaderStringArray(f, 0x4008, [[declared.length, 0x4200]]);
  f.invoke("glCreateShader", { x: [SHADER.FRAGMENT] });
  f.invoke("glShaderSource", { x: [2, 1, 0x4008, 0] });
  assert.equal(f.last("shaderSource")[1], declared);

  const first = "uniform vec3 c;\n", second = "void main() { gl_FragColor = vec4(c, 1.0); }";
  f.text(0x4300, first); f.text(0x4400, second);
  shaderStringArray(f, 0x4010, [[first.length, 0x4300], [second.length + 1, 0x4400]]);
  const lengths = new DataView(f.memory.buffer);
  lengths.setInt32(0x4500, first.length, true);
  lengths.setInt32(0x4504, second.length + 1, true); // tolerate strlen+1 callers
  f.invoke("glCreateShader", { x: [SHADER.FRAGMENT] });
  f.invoke("glShaderSource", { x: [3, 2, 0x4010, 0x4500] });
  assert.equal(f.last("shaderSource")[1], "precision mediump float;\n" + first + second);
  assert.equal(f.only("shaderSource").length, 3);
});

test("program lifecycle links/uses real objects and queries real attribute locations", () => {
  const f = fixture({ attribLocations: { VS_Position: 2 } });
  f.invoke("glCreateShader", { x: [SHADER.VERTEX] });
  f.invoke("glCreateShader", { x: [SHADER.FRAGMENT] });
  assert.equal(f.invoke("glCreateProgram", {}), 1);
  assert.deepEqual(f.last("createProgram"), []);
  f.invoke("glAttachShader", { x: [1, 1] });
  f.invoke("glAttachShader", { x: [1, 2] });
  assert.deepEqual(f.last("attachShader"), [f.maps.glPrograms.get(1), f.maps.glShaders.get(2)]);
  f.invoke("glLinkProgram", { x: [1] });
  assert.deepEqual(f.last("linkProgram"), [f.maps.glPrograms.get(1)]);
  assert.equal(f.bridge.stats.programLinks, 1);
  f.invoke("glGetProgramiv", { x: [1, SHADER.LINK, 0x8000] });
  assert.deepEqual(intsAt(f, 0x8000, 1), [1]);
  f.invoke("glUseProgram", { x: [1] });
  assert.deepEqual(f.last("useProgram"), [f.maps.glPrograms.get(1)]);
  f.invoke("glUseProgram", { x: [0] });
  assert.deepEqual(f.last("useProgram"), [null]);
  f.text(0x5000, "VS_Position");
  assert.equal(f.invoke("glGetAttribLocation", { x: [1, 0x5000] }), 2);
  f.text(0x5010, "missing");
  assert.equal(f.invoke("glGetAttribLocation", { x: [1, 0x5010] }), -1);
  f.invoke("glValidateProgram", { x: [1] });
  assert.deepEqual(f.last("validateProgram"), [f.maps.glPrograms.get(1)]);
  assert.equal(f.invoke("glIsProgram", { x: [1] }), 1);
  f.invoke("glDetachShader", { x: [1, 1] });
  assert.deepEqual(f.last("detachShader"), [f.maps.glPrograms.get(1), f.maps.glShaders.get(1)]);

  const headless = fixture({ noGl: true });
  assert.equal(headless.invoke("glCreateProgram", {}), 1);
  assert.equal(headless.invoke("glCreateShader", { x: [SHADER.VERTEX] }), 1);
  headless.invoke("glAttachShader", { x: [1, 1] });
  headless.invoke("glLinkProgram", { x: [1] });
  headless.invoke("glUseProgram", { x: [1] });
  assert.equal(headless.calls.length, 0);
  assert.equal(headless.invoke("glGetAttribLocation", { x: [1, 0] }), -1);
});

test("glGenBuffers allocates real buffers with shared handles; clear and draws forward real ABI", () => {
  const f = fixture({ onDraw: () => {} });
  f.invoke("glGenBuffers", { x: [2, 0x7000] });
  const ids = new DataView(f.memory.buffer);
  assert.deepEqual([ids.getUint32(0x7000, true), ids.getUint32(0x7004, true)], [1, 2]);
  assert.deepEqual([...f.maps.glBuffers.keys()], [1, 2]);
  assert.equal(f.only("createBuffer").length, 2);
  f.invoke("glBindBuffer", { x: [RASTER.COLOR_BUFFER_BIT, 2] });
  assert.equal(f.last("bindBuffer")[1], f.maps.glBuffers.get(2));

  f.invoke("glClear", { x: [RASTER.COLOR_BUFFER_BIT] });
  assert.deepEqual(f.last("clear"), [RASTER.COLOR_BUFFER_BIT]);
  f.invoke("glDrawArrays", { x: [RASTER.TRIANGLES, 3, 6] });
  assert.deepEqual(f.last("drawArrays"), [RASTER.TRIANGLES, 3, 6]);
  f.invoke("glDrawElements", { x: [RASTER.TRIANGLES, 6, RASTER.US, 12] });
  assert.deepEqual(f.last("drawElements"), [RASTER.TRIANGLES, 6, RASTER.US, 12]);
  assert.deepEqual(JSON.parse(JSON.stringify(f.drawHooks)), [
    { kind: "arrays", mode: RASTER.TRIANGLES, first: 3, count: 6 },
    { kind: "elements", mode: RASTER.TRIANGLES, count: 6, type: RASTER.US, indices: 12 },
  ]);
  assert.equal(f.bridge.stats.draws, 2);
  f.invoke("glDrawArrays", { x: [RASTER.TRIANGLES, 0, -1] });
  assert.equal(f.invoke("glGetError"), 0x0501);
  assert.equal(f.bridge.stats.draws, 2);
});

test("client index staging proxy is forwarded to the real draw handler unchanged", () => {
  const f = fixture();
  const proxy = new Proxy(f.engine, {
    get(target, key) {
      if (key === "reg_read_i64") {
        return register => register === f.uc.ARM64_REG_X3 ? 0n : target.reg_read_i64(register);
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  f.shims.get("glDrawElements")(proxy);
  assert.deepEqual(f.last("drawElements"), [0, 0, 0, 0]);
});

test("onPresent fires only from real eglSwapBuffers with frame/draw counts; opt-in leaves legacy path alone", () => {
  const f = fixture({ onPresent: () => {} });
  f.invoke("glDrawArrays", { x: [RASTER.TRIANGLES, 0, 3] });
  assert.equal(f.invoke("eglSwapBuffers", {}), 1);
  assert.equal(f.invoke("eglSwapBuffers", {}), 1);
  assert.deepEqual(JSON.parse(JSON.stringify(f.presentHooks)),
    [{ frame: 1, draws: 1 }, { frame: 2, draws: 1 }]);
  assert.equal(f.bridge.stats.presents, 2);
  assert.equal(f.only("flush").length, 2);
  assert.throws(() => f.install({ ...f.options, onPresent: 7 }), /onPresent must be a function/);

  const legacy = fixture();
  assert.equal(legacy.shims.has("eglSwapBuffers"), false);
  assert.equal(legacy.bridge.installedShims.includes("eglSwapBuffers"), false);

  const headless = fixture({ noGl: true, onPresent: () => {} });
  assert.equal(headless.invoke("eglSwapBuffers", {}), 1);
  assert.deepEqual(JSON.parse(JSON.stringify(headless.presentHooks)), [{ frame: 1, draws: 0 }]);
  assert.equal(headless.only("flush").length, 0);
});

test("texture/framebuffer names and draw state forward through the shared maps", () => {
  const f = fixture();
  f.invoke("glGenTextures", { x: [2, 0x7000] });
  const ids = new DataView(f.memory.buffer);
  assert.deepEqual([ids.getUint32(0x7000, true), ids.getUint32(0x7004, true)], [1, 2]);
  assert.equal(f.only("createTexture").length, 2);
  f.invoke("glBindTexture", { x: [G.TEX2D, 2] });
  assert.deepEqual(f.last("bindTexture"), [G.TEX2D, f.maps.glTextures.get(2)]);
  f.invoke("glGenFramebuffers", { x: [1, 0x7100] });
  f.invoke("glGenRenderbuffers", { x: [1, 0x7200] });
  f.invoke("glFramebufferTexture2D", { x: [0x8d40, 0x8ce0, G.TEX2D, 2, 0] });
  assert.deepEqual(f.last("framebufferTexture2D").slice(3), [f.maps.glTextures.get(2), 0]);
  f.invoke("glFramebufferRenderbuffer", { x: [0x8d40, 0x8d00, 0x8ca9, 1] });
  assert.equal(f.last("framebufferRenderbuffer")[3], f.maps.glRenderbuffers.get(1));
  f.invoke("glEnable", { x: [0x0be2] });
  assert.deepEqual(f.last("enable"), [0x0be2]);
  f.invoke("glViewport", { x: [0, 0, 1920, 1080] });
  assert.deepEqual(f.last("viewport"), [0, 0, 1920, 1080]);
  f.invoke("glVertexAttribPointer", { x: [2, 3, G.FLOAT, 1, 40, 16] });
  assert.deepEqual(f.last("vertexAttribPointer"), [2, 3, G.FLOAT, true, 40, 16]);

  const headless = fixture({ noGl: true });
  headless.invoke("glGenTextures", { x: [1, 0x7000] });
  assert.equal(headless.maps.glTextures.size, 1);
  assert.equal(headless.calls.length, 0);
});

// --- Real EGL surface/config/context/query ----------------------------------
const E = {
  DISPLAY: 0x60600010, CONFIG: 0x60600020, SURFACE: 0x60600030, CTX1: 0x60600040,
  CTX2: 0x60600041, WIDTH: 0x3057, HEIGHT: 0x3056, RED: 0x3024, DEPTH: 0x3025,
  STENCIL: 0x3026, SAMPLES: 0x3031, RENDERABLE: 0x3040, NONE: 0x3038,
  BAD_ATTRIBUTE: 0x3004, BAD_CONFIG: 0x3005, BAD_CONTEXT: 0x3006, BAD_SURFACE: 0x3007,
};
function u32At(f, address) { return new DataView(f.memory.buffer).getUint32(address, true); }

test("EGL config/surface queries report the real canvas and its context attributes", () => {
  const f = fixture({ width: 1280, height: 720 });
  assert.equal(f.invoke("eglGetDisplay", { x: [0] }), E.DISPLAY);
  f.invoke("eglInitialize", { x: [E.DISPLAY, 0x6000, 0x6004] });
  assert.deepEqual([u32At(f, 0x6000), u32At(f, 0x6004)], [1, 5]);
  f.invoke("eglChooseConfig", { x: [E.DISPLAY, 0, 0x6100, 4, 0x6200] });
  assert.deepEqual([u32At(f, 0x6100), u32At(f, 0x6200)], [E.CONFIG, 1]);
  for (const [name, expected] of [[E.RED, 8], [E.DEPTH, 24], [E.STENCIL, 8],
    [E.SAMPLES, 0], [E.RENDERABLE, 0x0044]]) {
    f.invoke("eglGetConfigAttrib", { x: [E.DISPLAY, E.CONFIG, name, 0x6300] });
    assert.equal(u32At(f, 0x6300), expected);
  }
  f.invoke("eglGetConfigAttrib", { x: [E.DISPLAY, E.CONFIG, 0xdead, 0x6300] });
  assert.equal(f.invoke("eglGetError"), E.BAD_ATTRIBUTE);
  f.invoke("eglGetConfigAttrib", { x: [E.DISPLAY, 999, E.RED, 0x6300] });
  assert.equal(f.invoke("eglGetError"), E.BAD_CONFIG);

  assert.equal(f.invoke("eglCreateWindowSurface", { x: [E.DISPLAY, E.CONFIG, 0x1234, 0] }), E.SURFACE);
  f.invoke("eglQuerySurface", { x: [E.DISPLAY, E.SURFACE, E.WIDTH, 0x6400] });
  f.invoke("eglQuerySurface", { x: [E.DISPLAY, E.SURFACE, E.HEIGHT, 0x6404] });
  assert.deepEqual([u32At(f, 0x6400), u32At(f, 0x6404)], [1280, 720]);
  // Explicit EGL_WIDTH/EGL_HEIGHT in the attrib list win over the canvas.
  const view = new DataView(f.memory.buffer);
  view.setInt32(0x6500, E.WIDTH, true); view.setInt32(0x6504, 640, true);
  view.setInt32(0x6508, E.HEIGHT, true); view.setInt32(0x650c, 480, true);
  view.setInt32(0x6510, E.NONE, true);
  const surface2 = f.invoke("eglCreatePbufferSurface", { x: [E.DISPLAY, E.CONFIG, 0x6500] });
  assert.equal(surface2, E.SURFACE + 1);
  f.invoke("eglQuerySurface", { x: [E.DISPLAY, surface2, E.WIDTH, 0x6400] });
  f.invoke("eglQuerySurface", { x: [E.DISPLAY, surface2, E.HEIGHT, 0x6404] });
  assert.deepEqual([u32At(f, 0x6400), u32At(f, 0x6404)], [640, 480]);
  assert.equal(f.bridge.stats.eglSurfaces, 2);

  // An EGL config is immutable: it describes the canvas context, not whatever
  // framebuffer happens to be bound when the guest queries it. Bind-state
  // changes must not move DEPTH_SIZE/STENCIL_SIZE/MAX_PBUFFER_WIDTH.
  const frozen = fixture({ width: 1280, height: 720,
    parameters: [[0x0d56, 24], [0x0d57, 8], [0x0d33, 4096]] });
  frozen.invoke("eglGetDisplay", { x: [0] });
  frozen.invoke("eglChooseConfig", { x: [E.DISPLAY, 0, 0x6100, 4, 0x6200] });
  const frozenValue = name => {
    frozen.invoke("eglGetConfigAttrib", { x: [E.DISPLAY, E.CONFIG, name, 0x6300] });
    return u32At(frozen, 0x6300);
  };
  assert.deepEqual([frozenValue(E.DEPTH), frozenValue(E.STENCIL), frozenValue(0x302c)],
    [24, 8, 4096]);
  frozen.parameters.set(0x0d56, 16); // as if a smaller FBO were now bound
  frozen.parameters.set(0x0d57, 0);
  frozen.parameters.set(0x0d33, 512);
  assert.deepEqual([frozenValue(E.DEPTH), frozenValue(E.STENCIL), frozenValue(0x302c)],
    [24, 8, 4096]);
});

test("first surface creates two distinct EGL contexts and makeCurrent tracks the second", () => {
  const f = fixture({ onPresent: () => {} });
  const surface = f.invoke("eglCreateWindowSurface", { x: [0, E.CONFIG, 0, 0] });
  const first = f.invoke("eglCreateContext", { x: [0, E.CONFIG, 0, 0] });
  const second = f.invoke("eglCreateContext", { x: [0, E.CONFIG, first, 0] });
  assert.deepEqual([first, second], [E.CTX1, E.CTX2]);
  assert.equal(f.bridge.stats.eglContexts, 2);
  assert.equal(f.invoke("eglMakeCurrent", { x: [0, surface, surface, second] }), 1);
  assert.equal(f.invoke("eglGetCurrentContext", {}), second);
  assert.equal(f.invoke("eglGetCurrentSurface", { x: [0x305a] }), surface);
  assert.equal(f.invoke("eglSwapBuffers", { x: [0, surface] }), 1);
  assert.equal(f.invoke("eglMakeCurrent", { x: [0, surface, surface, 0x7fff] }), 0);
  assert.equal(f.invoke("eglGetError"), E.BAD_CONTEXT);
  assert.equal(f.invoke("eglMakeCurrent", { x: [0, 999, surface, first] }), 0);
  assert.equal(f.invoke("eglGetError"), E.BAD_SURFACE);
  f.invoke("eglDestroyContext", { x: [0, second] });
  assert.equal(f.invoke("eglGetCurrentContext", {}), 0);
  f.invoke("eglDestroySurface", { x: [0, surface] });
  assert.equal(f.invoke("eglGetCurrentSurface", { x: [0x305b] }), 0);
  assert.equal(f.invoke("eglTerminate", {}), 1);
  assert.equal(f.bridge.stats.presents, 1);
});

test("throwing presentation/draw hooks are isolated and reported through warn", () => {
  const f = fixture({ onPresent: () => { throw new Error("bad UI listener"); },
    onDraw: () => { throw new Error("bad draw listener"); } });
  f.invoke("glDrawArrays", { x: [RASTER.TRIANGLES, 0, 3] });
  assert.equal(f.invoke("eglSwapBuffers", {}), 1);
  assert.equal(f.bridge.stats.draws, 1);
  assert.equal(f.bridge.stats.presents, 1);
  assert.ok(f.warnings.some(message => message.includes("onPresent hook")));
  assert.ok(f.warnings.some(message => message.includes("onDraw hook")));
});
