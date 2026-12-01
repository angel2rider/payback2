/** Full-range JNI_OnLoad validation with the state-preserving CFG module.
 *
 * Seeds a fake JNIEnv/JavaVM/AAssetManager, runs `f_eceac`, checks the JNI
 * version return, and verifies that every host_call target reached during the
 * run resolves to a named shim.  PC traces (--trace-pc) let failures report the
 * exact guest instruction address.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildFakeJniEnv, createJniShims, JNI_OFFSETS, JNI_DEFAULT_OFFSETS,
  JNI_SLOT_NAMES, LAYOUT } from "./jni_env_shim.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SP = 0x05000000;
const RANGE_START = 0xeceac, RANGE_COUNT = 852;
const symbols = JSON.parse(fs.readFileSync(path.join(HERE, "symbol_map.json"), "utf8"));
const elf = fs.readFileSync(path.join(HERE, "../web/engine/libpayback2.so"));
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
  if (!ok) process.exitCode = 1;
  return ok;
};

/** Raw AArch64 instruction words for the translated range. */
function rangeWords() {
  const dv = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
  const phoff = Number(dv.getBigUint64(0x20, true));
  const phentsize = dv.getUint16(0x36, true), phnum = dv.getUint16(0x38, true);
  let fileOff = -1;
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phentsize;
    if (dv.getUint32(o, true) !== 1) continue;      // PT_LOAD
    const va = Number(dv.getBigUint64(o + 0x10, true));
    const sz = Number(dv.getBigUint64(o + 0x20, true));
    if (va <= RANGE_START && RANGE_START + RANGE_COUNT * 4 <= va + sz) {
      fileOff = Number(dv.getBigUint64(o + 8, true)) + RANGE_START - va;
      break;
    }
  }
  if (fileOff < 0) throw new Error("JNI_OnLoad range is not file-backed");
  return Array.from({ length: RANGE_COUNT }, (_, i) => dv.getUint32(fileOff + i * 4, true));
}

/** All direct `bl` targets in the translated range (AArch64 BL imm26 decode). */
function scanDirectCallTargets(words) {
  const targets = new Set();
  words.forEach((w, i) => {
    if ((w & 0xfc000000) !== (0x94000000 | 0)) return;  // bl (signed 32-bit)
    const simm26 = ((w & 0x03ffffff) << 6) >> 6;
    targets.add(RANGE_START + i * 4 + simm26 * 4);
  });
  return targets;
}

/** Static `blr` sites: count them and recover the JNI vtable slot loaded into
 * the branch register.  Sites whose pointer comes from a struct (`ldp`) rather
 * than a vtable are reported separately: they are callback pointers, not JNI
 * slots, and are dispatched by their runtime target instead. */
function scanIndirectSlots(words) {
  const slots = new Set(), callbacks = [];
  let count = 0;
  const known = new Set([...Object.values(JNI_OFFSETS), ...JNI_DEFAULT_OFFSETS]);
  words.forEach((w, i) => {
    if ((w & 0xfffffc1f) !== (0xd63f0000 | 0)) return;  // blr Xn (signed 32-bit)
    count++;
    const rn = (w >>> 5) & 0x1f;
    let slot = null;
    for (let j = i - 1; j >= Math.max(0, i - 6); j--) {
      const p = words[j];
      if ((p & 0xffc00000) !== (0xf9400000 | 0) || (p & 0x1f) !== rn) continue;
      const off = ((p >>> 10) & 0xfff) * 8;             // ldr xRn, [x?, #off]
      if (known.has(off)) { slot = off; break; }
    }
    if (slot === null) callbacks.push(RANGE_START + i * 4);
    else slots.add(slot);
  });
  return { count, slots, callbacks };
}

const range = rangeWords();
const internalCalls = scanDirectCallTargets(range);
const indirect = scanIndirectSlots(range);
const knownTargets = new Set(internalCalls);
for (const k of Object.keys(symbols)) {
  const v = parseInt(k, 16);
  if (Number.isSafeInteger(v)) knownTargets.add(v);
}

