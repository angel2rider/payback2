/**
 * Incremental GLES -> WebGL bridge for the AArch64 worker (classic script).
 *
 * importScripts("gles_bridge.js");
 * installGlesBridge({ replaceShim, engine, uc, gl, glTextures, glBuffers,
 *   glShaders, glPrograms, glFramebuffers, glRenderbuffers, glUniformLocs });
 *
 * Install AFTER the old shims, BEFORE guest execution. replaceShim(name, fn)
 * must replace the handler at an existing trampoline without moving its GOT
 * address, and register a trampoline when the name does not yet exist. Handlers
 * accept the Unicorn engine and return an integer (normally zero); they do not
 * change PC/LR. No guest image, shader source, or existing resource IDs change.
 *
 * Optional: guestAlloc(size) -> pointer enables cached GLES capability strings
 * (the existing glGetString shim is preserved when the allocator is omitted),
 * glVertexArrays (Map), webgl2 (boolean), warn(message), maxTransferBytes
 * (default 256 MiB), maxStringBytes (default 16 KiB), onPresent(info) and
 * onDraw(info). onPresent is installed as the eglSwapBuffers handler ONLY when
 * supplied, so the legacy worker keeps its own present/postMessage pipeline;
 * it fires on real guest swap calls with { frame, draws }, never on a timer.
 * onDraw(info) observes real glDrawArrays/glDrawElements dispatches with
 * { kind, mode, first?, count, type?, indices? }. The legacy worker can keep
 * its counters/diagnostics without editing its dispatch by passing a hook that
 * increments drawCallCount/drawStats and calls recordDraw(info.kind, detail)
 * with its own tick and glSnapshot() before/after values.
 * Returns { installedShims, glVertexArrays, stats }. Missing GL makes void
 * rendering calls no-ops and hardware queries zero; no-context glGetString
 * returns null. Deletion still retires guest handles. Stats count dispatches,
 * not verified GPU success. Marshal/query failures surface via glGetError;
 * guest-memory/host exceptions remain visible to the worker's diagnostics.
 *
 * EGL policy: the 12 EGL imports (see port/src/egl_shim.c and SHIM_MANIFEST.md)
 * are installed unconditionally and model one real canvas WebGL context:
 * eglGetDisplay/Initialize/ChooseConfig/GetConfigAttrib/CreateWindowSurface/
 * CreateContext/MakeCurrent/QuerySurface/destroy/terminate report the actual
 * drawing-buffer size/attributes and hand out distinct surface/context names
 * (the native engine creates two contexts on its first surface). eglSwapBuffers
 * is opt-in via onPresent so the legacy worker keeps its own present pipeline.
 * Install BEFORE eglInitialize and before any guest GL call; client-index
 * staging must be installed after this bridge and before the first draw.
 * A guestAlloc allocator is required for truthful glGetString strings.
 *
 * Shader policy: native Payback assets are GLSL ES 1.00 (attribute/varying,
 * gl_FragColor). WebGL2 accepts ES 1.00 source unchanged, so the bridge does
 * NOT rewrite shaders to #version 300 es. It only inserts the mandatory
 * "precision mediump float;" into fragment shaders that omit a default float
 * precision, after any #version/#extension directives. Source is otherwise the
 * guest's own bytes; no synthetic shader or placeholder geometry is generated.
 * Vertex data stays in guest VBOs/PBOs and draws use the engine's own counts,
 * modes, offsets and the existing client-index staging bridge when present.
 *
 * This is not a complete GLES implementation. It uses client arrays / PBO
 * offsets for pixel transfers, not guest client-side vertex arrays. Only ETC1
 * has a CPU compressed-texture decoder. An ETC1 PBO requires GPU ETC support.
 * Mixed FLOAT_32_UNSIGNED_INT_24_8 transfers and other CPU codecs are absent.
 * Existing uniform tokens have no inferred ownership; install before boot.
 * Shader/program relink and deferred-deletion lifetimes are not modeled.
 * Dynamic extension-symbol lookup (eglGetProcAddress) remains the parent's
 * responsibility; installedShims includes the core and OES VAO names.
 */
