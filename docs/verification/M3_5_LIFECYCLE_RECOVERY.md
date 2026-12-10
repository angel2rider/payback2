# M3.5 / W1.3 browser lifecycle & background recovery (desktop-scoped)

Date: 2026-12-10

## Claim

1. **Music pause-on-hide (W1.3 sub-behaviour).** `createMusicBridge()` now
   exposes `pauseForBackground()` / `resumeFromBackground()`.
   `pauseForBackground()` pauses a playing element in place (no rewind,
   unlike `stopMusic()`) and remembers it was playing; it is idempotent, and
   a stopped/idle/never-started bridge records "not playing".
   `resumeFromBackground()` restarts playback (one `play()` call) only when
   that was-playing state was recorded; otherwise it is a no-op that never
   starts music. A guest `stopMusic()` while background-paused clears the
   remembered state (no resurrection), a guest `startMusic()` while
   background-paused is deferred until resume, and a `play()` that was
   blocked before hiding stays pending for a real user gesture (tab
   visibility is not a gesture). Telemetry gains `backgroundPaused`,
   `backgroundWasPlaying`, `backgroundPauses`, `backgroundResumes`,
   `backgroundSkips`, and a `background-paused` state.
2. **Page wiring (`web/translated/run_v2.mjs`).** On `visibilitychange`
   hidden the page now also calls `runtime.music.pauseForBackground()`
   (existing hidden behaviour unchanged: cancel pointers, clear the escape
   gate, clean up desktop capture, `runtime.saveState()`). On visible it
   calls `runtime.resumeAudio()` first (only if a gesture ever unlocked the
   sink, so no AudioContext is created early), then
   `runtime.music.resumeFromBackground()`.
3. **Save cycle.** `saveState()` before, during (`background-paused`), and
   after a music pause/resume cycle persists the documented 26,744-byte
   `Payback.ini`/`Backup.sav` with no guest fault.
4. **WebGL context loss (honest, no fake recovery).** Previously
   `run_v2.mjs` had no `webglcontextlost`/`webglcontextrestored` handler.
   It now records `provenance.webglContextLost`/`webglContextRestored`,
   calls `preventDefault()` on loss (so the browser may fire `restored`),
   stops stepping, cancels pointers, cleans up desktop capture, pauses
   music, best-effort saves, and reports "reload required". The restored
   handler is a logged no-op: guest GL objects are **not** rebuilt and the
   guest is not re-initialised, so rendering does not recover in place.

## Scope

- Host: Apple Silicon macOS (`Darwin arm64`), Node.js v26.14.0. **No
  on-screen window and no browser session were run** (project no-window
  rule); `run_v2.mjs` is verified by `node --check` and static wiring only.
- Engine: `web/engine/libpayback2.so`, SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`.
- Scene artifact (unchanged by this change): `wasm_translator/scene.wasm`,
  SHA-256 `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (the pinned baseline hash from PORTING_ROADMAP.md).
- Changed source after this pass: `wasm_translator/music_bridge.mjs`
  SHA-256 `cf3411ab7e2efbab86dd706b71dab19e792ab8042abb07a1811be6cbf6121d42`;
  `web/translated/run_v2.mjs` SHA-256
  `3791b294210f956721cd6984ca4f6dc3c458ce53e6dfa6f84e4852193c3170f3`;
  new `wasm_translator/test_lifecycle_recovery.mjs` SHA-256
  `5de0515013deb69af64f1050901b087fe1e1c4c3db537ac7f55187251dbe6489`.
  (Note: `music_bridge.mjs` was already an untracked worktree file from
  earlier W1.3 work; the hashes above are the post-change identities.)

## Evidence

| Command | Exit | Result |
|---|---|---|
| `node wasm_translator/test_lifecycle_recovery.mjs` | 0 | 8/8 PASS: playing pause-in-place (position preserved); idempotent pause/resume; stopped and never-started bridges never start on resume; blocked autoplay waits for gesture; stop-while-hidden not resurrected; start-while-hidden deferred to resume; real `scene.wasm` boot + 3x `saveState()` (including while bg-paused) persist 26,744-byte saves with `firstFailure() == null` (`saveStates=3`) |
| `node wasm_translator/test_music_bridge.mjs` | 0 | 8/8 PASS (unchanged W1.3 gate: bundled track, stop sentinel, unsupported device tracks, gesture retry, playlist n=2 -> track 0, telemetry, served asset size) |
| `node wasm_translator/test_scene_save_roundtrip.mjs` | 0 | 4/4 PASS (clean write, reload restore + repeat save, corrupt-save recovery, `saves:false`) |
| `cd web && npm test` | 0 | syntax checks, unit suite 195/195 pass, Unicorn ELF loader pass |
| `node --check wasm_translator/music_bridge.mjs` and `node --check web/translated/run_v2.mjs` | 0 | both parse |
| `git diff --check` | 0 | clean |

Regression gate wiring (R4.5): `node test_lifecycle_recovery.mjs` added to
`wasm_translator/run_all.sh` (after `test_music_bridge.mjs`) and to the
static-build command list in `docs/TESTING.md`.

## Limitations

- **No real browser hide/show was executed.** Music behaviour is proven
  against a fake `HTMLAudioElement` in Node and against the real pinned
  guest via `createSceneRuntime()`; actual Chrome tab-hide audibility,
  AudioContext suspend/resume behaviour while hidden, and iOS/Android
  media-session behaviour remain unverified.