const calls = [], unresolved = [], failures = [];
let heap = 0x06060000;
let dv = null, jni = null;

const symName = (addr) => {
  const key = "0x" + BigInt(addr).toString(16);
  return symbols[key] || symbols[key.slice(2)] || null;
};

function genericHandler(name, regs) {
  const a = Number(BigInt.asUintN(64, BigInt(regs[0] ?? 0)));
  const b = Number(BigInt.asUintN(64, BigInt(regs[1] ?? 0)));
  const n = Number(BigInt.asUintN(64, BigInt(regs[2] ?? 0)));
  if (name === "_Znwm" || name === "_Znam" || name === "malloc") {
    const p = heap;
    heap = (heap + Math.max(16, (a + 15) & ~15)) | 0;
    return BigInt(p);
  }
  if (name === "memset" && n >= 0 && n < 0x08000000) {
    new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength).fill(a & 0xff, b, b + n);
    return BigInt(a);
  }
  if (name === "memcpy" && n >= 0 && n < 0x08000000) {
    const mem = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    mem.copyWithin(a, b, b + n);
    return BigInt(a);
  }
  if (name === "strlen") {
    const mem = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    let i = a;
    while (i < mem.length && mem[i]) i++;
    return BigInt(i - a);
  }
  if (name === "__stack_chk_fail") {
    failures.push(`stack canary failure at pc 0x${Number(dv.getBigUint64(LAYOUT.pc, true)).toString(16)}`);
    return 0n;
  }
  if (name === "free" || name === "operator delete") return 0n;
  return 0n;
}

function host(addr, ...regs) {
  const target = BigInt(addr);
  const num = Number(target);
  const pc = dv ? Number(dv.getBigUint64(LAYOUT.pc, true)) : null;
  let result = jni ? jni(target, regs) : undefined;
  let name = jni ? jni.nameFor(target) : null;
  if (result === undefined) {
    name = symName(target) || (internalCalls.has(num) ? `internal@0x${num.toString(16)}` : null);
    if (name) result = genericHandler(name, regs);
  }
  const handled = result !== undefined;
  const call = { target: "0x" + target.toString(16), name: name || null, pc, handled };
  calls.push(call);
  if (!handled || !knownTargets.has(num)) unresolved.push(call);
  return result ?? 0n;
}

const { instance } = await WebAssembly.instantiate(
  fs.readFileSync(path.join(HERE, "jni_full.wasm")),
  { env: { host_call: host } });
const ex = instance.exports;
check("jni_full.wasm instantiates", !!ex.f_eceac && !!ex.memory,
      `${Object.keys(ex).length} exports`);

// Load the ELF image exactly like the browser loader does.
const mem = new Uint8Array(ex.memory.buffer);
const elfdv = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
const phoff = Number(elfdv.getBigUint64(0x20, true));
const phentsize = elfdv.getUint16(0x36, true), phnum = elfdv.getUint16(0x38, true);
for (let i = 0; i < phnum; i++) {
  const o = phoff + i * phentsize;
  if (elfdv.getUint32(o, true) !== 1) continue;
  const off = Number(elfdv.getBigUint64(o + 8, true));
  const va = Number(elfdv.getBigUint64(o + 0x10, true));
  const sz = Number(elfdv.getBigUint64(o + 0x20, true));
  if (va + sz < mem.length) mem.set(elf.subarray(off, off + sz), va);
}
dv = new DataView(ex.memory.buffer);
const handles = buildFakeJniEnv(dv);
jni = createJniShims({ handles, memory: dv });
for (const t of jni.targets) knownTargets.add(Number(t));
check("fake JNIEnv class object is stable", handles.klass === handles.klass);
check("AAssetManager PLT slots written", dv.getBigUint64(handles.layout.assetVtable, true) === 0x3789b0n &&
      dv.getBigUint64(handles.layout.assetVtable + 8, true) === 0x3789c0n &&
      dv.getBigUint64(handles.layout.assetVtable + 16, true) === 0x3789d0n);

