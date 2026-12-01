/** Narrow worker wiring check: bridge draws keep legacy diagnostics. */
import assert from "node:assert/strict";
import test from "node:test";
import { createWorkerFixture } from "./worker_fixture.js";

const SETUP = `setupMemory(); installAllShims(); installInputShims();
glesBridge = self.installGlesBridge({ replaceShim, engine, uc, gl, guestAlloc,
  glTextures, glBuffers, glShaders, glPrograms, glFramebuffers, glRenderbuffers,
  glUniformLocs });`;

function fixtureWithDiagnostics() {
  const f = createWorkerFixture();
  f.run(SETUP);
  f.run("wrapBridgeDrawDiagnostics();");
  return f;
}
function draw(f, name, regs) {
  for (const [i, value] of Object.entries(regs)) {
    f.engine.reg_write_i64(f.uc["ARM64_REG_X" + i], BigInt(value));
  }
  return f.run(`trampMap.get(shims.get(${JSON.stringify(name)})).handler(engine)`);
}

test("bridge glDrawArrays keeps drawCallCount, drawStats and recordDraw fields", () => {
  const f = fixtureWithDiagnostics();
  assert.equal(draw(f, "glDrawArrays", { 0: 4, 1: 3, 2: 6 }), 0);
  assert.equal(f.run("drawCallCount"), 1);
  assert.equal(f.run("drawStats.arrays"), 1);
  assert.equal(f.run("drawDiagnostics.length"), 1);
  assert.deepEqual(JSON.parse(f.run("JSON.stringify(drawDiagnostics[0])")), {
    kind: "arrays", tick: 0, mode: 4, first: 3, count: 6, before: null, after: null,
  });
  // Client-index staging chains to this wrapper; the forwarded proxy zeroes X3.
  assert.equal(draw(f, "glDrawElements", { 0: 4, 1: 9, 2: 0x1403, 3: 12 }), 0);
  assert.equal(f.run("drawCallCount"), 2);
  assert.equal(f.run("drawStats.elements"), 1);
  assert.deepEqual(JSON.parse(f.run("JSON.stringify(drawDiagnostics[1])")), {
    kind: "elements", tick: 0, mode: 4, count: 9, type: 0x1403, indices: 12,
    before: null, after: null,
  });
});

test("diagnostics wrapper delegates exactly once (no duplicate real draw)", () => {
  const f = fixtureWithDiagnostics();
  f.run("self.__delegateCalls = 0; replaceShim('glDrawArrays', e => { self.__delegateCalls++; return 0; });");
  // The wrapper captured the handler installed at wrap time, so re-wrap with a
  // fresh spy to confirm one delegation per guest draw.
  f.run("drawDiagnosticsWrapped.delete('glDrawArrays'); wrapBridgeDrawDiagnostics();");
  draw(f, "glDrawArrays", { 0: 4, 1: 0, 2: 3 });
  assert.equal(f.run("self.__delegateCalls"), 1);
  assert.equal(f.run("drawCallCount"), 1);
});

test("clear/viewport/clearColor counters survive the bridge override", () => {
  const f = fixtureWithDiagnostics();
  draw(f, "glViewport", { 0: 0, 1: 0, 2: 1280, 3: 720 });
  draw(f, "glClear", { 0: 0x4100 });
  assert.equal(f.run("drawStats.viewport"), 1);
  assert.equal(f.run("drawStats.clear"), 1);
  assert.equal(f.run("drawCallCount"), 2);
  // Idempotent: re-running must not wrap twice or double-count.
  f.run("wrapBridgeDrawDiagnostics();");
  draw(f, "glClear", { 0: 0x4000 });
  assert.equal(f.run("drawStats.clear"), 2);
  assert.equal(f.run("drawCallCount"), 3);
});
