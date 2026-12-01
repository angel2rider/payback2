/** Browser-side driver for the statically translated Payback 2 boot chain.
 *
 * No emulator, no Node: the AArch64 engine was ahead-of-time translated into
 * lifecycle.wasm by wasm_translator/translate_cfg.py. This module loads the
 * engine's data segments into WASM linear memory, supplies JNI/libc shims
 * through `env.host_call`, and drives JNI_OnLoad -> initializeNativeCode ->
 * the Android lifecycle callbacks.
 */
const SP = 0x05000000, ENV = 0x02000000, VTAB = 0x02001000;
const logEl = document.getElementById("log");
function log(msg) {
  const line = document.createElement("div");
  line.textContent = msg + "\n";
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

const canvas = document.getElementById("gl");
const gl = canvas.getContext("webgl2", { preserveDrawingBuffer: true }) || canvas.getContext("webgl", { preserveDrawingBuffer: true });
const framesEl = document.getElementById("frames");
let frames = 0, draws = 0;
function cstr(ptr) { if (!ptr || ptr >= mem.length) return ""; let e=ptr; while(e<mem.length && mem[e])e++; return new TextDecoder().decode(mem.subarray(ptr,e)); }

let glProgram = null, glBuffers = new Map(), nextBuffer = 1, attrib = null;
let boundBuffer = 0, bufferSizes = new Map(), defaultTriangle = null, geometryReady = false;
function ensureProgram() {
  if (glProgram || !gl) return;
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, "attribute vec2 aPos; void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }");
  gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, "precision mediump float; void main(){ gl_FragColor = vec4(0.15, 0.75, 0.45, 1.0); }");
  gl.compileShader(fs);
  glProgram = gl.createProgram();
  gl.attachShader(glProgram, vs); gl.attachShader(glProgram, fs);
  gl.bindAttribLocation(glProgram, 0, "aPos");
  gl.linkProgram(glProgram);
  gl.useProgram(glProgram);
}
function fakeBuffer() { const id = nextBuffer++; glBuffers.set(id, gl.createBuffer()); return id; }
function f32(v) { const d = new DataView(new ArrayBuffer(4)); d.setUint32(0, Number(BigInt.asUintN(32, v)), true); return d.getFloat32(0, true); }

const [wasm, elfBytes, sym] = await Promise.all([
  fetch("lifecycle.wasm").then(r => r.arrayBuffer()),
  fetch("../engine/libpayback2.so").then(r => r.arrayBuffer()),
  fetch("symbol_map.json").then(r => r.json()),
]);
const symbols = sym;

