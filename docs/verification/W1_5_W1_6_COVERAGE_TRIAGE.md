# W1.5 / W1.6 coverage triage — D9i measurement and HOT-function classification — 2026-12-10

## Claim

1. **W1.5 outstanding hypothesis resolved (PASS (SCOPED) candidate):** The D9h/D9i hypothesis
   in 'tools/cover/bucket_report.md' — that causing the engine to persist state would fire the
   bit-packed writers '0x1518a0' (2,449 insns) and '0x16282c' (1,372 insns) — is **falsified**.
   The 26,744-byte save is produced without them via
   '0x31d0d8 → 0x1575b8 → 0x210b58 → 0x1da718 → 0xef7ec' (W1.2). With this measurement every
   never-executed function ≥500 instructions carries a named, evidenced bucket.
2. **W1.6 population corrected and classified (IN PROGRESS):** Recomputation gives HOT =
   26 fn / 41,360 insns; minus the Android-cloud function '0x1db0ec' (16,494) the remainder is
   **25 fn / 24,866 insns**, not 24 (the instruction total in PLAN W1.6 was correct; the count
   was off by one). None of the 25 fired under Node boot + match entry + 'saveState()', nor in
   the 823-function Chrome baseline session. Each is classified below by gate.

## Scope and artifact identity

- Host: Apple Silicon macOS; Node.js (v26 per SAVE_WRITE_ROUNDTRIP.md baseline); no browser
  window was opened for this measurement (Node createSceneRuntime only).
- Engine 'web/engine/libpayback2.so': SHA-256 begins '400228b627c15ce2' (Payback 2 v2.106.16).
- Pinned 'wasm_translator/scene.wasm' SHA-256
  '6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f' — verified identical
  **before and after** all instrumented work ('shasum -a 256' + 'cmp' against backup).
- Instrumented scratch module (gitignored, 'tools/cover/.out/scene_cover.wasm'):
  SHA-256 '847433712557f5d0d97558b6785116fde0e9da7fffe08985dbcdcd4303d6f32c', built with
  'PB_CFG_COVER=1 PB_CFG_COVER_MIN=0'; 4,808 'cov_*' exports verified present.
  The pinned scene and manifest were backed up before the instrumented build and restored
  byte-identically afterward; 'git status' shows no change to either file.

## Evidence

### Recomputation of the HOT set (exact arithmetic closure)

From 'tools/cover/.out/cover_map.json' + 'full.pkl' (branches) + 'tools/cover/hits_baseline.json'
(823 covered functions), caller attributed by containing FDE:

    uncovered >=500            137 fn / 168,664 insns
    HOT (>=1 covered caller)    26 fn /  41,360 insns   <- matches bucket_report D9g exactly
    minus 0x1db0ec (cloud)       1 fn /  16,494 insns
    remainder (W1.6)            25 fn /  24,866 insns   <- count corrected from 24

### D9i measurement (Node, instrumented scratch module, mock GL, real runtime)

Probe: 'tools/cover/.out/d9i_probe.mjs' (boot + saveState()) and 'd9i_probe2.mjs'
(+ runtime.dispatchPointer navigation), run under
'LIMIT=240/300 python3 tools/cover/kill_after.py node <probe>', exit 0 both.

| Stage | Covered fn | Controls (same run) | HOT watchlist |
|---|---|---|---|
| After boot (presents>=5) | 273 | 0x1da718=2, 0x210b58=1, 0xe5d44=30 | all 25 = 0 |
| saveState() x1 (ret 0; writes 26,744-byte Payback.ini+Backup.sav) | 283 | 0x31d0d8 0->1, 0x1575b8 0->1, 0x210b58 1->2, 0x1da718 2->3 | all 25 = 0 |
| PLAY->Campaign->Crook->One Man Army entry (marker mem16[0x3a7000]=15>10, presents=166) | 700 | callers fire: 0x1b2284=11, 0x163d9c=12, 0x157aa8=12, 0x173c60=12, 0x1c4a84=11, 0x16a9d8=12, 0x1806a0=12, 0x1484f0=11 | all 25 = 0 |
| saveState() x2 in-match | 701 | controls increment again | all 25 = 0 |

Counter method: exported wasm 'cov_<hex>' i64 globals, max-reduced across threads
(same reduction as 'tools/cover/session.mjs'). Positive controls firing in the same
session make the HOT zeros evidence, not a dead harness. A third probe sweeping a
menu-button grid was started but cut off by the harness timeout before its dump;
no evidence is claimed from it.

This reproduces the Chrome watched-probe result already recorded in
'SAVE_WRITE_ROUNDTRIP.md' ('watch_1518a0=0', 'watch_16282c=0' through real OPTIONS/
CUSTOMISE persists with 'watch_210b58/1da718/ef7ec' incrementing).

### W1.6 classification of the 25 remainders (static gate evidence per group)

