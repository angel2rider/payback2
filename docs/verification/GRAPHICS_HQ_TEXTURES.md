# Opt-in HQ texture substitution — measured costs, default policy

Status: **PASS (SCOPED)**. Headless-Chrome A/B on one Mac only (see
Limitations); no real-GPU or Android measurement is claimed.

## Claim

Serving each base `.amct` texture's `_hq` sibling bytes under the base path
(at the asset-fetch layer only; the guest still opens base names) raises
guest texture reads from ~9.8 MB to ~22.0 MB for the match-entry route and
uploads 4096x4096 level-0 textures, at small measured in-match present-rate
cost (~-4%) but a real startup cost (first lit frame delayed >2.5 s under
software GL) and ~+53 MB JS heap. This is a deliberate, labelled deviation
from the shipped guest's asset choice: the guest binary requests only base
names on Android too (zero `_hq` bytes in `libpayback2.so`/`scene.wasm`;
`GRAPHICS_TEXTURE_VARIANTS.md`).

## Mechanism (landed)

- `wasm_translator/asset_vfs.mjs:290` `hqSiblingPath()` and `:300`
  `resolveHqSubstitutions()`: a substitution is planned only for a base
  `.amct` entry whose `<name>_hq.amct` sibling is listed in the manifest.
  Non-`.amct` paths, `_hq` paths themselves, and unmatched `.amct` paths are
  never rewritten. In the shipped manifest 35 of 841 entries participate
  (52,257,148 B of `_hq` files vs 19,549,335 B of their base files).
- `wasm_translator/asset_vfs.mjs:345` `fetchAssetsFromManifest` option
  `hqTextures` (alias `hqVariants`, default **false** for Node/library use):
  a substituted base entry is fetched from the `_hq` URL, size-checked
  against the **_hq entry's** manifest record, and registered under the base
  path. A per-source fetch cache makes the base and `_hq` entries share one
  fetched `Uint8Array`, so VFS count stays 841 and no bytes are fetched or
  stored twice. Applied substitutions are exposed as
  `vfs.hqSubstitutions` / `vfs.hqTexturesEnabled`.
- `web/translated/run_v2.mjs:70-75` policy, `:152-155` provenance fields,
  `:422` wiring into the fetch, `:429-435` provenance/log reporting.

## Default policy and rationale

- `?hqTextures=1` (alias `?hq=1`) forces ON; `?hqTextures=0` / `?hq=0`
  forces OFF. An explicit param always wins over the auto rule.
- No param: ON by default **only** when all of: `devicePixelRatio >= 1.5`,
  `navigator.hardwareConcurrency >= 8`, and the UA is non-mobile
  (`/Android|iPhone|iPad|iPod|Mobile/`). Otherwise OFF.
- Rationale: measured in-match cost is small (-4% presents/s, menu
  unchanged, WASM memory identical), while the costs are startup latency
  and memory (+32.7 MB fetched bytes, ~+53 MB JS heap, ~+102 MB estimated
  GPU texture memory) — acceptable only on capable desktops, hence the
  conservative gate and the mobile exclusion. The auto condition was
  verified live headlessly (DPR 2, 8 cores, desktop UA, no param ->
  `hqTexturesEnabled=true`, BOOT OK). If real-GPU startup delay proves
  equally large on desktop hardware, flip `HQ_AUTO` off; the param path is
  unaffected.

## Scope

- Code: `wasm_translator/asset_vfs.mjs`, `web/translated/run_v2.mjs`
  (HQ hunks only; other pre-existing dirt in that file is not this change),
  `web/tests/test_asset_vfs_hq.js` + one `web/package.json` test-list entry.
  No change to `scene_runtime.mjs`, `scene_threads.mjs`, `gles_bridge.js`,
  engine binary, assets, or manifest (count still 841; manifest SHA pin
  untouched because the manifest file itself did not change).