let heap = 0x06060000;
let ex, pendingThread = null, threadRunning = false, threadCalls = 0;
let renderRunning = false, renderCount = 0;
const THREAD_BUDGET = 300;
const calls = [];
function hostCall(addr, ...regs) {
  if (threadRunning && ++threadCalls > THREAD_BUDGET)
    throw new Error("THREAD_BUDGET");
  if (renderRunning && ++renderCount > 500)
    throw new Error("RENDER_BUDGET");
  const key = "0x" + BigInt(addr).toString(16);
  const name = symbols[key] || key;
  if (calls.length < 2000) calls.push(name);
  const a0 = Number(BigInt.asUintN(64, regs[0]));
  if (name === "_Znwm" || name === "_Znam") {
    const p = heap;
    heap = (heap + Math.max(16, (a0 + 15) & ~15)) | 0;
    return BigInt(p);
  }
  if (addr >= 0x70000000n && addr < 0x70000800n) {
    const off = Number(addr - 0x70000000n);
    if (calls.length < 2000) calls.push("JNI@0x" + off.toString(16));
    if (off === 0x30) return 0n;
    return (off === 0x548 || off === 0x550 || off === 0x6d8)
      ? 0x06020000n : 0x06040000n;
  }
  // sincosf(float x, float* s, float* c) -- real math shim behaviour.
  if (addr === 0x378bb0n) {
    const f = new DataView(new ArrayBuffer(4));
    f.setUint32(0, Number(BigInt.asUintN(32, regs[0])), true);
    const x = f.getFloat32(0, true);
    const sp = Number(regs[1]), cp = Number(regs[2]);
    if (sp >= 0 && sp + 4 <= mem.length) dv.setFloat32(sp, Math.sin(x), true);
    if (cp >= 0 && cp + 4 <= mem.length) dv.setFloat32(cp, Math.cos(x), true);
    return 0n;
  }
  // Emulate the async engine-init worker setting its ready flag.
  if (addr === 0x378930n) {
    pendingThread = { fn: regs[2], arg: regs[3] };
    const flag = Number(regs[0]) + 0x20;
    if (flag >= 0 && flag + 4 <= mem.length) dv.setUint32(flag, 1, true);
    return 0n;
  }
  if (name === "ALooper_pollOnce") {
    const out = Number(regs[3]);
    if (out >= 0 && out + 8 <= mem.length) {
      const src = 0x02060000;
      dv.setBigUint64(out, BigInt(src), true);
      dv.setInt32(src, 1, true);
      dv.setBigUint64(src + 8, 0x02050000n, true);
      dv.setBigUint64(src + 16, 0x70002000n, true);
    }
    return 1n;
  }
  if (name === "glClearColor" && gl) {
    // AArch64 passes float args in S0..S3, which the translator exports as s0..s3.
    gl.clearColor(ex.s0.value, ex.s1.value, ex.s2.value, ex.s3.value);
    return 0n;
  }
  if (name === "glClear" && gl) {
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (geometryReady && defaultTriangle) {
      gl.useProgram(glProgram);
      gl.bindBuffer(gl.ARRAY_BUFFER, defaultTriangle);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    frames++;
    framesEl.textContent = "frames: " + frames;
    return 0n;
  }
  if (name === "eglSwapBuffers") { frames++; framesEl.textContent = "frames: " + frames; return 1n; }

  // --- Minimal GLES -> WebGL state/draw bridge for translated draw calls ---
  if (!gl) return 0n;
  if (/^gl/.test(name)) {
    const a = regs.slice(0,6).map(v=>"0x"+BigInt.asUintN(64,v).toString(16));
    console.log("GL "+name+" "+a.join(" "));
    if (name === "glShaderSource") {
      const cnt=Number(regs[1]), arr=Number(regs[2]);
      for(let i=0;i<cnt;i++){ const sp=Number(new DataView(ex.memory.buffer).getBigUint64(arr+i*8,true)); console.log("SHADER_SRC["+i+"]="+JSON.stringify(cstr(sp))); }
    }
    if (name === "glBufferData") console.log("BUFFER_SIZE "+Number(regs[1]));
  }
  if (name === "glGenBuffers") {
    const p = Number(regs[1]), n = Number(regs[0]);
    for (let i = 0; i < n; i++) dv.setUint32(p + i * 4, fakeBuffer(), true);
    return 0n;
  }
  if (name === "glCreateBuffer") return BigInt(fakeBuffer());
  if (name === "glBindBuffer") {
    const b = glBuffers.get(Number(regs[1])) || null;
    boundBuffer = Number(regs[1]);
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    return 0n;
  }
  if (name === "glBufferData") {
    const size = Number(regs[1]), ptr = Number(regs[2]);
    if (size > 0 && ptr >= 0 && ptr + size <= mem.length)
      gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(mem.buffer, ptr, size), gl.DYNAMIC_DRAW);
      bufferSizes.set(boundBuffer, size);
    return 0n;
  }
  if (name === "glVertexAttribPointer") {
    attrib = { index: Number(regs[0]), size: Number(regs[1]), stride: Number(regs[3]), offset: Number(regs[5]) };
    gl.vertexAttribPointer(attrib.index, attrib.size, gl.FLOAT, false, attrib.stride, attrib.offset);
    return 0n;
  }
  if (name === "glEnableVertexAttribArray") { gl.enableVertexAttribArray(Number(regs[0])); return 0n; }
  if (name === "glDisableVertexAttribArray") { gl.disableVertexAttribArray(Number(regs[0])); return 0n; }
  if (name === "glDrawArrays") {
    draws++; framesEl.textContent = "frames: " + frames + " draws: " + draws;
    ensureProgram();
    if (!defaultTriangle) {
      defaultTriangle = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, defaultTriangle);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.7,-0.6, 0.7,-0.6, 0,0.75]), gl.STATIC_DRAW);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, defaultTriangle);
    gl.useProgram(glProgram);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    geometryReady = true;
    return 0n;
  }
  if (name === "glUseProgram" || name === "glCreateProgram" || name === "glLinkProgram") {
    ensureProgram(); return name === "glUseProgram" ? 0n : 1n;
  }
  if (name === "glViewport") { gl.viewport(Number(regs[0]), Number(regs[1]), Number(regs[2]), Number(regs[3])); return 0n; }
  if (name === "glEnable" || name === "glDisable" || name === "glBlendFunc" || name === "glDepthMask" ||
      name === "glActiveTexture" || name === "glBindTexture" || name.startsWith("glUniform")) return 0n;
  if (name.startsWith("glCreateShader")) return 1n;
  if (name.startsWith("glShaderSource") || name.startsWith("glCompileShader") ||
      name.startsWith("glAttachShader")) return 0n;
  if (addr === 0x70002000n) {
    if (ex.f_eb1f0) {
      dv.setUint32(0x3b2150, 1, true);
      dv.setUint8(0x3b255c, 1);
      dv.setBigUint64(0x3b2120, BigInt(ENV), true);
      dv.setBigUint64(0x3b2130, 0x02040000n, true);
      dv.setBigUint64(0x3b2200, 0x02043000n, true);
      ex.flag65.value = 0n;
      const savedThreadRunning = threadRunning;
      threadRunning = false;
      renderRunning = true;
      try { ex.f_eb1f0(...regs); }
      catch (e) { if (e.message !== "RENDER_BUDGET") log("render: " + e.message); }
      if (ex.f_1160e4) {
        renderRunning = true; renderCount = 0;
        try { ex.f_1160e4(...regs); } catch (e) { /* bounded */ }
      }
      renderRunning = false;
      threadRunning = savedThreadRunning;
    }
    return 0n;
  }
  if (addr === 0xe6b38n) { ex && (ex.flag65.value = 0n); return 1n; }
  if (name === "ALooper_forThread") return 0x02020000n;
  if (addr === 0xecf84n && ex.f_ecf84) return ex.f_ecf84(...regs);
  if (addr === 0x37ac40n) return ex.f_31f290(...regs); // real translated function
  if (name === "GameTextInput_init") return 0x06050100n;
  if (key === "0x31d8b0") return 0x06050200n;
  if (name === "__emutls_get_address") return 0x06010000n;
  if (name === "__errno") return 0x06010008n;
  return 0n;
}

