# Full JNI_OnLoad translation notes

All artifacts live in this directory; `web/` and root docs are untouched.

## Generate

```bash
python3 translate_cfg.py --ranges "0xeceac:852" --out jni_full.wasm --preserve-state --trace-pc
node validate_jni_full.mjs
```

`--trace-pc` stores each guest instruction address at `0x06030000`, so a failed
return value is reported with the exact PC. `--auto-preserve` is an opt-in
variant that enables state preservation only for multi-range translations;
plain default output remains byte-for-byte unchanged.

## State preservation

`--preserve-state` spills all exported globals into wasm locals around every
host call (`blr`, `br`, and direct `bl`), then restores all of them except X0,
which keeps the host result:

- `g0..g31` (g31 = SP) → locals 10..41 (i64)
- N/Z/C/V globals 64..67 → locals 42..45 (i64)
- `s0..s31` → locals 46..77 (f32)
- `v0..v31` → locals 78..109 (v128)

The `blr_probe`, `br_probe` and `bl_probe` modules exercise each lowering path
with a host that deliberately overwrites every JS-writable global.

## JNI shim map

`jni_env_shim.mjs` writes a fake `JNIEnv`/`JavaVM` pair with separate fake
target bases (`0x70000000` / `0x70010000`) so the overlapping offset `0x30`
(JavaVM::GetEnv vs JNIEnv::FindClass) is unambiguous. Implemented slots:
`0x20` GetVersion, `0x28` DefineClass, `0x30` FindClass/GetEnv, `0xa8`
NewGlobalRef, `0xb8` DeleteLocalRef, `0x108` GetMethodID, `0x110`
CallObjectMethod, plus safe defaults `0x1e0`, `0x538`, `0xad0`, `0xb78`,
`0xb80`, `0xcd8`, `0xce0`. FindClass/NewGlobalRef always return the same fake
class object.

The fake `AAssetManager` vtable holds ELF-verified PLT addresses: `0x3789b0`
(AAssetManager_open), `0x3789c0` (AAsset_getLength), `0x3789d0` (AAsset_read),
plus `0x3789e0` and `0x378aa0`; each is an `adrp/ldr/add/br` stub whose GOT
entry resolves to the real function.

## Verification and known limits

`validate_jni_full.mjs` checks: instantiation, JNI_OnLoad return `0x10006`,
no unresolved host-call target at runtime, all vtable slots used by the 27
static `blr` sites have shims, no stack-canary failure, and all three
preservation paths.

- The 852-instruction range contains code after JNI_OnLoad. Execution reaches
  `ret` at **0xecf20**, so only three `blr` sites run at runtime: JavaVM::GetEnv
  (`0x70010030`), JNIEnv::FindClass (`0x70000030`) and NewGlobalRef
  (`0x700000a8`). The other 24 are static sites in unreached code.
- `bl 0xe60e8` at **0xecf5c** targets a local function (absent from
  `symbol_map.json`). Its first instructions load global `0x3b2120`, which is
  zero, and branch to its epilogue at `0xe64c8`, so a no-op shim is faithful.
- The one callback `blr` at **0xed0b8** loads its pointer from a struct via
  `ldp`, not from a JNI vtable; it sits in the unreached code after `0xecf20`.
- `csetm`, `stlr`, `ldarb`, `sbfiz` and `smull` are now translated by
  `translate.py`; `jni_full.wasm` and every range in `run_all.sh` build with
  zero translation warnings.
- An exploratory run of the next function (`0xecf84`, generated as a second
  export) gets through GetVersion, sensor setup and its first
  `ALooper_pollOnce` at **0xed0a0**, then enters the game-thread event loop at
  `0xed090..0xed0e4`. With a no-event shim that loop never exits — that is
  expected: it is an Android game loop, not a missing shim. The existing
  `validate_lifecycle.mjs` already covers this path by injecting APP_CMD_INIT_WINDOW
  and enforcing a host-call budget; duplicating that here would add no coverage.
