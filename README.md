# Payback 2 — Native + Web Port

> [!IMPORTANT]
> **Apple Silicon:** run `./play_native.sh`. It builds the native launcher and runs the ARM64 engine through ANGLE (Metal). Click **PLAY** to start. In a match, press **F8** to capture the mouse. Use **WASD** or the arrow keys to move, hold **right-click** and move the mouse to aim, and **left-click** to fire. Press **Escape** to release capture. See [native launch details](PAYBACK_NATIVE_PLAYABLE.md).

## Static browser build

Serve the repository root and open [the static launcher](http://127.0.0.1:8011/web/translated/) in a recent Chrome with WebGL2 and WebAssembly JavaScript Promise Integration (JSPI):

```bash
python3 -m http.server 8011 --bind 127.0.0.1
```

The launcher runs the statically translated `wasm_translator/scene.wasm` with WebGL2 and the local 841-asset manifest. To rebuild and verify startup, run these commands from the repository root with Python (Capstone and pyelftools) and a JSPI-capable Node.js:

```bash
python3 wasm_translator/build_scene.py
node wasm_translator/validate_scene_boot.mjs
```

In desktop Chrome, open **PLAY → Campaign → Crook → One Man Army**. Dismiss **How to Play** after the text finishes and **Tank Controls** when it appears. Click **Enable mouse + WASD** for the same controls as the native build: WASD or arrow keys to move, hold right-click and move the mouse to aim, and left-click to fire. Press **Escape** to release capture. You can also press and drag the on-screen D-pad at bottom left.

The static build fixes stretched characters by correctly sign-extending the packed rotations used for their inverse-bind poses. The rebuilt `scene.wasm` (SHA-256 `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`) passed all 15 strict startup checks with 841 local assets. Headed Chrome captures show intact characters in the Brawl flyby and during the match.

Android Chrome and iPhone Safari gameplay remain untested on devices. A visible macOS WKWebView reached a fresh menu; that check covered WebKit startup on desktop. The browser build uses a fixed 384 MiB Wasm memory and prefetches about 107 MiB of assets. Serve it over HTTPS when opening from another device so the Web Crypto integrity checks work.

See `WEB_PORT_HANDOFF.md` for the history of the separate emulator-based browser build.

A cross-platform web port of *Payback 2: The Battle Sandbox*, executing the game engine in the browser via **WebAssembly (WASM)**, modern web graphics (**WebGPU / WebGL2**), and the **Web Audio API**.

---

## 1. Project Overview & Plan Transition

> [!IMPORTANT]
> **Direction Change:** The project previously focused on a native macOS (Apple Silicon ARM64) harness (`pbnative`). Per updated project goals, development has pivoted to a **universal Web build** running in modern browsers. All reverse-engineered ABI shims, oracle-recovered GOT mappings, and asset decoders developed during the native phase are being migrated to the WebAssembly runtime.

The target binary is `lib/arm64-v8a/libpayback2.so` (version 2.106.16, versionCode 178), an AArch64 ELF engine developed by Apex Designs.

### Architecture Comparison

| Subsystem | Original Android Target | Prior Native macOS Port | **Target Web Port (WASM + WebGPU)** |
|---|---|---|---|
| **CPU / Execution** | ARM64 CPU (Android Bionic) | Native ARM64 execution (Darwin) | **WebAssembly (WASM)** (Emscripten AArch64 execution engine / static binary translation) |
| **Graphics** | OpenGL ES 2.0 (EGL) | ANGLE (Metal) + CALayer | **WebGPU** (with WebGL2 fallback) on `<canvas>` |
| **Audio** | OpenSL ES (PCM buffer queue) | Silent stub / CoreAudio | **Web Audio API** (`AudioContext` / `AudioWorklet`) |
| **Asset Storage** | Android `AAssetManager` / APK | Local filesystem (`PB_ASSETS`) | **Virtual File System (VFS)** / `fetch` + IndexedDB cache |
| **Input** | Android `MotionEvent` / `KeyEvent` | macOS NSEvent translation | **HTML5 Pointer Events & Keyboard Events** |
| **OS / Runtime** | Android Game SDK / NDK | Custom C shims (`port/src`) | **Emscripten / JavaScript C-WASM shims** |

---

## 2. Heavy Utilization of MuMu Emulator as Ground-Truth Oracle

To ensure 100% accuracy during web porting, a live instance of the **MuMu Android Emulator** (running Android 12, ARM64 on `127.0.0.1:16384`) serves as the active ground-truth oracle:

```
┌─────────────────────────────────┐          ┌───────────────────────────────────┐
│     Live MuMu Emulator          │          │        Target Web Build           │
│  (Android 12 · ARM64 · Root)   │          │     (Browser WASM + WebGPU)       │
│                                 │          │                                   │
│  • Memory dumping & validation  │          │  • Virtualized guest memory       │
│  • Asset decryption (AAsset_*)  │ ───────> │  • Decrypted assets in VFS        │
│  • JNI call sequence tracing   │          │  • High-fidelity JNI JS stubs     │
│  • Shader & texture capture     │          │  • WebGPU / WGSL pipelines        │
│  • OpenSL buffer profiling      │          │  • Web Audio Worklet sink         │
└─────────────────────────────────┘          └───────────────────────────────────┘
```

### Oracle Workflows
1. **Live State Extraction**: Extract decrypted text segments, BSS arenas, and runtime configuration straight from the live process memory using root ADB.
2. **Asset Capture**: Intercept proprietary asset decoders (`.amct` textures, `.ama` models, `.IAP` text/script packs) at runtime.
3. **Trace Reconciliation**: Compare JNI lifecycle event sequences, audio buffer cadence, and frame draws between MuMu and the Web runtime.

---

## 3. Web Architecture & Implementation Plan

### Phase 1: Web Scaffolding & Virtual Asset Server
- Modern web frontend (`index.html`, responsive canvas container, loading UI).
- Browser VFS mounting the 854 extracted and decrypted assets.
- Web Worker architecture to run the engine off the main UI thread.

### Phase 2: WebAssembly Execution Core
- Compile the runtime shims (`android_shim`, `jni_env`, `egl_shim`, `opensles_shim`) using Emscripten.
- AArch64 execution layer in WASM to drive `libpayback2.so` without native host dependency.
- Wire JNI environment to JavaScript bindings.

### Phase 3: WebGPU & WebGL2 Graphics Pipeline
- Bridge the engine's 83 OpenGL ES 2.0 draw calls and shaders to **WebGPU** (or WebGL2).
- Texture format translation (ETC1/RGBA to WebGPU compatible formats).
- Framebuffer presentation to the web canvas.

### Phase 4: Web Audio & Input Integration
- OpenSL ES buffer queue emulation via `AudioWorkletNode`.
- Mouse, touch, keyboard, and Gamepad API mappings to Android `AInputEvent`.

---

## 4. Key Documentation Links

* [PAYBACK2_ANALYSIS_REPORT.md](file:///Users/thegt/Downloads/payback/PAYBACK2_ANALYSIS_REPORT.md) — Complete APK architecture, security analysis, and static inspection report.
* [NATIVE_PORT_HANDOFF.md](file:///Users/thegt/Downloads/payback/NATIVE_PORT_HANDOFF.md) — Technical details of engine internals, thread models, JNI anchors, and recovered GOT slots.
* [SHIM_MANIFEST.md](file:///Users/thegt/Downloads/payback/SHIM_MANIFEST.md) — Census of 268 Android/libc symbols required by the engine.
