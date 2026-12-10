# Universal plan

One ordered backlog for the whole port. [PORTING_ROADMAP.md](docs/PORTING_ROADMAP.md)
defines *what complete means* and tracks the target matrix;
[AGENTS.md](AGENTS.md) defines the rules; [docs/AGENT_PLAYBOOK.md](docs/AGENT_PLAYBOOK.md)
explains how to build and measure. This file answers **"what do I do next, and how do I
know it is done?"**

Status labels are the ones defined in AGENTS.md: `NOT STARTED`, `IN PROGRESS`,
`BLOCKED`, `PASS (SCOPED)`, `COMPLETE`. Nothing here is a release sign-off.

---

## How to work an item

1. Take the top item from the **Next work queue** in
   [PORTING_ROADMAP.md](docs/PORTING_ROADMAP.md) — that queue is authoritative for
   priority — and find its row here for the acceptance criterion.
2. Write the hypothesis and the experiment that could falsify it *before* editing code.
3. Make the smallest change that tests it. Keep diagnostics opt-in.
4. Verify with the acceptance criterion listed on the item, not with a proxy.
5. Update the item's status and the roadmap with evidence, artifact hash, and limits.

An item is only `COMPLETE` when its acceptance criterion is demonstrated on every
declared target for that item. Emulator/synthetic evidence is `PASS (SCOPED)`.

---

## Phase 0 — Foundations

| ID | Item | Status | Acceptance |
|---|---|---|---|
| F0.1 | Clean-clone build path | `PASS (SCOPED)` | `build_scene.py`, `run_all.sh`, validators, `make -C port pbnative`, and `cd web && npm test` verified from a clean-checkout snapshot with only tracked files + documented proprietary inputs. Mobile/other hosts and uncached `npm ci` not separately tested. |
| F0.2 | Automated baseline suite | `PASS (SCOPED)` | `cd web && npm test` runs and its 195-check baseline is reproducible locally |
| F0.3 | Coverage harness reproducible from the repo | `COMPLETE` | `tools/cover/build_index.py` regenerates the indexes; probes import in-repo helpers only; instrumented modules stay outside the shipped artifact |
| F0.4 | Agent documentation set | `COMPLETE` | Playbook, plan, testing, architecture and roadmap agree with each other and with the tree |
| F0.5 | Pinned artifact discipline | `COMPLETE` | `scene.wasm` is byte-identical to the pinned hash after every instrumented run; validators reject instrumented modules |

## Phase 1 — Web desktop completeness

The browser track is the most-advanced target. Close these before claiming web desktop
is complete.

