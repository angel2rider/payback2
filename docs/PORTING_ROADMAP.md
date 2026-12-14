# 100% porting goal and roadmap

**Goal:** achieve and demonstrate behavioural compatibility with the original Payback 2 engine on the declared supported targets—not merely successful startup, high instruction translation coverage, or a playable happy path.

This file is the single source of truth for porting scope, milestone status, and completion evidence. Update it in the same change that closes a milestone.

## Definition of 100%

The port is complete only when every in-scope guest-facing feature below has passed its acceptance criteria on every declared target, with no known high/critical compatibility defect and with repeatable regression coverage.

### Declared targets

1. **Native desktop:** Apple Silicon macOS, ARM64 engine execution, ANGLE/Metal host graphics.
2. **Web desktop:** current stable Chrome/Chromium desktop with WebAssembly JSPI and WebGL2.
3. **Web mobile:** Android Chrome on real hardware and iOS Safari/WebKit on real hardware. Emulation is useful during development but cannot close these gates.

The original Android runtime is the behavioural reference. Online/backend features are in scope where the original client exposes them and the service remains reachable; unavailable third-party services must be clearly isolated and documented, not simulated as working.

### Completion rules

- Each feature has an observable expected result, target matrix, test procedure, and regression gate.
- All required cells in the target matrix are `COMPLETE`; a passing emulator-only cell is `PASS (SCOPED)`.
- No known data-loss, crash, deadlock, memory-safety, or major gameplay/render/audio/input regression remains.
- Persistence is proven in both directions: read an existing save and write/reload a changed save.
- Performance and memory stay within documented budgets on representative low-end supported hardware.
- A clean checkout can build and run the documented targets using the documented setup.
- Unsupported or unavailable original services are explicitly scoped out with rationale and are not counted as silently completed.

Do not calculate an overall percentage by averaging unrelated subsystems. Track milestone gates and target cells instead.

## Status vocabulary

| Status | Meaning |
|---|---|
| `NOT STARTED` | No implementation or verification work yet |
| `IN PROGRESS` | Work is active; acceptance is not yet satisfied |
| `BLOCKED` | A named dependency prevents progress |
| `PASS (SCOPED)` | Evidence passes for a limited configuration, but target-wide acceptance is open |
| `COMPLETE` | Every stated acceptance criterion for the milestone passes |

## Target matrix

This is the live cross-target scoreboard. `PASS (SCOPED)` is not a release sign-off; mobile browser cells remain open until tested on physical devices.

| Feature | Native macOS | Web desktop (Chrome) | Android Chrome (hardware) | iOS Safari (hardware) |
|---|---|---|---|---|
| Boot and enter gameplay | PASS (SCOPED) | PASS (SCOPED) | NOT STARTED | NOT STARTED |
| Graphics and assets | PASS (SCOPED) | IN PROGRESS | NOT STARTED | NOT STARTED |
| Keyboard/mouse | PASS (SCOPED) | PASS (SCOPED) | NOT STARTED | NOT STARTED |
| Touch controls | N/A | PASS (SCOPED, emulation) | NOT STARTED | NOT STARTED |
| Gamepad | NOT STARTED | PASS (SCOPED, synthetic) | NOT STARTED | NOT STARTED |
| Audio | PASS (SCOPED) | IN PROGRESS | NOT STARTED | NOT STARTED |
| Save read/write round trip | PASS (SCOPED) | PASS (SCOPED) | NOT STARTED | NOT STARTED |
| Lifecycle/background recovery | IN PROGRESS | PASS (SCOPED, desktop Chrome headless) | NOT STARTED | NOT STARTED |
| Performance/stability | IN PROGRESS | IN PROGRESS | NOT STARTED | NOT STARTED |
| Multiplayer (Photon) | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED |

`N/A` means that input mode is not a required interface for that target; it is not a test pass. Update a cell only with the evidence standard in [AGENTS.md](../AGENTS.md).

## Baseline snapshot — 2026-12-05

This is a dated snapshot, not a claim that the worktree has been freshly rebuilt during every documentation edit.

Latest local artifact identities checked on 2026-12-05:

- Engine `web/engine/libpayback2.so`: SHA-256 `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`.
- Static browser artifact `wasm_translator/scene.wasm`: SHA-256 `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f` (22,185,933 bytes), rebuilt from the pinned engine with zero coverage/indirect-watch/address-watch exports. `validate_scene_boot.mjs` passed all 15 startup checks, including 841/841 assets, 6,815 relocations, 9/9 constructors, JNI_OnLoad, Game initialization, five lifecycle calls, and a live game-thread pipe. See [scene build verification](verification/SCENE_BUILD_REPRODUCIBILITY.md).

| Area | Current evidence/status | Remaining gate |
|---|---|---|
| Native ARM64 boot and gameplay | `PASS (SCOPED)` — Apple Silicon native build is playable | Repeat clean build and full regression route |
| Browser static WASM boot/gameplay | `PASS (SCOPED)` — desktop Chrome can enter and play a match | Full feature parity and stability across supported browsers |
| AArch64 translation | Strong form coverage; prior report recorded 98.66% | Recompute on current binary; validate rare forms and semantic edge cases |
| Dynamic execution coverage | 241,824 / 675,875 instructions (35.8%) in recorded baseline | Not itself a completion gate; use to find missing feature paths |
| Browser audio | Queue/worklet transport proven; bundled `music.m4a` bridge verified (`W1.3` PASS scoped); guest per-voice SFX promote+mix in-match proven headless (A1 `PASS (SCOPED)` sub-claim, premise falsified; see [Wave 4 record](verification/WAVE4_2026-12-11.md) §1) | Balance vs Android (A2), .ama speech (A3) and real-window audibility remain open; target-matrix Audio cell stays IN PROGRESS overall |
| Native audio | `PASS (SCOPED)` — headless gate passes (`PB_HEADLESS=1`, non-silent WAV); see [N2.3 record](verification/N2_3_NATIVE_AUDIO_HEADLESS.md) | Device-mode verification on a healthy host and in-match audio correctness remain open |
| Browser gamepad | Synthetic standard-mapping tests pass | Physical controllers, disconnect/reconnect and device variation |
| Browser touch | Four emulated profiles pass touch route/steering checks | Real Android digitizers and iOS Safari/WebKit |
| Browser graphics | WebGL2 scene renders; GL error guard verified | Reference-image visual parity, GPU/driver matrix, artefacts/effects edge cases |
| Save read | Existing save can be seeded/read at boot; bidirectional Android/port cross-load `PASS (SCOPED)` for tested boots (see Save write/P6) | Full save compatibility across platforms, versions and physical hardware |
| Save write | `PASS (SCOPED)` web (tab-hide round-trip) and native headless 3-boot write/reload/corrupt-recovery via `0x31d0d8`; see [N2.4 record](verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md). Bidirectional Android/port cross-load `PASS (SCOPED)` for tested boots only: port loads Android save (17 volatile bytes on re-save; [forward](verification/P6_ANDROID_SAVE_COMPARISON.md)) and original Android on MuMu loads port save (menu/OPTIONS, KM/H, 29 volatile bytes, logcat clean; [reverse](verification/P6_ANDROID_REVERSE_CROSSLOAD.md)) | Clean defaults not byte-identical (260B, non-apples-to-apples profiles); Android-after mixed toggle+match state; checksum validation-vs-ignore ambiguity; menu/OPTIONS scope only; emulator not physical hardware — no full interchangeability beyond the tested boots. Native UI-edited settings mutation and window-close auto-save remain open; immediate-unload `pagehide` is now `PASS (SCOPED)` (web half: debounced 1500ms idle save + best-effort kickoff, headless desktop Chrome only, 1.5s-window loss caveat, tab-close unverified; see [Wave 2 record](verification/WAVE2_2026-12-11.md) §1); Wave-3 guest `sync()` flush + Resume entry write (920,189B) proven; Wave-4 S1 tested stages `PASS (SCOPED)` desktop Chrome headless (WRITE entry/pause, ROTATE, LOAD; residuals in §2) (see [Wave 3 record](verification/WAVE3_2026-12-11.md) §3, §5 and [Wave 4 record](verification/WAVE4_2026-12-11.md) §2) |
| Android/cloud/network APIs | `PASS (SCOPED)` scope definition — Photon/GMS/cloud-merge/AGAPI/ads/PairIP/device playlists scoped without simulation; see [feature inventory](reference/FEATURE_INVENTORY.md) (`R4.3`) | Live services remain unreachable/unclaimed; no stub is presented as a working connection |
| Mobile performance | Emulated measurements exist; fixed 384 MiB WASM reservation | Real-device memory, thermal, battery and sustained-frame validation |

