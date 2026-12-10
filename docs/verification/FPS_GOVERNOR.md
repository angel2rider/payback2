# FPS meter + adaptive quality governor — 2026-12-10

## Claim

An opt-in real-window FPS meter (`?fps=1`, default OFF) and an adaptive
quality governor (default ON, `?governor=0` disables) are landed in
`web/translated/run_v2.mjs` + the boot script in
`web/translated/index.html`. The governor steps CSS canvas size
immediately on sustained frame gaps and stores a pending backing scale
that the next boot applies (density recomputed proportionally). **No
stable-60fps claim is made**: headless presents are not displayed FPS,
the guest workload runs on one JS thread, and in this run neither the
CSS step nor a smaller backing store moved headless in-match presents
beyond run-to-run spread. What is proven: the meter reports correctly,
the governor hysteresis fires only on sustained bad gaps, menu clicks
get through at every forced step, and a match enters at every step.

Status: `PASS (SCOPED)` for meter/governor correctness gates below.
Real-window FPS behaviour: **not proven** (needs the `?fps=1` check).

## Scope and artifact identity

- Engine: `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  before and after; never rebuilt. `scene_runtime.mjs` /
  `scene_threads.mjs` were **not edited** by this task (their diffs
  pre-date it).
- Headless Chrome only via `tools/cover/launch.mjs`
  `launch({headless:true})`, own ephemeral ports >=8070 per run,
  viewport 1280x760, <=25 s/run (Chrome elapsed 15-24 s). No on-screen
  window; :8011 (pid 86888) and the Android device untouched.
- Probe (scratch, outside repo): `fps_gov_probe.mjs` — boots, installs
  a presents-setter timestamp recorder + longtask observer, enters a
  match via `tools/cover/nav.mjs` `enterMatch()`, drives WASD/arrow
  keys + occasional mouse fire for the window, optionally runs a CDP
  Profiler window in-match. Arms are separate runs (DPR via CDP
  `Emulation.setDeviceMetricsOverride`).

## Profile (in-match, CDP Profiler 1 ms, ~7 s driving window)

Run P1: DPR1, `?hqTextures=0`, 1920x1080 backing. Window gaps:
p50 20.1 ms / p95 36.9 ms / max 73.3 ms; 1 longtask (58 ms);
~95k host calls/s. Top self-time (excl. `(idle)` 35.3% — headless has
no vsync block — and `(program)` 9.1%):

| Function | % | Cluster reading |
|---|---|---|
| `reg_write_i64` host_adapter.mjs:87 | 3.85 | register shim writes |
| wasm-function[1464] / [1460] | 3.57 / 3.51 | guest code |
| `acquireSnapshotFrame` scene_threads.mjs:262 | 3.49 | nested-callback snapshot |
| `set value` (Global accessor) | 3.43 | snapshot restore writes |
| `restoreSnapshotFrame` scene_threads.mjs:311 | 2.17 | snapshot restore |
| `get value` (Global accessor) | 1.71 | snapshot reads |
| wasm-function[1462] | 1.51 | guest code |
| `reg_read_i64` host_adapter.mjs:72 | 1.22 | register shim reads |
| `hostForThread` scene_runtime.mjs:1303 | 1.17 | thread dispatch |
| `wasm-to-js` | 1.06 | boundary crossings |
| `(garbage collector)` | 0.81 | GC |
| `lookup` host_adapter.mjs:210 | 0.65 | host-call dispatch |
| `postMessage` | 0.64 | thread wakeups |
| `recordCall` scene_runtime.mjs:463 | 0.61 | telemetry ring (post-F3: cheap) |
| `invokeNested` scene_threads.mjs:500 | 0.52 | nested callback entry |
| `pcOf` / `u64` / `recForCurrentThread` | 0.44 / 0.43 / 0.39 | bookkeeping |

JS-side clusters beyond guest Wasm: snapshot/restore +
Global accessors ~12.1%, register shim ~5.1%, dispatch/bookkeeping
~3.5%, GC 0.8%. These are the known intrinsic costs (pooled frames
and the F3 ring already landed; `recordCall` at 0.61% confirms the
ring). **No new JS micro-optimisation was landed**: the remaining
snapshot cost is intrinsic (no dirty bits for Wasm globals), already
rejected in `FPS_ROOT_CAUSE_AB.md`. The biggest *safe* lever left is
resolution — hence the governor — but see Limitations: headless
presents did not respond to backing size, i.e. in-match cost here is
guest JS-thread-bound, not fragment-bound.

## Runtime resize research (mechanism choice)

- `onSurfaceChangedNative` (f_31d264) is invoked exactly once, in the
  boot lifecycle sequence (`scene_runtime.mjs:2006-2011`), with args
  frozen to the boot-time `opts.width/height`. No public re-call API
  is exported (`scene_runtime.mjs:2170` return object has none).
- `ANativeWindow_setBuffersGeometry` is a stub returning 0
  (`platform_shims.mjs:189`), and `ANativeWindow_getWidth/Height`
  return the boot-time closure constants — changing them would not
  resize the guest surface, and changing `canvas.width` mid-session
  clears the drawing buffer under the guest's existing FBOs (the DPR
  landing deliberately has no mid-session handler).
- Verdict: mechanism (a) is **not runtime-supported** today. Landed
  (b)+(c): (c) CSS canvas downscale immediately (safe, reversible;
  pointer mapping already scales by `canvas.width/rect.width`),
  (b) pending backing scale in `sessionStorage`
  (`pb_pendingResScale`) applied by the `index.html` boot script on
  the next boot — a safe boundary before the GL context exists.
  Guest memory was not touched. Note `sessionStorage` is per-tab:
  the pending step applies on reload of the same tab.

## Landed behaviour

Meter (`?fps=1`, `run_v2.mjs:67,589-600`): in the existing
500 ms-throttled status block (<=2 Hz, no per-frame DOM), the frames
line becomes
`presents: N | X/s gap95 Yms max Zms WxH HQon/off q4096 gov0.85`,
and `provenance.fpsMeter` carries the same fields. When both
`?fps` is absent and `?governor=0`, the gap ring is not allocated
(`run_v2.mjs:75`) and `onPresent` pays one null check.

Governor (`run_v2.mjs:68,74-183,542-627`, default ON):
- Steps `[1, 0.85, 0.7, 0.55]`; step down only after >=2 s sustained
  gap p95 > 25 ms; step up only after >=5 s p95 < 14 ms; 14-25 ms is
  a dead zone; never above the boot/manual scale (step 0).
- On a step: CSS width set to `scale*100%` (height auto) now, and
  `pendingBackingScale = bootScale * scale` persisted for next boot.
  The log line states plainly that the CSS step does not change guest
  render cost. `provenance.fpsGovernor` exposes step/cssScale/
  pending/badSince/goodSince.
- Boot backing (`index.html` boot script): `?resScale=N`
  (clamped 0.4..1) wins, else the pending governor scale, else 1
  (pre-existing behaviour byte-identical at scale 1, incl. the
  1920x1080 floor). Scaled backing floors at 1280x720. Density stays
  `2.625 * backingWidth/1920` in the runtime, so UI layout scales
  proportionally at every step (verified: 1280 backing -> 1.75;
  1736 backing -> 2.3734375).

## Measured arms (in-match driving windows; medians of valid runs)

DPR1 HQ-off governor OFF vs ON (`?governor=0` vs default, `?fps=1`):

| Arm | presents/s [range] | gap p95 ms | gap max ms | Governor outcome |
|---|---|---|---|---|
| OFF (n=2) | 52.5, 35.6 → median 44.0 | 25.2, 56.3 | 65, 94.1 | — |
| ON (n=2 valid) | 49.0, 53.9 → median 51.5 | 32.9, 21.7 | 58, 34.8 | stepped to 0.85 CSS in both; one further truncated run reached 0.55 CSS |

ON is inside the OFF spread: **no headless presents win claimed**
(expected — CSS relief is compositor-side and headless has none).

Forced backing steps (`?resScale=0.7`, governor OFF):
DPR1 -> floor 1280x720 (density 1.75): 46.0/s, p95 50.4, max 76.8.
DPR2 -> 1736x976 (density 2.373): 52.8/s, p95 25.4, max 35.8.
Menu clicks + match entry succeeded at every step (the nav PLAY
route is rect-proportional, and entry also succeeded while the
governor had CSS-stepped the canvas to 0.55). No headless gain from
smaller backing either — consistent with the profile: in-match cost
is guest JS on one thread.

HQ at DPR2, backing 2480x1396, governor forced OFF (n=2/arm):
HQ-off: gap-mean-derived ~51.8/s (p95 30.9) and 52.6/s actual
(p95 30.4, max 39.2); entry 6.7 s / 6.8 s.
HQ-on: gap-mean-derived ~51.2/s (p95 31.8) and ~49.7/s (p95 32.6);
entry 13.7 s / 13.5 s. Gap-derived median presents cost ≈ -3%
(HQ-off median ~52.2 vs HQ-on ~50.5), i.e. **below the 10% reporting
threshold** — no HQ policy change is recommended on presents
grounds (policy untouched in this task, per instructions). The
clear HQ cost at DPR2 in this run is startup: match entry roughly
doubles. Caveat, stated plainly: the two HQ-on runs predate the
probe's actual-window-seconds fix, so their nominal
`presents/5s` figures (34.8, 41.4) understate the rate; the
gap-derived rates above are the comparable ones. One DPR2 HQ-off
profile attempt (P2) was discarded: entry retries consumed the
budget and its window/profile are invalid (reported for honesty;
not used anywhere).

## Gates (final tree, all exit 0)

    cd web && npm test                                   # 195 pass / 0 fail + loader
    node wasm_translator/test_scene_save_roundtrip.mjs   # exit 0
    node wasm_translator/test_music_bridge.mjs           # exit 0
    node wasm_translator/test_lifecycle_recovery.mjs     # exit 0
    node wasm_translator/validate_scene_boot.mjs         # exit 0
    node wasm_translator/validate_scene_threads.mjs      # exit 0 (63 PASS)
    git diff --check                                     # exit 0
    shasum -a 256 wasm_translator/scene.wasm             # 6543e22b...3189f unchanged

Files changed by this task: `web/translated/run_v2.mjs`,
`web/translated/index.html`, this file. All pre-existing hunks
(WASD, HQ policy, `?quantum/?telemetry/?pumpLight`, DPR boot script,
telemetry ring) preserved; the boot script change only adds the
scale branch at scale<1. No PLAN/roadmap edits; no commit/push.

## Limitations

- **Headless presents != displayed FPS.** Stable 60 fps in a real
  window is not proven by anything here; the governor's CSS step is
  compositor relief whose benefit can only appear in a real window,
  and the backing step (next boot) is the only step that reduces
  guest GL fragment work.
- Variance dominates: OFF-arm windows ranged 35.6-52.5/s and entry
  retries vary 6.7-20 s run-to-run (guest progression phase). n=2
  per arm; medians are indicative, not proof of differences under
  ~10%.
- Governor default ON means a real user's backing step-down applies
  on their *next reload* (same tab), and only via the CSS size in
  the current session. Menu steady-state gap p95 (~21 ms) sits in
  the hysteresis dead zone, so the governor does not step in menu.
- Real-window verification still needed by the user with `?fps=1`
  (below). If the meter shows gap p95 >> 25 ms in-match on real
  hardware, expect the CSS to shrink to 0.85/0.7 within seconds and
  the pending backing scale to apply on reload.

## How to test (user, real window)

Serve the repo root as usual, then open:

- Meter + governor (default): `web/translated/index.html?fps=1`
- Governor off, meter on: `...?fps=1&governor=0`
- Fixed scaled backing: `...?resScale=0.7` (add `&fps=1` for the meter)
- Governor step-down persists across a same-tab reload: play with
  `?fps=1` until `gov0.85`/`gov0.7` appears in the presents line,
  reload, and read the backing size in the meter line.

## Regression gate

Re-run the gate commands above, plus one `?fps=1` headless run
(expect BOOT OK, frames line gains the `| X/s gap95 ...` suffix at
<=2 Hz, `provenance.fpsMeter` populated) and one `?resScale=0.7`
run (expect backing floor 1280x720 at DPR1 / density scaling,
BOOT OK, match entry via nav clicks).
