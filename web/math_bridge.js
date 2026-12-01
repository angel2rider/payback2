/**
 * AAPCS64 libm bridge for the classic AArch64 worker.
 *
 * importScripts("math_bridge.js");
 * self.installMathBridge({ replaceShim, engine, uc, readCString });
 *
 * Install after the default shims and before guest execution. replaceShim must
 * preserve an existing trampoline/GOT address, or register a new trampoline.
 * float arguments/returns use S0/S1; double arguments/returns use D0/D1. Every
 * handler returns undefined: the parent must NOT overwrite X0 for FP returns.
 * sincos[f] has its angle in D0/S0 and output pointers in X0/X1, independently.
 * No handler changes PC/LR or the guest image.
 *
 * Optional readCString(pointer) supplies a UTF-8 C string; otherwise a bounded
 * guest-memory reader is used. maxStringBytes defaults to 16 KiB. strtof/strtod
 * implement C-locale ASCII syntax, hex/decimal numbers, infinities/NaNs, and
 * 64-bit endptr writes. Finite decimal/hex input is rounded directly to binary32
 * or binary64 (ties-to-even), without decimal -> double -> float double-rounding.
 *
 * Limits: JS Math libm is not bit-identical to Bionic for every last-ULP case;
 * errno, FP exception flags, non-default rounding modes, and NaN payloads are
 * not emulated. Long double is AArch64 IEEE binary128, NOT JS double. No *l,
 * strtold, or wcstold shim is installed; unsupportedSymbols reports these so
 * the parent can reject/diagnose them instead of relying on generic no-op shims.
 * wchar conversions (wcstof/wcstod) are also not implemented here.
 */
