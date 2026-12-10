# R4.1 defect register & R4.2 desktop performance/memory baselines — 2026-12-10

## Claim

1. **R4.2 baselines measured (desktop only).** On the pinned artifacts below,
   headless desktop Chrome boots the translated scene to `BOOT OK` with zero
   faults and sustains a measured menu presentation rate, and the native
   macOS build runs headlessly for a fixed hold with zero faults at a
   measured peak memory footprint. No budget thresholds exist yet (P8), so
   this record establishes baselines; it does not claim budget compliance.
2. **R4.1 register compiled.** Every known open defect/gap in the
   verification records is listed once below with a severity. Headline
   verdict for the declared desktop targets: **no Critical and no High
   compatibility defect was found** under the severity definitions below.
   The nearest judgment calls (severe enough to flip the verdict if the
   parent rates them High) are the two save-flush gaps M1/M4; the reasoning
   is stated openly in §5 so the parent can override it. Overall 100%
   remains blocked by Medium defects, the W1.7 visual gate, and the
   unstarted physical-mobile gates — this record does not close R4.1/R4.2.

## Scope and artifact identity

- Host: Apple M2, macOS 27.2.1 (26B131), Darwin 27.2.0 arm64.
- Node.js v26.14.0; Python 3.15.2; Google Chrome 158.0.8127.108 (headless).
- Engine `web/engine/libpayback2.so`: 38,570,288 bytes, SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`.
- Browser artifact `wasm_translator/scene.wasm`: 22,185,933 bytes, SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (pinned; re-verified unchanged at session end — see Cleanup verification).
- Native binary `port/pbnative` (pre-built in tree, not rebuilt for this
  record): 254,488 bytes, SHA-256
  `28249a3553f689b9caa09a93470879cf108101d798b0ac46b45c7899cef588a5`.
- Web route: `web/translated/index.html` -> `run_v2.mjs` ->
  `createSceneRuntime()` (strict, real `scene.wasm`, 1920x1080 canvas,
  viewport 1280x760). No on-screen window was opened; Chrome ran only via
  `tools/cover/launch.mjs` with `launch({ headless: true })`.
- Native route: `./port/pbnative web/engine/libpayback2.so engine` with
  `PB_HEADLESS=1` throughout (offscreen pbuffer, no Cocoa window).

## R4.2 — Desktop web baseline (headless Chrome, one run)

Method: scratch probe (kept outside the repo) starts its own
`python3 -m http.server` on an ephemeral loopback port (57675 this run),
killed on exit; polls `window.__PB_STATIC.provenance` /
`runtime.stats` every 250 ms; Chrome session self-limited to 24 s budget;
counters are the harness counters used by prior records
(`provenance.presents`, `runtime.firstFailure()`,
`runtime.stats.unresolved`, `runtime.memory.buffer.byteLength`).

Exact command (exit **0**):

    PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js timeout 40 node /private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/r42_web_probe.mjs

`puppeteer-core` was resolved via `PB_PUPPETEER` (MCP bundle) as
`launch.mjs` found no local/npx-cache copy, matching the M3.5 record.
Chrome session elapsed 8,827 ms (launch return 985 ms after launch start).

| Metric | Measured |
|---|---|
| Time to `BOOT OK` (from navigation) | 1,175 ms (2,223 ms from launch) |
| Time to first 25 presents (from navigation) | 2,686 ms (3,734 ms from launch); 37 presents at first joint poll |
| Steady-state menu rate | 37 -> 197 provenance presents over 5,018 ms = **31.9 presents/s** (~31.4 ms/present) |
| WASM linear memory | 402,653,184 bytes = **384.0 MiB** fixed (6,144 x 64 KiB pages, initial = maximum) |
| JS heap, `performance.memory` (end) | used 315,504,571 B (300.9 MiB), total 367,380,547 B (350.4 MiB), limit 4,395,630,592 B |
| JS heap, CDP `Runtime.getHeapUsage` (end) | usedSize 149,231,860 B (142.3 MiB), totalSize 197,394,432 B (188.3 MiB), backingStorage 173,918,341 B (165.9 MiB), embedderHeapUsedSize 1,679,480 B |
| Faults | `firstFailure() == null`, `stats.unresolved == 0`, `stats.errors == 0`, **0 pageerror, 0 console errors** throughout |

Checks 6/6 PASS (`boot_ok_and_25_presents`,
`steady_state_5s_presents_advance`, `wasm_memory_reported`,
`zero_firstFailure`, `zero_unresolved`, `zero_pageerror`).

Notes and limits:

- Poll granularity is 250 ms, so boot/present times carry ±250 ms.
  `provenance.presents` and the `#frames` text differed at the boot poll
  (37 vs 28); the rate uses the provenance counter at both ends, so the
  delta is self-consistent. Re-running with the `#frames` counter is a
  methodology variant, not a correction.
