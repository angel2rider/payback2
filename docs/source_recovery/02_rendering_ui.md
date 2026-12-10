# Rendering + UI — clean-room behavioural specification

Status: specification from static analysis of existing verification records
only. No browser, window, or device was launched for this document, and no
original code, shader body, or asset text is reproduced here beyond short
evidence identifiers (sampler/attribute names, constants, phrase ids).

## 0. Evidence base and limits

- Primary records: `docs/verification/GRAPHICS_UI_SCALING_LANDING.md`,
  `docs/verification/GRAPHICS_FBO_UPSCALE.md`,
  `docs/verification/GRAPHICS_TEXTURE_VARIANTS.md`.
- Supporting records: `docs/reference/FEATURE_INVENTORY.md` §1.1–§2 (phrase
  system, menu tables), `docs/verification/AUDIT_W1_7_GRAPHICS_FIDELITY.md`
  (fog/lighting/post observation), bridge forwarding in `web/gles_bridge.js`.
- Those runtime records are headless Chrome (CDP-emulated DPR) on one Mac;
  there is still no approved Android pixel reference (W1.7 remains BLOCKED in
  the source records). Behaviour below is therefore "what the shipped guest
  observably does", argued from guest call censuses, not pixel-identical
  parity with a handset.

## 1. GL surface, viewport and FBO model

### 1.1 Host surface (port-side landing, Variant B)

- Backing store is sized **once at boot**: CSS size × min(devicePixelRatio, 2),
  with a 1920×1080 floor, 16:9 preserved, even dimensions
  (`GRAPHICS_UI_SCALING_LANDING.md`, Changes §3; `web/translated/index.html`
  boot block). There is deliberately **no mid-session resize handler**: the
  guest has no runtime surface-renotify path, so a resize or display-DPR
  change keeps the boot backing store until reload.
- Narrow windows below the floor still render at 1920×1080 backing and are
  only CSS-shrunk for display (no crop, no stretch).

### 1.2 Density / UI-scale law

The guest lays UI out at a *logical* resolution derived from the backing
width and a density (scale) reported by the host JNI shim:

- **Law:** `density = 2.625 × backingWidth / 1920`, used only when no
  explicit density is configured; an explicit host value still wins
  (`GRAPHICS_UI_SCALING_LANDING.md`, Changes §1–2).
- Anchor points: 1920 backing → 2.625; 3760 backing → 5.140625.
- Consequence: logical size = backing ÷ density is **constant**
  (≈731×411) at both anchor points. That constant is the key to §1.3.
- Pointer hit-testing must scale by `canvas.width / rect.width` (and the
  height analogue); the landing record's click route proves menu hit tests
  land on the intended row at both DPR 1 and emulated DPR 2 only under this
  law. With a fixed 2.625 at 3760 backing, clicks hit the wrong row
  (CUSTOMISE instead of PLAY) — that failure is what Variant B fixes.

### 1.3 Framebuffers and viewports (guest behaviour)

Measured census (`GRAPHICS_FBO_UPSCALE.md` §1):

- **Exactly one secondary FBO.** Its colour attachment is a single texture
  allocated **once**, power-of-two sized: 2048×2048 at 1920 backing,
  4096×4096 at 3760 backing (guest allocates `GL_RGB`, null pixels). Its
  depth attachment is a same-size `DEPTH_COMPONENT24` renderbuffer. There
  is no small (e.g. 731×411) allocation anywhere.
- **Default framebuffer** carries all UI/HUD drawing, always at the full
  backing viewport (1920×1080 or 3760×2116 in the two measured configs).
- **Secondary-FBO viewport is phase-dependent:**
  - welcome / main-menu flyby phase: logical size, 731×411, at *both*
    backings (it is backing ÷ density, §1.2);
  - gameplay phase: full backing size.
- The guest never blits, never reads pixels back, never uses scissor or
  multisample renderbuffer storage for this target, and never queries the
  attachment sizes back. A clean-room renderer may therefore rebuild the
  target freely **provided** it reproduces the viewport phases, the
  oversized allocation, and the present-pass UV subrect (§1.4).
