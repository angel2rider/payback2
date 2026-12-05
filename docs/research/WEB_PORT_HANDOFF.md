# Payback 2 Web Port — Active Handoff

> **Historical handoff (last updated 2026-11-27).** Despite the original title, this is not the active handoff. It documents the earlier emulator-based browser implementation and contains superseded status/next steps. The current browser path is the static AArch64-to-WASM build described in [architecture](../ARCHITECTURE.md) and [the roadmap](../PORTING_ROADMAP.md).

> **Continuation in progress (2026-11-07):** §11 supersedes the blocker hypothesis
> and implementation status below. The original section is retained as baseline
> evidence. A playable browser scene is still unverified.

Updated: 2026-11-07

This is the active handoff for continuing the browser/WebAssembly port. The
current goal is a playable browser build, not more work on the superseded
Athena/GitHub tooling.

## 1. Working tree — preserve this work

Repository:

```text
/Users/thegt/Downloads/payback
```

Current checked-out revision:

```text
main @ 14cb28b0e217b201487bf9f3bc3c228e724c62d1
```

There are intentional, **uncommitted** changes. Do not reset, clean, or discard
them:

```text
 M tests/test_web_pipeline.py
 M web/debug_init.mjs
 M web/package.json
 M web/test_unicorn_loader.js
 M web/tests/test_guest_boot.js
 M web/wasm_engine_worker.js
?? WEB_PORT_HANDOFF.md
```

The proprietary game artifacts are intentionally ignored by Git:

- `web/engine/libpayback2.so`
- `web/assets/`
- `oracle_dumps/`
- original/extracted APK files

Do not add those artifacts to Git.

## 2. Architecture and what already works

The browser runs the real patched ARM64 `libpayback2.so` inside the
`@alexaltea/unicorn-js` AArch64 CPU emulator compiled to WebAssembly. The main
runtime is `web/wasm_engine_worker.js`; it runs in a Web Worker and owns an
`OffscreenCanvas` WebGL2 context.

Verified in a real Chromium session:

1. Unicorn AArch64 WASM initializes.
2. The ELF PT_LOAD segments map at guest base `0x10000000`.
3. Relocations and 126 PairIP oracle GOT holes are wired.
4. All nine `.init_array` entries are attempted.
5. `JNI_OnLoad` returns `0x10006`.
6. `initializeNativeCode` creates the native activity/game structures.
7. The game thread and lifecycle callbacks run.
8. EGL/WebGL2 setup succeeds.
9. Real assets are fetched and read, including phrases, glyphs, AMCT textures,
   shaders, map metadata, particles, and `SoundData.dat`.
10. Real GLES shaders compile and link in WebGL2.

This is not yet playable. Rendering still produces a dark/blank frame, input is
placeholder-only, and the current run stops in the WebP decoder described below.

## 3. Changes made in this pass

### 3.1 Fixed the `sched_yield` resume deadlock

Original deterministic stall:

```text
main guest PC = 0x1022a0ac
raw ELF PC     = 0x22a0ac
```

The stripped PLT call immediately before that PC is the oracle-recovered
`sched_yield`, despite `objdump` displaying a misleading GL label. Its JS shim
called `engine.emu_stop()`. Unicorn then repeatedly returned from the next
`emu_start()` at the post-yield PC without executing that instruction.

Fixes in `web/wasm_engine_worker.js`:

- generic `sched_yield` now returns zero without calling `emu_stop()`;
- oracle GOT slot `BASE + 0x38fd90` points to the native `ret0` helper;
- removed the code hook at `BASE + 0x22a0ac` that mutated memory and also left
  the worker parked at the hook address;
- loading flags are seeded once instead.

Live result: the main thread exits `0x1022a0ac` and proceeds into scene/runtime
initialization.

### 3.2 Removed the unsafe broad scene jump

The old worker jumped from raw `0x18bb90` directly to `0x18c290`. That skipped
critical initialization, especially:

```text
0x18bfbc -> call 0x13d784
0x13d790 -> store x0 at global raw 0x145d618
```

The skipped global is read through relocation/GOT slot raw `0x38df10`. With the
broad jump it stayed null and later faulted at raw `0x1a4644`:

```asm
ldr x8, [x8]
ldr w28, [x8, #0x4c]   ; null object crash
```

The replacement is narrow:

- branch raw `0x18bb90 -> 0x18be3c`, skipping only an incompatible generated
  palette-table region;
- continue through the real initialization and object publication;
- one-shot milestone hooks confirm the engine reaches `0x18bfbc` and then
  `0x18bfc0`, proving the global was published.

Why the palette region is skipped:

- the helper called at `0x18bb90` does not return under Unicorn WASM;
- the SIMD loop faults at raw `0x18bc00` on its first post-indexed store;
- everything important after the cosmetic table region remains intact.

### 3.3 Skipped one unavailable Android platform-service initializer