| ID | Item | Status | Acceptance |
|---|---|---|---|
| W1.1 | Save **write** path observed and working | `PASS (SCOPED)` | Changed settings (`Speed units: < KM/H >`, `Gender: < FeMaLe >`) persist via `onSaveInstanceStateNative` (`0x31d0d8` on `visibilitychange` hidden) and survive Chrome reload on uninstrumented `scene.wasm`; `test_scene_save_roundtrip.mjs` 4/4 passes. Bidirectional Android/port cross-load is `PASS (SCOPED)` only for the tested boots: the port loads an Android save (17 volatile bytes on re-save; [forward comparison](docs/verification/P6_ANDROID_SAVE_COMPARISON.md)) and original Android on MuMu loads a port save (boots to menu/OPTIONS, KM/H shown, 29 volatile bytes on re-save, logcat clean; [reverse cross-load](docs/verification/P6_ANDROID_REVERSE_CROSSLOAD.md)). Limitations remain explicit: clean defaults are not byte-identical (260B, non-apples-to-apples profiles), Android-after mixes toggle+match state, checksum validation-vs-ignore is ambiguous, scope is menu/OPTIONS only, and MuMu is an emulator not physical hardware — full interchangeability beyond the tested boots is not claimed. Immediate unload without prior tab-hide (`pagehide`) remains open. |
| W1.2 | Identify and drive the save serializer | `COMPLETE` | Verified `0x31d0d8` → `APP_CMD_SAVE_STATE` (`0xc`, `0xed178`) → `0x1575b8` → `0x210b58` → `0x1da718` (26,744 bytes) → `0xef7ec` executing in Chrome via watch counters and byte diffs, with `0x1eb340` restore on reload. |
| W1.3 | In-match music | `PASS (SCOPED)` | Bundled `music.m4a` plays via the host bridge when "Payback music" is selected with real OPTIONS clicks; see [P5_MUSIC_BRIDGE.md](docs/verification/P5_MUSIC_BRIDGE.md). In-race continuity, speaker audibility and iOS unlock remain open. |
| W1.4 | Match entry under throttling | `PASS (SCOPED)` | Hidden-tab and frozen-tab entry keep presentation alive; see [W1_4_THROTTLED_ENTRY.md](docs/verification/W1_4_THROTTLED_ENTRY.md). CPU-throttled slow-device load stall is guest decode work tracked under R4.2. |
| W1.5 | Coverage triage of never-executed code | `COMPLETE` | Every never-executed function ≥500 instructions carries a named, evidenced bucket; D9i hypothesis measured and falsified (save produced via `0x31d0d8` → `0x210b58` → `0x1da718` → `0xef7ec` without `0x1518a0`/`0x16282c`). See [W1_5_W1_6_COVERAGE_TRIAGE.md](docs/verification/W1_5_W1_6_COVERAGE_TRIAGE.md) and [bucket_report.md](tools/cover/bucket_report.md) |
| W1.6 | Remaining reachable coverage | `IN PROGRESS` | Drive the 25 functions / 24,866 instructions called from already-executed code and classified by gate (the only class where content can still move the number, ~3.7 points); see [W1_5_W1_6_COVERAGE_TRIAGE.md](docs/verification/W1_5_W1_6_COVERAGE_TRIAGE.md) |
| W1.7 | Visual acceptance harness | `BLOCKED` | `web/translated/acceptance.mjs` passes against approved references. Staging now supports all 8 labels as explicit-supplied (`web/translated/refresh_and_test.sh`; [explicit staging](docs/verification/W1_7_EXPLICIT_STAGING.md), [reference plan](docs/verification/W1_7_REFERENCE_PLAN.md)), 7/8 Android candidates exist, `how_to_play` is missing, and user approval is still required — no gate run/pass is claimed. **Do not** weaken the gate. |

## Phase 2 — Native parity

| ID | Item | Status | Acceptance |
|---|---|---|---|
| N2.1 | Native boot and playable campaign | `PASS (SCOPED)` | `./play_native.sh`, Campaign → Crook → One Man Army, playable with mouse/keyboard |
| N2.2 | Native GL contract | `PASS (SCOPED)` | `port/tests/verify_gl_errors.sh` passes |
| N2.3 | Native audio contract | `PASS (SCOPED)` | `port/tests/verify_native_audio.sh` passes headless (`PB_HEADLESS=1`, no window); see [N2.3 record](docs/verification/N2_3_NATIVE_AUDIO_HEADLESS.md). In-match audio correctness and real-device validation remain open. |
| N2.4 | Native save round trip | `PASS (SCOPED)` | `PB_HEADLESS=1 port/tests/verify_native_save.sh` passes 3-boot write/reload/corrupt-recovery via `0x31d0d8`; native UI-edited settings mutation and window-close auto-save remain open; see [N2_4_NATIVE_SAVE_ROUNDTRIP.md](docs/verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md) |
| N2.5 | Native reproducibility | `PASS (SCOPED)` | Clean checkout rebuilds `pbnative` with documented toolchain; see [N2.5 record](docs/verification/N2_5_NATIVE_REPRODUCIBILITY.md). Whole-file hashes vary with linker metadata; code section is reproducible. |

## Phase 3 — Mobile browsers

Nothing in this phase can be closed by emulation; `M3.1`–`M3.4` remain `NOT STARTED` (`M3.5` is desktop-scoped only, below).