- Bridge role in the current port is pure forwarding: FBO bind
  (`web/gles_bridge.js:1093`), `framebufferTexture2D` (:1100-1106),
  `renderbufferStorage` (:1107-1110), `viewport` passthrough (:1123).
  A prototype that scaled the FBO viewport in the bridge was measured and
  **reverted**: in gameplay it is a no-op (already full-backing), and in the
  menu it deterministically crops the flyby, because the present UVs still
  select the old subrect. **Rule for a clean-room renderer: never scale a
  viewport without also scaling the sampling UVs.**

### 1.4 Present pass (how the FBO texture reaches the screen)

- One indexed/non-indexed triangle draw per frame onto the default
  framebuffer, 1152 vertices, from a **per-frame rebuilt dynamic buffer**
  (27648 bytes = 1152 × stride 24). Layout: position (f32×2 @0), source UV
  (s16×2 @8), dirt UV (s16×2 @12), source colour (ubyte×4 @16), dirt colour
  (ubyte×4 @20). Positions tile the unit square as a 12×16 grid
  (96 quads × 6 verts).
- The vertex stage multiplies the supplied UVs by 2.0 (same for source,
  dirt and CRT coordinates), so the s16 UVs encode roughly [-1, 1].
- **Subrect rule:** the source-UV maxima equal `viewport ÷ textureSize`
  exactly (e.g. menu @1920: 731/2048 ≈ 0.3569 in x; gameplay @3760:
  3760/4096 = 0.9180). The guest renders into a subrect of an oversized
  power-of-two texture and presents exactly that subrect. Any renderer that
  allocates an exact-size target must present the full texture instead —
  visually equivalent, but it is a *different* internal shape; the
  observable contract is only: sampled region = rendered region, no crop,
  no stretch.
- There are no texel-size/resolution uniforms in the present programs
  (census: transforms, colours, sampler-unit selects only).

## 2. Menu / UI renderer

### 2.1 Screen record format

UI screens are static arrays of **24-byte records** in the guest's
read-only data (`FEATURE_INVENTORY.md` §1.2):

- Fields: five further u32s after the first two are conventionally named
  `{u32 kind, u32 phraseId, u32 f2, u32 f3, u32 f4, u32 f5}` in the
  inventory. Only `kind` and `phraseId` semantics are established (below);
  `f2..f5` are per-kind payloads whose meaning is **not** resolved
  statically (see §7).
- Termination: a record with `kind == 1`.
- Established kind meanings: 0 = screen title, 2 = submenu link,
  38 = cycling setting, 43 = slider, 34 = confirm prompt, 35 = help-text
  body. Additional kinds occur in the tables with context-only meaning:
  20 (campaign entry), 19 (story level rows), 3/4 (play-submenu entries),
  27 (multiplayer variant), 12 (non-text damage-falloff slots in weapon
  tables — explicitly *not* display text), 37 (a graphics-table row).
  A clean-room implementation must treat the kind set as open: unknown
  kinds should be preserved/skipped, never rendered as text blindly.
- A shared confirm dialog is referenced from many screens (one phrase id
  for the prompt, two for the affirmative/negative answers) — implement
  once, reuse everywhere.

### 2.2 Screen inventory (structure only; phrase ids in the inventory)

