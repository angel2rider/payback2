# Scene build and instrumentation verification — 2026-12-05

## Claim

The normal static-scene builder again produces a V8-valid, noninstrumented `scene.wasm` from the pinned local engine. Diagnostic coverage/watch artifacts remain available to probes but are refused by the normal runtime unless explicitly allowed.

## Scope and artifact identity

- Host: macOS on Apple Silicon; Node.js `v26.12.1`; Python `3.15.2`.
- Engine `web/engine/libpayback2.so`: SHA-256 `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`.
- Rebuilt scene: 22,185,933 bytes; SHA-256 `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`.
- Diagnostic exports in the rebuilt scene: `cov_* = 0`, `indw_* = 0`, `watch_* = 0`.
- `scene_manifest.json` records `instrumentation.instrumented = false`; PC tracing remains enabled as part of the existing scene ABI.

The previous local artifact was preserved in scratch storage before replacement. It was a coverage plus indirect-watch build (`3ff4fc9a…`, 4,808 `cov_*` and 11 `indw_*` exports), not a normal production artifact.

## Root cause and correction

Scene-ABI builds emitted five `indw_*` summary exports even when indirect-watch instrumentation was disabled. Normal modules declare 106 globals, while those exports referenced globals 1200–1204. Coverage builds masked the defect by allocating thousands of additional globals. The exports are now gated by the same configuration that allocates their storage, and export creation checks global bounds directly.

Boolean diagnostic flags now treat values such as `PB_CFG_COVER=0` as disabled. The scene manifest records the effective instrumentation configuration. Diagnostic builds also export `pb_instrumented`, including PC-ring and `FIX_FLIP` builds that do not otherwise add diagnostic globals, so the runtime guard covers those modes too.

## Evidence

All commands ran from the repository root unless noted.

| Command/check | Result |
|---|---|
| `python3 wasm_translator/build_scene.py` | PASS; V8-verified clean artifact and manifest written |
| `python3 wasm_translator/test_scene_build_modes.py -v` | 4/4 PASS; plain, false-flag, coverage, indirect-watch, address-watch, PC-ring, `FIX_FLIP` and combined layouts |
| `node --test wasm_translator/test_scene_instrumentation.mjs` | 5/5 PASS; classification, strict opt-in, bounded records and pre-guest marker rejection |
| `node wasm_translator/validate_scene_compile.mjs` | PASS, including zero diagnostic exports |
| `node wasm_translator/validate_scene_boot.mjs` | 15/15 startup checks PASS; 841/841 assets, 6,815 relocations, 9/9 constructors, five lifecycle calls and live game-thread pipe |
| `bash wasm_translator/run_all.sh` | Exit 0; full documented translator suite passed |
| `cd web && npm test` | 195/195 tests PASS, plus syntax and loader checks |

Guard controls against the previous instrumented artifact:

- Default `validate_scene_boot.mjs` refused all 4,819 diagnostic exports before guest execution, as intended.
- `PB_ALLOW_INSTRUMENTED=1` explicitly allowed the same artifact and all 15 startup checks passed, preserving the diagnostic workflow.
- Browser coverage launchers now use `?allowInstrumented=1`; normal launchers do not.
- `tools/cover/measure.sh` now uses the repository launcher and restores both the pinned scene and manifest through an exit trap. Stubbed success and failure runs both restored byte-identical files; no real coverage session was run.

The clean boot report was written to `PB_SCENE_BOOT_REPORT` in the approved OpenCode scratch directory.

## Limitations

- This is build, ABI and startup evidence, not a new headed-browser gameplay or visual-parity result.
- The build still reports 402 unsupported-instruction warnings; unsupported forms trap rather than being silently skipped. Reachable in-scope forms remain separate P1 work.
- A fresh checkout still needs the proprietary engine and extracted assets provisioned by a documented process. This local rebuild does not close the P0 clean-checkout gate.
- No real mobile device, WebKit, save-write, in-match audio or physical-controller acceptance was performed.

## Regression gate

`wasm_translator/run_all.sh` runs the build-mode and runtime-policy tests, rebuilds the scene, and executes the compile/boot validators. `validate_scene_compile.mjs` rejects diagnostic exports unless `PB_ALLOW_INSTRUMENTED=1` is explicitly set. `createSceneRuntime` applies the same default-deny policy; coverage browser launchers must opt in explicitly.
