# Browser save-write and clean-checkout verification — 2026-12-06

## Claim

1. **Clean-checkout reproducibility (`F0.1` — `PASS (SCOPED)`):** Starting from a clean snapshot containing only tracked files plus `requirements.txt`, `wasm_translator/alias_map.json`, `wasm_translator/make_test_fixtures.py`, and the documented proprietary inputs (`web/engine/libpayback2.so`, `web/assets/`, and `web/node_modules`), `wasm_translator/build_scene.py` regenerates `symbol_map.json` and `asset_manifest.json` and builds the byte-identical clean `scene.wasm`, `wasm_translator/run_all.sh` passes, `make -C port pbnative` compiles, and `cd web && npm test` passes 195/195.
2. **Save serializer and browser round-trip (`W1.2` — `COMPLETE`; `W1.1` — `PASS (SCOPED)`):** The guest save path `0x31d0d8` (`onSaveInstanceStateNative`) → `APP_CMD_SAVE_STATE` (`0xc`, `0xed178`) → `0x1575b8` → `0x210b58` → `0x1da718` (26,744-byte serializer) → `0xef7ec` (writer) executes in the browser, updates `pbvfs:Payback.ini` and `pbvfs:Backup.sav`, and restores the changed state via `0x1eb340` after reload.

## Scope and artifact identity

- Host: Apple Silicon macOS; Node.js `v26.12.1`; Python `3.15.2`; desktop Google Chrome.
- Engine `web/engine/libpayback2.so`: SHA-256 `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`.
- Uninstrumented browser artifact `wasm_translator/scene.wasm`: 22,185,933 bytes; SHA-256 `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`.

## Root cause and changes

- **Clean-checkout build (`F0.1`):** Tracked `requirements.txt`, `wasm_translator/alias_map.json`, and `wasm_translator/make_test_fixtures.py` (which materializes the 15 synthetic `.bin` test fixtures), updated `build_scene.py` to auto-generate missing `symbol_map.json` and `asset_manifest.json`, and updated `run_all.sh`, `test_scene_build_modes.py`, `validate_scene_boot.mjs`, and `validate_scene_compile.mjs` to bootstrap missing derived inputs.
- **Save-write lifecycle (`W1.1` / `W1.2`):** Static disassembly and watched-scene probes established that the previously candidate addresses `0x1518a0` and `0x16282c` never executed (`watch_1518a0=0`, `watch_16282c=0`), and that `OPTIONS` (`0x386290`) and `CUSTOMISE` (`0x384fe8`) rely on `onSaveInstanceStateNative` (`0x31d0d8`) sending `APP_CMD_SAVE_STATE` (`0xc`) to persist pending menu edits. Added `runtime.saveState()` in `wasm_translator/scene_runtime.mjs` (plus `opts.persist` injection) and wired `visibilitychange` (`document.hidden`) and `pagehide` in `web/translated/run_v2.mjs`.

## Evidence

| Check / experiment | Result |
|---|---|
| Clean-checkout `build_scene.py` + `run_all.sh` + `make -C port pbnative` + `cd web && npm test` | PASS; rebuilt `scene.wasm` SHA-256 `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`, `pbnative` built, 195/195 JS checks |
| Watched Chrome probe (`scene_savewatch2.wasm`) | `watch_210b58` 4→5, `watch_1da718` 5→6, `watch_ef7ec` 5→6 on `f_31d0d8`; 13 bytes changed in both 26,744-byte saves; `watch_1eb340=1` on reload; OCR verified `Speed units: < KM/H >` and `Gender: < FeMaLe >` preserved |
| Production Chrome tab-switch round-trip (`scene.wasm` `6543e22b…`) | Real tab switch fired `visibilitychange(hidden)` (`saveStates=1`, 11 bytes changed in 26,744-byte `Payback.ini` and `Backup.sav`); reload preserved `Speed units: < KM/H >` and `Gender: < FeMaLe >` (verified by Vision OCR) |
| `node wasm_translator/test_scene_save_roundtrip.mjs` | 4/4 PASS: clean boot + `saveState()`, reload restore + repeated `saveState()`, corrupt-save recovery, `saves: false` opt-out |

## Limitations

- **Immediate unload/reload (`pagehide`):** When a user triggers an immediate browser reload or tab close without first backgrounding/switching tabs, browsers tear down the JS context before an async JSPI round-trip to the game thread can complete. Settings changed right before an immediate unload without a prior `visibilitychange` (`hidden`) event are not guaranteed to flush.
- **Original Android comparison and native track:** Byte-for-byte comparison against original Android APK save output for the same transition, cross-platform save interchange, and `N2.4` (native macOS `onSaveInstanceStateNative` lifecycle save round trip) remain open.
- **Clean-checkout scope:** Tested on Apple Silicon macOS with pre-cached `web/node_modules`; mobile/other hosts and offline/fresh `npm ci` are not separately proven.

## Regression gate

- `node wasm_translator/test_scene_save_roundtrip.mjs` (invoked by `wasm_translator/run_all.sh`).