From `FEATURE_INVENTORY.md` §2 (phrase ids and table addresses there;
labels are the inventory's, paraphrased here by role):

- **Main menu:** header row + 5 link rows, no title.
- **Play submenu:** titled screen, 5 entries mixing in-scope local routes
  (campaign, story, custom) with degraded online routes (multiplayer,
  challenges) that a clean-room local build may stub at the same seams.
- **Story:** level-select table, 6 rows.
- **Campaign:** entry is a table row, but the progression screen itself is
  code-driven — no static table was found. Expect dynamic construction.
- **Custom (match setup):** 9 per-mode options tables share fields such as
  opponents/team size, kill/time/target limits, route/reverse/traffic,
  AI difficulty, cops and weapons. The mode→table assignment is by table
  order and was not proven; verify before wiring.
- **Customise:** hub linking to detail tables for body (12 sliders),
  head/face (with sub-tables), clothing (5 categories) and weapons
  (per-weapon appearance/damage tables). Weapon rows include the non-text
  kind-12 slots noted above.
- **Options:** hub with 5 rows (controls, graphics, camera, a cycling
  music-playlist row, a cycling speed-units row). Detail screens:
  - *Controls:* **two parallel table sets** exist (likely per input
    scheme); which set a given host shows is not proven statically.
  - *Graphics:* two tables, 4 settings each (automatic, resolution %,
    shader quality, draw distance) plus a kind-37 row. What each setting
    actually changes in the renderer is **not** mapped in the records —
    a clean-room renderer must define this mapping itself (§7).
  - *Camera:* two tables, 3 rows (on-foot, in-vehicle, height).
- **Extras:** code-built screen; no static table exists in the scanned
  region. Neighbouring tables (credits, reset, privacy) are static.
- **Help:** hub plus several static body-text tables; one variant hub
  differs by a single row.
- **In-match lifecycle:** pause, end-match (with confirm), results,
  replay-complete and playing-time dialogs, all table-driven.

### 2.3 Layout and scale behaviour (measured)

- Menu text occupies the right-hand portion of the frame: the text block
  is ≈0.24 of frame width at both DPR 1 and DPR 2 under the §1.2 law, and
  the four text-band y-fractions (bright-pixel bands in the right 30%) are
  identical between the two densities. Width in backing pixels roughly
  doubles (460px → 899px) — i.e. UI source resolution genuinely scales
  with backing, it is not upscaled.
- UI/HUD is drawn on the default framebuffer at backing resolution
  (§1.3), over the flyby/gameplay world presented through §1.4. This layer
  split is observable and should be kept: blur in the world layer must
  never soften the text layer, and vice versa.
- Boot-time-only sizing (§1.1) is a guest limitation, not a law to copy
  blindly: a clean-room renderer *may* support live resize, but then it
  must re-derive density by the §1.2 law from the new backing width and
  re-allocate/re-subrect the §1.3 target coherently, or layout/hit-testing
  will drift exactly as the pre-fix build did.

### 2.4 Phrase system (localisation)

Behavioural contract from `FEATURE_INVENTORY.md` §1.1 (file formats are
LZMA-alone streams in the asset tree; a clean-room build should decode the
same three logical tables, whatever its container):

- Three logical components: one NUL-separated text blob holding all
  languages' strings, and two u32 offset tables (main range and level
  range), each with **5 language banks** (de, en, es, fr, it in that
  order; English is bank 1).
- Lookup by phrase id branches on id range: low ids use the level table,
  mid ids use the main table, a high band is forwarded to a separate level
  path, and ids outside all bands take an unsupported path. An empty slot
  (all-ones offset) falls back to the English bank. English coverage is
  partial: 1917 of 2650 slots are non-empty — missing text is normal and
  must render as empty, not crash.
- The guest resolves a phrase per display need and also pushes resolved
  phrases to its Java layer (a store-by-id hook). A clean-room renderer
  with no Java layer can drop the push, but should keep id-based lookup:
  every menu record references text **by id** (§2.1), so the whole screen
  graph is language-independent until render time.
- No shaping/layout spec exists in the records: line breaking, alignment,
  and scrolling for help bodies (kind 35) must be reverse-engineered or
  designed fresh (§7).

### 2.5 Glyph system

- Text is rendered from **glyph atlas textures** (AMCT, §4), in two size
  classes with High/Low variants each (both variant names exist in the
  guest binary). Measured selection: the guest picks the **High** small
  atlas (2048×1024-class, 478,530 bytes) over its Low sibling
  (1024×512-class, 173,091 bytes) under the port's synthetic GL strings,
  at both DPR 1 and DPR 2 (`GRAPHICS_TEXTURE_VARIANTS.md` §1–2). The
  large-atlas variant was not exercised by the measured route.