| ID | Item | Status | Acceptance |
|---|---|---|---|
| M3.1 | Android Chrome on hardware | `NOT STARTED` | Boots and plays on a physical Android device with touch controls |
| M3.2 | iOS Safari/WebKit on hardware | `NOT STARTED` | Boots and plays on a physical iPhone/iPad |
| M3.3 | Audio unlock on mobile | `NOT STARTED` | Audio starts after a user gesture on both mobile browsers |
| M3.4 | Memory/perf budget on low-end hardware | `NOT STARTED` | Stays within documented budgets on representative low-end devices |
| M3.5 | Lifecycle/background recovery | `IN PROGRESS` | Desktop-scoped Chrome hide/show music pause/resume + `saveState()` + honest `webglcontextlost` verified 10/10 headless; see [M3_5_LIFECYCLE_RECOVERY.md](docs/verification/M3_5_LIFECYCLE_RECOVERY.md). Physical Android/iOS hardware still required |

## Phase 4 — Release hardening

| ID | Item | Status | Acceptance |
|---|---|---|---|
| R4.1 | No high/critical compatibility defects | `IN PROGRESS` | Earlier desktop register (0 Critical/0 High, 6 Medium; [R4_1_R4_2_PERF_AND_DEFECTS.md](docs/verification/R4_1_R4_2_PERF_AND_DEFECTS.md)) is superseded for overall sign-off by the 2026-12-10 audits below (High: F1, A1, M1 feature-completeness; G1 High-severity now `PASS (SCOPED)` for desktop web — see audit table below). No 100% sign-off is claimed. |
| R4.2 | Performance budget on all targets | `IN PROGRESS` | Desktop web + native headless baselines measured, but match-entry stall, frame variance and measurement caveats below remain open; F3 code defect is `PASS (SCOPED)` (see F3 row) while overall FPS F1/F2/F5/F6 remain `IN PROGRESS`; after-fix headless measurement found no measurable FPS/variance change attributable to F3 (entry ~6.8s unchanged; in-match 38.2-56.6/s brackets baseline; headless presents != displayed FPS; see [after-fix measurement](docs/verification/AUDIT_R4_2_FPS_AFTER_FIX.md)); mobile hardware and formal thresholds also open. See [AUDIT_R4_2_FPS_LAG.md](docs/verification/AUDIT_R4_2_FPS_LAG.md) and [F3 fix](docs/verification/AUDIT_R4_2_FPS_FIX_TELEMETRY.md) (supersedes the earlier PASS (SCOPED) baseline-only reading). |
| R4.3 | Unavailable services scoped explicitly | `PASS (SCOPED)` | Photon, GMS, cloud-save merge, AGAPI, ads/billing, PairIP, and Android device playlists explicitly scoped and evidenced without simulation; see [FEATURE_INVENTORY.md](docs/reference/FEATURE_INVENTORY.md) |
| R4.4 | Clean-clone end-to-end | `PASS (SCOPED)` | Desktop automated build & test path verified (`F0.1`); mobile targets and literal clean-clone of uncommitted changes remain open; see [R4_4_R4_5_RELEASE_GATES.md](docs/verification/R4_4_R4_5_RELEASE_GATES.md) |
| R4.5 | Regression suite covers claimed behaviour | `PASS (SCOPED)` | Full automated suite passes reproducibly (`run_all.sh`, `cd web && npm test` 195/195, `verify_native_save.sh`, `verify_native_audio.sh`); see [R4_4_R4_5_RELEASE_GATES.md](docs/verification/R4_4_R4_5_RELEASE_GATES.md) |

---

## Audit findings — 2026-12-10

Dated, headless/scoped evidence on pinned scene.wasm 6543e22b...3189f — not a 100% sign-off and not proof on real mobile hardware or a real window. Severity is the audit ranking; status is the fix/acceptance state, not diagnosis done.
Full records: [FPS](docs/verification/AUDIT_R4_2_FPS_LAG.md) · [FPS F3 telemetry fix](docs/verification/AUDIT_R4_2_FPS_FIX_TELEMETRY.md) · [FPS after-fix](docs/verification/AUDIT_R4_2_FPS_AFTER_FIX.md) · [graphics](docs/verification/AUDIT_W1_7_GRAPHICS_FIDELITY.md) · [graphics G1 DPR fix attempt](docs/verification/AUDIT_W1_7_GRAPHICS_FIX_DPR.md) · [graphics UI scaling fix](docs/verification/GRAPHICS_UI_SCALING_FIX.md) · [graphics UI scaling landing](docs/verification/GRAPHICS_UI_SCALING_LANDING.md) · [physics/NPC](docs/verification/AUDIT_PHYSICS_NPC_CLIPPING.md) · [multiplayer](docs/verification/AUDIT_MULTIPLAYER_NETWORKING.md) · [audio/input/assets/saves](docs/verification/AUDIT_AUDIO_INPUT_ASSETS_SAVES.md).

