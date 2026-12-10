# W1.7 graphics fidelity audit — headless captures and render-path review

Status of W1.7 after this audit: **BLOCKED** (unchanged). This record does not
close, weaken, or pass the visual acceptance gate.

## Claim / scope / evidence standard

**Claim under test (user report):** browser graphics look noticeably worse
than the original Android Payback 2.

**Scope measured:** static browser track (`web/translated/index.html` +
`run_v2.mjs` + `wasm_translator/scene_runtime.mjs` + `web/gles_bridge.js`),
headless Chrome via `tools/cover/launch.mjs` with `launch({ headless: true })`
only (PB_PUPPETEER fallback
`/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/.../puppeteer-core.js`),
loopback HTTP server on 127.0.0.1:8031 serving the repo root, `?audio=0`
(audio state does not affect GL), viewport 1920×1080, deviceScaleFactor 1.
Native ANGLE track was read, not run (no window opened in this audit).

**Artifact identity (verified before and after captures):**

- `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (matches the expected `6543e22b…` prefix; also reported by the page as
  `wasmSha256` in every run).
- Canvas backing store in all runs: 1920×1080 (page probe
  `drawingBufferWidth/Height`, `canvas.width/height`, and
  `canvas.toDataURL()` PNG dimensions).

**Limitations of this evidence:** captures are from one headless Chrome on
this Mac at DPR 1; no frame-matched approved references exist in-repo (see
§5), so no pixel-diff vs the original Android build was possible. Menu
flyby camera states differ between every capture; mean-luma figures are
descriptive, not a parity metric. No conclusion below should be read as
"W1.7 passes" or as proof that any individual frame matches Android.

## 1. Headless capture inventory

Scratch directory (not committed):
`/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/audit_graphics/`
(capture scripts `capture.mjs`…`capture4.mjs`, event logs, `probe_*.json`,
`bridge_stats.json` are alongside the PNGs). Four headless runs, each
≤ 25 s of browser time (23.5 s, 24.0 s, 21.7 s, 18.9 s wall). Route used the
same normalized clicks as `web/translated/acceptance.mjs`
(dismiss 960,540 → PLAY 1740,104 → Campaign 1620,124 → Crook 1730,95 →
One Man Army 1730,106 at 1920×1080), scaled to the live canvas rect.

Selected `canvas.toDataURL()` captures (true 1920×1080 backing store;
element/page screenshots were also taken in runs 1–2):

| File | Capture | SHA-256 | Mean RGB | Description |
|---|---|---|---|---|
| `01_boot_welcome_canvas1920.png` | run 1, loading | `5cbbc42c8b19568d918bb73a5511c209de71c1fb77c61a81c46254c681295440` | 1.2, 0.9, 0.9 | Black loading screen, `PAYBACK²` + red progress bar at ~13%. Correctly near-black; not a menu. |
| `10_welcome_detected_canvas1920.png` | run 2, Welcome Back | `65c688ff2372838b1d54366e06784ca706f1aff52c9fd171010089fbe3183bb5` | 13.7, 13.1, 11.7 | Welcome Back dialog over dark flyby world, gold coins top-left. Text crisp at 1920. Horizontal CRT scanlines + vignette visible. |
| `11_main_menu_canvas1920.png` | run 2, main menu | `c1ba47fc005a80b88a73cdad724867af0986dee09fffc77044f83b2128d71d0e` | 30.2, 24.8, 19.0 | PLAY/CUSTOMISE/OPTIONS/EXTRAS/HELP white on dim, orange-lit flyby city. Heavy scanlines (by-design menu post). |
| `12_play_submenu_canvas1920.png` | run 2, PLAY submenu | `c164460b298e9d643ee2c21136ef3e9e3ff2c08004050b6ee367d70af4b45d77` | 32.5, 32.3, 31.2 | CAMPAIGN/STORY/MULTIPLAYER/CHALLENGES/CUSTOM over snowy top-down street + car. Closest composition to repo ref `pb_gameplay.png` (see §5). |
| `20_welcome_canvas1920.png` | run 3, Welcome Back | `00e786f3beafdfa9fb11fef0e8b976ca806bb782ba011e0f48c896da4bbda1e1` | — | Welcome Back (coin shower). |
| `24_mission_list_canvas1920.png` | run 3, mission list | `735ecaf8a4eab1a3be7af64d092605d8ff214269f76d98a31a2923a1efd0f51b` | — | Crook mission list (ONE MAN ARMY …) over rotating globe; globe texture legible, terminator gradient smooth. |
| `25_match_transition_canvas1920.png`, `26_gameplay_a_canvas1920.png` | run 3, after One Man Army | `089397efb5d41cd0f94fbf3dda1acb8abbffeedc2465ae0d4cbdfcd55acb858e` (identical) | 0, 0, 0 | Pure black transition / match load. Presents froze at 442 for ~1.7 s (run-3 events), then resumed. |
| `27_gameplay_b_canvas1920.png` | run 3, +~3.4 s after match click | `30141628ef7fd2d050a6028d8b9026d9ed3755b45548d52166aa566521b52337` | 49.4, 58.0, 74.8 | **Match-start intro camera**, not free gameplay: close-up of gunman by chain-link fence, "BRAWL — Kill your opponents", Tank HUD top-right. Ground is flat blue-grey mottled texture, soft at this close oblique range; shirt highlights near-blown white; fence/character silhouettes crisp. No sustained drive was captured within the 25 s cap. |
| `36_gameplay_a_canvas1920.png` (run 4, script mislabel) | run 4 | `d1a903904c8e5775b5811c4150e95e7cb6cf691448113d26fe9b8d0d5acce5ce` | 44.7, 45.4, 44.7 | Actually still the Crook/globe mission list (One Man Army click missed its window in run 4). Retained as mission-list evidence, not gameplay. |
| `37_gameplay_b_canvas1920.png` (run 4) | run 4 | `7368439383d8316da492e0bd8145c851b22b3ef10e971bed7575b5a471fd5e12` | 44.6, 45.8, 45.5 | Same mission list, globe rotated. |

Page-level observations (all runs):

- **Aspect / letterboxing:** the WebGL canvas itself has no letterbox —
  `toDataURL()` frames are full-bleed 1920×1080, 16:9. The *page* letterboxes
  the game: at a 1920×1080 viewport the canvas CSS box measured
  **1882×1059.5 CSS px** (20 px body padding + border), i.e. a 0.980×
  non-integer downscale, and it initially sits below the heading/toolbar
  (run-1 probe `rect.y = 187`, scrolling to 20 after element screenshots).
  In a smaller window (e.g. the 1280×820 acceptance viewport,
  `web/translated/acceptance.mjs`) the CSS `max-width:100%; height:auto`
  rule shrinks it further. Every displayed pixel is therefore resampled by
  the-browser compositor except at exactly 1920 CSS px wide.
- **Blur:** `toDataURL()` (unscaled backing store) text is sharp in
  `10/11/12/27`. The softness a user sees is consistent with (a) the
  compositor rescale above, and (b) close-range ETC1 texture magnification
  in `27` — not with a downscaled backing store, which never happens
  (backing is always 1920×1080).
- **Colour / darkness:** menus are deliberately dark — the guest's
  `PostProcessMenu_Fragment.glsl` dims (`menuCol = min(vec3(0.5), menuCol)`,
  CRT multiply, orange/blue mix). This is original-shader behaviour, also
  present in repo reference menu shots. Gameplay intro (`27`) is much
  brighter (mean luma ≈57) with blue-grey fogged ground.
- **Fog / lighting:** fog is in-shader (`mix(colour, U_FogCol, PS_Colour.a)`,
  e.g. `FullEnv_Fragment.glsl`); distance falloff is visible in `27`.
  Lighting is the guest's two-light + baked lightmap scheme
  (`Texture0` "light remaining map", `U_Light1/2Col/Dir` in the GLSL
  assets); no dynamic shadow pass exists among the 76 shader assets to
  stub out. Menu CRT/vignette post is visibly active, so post-processing
  is not bypassed in the browser path.

Live GL probe (run 1, `probe_boot.json` / `probe_final.json`): WebGL2,
`VERSION "WebGL 2.0 (OpenGL ES 3.0 Chromium)"`, `MAX_TEXTURE_SIZE 16384`,
`EXT_texture_filter_anisotropic` present with max 16,
`WEBGL_compressed_texture_etc1/astc/s3tc` all present (59 compressed
formats), context attributes `{alpha:false, antialias:true, depth:true,
stencil:false, preserveDrawingBuffer:true}`. Note `getParameter(SAMPLES)`
and `DEPTH_BITS` returned different values between the two probes
(4/24 vs 0/16) depending on the guest FBO bound at probe time — see gap G3.

Bridge counters after a full menu→mission route (run 4,
`bridge_stats.json`): `compressedUploads 279`, `etc1GpuUploads 279`,
`etc1CpuUploads 0`, `pixelUploads 119`, `shaderCompiles 58`,
`draws 21311`, `presents 638`. I.e. in desktop Chrome every compressed
texture took the GPU ETC1→ETC2 path; the CPU decoder was never used.

## 2. Render-path audit vs original Android GLES2

The browser bridge (`web/gles_bridge.js`, installed via
`wasm_translator/browser_shim_registry.mjs` → `wasm_translator/scene_runtime.mjs`)
is a near-verbatim pass-through: all 71 `gl*`/`egl*` symbols imported by
`libpayback2.so` (checked with `nm -D`) have handlers, including the
template-generated uniform setters (`web/gles_bridge.js:386-418`).
State that the guest sets — blend, depth, stencil, viewport
(`web/gles_bridge.js:1123`), `glTexParameteri` (`:1096`),
`glGenerateMipmap` (`:672`), FBO/renderbuffer creation and attachment
(`:1083-1117`) — is forwarded unchanged. Fidelity losses below are
therefore at the *context/display* and *capability-reporting* layers,
not in per-draw state.

### G1 — Fixed 1920×1080 backing store, no DPR or resize handling — HIGH (perceived blur)

- Backing store is hard-coded in markup:
  `web/translated/index.html:46` (`<canvas id="gl" width="1920" height="1080">`),
  styled `max-width:100%; height:auto; image-rendering:auto` (`:18-19`).
- Context creation never sizes for display:
  `web/translated/run_v2.mjs:321`
  (`canvas.getContext("webgl2", { preserveDrawingBuffer: true, alpha: false })`),
  and there is no `resize`/`devicePixelRatio` handling anywhere in
  `run_v2.mjs`/`index.html`/`scene_runtime.mjs` (grep: no hits).
- Measured consequence: CSS box 1882×1059.5 at a 1920 viewport (0.980×
  resample); on any window ≠1920 CSS px wide the compositor scales; on a
  DPR-2 (Retina) display the 1920 backing store is upscaled ~2× with
  bilinear filtering. This is the single most likely cause of a
  "noticeably worse / blurrier" impression vs a phone rendering directly
  to its native panel at 1:1.
- The guest agrees to whatever surface it is given
  (`wasm_translator/scene_runtime.mjs:1882-1883` passes
  `opts.width ?? 1920` / `height ?? 1080`; bridge
  `realSurfaceSize()` reads `drawingBufferWidth/Height`,
  `web/gles_bridge.js:1240-1245`), so a DPR-aware resize is implementable
  host-side without guest changes, but surface-size changes mid-session
  must be tested against guest FBO recreation.

### G2 — No approved frame-matched references exist in-repo — HIGH (gate)

See §5. Without them, "worse than original" cannot be quantified
per-pixel, and W1.7 stays BLOCKED by design.

### G3 — Default-framebuffer attributes are WebGL defaults, not guest EGL intent — MEDIUM

- `run_v2.mjs:321` sets only `preserveDrawingBuffer` and `alpha`;
  `stencil` therefore defaults to `false` (confirmed by probe
  `getContextAttributes()`) and `antialias` to `true`.
- Browser `eglChooseConfig` ignores the guest attribute list entirely
  and always returns one hard-coded config
  (`web/gles_bridge.js:1309` onwards), unlike native, which forwards
  attribs to ANGLE (`port/src/egl_shim.c:1834-1837`).
- `EGL_SAMPLES` is reported as `attrs.samples ? … : 0` (`:1260`) —
  `getContextAttributes()` has no `samples` field, so this is always 0
  even when `EGL_SAMPLE_BUFFERS` reports 1 (`:1261`);
  `EGL_DEPTH/STENCIL_SIZE` come from live `getParameter(DEPTH_BITS/
  STENCIL_BITS)` (`:1258-1259`), which reflects the *currently bound*
  guest FBO (probe variance above), not the default framebuffer.
- Impact bounds: the guest imports only single-sample
  `glRenderbufferStorage` (no multisample renderbuffer storage), so its
  post-processing FBOs are un-antialiased on Android too; default-FB MSAA
  in Chrome (antialias default true) actually *helps* final edges.
  Residual risks: (a) guest code branching on `EGL_SAMPLES`/stencil bits
  gets wrong answers; (b) any guest use of stencil on the *default*
  framebuffer silently has no stencil buffer. Neither was observed in
  captures (no stencil-shaped artefacts); severity medium-low.

### G4 — Texture compression: ETC1→ETC2 GPU transcode in Chrome; CPU fallback elsewhere — MEDIUM (non-ETC2 browsers) / LOW (desktop Chrome)

- Assets are guest-decoded AMCT (103 `.amct` files; the engine uploads
  mostly via `glCompressedTexImage2D`). Bridge handling at
  `web/gles_bridge.js:643-668`: if ETC2 is supported, ETC1 blocks are
  uploaded as `COMPRESSED_RGB8_ETC2` (`:655`, `:660`); otherwise CPU
  decode to `RGB8` (`:664-667`). Measured in Chrome: 279/279 GPU,
  0 CPU (run 4). Chrome also exposes ASTC/S3TC/PVRTC (probe: 59 formats),
  but the guest never requests them (all compressed uploads counted as
  ETC1).
- Loss modes outside desktop Chrome: (a) CPU ETC1 decode
  (`decodeEtc1`, `:153`ff) rejects differential blocks with
  `INVALID_VALUE "not an ETC2 decoder"` (`:173`) — correct only while the
  guest truly sends ETC1; (b) CPU path cannot read from a PBO (`:662`);
  (c) per-upload CPU decode of full texture levels is a perf cliff.
  ETC1 itself (4×4 blocks, RGB only) is the original Android encoding,
  so desktop-Chrome output matches the original's texel data; the
  ETC2 re-encode of identical blocks is decoders-equivalent in practice.
- Mipmaps/filtering are guest-controlled and preserved (level parameter
  forwarded at `:611/:630`, `glGenerateMipmap` forwarded `:672`,
  filters via passthrough `:1096`). No host-side downscale or mipmap
  stripping exists in `run_v2.mjs`/VFS (asset fetch is size-checked
  against the 841-entry manifest). The soft ground in `27` is therefore
  guest magnification filtering of mobile-res textures at close range,
  present on Android at the same camera distance — unverifiable as a
  regression without a matched Android close-up.

### G5 — HQ-vs-Low asset variant selection unverified — MEDIUM (hypothesis, unproven)

The asset set ships both variants (35 `*_hq.amct` of 103 `.amct`;
`FE_Large/Small_High` and `_Low` glyph sets, strings present in the
`.so`). The guest chooses. Host-side, nothing forces Low. But the guest
may key quality off GL capability strings, and the bridge reports
synthetic strings (`VERSION "OpenGL ES 2.0 (Payback GLES bridge; WebGL
2.0)"`, `web/gles_bridge.js:795`ff; renderer falls back to
`"WebKit WebGL"`), not an Adreno/Mali profile. Menu glyphs in captures
look High-resolution, which argues against global Low selection, but
per-texture selection was not logged in these runs. **Test before
fixing:** log VFS opens (or `assetReadBytes` by name) during a match
load and compare against the `_hq` set. Do not change capability
strings on speculation — a wrong profile can flip other guest branches.

