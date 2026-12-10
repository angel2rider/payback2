# WASD input fix — translated browser scene

Date: 2026-12-10
Scope: web/translated/index.html page (web/translated/run_v2.mjs) on headless Chrome via tools/cover/launch.mjs launch({headless:true}) (PB_PUPPETEER fallback to the MCP server-puppeteer puppeteer-core). Own ephemeral servers on ports 8063/8064 only; the user :8011 server (pid 86888) was not touched. Audio left ON (no ?audio=0) to match the report (UI clicks audible). localStorage cleared, match entered with tools/cover/nav.mjs enterMatch (tries=1, inMatch=true both runs).

## Claim

WASD and arrow keys steer (virtual D-pad contact reaches the guest input bridge) from body focus, canvas focus, after clicking Enable mouse + WASD, and after Esc exits pointer lock — i.e. without pointer lock — while pointer-lock aim/fire still works. Keyup and window blur clear the held contact.

## Root cause (verified, not assumed)

Keyboard listeners were already window-level, so focus (body/button/canvas) was never the blocker: with body focus KeyW reached runtime.dispatchKey. The blocker was gating: in forwardKey, WASD/arrows were translated to the virtual D-pad stick only when captureActive() (desktop controls enabled AND pointer lock on canvas AND document focused). Outside that state they were forwarded as raw Android key events (KeyW -> keyCode 51), which the in-match driving path ignores — it reads the touch D-pad contact. Pointer clicks worked because pointer dispatch is not gated that way, matching the clicking-noises / WASD-dead report.

## Before (port 8063, real puppeteer keyboard.down/up, ~900 ms holds)

- body focus, no lock, KeyW: bridge motion +0, no live guest pointer (liveKeys [51]), raw key +1 — FAIL
- body focus, no lock, ArrowUp: bridge motion +0, no live pointer (liveKeys [19]) — FAIL
- after Enable click (pointerLock=gl), KeyW: bridge motion +2, virtual id 4294967296 at (194,655) — OK (only working state)
- after Esc (lock released), KeyW: bridge motion +0 — FAIL
- after canvas click, no lock, KeyW/ArrowRight: bridge motion +0 — FAIL

Screenshot hashes changed in every state (animated scene), so screenshots were not used as the movement oracle; bridge/runtime input counters were.

## Fix (web/translated/run_v2.mjs only, plus test tokens)

- forwardKey: WASD/arrows now steer whenever the scene is presenting (provenance.presents > 0, not stopped/disposed, unmodified, target is not a text input), re-enabling desktop controls on demand. preventDefault on the steer path; keydown repeats ignored (contact stays down until keyup); Space preventDefaulted while presenting to stop scroll/button activation.
- Desktop dispatch: the virtual steer contact (VIRTUAL_IDS.move) is allowed without pointer lock; aim/fire contacts still require captureActive(); up/cancel releases always pass (no stuck contacts on lock loss/blur — existing blur/visibility handlers call the same cleanup path).
- Enable mouse + WASD click now explicitly blurs the button before focusing the canvas; canvas pointerdown also focuses the canvas.

## After (port 8064, same repro script)

- body focus, no lock, KeyW: bridge motion +2, live 4294967296 at (194,655), cleared on keyup
- body focus, no lock, ArrowUp: bridge motion +2, live at (194,655), cleared on keyup
- after Enable click (lock=gl), KeyW: bridge motion +2, live at (194,655) — pointer-lock mode still works
- after Esc (lock released), KeyW: bridge motion +2, live at (194,655), cleared on keyup
- after canvas click, no lock, KeyW: +2 at (194,655); ArrowRight: +2 at (383,862); cleared on keyup
- blur while KeyW held: liveDuring (194,655) -> afterBlur [] ; re-press KeyA steers to (5,862)

Esc pointer-lock release semantics unchanged (desktop capture released (escape)); steering afterwards still works by design.

## Gates

- cd web && npm test -> exit 0 (195 pass / 0 fail in node:test suites, plus loader)
- node wasm_translator/test_lifecycle_recovery.mjs -> exit 0 (8/8 PASS)
- node web/tests/test_input_wiring.js -> exit 0 (extended with run_v2 steer-wiring tokens)
- git diff --check -> exit 0
- wasm_translator/scene.wasm sha256 6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f (unchanged)
- :8011 server pid 86888 still running at handoff (user reloads the page to pick up the fix)

## Limitations

Headless-Chrome synthetic keyboard events prove the DOM -> bridge -> guest input-buffer path, not physical-key feel, real pointer-lock exit gestures, or OS-level key-repeat timing. Visible car motion was not asserted frame-by-frame; the oracle is accepted virtual-contact delivery to the guest bridge (pointerId 4294967296 at the measured D-pad endpoints, cleared on keyup/blur), the same delivery that already worked under pointer lock before the fix. web/input_bridge.js needed no change: its key-repeat coalescing and held-key tracking were already correct; WASD previously never reached it as pointer motion.