The call site at raw `0x18c158` invokes `0x210924`. It waits indefinitely on an
Android-side platform/runtime service that is absent in the browser. The call
site is patched to NOP; surrounding scene initialization remains intact.

After this patch the engine opens and reads:

```text
Data/Additional/SoundData.dat (1,302,159 bytes)
```

and creates/uploads many GL buffers before reaching the next fault.

### 3.4 Made tests portable and useful

- `tests/test_web_pipeline.py` now derives the checkout root from `__file__`.
- `web/test_unicorn_loader.js`, `web/debug_init.mjs`, and
  `web/tests/test_guest_boot.js` no longer hardcode
  `/Users/thegt/Downloads/payback`.
- `web/package.json` now has working `npm test`, `test:syntax`, and
  `test:loader` scripts.

## 4. Current blocker — exact runtime evidence

Current browser run reaches tick ~107 and then reports five repeated Unicorn
WASM traps:

```text
RuntimeError: memory access out of bounds
guest PC = 0x10301404
raw PC   = 0x301404
LR       = 0x55
SP       = 0x705fe580
```

Relevant disassembly (`objdump` identifies this as part of
`WebPGetColorPalette`):

```asm
0x3013fc  orr  x8, x8, #1
0x301400  mov  w14, w13
0x301404  add  x9, x17, #1
0x301408  strb w8, [x26, x17]
0x30140c  mov  w1, #1
0x301410  mov  x17, x9
0x301414  cmp  x9, x23
```

The browser console records the trap through Unicorn's Emscripten
`invoke_iijjii` wrapper, then `runEngineLoop` retries until its five-error limit
and posts `Worker Error: memory access out of bounds`.

This is now the first blocker. Do not reintroduce the old broad jump: it merely
hides this stage and leaves required globals null.

## 5. Recommended immediate next steps

### Step A — capture WebP destination registers

Add a one-shot diagnostic at raw `0x301404` (or immediately before it) and log:

```text
x8, x9, x17, x23, x26
x26 + x17
heapPtr
currentHeapLimit
```

Also add a Unicorn invalid-memory hook if supported by this JS binding, so the
faulting guest address and access type are visible.

Key hypothesis: the native ARM64 bump allocator (`NATIVE_MALLOC_ARM64`) advances
the pointer stored at guest `0x60000080`, but unlike `guestAlloc()` it does not
grow/check the mapped heap. Guest heap is initially mapped as:

```text
0x20000000 .. 0x40000000   (512 MiB)
```

If `x26 + x17` is outside mapped memory, grow/map the heap before the decoder
store or replace the native bump helper with a bounded allocator. If the address
is valid and mapped, this is likely another Unicorn translation bug.

### Step B — if it is a Unicorn instruction bug

Patch raw `0x301404` to `brk #0` and add a dedicated emulation entry, similar to
the existing SIMD emulation map. Emulate both instructions atomically:

```text
x9 = x17 + 1
mem8[x26 + x17] = w8 & 0xff
PC = BASE + 0x30140c
```

Do not use a `HOOK_CODE` callback that mutates memory at the same PC without
testing it: the earlier `0x22a0ac` hook demonstrated that this Unicorn binding
can return before executing the hooked instruction. The existing `brk`/interrupt
emulation path is safer.

### Step C — correct remaining forced transition hacks

The worker still contains older forced-control-flow code around:

- raw `0x2298cc` (fast scene transition);
- raw `0x22a0c4` (patched loading branch);
- raw `0x22a3a4` (forces thread PC to `STOP_ADDR`);
- raw `0x226404` / `0x22a384` (mutate loading flags).

These should be removed or narrowed once the decoder fault is fixed. The broad
`0x18bb90 -> 0x18c290` shortcut proved that skipping initialization causes later
null/corrupt state.

## 6. Important rendering work after the CPU/runtime blocker

The WebGL bridge is incomplete even after execution survives:

1. `glCompressedTexImage2D` is currently an autogenerated no-op trampoline.
   Logs show it is called repeatedly. Implement it using
   `gl.compressedTexImage2D`; map ETC1 to ETC2 RGB when supported by the browser.
2. Implement `glGenerateMipmap`.
3. Floating-point ABI is wrong in several handlers. AAPCS64 float arguments
   arrive in `S0..S3`, not integer `X1..X4`. Fix at least:
   - `glTexParameterf`
   - `glUniform1f`, `glUniform2f`, `glUniform3f`, `glUniform4f`
   - `glClearColor`
   - `glClearDepthf`, `glDepthRangef`, `glLineWidth`, `glPolygonOffset`
4. Implement the remaining imported GL state functions currently falling into
   no-op trampolines: `glColorMask`, `glUniform4fv`, `glReadPixels`, delete
   functions, stencil functions, `glBindAttribLocation`, VAO functions, and
   `glBlendFuncSeparate`.
5. Input is not real yet. `handlePointerInput()` and `handleKeyInput()` call the
   lifecycle natives with a dummy object and do not construct MotionEvent or
   KeyEvent/JNI state.