### G6 — Anisotropic filtering probably absent on both platforms — LOW / unverified

No anisotropy symbols/strings exist in `libpayback2.so`
(`strings | grep -i aniso` empty), and the bridge advertises
`GL_EXT_texture_filter_anisotropic` only when the WebGL extension
resolves at `glGetString` time (`web/gles_bridge.js:786`, core=false →
`extension()` gate). In the Chrome probe the extension exists (max 16),
so *if* the guest ever sets `TEXTURE_MAX_ANISOTROPY_EXT` after querying
extensions it would work via the `texParameteri` passthrough. With no
guest evidence, grazing-angle softness (visible in `27`) should be
assumed original-identical until a trace shows the guest requesting it
on Android. Fix effort is trivial; do it only with that trace.

### G7 — Shader precision insertion differs from ES 2.0 default — LOW

Fragment shaders lacking a default precision get
`precision mediump float;` inserted (`web/gles_bridge.js:139-149`;
covered by `web/tests/test_shader_source.js:19-22`), where vanilla
GLES2 default is `lowp`. Guest shaders declare per-variable
`lowp/mediump/highp` extensively (see `web/assets/Data/Shaders/*.glsl`),
so only unqualified expressions change — towards *more* precision
(less banding) than a strict lowp-default Android driver. Vertex
shaders untouched; ES 1.00 source preserved, no `#version 300 es`
rewrite (bridge header, `web/gles_bridge.js:44-51`). Not a plausible
cause of perceived worsening.

