/** Native-shaped JNIEnv / JavaVM / jobject layer for the translated engine.
 *
 * The engine uses the *stock* JNINativeInterface (verified against
 * port/src/jni_env.c + port/src/jni_slots.h: 6=FindClass, 33=GetMethodID,
 * 94=GetFieldID, 167=NewStringUTF (0x538), 169=GetStringUTFChars (0x548),
 * 219=GetJavaVM (0x6d8)).  JNIEnv/JavaVM are pointer-to-vtable structs: guest
 * code loads `env[0][slot*8]` and calls it through `blr`, which translate_cfg
 * lowers to `host_call(target, X0..X7)`.  We fill the vtables with *fake target
 * addresses* (base + slot*8) so the host dispatcher can recover the exact slot.
 *
 * Unlike the earlier synthetic shim, references are real objects with stable
 * handles (0x60200000 + n*0x10, the same scheme as the native harness), strings
 * live in guest linear memory so GetStringUTFChars returns a usable pointer,
 * and method/field IDs are deduplicated by (class, name, signature).
 *
 * Startup answers mirror port/src/jni_env.c + main.c and the native window
 * trace: JavaVM slots 3..7 (Destroy/Attach/Detach/GetEnv/AttachAsDaemon),
 * ANDROID_getLanguage() == "en" with the real phrase-locale row, country "GB",
 * getRotationIndex()==0 (j_prim default), HW_GetTellAFriendSentType()==3 and
 * all observed boolean methods == 0.  Deleting a ref frees the handle but keeps
 * its payload (native j_DeleteRef only clears `kind`), so char pointers handed
 * out earlier stay valid; freed slots are reused for new references.
 *
 * Browser-safe: no node: imports, no filesystem access.
 */

/** AOSP JNINativeInterface order (port/src/jni_slots.h). */
export const JNI_SLOT_NAMES = Object.freeze([
  "reserved0", "reserved1", "reserved2", "reserved3",
  "GetVersion", "DefineClass", "FindClass", "FromReflectedMethod",
  "FromReflectedField", "ToReflectedMethod", "GetSuperclass", "IsAssignableFrom",
  "ToReflectedField", "Throw", "ThrowNew", "ExceptionOccurred", "ExceptionDescribe",
  "ExceptionClear", "FatalError", "PushLocalFrame", "PopLocalFrame",
  "NewGlobalRef", "DeleteGlobalRef", "DeleteLocalRef", "IsSameObject", "NewLocalRef",
  "EnsureLocalCapacity", "AllocObject", "NewObject", "NewObjectV", "NewObjectA",
  "GetObjectClass", "IsInstanceOf", "GetMethodID", "CallObjectMethod",
  "CallObjectMethodV", "CallObjectMethodA", "CallBooleanMethod", "CallBooleanMethodV",
  "CallBooleanMethodA", "CallByteMethod", "CallByteMethodV", "CallByteMethodA",
  "CallCharMethod", "CallCharMethodV", "CallCharMethodA", "CallShortMethod",
  "CallShortMethodV", "CallShortMethodA", "CallIntMethod", "CallIntMethodV",
  "CallIntMethodA", "CallLongMethod", "CallLongMethodV", "CallLongMethodA",
  "CallFloatMethod", "CallFloatMethodV", "CallFloatMethodA", "CallDoubleMethod",
  "CallDoubleMethodV", "CallDoubleMethodA", "CallVoidMethod", "CallVoidMethodV",
  "CallVoidMethodA", "CallNonvirtualObjectMethod", "CallNonvirtualObjectMethodV",
  "CallNonvirtualObjectMethodA", "CallNonvirtualBooleanMethod",
  "CallNonvirtualBooleanMethodV", "CallNonvirtualBooleanMethodA",
  "CallNonvirtualByteMethod", "CallNonvirtualByteMethodV", "CallNonvirtualByteMethodA",
  "CallNonvirtualCharMethod", "CallNonvirtualCharMethodV", "CallNonvirtualCharMethodA",
  "CallNonvirtualShortMethod", "CallNonvirtualShortMethodV",
  "CallNonvirtualShortMethodA", "CallNonvirtualIntMethod", "CallNonvirtualIntMethodV",
  "CallNonvirtualIntMethodA", "CallNonvirtualLongMethod", "CallNonvirtualLongMethodV",
  "CallNonvirtualLongMethodA", "CallNonvirtualFloatMethod", "CallNonvirtualFloatMethodV",
  "CallNonvirtualFloatMethodA", "CallNonvirtualDoubleMethod",
  "CallNonvirtualDoubleMethodV", "CallNonvirtualDoubleMethodA",
  "CallNonvirtualVoidMethod", "CallNonvirtualVoidMethodV", "CallNonvirtualVoidMethodA",
  "GetFieldID", "GetObjectField", "GetBooleanField", "GetByteField", "GetCharField",
  "GetShortField", "GetIntField", "GetLongField", "GetFloatField", "GetDoubleField",
  "SetObjectField", "SetBooleanField", "SetByteField", "SetCharField", "SetShortField",
  "SetIntField", "SetLongField", "SetFloatField", "SetDoubleField",
  "GetStaticMethodID", "CallStaticObjectMethod", "CallStaticObjectMethodV",
  "CallStaticObjectMethodA", "CallStaticBooleanMethod", "CallStaticBooleanMethodV",
  "CallStaticBooleanMethodA", "CallStaticByteMethod", "CallStaticByteMethodV",
  "CallStaticByteMethodA", "CallStaticCharMethod", "CallStaticCharMethodV",
  "CallStaticCharMethodA", "CallStaticShortMethod", "CallStaticShortMethodV",
  "CallStaticShortMethodA", "CallStaticIntMethod", "CallStaticIntMethodV",
  "CallStaticIntMethodA", "CallStaticLongMethod", "CallStaticLongMethodV",
  "CallStaticLongMethodA", "CallStaticFloatMethod", "CallStaticFloatMethodV",
  "CallStaticFloatMethodA", "CallStaticDoubleMethod", "CallStaticDoubleMethodV",
  "CallStaticDoubleMethodA", "CallStaticVoidMethod", "CallStaticVoidMethodV",
  "CallStaticVoidMethodA", "GetStaticFieldID", "GetStaticObjectField",
  "GetStaticBooleanField", "GetStaticByteField", "GetStaticCharField",
  "GetStaticShortField", "GetStaticIntField", "GetStaticLongField",
  "GetStaticFloatField", "GetStaticDoubleField", "SetStaticObjectField",
  "SetStaticBooleanField", "SetStaticByteField", "SetStaticCharField",
  "SetStaticShortField", "SetStaticIntField", "SetStaticLongField",
  "SetStaticFloatField", "SetStaticDoubleField", "NewString", "GetStringLength",
  "GetStringChars", "ReleaseStringChars", "NewStringUTF", "GetStringUTFLength",
  "GetStringUTFChars", "ReleaseStringUTFChars", "GetArrayLength", "NewObjectArray",
  "GetObjectArrayElement", "SetObjectArrayElement", "NewBooleanArray", "NewByteArray",
  "NewCharArray", "NewShortArray", "NewIntArray", "NewLongArray", "NewFloatArray",
  "NewDoubleArray", "GetBooleanArrayElements", "GetByteArrayElements",
  "GetCharArrayElements", "GetShortArrayElements", "GetIntArrayElements",
  "GetLongArrayElements", "GetFloatArrayElements", "GetDoubleArrayElements",
  "ReleaseBooleanArrayElements", "ReleaseByteArrayElements", "ReleaseCharArrayElements",
  "ReleaseShortArrayElements", "ReleaseIntArrayElements", "ReleaseLongArrayElements",
  "ReleaseFloatArrayElements", "ReleaseDoubleArrayElements", "GetBooleanArrayRegion",
  "GetByteArrayRegion", "GetCharArrayRegion", "GetShortArrayRegion",
  "GetIntArrayRegion", "GetLongArrayRegion", "GetFloatArrayRegion",
  "GetDoubleArrayRegion", "SetBooleanArrayRegion", "SetByteArrayRegion",
  "SetCharArrayRegion", "SetShortArrayRegion", "SetIntArrayRegion",
  "SetLongArrayRegion", "SetFloatArrayRegion", "SetDoubleArrayRegion",
  "RegisterNatives", "UnregisterNatives", "MonitorEnter", "MonitorExit", "GetJavaVM",
  "GetStringRegion", "GetStringUTFRegion", "GetPrimitiveArrayCritical",
  "ReleasePrimitiveArrayCritical", "GetStringCritical", "ReleaseStringCritical",
  "NewWeakGlobalRef", "DeleteWeakGlobalRef", "ExceptionCheck", "NewDirectByteBuffer",
  "GetDirectBufferAddress", "GetDirectBufferCapacity", "GetObjectRefType",
]);

