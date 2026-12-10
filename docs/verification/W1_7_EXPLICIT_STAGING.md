# W1.7 explicit-supplied staging — design and scratch test

Date: 2026-12-10. Status: staging change `PASS (SCOPED)` (scratch staging
only, below); W1.7 itself remains `BLOCKED` — no gate was run, no
browser/server/device was touched, and no reference is approved by this
document.

## Claim

`web/translated/refresh_and_test.sh` can now stage user-approved Android
captures for **all eight** `EXPECTED_REFS` labels
(`welcome_back`, `main_menu`, `play_submenu`, `campaign_list`,
`mission_list`, `brawl_match`, `how_to_play`, `live_hud` —
`web/translated/acceptance.mjs:125-126`) as honest
`kind=explicit-supplied` manifest entries, without renaming any file to
`frame_NNNNN`, without fabricating a `native.log`, and without any change
to `acceptance.mjs` thresholds or approval logic. The pre-existing
native-capture staging path is unchanged.

## Scope

- Changed: `web/translated/refresh_and_test.sh` only (plus this file).
- Engine identity unchanged: `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (re-measured after the change).
- Staging tested in scratch against the extracted pre-build portion of the
  script only (see Evidence). The acceptance gate (`acceptance.mjs` via a
  browser) was **not** run; visual comparison against port frames and user
  approval of the references are separate, still-pending steps.

## Design

Three supply routes, all recorded identically in the TSV/manifest as
`(staged-name, source, explicit-supplied, label)`:

| Route | Variable | Staged name |
|---|---|---|
| Legacy (preserved) | `PB_MAIN_MENU_REFERENCE`, `PB_HOW_TO_PLAY_REFERENCE` | `main_menu_supplied`, `how_to_play_supplied` |
| Per-label | `PB_REF_<LABEL>_FILE` for each of the eight labels (upper-case label, e.g. `PB_REF_BRAWL_MATCH_FILE`, `PB_REF_LIVE_HUD_FILE`) | `<label>_supplied` |
| Directory | `PB_EXPLICIT_REFERENCE_DIR` containing `<label>.png` files | `<label>_supplied` |

Notes and invariants:

- `tank_controls` (route-only label, not in `EXPECTED_REFS`) is also
  accepted via `PB_REF_TANK_CONTROLS_FILE` / `tank_controls.png` in the
  directory.
- Explicit staging runs **after** the native PNG staging and renames
  nothing: the source is copied (`cp -f`) to `<label>_supplied.png`
  (suffixed `_supplied2`, … only if the same staged name is already used
  by an earlier supplied file, so multiple approved PNGs per label can
  coexist, as with native staging).
- The existing manifest generator is byte-for-byte unchanged: it hashes
  the real source file (`sourceSha256`) and the staged copy
  (`stagedSha256`) with SHA-256 and records the sibling-`native.log`
  boolean honestly (`false` for Android copies — no `native.log` is
  created). `acceptance.mjs:299-310` approves an entry iff
  `stagedSha256` matches the staged PNG and `kind` is
  `explicit-supplied` (native entries additionally need `nativeLog`
  and a `frame_<digits>` basename) — so these entries are accepted by
  the existing logic unchanged; nothing was relaxed.
- Fail-loud validation (`validate_explicit_ref`, python3 stdlib only):
  a per-label/legacy variable set to a missing file, a non-PNG file
  (bad signature/IHDR), or a PNG that is not exactly 1920x1080 aborts
  the script with exit 1 and a `[refs] FATAL:` message naming the label,
  the measured size/problem, and the path. In directory mode, a present
  `<label>.png` is validated the same way; an absent `<label>.png`
  simply means that label was not supplied. One intentional behaviour
  change: the two legacy variables previously ignored a missing file
  silently (`stage_ref` returns 0); a *set* legacy variable pointing at
  a missing/invalid file now aborts loudly instead. Unset/empty legacy
  variables remain a no-op, and a valid legacy supply stages to exactly
  the same name/kind/label as before.
- After the manifest is written, a completeness report prints the
  explicit-supplied labels staged, the `EXPECTED_REFS` labels present,
  and a `[refs] WARNING: missing reference labels …` line listing every
  label with no staged reference. It does not abort: the acceptance
  gate still fails honestly (`no-references` / `allApprovedRefs`) for
  missing labels.

Example (seven labels; `how_to_play` has no candidate yet):

```bash
PB_EXPLICIT_REFERENCE_DIR=/path/to/candidates-with-<label>.png-files \
PB_EXPECTED_SHA=6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f \
bash web/translated/refresh_and_test.sh --accept-visual=true --block-offsite=true
```

## Evidence (scratch staging only; no gate run)

Method: the script prefix up to (not including) `BUILD_SCRIPT=` was
extracted verbatim to scratch and run with `PB_SCRATCH_DIR` in scratch;
this exercises the real staging/manifest code without starting the server
or a browser. Candidates were **copied** (originals in `android_refs/` /
`android_refs2/` untouched) into a scratch candidate dir named by label:

| Label | Scratch source (copy of) | sha256 |
|---|---|---|
| `welcome_back` | `android_refs/03_mainmenu_welcome_popup.png` | `570c306a…3fde` |
| `main_menu` | `android_refs/06_main_menu.png` | `7fd21c7a…8af3` |
| `play_submenu` | `android_refs/13_play_menu.png` | `614de08b…27e99` |
| `campaign_list` | `android_refs/14_campaign.png` | `de7094c0…1b3` |
| `mission_list` | `android_refs/15_crook_missions.png` | `04e064e2…83ac` |
| `brawl_match` | `android_refs2/W17_brawl_match_flyby_title.png` | `b0b942ab…96abf5` |
| `live_hud` | `android_refs2/W17_live_hud_settled_before_drags.png` | `d91560ce…aecf` |
| `how_to_play` | — none (known gap, see Blockers) — | — |

Results (all exit codes observed):

1. **Directory mode**: exit 0; manifest listed the seven
   `<label>_supplied` entries, each
   `kind=explicit-supplied`, `nativeLog=false`, with
   `sourceSha256 == stagedSha256` equal to an independent
   `shasum -a 256` of both the candidate copy and the staged copy
   (cross-checked for every entry in python and spot-checked with
   `shasum`). Report printed
   `[refs] WARNING: missing reference labels …: how_to_play` and
   `EXPECTED_REFS labels present: welcome_back, main_menu, play_submenu,
   campaign_list, mission_list, brawl_match, live_hud`.
   Re-applying the `acceptance.mjs` explicit-supplied predicate
   (staged-hash match + kind) in python approved all seven unchanged.
2. **Per-label + legacy mode**
   (`PB_MAIN_MENU_REFERENCE`, `PB_REF_BRAWL_MATCH_FILE`,
   `PB_REF_LIVE_HUD_FILE`): exit 0; exactly those three staged as
   `*_supplied` with correct labels/hashes; the other five labels
   reported missing.
3. **Fail-loud**: missing per-label file → exit 1,
   `[refs] FATAL: explicit-supplied reference for label 'brawl_match'
   was supplied but is missing: …`; 1x1 PNG → exit 1 with
   `is 1x1, expected 1920x1080`; non-PNG → exit 1 with
   `is not a PNG`; set-but-missing legacy `PB_MAIN_MENU_REFERENCE` →
   exit 1 similarly.
4. **No-supply regression**: exit 0 (staging portion), manifest `NONE`,
   all eight labels reported missing — unchanged in spirit from before
   (gate would fail `no-references`).
5. **Native-path regression**: with a scratch `PB_MATCH_REFERENCE_DIR`
   containing real `frame_000250.png` / `frame_000875.png` + `native.log`,
   entries staged under the original names (`welcome_back`,
   `brawl_match`) with `kind=native-capture`, `nativeLog=true` — the
   native path is byte-for-byte preserved.
6. `bash -n web/translated/refresh_and_test.sh` → exit 0.
   `git diff --check` → exit 0. `scene.wasm` sha256 unchanged
   (`6543e22b…3189f`).

Manifest sample (directory mode, one entry; all seven share this shape):

```json
{
  "brawl_match_supplied": {
    "kind": "explicit-supplied",
    "label": "brawl_match",
    "nativeLog": false,
    "source": "<scratch>/candidates/brawl_match.png",
    "sourceSha256": "b0b942abd88f549e7060b661c52f7c153e8de2d95655b39b0230c4158e96abf5",
    "stagedSha256": "b0b942abd88f549e7060b661c52f7c153e8de2d95655b39b0230c4158e96abf5"
  }
}
```

## Limitations / remaining blockers

- **Approval**: staging makes a reference *approvable* by the existing
  manifest logic; it does not approve it. A human must inspect each
  candidate against the port frames and accept it (`--accept-visual`)
  before any W1.7 gate run means anything.
- `how_to_play`: **no candidate exists** (see
  `docs/verification/ANDROID_MUMU_REFERENCES.md` follow-up: the panel
  never appeared on this pre-existing profile). Until one is captured
  and supplied, the gate will fail honestly with
  `no-references` for `how_to_play` while the other seven labels stage.
- The 1920x1080 requirement is enforced only for explicit-supplied
  files (the plan-level fidelity constraint in
  `W1_7_REFERENCE_PLAN.md`); `acceptance.mjs` itself still downsamples
  without a dimension check, per that plan.
- Scratch-performed staging does not prove the full
  `refresh_and_test.sh` run (build + owned server + browser gate);
  that run remains the parent/user-owned acceptance step.

## Regression gate

Re-run the staging portion (Evidence method) with
`PB_EXPLICIT_REFERENCE_DIR` pointing at label-named copies: expect
exit 0, seven `explicit-supplied` entries whose
`sourceSha256`/`stagedSha256` equal `shasum -a 256` of source and staged
copies, and a missing-labels warning naming only `how_to_play`. Plus
`bash -n`, `git diff --check`, and the `scene.wasm` sha256 above.
The full W1.7 gate remains `refresh_and_test.sh --accept-visual=true
--block-offsite=true` with the references user-approved.