### G8 — sRGB / gamma / tone mapping: matches the original's (absent) pipeline — INFO, do not "fix"

- No sRGB internal formats are used anywhere: legacy formats expand to
  plain `RGBA8` (`web/gles_bridge.js:536`), compressed uploads are
  non-sRGB ETC2 (`:656`), and grep finds no `SRGB` handling beyond an
  extension-name table entry (`:250`).
- The original assets agree: `FullEnv_Fragment.glsl` comments
  `// not gamma correct` and leaves filmic tone mapping commented out;
  `PostProcess_Fragment.glsl`'s orange-blue grade is commented out.
  Android GLES2 rendering to a non-sRGB surface behaves the same way.
  Adding gamma correction in the port would *diverge* from the original.
  If anything, WebGL2/Chrome presents the default framebuffer with the
  same "values as-authored" result here.

### G9 — Lighting / shadows / fog / post passes are not stubbed — INFO (positive finding)

- 76 GLSL assets present; fog uniforms in 58 shaders; two-light +
  lightmap lighting in the `Basic*Obj`/`FullEnv` families; menu CRT
  post (`PostProcessMenu_*`) and in-match dirt post (`PostProcess_*`)
  both visibly active in captures (scanlines/vignette in menus;
  vignette in `27`).
- No shadow-map shaders exist in the asset set; original shading is
  baked/lightmap-based, so there is no shadow pass for the port to
  have dropped.