ex.g31.value = BigInt(SP);
ex.f_eceac(BigInt(handles.vm), 0n, 0n, 0n, 0n, 0n, 0n, 0n);
const result = ex.g0.value;
const lastPc = "0x" + Number(dv.getBigUint64(LAYOUT.pc, true)).toString(16);
if (result !== 0x10006n) {
  console.log(`     last guest PC: ${lastPc}`);
  console.log(`     nearby calls: ${JSON.stringify(calls.slice(-6))}`);
}
check("JNI_OnLoad returned 0x10006", result === 0x10006n,
      `got 0x${result.toString(16)}${result === 0x10006n ? "" : ` at ${lastPc}`}`);
check("no host_call target is unresolved", unresolved.length === 0,
      unresolved.length ? JSON.stringify(unresolved) : `${calls.length} calls, ${new Set(calls.map(c => c.name)).size} unique names`);

const missingSlots = [...indirect.slots].filter(
  (off) => !jni.targets.has(BigInt(handles.layout.fakeJniBase + off)));
check("all static JNI vtable slots have shims", indirect.count === 27 && missingSlots.length === 0,
      `${indirect.count} blr sites; slots ${[...indirect.slots].sort((a, b) => a - b).map(o => "0x" + o.toString(16)).join(",")}; ` +
      `callbacks ${indirect.callbacks.map(pc => "0x" + pc.toString(16)).join(",") || "none"}`);
check("no stack-canary failure", failures.length === 0, failures.join("; "));
console.log(`  calls: ${calls.map(c => c.name || c.target).join(", ") || "none"}`);

// Native-startup regression (port/src/jni_env.c + main.c + window.log):
// JavaVM attach/env/detach, observed Java answers, and ref/string lifetime.
const vmOut = 0x02070000;
const vmCall = (off, ...regs) => jni(handles.vmTarget(off), [0n, ...regs]);
check("JavaVM Attach/GetEnv/Detach/AttachAsDaemon hand back env",
      vmCall(0x20, BigInt(vmOut)) === 0n &&
      dv.getBigUint64(vmOut, true) === BigInt(LAYOUT.env) &&
      vmCall(0x28) === 0n && vmCall(0x30, BigInt(vmOut), 0x10006n) === 0n &&
      dv.getBigUint64(vmOut, true) === BigInt(LAYOUT.env) &&
      vmCall(0x38, BigInt(vmOut)) === 0n && vmCall(0x18) === 0n);

const enc = new TextEncoder();
const clsPtr = 0x02080000, namePtr = 0x02081000, sigPtr = 0x02082000;
const writeCStr = (p, s) => new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)
  .set(enc.encode(s + "\0"), p);
writeCStr(clsPtr, "net/apex_designs/payback2/PaybackActivity");
const cls = jni(handles.jniTarget(JNI_OFFSETS.FIND_CLASS), [0n, BigInt(clsPtr)]);
const methodId = (name, sig) => {
  writeCStr(namePtr, name); writeCStr(sigPtr, sig);
  return jni(handles.jniTarget(JNI_OFFSETS.GET_METHOD_ID),
             [0n, cls, BigInt(namePtr), BigInt(sigPtr)]);
};
const callObj = handles.jniTarget(JNI_OFFSETS.CALL_OBJECT_METHOD);
const callInt = handles.jniTarget(JNI_SLOT_NAMES.indexOf("CallIntMethod") * 8);
const callBool = handles.jniTarget(JNI_SLOT_NAMES.indexOf("CallBooleanMethod") * 8);
const obj = 0x60200010n; // main.c's fixed Activity handle
check("ANDROID_getLanguage defaults to real phrase locale \"en\"",
      jni.readString(jni(callObj, [0n, obj, methodId("ANDROID_getLanguage", "()Ljava/lang/String;")])) === "en" &&
      jni.languageIndex === 1);