- `performance.memory.usedJSHeapSize` and CDP `usedSize` use different
  accounting and differ by design; both are reported, neither is "the"
  footprint. The 384 MiB WASM reservation is a hard cap by construction,
  not growth measured under load.
- Menu only. No match entry was driven (25 s headless budget). Previously
  measured match-entry load (W1.4, same pinned artifact): **2.50 s at 1x,
  10.65-10.75 s at 4x CPU throttle; 42.0% of profile in `f_3009b0`
  (VP8L Huffman helper)**, 7.1% `f_f67c8`, 4.0% `f_266f78`; asset I/O
  already complete (17,873,318 B / 3,091 calls) and the sampler keeps
  ticking, i.e. guest decode compute, not port I/O or a frozen main
  thread. Source: `W1_4_THROTTLED_ENTRY.md`. One run per configuration
  there; one run here.

## R4.2 — Native macOS baseline (PB_HEADLESS=1, PB_HOLD=6 s, one run)

Exact command form (scratch `PB_DATA_DIR` from `mktemp -d`; exit **0**):

    cd /Users/thegt/Downloads/payback
    PB_HEADLESS=1 PB_HOLD=6 PB_ASSETS=web/assets PB_DATA_DIR=<scratch>/data /usr/bin/time -l ./port/pbnative web/engine/libpayback2.so engine

| Metric | Measured |
|---|---|
| Wall time (`/usr/bin/time -l` real) | 7.14 s (user 1.29 s, sys 0.27 s) for `PB_HOLD=6` plus boot/lifecycle sleeps |
| Peak RSS (`maximum resident set size`) | 192,446,464 bytes = **183.5 MiB** |
| Peak memory footprint | 439,911,552 bytes = **419.5 MiB** |
| Presents/swaps in log | `[swap]` every 120 swaps: 120, 240, 360, **480 swaps**, last interval **96.9 fps** (96.6-97.5 across intervals) |
| Audio in log | CoreAudio device sink, enqueues=265 callbacks=264 dropped=0 at 42.16/s over 6.262 s |
| Exit / faults | exit 0, `[boot] done (milestone 1)`, 0 crash markers; all five lifecycle calls returned normally |

Notes and limits:

- `PB_SAVE_STATE` was **not** set for this baseline (per task command).
  The guest nevertheless auto-wrote both 26,744-byte saves
  (`Payback.ini`, `Backup.sav`) into the scratch data dir during the hold
  — observed here, relevant to M4 mitigation below.
- No `[gl] present` lines appear in this headless log; the shim's
  `[swap]` counter (every 120 swaps in `w_eglSwapBuffers`,
  `port/src/egl_shim.c`) is the headless present evidence. "Draws" totals
  are not logged headlessly (only first-N draw tracing), so no draw total
  is claimed.
- The 96.9 fps swap rate is offscreen-pbuffer pacing with no vsync/window;
  it is **not** comparable to the web menu rate (headless Chrome pacing)
  and must not be read as display refresh performance.
- Offscreen only: no window, input, visual or interactive verification is
  claimed from this run. n=1.

## R4.1 — Defect register

Severity definitions (desktop declared targets = native macOS + web
desktop Chrome):

- **Critical:** crash, deadlock, memory-safety fault, corruption, or
  unbootable/unplayable on a desktop target.
- **High:** data loss in normal use, or a major gameplay/render/audio/input
  function broken on a desktop target.
- **Medium:** degraded feature or failure on a non-default path, with a
  workaround or limited user impact.
