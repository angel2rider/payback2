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
| Graphics and assets | PASS (SCOPED) | PASS (SCOPED) | NOT STARTED | NOT STARTED |
| Keyboard/mouse | PASS (SCOPED) | PASS (SCOPED) | NOT STARTED | NOT STARTED |
| Touch controls | N/A | PASS (SCOPED, emulation) | NOT STARTED | NOT STARTED |
| Gamepad | NOT STARTED | PASS (SCOPED, synthetic) | NOT STARTED | NOT STARTED |
| Audio | IN PROGRESS | IN PROGRESS | NOT STARTED | NOT STARTED |
| Save read/write round trip | IN PROGRESS | IN PROGRESS | NOT STARTED | NOT STARTED |
| Lifecycle/background recovery | IN PROGRESS | IN PROGRESS | NOT STARTED | NOT STARTED |
| Performance/stability | IN PROGRESS | IN PROGRESS | NOT STARTED | NOT STARTED |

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
| Browser audio | Queue/worklet transport proven; menu and level-start sound observed | In-match music currently silent; root cause and regression test open |
| Native audio | CoreAudio queue path and audio regression gate exist | Repeat device-mode verification on a healthy host and compare gameplay audio |
| Browser gamepad | Synthetic standard-mapping tests pass | Physical controllers, disconnect/reconnect and device variation |
| Browser touch | Four emulated profiles pass touch route/steering checks | Real Android digitizers and iOS Safari/WebKit |
| Browser graphics | WebGL2 scene renders; GL error guard verified | Reference-image visual parity, GPU/driver matrix, artefacts/effects edge cases |
| Save read | Existing save can be seeded/read at boot | Real save compatibility across platforms and versions |
| Save write | Not yet observed; serializer identified as likely write path | Trigger state change, capture write, reload and compare persisted state |
| Android/cloud/network APIs | Several functions remain gated or service-dependent | Define supported online scope and validate live service paths where available |
| Mobile performance | Emulated measurements exist; fixed 384 MiB WASM reservation | Real-device memory, thermal, battery and sustained-frame validation |

Evidence sources: [audio/input/mobile verification record](verification/AUDIO_INPUT_COMPLETION.md), [coverage report](../tools/cover/bucket_report.md), [native research handoff](research/NATIVE_PORT_HANDOFF.md), and [browser research handoff](research/WEB_PORT_HANDOFF.md). Re-run the commands in [Testing](TESTING.md) before using these values as a current release baseline.

## Milestones

### P0 — Reproducible baseline and scope

**Status: IN PROGRESS**

- [x] Identify native and static-browser execution paths.
- [x] Record current launch and core test commands.
- [x] Pin the current source engine artifact and its SHA-256 in this roadmap baseline.
- [ ] Establish a clean-checkout build on a documented toolchain without relying on untracked local files.
- [ ] Create an original-vs-port feature inventory from actual menus, settings, modes, and platform APIs.

**Exit:** a new contributor can build both current tracks from a clean checkout and reproduce the baseline without undocumented local setup.

### P1 — Engine execution and ABI correctness

**Status: PASS (SCOPED)**

- [x] Native ARM64 engine executes on Apple Silicon.
- [x] Static AArch64-to-WASM pipeline builds the browser scene.
- [x] Core boot, relocation, JNI lifecycle, thread and guest-memory paths have regression checks.
- [ ] Recompute translation-form coverage against the pinned source binary.
- [ ] Close remaining instruction forms and prove semantic edge cases with differential tests.
- [ ] Audit undefined behaviour, atomics, alignment, exceptions/signals and thread scheduling under sustained gameplay.

**Exit:** every instruction reachable in supported game flows is translated with verified semantics; no unsupported instruction is silently stubbed on a required path.

### P2 — Android platform/API compatibility

**Status: IN PROGRESS**

- [x] Core JNI/GameActivity and input lifecycle bridges exist.
- [x] GLES/EGL, asset and OpenSL interfaces are represented in both host paths.
- [ ] Build a guest API inventory from imports, JNI registrations and runtime call traces.
- [ ] Classify each API as implemented, intentionally unsupported, service-dependent, or not yet reached.
- [ ] Verify lifecycle pause/resume, focus loss, surface recreation, audio focus, storage permissions and back navigation.
- [ ] Close required JNI/Android API paths used by game modes and settings.

**Exit:** every API used by an in-scope feature has a tested host implementation or an explicit accepted scope exclusion.

### P3 — Graphics and asset fidelity

**Status: PASS (SCOPED)**

- [x] Browser scene and native scene render real game geometry.
- [x] Browser asset manifest and local asset loading are operational.
- [x] Invalid vertex-attribute indices no longer flood the GL error channel.
- [ ] Establish approved reference captures for menus, representative gameplay, effects, vehicles, characters, maps and UI.
- [ ] Compare native/browser captures against the original at matched resolution and state.
- [ ] Verify all asset formats, mipmaps, texture filtering, shader variants, framebuffer paths, blending, depth/stencil and context recovery.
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

