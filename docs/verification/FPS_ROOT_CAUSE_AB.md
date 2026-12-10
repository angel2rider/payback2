# R4.2 FPS root-cause A/B (alternating, n=5/arm) — 2026-12-10

## Claim

Slice quantum (4096 vs 16384 vs 65536 CFG blocks), post-F3 host-call
telemetry recording, and a not-due audio-pump telemetry skip were each
measured with alternating same-session headless runs, n=5 per arm.
**No arm improved entry time or in-match presents/gaps beyond the
run-to-run spread.** Final defaults therefore remain the pre-existing
behaviour (quantum 4096, telemetry ON, full pump telemetry refresh).
The only landed code change with a (small, directional) cost effect is
a semantics-identical snapshot-frame cache in §Arm 3; no FPS delta is
claimed for it. One real but menu-only effect was found: at quantum
65536 the headless menu swap-submission rate rises from ~52/s to
~58.5/s in every run, while entry is if anything slower and in-match
is unchanged — headless presents are not displayed FPS, so this is not
a user-visible FPS win (see Limitations).

Status: `PASS (SCOPED)` for correctness gates on the final tree;
FPS-improvement claim: **not proven for any arm** (ceilings proven for
telemetry; quantum/pump-light effects below the demonstrated spread).

## Scope and artifact identity

