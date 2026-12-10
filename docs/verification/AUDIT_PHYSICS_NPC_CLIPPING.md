# Audit: NPC drowning / clipping / falling through map

State label for this record: investigation only — no roadmap status is
changed by this document (parent session owns `PLAN.md` /
`docs/PORTING_ROADMAP.md`).

## Claim audited

"Many NPCs appear to drown/clip through the map and fall under it" in the
port. Platform of the original report is unspecified; this audit covers
the browser track dynamically and both tracks statically.

## Scope

- Host: macOS (darwin), thegt's machine. Chrome **headless only**
  (`tools/cover/launch.mjs` with `{headless:true}` override; its default
  is offscreen headed — see Limitations). No on-screen window was opened.
- Engine: `web/engine/libpayback2.so` SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`.
- Scene: pinned `wasm_translator/scene.wasm` (22,185,933 B) SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  — verified before and after (`shasum -a 256`, exit 0); unchanged.
- Route: clear `localStorage`, reload, Single Player via
  `tools/cover/nav.mjs::enterMatch` (PLAY → Campaign → Crook → One Man
  Army; in-match HUD reads "Brawl", 1st/16).
- Assets served by the pre-existing `python3 -m http.server 8011`
  (PID 55279, not started or killed by this audit).

## Evidence standard fields

- **Claim tested:** NPCs fall/clip/drown in-match on the web track within
  the first ~10 s.
- **Evidence:** three headless probe runs (below). Match entry confirmed
  by engine marker `i16 @0x3a7000 > 10` (`tools/cover/nav.mjs:17-18`)
  and by HUD in screenshots.
- **Limitations:** stills at 1 Hz, player mostly idle, tutorial overlay
  centre-screen in run 3, NPC figures are small at 1280×760 — a brief
  fall-out-of-frame could be missed. Native track not run dynamically.
- **Regression gate (proposed):** repeat run 1's probe after any fix;
  gate on `assetMisses == 0`, presents-rate, and 1 Hz canvas stills.

## Reproduction (exact commands, exit codes)

Preliminary blocker, recorded honestly: `puppeteer-core` was not
resolvable (`Error: puppeteer-core not found`, captured in
`probe.log` run 0; script exited 0 via its own catch). Fixed without
touching the repo by installing into the scratch audit dir only:

```bash
cd /private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/audit_npcs/pptr
npm install puppeteer-core --no-audit --no-fund   # exit 0, "added 25 packages in 3s"
```

Run 1 (idle in-match sampling, 250 ms, screenshots t0/t1/t2/t3):

```bash
cd /Users/thegt/Downloads/payback && PB_PUPPETEER=<scratch>/pptr/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js node <scratch>/audit_npcs/probe.mjs
# exit 0, elapsed 25,375 ms
```

Run 2 (held-W drive + canvas-only 1 Hz shots) and run 3 (full
`enterMatch` await, short W taps) used the same invocation shape with
`probe2.mjs` / `probe3.mjs`; both exit 0. Run 3 elapsed 26,451 ms —
1.45 s past its internal 24 s soft deadline (deadline was not enforced
inside `enterMatch`); reported as-is.

Scratch probes/logs/stills:
`/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/audit_npcs/`
(`probe.mjs`, `probe2.mjs`, `probe3.mjs`, `probe.log`, `probe2.log`,
`probe3.log`, `t*.png`, `p2_*.png`, `p3_*.png`).

### Observed (run 1 — the only run with sustained in-match sampling)

- Boot: `presents > 25` at t≈3.8 s (including the clear+reload).
- `i16 @0x3a7000`: −1 at boot → 9 after the first click sequence →
  37…120 rising across 42 samples at 250 ms (~10.5 s in-match).
- `presents`: 247 → 624 over the same window (≈34 fps avg, no stall).
- `i16 @0x1425d48` (`ctr`): toggles 0/1 throughout — the audio bank
  selector (see Markers), not physics.
- Errors: 0 runtime errors, 0 unresolved, all threads running/done as
  expected; guest memory 384 MB.
- Stills: splash → "WELCOME BACK" overlay → black (match load) →
  clean Brawl gameplay (HUD, minimap, 1st/16, timer 2:55, streets/
  buildings grounded, cars on roads). **No falling/clipping NPC
  visible in any still.**

### Observed (run 2 — invalid as gameplay evidence, kept for diagnosis)

Stayed in menus: holding W from `after_enter` interfered with menu
navigation clicks still in flight. Stills show Play/Campaign→Crook
globe screens with transparent crossfade layering and the menu
flyover behind. Useful side-data: `assetMisses = 0`,
`assetReadCalls = 3091` frozen, and map-6 reads (menu phase):
`6.cmap` 19,545 B and `6.zones` 764 B — exactly the on-disk file
sizes; also `6.env.pak` 666,982, `6.rem.pak` 186,235, `6.vis.pak`
1,025,210, `6.ref.pak` 235,713. `presents` decayed ~40 fps → ~10 fps
in this menu state (not comparable to in-match). This run does **not**
evidencence gameplay NPC behaviour.

### Observed (run 3 — entry confirmation)

`enterMatch` returned on try 3 at t≈25.7 s with `count = 123`,
`presents = 747`, `assetReadCalls = 3121` (+30 vs the 3,091 menu
figure), 0 asset misses, stage `presented:747`. Canvas stills show
the Brawl "HOW TO PLAY" tutorial overlay over a normally grounded
night city (buildings on ground plane, cars on roads, minimap with
opponent dots); the two stills 0.5 s apart are effectively identical
(player idle, tutorial typing). No NPC in frame; nothing falling.

**Verdict: could not reproduce NPC fall-through/drowning headlessly in
≤25 s runs.** The player was idle or near-idle in view of mostly
distant AI; longer driven play and specific water-edge maps were not
reachable inside the time-box. This is absence of evidence in a
narrow window, not proof the report is wrong.

## Screenshot hashes (SHA-256)

| Run | File | SHA-256 |
|---|---|---|
| 1 | `t0_menu.png` | `9ec5c63f0ae3bb6f63c17669c143ab55f7e14b245c9f5cc6b80797ff789bdf39` |
| 1 | `t1_match.png` | `918eaa89b6f1554ac697d9c021ac2ca9a3992f04e7fe49d9d389aaeaf09ad741` |
| 1 | `t2_match5s.png` | `3e3e66acec96d7efc4be0185a9956cd2b4b0478c918525867d9d6fb955b9e43e` |
| 1 | `t3_final.png` | `0d0836b5ec1e2e64a6dc755bd8d3e0c71f0cb7905b6b1c3f467cc973c003ae02` |
| 2 | `p2_t0.png` | `8f36ba137855070256fe64cedb0f9afebb578d5bc3579bd57a6f10698c5617e1` |
| 2 | `p2_s5.png` | `a012ae20673c146a14c0b174200b0d0abd72a20bf95746f6d97fa53ac7243372` |
| 2 | `p2_s9.png` | `0d6719242f0bf839ce7559fa09d80288ab0483ffbfbbdc5d0d7d4d1d58f44bc1` |
| 2 | `p2_s13.png` | `cc0fc72931f82048d220624ab1f9b95afbfa8c2a7e2f0b507e4de34d963e97fd` |
| 2 | `p2_s17.png` | `a754e2b0027190120dcf16ea9496377626aa5c870de1a80430d5667dad86854a` |
| 2 | `p2_s21.png` | `1d6e7631b60775e1836695849def602c4d8eec8c0c0d24f5113da642016cbe7e` |
| 2 | `p2_s25.png` | `bad4e3ddc9abf61d711f52a522fe83cdf829d33f7876410de45f3febe2f597fb` |
| 2 | `p2_final.png` | `b4df4b2b147b955b4a7902d54fe69005f8edd40a775664ff6aa0769609683933` |
| 3 | `p3_t0.png` | `698013669721b2ae1d98bd779e7c6ffbb74fa6ed256a6ae310e0817f79bf2174` |
| 3 | `p3_final.png` | `a46e188390f58c1303df94b74a955bbc45d95d0a00e72d82d9832bb734e42194` |

## Known engine markers (confirmed meanings)

- `i16 @0x3a7000` (count): a count/high-water field
  (`docs/verification/AUDIO_INPUT_COMPLETION.md:532,542`); −1 at boot,
  >10 used as the in-match gate (`tools/cover/nav.mjs:14-18`). Observed
  −1 → 9 → 37…120 (run 1), 123 (run 3). **Not an entity position.**
- `i16 @0x1425d48` (ctr): audio bank-half selector — bank group base
  `0x1425d48 + ctr*0x80` (AUDIO_INPUT_COMPLETION.md:255), fill does
  `ldrsh x13,[0x1425d48]; x13 = 1-ctr` (:388). Observed toggling 0/1
  in all runs. **Confirmed: NOT physics, do not sample it as such.**
- Neighbouring audio cells sampled in run 2 were also flat/expected:
  `[0x3a702c]=2`, `[0x3a7034]=-1`, `i16[0x3a7100]=1`,
  `i32[0x24624f4]=0` — consistent with
  `docs/verification/P5_SPAWN_WATCH.md:101,118-119`.

## Entity/NPC table search (negative result)

No pedestrian/NPC/entity position table is known in docs or code:

- `tools/cover/symbols.json` (2,532 named symbols, mostly ExitGames
  Photon + libc++) contains no gameplay entity symbols — matches for
  `ped|npc|entity|collision|physics|terrain|height|water|gravity|
  character|pawn|actor` are all Photon `Player` classes.
- `strings web/engine/libpayback2.so` exposes only asset-path formats:
  `Data/Maps/%d.cmap`, `Data/Maps/%d.zones`, `%d.{amct,env.pak,
  ref.pak,rem.pak,vis.pak}`, `Data/Additional/water.amct`, water
  shaders (`Water_Fragment.glsl` etc.), plus zone-count errors
  ("Wrong number of base zones (need 6…)", "control zones (need 8…)").
- Game code is stripped; function bounds come from `.eh_frame`
  (`docs/AGENT_PLAYBOOK.md` §7). Locating the entity array requires
  RE work (e.g. tracing the skinned-draw / spawn path), out of scope
  here. Consequently **no NaN/Inf float-lane scan and no per-NPC
  position deltas were possible**; the 1 Hz still sequence was the
  positional instrument, per the brief.

## Static audit: where physics lives

There is **no host-side collision/physics code to audit**:
`grep -ri 'collision|heightmap|gravity|terrain height|ground height|
fall-through'` over `wasm_translator/`, `web/translated/`,
`web/native_shims/`, `port/src/` returns only unrelated hits
(control-stick clamps, translator comments). All gameplay physics —
gravity, ground clamp, water/drown — executes inside the guest
binary on both tracks (native: real ARM64; web: translated). The
engine demonstrably has a drowning mechanic: a measured `DROWNED!`
death overlay is implemented as an acceptance detector at
`web/translated/acceptance.mjs:449-466,521-560`, and water render
passes exist in guest strings. So "NPC drowns" can be guest-intended
behaviour when AI ends up in water; the port question is whether
port-side divergence (below) pushes NPCs into water / through the
ground more often than the original.