**Exit:** every supported input device can operate all in-scope menus and gameplay controls reliably on each target.

### P5 — Audio fidelity

**Status: IN PROGRESS**

- [x] Native and browser OpenSL-compatible queue interfaces.
- [x] Browser AudioWorklet transport measured with non-zero PCM.
- [x] Native audio verification gate exists.
- [ ] Fix deterministic browser in-match music silence; trace why the guest mixer emits zero PCM after match entry.
- [ ] Verify menu, UI, music, effects, positional audio, pause/resume and repeated match transitions.
- [ ] Verify output device changes, browser autoplay policy, sample-rate conversion, underruns and long sessions.
- [ ] Re-run native device-mode checks and compare representative audio captures/metrics.

**Exit:** all expected audio categories are audible and stable on every supported target with no persistent underrun, mute, or lifecycle defect.

### P6 — Persistence and save compatibility

**Status: IN PROGRESS**

- [x] Native writable data directory configured.
- [x] Existing browser save can be seeded/read at boot.
- [x] Coverage investigation identified the bit-packed save serializer candidate at guest address `0x1518a0` and related writer at `0x16282c`.
- [ ] Trigger a real state change (settings/progression/upgrade) and prove the serializer executes; this is a hypothesis to measure, not a confirmed fix.
- [ ] Capture bytes written and compare against original Android output for the same state transition.
- [ ] Verify atomicity, corruption handling, missing/old saves, repeated writes and cross-platform read/write compatibility.
- [ ] Add round-trip save regression tests.

**Exit:** a changed game state survives restart and can be read by the original/port without loss or corruption.

### P7 — Game modes, online services and platform features

**Status: IN PROGRESS**

- [ ] Inventory every menu, mode, map, vehicle, weapon, progression path, customization, settings page and supported DLC/content route.
- [ ] Verify single-player modes end-to-end and across repeated sessions.
- [ ] Classify Photon multiplayer, TLS/crypto, cloud saves and platform integrations by service availability and scope.
- [ ] Validate supported online paths against live services when accessible; never call a local stub a successful network implementation.
- [ ] Document any irrecoverably unavailable service as an explicit scope exclusion with evidence and user-visible behaviour.

**Exit:** every in-scope game mode and platform feature works or has an explicit, accepted exclusion.

### P8 — Stability, performance and real devices

**Status: IN PROGRESS**

- [x] Browser emulation measurements and bounded WASM memory reservation recorded.
- [ ] Establish performance/memory budgets for desktop and representative low-end mobile hardware.
- [ ] Resolve long match-load stalls and unexplained browser process/frame detachments.
- [ ] Run long-duration sessions, repeated map/mode changes, pause/resume, background/foreground and context-loss recovery.
- [ ] Validate Android Chrome on physical devices and iOS Safari/WebKit on physical devices.
- [ ] Measure thermal throttling, battery impact, memory pressure, startup time and sustained frame pacing.
- [ ] Verify macOS compatibility across supported OS versions and clean installs.

**Exit:** all supported targets pass repeatable stability/performance gates on real hardware.

### P9 — Release quality and 100% sign-off

**Status: NOT STARTED**

- [ ] Complete the feature/target matrix with evidence links for every cell.
- [ ] Rebuild all targets from a clean checkout and verify artifact hashes.
- [ ] Run all unit, integration, gameplay, visual, audio, persistence and device acceptance gates.
- [ ] Confirm no open blocker or known high/critical defect remains.
- [ ] Publish setup, limitations, supported target matrix and reproducible release instructions.

**Exit:** all required matrix cells are `COMPLETE`, all gates pass, and the final sign-off records the exact tested artifacts and devices.

## Next work queue

1. **P0 clean-checkout reproducibility:** document and provision the required engine/assets, then prove the repaired scene builder from a fresh checkout. The local normal build and artifact guard now pass; undocumented local inputs remain the gap.
2. **P6 save-write experiment:** trigger a controlled persistent state change, instrument the identified serializer and verify whether the expected path executes. Do not assume the current hypothesis is correct.
3. **P5 browser audio:** inspect the guest mixing path after confirming save investigation boundaries; isolate why voices/data exist but PCM output is zero in-match.
4. **P3 visual references:** establish approved reference captures and run the strict visual acceptance gate.
5. **P8 real-device matrix:** schedule Android Chrome and iOS Safari/WebKit testing when physical devices are available.

## Decision log

| Date | Decision | Reason |
|---|---|---|
| 2026-12-05 | Use evidence-gated milestones instead of a single completion percentage | Translation coverage, dynamic execution coverage and user-visible feature parity measure different things |
| 2026-12-05 | Keep native macOS and browser as distinct targets, with Android/iOS real-device browser validation | Current browser mobile evidence is emulated and cannot establish real hardware compatibility |
