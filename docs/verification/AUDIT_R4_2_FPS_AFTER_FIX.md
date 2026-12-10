# R4.2 FPS after F3 telemetry fix — headless measurement vs audit baseline — 2026-12-10

## Claim

With the F3/H3 ring-buffer telemetry fix already in
`wasm_translator/scene_runtime.mjs`, headless presents/s and frame-gap
variance are **not measurably changed** versus the R4.2 audit baseline.
Menu steady state, match-entry duration, and the entry present stall are
unchanged within run-to-run variance; in-match presents/gaps across three
after-fix runs span both sides of the baseline envelope. There is no
evidence here of an FPS gain from F3, and no evidence of a regression.
The after-fix run-to-run spread (in-match mean 38.2-56.6 presents/s) is
larger than any baseline-vs-after-fix difference, so an F3 effect, if
present at the old ~100k host-calls/s rate, is below this methodology's
noise floor.

Status: `PASS (SCOPED)` for the measurement only (headless methodology of
the audit). An F3 FPS-improvement claim would be **not proven** by this
record.

## Scope

- Engine build: `wasm_translator/scene.wasm` unchanged, SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (verified before and after all runs; matches the audit identity).
- F3 fix under test: ring-buffer `recordCall` in
  `wasm_translator/scene_runtime.mjs` as recorded in
  `AUDIT_R4_2_FPS_FIX_TELEMETRY.md`. Source was **not** modified for
  this measurement and no revert A/B was performed (per task scope);
  this is an after-fix measurement compared to the audit baseline.
- Host/browser: Apple M2-class host, Chrome headless only via
  `tools/cover/launch.mjs` `launch({headless:true})`, viewport
  1280x760, 1920x1080 canvas, strict runtime. **No on-screen window
  was opened.** Each Chrome run self-limited to <=25 s (actual Chrome
  elapsed 20,697 / 20,853 / 17,245 ms).
- Own HTTP server per run: `python3 -m http.server` on ephemeral port
  8054 spawned by the probe and killed by it. The pre-existing :8011
  server (pid 55279) was not touched and was still listening afterwards.
- Probe (scratch, outside repo):
  `/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/r42_after_fix_probe.mjs`
  and `..._audit_timing.mjs`, derived from the audit's
  `r42_fps_probe2.mjs` clean mode (presents setter timestamps, rAF-gap
  recorder, longtask observer, 250 ms `runtime.stats.callCount`
  sampler, `tools/cover/nav.mjs` `enterMatch()`). Differences from
  the audit probe, disclosed: fixed port 8054; entry
  `performance.now()` markers before/after `enterMatch()` so entry
  presents can be counted from the same timestamps; menu window is 5 s
  in runs 1-2 (as tasked) and 2 s in run 3. localStorage/sessionStorage
  cleared and page reloaded before measuring in every run.

## Evidence — exact commands (all exit 0)

    PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js node /private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/r42_after_fix_probe.mjs clean
    # run 1: exit 0, Chrome 20,697 ms, output r42_after_fix.out
    # run 2 (exact repeat): exit 0, Chrome 20,853 ms, output r42_after_fix_run2.out

    PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js node /private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/r42_after_fix_audit_timing.mjs clean
    # run 3 (audit timing: 2 s menu): exit 0, Chrome 17,245 ms, output r42_after_fix_audit_timing.out

All runs: reload-to-BOOT OK 1,940 / 1,955 / 1,730 ms (audit: 1,922 ms),
`pageErrors=[]`, `consoleErrors=[]`, `firstFailure == null`,
`unresolved == 0`, `errors == 0` at menu, entry-exit, and match-end
snapshots; WASM memory fixed at 402,653,184 B. Audio in-match tail
43.4-44.2 callbacks/s, state `running` (audit: 40.8-43.2/s).

### Menu

Audit baseline (2 s windows): 51.5 [52,51] / 52.0 [52,52] / 52.5 [52,53]
presents/s, gap p95 20.6-20.9 ms, max 21.4-21.6 ms.