Evidence sources: [audio/input/mobile verification record](verification/AUDIO_INPUT_COMPLETION.md), [coverage report](../tools/cover/bucket_report.md), [native research handoff](research/NATIVE_PORT_HANDOFF.md), and [browser research handoff](research/WEB_PORT_HANDOFF.md). Re-run the commands in [Testing](TESTING.md) before using these values as a current release baseline.

## Audit findings — 2026-12-10 (evidence, not sign-off)

Five headless/static audits on pinned scene.wasm 6543e22b...3189f make the open problems explicit as milestones below. No 100% sign-off is claimed; severity is the audit ranking. Records: [FPS/R4.2](verification/AUDIT_R4_2_FPS_LAG.md) · [FPS F3 telemetry fix](verification/AUDIT_R4_2_FPS_FIX_TELEMETRY.md) · [FPS after-fix](verification/AUDIT_R4_2_FPS_AFTER_FIX.md) · [graphics/W1.7](verification/AUDIT_W1_7_GRAPHICS_FIDELITY.md) · [graphics G1 DPR fix attempt](verification/AUDIT_W1_7_GRAPHICS_FIX_DPR.md) · [graphics UI scaling fix](verification/GRAPHICS_UI_SCALING_FIX.md) · [graphics UI scaling landing](verification/GRAPHICS_UI_SCALING_LANDING.md) · [physics/NPC](verification/AUDIT_PHYSICS_NPC_CLIPPING.md) · [multiplayer](verification/AUDIT_MULTIPLAYER_NETWORKING.md) · [audio/input/assets/saves](verification/AUDIT_AUDIO_INPUT_ASSETS_SAVES.md) · [Android/MuMu references](verification/ANDROID_MUMU_REFERENCES.md) · [P6 forward comparison](verification/P6_ANDROID_SAVE_COMPARISON.md) · [P6 reverse cross-load](verification/P6_ANDROID_REVERSE_CROSSLOAD.md) · [W1.7 reference plan](verification/W1_7_REFERENCE_PLAN.md) · [W1.7 explicit staging](verification/W1_7_EXPLICIT_STAGING.md). PLAN.md carries the same IDs (F1-F6, G1-G3, P1-P3, M1, A1-A3, I1-I2, S1-S2, L1-L2) with acceptance criteria.

