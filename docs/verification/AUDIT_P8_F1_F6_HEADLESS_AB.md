# P8/F1–F6 FPS measurement pass — partial headless record — 2026-12-23

**Status: PARTIAL / INTERRUPTED.** This record contains a verified baseline, one
complete instrumented run, and an **unfinished** alternating A/B. It moves no
PLAN/roadmap status. The A/B that [PORTING_ROADMAP.md](../PORTING_ROADMAP.md)
still requires (`F5`, "larger A/B on/off still required") remains **open**, and
this file must not be cited as evidence for or against `?pumpTimer=1`.

## Claim

1. The recorded baseline reproduces exactly on a fresh clone: `cd web && npm test`
   is **195/195 passing** (exit 0), the engine artifact is the pinned
   `400228b6…66b7fd`, and `build_scene.py` reproduces `scene.wasm` **byte-identical**
   to the pinned `60936c6e…14560656` (22,208,594 B).
2. One complete headless run (pilot, `loadavg` 5.58) confirms the audit's shape on
   today's tree: menu presents flat, a **1,196 ms entry longtask with a 1,016.6 ms
   present gap** at PLAY-tap level-load (`F1` freeze class), and a steady in-match
   window at **56.5 presents/s, gap p95 21.1 ms, max 22.5 ms** (`F2` budget:
   >=50/s, p95<=33 ms, max<=100 ms).
3. A new hard methodology limit was measured on this host: a **headless page
   detaches at ~30 s of page time** (CDP `evaluate` fails at `performance.now()`
   ~30 s). Any run windows must be trimmed against that cap; the batch below lost
   2 of 6 runs to it plus host contention.
4. The `?pumpTimer=1` mechanism itself behaved correctly in the runs that
   completed (`ticks == calls`, `skippedStepping == 0`, `errors == 0`), i.e. the
   step-quiescent gate never fired mid-step. That is a mechanism check only —
   **not** an FPS result.

## Scope and artifact identity

- Host: Apple M2 MacBook Air, macOS, 8 cores, **8 GB RAM**, Node v26.15.0, Chrome
  159.0.8154.108 headless. The owner was running a GPU/CPU game throughout; the
  measured `loadavg` per run is recorded in each run's JSON
  (`5.2 … 11.4`, free RAM `110 … 791 MB`) — this is a **loaded-host** session and
  is not comparable to the 2026-12-10 audit session family.