- All guest GL imports have handlers (§2 intro); `verify_gl_errors.sh`
  (native) asserts zero `[gl] ERR`/ATTRIB-ERR plus draw/luma floors
  (luma ≥3, ≥100 colours) — a liveness gate, not a fidelity gate; it
  cannot detect blur, wrong-but-plausible colour, or missing post.

### Native-track note (read-only)

Native ANGLE/Metal gets a real `eglChooseConfig` (`port/src/egl_shim.c:1837`)
but presents by CPU readback into a `CGImage` in `DeviceRGB`
(`port/src/window.m:68`) on a layer with `contentsGravity=ResizeAspect`
(`:418`) and `contentsScale=backingScaleFactor` (`:419`) over the same
fixed 1920×1080 buffer (`port/src/window.m:22`, `egl_shim.c` pbuffer
sizing). So the native build shares the "fixed 1080p buffer, compositor
rescale" presentation shape; perceived sharpness differences between
native and browser on a Retina display are not explained by this audit
and would need matched captures. No native run was made here (would
open a window).

## 3. Skipped / mistranslated shader or enum evidence

- No skipped guest GL imports (71/71 handled, §2).
- Shader source: ES 1.00 preserved; only the §G7 precision insertion.
  `shaderCompiles 58` in run 4 with no compile-failure artefacts in
  captures (menus, globe, match intro all shade correctly).