- **Full M3.5 still requires physical Android Chrome and iOS
  Safari/WebKit.** Emulation/Node evidence cannot close the mobile cells;
  backgrounding on real devices (process freeze, memory pressure) is
  untested.
- **`pagehide` immediate-unload save race (known W1.1 gap) is untouched:**
  this pass keeps the existing `pagehide -> saveState()` attempt and does
  not claim immediate-unload saves are reliable.
- **WebGL context loss is not recovered.** Only clean failure + reload
  guidance is implemented; no guest GL re-initialisation exists, and a
  real GPU-reset/context-loss in a browser was not exercised.
- Blocked-autoplay music intentionally does not resume on tab-visible
  alone; it needs the next real user gesture (`runtime.resumeAudio()` /
  page gesture path), matching browser autoplay policy.

## Suggested status labels (parent to apply)

- `M3.5 Lifecycle/background recovery`: **IN PROGRESS** overall; the
  desktop-scoped music pause-on-hide + save-cycle behaviour above is
  `PASS (SCOPED)` (Node + pinned guest, no browser/device run), mobile
  cells remain `NOT STARTED`.
- `W1.3 In-match music`: remains **PASS (SCOPED)** (pause-on-hide now
  covered by the new gate; in-race continuity, speaker audibility and iOS
  unlock still open per PLAN.md).
- `R4.5 Regression suite covers claimed behaviour`: remains
  **IN PROGRESS**; this change adds one repeatable gate
  (`test_lifecycle_recovery.mjs`) linked from `run_all.sh`/`TESTING.md`.

## Headless Chrome verification (2026-12-10)

Closes the static-only limitation above for desktop headless Chrome only
(no on-screen window; `launch({ headless: true })` from
`tools/cover/launch.mjs`, Chrome session 6,803 ms, well under the ~25 s
headless cap). Scratch probe:
`/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/m35_headless.mjs`
(starts `python3 -m http.server 8051 --bind 127.0.0.1` on the repo root,
kills it on exit). `puppeteer-core` (23.11.1) was resolved via
`PB_PUPPETEER` pointing at the globally installed MCP bundle, as
`launch.mjs` found no local/`npx`-cache copy.

Exact command (final run):

    PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js timeout 40 node /private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/m35_headless.mjs

Exit code **0**, 10/10 checks PASS. Measured:

- Boot: `presents=29` (`>25`), `bootStatus="BOOT OK"`,
  `firstFailure=null`, at 4,040 ms after launch.
- Music: `runtime.music.startMusic(0)` returned true; element
  `paused===false`, state `playing`, `currentTime 0 -> 0.282399`,
  `readyState=4`.
- Hide: opening a second page and `page2.bringToFront()` made page 1
  `document.hidden===true` / `visibilityState="hidden"`;
  `music.state==="background-paused"`, `element.paused===true`,
  `currentTime=0.357603` (in place), and `saveStates 0 -> 1`
  (`saveState()` on hide).
- Show: `page1.bringToFront()` made `document.hidden===false`;
  `music.state==="playing"`, `element.paused===false`,
  `currentTime 0.390189 -> 1.272610` (continues from the paused
  position, no rewind to 0); telemetry `playCalls=2`, `played=2`,
  `backgroundPauses=1`, `backgroundResumes=1`.
- Context loss: real `WEBGL_lose_context.loseContext()` on `#gl`
  (`isContextLost()` true); `provenance.webglContextLost===true`,
  status `"WEBGL CONTEXT LOST — reload the page to recover"`, music
  `background-paused` / element paused; over the following 900 ms
  `steps 216 -> 216` and `presents 127 -> 127` (stepping stopped),
  with no new uncaught `pageerror` (`pageErrorsTotal=[]`).
- `node wasm_translator/test_lifecycle_recovery.mjs` re-run after the
  fix below: exit 0, 8/8 PASS. `node --check web/translated/run_v2.mjs`:
  exit 0. `wasm_translator/scene.wasm` SHA-256 unchanged:
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`.
  Afterwards port 8051 was free, no `http.server` remained, and no
  headless/puppeteer Chrome process remained (the user's regular
  Chrome was untouched).

Bug found and fixed in this run (minimal, `web/translated/run_v2.mjs`
only): the first headless run (exit 1) showed that after context loss
guest threads kept calling `onPresent`, so `presents` rose
`138 -> 185` over 900 ms and the status/stage flipped back to
`"SCENE PRESENTING"` despite the handler's reload-required report
(`steps` correctly froze at 247). Fix: `onPresent` now returns early
when `provenance.webglContextLost` is set, so swaps on the dead
context are neither counted as presentations nor allowed to overwrite
the reload-required status/stage. The re-run above is the fixed
result. Internal guest-thread teardown on context loss is not claimed.

Remaining limitations: desktop headless Chrome on macOS only, with
`--autoplay-policy=no-user-gesture-required` (from `launch.mjs`) —
audibility on a real speaker was not measured (element state and
`currentTime` only), tab-hide via `bringToFront()` in headless Chrome
is not OS app backgrounding/process freeze/memory pressure, and
context loss was forced via the `WEBGL_lose_context` extension, not a
real GPU/OS reset. **Real mobile hardware (Android Chrome and iOS
Safari/WebKit) is still required** to close M3.5; that label remains
IN PROGRESS overall at parent discretion.