(function (root) {
  "use strict";

  const C = {
    NO_ERROR: 0, INVALID_ENUM: 0x0500, INVALID_VALUE: 0x0501,
    INVALID_OPERATION: 0x0502, OUT_OF_MEMORY: 0x0505,
    BYTE: 0x1400, UNSIGNED_BYTE: 0x1401, SHORT: 0x1402,
    UNSIGNED_SHORT: 0x1403, INT: 0x1404, UNSIGNED_INT: 0x1405,
    FLOAT: 0x1406, HALF_FLOAT: 0x140b, HALF_FLOAT_OES: 0x8d61,
    UNSIGNED_SHORT_4_4_4_4: 0x8033, UNSIGNED_SHORT_5_5_5_1: 0x8034,
    UNSIGNED_SHORT_5_6_5: 0x8363, UNSIGNED_INT_2_10_10_10_REV: 0x8368,
    UNSIGNED_INT_10F_11F_11F_REV: 0x8c3b,
    UNSIGNED_INT_5_9_9_9_REV: 0x8c3e, UNSIGNED_INT_24_8: 0x84fa,
    DEPTH_COMPONENT: 0x1902, RED: 0x1903, ALPHA: 0x1906,
    RGB: 0x1907, RGBA: 0x1908, LUMINANCE: 0x1909,
    LUMINANCE_ALPHA: 0x190a, RG: 0x8227, DEPTH_STENCIL: 0x84f9,
    RED_INTEGER: 0x8d94, RG_INTEGER: 0x8228,
    RGB_INTEGER: 0x8d98, RGBA_INTEGER: 0x8d99,
    RGB8: 0x8051, RGBA8: 0x8058, RGBA16F: 0x881a, RGBA32F: 0x8814,
    PACK_ALIGNMENT: 0x0d05, UNPACK_ALIGNMENT: 0x0cf5,
    PACK_ROW_LENGTH: 0x0d02, PACK_SKIP_ROWS: 0x0d03,
    PACK_SKIP_PIXELS: 0x0d04, UNPACK_ROW_LENGTH: 0x0cf2,
    UNPACK_SKIP_ROWS: 0x0cf3, UNPACK_SKIP_PIXELS: 0x0cf4,
    PIXEL_PACK_BUFFER: 0x88eb, PIXEL_UNPACK_BUFFER: 0x88ec,
    PIXEL_PACK_BUFFER_BINDING: 0x88ed, PIXEL_UNPACK_BUFFER_BINDING: 0x88ef,
    COMPRESSED_TEXTURE_FORMATS: 0x86a3, NUM_COMPRESSED_TEXTURE_FORMATS: 0x86a2,
    NUM_SHADER_BINARY_FORMATS: 0x8df9, SHADER_BINARY_FORMATS: 0x8df8,
    VENDOR: 0x1f00, RENDERER: 0x1f01, VERSION: 0x1f02, EXTENSIONS: 0x1f03,
    SHADING_LANGUAGE_VERSION: 0x8b8c, INFO_LOG_LENGTH: 0x8b84,
    SHADER_SOURCE_LENGTH: 0x8b88, ACTIVE_UNIFORMS: 0x8b86,
    ACTIVE_UNIFORM_MAX_LENGTH: 0x8b87, ACTIVE_ATTRIBUTES: 0x8b89,
    ACTIVE_ATTRIBUTE_MAX_LENGTH: 0x8b8a,
    ARRAY_BUFFER_BINDING: 0x8894, ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
    FRAMEBUFFER_BINDING: 0x8ca6, READ_FRAMEBUFFER_BINDING: 0x8caa,
    RENDERBUFFER_BINDING: 0x8ca7, TEXTURE_BINDING_2D: 0x8069,
    TEXTURE_BINDING_CUBE_MAP: 0x8514, CURRENT_PROGRAM: 0x8b8d,
    VERTEX_ARRAY_BINDING: 0x85b5, MAX_VERTEX_ATTRIBS: 0x8869,
    FRAGMENT_SHADER: 0x8b30, VERTEX_SHADER: 0x8b31, SHADER_TYPE: 0x8b4f,
    COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82, VALIDATE_STATUS: 0x8b83,
    ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893,
    ETC1_RGB8_OES: 0x8d64, COMPRESSED_RGB8_ETC2: 0x9274,
    EGL_TRUE: 1, EGL_FALSE: 0, EGL_SUCCESS: 0x3000,
    EGL_NOT_INITIALIZED: 0x3001, EGL_BAD_ATTRIBUTE: 0x3004, EGL_BAD_CONFIG: 0x3005,
    EGL_BAD_CONTEXT: 0x3006, EGL_BAD_SURFACE: 0x3007, EGL_BAD_DISPLAY: 0x3008,
    EGL_BAD_PARAMETER: 0x300c, EGL_NONE: 0x3038,
    EGL_BUFFER_SIZE: 0x3020, EGL_ALPHA_SIZE: 0x3021, EGL_BLUE_SIZE: 0x3022,
    EGL_GREEN_SIZE: 0x3023, EGL_RED_SIZE: 0x3024, EGL_DEPTH_SIZE: 0x3025,
    EGL_STENCIL_SIZE: 0x3026, EGL_CONFIG_CAVEAT: 0x3027, EGL_CONFIG_ID: 0x3028,
    EGL_LEVEL: 0x302b, EGL_MAX_PBUFFER_WIDTH: 0x302c, EGL_MAX_PBUFFER_HEIGHT: 0x302d,
    EGL_NATIVE_VISUAL_TYPE: 0x302e, EGL_NATIVE_VISUAL_ID: 0x302f,
    EGL_SAMPLES: 0x3031, EGL_SAMPLE_BUFFERS: 0x3032, EGL_SURFACE_TYPE: 0x3033,
    EGL_TRANSPARENT_TYPE: 0x3034, EGL_TRANSPARENT_RED_VALUE: 0x3035,
    EGL_TRANSPARENT_GREEN_VALUE: 0x3036, EGL_TRANSPARENT_BLUE_VALUE: 0x3037,
    EGL_RENDERABLE_TYPE: 0x3040, EGL_HEIGHT: 0x3056, EGL_WIDTH: 0x3057,
    EGL_VENDOR: 0x3053, EGL_VERSION: 0x3054, EGL_EXTENSIONS: 0x3055,
    EGL_OPENGL_ES2_BIT: 0x0004, EGL_OPENGL_ES3_BIT: 0x0040,
    EGL_WINDOW_BIT: 0x0004, EGL_PBUFFER_BIT: 0x0001,
  };

  const ETC1_MODIFIERS = [
    [2, 8, -2, -8], [5, 17, -5, -17], [9, 29, -9, -29],
    [13, 42, -13, -42], [18, 60, -18, -60], [24, 80, -24, -80],
    [33, 106, -33, -106], [47, 183, -47, -183],
  ];

  class BridgeError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }
  function fail(code, message) { throw new BridgeError(code, message); }
  function clampByte(value) { return Math.max(0, Math.min(255, value)); }
  function sign3(value) { return value < 4 ? value : value - 8; }
  function expand5(value) { return (value << 3) | (value >>> 2); }

  // GLSL ES 1.00 fragment shaders must declare a default float precision. The
  // native assets do not, so insert one after #version/#extension (never before,
  // which would make those directives illegal). A real declaration, including
  // one hidden behind comments, wins. This mirrors the legacy worker's helper
  // but applies it at the actual shaderSource call, not by string guessing.
  function ensureFragmentPrecision(source) {
    if (typeof source !== "string") return source;
    const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    if (/(^|\n)\s*precision\s+(lowp|mediump|highp)\s+float\s*;/m.test(withoutComments)) return source;
    const lines = source.split("\n");
    let insert = 0;
    while (insert < lines.length &&
           (/^\s*$/.test(lines[insert]) ||
            /^\s*#/.test(lines[insert]) ||
            /^\s*(\/\/|\/\*|\*)/.test(lines[insert]))) insert++;
    lines.splice(insert, 0, "precision mediump float;");
    return lines.join("\n");
  }

  // ETC1 blocks and selectors are big-endian, despite the little-endian guest.
  // Decode column-major selectors, then write clipped, row-major RGB pixels.
  function decodeEtc1(bytes, width, height) {
    const rgb = new Uint8Array(width * height * 3);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    for (let by = 0; by < height; by += 4) {
      for (let bx = 0; bx < width; bx += 4, offset += 8) {
        const high = view.getUint32(offset, false);
        const low = view.getUint32(offset + 4, false);
        const flip = (high & 1) !== 0;
        let first, second;
        if ((high & 2) !== 0) {
          const r = (high >>> 27) & 31;
          const g = (high >>> 19) & 31;
          const b = (high >>> 11) & 31;
          const r2 = r + sign3((high >>> 24) & 7);
          const g2 = g + sign3((high >>> 16) & 7);
          const b2 = b + sign3((high >>> 8) & 7);
          if ([r2, g2, b2].some(v => v < 0 || v > 31)) {
            fail(C.INVALID_VALUE, "Invalid ETC1 differential block (not an ETC2 decoder)");
          }
          first = [expand5(r), expand5(g), expand5(b)];
          second = [expand5(r2), expand5(g2), expand5(b2)];
        } else {
          first = [(high >>> 28) * 17, ((high >>> 20) & 15) * 17,
            ((high >>> 12) & 15) * 17];
          second = [((high >>> 24) & 15) * 17, ((high >>> 16) & 15) * 17,
            ((high >>> 8) & 15) * 17];
        }
        const tables = [ETC1_MODIFIERS[(high >>> 5) & 7],
          ETC1_MODIFIERS[(high >>> 2) & 7]];
        for (let y = 0; y < 4 && by + y < height; y++) {
          for (let x = 0; x < 4 && bx + x < width; x++) {
            const sub = (flip ? y : x) >= 2 ? 1 : 0;
            const k = x * 4 + y;
            const selector = ((low >>> k) & 1) | (((low >>> (k + 16)) & 1) << 1);
            const modifier = tables[sub][selector];
            const base = sub ? second : first;
            const dst = ((by + y) * width + bx + x) * 3;
            rgb[dst] = clampByte(base[0] + modifier);
            rgb[dst + 1] = clampByte(base[1] + modifier);
            rgb[dst + 2] = clampByte(base[2] + modifier);
          }
        }
      }
    }
    return rgb;
  }

  root.installGlesBridge = function installGlesBridge(options) {
    const o = options || {};
    const { engine, uc, gl, replaceShim } = o;
    if (!engine || !uc || typeof replaceShim !== "function") {
      throw new TypeError("installGlesBridge requires engine, uc, and replaceShim");
    }
    const mapNames = ["glTextures", "glBuffers", "glShaders", "glPrograms",
      "glFramebuffers", "glRenderbuffers", "glUniformLocs"];
    for (const name of mapNames) {
      if (!o[name] || typeof o[name].get !== "function" || typeof o[name].delete !== "function") {
        throw new TypeError(`installGlesBridge requires the worker's ${name} Map`);
      }
    }
    const vaos = o.glVertexArrays || new Map();
    const webgl2 = o.webgl2 === undefined
      ? !!(gl && typeof gl.texStorage2D === "function") : !!o.webgl2;
    const maxBytes = o.maxTransferBytes === undefined ? 256 * 1024 * 1024 : o.maxTransferBytes;
    const maxString = o.maxStringBytes === undefined ? 16384 : o.maxStringBytes;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 ||
        !Number.isSafeInteger(maxString) || maxString <= 0) {
      throw new RangeError("GLES bridge transfer/string limits must be positive safe integers");
    }
    for (const name of ["onPresent", "onDraw"]) {
      if (o[name] !== undefined && typeof o[name] !== "function") {
        throw new TypeError(`${name} must be a function when supplied`);
      }
    }
    const installedShims = [];
    const errors = [];
    const warnings = new Set();
    const extensionCache = new Map();
    const shaderTypes = new Map(); // guest shader name -> GLenum recorded at creation.
    const shaderSources = new Map(); // guest shader name -> last uploaded source.
    function nextCursor(map) {
      let max = 0;
      for (const id of map.keys()) {
        if (Number.isSafeInteger(id) && id > max && id < 0x7ffffffe) max = id;
      }
      return max + 1;
    }
    let nextBufferId = nextCursor(o.glBuffers);
    let nextShaderId = nextCursor(o.glShaders);
    let nextProgramId = nextCursor(o.glPrograms);
    const compressionExtensions = [
      ["WEBGL_compressed_texture_etc", null],
      ["WEBGL_compressed_texture_etc1", "GL_OES_compressed_ETC1_RGB8_texture"],
      ["WEBGL_compressed_texture_s3tc", "GL_EXT_texture_compression_s3tc"],
      ["WEBGL_compressed_texture_s3tc_srgb", "GL_EXT_texture_compression_s3tc_srgb"],
      ["WEBGL_compressed_texture_astc", "GL_KHR_texture_compression_astc_ldr"],
      ["WEBGL_compressed_texture_pvrtc", "GL_IMG_texture_compression_pvrtc"],
      ["EXT_texture_compression_bptc", "GL_EXT_texture_compression_bptc"],
      ["EXT_texture_compression_rgtc", "GL_EXT_texture_compression_rgtc"],
    ];
    function extension(name) {
      if (!extensionCache.has(name)) {
        extensionCache.set(name, gl && typeof gl.getExtension === "function" ? gl.getExtension(name) : null);
      }
      return extensionCache.get(name);
    }
    const warn = typeof o.warn === "function" ? o.warn : message => {
      if (typeof console !== "undefined" && console.warn) console.warn(message);
    };
    const stats = { compressedUploads: 0, etc1GpuUploads: 0, etc1CpuUploads: 0,
      pixelUploads: 0, readbacks: 0, shaderCompiles: 0, programLinks: 0,
      draws: 0, presents: 0, eglSurfaces: 0, eglContexts: 0 };
    function rememberError(code) {
      if (code && !errors.includes(code)) errors.push(code);
    }
    // Observability hooks are best-effort: a broken UI listener must not break
    // a real guest draw or swap. Hook failures are reported through warn().
    function notify(name, info) {
      if (typeof o[name] !== "function") return;
      try { o[name](info); }
      catch (error) { warn(`[GLES bridge ${name} hook] ${error && error.message || error}`); }
    }
    function add(name, handler, errorReturn = 0) {
      replaceShim(name, function (e) {
        try { return handler(e || engine); }
        catch (error) {
          if (!(error instanceof BridgeError)) throw error;
          drainDriverErrors(); // Preserve/deduplicate driver errors from failed queries.
          rememberError(error.code);
          const message = `[GLES bridge ${name}] ${error.message}`;
          if (!warnings.has(message)) { warnings.add(message); warn(message); }
          return errorReturn;
        }
      });
      installedShims.push(name);
    }
    function u32(e, index) {
      return Number(BigInt.asUintN(32, BigInt(e.reg_read_i64(uc[`ARM64_REG_X${index}`]))));
    }
    function i32(e, index) {
      return Number(BigInt.asIntN(32, BigInt(e.reg_read_i64(uc[`ARM64_REG_X${index}`]))));
    }
    function safeNumber(value, label) {
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < 0) fail(C.INVALID_VALUE, `${label} is not a safe guest address/size`);
      return number;
    }
    function pointer(e, index) {
      return safeNumber(BigInt.asUintN(64, BigInt(e.reg_read_i64(uc[`ARM64_REG_X${index}`]))), "Pointer");
    }
    function signed64(e, index) {
      const value = Number(BigInt.asIntN(64, BigInt(e.reg_read_i64(uc[`ARM64_REG_X${index}`]))));
      if (!Number.isSafeInteger(value)) fail(C.INVALID_VALUE, "64-bit size/offset is not exactly representable");
      return value;
    }
    const floatView = new DataView(new ArrayBuffer(4));
    function f32(e, index) {
      const reg = uc[`ARM64_REG_S${index}`];
      if (reg === undefined) throw new TypeError(`Unicorn lacks ARM64_REG_S${index}`);
      const bits = typeof e.reg_read_i32 === "function"
        ? e.reg_read_i32(reg) : Number(BigInt.asUintN(32, BigInt(e.reg_read_i64(reg))));
      floatView.setUint32(0, bits >>> 0, true);
      return floatView.getFloat32(0, true);
    }
    function checkedBytes(size) {
      if (!Number.isSafeInteger(size) || size < 0) fail(C.INVALID_VALUE, "Invalid transfer size");
      if (size > maxBytes) fail(C.OUT_OF_MEMORY, `Transfer exceeds ${maxBytes}-byte safety limit`);
      return size;
    }
    function readBytes(address, size) {
      checkedBytes(size);
      if (size === 0) return new Uint8Array(0);
      if (!address) fail(C.INVALID_VALUE, "Null client-memory pointer");
      safeNumber(address + size, "Transfer end");
      const bytes = new Uint8Array(engine.mem_read(address, size));
      if (bytes.byteLength !== size) throw new RangeError("Unicorn returned a short guest-memory read");
      return bytes;
    }
    function stackPointer(e, slot) {
      const sp = safeNumber(e.reg_read_i64(uc.ARM64_REG_SP), "SP");
      const bytes = readBytes(sp + slot * 8, 8);
      return safeNumber(new DataView(bytes.buffer).getBigUint64(0, true), "Stack pointer argument");
    }
    function writeU32(address, value) {
      const bytes = new Uint8Array(4);
      new DataView(bytes.buffer).setUint32(0, value, true);
      engine.mem_write(address, bytes);
    }
    function cString(address) {
      if (!address) fail(C.INVALID_VALUE, "Null string pointer");
      const bytes = [];
      for (let i = 0; i < maxString; i++) {
        const byte = engine.mem_read(address + i, 1)[0];
        if (byte === 0) return new TextDecoder().decode(new Uint8Array(bytes));
        bytes.push(byte);
      }
      fail(C.INVALID_VALUE, "Unterminated GLES name exceeds string limit");
    }
    function query(pname, fallback) {
      if (!gl || typeof gl.getParameter !== "function") return fallback;
      const result = gl.getParameter(pname);
      return result === null || result === undefined ? fallback : result;
    }
    function count(e, index, bytesPerItem) {
      const n = i32(e, index);
      if (n < 0) fail(C.INVALID_VALUE, "Negative item count");
      checkedBytes(n * bytesPerItem);
      return n;
    }

    // AAPCS64 allocates FP and integer arguments independently. Even after a
    // location/target/index in X0/X1, the FIRST GLfloat is in S0, never X1/X2.
    const floatCalls = [
      ["glClearColor", "clearColor", 4], ["glClearDepthf", "clearDepth", 1],
      ["glDepthRangef", "depthRange", 2], ["glLineWidth", "lineWidth", 1],
      ["glPolygonOffset", "polygonOffset", 2], ["glBlendColor", "blendColor", 4],
    ];
    for (const [name, method, n] of floatCalls) {
      add(name, e => { if (gl) gl[method](...Array.from({ length: n }, (_, i) => f32(e, i))); return 0; });
    }
    add("glTexParameterf", e => { if (gl) gl.texParameterf(u32(e, 0), u32(e, 1), f32(e, 0)); return 0; });
    add("glSampleCoverage", e => { if (gl) gl.sampleCoverage(f32(e, 0), (u32(e, 0) & 255) !== 0); return 0; });

    function location(e) {
      const id = i32(e, 0);
      if (id === -1) return null; // GLES explicitly ignores location -1.
      if (!o.glUniformLocs.has(id)) fail(C.INVALID_OPERATION, `Unknown uniform location ${id}`);
      return o.glUniformLocs.get(id);
    }
    for (let n = 1; n <= 4; n++) {
      add(`glUniform${n}f`, e => {
        if (!gl) return 0;
        const loc = location(e);
        if (loc !== null) gl[`uniform${n}f`](loc, ...Array.from({ length: n }, (_, i) => f32(e, i)));
        return 0;
      });
      add(`glUniform${n}i`, e => {
        if (!gl) return 0;
        const loc = location(e);
        if (loc !== null) gl[`uniform${n}i`](loc, ...Array.from({ length: n }, (_, i) => i32(e, i + 1)));
        return 0;
      });
      for (const kind of ["f", "i"]) {
        add(`glUniform${n}${kind}v`, e => {
          if (!gl) return 0;
          const loc = location(e);
          if (loc === null) return 0;
          const nValues = count(e, 1, n * 4) * n;
          if (nValues === 0) return 0;
          const bytes = readBytes(pointer(e, 2), nValues * 4);
          const values = kind === "f" ? new Float32Array(bytes.buffer) : new Int32Array(bytes.buffer);
          gl[`uniform${n}${kind}v`](loc, values);
          return 0;
        });
      }
    }
    for (const n of [2, 3, 4]) {
      add(`glUniformMatrix${n}fv`, e => {
        if (!gl) return 0;
        const loc = location(e);
        if (loc === null) return 0;
        const nValues = count(e, 1, n * n * 4) * n * n;
        if ((u32(e, 2) & 255) !== 0) fail(C.INVALID_VALUE, "GLES matrix transpose must be GL_FALSE");
        if (nValues === 0) return 0;
        const bytes = readBytes(pointer(e, 3), nValues * 4);
        gl[`uniformMatrix${n}fv`](loc, false, new Float32Array(bytes.buffer));
        return 0;
      });
    }
    let nextLoc = 1;
    const uniformOwners = new Map(); // New tokens only; install before guest boot.
    function newId(map, start) {
      let id = start;
      while (map.has(id)) {
        if (++id > 0x7fffffff) fail(C.OUT_OF_MEMORY, "Guest handle namespace exhausted");
      }
      return id;
    }
    add("glGetUniformLocation", e => {
      if (!gl) return -1;
      const programId = u32(e, 0);
      if (!o.glPrograms.has(programId)) { rememberError(C.INVALID_VALUE); return -1; }
      const loc = gl.getUniformLocation(o.glPrograms.get(programId), cString(pointer(e, 1)));
      if (loc === null || loc === undefined) return -1;
      const id = newId(o.glUniformLocs, nextLoc);
      nextLoc = id + 1;
      o.glUniformLocs.set(id, loc);
      if (!uniformOwners.has(programId)) uniformOwners.set(programId, new Set());
      uniformOwners.get(programId).add(id);
      return id;
    }, -1);

    const pack = { alignment: query(C.PACK_ALIGNMENT, 4), rowLength: 0, skipRows: 0, skipPixels: 0 };
    const unpack = { alignment: query(C.UNPACK_ALIGNMENT, 4), rowLength: 0, skipRows: 0, skipPixels: 0 };
    const stores = new Map([[C.PACK_ALIGNMENT, [pack, "alignment"]],
      [C.UNPACK_ALIGNMENT, [unpack, "alignment"]]]);
    if (webgl2) {
      for (const [pname, state, key] of [
        [C.PACK_ROW_LENGTH, pack, "rowLength"], [C.PACK_SKIP_ROWS, pack, "skipRows"],
        [C.PACK_SKIP_PIXELS, pack, "skipPixels"], [C.UNPACK_ROW_LENGTH, unpack, "rowLength"],
        [C.UNPACK_SKIP_ROWS, unpack, "skipRows"], [C.UNPACK_SKIP_PIXELS, unpack, "skipPixels"],
      ]) { state[key] = query(pname, 0); stores.set(pname, [state, key]); }
    }
    add("glPixelStorei", e => {
      const pname = u32(e, 0), value = i32(e, 1);
      const store = stores.get(pname);
      if (store) {
        const [state, key] = store;
        if (key === "alignment" ? ![1, 2, 4, 8].includes(value) : value < 0) {
          fail(C.INVALID_VALUE, "Invalid pixel-store alignment/row length/skip");
        }
        state[key] = value;
      }
      if (gl) gl.pixelStorei(pname, value);
      return 0;
    });
    function tightPixels(state, callback) {
      const changed = [];
      try {
        for (const [pname, [candidate, key]] of stores) {
          if (candidate !== state) continue;
          const value = key === "alignment" ? 1 : 0;
          if (state[key] !== value) { gl.pixelStorei(pname, value); changed.push([pname, state[key]]); }
        }
        return callback();
      } finally {
        for (let i = changed.length - 1; i >= 0; i--) gl.pixelStorei(...changed[i]);
      }
    }
    const components = new Map([
      [C.RED, 1], [C.RG, 2], [C.RGB, 3], [C.RGBA, 4], [C.ALPHA, 1],
      [C.LUMINANCE, 1], [C.LUMINANCE_ALPHA, 2], [C.DEPTH_COMPONENT, 1],
      [C.RED_INTEGER, 1], [C.RG_INTEGER, 2], [C.RGB_INTEGER, 3],
      [C.RGBA_INTEGER, 4], [C.DEPTH_STENCIL, 1],
    ]);
    function pixelSpec(format, type) {
      if (!components.has(format)) fail(C.INVALID_ENUM, `Unsupported pixel format 0x${format.toString(16)}`);
      let ctor, elementBytes, packed = false;
      let requiredFormat = null;
      switch (type) {
        case C.UNSIGNED_BYTE: ctor = Uint8Array; elementBytes = 1; break;
        case C.BYTE: ctor = Int8Array; elementBytes = 1; break;
        case C.UNSIGNED_SHORT: case C.HALF_FLOAT: case C.HALF_FLOAT_OES:
          ctor = Uint16Array; elementBytes = 2; break;
        case C.SHORT: ctor = Int16Array; elementBytes = 2; break;
        case C.UNSIGNED_INT: ctor = Uint32Array; elementBytes = 4; break;
        case C.INT: ctor = Int32Array; elementBytes = 4; break;
        case C.FLOAT: ctor = Float32Array; elementBytes = 4; break;
        case C.UNSIGNED_SHORT_5_6_5:
          ctor = Uint16Array; elementBytes = 2; packed = true; requiredFormat = [C.RGB]; break;
        case C.UNSIGNED_SHORT_4_4_4_4: case C.UNSIGNED_SHORT_5_5_5_1:
          ctor = Uint16Array; elementBytes = 2; packed = true; requiredFormat = [C.RGBA]; break;
        case C.UNSIGNED_INT_2_10_10_10_REV:
          ctor = Uint32Array; elementBytes = 4; packed = true; requiredFormat = [C.RGBA, C.RGBA_INTEGER]; break;
        case C.UNSIGNED_INT_10F_11F_11F_REV: case C.UNSIGNED_INT_5_9_9_9_REV:
          ctor = Uint32Array; elementBytes = 4; packed = true; requiredFormat = [C.RGB]; break;
        case C.UNSIGNED_INT_24_8:
          ctor = Uint32Array; elementBytes = 4; packed = true; requiredFormat = [C.DEPTH_STENCIL]; break;
        default: fail(C.INVALID_ENUM, `Unsupported pixel type 0x${type.toString(16)}`);
      }
      if (requiredFormat && !requiredFormat.includes(format)) fail(C.INVALID_OPERATION, "Packed pixel type does not match format");
      if (format === C.DEPTH_STENCIL && type !== C.UNSIGNED_INT_24_8) fail(C.INVALID_OPERATION, "Unsupported depth/stencil transfer type");
      return { ctor, elementBytes, components: components.get(format),
        bpp: elementBytes * (packed ? 1 : components.get(format)),
        glType: webgl2 && type === C.HALF_FLOAT_OES ? C.HALF_FLOAT : type };
    }
    function pixelLayout(width, height, spec, state) {
      if (width < 0 || height < 0) fail(C.INVALID_VALUE, "Negative image dimensions");
      const rowBytes = checkedBytes(width * spec.bpp);
      const stride = checkedBytes(Math.ceil((state.rowLength || width) * spec.bpp / state.alignment) * state.alignment);
      const start = checkedBytes(state.skipRows * stride + state.skipPixels * spec.bpp);
      const length = width === 0 || height === 0 ? 0 : checkedBytes(start + (height - 1) * stride + rowBytes);
      return { rowBytes, stride, start, length };
    }
    function pixelView(address, layout, spec) {
      const bytes = readBytes(address, layout.length);
      return new spec.ctor(bytes.buffer);
    }
    function legacy(format) { return [C.ALPHA, C.LUMINANCE, C.LUMINANCE_ALPHA].includes(format); }
    function legacyStorage(type) {
      if (type === C.UNSIGNED_BYTE) return C.RGBA8;
      if (type === C.FLOAT) return C.RGBA32F;
      if (type === C.HALF_FLOAT || type === C.HALF_FLOAT_OES) return C.RGBA16F;
      fail(C.INVALID_OPERATION, "Legacy alpha/luminance requires unsigned-byte, float, or half-float pixels");
    }
    function expandLegacy(values, layout, width, height, format, type, spec) {
      const output = new spec.ctor(checkedBytes(width * height * 4 * spec.elementBytes) / spec.elementBytes);
      const one = type === C.UNSIGNED_BYTE ? 255 : type === C.FLOAT ? 1 : 0x3c00;
      for (let y = 0; y < height; y++) {
        let src = (layout.start + y * layout.stride) / spec.elementBytes;
        for (let x = 0; x < width; x++, src += spec.components) {
          const dst = (y * width + x) * 4;
          const luminance = format === C.ALPHA ? 0 : values[src];
          output[dst] = output[dst + 1] = output[dst + 2] = luminance;
          output[dst + 3] = format === C.LUMINANCE ? one : values[src + (format === C.LUMINANCE_ALPHA ? 1 : 0)];
        }
      }
      return output;
    }
    let unpackBuffer = webgl2 ? query(C.PIXEL_UNPACK_BUFFER_BINDING, null) : null;
    let packBuffer = webgl2 ? query(C.PIXEL_PACK_BUFFER_BINDING, null) : null;
    add("glGenBuffers", e => {
      const n = count(e, 0, 4);
      if (n === 0) return 0;
      const out = pointer(e, 1);
      if (!out) fail(C.INVALID_VALUE, "Null buffer output pointer");
      safeNumber(out + n * 4, "Buffer name array end");
      for (let i = 0; i < n; i++) {
        const object = gl ? gl.createBuffer() : null;
        if (gl && !object) { rememberError(C.OUT_OF_MEMORY); writeU32(out + i * 4, 0); continue; }
        const id = newId(o.glBuffers, nextBufferId); nextBufferId = id + 1;
        o.glBuffers.set(id, object);
        writeU32(out + i * 4, id);
      }
      return 0;
    });
    add("glBindBuffer", e => {
      const target = u32(e, 0), id = u32(e, 1);
      const buffer = id ? o.glBuffers.get(id) || null : null;
      if (gl) gl.bindBuffer(target, buffer);
      if (webgl2 && target === C.PIXEL_UNPACK_BUFFER) unpackBuffer = buffer;
      if (webgl2 && target === C.PIXEL_PACK_BUFFER) packBuffer = buffer;
      return 0;
    });
    add("glBufferData", e => {
      if (!gl) return 0;
      const size = signed64(e, 1), data = pointer(e, 2);
      checkedBytes(size);
      gl.bufferData(u32(e, 0), data ? readBytes(data, size) : size, u32(e, 3));
      return 0;
    });
    add("glBufferSubData", e => {
      if (!gl) return 0;
      const offset = signed64(e, 1), size = signed64(e, 2);
      if (offset < 0) fail(C.INVALID_VALUE, "Negative buffer offset");
      checkedBytes(size);
      if (size) gl.bufferSubData(u32(e, 0), offset, readBytes(pointer(e, 3), size));
      return 0;
    });
    add("glTexImage2D", e => {
      if (!gl) return 0;
      const target = u32(e, 0), level = i32(e, 1), internal = i32(e, 2);
      const width = i32(e, 3), height = i32(e, 4), border = i32(e, 5);
      const format = u32(e, 6), type = u32(e, 7);
      if (level < 0 || border !== 0) fail(C.INVALID_VALUE, "Invalid texture level/border");
      const spec = pixelSpec(format, type), layout = pixelLayout(width, height, spec, unpack);
      const pixels = stackPointer(e, 0); // NINTH integer-class argument is [SP], not X8.
      if (webgl2 && legacy(format)) {
        if (internal !== format) fail(C.INVALID_OPERATION, "Legacy texture internal format must match its format");
        if (unpackBuffer) fail(C.INVALID_OPERATION, "Legacy texture conversion cannot use an unpack PBO");
        const storage = legacyStorage(type);
        const values = pixels ? expandLegacy(pixelView(pixels, layout, spec), layout, width, height, format, type, spec) : null;
        tightPixels(unpack, () => gl.texImage2D(target, level, storage, width, height, 0, C.RGBA, spec.glType, values));
      } else {
        const values = unpackBuffer ? pixels : pixels ? pixelView(pixels, layout, spec) : null;
        gl.texImage2D(target, level, internal, width, height, border, format, spec.glType, values);
      }
      stats.pixelUploads++;
      return 0;
    });
    add("glTexSubImage2D", e => {
      if (!gl) return 0;
      const target = u32(e, 0), level = i32(e, 1), x = i32(e, 2), y = i32(e, 3);
      const width = i32(e, 4), height = i32(e, 5), format = u32(e, 6), type = u32(e, 7);
      if (level < 0 || x < 0 || y < 0) fail(C.INVALID_VALUE, "Invalid subimage level/offset");
      const spec = pixelSpec(format, type), layout = pixelLayout(width, height, spec, unpack);
      const pixels = stackPointer(e, 0);
      if (webgl2 && legacy(format)) {
        legacyStorage(type);
        if (unpackBuffer) fail(C.INVALID_OPERATION, "Legacy texture conversion cannot use an unpack PBO");
        const values = expandLegacy(pixelView(pixels, layout, spec), layout, width, height, format, type, spec);
        tightPixels(unpack, () => gl.texSubImage2D(target, level, x, y, width, height, C.RGBA, spec.glType, values));
      } else {
        const values = unpackBuffer ? pixels : pixelView(pixels, layout, spec);
        gl.texSubImage2D(target, level, x, y, width, height, format, spec.glType, values);
      }
      stats.pixelUploads++;
      return 0;
    });
    let compressedFormats = null;
    function supportedCompressedFormats() {
      if (!compressedFormats) {
        for (const [name] of compressionExtensions) extension(name);
        compressedFormats = new Set(query(C.COMPRESSED_TEXTURE_FORMATS, []));
      }
      return compressedFormats;
    }
    add("glCompressedTexImage2D", e => {
      if (!gl) return 0;
      const target = u32(e, 0), level = i32(e, 1), requested = u32(e, 2);
      const width = i32(e, 3), height = i32(e, 4), border = i32(e, 5);
      const imageSize = i32(e, 6), data = pointer(e, 7);
      if (level < 0 || width < 0 || height < 0 || border !== 0) fail(C.INVALID_VALUE, "Invalid compressed texture dimensions/level/border");
      checkedBytes(imageSize);
      if (requested === C.ETC1_RGB8_OES && imageSize !== Math.ceil(width / 4) * Math.ceil(height / 4) * 8) {
        fail(C.INVALID_VALUE, "ETC1 imageSize must exactly match the 4x4 block count");
      }
      const supported = supportedCompressedFormats();
      const gpuFormat = supported.has(requested) ? requested
        : requested === C.ETC1_RGB8_OES && supported.has(C.COMPRESSED_RGB8_ETC2) ? C.COMPRESSED_RGB8_ETC2 : null;
      if (gpuFormat !== null) {
        if (unpackBuffer) gl.compressedTexImage2D(target, level, gpuFormat, width, height, border, imageSize, data);
        else gl.compressedTexImage2D(target, level, gpuFormat, width, height, border,
          data ? readBytes(data, imageSize) : new Uint8Array(imageSize));
        if (requested === C.ETC1_RGB8_OES) stats.etc1GpuUploads++;
      } else if (requested === C.ETC1_RGB8_OES) {
        if (unpackBuffer) fail(C.INVALID_OPERATION, "CPU ETC1 fallback cannot read an unpack PBO");
        checkedBytes(width * height * 3);
        const rgb = decodeEtc1(data ? readBytes(data, imageSize) : new Uint8Array(imageSize), width, height);
        tightPixels(unpack, () => gl.texImage2D(target, level, webgl2 ? C.RGB8 : C.RGB,
          width, height, 0, C.RGB, C.UNSIGNED_BYTE, rgb));
        stats.etc1CpuUploads++;
      } else fail(C.INVALID_ENUM, `Compressed format 0x${requested.toString(16)} is unavailable`);
      stats.compressedUploads++;
      return 0;
    });
    add("glGenerateMipmap", e => { if (gl) gl.generateMipmap(u32(e, 0)); return 0; });

    function drainDriverErrors() {
      let failed = false;
      if (gl && typeof gl.getError === "function") {
        for (let i = 0; i < 16; i++) {
          const error = gl.getError();
          if (!error) break;
          rememberError(error); failed = true;
        }
      }
      return failed;
    }
    add("glReadPixels", e => {
      if (!gl) return 0;
      const x = i32(e, 0), y = i32(e, 1), width = i32(e, 2), height = i32(e, 3);
      const format = u32(e, 4), type = u32(e, 5), out = pointer(e, 6);
      const spec = pixelSpec(format, type), layout = pixelLayout(width, height, spec, pack);
      if (packBuffer) { gl.readPixels(x, y, width, height, format, spec.glType, out); return 0; }
      if (layout.length === 0) return 0;
      if (!out) fail(C.INVALID_VALUE, "Null readback destination");
      safeNumber(out + layout.length, "Readback end");
      const values = new spec.ctor(checkedBytes(width * height * spec.bpp) / spec.elementBytes);
      // Read tightly, then scatter only texels. Guest row padding/skips remain
      // untouched, regardless of whether the WebGL driver writes its padding.
      drainDriverErrors(); // Preserve older errors, do not conflate them with this read.
      tightPixels(pack, () => gl.readPixels(x, y, width, height, format, spec.glType, values));
      if (drainDriverErrors()) return 0;
      const bytes = new Uint8Array(values.buffer);
      for (let row = 0; row < height; row++) {
        engine.mem_write(out + layout.start + row * layout.stride,
          bytes.subarray(row * layout.rowBytes, (row + 1) * layout.rowBytes));
      }
      stats.readbacks++;
      return 0;
    });
    add("glGetError", () => errors.length ? errors.shift() : gl && typeof gl.getError === "function" ? gl.getError() : 0);

    const bindingMaps = new Map([
      [C.ARRAY_BUFFER_BINDING, o.glBuffers], [C.ELEMENT_ARRAY_BUFFER_BINDING, o.glBuffers],
      [C.PIXEL_PACK_BUFFER_BINDING, o.glBuffers], [C.PIXEL_UNPACK_BUFFER_BINDING, o.glBuffers],
      [C.FRAMEBUFFER_BINDING, o.glFramebuffers], [C.READ_FRAMEBUFFER_BINDING, o.glFramebuffers],
      [C.RENDERBUFFER_BINDING, o.glRenderbuffers], [C.TEXTURE_BINDING_2D, o.glTextures],
      [C.TEXTURE_BINDING_CUBE_MAP, o.glTextures], [C.CURRENT_PROGRAM, o.glPrograms],
      [C.VERTEX_ARRAY_BINDING, vaos],
    ]);
    function writeInts(address, values) {
      const size = checkedBytes(values.length * 4);
      if (!size) return;
      if (!address) fail(C.INVALID_VALUE, "Null integer-query output pointer");
      safeNumber(address + size, "Integer-query output end");
      const bytes = new Uint8Array(size), view = new DataView(bytes.buffer);
      values.forEach((value, i) => view.setInt32(i * 4, value, true));
      engine.mem_write(address, bytes);
    }
    function integerValue(value, normalized = false) {
      if (typeof value === "boolean") return value ? 1 : 0;
      if (typeof value !== "number" || !Number.isFinite(value)) fail(C.INVALID_ENUM, "Query does not contain numeric/boolean state");
      if (normalized) return Math.round(Math.max(-1, Math.min(1, value)) * (value < 0 ? 0x80000000 : 0x7fffffff));
      return Math.round(value);
    }
    function reverseResource(value, preferredMap) {
      const maps = preferredMap ? [preferredMap] : [...mapNames.map(name => o[name]), vaos];
      for (const map of maps) for (const [id, object] of map) if (object === value) return id;
      fail(C.INVALID_OPERATION, "WebGL binding object has no guest resource ID");
    }
    function integerQueryValues(pname, value) {
      const map = bindingMaps.get(pname);
      if (map) return [value === null || value === undefined ? 0 : reverseResource(value, map)];
      if (value === null || value === undefined) fail(C.INVALID_ENUM, `Unavailable integer query 0x${pname.toString(16)}`);
      const normalized = [0x0c22, 0x8005, 0x0b70, 0x0b73].includes(pname); // Clear/blend color and depth.
      if (Array.isArray(value) || ArrayBuffer.isView(value)) {
        return Array.from(value, item => integerValue(item, normalized));
      }
      if (typeof value === "object") return [reverseResource(value)];
      return [integerValue(value, normalized)];
    }
    function advertisedCompressedFormats() {
      return Array.from(new Set([...supportedCompressedFormats(), C.ETC1_RGB8_OES]));
    }
    add("glCheckFramebufferStatus", e => gl ? gl.checkFramebufferStatus(u32(e, 0)) : 0);
    add("glGetIntegerv", e => {
      const pname = u32(e, 0), out = pointer(e, 1);
      if (!gl) { writeInts(out, [0]); return 0; }
      let values;
      if (pname === C.COMPRESSED_TEXTURE_FORMATS) values = advertisedCompressedFormats();
      else if (pname === C.NUM_COMPRESSED_TEXTURE_FORMATS) values = [advertisedCompressedFormats().length];
      else if (pname === C.NUM_SHADER_BINARY_FORMATS) values = [0]; // No shaderBinary implementation.
      else if (pname === C.SHADER_BINARY_FORMATS) values = [];
      else values = integerQueryValues(pname, gl.getParameter(pname));
      writeInts(out, values);
      return 0;
    });

    let capabilityStrings = null;
    function getCapabilityStrings() {
      if (capabilityStrings) return capabilityStrings;
      const names = new Set(["GL_OES_compressed_ETC1_RGB8_texture"]); // CPU decoder makes this real.
      for (const [name, glesName] of compressionExtensions) {
        if (extension(name) && glesName) names.add(glesName);
      }
      const coreVao = webgl2 && typeof gl.createVertexArray === "function";
      for (const [webName, glesName, core] of [
        ["OES_standard_derivatives", "GL_OES_standard_derivatives", webgl2],
        ["OES_element_index_uint", "GL_OES_element_index_uint", webgl2],
        ["OES_vertex_array_object", "GL_OES_vertex_array_object", coreVao],
        ["OES_texture_float", "GL_OES_texture_float", webgl2],
        ["OES_texture_half_float", "GL_OES_texture_half_float", webgl2],
        ["OES_texture_float_linear", "GL_OES_texture_float_linear", false],
        ["OES_texture_half_float_linear", "GL_OES_texture_half_float_linear", webgl2],
        ["WEBGL_depth_texture", "GL_OES_depth_texture", webgl2],
        ["OES_texture_npot", "GL_OES_texture_npot", webgl2],
        ["OES_rgb8_rgba8", "GL_OES_rgb8_rgba8", webgl2],
        ["EXT_texture_rg", "GL_EXT_texture_rg", webgl2],
        ["EXT_texture_filter_anisotropic", "GL_EXT_texture_filter_anisotropic", false],
        ["EXT_color_buffer_float", "GL_EXT_color_buffer_float", false],
        ["EXT_color_buffer_half_float", "GL_EXT_color_buffer_half_float", false],
      ]) if (core || extension(webName)) names.add(glesName);
      const nativeString = (pname, fallback) => {
        const value = gl.getParameter(pname);
        return typeof value === "string" && value ? value : fallback;
      };
      capabilityStrings = new Map([
        [C.VENDOR, nativeString(C.VENDOR, "WebGL")],
        [C.RENDERER, nativeString(C.RENDERER, "WebGL renderer")],
        [C.VERSION, `OpenGL ES 2.0 (Payback GLES bridge; WebGL ${webgl2 ? "2.0" : "1.0"})`],
        [C.SHADING_LANGUAGE_VERSION, "OpenGL ES GLSL ES 1.00 (WebGL bridge)"],
        [C.EXTENSIONS, Array.from(names).sort().join(" ")],
      ]);
      return capabilityStrings;
    }
    // Optional allocator: without it, leave the worker's existing string shim
    // intact instead of replacing it with an invalid/fabricated guest pointer.
    if (typeof o.guestAlloc === "function") {
      const stringPointers = new Map();
      add("glGetString", e => {
        if (!gl) { rememberError(C.INVALID_OPERATION); return 0; }
        const pname = u32(e, 0), strings = getCapabilityStrings();
        if (!strings.has(pname)) fail(C.INVALID_ENUM, "Unknown GLES string enum");
        if (!stringPointers.has(pname)) {
          const bytes = new TextEncoder().encode(strings.get(pname) + "\0");
          checkedBytes(bytes.length);
          const address = safeNumber(o.guestAlloc(bytes.length), "Allocated string pointer");
          if (!address) fail(C.OUT_OF_MEMORY, "Guest string allocation failed");
          safeNumber(address + bytes.length, "String allocation end");
          engine.mem_write(address, bytes);
          stringPointers.set(pname, address);
        }
        return stringPointers.get(pname);
      });
    }

    // ---- Shader / program lifecycle -------------------------------------
    // Guest names are new tokens into the SAME maps every other handler uses;
    // the host objects are the real WebGL objects, never stand-ins.
    add("glCreateShader", e => {
      const type = u32(e, 0);
      if (type !== C.VERTEX_SHADER && type !== C.FRAGMENT_SHADER) {
        fail(C.INVALID_ENUM, "Unknown shader type");
      }
      const object = gl ? gl.createShader(type) : null;
      if (gl && !object) fail(C.OUT_OF_MEMORY, "Shader allocation failed");
      const id = newId(o.glShaders, nextShaderId); nextShaderId = id + 1;
      o.glShaders.set(id, object);
      shaderTypes.set(id, type);
      return id;
    });
    add("glShaderSource", e => {
      const id = u32(e, 0);
      if (!o.glShaders.has(id)) fail(C.INVALID_VALUE, "Unknown shader name");
      const nStrings = count(e, 1, 8); // 64-bit guest pointer array.
      const stringsPtr = pointer(e, 2);
      const lengthsPtr = pointer(e, 3);
      if (nStrings && !stringsPtr) fail(C.INVALID_VALUE, "Null shader string array");
      if (nStrings && lengthsPtr) safeNumber(lengthsPtr + nStrings * 4, "Shader length array end");
      const pieces = [];
      const decoder = new TextDecoder();
      for (let i = 0; i < nStrings; i++) {
        const entry = new DataView(readBytes(stringsPtr + i * 8, 8).buffer).getBigUint64(0, true);
        const str = safeNumber(entry, "Shader string pointer");
        if (lengthsPtr) {
          const length = new DataView(readBytes(lengthsPtr + i * 4, 4).buffer).getInt32(0, true);
          if (length < 0) fail(C.INVALID_VALUE, "Negative shader string length");
          // GLES lengths exclude the terminator; tolerate strlen+1 callers.
          pieces.push(decoder.decode(readBytes(str, checkedBytes(length))).replace(/\0+$/, ""));
        } else {
          pieces.push(cString(str));
        }
      }
      let source = pieces.join("");
      let type = shaderTypes.get(id);
      if (type === undefined && gl && o.glShaders.get(id)) {
        type = gl.getShaderParameter(o.glShaders.get(id), C.SHADER_TYPE);
      }
      if (source && type === C.FRAGMENT_SHADER) source = ensureFragmentPrecision(source);
      shaderSources.set(id, source);
      const object = o.glShaders.get(id);
      if (gl && object) gl.shaderSource(object, source);
      return 0;
    });
    add("glCompileShader", e => {
      const id = u32(e, 0);
      if (!o.glShaders.has(id)) fail(C.INVALID_VALUE, "Unknown shader name");
      const object = o.glShaders.get(id);
      if (!gl || !object) return 0;
      gl.compileShader(object);
      stats.shaderCompiles++;
      if (!gl.getShaderParameter(object, C.COMPILE_STATUS)) {
        warn(`[GLES bridge] Shader ${id} compile failed: ${gl.getShaderInfoLog(object) || ""}`);
      }
      return 0;
    });
    add("glCreateProgram", e => {
      const object = gl ? gl.createProgram() : null;
      if (gl && !object) fail(C.OUT_OF_MEMORY, "Program allocation failed");
      const id = newId(o.glPrograms, nextProgramId); nextProgramId = id + 1;
      o.glPrograms.set(id, object);
      return id;
    });
    for (const [name, method] of [
      ["glAttachShader", "attachShader"], ["glDetachShader", "detachShader"],
    ]) add(name, e => {
      const programId = u32(e, 0), shaderId = u32(e, 1);
      if (!o.glPrograms.has(programId) || !o.glShaders.has(shaderId)) {
        fail(C.INVALID_VALUE, "Unknown program/shader name");
      }
      const program = o.glPrograms.get(programId), shader = o.glShaders.get(shaderId);
      if (gl && program && shader) gl[method](program, shader);
      return 0;
    });
    add("glLinkProgram", e => {
      const id = u32(e, 0);
      if (!o.glPrograms.has(id)) fail(C.INVALID_VALUE, "Unknown program name");
      const object = o.glPrograms.get(id);
      if (!gl || !object) return 0;
      gl.linkProgram(object);
      stats.programLinks++;
      if (!gl.getProgramParameter(object, C.LINK_STATUS)) {
        warn(`[GLES bridge] Program ${id} link failed: ${gl.getProgramInfoLog(object) || ""}`);
      }
      return 0;
    });
    add("glValidateProgram", e => {
      const id = u32(e, 0);
      if (!o.glPrograms.has(id)) fail(C.INVALID_VALUE, "Unknown program name");
      const object = o.glPrograms.get(id);
      if (gl && object) gl.validateProgram(object);
      return 0;
    });
    add("glUseProgram", e => {
      const id = u32(e, 0);
      if (id && !o.glPrograms.has(id)) fail(C.INVALID_OPERATION, "Unknown program name");
      if (gl) gl.useProgram(id ? o.glPrograms.get(id) || null : null);
      return 0;
    });
    add("glGetAttribLocation", e => {
      if (!gl) return -1;
      const id = u32(e, 0);
      if (!o.glPrograms.has(id)) { rememberError(C.INVALID_VALUE); return -1; }
      const result = gl.getAttribLocation(o.glPrograms.get(id), cString(pointer(e, 1)));
      return result === null || result === undefined ? -1 : result;
    }, -1);
    for (const [name, map] of [
      ["glIsShader", o.glShaders], ["glIsProgram", o.glPrograms], ["glIsBuffer", o.glBuffers],
    ]) add(name, e => { const id = u32(e, 0); return id && map.has(id) ? 1 : 0; });

    function textLength(text) { return text ? checkedBytes(new TextEncoder().encode(text).length + 1) : 0; }
    function infoText(map, id, method) {
      if (!map.has(id)) fail(C.INVALID_VALUE, "Unknown shader/program name");
      return gl ? gl[method](map.get(id)) || "" : "";
    }
    function activeNameMax(program, countEnum, method) {
      const n = gl.getProgramParameter(program, countEnum);
      let max = 0;
      for (let i = 0; i < n; i++) {
        const info = gl[method](program, i);
        if (info) max = Math.max(max, textLength(info.name));
      }
      return max;
    }
    for (const [name, map, parameterMethod, logMethod] of [
      ["glGetShaderiv", o.glShaders, "getShaderParameter", "getShaderInfoLog"],
      ["glGetProgramiv", o.glPrograms, "getProgramParameter", "getProgramInfoLog"],
    ]) add(name, e => {
      const id = u32(e, 0), pname = u32(e, 1), out = pointer(e, 2);
      if (!gl) { writeInts(out, [0]); return 0; }
      if (!map.has(id)) fail(C.INVALID_VALUE, "Unknown shader/program name");
      const object = map.get(id);
      let value;
      if (pname === C.INFO_LOG_LENGTH) value = textLength(infoText(map, id, logMethod));
      else if (name === "glGetShaderiv" && pname === C.SHADER_SOURCE_LENGTH) value = textLength(gl.getShaderSource(object) || "");
      else if (name === "glGetProgramiv" && pname === C.ACTIVE_UNIFORM_MAX_LENGTH) {
        value = activeNameMax(object, C.ACTIVE_UNIFORMS, "getActiveUniform");
      } else if (name === "glGetProgramiv" && pname === C.ACTIVE_ATTRIBUTE_MAX_LENGTH) {
        value = activeNameMax(object, C.ACTIVE_ATTRIBUTES, "getActiveAttrib");
      } else value = gl[parameterMethod](object, pname);
      writeInts(out, integerQueryValues(pname, value));
      return 0;
    });
    function copyText(text, capacity, lengthOut, out, label) {
      const bytes = new TextEncoder().encode(text);
      const copied = Math.min(bytes.length, Math.max(0, capacity - 1));
      if (capacity) {
        if (!out) fail(C.INVALID_VALUE, `Null ${label} output`);
        safeNumber(out + copied + 1, `${label} output end`);
        const buffer = new Uint8Array(copied + 1); buffer.set(bytes.subarray(0, copied));
        engine.mem_write(out, buffer);
      }
      if (lengthOut) writeInts(lengthOut, [copied]);
      return 0;
    }
    for (const [name, map, method] of [
      ["glGetShaderInfoLog", o.glShaders, "getShaderInfoLog"],
      ["glGetProgramInfoLog", o.glPrograms, "getProgramInfoLog"],
    ]) add(name, e => {
      const id = u32(e, 0), capacity = count(e, 1, 1), lengthOut = pointer(e, 2), out = pointer(e, 3);
      return copyText(infoText(map, id, method), capacity, lengthOut, out, "info-log");
    });
    add("glGetShaderSource", e => {
      const id = u32(e, 0), capacity = count(e, 1, 1), lengthOut = pointer(e, 2), out = pointer(e, 3);
      if (!o.glShaders.has(id)) fail(C.INVALID_VALUE, "Unknown shader name");
      let source = shaderSources.get(id) || "";
      if (!source && gl && o.glShaders.get(id)) source = gl.getShaderSource(o.glShaders.get(id)) || "";
      return copyText(source, capacity, lengthOut, out, "shader source");
    });

    function deleteMany(e, map, method, afterDelete) {
      const n = count(e, 0, 4);
      if (n === 0) return 0;
      const bytes = readBytes(pointer(e, 1), n * 4);
      const ids = new DataView(bytes.buffer);
      for (let i = 0; i < n; i++) {
        const id = ids.getUint32(i * 4, true); // Never sign-extend GLuint names.
        if (!id || !map.has(id)) continue;
        const object = map.get(id);
        if (gl && object !== null && object !== undefined) gl[method](object);
        map.delete(id);
        if (afterDelete) afterDelete(object);
      }
      return 0;
    }
    for (const [name, map, method] of [
      ["glDeleteTextures", o.glTextures, "deleteTexture"],
      ["glDeleteFramebuffers", o.glFramebuffers, "deleteFramebuffer"],
      ["glDeleteRenderbuffers", o.glRenderbuffers, "deleteRenderbuffer"],
    ]) add(name, e => deleteMany(e, map, method));
    add("glDeleteBuffers", e => deleteMany(e, o.glBuffers, "deleteBuffer", object => {
      if (unpackBuffer === object) unpackBuffer = null;
      if (packBuffer === object) packBuffer = null;
    }));
    for (const [name, map, method] of [
      ["glDeleteShader", o.glShaders, "deleteShader"], ["glDeleteProgram", o.glPrograms, "deleteProgram"],
    ]) add(name, e => {
      const id = u32(e, 0);
      if (!id) return 0;
      if (!map.has(id)) fail(C.INVALID_VALUE, "Unknown shader/program name");
      if (gl) gl[method](map.get(id));
      map.delete(id);
      if (name === "glDeleteShader") { shaderTypes.delete(id); shaderSources.delete(id); }
      if (name === "glDeleteProgram") {
        for (const locId of uniformOwners.get(id) || []) o.glUniformLocs.delete(locId);
        uniformOwners.delete(id);
      }
      return 0;
    });

    add("glColorMask", e => { if (gl) gl.colorMask(...Array.from({ length: 4 }, (_, i) => (u32(e, i) & 255) !== 0)); return 0; });
    const stateCalls = [
      ["glBlendFuncSeparate", "blendFuncSeparate", ["u", "u", "u", "u"]],
      ["glBlendEquation", "blendEquation", ["u"]],
      ["glBlendEquationSeparate", "blendEquationSeparate", ["u", "u"]],
      ["glClearStencil", "clearStencil", ["i"]],
      ["glStencilFunc", "stencilFunc", ["u", "i", "u"]],
      ["glStencilFuncSeparate", "stencilFuncSeparate", ["u", "u", "i", "u"]],
      ["glStencilMask", "stencilMask", ["u"]],
      ["glStencilMaskSeparate", "stencilMaskSeparate", ["u", "u"]],
      ["glStencilOp", "stencilOp", ["u", "u", "u"]],
      ["glStencilOpSeparate", "stencilOpSeparate", ["u", "u", "u", "u"]],
    ];
    for (const [name, method, args] of stateCalls) add(name, e => {
      if (gl) gl[method](...args.map((kind, i) => kind === "i" ? i32(e, i) : u32(e, i)));
      return 0;
    });
    add("glBindAttribLocation", e => {
      if (!gl) return 0;
      const id = u32(e, 0);
      if (!o.glPrograms.has(id)) fail(C.INVALID_VALUE, "Unknown program name");
      gl.bindAttribLocation(o.glPrograms.get(id), u32(e, 1), cString(pointer(e, 2)));
      return 0;
    });

    // ---- Remaining resource/state dispatch ------------------------------
    // Faithful pass-throughs for the objects and state a real draw needs.
    // Names resolve through the same injected maps; the guest's own enums,
    // dimensions, offsets and capabilities are forwarded without substitution.
    function genObjects(e, map, create) {
      const n = count(e, 0, 4);
      if (n === 0) return 0;
      const out = pointer(e, 1);
      if (!out) fail(C.INVALID_VALUE, "Null object name output pointer");
      safeNumber(out + n * 4, "Object name array end");
      for (let i = 0; i < n; i++) {
        const object = gl ? create() : null;
        if (gl && !object) { rememberError(C.OUT_OF_MEMORY); writeU32(out + i * 4, 0); continue; }
        const id = newId(map, nextCursor(map));
        map.set(id, object);
        writeU32(out + i * 4, id);
      }
      return 0;
    }
    add("glGenTextures", e => genObjects(e, o.glTextures, () => gl.createTexture()));
    add("glGenFramebuffers", e => genObjects(e, o.glFramebuffers, () => gl.createFramebuffer()));
    add("glGenRenderbuffers", e => genObjects(e, o.glRenderbuffers, () => gl.createRenderbuffer()));
    function bindObject(map, method) {
      return e => {
        const target = u32(e, 0), id = u32(e, 1);
        if (gl) gl[method](target, id ? map.get(id) || null : null);
        return 0;
      };
    }
    add("glBindTexture", bindObject(o.glTextures, "bindTexture"));
    add("glBindFramebuffer", bindObject(o.glFramebuffers, "bindFramebuffer"));
    add("glBindRenderbuffer", bindObject(o.glRenderbuffers, "bindRenderbuffer"));
    add("glActiveTexture", e => { if (gl) gl.activeTexture(u32(e, 0)); return 0; });
    add("glTexParameteri", e => {
      if (gl) gl.texParameteri(u32(e, 0), u32(e, 1), i32(e, 2));
      return 0;
    });
    add("glFramebufferTexture2D", e => {
      if (!gl) return 0;
      const tex = u32(e, 3);
      gl.framebufferTexture2D(u32(e, 0), u32(e, 1), u32(e, 2),
        tex ? o.glTextures.get(tex) || null : null, i32(e, 4));
      return 0;
    });
    add("glRenderbufferStorage", e => {
      if (gl) gl.renderbufferStorage(u32(e, 0), u32(e, 1), i32(e, 2), i32(e, 3));
      return 0;
    });
    add("glFramebufferRenderbuffer", e => {
      if (!gl) return 0;
      const rbo = u32(e, 3);
      gl.framebufferRenderbuffer(u32(e, 0), u32(e, 1), u32(e, 2),
        rbo ? o.glRenderbuffers.get(rbo) || null : null);
      return 0;
    });
    for (const [name, method, args] of [
      ["glEnable", "enable", ["u"]], ["glDisable", "disable", ["u"]],
      ["glBlendFunc", "blendFunc", ["u", "u"]], ["glDepthMask", "depthMask", ["b"]],
      ["glCullFace", "cullFace", ["u"]], ["glFrontFace", "frontFace", ["u"]],
      ["glScissor", "scissor", ["i", "i", "i", "i"]], ["glDepthFunc", "depthFunc", ["u"]],
      ["glViewport", "viewport", ["i", "i", "i", "i"]],
    ]) add(name, e => {
      if (gl) gl[method](...args.map((kind, i) =>
        kind === "b" ? (u32(e, i) & 255) !== 0 : kind === "i" ? i32(e, i) : u32(e, i)));
      return 0;
    });
    for (const [name, method] of [["glFlush", "flush"], ["glFinish", "finish"]]) {
      add(name, () => { if (gl && typeof gl[method] === "function") gl[method](); return 0; });
    }
    // ---- Vertex-array attribute indices -----------------------------------
    // The engine feeds glGetAttribLocation's result straight into the
    // attribute-array calls without checking for -1. A name the shader compiler
    // optimised away has no location, so the engine passes -1 (0xffffffff), and
    // ES2 rejects any index >= GL_MAX_VERTEX_ATTRIBS with GL_INVALID_VALUE.
    // Measured in headless Chrome against the real game: MAX_VERTEX_ATTRIBS=16,
    // every rejected index was exactly -1, and the names behind them
    // (VS_Bitangent, VS_ThicknessSH, VS_Light2Col/Dir) are absent from the
    // linked program's ACTIVE_ATTRIBUTES list. There is no array to enable,
    // point at, or disable, so the call is a guaranteed no-op: dropping it
    // leaves the vertex-array state exactly as the driver left it while keeping
    // the error flag meaningful for calls that can fail for a real reason.
    // Drops are counted in stats.invalidAttribIndices and reported once per
    // (call, index) with the limit and the current program's attribute count.
    // Native counterpart: the identical guard in port/src/egl_shim.c.
    let maxVertexAttribs = 0;
    const droppedAttribIndices = new Set();
    function attributeLimit() {
      if (!maxVertexAttribs && gl && typeof gl.getParameter === "function") {
        const limit = gl.getParameter(C.MAX_VERTEX_ATTRIBS);
        if (typeof limit === "number" && limit > 0) maxVertexAttribs = limit;
      }
      return maxVertexAttribs;
    }
    function reportDroppedAttribIndex(name, index) {
      stats.invalidAttribIndices = (stats.invalidAttribIndices || 0) + 1;
      const key = `${name}:${index}`;
      if (droppedAttribIndices.has(key)) return;
      droppedAttribIndices.add(key);
      let program = 0, active = 0;
      try {
        const current = gl.getParameter(C.CURRENT_PROGRAM);
        if (current) {
          for (const [id, object] of o.glPrograms) if (object === current) { program = id; break; }
          active = gl.getProgramParameter(current, C.ACTIVE_ATTRIBUTES) || 0;
        }
      } catch (error) { /* diagnostics only; never break the drop path */ }
      warn(`[GLES bridge] ${name}(index=${index}) dropped: that location belongs to no ` +
        `attribute (MAX_VERTEX_ATTRIBS=${attributeLimit()}, program ${program || "none"} ` +
        `declares ${active} active attribute(s)). The engine fed back ` +
        `glGetAttribLocation's -1 for a name the shader compiler optimised away; ` +
        `further drops are counted in stats.invalidAttribIndices.`);
    }
    function attributeArrayCall(name, index, dispatch) {
      const limit = attributeLimit();
      if (limit && index >= limit) { reportDroppedAttribIndex(name, index); return 0; }
      dispatch(index);
      return 0;
    }
    for (const [name, method] of [
      ["glEnableVertexAttribArray", "enableVertexAttribArray"],
      ["glDisableVertexAttribArray", "disableVertexAttribArray"],
    ]) add(name, e => attributeArrayCall(name, u32(e, 0), index => {
      if (gl) gl[method](index);
    }));
    add("glVertexAttribPointer", e => attributeArrayCall("glVertexAttribPointer", u32(e, 0), index => {
      if (gl) gl.vertexAttribPointer(index, i32(e, 1), u32(e, 2),
        (u32(e, 3) & 255) !== 0, i32(e, 4), u32(e, 5));
    }));

    // ---- Real rasterization ---------------------------------------------
    // Draws use the guest's mode/count/offset directly. Vertex data lives in
    // guest VBOs; indices are an EBO byte offset when an EBO is bound, and the
    // separately installed client-index bridge stages client arrays before
    // this handler runs. No geometry is ever invented here.
    add("glClear", e => { if (gl) gl.clear(u32(e, 0)); return 0; });
    add("glDrawArrays", e => {
      if (!gl) return 0;
      const mode = u32(e, 0), first = i32(e, 1), n = count(e, 2, 4);
      gl.drawArrays(mode, first, n);
      stats.draws++;
      notify("onDraw", { kind: "arrays", mode, first, count: n });
      return 0;
    });
    add("glDrawElements", e => {
      if (!gl) return 0;
      const mode = u32(e, 0), n = count(e, 1, 4), type = u32(e, 2), indices = pointer(e, 3);
      gl.drawElements(mode, n, type, indices);
      stats.draws++;
      notify("onDraw", { kind: "elements", mode, count: n, type, indices });
      return 0;
    });
    if (o.onPresent) {
      // EGL_TRUE on success. This replaces eglSwapBuffers only when the host
      // opts in; the legacy worker (no callback) keeps its own present path.
      // The callback fires here, on an actual guest swap, never on a tick.
      add("eglSwapBuffers", () => {
        if (gl && typeof gl.flush === "function") gl.flush();
        stats.presents++;
        notify("onPresent", { frame: stats.presents, draws: stats.draws });
        return 1;
      });
    }

    // ---- Real EGL surface / config / context / query ---------------------
    // Mirrors port/src/egl_shim.c for the 12 imported EGL symbols, but binds
    // them to the one real canvas WebGL context supplied by the host. EGL
    // objects are distinct guest handles: the native engine creates two
    // contexts on its first surface, so a single fixed handle is not enough.
    const EGL_DISPLAY = 0x60600010;
    const EGL_CONFIG = 0x60600020;
    let nextSurfaceId = 0x60600030;
    let nextContextId = 0x60600040;
    const surfaces = new Map(); // id -> { width, height }
    const contexts = new Set();
    let currentContext = 0, currentDraw = 0, currentRead = 0;
    let eglError = C.EGL_SUCCESS;
    function eglFail(code) { eglError = code; return C.EGL_FALSE; }
    function realSurfaceSize() {
      const width = gl && gl.drawingBufferWidth ? gl.drawingBufferWidth : (o.surfaceWidth ?? 1920);
      const height = gl && gl.drawingBufferHeight ? gl.drawingBufferHeight : (o.surfaceHeight ?? 1080);
      return { width: safeNumber(width, "EGL surface width"),
        height: safeNumber(height, "EGL surface height") };
    }
    function glBits(pname) {
      if (!gl || !pname || typeof gl.getParameter !== "function") return null;
      const value = gl.getParameter(pname);
      return typeof value === "number" ? value : null;
    }
    const configAttrs = gl && typeof gl.getContextAttributes === "function"
      ? gl.getContextAttributes() : null;
    // An EGL config is immutable: snapshot the context's values once at install
    // instead of reading whatever framebuffer happens to be bound at query time.
    const configSnapshot = {
      depth: glBits(gl && gl.DEPTH_BITS),
      stencil: glBits(gl && gl.STENCIL_BITS),
      maxTexture: glBits(gl && gl.MAX_TEXTURE_SIZE),
    };
    function configAttrib(name) {
      const attrs = configAttrs;
      switch (name) {
        case C.EGL_BUFFER_SIZE: return 32;
        case C.EGL_RED_SIZE: case C.EGL_GREEN_SIZE: case C.EGL_BLUE_SIZE:
        case C.EGL_ALPHA_SIZE: return 8;
        case C.EGL_DEPTH_SIZE: return configSnapshot.depth ?? (attrs && attrs.depth ? 24 : 0);
        case C.EGL_STENCIL_SIZE: return configSnapshot.stencil ?? (attrs && attrs.stencil ? 8 : 0);
        case C.EGL_SAMPLES: return attrs && attrs.samples ? attrs.samples : 0;
        case C.EGL_SAMPLE_BUFFERS: return attrs && attrs.antialias ? 1 : 0;
        case C.EGL_SURFACE_TYPE: return C.EGL_WINDOW_BIT | C.EGL_PBUFFER_BIT;
        case C.EGL_RENDERABLE_TYPE:
          return webgl2 ? C.EGL_OPENGL_ES2_BIT | C.EGL_OPENGL_ES3_BIT : C.EGL_OPENGL_ES2_BIT;
        case C.EGL_CONFIG_ID: return 1;
        case C.EGL_MAX_PBUFFER_WIDTH: case C.EGL_MAX_PBUFFER_HEIGHT:
          return configSnapshot.maxTexture ?? 0;
        case C.EGL_LEVEL: case C.EGL_CONFIG_CAVEAT: case C.EGL_NATIVE_VISUAL_TYPE:
        case C.EGL_NATIVE_VISUAL_ID: case C.EGL_TRANSPARENT_TYPE:
        case C.EGL_TRANSPARENT_RED_VALUE: case C.EGL_TRANSPARENT_GREEN_VALUE:
        case C.EGL_TRANSPARENT_BLUE_VALUE: return 0;
        default: return null;
      }
    }
    function createSurface(e, attribIndex) {
      if (u32(e, 1) !== EGL_CONFIG) return eglFail(C.EGL_BAD_CONFIG);
      const size = realSurfaceSize();
      const attribs = pointer(e, attribIndex);
      if (attribs) {
        for (let i = 0; i < 32; i++) {
          const entry = new DataView(readBytes(attribs + i * 8, 8).buffer);
          const key = entry.getInt32(0, true);
          if (key === C.EGL_NONE) break;
          const value = entry.getInt32(4, true);
          if (key === C.EGL_WIDTH) size.width = safeNumber(value, "EGL_WIDTH");
          else if (key === C.EGL_HEIGHT) size.height = safeNumber(value, "EGL_HEIGHT");
        }
      }
      const id = nextSurfaceId++;
      surfaces.set(id, size);
      stats.eglSurfaces++;
      eglError = C.EGL_SUCCESS;
      return id;
    }
    add("eglGetDisplay", () => { eglError = C.EGL_SUCCESS; return EGL_DISPLAY; });
    add("eglInitialize", e => {
      const major = pointer(e, 1), minor = pointer(e, 2);
      if (major) writeU32(major, 1);
      if (minor) writeU32(minor, 5); // ANGLE reports EGL 1.5 in the native port.
      eglError = C.EGL_SUCCESS;
      return C.EGL_TRUE;
    });
    add("eglTerminate", () => {
      surfaces.clear(); contexts.clear();
      currentContext = currentDraw = currentRead = 0;
      eglError = C.EGL_SUCCESS;
      return C.EGL_TRUE;
    });
    add("eglChooseConfig", e => {
      const configs = pointer(e, 2), capacity = i32(e, 3), got = pointer(e, 4);
      if (capacity < 0) return eglFail(C.EGL_BAD_PARAMETER);
      if (got) writeU32(got, 1);
      if (configs && capacity > 0) writeU32(configs, EGL_CONFIG);
      eglError = C.EGL_SUCCESS;
      return C.EGL_TRUE;
    });
    add("eglGetConfigAttrib", e => {
      const config = u32(e, 1), name = u32(e, 2), out = pointer(e, 3);
      if (config !== EGL_CONFIG) { if (out) writeU32(out, 0); return eglFail(C.EGL_BAD_CONFIG); }
      const value = configAttrib(name);
      if (value === null) { if (out) writeU32(out, 0); return eglFail(C.EGL_BAD_ATTRIBUTE); }
      if (out) writeU32(out, value >>> 0);
      eglError = C.EGL_SUCCESS;
      return C.EGL_TRUE;
    });
    add("eglCreateWindowSurface", e => createSurface(e, 3));
    add("eglCreatePbufferSurface", e => createSurface(e, 2));
    add("eglDestroySurface", e => {
      const id = u32(e, 1);
      surfaces.delete(id);
      if (currentDraw === id) currentDraw = 0;
      if (currentRead === id) currentRead = 0;
      eglError = C.EGL_SUCCESS;
      return C.EGL_TRUE;
    });
    add("eglQuerySurface", e => {
      const id = u32(e, 1), name = u32(e, 2), out = pointer(e, 3);
      const surface = surfaces.get(id);
      if (!surface) { if (out) writeU32(out, 0); return eglFail(C.EGL_BAD_SURFACE); }
      let value = null;
      if (name === C.EGL_WIDTH) value = surface.width;
      else if (name === C.EGL_HEIGHT) value = surface.height;
      if (value === null) { if (out) writeU32(out, 0); return eglFail(C.EGL_BAD_ATTRIBUTE); }
      if (out) writeU32(out, value);
      eglError = C.EGL_SUCCESS;
      return C.EGL_TRUE;
    });
    add("eglCreateContext", e => {
      if (u32(e, 1) !== EGL_CONFIG) return eglFail(C.EGL_BAD_CONFIG);
      const share = u32(e, 2);
      if (share && !contexts.has(share)) return eglFail(C.EGL_BAD_CONTEXT);
      const id = nextContextId++;
      contexts.add(id);
      stats.eglContexts++;
      eglError = C.EGL_SUCCESS;
      return id;
    });
    add("eglDestroyContext", e => {
      const id = u32(e, 1);
      contexts.delete(id);
      if (currentContext === id) currentContext = 0;
      eglError = C.EGL_SUCCESS;
      return C.EGL_TRUE;
    });
    add("eglMakeCurrent", e => {
      const draw = u32(e, 1), read = u32(e, 2), context = u32(e, 3);
      if (context && !contexts.has(context)) return eglFail(C.EGL_BAD_CONTEXT);
      if ((draw && !surfaces.has(draw)) || (read && !surfaces.has(read))) {
        return eglFail(C.EGL_BAD_SURFACE);
      }
      currentContext = context; currentDraw = draw; currentRead = read;
      eglError = C.EGL_SUCCESS;
      return C.EGL_TRUE;
    });
    add("eglGetCurrentContext", () => currentContext);
    add("eglGetCurrentSurface", e => u32(e, 0) === 0x305b ? currentRead : currentDraw);
    add("eglGetCurrentDisplay", () => EGL_DISPLAY);
    add("eglGetError", () => { const code = eglError; eglError = C.EGL_SUCCESS; return code; });

    let vaoApi;
    function getVaoApi() {
      if (vaoApi !== undefined) return vaoApi;
      if (!gl) return (vaoApi = null);
      if (typeof gl.createVertexArray === "function") {
        return (vaoApi = {
          create: () => gl.createVertexArray(), bind: object => gl.bindVertexArray(object),
          delete: object => gl.deleteVertexArray(object), is: object => gl.isVertexArray(object),
        });
      }
      const ext = typeof gl.getExtension === "function" ? gl.getExtension("OES_vertex_array_object") : null;
      return (vaoApi = ext ? {
        create: () => ext.createVertexArrayOES(), bind: object => ext.bindVertexArrayOES(object),
        delete: object => ext.deleteVertexArrayOES(object), is: object => ext.isVertexArrayOES(object),
      } : null);
    }
    let nextVao = 1;
    const vaoHandlers = {
      glGenVertexArrays: e => {
        const n = count(e, 0, 4);
        if (n === 0) return 0;
        const out = pointer(e, 1);
        if (!out) fail(C.INVALID_VALUE, "Null VAO output pointer");
        const api = getVaoApi();
        if (!api) fail(C.INVALID_OPERATION, "Vertex arrays are unavailable");
        for (let i = 0; i < n; i++) {
          const object = api.create();
          if (!object) { rememberError(C.OUT_OF_MEMORY); writeU32(out + i * 4, 0); continue; }
          const id = newId(vaos, nextVao); nextVao = id + 1;
          vaos.set(id, object); writeU32(out + i * 4, id);
        }
        return 0;
      },
      glBindVertexArray: e => {
        const api = getVaoApi();
        if (!api) { if (gl) fail(C.INVALID_OPERATION, "Vertex arrays are unavailable"); return 0; }
        const id = u32(e, 0);
        if (id && !vaos.has(id)) fail(C.INVALID_OPERATION, "Unknown vertex array name");
        api.bind(id ? vaos.get(id) : null); return 0;
      },
      glDeleteVertexArrays: e => {
        const n = count(e, 0, 4);
        if (!n) return 0;
        const bytes = readBytes(pointer(e, 1), n * 4), ids = new DataView(bytes.buffer);
        const api = getVaoApi();
        for (let i = 0; i < n; i++) {
          const id = ids.getUint32(i * 4, true);
          if (vaos.has(id)) { if (api) api.delete(vaos.get(id)); vaos.delete(id); }
        }
        return 0;
      },
      glIsVertexArray: e => {
        const id = u32(e, 0), api = getVaoApi();
        return id && vaos.has(id) && api && api.is(vaos.get(id)) ? 1 : 0;
      },
    };
    for (const [name, handler] of Object.entries(vaoHandlers)) {
      add(name, handler); add(`${name}OES`, handler);
    }

    return { installedShims: Object.freeze(installedShims), glVertexArrays: vaos, stats };
  };
})(typeof self !== "undefined" ? self : globalThis);
