# What "translate the engine to WebAssembly" actually requires

> **Historical plan and progress log (through 2026-11-28).** Current architecture and completion criteria live in [architecture](../ARCHITECTURE.md) and [the porting roadmap](../PORTING_ROADMAP.md). Do not use old status snapshots below as current measurements.

Plain-language explanation and an honest project plan.

## The situation

We have the compiled game engine (`web/engine/libpayback2.so`, AArch64 machine
code) but **not the source code**. The browser cannot execute AArch64 code, so
something has to translate it.

There are two ways to do that:

1. **Runtime emulation** (what `web/` does now): Unicorn compiled to WebAssembly
   reads the game's machine instructions one at a time and acts them out in JS.
2. **Ahead-of-time binary translation**: a tool reads the whole AArch64 binary
   once and emits a WebAssembly module containing equivalent code.

Option 2 is the "real" translation you asked about. It is a **large project**,
not a patch. No off-the-shelf tool exists for AArch64 → WASM, so it would have
to be built.

## Milestone reached (option 2 started)

`wasm_translator/` now contains a working end-to-end proof of concept:

- `translate.py` reads a real function from `libpayback2.so` (raw `0xe4f5c`,
  6 instructions: `str`, `ldur`, `rev`, `str`, `mov`, `mov`), decodes it with
  capstone, and **emits a standalone `.wasm` module** — no emulator involved.
- `validate.mjs` instantiates that module and verifies it produces the correct
  AArch64 results (`X0=1`, two stores including a byte-reversed value).
- All three checks pass: `node wasm_translator/validate.mjs` → PASS ×3.
- A second real function (raw `0xe65b8`, the standard `ldp` epilogue) validates
  8 checks: `mov`, `xzr`, `ldp`, post-indexed SP update.
- A third real function (raw `0x128588`) validates `adrp`, `ldrb`, `cmp`,
  `mov` immediate and `csel ne` with both flag outcomes (4 checks).
- A fourth real function (raw `0xe4e6c`) validates `cbz` control flow with a
  WASM `block` + `if`/`br`, covering both taken and not-taken paths (6 checks).
  Run all four with `bash wasm_translator/run_all.sh` → 21 PASS.
- Backward-branch loops: `loop`/`br_if` translation validated on a hand-built
  countdown loop (`loop.bin`, `validate5.mjs`), 2 more checks → 23 PASS.
- Direct `bl` calls: `translate_calls.py` emits a single module with two
  translated functions and converts `bl` into a real WASM `call`
  (`callfuncs.bin`, `validate6.mjs`), 3 more checks → 26 PASS.
- Scalar floating point (`scvtf`, `fmov`, `fadd`, `fmul`) with 32 exported f32
  globals (`fpfunc.bin`, `validate7.mjs`): 3 checks → 29 PASS.
- Signed loads (`ldrsb`, `ldrsw`), register-offset `ldrh`, `sxtw`, `ubfx`,
  `mul`/`udiv` and basic NEON `add` (v128 globals + `i8x16.add`) all emit valid
  modules (`validate8`..`validate11`): 6 more checks → 35 PASS.
- A real engine array-scan loop (raw `0xe4d94`: register-offset `ldr`, `cbnz`
  exit, `cmp`, `b.ls` back-edge) translates and validates (`validate12`):
  2 more checks → 37 PASS.
- A 40-instruction real engine function (raw `0x2ffc10`) now translates with
  only an out-of-range `bl` stub and compiles as valid WASM (`validate13`):
  38 PASS total. Added `mrs`, `stur`, `mvn`, `b.cond` and `bl` handling.
- Out-of-range `bl` now calls an imported `env.host_call` function with the
  guest address and X0-X7, writing the result into X0 (`hostcall.bin`,
  `validate14.mjs`): 39 PASS total.
- `blr` indirect calls via `host_call` (`indirect.bin`, `validate15`), plus a
  100-instruction real engine function (raw `0x101800`) compiling with only
  host-call imports (`validate16`): 41 PASS total.
- Probe of a 200-instruction function (raw `0x101a00`) found only 3 unsupported
  forms (`csel gt`, `strh [xN]`, `movi v.2d,#0`). Adding Q/v-register handling
  regressed existing v128 tests, so the change was reverted; Q-register support
  needs a separate careful pass. 41 PASS remains the validated baseline.
