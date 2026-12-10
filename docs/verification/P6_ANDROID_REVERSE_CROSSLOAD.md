# P6 Android reverse cross-load — does original Android accept a port-generated save?

## Claim

Status: **PASS (SCOPED)** — reverse direction only, single run, menu/OPTIONS scope.

The original Android game on MuMu **accepts a port-generated clean-boot save**: with the
port save installed as both `Payback.ini` and `Backup.sav` it boots normally to the
main menu with no save-error dialog, OPTIONS shows Speed units = **KM/H**, logcat carries
no `SETTINGS_ReadSaveBuffer`, checksum, `FATAL`, `SIGSEGV`, or `SIGABRT` marker, and
Android then re-serializes the save preserving the port bytes except for **29 differing
bytes in 12 runs** (of 26,744), concentrated in the header word and the previously
identified per-save/boot volatile fields. This completes the pair with the forward
direction (port loads Android, PASS (SCOPED) in
`docs/verification/P6_ANDROID_SAVE_COMPARISON.md`); it does not prove gameplay,
a Speed units toggle round-trip, or interchangeability on real hardware.

## Scope

- Device (sole-owned for this task, ADB only, no new host window, MuMu was not
  started/stopped/killed): `127.0.0.1:5555`, product/model SM-S9180 (MuMu-emulated),
  Android 12, arm64-v8a, root shell (uid 0). Game
  `net.apex_designs.payback2` v2.106.16 (versionCode 178, userId/u0_a53), activity
  `.PaybackActivity`. The :8011 server (pid 55279) was not touched.