## 7. How to run and verify

Start the static server from the `web` directory:

```bash
cd /Users/thegt/Downloads/payback/web
python3 -m http.server 8000 --bind 127.0.0.1
```

Open:

```text
http://127.0.0.1:8000/
```

The current run takes roughly 2–5 minutes to reach the latest decoder fault,
depending on browser/CPU load.
Use Chromium DevTools console; the worker emits milestone lines prefixed with:

```text
[worker init]
```

Tests that pass now:

```bash
cd /Users/thegt/Downloads/payback/web
npm test

cd /Users/thegt/Downloads/payback
python3 -m unittest tests.test_web_pipeline -v
```

Expected:

- npm syntax + Unicorn loader checks pass;
- all 7 Python tests pass.

## 8. Useful static-analysis commands

Disassemble around the current fault:

```bash
objdump -d --start-address=0x3013b0 --stop-address=0x301450 \
  web/engine/libpayback2.so
```

Inspect relocations/global object:

```bash
objdump --dynamic-reloc web/engine/libpayback2.so | rg '38df10|145d618'
```

Observed relocation:

```text
0x38df10 R_AARCH64_RELATIVE *ABS*+0x145d618
```

REA deep analysis was attempted but the configured MCP points to removed Ghidra
12.1.4. Ghidra 12.2 is installed at:

```text
/opt/homebrew/Cellar/ghidra/12.2/libexec
```

Do not change agent/tool configuration unless needed; `objdump` and Python
Capstone 5.0.7 are already sufficient for focused instruction analysis.

## 9. Primary documentation

Read these before broad changes:

- `README.md` — web architecture and high-level plan
- `NATIVE_PORT_HANDOFF.md` — recovered lifecycle, thread, JNI, and GOT facts
- `../reference/SHIM_MANIFEST.md` — authoritative 268-symbol import surface
- `PHASE1_NOTES.md` — early ELF/asset findings

The most relevant established facts are:

- game thread entry: raw `0x320334`;
- `initializeNativeCode`: raw `0x31c908`;
- cached `JNIEnv*` global: raw `0x3b2120`;
- Web worker guest image base: `0x10000000`;
- the patched `.so` already contains the recovered plaintext protected region.

The temporary HTTP server used during this session was stopped before handoff.

## 10. Final cautions

- Preserve the current uncommitted changes.
- Do not commit proprietary assets, native game binaries, dumps, or APKs.
- Prefer narrow instruction/service bypasses with runtime evidence; broad scene
  jumps have already caused hidden initialization failures.
- Keep browser execution in a Worker; long Unicorn slices will freeze a main
  thread.
- The HUD saying `Engine Running` only means the worker booted. Treat a real
  presented scene plus responsive input as the playable milestone.

## 11. Active continuation — first-fault diagnosis and bridge work

This section supersedes §§4–6's current-status claims, while preserving that
pass's measured history. Work is ongoing; **not playable yet**.

### Confirmed runtime correction

- A CPU-only probe running the real classic worker and real Unicorn WASM captured
  the **first** exception at guest `0x101dac7c`, immediately after the BRK-backed
  UZP1 at raw `0x1dac78`, during sound/runtime-state setup. Read-only instruction
  tracing ends at raw `0x1dac78`; it never reaches the next instruction hook.
- The old scheduler retried from the prior successful slice, replaying asset
  decoder writes. Only these subsequent retries trapped at `0x10301404`.
  The worker now pauses on the first exception and retains its failed context.
- At the original fault, guest pointers were mapped; the invalid-memory hook did
  not fire. After allocator fixes, high water was `0x22981260` (~41.5 MiB) within
  the initial 64 MiB mapping. This is not an exhausted guest heap.
- The exact add/STRB pair at raw `0x301404` passes an isolated real-Unicorn test,
  including a guest-unmapped-memory-hook check. Do not patch this pair based on
  the superseded retry PC alone.
- Native UZP1 and the existing BRK implementation pass short fresh-instance
  smoke replays; restoring UZP1 in full execution merely moved the same host trap
  to the preceding TB boundary (`0x1dac64`). The temporary XTN workaround moved
  it to `0x1dac88`, so neither instruction replacement fixed the cause.
- Exact replay now resumes the captured PC `0x101dac7c`, restoring all GP/Q,
  NZCV, TPIDR, FPCR and FPSR state. Every original instruction through BEFORE
  the memcpy at raw `0x1dadd8` passes single stepping; one native long block fails.
  Eight B/original/B native splits avoid the trap and match **all registers,
  flags, stack bytes and source-data bytes**. The crash is tied to translation/
  execution of the long block; internal Unicorn root cause remains unknown.
