# Graphics texture variants — why the world is soft, and why nothing was landed

Status: **BLOCKED** (no fix landed; W1.7 status unchanged). This record does
not close, weaken, or pass the visual acceptance gate.

## Claim

The browser world looks soft because the shipped guest build itself loads
the base-resolution textures (2048x2048 level-0 for the large map/object
groups), not the `_hq` siblings (4096x4096) that ship in the same asset
tree. Measured headlessly:

- The guest never requests an `_hq` file. The byte sequence `_hq` occurs
  **zero times** in `web/engine/libpayback2.so` (38,570,288 bytes) and zero
  times in `wasm_translator/scene.wasm` (22,185,933 bytes). Every texture
  path in the guest string table is the base name (e.g.
  `Data/Maps/MapTextures/Opaque_Diff_0.amct` x1, `..._hq.amct` x0).
- No GL-string-driven downgrade exists: returning an Adreno-class
  `GL_RENDERER`/`GL_VENDOR` through the bridge changed **nothing** — the
  asset-read set, upload sizes, and filter calls were byte-identical to
  baseline.
- The one variant the guest does select by name — glyph atlases
  (`FE_Small_High` vs `FE_Small_Low`, both strings present in the `.so`) —
  already resolves to **High** under the bridge's current synthetic
  strings, at both DPR 1 and DPR 2.
- Filtering is guest-faithful: the bridge forwards `texParameteri` and
  `generateMipmap` unchanged; the guest sets `LINEAR` magnification,
  `LINEAR_MIPMAP_LINEAR`/`LINEAR` minification, and uploads full mip
  chains from the AMCT files. There is no bridge mistranslation to fix.

Consequently there is no `web/gles_bridge.js` fix that meets the landing
rule (evidence of mistranslation or string-driven downgrade). Serving the
`_hq` bytes under base names *works* mechanically (below) but is a
host-side deviation from the shipped guest's behaviour — on the original
device this same `.so` also requests only base names — so it is documented
as a patch spec for its owner, not landed here.

## Scope

- Bridge under test: `web/gles_bridge.js` (read; **not modified** — final
  `git status` clean for it, `wasm_translator/asset_vfs.mjs`, and
  `web/tests/test_gles_bridge.js`).
- Headless Chrome only via `tools/cover/launch.mjs` `launch({headless:true})`
  (`PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js`),
  own loopback server on 127.0.0.1:8067 (pidfile-killed; :8011 never
  touched), each run <=25 s of browser time, route boot -> dismiss -> menu
  -> PLAY/Campaign/Crook/One Man Army -> match (same normalized clicks as
  the FBO audit), DPR via CDP `Emulation.setDeviceMetricsOverride` before
  navigation.
- Instrumentation: scratch probe (not committed)
  `/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/texture_variants/probe.mjs`
  wrapping WebGL prototypes (`compressedTexImage2D`, `texImage2D`,
  `texParameteri`/`texParameterf`, `generateMipmap`, `getParameter`,
  draws) plus the runtime's own `stats.assetReadByPath` counter
  (`wasm_translator/scene_runtime.mjs:1037-1045`, fed by
  `AssetVFS.open`/`AAsset_read`).
