# W1.7 G1 graphics fix attempt — DPR-aware canvas backing store: BLOCKED (no safe change)

Status of this item after this investigation: **BLOCKED**. No source change
was kept. This does not close or weaken the W1.7 visual acceptance gate
(see `AUDIT_W1_7_GRAPHICS_FIDELITY.md`, which remains BLOCKED on approved
references).

## Claim

**No safe DPR-aware backing-store fix exists within
`web/translated/index.html` / `web/translated/run_v2.mjs` alone.**
Enlarging the canvas backing store from the fixed 1920x1080 changes the
guest EGL surface size, and the guest renders its UI (and hit-tests input)
in fixed absolute 1920x1080 pixels, anchored top/right. At a DPR-2 surface
(3760x2116) the menu UI therefore shrinks to roughly half its relative
size and the historically valid normalized PLAY click lands on CUSTOMISE
instead. Decoupling the guest-reported surface (1920x1080) from the
backing store does not help: the guest viewport still follows the EGL
drawing-buffer size and the UI shrink is identical. A real fix needs
guest-UI scaling work outside the two files in scope for this task.

## Scope

- Code traced: `web/translated/index.html`, `web/translated/run_v2.mjs`,
  `wasm_translator/scene_runtime.mjs`, `web/gles_bridge.js`,
  `wasm_translator/browser_shim_registry.mjs`, `web/input_bridge.js`,
  `web/translated/desktop_controls.mjs`.
- Headless Chrome only via `tools/cover/launch.mjs`
  `launch({headless:true})` (PB_PUPPETEER fallback
  `/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js`),
  each run <= 25 s, loopback server on 127.0.0.1:8053 (own server, killed
  afterwards; the pre-existing 8011 server pid 55279 was never touched).
- DPR 2 simulated with CDP
  `Emulation.setDeviceMetricsOverride` (1920x1080 CSS, deviceScaleFactor 2)
  applied before navigation; backing size is decided at boot under it.