- The High/Low predicate itself was **not isolated** — only its outcome
  under three string profiles (all High). An Adreno-class vendor/renderer
  spoof changed nothing observable anywhere (§4.3). A clean-room renderer
  should therefore: ship/select High by default, and treat any Low
  selection as a memory/profile optimisation that must be re-derived
  empirically, not assumed.
- Glyph metrics (advance, atlas UVs per codepoint) live inside/by the
  atlas assets; their exact encoding is not documented in the records
  (§7). This is the largest single unknown in the UI stack.

## 3. Post passes and in-shader effects (observed)

### 3.1 Full-screen present programs (two variants)

- **Gameplay post:** samples the world texture (unit 0, the §1.3 FBO
  colour) and a **dirt/grime texture**, using the per-vertex source/dirt
  UVs and colours of §1.4. Visually: a vignette-like dirt overlay whose
  strength/position can vary per quad (per-vertex colours exist precisely
  to modulate it).
- **Menu post:** additionally samples a **CRT texture**; observed behaviour
  is a CRT multiply plus a per-channel clamp that dims the picture
  (bright parts capped), with an orange/blue colour mix. Captures show
  scanline/vignette character in menus and noticeably darker overall
  levels — this is the guest's own shading, not a port defect
  (`AUDIT_W1_7_GRAPHICS_FIDELITY.md`).
- The ×2.0 UV scaling in the vertex stage (§1.4) applies to all three
  samplers' coordinates in the menu variant.
- A colour grade present in the gameplay post source is **commented out**
  in the original and must stay off; likewise there is no gamma
  correction or filmic tone mapping in the original path (explicit
  comments say the pipeline is not gamma-correct). A clean-room renderer
  that enables sRGB output will *diverge* from the look. Match by
  presenting authored values unchanged.

### 3.2 Fog and lighting (in-shader, not post)

- Fog is **per-fragment inside world shaders**, not a fullscreen pass:
  each fragment blends its colour toward a fog colour uniform by a
  factor derived from its alpha/coverage channel, giving distance
  falloff (blue-grey ground in captures). Fog uniforms appear in the
  majority of the 76 shader assets.
- Lighting is a **two-light + baked lightmap** scheme (a lightmap texture
  plus per-light colour/direction uniforms). There are **no shadow-map
  shaders** in the asset set and no dynamic shadow pass to reproduce;
  shadows in the look are baked into textures/lightmaps.

### 3.3 What is *not* happening

No blit/readback composition, no multisampled resolve, no extra
intermediate passes beyond the one secondary FBO (§1.3). The whole
post stack is: world → FBO subrect → one present draw (source + dirt,
+ CRT in menus), with fog/lighting already applied in the world shaders.

## 4. Texture pipeline

### 4.1 Container and upload path

- Textures ship as **AMCT** files whose headers are self-describing
  (dimensions and mip chain declared in-file; the guest loader simply
  uploads larger chains when given larger files — proven by the HQ-serving
  probe, §4.3). A clean-room loader must parse the same header semantics:
  level-0 size, per-level sizes, and compressed payload per level.
- Upload route measured: `compressedTexImage2D` with **ETC1** payloads,
  full mip chains uploaded level by level (a 2048-class texture uploads
  12 levels down to 1×1; 280 compressed uploads on the measured
  boot→match route). The port bridge forwards this to the host ETC2 GPU
  path when available and falls back to a CPU ETC1 decode to RGB
  otherwise (`web/gles_bridge.js:643-668`); both paths are
  guest-faithful. A clean-room renderer needs an ETC1 decoder if its GPU
  path lacks ETC2, or must transcode at asset-build time.
- `generateMipmap` is called **once** on the measured route: mip chains
  are precomputed in the files, not generated at runtime. Do not
  regenerate mips from level 0 (filtering/compression artefacts differ).