- Engine: `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  verified before and after; never rebuilt.
- Host/browser: Apple M2-class host, Chrome headless only via
  `tools/cover/launch.mjs` `launch({headless:true})`, viewport
  1280x760. **No on-screen window was opened.** Each run used its own
  ephemeral HTTP port (>=8065, probe-killed); :8011 and the Android
  device were not touched. Every run self-limited (Chrome elapsed
  17.2-22.5 s, budget 24 s).
- Probe (scratch, outside repo): `fps_ab_probe.mjs`, derived from
  the prior `fps_opt_probe.mjs` (2 s menu window, presents setter
  timestamps, rAF-gap recorder, longtask observer, 250 ms sampler,
  `tools/cover/nav.mjs` `enterMatch()`) with three changes:
  ephemeral free port, query-string argv, and stats quantum/
  callTraceMode/audioTelemetryLight echoed into each snapshot.
  Summariser: `fps_ab_summarize.mjs` (medians + min/max ranges).
- Alternation: quantum arms round-robin 4096/16384/65536; telemetry and
  audio arms strictly alternating ON/OFF and BASE/LIGHT. 35 runs total,
  all exit 0, zero page/console errors, BOOT OK, unresolved == 0,
  firstFailure == null in every run.

## Exact commands

    PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js node fps_ab_probe.mjs clean "?quantum=16384"
    # per-run query varies: ?quantum=4096 | ?quantum=16384 | ?quantum=65536 | (none) | ?telemetry=off | ?pumpLight=1
    node fps_ab_summarize.mjs fpsab_*.out

## Arm medians (n=5 each; median [min..max])

| Arm | Entry ms | Entry pres/s | Entry maxGap ms | Match/s | Match gap p95 ms | Match gap max ms | Host tail/s | Audio tail/s | Menu/s |
|---|---|---|---|---|---|---|---|---|---|
| Q4096 (default) | 6862 [6777..7123] | 28.4 [24.7..29.1] | 2490 [2478..2554] | 50.6 [31..52.6] | 32.5 [29.5..78.8] | 60.4 [53.7..113.2] | 105980 [73212..136582] | 42.4 [41.8..44] | 52 [51..53] |
| Q16384 | 7116 [6873..11345] | 28.9 [14.2..29.8] | 2522 [2442..4633] | 48.2 [33.3..55] | 33.2 [21.4..60.5] | 57.9 [33.7..100] | 112233 [83132..140137] | 43.3 [43.1..44] | 55 [54..56] |
| Q65536 | 7223 [6855..7497] | 27.4 [22..28.8] | 2547 [2388..2814] | 49.4 [39.8..51.6] | 33.3 [30..54.6] | 63.6 [60.6..99.7] | 97348 [76605..141721] | 43.3 [43.1..43.5] | 58.5 [58..58.5] |
| Telemetry ON | 6967 [6864..7378] | 21.5 [19.3..25.2] | 3062 [2654..3356] | 51.4 [48.4..54.8] | 36.8 [21.3..42.1] | 66.1 [54.7..96.3] | 123704 [106964..136569] | 30.3 [29.6..30.4] | 52.5 [52..53.5] |
| Telemetry OFF | 7012 [6841..7295] | 24.2 [20..25.7] | 2980 [2961..3206] | 47.6 [33..49.2] | 40.9 [39.1..66.2] | 71.9 [69..124.9] | 115233 [64682..134020] | 30.0 [29.3..30.4] | 52 [51.5..53] |
| Audio BASE | 6877 [6835..7475] | 21.9 [16.9..24.6] | 2948 [2846..3639] | 48.4 [27.2..56] | 39.6 [21.1..91.1] | 119.7 [40.8..134] | 104639 [57917..116634] | 29.5 [28.7..30.4] | 52.5 [51..53] |
| Audio LIGHT | 6873 [6788..7759] | 23.9 [21.8..24.9] | 2958 [2881..3038] | 50.6 [41..55] | 37.2 [21.3..46.9] | 69.2 [40.8..101.6] | 125880 [87992..151936] | 29.8 [29.5..30.4] | 52 [51.5..52.5] |

## Arm 1 — slice quantum: KEEP 4096 (no beyond-spread win)

Entry medians favour 4096 (6862 ms) over 16384 (7116 ms, incl. one
11,345 ms outlier run whose 24 s budget truncated its match window to
3 buckets) and 65536 (7223 ms); ranges overlap, so entry is
**not proven different**, but nothing supports raising the quantum.
In-match medians (50.6 / 48.2 / 49.4 per s) and gap p95 (32.5 / 33.2 /
33.3 ms) are within spread. The one non-overlapping effect is menu
swap submission: 65536 gives 58-58.5/s in all 5 runs vs 51-53/s at
4096 (16384 intermediate, 54-56/s) — fewer yield macrotasks let the
menu loop submit more swaps per rAF window headlessly. It does not
transfer to entry or match, and headless presents have no
vsync/backpressure, so no displayed-FPS claim is made from it.
Default stays 4096 (`scene_runtime.mjs:329,607`, `scene_threads.mjs` fallback). `?quantum=N` hook retained
(`run_v2.mjs:52,522`) for a future real-window A/B.

## Arm 2 — telemetry ceiling: KEEP ON (OFF shows no win; ceiling proven)

OFF skips ring-slot writes, per-thread `lastHost` mutation,
`bootCalls` copies and `uniqueNames` inserts, keeping only
`callCount`/`exportCallIndex` counters
(`scene_runtime.mjs:470-471`, were :453ff). Entry medians are
identical (6967 vs 7012 ms) and OFF's match median is nominally worse
(47.6 vs 51.4/s, ranges overlapping). At the measured ~106-137k
host calls/s, the remaining post-F3 recording work is **below this
methodology's noise floor** — the telemetry tax that mattered (per-call
allocation + O(8192) shift) was already removed by the F3 ring.
Consumers of `stats.calls` checked before considering sampled
recording: `web/translated/acceptance.mjs:1245,1305,1308,1321,1329`
(tails, GL filter, per-thread grouping, last call),
`wasm_translator/validate_scene_boot.mjs:157,165,282`, and
`web/translated/run_v2.mjs:249` (GL tail on fault). OFF would
empty all of these; sample16 would sparsify them. With zero measured
win there is no justification to degrade them, so no sampled variant
was A/B'd and semantics are unchanged. `?telemetry=off|sample16`
hooks retained diagnostic-only, default `on`.

## Arm 3 — snapshot cost: micro-cache landed; dirty-tracking rejected

Landed (`scene_threads.mjs:272-286`, inside
`acquireSnapshotFrame` at :263ff): pooled frames now cache the
instance Global objects and the four FP-bank helper functions on first
use (`bindingsRef` identity), instead of re-walking [key, global]
tuples and re-reading four export properties on every nested call.
Values read, restore order, and FP low-before-high contract are
unchanged — a pure code-cost reduction in the F3 class, gated by
`validate_scene_threads.mjs` (63 PASS, nested FP-bank/qsort
restore covered) rather than by FPS A/B, whose noise floor (~±10% on
match medians) is far above the expected sub-1% effect. No FPS delta
is claimed. A/B was not run for this variant for that reason; it was
present in all 35 runs above, so all arm comparisons are internally
consistent with it landed.

Rejected on code reading (no prototype): dirty-tracked / reduced
restore. The guest callback runs on the same instance via a promising
export; JS has no dirty bits for Wasm globals, so skipping a restore
write would first require re-reading every global/FP lane to compare
(64 FP helper reads added to save at most 64 helper writes, and only
for lanes the callback provably did not touch — which cannot be
proven from JS). The intrinsic per-nested-call cost
(~N global reads/writes + 64 FP helper calls each way) remains; the
thread-model redesign that could remove it is explicitly out of scope.

## Arm 4 — audio pump: LIGHT not landed (within spread); timer stays reverted

LIGHT (`?pumpLight=1`) skips `refreshAudioTelemetry()` on
not-due `pumpAudio` calls only (pumped calls always refresh;
`getAudio()`/`refreshAudio()` refresh on demand) —
`scene_runtime.mjs:1754-1758`, `run_v2.mjs:55,524`. Entry
medians identical (6873 vs 6877 ms); match/gap medians nominally favour
LIGHT (50.6 vs 48.4/s; gap-max median 69.2 vs 119.7 ms) but ranges
overlap almost completely, so this is **not beyond spread** and LIGHT
is not the default. The previously reverted timer-decoupled pump was
not revisited: it changes guest-thread interleaving timing, which is
the risk that justified the revert, and LIGHT keeps the pump on the
frame loop as required. Hook retained default-off.

Batch-drift note: audio tail reads ~43/s in the quantum batches but
~29-30/s in both arms of the later telemetry/audio batches. The pairs
were alternating within each batch, so this drift (host/audio-sink
state over the session) does not confound the within-batch verdicts;
it does mean cross-batch audio numbers are not comparable.

## Landed changes (final tree)

- `wasm_translator/scene_threads.mjs:263-317` — snapshot-frame
  Global/FP-helper cache (Arm 3, above).
- `wasm_translator/scene_runtime.mjs:298-306,329` — tunables
  (`opts.quantum` default 4096, `opts.callTraceMode` default
  `on`, `opts.audioTelemetryLight` default false) recorded in
  `stats` alongside existing fields.
- `wasm_translator/scene_runtime.mjs:466-471` — recordCall trace gate
  (default path byte-identical semantics; counters always advance).
- `wasm_translator/scene_runtime.mjs:1754-1758` — pumpLight gate in
  `pumpAudio status()` (default: always refresh, as before).
- `web/translated/run_v2.mjs:46-55,522-524` — `?quantum=`,
  `?telemetry=`, `?pumpLight=` URL hooks, each passed only
  when explicitly set; absent params = pre-existing behaviour.
- This file. No defaults changed; no PLAN/roadmap edits; no commit.

## Per-run results (all exit 0; BOOT OK; 0 page/console errors)

| Run | Arm | Query | Menu/s | Entry ms | Entry pres/s | Entry maxGap ms | Match/s | Match buckets | Match gap p95/max ms | Host tail/s | Audio tail/s | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| q16384_1 | Q16384 | ?quantum=16384 | 54.5 | 7122 | 28.9 | 2519.8 | 48.2 | [54,49,54,44,40] | 33.2/57.9 | 112232.5 | 43.2 | 0 |
| q4096_1 | Q4096 | ?quantum=4096 | 51 | 7123 | 28.4 | 2477.9 | 50.6 | [57,51,54,54,37] | 32.5/60.4 | 96492.4 | 42.4 | 0 |
| q65536_1 | Q65536 | ?quantum=65536 | 58.5 | 7497 | 27.9 | 2737.3 | 49.4 | [53,52,34,54,54] | 33.4/63.6 | 141720.9 | 43.2 | 0 |
| q16384_2 | Q16384 | ?quantum=16384 | 54 | 11345 | 14.2 | 4632.6 | 33.33 | [33,35,32] | 59.1/93.1 | 98398.2 | 43.4 | 0 |
| q4096_2 | Q4096 | ?quantum=4096 | 52 | 6797 | 28.8 | 2490.5 | 52.6 | [48,56,49,55,55] | 29.5/56.1 | 136582.2 | 44 | 0 |
| q65536_2 | Q65536 | ?quantum=65536 | 58.5 | 7420 | 26.1 | 2814.2 | 49 | [53,51,50,54,37] | 33.3/60.6 | 97348.2 | 43.3 | 0 |
| q16384_3 | Q16384 | ?quantum=16384 | 55 | 6942 | 29.8 | 2522.2 | 39.8 | [56,57,36,19,31] | 60.5/100 | 83131.7 | 44 | 0 |
| q4096_3 | Q4096 | ?quantum=4096 | 53 | 6910 | 24.7 | 2546.3 | 31 | [34,18,27,30,46] | 78.8/104.6 | 105980.2 | 42.4 | 0 |
| q65536_3 | Q65536 | ?quantum=65536 | 58.5 | 7223 | 28.8 | 2387.9 | 51.6 | [57,49,56,53,43] | 30.2/61.4 | 95393.9 | 43.5 | 0 |
| q16384_4 | Q16384 | ?quantum=16384 | 55 | 6873 | 29.5 | 2441.7 | 54.2 | [57,54,56,56,48] | 21.7/56.8 | 135048.9 | 43.3 | 0 |
| q4096_4 | Q4096 | ?quantum=4096 | 51.5 | 6777 | 29.1 | 2483.1 | 52 | [49,56,47,51,57] | 30.7/53.7 | 134699 | 42.2 | 0 |
| q65536_4 | Q65536 | ?quantum=65536 | 58.5 | 7125 | 27.4 | 2546.9 | 39.8 | [26,27,38,52,56] | 54.6/78.9 | 109860.2 | 43.4 | 0 |
| q16384_5 | Q16384 | ?quantum=16384 | 56 | 7116 | 22.2 | 2618.6 | 55 | [54,55,57,56,53] | 21.4/33.7 | 140137.2 | 43.1 | 0 |
| q4096_5 | Q4096 | ?quantum=4096 | 52 | 6862 | 27.3 | 2553.7 | 41.4 | [56,49,48,34,20] | 56.3/113.2 | 73211.6 | 41.8 | 0 |
| q65536_5 | Q65536 | ?quantum=65536 | 58 | 6855 | 22 | 2485.3 | 51.2 | [56,57,55,54,34] | 30/99.7 | 76605.8 | 43.1 | 0 |
| ton_1 | T-ON | (none) | 53 | 7378 | 21 | 2654.1 | 54.8 | [49,57,56,57,55] | 21.3/54.7 | 136379.3 | 30.4 | 0 |
| toff_1 | T-OFF | ?telemetry=off | 53 | 7064 | 20 | 3040.7 | 33 | [37,41,37,26,24] | 66.2/124.9 | 64682 | 29.3 | 0 |
| ton_2 | T-ON | (none) | 52 | 6967 | 21.5 | 3355.5 | 53 | [51,56,55,46,57] | 21.3/57.1 | 123703.7 | 30.4 | 0 |
| toff_2 | T-OFF | ?telemetry=off | 52 | 7012 | 24.2 | 2979.6 | 49 | [51,49,40,51,54] | 40/69 | 134020.2 | 30.4 | 0 |
| toff_3 | T-OFF | ?telemetry=off | 52 | 7295 | 22.1 | 3206.3 | 49.2 | [55,46,43,45,57] | 40.9/71.9 | 115233 | 29.8 | 0 |
| ton_3 | T-ON | (none) | 52.5 | 6885 | 25 | 2942.5 | 51.4 | [49,50,51,51,56] | 36.8/66.1 | 113039.2 | 29.8 | 0 |
| toff_4 | T-OFF | ?telemetry=off | 51.5 | 6841 | 25.3 | 2961.5 | 44.2 | [33,42,41,55,50] | 39.1/96 | 120283.9 | 30.2 | 0 |
| ton_4 | T-ON | (none) | 52.5 | 6978 | 19.3 | 3138.4 | 48.4 | [31,53,57,57,44] | 42.1/81.2 | 106964.2 | 30.3 | 0 |
| toff_5 | T-OFF | ?telemetry=off | 52 | 6854 | 25.7 | 2961.3 | 47.6 | [57,53,50,31,47] | 42.7/71.7 | 108548.3 | 30 | 0 |
| ton_5 | T-ON | (none) | 53.5 | 6864 | 25.2 | 3061.8 | 49 | [47,50,39,56,53] | 37.2/96.3 | 136569 | 29.6 | 0 |
| abase_1 | A-BASE | (none) | 52.5 | 6835 | 24.6 | 2846.3 | 32.8 | [41,56,39,13,15] | 91.1/119.7 | 57916.6 | 28.7 | 0 |
| alight_1 | A-LIGHT | ?pumpLight=1 | 51.5 | 6788 | 24.5 | 2947.1 | 49 | [53,46,40,50,56] | 37.2/69.2 | 125880.4 | 30.4 | 0 |
| abase_2 | A-BASE | (none) | 52.5 | 7475 | 20.2 | 3290.2 | 48.4 | [51,35,47,56,53] | 39.6/134 | 116634.4 | 28.8 | 0 |
| alight_2 | A-LIGHT | ?pumpLight=1 | 52 | 7759 | 22.2 | 3027.6 | 53.6 | [53,49,56,55,55] | 21.8/41 | 130583.4 | 29.5 | 0 |
| abase_3 | A-BASE | (none) | 53 | 6943 | 16.9 | 3638.7 | 50.6 | [46,40,56,55,56] | 39.2/47.1 | 116112.9 | 29.5 | 0 |
| alight_3 | A-LIGHT | ?pumpLight=1 | 52.5 | 6992 | 23.9 | 3038.4 | 50.6 | [48,53,43,52,57] | 38.3/71.8 | 151936 | 30.4 | 0 |
| alight_4 | A-LIGHT | ?pumpLight=1 | 52.5 | 6862 | 24.9 | 2958.1 | 41 | [46,57,43,32,27] | 46.9/101.6 | 87992.4 | 29.8 | 0 |
| abase_4 | A-BASE | (none) | 52 | 6877 | 22.4 | 2947.6 | 27.2 | [37,17,26,18,38] | 72.5/127.3 | 77150.2 | 29.6 | 0 |
| alight_5 | A-LIGHT | ?pumpLight=1 | 52 | 6873 | 21.8 | 2880.8 | 55 | [55,57,54,55,54] | 21.3/40.8 | 115344.1 | 29.6 | 0 |
| abase_5 | A-BASE | (none) | 51 | 6855 | 21.9 | 2868.4 | 56 | [55,57,57,57,54] | 21.1/40.8 | 104639.3 | 30.4 | 0 |

## Correctness gates (final tree)

    cd web && npm test                                  # 195 pass / 0 fail + loader, exit 0
    node wasm_translator/test_scene_save_roundtrip.mjs  # 4/4 PASS, exit 0
    node wasm_translator/test_music_bridge.mjs          # 8/8 PASS, exit 0
    node wasm_translator/test_lifecycle_recovery.mjs    # 8/8 PASS, exit 0
    node wasm_translator/validate_scene_boot.mjs        # 15 PASS, no FAIL, exit 0
    node wasm_translator/validate_scene_threads.mjs     # 63 PASS, no FAIL, exit 0
    git diff --check                                    # exit 0 (owned files and full tree)
    shasum -a 256 wasm_translator/scene.wasm            # 6543e22b...3189f unchanged

## Limitations

- Headless presents != displayed FPS (no vsync/backpressure;
  `gl.flush()`-only swap). The Q65536 menu swap-rate effect in
  particular must be re-measured in a real window (with
  `requestVideoFrameCallback`-presented frames) before any FPS
  claim. A real-window A/B of quantum remains the first follow-up.
- n=5/arm alternating controls slow host drift but cannot resolve
  effects smaller than the demonstrated spread (match medians move
  ±10% run-to-run; guest progression phase dominates). Effects below
  that floor are reported as ceilings, not as zero.
- Passive gameplay only (menu -> enterMatch -> 5 s idle in match).
  Interactive input phases were not measured.
- One Q16384 run (q16384_2) hit the 24 s probe budget during entry;
  its match window is 3 buckets. Retained in n=5 (medians robust);
  excluding it does not change any verdict.
- Two harness-server restarts interrupted this session mid-campaign;
  scratch probes/outputs persisted in the temp dir, alternation order
  and file contents were verified intact on resume, and all 35 runs
  are from the same probe/artifact identity.
- Arm 3's micro-cache was not FPS-A/B'd (expected effect far below
  noise); its gate is the thread validator suite, per the pure-cost
  landing rule. CDP profiling of the nested-callback path was not
  re-run.

## Regression gate

Re-run the gate commands above (all exit 0). For FPS: re-run the probe
pair (default vs `?quantum=65536`) n>=5 alternating and compare
medians **and spreads** on entry ms, match/s buckets, and gap p95/max;
expect no beyond-spread separation in-match, menu swap submission
~52/s (4096) vs ~58.5/s (65536) headless. Any future default change
requires beyond-spread improvement in entry or match, not menu alone.

Cleanup: every probe-server port freed after its run (probe-killed);
no probe processes remain; `scene.wasm` SHA-256 unchanged; no
commit/push. Scratch probes/outputs outside the repo in the approved
temp dir (`fps_ab_probe.mjs`, `fps_ab_summarize.mjs`,
`fpsab_*.out`, `fpsab_all_summary.txt`) with full JSON per run.
