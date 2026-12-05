/** Pure Node VM math ABI tests; no game image, browser, server, or installs. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = fs.readFileSync(path.join(WEB_DIR, "math_bridge.js"), "utf8");
const MANIFEST = fs.readFileSync(path.join(WEB_DIR, "..", "docs", "reference", "SHIM_MANIFEST.md"), "utf8");
function fixture(config = {}) {
  const memory = new Uint8Array(128 * 1024), registers = new Map(), writes = [], reads = [], regWrites = [];
  const uc = {};
  for (let i = 0; i < 8; i++) uc[`ARM64_REG_X${i}`] = `X${i}`;
  for (let i = 0; i < 2; i++) { uc[`ARM64_REG_S${i}`] = `S${i}`; uc[`ARM64_REG_D${i}`] = `D${i}`; }
  const engine = {
    reg_read_i64: reg => registers.get(reg) || 0n,
    reg_read_i32: reg => Number(BigInt.asIntN(32, registers.get(reg) || 0n)),
    reg_write_i64(reg, value) { regWrites.push([reg, value]); registers.set(reg, BigInt.asUintN(64, BigInt(value))); },
    reg_write_i32(reg, value) { regWrites.push([reg, value]); registers.set(reg, BigInt.asUintN(32, BigInt(value))); },
    mem_read(address, size) {
      assert.ok(Number.isSafeInteger(address) && address >= 0 && Number.isSafeInteger(size));
      if (address + size > memory.length) throw new RangeError("mock unmapped memory");
      reads.push([address, size]); return memory.slice(address, address + size);
    },
    mem_write(address, bytes) {
      assert.ok(Number.isSafeInteger(address) && address >= 0);
      if (address + bytes.length > memory.length) throw new RangeError("mock unmapped memory");
      writes.push([address, Array.from(bytes)]); memory.set(bytes, address);
    },
  };
  const shims = new Map([["sincosf", () => { throw new Error("old no-op sincosf was not replaced"); }]]);
  const context = vm.createContext({ self: {}, TextDecoder, TextEncoder, console,
    ArrayBuffer, DataView, Uint8Array });
  vm.runInContext(SOURCE, context, { filename: "math_bridge.js" });
  const install = context.self.installMathBridge;
  const options = { replaceShim: (name, handler) => shims.set(name, handler), engine, uc };
  for (const key of ["maxStringBytes", "readCString"]) if (config[key] !== undefined) options[key] = config[key];
  const bridge = install(options);
  function putFP(index, value, isFloat) {
    const view = new DataView(new ArrayBuffer(8));
    if (isFloat) { view.setFloat32(0, value, true); registers.set(`S${index}`, BigInt(view.getUint32(0, true))); }
    else { view.setFloat64(0, value, true); registers.set(`D${index}`, view.getBigUint64(0, true)); }
  }
  function getFP(isFloat) {
    const view = new DataView(new ArrayBuffer(8));
    if (isFloat) { view.setUint32(0, Number(registers.get("S0") & 0xffffffffn), true); return view.getFloat32(0, true); }
    view.setBigUint64(0, registers.get("D0"), true); return view.getFloat64(0, true);
  }
  function inputs(args = [], isFloat = false, x = []) {
    for (let i = 0; i < 8; i++) registers.set(`X${i}`, 0xabcdef0000000000n | BigInt(i + 1234));
    for (let i = 0; i < 2; i++) { putFP(i, -6543.25, true); putFP(i, 999999.5, false); }
    args.forEach((value, i) => putFP(i, value, isFloat));
    x.forEach((value, i) => registers.set(`X${i}`, BigInt.asUintN(64, BigInt(value))));
    regWrites.length = 0;
  }
  function invoke(name, args = [], isFloat = false, x = []) {
    inputs(args, isFloat, x); assert.ok(shims.has(name), `missing ${name}`);
    const originalX0 = registers.get("X0");
    const returned = shims.get(name)(engine);
    assert.equal(returned, undefined, `${name} must not return an integer value`);
    assert.equal(registers.get("X0"), originalX0, `${name} clobbered X0`);
    assert.equal(regWrites.some(([reg]) => reg.startsWith("X")), false);
    return getFP(isFloat);
  }
  function text(address, value) { memory.set(new TextEncoder().encode(value + "\0"), address); }
  function parse(value, isFloat = false, withEnd = true) {
    text(0x3000, value);
    const number = invoke(isFloat ? "strtof" : "strtod", [], isFloat, [0x3000, withEnd ? 0x4000 : 0]);
    const end = withEnd ? new DataView(memory.buffer).getBigUint64(0x4000, true) - 0x3000n : null;
    return { number, end };
  }
  return { bridge, engine, uc, registers, memory, reads, writes, regWrites, shims, install, options,
    inputs, invoke, getFP, putFP, text, parse };
}
function same(actual, expected, description = "value") {
  if (Number.isNaN(expected)) assert.ok(Number.isNaN(actual), description);
  else assert.ok(Object.is(actual, expected), `${description}: ${actual} !== ${expected}`);
}

const unaryCases = [
  ["acos", 0.25, Math.acos], ["asin", -0.25, Math.asin], ["atan", -1.25, Math.atan],
  ["cbrt", -27, Math.cbrt], ["cos", 0.5, Math.cos], ["exp", 1.5, Math.exp],
  ["exp2", -3, x => 2 ** x], ["expm1", 0.125, Math.expm1], ["log", 3.5, Math.log],
  ["log10", 100, Math.log10], ["log2", 8, Math.log2], ["log1p", 0.25, Math.log1p],
  ["sin", -0.5, Math.sin], ["tan", 0.25, Math.tan], ["sqrt", 2, Math.sqrt],
  ["fabs", -1.25, Math.abs], ["ceil", -1.25, Math.ceil], ["floor", -1.25, Math.floor],
  ["trunc", -1.25, Math.trunc], ["round", -1.5, () => -2],
];
for (const [name, value, operation] of unaryCases) for (const isFloat of [false, true]) {
  test(`${name}${isFloat ? "f" : ""} reads ${isFloat ? "S0" : "D0"} and returns only in the FP lane`, () => {
    const f = fixture();
    const input = isFloat ? Math.fround(value) : value;
    const expected = isFloat ? Math.fround(operation(input)) : operation(input);
    same(f.invoke(name + (isFloat ? "f" : ""), [value], isFloat), expected);
    assert.equal(f.regWrites.length, 1);
    assert.equal(f.regWrites[0][0], isFloat ? "S0" : "D0");
  });
}
for (const [name, a, b, expected] of [
  ["atan2", -3, 4, Math.atan2(-3, 4)], ["pow", 2, 3.5, 2 ** 3.5],
  ["fmod", -5.5, 2, -1.5], ["fmin", -3, 2, -3], ["fmax", -3, 2, 2],
  ["fdim", 5, 2, 3], ["hypot", 3, 4, 5],
]) for (const isFloat of [false, true]) test(`${name}${isFloat ? "f" : ""} uses two FP arguments, not X registers`, () => {
  const f = fixture(); same(f.invoke(name + (isFloat ? "f" : ""), [a, b], isFloat), isFloat ? Math.fround(expected) : expected);
});
test("all 21 libm symbols from the manifest are covered by real FP shims", () => {
  const f = fixture();
  const roots = /^(?:acos|asin|atan|atan2|cbrt|cos|exp|exp2|fmod|log|log10|pow|sin|sincos|tan)f?$/;
  const symbols = [...new Set(MANIFEST.split("\n").map(line => /^([a-z0-9_]+)\s+/.exec(line)?.[1]).filter(name => name && roots.test(name)))];
  assert.equal(symbols.length, 21);
  for (const name of symbols) assert.ok(f.bridge.installedShims.includes(name), name);
  assert.ok(f.bridge.installedShims.includes("strtof")); assert.ok(f.bridge.installedShims.includes("strtod"));
});
test("long-double/wchar conversions are explicitly unsupported, not silently mapped to JS double", () => {
  const f = fixture();
  for (const name of ["strtold", "wcstold", "sincosl", "powl"]) {
    assert.ok(f.bridge.unsupportedSymbols.includes(name)); assert.equal(f.shims.has(name), false);
  }
  for (const name of ["wcstof", "wcstod"]) {
    assert.ok(f.bridge.unimplementedConversions.includes(name)); assert.equal(f.shims.has(name), false);
  }
  assert.throws(() => f.install({}), /requires replaceShim/);
  assert.throws(() => f.install({ ...f.options, uc: { ARM64_REG_S0: 1 } }), /ARM64_REG_S1/);
});
test("sincosf/sincos take independent GP pointers and write correctly sized little-endian results", () => {
  for (const isFloat of [false, true]) {
    const f = fixture(); f.memory.fill(0xee, 0x2000, 0x2040);
    const angle = -0.625;
    f.invoke(isFloat ? "sincosf" : "sincos", [angle], isFloat, [0x2003, 0x2023]);
    const view = new DataView(f.memory.buffer), size = isFloat ? 4 : 8;
    same(isFloat ? view.getFloat32(0x2003, true) : view.getFloat64(0x2003, true), isFloat ? Math.fround(Math.sin(angle)) : Math.sin(angle));
    same(isFloat ? view.getFloat32(0x2023, true) : view.getFloat64(0x2023, true), isFloat ? Math.fround(Math.cos(angle)) : Math.cos(angle));
    assert.deepEqual(f.writes.map(([address, bytes]) => [address, bytes.length]), [[0x2003, size], [0x2023, size]]);
    assert.equal(f.memory[0x2002], 0xee); assert.equal(f.memory[0x2003 + size], 0xee);
    assert.equal(f.regWrites.length, 0); assert.equal(f.bridge.stats.sincosCalls, 1);
  }
});
test("sincos preserves signed zero and rejects null/imprecise pointers before any output write", () => {
  for (const isFloat of [false, true]) {
    const f = fixture(); f.invoke(isFloat ? "sincosf" : "sincos", [-0], isFloat, [0x2000, 0x2020]);
    const view = new DataView(f.memory.buffer);
    same(isFloat ? view.getFloat32(0x2000, true) : view.getFloat64(0x2000, true), -0);
    same(isFloat ? view.getFloat32(0x2020, true) : view.getFloat64(0x2020, true), 1);
    const before = f.writes.length;
    assert.throws(() => f.invoke("sincosf", [1], true, [0x2000, 0]), /math guest pointer/);
    assert.throws(() => f.invoke("sincosf", [1], true, [0x20000000000001n, 0x2020]), /math guest pointer/);
    assert.equal(f.writes.length, before);
  }
});
test("FP i32 aliases can fall back to masked i64 register access", () => {
  const f = fixture(); delete f.engine.reg_read_i32; delete f.engine.reg_write_i32;
  same(f.invoke("sinf", [-0], true), -0); assert.equal(f.regWrites[0][0], "S0");
});
test("C pow IEEE special cases differ deliberately from ECMAScript Math.pow", () => {
  for (const isFloat of [false, true]) for (const [base, exponent, expected] of [
    [1, NaN, 1], [1, Infinity, 1], [-1, Infinity, 1], [-1, -Infinity, 1],
    [NaN, 0, 1], [-0, -3, -Infinity], [-0, 3, -0], [-0, 2, 0],
    [-Infinity, -3, -0], [-2, 0.5, NaN], [NaN, 1, NaN],
  ]) same(fixture().invoke(isFloat ? "powf" : "pow", [base, exponent], isFloat), expected);
});
test("atan2 quadrants and signed zeros survive the double/float return ABI", () => {
  for (const isFloat of [false, true]) for (const [y, x, expected] of [
    [0, -0, Math.PI], [-0, -0, -Math.PI], [-0, 0, -0], [0, 0, 0],
    [Infinity, Infinity, Math.PI / 4], [-Infinity, Infinity, -Math.PI / 4],
  ]) same(fixture().invoke(isFloat ? "atan2f" : "atan2", [y, x], isFloat), isFloat ? Math.fround(expected) : expected);
});
test("fmod implements C remainder sign/NaN/infinity cases, not mathematical modulo", () => {
  for (const isFloat of [false, true]) for (const [a, b, expected] of [
    [-5.5, 2, -1.5], [5.5, -2, 1.5], [-0, 2, -0], [3, Infinity, 3],
    [-3, -Infinity, -3], [1, 0, NaN], [Infinity, 2, NaN], [NaN, 1, NaN],
  ]) same(fixture().invoke(isFloat ? "fmodf" : "fmod", [a, b], isFloat), expected);
});
test("domain, infinities, subnormals, and signed IEEE zero stay in the correct FP lane", () => {
  for (const isFloat of [false, true]) for (const [name, input, expected] of [
    ["sin", -0, -0], ["tan", -0, -0], ["asin", -0, -0], ["atan", -0, -0],
    ["sqrt", -0, -0], ["cbrt", -0, -0], ["log1p", -0, -0], ["expm1", -0, -0],
    ["cos", Infinity, NaN], ["sqrt", -1, NaN], ["log", 0, -Infinity],
    ["exp", Infinity, Infinity], ["exp", -Infinity, 0],
    ["exp2", isFloat ? -149 : -1074, isFloat ? 2 ** -149 : Number.MIN_VALUE],
  ]) same(fixture().invoke(name + (isFloat ? "f" : ""), [input], isFloat), expected);
});
test("C round is half-away-from-zero, including values just below half and huge integers", () => {
  const f = fixture();
  for (const [input, expected] of [[-1.5, -2], [1.5, 2], [-0.1, -0], [0.49999999999999994, 0],
    [4503599627370497, 4503599627370497], [Infinity, Infinity], [NaN, NaN]]) same(f.invoke("round", [input]), expected);
});
test("fmin/fmax ignore one NaN and fdim handles equal infinities correctly", () => {
  for (const isFloat of [false, true]) {
    const f = fixture();
    same(f.invoke(isFloat ? "fminf" : "fmin", [NaN, -0], isFloat), -0);
    same(f.invoke(isFloat ? "fmaxf" : "fmax", [NaN, 3], isFloat), 3);
    same(f.invoke(isFloat ? "fminf" : "fmin", [-0, 0], isFloat), -0);
    same(f.invoke(isFloat ? "fmaxf" : "fmax", [-0, 0], isFloat), 0);
    same(f.invoke(isFloat ? "fdimf" : "fdim", [Infinity, Infinity], isFloat), 0);
    same(f.invoke(isFloat ? "fdimf" : "fdim", [-Infinity, -Infinity], isFloat), 0);
    same(f.invoke(isFloat ? "fdimf" : "fdim", [NaN, 2], isFloat), NaN);
  }
});

for (const isFloat of [false, true]) test(`strto${isFloat ? "f" : "d"} parses C-locale prefixes and writes a 64-bit endptr`, () => {
  const f = fixture();
  for (const [text, expected, end] of [[" \t-12.5suffix", -12.5, 7], ["+.125!", 0.125, 5],
    ["1.25e+2tail", 125, 7], ["1e+tail", 1, 1], ["  junk", 0, 0], [" -", 0, 0],
    ["-0", -0, 2], ["0x1.8p+2suffix", 6, 8], ["0x10tail", 16, 4], ["0xg", 0, 1],
    ["2π", 2, 1], ["\u00a012", 0, 0]]) {
    const parsed = f.parse(text, isFloat);
    same(parsed.number, expected, text); assert.equal(parsed.end, BigInt(end), text);
  }
  assert.ok(f.bridge.stats.parseCalls > 0);
});
for (const isFloat of [false, true]) test(`strto${isFloat ? "f" : "d"} handles infinities/NaNs and signed over/underflow`, () => {
  const f = fixture();
  for (const [text, expected, end] of [["-INFINITY!", -Infinity, 9], ["+Inf?", Infinity, 4],
    ["nan(payload_1)!", NaN, 14], ["NaN(-)!", NaN, 3], ["1e+999999", Infinity, 9],
    ["-1e-999999", -0, 10], ["-0x0p999999", -0, 11]]) {
    const parsed = f.parse(text, isFloat);
    same(parsed.number, expected, text); assert.equal(parsed.end, BigInt(end), text);
  }
});
test("float decimal conversion rounds directly to binary32, avoiding double-rounding at ties", () => {
  const f = fixture(); const above = "1.0000000596046447753906250000000000000001";
  const exactTie = "1.000000059604644775390625";
  same(f.parse(exactTie, true).number, 1);
  same(f.parse(above, true).number, 1 + 2 ** -23);
  assert.notEqual(f.parse(above, true).number, Math.fround(Number(above)));
  same(f.parse("0x1p-150", true).number, 0);
  same(f.parse("0x1.0000001p-150", true).number, 2 ** -149);
  same(f.parse("0x1.8p-149", true).number, 2 * 2 ** -149);
  same(f.parse("0x1.fffffep127", true).number, Math.fround(3.4028234663852886e38));
});
test("double conversion handles exact max/subnormal/tie values and long scaled mantissas", () => {
  const f = fixture();
  same(f.parse("0x1.fffffffffffffp1023").number, Number.MAX_VALUE);
  same(f.parse("0x1p-1074").number, Number.MIN_VALUE);
  same(f.parse("0x1p-1075").number, 0);
  same(f.parse("-0x1p-1075").number, -0);
  same(f.parse("0x1.0000000000001p-1075").number, Number.MIN_VALUE);
  same(f.parse("0x1" + "0".repeat(1000) + "p-4000").number, 1);
  same(f.parse("1" + "0".repeat(1000) + "e-1000").number, 1);
});
test("strtof/strtod use optional readCString injection and tolerate a null endptr", () => {
  let seen;
  const f = fixture({ readCString: address => { seen = address; return "-.5x"; } });
  const parsed = f.parse("unused", true); same(parsed.number, -0.5); assert.equal(parsed.end, 3n); assert.equal(seen, 0x3000);
  assert.equal(f.reads.length, 0);
  const before = f.writes.length; same(f.parse("unused", false, false).number, -0.5);
  assert.equal(f.writes.length, before);
});
test("parsing rejects unterminated or oversized strings and unsafe pointers without fake FP returns", () => {
  const f = fixture({ maxStringBytes: 4 }); f.text(0x3000, "12345");
  assert.throws(() => f.invoke("strtof", [], true, [0x3000, 0x4000]), /string exceeds limit/);
  assert.equal(f.writes.length, 0); assert.equal(f.regWrites.length, 0);
  assert.throws(() => f.invoke("strtod", [], false, [0, 0]), /math guest pointer/);
  assert.throws(() => f.invoke("strtod", [], false, [0x20000000000001n, 0]), /math guest pointer/);
  const injected = fixture({ maxStringBytes: 4, readCString: () => "12345" });
  assert.throws(() => injected.invoke("strtod", [], false, [0x3000, 0]), /string exceeds limit/);
});
test("injected strings obey UTF-8 byte limits, not just UTF-16 character counts", () => {
  const f = fixture({ maxStringBytes: 3, readCString: () => "éé" });
  assert.throws(() => f.invoke("strtod", [], false, [0x3000, 0]), /string exceeds limit/);
  assert.equal(f.regWrites.length, 0); assert.equal(f.writes.length, 0);
});
test("deterministic decimal samples agree with correctly rounded JS double conversion", () => {
  const f = fixture(); let state = 0x9e3779b9;
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
  for (let i = 0; i < 400; i++) {
    const sign = random() & 1 ? "-" : "";
    const integral = 1 + random() % 1000000000;
    const fraction = String(random()).padStart(10, "0");
    const exponent = random() % 700 - 350;
    const text = `${sign}${integral}.${fraction}e${exponent}`;
    same(f.parse(text, false, false).number, Number(text), text);
  }
});