- Engine `web/engine/libpayback2.so` SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`
  (matches the pinned identity).
- Generated artifact `wasm_translator/scene.wasm` rebuilt with
  `python3 wasm_translator/build_scene.py`: SHA-256
  `60936c6ef49ecba95c5420000bb1d689998c999250a65a9a896fe36a14560656`,
  22,208,594 B — byte-identical to the pinned provenance. The page itself logged
  the same hash (`[static] scene.wasm sha256=60936c6e…56`) in every run, so the
  numbers below are tied to the pinned artifact. `git status` shows no artifact
  change (both files are gitignored).
- Setup note: a fresh clone needs `git lfs install --local` **before**
  `git lfs pull`; without the hooks installed, LFS reports "Skipping object
  checkout" and every binary stays a 133-byte pointer.
- Probe (now in-repo, unlike the earlier scratch-only probes):
  [tools/cover/p8_fps_probe.mjs](../../tools/cover/p8_fps_probe.mjs) and
  [tools/cover/p8_fps_summarize.mjs](../../tools/cover/p8_fps_summarize.mjs).
  It records one timestamp per guest EGL swap by installing an accessor for
  `provenance.presents` (`run_v2.mjs` `onPresent` does `presents++`), plus rAF
  timestamps, `longtask` entries, a 250 ms sampler (`stats.callCount`,
  `getAudio()`, `runtime.pumpTimer`), and `runtime.nestedStats()` when
  `?nestedStats=1` is passed. It clears nothing and drives the real route
  (`tools/cover/nav.mjs` `makeNav().enterMatch()` verbatim).
- Headless fallback justification (AGENTS.md §"For browser work"): the
  measurement needs programmatic per-swap timestamps and CDP sampling the
  in-app browser cannot report, and a visible/offscreen window is forbidden on
  the owner's machine. Headless was the only compliant route; its
  presents-vs-display caveat (`F6`) is stated below and is not lifted by this
  record.

## Exact commands (all exit 0 unless noted)

    git lfs install --local && git lfs pull
    shasum -a 256 web/engine/libpayback2.so
    python3 wasm_translator/build_scene.py
    shasum -a 256 wasm_translator/scene.wasm
    cd web && npm ci && npm test

    PB_PUPPETEER=<puppeteer-core entry> node tools/cover/p8_fps_probe.mjs t1 "" pilot_t1.json
    PB_PUPPETEER=<puppeteer-core entry> node tools/cover/p8_fps_probe.mjs base_1 ""
    PB_PUPPETEER=<puppeteer-core entry> node tools/cover/p8_fps_probe.mjs pump_1 "?pumpTimer=1"
    node tools/cover/p8_fps_summarize.mjs runs ""

Every probe invocation binds its own ephemeral `127.0.0.1` port with
`python3 -m http.server`, kills that server and the Chrome it launched in a
`finally` block, and runs `nice -n 10`. Each Chrome run self-limited to the page
budget (node wall 24.2 s for the pilot run; see `marks`).

## Measured results

### Baseline (verbatim)

    cd web && npm test
    # tests 195 | pass 195 | fail 0 | duration_ms 224
    # test:loader -> 7 PT_LOAD segments, 3,891 R_AARCH64_RELATIVE relocations, exit 0

    build_scene.py: wrote scene.wasm 22208594 bytes sha256=60936c6ef49ecba9
    summary: 4808/4806 FDE functions, 675875 insns, 15 warnings, 14305 external targets

### Pilot run — complete windows (`loadavg` 5.58, free RAM 110 MB)

| Window | Window ms | Presents | presents/s | gap p50/p95/max (ms) | rAF gap p50/p95/max (ms) |
|---|---|---|---|---|---|
| menu | 1,505 | 74 | 49.2 (buckets 48/26) | 19.7 / 21.4 / 28.2 | 16.7 / 16.8 / 16.8 |
| entry (`enterMatch()` try 1) | 7,851 | 279 | 35.5 | 19.6 / 21.1 / **1,016.6** | — |
| in-match | 5,011 | 283 | **56.5** (buckets 57/58/57/55/56) | 17.2 / 21.1 / 22.5 | 16.7 / 16.8 / 16.8 |

Entry longtasks: **1,196 ms** at `t=4,444 ms` (the PLAY-tap level-load class from
Wave 6) and 90 ms at `t=8,653 ms`; no longtask inside the in-match window. Scene
snapshot: 8 threads, `errors=0`, `firstFailure=null`, `stepBudget` adapted to
250,000 units over 888 slices (slice min/max 0 / 0.2 ms), audio sink
`running`/`audioworklet`, `callbacksFired=529`, `enqueues=530`,
`bufferDurationMs=23.22`, `underruns=11`, `pumpTimerEnabled=false`.

Instrument positive control: a second, independent counter
(`provenance.fpsMeter`, the HUD estimator) agreed with the swap accessor —
e.g. run `base_3` measured 56.4 presents/s in-window vs HUD 53.9/s,
gap p95 21.0 vs 21.0 ms. The accessor count also equals
`provenance.presents` minus its value at install in every run
(`stamps = presents - 1`), so no swap is double-counted or missed.

### A/B attempt — INCOMPLETE, not evidence

Planned: 6 strictly alternating pairs, `""` vs `"?pumpTimer=1"`. Achieved 3
pairs before the run was stopped by owner instruction, and the host was
degrading throughout (the owner's game plus swap pressure):

| Run | loadavg | free RAM | menu/s | entry ms | entry max gap (ms) | entry longest longtask (ms) | match/s | match p95/max (ms) | outcome |
|---|---|---|---|---|---|---|---|---|---|
| base_1 | 5.23 | 154 MB | 10.6 | 15,450 | 1,811.8 | 1,713 | 56.4 | 21.2 / 22.0 | control fail (menu <20 presents) |
| pump_1 | 6.90 | 715 MB | 14.0 | 14,648 | 1,554.7 | 1,459 | 42.9 | 52.3 / 76.4 | ok |
| base_2 | 7.83 | 200 MB | 15.9 | 14,834 | 1,564.5 | 1,494 | 50.6 | 27.6 / 44.0 | ok |
| pump_2 | 8.56 | 195 MB | 10.6 | 16,701 | 2,527.0 | 2,028 | — | — | budget truncated match window |
| base_3 | 11.41 | 192 MB | 42.5 | 14,488 | 1,738.2 | 1,322 | 56.4 | 21.0 / 21.7 | ok |
| pump_3 | 10.02 | 791 MB | — | — | — | — | — | — | headless page detached at ~30 s |

`?pumpTimer=1` mechanism telemetry in the two pump runs that reported:
`ticks=1,524 calls=1,524 skippedStepping=0 skippedHidden=0 errors=0` (pump_1) and
`1,281/1,281/0/0/0` (pump_2).

Why this is not an A/B result:

- The arms are not time-matched. Menu presents swing 10.6–42.5/s and entry
  14.5–16.7 s **within the same arm** as `loadavg` climbs 5.2 → 11.4, i.e. the
  run-to-run spread dwarfs anything a pump-trigger change could move.
- One pump sample (`pump_1`, the only complete one) shows 42.9/s with gap p95
  52.3 ms vs its base partner's 56.4/s / 21.2 ms — with n=1 in a session whose
  own replicate (`base_2`) reads 50.6/s / p95 27.6 ms, that is within the
  arm-internal spread and must not be read as a regression either.
- Two of six runs lost their window to the ~30 s headless cap, and one failed
  the positive control. A usable pass needs a quiet host.

### F1 entry-stall observation (consistent with the recorded finding)

Both session families reproduce the same shape: entry emits **one dominant
1.2–2.0 s longtask** (1,196 / 1,713 / 1,494 / 2,028 / 1,322 / 1,459 ms) with the
matching 1.0–2.5 s present gap, and nothing comparable inside the steady match
window (no longtask at all in the pilot's match window). Total entry time on this
loaded host is 7.9 s (pilot, quiet) to 14.5–16.7 s (loaded batch) versus the
7.0–7.4 s recorded in `FPS_OPTIMIZATION_IMPLEMENTATION.md`; the stall itself is
unchanged in character. No host-side lever was tested here, and Wave-12's
`F1` probe already falsified DCT-memoisation (`NO-GO`).

## Limitations

- **Headless presents are not displayed FPS** (`F6`). The bridge still only
  `gl.flush()`es on swap with no vsync/backpressure, and the canvas is
  1920x1080 in a 1280x760 viewport. Every "/s" number here is a swap-submission
  proxy. This record does not measure the real window and does not lift `F6`.
- **Loaded host.** The owner was gaming on the same 8 GB machine; `loadavg`
  5.2–11.4 and free RAM down to 110 MB. Absolute numbers are not comparable to
  the 2026-12-10 audit family (menu ~52/s, entry ~7 s). Only within-session,
  adjacent-run comparisons are meaningful, and this pass did not complete them.
- **n.** Pilot is n=1. The A/B has n=3 attempted pairs, 2 of them incomplete: not
  a distribution.
- `F4` (snapshot/restore CPU) was **not** measured in this pass: the probe can
  read `runtime.nestedStats()` under `?nestedStats=1`, but no such run was taken
  before the stop. `F4`'s `PASS (SCOPED)` status is unchanged and rests on its
  original record.
- `F5`'s audio-cadence question needs in-window `callbacksFired` deltas; the
  probe's 250 ms sampler supports it, but the completed runs predate the sampler
  being enabled in the first batch, so no audio rate is claimed per window here.
- Step-budget slice stats (`minMs`/`maxMs`) are guest-budget units, not
  wall-clock; do not read them as frame timings.

## Verdict

- Baseline: **reproduced exactly** (195/195; engine and `scene.wasm` hashes
  pinned and byte-identical).
- Mechanism: the headless probe's instrumentation is self-consistent
  (swap accessor == `presents` delta, HUD estimator agrees) and the
  `?pumpTimer=1` step-quiescent gate never fired mid-step in the runs that
  completed.
- `F1`/`F2`/`F5`/**`F6` statuses: **unchanged**. No FPS improvement, regression,
  or A/B verdict is claimed. The headless A/B required by the roadmap remains
  **open** and must be re-run on a quiet host with the same probe at n>=6 per
  arm, strictly alternating.

## Regression gate

- Re-run `cd web && npm test` (expect 195/195, exit 0) and
  `shasum -a 256 wasm_translator/scene.wasm` (expect `60936c6e…14560656`)
  after any session that rebuilds the artifact.
- Re-run the probe as an alternating A/B:
  `node tools/cover/p8_fps_probe.mjs base_<i> ""` /
  `... pump_<i> "?pumpTimer=1"`, then
  `node tools/cover/p8_fps_summarize.mjs <dir> ""`. A run is only usable when
  `ok` is true (positive control: >=20 presents in the menu window, >=5 during
  entry, >=20 in the match window) and `marks.finalNow < 24000`.
  Expect menu ~50/s, entry one dominant 1.2–2 s longtask, in-match >=50/s with
  gap p95 <=33 ms when the host is otherwise idle.