(function (root) {
  "use strict";

  function cPow(base, exponent) {
    // ECMAScript deliberately differs from C/IEEE pow for these cases.
    if (exponent === 0 || base === 1 || (base === -1 && Math.abs(exponent) === Infinity)) return 1;
    return Math.pow(base, exponent);
  }
  function cRound(value) {
    if (!Number.isFinite(value) || value === 0) return value;
    const magnitude = Math.abs(value), integral = Math.floor(magnitude);
    // Adding 0.5 first incorrectly rounds some below-half values and large ints.
    return Math.sign(value) * (integral + (magnitude - integral >= 0.5 ? 1 : 0));
  }
  function cMin(a, b) { return Number.isNaN(a) ? b : Number.isNaN(b) ? a : Math.min(a, b); }
  function cMax(a, b) { return Number.isNaN(a) ? b : Number.isNaN(b) ? a : Math.max(a, b); }

  const unary = {
    acos: Math.acos, asin: Math.asin, atan: Math.atan, cbrt: Math.cbrt,
    cos: Math.cos, exp: Math.exp, exp2: x => Math.pow(2, x), expm1: Math.expm1,
    log: Math.log, log10: Math.log10, log2: Math.log2, log1p: Math.log1p,
    sin: Math.sin, tan: Math.tan, sqrt: Math.sqrt, fabs: Math.abs,
    ceil: Math.ceil, floor: Math.floor, trunc: Math.trunc, round: cRound,
  };
  const binary = {
    atan2: Math.atan2, pow: cPow, fmod: (a, b) => a % b,
    fmin: cMin, fmax: cMax,
    fdim: (a, b) => Number.isNaN(a) || Number.isNaN(b) ? NaN : a > b ? a - b : 0,
    hypot: Math.hypot,
  };

  function bitLength(value) { return value.toString(2).length; }
  function roundRational(numerator, denominator, isFloat) {
    if (numerator === 0n) return 0;
    const precision = isFloat ? 24 : 53;
    const minExponent = isFloat ? -126 : -1022;
    const maxExponent = isFloat ? 127 : 1023;
    let exponent = bitLength(numerator) - bitLength(denominator);
    const below = exponent >= 0
      ? numerator < (denominator << BigInt(exponent))
      : (numerator << BigInt(-exponent)) < denominator;
    if (below) exponent--;
    if (exponent > maxExponent) return Infinity;
    const quantum = Math.max(exponent, minExponent) - (precision - 1);
    if (exponent < quantum - 1) return 0;
    if (quantum >= 0) denominator <<= BigInt(quantum);
    else numerator <<= BigInt(-quantum);
    let significand = numerator / denominator;
    const twiceRemainder = (numerator % denominator) * 2n;
    if (twiceRemainder > denominator ||
        (twiceRemainder === denominator && (significand & 1n) !== 0n)) significand++;
    // The rounded significand fits exactly in Number, including a carry bit.
    // quantum is never below the minimum subnormal exponent (-149/-1074).
    return Number(significand) * Math.pow(2, quantum);
  }
  function boundedExponent(text) {
    if (!text) return 0;
    // String limits bound the mantissa to ~64K bits. Larger exponents already
    // guarantee overflow/underflow; do not allocate gigantic BigInts for them.
    const value = Number(text);
    return Math.max(-1000000, Math.min(1000000, value));
  }
  function decimalValue(mantissa, exponentText, isFloat) {
    const dot = mantissa.indexOf(".");
    const fractionDigits = dot < 0 ? 0 : mantissa.length - dot - 1;
    const digits = mantissa.replace(".", "").replace(/^0+/, "");
    if (!digits) return 0;
    const exponent = boundedExponent(exponentText) - fractionDigits;
    const order = digits.length - 1 + exponent;
    if (order > (isFloat ? 39 : 309)) return Infinity;
    if (order < (isFloat ? -47 : -326)) return 0;
    const value = BigInt(digits);
    return exponent >= 0
      ? roundRational(value * (10n ** BigInt(exponent)), 1n, isFloat)
      : roundRational(value, 10n ** BigInt(-exponent), isFloat);
  }
  function hexadecimalValue(mantissa, exponentText, isFloat) {
    const dot = mantissa.indexOf(".");
    const fractionDigits = dot < 0 ? 0 : mantissa.length - dot - 1;
    const digits = mantissa.replace(".", "");
    const value = BigInt("0x" + digits);
    if (value === 0n) return 0;
    const exponent = boundedExponent(exponentText) - fractionDigits * 4;
    const order = bitLength(value) - 1 + exponent;
    if (order > (isFloat ? 127 : 1023)) return Infinity;
    if (order < (isFloat ? -150 : -1075)) return 0;
    return exponent >= 0
      ? roundRational(value << BigInt(exponent), 1n, isFloat)
      : roundRational(value, 1n << BigInt(-exponent), isFloat);
  }
  function parseCNumber(text, isFloat) {
    const spaces = /^[\t\n\v\f\r ]*/.exec(text)[0].length;
    const subject = text.slice(spaces);
    const keyword = /^([+-]?)(infinity|inf|nan(?:\([a-z0-9_]*\))?)/i.exec(subject);
    if (keyword) {
      const value = /^nan/i.test(keyword[2]) ? NaN : Infinity;
      return { value: keyword[1] === "-" ? -value : value, end: spaces + keyword[0].length };
    }
    const hex = /^[+-]?0x((?:[0-9a-f]+(?:\.[0-9a-f]*)?|\.[0-9a-f]+))(?:p([+-]?\d+))?/i.exec(subject);
    const decimal = hex ? null : /^[+-]?((?:\d+(?:\.\d*)?|\.\d+))(?:e([+-]?\d+))?/i.exec(subject);
    const match = hex || decimal;
    if (!match) return { value: 0, end: 0 }; // C returns zero and the ORIGINAL input in endptr.
    const value = hex ? hexadecimalValue(match[1], match[2], isFloat) : decimalValue(match[1], match[2], isFloat);
    return { value: match[0][0] === "-" ? -value : value, end: spaces + match[0].length };
  }

  root.installMathBridge = function installMathBridge(options) {
    const o = options || {}, { engine, uc, replaceShim } = o;
    if (!engine || !uc || typeof replaceShim !== "function" ||
        typeof engine.reg_read_i64 !== "function" || typeof engine.reg_write_i64 !== "function") {
      throw new TypeError("installMathBridge requires replaceShim, engine, and uc register APIs");
    }
    const maxString = o.maxStringBytes === undefined ? 16384 : o.maxStringBytes;
    if (!Number.isSafeInteger(maxString) || maxString <= 0) throw new RangeError("Invalid math string limit");
    for (const name of ["ARM64_REG_S0", "ARM64_REG_S1", "ARM64_REG_D0", "ARM64_REG_D1"]) {
      if (uc[name] === undefined) throw new TypeError(`Unicorn lacks ${name}`);
    }
    const scratch = new DataView(new ArrayBuffer(8));
    const bytes32 = new Uint8Array(scratch.buffer, 0, 4);
    const bytes64 = new Uint8Array(scratch.buffer);
    const installedShims = [];
    const stats = { calls: 0, floatReturns: 0, doubleReturns: 0, sincosCalls: 0, parseCalls: 0 };
    function readFP(e, index, isFloat) {
      if (isFloat) {
        const reg = uc[`ARM64_REG_S${index}`];
        const raw = typeof e.reg_read_i32 === "function"
          ? e.reg_read_i32(reg) : Number(BigInt.asUintN(32, BigInt(e.reg_read_i64(reg))));
        scratch.setUint32(0, raw >>> 0, true);
        return scratch.getFloat32(0, true);
      }
      const raw = BigInt.asUintN(64, BigInt(e.reg_read_i64(uc[`ARM64_REG_D${index}`])));
      scratch.setBigUint64(0, raw, true);
      return scratch.getFloat64(0, true);
    }
    function writeFP(e, value, isFloat) {
      if (isFloat) {
        scratch.setFloat32(0, value, true);
        if (typeof e.reg_write_i32 === "function") e.reg_write_i32(uc.ARM64_REG_S0, scratch.getInt32(0, true));
        else e.reg_write_i64(uc.ARM64_REG_S0, BigInt(scratch.getUint32(0, true)));
        stats.floatReturns++;
      } else {
        scratch.setFloat64(0, value, true);
        e.reg_write_i64(uc.ARM64_REG_D0, scratch.getBigInt64(0, true));
        stats.doubleReturns++;
      }
    }
    function safeAddress(value, size = 0) {
      const address = Number(value);
      if (!Number.isSafeInteger(address) || address <= 0 || !Number.isSafeInteger(address + size)) {
        throw new RangeError("Invalid or imprecise math guest pointer");
      }
      return address;
    }
    function pointer(e, index, size = 0, optional = false) {
      const raw = BigInt.asUintN(64, BigInt(e.reg_read_i64(uc[`ARM64_REG_X${index}`])));
      return optional && raw === 0n ? 0 : safeAddress(raw, size);
    }
    function writeValue(address, value, isFloat) {
      if (isFloat) { scratch.setFloat32(0, value, true); engine.mem_write(address, bytes32); }
      else { scratch.setFloat64(0, value, true); engine.mem_write(address, bytes64); }
    }
    function readString(address) {
      if (typeof o.readCString === "function") {
        const text = o.readCString(address);
        if (typeof text !== "string" || text.length > maxString ||
            new TextEncoder().encode(text).byteLength > maxString) throw new RangeError("Math C string exceeds limit");
        return text;
      }
      const bytes = [];
      for (let i = 0; i < maxString; i++) {
        const byte = engine.mem_read(address + i, 1)[0];
        if (byte === 0) return new TextDecoder().decode(new Uint8Array(bytes));
        bytes.push(byte);
      }
      throw new RangeError("Unterminated math C string exceeds limit");
    }
    function add(name, operation) {
      replaceShim(name, function (e) {
        stats.calls++;
        operation(e || engine);
        // AAPCS64 FP/void return: intentionally undefined, never an X0 value.
      });
      installedShims.push(name);
    }
    for (const [name, operation] of Object.entries(unary)) for (const isFloat of [false, true]) {
      add(name + (isFloat ? "f" : ""), e => writeFP(e, operation(readFP(e, 0, isFloat)), isFloat));
    }
    for (const [name, operation] of Object.entries(binary)) for (const isFloat of [false, true]) {
      add(name + (isFloat ? "f" : ""), e => {
        const a = readFP(e, 0, isFloat), b = readFP(e, 1, isFloat);
        writeFP(e, operation(a, b), isFloat);
      });
    }
    for (const isFloat of [false, true]) add(isFloat ? "sincosf" : "sincos", e => {
      const size = isFloat ? 4 : 8;
      const sinOut = pointer(e, 0, size), cosOut = pointer(e, 1, size);
      const angle = readFP(e, 0, isFloat);
      writeValue(sinOut, Math.sin(angle), isFloat);
      writeValue(cosOut, Math.cos(angle), isFloat);
      stats.sincosCalls++;
    });
    for (const isFloat of [false, true]) add(isFloat ? "strtof" : "strtod", e => {
      const input = pointer(e, 0), endOut = pointer(e, 1, 8, true);
      const parsed = parseCNumber(readString(input), isFloat);
      if (endOut) {
        safeAddress(input + parsed.end);
        scratch.setBigUint64(0, BigInt(input + parsed.end), true);
        engine.mem_write(endOut, bytes64);
      }
      writeFP(e, parsed.value, isFloat);
      stats.parseCalls++;
    });

    const unsupportedSymbols = [...Object.keys(unary), ...Object.keys(binary), "sincos"].map(name => name + "l");
    unsupportedSymbols.push("strtold", "wcstold");
    return { installedShims: Object.freeze(installedShims), unsupportedSymbols: Object.freeze(unsupportedSymbols),
      unimplementedConversions: Object.freeze(["wcstof", "wcstod"]), stats };
  };
})(typeof self !== "undefined" ? self : globalThis);