- Measurement: headless Chrome via `tools/cover/launch.mjs`
  `launch({headless:true})`, own loopback servers on 127.0.0.1:8068/8069
  (in-probe static server; the user's :8011 server was never touched),
  1920x1080 DPR 1, route boot -> dismiss -> menu dwell -> PLAY clicks ->
  match, gameplay screenshot at entry presents + ~160 in both arms.
  Probe + raw events + PNGs:
  `/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/hq_textures/`
  (`probe.mjs`, `off_hq0/off2_hq0/on_hq1_events.json`, `*_gameplay_matched.png`).
- Artifact: `scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (page-reported in every run, and re-hashed after).

## Measured costs (OFF vs ON)

Exact integers are load-bearing (guest `assetReadByPath`, GL upload census);
rates are single-run samples and carry the timing caveats below.

| Metric | OFF `?hqTextures=0` (2 runs) | ON `?hqTextures=1` (1 run) |
|---|---|---|
| nav -> BOOT OK | 936 ms; 872 ms | 824 ms |
| first lit frame (presents>25, mean>=6) | 8,685 ms; 8,433 ms | >11,200 ms (not lit in window; welcome still black at 12,297 ms, menu lit by 13,659 ms) |
| menu presents/s (2.5 s dwell) | 49.58; 46.23 | 51.96 |
| match entry from first PLAY click | 8,477 ms (2 click tries); 4,094 ms (1 try) | 4,140 ms (1 try) |
| in-match presents/s (3 s window) | 54.96; 55.94 | 52.81 (-4% vs OFF mean) |
| guest `.amct` bytes read | 9,771,649 (35 paths); 9,728,768 (34) | 22,015,289 (34) |
| guest total asset bytes read | 18,777,069; 17,873,318 | 30,159,839 |
| level-0 compressed uploads | 2048x2048 x13, 512x512 x9, 1024x1024 x2, 256x256 x2, 128x128 x3, 32x32 x1 | 4096x4096 x12, 1024x1024 x6, 2048x2048 x1, 512x512 x5, 256x256 x4, 32x1 |
| distinct manifest bytes fetched | 112,307,652 (all 841, incl. never-read `_hq`) | 145,015,465 (+32,707,813; shared fetch, no double-store) |
| JS heap at harvest | 225.6 MB; 235.4 MB | 283.2 MB (+~53 MB vs OFF mean) |
| WASM memory | 402,653,184 B | 402,653,184 B (identical) |
| BOOT OK / assetMisses / pageerrors | OK / 0 / 0 both | OK / 0 / 0 |

GPU memory is **estimated, not measured** (SwiftShader has no VRAM ring to
read): ETC2 at 4 bpp with a full mip chain (x4/3) costs ~11.18 MB per
4096x4096 texture vs ~2.80 MB at 2048x2048, so the twelve 2048->4096
upgrades alone are ~+100.7 MB, ~+102 MB including the 512->1024 upgrades.
The prior scratch estimate (+96 MB for the twelve) agrees in magnitude.

Sharpness (PIL `FIND_EDGES` mean, crop [0.08,0.18]-[0.92,0.85], shots at
entry presents +165/+168 OFF and +160 ON): OFF 4.419 (mean brightness 15.9)
and 14.506 (brightness 37.7); ON 16.362 (brightness 36.6). The best-matched
pair (OFF2 vs ON, near-identical brightness, both first-try entry) is
+13%, but the two OFF runs alone differ 3.3x — presents-matched screenshots
still land on different intro-camera instants, so this metric is supporting
evidence only. The upload census above is the proof of mechanism.

## Limitations

- Deviation from original fidelity: on the shipped Android build this same
  guest also loads only base textures. HQ mode will therefore look sharper
  than the original device, particularly at close range. It is opt-in /
  desktop-auto only; the faithful default (param absent, non-qualifying
  hardware, all Node/library use) is byte-identical to before.
- Headless measurement only: Chrome SwiftShader (software GL) on one Mac,
  DPR 1 for the A/B. The first-lit delay is likely overstated vs a real GPU
  (compressed uploads are driver copies there, software ETC handling here),
  but its direction (larger uploads during boot step slices) is real.
  No real-GPU FPS, Android, or mobile measurement exists; mobile is
  excluded by policy, not by measurement.
- Timing caveats: runs were sequential on one loopback server (warm OS
  cache for later runs; BOOT OK <1 s locally is not a network measurement);
  one OFF run needed a second PLAY click sequence, hence its entry time
  and guest call counts are not comparable — OFF2 is the clean comparator.
  Guest read sets vary by one `.amct` path at harvest instant (34 vs 35).
- Sharpness is inconclusive at this route (above). Menu screenshots in
  transition frames (black) were discarded; gameplay shots used here are
  lit frames with 4,330-6,958 unique colours at 160x90 (not black/garbage).
- `FE_Small_High` glyphs and all non-`.amct` assets are unaffected (no
  `_hq` siblings); DPR-2 HQ upload sizes were not separately measured
  (baseline uploads are DPR-independent; the DPR-2 run only verified the
  auto-enable policy and BOOT OK).
- The `EXPECTED_MANIFEST_SHA` query pin, if supplied by a harness, still
  refers to the unchanged manifest file — substitution happens after that
  check, at fetch time, so no pin regeneration is needed.

## Regression gate

- `cd web && npm test` -> exit 0, node tests 195/195, plus
  `test_asset_vfs_hq` (default-off fidelity, substitution mapping,
  shared-fetch/count parity, `_hq`-record size check, `hqVariants` alias,
  string-entry manifests).
- `node wasm_translator/validate_scene_boot.mjs` -> exit 0.
- `node wasm_translator/test_scene_save_roundtrip.mjs` -> exit 0 (4/4).
- `git diff --check` -> 0. `scene.wasm` SHA-256 unchanged (above).
- Re-running the probe OFF must reproduce: 841 assets, BOOT OK,
  0 misses/errors, ~9.77 MB `.amct` reads, 2048-class level-0 histogram;
  ON must reproduce: 35 substitutions (+32,707,813 manifest bytes),
  ~22.02 MB `.amct` reads, `4096x4096 x12` level-0 uploads, count still 841.

## How to test it

Append to the usual translated-page URL (hard-reload after deploy):

- Force HQ: `http://127.0.0.1:8011/web/translated/index.html?hqTextures=1`
  (alias `?hq=1`; combine with existing params as `&hqTextures=1` when needed)
- Force faithful base textures: `...?hqTextures=0`
- No param: auto-enabled only on DPR>=1.5, >=8-core, non-mobile browsers.