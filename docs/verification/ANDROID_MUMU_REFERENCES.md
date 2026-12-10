# Android (MuMu) reference captures — Payback 2

## Claim

Status: `PASS (SCOPED)` — on the single MuMu Android device/config below, the
reference APK set installed, launched, and was navigated by ADB only to the
main menu, OPTIONS (with a Speed-units toggle), and a CROOK "ONE MAN ARMY"
Brawl match; 11 reference PNGs (1920x1080) and before/after save snapshots
were captured to the scratch directory. This proves only that capture route
on this emulator config. It does not prove gameplay behaviour, rendering
equivalence with the port, or anything on physical hardware.

## Scope

- Host/device: MuMu emulator, serial `127.0.0.1:5555`, model `SM-S9180`,
  Android 12 / SDK 32, ABI `arm64-v8a`. ADB `/opt/homebrew/bin/adb`, always
  `adb -s 127.0.0.1:5555`. No new host windows were opened; the pre-existing
  `:8011` server was not touched.
- Guest: `net.apex_designs.payback2` versionName `2.106.16`, versionCode `178`
  (from `dumpsys package`), firstInstall `2026-12-10 07:21:21` (device clock).
- Display: physical `1440x2560`, density `360` (unchanged). Capture override
  `wm size 1920x1080` set before captures and restored with `wm size reset`
  afterwards (verified: `Physical size: 1440x2560`, density `360`).
- APKs installed (sha256, from repo `extracted_apkm/`):
  - `base.apk` (156,463,569 bytes) `d913eca7debecd4a636ef110d52597200101fb60b24ab996b66a33f038ef493f`
  - `split_config.arm64_v8a.apk` (40,395,867) `b879de0cb0034ff25e36b0f004846cfc89b489d1705fe1b9287cd4a0248f3987`
  - `split_config.xhdpi.apk` (164,811) `f3b50ef8a5ae72f9bd5caceb7bb26464f7614022b6fa14f68387f33428539a4f`
  - `split_config.en.apk` (45,465) `0325e344cc65beb60a99810979ed858a00a7a03ce920e31f8a2bea34c27604c3`
  - The `xhdpi` split was accepted at density 360; no extra splits were demanded.

## Evidence

### Install and launch

- Install: `adb -s 127.0.0.1:5555 install-multiple extracted_apkm/base.apk extracted_apkm/split_config.arm64_v8a.apk extracted_apkm/split_config.xhdpi.apk extracted_apkm/split_config.en.apk` -> `Success`, exit `0`.
- `pm path` listed base + arm64_v8a/en/xhdpi splits under
  `/data/app/~~viD34HvNsiBHfPev55pJiw==/net.apex_designs.payback2-KjO9ftS15_TjASRho9vkmA==/`.
- Launch: `monkey -p net.apex_designs.payback2 -c android.intent.category.LAUNCHER 1` exit `0` ("Events injected: 1"). Activity poll (2 s x 15):
  `.PaybackActivity` -> `.VideoPlayerActivity` (intro video) -> after centre tap
  `(960,540)` back to `.PaybackActivity`. The `VideoView` bounds from
  `uiautomator dump` were `[96,0][1824,1080]`, justifying the centre tap; the
  GL menu itself exposes no Android-view nodes (single full-screen `View`),
  so menu navigation below used coordinate presses justified by screenshot
  OCR (`tesseract --psm 11` TSV word boxes) and image inspection.
- No permission dialog blocked progress and no `pm grant` was needed.
- Navigation that worked: held presses `input swipe X Y X Y 200` (plain
  `input tap` at OPTIONS `(1680,295)` twice produced no transition — see
  Limitations). Route: dismiss welcome-back popup (tap outside it at
  `(200,200)` after a centre tap `(960,600)` did not dismiss) -> OPTIONS
  `(1680,295)` -> Speed units value `(1745,545)` toggled MPH -> KM/H ->
  BACK (`keyevent 4`) -> PLAY `(1740,104)` -> CAMPAIGN `(1650,95)` ->
  CROOK `(1700,95)` -> ONE MAN ARMY `(1480,140)` -> match starts directly.

### Captures (scratch only; not copied into the repo)

Directory: `/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/android_refs/`
(via `adb exec-out screencap -p`, each exit 0). Intermediate/failed-try frames
and `uiautomator` XML dumps are under `intermediates/` in the same directory.

