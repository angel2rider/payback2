/**
 * Narrow real-browser probe for the GLES bridge: compile/link REAL native
 * Payback 2 shader assets, upload a real VBO through the bridge's buffer
 * handlers, issue a real draw, read back the framebuffer, and fire onPresent
 * from the bridge's eglSwapBuffers handler.
 *
 * This is a BRIDGE test, not a game boot and not real gameplay: it never loads
 * libpayback2.so, never relocates or executes guest code, and uses one test
 * triangle only to prove the GL pipeline the bridge drives actually rasterizes.
 * No synthetic shader source or placeholder game geometry is used.
 *
 * Usage: node tests/browser_gles_bridge_probe.mjs
 *   PB_CHROME overrides the Chrome executable path.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP_DIR = process.env.PB_TEMP ||
  "/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode";
const CHROME = process.env.PB_CHROME ||
  (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "google-chrome");

const bridgeSource = fs.readFileSync(path.join(WEB_DIR, "gles_bridge.js"), "utf8");
const shaderDir = path.join(WEB_DIR, "assets", "Data", "Shaders");
const vertexSource = fs.readFileSync(path.join(shaderDir, "Glyph_Vertex.glsl"), "utf8");
const fragmentSource = fs.readFileSync(path.join(shaderDir, "Glyph_Fragment.glsl"), "utf8");

const embedded = j => JSON.stringify(j).replace(/<\//g, "<\\/");
const html = `<!doctype html><html><body><pre id="out">pending</pre><script>
${bridgeSource}
(function () {
  const result = { probe: "gles_bridge_real_webgl", gameBoot: false, gameplay: false, checks: {} };
  const check = (name, value) => { result.checks[name] = !!value; };
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 64; canvas.height = 64;
    const gl = canvas.getContext("webgl2", { preserveDrawingBuffer: true, alpha: false, depth: true });
    check("webgl2", !!gl);
    if (!gl) throw new Error("WebGL2 context unavailable");

    const memory = new Uint8Array(2 * 1024 * 1024);
    const regs = new Map();
    const uc = { ARM64_REG_SP: 31 };
    for (let i = 0; i <= 8; i++) uc["ARM64_REG_X" + i] = i;
    for (let i = 0; i < 4; i++) uc["ARM64_REG_S" + i] = 64 + i;
    const engine = {
      mem_read: (a, n) => memory.slice(a, a + n),
      mem_write: (a, bytes) => { memory.set(bytes, a); },
      reg_read_i64: r => regs.get(r) || 0n,
      reg_read_i32: r => Number(BigInt.asIntN(32, regs.get(r) || 0n)),
    };
    const bits = new DataView(new ArrayBuffer(4));
    const shims = new Map();
    const addresses = {
      vertex: 0x1000, fragment: 0x4000, vertexArray: 0x8000, fragmentArray: 0x8010,
      encode: 0x9000, vertices: 0xa000,
    };
    const encoder = new TextEncoder();
    memory.set(encoder.encode(${embedded(vertexSource)} + "\\0"), addresses.vertex);
    memory.set(encoder.encode(${embedded(fragmentSource)} + "\\0"), addresses.fragment);
    const view = new DataView(memory.buffer);
    view.setBigUint64(addresses.vertexArray, BigInt(addresses.vertex), true);
    view.setBigUint64(addresses.fragmentArray, BigInt(addresses.fragment), true);

    const maps = {};
    for (const name of ["glTextures", "glBuffers", "glShaders", "glPrograms",
      "glFramebuffers", "glRenderbuffers", "glUniformLocs"]) maps[name] = new Map();
    const presents = [], draws = [], warnings = [];
    const bridge = self.installGlesBridge({
      engine, uc, gl, replaceShim: (name, handler) => shims.set(name, handler),
      ...maps, warn: message => warnings.push(message),
      onPresent: info => presents.push(info), onDraw: info => draws.push(info),
    });

    function call(name, x = [], s = []) {
      for (let i = 0; i <= 8; i++) regs.set(uc["ARM64_REG_X" + i], BigInt(x[i] || 0));
      for (let i = 0; i < 4; i++) {
        bits.setFloat32(0, s[i] || 0, true);
        regs.set(uc["ARM64_REG_S" + i], BigInt(bits.getUint32(0, true)));
      }
      if (!shims.has(name)) throw new Error("missing bridge shim " + name);
      return shims.get(name)(engine);
    }

    // Real EGL surface/config/context lifecycle on the canvas WebGL context.
    const display = call("eglGetDisplay", [0]);
    check("eglGetDisplay", display === 0x60600010);
    call("eglInitialize", [display, 0xb000, 0xb004]);
    check("eglInitialize", view.getUint32(0xb000, true) === 1);
    call("eglChooseConfig", [display, 0, 0xb100, 4, 0xb104]);
    const config = view.getUint32(0xb100, true);
    check("eglChooseConfig", config === 0x60600020 && view.getUint32(0xb104, true) === 1);
    call("eglGetConfigAttrib", [display, config, 0x3025 /* DEPTH_SIZE */, 0xb108]);
    check("eglConfigAttrib", view.getUint32(0xb108, true) === 24);
    const surface = call("eglCreateWindowSurface", [display, config, 0, 0]);
    call("eglQuerySurface", [display, surface, 0x3057 /* WIDTH */, 0xb10c]);
    check("eglCanvasSize", view.getUint32(0xb10c, true) === gl.drawingBufferWidth);
    const ctx1 = call("eglCreateContext", [display, config, 0, 0]);
    const ctx2 = call("eglCreateContext", [display, config, ctx1, 0]);
    check("twoContexts", ctx1 === 0x60600040 && ctx2 === 0x60600041);
    check("eglMakeCurrent", call("eglMakeCurrent", [display, surface, surface, ctx2]) === 1 &&
      call("eglGetCurrentContext", []) === ctx2);

    const vs = call("glCreateShader", [gl.VERTEX_SHADER]);
    call("glShaderSource", [vs, 1, addresses.vertexArray, 0]);
    call("glCompileShader", [vs]);
    const fs = call("glCreateShader", [gl.FRAGMENT_SHADER]);
    call("glShaderSource", [fs, 1, addresses.fragmentArray, 0]);
    call("glCompileShader", [fs]);
    const vsObject = maps.glShaders.get(vs), fsObject = maps.glShaders.get(fs);
    check("vertexCompiled", gl.getShaderParameter(vsObject, gl.COMPILE_STATUS));
    check("fragmentCompiled", gl.getShaderParameter(fsObject, gl.COMPILE_STATUS));
    check("precisionInjected", (gl.getShaderSource(fsObject) || "").includes("precision mediump float;"));
    check("es100Preserved", (gl.getShaderSource(vsObject) || "").includes("attribute vec4 Position") &&
      !(gl.getShaderSource(vsObject) || "").includes("#version 300 es"));

    const program = call("glCreateProgram");
    call("glAttachShader", [program, vs]);
    call("glAttachShader", [program, fs]);
    call("glLinkProgram", [program]);
    const programObject = maps.glPrograms.get(program);
    check("linked", gl.getProgramParameter(programObject, gl.LINK_STATUS));
    check("linkLog", (gl.getProgramInfoLog(programObject) || "").trim().length === 0);
    call("glUseProgram", [program]);
    check("useProgram", gl.getParameter(gl.CURRENT_PROGRAM) === programObject);

    // Set the two matrix uniforms of the real shader to identity. This is
    // test setup, not a replacement shader: all shader code is the native asset.
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    for (const name of ["PTransform", "MVTransform"]) {
      const loc = gl.getUniformLocation(programObject, name);
      check("uniform_" + name, !!loc);
      if (loc) gl.uniformMatrix4fv(loc, false, identity);
    }

    // Real VBO upload through the bridge handler: Glyph is Position(vec4),
    // Colour(vec4), TexCoord(vec2), 40-byte stride.
    const vertices = new Float32Array([
      -1, -1, 0, 1, 1, 1, 1, 1, 0, 0,
       1, -1, 0, 1, 1, 1, 1, 1, 1, 0,
       0,  1, 0, 1, 1, 1, 1, 1, 0.5, 1,
    ]);
    memory.set(new Uint8Array(vertices.buffer), addresses.vertices);
    call("glGenBuffers", [1, addresses.encode]);
    const bufferId = view.getUint32(addresses.encode, true);
    check("bufferNamed", bridge.glVertexArrays.size === 0 && maps.glBuffers.has(bufferId));
    call("glBindBuffer", [gl.ARRAY_BUFFER, bufferId]);
    call("glBufferData", [gl.ARRAY_BUFFER, vertices.byteLength, addresses.vertices, gl.STATIC_DRAW]);
    for (const [name, size, offset] of [["Position", 4, 0], ["Colour", 4, 16], ["TexCoord", 2, 32]]) {
      const loc = gl.getAttribLocation(programObject, name);
      check("attrib_" + name, loc >= 0);
      if (loc >= 0) {
        call("glEnableVertexAttribArray", [loc]);
        call("glVertexAttribPointer", [loc, size, gl.FLOAT, 1, 40, offset]);
      }
    }
    call("glActiveTexture", [gl.TEXTURE0]);
    call("glGenTextures", [1, addresses.encode]);
    const textureId = view.getUint32(addresses.encode, true);
    call("glBindTexture", [gl.TEXTURE_2D, textureId]);
    check("textureNamed", maps.glTextures.has(textureId));
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255,
        255, 255, 255, 255, 255, 255, 255, 255]));
    call("glTexParameteri", [gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST]);
    call("glTexParameteri", [gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST]);

    call("glClearColor", [], [0, 0, 0, 1]);
    call("glClear", [gl.COLOR_BUFFER_BIT]);
    call("glDrawArrays", [gl.TRIANGLES, 0, 3]);
    const pixel = new Uint8Array(4);
    gl.readPixels(32, 16, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    result.centerPixel = Array.from(pixel);
    check("rasterized", pixel[0] > 200 && pixel[1] > 200 && pixel[3] === 255);
    check("drawHook", draws.length === 1 && draws[0].count === 3);

    check("swapTrue", call("eglSwapBuffers", [0x60600030]) === 1);
    result.presents = presents;
    check("presentFromSwap", presents.length === 1 && presents[0].frame === 1 && presents[0].draws === 1);
    result.shaderCompiles = bridge.stats.shaderCompiles;
    result.programLinks = bridge.stats.programLinks;
    result.warnings = warnings;
    result.ok = Object.values(result.checks).every(Boolean);
  } catch (error) {
    result.ok = false;
    result.error = String(error && error.message || error);
    result.stack = error && error.stack || "";
  }
  document.getElementById("out").textContent = "RESULT:" + JSON.stringify(result);
})();
</script></body></html>`;

fs.mkdirSync(TMP_DIR, { recursive: true });
const pagePath = path.join(TMP_DIR, "browser_gles_bridge_probe.html");
fs.writeFileSync(pagePath, html);
const output = execFileSync(CHROME, [
  "--headless=new", "--no-sandbox", "--disable-gpu-sandbox",
  "--enable-unsafe-swiftshader", "--use-angle=swiftshader",
  "--disable-dev-shm-usage", "--dump-dom", "file://" + pagePath,
], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 120000 });

const match = output.match(/RESULT:([^<]*)/);
if (!match) {
  console.error("[gles bridge browser probe] Chrome did not return a RESULT marker");
  process.exit(1);
}
const decoded = match[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const result = JSON.parse(decoded);
console.log("[gles bridge browser probe] bridge-only (no game boot, no gameplay):",
  JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