- Unsupported-extremes in the bridge are explicit and narrow:
  non-ETC1 compressed formats → `INVALID_ENUM` (`:668`); mixed
  `UNSIGNED_INT_24_8` CPU transfers absent (header `:55`);
  `glGetIntegerv(NUM_SHADER_BINARY_FORMATS)` → 0 (`:759`) — the guest
  imports no shader-binary entry points, so unreachable in practice.

## 4. Asset pipeline summary

`web/assets`: 842 files — 514 `.ama`, 103 `.amct` (35 `*_hq`), 76
`.glsl`, 48 `.pak`, 41 `.dat`, 3 `.webp` skydomes, etc. Manifest
(`wasm_translator/asset_manifest.json`): 841 entries, matching
`run_v2.mjs`'s expected count; the VFS fetches at full declared size
(see `PLAN.md` out-of-scope note: the lossy WebP *skydome decoder*
variant is desktop/iOS-only and never requested by this build's
assets — the three `.webp` skydomes are decoded by guest code, not the
host). No PNG/WebP/JPEG transcoding, resizing, or mipmap regeneration
happens host-side in the static track. The legacy emulator path under
`web/` (e.g. `wasm_engine_worker.js`, which creates its context with
`antialias:false` at `:645`) is **not** the current static architecture
(`docs/ARCHITECTURE.md`) and its screenshots (`browser_current.png`,
`web_screenshot.png`, `payback_play.png` — black/1-FPS legacy frames,
see §5) must not be used as fidelity evidence for the static build.

