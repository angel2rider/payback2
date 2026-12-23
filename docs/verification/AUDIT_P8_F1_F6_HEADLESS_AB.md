# P8/F1–F6 FPS measurement pass — headless A/B (n=6/arm), 2026-12-23

## Claim

1. The recorded baseline reproduces exactly on a fresh clone: `cd web && npm test`
   is **195/195 passing** (exit 0), the engine artifact is the pinned
   `400228b6…66b7fd`, and `build_scene.py` reproduces `scene.wasm`
   **byte-identical** to the pinned `60936c6e…14560656` (22,208,594 B). The page
   logged that same hash in all 12 A/B runs.
2. **The headless A/B the roadmap was missing is complete and null.** With the
   arms strictly alternating, n=6 each, on a quiet host: moving the audio-pump
   trigger out of `frame()` into the step-quiescent 12 ms timer
   (`?pumpTimer=1`) changes **nothing measurable** — in-match presents
   `56.20 ± 0.68` vs `55.83 ± 0.45`/s (paired mean delta −0.37/s, 95% CI
   [−1.40, +0.66]), gap p95 `21.23 ± 0.17` vs `21.28 ± 0.11` ms (delta +0.05 ms,
   CI [−0.22, +0.32]), and audio callbacks `43.12 ± 0.07` vs `43.08 ± 0.07`/s —
   i.e. the mixer already runs at its buffer-clock rate (43.07/s expected) in
   both arms, so the rAF trigger placement was never the pacing limit while the
   sink is running. `?pumpTimer=1` therefore **stays default OFF**, now on
   measured evidence rather than on n=2.
3. `F1` reproduces unchanged in character: match entry carries a level-load
   stall (a single dominant main-thread longtask of 261–586 ms plus an
   **841–938 ms present gap**) inside a 6.8–7.2 s entry. No host-side lever is
   tested or claimed here; `F1` stays `IN PROGRESS`.
4. Steady in-match performance sits **inside** the Wave-14 desktop budget in
   every one of the 12 runs (>=50 presents/s, gap p95 <= 33 ms, max <= 100 ms);
   worst observed max gap 42.8 ms. This confirms the budget on today's tree but
   does not lift `F6` (presents are not displayed FPS).
5. A hard methodology limit was measured on this host: a **headless page
   detaches at ~30 s of page time** (CDP `evaluate` fails at
   `performance.now()` ~30 s), so windows must be trimmed against the page
   clock, not wall time.

Nothing here is a displayed-FPS claim and nothing here is device validation.

## Scope and artifact identity

- Host: Apple M2 MacBook Air, macOS, 8 cores, **8 GB RAM**, Node v26.15.0,
  Chrome 159.0.8154.108 headless (SwiftShader), 1280x760 viewport,
  1920x1080 canvas, strict runtime.