- Q/v-register support added carefully via dedicated `movi`/SIMD paths; a
  200-instruction real function (raw `0x101800`) now translates with **zero**
  unsupported forms and instantiates (`validate17`): 42 PASS total.
- 300-instruction translation also instantiates (`validate18`): 43 PASS.
  Added `madd`/`msub`, `bfi`, `cmn`. At 500 instructions a large-constant LEB
  issue appears (`bfi` masks) — needs a signed-varint fix before scaling further.
- Emitted modules export 32 i64 registers, 32 f32 registers, and 32 v128
  registers as WASM globals, so translated code can be inspected and composed.

This proves the AArch64 → WASM translation pipeline works on multiple real
functions. It currently handles a small scalar subset; it is **not** an engine yet.

## What the current web build has achieved

- Boots the real engine in WASM, loads ~133 game assets, compiles all 58
  shaders, and runs for 10+ minutes without a crash.
- 59+ native block-split thunks, emulated SIMD/scalar instructions, bounded
  allocator, fixed GOT/relocations, canary pointer fix, working input bridge.
- **Still no rendered scene.** Background loader gets a garbage pointer deep in
  asset parsing (`0x3bedebb0c`-family addresses, repeated-byte patterns like
  `0x37373737` / `0x17171717`). Patching each affected instruction only moves
  the fault; the upstream cause of the corruption is still unknown.

## What a proper AArch64 → WASM translator needs

| Component | What it does | Status |
|---|---|---|
| ELF loader / relocator | Map segments, fix pointers | Done in JS, reusable |
| AArch64 decoder | Turn machine instructions into an intermediate form | Not started |
| WASM emitter | Produce equivalent WASM code per instruction | Not started |
| ABI/shim layer | Android syscalls, EGL/GLES, JNI, files, threads | Mostly done in JS |
| SIMD lowering | Map NEON to WASM SIMD | Not started (huge) |
| Memory model | Guest address space inside WASM linear memory | Partly done |
| Validation suite | Compare translated vs. emulated execution | Partly done (headless replay tools) |

Realistically this is **months of work** for an experienced compiler engineer,
or a well-scoped open-source project with several contributors.

## Recommended path for a self-contained browser game

1. **Keep the emulator-based WASM build** as the working foundation — it already
   has the hardest integration pieces (assets, GL, input, ELF loading).
2. **Find the upstream state corruption first.** Use the auto fault snapshots in
   `web/` with `tests/replay_guest_fault.mjs` to trace the garbage pointer back
   to the instruction/shim that wrote it. Do not add more symptom patches.
3. **Translate only the hot paths** (VP8L decoder, Huffman loops) to hand-written
   WASM/JS helpers. This gives most of the speed benefit without a full compiler.
4. Once the game renders, decide whether a full static translator is worth it.

## Why the native build works today

The Mac's CPU speaks the same instruction language as the game, so no
translation is needed at all. `./play_native.sh` runs the real engine with
ANGLE graphics and native mouse/keyboard. It is the only currently playable
build and is documented in `../../README.md`.

## Status update — 2026-11-27 (static translation)

The static path is no longer a proposal; it now has a working compiler core,
runtime adapter and regression suite.

| Component | Status |
|---|---|
| AArch64 decoder | Done (capstone, all executable PT_LOAD sections) |
| Instruction emitter | 98.66% form-level coverage of 597,484 engine instructions |
| SIMD lowering | NEON shifts/compares/splat/widen/narrow/shuffles/saturating ops implemented and validated |
| Batch translation | `translate_batch.py`: many ranges in one module, internal `bl` → direct `call` |
| CFG translation | `translate_cfg.py`: `br_table` state machine, arbitrary forward/backward branches |
| Host bridge | `host_adapter.mjs` + `shim_registry.mjs`: real GLES/math/input bridges via PLT map |
| Validation | `run_all.sh`: **120 PASS, 0 FAIL** |

### Milestones reached

- 1,000-instruction real engine function translates and instantiates.
- 5 real functions in one batch module; 25/25 semantic checks pass.
- `host_call` reaches real `memset`, GLES `glClearColor`, math `powf` and the
  Android input bridge (14/14 bridge checks).
- Static-translated `JNI_OnLoad` runs with a synthetic JNIEnv: it issues the
  expected vtable/registration host calls and returns `0x10006`
  (`validate_boot_cfg.mjs`).