## 5. Reference comparison and W1.7 status

Repo-root PNGs inspected (sizes/hashes measured):

| File | Size | SHA-256 (prefix) | What it actually is |
|---|---|---|---|
| `payback_menu.png` | 1920×1080 | `3980ccdb…` | Emulator/original-style main menu (red PLAY). Unprovenanced in-repo. |
| `pb_gameplay.png` | 1920×1080 | `e005b58e…` | Actually PLAY submenu over snow (misnomer); composition close to audit `12_play_submenu` flyby states, but different flyby moment. |
| `mumu_payback_menu.png` | 2560×1440 | `2e84de65…` | MuMu emulator menu at 1440p. Unprovenanced. |
| `payback_play.png` | 1920×1080 | `0d456a7e…` | Legacy web page: "WEBGL2 (GPU ACCEL) 1 FPS \| 4 draws" over navy/black. Not a reference. |
| `browser_current.png` | 1000×1558 | `aa301573…` | Legacy web page: "WEBGPU 0 FPS \| 0 draws", black. Not a reference. |
| `web_screenshot.png` | 2880×1558 | `7e264a99…` | Near-black legacy frame (mean luma ≈0.7). Not a reference. |

`docs/verification/` contains no PNG references at all, and
`extracted_apkm/` contains only APK splits (no screenshots).

The strict harness agrees: references are trusted only when
`web/translated/refresh_and_test.sh` records them as native captures
(sibling `native.log` + frame hashes) or explicit-supplied files
(`web/translated/acceptance.mjs:120-125`, `:285-331`); expected labels
are `welcome_back, main_menu, play_submenu, campaign_list, mission_list,
brawl_match, how_to_play, live_hud` (`:125-126`); with none supplied it
returns `no-references` (`:564`). **W1.7 is therefore BLOCKED on
approved references** — supplying the repo-root PNGs above would not
satisfy the gate (wrong provenance; three are broken legacy frames),
and per `docs/TESTING.md` the gate must not be weakened to accept them.
Qualitative comparison to `payback_menu.png`/`pb_gameplay.png` shows
the same layout, palette, menu dimming and post; no gross regression
(missing geometry, wrong aspect, broken fog) was observed in the
browser captures. That is *not* a pixel-parity claim.

## 6. Suggested fixes, ranked by impact / effort