- `wasm_translator/scene.wasm` SHA-256 verified before/after:
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`.

## How canvas, CSS, guest surface and viewport interact (traced)

- Markup: `index.html` canvas `width=1920 height=1080`, CSS
  `max-width:100%; height:auto`. CSS box at a 1920 viewport measures
  1882x1059.5 (body padding + border) — a 0.980x compositor resample.
- `run_v2.mjs` creates the WebGL2 context on that canvas, then passes
  `width: canvas.width, height: canvas.height` both as runtime opts and
  as `bridgeOptions` to `createSceneRuntime`.
- `scene_runtime.mjs` forwards that size to (a) the guest lifecycle
  `onSurfaceChangedNative(surface, width, height, 1)`, (b) the platform
  shims (`ANativeWindow_getWidth/Height`), and (c) via
  `browser_shim_registry.mjs` the input bridge, whose `pointerFrom`
  clamps event coordinates to `0..width-1` / `0..height-1`.
- `run_v2.mjs` `pointerEvent()` maps DOM clicks by
  `canvas.width / rect.width`, i.e. into canvas-pixel coordinates.
  Desktop/gamepad contacts are instead authored in a hard-coded
  1920x1080 game space (`desktop_controls.mjs` `SURFACE`).
- The GLES bridge reports/uses the EGL surface size from
  `gl.drawingBufferWidth/Height` (`realSurfaceSize()`), falling back to
  the bridgeOptions size only if the buffer is 0.
- Measured guest viewports at baseline (probe wrapping
  `WebGL2RenderingContext.prototype.viewport`, observational only):
  exactly two unique values, `[0,0,1920,1080]` (default framebuffer) and
  `[0,0,731,411]` (a secondary/post FBO at ~0.381x). Nothing in the guest
  is resized by CSS; only the backing-store size matters.

## Evidence

Scratch (not committed):
`/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/audit_graphics_fix/`
(`probe.mjs`, `final_*.json`, `postrevert_*.json`, PNGs below).

### Baseline (current code, unchanged)

- DPR 1 and simulated DPR 2: backing 1920x1080, CSS 1882x1059.5,
  `drawingBuffer [1920,1080]`, viewports `1920x1080` + `731x411`.
- Post-revert DPR 2 rerun: presents 424, boot `BOOT OK`, pageerrors [],
  console errors [], `firstFailure: null`, wasmSha256 as above.
- Menu text bands (bright-pixel rows, right 30% of frame, PIL): PLAY
  y-fraction 0.062-0.142, CUSTOMISE 0.164-0.265, OPTIONS 0.269-0.355,
  EXTRAS 0.376-0.450, HELP 0.481-0.552. Text block x 1416-1873 px
  (457 px wide, right margin 47 px). The normalized PLAY click
  (1740,104 in 1920-space) opened the PLAY submenu (Campaign/Story/...).

### Trial A — coupled DPR backing (temporary edit, reverted)

Backing set before `getContext` to `max(1920, even(clientWidth *
min(dpr,2)))` x 16:9, giving 3760x2116 at DPR 2 / 1920 viewport
(unchanged at DPR 1). Runtime/bridge/input all received the same size.

- Guest viewports scaled exactly: `[0,0,3760,2116]` + `[0,0,1432,806]`
  (1432/3760 = 0.381, same ratio as baseline). Presents 442 (> 25),
  `BOOT OK`, zero pageerrors/console errors, `firstFailure: null`. The
  3D world is full-bleed at 3760x2116 — the resize itself does not crop.
- **But the guest UI does not scale with the surface.** Measured menu
  bands at DPR 2: PLAY 0.032-0.076, then bands merging into
  0.086-0.293 (HELP centre ~0.27 vs 0.516 at baseline). Text block
  x 3208-3713 px (505 px wide, right margin again 47 px). I.e. the guest
  lays out UI in fixed absolute pixels (~1920-space), anchored
  top/right, independent of surface size. Displayed in the same
  1882 CSS px box, every menu label renders at ~half its baseline CSS
  size — a visible presentation regression, not a sharpness fix.
- **Input hit zones break correspondingly:** the same normalized PLAY
  click that opened the PLAY submenu at DPR 1 opened the CUSTOMISE
  submenu (BODY/HEAD/CLOTHING/...) at DPR 2
  (`final_dpr2_submenu_canvas.png` vs `final_dpr1_submenu_element.png`).

### Trial B — decoupled (temporary edit, reverted)

Backing 3760x2116, but runtime opts / bridgeOptions told the guest
1920x1080.

- Guest viewport still `[0,0,3760,2116]` + `[0,0,1432,806]`: the
  viewport (and EGL surface size) follows the drawing buffer, not the
  reported 1920 surface. Menu band fractions and text-block pixels are
  identical to Trial A (PLAY 0.032-0.076; x 3208-3713, margin 47 px).
- The normalized menu click no longer transitioned the menu at all
  (submenu capture is still the main menu).
- Conclusion: there is no combination of (backing, reported surface)
  within these two files that both fills a DPR-2 backing store and
  preserves the guest's absolute-pixel UI layout and hit zones.
  Any scale factor other than 1.0 shrinks the UI by that factor in CSS
  terms (or, decoupled, additionally mis-clamps input in the bridge).

### Mid-session resize

Also unsafe, independent of the above: `onSurfaceChangedNative` is only
issued during the boot lifecycle in `scene_runtime.mjs`; there is no
runtime API to re-notify the guest of a new surface. Assigning
`canvas.width` mid-session clears the WebGL drawing buffer under
already-created guest viewports/FBOs sized for the old surface. So even
the "resize" half of a DPR handler cannot be implemented safely from
`run_v2.mjs` alone.

### Key screenshots (canvas `toDataURL` = true backing store)

| File | Size | SHA-256 |
|---|---|---|
| `final_dpr1_menu_canvas.png` (Trial A code, DPR 1 = baseline size) | 1920x1080 | `b7e4c3f3fc0f6a37ffb3b0ea5903f8e82697358e2056892efa6fbbdba8d573ab` |
| `final_dpr2_menu_canvas.png` (Trial A, DPR 2) | 3760x2116 | `0929fc2700da66709d56d7d3fd4a5d013f1c5d8d16c9ef0a8beee639a343c2b6` |
| `final_dpr1_submenu_element.png` (Trial A, DPR 1 PLAY click) | 1882x1060 | `c866b2cd9b9f54e1c17fb3186a21e6e5b4d6b019101554c36c09f1c918081ba6` |
| `final_dpr2_submenu_canvas.png` (Trial A, DPR 2 PLAY click -> CUSTOMISE) | 3760x2116 | `da14675d862f34c677c261e13c6ff5d080ac234fb925fd2a6e7071900a045abe` |
| `trialB_dpr2_menu_canvas.png` (Trial B, DPR 2) | 3760x2116 | `dd564968dc20ee0e4fa1531607728cf36322f83c55638ebe47dd733fad3bf8fa` |
| `postrevert_dpr2_menu_canvas.png` (final shipped code, DPR 2) | 1920x1080 | `6bc4cf764c3c54bf99b3e9f97f444af1ccb6634d0264d742243726ca3b96444f` |

All trial edits were reverted; `web/translated/index.html` is untouched
and `web/translated/run_v2.mjs` diff contains only the pre-existing
uncommitted changes that were present before this investigation
(context-loss/music handlers, 64 insertions, none of them from here).

## Commands run

- Baseline/Trial A/Trial B/post-revert probes (each <= ~16 s of browser
  time): `PB_PUPPETEER=.../puppeteer-core.js TAG=<tag> DPR=<1|2> PORT=8053
  timeout 30 node .../audit_graphics_fix/probe.mjs`, served by own
  `python3 -m http.server 8053` (killed by pidfile afterwards; 8011
  pid 55279 verified still running, HTTP 200, after).
- `cd web && npm test` -> exit 0, `tests 195 / pass 195 / fail 0`
  (log: scratch `npm_test.log`), run on the final reverted tree.
- `git diff --check` -> exit 0.
- `shasum -a 256 wasm_translator/scene.wasm` ->
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`.

