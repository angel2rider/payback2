# N2.3 native audio contract, headless verification — 2026-12-07

## Claim

The native audio contract gate passes with **no window**: `PB_HEADLESS=1` keeps
ANGLE and the GL entry points alive through an offscreen pbuffer, so the engine
reaches OpenSL and produces real non-silent PCM.

## Scope and artifact identity

- Host: Apple Silicon macOS, Apple clang 21.0.0, GNU Make 3.81.
- Engine `web/engine/libpayback2.so`: SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`.
- Run: `PB_HEADLESS=1 PB_NATIVE_HOLD=8 port/tests/verify_native_audio.sh`
  (window creation is skipped; `pb_window_publish` is a no-op without one).
- Assets: `web/assets`.

## Root cause and change

`PB_HEADLESS` previously made `pb_shim_install_egl` keep zero EGL/GL stubs, so
`eglMakeCurrent` failed and the engine never reached audio init. The surface
path is already an offscreen pbuffer (`w_eglCreateWindowSurface` ignores the
window handle), so:

- `port/src/egl_shim.c`: under `PB_HEADLESS`, load ANGLE normally instead of
  returning early; the only difference is that no Cocoa window exists.
- `w_eglCreateWindowSurface`: fall back to 1920x1080 when no window provides the
  framebuffer size.

Windowed behaviour is unchanged (window dimensions are always positive there).

## Evidence

| Check | Result |
|---|---|
| `make -C port pbnative` | exit 0 |
| WAV capture | PASS: 2 ch, 16 bit, 44100 Hz, 8.15 s, peak 3048 (-20.6 dBFS), RMS 523.0, 217/351 non-silent blocks |
| Completion cadence | PASS: 351 blocks -> 43.1 callbacks/s |
| Loop counters | PASS: 350 callbacks drove 351 re-enqueues at 42.48/s over 8.24 s, dropped 0 |
| Render loop survives guest re-entry | PASS: 400 draws |
| Bidirectional negative (`PB_AUDIO=0`) | PASS: no playback, no PCM |

## Limitations

- The gate proves the audio contract and real PCM production, not in-match audio
  correctness (headless mode has no input to enter a match).
- No real-device validation; mobile gates remain open.
- `PB_HEADLESS` has no window, so visual/GL presentation is not exercised.

## Regression gate

`PB_HEADLESS=1 PB_NATIVE_HOLD=8 port/tests/verify_native_audio.sh` must exit 0
with the PASS lines above.