const SLOT = Object.fromEntries(JNI_SLOT_NAMES.map((n, i) => [n, i]));
export const JNI_SLOT_COUNT = JNI_SLOT_NAMES.length; // 233

/** JavaVM has 8 vtable entries (port/src/jni_env.c vm_table[8]); slots 0-2 are
 *  reserved/NULL.  JNIEnv and JavaVM have separate fake bases so the shared
 *  byte offset 0x30 (FindClass vs GetEnv) stays unambiguous. */
export const JAVA_VM_SLOT_NAMES = Object.freeze([
  "reserved0", "reserved1", "reserved2", "DestroyJavaVM",
  "AttachCurrentThread", "DetachCurrentThread", "GetEnv", "AttachAsDaemon",
]);
const VM_SLOT = Object.fromEntries(JAVA_VM_SLOT_NAMES.map((n, i) => [n, i]));
export const JAVA_VM_OFFSETS = Object.freeze(Object.fromEntries(
  JAVA_VM_SLOT_NAMES.map((n, i) => [n.toUpperCase(), i * 8])));

/** Byte offsets (kept for compatibility with the older validators). */
export const JNI_OFFSETS = Object.freeze({
  GET_VERSION: SLOT.GetVersion * 8,
  DEFINE_CLASS: SLOT.DefineClass * 8,
  FIND_CLASS: SLOT.FindClass * 8,
  NEW_GLOBAL_REF: SLOT.NewGlobalRef * 8,
  DELETE_LOCAL_REF: SLOT.DeleteLocalRef * 8,
  GET_METHOD_ID: SLOT.GetMethodID * 8,
  CALL_OBJECT_METHOD: SLOT.CallObjectMethod * 8,
  CALL_OBJECT_METHOD_V: SLOT.CallObjectMethodV * 8,
  GET_FIELD_ID: SLOT.GetFieldID * 8,
  GET_INT_FIELD: SLOT.GetIntField * 8,
  GET_FLOAT_FIELD: SLOT.GetFloatField * 8,
  GET_JAVA_VM: SLOT.GetJavaVM * 8,
  NEW_STRING_UTF: SLOT.NewStringUTF * 8,        // 0x538
  GET_STRING_UTF_CHARS: SLOT.GetStringUTFChars * 8, // 0x548
  GET_STRING_UTF_LENGTH: SLOT.GetStringUTFLength * 8, // 0x540 (slot 168)
  REGISTER_NATIVES: SLOT.RegisterNatives * 8,   // 0x6b8
  GET_ARRAY_LENGTH: SLOT.GetArrayLength * 8,
  NEW_DIRECT_BYTE_BUFFER: SLOT.NewDirectByteBuffer * 8,
  GET_DIRECT_BUFFER_ADDRESS: SLOT.GetDirectBufferAddress * 8,
  GET_DIRECT_BUFFER_CAPACITY: SLOT.GetDirectBufferCapacity * 8,
  // Legacy aliases used by older validators.
  FIND_CLASS_EX: SLOT.CallObjectMethodV * 8,
  NEW_STRING_UTF_LEGACY: 0x120,
});

export const JNI_DEFAULT_OFFSETS = Object.freeze(
  [...Array(JNI_SLOT_COUNT).keys()].map((s) => s * 8));