- **Low:** minor, cosmetic, reproducibility, or test-environment issue.
- **Out of Scope / Blocked:** explicitly excluded service, or a gate that
  cannot be attempted yet (hardware/references). Never counted as working.

### Critical (desktop web/native)

| ID | Defect | Evidence |
|---|---|---|
| — none found — | No Critical compatibility defect is recorded in any verification record, and none reproduced in today's two baseline runs (zero faults, clean exits). | §1-2 above; all records in `docs/verification/` |

### High (desktop web/native)

| ID | Defect | Evidence |
|---|---|---|
| — none found (see §5 judgment) — | No High compatibility defect is recorded for desktop web/native under the definitions above. The two save-flush gaps M1/M4 are the closest items; §5 states why they are rated Medium and what would flip them. | §5 |

### Medium

| ID | Defect (target) | Impact / workaround | Source |
|---|---|---|---|
| M1 | `pagehide` immediate-unload save race (web desktop): reload/close without a prior `visibilitychange(hidden)` can tear down the JS context before the async JSPI save round-trip completes; pending edits are not guaranteed to flush. Tab-hide path and `saveState()` are proven. | Preference/progress edits made immediately before unload may revert. Workaround: background the tab first (hidden flushes). No corruption observed; writes are the guest's own 26,744-byte serializer. | `SAVE_WRITE_ROUNDTRIP.md` Limitations; `PLAN.md` W1.1 |
| M2 | CPU-throttled match-entry decode stall (web; guest compute): present gap 2.50 s at 1x, 10.65-10.75 s at 4x throttle, 42% in `f_3009b0` VP8L Huffman helper. Main thread responsive; presents resume; match enters. | Slow-device UX stall on level load. No workaround in port (guest decode); tracked under R4.2 budgets. | `W1_4_THROTTLED_ENTRY.md` |
| M3 | WebGL context loss requires reload (web desktop): loss is recorded, stepping stops cleanly, music pauses, best-effort save attempted, "reload required" shown; guest GL objects are not rebuilt in place. | GPU-reset/context-loss ends the session until reload. Rare trigger on desktop Chrome; clean failure, no fake recovery. | `M3_5_LIFECYCLE_RECOVERY.md` |
| M4 | Native save flush is opt-in (native macOS): explicit `onSaveInstanceStateNative (0x31d0d8)` flush on clean exit runs only with `PB_SAVE_STATE` set (`play_native.sh` does not set it); no signal handler, no window-close auto-save without it; fixed 1 s flush wait. Headless gate proves write/reload/repeat/corrupt-recovery of serializer output but injects no UI input, so a *pending menu edit* round-trip on native is unproven. | Window-close after an unsaved edit may rely on guest auto-writes (observed in §2 run: both saves written without the env var) rather than the explicit flush. Workaround: set `PB_SAVE_STATE=1`. Note `PLAN.md` still lists N2.4 `NOT STARTED`; the N2.4 record is the newer evidence. | `N2_4_NATIVE_SAVE_ROUNDTRIP.md` Limitations; this run §2 |
| M5 | In-race audio continuity unproven (web): bundled `music.m4a` bridge is proven including real OPTIONS clicks (`currentTime` advancing, pause-on-hide/resume verified), but full-race continuity, speaker audibility (inferred from element state, never captured), iOS unlock, and the OpenSL in-match PCM path (guest mixer handed silence in the long investigation; still listed open in the inventory) remain unmeasured. | Music/SFX fidelity in-match may be incomplete on web. Gameplay unaffected. | `P5_MUSIC_BRIDGE.md`; `M3_5_LIFECYCLE_RECOVERY.md`; `AUDIO_INPUT_COMPLETION.md`; `FEATURE_INVENTORY.md` §6/§8 |
| M6 | 25 reachable-but-unexecuted functions (both tracks): 25 fn / 24,866 insns called from already-executed code never fired under boot+match+save (loader-registration, Crunch-variant, leaf bit-writer, and deeper-block helper groups). Per-function triggers unidentified. | Possible unreached screens/states (garage/replay/error paths are candidates, unproven). No user-visible failure demonstrated; driving them needs per-function gate analysis, not more sweeping. `PLAN.md` says 24 fn; corrected count is 25. | `W1_5_W1_6_COVERAGE_TRIAGE.md` |