- Engine `web/engine/libpayback2.so` SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd` (pinned).
- Generated artifact `wasm_translator/scene.wasm`, built with
  `python3 wasm_translator/build_scene.py`: SHA-256
  `60936c6ef49ecba95c5420000bb1d689998c999250a65a9a896fe36a14560656`,
  22,208,594 B — byte-identical to the pinned provenance; the page reported the
  same hash in all 12 runs (`distinct hashes = 1`). Both files are gitignored, so
  `git status` shows no artifact change.
- Setup note: a fresh clone needs `git lfs install --local` **before**
  `git lfs pull`; without the hooks LFS prints "Skipping object checkout",
  downloads 551 MB anyway and leaves 133-byte pointer files.
- Probe (in-repo, unlike every earlier FPS probe, which lived only in scratch
  and was lost): [tools/cover/p8_fps_probe.mjs](../../tools/cover/p8_fps_probe.mjs)
  + [tools/cover/p8_fps_summarize.mjs](../../tools/cover/p8_fps_summarize.mjs).
  It records one timestamp per guest EGL swap by installing an accessor for
  `provenance.presents` (`run_v2.mjs` `onPresent` does `presents++`), rAF
  timestamps, `longtask` entries, a 250 ms sampler (`stats.callCount`,
  `getAudio()`, `runtime.pumpTimer`) and `runtime.nestedStats()` when
  `?nestedStats=1`. The route is driven by `tools/cover/nav.mjs`
  `makeNav().enterMatch()` verbatim.
- Headless fallback justification (AGENTS.md, browser-work rule): the
  measurement needs per-swap programmatic timestamps and CDP sampling that the
  in-app browser cannot report, and any visible/offscreen window is forbidden on
  the owner's machine. Headless is the only compliant route; its
  presents-vs-display caveat is stated below and is not lifted.

## Exact commands

    git lfs install --local && git lfs pull
    shasum -a 256 web/engine/libpayback2.so
    python3 wasm_translator/build_scene.py
    shasum -a 256 wasm_translator/scene.wasm
    cd web && npm ci && npm test

    PB_PUPPETEER=<puppeteer-core entry> node tools/cover/p8_fps_probe.mjs base_<i> ""
    PB_PUPPETEER=<puppeteer-core entry> node tools/cover/p8_fps_probe.mjs pump_<i> "?pumpTimer=1"
    node tools/cover/p8_fps_summarize.mjs <dir> "runs_"

Each invocation binds its own ephemeral `127.0.0.1` port with
`python3 -m http.server`, kills that server and the Chrome it launched in a
`finally` block, runs `nice -n 10`, and self-limits every window against the
page budget. Between runs the sweep also force-kills any leftover probe Chrome,
probe process and `http.server`. No visible window was ever opened; no audio was
routed to the owner's speakers (headless sink).

Host guard (owner is on this laptop): `uptime` loadavg and the top CPU consumer
were sampled immediately before and after every run and logged. One run
(`pump_6`) was deferred 60 s because the preceding sample read `load1 = 8.68`;
it then ran at 5.02. The other 11 runs started between `load1` 4.62 and 5.86.
Other CPU consumers were present throughout and are recorded per run — a 245%
`java` process, `corespotlightd` 63–127%, a Google Chrome renderer 83–127%, and
one application process at 115–229% — which is exactly why the arms alternate
within the same time window rather than being measured in blocks.

## Measured results

### Baseline (verbatim)

    cd web && npm test
    # tests 195 | pass 195 | fail 0 | duration_ms 224   (exit 0)
    # test:loader -> 7 PT_LOAD segments, 3,891 R_AARCH64_RELATIVE relocations

    build_scene.py: wrote scene.wasm 22208594 bytes sha256=60936c6ef49ecba9
    summary: 4808/4806 FDE functions, 675875 insns, 15 warnings, 14305 external targets

### A/B — `""` (pump from `frame()`, default) vs `"?pumpTimer=1"` (step-quiescent 12 ms timer)

Alternating pairs, n=6 per arm, all 12 runs `ok` (positive control passed on
every run), no trimmed match window, page clock at the final read 15.5–16.4 s of
the 24.5 s budget (boot 0.79–1.33 s).

| Metric (median [min..max]) | base (default) | `?pumpTimer=1` |
|---|---|---|
| menu presents/s | 45.6 [44.6 .. 46.5] | 45.3 [42.6 .. 47.3] |
| entry duration ms | 6,832 [6,799 .. 7,187] | 6,911 [6,801 .. 7,051] |
| entry presents/s | 42.0 [39.9 .. 42.6] | 41.0 [40.7 .. 42.2] |
| **entry max present gap ms** | **861 [841 .. 926]** | **884 [854 .. 938]** |
| entry longest longtask ms | 303 [268 .. 586] | 343 [261 .. 513] |
| in-match presents/s | 56.1 [55.0 .. 57.0] | 56.0 [54.9 .. 56.2] |
| in-match gap p50 / p95 ms | 17.3 / 21.3 | 17.3 / 21.3 |
| in-match gap max ms | 22.4 [21.8 .. 25.7] | 22.1 [21.9 .. 42.8] |
| in-match host calls/s | 129,426 | 131,928 |
| **in-match audio callbacks/s** | **43.1** | **43.1** |
| audio underruns (session total) | 9.5 [0 .. 11] | 7.5 [2 .. 24] |
| rAF gap p50/p95 (all windows) | 16.7 / 16.8 | 16.7 / 16.8 |

Paired per-pair deltas (pump − base), mean and 95% CI (t, df=5):

| Metric | mean delta | 95% CI | positive pairs |
|---|---|---|---|
| entry duration | −16 ms | [−166, +134] | 3/6 |
| in-match presents/s | −0.37 | [−1.40, +0.66] | 3/6 |
| in-match gap p95 | +0.05 ms | [−0.22, +0.32] | 3/6 |
| in-match gap max | +2.37 ms | [−6.45, +11.19] | 2/6 |
| menu presents/s | −0.42 | [−2.80, +1.96] | 3/6 |
| audio callbacks/s | −0.03 | [−0.15, +0.08] | 2/6 |
| host calls/s | +3,071 | [−21,441, +27,583] | 3/6 |

Every interval straddles zero and no sign test favours either arm (3/6 is the
null expectation). The single in-match outlier (`pump_3`, max gap 42.8 ms) is one
run of six in that arm, whose own p95 (21.4 ms) is at the arm median.

### Manipulation check (the arms really differ)

`?pumpTimer=1` runs report live counters `ticks == calls` (1,131–1,139 absolute
ticks per run), `skippedStepping = 0`, `skippedHidden = 0`, `errors = 0`, and
`pumpTimerEnabled = true`; default runs report `pumpTimer = null` and
`pumpTimerEnabled = false`. So the new trigger was active in every pump run and
the step-quiescent gate never fired mid-step — the null result is "the decoupled
trigger behaves and changes nothing", not "the switch did nothing".

### Instrument positive control

Each run must see >=20 presents in the menu window, >=5 during entry and >=20 in
the match window; all 12 passed. A second, independent counter agrees with the
swap accessor: the HUD estimator (`provenance.fpsMeter`) reads within ~5 % of the
accessor-derived window rate (e.g. 56.4 vs 53.9/s in one run), and the accessor
count always equals `provenance.presents` minus its value at install, so no swap
is double-counted or dropped. A run failing this is treated as INSTRUMENT-FAILED
rather than a null result (the earlier interrupted pass lost one run that way).

### Reading

- **`F5` (audio-pump/rAF coupling).** The one thing a decoupled trigger could
  plausibly fix — the pump being late behind a render hitch — does not happen in
  a steady session: both arms feed the OpenSL queue at 43.1 callbacks/s, which is
  the 4096 B / 44.1 kHz / 16-bit / stereo buffer-clock rate (43.07/s). The
  coupling that costs frames is the guest's own OpenSL callback dependency
  (the audit's `?audio=0` collapse to 15.8/s), which is guest behaviour, not
  trigger placement. Consequence: keep the default (pump from `frame()`); the
  opt-in stays as a diagnostic.
- **`F1` (entry stall).** Present during entry in all 12 runs and absent from the
  steady match window. The stall's shape is worth recording: the longest
  main-thread longtask (261–586 ms) is roughly a third of the present gap
  (841–938 ms), so the freeze spans several heavy slices plus their yields, not
  one long task. This is consistent with `F1`'s guest-decode attribution (Wave 6:
  DCT/BVH level-load burst; Wave 12: DCT memoisation `NO-GO`) and with Wave 6's
  halved 1.2–1.4 s freeze span. Entry presents continue at ~41–42/s outside the
  gap.
- **`F2`.** 12/12 runs inside the desktop budget; worst max gap 42.8 ms, worst
  p95 21.4 ms, worst mean 54.9/s. No change to the budget or its status.
- **`F6`.** Unchanged and still a caveat, now with a measured methodology limit:
  headless presents are swap submissions on a 1920x1080 canvas with `gl.flush()`
  and no vsync/backpressure, and a headless page survives only ~30 s of page
  time here. Displayed FPS remains unmeasured on this track.

## Limitations

- **Headless presents are not displayed FPS** (`F6`). Every "/s" figure is a
  swap-submission proxy. This record does not measure a real window.
- **Host noise.** The owner's laptop had a 245% `java` process, Spotlight
  indexing and other Chrome renderers running during at least part of every run.
  Arms were alternated and the paired spreads are small (in-match 56.20 ± 0.68 vs
  55.83 ± 0.45/s), but a genuinely idle host would narrow the CI further.
- **n=6 per arm**, one session, one machine, one artifact, passive in-match
  window (no driving input after entry), 5 s window. Effects below roughly
  ±0.5 presents/s and ±0.2 ms p95 are not resolved; anything larger would have
  shown.
- The 5 s in-match window starts 0.5 s after entry returns, so it can include the
  tail of entry-level load work; the flat buckets and p95 in all 12 runs suggest
  it did not.
- `F4` (snapshot/restore CPU) was **not** measured: the probe supports
  `runtime.nestedStats()` under `?nestedStats=1` but no such run was taken. Its
  `PASS (SCOPED)` status rests on its original record.
- Step-budget `minMs`/`maxMs` are guest budget units, not wall-clock; not used
  here.
- Emulated/headless evidence is not device validation on any target.

## Verdict

- Baseline reproduced exactly; artifact identity pinned and byte-identical.
- **`?pumpTimer=1` vs default: NO measurable difference** in in-match presents,
  frame-gap p50/p95/max, entry duration, entry stall size, host-call rate or
  audio cadence at n=6 alternating pairs. Default stays OFF; the opt-in remains a
  diagnostic. This closes the roadmap's "larger A/B on/off still required" gate
  as a **clean null**, not as an improvement.
- `F5` stays `IN PROGRESS` (true OS tab-hide and real-window behaviour still
  untested; the guest-side audio dependency is unchanged). `F1`, `F2`, `F4`,
  `F6` statuses are unchanged. No FPS improvement or regression is claimed.

## Regression gate

- `cd web && npm test` -> expect 195/195, exit 0.
- `shasum -a 256 wasm_translator/scene.wasm` -> expect `60936c6e…14560656`
  after any session that rebuilds the artifact.
- Re-run the A/B as
  `node tools/cover/p8_fps_probe.mjs base_<i> ""` /
  `... pump_<i> "?pumpTimer=1"` (strictly alternating) and
  `node tools/cover/p8_fps_summarize.mjs <dir> "runs_"`.
  A run is usable only when `ok` is true and `marks.finalNow < 24000`; expect
  menu ~45/s, entry 6.8–7.2 s containing one dominant 0.25–0.6 s longtask with an
  0.84–0.94 s present gap, and in-match >=50 presents/s with gap p95 <= 33 ms on
  a quiet host. A regression gate would fire if an arm's in-match mean moved
  outside the other arm's range by more than the demonstrated paired spread
  (~±1.4 presents/s at the CI edge).