/** JNI methods whose result is returned in AAPCS64 S0/D0, not X0. */
export const JNI_FLOAT_RETURN_SLOTS = Object.freeze(new Set([
  SLOT.CallFloatMethod, SLOT.CallFloatMethodV, SLOT.CallFloatMethodA,
  SLOT.CallNonvirtualFloatMethod, SLOT.CallNonvirtualFloatMethodV,
  SLOT.CallNonvirtualFloatMethodA, SLOT.CallStaticFloatMethod,
  SLOT.CallStaticFloatMethodV, SLOT.CallStaticFloatMethodA,
  SLOT.GetFloatField, SLOT.GetStaticFloatField,
]));
export const JNI_DOUBLE_RETURN_SLOTS = Object.freeze(new Set([
  SLOT.CallDoubleMethod, SLOT.CallDoubleMethodV, SLOT.CallDoubleMethodA,
  SLOT.CallNonvirtualDoubleMethod, SLOT.CallNonvirtualDoubleMethodV,
  SLOT.CallNonvirtualDoubleMethodA, SLOT.CallStaticDoubleMethod,
  SLOT.CallStaticDoubleMethodV, SLOT.CallStaticDoubleMethodA,
  SLOT.GetDoubleField, SLOT.GetStaticDoubleField,
]));

/** AAssetManager / AAsset PLT entry points (ELF-verified).  Only used by
 *  legacy validators; the scene runtime routes these through its VFS instead. */
export const AASSET_PLT = Object.freeze({
  AAssetManager_open: 0x3789b0,
  AAsset_getLength: 0x3789c0,
  AAsset_read: 0x3789d0,
  AAsset_close: 0x3789e0,
  AAsset_getRemainingLength: 0x378aa0,
});

export const LAYOUT = Object.freeze({
  env: 0x02000000,
  vm: 0x02000800,
  vtable: 0x02001000,
  vmVtable: 0x02001800,
  klass: 0x02002000,
  methodId: 0x02002080,
  assetManager: 0x02003000,
  assetVtable: 0x02003800,
  fakeJniBase: 0x70000000,
  fakeVmBase: 0x70010000,
  pc: 0x06030000,
  refBase: 0x60200000,
  refStride: 0x10,
  refFirst: 0x40,          // leave 0x10/0x20/0x30/0x40 for native fixed handles
  stringArena: 0x02040000,
  stringArenaSize: 0x00020000,
});

function asDataView(target) {
  if (target instanceof DataView) return target;
  if (target instanceof ArrayBuffer) return new DataView(target);
  if (target && target.buffer instanceof ArrayBuffer) {
    return new DataView(target.buffer, target.byteOffset ?? 0, target.byteLength);
  }
  if (target && typeof target.grow === "function") return new DataView(target.buffer);
  throw new TypeError("expected DataView, ArrayBuffer, Uint8Array or WebAssembly.Memory");
}

function put64(dv, addr, value) {
  if (!Number.isSafeInteger(addr) || addr < 0 || addr + 8 > dv.byteLength) {
    throw new RangeError(`address 0x${addr.toString(16)} outside memory`);
  }
  dv.setBigUint64(addr, BigInt.asUintN(64, BigInt(value)), true);
}

function cString(dv, ptr, max = 0x1000) {
  ptr = Number(BigInt.asUintN(64, BigInt(ptr || 0)));
  if (!ptr || ptr >= dv.byteLength) return "";
  const out = [];
  for (let i = 0; i < max && ptr + i < dv.byteLength; i++) {
    const c = dv.getUint8(ptr + i);
    if (!c) break;
    out.push(c);
  }
  return new TextDecoder().decode(new Uint8Array(out));
}

/** Write the fake env/vm vtables into guest memory. */
function writeEnv(dv, L, className, writeBase = 0) {
  const at = (addr) => addr - writeBase;
  put64(dv, at(L.env), L.vtable);
  put64(dv, at(L.vm), L.vmVtable);
  for (let slot = 0; slot < JNI_SLOT_COUNT; slot++) {
    const off = slot * 8;
    put64(dv, at(L.vtable + off), L.fakeJniBase + off);
    // JavaVM has only 8 real slots; giving it a full table is harmless and
    // avoids guessing which slot the engine loads for GetEnv.
    put64(dv, at(L.vmVtable + off), L.fakeVmBase + off);
  }
  put64(dv, at(L.klass), 0x4a4e49454e56434cn); // "JNIENVCL"
  put64(dv, at(L.methodId), 0x4a4e494d4554484fn); // "JNIMETHO"
  put64(dv, at(L.assetManager), L.assetVtable);
  let i = 0;
  for (const plt of Object.values(AASSET_PLT)) put64(dv, at(L.assetVtable + i++ * 8), plt);
  // Keep a readable class name at klass+16 for legacy validators.
  const name = new TextEncoder().encode(className + "\0");
  new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)
    .set(name.subarray(0, Math.min(name.length, 64)), at(L.klass + 16));
  return L;
}

export function buildFakeJniEnv(memory, options = {}) {
  const L = { ...LAYOUT, ...(options.layout || {}) };
  const dv = asDataView(memory);
  writeEnv(dv, L, options.className || "net/apex_designs/payback2/PaybackActivity");
  return makeHandles(L, dv);
}

export function makeFakeJniEnvBytes(options = {}) {
  const L = { ...LAYOUT, ...(options.layout || {}) };
  const base = options.base ?? L.env;
  const size = (L.stringArena ?? L.assetVtable + 0x40) + (L.stringArenaSize ?? 0) - base;
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  writeEnv(view, L, options.className || "net/apex_designs/payback2/PaybackActivity", base);
  return { base, bytes, view, handles: makeHandles(L, view) };
}

function makeHandles(L, view) {
  return Object.freeze({
    layout: L, view, env: L.env, vm: L.vm, klass: L.klass,
    methodId: L.methodId, assetManager: L.assetManager,
    jniTarget: (slot) => L.fakeJniBase + slot,
    vmTarget: (slot) => L.fakeVmBase + slot,
    _isJniShimHandle: true,
  });
}

const K_FREE = 0, K_CLASS = 1, K_OBJ = 2, K_ID = 3, K_STR = 4, K_DBB = 5, K_ARR = 6;

