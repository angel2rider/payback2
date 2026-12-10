# Graphics UI scaling landing — Variant B landed (runtime density ∝ backing width + boot-time DPR backing store): PASS (SCOPED)

## Claim

Variant B from `GRAPHICS_UI_SCALING_FIX.md` is landed in the repo tree:
the runtime reports screen density proportionally to the canvas backing
width (`density = 2.625 × backingWidth/1920`, only when no explicit
`jniConfig.density` is given), and `web/translated/index.html` sizes the
canvas backing store at boot to `CSS × min(devicePixelRatio,2)` with a
1920×1080 floor and 16:9 preserved. Headlessly at CDP-emulated DPR 2 the
guest UI scale reads 5.140625 at a 3760×2116 backing store, menu text-band
fractions match the DPR-1 baseline exactly, the PLAY click opens the PLAY
submenu (not CUSTOMISE), OPTIONS opens, a DPR-2 match enters and renders
full-bleed, and DPR 1 / narrow-window behaviour is unchanged (floor
1920×1080, CSS shrink only). Landing order was runtime first (a no-op at
1920 backing), index second, per the §3 spec in
`GRAPHICS_UI_SCALING_FIX.md`.

This does not close or weaken W1.7 (still BLOCKED on approved references).

## Scope

- Changed: `wasm_translator/scene_runtime.mjs` (2 lines, below) and
  `web/translated/index.html` (one boot-time script block, lines 50–65).
  `web/translated/run_v2.mjs` was read only, not edited by this task
  (its working-tree changes pre-date this landing). All pre-existing
  F3/FPS/lifecycle/music changes in `scene_runtime.mjs` were preserved.
