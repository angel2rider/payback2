# Payback 2 — playable native build (Apple Silicon)

The native launcher builds `port/pbnative` on Apple Silicon. It executes `libpayback2.so` natively and uses ANGLE (Metal) for OpenGL ES.

## Run

```bash
cd /Users/thegt/Downloads/payback
./play_native.sh
```

Choose **PLAY → Campaign → Crook → One Man Army**. Dismiss **How to Play** after the text finishes, then dismiss **Tank Controls** when it appears.

Press **F8** (or **Fn+F8** on keyboards with media keys) in the match. Use **WASD** or the arrow keys to move. Hold the **right mouse button** and move the mouse to aim; use the **left mouse button** to fire, with or without aiming. **Escape**, **F8**, or switching away releases capture. Outside capture, left-click and drag use the game's on-screen controls, and **Escape** sends Back. Close the window or press **Cmd+Q** to quit. Set `PB_INPUT_TRACE=1` to log input.

`play_native.sh` sets:

- `PB_ASSETS=$PWD/web/assets` — 842 extracted asset files already in the repo (809 under `Data/`), requested by the engine with no path rewriting.
- `PB_DATA_DIR=$PWD/save_native` — writable save/data directory.
- Engine = `web/engine/libpayback2.so` — already the decrypted/PairIP-patched build (verified: `0xECF84 = sub sp,sp,#0xF0`, `.fini_array` at `0xE45C0 = bti c`, region entropy 6.66 vs 7.96 encrypted).

ANGLE is auto-discovered by `port/src/egl_shim.c` (currently resolved from the VS Code Electron `Libraries/` dir). Set `PB_ANGLE_DIR` explicitly if that changes. Optional env: `PB_HEADLESS=1` (zero-stub GL, fast logic oracle), `PB_HOLD=<seconds>`, `PB_PIX_AFTER=1` (pixel probes), `PB_TRACE_ASSET=1`.

## Verification performed (2026-11-23)

- Clean boot: 6695 relocations, 120 oracle GOT holes, 9/9 ctors, `JNI_OnLoad -> 0x10006`, game handle created, all lifecycle natives OK.
- Windowed ANGLE: EGL 1.5 Metal, 83/83 GL functions, 1920x1080 pbuffer, `makeCurrent ok`, 0 failed asset opens, 0 shader compile/link failures.
- 780 presented frames with ~17,700 `glDrawArrays` + ~8,600 `glDrawElements` calls (real geometry, not state chatter).
- Screenshots confirmed the full **PLAY / CUSTOMISE / OPTIONS / EXTRAS / HELP** menu and, after clicking PLAY, an in-game snowy town with a tank, minimap, speed/HUD, weapon and lap counter.

Minor remaining visual issues: ~80 `GL_INVALID_VALUE (0x501)` reports from `glDepthMask` / `glBindBuffer` / `glVertexAttribPointer` wrappers in `port/src/egl_shim.c` (largely mis-attributed accumulated GL errors) and occasional dark frames. The game is fully playable regardless.

The [static browser build](README.md#static-browser-build) runs the statically translated engine with WebGL2. [WEB_PORT_HANDOFF.md](WEB_PORT_HANDOFF.md) covers the separate emulator-based build.
