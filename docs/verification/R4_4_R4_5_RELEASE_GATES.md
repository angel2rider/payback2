# R4.4 / R4.5 release gates verification — 2026-12-10

## Claim

On this host and current working tree, the documented automated regression
suite passes end to end (R4.5, desktop-scoped), the documented build commands
rebuild both tracks from the tree as left by Wave 1, and the pinned artifacts
are reproduced byte-identically (R4.4, desktop-scoped). Nothing in this record
closes mobile hardware, the visual reference gate, or interactive gameplay.

## Scope and artifact identity

- Host: macOS 27.2.1 (26B131), Darwin 27.2.0 arm64 (Apple Silicon);
  Node v26.14.0, Python 3.15.2, Apple clang 21.0.0 (clang-2100.4.1.1).
- Tree: current working tree at repo root, including uncommitted Wave 1
  changes (see `git status --short` at run time). This is **not** a literal
  `git archive HEAD` clean-clone snapshot; that remains the F0.1 evidence
  path. Commands below are the documented setup/build/test path run in place.
- Engine `web/engine/libpayback2.so`: SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`
  (38,570,288 bytes) — matches the pinned value before and after all runs.
- Scene `wasm_translator/scene.wasm`: SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (22,185,933 bytes) — matches the pinned value before the run, after
  `run_all.sh` rebuilt it via `build_scene.py`, and at final check.
- Native runs: headless only (`PB_HEADLESS=1`); no window was opened.

## Evidence

All commands run from the repository root unless noted. Exit codes are the
real command exit codes (pipe-to-tail wrappers re-raised the pipe status).

| # | Command | Exit | Result / pass count |
|---|---|---|---|
| 1 | `bash wasm_translator/run_all.sh` | 0 | Full translator suite passed (~59 s, 5,447-line log). Rebuilds fixtures/modules, runs validators 1–21 + batch/forms/CFG scale, then `build_scene.py` and: `test_scene_build_modes.py` Ran 4 tests OK; `test_scene_instrumentation.mjs` 5/5 pass, 0 fail; `validate_scene_compile.mjs` PASS (V8-valid, 22,185,933 bytes, 0 diagnostic exports); validate_reloc ALL CHECKS PASSED; validate_bridge_browser 13/13 checks passed; validate_scene_libc ALL CHECKS PASSED; `validate_scene_boot.mjs` PASS (841/841 assets, 6,815 relocations, 9/9 constructors, 5/5 lifecycle natives, no unresolved guest call); `test_scene_save_roundtrip.mjs` 4/4; `test_music_bridge.mjs` 8/8; `test_lifecycle_recovery.mjs` 8/8 |
| 2 | `cd web && npm test` | 0 | Node test runner: 195 tests, **195 pass, 0 fail, 0 skipped**; script includes JS syntax checks and the Unicorn ELF loader check, which printed success (7 PT_LOAD segments, 3,891 R_AARCH64_RELATIVE relocations) |
| 3 | `make -C port pbnative` | 0 | Up to date as specified; additionally `make -C port clean && make -C port pbnative` rebuilt cleanly (exit 0, 254,488 bytes, 4 pre-existing warnings, no errors) |
| 4 | `PB_HEADLESS=1 port/tests/verify_native_save.sh` | 0 | NATIVE-SAVE PASS: clean write, reload + repeated save, and corrupt/truncated recovery across 3 headless boots; both files 26,744 bytes byte-identical each boot; `onSaveInstanceStateNative (0x31d0d8)` observed each boot |
| 5 | `PB_HEADLESS=1 PB_NATIVE_HOLD=8 port/tests/verify_native_audio.sh` | 0 | NATIVE-AUDIO PASS: device sink, 357 enqueues / 356 callbacks @ 42.91/s over 8.297 s, WAV 2ch/16bit/44100Hz peak 3048 (-20.6 dBFS), renderer alive (400 draws), and bidirectional gate (`PB_AUDIO=0` produces no PCM) |
| 6 | `git diff --check` | 0 | No whitespace errors (checked before and after the suite runs) |
| 7 | `shasum -a 256 wasm_translator/scene.wasm web/engine/libpayback2.so` | 0 | Both hashes equal the pinned values listed under Scope, before and after `run_all.sh` rebuilt `scene.wasm` |

## Limitations

- **Desktop-scoped only.** No mobile hardware (Android Chrome / iOS Safari),
  WebKit, physical touch/gamepad, or low-end-device measurement was performed;
  emulation/synthetic results do not close M3.x.
- **Visual reference gate not passed.** `web/translated/acceptance.mjs`
  (W1.7, BLOCKED on approved references) was not run as a pass here and must
  not be weakened to green.
- **No interactive gameplay.** All native runs were headless by requirement;
  headed Chrome/native play (Campaign → Crook → One Man Army) is outside this
  automated evidence.
- **Not a literal fresh clone.** The tree contained uncommitted Wave 1 work;
  a tracked-files-only `git archive` snapshot plus documented proprietary
  inputs (engine + assets) and uncached `npm ci` were not re-tested here.
  R4.4 `COMPLETE` (playable on *each* target from a fresh checkout) is
  therefore not claimed.
- Save-byte comparison against original Android output, immediate-unload
  (`pagehide`) save, in-match/speaker audio audibility, and long-session
  stability remain open per PLAN.md and are not proven by these gates.

## Regression gate

Re-run gates 1–6 above from the repo root (native gates with
`PB_HEADLESS=1`), then re-check gate 7 hashes. Any non-zero exit, pass-count
drop (195 web tests; 4/4, 5/5, 4/4, 8/8, 8/8 in `run_all.sh` scene tests), or
pinned-hash drift is a regression and must block a status promotion.

## Suggested status labels (for parent to apply)

- **R4.4 Clean-clone end-to-end: `PASS (SCOPED)`** — desktop path only:
  documented build/test commands succeed in-tree and reproduce pinned
  artifacts; mobile targets and a literal tracked-only fresh clone remain
  outside the proven scope. Not `COMPLETE`.
- **R4.5 Regression suite covers claimed behaviour: `PASS (SCOPED)`** —
  the full automated suite above passes reproducibly on this host/tree and
  every gate is a repeatable command; `COMPLETE` would additionally require
  an audit that every `COMPLETE` item links its gate and closure of the
  out-of-scope items listed under Limitations.