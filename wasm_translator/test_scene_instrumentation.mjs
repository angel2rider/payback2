import assert from "node:assert/strict";
import test from "node:test";

import {
  createSceneRuntime,
  InstrumentedModuleError,
  instrumentedExportPrefix,
  scanInstrumentation,
} from "./scene_runtime.mjs";


function moduleWithGlobal(name) {
  const nameBytes = new TextEncoder().encode(name);
  if (nameBytes.length > 127) throw new Error("test name too long");
  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x06, 0x06, 0x01, 0x7e, 0x01, 0x42, 0x00, 0x0b,
    0x07, nameBytes.length + 4, 0x01, nameBytes.length,
    ...nameBytes, 0x03, 0x00,
  ]);
}


test("diagnostic prefixes are classified without swallowing related names", () => {
  assert.equal(instrumentedExportPrefix("cov_eceac"), "cov_");
  assert.equal(instrumentedExportPrefix("indw_total"), "indw_");
  assert.equal(instrumentedExportPrefix("pb_instrumented"), "pb_instrumented");
  assert.equal(instrumentedExportPrefix("watchlr_edd14"), "watchlr_");
  assert.equal(instrumentedExportPrefix("watch_edd14"), "watch_");
  assert.equal(instrumentedExportPrefix("guest_pc"), null);
  assert.equal(instrumentedExportPrefix("coverage"), null);
});


test("clean exports are production-safe by default", () => {
  const result = scanInstrumentation([{ name: "guest_pc", kind: "global" }]);
  assert.equal(result.instrumented, false);
  assert.equal(result.allowed, true);
  assert.equal(result.instrumentedExports, 0);
});


test("only an explicit boolean true bypasses the instrumentation policy", () => {
  const exports = [{ name: "cov_eceac", kind: "global" }];
  assert.equal(scanInstrumentation(exports).allowed, false);
  for (const value of [1, "1", "true", {}, []]) {
    assert.equal(scanInstrumentation(exports, { allowInstrumented: value }).allowed, false);
  }
  assert.equal(scanInstrumentation(exports, { allowInstrumented: true }).allowed, true);
});


test("instrumentation records remain bounded", () => {
  const exports = Array.from({ length: 100 }, (_, i) => ({
    name: `cov_${i.toString(16).padStart(140, "0")}`, kind: "global",
  }));
  const result = scanInstrumentation(exports);
  assert.equal(result.instrumentedExports, 100);
  assert.equal(result.names.length, result.maxNames);
  assert.equal(result.namesTruncated, true);
  assert.ok(result.names.every((entry) => entry.name.length <= 129));
});


test("scene runtime rejects an instrumentation marker before ELF or guest work", async () => {
  const wasmBytes = moduleWithGlobal("pb_instrumented");
  await assert.rejects(
    createSceneRuntime({ wasmBytes, elfBytes: new Uint8Array() }),
    (error) => {
      assert.ok(error instanceof InstrumentedModuleError, error?.stack || String(error));
      assert.equal(error.instrumentation.instrumentedExports, 1);
      assert.equal(error.instrumentation.counts.pb_instrumented, 1);
      return true;
    },
  );
});