- Guest binary untouched: `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  before and after (never rebuilt).
- Headless Chrome only via `tools/cover/launch.mjs`
  `launch({headless:true})` with
  `PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js`.
  Own ephemeral loopback servers on 8058–8062 (repo root), each killed by
  pidfile after its run; no on-screen window; Android device untouched.
- Probe:
  `/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/ui_scale_land/probe.mjs`
  (adapted from the scratch probe in `GRAPHICS_UI_SCALING_FIX.md`;
  screenshots + `*_events.json` in the same directory). DPR 2 via CDP
  `Emulation.setDeviceMetricsOverride` before navigation; backing is
  decided at boot under DPR 2 and captures are true backing-store pixels
  via `canvas.toDataURL()`. (Known quirk, as before: `devicePixelRatio`
  reads back 1 after the first synthetic mouse click.)
- Menu bands: PIL, bright pixels (luma>160), right 30% of frame, rows as
  y-fractions (same method as the scratch evidence; script `bands.py`
  beside the probe). Submenu identity verified visually from the PNGs.

## Changes landed

1. `wasm_translator/scene_runtime.mjs:921` — inserted before the
   `...(opts.jniConfig || {})` spread in the JNI shim config:
   `...(opts.jniConfig?.density === undefined ? { density: 2.625 * ((opts.width ?? 1920) / 1920) } : {}),`
   so an explicit `jniConfig.density` still wins.
2. `wasm_translator/scene_runtime.mjs:1944` — telemetry now reports the
   same effective value:
   `stats.jniDensity = opts.jniConfig?.density ?? 2.625 * ((opts.width ?? 1920) / 1920);`
3. `web/translated/index.html:50-65` — the exact boot-time script from
   `GRAPHICS_UI_SCALING_FIX.md` §2, placed after the `<canvas id="gl">`
   element (line 46) and before `<script type="module" src="run_v2.mjs">`
   (line 66): backing = CSS width × min(DPR,2), floor 1920, 16:9, even
   dimensions, no mid-session resize handler.

## Evidence

| Run (port) | Backing / CSS | Guest scale / jniDensity | Menu bands (y-frac) | Clicks | Presents / errors |
|---|---|---|---|---|---|
| DPR1 (8058) | 1920×1080 / 1882×1059.5 | 2.625 / 2.625 | 0.054–0.150, 0.163–0.356, 0.374–0.451, 0.481–0.552; block 1415–1874 (460px, 0.240w) | PLAY (1740,104) → PLAY submenu (CAMPAIGN/STORY/…) ✓ | 425, BOOT OK, 0 pageerrors, `firstFailure: null` |
| DPR2 (8059) | 3760×2116 / 1882×1060 | 5.140625 / 5.140625 | 0.054–0.150, 0.162–0.356, 0.373–0.450, 0.479–0.551; block 2773–3671 (899px, 0.239w) — identical fractions to DPR1/scratch VarB | PLAY (1740,104) → PLAY submenu ✓ (not CUSTOMISE) | 436, BOOT OK, 0 errors |
| DPR2 OPTIONS (8060) | 3760×2116 | 5.140625 | (menu as above) | OPTIONS (1648,339) → CONTROLS/GRAPHICS/CAMERA submenu ✓ | 428, BOOT OK, 0 errors |
| DPR2 gameplay (8061) | 3760×2116 | 5.140625 | — | PLAY route via `tools/cover/nav.mjs` sequence → match entered (guest count 127), presents 461→693→808 climbing | 838, BOOT OK, 0 errors |
| Narrow DPR2 900px (8062) | 1920×1080 (floor) / 862×485.75 CSS | 2.625 / 2.625 | 0.054–0.150, 0.163–0.357, 0.374–0.451, 0.481–0.552; block 460px | PLAY → PLAY submenu ✓; CSS shrink only, no crop | 413, BOOT OK, 0 errors |

Run wall times ≈13–15 s (gameplay ≈25.7 s including the 2 s settle).

Gameplay frame (`land_dpr2game_gameplay_canvas.png`, SHA-256
`f7464d3e…`): Brawl match intro — minimap top-left, Pistol/speed/
1st-of-16/timer top-right, HOW TO PLAY overlay centre — over a full-bleed
world, no crop or stretch. Guest viewports were exactly
`[0,0,3760,2116]` (1012 calls) plus the secondary FBO.

Screenshot SHA-256 (canvas PNGs, ui_scale_land/):
DPR1 menu `a97461e2…`, DPR1 PLAY submenu `45105d3c…`,
DPR2 menu `1dbb3d1b…`, DPR2 PLAY submenu `d1bf14d3…`,
DPR2 OPTIONS submenu `c3e1c9b9…`, DPR2 gameplay `f7464d3e…`,
narrow menu `37e30a91…`, narrow submenu `b9d726f1…`.

## Sharpness assessment (honest)

- Primary framebuffer viewport scales with the backing store
  (3760×2116 at DPR 2), and the guest UI is laid out from ~2× the backing
  pixels (menu block 899px vs 460px wide), so menu/HUD source resolution
  genuinely increases.
- The secondary FBO stays at logical 731×411 under proportional density —
  identical to the DPR-1 baseline (logical resolution is constant by
  design, backing ÷ density). Whatever pass that is gains no resolution
  from this landing, but it also does not regress vs baseline. A future
  sharpness audit should confirm which pass that FBO feeds before any
  further claim.

## Gates

- `cd web && npm test` → tests 195 / pass 195 / fail 0.
- `node wasm_translator/test_scene_save_roundtrip.mjs` → ALL PASS (4/4), exit 0.
- `node wasm_translator/test_music_bridge.mjs` → ALL PASS (8/8), exit 0.
- `node wasm_translator/test_lifecycle_recovery.mjs` → ALL PASS (8/8), exit 0.
- `node wasm_translator/validate_scene_boot.mjs` → exit 0.
- `git diff --check` → exit 0. `scene.wasm` SHA-256 unchanged (above).

## Limitations

- Headless Chrome on this Mac; DPR 2 is CDP-emulated, not a real Retina
  panel, and not a real Android device. This proves the port's
  guest-surface/density path, not on-device parity. W1.7 remains BLOCKED.
- Boot-time sizing only: no mid-session resize handler (by design — the
  guest has no runtime surface-renotify path). A window moved between
  displays of different DPR, or resized after boot, keeps its boot-time
  backing store until reload.
- Gameplay was verified at the match-intro settled frame (HOW TO PLAY
  overlay up); sustained driving/HUD-contact coordinates across a full
  match at DPR 2 were not exercised in these bounded runs. Menu
  hit-testing is proven at both DPRs; `run_v2.mjs` pointer mapping
  already scales by `canvas.width/rect.width`.
- Harnesses booting at a non-1920 width now receive proportional density
  by default (intended per the law in `GRAPHICS_UI_SCALING_FIX.md`
  §1/§3a); explicit `jniConfig.density` still wins.

## Regression gate

Headless at DPR 1 and CDP DPR 2 (1920×1080 viewport), via the probe above:

1. BOOT OK, presents climbing, zero pageerrors, `firstFailure: null`.
2. Backing 1920×1080 @DPR1 / 3760×2116 @DPR2; guest scale and
   `stats.jniDensity` 2.625 / 5.140625.
3. Menu band fractions match baseline (PLAY 0.054–0.150 … HELP
   0.479–0.552 by the §2 method); text-block width fraction ≈0.24 at both DPRs.
4. PLAY click opens the PLAY submenu and OPTIONS click opens OPTIONS at
   DPR 2; menu→match route completes at DPR 2.
5. `cd web && npm test` 195/195; node gates exit 0; `git diff --check`
   0; `scene.wasm` SHA-256 `6543e22b…` unchanged.