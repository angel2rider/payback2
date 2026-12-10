# Audit — audio quality, input feel, assets, saves/persistence, lifecycle

Date: 2026-12-10. Sweep type: headless evidence audit (no window opened;
headless Chrome via tools/cover/launch.mjs with headless:true, ≤25 s;
native runs PB_HEADLESS=1 only). This file is the only deliverable of the
sweep. It does not change any roadmap status; suggested labels are for the
parent session to apply.

## Claim (scoped)

On the pinned artifact, menu audio, the bundled-music bridge, asset
loading, the Payback.ini/Backup.sav save round-trip, and desktop
lifecycle pause/save are working and measured. The known-bad remainder is
concentrated in in-match web audio correctness (per-voice SFX/speech
allocations, not the menu/jingle top-up), unproven resume/retry/slot saves,
immediate-unload save loss, and unmeasured input latency / real-device
feel. No Critical defect was found in this sweep; the one High-severity
item (A1) is already tracked in docs/PORTING_ROADMAP.md:74.

## Scope and artifact identity

- Host: Apple Silicon macOS, Node v26.14.0.
- wasm_translator/scene.wasm SHA-256
  6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f
  (22,185,933 B) — re-verified before and after all runs in this sweep.
- Engine web/engine/libpayback2.so SHA-256
  400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd
  (pinned value per docs/verification/R4_4_R4_5_RELEASE_GATES.md).
- Headless probe: scratch file
  /private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/audit_probe.mjs
  (spawns python3 -m http.server 8053 on the repo root, kills it on exit;
  Chrome session 7,794 ms, probe exit 0).

## Gates run in this sweep (task 6)

| Command | Exit | Result |
|---|---|---|
| cd web && npm test | 0 | 195 tests / 195 pass / 0 fail; Unicorn loader OK (7 PT_LOAD, 3,891 relocations) |
| node wasm_translator/test_music_bridge.mjs | 0 | 8/8 PASS |
| node wasm_translator/test_lifecycle_recovery.mjs | 0 | 8/8 PASS (saveStates=3 in the guest cycle) |
| node wasm_translator/test_scene_save_roundtrip.mjs | 0 | 4/4 PASS |
| PB_HEADLESS=1 port/tests/verify_native_audio.sh | 0 | NATIVE-AUDIO PASS: device sink, 788 callbacks @ 42.99/s, 789 enqueues, dropped 0, 400 draws, PB_AUDIO=0 negative clean (redirected run, true exit) |
| PB_HEADLESS=1 port/tests/verify_native_save.sh | 0 | NATIVE-SAVE PASS: clean write, reload+repeat, corrupt recovery, 3 boots |

Side observation: the three Node guest tests each print
"[GLES bridge glTexImage2D] Invalid transfer size" once during boot. The
headless browser probe recorded zero console errors, so this is either
Node-harness-specific or a boot-path texture the browser path handles
differently. Tracked as finding S3 (Low).

## Headless probe evidence (browser track, menu scope)

Chrome 7,794 ms, page web/translated/index.html, viewport 1280×760:

- Boot: presents=38 at 3,878 ms (threshold >25), bootStatus="BOOT OK",
  firstFailure=null, unresolved=0, 0 failed fetches, 0 console errors,
  0 page errors over the whole session.
- Menu PCM before any gesture: pcmNonzeroSamples=2030, pcmBlocks=8,
  sink idle (no AudioContext yet — correct autoplay behaviour), drops 0,
  underruns 0. After a real puppeteer mouse click + ArrowRight (input events
  pointer:0→2, key:0→2): sink running, and by end of probe
  pcmNonzeroSamples=11664, pcmBlocks=162, callbacks 7→161, enqueues 162.
  Cadence: 154 callbacks over ≈3.9 s ≈ 39–43/s against the nominal
  23.22 ms buffer (43.07/s, wasm_translator/scene_runtime.mjs:1652).
  Drops = 0, underruns = 0.
- Music bridge: guest default state track=null, loop=false, played=0
  (nothing auto-starts — by design). Programmatic startMusic(0) (the
  "Payback music" playlist index → Java track 0) → ret=true,
  element paused=false, loop=true, volume=1, src=…/web/audio/music.m4a,
  currentTime=1.46 and advancing. This matches the real-input OPTIONS
  proof in docs/verification/P5_MUSIC_BRIDGE.md (real clicks, track 0,
  advancing element).