| Run | Window | presents/s (1 s buckets) | gap p50/p95/max (ms) |
|---|---|---|---|
| 3 (audit timing) | 2 s | **51.5 ([52, 51])** | 20.3 / 20.7 / 21.5 |
| 1 | first 2 s of 5 s | 51.5 ([52, 51]) | 20.4 / 20.6 / 21.7 |
| 1 | full 5 s | 28.6 ([52, 51, 40, 0, 0]) | 19.6 / 20.6 / 21.7 within presenting intervals |
| 2 | full 5 s | 27.4 ([52, 51, 34, 0, 0]) | 20.0 / 20.9 / 23.2 within presenting intervals |

The 5 s windows expose a deterministic guest phase the audit's 2 s menu
window ended before: ~2.7-2.9 s into the window presents freeze
(presents stuck at 189 / 183; single gaps 2,882.9 ms and 2,978.4 ms)
while guest threads spawn 6 -> 8 and `callCount` jumps to ~150k, then
the guest idles (tens of calls/s) until the first nav click. In run 3
the same freeze lands mid-entry (below). This is reproducible
(n=2), guest-side phase behaviour, not an F3 effect and not host load:
rAF gaps stay 16.7 ms throughout and the sampler keeps ticking.

### Match entry (`enterMatch()`)

Audit baseline: 6,811 ms (clean) / 7,262 ms (profile) / 7,288 ms
(audio-off), ~21 presents/s during entry (clean), marker 88 / 57 / 61.

| Run | Duration | Result | Entry presents/s (1 s buckets) | Max entry gap |
|---|---|---|---|---|
| 3 (audit timing) | 6,770 ms | try 1, marker 86 | 27.8 ([43, 0, 0, 8, 52, 50, 48]) | 2,566.8 ms |
| 1 (5 s menu) | 6,855 ms | try 1, marker 51 | 40.4 ([3, 33, 36, 44, 56, 56, 57]) | 380.9 ms inside entryPerf window (freeze mostly pre-entry) |
| 2 (5 s menu) | 6,804 ms | try 1, marker 63 | 46.3 ([9, 48, 55, 54, 50, 53, 57]) | 294.2 ms inside entryPerf window |

Entry duration is unchanged (6.77-6.86 s vs 6.81-7.29 s). Entry
presents/s depends on where the deterministic freeze/thread-spawn
phase lands relative to the clicks: in the audit-timing run it lands
mid-entry and reproduces the audit's entry stall (2.57 s present gap,
buckets [43, 0, 0, 8, ...]); in the 5 s-menu runs the spawn already
happened during the menu freeze, so entry ramps to full rate early.
Run 3's 27.8/s vs the audit's ~21/s is within that phase-timing
variance. No entry improvement is attributable to F3.

### In-match steady state (5 s windows)

Audit baseline: clean 46.2/s ([38, 55, 50, 51, 37], gap p50/p95/max
17.5/39.4/88.0 ms, sd 10.49); profile 51.4/s ([42, 49, 56, 53, 57],
17.4/30.2/102.1 ms, sd 7.59). Host-call rate ~101,364/s (clean tail) /
105,905/s (profile); menu ~9-10k/s.

| Run | presents/s (buckets) | gap p50/p95/max (ms), sd | rAF gap p50/p95 |
|---|---|---|---|
| 1 | 48.8 ([56, 52, 38, 41, 57]) | 17.4 / 33.1 / 80.8, sd 9.61 | 16.7 / 16.7 |
| 2 | 56.6 ([57, 57, 56, 57, 56]) | 17.2 / 21.0 / 32.0, sd 1.57 | 16.7 / 16.7 |
| 3 | 38.2 ([57, 50, 42, 21, 21]) | 17.4 / 58.3 / 104.1, sd 17.04 | 16.7 / 16.8 |

Host-call rates (250 ms sampler derivatives): menu first-9-samples
10,432/s (run 1) and 10,403/s (run 2), matching the audit's ~9-10k/s.
In-match window rates 94,351/s (run 1), 121,897/s (run 2), 96,730/s
(run 3); tail-6-sample rates 100,361 / 131,176 / 70,314 per s. F3 does
not reduce call counts (it only removes per-call allocation +
O(8192) shift); rates are the same order as baseline 101-106k/s.
Run 2's flat match coincides with the highest host-call rate, and
run 3's degraded tail (21/s buckets) with the lowest tail call rate —
passive guest progression differs per run (end markers 61 / 91 / 128),
which dominates the variance.