### 4.2 Filtering (guest-set, bridge-faithful)

Census over 51 textures, identical at both DPRs
(`GRAPHICS_TEXTURE_VARIANTS.md` §3):

- Magnification: LINEAR everywhere (51/51). No NEAREST anywhere.
- Minification: LINEAR_MIPMAP_LINEAR for 31 textures (the mip-chained
  ones), plain LINEAR for 20 (single-level textures).
- Wrap modes are set per-texture by the guest (49 S + 49 T calls); the
  bridge forwards `texParameteri` verbatim (`web/gles_bridge.js:1096-1099`).
- **Anisotropy is never set**, even though the host may expose it.
- Consequence: the soft close-range look is original behaviour
  (base-resolution texture + LINEAR magnification). Sharpening filters
  would diverge from the shipped look.

### 4.3 Base vs HQ variants — the guest never selects HQ

- HQ siblings exist in the asset tree/manifest for many base textures
  (4096-class where base is 2048-class; roughly 2–4× the bytes). All 841
  manifest entries are prefetched/registered, but:
  - the byte sequence for the HQ suffix occurs **zero times** in both the
    native guest binary and the translated module; no asset text file
    references it either;
  - the guest's string table names only base paths;
  - spoofing Quality-class GL vendor/renderer strings changed **nothing**:
    identical read set (35 AMCT paths, 9,771,649 bytes), identical upload
    histogram, identical filter census (`GRAPHICS_TEXTURE_VARIANTS.md` §4).
- Measured base level-0 histogram at match entry: 2048×2048 ×13,
  512×512 ×9, 1024×1024 ×2, 256×256 ×2, 128×128 ×3, 32×32 ×1. This set is
  **independent of surface size** between 1080p and 2116p backing.
- Serving HQ bytes under base names works mechanically (headers are
  self-describing): 22,015,289 bytes read (×2.25), twelve 4096×4096
  level-0 uploads, sane frames — but it is a **host-side deviation** from
  the shipped guest (which requests only base names on the original
  device too), costs roughly +96 MB GPU memory for the twelve largest
  chains alone, and was **not landed**. A clean-room renderer must
  default to base names to match the original look; HQ is an explicit,
  opt-in quality deviation with the measured costs above.
- The only name-selected variant branch that exists is the glyph
  High/Low choice (§2.5), and it already resolves to High.

## 5. What a clean-room renderer must implement (checklist)

In dependency order:

1. **Surface + density:** boot-time backing sizing with the §1.2 law
   (explicit density override wins); logical size derived as
   backing ÷ density; pointer mapping scaled by backing/CSS ratio.
2. **World target:** one oversized power-of-two render target (or an
   exact-size equivalent), depth renderbuffer, no MSAA/blit/readback.
   Menu-flyby viewport at logical size; gameplay viewport at backing
   size; present exactly the rendered subrect (UV maxima =
   viewport/textureSize) or the full target if exact-size.
3. **Present pass:** 12×16 grid, per-frame dynamic vertex buffer with
   the §1.4 attribute layout (or a shader-equivalent), dirt texture
   sampling with per-vertex modulation; menu variant adds CRT texture,
   CRT multiply and the dimming clamp. No gamma/sRGB conversion, no
   filmic tonemap, no extra grade.
4. **World shading contracts:** in-shader fog blend toward a fog-colour
   uniform; two-light + baked-lightmap lighting; no shadow pass.
5. **UI layer:** default-framebuffer drawing at backing resolution,
   screens built from 24-byte records (§2.1) with kind dispatch,
   shared confirm dialog, sliders/cycling controls, help bodies with
   own wrapping/scrolling design (§7).
6. **Text:** phrase-id lookup over 5 banks with English fallback and
   empty-slot tolerance (§2.4); glyph-atlas rendering selected High by
   default (§2.5), metrics decoded from the atlas assets (§7).