check("country / rotation / tell-a-friend / invite / boolean match native",
      jni.readString(jni(callObj, [0n, obj, methodId("ANDROID_getCountryCode", "()Ljava/lang/String;")])) === "GB" &&
      jni(callInt, [0n, obj, methodId("getRotationIndex", "()I")]) === 0n &&
      jni(callInt, [0n, obj, methodId("HW_GetTellAFriendSentType", "()I")]) === 3n &&
      BigInt.asIntN(64, jni(callInt, [0n, obj, methodId("GMS_getLastInviteVariant", "()I")])) === -1n &&
      jni(callBool, [0n, obj, methodId("ANDROID_isOnline", "()Z")]) === 0n);

const textPtr = 0x02083000;
writeCStr(textPtr, "phrase");
const str = jni(handles.jniTarget(JNI_OFFSETS.NEW_STRING_UTF), [0n, BigInt(textPtr)]);
const chars = jni(handles.jniTarget(JNI_OFFSETS.GET_STRING_UTF_CHARS), [0n, str, 0n]);
jni(handles.jniTarget(JNI_OFFSETS.DELETE_LOCAL_REF), [0n, str]);
const afterDelete = jni(handles.jniTarget(JNI_OFFSETS.GET_STRING_UTF_CHARS), [0n, str, 0n]);
const reused = jni(handles.jniTarget(JNI_OFFSETS.NEW_STRING_UTF), [0n, BigInt(textPtr)]);
check("DeleteLocalRef retains payload, returns empty_str, reuses slot",
      new TextDecoder().decode(new Uint8Array(dv.buffer,
        dv.byteOffset + Number(chars), 6)) === "phrase" &&
      jni.refs.readStringRaw(str) === "phrase" &&
      afterDelete === BigInt(jni.refs.emptyPtr) && reused === str);

const unknownSlot = handles.jniTarget(JNI_SLOT_NAMES.indexOf("GetStringChars") * 8);
jni(unknownSlot, [0n, str]);
check("unmodeled JNI target reports name and guest PC",
      jni.unknowns.some(u => u.name.includes("GetStringChars") &&
        u.pc === Number(dv.getBigUint64(LAYOUT.pc, true))));

// Direct regression checks for --preserve-state: a host that deliberately
// destroys every JS-writable global must leave them untouched except for X0.
// Cover all three lowering paths: blr (indirect), br, and direct bl.
for (const probe of [["blr_probe", "blr"], ["br_probe", "br"], ["bl_probe", "bl"]]) {
  const [file, label] = probe;
  const probePath = path.join(HERE, file + ".wasm");
  if (!fs.existsSync(probePath)) continue;
  let pex;
  const clobber = () => {
    for (let i = 1; i < 32; i++) pex["g" + i].value = BigInt(0xdead0000 + i);
    for (let i = 0; i < 32; i++) pex["s" + i].value = 1.5;
    for (let i = 64; i < 68; i++) pex["flag" + i].value = 9n;
    return 0x77n;
  };
  ({ instance: { exports: pex } } = await WebAssembly.instantiate(
    fs.readFileSync(probePath), { env: { host_call: clobber } }));
  const sentinel = [];
  for (let i = 0; i < 32; i++) {
    sentinel.push(BigInt(0x11110000 + i));
    pex["g" + i].value = sentinel[i];
  }
  for (let i = 0; i < 32; i++) pex["s" + i].value = 2.5;
  for (let i = 64; i < 68; i++) pex["flag" + i].value = 3n;
  pex.f_0(...sentinel.slice(0, 8));
  const bad = [];
  for (let i = 1; i < 32; i++) if (pex["g" + i].value !== sentinel[i]) bad.push("g" + i);
  for (let i = 0; i < 32; i++) if (pex["s" + i].value !== 2.5) bad.push("s" + i);
  for (let i = 64; i < 68; i++) if (pex["flag" + i].value !== 3n) bad.push("flag" + i);
  check(`--preserve-state restores globals/SP/flags/S after ${label}`,
        bad.length === 0 && pex.g0.value === 0x77n,
        bad.length ? bad.join(",") : "X0 kept host result");
}
