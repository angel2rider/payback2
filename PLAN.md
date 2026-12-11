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
| W1.1 | Save **write** path observed and working | `PASS (SCOPED)` | Changed settings (`Speed units: < KM/H >`, `Gender: < FeMaLe >`) persist via `onSaveInstanceStateNative` (`0x31d0d8` on `visibilitychange` hidden) and survive Chrome reload on uninstrumented `scene.wasm`; `test_scene_save_roundtrip.mjs` 4/4 passes. Bidirectional Android/port cross-load is `PASS (SCOPED)` only for the tested boots: the port loads an Android save (17 volatile bytes on re-save; [forward comparison](docs/verification/P6_ANDROID_SAVE_COMPARISON.md)) and original Android on MuMu loads a port save (boots to menu/OPTIONS, KM/H shown, 29 volatile bytes on re-save, logcat clean; [reverse cross-load](docs/verification/P6_ANDROID_REVERSE_CROSSLOAD.md)). Limitations remain explicit: clean defaults are not byte-identical (260B, non-apples-to-apples profiles), Android-after mixes toggle+match state, checksum validation-vs-ignore is ambiguous, scope is menu/OPTIONS only, and MuMu is an emulator not physical hardware — full interchangeability beyond the tested boots is not claimed. Immediate unload is now best-effort `PASS (SCOPED)`: debounced idle save (1500ms quiet) + `beforeunload`/`pagehide` kickoff (`web/translated/run_v2.mjs`:1026-1060; `test_pagehide_save.mjs` 4/4 ×3 + quiet-window rerun 4/4, reload survival observed not guaranteed; `saveState` provably cannot complete in unload — needs a MessageChannel macrotask turn); changes inside the 1.5s debounce window can be lost and tab-close post-fix is unverified; headless desktop Chrome only. See [Wave 2 record](docs/verification/WAVE2_2026-12-11.md) §1. |
| W1.2 | Identify and drive the save serializer | `COMPLETE` | Verified `0x31d0d8` → `APP_CMD_SAVE_STATE` (`0xc`, `0xed178`) → `0x1575b8` → `0x210b58` → `0x1da718` (26,744 bytes) → `0xef7ec` executing in Chrome via watch counters and byte diffs, with `0x1eb340` restore on reload. |
| W1.3 | In-match music | `PASS (SCOPED)` | Bundled `music.m4a` plays via the host bridge when "Payback music" is selected with real OPTIONS clicks; see [P5_MUSIC_BRIDGE.md](docs/verification/P5_MUSIC_BRIDGE.md). In-race continuity, speaker audibility and iOS unlock remain open. |
| W1.4 | Match entry under throttling | `PASS (SCOPED)` | Hidden-tab and frozen-tab entry keep presentation alive; see [W1_4_THROTTLED_ENTRY.md](docs/verification/W1_4_THROTTLED_ENTRY.md). CPU-throttled slow-device load stall is guest decode work tracked under R4.2. |
| W1.5 | Coverage triage of never-executed code | `COMPLETE` | Every never-executed function ≥500 instructions carries a named, evidenced bucket; D9i hypothesis measured and falsified (save produced via `0x31d0d8` → `0x210b58` → `0x1da718` → `0xef7ec` without `0x1518a0`/`0x16282c`). See [W1_5_W1_6_COVERAGE_TRIAGE.md](docs/verification/W1_5_W1_6_COVERAGE_TRIAGE.md) and [bucket_report.md](tools/cover/bucket_report.md) |
| W1.6 | Remaining reachable coverage | `IN PROGRESS` | Drive the 25 functions / 24,866 instructions called from already-executed code and classified by gate (the only class where content can still move the number, ~3.7 points); see [W1_5_W1_6_COVERAGE_TRIAGE.md](docs/verification/W1_5_W1_6_COVERAGE_TRIAGE.md). Experiments 5/4/3/2 falsified over visited screens/profiles (Exp5 `cov_1425a4`; Exp4 `cov_1c6828`; Exp3 `cov_141828`/`cov_1b0fb0` MAIN/PLAY/CUSTOMISE/HELP/OPTIONS/GRAPHICS; Exp2 `cov_168d68` 75s drive profile) — scoped falsifications; remaining A-cluster masters, Group B asset audit, `cov_1518a0`/`cov_16282c`, Exp3 truncated cells (see [Wave 3 record](docs/verification/WAVE3_2026-12-11.md) §6). |
| W1.7 | Visual acceptance harness | `BLOCKED` | `web/translated/acceptance.mjs` passes against approved references. Staging now supports all 8 labels as explicit-supplied (`web/translated/refresh_and_test.sh`; [explicit staging](docs/verification/W1_7_EXPLICIT_STAGING.md), [reference plan](docs/verification/W1_7_REFERENCE_PLAN.md)), 7/8 Android candidates exist, `how_to_play` is missing, and user approval is still required — no gate run/pass is claimed. **Do not** weaken the gate. |

