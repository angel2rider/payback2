# Graphics FBO upscale prototype — premise disproven for gameplay; prototype REVERTED

## Claim

The task premise ("the 3D world renders into a secondary FBO at logical size
731x411 and is upscaled; upscale that render target in the GLES bridge")
does **not** hold for gameplay. Measured headlessly at DPR 1 and DPR 2:

- There is exactly **one** secondary FBO. Its colour attachment is a single
  texture allocated once at 2048x2048 (1920 backing) / 4096x4096 (3760
  backing), with a same-size depth renderbuffer. There is no 731x411
  allocation anywhere.
- The guest sets the FBO **viewport** to logical size (731x411) only during
  the welcome/main-menu flyby phase. During gameplay the FBO viewport is
  already the full backing size (1920x1080 @DPR1, 3760x2116 @DPR2).
- The final present pass samples a UV subrect equal to
  viewport/textureSize, carried in vertex attributes (see below).

Consequently a bridge viewport upscale is a **no-op in gameplay** and
**crops the menu** (proven analytically and visually). The prototype was
measured and then reverted; `web/gles_bridge.js` is byte-identical to its
pre-task state (`git status` clean for that path). Nothing landed.

This does not change W1.7 status (still BLOCKED on approved references).

## Scope

- Bridge under test: `web/gles_bridge.js` (prototype applied, measured,
  then reverted with `git checkout`; diff saved in scratch as
  `bridge_proto.patch`). No other repo file was modified by this task;
  `web/tests/test_gles_bridge.js` untouched.
- Headless Chrome only via `tools/cover/launch.mjs`
  `launch({headless:true})`, own loopback server on 127.0.0.1:8066
  (pidfile-killed after the runs; :8011 never touched), <=25 s browser
  time per run, route boot -> dismiss -> menu -> PLAY/Campaign/Crook/
  One Man Army -> match (same normalized clicks as prior audits), DPR via
  CDP `Emulation.setDeviceMetricsOverride` before navigation.
- Instrumentation: scratch probe (not committed)
  `/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/fbo_upscale/probe.mjs`
  wrapping WebGL prototypes (`texImage2D`, `renderbufferStorage`,
  `bindFramebuffer`, `framebufferTexture2D/Renderbuffer`, `viewport`,
  `scissor`, draws, `blitFramebuffer`, `readPixels`,
  `getTexLevelParameter`, `getRenderbufferParameter`, uniforms,
  shader sources, small/medium `bufferData` copies, attrib snapshots).
  Object ids below (F2/T1/R3/P118/P122/B17) are probe-local per run.
- Artifact identity: `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  before, during (page-reported `wasmSha256` every run) and after.

## Evidence

### 1. Secondary target identification (baseline DPR1 + DPR2 gameplay runs)

| Item | DPR1 (1920x1080 backing) | DPR2 (3760x2116 backing) |
|---|---|---|
| FBO binds (probe) | 514x to the one FBO, 514x to default (target 36160) | same pattern |
| Colour attachment | `framebufferTexture2D(36160, 36064, 3553, tex, 0)` x1; tex allocated via `texImage2D(3553, 0, 6407=GL_RGB, 2048, 2048)` x1, pixels null | same calls; allocation 4096x4096 |
| Depth attachment | `renderbufferStorage(36161, 33189=DEPTH_COMPONENT24, 2048, 2048)` x1 + `framebufferRenderbuffer` x1 | 4096x4096 |
| FBO viewport, menu/welcome phase | `[0,0,731,411]` (209-243 calls/run) | `[0,0,731,411]` (219 calls) |
| FBO viewport, gameplay phase | `[0,0,1920,1080]` (282-284 calls) | `[0,0,3760,2116]` (251 calls) |
| Default-FB viewport (UI/HUD) | `[0,0,1920,1080]` always | `[0,0,3760,2116]` always |
| Draws on secondary FBO | ~19.8k (14.3k @1920-vp + 5.5k @731-vp) | proportional |
| Blits / readPixels / scissor / multisample storage | **0 / 0 / 0 / 0** | 0 / 0 / 0 / 0 |
| `getTexLevelParameter` / `getRenderbufferParameter` | **0 / 0** (guest never reads target size back) | 0 / 0 |

Bridge call sites (pre-task numbering): FBO bind `bindObject` at
`web/gles_bridge.js:1093`, `glFramebufferTexture2D` :1100-1106,
`glRenderbufferStorage` :1107-1110, `glViewport` in the passthrough
table :1123. The bridge forwards all of these unchanged, matching the
W1.7 audit's pass-through finding.

Phase attribution is from a timestamped viewport-change timeline
(run `base7_dpr1`): the 731x411 viewport is active from first FBO use
(welcome/menu flyby) through the menu click sequence and stops before
match entry; every frame after match entry uses the backing viewport.
Counts agree per phase (menu final-pass draws 220 vs 731-frames 219 @DPR2;
gameplay final-pass draws 249 vs backing-frames 251).

### 2. Final present pass (how the FBO texture is sampled)

- One draw per frame on the default framebuffer (mode 4 TRIANGLES,
  first 0, n 1152), for each of two programs:
  - gameplay post: fragment samples `SourceTex` (unit 0 = the FBO
    texture) + `DirtTex`; menu post: additionally `CRTTex` with
    CRT multiply + `min(vec3(0.5))` dim (the known menu post shader).
- Vertex shader: `PS_SourceTexCoord = VS_SourceTexCoord * 2.0` (same
  x2 for dirt/CRT coords). No texel-size/resolution uniforms exist
  (uniform census: only transforms, colours, sampler-unit selects).
- Vertex data: one dynamic buffer (rebuilt per frame via
  `bufferData`, 27648 bytes = 1152 verts x stride 24):
  `pos f32x2 @0, SourceUV s16x2 @8, DirtUV s16x2 @12, SourceColour
  ubyte4 @16, DirtColour ubyte4 @20`. Positions tile [0,1]^2 as a
  12x16 grid (96 quads x 6 verts).
- SourceUV maxima (normalized x2 in shader) match
  viewport/textureSize exactly:
  - menu @DPR1: shorts (5851, 3291) -> (0.3571, 0.2009) vs
    (731/2048, 411/2048) = (0.3569, 0.2007);
  - gameplay @DPR2: shorts (15040, 8464) -> (0.9180, 0.5166) vs
    (3760/4096, 2116/4096) = (0.9180, 0.5166).

So the guest renders the world into the *subrect* of an oversized
power-of-two texture and presents exactly that subrect. Any bridge
viewport scaling that does not also scale these attribute UVs crops
the presented image, deterministically.

### 3. Prototype (applied, measured, reverted)

Bridge change (46 insertions, 4 deletions; saved as
`fbo_upscale/bridge_proto.patch`): track the guest id bound to
FRAMEBUFFER/DRAW_FRAMEBUFFER in `glBindFramebuffer`; custom
`glViewport`/`glScissor` handlers scale the rect by
`min(backingW/w, backingH/h)` only while a non-default FBO is bound
and the rect is sub-backing; default-FB path untouched; opt-out via
install option `fboUpscale:false` or `?fboUpscale=0` when
`location.search` is readable (guarded; Node tests unaffected);
counter `stats.fboViewportScales`. Attachment allocation was **not**
changed (already >= backing in both phases: 2048^2 and 4096^2).

Measured engagement:

| Run | FBO viewport seen by GL | Gameplay effect |
|---|---|---|
| DPR1 proto gameplay | 731-frames -> `[0,0,1920,1080]` (539 calls); gameplay frames unchanged | none (already 1920) |
| DPR2 proto menu-only | 731-frames -> `[0,0,3760,2114]` (97 calls) | menu-only route; no gameplay frames |

Menu correctness: **fails**. With the viewport scaled, the FBO texture
holds the full frame in texels [0,backing) but the final UV subrect
still selects [0,logical/2048], so the presented menu is a
2.63x (DPR1) / 5.14x (DPR2) zoom crop of the top-left of the flyby
world. DPR2 proto menu screenshot shows only blue fog/sky and coins
where the base shows the city flyby (files below). HUD/menu text
(default-FB path) is unaffected and remains sharp/correctly placed.

### 4. Sharpness metric (PIL FIND_EDGES mean over crop [0.08,0.18]-[0.92,0.85] of frame; same nominal shot timing)

| Shot | Edge mean | SHA-256 (first 16) |
|---|---|---|
| DPR1 gameplay early, base | 17.078 | `76945f5db7268e11` |
| DPR1 gameplay early, proto | 16.861 | `754c5b80d396816f` |
| DPR1 menu, base | 11.564 | `c2342ec62d247c05` |
| DPR1 menu, proto (cropped) | 13.061 | `d0f2129917cba24d` |
| DPR2 gameplay early, base | 2.926 | `fec54fc406ee326b` |
| DPR2 menu, base | 4.795 | `534b0f348d340997` |
| DPR2 menu, proto (cropped) | 6.035 | `201e8488f64c39ff` |

Gameplay delta is -1.3% (camera-timing variance between runs; the
viewport records above prove the render resolution is identical
before/after, so any nonzero delta is scene-content noise, not a
resolution effect). Menu "gain" is crop magnification of wrong
content, not quality. No DPR2 proto gameplay run was needed: the
scaling predicate (sub-backing rect while FBO bound) is false for
every gameplay frame at DPR2 per the baseline viewport census.

All runs (base and proto, DPR1/DPR2): `BOOT OK`, presents 262-732
climbing, 0 pageerrors, `firstFailure: null`, canvas backing as
expected (1920x1080 / 3760x2116).

### 5. Gates (final, bridge reverted)

- `cd web && npm test` -> exit 0, tests 195 / pass 195 / fail 0
  (also 195/195 with the prototype applied).
- `git diff --check` -> 0. `git status` clean for
  `web/gles_bridge.js` and `web/tests/test_gles_bridge.js`.
- `scene.wasm` SHA-256 unchanged (above).

## Limitations

- Headless CDP emulation only; no Android frame-matched reference
  exists, so "matches original" is argued from guest logic (logical
  menu rendering also occurs on a 1920-wide Android surface at
  density 2.625), not pixel diffs.
- Sharpness metric is scene-content sensitive; intro/flyby cameras
  move between runs. The load-bearing evidence is the viewport/UV
  census, which is exact.
- The menu-phase logical render is the guest's own choice and
  matches original-device behaviour. If menu flyby sharpness is ever
  targeted, the correct lever is guest-side (its logical-resolution
  computation), not a bridge transform: a correct bridge version
  would additionally have to rewrite the post grid's SourceUV
  attribute shorts per phase in a per-frame-rebuilt shared buffer
  (identifiable only via guest shader attribute names), which is
  fragile guest-specific vertex-data tampering for a menu-only gain.

## Regression gate

Re-run the scratch probe route (DPR1 + DPR2, menu and gameplay):
FBO attachment sizes 2048^2/4096^2, menu viewport 731x411, gameplay
viewport = backing, final UV maxima = viewport/textureSize, zero
blits/readbacks/size-queries, `firstFailure: null`. Any future
bridge FBO handling must preserve these; `cd web && npm test`
195/195; `git diff --check` 0; `scene.wasm` SHA-256
`6543e22b...` unchanged.

## Scratch evidence

`/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/fbo_upscale/`:
`probe.mjs` + analyze scripts, `base*_events.json`,
`proto*_events.json`, canvas PNGs named in the tables above,
`bridge_proto.patch`, `npmtest_*.log`, `sharpness.py` output.
Not committed.
