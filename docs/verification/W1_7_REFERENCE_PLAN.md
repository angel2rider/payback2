# W1.7 reference-set plan — what unblocks the visual acceptance gate

Date: 2026-12-10. Status: **BLOCKED** (unchanged). This is a static/file
plan only: no reference images were created, no gate was run, no device,
browser, or server was touched, and no acceptance threshold is proposed
for weakening (`PLAN.md:52,102`; `docs/PORTING_ROADMAP.md:92,145-146,257`).

## Claim

Once approved Android captures exist in the format below, W1.7 can be
attempted — without editing `web/translated/acceptance.mjs` — by staging
them through `web/translated/refresh_and_test.sh` and running the strict
gate. This plan does not claim any capture currently satisfies the gate:
today there are no approved references (`acceptance.mjs:564` returns
`no-references`; `docs/verification/AUDIT_W1_7_GRAPHICS_FIDELITY.md:147-150,331-338`).

## Scope

- Engine build pinned by identity: `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (re-measured for this plan; unchanged).
- Target under test remains the browser scene via `acceptance.mjs`
  (guest canvas 1920x1080 space, `acceptance.mjs:128-133`).
- Reference source for this plan: future captures from the original
  Android game on a physical device (owned by a separate task). Nothing
  here validates Android-capture-to-browser parity by itself.

## Required reference set

`EXPECTED_REFS` (`acceptance.mjs:125-126`) is the mandatory label set;
`report.missingApprovedRefs` / negative gate `allApprovedRefs`
(`acceptance.mjs:323,2161`) fail unless every label has at least one
approved PNG. Multiple approved PNGs per label are allowed and the
best-scoring frame wins (`acceptance.mjs:700-707,741`); the native
staging already supplies two `play_submenu`, two `mission_list`, and
two `tank_controls` frames (`refresh_and_test.sh:46-50,91-92`).

| Label (group) | Screen / guest path at 1920x1080 | Capture moment | Native staging source today |
|---|---|---|---|
| `welcome_back` (overlay) | "Welcome Back" dialog on boot; dismiss tap centre (960,540) (`acceptance.mjs:134`) | Dialog fully shown, before dismiss | `PB_MATCH_REFERENCE_DIR/frame_000250.png` (`refresh_and_test.sh:45`) |
| `main_menu` (menu) | Main menu PLAY/CUSTOMISE/OPTIONS/EXTRAS/HELP; tap PLAY right-top (1740,104) (`acceptance.mjs:135`) | Settled menu, post-Welcome-dismiss | `PB_INPUT_REFERENCE_DIR/frame_000375.png`, or `PB_MAIN_MENU_REFERENCE` explicit file (`refresh_and_test.sh:55-56`) |
| `play_submenu` (menu) | PLAY submenu CAMPAIGN/STORY/MULTIPLAYER/...; tap Campaign (1620,124) (`acceptance.mjs:136`) | Submenu list visible (transition or clean) | `frame_000375` transition + `frame_000500` clean (`refresh_and_test.sh:46-47`) |
| `campaign_list` (menu) | Campaign list; tap Crook (1730,95) (`acceptance.mjs:137`) | List visible | `PB_MATCH_REFERENCE_DIR/frame_000500.png` (`refresh_and_test.sh:48`) |
| `mission_list` (menu) | Crook mission list; tap One Man Army (1730,106), repeat (1730,108) after 2.5 s only if still listed (`acceptance.mjs:138-145`) | List visible (globe rotating — moment matters) | `frame_000625.png`, `frame_000750.png` (`refresh_and_test.sh:49-50`) |
| `brawl_match` (other) | Match-entry flyby, "BRAWL / Kill your opponents" title (native frame 875); no tap, skippable only on a fresh later-state match (`acceptance.mjs:146-149`) | Title visible during flyby | `frame_000875.png` (`refresh_and_test.sh:51`); also supplies the title template (`acceptance.mjs:430-445`) |
| `how_to_play` (overlay) | HOW TO PLAY tutorial panel (native frames 1140-1440 keep it up until tap at (960,540)); body text must be fully typed out (`acceptance.mjs:150-157,763-779`) | Panel fully rendered, last word complete | `frame_001000.png` (title only) + control `frame_001200.raw` (complete panel) + `PB_HOW_TO_PLAY_REFERENCE` (`refresh_and_test.sh:52,57,86`) |
| `live_hud` (other) | Settled snowy Brawl HUD after overlays cleared; then D-pad drags up (194,755)->(194,655) and right (283,862)->(383,862) (`acceptance.mjs:162-172`) | HUD settled, intro title gone (`phaseGuard.blocked === false`, `acceptance.mjs:784`) | `PB_STEERING_REFERENCE_DIR/frame_001600.raw` (+`frame_001680.raw` steered) (`refresh_and_test.sh:80-83`) |

Route-only extra: `tank_controls` (TANK CONTROLS panel, tap (960,540),
`acceptance.mjs:158-161`) is **not** in `EXPECTED_REFS` but is a route
step; `refresh_and_test.sh:91-92` stages `frame_001500/001600.raw` from
`PB_CONTROLS_DRAG_DIR`. Capture it if the device shows it; absence is
tolerated only via a fresh positively-matched later state
(`acceptance.mjs:158-161`), never a generic timeout.

### 1920x1080 expectation — honest caveat

The route's coordinates assume a 1920x1080 guest canvas
(`acceptance.mjs:128-133`), and the browser backing store is 1920x1080
(`AUDIT_W1_7_GRAPHICS_FIDELITY.md:123-137`). However, `acceptance.mjs`
contains **no explicit dimension check**: references are downsampled to
256x144 in-page before scoring (`acceptance.mjs:340-358`), and PNG
references are staged byte-for-byte (`refresh_and_test.sh:34-38`; only
raw steering/control frames are resized, to 640x360,
`refresh_and_test.sh:68-77`). Therefore an Android screenshot at the
device's native resolution would be *scored* without complaint while
not meeting the 1920x1080 expectation. The plan requirement is stricter
than the code: capture at exactly 1920x1080 (e.g. display-size override)
and record the override; do not silently crop/scale a different-size
capture into compliance — if 1920x1080 is unattainable on the device,
that is a recorded blocker/limitation for the follow-up task, not a
reason to resize.

## Provenance: what the code checks vs what must be recorded

### Manifest the code actually enforces

`acceptance.mjs` reads `<refs>/reference_sources.json`
(`acceptance.mjs:287`) — the file `refresh_and_test.sh:96-120` generates
from internal TSV rows. Per staged PNG name the manifest contains
exactly: `source` (absolute path), `sourceSha256`, `stagedSha256`,
`kind`, `label`, `nativeLog` (boolean: a `native.log` exists beside the
source file). Approval (`acceptance.mjs:299-310`) requires
`stagedSha256` == SHA-256 of the staged PNG **and** either
`kind === "explicit-supplied"`, or `kind === "native-capture"` with
`nativeLog === true` and source basename matching
`frame_<digits>.(png|raw)`. Anything else is rejected as
diagnostic-only (`acceptance.mjs:311-313`). There are **no** fields for
device, Android version, APK identity, dimensions, or timestamp — the
code cannot check them.

### Per-capture provenance to record (sidecar capture log)

Each Android capture must ship with a retained capture log (the Android
analogue of `native.log`, kept with the source frames, not in scratch):

- device model + Android version/API level; display native size,
  size override applied, density (dpi / densityD), orientation;
- APK package, versionName/versionCode, and SHA-256 of the installed
  base APK actually run;
- capture timestamp (ISO-8601), capture method (e.g. `screencap`),
  source filename, and SHA-256 of the source PNG;
- game state route taken to reach the screen (taps with 1920x1080-space
  coordinates, in the order of the route table above), plus anything
  affecting pixels: profile/save state (Welcome Back implies a
  returning profile), graphics-quality/HQ-variant setting, language,
  map/mode (Crook / One Man Army / snowy Brawl).

### Staging gap for Android captures — decision needed before staging

Today `refresh_and_test.sh` wires `explicit-supplied` staging for only
two labels (`PB_MAIN_MENU_REFERENCE`, `PB_HOW_TO_PLAY_REFERENCE`,
`refresh_and_test.sh:56-57`); all other labels are staged only as
`native-capture` from hardcoded `frame_NNNNN` filenames in
`PB_MATCH/INPUT/STEERING/CONTROL_REFERENCE_DIR` /
`PB_CONTROLS_DRAG_DIR` (`refresh_and_test.sh:40-52,80-92`).
Android screenshots therefore have **no honest staging path for six of
the eight labels** without a follow-up change. Do **not** rename Android
PNGs to `frame_NNNNN.png` and drop a sibling `native.log` to force the
`native-capture` check to pass: that would misrepresent their provenance
(kind would claim a native ANGLE capture). Recommended follow-up
(separate, parent-owned change — not made here): extend
`refresh_and_test.sh` with `PB_<LABEL>_REFERENCE` explicit-supplied
staging for the remaining labels, mirroring lines 56-57. Until then,
the only code-honest route is a hand-built `reference_sources.json`
with `kind: "explicit-supplied"` run via `acceptance.mjs` directly,
which loses `refresh_and_test.sh`'s owned-server/Node-pin behaviour
(below) and is not recommended as the acceptance run.

## Acceptance thresholds currently in code (unchanged; do not weaken)

- Match: `matched = score <= groupMax && margin >= MATCH_MIN_MARGIN`,
  margin default 6 (`acceptance.mjs:96,782`); group maxima menu 90 /
  overlay 40 / other 85 (`acceptance.mjs:337`), groups at
  `acceptance.mjs:634-635` (tank_controls/brawl_match/live_hud = other).
  Title-gated labels additionally need title similarity >= 0.65
  (`acceptance.mjs:715`); menus need inner/outer bright-ratio within
  0.04 (`acceptance.mjs:724`).
- HUD eligibility: `hudAnchors.present` requires plate hits >= 12,
  plate delta >= 90, centre-text < 2.0% (`acceptance.mjs:627-628`);
  `live_hud` is ineligible without it (`acceptance.mjs:705`).
- Artifact identity: `PB_SCENE_SHA256` (if set) must equal the booted
  `wasmSha256`, and the strict Node report's artifact/runtime/manifest
  SHAs and byte counts must all agree with the served bytes
  (`acceptance.mjs:1504-1582`); config floor wasm >= 100000 B,
  ELF >= 1000000 B, symbols >= 1000, aliases >= 1, assets >= 800
  (`acceptance.mjs:113-119`), tightened by `REQUIRED_ASSETS = 841`
  (`acceptance.mjs:109`) in the Node gates.
- Verdict: `ACCEPTED` (the only exit-0 outcome, `acceptance.mjs:2323`)
  requires all negative gates (`acceptance.mjs:2153-2194`, including
  `allApprovedRefs`, `loopbackOnly` requiring `--block-offsite=true` at
  `acceptance.mjs:2178`), Node gates pass, no `PB_CHROME_FLAGS`, no
  `--diagnose`, **and** `--accept-visual=true` (`acceptance.mjs:2196-2205`).
  Omitting `--accept-visual=true` yields `NEEDS VISUAL INSPECTION` and
  exit 1 by design — that is a human-review step, not a pass
  (`acceptance.mjs:24-26`).

## Exact gate command (for the follow-up task, once captures exist)

Preferred — owned loopback server, strict Node validation, SHA pinning,
and scratch refs all handled by the wrapper; extra flags forward to
`acceptance.mjs` (`refresh_and_test.sh:226`):

```bash
PB_EXPECTED_SHA=6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f \
PB_MATCH_REFERENCE_DIR=<native-match-dir> \
PB_INPUT_REFERENCE_DIR=<native-input-dir> \
PB_STEERING_REFERENCE_DIR=<native-steering-dir> \
PB_CONTROL_REFERENCE_DIR=<native-control-dir> \
PB_CONTROLS_DRAG_DIR=<native-controls-drag-dir> \
bash web/translated/refresh_and_test.sh --accept-visual=true --block-offsite=true
```

`PB_EXPECTED_SHA` must equal the measured `scene.wasm` SHA or the
wrapper aborts before the harness (`refresh_and_test.sh:132-140`); unset
it defaults to the measured SHA, which pins nothing. With no reference
env vars set the same command produces `NO REFERENCE` / exit 1 — an
environment failure, not evidence of visual correctness
(`docs/TESTING.md:61`). Direct form (diagnostic only; defaults to the
`:8011` URL and a possibly-stale Node report, `acceptance.mjs:82-84,107-108`):
`node web/translated/acceptance.mjs --accept-visual=true --block-offsite=true`
with `PB_VISUAL_REFERENCE_DIR`, `PB_SCENE_SHA256`, and
`PB_SCENE_BOOT_REPORT` set explicitly.

## Limitations

- This plan proves nothing about pixels: no captures exist yet and the
  gate was not run (static-only task; browser/server use excluded).
- Android-device captures at a non-1920x1080 native size would pass the
  code's downsampling silently; the 1920x1080 requirement above is a
  plan-level fidelity constraint, not a code gate.
- Even a future `ACCEPTED` run is scoped: one artifact SHA, one browser
  route (Welcome -> menus -> One Man Army Brawl -> steering drags), and
  `--accept-visual` is a human attestation that captured PNGs were
  inspected against the references — it is not `COMPLETE` for P3/W1.7
  (`PORTING_ROADMAP.md:145-153` also requires effects/vehicles/
  characters/maps/UI coverage beyond this route).
- Flyby/tutorial route steps are optional only on positive later-state
  matches (`acceptance.mjs:146-161`); a capture session that skips the
  Brawl title must still supply the `brawl_match` reference, which the
  classifier needs to reject the fading title in the chase HUD
  (`acceptance.mjs:121-124`).

## Regression gate

`web/translated/acceptance.mjs` via `refresh_and_test.sh` above, exit 0
with verdict `ACCEPTED` and `allApprovedRefs: true` in
`acceptance_report.json`; any threshold change to make it pass is out
of scope and prohibited by `PLAN.md:52`.