| File | Dimensions | Bytes | sha256 | Content |
|---|---|---|---|---|
| `01_splash_video_initial.png` | 1920x1080 | 572391 | `a1ead3e130bf96879b660b341722e388884dd253949084be71609adb3a3f3355` | Intro video (`VideoPlayerActivity`) frame, captured before skip |
| `02_after_tap_video.png` | 1920x1080 | 55961 | `0522bed47c0e0c176b4d27486d84bc4a0ffc67e77a9d23c61a227f4c511ca0d1` | PAYBACK logo splash immediately after centre tap skipped video |
| `03_mainmenu_welcome_popup.png` | 1920x1080 | 1199269 | `570c306aac11541cf9e02eb915663fa86af88cfbe38afa88a94110d06f5d3fde` | Main menu with Google welcome-back / coins popup overlay |
| `06_main_menu.png` | 1920x1080 | 1563596 | `7fd21c7a510b0a3bd1a97213a47a0a6fc23990f0985acefa78fcb1dc374a0af3` | Main menu (PLAY/CUSTOMISE/OPTIONS/extras/HELP), popup dismissed |
| `10_options.png` | 1920x1080 | 1569927 | `d89b32910d39cfab824f33a7b2db5784a1235a9815274bc83a0d4e56f5d0f7ef` | OPTIONS submenu, Speed units = MPH (before toggle) |
| `11_options_kmh_after.png` | 1920x1080 | 1816344 | `69d1843bc7d2a7063176619adeb7626cffbe26707283d1b0b98d74475f515ffc` | OPTIONS submenu after toggle, Speed units = KM/H |
| `13_play_menu.png` | 1920x1080 | 1845927 | `614de08b2cc86ec2582e844402e96c73a8493e05d960d274b06f40dbdda27e99` | PLAY submenu (campaign/story/multiplayer/challenges/custom) |
| `14_campaign.png` | 1920x1080 | 1991314 | `de7094c0275184b92a5c2bf8a0763cc020e5afadcaf982db0a907238bf70c1b3` | CAMPAIGN branches (crook unlocked; others locked) |
| `15_crook_missions.png` | 1920x1080 | 2240620 | `04e064e28d98d22ec2ed9ea2c47d79e58804bbfeb797ad5911bbf94221d083ac` | CROOK mission list (ONE MAN ARMY first) |
| `16_match_entry_onemanarmy.png` | 1920x1080 | 2954485 | `e1201d1219edf240d1d94f99ed8cf28e8592c5d0c25c8e9544319eb89ce5bd28` | Match entry/gameplay intro: Brawl - Kill your opponents (fence view) |
| `17_gameplay_brawl_5s.png` | 1920x1080 | 3042607 | `f3039b021fd59510efbc9ec0281c4d2667e191276f5c140312406e2331872ba7` | Gameplay ~5s later: tank rear view, minimap, Pistol, 0 km/h, 1st/16, 2:42 |

### Saves (root shell; `adb root` -> already root, uid 0)

No `Resume_.sav`, `_Resume_.sav`, `Retry.sav`, `Slot*.ini` or
`receivedURL.dat` existed in the app files dir either before or after the
toggle/match start. Found and pulled with `exec-out cat` from
`/data/user/0/net.apex_designs.payback2/files/`:

| Snapshot | Device path | Bytes | sha256 |
|---|---|---|---|
| before (in OPTIONS, MPH) | `files/Payback.ini` | 26744 | `8b131cf30bdb008511852db96b659475384960f40074ec2ab437d63f805b6a1d` |
| before | `files/Backup.sav` | 26744 | `8b131cf30bdb008511852db96b659475384960f40074ec2ab437d63f805b6a1d` |
| before | `files/.bak` | 0 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| after (KM/H, match running) | `files/Payback.ini` | 26744 | `aee946a56042ef8cb43dd97c8851ea1b6ac91d71627607c5b68473fd109600a4` |
| after | `files/Backup.sav` | 26744 | `aee946a56042ef8cb43dd97c8851ea1b6ac91d71627607c5b68473fd109600a4` |
| after | `files/.bak` | 0 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |

Pulled copies: `.../android_refs/saves_before/` and `.../saves_after/`
(on-device `sha256sum` agreed with local hashes). `Payback.ini` and
`Backup.sav` were byte-identical to each other in both snapshots;
`cmp -l` before-vs-after on `Payback.ini` = 19 differing bytes. Crucially,
the on-device hash/mtime did **not** change on toggle or on BACK to the main
menu (mtime stayed at first-boot save time); it changed only after match
start, and the gameplay HUD then showed `0 km/h`, corroborating that the
KM/H setting was persisted by then.