- **FPS (P8):** F1 High/IN PROGRESS — IMPROVED (scoped) on Wave-6 re-profile post F4+sync fixes: entry presents ~21/s unchanged (freeze-dominated), freeze span halved 1.2–1.4s (two gaps at PLAY-tap level-load, guest computing on resident data, callCount +42–50k/s), qsort cluster 16.48%→0.03–0.05% (F4 batch live: 439,538 qsort calls / 84 acquires), f_3009b0 dethroned (6.5%/2.9%); leading cluster identified: custom DCT image codec (0x260594 IDCT kernel, 0x260a04 16×16 entropy decode, 0x261cbc 32×32 — lazy first-touch decode of pak-resident slot images, quant tables built at ref.pak load 0x260088) + BVH builder 0x266f78 (ObjStructure/.cmap triangles via loader 0x1a421c); zero .amct reads during entry; host levers none behaviour-preserving short of bit-exact codec replication (documented risk), tier-up timing unmeasured (see [Wave 6 record](verification/WAVE6_2026-12-11.md) §1); F2 Medium-High in-match gaps to 88-102ms despite 46-51/s mean; F3 High-Medium telemetry Array.shift — PASS (SCOPED) / code defect resolved in web runtime via ring buffer in `wasm_translator/scene_runtime.mjs` (tests green; see [F3 fix](verification/AUDIT_R4_2_FPS_FIX_TELEMETRY.md)); after-fix headless measurement found no measurable FPS/variance change attributable to F3 (entry ~6.8s unchanged; in-match 38.2-56.6/s brackets baseline; headless presents != displayed FPS; see [after-fix measurement](verification/AUDIT_R4_2_FPS_AFTER_FIX.md)); overall FPS F1/F2/F5/F6 remain IN PROGRESS; F4 Medium snapshot/restore — PASS (SCOPED) Wave 3: snapshot-once-per-qsort shipped (qsort 471,338 calls/90 acquires was 439,537; cluster 16.48%→0.03%); F5 Medium-High audio-pump/rAF coupling (opt-in `?pumpTimer=1`, default OFF; on-mode clean in-match + hidden-freeze via JS visibility path ticks 758→758→805, CDP tab-hide unavailable Chrome 158/true tab-hide pending, A/B n=2 no regression; stays IN PROGRESS; see [Wave 3 record](verification/WAVE3_2026-12-11.md) §1, §7); F6 measurement definition resolved (event=`eglSwapBuffers` at runtime sink once; estimator=unconditional ΔN/Δt anchored BOOT OK+1s over 5s incl. stalls + gap p95/max; label "headless guest presents/s", never FPS; 31.9 = unconditional incl. ~2.9s freeze, ~52 = presenting-state) — real-window measurement still open, F6 stays IN PROGRESS (HUD label aspect done: now "presents/s"; see [Wave 2 record](verification/WAVE2_2026-12-11.md) §3); see [Wave 1 record](verification/WAVE1_2026-12-10.md) §7.
- **Graphics (P3):** G1 High DPR/backing-store blur — `PASS (SCOPED)` for desktop web: boot-time DPR-aware backing store landed (`web/translated/index.html` boot script: CSS × min(devicePixelRatio,2), 1920×1080 floor; `wasm_translator/scene_runtime.mjs` proportional `jniDensity = 2.625 × backingWidth/1920`), verified headless DPR1/DPR2 (menu fractions identical to DPR1 baseline, PLAY/OPTIONS clicks correct, DPR2 gameplay intro full-bleed, narrow-window floor unchanged; see [G1 landing](verification/GRAPHICS_UI_SCALING_LANDING.md) and [scaling fix](verification/GRAPHICS_UI_SCALING_FIX.md), superseding the earlier [G1 DPR fix attempt](verification/AUDIT_W1_7_GRAPHICS_FIX_DPR.md)). Limitations: CDP-emulated DPR2 headless only (no real Retina/Android panel), boot-time sizing only (no mid-session resize), secondary FBO stays logical 731x411; W1.7 BLOCKED (no approved references; staging now supports all 8 labels as explicit-supplied via `refresh_and_test.sh`, 7/8 Android candidates exist, `how_to_play` missing, user approval still required, no gate run/pass claimed; see [W1.7 reference plan](verification/W1_7_REFERENCE_PLAN.md) and [explicit staging](verification/W1_7_EXPLICIT_STAGING.md)); G2 Low-Medium stencil/MSAA — PASS (SCOPED): headless DPR1 decisive run (22.3s, 16,265 dispatches) 0 stencil handlers/storage/blit, `glClear` only COLOR|DEPTH (0x4100), `glEnable` never 0xB90, guest `eglChooseConfig` attribs lacking `EGL_SAMPLES`/`EGL_STENCIL_SIZE`, DPR2 corroboration zero, static 0 in both binaries (limits: headless routes only, deeper customise unverified; web EGL config reporting latent-mismatch cosmetic residual); G3 HQ-variant hypothesis — PASS (SCOPED) for exercised routes: DPR1+DPR2 menu→match 0 `*_hq.amct`/`*_Low` opens, 0 read-size mismatches vs 841-entry manifest (`FE_Large_*` unexercised, deeper customise unverified, APK Java layer out of scope; HQ serving opt-in deviation default off). See [Wave 1 record](verification/WAVE1_2026-12-10.md) §1–§2.
- **Physics/NPC (P8):** P1 Medium dt-spike tunnelling — `PASS (SCOPED)`, falsified for tested route/arms (Node y-watch clean-negative across quanta 256/4096/65536, 100 samples/arm in-match, no sustained fall, large-quantum jumps = pointer churn; no host clamp added; caveats: during-LOAD windows unobserved, player vehicle entity unlocated, Chrome-route sweep inconclusive under load; see [Wave 2 record](verification/WAVE2_2026-12-11.md) §4); P2 Medium FMAXNM/FMINNM NaN falsified for pinned binary — PASS (SCOPED), no host clamp warranted (zero horizontal forms; 6 vector-form functions caller-less to 4 ref-less roots 0x28ee18/0x28f01c/0x2929e4/0x2933fc; 0x289a88=`opus_decode` dynsym, no internal refs); missing collision data falsified for map 6; P3 entity table unknown (partial static location: loader 0x1a421c, grid 0x1591118, tick entity array stride 0x108 GOT 0x38dec8/0x38e260; runtime sampling probe running, no status change). See [Wave 1 record](verification/WAVE1_2026-12-10.md) §3, §9.
- **Multiplayer (P7):** M1 HIGH feature-completeness gap, documented R4.3 scope exclusion only; phased native transport -> native Photon Cloud -> browser relay. Static sub-item: protocol byte = 0 at construction (C1 @0x304b6c from w4; sole game site w4=0 @0x12941c) → UDP 5055, +3 flag = connect arg4 (1 @0x129ad8); `PB_NET_SINKHOLE` enabler (`port/src/shims.c`, `verify_native_net.sh` exit 0 both modes). Phase-2 dynamic attempt F1 reached gate flip but guest never called resolver (C1 clean, zero egress) — H-A vs H-B undistinguished in Wave 1. Wave-2 loopback capture (sub-claim `PASS (SCOPED)`): sinkhole→synthetic ID→frame-guided nav→synthetic consent callback (`PB.base+0xEFA08`, flagA) → QUICK tap → getaddrinfo (`app-eu.exitgamescloud.com`→synth 127.0.0.1), SOCK_DGRAM socket, 11×56B+1×24B datagrams lengths-only to silent listener, zero egress — static UDP:5055 model dynamically confirmed for this route; limitations: server acceptance untested, clean-shutdown unproven (run2 exit-path SIGSEGV img+0x346424 under triage), payload capture not approved/done, live Photon contact NOT STARTED pending decisions. M1 stays NOT STARTED overall. See [Wave 1 record](verification/WAVE1_2026-12-10.md) §4–§6 and [Wave 2 record](verification/WAVE2_2026-12-11.md) §5.
- **Audio/input/assets/saves (P4/P5/P6):** A1 HIGH (downgraded by evidence) — `PASS (SCOPED)` sub-claim: guest voices promote+mix in-match desktop web headless, premise falsified (scoped; correct criterion 100% in-match samples, old len>0 criterion 0/697 dead; `0x1311b4`=ALLOCATOR/`0x131508`=RELEASE, promote gate OPEN 116/116; residuals A2/A3/real-window — see Wave 4 §1, §3); A2 music/SFX balance; A3 .ama speech — IN PROGRESS, FAIL with gates named (Wave 6: registration CONFIRMED obj (7,-1,0) @0x3a7068 but streamPtr=0 72/72, .ama 0 reads; Node+pumped-Chrome enqueue counters ALL ZERO (H1 stands; dispatcher runs, zone fire sites 0, on-foot locomotion unproven); see [Wave 7 record](verification/WAVE7_2026-12-11.md) §1); I1 input latency unmeasured; I2 gamepad synthetic-only; S1 Resume/Retry/Slot saves — `PASS (SCOPED)` desktop Chrome headless for tested stages (WRITE entry 1,358,109B + WRITE pause 544,829B + ROTATE `Resume_`→`_Resume_` + LOAD to source paused state; END-from-pause/Retry natural-death residuals, single-run-per-stage; Slot1 read-live/faults-on-seeded benign — never written by port; see [Wave 4 record](verification/WAVE4_2026-12-11.md) §2); guest `sync()` fix (Wave 3 §3) unfroze match entry after the Resume write (+286/5s sustained); S2 web half `PASS (SCOPED)` (debounced 1500ms idle save + `pagehide` kickoff, headless desktop Chrome only, 1.5s-window/tab-close caveats) + native window-close autosave still open (native signal path done: SIGINT/SIGTERM flush via `0x31d0d8`, `verify_native_save.sh` extended gate green ×2; window-close remains static-only unexercised, SIGKILL unhandleable); pbvfs remove/rename/unlink persistence defect closed (WEB-GAP; `validate_scene_libc` 25 PASS); Wave-3 guest `sync()` implemented (`validate_scene_libc` 26 PASS, web suite 195/195); W1.6 Exp2/3/4/5 scoped falsifications (IN PROGRESS, see Wave 3 §6); L1 context-loss reload-by-design (PASS (SCOPED) desktop headless only); L2 AudioContext interruption recovery.