### Verdict on F3 impact

- Menu (audit-comparable): **identical** — 51.5/s [52, 51], gaps
  p95 20.7 ms vs baseline 20.6 ms.
- Entry: duration and stall unchanged; any presents/s difference is
  explained by freeze-phase timing relative to clicks.
- In-match: after-fix means 48.8 / 56.6 / 38.2/s and p95 gaps
  33.1 / 21.0 / 58.3 ms bracket the baseline (46.2-51.4/s, p95
  30.2-39.4 ms) on both sides. No consistent shift; variance is
  unchanged as a phenomenon (buckets still swing, max gaps still
  80-104 ms in two of three runs).
- Therefore: F3's bookkeeping saving (proven in the F3 record by
  unit/probe/micro-benchmark) produces **no detectable headless
  presents/s or gap-variance change** at n=1-2 with this methodology.
  H1 (single-thread multiplexing), H4 (snapshot/restore), and H5
  (audio-pump coupling) remain the plausible dominant variance
  sources, unchanged by F3.

## Limitations

- **Headless presents != displayed FPS** (audit H6): the bridge only
  `gl.flush()`es on swap with no vsync/compositor backpressure;
  real-window FPS will be lower and differently paced. Nothing here
  measures user-perceived FPS.
- Not a true A/B: per task scope the ring-buffer fix was not reverted.
  The comparison is after-fix runs vs the audit's earlier baseline
  runs (different sessions), so session/load/guest-progression
  variance is uncontrolled. n=1 per timing variant for entry/match
  (n=2 for the 5 s menu); the R4.1-vs-R4.2 menu discrepancy noted in
  the audit remains unresolved and this record does not settle it.
- Passive gameplay only (no driving input after entry); guest marker
  progression differed per run (61 / 91 / 128), confounding in-match
  windows. The deterministic menu freeze / thread-spawn phase
  (~2.9 s presents gap, threads 6 -> 8) interacts with click timing
  and dominates entry presents/s; it was invisible to the audit's
  2 s menu window.
- No CDP Profiler run this time (audit's profile mode perturbs its
  window); per-call telemetry cost in situ is therefore not directly
  profiled — only its (absent) effect on presents/gaps is measured.
- Probe overhead (setter, rAF recorder, 250 ms sampler) is present in
  both baseline and after-fix runs by construction.

## Regression gate

Re-run the three exact commands above. Expect: exit 0 each; BOOT OK
after clear+reload (~1.7-2.0 s); zero pageerrors/console errors;
`firstFailure == null`, `unresolved == 0`; audit-timing menu
~51.5/s flat [52, 51]; 5 s menu buckets [52, 51, partial, 0, 0] with
the ~2.9 s freeze gap (a change to that guest phase should be
investigated, not silently celebrated as a fix); entry ~6.8 s with a
~2.5 s present stall when the freeze lands mid-entry; in-match
buckets/gaps recorded, not asserted (variance dominates — no budget
exists yet, P8); host-call rates ~94-131k/s in-match, ~10k/s menu;
audio tail ~41-44/s.

Any future FPS claim for telemetry (or quantum/pump) changes requires
an alternating same-session A/B with n>=5 per arm at identical timing,
plus a CDP profile of the targeted path — single runs cannot resolve
effects smaller than the demonstrated 38-57/s bucket swing.

## Cleanup verification

- `wasm_translator/scene.wasm` SHA-256 re-verified after all runs:
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`.
- Port 8054: no listener remains (probe servers killed by the probes).
  Port 8011: pid 55279 still listening, untouched. No probe processes
  remain (`pgrep -fl r42_after_fix` empty).
- Only this file was created in the repo by this measurement; no
  source, engine, asset, PLAN.md, PORTING_ROADMAP.md, or README files
  were modified. `git diff --check` exit 0. No commit/push.
- Scratch probes/outputs live outside the repo under the approved
  temp dir (`r42_after_fix*.mjs`, `r42_after_fix*.out`) for
  inspection.