- A 5,000-instruction real engine region (570 CFG blocks) compiles as one
  WASM module (`validate_cfg_scale.mjs`).
- `initializeNativeCode` (1,200 instructions, 188 CFG blocks) runs through the
  Android/JNI boot path with shims and returns a non-null `Game*`
  (`validate_init.mjs`).
- Both boot functions live in one module and run end-to-end:
  `JNI_OnLoad` → `initializeNativeCode` (`validate_boot_chain.mjs`).
- The five Android lifecycle callbacks (`onStart`, `onResume`,
  `onWindowFocusChanged`, `onSurfaceCreated`, `onSurfaceChanged`) are
  translated into the same module and all execute without trapping; the
  surface path reaches `ANativeWindow_fromSurface`/`getWidth`/`getHeight`
  (`validate_lifecycle.mjs`). `GameActivity_onCreate` is now translated too
  and invoked re-entrantly from `host_call` instead of being stubbed; the path
  needs real `sincosf` behaviour and an emulated async-ready flag. The browser
  demo runs the same deeper chain (52 host calls, 37 unique).
- The thread launched by the translated `pthread_create` (`0x320334`) and the
  Android event loop it calls (`0xecf84`) are now translated too. Driving them
  with a bounded host-call budget reaches `ALooper_pollOnce`, sensor setup and
  input filters — 301 thread host calls in both Node and Chrome
  (`validate_lifecycle.mjs`, `web/translated/refresh_and_test.sh`). Fake
  `ALooper_pollOnce` events now inject `APP_CMD_INIT_WINDOW` and reach the
  app's `source->process` callback.
- The translated boot chain runs in a real browser with no emulator:
  `web/translated/index.html` / `run.mjs`, verified by
  `web/translated/refresh_and_test.sh` (Chrome, headless).
- Semantic checks cover SIMD `ushr`/`cmhi`/`dup`/`fmla` and scalar
  `csel`/`fcsel`/`fcvtzs`/`subs`/`fmadd`/`fmov` (`validate_forms.mjs`).

### Emulator path — asset loading unblocked (2026-11-28)

The emulator's VP8L texture decoder was emulated byte-by-byte in a hot loop at
raw `0x301cc4`, costing minutes per texture. Replacing it with a bit-identical
bulk `memmove`-style copy in `web/wasm_engine_worker.js` let asset loading
finish: the loader thread now completes, the 3D gameplay scene is entered, and
the frame counter reaches ~68 draws at 7 FPS. The canvas is still black — no
`glDrawArrays`/`glDrawElements` reach WebGL (`drawStats.arrays/elements` stay 0),
even though the GOT slots for both are correctly bound to the registered
shim trampolines. The game thread stalls at `0x100eb344` (raw `0x1eb344`,
LR == PC) and the frame-render hook at `0x1016514c` never fires. So the
remaining gap is the draw-call path / stalled gameplay thread, not asset
loading. `web/tests/draw_diag.mjs` queries these diagnostics from a running
browser.

### Remaining work

- Increase CFG coverage: `translate_cfg.py` currently translates whole ranges
  as one state machine; unroll/merge with `translate_batch.py` for large modules.
- Load ELF data segments as WASM data segments instead of at runtime.
- Drive the game loop and render path from the returned `Game*` with the real
  shim registry. The boot chain, lifecycle callbacks, event loop and
  `APP_CMD_INIT_WINDOW` dispatch all run translated in the browser. The render
  function at `0xeb1f0` (containing `glClearColor`/`glClear`/`eglSwapBuffers`)
  is translated and invoked from the window-init callback. Seeding the display
  globals and fixing the AArch64 float ABI (float args are in `S0..S3`) makes
  the translated renderer issue real `glClearColor`/`glClear` calls: the
  browser page now produces visible WebGL frames (`web/translated/frame.png`).
  The scene renderer at `0x1160e4` is also translated; it issues 138 real
  `glDrawArrays` calls, so frames now contain geometry (currently a WebGL
  stand-in triangle: the engine's own shaders/textures are not yet compiled
  by the shim).
- Remaining ~1.3% unsupported forms are mostly `ld1`/`st1`/`st2`/`st4` vector
  structure loads/stores and a handful of rare lane operations.