- Saves: after runtime.saveState() (saveStates=1), localStorage keys
  are exactly pbvfs:Backup.sav, pbvfs:Payback.ini, pbvfs:__paths;
  both saves are 35,660 base64 chars = 26,744 decoded bytes. No
  Resume_.sav, Retry.sav, or Slot*.ini keys exist after this flow.

Autoplay caveat (honest): tools/cover/launch.mjs always passes
--autoplay-policy=no-user-gesture-required, including in headless mode.
So "music plays in headless Chrome" here proves the bridge wiring, element
state and currentTime advance — it does not prove real-browser or iOS
autoplay unlock. Audibility is inferred from telemetry, never heard
(headless null output device). iOS/WebKit unlock remains untested
(PLAN M3.3 NOT STARTED).

## Findings by severity

| ID | Sev | Area | Finding | Evidence (file:line) |
|---|---|---|---|---|
| A1 | High | Web in-match audio | Menu/jingle PCM flows, but correct in-match per-voice audio (SFX, positional, speech) on the web track is still unproven/silent after the route: the pump's engineDrive top-up drives a single voice with fixed jingle arguments, not the guest's in-match voice allocator. Roadmap says "In-match guest PCM still silent after match entry (spawn watch: guest producer stops)". Native contrasts: engine keeps mixing through a match. | docs/PORTING_ROADMAP.md:74; open-work note docs/verification/AUDIO_INPUT_COMPLETION.md ("Open work" §1); top-up wasm_translator/scene_runtime.mjs:1674-1692 (threads.invoke(th, 0x130a54, 0x20, 0xac44)), default-ON :1503; this probe is menu-only (no match entry in 25 s budget), so it cannot refute A1 |
| A2 | Medium | Audio balance | Music plays through an independent HTMLAudioElement, entirely outside the PCM sink gain staging. Music-vs-SFX-vs-speech balance is unmeasured anywhere; there is no shared limiter/gain. If A1 is fixed, music at volume 1.0 looping may bury or be buried by SFX. | wasm_translator/music_bridge.mjs (bridge owns its element); limitation already noted in docs/verification/P5_MUSIC_BRIDGE.md ("plays independently of the OpenSL PCM sink; balance unmeasured") |
| A3 | Medium | Speech (.ama) | 514 .ama clips ship and are in the manifest, and the guest decodes Opus itself (no host .ama handling exists in runtime/VFS — verified by grep: zero hits). But no headless run in this sweep (or the gates above) triggers a speech line and attributes a PCM delta to it, so speech audibility is unverified on both tracks. Opus encode never executes (bucket evidence) — voice chat remains out of scope. | docs/reference/FEATURE_INVENTORY.md §6 (speech row); find web/assets/Data/Speech -name '*.ama' = 514 |
| I1 | Medium | Input latency (feel) | No end-to-end input→present latency is measured anywhere. By construction the worst case stacks: bridge queue wait until next guest step (dispatch only enqueues), single-flight rAF step loop, pump after step, plus desktop-controls' deliberate "first far MOVE waits for the anchor's eligible frame" (≤1 present ≈16 ms at 60 Hz). The 2–3 buffer sink lead (~46–70 ms, scene_runtime.mjs:1517-1522) is audio-only. | Enqueue-only dispatch wasm_translator/scene_runtime.mjs:1971-1994; step loop web/translated/run_v2.mjs:989-1018; anchor wait web/translated/desktop_controls.mjs:200-210,233,270 |
| I2 | Medium | Gamepad feel/coverage | Synthetic-only validation; no physical controller ever tested. Design choices needing a real pad: radial deadzone 0.15 with rescaling, aim 1.2 px/ms capped at 64 ms/frame, fire = RT(7) or A(0) only, B/Circle deliberately unbound, Start is a no-op while capture is active (cannot release capture — Esc only), no rumble/haptics. Polling itself is sound (rAF, no interval). | web/translated/gamepad_controls.mjs:19-41 (PAD table), :42-53 deadzone, pollStart gate; synthetic PASS recorded in AUDIO_INPUT_COMPLETION.md item 2 |
| I3 | Low | Inverted axes | Host layers contain no invert logic; the guest OPTIONS screen owns Invert X/Y (FEATURE_INVENTORY §2, Controls tables 0x386458ff). Host aim signs are matched to the mouse route by construction, but whether the guest invert setting is honoured on the desktop/gamepad routes (vs double-inverting against pointer-lock deltas) has never been measured headlessly. | web/translated/gamepad_controls.mjs aimDelta sign comment; port/src/window.m capture passes raw deltaX/deltaY to pb_input_capture_aim |
| I4 | Low | Escape / Android BACK | Web is correct and careful: Escape and BrowserBack both map to Android keycode 4 (web/input_bridge.js:36), auto-repeat Escape is suppressed, and the escape gate stops a captured Escape from leaking into the guest as BACK on keyup. Native: F8 (mac keycode 100) toggles capture (port/src/window.m:283); inside capture, Esc (code 4) releases capture and is not forwarded to the guest — so native-capture Esc can never trigger guest pause/back. By design, but undocumented for users. | web/input_bridge.js:36; web/translated/desktop_controls.mjs:372-388; web/translated/run_v2.mjs:715,733; port/src/window.m:283,291-296 |
| I5 | Low | Touch/mouse paths | Touch-action is none and capture/cancel handling is thorough (lostpointercapture cancels, window up/cancel fallbacks). Known constraints: hover moves without a down are ignored (anti-steer, by design); non-primary mouse buttons are ignored on the down path; desktop WASD→touch geometry is fixed at 1920×1080 surface coordinates scaled by canvas rect. All synthetic/emulated only — no physical touch device evidence (M3.1/M3.2). | web/translated/run_v2.mjs:323,613-630,663,677-683,708-713; web/translated/desktop_controls.mjs TOUCH table |
| S1 | Medium | Resume/retry/slot saves | Resume_.sav, _Resume_.sav, Retry.sav, Slot%d.ini exist only as engine string literals (FEATURE_INVENTORY §5). Host-side grep finds zero references in wasm_translator/, web/, port/src/ beyond the generic VFS. The generic mechanism (any /files/* path persists via the pbvfs store) would carry them if the guest writes them, but no test or probe has ever driven a mid-mission death/retry, pause-resume, or slot write: this probe's post-save key set is only the two proven files. | FEATURE_INVENTORY §5 table; wasm_translator/scene_runtime.mjs:713-760 (generic store); probe lsKeys above |
| S2 | Medium | Immediate-unload save loss | pagehide save is fire-and-forget (.catch(()=>{})) and races JSPI teardown: settings changed without a prior tab-hide can be lost on immediate reload/close. Native equivalent: no signal handler and no window-close autosave; save happens only with PB_SAVE_STATE=1 on clean exit after a fixed 1 s wait. | web/translated/run_v2.mjs:848-852; docs/verification/SAVE_WRITE_ROUNDTRIP.md Limitations; docs/verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md Limitations |
| S3 | Low | GL/texture warning noise | Every Node guest boot in the gates above prints "[GLES bridge glTexImage2D] Invalid transfer size" once; the browser probe saw zero console errors. Either a Node-only harness artifact or a real zero-size upload the browser bridge tolerates differently. Not investigated in this sweep (no source change allowed). | Repro: node wasm_translator/test_music_bridge.mjs (output in sweep log) |
| S4 | Low | Save-store hygiene | The pbvfs localStorage index only ever grows (paths appended, never pruned); a quota failure degrades silently to session-only saves with only a stats warning — the player is never told saves stopped persisting. Byte-level corruption recovery is proven only for truncated Payback.ini/Backup.sav (37 B/19 B seeds); single-byte flips of the obfuscated save revert rather than recover, and slot files (S1) have no corruption story at all. | wasm_translator/scene_runtime.mjs:728-760 (loadAll/save catch → warning); docs/verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md (flip probe) |
| L1 | Low (by design) | WebGL context loss | Handler stops stepping, pauses music, best-effort saves, and reports "reload required"; webglcontextrestored is a logged no-op because guest GL objects are never rebuilt. Correct/honest, but the user experience is a frozen frame until manual reload — no auto-reload or reload button. | web/translated/run_v2.mjs:823-847; docs/verification/M3_5_LIFECYCLE_RECOVERY.md claim 4 |
| L2 | Low | AudioContext interruption | Resume is gesture-driven and visibility return resumes only if a gesture ever unlocked the sink — correct for autoplay. But there is no statechange/interruption listener: an OS-level interruption (call, Siri, route change) on mobile that suspends the context mid-session has no recovery path except the next pointer/key gesture. Untested on hardware (M3.3). | wasm_translator/scene_audio.mjs:338-353; web/translated/run_v2.mjs:769-783,803-808 |
| — | PASS | Assets | Manifest completeness verified directly: 841 entries, 0 missing on disk, 0 manifest-only; on-disk extras = 1 (.DS_Store, finding A4 below). 514 .ama, 76 .glsl shaders counted. SoundData.dat = 1,302,159 B (web/assets/Data/Additional/SoundData.dat, sha256 2b0bd1a0…); music.m4a = 1,601,847 B, sha256 b5c8af7a… = APK extraction. Boot probe: 0 failed fetches. | wasm_translator/asset_manifest.json vs web/assets/ walk (this sweep); docs/verification/P5_MUSIC_BRIDGE.md Scope |
| A4 | Info | Asset hygiene | web/assets/.DS_Store is the sole on-disk file not in the manifest (842 files on disk vs 841 manifest entries). Harmless today (guest never requests it) but it is served by any static server rooted at the repo and will drift counts in future manifest audits. | This sweep's manifest walk |

## Lifecycle summary (task 5)

- Hide/show: visibilitychange hidden → cancel pointers, clear escape
  gate, music.pauseForBackground(), saveState()
  (web/translated/run_v2.mjs:789-800); visible → resumeAudio() (only if
  previously unlocked) then music.resumeFromBackground()
  (:803-808). Proven headlessly 10/10 in
  docs/verification/M3_5_LIFECYCLE_RECOVERY.md and in Node 8/8 here;
  not re-driven in this probe (25 s budget spent on boot+audio+saves).
- WebGL loss: L1 above.
- AudioContext: L2 above. Pre-gesture the sink stays idle and the pump
  runs at a 250 ms token pace instead of burning 43 mixer runs/s
  (scene_runtime.mjs:1652) — measured in-probe (sink idle → running after
  the click, no drops).

## Suggested fixes (ordered, smallest first)

1. A1: A/B the in-match route with engineDrive on/off while sampling
   pcmNonzeroSamples attributed per guest voice; the fix target is the
   guest thread/allocator that stops spawning voices in-match on web, not a
   louder jingle top-up. Gate: a headless match-entry probe asserting nz
   growth and non-jingle voice activity.
2. S1: Drive death→Retry and pause→Resume headlessly; assert
   Retry.sav/Resume_.sav appear in pbvfs and survive reload. If the
   guest never writes them on this path, record that as the finding instead
   of assuming the generic VFS covers it.
3. I1: Add event.timeStamp → next-present delta telemetry to the
   existing input counters and measure p50/p95; only then tune the anchor
   wait in desktop_controls.mjs.
4. A2/A3: One simultaneous music+SFX+speech capture (native WAV gate
   extended into a match) to set bridge gain vs sink gain from measurement.
5. S2: Surface a "save may not have flushed" warning on pagehide
   when saveState() does not settle; native: SIGTERM/window-close handler
   calling the same 0x31d0d8 flush instead of relying on PB_SAVE_STATE.
6. I2/I3: Physical-gamepad session + headless Invert-Y A/B (set guest
   invert, capture aim payload sign on mouse, WASD-aim and gamepad routes).
7. S3/S4/A4: Identify the zero-size glTexImage2D caller; show a
   visible "saves unavailable" notice when the pbvfs store throws;
   git-ignore/remove web/assets/.DS_Store.

## Limitations of this audit

- Menu-scope browser probe only: no match was entered within the 25 s
  headless budget, so A1/A3/S1 are assessed from prior records plus source,
  not refuted or confirmed by new match evidence.
- Headless Chrome runs with --autoplay-policy=no-user-gesture-required
  (see caveat) and a null audio device: PCM nz counts and element
  currentTime are real measurements; audibility and latency feel are not.
- No physical Android/iOS device, gamepad, touchscreen, or speaker was
  used. M3.1–M3.4 remain NOT STARTED.
- Asset verification is manifest-vs-disk + boot-fetch cleanliness, not
  per-format decode verification (textures/shaders/speech decoding inside
  the guest are covered only to the extent boot exercised them).

## Regression gates to keep green

cd web && npm test (195/195) · node wasm_translator/test_music_bridge.mjs
(8/8) · node wasm_translator/test_lifecycle_recovery.mjs (8/8) ·
node wasm_translator/test_scene_save_roundtrip.mjs (4/4) ·
PB_HEADLESS=1 port/tests/verify_native_audio.sh ·
PB_HEADLESS=1 port/tests/verify_native_save.sh — all exit 0 in this sweep,
plus scene.wasm sha256 6543e22b…189f unchanged and
git diff --check exit 0 (re-verified at handoff).