Android vs port note: on Android both files are 26,744-byte binary blobs
(not plaintext INI) and identical twins at each snapshot — the same size
the port's save round-trip expects (`EXPECTED_SAVE_BYTES` 26744 in
`wasm_translator/test_scene_save_roundtrip.mjs`, and
`docs/verification/SAVE_WRITE_ROUNDTRIP.md` records 11 changed bytes for a
tab-switch save vs 19 here for toggle+match-start). Byte-level equivalence
with any given port save was not asserted here.

### Repo integrity after the run

- `shasum -a 256 wasm_translator/scene.wasm` =
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f` (unchanged).
- `git diff --check` exit `0` (checked before adding this file; re-checked after).
- Only this file was created in the repo by this task. No source, PLAN or
  roadmap edits; no commit/push.

## Limitations

- MuMu emulator (serial `127.0.0.1:5555`), not a physical SM-S9180: GPU,
  timing, input and density behaviour may differ from hardware.
- Plain `input tap` failed twice on the OPTIONS menu item while a 200 ms
  held `input swipe` at the same coordinates succeeded; the exact cause
  (frame timing vs press duration) was not isolated.
- Main-menu/match backgrounds are animated, so repeat captures will not be
  byte-identical; hashes above identify this run's frames only.
- Save persistence timing was observed (unchanged on toggle/BACK, changed
  at match start) but not traced in the guest binary; which of the 19
  differing bytes encode Speed units vs match-start state was not decoded.
- CROOK progress read `0/24` and campaign `5/243` stars on this fresh
  install (pre-existing profile state inside the emulator image), so this
  profile was not literally first-run pristine.
- The welcome-back popup references a signed-in account/default account;
  no account identifiers are reproduced here.
- Match-end, pause menu, CUSTOM/STORY/MULTIPLAYER paths, and any
  Resume/Retry save files were not exercised (out of scope/timebox).

## Regression gate

Re-run the route in Evidence on the same device/config and check, without
requiring identical PNG hashes (animated backgrounds):
`dumpsys package` still reports versionName `2.106.16` / versionCode `178`;
`wm size` override is `1920x1080` during captures and reset afterwards;
OCR/inspection confirms PLAY -> CAMPAIGN -> CROOK -> ONE MAN ARMY labels,
OPTIONS showing MPH before and KM/H after the toggle press, gameplay HUD
showing `km/h` and a running timer; and `files/Payback.ini` +
`files/Backup.sav` are each 26,744 bytes with a hash change after
match start. Also re-check `wasm_translator/scene.wasm` sha256
`6543e22b...3189f` and `git diff --check` exit 0.

## Follow-up 2026-12-10 (second capture run) — W1.7 missing-frame attempt

Claim: `PASS (SCOPED)` for two of the three requested frames on this single
MuMu config — a sharp full-title `brawl_match` flyby still and a settled
snowy `live_hud` (before/after D-pad drags) were captured at 1920x1080.
`how_to_play` remains `BLOCKED` on this profile: two independent fresh
ONE MAN ARMY entries went flyby -> HUD with no tutorial panel in
continuous burst capture (evidence below). This does not prove W1.7
acceptance: candidates are scratch PNGs, not staged/approved references
(the `refresh_and_test.sh` explicit-supplied staging gap in
`W1_7_REFERENCE_PLAN.md` is unchanged and parent-owned).

Scope: same device as above (`127.0.0.1:5555`, SM-S9180, Android 12,
`net.apex_designs.payback2` 2.106.16/178 re-verified), ADB only, no new
host windows, MuMu not started/stopped, `:8011` not touched. Capture
timestamps are host UTC (`date -u`), 2026-12-10T01:57-02:05Z. Display
override `wm size 1920x1080` (exit 0) before captures, restored with
`wm size reset` (exit 0) afterwards; verified
`Physical size: 1440x2560`, density `360`.

### Deviation forced by device state (honest route record)

- First launch this run (`monkey ... LAUNCHER 1`, exit 0) resumed the
  prior run's paused Brawl (`paused`, `Time elapsed: 0:00`) instead of
  the main menu. Route used: pause II `(38,48)` -> END `(1770,386)` ->
  QUIT `(1741,296)` -> YES `(1820,150)` (all held
  `input swipe X Y X Y 200`, exit 0), but QUIT landed on a Match-aborted
  RESULTS screen behind a modal AD Break dialog (NO aDS purchase /
  WATCH aD). Back (exit 0), outside tap `(200,200)` (exit 0) and
  CONTINUE `(1665,1000)` (exit 0) all failed to dismiss it. Bypass used:
  `am force-stop net.apex_designs.payback2` (exit 0; `pidof` then exit
  1 = no process), monkey relaunch (exit 0) -> intro video -> centre
  tap `(960,540)` to skip -> clean main menu (no welcome popup this
  time). The aborted match was not watched/purchased past.
- A first flyby/HUD pair was also taken via paused-menu END ->
  RESTART `(1689,197)` -> Are-you-sure YES `(1820,150)`, burst-capturing
  immediately. RESTART remains a valid flyby source but, like the menu
  entry below, showed no HOW TO PLAY panel.

### Selected captures (scratch only; not copied into the repo)

Directory: `/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/android_refs2/`
(via `adb exec-out screencap -p`, each exit 0; `sips`/`file` verified
1920x1080 PNG for every final). Burst intermediates are retained in
`burst_restart1/` (15f), `burst_yes1/` (20f) and `burst_menu1/` (36f)
plus numbered route frames `00`-`27` in the same directory.

| Final file (in `android_refs2/`) | Bytes | sha256 | W1.7 label / content |
|---|---|---|---|
| `W17_brawl_match_flyby_title.png` (= `burst_yes1/burst_06.png`, YES tap 2026-12-10T01:58:06Z, frame ~01:58:11Z) | 2039096 | `b0b942abd88f549e7060b661c52f7c153e8de2d95655b39b0230c4158e96abf5` | `brawl_match` primary: aerial rooftop flyby, fully opaque sharp `BRAWL / Kill your opponents` title |
| `W17_brawl_match_alt_menu_entry.png` (= `burst_menu1/burst_06.png`, ONE MAN ARMY tap 02:01:56Z, frame ~02:02:00Z) | 2049336 | `3da29105fd060bcc571655a3abea149343ffce9ac22563e97f5413c987a8224b` | `brawl_match` alternate (menu route): descending flyby, full opaque title |
| `W17_live_hud_settled_before_drags.png` (= `03_hud_before_drags.png`, 01:58:42Z) | 2585548 | `d91560ceb65cd8ed30556e2ae895b28403d8c158edd0dbaca8e25b2662ceaecf` | `live_hud` primary: settled snowy HUD >10s after entry (~35s after YES tap), title gone, Pistol/0 km/h/2nd/16/2:27, stationary tank |
| `W17_live_hud_after_drags.png` (= `05_hud_after_drags.png`) | 2549722 | `01a1a45c80cd6e896c5b7315703d959ec97fda32556b6b0b9887f2bb81086076` | `live_hud` after-drag evidence: same HUD after both drags, timer 2:23, view rotated right vs before frame |

Rejected flyby frames (retained in burst dirs): menu-entry `burst_03`
(title semi-transparent/grey = fading, rejected per task note) and
`burst_09` (title over live HUD). Drags were exactly
`input swipe 194 755 194 655 300` and `input swipe 283 862 383 862 300`
(each exit 0), with captures before, between (`04_hud_after_drag_up.png`)
and after; the after-frame visibly differs (camera/tank yaw), so the
gestures registered.

### Menu route to the second entry (all held 200ms swipes, exit 0)

PLAY `(1740,104)` -> `13_play_menu`-equivalent verified by OCR ->
CAMPAIGN `(1650,95)` -> CROOK `(1700,95)` -> ONE MAN ARMY `(1480,140)`
(entry 2026-12-10T02:01:56Z), then 36 screencaps with no further tap:
20 fast (02:01:57-02:02:13Z) + 16 at ~2-3s intervals (to 02:02:59Z).
Flyby title frames were bursts 03-06; settled tank HUD from burst_12
(timer 2:52) onward. No HOW TO PLAY / TANK CONTROLS panel appeared in
any of the 36 frames. The RESTART entry (20 frames, 01:58:07-01:58:24Z)
likewise went flyby (bursts 02-06) -> HUD (burst_15 timer 2:49) with no
panel. Per `acceptance.mjs` comments the native panel stays up until
tapped, so continuous no-tap capture would have caught a typed panel;
its absence on both entries is positive evidence it is gated off for
this pre-existing profile (coins 63 at top-left; profile progress
pre-dates this run — see Limitations above), not a timing miss.

Alternative checked and rejected as a substitute: pause (II tap) ->
HELP `(1732,290)` -> CONTROLS `(1690,190)` -> MOVE & ATTACK `(1600,95)`
shows a right-side help panel (`Aim/Shoot/Move`, "Your current weapon
is the one with its name written below it...") already fully rendered
at 3s and unchanged at 12s (`25`-`27_help_moveattack_*.png`). It has no
HOW TO PLAY title and a different layout/region from the match-entry
overlay the gate expects, so it is retained as diagnostic evidence
only and is **not** claimed as the `how_to_play` candidate.

### Repo integrity after this run

- `shasum -a 256 wasm_translator/scene.wasm` =
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (unchanged; verified before and after captures).
- `git diff --check` exit 0 (re-run after appending this section; this
  file itself is untracked, so the check covers tracked diffs).
- Only this file was edited in the repo by this task. No PNGs copied
  into the repo; no commit/push. Final device state: app left paused
  in the second match at HELP > CONTROLS > MOVE & ATTACK; `wm size`
  reset verified above.

### Limitations / remaining gaps

- `how_to_play`: **no candidate**. Getting the match-entry typed panel
  on this emulator likely requires a tutorial-unseen profile state;
  clearing app data / wiping the profile is destructive and was not
  done without explicit parent/user approval. A fresh-profile capture
  (or a physical first-run device) is the honest next step.
- Candidates above are single-run frames on the MuMu emulator (not
  physical SM-S9180 hardware) with animated snow/backgrounds; hashes
  identify these frames only. Whether the browser gate scores them
  within thresholds is untested here (no gate run in this task).
- Staging remains the blocker in `W1_7_REFERENCE_PLAN.md`: five of
  eight labels still have no `explicit-supplied` path in
  `refresh_and_test.sh`; the parent must wire staging (not rename
  Android PNGs to `frame_NNNNN.png`) before any acceptance attempt.
- The AD Break modal on QUIT and the force-stop bypass are recorded
  above; a future route should expect that dialog after quit-to-results
  and decide in advance how to handle it.

### Regression gate (this follow-up)

Re-run either entry route on the same config and check without
requiring identical hashes: `wm size` override 1920x1080 during
captures and reset after; a burst frame shows fully opaque
`BRAWL / Kill your opponents`; settled HUD shows Pistol/km/h/timer
with no title; the two D-pad drags above change the view between
before/after frames; and (until a tutorial-unseen profile is approved)
no HOW TO PLAY panel appears. Re-check `scene.wasm`
`6543e22b...3189f` and `git diff --check` exit 0.

## Follow-up 2026-12-10 (third run, 15:52Z) — device absent; offline fallback only

Claim: **BLOCKED for all four live-device tasks.** MuMu was not running at
task start, contrary to the brief's premise, and the rules forbid starting
it or opening a host window, so no screenshot, save pull, menu navigation,
or audio capture was taken in this run. Nothing on any device was changed
(no `wm size`, user, profile, or app-data writes — there was no device to
write to). The salvageable output is offline analysis of the two prior
runs' retained scratch evidence (saves, `ls -lZ`, logcat), below. This adds
no new `how_to_play` candidate and does not close any task.

Scope / device check (host UTC 2026-12-10T15:52:24Z): ADB
`/opt/homebrew/bin/adb`; `adb devices -l` printed an empty list (exit 0);
`adb -s 127.0.0.1:5555 get-state` -> "error: device '127.0.0.1:5555' not
found" (exit 1); `adb connect 127.0.0.1:5555` -> "failed to connect …
Connection refused" (also refused on 7555/16384/5554/5556);
`lsof -nP -iTCP -sTCP:LISTEN` showed no 5555 listener and `ps aux` showed
no MuMu/qemu process (`/Applications/MuMuPlayer Pro.app` exists but is not
running). MuMu was not started/stopped/killed; the `:8011` server was not
touched. `pm list users` / secondary-user task 1a therefore could not be
attempted — not "unsupported", simply no device.

### Task 1 — how_to_play: still BLOCKED; candidate gating byte identified offline

No fresh profile was created. Cheap diff of retained saves (all 26,744 B;
scratch `android_refs/`): Android-before `8b131cf3...a1d` (seen profile),
Android-later `915f3139...fe4` (after run 2 matches), port clean-boot
`beec1fe2...19d`, port reboot `3a24e1d9...88af`, Android-re-saved-port-save
`c7b70415...de7`. Volatile set = 93 bytes differing between the two port
clean boots. Filtering Android-seen vs fresh/unseen-boot diffs to
non-volatile bytes outside the patterned per-profile region (payload
0xe6-0x18b) leaves exactly **two** boolean-like candidates, of which only
one is stable across both seen-profile snapshots:

| File off | Payload off | Android-before | Android-later | Port clean (x2 boots) | Android booting port save | Verdict |
|---|---|---|---|---|---|---|
| 0xe5 | 0xdd | 01 | 01 | 00 / 00 | 00 | **strongest single-byte tutorial-seen candidate** |
| 0x2f8 | 0x2f0 | 01 | 00 | 00 / 00 | 01 | rejected — flips within seen profile; known volatile |

All other non-volatile diffs sit in the patterned region, the
0x22xx-0x25xx profile-progress scatter, or ±1 checksum-like clusters
(file 0xd8-0xe0, 0x224-0x22f, 0x1e70-0x1e7d) — regenerated per-profile
content, not flags. This does **not** prove payload 0xdd is the tutorial
flag (any "profile initialised/played before" bit fits the same pattern),
and flipping it alone is unsafe: the header checksum word's algorithm is
unknown (`P6_ANDROID_SAVE_COMPARISON.md`), so a hand-patched save may be
rejected. User approval needed for exactly one of: (a) secondary Android
user (`pm create-user` + `am switch-user`, capture, switch back,
`pm remove-user`, verify main-profile hashes) once multi-user is confirmed
on a running device; or (b) install the already-proven-accepted port
clean-boot save as both `Payback.ini`/`Backup.sav` (backup first, restore
after — precedent `P6_ANDROID_REVERSE_CROSSLOAD.md`), enter ONE MAN ARMY,
burst-capture. Route (b) needs no checksum work and its restore path is
already proven; it still overwrites the live profile temporarily, so it
needs explicit approval too. HELP -> MOVE&ATTACK remains not a substitute
(run 2 evidence above).

### Task 2 — match-end saves: Resume files exist in-match (prior-run ls evidence)

No match was played this run. Retained evidence contradicts run 1's
"no Resume files" snapshot and refines it: run 1 found none before toggle
or at match-running snapshot, but the full `files/` listing taken at the
end of run 2 (device clock 2026-12-10 07:35 +0530 = 02:05Z;
`device_backup_before_reverse/device_ls_before.txt`, sha256
`59388e34...c41c`) shows, alongside `Payback.ini`/`Backup.sav` (26,744 B
each, sha256 `915f3139...fe4`):

| File | Bytes | Device mtime (+0530) | Pulled? |
|---|---|---|---|
| `_Resume_.sav` | 2,723,549 | 07:25 (= 01:55Z, run-2 match period) | No — no copy in scratch (`find` for `*Resume*` empty) |
| `Resume_.sav` | 775,213 | 07:35 (= 02:05Z, run-2 end) | No |

No `Retry.sav`, `Slot*.ini`, or `receivedURL.dat` appears in that full
listing. So Resume snapshots are written during/paused-after match play
(not at menu, not merely at match start), but whether they survive a
clean END -> RESULTS -> CONTINUE completion, or are deleted on match end,
is **unproven** — run 2's quit landed behind the AD Break modal and was
force-stopped past. Next device run must `ls -lZ` + pull + hash at:
match-running, paused, results, and post-continue stages. The two files
above were never pulled, so no hashes exist; sizes/mtimes are the only
evidence.

### Task 3 — multiplayer menu: not attempted (no device); tap point estimated for next run

No navigation, sign-in, or network contact occurred this run. Prior
boot/menu logcats (5,758 + 2,521 lines) contain zero Photon lines; GMS
activity is ads/analytics binds only. The port-side expectation
(`AUDIT_MULTIPLAYER_NETWORKING.md`) is a dead-end at "Please sign in to
Google Play" (phrase 2749) before any Photon call, because
`GMS_isSignedIn`/`ANDROID_isOnline` answer 0 — the Android oracle still
needs to confirm whether the real game shows the same wall or a consent /
account-picker sheet first. For the next run, PLAY `(1740,104)` (held
200 ms swipe) then MULTIPLAYER: OCR of run-1 `13_play_menu.png`
(1,845,927 B, sha256 `614de08b...27e99`) fragments the row at
left~1690/top~393 ("players"), between CAMPAIGN (~y77) and CHALLENGES
(top 443) / CUSTOM (1553,541, centre ~(1682,577)); estimated tap
**(1700,415)** at 1920x1080 — verify by screencap before pressing, and
stop at the first sign-in/consent/error wall with filtered logcat
(Photon/GMS/sign-in/network) captured around the tap.

### Task 4 — audio oracle: no bundled music by default at menu (prior logcat); in-match still unknown

No `dumpsys audio` was captured this run. Retained logcat from the
reverse-crossload run (menu/OPTIONS only, playlist read as NONE;
`device_after_reverse/logcat_after_reverse.txt`, 824,749 B, sha256
`5a99c45f...bc8`), game pid 11613 thread 11659 (OpenSL thread):

- 07:36:27.959 `libOpenSLES: Emulating old channel mask behavior...`
- 07:36:28.712 `MediaFocusControl: requestAudioFocus() ... USAGE_MEDIA/CONTENT_TYPE_MUSIC ... PaybackActivity$27` (Java music layer init)
- 07:36:28.814 `MediaPlayer: Use of stream types is deprecated...setAudioStreamType()` (player configured)
- 07:36:28.876 `START .../.VideoPlayerActivity`; 07:36:29.028 MUSIC-focus client receives `onAudioFocusChange(-1)` (transient loss to video)
- 07:36:35.870–35.936 video abandons focus, `mediaplayer went away`, music client abandons focus
- 07:36:35.962 `AudioTrack: stop(28): called with 0 frames delivered`

So on Android the Java music player is created and requests focus at
boot even with playlist NONE, but focus is lost to the intro video
within ~0.4 s and the stopped AudioTrack had delivered **zero frames** —
no sustained bundled-music playback at menu. This matches the port guest
trace (boot+menu: `ANDROID_stopMusic` once, `ANDROID_startMusic` never;
`P5_MUSIC_BRIDGE.md`) and both retained OPTIONS screencaps read playlist
`< NONE >` (run-1 original profile `10_options.png`, 1,569,927 B, sha256
`d89b3291...f7ef`, OCR "< NONG >"; reverse-run profile likewise NONE).

**Answer for the port:** do not default Payback music ON for a fresh
profile at the menu — fresh/default is NONE on both Android profiles
observed and in the guest's own boot trace. Whether a match selects the
`-2` track branch (`cell 0x3a70f0 == 6`, P5) on Android remains unmeasured:
the retained logcat covers boot/menu/video only, with no in-match audio
lines. Next device run: `dumpsys audio` + filtered logcat
(`startMusic`/`MediaPlayer`/`OpenSL`/`AudioTrack` frames-delivered)
during menu and again in-match on a fresh profile.

### Cleanup confirmation (this run)

No device was contacted successfully, so there is nothing to restore:
`wm size` was never changed (physical 1440x2560 per prior verified state,
unverifiable now), no user was created/switched/removed, no profile or
save bytes were touched, and the game was not launched. `pm list users`
cleanup proof is therefore vacuously satisfied — no user exists to clean
up — and must not be read as a device-state verification. Repo integrity:
`shasum -a 256 wasm_translator/scene.wasm` =
`6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
(unchanged, re-measured this run); `git diff --check` re-run after this
append (see handoff; this file remains untracked). No PNGs copied into the
repo; no commit/push.

### Limitations / next unblocked step

- Everything above task-1/2/4 is prior-run scratch evidence re-analysed
  offline, not new device evidence; the payload-0xdd candidate, Resume
  timing correlation (device-clock mtimes vs host-UTC run log), and the
  MULTIPLAYER tap estimate are hypotheses for the next run, not findings.
- Blocker is environmental, not technical: MuMu must be started by the
  user (this task may not start it). Once `adb -s 127.0.0.1:5555 get-state`
  succeeds, the ordered rerun is: (1) hash main-profile saves, try
  secondary user for `how_to_play` (else stop and ask approval for the
  port-save-swap route); (2) match-end `ls -lZ` at four stages + pull
  Resume files; (3) PLAY -> MULTIPLAYER at ~(1700,415) with logcat,
  stop at first wall; (4) `dumpsys audio` + in-match audio logcat.