/** A reference table with native-style handles and canonical dedupe. */
export class JniRefs {
  constructor(dv, L = LAYOUT, options = {}) {
    this.dv = dv;
    this.L = L;
    this.refs = new Map();
    this.next = L.refFirst ?? 0x40;
    this.arena = L.stringArena ?? 0x02040000;
    this.arenaSize = L.stringArenaSize ?? 0x20000;
    // Reserve a stable NUL byte for the native `empty_str` answer returned by
    // GetStringUTFChars for a freed/unknown string.  Keeping it in the arena
    // (outside the allocator heap) also makes it valid after dispose().
    this.emptyPtr = this.arena + 0x10 <= dv.byteOffset + dv.byteLength ? this.arena : 0;
    if (this.emptyPtr) dv.setUint8(this.emptyPtr - dv.byteOffset, 0);
    this.arenaNext = this.arena + (this.emptyPtr ? 0x10 : 0);
    // When a real allocator is available, jstrings are allocated from it
    // instead of a static arena, so they never collide with the live heap.
    this.alloc = typeof options.alloc === "function" ? options.alloc : null;
    this.free = typeof options.free === "function" ? options.free : null;
    this.strings = [];
  }

  /** Insert a reference at an exact native-style handle (e.g. main.c's fixed
   *  Activity 0x60200010 or PairIP cached id 0x60200030).  Optional: the JNI
   *  dispatch itself keys on method-ID names, so pre-wired handles work even
   *  without seeding their payload. */
  seed(handle, kind = K_OBJ, cls = "", name = "", sig = "") {
    const key = Number(BigInt.asUintN(64, BigInt(handle || 0)));
    if (!Number.isSafeInteger(key) || key < this.L.refBase ||
        (key - this.L.refBase) % this.L.refStride) return 0;
    this.refs.set(key, { kind, cls, name, sig, strPtr: 0, strLen: 0 });
    const idx = (key - this.L.refBase) / this.L.refStride;
    if (idx + 1 > this.next) this.next = idx + 1;
    return key;
  }

  mint(kind, cls = "", name = "", sig = "", dedupe = false) {
    if (dedupe) {
      for (const [h, r] of this.refs) {
        if (r.kind !== K_FREE && r.kind === kind && r.cls === cls &&
            r.name === name && r.sig === sig) return h;
      }
    }
    // Native mint() reuses the first K_FREE slot; the payload is left intact
    // until the caller overwrites it (see delete()/newString()).
    for (const [h, r] of this.refs) {
      if (r.kind === K_FREE) {
        r.kind = kind;
        r.cls = cls; r.name = name; r.sig = sig;
        return h;
      }
    }
    const h = this.L.refBase + this.next * this.L.refStride;
    this.next++;
    this.refs.set(h, { kind, cls, name, sig, strPtr: 0, strLen: 0 });
    return h;
  }

  get(h) {
    const key = Number(BigInt.asUintN(64, BigInt(h || 0)));
    const r = this.refs.get(key);
    return r && r.kind !== K_FREE ? r : null;
  }

  /** Raw entry, including deleted ones.  Mirrors the native jref payload that
   *  j_DeleteRef leaves behind for char pointers already handed to the guest. */
  getRaw(h) {
    return this.refs.get(Number(BigInt.asUintN(64, BigInt(h || 0)))) || null;
  }

  clsOf(h) {
    const r = this.get(h);
    return r ? (r.kind === K_CLASS ? r.name : r.cls) : "";
  }

  nameOf(h) { return this.get(h)?.name || ""; }
  sigOf(h) { return this.get(h)?.sig || ""; }
  kindOf(h) { return this.get(h)?.kind ?? K_FREE; }

  /** JNI DeleteLocalRef/DeleteGlobalRef: retire the handle but retain its
   *  payload, exactly like native j_DeleteRef (which only sets kind=K_FREE). */
  delete(h) {
    const r = this.get(h);
    if (r) r.kind = K_FREE;
  }

  /** Store a UTF-8 string in guest memory; return the handle. */
  newString(text) {
    const bytes = new TextEncoder().encode(String(text ?? ""));
    let ptr;
    if (this.alloc) {
      ptr = Number(this.alloc(bytes.length + 1));
      if (!ptr) throw new Error("jstring allocation failed");
      this.strings.push(ptr);
    } else {
      if (this.arenaNext + bytes.length + 1 > this.arena + this.arenaSize) {
        this.arenaNext = this.arena;
      }
      ptr = this.arenaNext;
      this.arenaNext += Math.ceil((bytes.length + 1) / 16) * 16;
    }
    new Uint8Array(this.dv.buffer, this.dv.byteOffset, this.dv.byteLength)
      .set(bytes, ptr);
    this.dv.setUint8(ptr + bytes.length, 0);
    const h = this.mint(K_STR);
    const r = this.refs.get(h);
    r.strPtr = ptr;
    r.strLen = bytes.length;
    return h;
  }

  /** Native j_GetStringUTFChars returns the shared empty_str for a deleted or
   *  non-string ref, never a null pointer the engine might strlen(). */
  stringChars(h) {
    const r = this.get(h);
    return r && r.kind === K_STR && r.strPtr ? r.strPtr : this.emptyPtr;
  }

  stringLength(h) {
    const r = this.get(h);
    return r && r.kind === K_STR ? r.strLen : 0;
  }

  readString(h) {
    const r = this.get(h);
    if (!r || r.kind !== K_STR) return "";
    return this.readStringRaw(h);
  }

  /** Read the retained payload even when the ref was deleted. */
  readStringRaw(h) {
    const r = this.getRaw(h);
    if (!r || !r.strPtr) return "";
    return new TextDecoder().decode(new Uint8Array(
      this.dv.buffer, this.dv.byteOffset + r.strPtr, r.strLen || 0));
  }

  newDirectBuffer(addr, cap) {
    const h = this.mint(K_DBB);
    const r = this.refs.get(h);
    r.dbbAddr = addr;
    r.dbbCap = cap;
    return h;
  }

  newArray(len) {
    const h = this.mint(K_ARR);
    this.refs.get(h).arrLen = len;
    return h;
  }
}
export { K_FREE, K_CLASS, K_OBJ, K_ID, K_STR, K_DBB, K_ARR };