### Low

| ID | Defect (scope) | Impact / note | Source |
|---|---|---|---|
| L1 | Headless Chrome ~27-30 s detach / ~1,000-present cap (test environment only) | Limits measurement duration in probes; not a shipped-product defect. Offscreen non-headless launch avoids it for long sweeps. | `W1_4_THROTTLED_ENTRY.md`; `AGENT_PLAYBOOK.md`; `P5_MUSIC_BRIDGE.md` |
| L2 | Android save-byte comparison and cross-platform save interchange unproven (both) | No desktop impact demonstrated; byte-compare is verification completeness. Volatile bytes differ run-to-run even natively. | `SAVE_WRITE_ROUNDTRIP.md`; `N2_4_NATIVE_SAVE_ROUNDTRIP.md` |
| L3 | Native whole-file hash varies between clean builds (linker metadata: `LC_UUID`, `N_OSO` timestamps, signature); `__TEXT __text` is byte-identical | Reproducibility caveat only; no behaviour impact. | `N2_5_NATIVE_REPRODUCIBILITY.md` |
| L4 | Clean-clone proof is scoped: Apple Silicon + pre-cached `web/node_modules`; uncached `npm ci`, other hosts, mobile untested | R4.4 remains open beyond this scope. Desktop clean-clone path itself passed. | `SAVE_WRITE_ROUNDTRIP.md` (F0.1) |
| L5 | `Resume_.sav`/`_Resume_.sav`/`Retry.sav`/`Slot%d.ini` behaviours unverified (name evidence only) | Guest-managed files in the same VFS; no failure observed. | `FEATURE_INVENTORY.md` §5/§10 |
| L6 | Physical gamepad and real-digitizer touch unproven (web desktop) | Synthetic-standard-mapping and emulated-touch routes pass; hardware variation untested. Keyboard/mouse proven. | `AUDIO_INPUT_COMPLETION.md` (record scope); roadmap target matrix |
| L7 | Hidden-tab audio pump pauses (web): rAF-driven audio drive pauses while hidden even though presents continue (~50/s hidden) | Expected browser throttling shape; music pause-on-hide itself is handled (M3.5). Recorded so "presents continue" is not misread as "audio continues". | `W1_4_THROTTLED_ENTRY.md` Claim |

### Out of Scope / Blocked

| ID | Item | Disposition | Source |
|---|---|---|---|
| X1 | Visual acceptance references missing (W1.7 `BLOCKED`): `acceptance.mjs` rejects `no-references`; no approved reference images or artifact-identity config | Verification gate correctly stays red; must not be weakened. Blocks any visual-parity claim, not desktop playability. | `PLAN.md` W1.7 Known-bad state |
| X2 | Physical mobile gates M3.1-M3.4 `NOT STARTED` (Android Chrome, iOS Safari, mobile audio unlock, low-end budgets); M3.5 mobile cells `NOT STARTED` | Cannot be closed by emulation. Block overall `COMPLETE`; do not affect the desktop-scoped verdicts above. | `PLAN.md` Phase 3; `M3_5_LIFECYCLE_RECOVERY.md` |
| X3 | Photon multiplayer/chat/voice incl. Opus encode; GMS sign-in/achievements/leaderboards/invites; cloud-save merge; Apex AGAPI/challenges/server-time; ads/billing/IAP/playing-time purchases; device MediaStore playlists beyond bundled track; share/rate/notifications/privacy links; PairIP; platform WebP/JNI-bridge buckets | Explicitly degraded/out of scope (R4.3); inert defaults, never simulated as working. Local single-player unaffected. R4.3 itself remains `IN PROGRESS` in `PLAN.md` pending parent disposition. | `FEATURE_INVENTORY.md` §6-§8; `PLAN.md` R4.3 |

Counts: Critical 0, High 0 (desktop, per §5), Medium 6 (M1-M6),
Low 7 (L1-L7), Out of Scope/Blocked 3 groups (X1-X3).

## Judgment §5 — why M1/M4 are Medium, not High

