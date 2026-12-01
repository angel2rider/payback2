/** Adapter translating `host_call` targets into real host shim implementations.
 *
 * The emitted WASM calls `env.host_call(addr, X0..X7) -> i64`. This adapter
 * resolves `addr` to a shim name (from the ELF PLT/GOT map, see
 * make_symbol_map.py) and invokes the handler with an engine-like object backed
 * by the WASM module's globals and linear memory. That lets translated engine
 * code reuse the existing JS shim layer instead of a dummy return value.
 *
 * Built-in libc handlers are always present. Real web bridge handlers are
 * registered by name through `installBridges`/`installAllBridges` from
 * shim_registry.mjs; they call `adapter.register(name, fn)`.
 */
import { createUnicornConstants } from "./engine_constants.mjs";
import aliasMap from "./alias_map.json" with { type: "json" };

/** PLT stubs whose GOT slots are PairIP "oracle holes" (no dynamic relocation).
 * The worker recovered their import names; symbol_map.json cannot contain them.
 */
export { aliasMap as ALIAS_MAP };

/** Create a Unicorn-like engine over a translated WASM instance.
 *
 * g0..g31 hold X0..X30/SP. Scene modules expose the low lanes of the shared
 * FP/SIMD register bank through get_fp_bits and set_fp_bits. Older translated
 * modules expose s0..s31 as f32 globals.
 */
export function createEngine(instance, options = {}) {
  const { exports } = instance;
  const { memory, get_fp_bits: getFpBits, set_fp_bits: setFpBits } = exports;
  if (!memory) throw new TypeError("instance must export linear memory");
  const sceneFp = typeof getFpBits === "function" && typeof setFpBits === "function";
  let mem = new Uint8Array(memory.buffer);
  const bits = new DataView(new ArrayBuffer(8));
  const shadow = new Map();
  const maxBytes = options.maxMemoryBytes ?? 0x40000000; // 1 GiB safety cap

  function refresh() {
    if (mem.buffer !== memory.buffer) mem = new Uint8Array(memory.buffer);
  }
  function ensure(end) {
    refresh();
    if (!Number.isSafeInteger(end) || end < 0) return false;
    if (end <= mem.length) return true;
    if (sceneFp || end > maxBytes || typeof memory.grow !== "function") return false;
    const pages = Math.ceil((end - mem.length) / 65536);
    try {
      if (memory.grow(pages) < 0) return false;
    } catch (err) {
      if (err instanceof RangeError) return false;
      throw err;
    }
    refresh();
    return true;
  }

  const engine = {
    memory,
    mem_read(addr, size) {
      addr = Number(addr); size = Number(size);
      if (!Number.isSafeInteger(addr) || !Number.isSafeInteger(size) || addr < 0 || size < 0) {
        return new Uint8Array(0);
      }
      if (!ensure(addr + size)) return new Uint8Array(0);
      return mem.subarray(addr, addr + size);
    },
    mem_write(addr, bytes) {
      addr = Number(addr);
      const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (!Number.isSafeInteger(addr) || addr < 0 || !ensure(addr + data.length)) return false;
      mem.set(data, addr);
      return true;
    },
    reg_read_i64(reg) {
      reg = Number(reg);
      if (reg >= 0 && reg <= 31) return exports["g" + reg]?.value ?? 0n;
      if (sceneFp && reg >= 64 && reg <= 127) {
        const lane = getFpBits((reg - 64) % 32);
        return reg < 96 ? BigInt.asUintN(32, lane) : lane;
      }
      if (reg >= 64 && reg <= 95) {
        const g = exports["s" + (reg - 64)];
        if (!g) return shadow.get(reg) ?? 0n;
        bits.setFloat32(0, g.value, true);
        return BigInt(bits.getUint32(0, true));
      }
      return shadow.get(reg) ?? 0n;
    },
    reg_write_i64(reg, value) {
      reg = Number(reg);
      const v = BigInt.asIntN(64, BigInt(value));
      if (reg >= 0 && reg <= 31) {
        const g = exports["g" + reg];
        if (g) g.value = v;
        else shadow.set(reg, v);
      } else if (sceneFp && reg >= 64 && reg <= 127) {
        setFpBits((reg - 64) % 32, v, reg < 96 ? 32 : 64);
      } else if (reg >= 64 && reg <= 95) {
        const g = exports["s" + (reg - 64)];
        if (g) {
          bits.setUint32(0, Number(BigInt.asUintN(32, v)), true);
          g.value = bits.getFloat32(0, true);
        } else shadow.set(reg, v);
      } else shadow.set(reg, v);
    },
    reg_read_i32(reg) {
      return Number(BigInt.asIntN(32, engine.reg_read_i64(reg)));
    },
    reg_write_i32(reg, value) {
      engine.reg_write_i64(reg, BigInt.asUintN(32, BigInt(value)));
    },
  };
  return engine;
}

const f32Bits = new DataView(new ArrayBuffer(4));