## Limitations

- Headless Chrome on this Mac only; DPR 2 is CDP-emulated, not a real
  Retina panel. (In the probe, CDP devicePixelRatio reads back as 1
  after the first synthetic mouse click — puppeteer's mouse session
  resets the override — but the backing store and guest viewport are
  decided at boot under DPR 2 and are recorded before any click, and
  all canvas captures are true backing-store pixels, so the layout
  measurements are unaffected.)
- Menu flyby camera states differ between captures; band fractions were
  measured on the right-hand text block only, which does not depend on
  the flyby. Mean-luma figures are descriptive, not parity metrics.
- Gameplay (match) at a >1920 surface was not driven to completion in
  these <=25 s runs; the block is already established at the menu,
  which is sufficient to reject the change. WASD/gamepad contact
  scaling at DPR > 1 was likewise not validated (a wrapper was drafted
  for Trial A and reverted with it).
- This evidence does not prove the guest would behave this way on a
  real Android device at a 2160p-class surface; it proves the behaviour
  of this port's guest surface/EGL/reporting path, which is what a
  browser backing-store change would actually exercise.

## Regression gate

Any future attempt at G1 must pass, headlessly at DPR 1 **and**
simulated DPR 2 (CDP `Emulation.setDeviceMetricsOverride`):

1. Boot `BOOT OK`, presents > 25, zero pageerrors, `firstFailure: null`.
2. Menu text-band fractions and text-block pixel width matching the
   DPR 1 baseline above within a few percent (PLAY 0.062-0.142,
   HELP 0.481-0.552, block width ~457 px at 1920 CSS), i.e. the guest
   UI must be made to scale with the surface — expected to require
   changes in the guest surface reporting / bridge / input layers
   beyond `index.html`/`run_v2.mjs`, plus a mid-session resize story.
3. The normalized PLAY click (1740,104) opens the PLAY submenu at both
   DPRs, and the menu->match route still completes.
4. `cd web && npm test` 195/195 and `git diff --check` exit 0.

Until then the shipped presentation stays exactly as audited in
`AUDIT_W1_7_GRAPHICS_FIDELITY.md` G1: fixed 1920x1080 backing store,
CSS `max-width:100%; height:auto`, with the known 0.980x resample at a
1920 CSS viewport and compositor upscale on Retina displays. W1.7
remains BLOCKED (approved references still absent); nothing here
weakens that gate.