/** Native-shaped JNI handlers.  Each takes an array of unsigned X0..X7 values. */
export function createJniShims({ handles, memory, engine, version = 0x10006,
  refs: suppliedRefs, onUnknown, config = {}, alloc, free, music } = {}) {
  const L = handles?.layout || LAYOUT;
  const dv = memory instanceof DataView
    ? memory
    : asDataView(memory || engine?.memory ||
        (() => { throw new TypeError("createJniShims needs memory or engine"); })());
  const refs = suppliedRefs || new JniRefs(dv, L, { alloc, free });
  const argsOf = (regs) => (regs || []).map((r) => BigInt.asUintN(64, BigInt(r)));
  const handlers = new Map();
  const define = (addr, name, fn) => handlers.set(BigInt(addr), { name, fn });
  const u64 = (v) => BigInt.asUintN(64, BigInt(v || 0));
  const str = (ptr) => cString(dv, ptr);

  // Android MediaStore playlist surface.  The browser port has no device music
  // library; by default nothing is exposed and the guest keeps only its two
  // synthetic list entries (stop / all device songs).  config.hostPlaylists =
  // [{ name, id }] exposes real entries so the guest can list and select them,
  // and config.readPermissionProcessed mirrors the Java permission gate.
  const hostPlaylists = Array.isArray(config.hostPlaylists)
    ? config.hostPlaylists.map((p, i) => ({
      name: String(p?.name ?? `Playlist ${i + 1}`),
      id: BigInt(p?.id ?? i + 1),
    }))
    : [];
  const readPermissionProcessed = config.readPermissionProcessed ??
    hostPlaylists.length > 0;
  // Java ANDROID_getPlaylistsUpdated() clears its flag when read: exactly one
  // rebuild of the guest playlist list is requested, then it stays false.
  let playlistsUpdatedPending = hostPlaylists.length > 0 &&
    config.playlistsUpdated !== false;

  // Classes are stable: FindClass(className) always returns the same object.
  define(L.fakeJniBase + SLOT.FindClass * 8, "JNIEnv::FindClass", (a) => {
    const name = str(a[1]);
    return u64(refs.mint(K_CLASS, name, name, "", true));
  });
  define(L.fakeJniBase + SLOT.DefineClass * 8, "JNIEnv::DefineClass", (a) =>
    u64(refs.mint(K_CLASS, str(a[1]), str(a[1]), "", true)));
  define(L.fakeJniBase + SLOT.GetObjectClass * 8, "JNIEnv::GetObjectClass", (a) =>
    u64(refs.mint(K_CLASS, refs.clsOf(a[1]), refs.clsOf(a[1]), "", true)));
  define(L.fakeJniBase + SLOT.NewGlobalRef * 8, "JNIEnv::NewGlobalRef", (a) => {
    const r = refs.get(a[1]);
    return u64(r ? refs.mint(r.kind === K_CLASS ? K_CLASS : K_OBJ, r.cls, r.name, r.sig) : 0);
  });
  define(L.fakeJniBase + SLOT.NewLocalRef * 8, "JNIEnv::NewLocalRef", (a) => {
    const r = refs.get(a[1]);
    return u64(r ? refs.mint(r.kind === K_CLASS ? K_CLASS : K_OBJ, r.cls, r.name, r.sig) : 0);
  });
  define(L.fakeJniBase + SLOT.NewWeakGlobalRef * 8, "JNIEnv::NewWeakGlobalRef", (a) => u64(a[1]));
  for (const n of ["DeleteGlobalRef", "DeleteLocalRef", "DeleteWeakGlobalRef"]) {
    define(L.fakeJniBase + SLOT[n] * 8, "JNIEnv::" + n, (a) => { refs.delete(a[1]); return 0n; });
  }
  define(L.fakeJniBase + SLOT.IsSameObject * 8, "JNIEnv::IsSameObject", (a) => u64(a[1] === a[2] ? 1 : 0));
  define(L.fakeJniBase + SLOT.GetVersion * 8, "JNIEnv::GetVersion", () => BigInt(version));
  define(L.fakeJniBase + SLOT.ExceptionOccurred * 8, "JNIEnv::ExceptionOccurred", () => 0n);
  define(L.fakeJniBase + SLOT.ExceptionCheck * 8, "JNIEnv::ExceptionCheck", () => 0n);
  define(L.fakeJniBase + SLOT.ExceptionClear * 8, "JNIEnv::ExceptionClear", () => 0n);
  define(L.fakeJniBase + SLOT.GetJavaVM * 8, "JNIEnv::GetJavaVM", (a) => {
    if (a[1]) put64(dv, Number(a[1]), L.vm);
    return 0n;
  });

  for (const [name, kind] of [["GetMethodID", K_ID], ["GetStaticMethodID", K_ID],
    ["GetFieldID", K_ID], ["GetStaticFieldID", K_ID]]) {
    define(L.fakeJniBase + SLOT[name] * 8, "JNIEnv::" + name, (a) =>
      u64(refs.mint(kind, refs.clsOf(a[1]), str(a[2]), str(a[3]), true)));
  }

  // Method dispatch mirrors jni_env.c: look up the method ID's name and return
  // canonical answers for the Java surface observed in port/src/jni_env.c and
  // the native window trace.  No unobserved Java methods are invented here.
  // pb_lang_code(): two lowercase chars, default "en", PB_LANG overrides it.
  const LANGUAGE_INDEX = { de: 0, en: 1, es: 2, fr: 3, it: 4 };
  const requested = String(config.language ?? config.lang ?? config.PB_LANG ?? "en")
    .toLowerCase().slice(0, 2);
  // The engine only has five glyph/phrase rows; an unknown locale still has to
  // index a valid row (native pb_lang_index() falls back to English).
  const languageCode = LANGUAGE_INDEX[requested] === undefined ? "en" : requested;
  const languageIndex = LANGUAGE_INDEX[languageCode];
  const countryCode = String(config.countryCode ?? config.country ?? "GB");
  const STRING_METHODS = new Set(["getCountryCode", "ANDROID_getCountryCode",
    "ANDROID_getReceivedURL", "getReceivedURL", "getLanguage", "ANDROID_getLanguage",
    "GMS_getLastInviter", "getLastInviter"]);
  const intMethod = (a) => {
    const nm = refs.nameOf(a[2]);
    // window.log: HW_GetTellAFriendSentType()I -> 0x3 ("not sent"); returning
    // 0 replays the reward sound/achievement every frame (jni_env.c:525-533).
    if (nm === "HW_GetTellAFriendSentType") return 3n;
    // window.log: GMS_getLastInviteVariant()I -> -1 (no invite accepted).
    if (nm === "GMS_getLastInviteVariant") return 0xffffffffffffffffn;
    // j_prim() has no rotation special case, so the native answer is 0.
    if (nm === "getRotationIndex") return BigInt(config.rotation ?? 0);
    // ANDROID_getAdViewed / ANDROID_GetRateStateUpdated -> 0 (traced).
    return 0n;
  };
  const boolMethod = (a) => {
    const nm = refs.nameOf(a[2]);
    // Every boolean method in window.log (GMS_isSignedIn, ANDROID_isChatAllowed,
    // HW_GetAndResetCoinsAwarded, ...) returns 0 via j_prim's default.
    if (nm === "ANDROID_isOnline") return BigInt(config.online ? 1 : 0);
    // The OPTIONS Music row zeroes settings+0x1c0 after every adjust when this
    // reports denied (0x1c33ac -> 0x1c378c in the engine).  The port's host
    // playlist needs no Android media permission, so mirror the host playlist
    // gate instead of returning j_prim's default 0.
    if (nm === "HW_IsPlaylistPermissionGranted") return BigInt(readPermissionProcessed ? 1 : 0);
    return 0n;
  };
  const objectMethod = (a) => {
    const nm = refs.nameOf(a[2]);
    if (STRING_METHODS.has(nm)) {
      let value = "";
      // jni_env.c: pb_lang_code() -> "en" by default; this feeds the glyph
      // locale row at img+0x396458 (row 1) and the real phrase tables.
      if (nm === "ANDROID_getLanguage" || nm === "getLanguage") value = languageCode;
      // android_shim.c AConfiguration_getCountry -> "GB".
      else if (nm === "ANDROID_getCountryCode" || nm === "getCountryCode") value = countryCode;
      return u64(refs.newString(value));
    }
    return 0n;
  };
  const floatMethod = (a) => {
    const nm = refs.nameOf(a[2]);
    if (nm === "ANDROID_getScreenDensity") {
      const bits = new DataView(new ArrayBuffer(4));
      bits.setFloat32(0, config.density ?? 2.625, true); // AVD 420 dpi (port/src/jni_env.c)
      return u64(bits.getUint32(0, true));
    }
    return 0n;
  };
  // The activity's music surface: the engine fetches these jmethodIDs with
  // GetMethodID and invokes them through a void Call* slot (measured
  // img+0xe6a9c loads env vtable[0x1f0] = slot 62 = CallVoidMethodV).
  // CallVoidMethodV forwards an AAPCS64 va_list:
  //   { __stack, __gr_top, __vr_top, __gr_offs, __vr_offs }
  // A primitive int is the next general-purpose argument:
  //   __gr_offs < 0 ? *(int *)(__gr_top + __gr_offs) : *(int *)__stack
  // The host music bridge owns playback; unhandled void methods stay inert.
  const readInt32 = (addr) => {
    if (!Number.isSafeInteger(addr) || addr < 0 || addr + 4 > dv.byteLength) return 0;
    return dv.getInt32(addr, true);
  };
  const vaListInt = (vaPtr) => {
    const p = Number(BigInt.asUintN(64, BigInt(vaPtr || 0)));
    if (!p || p + 32 > dv.byteLength) return 0;
    const stack = Number(dv.getBigUint64(p, true));
    const grTop = Number(dv.getBigUint64(p + 8, true));
    const grOffs = dv.getInt32(p + 24, true);
    return readInt32(grOffs < 0 ? grTop + grOffs : stack);
  };
  const dispatchMusic = (a, trackOf) => {
    const nm = refs.nameOf(a[2]);
    if (nm === "ANDROID_startMusic") music?.startMusic?.(trackOf());
    else if (nm === "ANDROID_stopMusic") music?.stopMusic?.();
    return 0n;
  };
  define(L.fakeJniBase + SLOT.CallVoidMethod * 8, "JNIEnv::CallVoidMethod",
    (a) => dispatchMusic(a, () => Number(BigInt.asIntN(32, a[3] || 0n))));
  define(L.fakeJniBase + SLOT.CallVoidMethodV * 8, "JNIEnv::CallVoidMethodV",
    (a) => dispatchMusic(a, () => vaListInt(a[3])));
  define(L.fakeJniBase + SLOT.CallVoidMethodA * 8, "JNIEnv::CallVoidMethodA",
    (a) => dispatchMusic(a,
      () => readInt32(Number(BigInt.asUintN(64, BigInt(a[3] || 0))))));
  for (const [name, fn] of [
    ["CallObjectMethod", objectMethod], ["CallObjectMethodV", objectMethod],
    ["CallObjectMethodA", objectMethod], ["CallNonvirtualObjectMethod", objectMethod],
    ["CallNonvirtualObjectMethodV", objectMethod], ["CallNonvirtualObjectMethodA", objectMethod],
    ["CallStaticObjectMethod", objectMethod], ["CallStaticObjectMethodV", objectMethod],
    ["CallStaticObjectMethodA", objectMethod],
    ["CallIntMethod", intMethod], ["CallIntMethodV", intMethod], ["CallIntMethodA", intMethod],
    ["CallStaticIntMethod", intMethod], ["CallStaticIntMethodV", intMethod],
    ["CallBooleanMethod", boolMethod], ["CallBooleanMethodV", boolMethod],
    ["CallBooleanMethodA", boolMethod], ["CallStaticBooleanMethod", boolMethod],
    ["CallStaticBooleanMethodV", boolMethod], ["CallStaticBooleanMethodA", boolMethod],
    ["CallFloatMethod", floatMethod], ["CallFloatMethodV", floatMethod],
    ["CallFloatMethodA", floatMethod], ["CallStaticFloatMethod", floatMethod],
    ["CallNonvirtualFloatMethod", floatMethod],
  ]) define(L.fakeJniBase + SLOT[name] * 8, "JNIEnv::" + name, fn);
  for (const n of JNI_SLOT_NAMES) {
    if (!n.startsWith("Call") || handlers.has(BigInt(L.fakeJniBase + SLOT[n] * 8))) continue;
    define(L.fakeJniBase + SLOT[n] * 8, "JNIEnv::" + n, () => 0n);
  }

  // Playlist getters the guest calls while rebuilding its list (0xe8e78):
  // ANDROID_getPlaylistName(I), ANDROID_getNumPlaylists(), ANDROID_getPlaylistId(I)
  // plus the two boolean gates.  The int index is the first vararg, so the V
  // handlers reuse the va_list reader above.  Defined after the generic Call*
  // table so these specialised handlers win.
  define(L.fakeJniBase + SLOT.CallObjectMethodV * 8, "JNIEnv::CallObjectMethodV", (a) => {
    if (refs.nameOf(a[2]) === "ANDROID_getPlaylistName") {
      const p = hostPlaylists[vaListInt(a[3])];
      return u64(refs.newString(p ? p.name : ""));
    }
    return objectMethod(a);
  });
  define(L.fakeJniBase + SLOT.CallIntMethodV * 8, "JNIEnv::CallIntMethodV", (a) => {
    if (refs.nameOf(a[2]) === "ANDROID_getNumPlaylists") return BigInt(hostPlaylists.length);
    return intMethod(a);
  });
  define(L.fakeJniBase + SLOT.CallBooleanMethodV * 8, "JNIEnv::CallBooleanMethodV", (a) => {
    const nm = refs.nameOf(a[2]);
    if (nm === "ANDROID_getReadPermissionProcessed") return readPermissionProcessed ? 1n : 0n;
    if (nm === "ANDROID_getPlaylistsUpdated") {
      const updated = playlistsUpdatedPending;
      playlistsUpdatedPending = false; // the Java getter clears the flag
      return updated ? 1n : 0n;
    }
    return boolMethod(a);
  });
  define(L.fakeJniBase + SLOT.CallLongMethodV * 8, "JNIEnv::CallLongMethodV", (a) => {
    if (refs.nameOf(a[2]) === "ANDROID_getPlaylistId") {
      return hostPlaylists[vaListInt(a[3])]?.id ?? 0n;
    }
    return 0n;
  });

  // Configuration fields: the native harness returns 0 for unnamed IDs.  Named
  // fields use the same values as port/src/jni_env.c (420 dpi phone, portrait).
  const INT_FIELDS = {
    densityDpi: 420, orientation: 1, screenLayout: 2, touchscreen: 3,
    keyboard: 1, keyboardHidden: 1, hardKeyboardHidden: 1,
    navigationHidden: 1, uiMode: 0,
  };
  define(L.fakeJniBase + SLOT.GetIntField * 8, "JNIEnv::GetIntField", (a) => {
    const nm = refs.nameOf(a[2]);
    return BigInt(INT_FIELDS[nm] ?? config.intFields?.[nm] ?? 0);
  });
  define(L.fakeJniBase + SLOT.GetFloatField * 8, "JNIEnv::GetFloatField", (a) => {
    const nm = refs.nameOf(a[2]);
    const bits = new DataView(new ArrayBuffer(4));
    bits.setFloat32(0, nm === "fontScale" ? 1 : (config.floatFields?.[nm] ?? 0), true);
    return u64(bits.getUint32(0, true));
  });
  define(L.fakeJniBase + SLOT.GetObjectField * 8, "JNIEnv::GetObjectField", () => 0n);
  for (const n of ["SetIntField", "SetFloatField", "SetObjectField", "SetBooleanField",
    "SetByteField", "SetCharField", "SetShortField", "SetLongField", "SetDoubleField"]) {
    define(L.fakeJniBase + SLOT[n] * 8, "JNIEnv::" + n, () => 0n);
  }
  for (const n of JNI_SLOT_NAMES) {
    if (n.startsWith("GetStatic") && n.endsWith("Field")) {
      define(L.fakeJniBase + SLOT[n] * 8, "JNIEnv::" + n, () => 0n);
    }
  }

  // Strings: NewStringUTF stores bytes in guest memory, GetStringUTFChars hands
  // back that pointer (a real jstring would behave the same way here).
  define(L.fakeJniBase + SLOT.NewStringUTF * 8, "JNIEnv::NewStringUTF", (a) => {
    if (!a[1]) return 0n;
    return u64(refs.newString(str(a[1], 0x10000)));
  });
  define(L.fakeJniBase + SLOT.NewString * 8, "JNIEnv::NewString", (a) => {
    const len = Number(a[2] & 0xffffffffn);
    const chars = [];
    for (let i = 0; i < len && i < 0x4000; i++) {
      const cp = dv.getUint16(Number(a[1]) + i * 2, true);
      chars.push(String.fromCodePoint(cp));
    }
    return u64(refs.newString(chars.join("")));
  });
  define(L.fakeJniBase + SLOT.GetStringUTFChars * 8, "JNIEnv::GetStringUTFChars", (a) =>
    u64(refs.stringChars(a[1])));
  define(L.fakeJniBase + SLOT.GetStringUTFLength * 8, "JNIEnv::GetStringUTFLength", (a) =>
    BigInt(refs.stringLength(a[1])));
  define(L.fakeJniBase + SLOT.GetStringLength * 8, "JNIEnv::GetStringLength", (a) =>
    BigInt(refs.stringLength(a[1])));
  define(L.fakeJniBase + SLOT.GetStringUTFRegion * 8, "JNIEnv::GetStringUTFRegion", (a) => {
    const s = refs.readString(a[1]);
    const start = Number(a[2] & 0xffffffffn);
    const len = Number(a[3] & 0xffffffffn);
    const out = s.slice(Math.max(0, start), Math.max(0, start) + Math.max(0, len));
    new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)
      .set(new TextEncoder().encode(out).subarray(0, Math.max(0, len)), Number(a[4]));
    return 0n;
  });
  for (const n of ["ReleaseStringUTFChars", "ReleaseStringChars",
    "ReleasePrimitiveArrayCritical", "ReleaseStringCritical"]) {
    define(L.fakeJniBase + SLOT[n] * 8, "JNIEnv::" + n, () => 0n);
  }

  define(L.fakeJniBase + SLOT.NewDirectByteBuffer * 8, "JNIEnv::NewDirectByteBuffer", (a) =>
    u64(refs.newDirectBuffer(Number(a[1]), Number(a[2]))));
  define(L.fakeJniBase + SLOT.GetDirectBufferAddress * 8, "JNIEnv::GetDirectBufferAddress", (a) => {
    const h = refs.get(a[1]);
    return u64(h && h.kind === K_DBB ? h.dbbAddr : 0);
  });
  define(L.fakeJniBase + SLOT.GetDirectBufferCapacity * 8, "JNIEnv::GetDirectBufferCapacity", (a) => {
    const h = refs.get(a[1]);
    return u64(h && h.kind === K_DBB ? h.dbbCap : 0);
  });
  for (const n of ["NewByteArray", "NewIntArray", "NewObjectArray", "NewBooleanArray",
    "NewCharArray", "NewShortArray", "NewLongArray", "NewFloatArray", "NewDoubleArray"]) {
    define(L.fakeJniBase + SLOT[n] * 8, "JNIEnv::" + n, (a) => u64(refs.newArray(Number(a[1]))));
  }
  define(L.fakeJniBase + SLOT.GetArrayLength * 8, "JNIEnv::GetArrayLength", (a) => {
    const h = refs.get(a[1]);
    return u64(h && h.kind === K_ARR ? h.arrLen : 0);
  });

  const natives = [];
  define(L.fakeJniBase + SLOT.RegisterNatives * 8, "JNIEnv::RegisterNatives", (a) => {
    const n = Number(a[3] & 0xffffffffn);
    if (!Number.isSafeInteger(n) || n < 0 || n > 4096) return u64(-1);
    for (let i = 0; i < n; i++) {
      const p = Number(a[2]) + i * 24;
      const name = str(dv.getBigUint64(p, true));
      const sig = str(dv.getBigUint64(p + 8, true));
      const fn = dv.getBigUint64(p + 16, true);
      natives.push({ name, sig, fn });
    }
    return 0n;
  });

  // JavaVM vtable (port/src/jni_env.c vm_table[8]): 3=Destroy, 4=Attach,
  // 5=Detach, 6=GetEnv, 7=AttachAsDaemon.  All return JNI_OK and hand back the
  // same env pointer; GetEnv ignores the requested version like vm_GetEnv().
  const vmAttach = (a) => { if (a[1]) put64(dv, Number(a[1]), L.env); return 0n; };
  define(L.fakeVmBase + VM_SLOT.DestroyJavaVM * 8, "JavaVM::DestroyJavaVM", () => 0n);
  define(L.fakeVmBase + VM_SLOT.AttachCurrentThread * 8, "JavaVM::AttachCurrentThread", vmAttach);
  define(L.fakeVmBase + VM_SLOT.DetachCurrentThread * 8, "JavaVM::DetachCurrentThread", () => 0n);
  define(L.fakeVmBase + VM_SLOT.GetEnv * 8, "JavaVM::GetEnv", vmAttach);
  define(L.fakeVmBase + VM_SLOT.AttachAsDaemon * 8, "JavaVM::AttachAsDaemon", vmAttach);

  // Legacy AAsset PLT handlers (scene runtime overrides these with VFS-backed
  // handlers; kept so validate_jni_full keeps working).
  define(AASSET_PLT.AAssetManager_open, "AAssetManager_open", () => u64(L.assetManager));
  define(AASSET_PLT.AAsset_getLength, "AAsset_getLength", () => 0x100n);
  define(AASSET_PLT.AAsset_read, "AAsset_read", () => 0n);
  define(AASSET_PLT.AAsset_close, "AAsset_close", () => 0n);
  define(AASSET_PLT.AAsset_getRemainingLength, "AAsset_getRemainingLength", () => 0x100n);

  const unknowns = [];
  const currentPc = () => {
    const p = L.pc;
    if (!Number.isSafeInteger(p) || p + 8 > dv.byteOffset + dv.byteLength) return 0;
    try { return Number(dv.getBigUint64(p, true)); } catch { return 0; }
  };

  /** @returns {bigint|undefined} undefined when `addr` is not a JNI target. */
  function shim(addr, regs) {
    const a = BigInt(addr);
    const h = handlers.get(a);
    if (!h) {
      // Unknown slot inside our fake vtable: report its name, byte offset and
      // traced guest PC, never silently accept it.  Strict mode surfaces it as
      // an error carrying the same name/position.
      const inVm = a >= BigInt(L.fakeVmBase) && a < BigInt(L.fakeVmBase) + 0x1000n;
      const inEnv = a >= BigInt(L.fakeJniBase) && a < BigInt(L.fakeJniBase) + 0x1000n;
      if (inVm || inEnv) {
        const off = Number(a - BigInt(inVm ? L.fakeVmBase : L.fakeJniBase));
        const info = {
          addr: a, name: slotName(a, L), args: argsOf(regs),
          slot: (inVm ? JAVA_VM_SLOT_NAMES : JNI_SLOT_NAMES)[off / 8] || null,
          offset: off, pc: currentPc(),
        };
        unknowns.push(info);
        onUnknown?.(info);
        if (config.strict) {
          throw new Error(`unmodeled JNI target ${info.name} at pc 0x${info.pc.toString(16)}`);
        }
      }
      return undefined;
    }
    const result = h.fn(argsOf(regs));
    return result === undefined || result === null ? 0n : u64(result);
  }
  shim.handlers = handlers;
  shim.targets = new Set(handlers.keys());
  shim.nameFor = (addr) => handlers.get(BigInt(addr))?.name ?? null;
  shim.refs = refs;
  shim.natives = natives;
  shim.unknowns = unknowns;
  shim.newString = (text) => u64(refs.newString(text));
  shim.readString = (h) => refs.readString(h);
  shim.language = languageCode;
  shim.languageIndex = languageIndex;
  shim.countryCode = countryCode;
  shim.layout = L;
  return shim;
}

function slotName(addr, L) {
  const a = BigInt(addr);
  const isVm = a >= BigInt(L.fakeVmBase);
  const base = BigInt(isVm ? L.fakeVmBase : L.fakeJniBase);
  const off = Number(a - base);
  const names = isVm ? JAVA_VM_SLOT_NAMES : JNI_SLOT_NAMES;
  const prefix = isVm ? "JavaVM" : "JNIEnv";
  return `${prefix}::unknown@0x${off.toString(16)} (${names[off / 8] || "?"})`;
}