## Phase 2 — Native parity

| ID | Item | Status | Acceptance |
|---|---|---|---|
| N2.1 | Native boot and playable campaign | `PASS (SCOPED)` | `./play_native.sh`, Campaign → Crook → One Man Army, playable with mouse/keyboard |
| N2.2 | Native GL contract | `PASS (SCOPED)` | `port/tests/verify_gl_errors.sh` passes |
| N2.3 | Native audio contract | `PASS (SCOPED)` | `port/tests/verify_native_audio.sh` passes headless (`PB_HEADLESS=1`, no window); see [N2.3 record](docs/verification/N2_3_NATIVE_AUDIO_HEADLESS.md). In-match audio correctness and real-device validation remain open. |
| N2.4 | Native save round trip | `PASS (SCOPED)` | `PB_HEADLESS=1 port/tests/verify_native_save.sh` passes 3-boot write/reload/corrupt-recovery via `0x31d0d8`, extended (green ×2, boots 4–8) with SIGINT/SIGTERM flush via `0x31d0d8` (`pb_save_state_flush` in `port/src/main.c`: TERM 143, INT 130 restore, opt-out, tap-mutation persists 78B/3B). Limitations: window-close static-only unexercised; UI mutation unnamed bytes (no OCR); SIGKILL unhandleable; see [N2_4_NATIVE_SAVE_ROUNDTRIP.md](docs/verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md) and [Wave 1 record](docs/verification/WAVE1_2026-12-10.md) §8. Wave-3 exit-teardown: post-flush `_exit` (`pb_graceful_exit` `port/src/main.c:709`, `PB_EXIT_ATEXIT` opt-out); MP graceful 3/3 clean identical datagram tuples (was 1-of-2 SIGSEGV img+0x346424); `verify_native_save` 8-boot PASS; windowed close untested live, dtors skipped by design post-flush (see [Wave 3 record](docs/verification/WAVE3_2026-12-11.md) §2) |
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
| F4 | Medium · PASS (SCOPED) | Global snapshot/restore on reentrant callbacks ~24% of entry CPU -> snapshot-once-per-qsort shipped (`scene_threads` `invokeNestedBatch:549` + `scene_libc` qsort batch): qsort 471,338 calls / 90 acquires (was 439,537 acquires), snapshot cluster 16.48%→0.03% entry+2s profiler wall; validators 63 PASS unmodified. Limitations: looper path unchanged; conforming-comparator assumption documented; headless profile ≠ displayed FPS. Regression gate: `validate_scene_threads.mjs` + entry `nestedStats` probe (see [Wave 3 record](docs/verification/WAVE3_2026-12-11.md) §1). |
| F5 | Medium-High · IN PROGRESS | Audio pump coupled to the guest-stepping rAF loop (pump drives pacing; audio off collapses presents) -> decouple pacing from audio callbacks. Opt-in step-quiescent timer behind `?pumpTimer=1` in `run_v2.mjs` (default OFF); on-mode clean in-match + hidden-freeze via JS visibility path (ticks 758→758→805; CDP tab-hide unavailable in Chrome 158, true tab-hide pending); A/B reduced-n=2 no callback regression → default stays OFF (see [Wave 2 record](docs/verification/WAVE2_2026-12-11.md) §3 and [Wave 3 record](docs/verification/WAVE3_2026-12-11.md) §7). |
| F6 | Medium · IN PROGRESS | Measurement definition resolved (see [Wave 1 record](docs/verification/WAVE1_2026-12-10.md) §7): event = `eglSwapBuffers` at runtime sink once; estimator = unconditional ΔN/Δt anchored BOOT OK+1s over 5s incl. stalls + gap p95/max; label "headless guest presents/s", never FPS (displayed FPS only via compositor-presented frames). Discrepancy explained: 31.9 = unconditional incl. ~2.9s freeze; ~52 = presenting-state. Real-window measurement still open -> reconcile counting method before quoting FPS. HUD label aspect done ("presents/s"); measurement stays `IN PROGRESS` (see [Wave 2 record](docs/verification/WAVE2_2026-12-11.md) §3). |
| G1 | High · `PASS (SCOPED)` | DPR/backing-store blur -> boot-time DPR-aware backing store landed for desktop web (`web/translated/index.html` boot script: backing = CSS × min(devicePixelRatio,2), 1920×1080 floor, 16:9 preserved; `wasm_translator/scene_runtime.mjs` proportional `jniDensity = 2.625 × backingWidth/1920` when no explicit `jniConfig.density` is given). Verified headless DPR1/DPR2: menu band fractions identical to the DPR1 baseline, PLAY/OPTIONS clicks correct (PLAY opens the PLAY submenu, not CUSTOMISE), DPR2 gameplay intro full-bleed, narrow-window 1920×1080 floor unchanged; see [G1 landing](docs/verification/GRAPHICS_UI_SCALING_LANDING.md), [scaling fix](docs/verification/GRAPHICS_UI_SCALING_FIX.md) and earlier [G1 DPR fix attempt](docs/verification/AUDIT_W1_7_GRAPHICS_FIX_DPR.md). Limitations: CDP-emulated DPR2 headless only (no real Retina/Android panel), boot-time sizing only (no mid-session resize), secondary FBO stays logical 731x411. |
| W1.7 | BLOCKED | No approved/user-approved reference captures yet (`how_to_play` missing; 7/8 Android candidates exist, all 8 labels stageable as explicit-supplied via `refresh_and_test.sh`) -> strict acceptance.mjs gate passes; no gate run/pass claimed; do not weaken the gate. See [W1.7 reference plan](docs/verification/W1_7_REFERENCE_PLAN.md) and [explicit staging](docs/verification/W1_7_EXPLICIT_STAGING.md). |
| G2 | Low-Medium · PASS (SCOPED) | Headless DPR1 decisive run (22.3s, boot→menu→match, 16,265 guest GL dispatches): 0 stencil handlers, 0 multisample storage, 0 blit; `glClear` only COLOR\|DEPTH (0x4100); `glEnable` never 0xB90. Guest `eglChooseConfig` attribs `[[0x3033,4],[0x3022,8],[0x3023,8],[0x3024,8],[0x3025,16],[0x3040,4],[0x3038,0]]` — `EGL_SAMPLES`/`EGL_STENCIL_SIZE` absent; DPR2 corroboration zero; static 0 stencil/multisample imports/strings in both binaries. Limitations: headless routes only (deeper customise screen identity unverified); web EGL config REPORTING still latent-mismatch (cosmetic, `EGL_SAMPLES`≡0, `STENCIL_SIZE` from bound FBO) — residual, not closed here. See [Wave 1 record](docs/verification/WAVE1_2026-12-10.md) §1 -> confirm guest use and match Android behaviour per pass. |
| G3 | Unknown · PASS (SCOPED) | Guest-boundary asset trace DPR1+DPR2 menu→match: 0 `*_hq.amct`/`*_Low` opens, 0 read-size mismatches vs 841-entry manifest, `FE_Small_High` read at manifest size. Residuals: `FE_Large_*` never exercised; deeper customise submenu unverified; APK Java layer out of scope. HQ serving remains opt-in deviation (default off). See [Wave 1 record](docs/verification/WAVE1_2026-12-10.md) §2 -> falsify/confirm which variant the guest requests (exercised routes: falsified). |
| P1 | Medium · PASS (SCOPED) | dt-spike tunnelling (clip-through) hypothesis falsified for the tested route/arms: Node y-watch clean-negative across quanta 256/4096/65536 (100 samples/arm in-match; no sustained fall; large-quantum jumps = pointer churn artifacts); no host clamp added. Caveats: during-LOAD windows unobserved, player vehicle entity unlocated, Chrome-route sweep inconclusive under load. See [Wave 2 record](docs/verification/WAVE2_2026-12-11.md) §4. |
| P2 | Medium · PASS (SCOPED) | FMAXNM/FMINNM NaN hypothesis falsified for pinned binary; no host clamp warranted (conservative PASS (SCOPED), not COMPLETE: census+reachability proves unreachable rather than exercising a live-path differential test). Zero horizontal forms; 6 vector-form functions caller-less, closure terminating at 4 ref-less roots (0x28ee18, 0x28f01c, 0x2929e4, 0x2933fc); 0x289a88 = `opus_decode` dynsym with no internal refs. See [Wave 1 record](docs/verification/WAVE1_2026-12-10.md) §3 -> differential NaN tests on the physics path (path proven unreachable). |
| P3 | Medium · NOT STARTED | Entity-table/layout unknown (missing collision data falsified for map 6: 6.cmap/6.zones load at full size, 0 asset misses) -> identify entity/collision tables for the repro map. Partial static location (no status change): loader 0x1a421c, grid 0x1591118, tick entity array (stride 0x108, GOT 0x38dec8/0x38e260); runtime entity-table sampling probe running. See [Wave 1 record](docs/verification/WAVE1_2026-12-10.md) §9. |
| M1 | HIGH completeness · NOT STARTED | Multiplayer unimplemented; documented R4.3 scope exclusion (PASS (SCOPED) = scope only, not working). Phased: native transport -> native Photon Cloud -> browser relay (guest has no WebSocket/TLS transport class). No stub presented as a connection. Static sub-item determined: protocol byte = 0 at construction (C1 @0x304b6c from w4; sole game site w4=0 @0x12941c) → UDP 5055; +3 flag = connect arg4 (game passes 1 @0x129ad8); `PB_NET_SINKHOLE` guard in `port/src/shims.c` harness-proven (`verify_native_net.sh` exit 0 both modes) as test enabler only. Phase-2 dynamic attempt F1 (capture with `PB_NET_TEST`+sinkhole reached gate flip, guest never called resolver, C1 negative control clean, zero egress) — H-A vs H-B undistinguished at record time; static UDP/5055 model not dynamically confirmed in Wave 1. Wave-2 loopback capture (sub-claim `PASS (SCOPED)`): sinkhole→synthetic ID→frame-guided nav→synthetic consent callback (`PB.base+0xEFA08`, flagA) → QUICK tap → getaddrinfo (`app-eu.exitgamescloud.com`→synth 127.0.0.1), SOCK_DGRAM socket, 11×56B+1×24B datagrams lengths-only to a silent listener, zero egress — static UDP:5055 model dynamically confirmed for this route. Limitations: server acceptance untested (silent listener), clean-shutdown unproven (run2 exit-path SIGSEGV img+0x346424 under triage), payload capture not approved/done; live Photon contact remains NOT STARTED pending decisions, and M1 stays NOT STARTED overall. See [Wave 1 record](docs/verification/WAVE1_2026-12-10.md) §4–§6 and [Wave 2 record](docs/verification/WAVE2_2026-12-11.md) §5. |
| A1 | HIGH (downgraded by evidence) · `PASS (SCOPED)` | Scoped sub-claim only: guest voices promote+mix in-match on desktop web (headless) — premise falsified (scoped). Driven+passive Chrome (`?enginedrive=0`, flag false 347/348 samples): correct live criterion (`ptr∈slot-array ∧ rec+0x20≥1 ∧ rec+0x18≥1 ∧ end>cursor ∧ rec+0x2c≥1`) shows live entries in 100% of in-match samples (entry 28%, idle mean 4.62/half, fire mean 5.09, bursts 8–13/half); nz sustained ~88k/s all segments, enqueues 43/s. Old bank "len>0" criterion mechanically dead (0/697 while voices abundant; sampled field was volume `+0x20`) — bank-sentinel conclusions in AUDIO_INPUT_COMPLETION/P5 docs superseded (criterion+temporal artifacts; historical docs not edited). Promote gates: caller `[0x156ab14]=0` in 116/116 (gate open); selection rejects dominate steady-state (eq0 dead family from w2=0 allocs accumulates; ge2^18 family promotes). Allocator `0x1311b4` (x0=sound id), release `0x131508` — Wave-3 correction stands. Residuals open: A2 balance/per-voice audibility vs Android, A3 .ama speech, real-window audibility; `engineDriveCalls` counter absent in driven probe build (flag=false attribution); locomotion unproven in probe (tutorial modal; verdict independent of it). See [Wave 4 record](docs/verification/WAVE4_2026-12-11.md) §1 (supersedes Wave 3 §4 pending promote-counter note). |
| A2 | Medium · NOT STARTED | Music/SFX balance unverified -> measured balance vs reference in menu and in-match. |
| A3 | Medium · NOT STARTED | .ama speech untriggered -> a triggered, audible .ama speech line in-match. |
| I1 | Medium · NOT STARTED | Input latency unmeasured -> end-to-end latency figure on desktop web/native. |
| I2 | Medium · NOT STARTED | Gamepad synthetic-only -> physical-pad play incl. disconnect/reconnect (mobile pads likewise). |
| S1 | Medium-High · `PASS (SCOPED)` | Desktop Chrome headless only: WRITE entry (1,358,109B guest-internal dispatch) + WRITE pause (544,829B, ~1.5s post-Esc) + ROTATE (rename `Resume_`→`_Resume_` logged + key transition) + LOAD (boot opens `_Resume_`, lands directly in source paused state) -> tested paths write and reload changed state. Residuals: END-from-pause tap not shown (coords missed; probe running), `Retry.sav` natural story-death trigger unproven (write path proven via poke 635KB + static setter model), single-run-per-stage, headless only. Regression gate: `s1_closeout` probe recipe (scratch, ephemeral) / roundtrip test. See [Wave 4 record](docs/verification/WAVE4_2026-12-11.md) §2 (supersedes Wave 3 §5 pending pause-rerun note). Slot1 read-live, faults on seeded content when primaries absent (benign unless seeded; port never writes it). |
| S2 | Medium-High · IN PROGRESS | Web half `PASS (SCOPED)`: debounced idle save (1500ms quiet) + `beforeunload`/`pagehide` best-effort kickoff (`run_v2.mjs`:1026-1060; `test_pagehide_save.mjs` 4/4 ×3 + quiet-window rerun 4/4; `saveState` cannot complete synchronously in unload — needs a MessageChannel macrotask turn); changes inside the 1.5s debounce window can be lost, tab-close post-fix unverified, headless desktop Chrome only (see [Wave 2 record](docs/verification/WAVE2_2026-12-11.md) §1). Native half: signal path done — SIGINT/SIGTERM flush via `0x31d0d8` (`pb_save_state_flush`), `verify_native_save.sh` extended gate green ×2 (see N2.4 / [Wave 1 record](docs/verification/WAVE1_2026-12-10.md) §8); window-close remains (static-only unexercised; SIGKILL unhandleable). Related defect closure: pbvfs `remove`/`rename`/`unlink` now delete persisted keys (WEB-GAP closed; `validate_scene_libc` 25 PASS; see [Wave 2 record](docs/verification/WAVE2_2026-12-11.md) §2). Wave-3: guest `sync()` host call implemented (`scene_libc:855`, sole site @`0x1cb3b4` after Resume/Retry writes) fixing match-entry freeze (presents +286/5s sustained post-fix; validate 26 PASS; web suite 195/195) and Resume entry write proven (920,189B); S1 tested stages now `PASS (SCOPED)` desktop Chrome headless (WRITE entry/pause, ROTATE, LOAD; see [Wave 4 record](docs/verification/WAVE4_2026-12-11.md) §2). -> save survives immediate reload/close. |
| L1 | Low · PASS (SCOPED) | WebGL context loss = reload-by-design, honestly reported (desktop Chrome headless only, M3.5) -> mobile/real-window recovery still required. |
| L2 | Medium · NOT STARTED | AudioContext interruption recovery unproven -> resume correctly after interruption on desktop (and mobile when tested). |