- Artifact identity: `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  before, during (page-reported `wasmSha256` every run) and after.
  `wasm_translator/scene_runtime.mjs` / `web/translated/run_v2.mjs` were
  already dirty from the concurrent FPS subagent throughout; captures use
  the tree as-is and this task did not touch those files.

## Evidence

### 1. Baseline asset reads and uploads (DPR 1 and DPR 2)

Runs `base_dpr1` (presents 585) and `base_dpr2` (presents 548), both
`BOOT OK`, 0 pageerrors, `assetMisses 0`, `firstFailure null`, canvas
1920x1080 / 3760x2116. Both are byte-identical in everything texture-
related:

| Quantity | DPR1 | DPR2 |
|---|---|---|
| `.amct` paths read (assetReadByPath) | 35 | 35 |
| `.amct` bytes read | 9,771,649 | 9,771,649 |
| `_hq` / `_Low` files read | 0 | 0 |
| Variant file read | `FE_Small_High.amct` (478,530 B) only | same |
| `compressedTexImage2D` level-0 histogram | 2048x2048 x13, 512x512 x9, 1024x1024 x2, 256x256 x2, 128x128 x3, 32x32 x1 | identical |
| Mip levels uploaded | full chains (2048 -> 1x1 = 12 levels) | identical |

So variant selection is not driven by surface size between 1080p and
2116p backing, and the textures the world actually samples at match entry
are the base files: e.g. `Opaque_Diff_0.amct` 827,775 B (2048x2048),
`TexGroupAlpha_0.amct` 662,634 B (2048x2048), character diffuse/specmask
~36-47 KB (512x512 class). Their `_hq` siblings (2.27 MB / 2.62 MB /
~80-91 KB, 4096x4096 / 1024x1024 class in the AMCT headers) are registered
in the VFS (all 841 manifest entries are prefetched) but never opened.

Guest string evidence (`libpayback2.so` raw bytes):

- `FE_Large_Low` @432132, `FE_Large_High` @434153, `FE_Small_High`
  @435188, `FE_Small_Low` @437217 (file offsets); both glyph variants are
  named in the binary, and the guest picks High at runtime.
- Base texture paths each appear once (`Opaque_Diff_0.amct`,
  `TexGroupObjOpaqueDiffuse_0.amct`, `ObjCharacterMaleDiffuse.amct`, ...);
  `_hq` appears 0 times in the `.so` and 0 times in `scene.wasm`.
- No `_hq` reference exists in any asset text data either
  (`grep -rl _hq web/assets --include='*.dat'` -> none), and the `.so` JNI
  exports are only cloud-save/screenshot/activity callbacks — no Java
  quality callback was found in the shipped native code (see Limitations
  for the uninspected-APK caveat).

### 2. GL strings the guest sees

Bridge capability strings are built once in `getCapabilityStrings()`
(`web/gles_bridge.js:767-801`): `VENDOR`/`RENDERER` are forwarded from the
host context (`nativeString`, :790-796), `VERSION` is the synthetic
`"OpenGL ES 2.0 (Payback GLES bridge; WebGL 2.0)"` (:797),
`SHADING_LANGUAGE_VERSION` synthetic (:798), `EXTENSIONS` a synthetic
sorted list (:799; aniso is core=false there, so
`GL_EXT_texture_filter_anisotropic` is advertised only if the host
extension resolves). Host values observed in Chrome headless:
`VENDOR "WebKit"`, `RENDERER "WebKit WebGL"`.

Under exactly those strings the guest already selects `FE_Small_High`
(478,530 B, 2048x1024-class atlas) over `FE_Small_Low` (173,091 B,
1024x512) — i.e. the glyph branch is **not** downgraded by the synthetic
profile. (`FE_Large_*` was not read at all in this route at either DPR;
only the Small atlas is exercised before/during match entry.)

### 3. Filtering audit (task 4) — forwarding is faithful

Guest `texParameteri` census (identical at DPR1/DPR2; 51 textures):

| pname | param | calls |
|---|---|---|
| `MAG_FILTER` (10240) | `LINEAR` (9729) | 51 |
| `MIN_FILTER` (10241) | `LINEAR_MIPMAP_LINEAR` (9987) | 31 |
| `MIN_FILTER` (10241) | `LINEAR` (9729) | 20 |
| `WRAP_S/T` via `texParameterf` | (guest values) | 49 + 49 |

- No `NEAREST` anywhere; the 20 mip-less `LINEAR` textures pair with
  single-level uploads. `generateMipmap`: exactly **1** call in the whole
  route (all AMCT textures carry their own mip chains; 280
  `compressedTexImage2D` calls upload levels 0..11 for 2048-class maps).
- No anisotropy parameter is ever set by the guest.
- Bridge forwarding is verbatim: `glTexParameteri` ->
  `gl.texParameteri` (`web/gles_bridge.js:1096-1099`),
  `glGenerateMipmap` forwarded (~:672), and `glCompressedTexImage2D`
  forwards target/level/dimensions/imageSize unchanged (:643-668;
  ETC1 -> ETC2 GPU path when supported, CPU decode otherwise). The soft
  look at close range is therefore the original's base-texture +
  `LINEAR` magnification, reproduced faithfully — overriding guest
  filtering would change the original look and was not done.

### 4. Prototype A — Adreno-class GL strings (scratch only, reverted by construction)

Probe wraps host `getParameter`: `RENDERER -> "Adreno (TM) 640"`,
`VENDOR -> "Qualcomm"` (the bridge forwards these two verbatim, so this
is exactly what a bridge-side string change would deliver for those
enums; the synthetic `VERSION`/`EXTENSIONS` are bridge constants and were
unaffected). Run `proto_adreno_dpr1`: `BOOT OK`, presents 605, 0 errors,
and **byte-identical** results vs baseline — same 138 `assetReadByPath`
entries, same 9,771,649 `.amct` bytes, same level-0 histogram, same
filter census, same single `generateMipmap`. No requested file changed,
nothing broke, and nothing improved: there is no string-driven downgrade
for this guest build. (Its sharpness numbers differ from baseline purely
from intro-camera timing — see §6 noise floor.)

### 5. Prototype B — serve `_hq` bytes under base names (scratch only)

Implementation (scratch probe only, no repo edits): puppeteer request
interception rewrites the served `asset_manifest.json` sizes for the 35
entries that have an `_hq` sibling and fulfils those `.amct` fetches with
the `_hq` file bytes from disk. The guest is unaware; AMCT headers are
self-describing, so its loader simply uploads the larger chains.

Run `proto_hq_dpr1`: `BOOT OK`, presents 554, 0 pageerrors, 0 asset
misses, `firstFailure null`, match entered. (`EXPECTED_MANIFEST_SHA` in
`run_v2.mjs:65,363` is only enforced when passed as a query param, so the
rewritten manifest booted; a real landing must regenerate that pin.)

Measured effect (exact, from upload census):

| Quantity | Base | `_hq`-served |
|---|---|---|
| `.amct` bytes read by guest | 9,771,649 | 22,015,289 (x2.25) |
| Level-0 uploads | 2048x2048 x13, 512x512 x9, 1024x1024 x2 | 4096x4096 x12, 1024x1024 x6, 2048x2048 x1, 512x512 x5 |
| Per-file read (examples) | `Opaque_Diff_0` 827,775 | 2,274,695 (x2.75); `TexGroupAlpha_0` 662,634 -> 2,620,275 (x3.95); `ObjCharacterMaleDiffuse` 46,862 -> 91,181 (x1.95) |

All 23 base paths read in both runs that have `_hq` siblings grew
1.5x-3.95x; paths without siblings (`Opaque_Diff_4/5`, glyphs) unchanged.
Gameplay frame is sane (8,502 unique colours at 192x108, mean RGB
39.2/36.2/32.1 — not black/garbage). Filter calls are the guest's own
(unchanged kinds). The hq run's menu screenshot is pure black (1 unique
colour; shot landed in a transition because interception slowed asset
fetch) — menu *function* is nonetheless proven by the click route
reaching match entry, but no valid hq menu still was captured.

### 6. Sharpness metric and its noise floor

PIL `FIND_EDGES` mean over crop [0.08,0.18]-[0.92,0.85] (same method as
`GRAPHICS_FBO_UPSCALE.md`), `canvas.toDataURL()` frames:

| Shot | Base DPR1 | Adreno-string proto (identical uploads) | `_hq`-served DPR1 |
|---|---|---|---|
| gameplay_early | 9.786 | 13.860 | 15.551 |
| gameplay | 9.482 | 13.606 | 21.964 |
| menu | 22.771 | 17.050 | 0.0 (black frame, invalid) |

The Adreno run proves the noise floor: with byte-identical texture
uploads its edge mean moved +42%/+44% from baseline by intro-camera
timing alone (presents 585 vs 605 at shot time). The `_hq` gameplay
delta (+132%) exceeds that floor and the upload census proves the
mechanism, but the early-shot delta (+59%) is within ~1.5x of noise, so
sharpness is supporting evidence only — the load-bearing before/after
evidence is served bytes and uploaded dimensions (exact integers).

### 7. Gates (final state)

- `cd web && npm test` -> exit 0, tests 195 / pass 195 / fail 0.
- `git diff --check` -> 0.
- `scene.wasm` SHA-256 unchanged (`6543e22b...3189f`).
- `git status` clean for `web/gles_bridge.js`,
  `wasm_translator/asset_vfs.mjs`, `web/tests/test_gles_bridge.js`.
  Only this document was added by this task. (The many other dirty/untracked
  files in the tree pre-date this task / belong to the concurrent FPS work.)

## Limitations

- Headless CDP emulation on one Mac/Chrome only; no Android reference
  frame exists (MuMu was closed and not touched), so "matches original"
  is argued from the shipped guest binary's own strings and requests,
  not from pixel diffs.
- The conclusion covers the shipped `libpayback2.so`, `scene.wasm`, the
  in-repo JSC/JNI shims, and the asset tree. The original APK's Java
  layer is not in this repo and was not inspected; if that layer renamed
  or substituted assets on device, that mechanism is outside the shipped
  native guest and outside this port's current host shims. No in-repo
  evidence of such a layer exists (JNI exports are cloud/save/screenshot).
- `FE_Large_*` glyph selection was not exercised by this route; only
  `FE_Small_High` vs `_Low` behaviour was measured.
- Sharpness metric is scene-content sensitive (noise floor above);
  hq menu still is invalid (black transition frame).
- HQ-served run is a single DPR1 run; DPR2 HQ behaviour was not measured
  (upload sizes are DPR-independent in baseline, so no DPR interaction is
  expected, but this is inference, not measurement).
- The glyph High/Low predicate itself was not isolated (only its outcome
  under DPR1/DPR2/Adreno strings); it does not affect the verdict since
  High is already selected.

## Verdict and exact blocker / patch spec

**Nothing landed.** Landing rule (i) — variant/filter mistranslation or
string-driven downgrade — is disproven: the bridge forwards filtering
verbatim (`web/gles_bridge.js:1096-1099`, ~:672, :643-668), the guest's
own strings request only base textures (zero `_hq` bytes in guest or
wasm), glyphs already take the High branch under current synthetic GL
strings (`web/gles_bridge.js:795-799` inputs), and Adreno-class strings
change no observable. The softness is the original build's base-texture
choice reproduced faithfully by this port.

If a product decision is ever taken to *deviate* from the shipped guest
and serve `_hq` textures, the fix does not belong in `gles_bridge.js` at
all. Patch spec for the asset-layer owner (do not implement without that
decision):

1. `wasm_translator/asset_vfs.mjs` `fetchAssetsFromManifest` (:285-307):
   behind an explicit opt-in (e.g. `hqVariants: true`), when fetching an
   entry `X.amct` whose sibling `X_hq.amct` exists in the manifest, fetch
   the `_hq` bytes and register them under the base path; the declared
   size check must use the `_hq` size. Keep entry count at 841.
2. Regenerate/pin the new manifest SHA (`run_v2.mjs:65,363`
   `EXPECTED_MANIFEST_SHA` path) and `EXPECTED_ASSET_COUNT` stays 841.
3. Measure before enabling by default: guest read set ~9.8 MB -> ~22 MB
   for the match-entry route measured here; GPU cost is dominated by
   twelve 4096x4096 ETC2 chains (~10.7 MB each with mips vs ~2.7 MB at
   2048, i.e. roughly +96 MB GPU memory for those alone) plus slower
   upload/startup (hq boot loop still had not reached a lit frame at 11 s
   vs 9.5 s base under interception; native fetch will be faster but must
   be re-measured). Re-run menu + gameplay captures and the §6 metric
   with a valid (non-black) menu frame.
4. FPS/runtime owners must concur: surface-size/DPR config and any
   automatic quality scaling belong to `scene_runtime.mjs`/`run_v2.mjs`
   (concurrently owned); `gles_bridge.js` needs no change for variants.

## Regression gate

Re-run the scratch probe route (DPR1 + DPR2, base): 35 `.amct` paths,
9,771,649 bytes, zero `_hq`/`_Low` reads, `FE_Small_High.amct` read,
level-0 histogram 2048x2048 x13 / 512x512 x9 / 1024x1024 x2, filter census
as §3, `generateMipmap` total 1, `BOOT OK`, `assetMisses 0`,
`firstFailure null`; Adreno-string variant must remain byte-identical in
reads/uploads. Plus `cd web && npm test` 195/195, `git diff --check` 0,
`scene.wasm` SHA-256 `6543e22b...` unchanged. Any future bridge
capability-string change must additionally show the glyph atlas still
resolving to High.

## Scratch evidence

`/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/texture_variants/`:
`probe.mjs`, `base_dpr1_events.json`, `base_dpr2_events.json`,
`proto_adreno_dpr1_events.json`, `proto_hq_dpr1_events.json`, canvas PNGs
for welcome/menu/gameplay_early/gameplay per tagged run, server log.
Not committed.