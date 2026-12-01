/** Shader preambles and extension entry points in the actual classic worker. */
import assert from "node:assert/strict";
import { createWorkerFixture } from "./worker_fixture.js";
const fixture = createWorkerFixture();
const { run, engine, uc } = fixture;
run("setupMemory(); installAllShims(); installInputShims(); glesBridge = self.installGlesBridge({replaceShim, engine, uc, gl, guestAlloc, glTextures, glBuffers, glShaders, glPrograms, glFramebuffers, glRenderbuffers, glUniformLocs});");
// gles_bridge.js deliberately leaves dynamic extension-symbol lookup to the
// parent (see its module header).  The parent advertises only callable shims:
// those the bridge installed, plus any explicitly replaced via replaceShim.
// getOrEmitShim() placeholders must stay invisible until replaced.
run(`const callableShims = new Set(glesBridge.installedShims);
     const baseReplaceShim = replaceShim;
     replaceShim = (name, handler) => { callableShims.add(name); return baseReplaceShim(name, handler); };
     const resolveShim = name => callableShims.has(name) ? (shims.get(name) || 0) : 0;
     registerShim('eglGetProcAddress', e => resolveShim(readCString(Number(e.reg_read_i64(uc.ARM64_REG_X0)))));
     registerShim('dlsym', e => resolveShim(readCString(Number(e.reg_read_i64(uc.ARM64_REG_X1)))));`);
const precision = source => run(`ensureFragmentPrecision(${JSON.stringify(source)})`);
const versioned = "#version 300 es\n#extension GL_OES_standard_derivatives : enable\nvoid main() {}";
assert.equal(precision(versioned), "#version 300 es\n#extension GL_OES_standard_derivatives : enable\nprecision mediump float;\nvoid main() {}");
assert.equal(precision("/* precision highp float; */\nvoid main() {}"), "/* precision highp float; */\nprecision mediump float;\nvoid main() {}");
assert.equal(precision("precision highp float;\nvoid main() {}"), "precision highp float;\nvoid main() {}");
assert.ok(precision("// Comment\n#define MODE 1\nvoid main() {}").startsWith("// Comment\n#define MODE 1\nprecision mediump float;\n"));

const namePointer = 0x60002000;
function query(name, symbol = "eglGetProcAddress") {
  engine.mem_write(namePointer, [...new TextEncoder().encode(name), 0]);
  engine.reg_write_i64(symbol === "dlsym" ? uc.ARM64_REG_X1 : uc.ARM64_REG_X0, BigInt(namePointer));
  return run(`trampMap.get(shims.get(${JSON.stringify(symbol)})).handler(engine)`);
}
assert.equal(query("glBindVertexArrayOES"), run("shims.get('glBindVertexArrayOES')"));
assert.equal(query("glUniform4f"), run("shims.get('glUniform4f')"));
assert.equal(query("glUniform4f", "dlsym"), run("shims.get('glUniform4f')"));
assert.equal(query("not-a-real-function"), 0);
run("getOrEmitShim('glUnknownPlaceholder');");
assert.equal(query("glUnknownPlaceholder"), 0, "Unimplemented fallbacks must not be advertised as callable extensions");
run("replaceShim('glUnknownPlaceholder', () => 0);");
assert.equal(query("glUnknownPlaceholder"), run("shims.get('glUnknownPlaceholder')"));
console.log("[shader/GL resolver] Precision ordering, zero-copy existing declarations and extension pointers pass");