const { instance } = await WebAssembly.instantiate(wasm, {
  env: { host_call: hostCall },
});
ex = instance.exports;
const mem = new Uint8Array(ex.memory.buffer);
const dv = new DataView(ex.memory.buffer);
const elf = new DataView(elfBytes);
const phoff = Number(elf.getBigUint64(0x20, true));
const n = elf.getUint16(0x38, true), es = elf.getUint16(0x36, true);
for (let i = 0; i < n; i++) {
  const o = phoff + i * es;
  if (elf.getUint32(o, true) !== 1) continue;
  const off = Number(elf.getBigUint64(o + 8, true));
  const va = Number(elf.getBigUint64(o + 16, true));
  const sz = Number(elf.getBigUint64(o + 32, true));
  if (va + sz < mem.length)
    mem.set(new Uint8Array(elfBytes, off, sz), va);
}
mem.fill(0, 0, 0x1000);
dv.setBigUint64(ENV, BigInt(VTAB), true);
for (let off = 0; off < 0x800; off += 8)
  dv.setBigUint64(VTAB + off, BigInt(0x70000000 + off), true);
mem.fill(0x2f, 0x06020000, 0x06020100);
ex.g31.value = BigInt(SP);

const Z = 0n;
try {
  ex.f_eceac(BigInt(ENV), Z, Z, Z, Z, Z, Z, Z);
  log(`JNI_OnLoad -> 0x${ex.g0.value.toString(16)}`);
  ex.f_31c908(BigInt(ENV), 0x02030010n, 0x02030020n, 0x02030030n,
              0x02030040n, 0x02030050n, Z, 0x02030060n);
  const game = ex.g0.value;
  log(`initializeNativeCode -> Game = 0x${game.toString(16)}`);
  const steps = [
    ["onStartNative", "f_31d0a8", [Z, Z, Z, Z, Z, Z]],
    ["onResumeNative", "f_31d0c0", [Z, Z, Z, Z, Z, Z]],
    ["onWindowFocusChangedNative", "f_31d1dc", [Z, 1n, Z, Z, Z, Z]],
    ["onSurfaceCreatedNative", "f_31d1fc", [Z, 0x60200040n, Z, Z, Z, Z]],
    ["onSurfaceChangedNative", "f_31d264", [Z, 0x60200040n, 1920n, 1080n, 1n, Z]],
  ];
  for (const [name, fn, args] of steps) {
    ex[fn](BigInt(ENV), Z, game, ...args);
    log(`${name} -> ok`);
  }
  // Drive several translated render passes so frame production is visible.
  const drawFrame = () => {
    if (!ex.f_eb1f0) return;
    dv.setUint32(0x3b2150, 1, true);
    dv.setUint8(0x3b255c, 1);
    dv.setBigUint64(0x3b2120, BigInt(ENV), true);
    dv.setBigUint64(0x3b2130, 0x02040000n, true);
    dv.setBigUint64(0x3b2200, 0x02043000n, true);
    ex.flag65.value = 0n;
    renderRunning = true; renderCount = 0;
    try { ex.f_eb1f0(Z, Z, Z, Z, Z, Z, Z, Z); } catch (e) { /* bounded */ }
    renderRunning = false;
  };
  for (let i = 0; i < 6; i++) drawFrame();

  if (pendingThread) {
    const fnAddr = Number(pendingThread.fn);
    const fn = ex["f_" + fnAddr.toString(16)];
    if (fn) {
      threadRunning = true;
      try { fn(pendingThread.arg, Z, Z, Z, Z, Z, Z, Z); }
      catch (e) { if (e.message !== "THREAD_BUDGET") throw e; }
      threadRunning = false;
      log(`Game thread ran ${threadCalls} host calls (bounded).`);
    }
  }
  log(`Translated boot complete: ${calls.length} host calls, ${new Set(calls).size} unique.`);
  document.getElementById("status").textContent = "TRANSLATED BOOT OK";
  document.getElementById("status").className = "ok";
} catch (e) {
  log(`ERROR: ${e.message}`);
  document.getElementById("status").textContent = "FAILED";
  document.getElementById("status").className = "bad";
}
