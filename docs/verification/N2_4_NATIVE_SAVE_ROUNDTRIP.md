# N2.4 native save round trip, headless verification - 2026-12-10

## Claim

The native port now flushes the engine's own save state on clean exit and
round-trips it headlessly: with `PB_SAVE_STATE=1`, `port/src/main.c` calls
`onSaveInstanceStateNative` (`0x31D0D8`, the same entry the browser
`saveState()` invokes) with `(env, 0, game, 0, 0, 0, 0, 0)` after the
hold/window loop. The guest writes 26,744-byte `Payback.ini` and
`Backup.sav` into `<PB_DATA_DIR>/files/`, a subsequent boot reads the
existing save back and can save again, and truncated saves recover.

## Scope and artifact identity

- Host: Apple Silicon macOS (Darwin 27.2.0 arm64), Apple clang 21.0.0.
- Engine `web/engine/libpayback2.so`: SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`.
- Runs: `PB_HEADLESS=1` always (no window is created), assets `web/assets`,
  `PB_DATA_DIR` a fresh temp dir per gate run, `PB_HOLD=4` (default in the
  save gate) per boot. `PB_TRACE_FILE=1` in the gate for the write proof.
- Data mapping: `pb_setup_data_dir` (`port/src/main.c`) maps
  `PB_DATA_DIR` to `<root>/files` (plus `obb/`, `external/`) and passes
  `<root>/files` as the files-dir jstring to `initializeNativeCode`
  (`0x31C908`). `port/src/stdio.c` passes guest `fopen` paths through
  unchanged, so the engine's own `"<files>/Backup.sav"` / `"Payback.ini"`
  opens land directly under `PB_DATA_DIR/files/` (log: `[data] files dir .../files`).

## Root cause and change

No native caller invoked `0x31D0D8`: `main.c` drove only
`onStartNative`/`onResumeNative`/`onWindowFocusChangedNative`/
`onSurfaceCreatedNative`/`onSurfaceChangedNative`, and exited without a
save flush. The engine still auto-wrote a default save during early boot
when none existed, which masked the missing explicit-save wiring.

- `port/src/main.c`: after the headless hold / window loop, if
  `PB_SAVE_STATE` is set and not `"0"`, call
  `pb_call8(PB.base + 0x31D0D8, env, 0, game, 0,0,0,0,0)`, log
  `[save] onSaveInstanceStateNative (0x31d0d8) -> <ret>`, then wait 1 s
  for the game thread to consume `APP_CMD_SAVE_STATE`. Default behaviour
  without the env var is unchanged.
- `port/tests/verify_native_save.sh`: new 3-boot headless gate (below).

## Evidence

| Check | Result |
|---|---|
| `make -C port pbnative` | exit 0 |
| `PB_HEADLESS=1 port/tests/verify_native_save.sh` (run twice) | exit 0 both times. Boot 1 (clean dir): both files 26,744 bytes, byte-identical, `[save] ... -> 0` with successful `fopen "wb"` for both files within 20 log lines before it. Boot 2 (same dir): existing `Backup.sav` opened `fopen "rb" -> 0x2048a6380`, files stay 26,744 bytes/identical, repeated explicit save `-> 0`. Boot 3 (37-byte `0xa5` ini / 19-byte `0x5a` sav seeded): exit 0, no crash markers, both files rewritten at 26,744 bytes via explicit save. |
| `PB_HEADLESS=1 PB_NATIVE_HOLD=8 port/tests/verify_native_audio.sh` | exit 0: device sink, 358 callbacks at 42.90/s, 359 enqueues, 400 draws; `PB_AUDIO=0` negative still clean. |
| Manual attribution probe (`PB_HOLD=4`, `PB_TRACE_FILE=1`) | Without `PB_SAVE_STATE`: 4 `Backup.sav "wb"` opens (early auto-writes), no `[save]` line. With it: 5, the extra `Backup.sav`+`Payback.ini` wb pair landing immediately before `[save] onSaveInstanceStateNative (0x31d0d8) -> 0`. |
| Manual boot1->boot2 byte diff | Saves differ in only 4 of 26,744 bytes (offsets 4, 632, 7236, 7780; volatile counters), `Payback.ini` == `Backup.sav` after each boot. Observed, not asserted by the gate. |

## Limitations

- **No changed-settings proof on the native track.** The gate makes no UI
  input headlessly, so unlike the Chrome W1.1 proof (OPTIONS edits:
  speed units / gender surviving reload) this does not prove a *pending
  menu edit* persists. It proves the engine's serializer output is
  written by the explicit entry, read back on reload, re-saved, and
  recovered after corruption - the same scope as the Node browser gate
  `wasm_translator/test_scene_save_roundtrip.mjs`. A single-byte flip
  probe of the (obfuscated) save did not persist (output reverted apart
  from the volatile bytes), so ciphertext flips are not a settings
  mutation method.
- **Explicit trigger only.** Saving happens on clean exit only when
  `PB_SAVE_STATE` is set (not `"0"`); there is no signal handler and no
  automatic save on window close without the env var.
- **Fixed 1 s flush wait**, not a completion handshake from the game
  thread. In observed runs the wb writes land during the `0x31D0D8` call,
  and the gate asserts that ordering, so a regression would fail loudly;
  a slower/stressed host could still race the wait.
- Save bytes are not run-to-run deterministic (volatile bytes above);
  Android/original save-byte comparison and cross-platform interchange
  remain open, as on the browser track.
- Headless offscreen rendering only (`PB_HEADLESS=1`); no window,
  visual or interactive verification is claimed from this gate.

## Regression gate

`PB_HEADLESS=1 port/tests/verify_native_save.sh` must exit 0 with the
PASS lines above (clean write, reload + repeated save, corrupt
recovery), and
`PB_HEADLESS=1 PB_NATIVE_HOLD=8 port/tests/verify_native_audio.sh`
must stay green.

Suggested N2.4 status: **PASS (SCOPED)** - native write/reload/repeat/
corrupt-recovery proven headlessly; a real settings-change round trip
on the native track remains open.