---

## Known-bad state (do not "fix" by weakening gates)

- `web/translated/acceptance.mjs` currently rejects. This is a **setup/evidence** gap
  (`no-references`), not a visual pass and not a harness bug to be patched around.
  Explicit-supplied staging for all 8 labels now exists via `refresh_and_test.sh`
  with 7/8 Android candidates, but `how_to_play` is missing and user approval is
  still required, so no gate run/pass is claimed and W1.7 remains BLOCKED.
- Browser save-write round-trip (`W1.1`) passes for tab-hide (`visibilitychange`) and `saveState()`. Bidirectional Android/port cross-load is `PASS (SCOPED)` for the tested menu/OPTIONS boots only (port loads Android save, 17 volatile bytes on re-save; original Android on MuMu loads port save, 29 volatile bytes on re-save, KM/H shown, logcat clean) — clean defaults are not byte-identical (260B, non-apples-to-apples), Android-after mixes toggle+match state, checksum validation-vs-ignore is ambiguous, and MuMu is an emulator not physical hardware; full interchangeability beyond the tested boots is not claimed. Immediate reload/close without prior tab-hide is now best-effort only (debounced 1500ms idle save + `pagehide` kickoff; `saveState` cannot complete in unload; changes inside the 1.5s window can be lost; tab-close post-fix unverified) — see the S2 row and [Wave 2 record](docs/verification/WAVE2_2026-12-11.md) §1. Wave-3 persistence additions: guest `sync()` implemented (fixes Resume-write match-entry freeze) and Resume entry write proven in Chrome (920,189B); Wave-4 S1 tested stages `PASS (SCOPED)` desktop Chrome headless (WRITE entry/pause, ROTATE, LOAD; residuals in S1 row; see [Wave 4 record](docs/verification/WAVE4_2026-12-11.md) §2).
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