| Group | Functions (insns) | Gate evidence | Reachable by |
|---|---|---|---|
| A. Loader registration — 9 fn / 10,070 | 0x188b48 1961, 0x132b0c 1776, 0x264c9c 1628, 0x193f90 1219, 0x212668 901, 0x193360 780, 0x187920 698, 0x16bb30 566, 0x18b0f4 541 | Sole covered caller is the asset loader 0x18b968 (fired in all sessions). Call sites guarded by per-slot flags/result codes (cbz w8, cbnz w8 on [x23+0x6c..0x6e], tbz w24,#0, b.ne, cbz w0); adjacent code registers assets by numeric ID (0xbc1, 0xbc2 ...) then calls 0x210b58. 0x212668 itself calls the save helper 0x210b58 x5. | Asset kinds/modes the shipped set never requests from this loader branch. Not entered by PLAY->match, which loads through other branches. Exact missing asset/mode per row unidentified. |
| B. Crunch-format variants — 4 fn / 2,753 | 0xf7094 815, 0xf3d2c 783, 0xf4f8c 589, 0xf5ef0 566 | Dispatcher 0xe5d44 (fired 241x in Node nav, 30x at boot) selects by header format byte [x11+0x12] ranges (<=0xb mask 0xe01, ==0xd, <=6, <=0xa); 0xf3d2c carries 'crnd_free: bad ptr' / Crunch source-path strings. Dispatcher runs constantly but never selects these variants. | Texture formats absent from shipped assets (same shape as the D11a WebP result). Classified format-gated; 'provably unreachable' would need the D11a-style asset audit per variant and is not claimed. |
| C. Leaf bit-writers — 4 fn / 5,243 | 0x1518a0 2449, 0x16282c 1372, 0x141828 863, 0x1425a4 559 | Zero external bl callees (pure bit-pack leaves). Covered callers fired 11-12x in Node nav; the specific call blocks inside them were never entered. D9i falsified the save trigger (above); Chrome OPTIONS/CUSTOMISE persists also read 0. | Unidentified record/screen path (garage/customise/replay/profile-class records are candidates, unproven). Explicitly NOT the 26,744-byte save serializer. |
| D. Deeper-block helpers — 8 fn / 6,800 | 0x134d78 1452, 0x1b0fb0 1205, 0x168d68 882, 0x1c6828 806, 0x172dc0 705, 0x22b43c 619, 0x160e98 591, 0x1ad1c8 540 | Covered callers fired in Node nav (0x1c4a84, 0x157aa8, 0x16a9d8, 0x1484f0, 0x1806a0, 0x173c60 ...) yet callees stayed 0: gated by blocks deeper inside those callers than match entry. 0x1ad1c8 ('%d. %s') sits under caller 0x1afd0c whose strings are 'Unknown error.', 'Error' — an error-report formatting path. | Specific screens/states/errors beyond boot->match entry (e.g. race finish, pause flows, error dialogs, garage). Per-row trigger unidentified; none is multiplayer/ads by its own evidence (no Photon/Android callees). |

Totals: 9+4+4+8 = 25 fn; 10,070+2,753+5,243+6,800 = 24,866 insns. Arithmetic closes.

**Net W1.6 finding:** no member of the 25 is reachable by the already-driven
single-player route (boot -> PLAY -> Campaign -> Crook -> One Man Army -> save). Each remaining
trigger is a deeper block, an unrequested asset/format, or an error/screen state. Driving
them requires first identifying that specific condition per function (call-site block
analysis), not more generic session sweeping.

## Limitations

- Node mock-GL boot reaches match entry (engine marker verified) but does not prove
  visual/gameplay equivalence with Chrome; counters are guest-function entry counts only.
- The menu-grid sweep probe timed out before dumping; OPTIONS/CUSTOMISE coverage for the
  bit-writers rests on the prior Chrome watched-probe evidence in 'SAVE_WRITE_ROUNDTRIP.md',
  not on a new run here. No headless-Chrome run was used.
- Group A/B triggers are identified by gate shape, not by a demonstrated asset that
  satisfies them; 'platform-gated/provably unreachable' is claimed only where D11a/D10j
  already established it (WebP, cloud, Photon, JNI), not for these HOT rows.
- Baseline for 'covered caller' is the recorded 823-function Chrome session
  ('hits_baseline.json'); a function covered there but not in Node nav is still HOT by
  that baseline, which is the conservative classification.

## Regression gate

- 'node wasm_translator/test_scene_save_roundtrip.mjs' — 4/4 PASS on the pinned
  'scene.wasm' after this work (exit 0), including clean-boot saveState() writing both
  26,744-byte files and reload restore.
- Re-running D9i: rebuild instrumented module per 'tools/cover/README.md'
  ('PB_CFG_COVER=1 ... build_scene.py', copy out, restore pinned, verify SHA-256
  '6543e22b...3189f'), then 'LIMIT=300 python3 tools/cover/kill_after.py node
  tools/cover/.out/d9i_probe2.mjs'; expect controls to increment and all 25 HOT = 0.
- Static recomputation: 'cover_map.json' + 'full.pkl' + 'hits_baseline.json' caller-owner
  join as described above; expect HOT 26 / 41,360 and remainder 25 / 24,866.

## Suggested status labels (for parent to apply)

- W1.5: 'COMPLETE' — acceptance ('every never-executed function >=500 insns carries a named,
  evidenced bucket') is met including the formerly outstanding D9i hypothesis, now measured
  and falsified with the correct save chain proven under W1.2.
- W1.6: 'IN PROGRESS' — population corrected to 25 fn / 24,866 insns and fully classified
  by gate, but no member was driven to execution; per-function trigger identification is
  the next step. Suggest correcting '24 functions' -> '25 functions' in PLAN/roadmap text.
