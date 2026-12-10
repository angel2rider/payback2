# R4.2 FPS optimizations — implementation and measurement — 2026-12-10

## Claim

Two allocation/scan reductions on known hot paths are kept (pooled
nested-callback snapshots in `scene_threads.mjs`, direct thread-record
cache in `scene_runtime.mjs`). A third change — decoupling the audio
pump from the rAF/step loop with a 12 ms timer — was implemented,
measured, and **reverted**: it showed no gain and coincided with
degraded in-match tails and off-cadence audio tails, and it changes
guest-thread interleaving timing (the pump can fire mid-step). No
headless presents/s or frame-gap improvement is claimed for the kept
changes: at n=2 per arm with this methodology, run-to-run variance
(guest progression phase + host load) is larger than any effect.

Status: `PASS (SCOPED)` for correctness gates on the final tree. An
FPS-improvement claim would be **not proven** by this record.

## Scope and artifact identity

- Engine build: `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  verified before and after every run; never rebuilt.
- Files changed by this pass: `wasm_translator/scene_threads.mjs`,
  `wasm_translator/scene_runtime.mjs`, `web/translated/run_v2.mjs`
  (pump change reverted; a 3-line NOTE comment at `run_v2.mjs:1005-1007`
  records the revert). Pre-existing uncommitted user changes in
  `scene_runtime.mjs`/`run_v2.mjs` (F3 ring buffer, music bridge,
  context-loss handling) were preserved untouched.
- Host/browser: Apple M2-class host, Chrome headless only via
  `tools/cover/launch.mjs` `launch({headless:true})`, viewport
  1280x760. **No on-screen window was opened.** Own HTTP server per
  run on port 8055, killed by the probe; :8011 and the Android device
  were not touched. Every Chrome run self-limited (18.1–20.7 s).
- Probe (scratch, outside repo): `fps_opt_probe.mjs`, derived from
  `r42_after_fix_audit_timing.mjs` (audit timing: 2 s menu window,
  presents setter timestamps, rAF-gap recorder, longtask observer,
  250 ms sampler, `tools/cover/nav.mjs` `enterMatch()`). Summaries in
  `fps_opt_summarize.mjs`. Host load during the session was high
  (loadavg 6.7–7.0 at end), which is part of the variance budget.

## Changes and verdicts

| # | Change | Location | Verdict |
|---|---|---|---|
| 1 | Pooled flat snapshot frames for `invokeNested`: per-thread pool (cap 8) of preallocated `globals[]`/`values[]` plus 32-lane FP bank arrays; frame held out of pool for the whole nested call so reentrant nesting on the same thread gets a different frame. Legacy array snapshot retained unchanged for public `snapshotRegisters`/`restoreRegisters`. Removes per-nested-call triple-array and FP-array allocation (audit H4 ~24% of entry CPU included this allocation plus intrinsic global/FP-helper accessor cost, which remains). | `scene_threads.mjs:263-317`, used at `:493-503` | **Kept** |
| 2 | Direct thread-record lookup: `threadRecById` Map plus last-current-thread cache replacing per-call `stats.threads.find(...)` in `recordCall` and `threadTagOf`; `noteThread` populates the Map with the same record objects (mutations stay visible). Misses fall back to the old find. | `scene_runtime.mjs:424-445, 455, 544` | **Kept** |
| 3 | Timer-decoupled audio pump (`setTimeout` 12 ms loop calling `pumpAudio()`, removed from `frame()`), intended to free the mixer from rAF/step pacing (audit H5). | was `run_v2.mjs` frame loop | **REVERTED** (NOTE comment at `run_v2.mjs:1005-1007`) |
| 4 | Slice/quantum tuning (4096 CFG blocks) | — | **Not attempted**: no measurement justified it, and the task gate forbids increasing max frame gap. Entry/max gaps are dominated by deterministic guest freeze/VP8L phases, not quantum choice at n=2. |

## Measured results (headless presents/s, setter timestamps)

Methodology identical across arms (2 s menu, `enterMatch()`, 5 s
passive match). All runs exit 0, zero page/console errors,
`BOOT OK`, `firstFailure == null`, `unresolved == 0`.

| Arm | Menu presents/s (gap p95) | Entry ms (perf presents/s, max gap) | Match presents/s (gap p50/p95/max) | Host-call tail /s | Audio tail /s |
|---|---|---|---|---|---|
| Baseline n=1 | 52.5 (20.6) | 7,381 (26.6, 2,610) | 54.0 (17.3/21.7/63.8) | 118,365 | 42.1 |
| Baseline n=2 | 52.5 (20.8) | 7,206 (26.5, 2,642) | 53.2 (17.2/31.8/56.6) | 114,901 | 43.1 |
| Timer-pump n=1..6 (reverted) | 52.5, 52.5, 49.5, 52.5, 52.0, 53.0 | 8,099 / 6,857 / 7,054 / 7,248 / 7,329 / 7,793 | 34.6, 51.4, 27.2, 52.4, 47.6, 25.0 (tails degraded in 3/6; p95 up to 90.4, max 202.6) | 59,554 / 111,349 / 35,597 / 132,455 / 111,350 / 84,790 | 40.7 / 43.2 / 30.2 / 43.2 / 42.6 / 48.6 |
| Final n=1 (kept #1+#2) | 52.0 (20.6) | 7,036 (24.2, 3,056) | 47.0 (17.5/36.3/101.0) | 105,625 | 42.0 |
| Final n=2 | 52.0 (20.7) | 7,062 (26.6, 2,558) | 51.0 (17.4/32.1/77.6) | 114,002 | 44.3 |

Reading: menu is flat 52–52.5/s in every arm (rAF-paced ceiling).
Entry duration is 7.0–7.4 s in baseline/final (8.1 s worst in the
reverted arm) and always contains the deterministic ~2.6 s guest
freeze gap. In-match means: baseline 53.6/s, final 49.0/s — inside
the demonstrated historical spread (38.2–56.6/s in
`AUDIT_R4_2_FPS_AFTER_FIX.md`), so **no improvement or regression is
measurable at n=2**. The reverted timer-pump arm (n=6) showed
degraded tails in half its runs and audio tails off the expected
~43.07/s cadence in both directions (30.2 and 48.6/s); degraded
tails also occur without it (historical 38.2/s run; final run 1 has
a 101 ms max gap), so causation is not proven — but the timer pump
is the only change that alters when the guest mixer callback can
interleave with an in-flight step, the downside risk is real, and
the upside was not observed. Reverted per the smallest-risk rule.

## Correctness gates (final tree, all exit 0)

    cd web && npm test                                   # 195 unit + loader, exit 0
    node wasm_translator/test_scene_save_roundtrip.mjs   # 4/4 PASS
    node wasm_translator/test_music_bridge.mjs           # 8/8 PASS
    node wasm_translator/test_lifecycle_recovery.mjs     # 8/8 PASS
    node wasm_translator/validate_scene_boot.mjs         # 15 PASS lines, exit 0
    node wasm_translator/validate_scene_threads.mjs      # 63 PASS, no FAIL (extra gate for #1: nested FP-bank/qsort restore)
    git diff --check                                     # exit 0
    shasum -a 256 wasm_translator/scene.wasm             # 6543e22b...3189f unchanged

Exact headless command (each exit 0, Chrome 18–21 s):

    PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js node fps_opt_probe.mjs clean

## Limitations

- **Headless presents != displayed FPS** (audit H6): the bridge only
  `gl.flush()`es on swap with no vsync/backpressure. Nothing here
  measures user-perceived FPS; a real-window A/B is still needed.
- n=2 per kept arm (n=6 for the reverted arm). Passive gameplay
  only; guest marker progression differs per run and correlates
  with the degraded tails, dominating variance. Host loadavg was
  6.7–7.0 during measurement. Per `AUDIT_R4_2_FPS_AFTER_FIX.md`,
  resolving effects below the 38–57/s bucket swing needs
  alternating same-session A/B with n>=5/arm plus a CDP profile of
  the targeted path.
- The pooled-frame change removes allocation, not the intrinsic
  per-global `.value` reads/writes and 64 FP-helper calls per
  snapshot/restore; entry-window savings are therefore expected to
  be a fraction of the audit's ~24% snapshot/restore share,
  plausibly below this methodology's noise floor (consistent with
  F3's result).
- The hidden/throttled-tab benefit of a decoupled pump remains
  theoretically sound but unmeasured and, as implemented, risky;
  a step-quiescent variant (pump only between step slices) is the
  safer future form if pursued.
- CDP Profiler was not re-run; per-path CPU attribution for the
  kept changes is inferred from the audit profile, not re-profiled.

## Regression gate

Re-run the gate commands above plus the probe command (n=2). Expect:
exit 0 each; BOOT OK; zero page/console errors; menu ~52/s flat;
entry ~7 s containing the ~2.6 s freeze gap; in-match buckets/gaps
recorded not asserted (variance dominates); audio tail ~41–44/s;
host-call tail ~105–118k/s in-match. Any future FPS claim for these
paths requires the alternating same-session A/B described above.

Cleanup: port 8055 free after every run (probe-killed); no probe
processes remain; `scene.wasm` SHA-256 unchanged; no commit/push.
Scratch probes/outputs live outside the repo in the approved temp
dir (`fps_opt_probe.mjs`, `fps_opt_summarize.mjs`, `fps_*.out`).