- Input save: the port clean-boot default from `P6_ANDROID_SAVE_COMPARISON.md`
  (`android_refs/port_saves/Payback.ini` + `Backup.sav`, 26,744 B each,
  sha256 `beec1fe2…8219d` both, header `2f000000 ad45f960`). Port artifact identity
  re-verified this run: `wasm_translator/scene.wasm` sha256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f` (unchanged).
- Route: `wm size 1920x1080` -> monkey LAUNCHER -> centre tap (960,540) to skip the
  intro video -> main menu -> held swipe at OPTIONS (1680,295) (per
  `ANDROID_MUMU_REFERENCES.md`) -> Speed units read from screencap/OCR + visual check.
  No settings value was toggled and no match was started in the reverse test.
- Scratch root: `/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/android_refs/`
  (`device_backup_before_reverse/` = pre-test device saves + restore logs,
  `device_after_reverse/` = post-run pulls, screencaps, logcat).

## Evidence

### Pre-test device state and restore point

- `wm size` before: `Physical size: 1440x2560`, no override (reset state).
- On-device saves: `u0_a53:u0_a53`, mode `0600`, SELinux
  `u:object_r:app_data_file:s0:c53,c256,c512,c768`, 26,744 B each,
  sha256 `915f31390bb29c1998dfe41467ae5600862332341e6d6a5a9dbec8c0731ecfe4` (both files,
  header `2f000000 6ae1d421`). Pulled to `device_backup_before_reverse/` before any
  change; pulled hashes matched on-device `sha256sum`. (`ls -lZ` record:
  `device_backup_before_reverse/device_ls_before.txt`.)

### Installation of the port save

Force-stop -> `adb push` to `/data/local/tmp/*.port` -> root `cp` into
`/data/user/0/net.apex_designs.payback2/files/` -> `chown u0_a53:u0_a53`,
`chmod 600`, `restorecon` (exit 0). On-device `sha256sum` after install:
`beec1fe2…8219d` for both files, exactly the pushed bytes (`push_log.txt`).

### Boot, menu, OPTIONS, logcat

- Reached the main menu (PLAY / CUSTOMISE / OPTIONS / EXTRAS / HELP, no error dialog,
  no welcome-back popup in the captured frame); coin counter showed 63.
- OPTIONS view: `Speed units: < KM/H >` (Music playlist NONE). Read by tesseract OCR
  and confirmed visually from the screencap.
- `topResumedActivity=net.apex_designs.payback2/.PaybackActivity`, game pid alive
  throughout the menu/OPTIONS visit.
- logcat (`device_after_reverse/logcat_after_reverse.txt`, 5,758 lines, cleared
  before launch): counts of `SETTINGS_ReadSaveBuffer`=0, `checksum`=0, `FATAL`=0,
  `SIGSEGV`=0, `SIGABRT`=0. The only "save" error line is
  `NemuAppNameUtil: save data to file error` from pid 11795 (the WebView sandboxed
  process, not the game pid 11613; followed by a successful retry path in the same
  emulator component) — not attributed to the game save. Recurring
  `emuglGLESv2_enc ... GL error 0x501` lines are emulator GL noise also present
  outside any save handling.

| Screencap (1920x1080, scratch only) | Bytes | sha256 | Shows |
|---|---|---|---|
| `device_after_reverse/01_launch_8s.png` | 1078659 | `75bfea138db891b890b1a3c1e1409fadea6200714abc98889ec1070b020fbf6a` | ~8 s after launch (intro video) |
| `device_after_reverse/02_after_video_tap.png` | 1738721 | `b7c979e44710713ade44b461f6d3b96313a144d542d4965a2aac90e207fa1b8b` | main menu after centre tap |
| `device_after_reverse/03_menu_before_popup_dismiss.png` | 1790166 | `c660eee9745b24e1026b6ac72821464699b177fa52da18008ae9caf048583da4` | main menu, no dialog/popup, 63 coins |
| `device_after_reverse/04_options_after_press1.png` | 1773447 | `3a9babfe75a00df6d9c9e77e4d4f239843eaa9ae2e5f144824bea8cf99bc0d33` | OPTIONS, Speed units = KM/H |
| `device_backup_before_reverse/restore_sanity_menu.png` | 1858561 | `58feea3c6cdc183721ac78cffcecef3c55459970507bc6745f2f7e5194ddcc1f` | main menu on restored native save (sanity) |

### Android re-save after loading the port save

After force-stop, on-device saves were pulled to `device_after_reverse/`:
sha256 `c7b7041557250f8c83b515f9f82b55804e09758d6ea20400a083a553c9203de7` (both files,
identical twins again), header `2f000000 ff6bc2e0`, mtime 2026-12-10 07:36:39 +0530
(during the boot/menu sequence, before any toggle — no toggle was made).
Android therefore re-serialized the save during the run rather than leaving the
pushed bytes untouched, and it preserved 26,715 of 26,744 port bytes — i.e. it did
not wholesale replace the port save with a fresh default (a fresh default vs the
pre-test device save differs by 267 bytes / 104 runs, measured this run).

Pushed port save vs Android-after (Payback.ini; Backup.sav identical diff):
**29 differing bytes, 12 runs**.

| File range | Payload range | Len | Port -> Android-after |
|---|---|---|---|
| 0x4:0x8 | header | 4 | `ad45f960` -> `ff6bc2e0` (checksum word) |
| 0xae:0xb0 | 0xa6:0xa8 | 2 | `0000` -> `5452` |
| 0xe9:0xec | 0xe1:0xe4 | 3 | `000000` -> `07123b` |
| 0x17c:0x184 | 0x174:0x17c | 8 | `6ed98c753431e508` -> `6fd88d743530e409` (+1 per byte, patterned volatile field) |
| 0x221:0x224 | 0x219:0x21c | 3 | `000000` -> `51d160` |
| 0x278:0x27a | 0x270:0x272 | 2 | `517e` -> `7d70` |
| 0x27c | 0x274 | 1 | `f6` -> `f7` |
| 0x27e:0x280 | 0x276:0x278 | 2 | `0000` -> `62be` |
| 0x2f8 | 0x2f0 | 1 | `00` -> `01` |
| 0x318 | 0x310 | 1 | `ff` -> `fe` |
| 0x1e64 | 0x1e5c | 1 | `d2` -> `d9` |
| 0x6444 | 0x643c | 1 | `f4` -> `c8` |

Most payload changes are at the known volatile offsets already catalogued in
`P6_ANDROID_SAVE_COMPARISON.md` (0xa6-0xa7, 0xe1-0xe3, 0x219-0x21b, 0x270-0x271,
0x276-0x277 — the port clean-boot zeros at 0xa6/0xe1/0x219/0x276 becoming populated
matches the earlier "first-boot zeros" observation), plus the patterned
0x174-0x17b field; the remaining single bytes at payload 0x274, 0x2f0, 0x310, 0x1e5c,
0x643c are within the previously observed boot-varying set. Nothing in the diff
indicates field corruption: every other byte, including the whole remaining
payload, is byte-identical to what the port wrote.

### Restore confirmation

1. Force-stop, backup saves copied back (`chown u0_a53:u0_a53`, `chmod 600`,
   `restorecon` exit 0); on-device sha256 verified `915f3139…1ecfe4` (both) before
   relaunch (`device_backup_before_reverse/restore_log.txt`).
2. Sanity relaunch at 1920x1080 reached the main menu (screencap above,
   `topResumedActivity=.PaybackActivity`; sanity logcat also 0 hits for
   SETTINGS/checksum/FATAL/SIGSEGV). As with any boot, that relaunch rewrote the
   volatile save bytes (on-device hash `e7b285fe…8ea0e` after the sanity run).
3. `wm size reset` -> `Physical size: 1440x2560`, no override. Backup saves copied
   back a final time (no further launch) and on-device sha256 re-verified
   `915f3139…1ecfe4` for both files, owner/mode/context as before
   (`final_restore_log.txt`). Game left force-stopped (no pid).
   Final device state is therefore exactly the pre-test saves.

## Limitations

- Single run, single port save (clean-boot default, never visited OPTIONS in the
  port), MuMu-emulated SM-S9180 on Android 12 — not real hardware, and not a sweep
  of port-save variants (e.g. toggled KM/H, mid-campaign profiles).
- Scope is boot -> menu -> OPTIONS *view*. No Speed units toggle, no match start,
  no gameplay, pause, or match-end path was exercised with the port save loaded;
  persistence of a toggle made on Android after a port load is untested.
- "Accepts" is behavioural: menu/OPTIONS render correctly, no error markers, and
  Android re-serializes preserving the port bytes. It cannot distinguish "Android
  validates the header checksum word and it passes" from "Android ignores/repairs
  the word" — the word changed on Android's own re-save (`ad45f960` -> `ff6bc2e0`)
  and its algorithm remains unknown (see the forward comparison doc).
- Speed units KM/H is what Android displayed after loading the port save; which
  payload field(s) encode it was not decoded (the forward doc's settings+0x150 test
  was negative under the payload-is-settings mapping), so this does not by itself
  prove the field was read from port bytes vs defaulted.
- The coin counter (63) showed the same value with the port save and with the
  restored native save, so it is not evidence either way about save contents.
- Exact hashes of re-saved files legitimately vary per boot (volatile fields);
  the stable claims are the acceptance behaviour and the diff *shape*.

## Regression gate

Repeat this procedure (force-stop; push a named port save (26,744 B, twins) via
`/data/local/tmp` + root `cp`, `chown u0_a53:u0_a53`, `chmod 600`, `restorecon`,
on-device sha256 = pushed sha256; `wm size 1920x1080`, monkey LAUNCHER, skip video,
menu + OPTIONS screencaps + `logcat -d`) and require: menu reached with no
save-error dialog; OPTIONS Speed units readable; 0 hits for
`SETTINGS_ReadSaveBuffer` / `checksum` / `FATAL` / `SIGSEGV` / `SIGABRT` in the
game pid range; pulled re-save is 26,744 B with `Payback.ini` == `Backup.sav` and
differs from the pushed port save only within the volatile set above (header word +
payload 0xa6-0xa7, 0xe1-0xe3, 0x174-0x17b, 0x219-0x21b, 0x270-0x277, 0x2f0, 0x310,
0x1e5c, 0x643c, allowing newly observed volatile bytes to be added with evidence);
then restore the pre-test backup, verify on-device sha256 equals the backup, sanity
menu, and `wm size reset` (`Physical size: 1440x2560`). Also keep
`node wasm_translator/test_scene_save_roundtrip.mjs` passing and
`wasm_translator/scene.wasm` sha256 `6543e22b…3189f` unless a deliberate rebuild
is recorded.

## Commands run (exit 0 unless noted)

| Command | Result |
|---|---|
| `adb shell wm size` / `ls -lZ` / `sha256sum` (pre-test state) | 1440x2560, u0_a53 0600 app_data_file, `915f3139…` |
| `adb pull` device saves -> `device_backup_before_reverse/` | hashes matched on-device |
| `am force-stop`, `logcat -c`, `adb push` port saves to `/data/local/tmp`, root cp/chown/chmod/restorecon | on-device sha256 `beec1fe2…8219d` = pushed |
| `wm size 1920x1080`, monkey LAUNCHER, tap (960,540), screencaps, held swipe OPTIONS (1680,295) | menu + OPTIONS; Speed units KM/H (OCR + visual) |
| `adb logcat -d` marker greps | SETTINGS_ReadSaveBuffer/checksum/FATAL/SIGSEGV/SIGABRT = 0 |
| force-stop, `ls -lZ`/`sha256sum`, `adb pull` -> `device_after_reverse/`, Python byte-diff | `c7b70415…`; 29 bytes / 12 runs vs pushed |
| restore backup (cp/chown/chmod/restorecon), sha256 verify, sanity relaunch + screencap, `wm size reset`, final re-restore + sha256 verify | final on-device `915f3139…1ecfe4`, 1440x2560 |
| `shasum -a 256 wasm_translator/scene.wasm` | `6543e22b…3189f` |
| `git diff --check` | see handoff |
