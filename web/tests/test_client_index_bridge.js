/** Isolated client-index tests: no browser, game execution, or packages. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(WEB_DIR, "client_index_bridge.js"), "utf8");
function fixture(options = {}) {
  const uc = Object.fromEntries(Array.from({ length: 4 }, (_, i) => ["ARM64_REG_X" + i, "X" + i]));
  const registers = new Map(), reads = [], calls = [], data = new Uint8Array(1024);
  let bound = options.ebo || null, dispatches = 0, nextBuffer = 0;
  const engine = {
    reg_read_i64(register) { return registers.get(register) || 0n; },
    mem_read(address, length) { reads.push([address, length]); if (options.short) return data.slice(address, address + length - 1); if (address + length > data.length) throw new RangeError("Unmapped client memory"); return data.slice(address, address + length); },
    reg_write_i64() { throw new Error("Guest register writes forbidden"); }
  };
  const gl = {
    getParameter(pname) { assert.equal(pname, 0x8895); return bound; },
    createBuffer() { calls.push(["create"]); return options.noBuffer ? null : { temporary: ++nextBuffer }; },
    deleteBuffer(buffer) { calls.push(["delete", buffer]); },
    bindBuffer(target, buffer) { assert.equal(target, 0x8893); calls.push(["bind", buffer]); bound = buffer; },
    bufferData(target, bytes, usage) { assert.equal(target, 0x8893); assert.equal(usage, 0x88e0); calls.push(["upload", Array.from(bytes)]); if (options.uploadThrows) throw new Error("GPU upload failed"); },
    drawElements(mode, count, type, offset) { calls.push(["draw", mode, count, type, offset, bound]); if (options.drawThrows) throw new Error("GPU draw failed"); },
    getError() { throw new Error("Diagnostics must not consume GL errors"); }
  };
  const original = e => { dispatches++; gl.drawElements(...[0, 1, 2, 3].map(i => Number(e.reg_read_i64(uc["ARM64_REG_X" + i])))); return 17; };
  const shims = new Map([["glDrawElements", original]]), context = vm.createContext({ self: {}, console, Uint8Array, Map, Proxy, Reflect });
  vm.runInContext(source, context);
  const bridge = context.self.installClientIndexBridge({ engine, uc, gl: options.noGl ? null : gl,
    getShimHandler: name => shims.get(name), replaceShim: (name, fn) => shims.set(name, fn),
    ...(options.maxBytes ? { maxTransferBytes: options.maxBytes } : {}) });
  function draw({ count = 6, type = 0x1403, pointer = 64 } = {}) {
    [4, count, type, pointer].forEach((value, i) => registers.set("X" + i, BigInt(value)));
    return shims.get("glDrawElements")(engine);
  }
  return { draw, bridge, registers, data, calls, reads, bound: () => bound, dispatches: () => dispatches };
}
for (const [type, size] of [[0x1401, 1], [0x1403, 2], [0x1405, 4]]) test(`client index type ${type.toString(16)} stages exact bytes and preserves guest registers`, () => {
  const f = fixture(); for (let i = 0; i < 6 * size; i++) f.data[64 + i] = i + 1;
  assert.equal(f.draw({ type }), 17);
  assert.deepEqual(f.reads, [[64, 6 * size]]);
  assert.deepEqual(f.calls.find(c => c[0] === "upload")[1], Array.from({ length: 6 * size }, (_, i) => i + 1));
  assert.equal(f.calls.find(c => c[0] === "draw")[4], 0);
  assert.equal(f.registers.get("X3"), 64n);
  assert.equal(f.bound(), null); assert.equal(f.dispatches(), 1);
  assert.equal(f.bridge.stats.clientBytes, 6 * size);
});
test("existing EBO path preserves native byte offset and performs no client read/bind", () => {
  const ebo = { native: 9 }, f = fixture({ ebo }); f.draw({ pointer: 128 });
  assert.equal(f.reads.length, 0); assert.equal(f.calls.filter(c => c[0] === "bind").length, 0);
  assert.equal(f.calls.find(c => c[0] === "draw")[4], 128); assert.equal(f.bound(), ebo);
});
test("temporary EBO is reused and disposed without guest handle-map mutation", () => {
  const f = fixture(); f.draw(); f.draw(); assert.equal(f.calls.filter(c => c[0] === "create").length, 1);
  assert.equal(f.dispatches(), 2); f.bridge.dispose(); f.bridge.dispose(); assert.equal(f.calls.filter(c => c[0] === "delete").length, 1);
});
for (const kind of ["uploadThrows", "drawThrows"]) test(`${kind} restores current-VAO EBO binding in finally`, () => {
  const f = fixture({ [kind]: true }); assert.throws(() => f.draw(), /failed/); assert.equal(f.bound(), null); assert.equal(f.registers.get("X3"), 64n);
});
test("zero/negative count and invalid type never cause guest-memory transfers", () => {
  const f = fixture(); f.draw({ count: 0, pointer: 0 }); f.draw({ count: -1 }); f.draw({ type: 12345 });
  assert.equal(f.reads.length, 0); assert.equal(f.bridge.stats.forwardedDraws, 3);
});
test("invalid/null/oversized pointers fail before GL state changes", () => {
  const f = fixture({ maxBytes: 8 }); assert.throws(() => f.draw({ pointer: 0 }), /pointer/); assert.throws(() => f.draw(), /limit/);
  assert.throws(() => f.draw({ count: 1, pointer: 0x20000000000000 }), /pointer/); assert.equal(f.calls.length, 0);
});
test("short/unmapped guest reads do not bind private EBO or dispatch draw", () => {
  const f = fixture({ short: true }); assert.throws(() => f.draw(), /Short/); assert.equal(f.calls.length, 0);
  const g = fixture(); assert.throws(() => g.draw({ pointer: 1018 }), /Unmapped/); assert.equal(g.calls.length, 0);
});
test("buffer allocation failure leaves binding and guest registers untouched", () => {
  const f = fixture({ noBuffer: true }); assert.throws(() => f.draw(), /allocate/); assert.equal(f.bound(), null); assert.equal(f.dispatches(), 0);
});
test("headless/no-context adapter chains original without inspecting client bytes", () => {
  const f = fixture({ noGl: true }); assert.equal(f.draw(), 17); assert.equal(f.reads.length, 0); assert.equal(f.bridge.stats.forwardedDraws, 1);
});