7. **Textures:** AMCT (or transcoded-equivalent) loading with
   precomputed mip chains uploaded intact; ETC1 decode/transcode path;
   guest filter state (LINEAR mag, mipmap-linear min for chained,
   LINEAR for single-level, per-texture wrap, no anisotropy); base
   paths by default, HQ only as an explicit opt-in deviation (§4.3).
8. **Bridge discipline (if a host-API bridge is used):** forward GL
   state verbatim; never transform viewports/FBOs without matching UV
   transforms; capability strings must keep the glyph branch resolving
   to High (regression gate, §7).

## 6. Complexity assessment

- **Surface/FBO/present:** low–moderate. The model is fully measured
  (§1); the only trap is the subrect/UV coupling, which is now explicit.
- **Post + fog/lighting:** moderate. Two present variants and in-shader
  fog/two-light contracts are observed behaviourally; exact dirt/CRT
  texture contents and per-frame colour/UV animation curves are not
  characterised (§7), so a pixel-faithful match needs asset-level study
  of those two textures and the grid attribute generation.
- **Menu record system:** moderate. Record format and screen graph are
  inventoried (§2.2); effort concentrates in the code-driven screens
  (campaign progression, extras) and in per-kind widget behaviour for
  the kinds whose payload fields are unresolved.
- **Phrase system:** low. Tables, banks, fallback and ranges are pinned
  (§2.4); it is a pure data lookup.
- **Glyph system:** moderate–hard, and the critical path for UI
  fidelity. Atlas selection is known; metric encoding, shaping and
  layout rules are not (§7).
- **Textures:** moderate. AMCT/ETC1/mip/filter behaviour is censused
  (§4); remaining work is a correct ETC1 decode (or build-time
  transcode) and per-texture wrap-state fidelity during import.

## 7. Unknowns and risks

1. `f2..f5` payload semantics per menu kind, and the full kind
   enumeration (several kinds are context-only). Slider/cycling widget
   behaviour (ranges, steps, persistence keys) hangs off these fields.
2. Code-driven screens: campaign progression and extras have no static
   tables; their construction logic must be traced in code or designed.
3. Which of the duplicated Controls/Graphics/Camera table sets a host
   actually shows, and what the graphics settings (automatic, resolution
   %, shader quality, draw distance) concretely change in the renderer.
4. Glyph atlas metric encoding, codepoint coverage per atlas class,
   kerning/shaping, line wrap and help-body scrolling; the large-atlas
   High/Low predicate (never exercised in the measured route) and the
   small-atlas predicate (outcome known, predicate not isolated).
5. Dirt and CRT texture generation/content and how their per-vertex
   UVs/colours are animated per frame; exact fog factor curve beyond
   "blend by coverage channel"; menu-flyby camera path (affects only
   backdrop content, not the UI contract).
6. Real-device behaviour: all measurements are headless-emulated; the
   original APK's Java layer (not in this repo) could in principle
   substitute assets (e.g. HQ) on device — no in-repo evidence of such a
   layer exists, but it is outside the shipped native guest and outside
   this specification. Live-resize behaviour on the original activity
   path is likewise unrecorded.
7. Phrase-id bands outside the mapped ranges (gaps between level, main
   and forwarded bands) and any ids the current build resolves
   dynamically rather than from tables.

### Regression gates (from the source records)

- UI scaling: DPR 1 and emulated DPR 2 boots show density 2.625 / 5.140625,
  identical menu band fractions, correct PLAY/OPTIONS row hits, full-bleed
  gameplay at backing viewport (`GRAPHICS_UI_SCALING_LANDING.md`).
- FBO: attachment 2048²/4096², menu viewport 731×411, gameplay viewport =
  backing, present UV maxima = viewport/textureSize, zero
  blits/readbacks/size-queries (`GRAPHICS_FBO_UPSCALE.md`).
- Textures: 35 AMCT paths / 9,771,649 bytes, zero HQ reads, small glyph
  atlas = High, filter census as §4.2, one `generateMipmap` total
  (`GRAPHICS_TEXTURE_VARIANTS.md`).