- The worker now reserves a checked, dedicated near-code page at `0x14000000`
  and splits only eight verified PC-independent scalar GPR loads/stores at raw
  `0x1dacb0/0x1dace0/0x1dad18/0x1dad34/0x1dad4c/0x1dad70/0x1dad94/0x1dadb8`.
  Each thunk executes the original instruction then B returns; no BL, LR/GP/
  flags clobber or skipped data. The first full-browser run timed out at tick90
  while still decoding SoundData. The extended run reached tick109, executed
  the formerly failing block and its real memcpy, then trapped at the NEXT
  long block entry `0x101daddc`. The first split is now full-runtime verified;
  later serializer blocks remain to be handled without skipping their data.
  Exact second-stage replay now executes the original first stage+native memcpy,
  then compares raw `0x1daddc..0x1db010` before the next call: unsplit fails, eight
  further scalar B/original/B splits match single-step registers, FP flags and
  every stack/source-data byte. Those eight later split sites are now installed:
  `0x1dae1c/0x1dae58/0x1daea0/0x1daee0/0x1daf50/0x1daf78/0x1dafbc/0x1daff0`.
  Total 16 native splits; no message/checksum logic or copies are skipped.
  The unnecessary native-UZP1/XTN84 experimental patches were retired.

Reproducible local evidence (ignored logs/dumps, never commit game payloads):

- [CPU baseline log](<../../web/cpu_baseline.log>): first exception followed by old retries.
- [Bounded-heap CPU log](<../../web/cpu_bounded_heap.log>): first-fault-only trace.
- [Fault capture log](<../../web/cpu_fault_capture.log>): exact SIMD state and dump location.
- Fault snapshot (not retained in this checkout): guest registers,
  three memory regions and relevant SIMD metadata; contains proprietary bytes.
- [CPU probe](<../../web/tests/worker_cpu_probe.mjs>),
  [snapshot replay](<../../web/tests/replay_guest_fault.mjs>), and
  [exact block comparison](<../../web/tests/probe_translation_block.mjs>) are source-only helpers.
- [Verified split-block log](<../../web/translation_probe_verified.log>) records exact
  single-step/split equivalence and failing unsplit execution; the
  [after-memcpy log](<../../web/translation_after_copy.log>) independently verifies
  the later copy stage using original preceding execution, not synthetic seeds.
  CPU-only probes
  explicitly model benign GL success queries to reach initialization; they do
  not validate real GL queries or pixels. No-GPU runs that correctly fail the
  real framebuffer query cannot establish later-stage CPU success.

### Boot and allocation fixes

The [worker](<../../web/wasm_engine_worker.js>) now:

1. Applies all 1,511 `R_AARCH64_ABS64` relocations in addition to RELATIVE,
   GLOB_DAT and JUMP_SLOT, including addends and SHN_ABS handling.
2. Treats `__stack_chk_guard` as imported **data**: raw GOT `0x38f3f0` points to
   `TLS_BASE + 0x28`, rather than containing the canary value as a bogus pointer.
   This removes constructor 2's confirmed invalid read at raw `0x34554c`.
3. Uses one bounded, recycling JS allocator for malloc/new/free/calloc/realloc,
   preserving native memcpy/memset/string helpers. Initially maps 64 MiB, grows
   before returning pointers, and refuses to overlap JNI at `0x60000000`.
   Realloc preserves data and frees the old allocation; posix_memalign validates
   and honors alignment. The diagnostic cell `0x60000080` is synchronized, no
   longer an unchecked second bump arena.

### Rendering and input integration

- [GLES bridge](<../../web/gles_bridge.js>) overrides incorrect/missing handlers in place:
  FP S0–S3 ABI, uniforms, compressed ETC1 upload/ETC2 mapping or CPU ETC1 fallback,
  mipmaps, pixel transfer layout/alignment, readback, deletion, stencil/color/
  separate blend, VAOs and attribute binding. Existing maps are reused.
  Real capability/query handling is implemented, including framebuffer status,
  resource-binding IDs and shader/log queries; extension pointers resolve
  through EGL and shader precision preserves #version/#extension ordering.
  Client-side vertex arrays
  and non-ETC1 CPU compression decoders remain outside this module's coverage.
- [Math bridge](<../../web/math_bridge.js>) supplies all 21 manifest libm imports and
  common counterparts (58 names), returning correct S0/D0 bits without changing
  X0. sincos uses independent FP-angle and X0/X1 output-pointer arguments.
  strtof/strtod implement bounded C-locale parsing with target-format rounding
  and endptr writes. Long-double/wchar conversions are explicitly unsupported,
  not silently returned as doubles; unexpected shim exceptions now surface.
- [Input bridge](<../../web/input_bridge.js>) publishes exact recovered GameActivity
  buffers, without fake Java objects or re-entering Unicorn. Three explicit
  named overrides win over the module's own swap/clear definitions.
- [Input ABI evidence](<../reference/WEB_INPUT_ABI.md>) records all raw addresses, layouts,
  ownership and limitations. Motion stride `0x6e0`, pointer stride `0xd0`, key
  stride `0x40`; eight contacts; zero historical pointers. CANCEL must be one
  record per contact because this game's consumer cancels only a selected ID.