| ID | Sev / status | Problem -> acceptance |
|---|---|---|
| F1 | High · IN PROGRESS | Match-entry guest VP8L decode stall (f_3009b0, 6.8-7.3s, ~21 presents/s during entry) -> entry presents stay responsive on desktop web without guest-behaviour change; re-measure with the audit probe. |
| F2 | Medium-High · IN PROGRESS | In-match variance: mean 46-51 presents/s but gaps to 88-102ms -> p95/max gaps within a documented budget in-match. |
| F3 | High-Medium · PASS (SCOPED) | Per-host-call telemetry Array.shift tax at ~100k calls/s -> code defect resolved in web runtime: ring buffer in `wasm_translator/scene_runtime.mjs` (no per-call allocation / no `Array.shift()`, chronological `stats.calls` preserved; tests green); see [F3 fix](docs/verification/AUDIT_R4_2_FPS_FIX_TELEMETRY.md). Overall FPS F1/F2/F5/F6 remain `IN PROGRESS` — after-fix headless measurement found no measurable FPS/variance change attributable to F3 (entry ~6.8s unchanged; in-match 38.2-56.6/s brackets baseline; headless presents != displayed FPS; see [after-fix measurement](docs/verification/AUDIT_R4_2_FPS_AFTER_FIX.md)) -> headless A/B to prove any FPS/frame-gap improvement. |
| F4 | Medium · NOT STARTED | Global snapshot/restore on reentrant callbacks ~24% of entry CPU -> reduce/avoid full restore on the entry hot path, proven by profile. |
| F5 | Medium-High · NOT STARTED | Audio pump coupled to the guest-stepping rAF loop (pump drives pacing; audio off collapses presents) -> decouple pacing from audio callbacks. |
| F6 | Medium · IN PROGRESS | Measurement caveat: headless presents != displayed FPS (no vsync/backpressure); 31.9/s vs ~52/s menu discrepancy unresolved -> reconcile counting method before quoting FPS. |
| G1 | High · `PASS (SCOPED)` | DPR/backing-store blur -> boot-time DPR-aware backing store landed for desktop web (`web/translated/index.html` boot script: backing = CSS × min(devicePixelRatio,2), 1920×1080 floor, 16:9 preserved; `wasm_translator/scene_runtime.mjs` proportional `jniDensity = 2.625 × backingWidth/1920` when no explicit `jniConfig.density` is given). Verified headless DPR1/DPR2: menu band fractions identical to the DPR1 baseline, PLAY/OPTIONS clicks correct (PLAY opens the PLAY submenu, not CUSTOMISE), DPR2 gameplay intro full-bleed, narrow-window 1920×1080 floor unchanged; see [G1 landing](docs/verification/GRAPHICS_UI_SCALING_LANDING.md), [scaling fix](docs/verification/GRAPHICS_UI_SCALING_FIX.md) and earlier [G1 DPR fix attempt](docs/verification/AUDIT_W1_7_GRAPHICS_FIX_DPR.md). Limitations: CDP-emulated DPR2 headless only (no real Retina/Android panel), boot-time sizing only (no mid-session resize), secondary FBO stays logical 731x411. |
| W1.7 | BLOCKED | No approved/user-approved reference captures yet (`how_to_play` missing; 7/8 Android candidates exist, all 8 labels stageable as explicit-supplied via `refresh_and_test.sh`) -> strict acceptance.mjs gate passes; no gate run/pass claimed; do not weaken the gate. See [W1.7 reference plan](docs/verification/W1_7_REFERENCE_PLAN.md) and [explicit staging](docs/verification/W1_7_EXPLICIT_STAGING.md). |
| G2 | Low-Medium · NOT STARTED | Stencil/MSAA fidelity unverified -> confirm guest use and match Android behaviour per pass. |
| G3 | Unknown · NOT STARTED | HQ-variant asset-selection hypothesis unproven -> falsify/confirm which variant the guest requests. |
| P1 | Medium · NOT STARTED | dt-spike tunnelling (clip-through) hypothesis unconfirmed, not reproduced headlessly -> driven long-play/water-edge repro or falsification. |
| P2 | Medium · NOT STARTED | FMAXNM/FMINNM NaN-propagation hypothesis unconfirmed -> differential NaN tests on the physics path. |
| P3 | Medium · NOT STARTED | Entity-table/layout unknown (missing collision data falsified for map 6: 6.cmap/6.zones load at full size, 0 asset misses) -> identify entity/collision tables for the repro map. |
| M1 | HIGH completeness · NOT STARTED | Multiplayer unimplemented; documented R4.3 scope exclusion (PASS (SCOPED) = scope only, not working). Phased: native transport -> native Photon Cloud -> browser relay (guest has no WebSocket/TLS transport class). No stub presented as a connection. |
| A1 | HIGH · IN PROGRESS | Web in-match per-voice SFX/speech unproven (host engineDrive jingle != guest allocator; guest producer stops voices after entry) -> guest-allocated SFX/speech audible in-match on desktop web. |
| A2 | Medium · NOT STARTED | Music/SFX balance unverified -> measured balance vs reference in menu and in-match. |
| A3 | Medium · NOT STARTED | .ama speech untriggered -> a triggered, audible .ama speech line in-match. |
| I1 | Medium · NOT STARTED | Input latency unmeasured -> end-to-end latency figure on desktop web/native. |
| I2 | Medium · NOT STARTED | Gamepad synthetic-only -> physical-pad play incl. disconnect/reconnect (mobile pads likewise). |
| S1 | Medium-High · NOT STARTED | Resume/Retry/Slot saves unexercised -> each path writes and reloads changed state. |
| S2 | Medium-High · IN PROGRESS | Immediate-unload pagehide save race; native window-close autosave open (tab-hide/saveState() paths are PASS (SCOPED)) -> save survives immediate reload/close. |
| L1 | Low · PASS (SCOPED) | WebGL context loss = reload-by-design, honestly reported (desktop Chrome headless only, M3.5) -> mobile/real-window recovery still required. |
| L2 | Medium · NOT STARTED | AudioContext interruption recovery unproven -> resume correctly after interruption on desktop (and mobile when tested). |