/** Bounded NUL-terminated guest byte string, mirroring the worker's readCString. */
function readCStringBytes(e, addr, maxBytes) {
  const bytes = [];
  let cur = Number(addr);
  if (!Number.isSafeInteger(cur) || cur < 0) return bytes;
  for (let i = 0; i < maxBytes; i++) {
    const byte = e.mem_read(cur++, 1)[0];
    if (byte === undefined || byte === 0) break;
    bytes.push(byte);
  }
  return bytes;
}

function readF32(e, reg) {
  const raw = Number(BigInt.asUintN(32, BigInt(e.reg_read_i64(reg))));
  f32Bits.setUint32(0, raw, true);
  return f32Bits.getFloat32(0, true);
}

function writeF32(e, reg, value) {
  f32Bits.setFloat32(0, Math.fround(value), true);
  e.reg_write_i64(reg, BigInt(f32Bits.getUint32(0, true)));
}

export function createHostAdapter(instance, symbolMap = {}, options = {}) {
  const engine = options.engine || createEngine(instance, options);
  const maxStringBytes = options.maxStringBytes ?? 0x4000;
  const S0 = options.uc?.ARM64_REG_S0 ?? 64;
  const handlers = {
    memset(e) {
      const dst = Number(e.reg_read_i64(0));
      const val = Number(BigInt.asUintN(8, e.reg_read_i64(1))) & 0xff;
      const n = Number(e.reg_read_i64(2));
      if (n < 0 || n > 0x08000000 || dst < 0 || !engine.mem_read(dst, n).length) return 0;
      engine.mem_write(dst, new Uint8Array(n).fill(val));
      return dst;
    },
    memcpy(e) {
      const dst = Number(e.reg_read_i64(0));
      const src = Number(e.reg_read_i64(1));
      const n = Number(e.reg_read_i64(2));
      if (n < 0 || n > 0x08000000) return 0;
      const bytes = engine.mem_read(src, n);
      if (bytes.length !== n || dst < 0 || !engine.mem_read(dst, n).length) return 0;
      engine.mem_write(dst, bytes);
      return dst;
    },
    malloc(e) {
      const n = Number(e.reg_read_i64(0));
      if (!Number.isSafeInteger(n) || n < 0 || n > 0x10000000) return 0;
      return options.alloc?.(n) ?? 0;
    },
    free() { return 0; },
    strlen(e) {
      const ptr = Number(e.reg_read_i64(0));
      return readCStringBytes(e, ptr, maxStringBytes).length;
    },
    strcpy(e) {
      const dst = Number(e.reg_read_i64(0));
      const src = Number(e.reg_read_i64(1));
      if (!Number.isSafeInteger(dst) || dst < 0) return 0;
      const bytes = readCStringBytes(e, src, maxStringBytes);
      bytes.push(0);
      e.mem_write(dst, new Uint8Array(bytes));
      return dst;
    },
    sinf(e) {
      // AAPCS64: S0 (adapter register id 64) is both the argument and return.
      writeF32(e, S0, Math.sin(readF32(e, S0)));
      return 0;
    },
    android_app_set_key_event_filter(e) {
      if (options.filterState) options.filterState.keyFilter = Number(e.reg_read_i64(0));
      return 0; // void setter; no filter state is needed by the static translator
    },
    android_app_set_motion_event_filter(e) {
      if (options.filterState) options.filterState.motionFilter = Number(e.reg_read_i64(0));
      return 0;
    },
    ...(options.extra || {}),
  };

  const registry = options.registry instanceof Map
    ? options.registry
    : new Map(Object.entries(options.registry || {}));
  for (const [name, fn] of registry) if (typeof fn === "function") handlers[name] = fn;

  function register(name, fn) {
    if (typeof name !== "string" || typeof fn !== "function") return false;
    handlers[name] = fn;
    registry.set(name, fn);
    return true;
  }

  function lookup(addr) {
    const key = BigInt(addr);
    const hex = key.toString(16);
    return symbolMap["0x" + hex] ||
           symbolMap[hex] ||
           symbolMap[key.toString()] ||
           symbolMap[String(addr)] ||
           aliasMap["0x" + hex] ||
           aliasMap[hex] ||
           aliasMap[key.toString()] ||
           aliasMap[String(addr)] ||
           null;
  }

  function setX0(v) {
    const n = typeof v === "number" ? Math.trunc(v) : v;
    engine.reg_write_i64(0, n);
  }

  function host_call(addr, ...regs) {
    for (let i = 0; i < 8; i++) engine.reg_write_i64(i, regs[i] ?? 0n);
    const name = lookup(addr);
    const handler = name && handlers[name];
    let result = 0;
    if (handler) {
      try { result = handler(engine) ?? 0; }
      catch (err) {
        if (options.onError) options.onError(name, err);
        else console.error(`[host_call ${name}]`, err.message);
      }
    } else if (options.unknown) {
      result = options.unknown(addr, engine, name) ?? 0;
    }
    setX0(result);
    return engine.reg_read_i64(0);
  }

  // Public hooks used by shim_registry.mjs and validation scripts.
  host_call.engine = engine;
  host_call.uc = options.uc || createUnicornConstants();
  host_call.register = register;
  host_call.handlers = handlers;
  host_call.registry = registry;
  host_call.lookup = lookup;
  host_call.symbolMap = symbolMap;
  host_call.aliasMap = aliasMap;
  return host_call;
}