- [App transport](<../../web/app.js>) forwards IDs/timestamps/pressure/modifiers,
  captures pointers, handles cancellation/focus loss, and scales CSS coordinates
  to surface pixels. Native key handling is evidenced only for BACK on release;
  canonical WASD/arrow records do not establish keyboard driving.
- Draw telemetry now counts actual draw calls, not clears/viewports/swaps. READY
  says loading, not playable. No real native scene/input response has been proven.

### Verification so far and current work

Expanded `npm test` passes allocator, all-ABS64, canary indirection, input GOT
preference, scalar instruction, GLES and input regressions plus the existing
loader. The latest Node test-runner run passed 181 cases (77 GLES +17 input +75
math +12 client-index), with separate heap/ELF/shader/branch/instruction checks; all seven Python
pipeline tests passed. These are ABI/runtime-unit checks, **not proof of playable
browser rendering**.

The [browser probe](<../../web/tests/browser_probe.mjs>) uses an already-installed
Puppeteer driver selected by `PB_BROWSER_DRIVER` and an owned Chrome instance;
no dependency/browser download occurs. Headless Chrome consistently exited after
~32 seconds even on about:blank, independent of the game or long polling. Visible
Chrome (`--headless=false`) passed a 75-second idle comparison and a real game
run through tick109. No sandbox or browser settings were changed.

That [real headful capture](<../../web/headful_runtime_report.log>) confirmed 21 ETC1
uploads sent as ETC2 on the actual GPU, six pixel uploads, linked native glyph
shaders, one presentation, **zero actual draw calls**, and an all-black canvas.
The initial scalar-XTN experiment still trapped at `0x101dac88`; this is a failed
CPU workaround, not a playable scene. The first exact-split run
[report](<../../web/block_split_runtime_report.log>) reached tick90 without errors,
with 21 actual ETC2 uploads, six pixel uploads and 288 sincos calls, but timed
out before the serializer and had zero draws. Machine load made decoding much
slower than baseline. The 12-minute [extended browser report](<../../web/block_split_extended_report.log>)
reached tick109 and passed the original packed-state block + memcpy, then trapped
at the next long block `0x101daddc` (LR also `0x101daddc`). The first native split
fix is verified in full Chromium execution; there are still zero actual draws.
The owned test browser closed cleanly. A process exit0 is not a playable result.
Both serializer copy stages now pass exact register/byte-equivalence replays.
[The subsequent full-browser report](<../../web/serializer_fixed_report.log>) verifies
all 16 splits through the real native serializer and its caller, then reaches a
new trap at guest `0x10213d70` (LR `0x1020f67c`) outside the serializer. Both
serializer fixes are now full-runtime verified. This run included a page reload
before its final boot; the final retained failure is from the later execution.
There are still zero actual draws and no playable scene. The owned browser is
closed; the new post-serialization fault is the next diagnostic target.

The raw `0x213d70..0x213f78` routine is 131 straight-line instructions reading
36 floats and producing a weighted threshold score. Isolated native stepping
passes, one long block reproduces the WASM trap, and 11 B/original-ADD/B splits
preserve all GP/Q registers, NZCV/FP state and input bytes for zeros, all-100,
alternating-threshold and NaN/Inf inputs. Expected weights are read from original
instruction immediates, not guessed. [Comparison block tests](<../../web/tests/test_native_compare_block.js>)
pass; [the proof log](<../../web/comparison_block_probe.log>) records scores 0/1000/485/295.
Those 11 splits are now installed, using only flag-preserving GPR ADD-immediates
(the helper still rejects ADDS, PC-relative instructions, branches and vector
loads/stores). Total 27 native split thunks. [Full browser validation](<../../web/comparison_fixed_report.log>)
now passes all prior failures, completes scene/runtime initialization and enters
map6 loading, with 58 successful native shader compilations/29 program links and
multiple presented loading frames (still zero actual draw calls). It next traps
at guest `0x10260088`, the native map-table initializer called after decoding
`6.ref.pak`. Heap high water `0x241a21b0` is within mapped limit `0x26000000`.
The map-table initializer is another 260-instruction straight-line native
routine. [Exact native tests](<../../web/tests/test_native_map_table.js>) reproduce the
long-block trap; 24 original offset-mode Q-pair-store thunks preserve every
GP/Q register, FP/NZCV state, coefficient/input bytes and the complete initialized
tables for zero, max-uint16, ramp and mixed inputs. [Proof log](<../../web/map_table_probe.log>)
records all cases. Those 24 splits are installed in the checked near-code arena
(total 51 native splits); the helper accepts only this proved Q-store form,
not arbitrary vector operations, branch/address/literal or writeback modes.
[Full-browser validation](<../../web/map_table_fixed_report.log>) now reaches tick171,
passing map-table initialization and further map decoding before trapping at
`0x1026e8d0` (triangle bounding-record construction). All prior block fixes are
full-runtime verified. That 68-instruction float min/max/metadata block now has
[eight exact scalar FP-store splits](<../../web/tests/test_native_bounding_record.js>),
validated against stepping for finite, duplicate, NaN/Inf and mixed vertices.
GP/Q/flags and every metadata/input/output byte agree. Total 59 native splits.

