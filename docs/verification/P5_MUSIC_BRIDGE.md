# P5 / W1.3 bundled music host bridge

## Claim

The browser port now serves the game's bundled soundtrack (`web/audio/music.m4a`)
and plays it looping at volume 1.0 when the engine requests Android music track
`-2` through `ANDROID_startMusic(int)`, and when the guest's music options
select the single host playlist ("Payback music", list index 2 -> Java track 0).
`ANDROID_stopMusic()` pauses it; device-library tracks (`-1`, other `>= 0`
indices) are unsupported and reported once each.

## Scope

- Host: Apple Silicon macOS, Node.js v26.14.0. No browser session was run (the
  project's no-window rule); the HTMLAudioElement path is exercised through a
  fake element factory and the guest updater is called directly.
- Scene: pinned `wasm_translator/scene.wasm` (SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`).
- Engine: `web/engine/libpayback2.so` (SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`).
- Asset: `res/raw/music.m4a` from `extracted_apkm/base.apk`, 1,601,847 bytes,
  SHA-256 `b5c8af7abfd74b98f78028e7dc71ed9d532db97b7106dc46ec290a631e650fb8`
  (extraction proven byte-identical with `unzip -p ... | shasum -a 256`).

## Evidence

- Guest call site: `img+0xe6a9c` loads `[env vtable + 0x1f0]` (slot 62,
  `CallVoidMethodV`, matching `port/src/jni_slots.h`); the music callers fetch
  method IDs for `ANDROID_startMusic` / `ANDROID_stopMusic` via
  `GetMethodID` (e.g. `0xeb294`, `0xee4ac`). The helper forwards an
  AAPCS64 va_list (`__gr_top = x29-0x50`, `__gr_offs = -0x28`), so the int
  track argument is the first saved GP register; the shim parses the va_list
  rather than guessing a register. The Node test reproduces that exact
  va_list shape.
- Real guest validation of the va_list parse (same helper, no browser):
  `PB_JNI_VOID_TRACE=1 node wasm_translator/test_music_bridge.mjs` logs
  `VOIDV ANDROID_StorePhrase arg0=500 grOffs=-40` (then 501, 502, ...) and
  `VOIDV ANDROID_ResetPhrases arg0=3500 grOffs=-40`. The sequential phrase
  indices match `ANDROID_StorePhrase(int, String)`, so the first GP argument is
  read from the right va_list slot. During boot plus five menu presents the
  guest calls `ANDROID_stopMusic` once and `ANDROID_startMusic` not at all;
  the seven `startMusic` entries in the full trace are the test's own calls.
- Playlist mapping (static): the selected list index lives at
  `[0x38dad0] + 0x1c0` (runtime: `[0x38dad0] = 0x245b0b0`). The music updater
  `0xee3f8` maps `n = 0 -> -3` (stop), `n = 1 -> -1` (all device songs),
  `n >= 2 -> n-2` (Java playlist index); `0xee2c4` applies the same mapping
  when it re-selects by playlist id. Track `-2` is a separate branch taken only
  when cell `0x3a70f0 == 6` (the `0xee27c` compare), not from the playlist
  setting.
- Playlist JNI surface (host): `ANDROID_getPlaylistName(I)`,
  `ANDROID_getNumPlaylists()`, `ANDROID_getPlaylistId(I)`,
  `ANDROID_getReadPermissionProcessed()` and `ANDROID_getPlaylistsUpdated()`.
  At runtime the cached boolean at `0x3b21c8` resolves to
  `ANDROID_getPlaylistsUpdated()Z` (the rebuild gate at `0xe702c`/`0xe9ac4`)
  and `0x3b2200` to `ANDROID_isIntroPlaying()Z` (`0xee2f0`). The shim returns
  `getNumPlaylists = 1`, `getPlaylistName(0) = "Payback music"`,
  `getPlaylistId(0) = 1`, `getReadPermissionProcessed = true`, and
  `getPlaylistsUpdated = true` exactly once (the Java getter clears the flag),
  which triggers one guest rebuild at `0xe8e78`.
- Guest list readout after boot: base `[0x3b0ae0]`, count `[0x3b0ae8] = 3`
  (two synthetic entries + the host playlist). Entry layout `0x18` bytes,
  `{ char name[16]; int64 id; }`; entry 2 is name `"Payback music"`, id `1`.
- `node wasm_translator/test_music_bridge.mjs` -> exit 0, 8/8 PASS:
  `startMusic(-2)` creates one element for `web/audio/music.m4a` with
  `loop=true`, `volume=1` and one `play()`; `stopMusic()` pauses;
  `startMusic(-3)` stops without an unsupported-track warning;
  `startMusic(-1)` and `startMusic(3)` never play and warn once each; a
  rejected `play()` warns and succeeds on the next `gesture()`; writing
  `2` to `settings+0x1c0` and calling the guest updater `f_ee3f8(0)` plays the
  bundled file; `runtime.audio.music` telemetry reports the host playlist.
- `node wasm_translator/test_scene_save_roundtrip.mjs` -> exit 0, 4/4 PASS
  (unchanged by this work).
- `cd web && npm test` -> exit 0, 195/195 tests pass, Unicorn loader OK.
- `node wasm_translator/validate_scene_boot.mjs` -> exit 0, 15 PASS, no
  unresolved guest call (strict mode, playlist surface enabled).

## Real-input UI path

The port's settings screen exposes the guest list `[stop, all device songs,
"Payback music"]`:

1. Open **OPTIONS** from the main menu.
2. Go to **row 4** (the music/playlist row).
3. Press **right arrow** until the row reads **"Payback music"**. On a clean
   boot the settings cell is `0`, so that is **two** presses (`0 -> 1 -> 2`);
   with a saved `Payback.ini` start at whatever index is stored and press until
   the label matches.
4. The guest updater then maps index `2` to Java track `0` and the host bridge
   plays `web/audio/music.m4a` looping at volume 1.0.

The row-4/right-arrow route comes from the static settings findings; the
index-to-track mapping and the resulting playback are what the Node test
executes. The UI itself has not been driven in this environment.

## Limitations

- Audibility in a real browser is not measured here; W1.3 stays `IN PROGRESS`
  until a browser run shows the media element advancing (`currentTime` grows
  after a gesture) for both `-2` and the playlist selection.
- Whether in-match gameplay selects `-2` or the playlist still needs the
  measured run described in `P5_SPAWN_WATCH.md`.
- The test writes `settings+0x1c0` and calls `f_ee3f8` directly; it does not
  click through the OPTIONS screen. The exact row number and the number of
  right-arrow presses therefore remain a manual acceptance step.
- The element plays independently of the OpenSL PCM sink; music/SFX balance and
  lifecycle (pause on tab hide) are unmeasured.
- Device-library playback (`-1`, other `>= 0`) is Android-only by design.
- iOS/WebKit audio unlock behaviour is untested.

## Regression gate

`node wasm_translator/test_music_bridge.mjs` is wired into
`wasm_translator/run_all.sh` and [TESTING.md](../TESTING.md). It fails if the
JNI dispatch, va_list argument read, playlist surface, looping/volume setup,
stop behaviour, warning dedupe, gesture retry, or music telemetry regresses.

## Real-input acceptance (headless, 2026-12-07)

After implementing `HW_IsPlaylistPermissionGranted` in the JNI shim (the
OPTIONS Music row zeroes `settings+0x1c0` at `0x1c378c` when it reports
denied), the row cycles with real mouse clicks at the OCR-verified geometry:

```text
open OPTIONS          v1c0=0  (NONE)
click 1               v1c0=1  (ALL)
click 2               v1c0=2  (Payback music) -> element paused=false,
                      loop=true, volume=1, currentTime=0.663 and advancing
click 3               v1c0=0  -> element paused=true, currentTime=0
click 4               v1c0=1  (device songs: unsupported, no playback)
```

This closes the UI -> guest mapping -> JNI -> host audio chain for the bundled
track with real input, in headless Chrome, no window.

Limitations: audibility is inferred from the media element state, not captured
from speakers; headless Chrome is capped near 1,000 presents, so a full race
could not be held; the lobby navigation kept the track playing, but in-race
continuity is not proven; iOS/WebKit audio unlock and device-library playback
remain open.