| # | Fix | Impact | Effort | Gate to prove it |
|---|---|---|---|---|
| 1 | DPR-aware, window-filling canvas: size backing store to CSS size × DPR (capped), fullscreen stage without heading/log chrome, resize observer feeding guest surface size. | High — removes the main blur source (G1). | Medium — guest surface/FBO recreation on resize must be exercised. | Headless captures at DPR 1 and 2, element screenshots 1:1 (no compositor rescale), plus menu→match route still completing. |
| 2 | Supply approved references via `refresh_and_test.sh` (`PB_MATCH_REFERENCE_DIR` etc. native ANGLE captures with `native.log`), then run `acceptance.mjs` unmodified. | High — unblocks W1.7; converts this audit's impressions into a diff. | Low if captures exist; else one native capture session. | `acceptance.mjs` exit 0 with `allApprovedRefs` true; do not lower `MATCH_MIN_MARGIN`. |
| 3 | Log per-texture variant selection (`_hq` vs base) during match load; only if Low is selected under WebGL strings, address capability reporting. | Medium if hypothesis true; zero if false. | Low (log) / Medium (fix). | VFS open log vs `_hq` manifest, before/after. |
| 4 | Explicit context attrs (`stencil:true, antialias:true`) and honest EGL reporting: honour attribs in `eglChooseConfig`, report samples/depth/stencil of the *default* framebuffer, not the bound FBO (G3). | Medium-low. | Low. | Probe `getContextAttributes` + `eglGetConfigAttrib` across FBO binds; route still completes. |
| 5 | Enable `EXT_texture_filter_anisotropic` proactively *only* if a guest trace (Android or bridge `texParameteri` log) shows anisotropy requests. | Low (probably original-identical). | Low. | Trace evidence first; then grazing-angle crop comparison. |
| 6 | CPU ETC2 decoder for non-ETC2 browsers (keep ETC1 CPU path as-is). | Low on desktop Chrome; Medium on mobile/fallback. | High. | Non-ETC2 browser run with `etc1CpuUploads > 0` and no `INVALID_VALUE` warnings. Defer until a target browser without ETC2 is declared. |

Explicitly **not** recommended: adding gamma/sRGB conversion or filmic
tone mapping (G8 — would diverge from the original), forcing nearest
filtering, or upscaling texture assets host-side (guest AMCT pipeline
is authoritative; §4).

## 7. Verification performed for this record

- `scene.wasm` SHA-256 re-checked after all runs:
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (prefix `6543e22b…` as required; artifact untouched — no rebuild).
- Headless only: all four browser runs used
  `launch({ headless: true })` from `tools/cover/launch.mjs`; no
  on-screen window was opened; the native binary was not run.
- Stray processes: no audit Chrome or 8031 servers remain
  (headless Chrome grep: none; audit servers killed by trap).
  One pre-existing `python3 -m http.server 8011` (pid 55279, parent 1,
  started 06:27, before these runs) was **not** started by this audit
  and was left alone.
- Only intended repo change is this file. No source, `PLAN.md`, or
  `PORTING_ROADMAP.md` edits were made.
- Regression gate for future fixes: fixes 1/3/4 above each list their
  own capture/probe gate; the standing gates remain
  `web/translated/acceptance.mjs` (once references exist) and
  `port/tests/verify_gl_errors.sh` (native liveness/error contract —
  not a fidelity proof).

## 8. Bottom line

The browser render path is faithful at the GL-state level: guest
shaders, fog, lighting, post-processing and ETC1 texel data all reach
the GPU unaltered, and desktop Chrome takes the GPU texture path
(279/279). The perceived quality gap is explained primarily by
**presentation**: a fixed 1920×1080 backing store resampled by the
browser compositor to whatever CSS box the page gives it (0.980× at
1920 wide, worse in small windows, ~2× upscale on Retina), inside page
chrome that pushes the game below the fold. Secondary risks
(default-FB stencil/sample reporting, unverified HQ-variant selection)
are documented above with the tests that would confirm or refute them.
W1.7 remains **BLOCKED** pending approved native references; nothing in
this audit weakens that gate.