A stricter reading ("any data-loss gap in normal use is High") would rate
M1 (and arguably M4) High. They are rated Medium here because: (a) the
loss window is narrow and specific — edits immediately before an unload
with no prior hide (M1), or pending edits at window close without the
opt-in env var (M4); (b) a proven normal path exists and is the common
case (tab-hide flush on web; guest auto-writes observed natively even
without the opt-in); (c) no corruption, crash-after-loss, or campaign
wipe has been demonstrated — the failure mode is reversion of unsaved
edits, recoverable by re-applying them. If the parent prefers the strict
reading, flip M1 (and M4) to High; the R4.1 suggestion below already
assumes they must be dispositioned before `COMPLETE`, so the flip changes
the headline but not the recommended status.

## Limitations (this record)

- One run per baseline (n=1). Numbers are baselines, not distributions;
  re-run before quoting as stable (see Regression gate).
- Web: menu-state only, headless Chrome, one host/viewport. In-match
  pacing, long-session stability, GPU/driver matrix, and real-Chrome
  (non-headless) pacing are unmeasured here.
- Native: offscreen headless only; no window/input/visual evidence;
  swap fps is uncapped pacing, not vsync performance.
- No performance budgets/thresholds are defined yet (P8), so neither
  baseline passes or fails a budget — there is no budget to pass.
- Defect severities compile prior records; items whose source records
  predate later fixes (notably audio) are worded to the latest record
  for each (P5/M3.5/FEATURE_INVENTORY over the long AUDIO investigation).
- This record does not update `PLAN.md`, `PORTING_ROADMAP.md`, or
  `docs/verification/README.md` (parent-owned).

## Regression gate

- Web baseline: re-run the exact probe command in §1; expect exit 0,
  6/6 checks, `BOOT OK`, 25 presents within ~3 s of navigation,
  ~32 presents/s menu rate, WASM memory exactly 402,653,184 B, zero
  `firstFailure`/unresolved/pageerror. Material drift in time/rate/heap
  vs this record is a finding to explain, not an automatic failure
  (no thresholds yet).
- Native baseline: re-run the exact `time -l` command in §2 with a fresh
  scratch `PB_DATA_DIR`; expect exit 0, >=480 `[swap]`s in the 6 s hold,
  no crash markers, peak RSS/footprint near this record.
- Existing gates that must stay green: `node wasm_translator/test_scene_save_roundtrip.mjs`,
  `node wasm_translator/test_music_bridge.mjs`,
  `node wasm_translator/test_lifecycle_recovery.mjs`,
  `PB_HEADLESS=1 port/tests/verify_native_save.sh`,
  `PB_HEADLESS=1 PB_NATIVE_HOLD=8 port/tests/verify_native_audio.sh`,
  `cd web && npm test`.

## Suggested status labels (parent to apply)

- **R4.2 Performance budget on all targets: `PASS (SCOPED)`** — scoped
  strictly to "desktop web + native baselines measured in this record".
  Not `COMPLETE`: no budget thresholds exist, in-match sustained pacing
  is unmeasured, and mobile budgets (M3.4) are `NOT STARTED`. Next step:
  define desktop thresholds from these baselines, then re-gate.
- **R4.1 No high/critical compatibility defects: `IN PROGRESS`** — the
  register itself is now complete for desktop, and no Critical/High
  desktop defect was found (§5 judgment included). Not `PASS (SCOPED)`
  or `COMPLETE`: six Medium in-scope defects (M1-M6) remain open and
  must be fixed or explicitly accepted/scoped by the parent; W1.7 (X1)
  and mobile gates (X2) also block the target-wide criterion.
- Next unblocked roadmap item after parent disposition: P8 budget
  definition from these baselines (roadmap P8 exit still requires
  real-hardware rows); W1.7 remains blocked on reference images.

## Cleanup verification

- At session end: `wasm_translator/scene.wasm` SHA-256 re-verified as
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`;
  no `http.server` process, no `pbnative` process, ephemeral port free;
  the user's regular Chrome was not touched. Scratch probe/log dirs
  under the approved temp dir were left for inspection (outside repo).
- No source, engine, asset, `PLAN.md`, roadmap, or README files were
  modified by this record; nothing was committed or pushed.