### Restored loader and further bridge work

[The flow audit](<WEB_FLOW_AUDIT.md>) proved the old `0x2298cc -> 0x22a37c` jump
crossed different stack frames and skipped 26 textures, six opaque map textures,
14 geometry/hull/route publications and real scratch allocations. Its paired
forced STOP concealed bad unwinding. Both hooks were removed together; original
character-initializer BL and loading TBNZ now run. Startup/scheduler fake READY=1
and unrelated BUSY writes were removed. Native loader/resource helpers own flags
again; read-only milestones remain. [Loading-flow tests](<../../web/tests/test_loading_control_flow.js>)
verify original calls/waits and no PC/SP/flag mutation from diagnostics.

More restored native workers can spawn: background stacks now map lazily in a
separate checked arena instead of aliasing UI/game stacks; bounded capacity and
allocation failures return EAGAIN without a fake thread. [Stack tests](<../../web/tests/test_thread_stacks.js>)
verify all 32 isolated slots and failure handling.

Two real native draw wrappers use client INDEX arrays despite normal VBO vertex
paths. [The client-index bridge](<../../web/client_index_bridge.js>) stages those indices
only when EAB is unbound, chains the actual draw/counter with a host-only X3 view,
and restores the current-VAO EBO in finally. Bound-EBO paths remain unchanged.
Its [12 regression cases](<../../web/tests/test_client_index_bridge.js>) pass. No speculative
client-vertex-array rewrite was made; zero draws before runtime completion is
not evidence of a rejected draw. GLES warnings now capture exact args/stack/LR
without weakening validation (a negative texture-subimage warning needs evidence).

[Bulk-memory tests](<../../web/tests/test_bulk_memory_shims.js>) cover >32MiB calloc/realloc
copying: the former silent drop/clamp was removed, sizes are bounded, memory errors
propagate, and realloc retains old allocation on invalid sizes/failure.

An [original-loader browser run](<../../web/native_loader_restored_browser.log>) reached tick 167
(passed map-table initialization, map decoding, and asset loading) before crashing
at 0x10195620 (raw 0x1955f0) where X20 is corrupted during AAsset_read calls.
A diagnostic hook captures X20 state; [x20_diag_browser.log](<../../web/x20_diag_browser.log>)
is in progress. The crash is likely from callee-saved register (X19-X28) corruption
across PLT calls to JavaScript shims that don't preserve them.

