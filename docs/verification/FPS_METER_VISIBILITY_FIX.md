# FPS meter visibility, WASD scaling, and real-GPU lag defaults — 2026-12-10

Status: `PASS (SCOPED)` for the headless gates below. Real-window FPS and
real-GPU lag relief are **not proven** by headless runs (see Limitations);
the user hard-reload check at the end is the adjudicator for those.

## Claim

After a real-window report ("no fps counter, extremely laggy, controls not
working") following the FPS governor meter, WASD fix, and HQ auto-on:
(1) the FPS meter is now on by default in a fixed, always-visible HUD;
(2) WASD/gamepad virtual contacts are rescaled from their fixed 1920x1080
reference coordinates to the actual canvas backing, so steering lands on
the guest D-pad at any backing size; (3) HQ textures are param-only
(`?hqTextures=1`), and WebGL antialias defaults off (`?aa=1` opts in).

## Served-bytes verdict (:8011, GET-only, server untouched)

- `curl -D - http://127.0.0.1:8011/web/translated/run_v2.mjs` and
  `index.html`: served SHA-256 identical to disk
  (`run_v2.mjs da2e20bf...`, `index.html 7a5e6a63...`, pre-fix hashes);
  markers `FPS_METER`/`HQ_AUTO`/`pendingResScale` present. The :8011
  server (pid 86888, `python3 -m http.server 8011`) serves the repo root
  correctly — wrong-root ruled out.
- **But** headers are only `Last-Modified` (no `Cache-Control`/`Expires`):
  browsers may heuristically cache `run_v2.mjs`/`index.html` and keep
  serving the pre-fix module after an ordinary reload. Mitigation landed:
  the module URL is now versioned (`run_v2.mjs?v=fpshud1`, bump `v=` on
  future module changes), and the user instruction is a hard reload.

## Repro matrix (headless Chrome via `tools/cover/launch.mjs`
`launch({headless:true})`, own ports 8079-8089, <=25 s/run except the
first full-match pre-fix run at 28 s; probe in scratch
`/private/var/folders/.../T/opencode/fpsfix/probe.mjs`)

| Run | URL / arm | Meter | WASD (bridge oracle) | Pointer |
|---|---|---|---|---|
| pre plain | (none), backing 1920x1080 | `fpsMeter=null`; `#frames` text `presents: N` only, rect top=920 (below the 760px viewport) — invisible in practice | Δmotion +2, live `(194,655)`, cleared — OK at 1920 backing | click Δ+2 at governor CSS 0.55 (rect 684px) — OK |
| pre resScale | `?fps=1&resScale=0.55`, backing 1280x720 | meter text present but `#frames` still below fold (top=920, `inView=false`) | live contact **`(194,655)` unscaled**; correct scaled endpoint is `(129,437)` — guest D-pad miss at any backing != 1920x1080 | click Δ+2 — OK (rect recomputed per event) |
| post plain | (none) | HUD visible top-right, `FPS 50.8/s gap95 21.3ms ... 1920x1080 HQoff gov1 presents 180` (screenshot) | Δ+2 at `(194,655)`, cleared | Δ+2 |
| post DPR2 | (none) + CDP DSF=2, backing 2480x1396 | HUD visible, `HQoff`, `antialias=false` | Δ+2 at **`(251,847)`** = scaled `(194,655)` | — |
| post resScale | `?resScale=0.55` + match entry try 1 | HUD visible `1280x720 HQoff gov0.85` | Δ+2 at **`(129,437)`**, cleared; in-match | Δ+2 at CSS-stepped rect (1056px) |
| post fps=0 | `?fps=0&governor=0` | HUD `display:none`, `fpsMeter=null` (zero-cost path intact) | — | — |

Root causes found: meter was opt-in (`?fps=1`) *and* its only element sat
below the canvas fold; WASD contacts were emitted in fixed 1920x1080
coordinates while the guest input bridge is sized to the real backing
(pointer menu clicks were already correct — `rectOf()` is called per
event, no cached rect existed to fix); HQ auto-on (DPR>=1.5) and default
WebGL MSAA were the real-GPU lag suspects that headless SwiftShader
cannot measure.

## Changes (owned files only: `web/translated/run_v2.mjs`, `index.html`)

- `run_v2.mjs:69` `FPS_METER = QUERY.get("fps") !== "0"` (default ON;
  `?fps=0` hides HUD and, with governor off, skips the gap ring).
- `index.html:21-25,53` `#fpshud`: fixed top-right, `pointer-events:none`,
  green on dark; updated in the existing <=1 Hz (500 ms) presents block at
  `run_v2.mjs:610-614` with presents/s, gap p95/max, backing, HQ, gov step.
  Null-guarded so a stale cached `index.html` cannot break the module.
- `run_v2.mjs:1051-1058` (`desktopDispatch`): rescale virtual-contact
  x/y by `canvas.width/1920`, `canvas.height/1080` when backing differs.
  Single seam covering WASD and gamepad; WASD_INPUT_FIX tokens preserved.
- `run_v2.mjs:94-104` HQ param-only: `HQ_AUTO=false`,
  `HQ_TEXTURES = param === "1"` (`?hqTextures=0` still forces off).
  Tradeoff: loses the auto 4096px textures on capable desktops; gains
  startup/memory relief everywhere (headless HQ entry was ~2x slower).
- `run_v2.mjs:73,386` `antialias: QUERY.get("aa") === "1"` (default
  false; guest EGL requested 0 samples). Tradeoff: possible edge aliasing
  at native backing; `?aa=1` restores MSAA. `preserveDrawingBuffer:true`
  unchanged (no evidence against it).
- `index.html:93` module URL versioned `?v=fpshud1` (heuristic-cache bust).

## Gates (final tree, all exit 0)

    cd web && npm test                                    # 195 pass / 0 fail + loader
    node wasm_translator/test_lifecycle_recovery.mjs      # exit 0
    node wasm_translator/test_scene_save_roundtrip.mjs    # exit 0
    node wasm_translator/test_music_bridge.mjs            # exit 0
    node web/tests/test_input_wiring.js                   # exit 0
    git diff --check                                      # exit 0
    shasum -a 256 wasm_translator/scene.wasm              # 6543e22b...3189f unchanged
    node --check web/translated/run_v2.mjs                # ok

Post-fix headless runs above: BOOT OK, 0 page/console errors in every arm,
PLAY/OPTIONS route via `tools/cover/nav.mjs` `enterMatch` (try 1 at
`?resScale=0.55`), HUD screenshot at
`.../fpsfix/post_plain.png` (scratch, outside repo).

## Limitations

- Headless presents are not displayed FPS and SwiftShader is not the
  user's GPU: whether HQ-off + AA-off + governor CSS steps actually cure
  the real-window lag is proven only by the HUD numbers after hard reload
  (watch `gap95` in-match; if still >>25 ms, try `?resScale=0.7`).
- WASD oracle is bridge-accepted contact delivery at the scaled D-pad
  endpoint (same oracle as WASD_INPUT_FIX.md), not frame-by-frame car
  motion or physical-key feel.
- Governor behaviour unchanged (CSS step now, backing step next boot);
  its pending scale now also benefits from the WASD rescaling above.

## User check (exact URL, hard reload Cmd+Shift+R)

`http://127.0.0.1:8011/web/translated/index.html`

Expect the green FPS HUD top-right by default. Optional: `?fps=0` hides
it; `?hqTextures=1` re-enables HQ textures; `?aa=1` re-enables MSAA;
`?resScale=0.7` forces a smaller backing if the HUD still shows bad gaps.