## Milestones

### P0 — Reproducible baseline and scope

**Status: IN PROGRESS**

- [x] Identify native and static-browser execution paths.
- [x] Record current launch and core test commands.
- [x] Pin the current source engine artifact and its SHA-256 in this roadmap baseline.
- [x] Establish a clean-checkout build on a documented toolchain without relying on untracked local files. (Apple Silicon macOS + Node `v26.12.1`; see [save-write & clean-checkout verification](verification/SAVE_WRITE_ROUNDTRIP.md))
- [x] Create an original-vs-port feature inventory from actual menus, settings, modes, and platform APIs. See [feature inventory](reference/FEATURE_INVENTORY.md) (`P0`/`P7`/`R4.3`).

**Exit:** a new contributor can build both current tracks from a clean checkout and reproduce the baseline without undocumented local setup.

### P1 — Engine execution and ABI correctness

**Status: PASS (SCOPED)**

- [x] Native ARM64 engine executes on Apple Silicon.
- [x] Static AArch64-to-WASM pipeline builds the browser scene.
- [x] Core boot, relocation, JNI lifecycle, thread and guest-memory paths have regression checks.
- [x] Dynamic never-executed triage complete (`W1.5` COMPLETE; D9i falsified). Remaining 25 reachable functions / 24,866 insns tracked as `W1.6` (IN PROGRESS; Wave-3 Exp2/3/4/5 scoped falsifications; Group B reclassified to asset-absent bucket — full census of all 291 TCMA type-4 Crunch records in shipped assets, ALL format 10, `BE16@+0x37==0` for 291/291, variants `cov_f4f8c`/`cov_f5ef0`/`cov_f7094`/`cov_f3d2c` unreachable in shipped build, sole reachable decoder `0xf67c8` covered; Group B + `cov_187920` reclassified unreachable-by-design (effectively-unreachable bucket; [Wave 8 record](verification/WAVE8_2026-12-11.md) §1-§2); Exp1 `cov_1ad1c8` spend hypothesis falsified scoped (spend screen run6 + race-finish follow-up; C-pair `0x1518a0`/`0x16282c` identified as AGAPI_Net appearance-sync pair — multiplayer/AGAPI subsystem, unreachable single-player except spend type-30 pack, dynamic proof pending; [Wave 9 record](verification/WAVE9_2026-12-11.md) §1-§2); remaining remnants: spend type-30 dynamic proof (pending), D remainders (`cov_172dc0`/`cov_134d78`/`cov_22b43c`/`cov_168d68`-object-specific), A-leftover pre-load window (`cov_193360`/`cov_193f90`). See [coverage triage record](verification/W1_5_W1_6_COVERAGE_TRIAGE.md), [Wave 3 record](verification/WAVE3_2026-12-11.md) §6, [Wave 5 record](verification/WAVE5_2026-12-11.md) §1, [Wave 8 record](verification/WAVE8_2026-12-11.md) §1-§2 and [Wave 9 record](verification/WAVE9_2026-12-11.md) §1-§2; Wave-10 spend type-30 NO-FIRE (scoped, sampled lists) + ab79/ab7a timing-closed — remnants now D group, finished-race 1ad1c8 (locomotion-blocked), A-leftover timing-closed ([Wave 10 record](verification/WAVE10_2026-12-11.md) §1-§3). Driven pass 2026-12-14: 25/25 HOT still 0 across match/pause/all menus/two-boot with controls firing; `cov_160e98`/`cov_188b48` share the Wave 8 `0x1563d28` bootstrap gate ([triage](verification/W1_5_W1_6_COVERAGE_TRIAGE.md)).
- [ ] Recompute translation-form coverage against the pinned source binary.
- [ ] Close remaining instruction forms and prove semantic edge cases with differential tests.
- [ ] Audit undefined behaviour, atomics, alignment, exceptions/signals and thread scheduling under sustained gameplay.

**Exit:** every instruction reachable in supported game flows is translated with verified semantics; no unsupported instruction is silently stubbed on a required path.

### P2 — Android platform/API compatibility

**Status: IN PROGRESS**

- [x] Core JNI/GameActivity and input lifecycle bridges exist.
- [x] GLES/EGL, asset and OpenSL interfaces are represented in both host paths.
- [x] Build a guest API inventory from imports, JNI registrations and runtime call traces. See [feature inventory](reference/FEATURE_INVENTORY.md) §7.
- [x] Classify each API as implemented, intentionally unsupported, service-dependent, or not yet reached (service scope; see [feature inventory](reference/FEATURE_INVENTORY.md) §7–§8).
- [ ] Verify lifecycle pause/resume, focus loss, surface recreation, audio focus, storage permissions and back navigation.
- [ ] Close required JNI/Android API paths used by game modes and settings.

**Exit:** every API used by an in-scope feature has a tested host implementation or an explicit accepted scope exclusion.

### P3 — Graphics and asset fidelity

**Status: IN PROGRESS** (renders PASS (SCOPED); G1 `PASS (SCOPED)` desktop web; visual-fidelity acceptance BLOCKED/open — see W1.7, G2-G3)

- [x] Browser scene and native scene render real game geometry.
- [x] Browser asset manifest and local asset loading are operational.
- [x] Invalid vertex-attribute indices no longer flood the GL error channel.
- [ ] Establish approved reference captures for menus, representative gameplay, effects, vehicles, characters, maps and UI. (`W1.7` remains BLOCKED: staging supports all 8 labels as explicit-supplied via `refresh_and_test.sh`, 7/8 Android candidates exist, `how_to_play` missing, user approval still required, no gate run/pass claimed; see [reference plan](verification/W1_7_REFERENCE_PLAN.md) and [explicit staging](verification/W1_7_EXPLICIT_STAGING.md).)
- [ ] Compare native/browser captures against the original at matched resolution and state.
- [ ] Verify all asset formats, mipmaps, texture filtering, shader variants, framebuffer paths, blending, depth/stencil and context recovery.
- [x] G1 (High, `PASS (SCOPED)` desktop web): DPR/backing-store blur — boot-time DPR-aware backing store landed (`web/translated/index.html` boot script: CSS × min(devicePixelRatio,2), 1920×1080 floor, 16:9 preserved; `wasm_translator/scene_runtime.mjs` proportional `jniDensity = 2.625 × backingWidth/1920` when no explicit density is given), verified headless DPR1/DPR2 (menu fractions identical to DPR1 baseline, PLAY/OPTIONS clicks correct, DPR2 gameplay intro full-bleed, narrow-window floor unchanged). Limitations: CDP-emulated DPR2 headless only (no real Retina/Android panel), boot-time sizing only (no mid-session resize), secondary FBO stays logical 731x411. See [G1 landing](verification/GRAPHICS_UI_SCALING_LANDING.md), [scaling fix](verification/GRAPHICS_UI_SCALING_FIX.md), [graphics audit](verification/AUDIT_W1_7_GRAPHICS_FIDELITY.md) and earlier [G1 DPR fix attempt](verification/AUDIT_W1_7_GRAPHICS_FIX_DPR.md).
- [x] G2 (Low-Medium, `PASS (SCOPED)`): headless DPR1 decisive run (22.3s, boot→menu→match, 16,265 guest GL dispatches) — 0 stencil handlers, 0 multisample storage, 0 blit; `glClear` only COLOR|DEPTH (0x4100); `glEnable` never 0xB90; guest `eglChooseConfig` attribs `[[0x3033,4],[0x3022,8],[0x3023,8],[0x3024,8],[0x3025,16],[0x3040,4],[0x3038,0]]` (`EGL_SAMPLES`/`EGL_STENCIL_SIZE` absent); DPR2 corroboration zero; static 0 stencil/multisample imports/strings in both binaries. Limits: headless routes only (deeper customise screen identity unverified); web EGL config reporting latent-mismatch (cosmetic, `EGL_SAMPLES`≡0, `STENCIL_SIZE` from bound FBO) residual. See [Wave 1 record](verification/WAVE1_2026-12-10.md) §1.
- [x] G3 (`PASS (SCOPED)` for exercised routes): guest-boundary asset trace DPR1+DPR2 menu→match — 0 `*_hq.amct`/`*_Low` opens, 0 read-size mismatches vs 841-entry manifest, `FE_Small_High` at manifest size. Residuals: `FE_Large_*` never exercised; deeper customise submenu unverified; APK Java layer out of scope; HQ serving opt-in deviation (default off). See [Wave 1 record](verification/WAVE1_2026-12-10.md) §2.
- [ ] Validate asset integrity and complete manifest coverage from a clean build.

**Exit:** all in-scope scenes/assets render with no known material visual mismatch across supported GPU/browser targets.

### P4 — Input and controls

**Status: PASS (SCOPED)**

- [x] Native keyboard/mouse controls.
- [x] Browser keyboard/mouse and on-screen touch controls.
- [x] Browser standard Gamepad API path and synthetic regression tests.
- [ ] Verify all menu, gameplay, pause, remapping and accessibility control paths.
- [ ] Test physical gamepads, disconnect/reconnect, multiple controllers and platform-specific mappings.
- [ ] Test real touch devices, multi-touch, rotation, resize, pointer cancellation and focus/background transitions.
- [ ] I1 (NOT STARTED): measure end-to-end input latency on desktop web/native. See [audio/input audit](verification/AUDIT_AUDIO_INPUT_ASSETS_SAVES.md).
- [ ] I2 (NOT STARTED): physical gamepad play incl. disconnect/reconnect — synthetic-only today.

**Exit:** every supported input device can operate all in-scope menus and gameplay controls reliably on each target.

### P5 — Audio fidelity

**Status: IN PROGRESS**

- [x] Native and browser OpenSL-compatible queue interfaces.
- [x] Browser AudioWorklet transport measured with non-zero PCM.
- [x] Native audio verification gate exists.
- [x] Bundled-track host bridge verified (`W1.3` PASS scoped; see [music bridge record](verification/P5_MUSIC_BRIDGE.md)).
- [ ] A1 (HIGH, downgraded by evidence; `PASS (SCOPED)` sub-claim): guest voices promote+mix in-match proven on desktop web headless — premise falsified (scoped). Driven+passive Chrome (`?enginedrive=0`, flag false 347/348 samples): correct live criterion (`ptr∈slot-array ∧ rec+0x20≥1 ∧ rec+0x18≥1 ∧ end>cursor ∧ rec+0x2c≥1`) shows live entries in 100% of in-match samples (entry 28%, idle mean 4.62/half, fire mean 5.09, bursts 8–13/half); nz ~88k/s sustained, enqueues 43/s; old bank "len>0" criterion 0/697 mechanically dead (sampled field was volume `+0x20`); pointers sampled sentinel at 250ms due to transient banks (promote refill+flip ~56/s, voice half-life ~36ms) + entry-burst temporal distribution. Promote caller `[0x156ab14]=0` in 116/116 (gate open); selection rejects dominate steady-state (eq0 dead w2=0 family accumulates; ge2^18 family promotes). `0x1311b4`=ALLOCATOR (x0=sound id), `0x131508`=RELEASE — Wave-3 correction stands. Bank-sentinel conclusions in AUDIO_INPUT_COMPLETION/P5 docs superseded (criterion+temporal artifacts; historical docs not edited). Residuals open: A2 balance/per-voice audibility vs Android, A3 .ama speech, real-window audibility; `engineDriveCalls` absent in driven build (flag=false attribution); locomotion unproven (tutorial modal; verdict independent). See [Wave 4 record](verification/WAVE4_2026-12-11.md) §1, §3.
- [ ] A2 (NOT STARTED): measured music/SFX balance in menu and in-match vs reference.
- [ ] A3 (IN PROGRESS): final scoped state — Brawl P1=3 sentinel 81/81 (FAIL gate a); Story registration confirmed (obj (7,-1,0)@0x3a7068, P=(0,0) valid) but streamPtr=0 always, .ama 0 reads; enqueues never fire in Node (105s) AND pumped Chrome (counters 131b30/131ab8/131c04/236eb8/237038/251444 = 0), dispatcher 0x264c9c runs but zone fire sites = 0, event20 never fires; locomotion unproven — next lever proven on-foot locomotion (touch joystick semantics / player record ID) then event-20 drive. See [Wave 7 record](verification/WAVE7_2026-12-11.md) §1 (supersedes Wave 6 §2 pending items).
- [ ] Verify menu, UI, music, effects, positional audio, pause/resume and repeated match transitions.
- [ ] Verify output device changes, browser autoplay policy, sample-rate conversion, underruns and long sessions.
- [ ] Re-run native device-mode checks and compare representative audio captures/metrics.

**Exit:** all expected audio categories are audible and stable on every supported target with no persistent underrun, mute, or lifecycle defect.

### P6 — Persistence and save compatibility

**Status: IN PROGRESS**

- [x] Native writable data directory configured.
- [x] Existing browser save can be seeded/read at boot.
- [x] Coverage investigation identified the save serializer candidate at guest address `0x1da718` (serializer) and `0xef7ec` (writer).
- [x] Trigger a real state change (settings/progression/upgrade) and prove the serializer executes; verified in desktop Chrome (`Speed units: < KM/H >` and `Gender: < FeMaLe >` via `0x31d0d8` → `0x210b58` → `0x1da718` → `0xef7ec`, restored on reload via `0x1eb340`). See [save-write & clean-checkout verification](verification/SAVE_WRITE_ROUNDTRIP.md).
- [ ] Capture bytes written and compare against original Android output for the same state transition. (Scoped cross-load comparison done — see the bidirectional cross-load bullet below; byte-identical clean-default/same-transition parity is not proven: 260B differ, non-apples-to-apples profiles.)
- [ ] Verify atomicity, corruption handling, missing/old saves, repeated writes and cross-platform read/write compatibility (corrupt-save recovery, repeated writes, and `saves:false` pass in Node; bidirectional cross-load is `PASS (SCOPED)` for the tested boots only — see below — while full cross-platform interchangeability remains open; immediate-unload `pagehide` web half is `PASS (SCOPED)` best-effort — see S2 bullet below).
- [x] Bidirectional Android/port cross-load (`PASS (SCOPED)`, tested boots only): port loads Android save (17 volatile bytes on re-save; [forward comparison](verification/P6_ANDROID_SAVE_COMPARISON.md)) and original Android on MuMu loads port save (boots to menu/OPTIONS, KM/H shown, 29 volatile bytes on re-save, logcat clean; [reverse cross-load](verification/P6_ANDROID_REVERSE_CROSSLOAD.md)). Limitations: clean defaults not byte-identical (260B, non-apples-to-apples profiles), Android-after mixed toggle+match state, checksum validation-vs-ignore ambiguity, menu/OPTIONS scope only, emulator not physical hardware; do not claim full interchangeability beyond the tested boots.
- [x] Add round-trip save regression tests (`node wasm_translator/test_scene_save_roundtrip.mjs` in `wasm_translator/run_all.sh`).
- [x] Native headless save round trip via `0x31d0d8` (`N2.4` PASS scoped; extended gate green ×2 boots 4–8 with SIGINT/SIGTERM flush via `pb_save_state_flush`: TERM 143, INT 130 restore, opt-out, tap-mutation persists 78B/3B; window-close static-only unexercised, UI mutation unnamed bytes/no OCR, SIGKILL unhandleable; Wave-3 exit-teardown post-flush `_exit` (`pb_graceful_exit:709`, `PB_EXIT_ATEXIT` opt-out; MP graceful 3/3 clean identical tuples was 1-of-2 SIGSEGV img+0x346424; `verify_native_save` 8-boot PASS; windowed close untested live, dtors skipped post-flush). See [N2.4 record](verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md), [Wave 1 record](verification/WAVE1_2026-12-10.md) §8 and [Wave 3 record](verification/WAVE3_2026-12-11.md) §2.
- [ ] S1 (`PASS (SCOPED)`, desktop Chrome headless): tested Resume stages write and reload — WRITE entry (1,358,109B guest-internal dispatch), WRITE pause (544,829B, ~1.5s post-Esc), ROTATE (rename `Resume_`→`_Resume_` logged + key transition), LOAD (boot opens `_Resume_`, lands directly in source paused state). Residuals (updated, superseding Wave 4 §2 residuals): END flow `PASS (SCOPED)` to RESULTS (END→QUIT→YES→"Match aborted"; `Resume_.sav` removed at YES, `_Resume_.sav` retained 544,829B); results→continue→menu NOT SHOWN (continue control off-viewport in harness — viewport artifact, not guest evidence); Retry consumption proven both sub-paths (exists-check sets `[0x1563cdc]`; fresh-start remove->0) with synthetic Retry content (genuine-file bytes renamed) — natural story-death trigger still unproven; `_Resume_`-only seed untouched (loader rotation-gated, not presence-triggered). Regression gate: `s1_closeout` probe recipe (scratch, ephemeral) / roundtrip test. Slot1 read-live, faults on seeded content when primaries absent (benign unless seeded; port never writes it). See [Wave 4 record](verification/WAVE4_2026-12-11.md) §2, [Wave 5 record](verification/WAVE5_2026-12-11.md) §2 and [audio/input audit](verification/AUDIT_AUDIO_INPUT_ASSETS_SAVES.md).
- [ ] S2 (IN PROGRESS overall): survive immediate-unload pagehide (web) and window-close autosave (native); tab-hide/saveState() remain PASS (SCOPED). Web half `PASS (SCOPED)`: debounced idle save (1500ms quiet) + `beforeunload`/`pagehide` best-effort kickoff (`run_v2.mjs`:1026-1060; `test_pagehide_save.mjs` 4/4 ×3 + quiet-window rerun 4/4; `saveState` cannot complete synchronously in unload — needs a MessageChannel macrotask turn); changes inside the 1.5s window can be lost, tab-close post-fix unverified, headless desktop Chrome only. Native half: signal path done (SIGINT/SIGTERM flush via `0x31d0d8`, extended gate green ×2 — see N2.4 above); window-close remains static-only unexercised. Related: pbvfs remove/rename/unlink now delete persisted keys (WEB-GAP closed; `validate_scene_libc` 25 PASS). Wave-3: guest `sync()` host call implemented (sole site @`0x1cb3b4` after Resume/Retry writes; `scene_libc:855`; validate 26 PASS, web suite 195/195; presents +286/5s sustained post-fix) and Resume entry write proven (920,189B). See [Wave 2 record](verification/WAVE2_2026-12-11.md) §1–§2 and [Wave 3 record](verification/WAVE3_2026-12-11.md) §3, §5.

**Exit:** a changed game state survives restart and can be read by the original/port without loss or corruption.

### P7 — Game modes, online services and platform features

**Status: IN PROGRESS**

- [x] Inventory every menu, mode, map, vehicle, weapon, progression path, customization, settings page and supported DLC/content route. See [feature inventory](reference/FEATURE_INVENTORY.md).
- [ ] Verify single-player modes end-to-end and across repeated sessions.
- [x] Classify Photon multiplayer, TLS/crypto, cloud saves and platform integrations by service availability and scope (`R4.3` PASS scoped; see [feature inventory](reference/FEATURE_INVENTORY.md) §7).
- [ ] M1 (HIGH completeness, NOT STARTED): multiplayer is unimplemented — R4.3 is a scope exclusion only, not working Photon. Phased plan: (1) native transport (real DNS/socket path), (2) native Photon Cloud against a reachable app, (3) browser relay below the guest socket calls (guest has no WebSocket/TLS transport class). Static sub-item determined: protocol byte = 0 at construction (C1 @0x304b6c from w4; sole game site w4=0 @0x12941c) → UDP 5055; +3 flag = connect arg4 (game passes 1 @0x129ad8). Sinkhole enabler `PB_NET_SINKHOLE` in `port/src/shims.c` harness-proven (`verify_native_net.sh` exit 0 both modes). Phase-2 dynamic attempt F1 (`PB_NET_TEST`+sinkhole reached gate flip, guest never called resolver, C1 negative control clean, zero egress, listeners silent) — H-A vs H-B undistinguished in Wave 1. Wave-2 loopback capture (sub-claim `PASS (SCOPED)`): sinkhole→synthetic ID→frame-guided nav→synthetic consent callback (`PB.base+0xEFA08`, flagA) → QUICK tap → getaddrinfo (`app-eu.exitgamescloud.com`→synth 127.0.0.1), SOCK_DGRAM, 11×56B+1×24B datagrams lengths-only to a silent listener, zero egress — static UDP:5055 dynamically confirmed for this route; limitations: server acceptance untested, clean-shutdown unproven (run2 exit-path SIGSEGV img+0x346424 under triage), payload capture not approved/done, live Photon contact NOT STARTED pending decisions; M1 stays NOT STARTED overall. See [multiplayer audit](verification/AUDIT_MULTIPLAYER_NETWORKING.md), [Wave 1 record](verification/WAVE1_2026-12-10.md) §4–§6 and [Wave 2 record](verification/WAVE2_2026-12-11.md) §5.
- [ ] Validate supported online paths against live services when accessible; never call a local stub a successful network implementation.
- [x] Document any irrecoverably unavailable service as an explicit scope exclusion with evidence and user-visible behaviour (see [feature inventory](reference/FEATURE_INVENTORY.md) §7–§8).

**Exit:** every in-scope game mode and platform feature works or has an explicit, accepted exclusion.

### P8 — Stability, performance and real devices

**Status: IN PROGRESS**

- [x] Browser emulation measurements and bounded WASM memory reservation recorded.
- [x] Desktop web + native headless performance/memory baselines measured (`R4.2` PASS scoped; formal thresholds and mobile hardware remain open). See [R4.1/R4.2 record](verification/R4_1_R4_2_PERF_AND_DEFECTS.md).
- [x] Hidden/frozen-tab match entry (`W1.4` PASS scoped) and desktop Chrome lifecycle recovery (`M3.5` desktop-scoped; see [lifecycle record](verification/M3_5_LIFECYCLE_RECOVERY.md)). CPU-throttled slow-device stall remains open under `R4.2`.
- [ ] Establish performance/memory budgets for desktop and representative low-end mobile hardware.
- [ ] F1 (High, IN PROGRESS): IMPROVED (scoped) on Wave-6 re-profile post F4+sync fixes — entry presents ~21/s unchanged (freeze-dominated), freeze span halved 1.2–1.4s (two gaps at PLAY-tap level-load, guest computing on resident data, callCount +42–50k/s), qsort cluster 16.48%→0.03–0.05% (F4 batch live: 439,538 qsort calls / 84 acquires), f_3009b0 dethroned (6.5%/2.9%); leading cluster identified: custom DCT image codec (0x260594 IDCT kernel, 0x260a04 16×16 entropy decode, 0x261cbc 32×32 — lazy first-touch decode of pak-resident slot images, quant tables built at ref.pak load 0x260088) + BVH builder 0x266f78 (ObjStructure/.cmap triangles via loader 0x1a421c); zero .amct reads during entry; host levers none behaviour-preserving short of bit-exact codec replication (documented risk), tier-up timing unmeasured — responsive entry presents on desktop web. See [FPS audit](verification/AUDIT_R4_2_FPS_LAG.md) and [Wave 6 record](verification/WAVE6_2026-12-11.md) §1.
- [ ] F2 (Medium-High, IN PROGRESS): in-match frame gaps to 88-102ms despite 46-51/s mean — p95/max within documented budget.
- [x] F3 (High-Medium, PASS (SCOPED) for the code defect): remove/avoid per-host-call telemetry Array.shift tax at ~100k calls/s — ring buffer in `wasm_translator/scene_runtime.mjs` (no per-call allocation / no `Array.shift()`, chronological `stats.calls` preserved; tests green; see [F3 fix](verification/AUDIT_R4_2_FPS_FIX_TELEMETRY.md)). After-fix headless measurement found no measurable FPS/variance change attributable to F3 (entry ~6.8s unchanged; in-match 38.2-56.6/s brackets baseline; headless presents != displayed FPS; see [after-fix measurement](verification/AUDIT_R4_2_FPS_AFTER_FIX.md)); overall FPS F1/F2/F5/F6 remain IN PROGRESS.
- [x] F4 (Medium, PASS (SCOPED)): snapshot-once-per-qsort shipped (`scene_threads` `invokeNestedBatch:549` + `scene_libc` qsort batch) — qsort 471,338 calls/90 acquires (was 439,537 acquires), snapshot cluster 16.48%→0.03% entry+2s profiler wall; validators 63 PASS unmodified. Limitations: looper path unchanged; conforming-comparator assumption documented; headless profile ≠ displayed FPS. Regression gate: `validate_scene_threads.mjs` + entry `nestedStats` probe (see [Wave 3 record](verification/WAVE3_2026-12-11.md) §1).
- [ ] F5 (Medium-High, IN PROGRESS): decouple audio pump pacing from the guest-stepping rAF loop. Opt-in step-quiescent timer behind `?pumpTimer=1` (`run_v2.mjs`, default OFF); Wave-3 on-mode clean in-match + hidden-freeze via JS visibility path (ticks 758→758→805; CDP tab-hide unavailable in Chrome 158, true tab-hide pending); A/B reduced-n=2 no callback regression → default stays OFF (see [Wave 2 record](verification/WAVE2_2026-12-11.md) §3 and [Wave 3 record](verification/WAVE3_2026-12-11.md) §7).
- [ ] F6 (IN PROGRESS): definition resolved — event=`eglSwapBuffers` at runtime sink once; estimator=unconditional ΔN/Δt anchored BOOT OK+1s over 5s incl. stalls + gap p95/max; label "headless guest presents/s", never FPS (displayed FPS only via compositor-presented frames). Discrepancy explained (31.9 = unconditional incl. ~2.9s freeze; ~52 = presenting-state); real-window measurement still open, measurement stays IN PROGRESS (HUD label aspect done: "presents/s"; see [Wave 2 record](verification/WAVE2_2026-12-11.md) §3). See [Wave 1 record](verification/WAVE1_2026-12-10.md) §7.
- [x] P1 (Medium, `PASS (SCOPED)`, falsified for tested route/arms): dt-spike tunnelling — Node y-watch clean-negative across quanta 256/4096/65536 (100 samples/arm in-match; no sustained fall; large-quantum jumps = pointer churn artifacts); no host clamp added. Caveats: during-LOAD windows unobserved, player vehicle entity unlocated, Chrome-route sweep inconclusive under load (see [Wave 2 record](verification/WAVE2_2026-12-11.md) §4). P2 (Medium, `PASS (SCOPED)`, falsified for pinned binary): no host clamp warranted — zero horizontal forms; 6 vector-form functions caller-less to 4 ref-less roots (0x28ee18, 0x28f01c, 0x2929e4, 0x2933fc); 0x289a88=`opus_decode` dynsym, no internal refs (conservative PASS (SCOPED) over COMPLETE: census+reachability, no live-path differential test). Missing collision data falsified for map 6; P3 (NOT STARTED, partial static location only): loader 0x1a421c, grid 0x1591118, tick entity array stride 0x108 GOT 0x38dec8/0x38e260; runtime sampling probe running. See [physics audit](verification/AUDIT_PHYSICS_NPC_CLIPPING.md) and [Wave 1 record](verification/WAVE1_2026-12-10.md) §3, §9.
- [ ] L1: context-loss reload-by-design documented PASS (SCOPED) desktop headless only; L2 (NOT STARTED): prove AudioContext interruption recovery. See [audio/input audit](verification/AUDIT_AUDIO_INPUT_ASSETS_SAVES.md).
- [ ] Resolve long match-load stalls and unexplained browser process/frame detachments.
- [ ] Run long-duration sessions, repeated map/mode changes, pause/resume, background/foreground and context-loss recovery.
- [ ] Validate Android Chrome on physical devices and iOS Safari/WebKit on physical devices.
- [ ] Measure thermal throttling, battery impact, memory pressure, startup time and sustained frame pacing.
- [ ] Verify macOS compatibility across supported OS versions and clean installs.

**Exit:** all supported targets pass repeatable stability/performance gates on real hardware.

### P9 — Release quality and 100% sign-off

**Status: IN PROGRESS** (desktop-scoped `R4.1`–`R4.5` evidence recorded; 100% sign-off explicitly not claimed — visual gate `W1.7`, physical mobile `M3.1`–`M3.4`, 25 reachable functions `W1.6`, and byte-identical clean-default parity `P6` (bidirectional cross-load `PASS (SCOPED)` for tested boots only) remain open)

- [ ] Complete the feature/target matrix with evidence links for every cell.
- [ ] Rebuild all targets from a clean checkout and verify artifact hashes.
- [ ] Run all unit, integration, gameplay, visual, audio, persistence and device acceptance gates.
- [ ] Confirm no open blocker or known high/critical defect remains.
- [ ] Publish setup, limitations, supported target matrix and reproducible release instructions.

**Exit:** all required matrix cells are `COMPLETE`, all gates pass, and the final sign-off records the exact tested artifacts and devices.

## Next work queue

1. **P8/F1-F6 FPS (High first):** match-entry VP8L stall, in-match gap budget, snapshot/restore CPU, audio-pump/rAF coupling, and the headless-presents measurement caveat — re-measure with [the FPS audit probe](verification/AUDIT_R4_2_FPS_LAG.md). F3 telemetry Array.shift code defect is PASS (SCOPED) (ring buffer in `wasm_translator/scene_runtime.mjs`; see [F3 fix](verification/AUDIT_R4_2_FPS_FIX_TELEMETRY.md)); overall FPS F1/F2/F5/F6 remain IN PROGRESS; after-fix headless measurement found no measurable FPS/variance change attributable to F3 (entry ~6.8s unchanged; in-match 38.2-56.6/s brackets baseline; headless presents != displayed FPS; see [after-fix measurement](verification/AUDIT_R4_2_FPS_AFTER_FIX.md)); a headless A/B is still required for any FPS claim.
2. **P5/A1 in-match audio (HIGH):** guest-allocated per-voice SFX/speech in-match (engineDrive jingle is not proof); then A2 balance, A3 .ama speech. Bundled-music bridge `W1.3` stays PASS (SCOPED) only — see [audio/input audit](verification/AUDIT_AUDIO_INPUT_ASSETS_SAVES.md).
3. **P3 visual references (`W1.7`, BLOCKED); G1 `PASS (SCOPED)` desktop web:** supply the missing `how_to_play` reference, get user approval for the candidate set, and run the strict gate (do not weaken it) — staging now supports all 8 labels as explicit-supplied via `refresh_and_test.sh`, 7/8 Android candidates exist, `how_to_play` missing, no gate run/pass claimed; see [W1.7 explicit staging](verification/W1_7_EXPLICIT_STAGING.md). For G1, the boot-time DPR-aware backing store has landed (proportional `jniDensity` in `wasm_translator/scene_runtime.mjs` + boot script in `web/translated/index.html`), verified headless DPR1/DPR2 (menu fractions identical, PLAY/OPTIONS clicks correct, gameplay intro full-bleed, narrow-window floor); limitations: CDP-emulated DPR2 headless only (no real Retina/Android panel), boot-time sizing only (no mid-session resize), secondary FBO stays logical 731x411 — see [G1 landing](verification/GRAPHICS_UI_SCALING_LANDING.md). W1.7 remains BLOCKED on approved references.
4. **P1/`W1.6` reachable coverage:** drive the 25 reachable functions / 24,866 instructions classified by gate (see [coverage triage](verification/W1_5_W1_6_COVERAGE_TRIAGE.md)); `W1.5` triage is `COMPLETE`. Wave-3 Exp2/3/4/5 falsified over visited screens/profiles (scoped); remaining A-cluster masters, Group B asset audit, `cov_1518a0`/`cov_16282c`, Exp3 truncated cells (see [Wave 3 record](verification/WAVE3_2026-12-11.md) §6). 2026-12-14 driven browser pass (match, 180 s play, pause, all top menus, two-boot restore) fired none of the 25 with positive controls firing; shared `0x1563d28` gate measured 0 throughout and guards `0x160e98`/`0x188b48` (Wave 8 bootstrap), extending the effectively-unreachable bucket (see [coverage triage](verification/W1_5_W1_6_COVERAGE_TRIAGE.md)).
5. **P6 persistence remainder:** S1 Resume/Retry/Slot saves, byte-identical clean-default parity (bidirectional cross-load is `PASS (SCOPED)` for the tested boots only: port loads Android save, 17 volatile bytes on re-save; original Android on MuMu loads port save, 29 volatile bytes, menu/OPTIONS + KM/H, logcat clean — clean defaults differ 260B/non-apples-to-apples, Android-after mixed toggle+match, checksum validation-vs-ignore ambiguous, emulator not physical hardware, no full interchangeability beyond tested boots; see [forward](verification/P6_ANDROID_SAVE_COMPARISON.md) / [reverse](verification/P6_ANDROID_REVERSE_CROSSLOAD.md)), native window-close auto-save (signal SIGINT/SIGTERM flush done, extended gate green ×2 — see N2.4/Wave 1 §8; window-close static-only), and immediate-unload `pagehide` (native headless round trip `N2.4` is PASS (SCOPED)).
6. **P8 physics:** P1 unconfirmed tunnelling repro-or-falsify; P2 NaN falsified for pinned binary (`PASS (SCOPED)`, no clamp warranted); P3 entity table (collision data for map 6 is falsified as missing; partial static location done, runtime sampling probe running) — see [physics audit](verification/AUDIT_PHYSICS_NPC_CLIPPING.md) and [Wave 1 record](verification/WAVE1_2026-12-10.md) §3, §9.
7. **P7/M1 multiplayer (phased, NOT STARTED):** native transport -> native Photon Cloud -> browser relay; R4.3 remains a scope exclusion only. Static protocol-byte determination done (UDP 5055 model); dynamic F1 attempt undistinguished (H-A vs H-B), static model not dynamically confirmed — see [multiplayer audit](verification/AUDIT_MULTIPLAYER_NETWORKING.md) and [Wave 1 record](verification/WAVE1_2026-12-10.md) §4–§6.
8. **P4/P8 remainder:** I1 input latency, I2 physical gamepad, L2 AudioContext recovery; then **P8/`M3.1`-`M3.4` real-device matrix** (physical Android Chrome / iOS Safari + formal thresholds) when devices are available (desktop lifecycle `M3.5`/L1 is desktop-scoped only; mobile remains open).

## Decision log

| Date | Decision | Reason |
|---|---|---|
| 2026-12-05 | Use evidence-gated milestones instead of a single completion percentage | Translation coverage, dynamic execution coverage and user-visible feature parity measure different things |
| 2026-12-05 | Keep native macOS and browser as distinct targets, with Android/iOS real-device browser validation | Current browser mobile evidence is emulated and cannot establish real hardware compatibility |