Terrain/collision inputs are guest-loaded per map: 12 map packs
(`.amct .cmap .env.pak .ref.pak .rem.pak .vis.pak .zones`,
`docs/reference/FEATURE_INVENTORY.md` §3.3; map↔city mapping
unresolved there). On disk, no zero-length files under `web/assets`;
all 12 `.cmap` files parse with consistent headers (first u32
`0x5a`–`0x5d`, zero-byte fraction ~0.5%) and match
`wasm_translator/asset_manifest.json` sizes. Run 2/3 asset stats:
`assetMisses = 0`; `6.cmap`/`6.zones` served at full size (menu
phase; run 3's +30 reads at match entry were not path-dumped —
see Experiment E4).

## Root-cause candidates (ranked; none confirmed)

### C1 — dt spikes from slice scheduling → tunnelling (Medium, web-only)

Guest game thread runs in 4,096-instruction JSPI slices
(`wasm_translator/scene_threads.mjs:159` `quantum = 4096`, re-armed
on yield `:263,:357`), yielding via `MessageChannel` macrotasks
(`scene_threads.mjs:65-77`). The page loop is single-flight rAF:
next frame is scheduled only after `runtime.step()` settles
(`web/translated/run_v2.mjs:988-1021`, `STEP_BUDGET = 250000` at
`:45`); `step()` itself just waits for looper events
(`wasm_translator/scene_runtime.mjs:1905-1935`). Guest time comes
from `CLOCK_MONOTONIC = performance.now()`
(`wasm_translator/scene_libc.mjs:795-799`,
`scene_threads.mjs:192-194`). If the guest integrates physics with
uncapped wall-clock dt, any stall (macrotask yield backlog, GC,
asset fetch, slow frame at ~10 fps as seen in run 2's menu state)
produces a step large enough for an NPC to tunnel through a
`.cmap` cell or overshoot a water edge. Whether the guest clamps
dt is unknown (guest code not yet located).

Falsifying experiment E1: CPU-throttle headless Chrome
(CDP `Emulation.setCPUThrottlingRate` 4×/20×) during in-match play
with W-tap driving; if fall-through/drowning frequency scales with
throttling while unthrottled stays clean, C1 is supported. E2:
compare against native (`PB_HEADLESS=1`, no window) on the same
map/route — native guest threads/clocks
(`port/src/main.c:97` `CLOCK_MONOTONIC`, `port/src/pthread_shim.c:292-293`
condvar conversion) have no slice quantum; if native is clean at
the same route, web scheduling is implicated.

### C2 — Vector FMAXNM/FMINNM + horizontal reductions NaN semantics (Medium, web-only)

Documented translator divergence: vector `FMAXNM/FMINNM` use Wasm
min/max whose NaN propagation differs from AArch64 (scalar forms
are exact) — `wasm_translator/scene_fp.py:545-553` (scalar),
`:2251-2252` (vector note); horizontal `FMAXV/FMINV/FMAXNMV/
FMINNMV` reductions lower to plain Wasm min/max
(`scene_fp.py:1735-1745`). AArch64 `FMAXNMV` returns the numeric
operand when a lane is NaN; Wasm returns NaN. If ground-height or
water-level clamping uses a vector/horizontal min-max over lanes
that can transiently contain NaN (e.g. an uninitialised vertex or
height sample), the web result is NaN → entity y becomes NaN →
entity falls/renders under the map permanently. This matches the
reported symptom shape better than C1, but the guest call sites are
unlocated, so it is a candidate, not a finding.

Falsifying experiment E3: (a) translator unit check — feed NaN-lane
inputs through the emitted `fmaxnmv`/`fminnmv` forms and compare
against AArch64 semantics (extends `validate_scene_fp_sem`);
(b) RE: find height/clamp consumers of `.cmap` data and check
whether they use vector vs scalar forms.

### C3 — FMA double rounding (Low, web-only)

`fmadd/fmsub/fmla/fmls` are mul+add with two roundings, not fused
(`wasm_translator/scene_fp.py:39-41`). Gravity/velocity
accumulation can drift slightly vs native; alone this predicts
subtle differences, not wholesale fall-through. Falsify via E2
(native-vs-web same-route stills) once an entity table exists.

### C4 — Missing/zero collision data (Low; falsified for map 6 load path)

`assetMisses = 0` in runs 2–3; `6.cmap` (19,545 B) and `6.zones`
(764 B) served at exact file sizes; no zero-length assets anywhere
under `web/assets`; manifest agrees. Caveat: run 3 did not dump
`assetReadByPath` in-match, and `6.amct` did not appear in run 2's
(menu-phase) path list — in-match asset paths should be re-dumped
before fully closing this.

Falsifying experiment E4: rerun run 3's probe dumping
`stats.assetReadByPath` after entry; assert every `Data/Maps/6.*`
file served at full size and `assetMisses == 0`.

### C5 — Fixed-point FCVTZS scaling (Low, web-only)

Fixed-point `#fbits` forms scale by a float multiply by 2^fbits
before truncating (`wasm_translator/scene_fp.py:606-612` scalar,
`:1918-1924` vector `.s`, `:1936-1943` vector `.d`). Powers of two
multiply exactly barring overflow/subnormal edges, so divergence
needs extreme values; no evidence the guest physics path uses
large-`fbits` forms. Included for completeness of the brief's
fixed-point question.

### C6 — Endianness/alignment (Info; no candidate found)

Wasm linear memory is little-endian, matching AArch64 guest
endianness; unaligned guest loads/stores are legal Wasm with
identical semantics (alignment hints are a performance concern
only). No code or doc evidence suggests an endianness/alignment
defect on this path.

### Suggested fixes (only if a candidate is confirmed)

- C1 confirmed → cap guest dt at the shim boundary only with
  guest-evidence (measure actual guest dt first; do not invent a
  clamp), or schedule slices so physics threads are not starved
  behind presentation; keep any clamp identical on native if the
  guest itself clamps there.
- C2 confirmed → exact NaN-preferring lowering for vector/horizontal
  `FMAXNM/FMINNM` in `scene_fp.py` (scalar path at `:545-553` is
  the model), plus a NaN-lane regression test.
- Do not add host-side y-clamps or respawn hacks: physics is guest
  behaviour; per AGENTS.md, fix the upstream cause.

## Limitations

- Headless-only per brief. `tools/cover/launch.mjs` defaults to
  offscreen-headed (playbook trap #2 warns headless Chrome here is
  capped ~30 s); the brief's absolute priority overrode that —
  `{headless:true}` was passed explicitly. Runs fit because boot
  to `presents > 25` took ~2 s headless in runs 1–3.
- ≤25 s runs cannot reach later-map water edges or long-match AI
  behaviour; run 3's entry alone consumed the budget. User's
  reported maps/modes were not specified — the audited route is
  the verified Campaign→Crook→One Man Army (Brawl) path only.
- Stills are 1280×760 page/canvas captures; small distant NPCs at
  night can be missed. No entity table exists to sample directly.
- Native track was not run dynamically (brief: native only with
  `PB_HEADLESS=1`); E2 remains the key cross-track experiment.
- Probe scripts live in scratch space, not the repo; commands above
  reproduce them. `puppeteer-core` was installed only in scratch.

## Verification of this audit

- `wasm_translator/scene.wasm` SHA-256 before/after:
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (pinned value; exit 0).
- No stray probe processes: `ps aux | grep -i 'audit_npcs|headless'`
  → empty (user's own Chrome and the pre-existing :8011 server
  untouched).
- `git diff --check` exit 0; this audit adds only this file (see handoff);
  no source, `PLAN.md`, or roadmap files modified by this audit.

## Next unblocked step (for parent)

E2 (native `PB_HEADLESS=1` same-route stills) or E4 (in-match
asset-path dump) — both are short headless runs; E1 (CPU-throttle
sweep) if either implicates scheduling. Locating the entity table
(RE on spawn/skinned-draw path) unblocks direct position/NaN
sampling and C2/C3 discrimination.