---

## Known-bad state (do not "fix" by weakening gates)

- `web/translated/acceptance.mjs` currently rejects. This is a **setup/evidence** gap
  (`no-references`), not a visual pass and not a harness bug to be patched around.
  Explicit-supplied staging for all 8 labels now exists via `refresh_and_test.sh`
  with 7/8 Android candidates, but `how_to_play` is missing and user approval is
  still required, so no gate run/pass is claimed and W1.7 remains BLOCKED.
- Browser save-write round-trip (`W1.1`) passes for tab-hide (`visibilitychange`) and `saveState()`. Bidirectional Android/port cross-load is `PASS (SCOPED)` for the tested menu/OPTIONS boots only (port loads Android save, 17 volatile bytes on re-save; original Android on MuMu loads port save, 29 volatile bytes on re-save, KM/H shown, logcat clean) — clean defaults are not byte-identical (260B, non-apples-to-apples), Android-after mixes toggle+match state, checksum validation-vs-ignore is ambiguous, and MuMu is an emulator not physical hardware; full interchangeability beyond the tested boots is not claimed. Immediate reload/close without prior tab-hide (`pagehide` async JSPI race) remains open.
- Coverage percentage is not a compatibility metric. A patch that raises instruction
  coverage while changing guest-visible behaviour is a regression.

## Out of scope unless explicitly re-scoped

- Android-only integration paths (cloud save merge against the original service,
  APK-coupled JNI entry points) beyond gracefully degrading.
- Photon multiplayer against a live server.
- Desktop/iOS-only asset variants (for example the lossy WebP skydome decoder), which
  this build's assets never request.

Each exclusion above is recorded with evidence in
[bucket_report.md](tools/cover/bucket_report.md) and must be re-examined if the
declared target changes.