An upstream [Unicorn 2.1.4 API header](https://raw.githubusercontent.com/unicorn-engine/unicorn/2.1.4/include/unicorn/unicorn.h)
was inspected for a global TB limit; the current JS/WASM exports no uc_ctl API,
so no unadvertised runtime control or tool/config installation was attempted.

Next: capture X20 diagnostic, fix callee-saved register preservation across PLT/shim
calls, and continue toward a presented scene with responsive input.
The static server is managed at `http://127.0.0.1:8000/` while this task runs.

## 12. Current-session status (2026-11-23)

### 12.1 Playable native path found
`./play_native.sh` runs the real `.so` natively via `port/pbnative` with ANGLE and
native input. Verified full menu and in-game rendering after clicking PLAY. See
`../../README.md`. This is the fastest path to a working game on this
arm64 host; the web port below remains the browser goal.

### 12.2 Restored documented web fixes
The working tree had reverted to the old broken flow. Applied handoff §§3.1–3.3:
- `sched_yield` and its GOT slot 0x38fd90 no longer call `emu_stop()`;
- removed the code hook at raw 0x22a0ac; loading flags seeded once;
- broad `0x18bb90 -> 0x18c290` jump replaced with narrow `b 0x18be3c`, so the real
  object publication at `0x18bfbc -> 0x13d784` runs. Verified in-browser:
  global raw `0x145d618` = `0x11463278` (previously null, caused fault at
  `0x1a4644`);
- NOP'd the unavailable platform-service call at raw 0x18c158.

### 12.3 Fast headless iteration
`tests/probe_translation_block.mjs` and `tests/replay_guest_fault.mjs` reproduce
serializer faults in seconds using `oracle_dumps/web_fault_*.json`, no browser.
They proved `native-block` FAIL at guest `0x101dac7c` but `split-block` and
`one-instruction-thunks` PASS with identical GP/Q/stack/data hashes. Installed
16 verified B-thunk splits at raw `0x1dacb0..0x1daff0` in `loadElfAndRelocate()`.

### 12.4 Other web fixes
- WebP palette store at raw 0x301404 patched to `brk #0` and emulated atomically
  (`add x9,x17,#1` + `strb w8,[x26,x17]`, PC -> 0x30140c).
- Invalid-memory hook grows the heap for in-range accesses and logs exact faults.
- Allocator: invalid sizes rejected, alignment honoured, >32MiB memcpy/memset no
  longer silently dropped, errors propagate, realloc frees old block.
- `app.js`: 2D bitmap overlay now only with `?bitmapOverlay`; real OffscreenCanvas
  WebGL output is visible by default; FRAME_BITMAP generation gated likewise.
- GL diagnostics: separate arrays/elements from state calls, capped draw/swap snapshots.

### 12.5 Current web blocker
Browser run `fix3_browser.log` reaches asset loading then:
- `[worker mem fault] type=19 addr=0x99dd16fb95b6280 size=2 PC=0x10301a50` —
  `ldrh` at raw `0x301a50`-area WebP/Huffman decode with a NaN-pattern base pointer.
  Same corruption family as earlier `0xfff85a64c0d8ea58` at `0x1034554c`.
  Likely a float-ABI/shim return-value bug, not a missing mapping.
- Unicorn JS throws **plain strings** on `uc_emu_start` errors, so the worker
  logged `undefined`; fix logging with `String(e)` and dump X7/X8/X11/X16.
- After this, raw `0x301920`/`0x300ea4` `ldrh` emulation may still be needed.
- Zero real geometry draws remain the display problem once the flow completes;
  forced transition hooks at raw 0x2298cc/0x22a3a4 should be removed per §5.C.

### 12.6 Test state
`npm test`: syntax + loader pass; `test_guest_heap` and `test_bulk_memory_shims`
now pass; 7 tests still fail because they target functions absent from this
worker (`installInputShims`, `splitNativeBlockAt`, `emulate_xtn`) — stale relative
to the current bridge-based worker. Python pipeline tests unchanged.

## 13. Root cause found + input wiring (2026-11-23, later pass)

### 13.1 WebP/Huffman "NaN pointer" — solved
The `0x99dd16fb95b6280` / `0xfff85a64c0d8ea58` pointers were **not** float-ABI
corruption. `0x38f3f0` is `R_AARCH64_GLOB_DAT __stack_chk_guard`; guest code does
`ldr x21,[got]; ldr x3,[x21]`, so the slot must hold the *address* of the guard.
The worker wrote the guard *value* (`0xdeadbeefcafebabe`), so ctor 2 dereferenced
that and aborted mid-init, poisoning later WebP state. The invalid-memory hook
also used `Number(address)`, turning `0xdeadbeefcafebabe` into the misleading
`-2152411035014600` / NaN-looking value. Fixed by allocating an 8-byte guard
variable, storing the canary there, and putting its address in the GOT slot; and
by formatting fault addresses with BigInt. A/B browser logs confirm the
`0x10301a50` / `0x1034554c` faults disappeared. The BRK emulation of the WebP
add/strb pair at `0x301404` was removed (it cost ~35k JS callbacks/sec; the
instruction pair is legal in Unicorn once state is correct).

### 13.2 All 59 verified native block splits installed
`loadElfAndRelocate()` now installs the serializer (16), comparison (11 ADD-
immediates), map-table (24 Q-pair stores) and bounding-record (8 FP stores)
splits, with a safety check accepting only those four instruction forms.
Verified with `worker_fixture`: 59/59 branches installed. With fewer splits the
browser faulted at the map-table initializer `0x10260088`; with all 59 it runs
past shader compilation (58 shaders) with zero faults.
The old forced scene-transition hacks were removed: original TBNZ restored at
`0x22a0c4`, the `0x2298cc` cross-function jump and `0x22a3a4` STOP are gone, and
`0x226404`/`0x22a384` milestones are read-only. Native code now owns busy/ready.

### 13.3 Keyboard/mouse controls actually wired
`inputBridge` was created but **never used**. `POINTER`/`KEY` messages called
guest JNI wrappers with dummy objects and discarded coordinates/keycodes, and
`CANCEL_INPUT` had no worker handler. Now:
- bridge + its three GOT shims (`android_app_swap_input_buffers`,
  `clear_motion_events`, `clear_key_events`) are registered before relocations;
- `POINTER`/`KEY`/`CANCEL_INPUT`/`RESIZE` route directly into the bridge;
- `app.js` forwards resize and already sends CANCEL_INPUT on blur;
- `tests/test_input_wiring.js` guards against this regression again.
Gameplay keys still need a virtual-touch consumer: the native pump only uses
motion X/Y and the BACK key (`keyCode==4`, action UP).

### 13.4 Fast fault snapshots
`makeReplaySnapshot()` serialises GP/Q/flags + capped memory windows in the
format of `tests/replay_guest_fault.mjs`; `browser_probe.mjs --snapshot=FILE`
writes it, and `runEngineLoop` captures it at the exact fault. This turns each
browser fault into a seconds-long headless replay.

### 13.5 Native controls improved
`port/src/window.m` now has a full macOS→Android key map, repeat filtering,
Cmd-key exclusion, right-click suppression (single-pointer API), and
`PB_INPUT_TRACE=1`. `port/pbnative` rebuilt; smoke test: 240 frames @ 69 fps.

### 13.6 Long web run status (10 minutes, `long_report.log`)
With all 59 splits, the real canary GOT fix, ABS64 relocations, no WebP BRK
emulation, and no forced scene-transition hooks: **zero errors/faults**, reaches
the main-thread 3D scene (`0x10229c88`), 33 `eglSwapBuffers` presents, 29 ETC1
textures uploaded, tick ~134. However `drawStats.arrays/elements` remain 0 —
no geometry is submitted and the canvas is still black. The engine sits in
native loader/Huffman loops around raw `0x2673xx` with three background threads
active. `busy=0, READY=0` at the stall — GPU readiness never published.
Unicorn's own `emu_start` timeout **aborts WASM** (`qemu_thread_create: Not
supported`), so it cannot be used. Adding a HOOK_BLOCK watchdog is harmless.

**Key scheduler finding:** every long run with a 10M-instruction main quantum
stalled deterministically at tick ~164 (97 assets) in `emu_start(0x10267188)`
— the count limit did not terminate it. Reducing `mainSliceCount` to 1M made
tick 532 in 4 minutes with no stall. Smaller quanta keep the worker responsive
and avoid the pathological loop; total throughput is unchanged. Bulk-transfer
guards (128 MiB memcpy/memset/glBufferData) were added as well.

**HOOK_INTR hardening:** the whole interrupt handler is now wrapped in a
try/catch. A malformed guest state could make a hook callback throw a WASM OOB
which otherwise escaped and killed the slice; it is logged (capped at 10) and
the BRK is stepped past. With this the run reached tick 612 before a new fault
in VP8L decode at `0x10300bec` (corrupt Huffman base `0x5214c0fc`).

**Allocator fix:** native `malloc` (raw bump helper, no-op `free`) burned ~800 MB
of guest heap during long loads. `malloc`/`free`/`operator new,delete` are now
bounded recycling JS trampolines through `guestAlloc`/`guestFree`. Moving the
native bump seed to `0x48000000` instead broke startup (event-loop spin), so
that experiment was reverted.

**Decoder bypass diagnostic:** `?skipHuffman=1` patches the two call sites
(0x3001d0/0x3002a4) of the Huffman helper at 0x3009b0 to `mov w0,#0`. It reaches
tick 2398 but opens only one asset — the decoder is essential, not optional.

**Fault snapshots now auto-post:** the worker posts `FAULT_SNAPSHOT` from the
first `runEngineLoop` catch, so `browser_probe.mjs` saves it without a slow
EVAL round-trip. This enables seconds-long headless replay of each new fault.

**Deep corruption (2026-11-27):** a write-watch hook found repeated all-ones
writes (`0xffffffff`) to stack/heap, and a long run ended with the *game thread PC
inside .bss* (`0x1156c000`) — the guest branched to a data address and spun for
29k ticks. This is a corrupt function pointer in game state, upstream of every
individual fault patched so far. It is not a single instruction or shim bug.
Further emulator patching is unlikely to help; translating the engine to WASM
(`WASM_TRANSLATION_HISTORY.md`) is the cleaner path. That path now has a working
CFG translator and a translated JNI_OnLoad boot probe — see the status update
at the end of `WASM_TRANSLATION_HISTORY.md`.

**VP8L fault — current best fix (2026-11-23 late):** REA/objdump analysis showed
the "corrupt Huffman pointers" were valid grown-heap addresses and the same
trap occurs on all three threads, including an idle one. It is a Unicorn WASM
internal failure on register-offset `LDRH` inside the VP8L Huffman helper
(raw `0x300000..0x301e70`), aggravated by runaway bump allocation. Fixes:
- guest heap hard-capped at 0x40000000 (no 2 GiB WASM cliff);
- raw malloc/free helper addresses (`0x71000080/0x710000b0`) turned into BRK
  trampolines that call bounded recycling `guestAlloc`/`guestFree`, catching
  GOT slots still bound to the bump helper;
- 46 register-offset `LDRH` instructions in the VP8L range patched to BRK and
  emulated atomically in JS (`webpLoadMap` in HOOK_INTR).
A 12-minute run reached **tick 570 with zero faults** (vs a hard wall at 612
before) but probe screenshot/EVAL timeouts end runs before the scene appears.
With only `0x300ad0` patched the run is faster but still faults at 612, so all
six sites are required. Throughput is now the binding constraint: ~48 assets in
12 min because each emulated BRK costs a JS round-trip. A production fix should
replace the six BRK sites with native ARM64 helper trampolines or a
WASM-compiled decoder, not JS callbacks.
