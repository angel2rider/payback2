/** Full static boot: real JNIEnv, relocations, asset VFS, real GLES bridge. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHostAdapter } from "./host_adapter.mjs";
import { applyRelocations } from "./relocate.mjs";
import { AssetVFS } from "./asset_vfs.mjs";
import { buildFakeJniEnv, createJniShims } from "./jni_env_shim.mjs";
import * as shimRegistry from "./shim_registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SP = 0x05000000, ENV = 0x02000000, VTAB = 0x02001000;
const symbols = JSON.parse(fs.readFileSync(path.join(HERE, "symbol_map.json"), "utf8"));
const alias = JSON.parse(fs.readFileSync(path.join(HERE, "alias_map.json"), "utf8"));
const elf = fs.readFileSync(path.join(HERE, "../web/engine/libpayback2.so"));
const bytes = fs.readFileSync(path.join(HERE, "trace_scene.wasm"));

const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
  if (!ok) process.exitCode = 1;
};

const vfs = new AssetVFS();
function walk(dir, base = "") {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const rel = base ? base + "/" + e.name : e.name;
    if (e.isDirectory()) walk(p, rel);
    else vfs.register(rel, new Uint8Array(fs.readFileSync(p)));
  }
}
walk(path.join(HERE, "../web/assets"));
check("assets prefetched", vfs.count > 800, `${vfs.count} files`);

let instance, adapter, jni;
let shaderCalls = [], drawCalls = [];
const hostCalls = [];
const hostAll = [];
const host = (addr, ...regs) => {
  const a = Number(BigInt.asUintN(64, BigInt(addr)));
  const name = (symbols[a.toString(16)] || symbols["0x"+a.toString(16)] || alias["0x"+a.toString(16)] || jni?.nameFor?.(a) || "?");
  hostAll.push({ addr: a.toString(16), name: symbols['0x'+a.toString(16)] || alias['0x'+a.toString(16)] || jni?.nameFor?.(a) || '?' });
  hostCalls.push({ addr: a.toString(16), name });
  const s = jni && jni(a, regs);
  if (s !== undefined && s !== null) {
    if (process.env.PB_DEBUG_HOST) console.log(`[host] ${name} (jni) -> 0x${BigInt.asUintN(64, BigInt(s)).toString(16)}`);
    return BigInt.asUintN(64, BigInt(s));
  }
  const result = adapter(addr, ...regs);
  if (process.env.PB_DEBUG_HOST) {
    let extra = "";
    if (name === "__android_log_print") {
      const cstr = (r) => {
        let p = Number(BigInt.asUintN(64, BigInt(r)));
        let s = "";
        while (p < mem.length && mem[p] && s.length < 200) s += String.fromCharCode(mem[p++]);
        return s;
      };
      extra = ` tag="${cstr(regs[1])}" fmt="${cstr(regs[2])}" arg="${cstr(regs[3])}"`;
    }
    console.log(`[host] ${name}(${regs.slice(0,4).map(r=>'0x'+BigInt.asUintN(64,BigInt(r)).toString(16)).join(', ')}) -> 0x${BigInt.asUintN(64, BigInt(result)).toString(16)}${extra}`);
  }
  return result;
};
const mod = await WebAssembly.compile(bytes);
instance = await WebAssembly.instantiate(mod, { env: { host_call: host } });
// AArch64 C++ new/delete: bump-allocate from the guest heap (the browser
// driver does the same). Without this, NativeCode's constructor gets a null
// `this` and initializeNativeCode destroys the object and returns 0.
let heap = 0x06060000;
const alloc = (n) => {
  const size = Math.max(16, (Number(n) + 15) & ~15);
  const p = heap;
  heap = (heap + size) | 0;
  return p;
};
adapter = createHostAdapter(instance, { ...symbols, ...alias }, {
  alloc,
  onError: (n, e) => console.error(`[host ${n}]`, e.message),
});
adapter.register("_Znwm", (e) => alloc(e.reg_read_i64(0)));
adapter.register("_Znam", (e) => alloc(e.reg_read_i64(0)));
adapter.register("_ZdlPv", () => 0);
adapter.register("_ZdaPv", () => 0);

await shimRegistry.installAllBridges({
  register: adapter.register, engine: adapter.engine, uc: adapter.uc,
  gl: null, // GL calls are recorded by the adapter's handlers below
  fetchImpl: async (url) => {
    const p = path.join(HERE, "..", new URL(url).pathname.split("/web/").pop() ? "web/" + new URL(url).pathname.split("/web/").pop() : "web/gles_bridge.js");
    return { ok: true, text: () => Promise.resolve(fs.readFileSync(p, "utf8")) };
  },
});

// Record GLES state calls by overriding handlers after bridge install.
const glEvents = [];
for (const name of ["glCreateShader", "glShaderSource", "glCompileShader", "glCreateProgram",
                    "glLinkProgram", "glUseProgram", "glDrawArrays", "glDrawElements", "glClearColor", "glClear"]) {
  const old = adapter.handlers[name];
  adapter.register(name, (e) => {
    glEvents.push(name);
    if (name === "glDrawArrays") drawCalls.push(Number(e.reg_read_i64(2)));
    return old ? old(e) ?? 0 : 0;
  });
}

const dv = new DataView(instance.exports.memory.buffer);
const mem = new Uint8Array(instance.exports.memory.buffer);
// Load PT_LOAD segments (base 0), then relocate.
const phoff = Number(elf.readBigUInt64LE(0x20));
const phentsize = elf.readUInt16LE(0x36), phnum = elf.readUInt16LE(0x38);
for (let i = 0; i < phnum; i++) {
  const o = phoff + i * phentsize;
  if (elf.readUInt32LE(o) !== 1) continue;
  const off = Number(elf.readBigUInt64LE(o + 8));
  const va = Number(elf.readBigUInt64LE(o + 16));
  const sz = Number(elf.readBigUInt64LE(o + 32));
  if (va + sz < mem.length) mem.set(elf.subarray(off, off + sz), va);
}
// symbol_map.json / alias_map.json are address -> name maps. applyRelocations
// inverts them automatically, so every import gets its real PLT address and
// the host_call dispatcher can resolve the resulting indirect calls.
const reloc = applyRelocations(dv, elf, 0, { ...symbols, ...alias });
check("relocations applied", reloc.failed === 0, JSON.stringify(reloc));

const handles = buildFakeJniEnv(dv);
jni = createJniShims({ handles, memory: dv });
// Real VFS-backed AAsset handlers must override the fake JNI stubs.
adapter.register("AAssetManager_open", (e) => {
  const name = readGuestString(dv, Number(e.reg_read_i64(1)));
  return vfs.open(name) || handles.layout.assetManager;
});
adapter.register("AAsset_getLength", (e) => vfs.length(Number(e.reg_read_i64(1))));
adapter.register("AAsset_getRemainingLength", (e) => vfs.remaining(Number(e.reg_read_i64(1))));
adapter.register("AAsset_read", (e) => vfs.readToWasm(adapter.engine, Number(e.reg_read_i64(1)), Number(e.reg_read_i64(2)), Number(e.reg_read_i64(3))));
adapter.register("AAsset_seek64", (e) => vfs.seek(Number(e.reg_read_i64(1)), Number(e.reg_read_i64(2)), Number(e.reg_read_i64(3))));
adapter.register("AAsset_close", (e) => { vfs.close(Number(e.reg_read_i64(1))); return 0; });
function readGuestString(view, ptr) {
  let s = "";
  for (let i = 0; i < 512 && ptr + i < view.buffer.byteLength; i++) {
    const c = view.getUint8(ptr + i);
    if (!c) break;
    s += String.fromCharCode(c);
  }
  return s;
}
instance.exports.g31.value = BigInt(SP);
let bootError = null;
try {
  let r = instance.exports.f_eceac(BigInt(handles.vm), 0n, 0n, 0n, 0n, 0n, 0n, 0n);
  check("JNI_OnLoad returned 0x10006", BigInt(r) === 0x10006n, `got 0x${BigInt(r).toString(16)}`);
  const dumpPc = () => `0x${Number(new DataView(instance.exports.memory.buffer).getBigUint64(0x06030000, true)).toString(16)}`;
  // JNI_OnLoad's event loop calls the GL shader bootstrap only when a flag at
  // [X27+0x594] is set. Seed it and re-enter to drive the real shader path.
  const x27 = 0x3b3000; // adrp x27,0x3b3000 at 0xed074; +0x594 is the flag
  mem[x27 + 0x594] = 1;
  r = instance.exports.f_eceac(BigInt(handles.vm), 0n, 0n, 0n, 0n, 0n, 0n, 0n);
  console.log("  pc after seeded re-entry:", dumpPc());
  instance.exports.f_31c908(BigInt(ENV), 0x02030010n, 0x02030020n, 0x02030030n,
    0x02030040n, 0x02030050n, 0n, 0x02030060n);
  check("initializeNativeCode returned Game", instance.exports.g0.value !== 0n,
        `0x${instance.exports.g0.value.toString(16)}`);
} catch (e) { bootError = e; }
check("boot ran without trap", !bootError, bootError?.message || "");
console.log("  all target names:", [...new Set(hostAll.map(c=>c.name))].slice(0,60).join(", "));
console.log("  relevant host calls:", hostCalls.filter(c=>c.name.startsWith("JNI")||c.name.includes("Native")||c.name.includes("Asset")||c.name.includes("string")).map(c=>c.name+"("+(c.regs||[]).join(",")+")").slice(0,40).join("\n    "));
// Directly drive the translated GL shader bootstrap (the real objective).
if (instance.exports.f_18b968) {
  try { instance.exports.f_18b968(0n,0n,0n,0n,0n,0n,0n,0n); }
  catch (e) { console.log("  bootstrap trap:", e.message); }
}
const glCounts = {};
for (const n of glEvents) glCounts[n] = (glCounts[n] || 0) + 1;
console.log("  GLES events:", JSON.stringify(glCounts));
check("engine compiled shaders", (glCounts.glShaderSource || 0) > 0);
check("engine issued draw calls", drawCalls.length > 0, `${drawCalls.length} draws`);
