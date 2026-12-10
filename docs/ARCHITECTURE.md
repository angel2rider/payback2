# Architecture

This document describes the current implementation. Historical designs and superseded approaches live under [research](research/README.md).

## Execution tracks

```text
Original Android ARM64 engine (libpayback2.so)
              |
       guest ABI contract
          /       \
         /         \
Native macOS       Static browser port
ARM64 execution    AArch64 -> WebAssembly
         |         |
port/src shims     wasm_translator runtime + JS shims
ANGLE / Metal      WebGL2 + browser APIs
CoreAudio          Web Audio / AudioWorklet
         \         /
          shared game behaviour
```

The native track executes the ARM64 engine directly on Apple Silicon. The browser track uses the ahead-of-time translator in `wasm_translator/` to emit `scene.wasm`, then supplies the guest runtime contracts through JavaScript modules. They are separate host implementations of the same guest engine, not separate game rewrites.

## Important directories

| Path | Responsibility |
|---|---|
| `port/src/` | Native macOS host, Android/JNI compatibility, EGL/GLES, input, audio and platform shims |
| `port/tests/` | Native acceptance and regression gates |
| `wasm_translator/` | ELF/AArch64 decoding and translation, WASM emission, runtime, thread/asset/audio/OpenSL shims and boot validation |
| `web/translated/` | Current static browser launcher, controls, acceptance harnesses and browser runtime integration |
| `web/` | Browser host, legacy/emulator path, assets, GLES/input bridges and tests |
| `web/assets/` | Extracted game assets consumed by the ports |
| `save_native/` | Native writable game data/save directory |
| `tools/cover/` | Runtime coverage collection and evidence-based uncovered-function triage |
| `docs/` | Current project docs, durable references, research archive and verification records |

## Runtime boundaries

### Guest execution and ABI

The engine expects Android/Bionic, JNI, GameActivity, EGL/GLES, asset, thread/synchronization, and OpenSL-style interfaces. A host shim must match the guest's actual calling pattern and data layout. The original engine is stripped, so ABI recovery is supported by static disassembly, runtime traces, and native/original behaviour comparisons.

### Graphics

The native path uses ANGLE over Metal. The browser path exposes the required GLES-like calls through the browser graphics bridge and WebGL2. Preserve GLES state semantics and resource lifetime; a successful draw call count alone does not prove correct pixels. Visual acceptance should use approved reference captures and scene-specific checks.

### Assets and persistence

Assets are served from the checked-in extracted asset set. The engine reads `Backup.sav` / `Payback.ini` at boot (`0x1eb340`) and persists 26,744-byte saves via `0x210b58` → `0x1da718` → `0xef7ec` into `localStorage` (`pbvfs:*`). Browser settings/customisation edits flush through `onSaveInstanceStateNative` (`0x31d0d8`) on `visibilitychange` (`hidden`) and best-effort `pagehide`. Read/write round-trip is verified in desktop Chrome and Node, while immediate unload without prior tab-hide, Android byte-for-byte comparison, and native `N2.4` remain open.

### Audio

The native path has an OpenSL-compatible queue feeding CoreAudio. The browser path models the engine's OpenSL queue and sends PCM through an AudioWorklet. The transport is measured end-to-end, but browser in-match music is currently silent; do not mark browser audio complete until actual in-match output is verified.

### Input

Native keyboard/mouse and browser keyboard/mouse/touch/gamepad are adapters into the game's input/control path. Browser gamepad and touch acceptance currently use synthetic/emulated environments; real hardware remains a separate gate.

## Current browser build flow

1. `wasm_translator/build_scene.py` builds the static scene from the engine and translation/runtime sources.
2. `wasm_translator/validate_scene_boot.mjs` validates the boot/lifecycle path.
3. `web/translated/` serves the scene, asset manifest, controls, and runtime.
4. Browser acceptance harnesses exercise menu flow, match entry, graphics, input, and device emulation.

Do not treat `web/`'s older emulator-based implementation as the current static browser architecture. It remains useful for legacy experiments and comparative tests.

## Coverage terminology

- **Instruction-form coverage:** whether instruction encodings/forms in the binary are supported by the translator. The historical report recorded 98.66% over its measured instruction inventory; regenerate before quoting it as current.
- **Dynamic execution coverage:** which translated guest instructions were executed by a particular measured session. `tools/cover/bucket_report.md` records a 35.8% baseline (241,824 / 675,875) for its captured sessions.
- **Feature parity:** whether user-visible and platform behaviours match the original. This is the completion criterion in the roadmap.

These are different metrics. Neither translation-form coverage nor dynamic coverage is a project completion percentage.
