# Graphics UI scaling fix — UI-scale global reverse-engineered; combined fix proven in scratch, runtime patch specified (not landed)

## Claim

The guest UI-scale float behind the DPR blur blocker is the **Android screen
density** value: guest address **`0x13f6c9c`** (via GOT slot `0x38dbd8`), written
only by the density setter at `0xf80c0` from JNI `ANDROID_getScreenDensity`,
which this port's shim answers as `2.625` by default. Because the guest lays
out (and hit-tests) UI in backing-store pixels multiplied by that float,
sharper rendering on Retina-class displays is achievable by (a) sizing the
canvas backing store to `CSS × min(DPR,2)` at boot and (b) reporting density
proportionally, `density = 2.625 × (backingWidth / 1920)`. Proven headlessly
in a scratch copy at DPR 2: menu text-band fractions and the normalized PLAY
click then match the 1920×1080/DPR-1 baseline exactly, at a 3760×2116 backing
store. The index.html-only half of that fix **fails** (reproduces the earlier
DPR Trial A: UI shrinks, PLAY click opens CUSTOMISE), so **no source change was
landed by this task** — only this document. The two-line runtime patch and the
index.html snippet are specified exactly below for their owners, in safe
landing order (runtime first: it is a no-op at 1920 backing).

This does not close or weaken W1.7 (still BLOCKED on approved references, see
`AUDIT_W1_7_GRAPHICS_FIDELITY.md` / `AUDIT_W1_7_GRAPHICS_FIX_DPR.md`).

## Scope

- Guest binary: `web/engine/libpayback2.so` (38,570,288 bytes), read once into
  memory in scratch; static Capstone sweep of `.text` (`0xe45c0..0x37859c`).
- Host code read (not edited): `web/translated/run_v2.mjs` (canvas→runtime
  width/height forwarding, `pointerEvent` mapping), `wasm_translator/scene_runtime.mjs`
  (surface forwarding to `onSurfaceChangedNative`, JNI config, memory exposure),
  `wasm_translator/elf_loader.mjs` (identity VA→linear mapping, base 0),
  `wasm_translator/jni_env_shim.mjs` (density answer).
- Scratch prototype tree (not committed):
  `/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/ui_scale_scratch/scratch_root/`
  — copied `web/translated` + `wasm_translator/*.mjs|*.json|scene.wasm`,
  symlinked `web/assets` and `web/engine`. Variants A/B/C below differ only
  inside scratch.
- Headless Chrome only via `tools/cover/launch.mjs` `launch({headless:true})`
  with `PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js`.
  Own loopback servers on 8056 (repo root) / 8057 (scratch root), both killed
  afterwards; no window opened; `:8011` never touched (it was already not
  listening at the first check of this session, curl 000, and was never
  signalled). Each browser run ≤ ~21 s. DPR 2 via CDP
  `Emulation.setDeviceMetricsOverride` before navigation (known quirk: after
  the first synthetic mouse click `devicePixelRatio` reads back 1, but the
  backing store is decided at boot under DPR 2 and all captures are true
  backing-store pixels via `canvas.toDataURL()`).
- Route per run: boot → Welcome screenshot → dismiss click (960,540 in
  1920-space, mapped by canvas rect) → main-menu screenshot → normalized PLAY
  click (1740,104) → submenu screenshot. Guest globals read live via
  `window.__PB_STATIC.runtime.memory`.
- Artifact identity: `wasm_translator/scene.wasm` SHA-256 verified before and
  after all runs:
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (also reported by the page as `wasmSha256` in every run).

## 1. The UI-scale global — address, writers, what sets it

### Resolution

- Renderer family at `0x1ada38` and elsewhere loads the scale as
  `adrp xN,#0x38d000; ldr xN,[xN,#0xbd8]; ldr sM,[xN]` — GOT slot **`0x38dbd8`**.
- `.rela.dyn[2361]`: `r_offset=0x38dbd8`, type **1027 (`R_AARCH64_RELATIVE`)**,
  sym 0, **addend `0x13f6c9c`**. So the slot holds the guest address
  **`0x13f6c9c`** (verified live: GOT qword reads `0x13f6c9c` in every run).
- `0x13f6c9c` lies in the first `PT_LOAD` (file offset == vaddr), initial bytes
  `00 00 00 00`. The ELF loader maps PT_LOADs at identity VA→linear offset with
  base 0 (`elf_loader.mjs`), so the float is at linear offset `0x13f6c9c` in the
  (writable) Wasm memory. Neighbouring fields form one settings block;
  live baseline values (1920×1080 backing):

  | Guest VA | Field (inferred) | Live value @1920 | @3760 (VarA) | @3760 (VarB/C) |
  |---|---|---|---|---|
  | `0x13f6c80` | flag | 1 | 1 | 1 |
  | `0x13f6c84` | surface width (float) | 1920 | 3760 | 3760 |
  | `0x13f6c88` | surface height (float) | 1080 | 2116 | 2116 |
  | `0x13f6c8c` | int | 16384 | 16384 | 16384 |
  | `0x13f6c90` | aspect h/w | 0.5625 | 0.562766 | 0.562766 |
  | `0x13f6c94` | = width | 1920 | 3760 | 3760 |
  | `0x13f6c98` | int-as-float arg | 0 | 0 | 0 |
  | **`0x13f6c9c`** | **UI scale / density** | **2.625** | **2.625** | **5.140625** |
  | `0x13f6ca0` | = height | 1080 | 2116 | 2116 |
  | `0x13f6ca8` | int (fps cap?) | 60 | 60 | 60 |

  GOT slots for neighbours (same RELATIVE pattern): width `0x38dc58`→`0x13f6c84`,
  height `0x38dac0`→`0x13f6c88`, `0x13f6c98` via `0x38dc40`, `0x13f6ca4` via
  `0x38dc48`, `0x13f6ca0` via `0x38dc50`.

### Writers of the scale float — exhaustive sweep result

Method: raw `adrp` decode over all of `.text`, Capstone windows around hits;
(1) every strict `ldr xN,[xN,#0xbd8]` GOT load (**303 sites**) followed by a
forward store scan through the loaded register; (2) every direct
`adrp …#0x13f6000` + `#0xc9c` add/load/store site.

**The only writer function is `0xf80c0`** (the density setter), with two store
sites, both to `&0x13f6c9c` in `x8`:

- `0xf8160: str s0,[x8]` — stores the density returned by the JNI call (below).
- `0xf81a4: str w9,[x8]` with `w9=0x3f800000` (1.0f) — clamp branch: only when
  density < 1.0 **and** `*(0x13f6c84) >= 480.0` **and** `*(0x13f6c88) >= 320.0`
  (`0xf8170..0xf81a0`) is the stored value forced to 1.0.

Sole caller: **`0xf7e50`** (`bl #0xf80c0`), in an init-like sequence
(`0xf7e48 bl #0xe81c0; 0xf7e4c bl #0x149074; 0xf7e50 bl #0xf80c0;
0xf7e54 bl #0xeb544; …`). No `b`-tail callers.

GOT-path sweep found **no credible stores**: the only three
forward-scan candidates are register-reuse false positives, all struct-field
stores at non-zero offsets (`str xzr,[x21,#0x458]` @`0x1b6c28`,
`str xzr,[x23,#0x458]` @`0x1b8738`, `str w10,[x22,#0xe30]` @`0x1bac74`),
none a float store to `[reg]`/`[reg,#0]`.

Direct-address sites for `0x13f6c9c` are all reads outside the setter:
`add`+`ldr` at `0x13a4d8`, `0x13eae4`/`0x13ec9c` (cached `x28`), `0x156e40`
(`ldr s9,[x22]` @`0x156e5c`), and `ldr s?,[x?,#0xc9c]` at `0x116020`,
`0x126eec`, `0x126f80`, `0x127000`, `0x1270f4`, `0x127238`. (Caveat: a write
through a pointer copied into memory/a struct would not appear in this sweep;
no such pattern was found, and the defining-TU direct accesses plus the
single setter are consistent with one externally-visible float global.)
Readers are widespread: 303 strict GOT-load sites use the scale for spacing,
glyph size (`fmaxnm` clamp × scale @`0x1ada94`), hit geometry, etc.

For completeness, surface width/height (`c84`/`c88`) are written by function
`0xeb3d0` (`str s8,[x9]` @`0xeb460` via GOT `0xac0`; `str s9,[x8]` @`0xeb46c`
via GOT `0xc58`) from the integer surface args recorded by the
`0xefbb0`-family surface handler (`[0x3b254c..0x3b2558]`). They follow the
backing size automatically whenever `onSurfaceChangedNative(…,w,h,1)` receives
it (`scene_runtime.mjs` lifecycle, `opts.width/height` from `canvas.width/height`
in `run_v2.mjs`) — confirmed live in the table above.

### What sets the scale: screen density, not surface size

Setter `0xf80c0` resolves JNI method `"ANDROID_getScreenDensity"` / `"()F"`
(strings at guest `0x6762d` / `0x66d00`) through the env vtable and stores the
returned float. This port answers it in `wasm_translator/jni_env_shim.mjs:547`
as `config.density ?? 2.625` (420 dpi AVD parity with native
`pb_density_value()`, `PB_DENSITY` env, clamped [0.5, 8] —
`port/src/jni_env.c:547`). `run_v2.mjs` passes no `jniConfig.density`, and
`scene_runtime.mjs` reports `stats.jniDensity = … ?? 2.625`.

Consequence — **correction to the task's assumed law**: the current scale at
1920 backing is **2.625, not 1.0**. Setting the float to `backing/1920`
(≈1.96 at DPR 2) would *shrink* UI relative to today's baseline. The
baseline-preserving law is

```
scale = 2.625 × (backingWidth / 1920)      (5.140625 at 3760 backing)
```

i.e. report a density proportional to the backing store, exactly as a real
higher-density Android panel would. The guest's own clamp never lowers a
density ≥ 1, so values > 2.625 pass through untouched.

## 2. Prototype results (scratch only)

Index snippet used in all variants (boot-time, before the module script;
no mid-session resize; 16:9 preserved; DPR capped at 2; floor 1920×1080):

```html
<script>
// Boot-time backing-store sizing (before the module creates the GL context):
// backing = CSS width * min(devicePixelRatio, 2), never below 1920x1080,
// 16:9 preserved, even dimensions. No mid-session resize.
(function () {
  try {
    var c = document.getElementById("gl");
    if (!c) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var cssW = c.clientWidth || Math.max(320, (document.documentElement.clientWidth || 320) - 40);
    var w = Math.max(1920, Math.round(cssW * dpr / 2) * 2);
    var h = Math.round(w * 9 / 16 / 2) * 2;
    if (w !== c.width || h !== c.height) { c.width = w; c.height = h; }
  } catch (e) { /* keep markup 1920x1080 */ }
})();
</script>
```

Menu bands measured on `canvas.toDataURL()` PNGs (bright pixels, luma>160,
right 30% of frame, rows = y-fractions; method reproduces the prior audit's
baseline figures: PLAY 0.054–0.150 vs prior 0.062–0.142 with their threshold,
HELP 0.481–0.552 exact, block width 460px vs prior 457px):

| Run | Backing | Guest scale | Menu bands (y-frac) | Text block | PLAY click (1740,104) | Result |
|---|---|---|---|---|---|---|
| Baseline DPR1 (repo, unchanged) | 1920×1080 | 2.625 | 0.054–0.150, 0.163–0.356, 0.374–0.451, 0.481–0.552 | 1415–1874 (460px) | **PLAY submenu** (CAMPAIGN/STORY…) | presents 606, BOOT OK, 0 errors |
| **A: index-only, DPR2** | 3760×2116 | 2.625 | **0.032–0.077**, 0.086–0.244, 0.252–0.293 | 3207–3713 (507px) | **CUSTOMISE submenu** (BODY/HEAD/CLOTHING…) ✗ | presents 479, BOOT OK, 0 errors, viewports 3760+1432 |
| **B: index + scratch runtime density patch, DPR2** | 3760×2116 | **5.140625** | 0.054–0.150, 0.162–0.356, 0.373–0.450, 0.479–0.551 | 2773–3671 (899px = 0.239w) | **PLAY submenu** ✓ | presents 495, BOOT OK, 0 errors |
| B at DPR1 | 1920×1080 | 2.625 | identical to baseline | 460px | PLAY submenu ✓ | presents 478, BOOT OK, 0 errors |
| **C: index + page-side memory writer, DPR2** (runtime untouched) | 3760×2116 | 5.140625 (page-written) | identical to B | 899px | PLAY submenu ✓ (bands) | presents 495, BOOT OK, 0 errors |

Submenu identity was verified visually from the PNGs (baseline/B/C: PLAY
submenu CAMPAIGN/STORY/MULTIPLAYER/CHALLENGES/CUSTOM; A: CUSTOMISE submenu
BODY/HEAD/CLOTHING/WEAPONS/RANDOMISE with character model — the known
Trial-A failure reproduced exactly). All runs: `firstFailure: null`, zero
pageerrors/console errors, page-reported `wasmSha256` = expected. Screenshot
SHA-256 (scratch): baseline menu `d430947f…`, A menu `37fd9926…`,
B DPR2 menu `1777c162…`, B DPR2 submenu `93746d1d…`.

Two observations:

- **Secondary viewport**: baseline `731×411`; A (scale 2.625 @3760) `1432×806`;
  B/C (scale 5.140625 @3760) `731×411` again. The guest sizes that FBO from
  *logical* resolution (backing ÷ density ≈ 731×411 in both B and baseline) —
  i.e. with proportional density the guest internally works at constant
  logical resolution, as on a real density change. Whether that pass (likely
  menu post) is visually preferable at 731 vs 1432 was not separable in these
  menu captures; gameplay at DPR 2 was not driven (see Limitations).
- **Variant C works but was not landed**: an inline poller writing
  `DataView(window.__PB_STATIC.runtime.memory.buffer).setFloat32(0x13f6c9c,
  2.625*canvas.width/1920)` after `BOOT OK` produced B-identical bands/click.
  It was rejected as a shipped change because it hardcodes a guest VA in page
  chrome (an ELF rebuild could move the float and silently corrupt a
  neighbour), relies on the undocumented `runtime.memory` exposure, races the
  setter until first write, and bypasses the runtime owner's density source
  of truth. It is recorded here only as a proven fallback (add a GOT guard —
  only write when `getBigUint64(0x38dbd8) === 0x13f6c9c` and the current float
  is in [0.5, 8] — if it is ever used).

## 3. Patch spec (deferred to owners — exact, tested form)

### Landing order matters

1. **Runtime patch first** (owner: `wasm_translator/scene_runtime.mjs`):
   at backing 1920 the factor is exactly 1, so behaviour is unchanged — safe
   to land alone. 2. **Index snippet second** (owner: `web/translated/index.html`):
   only safe once (1) is live. Index-first would ship the Variant-A regression
   on every DPR>1 display.

### 3a. `wasm_translator/scene_runtime.mjs` — two lines

In the JNI shim config (currently line ~921, inside
`createJniShims({ …, config: { … } })`), insert **before** `...(opts.jniConfig || {})`:

```js
...(opts.jniConfig?.density === undefined ? { density: 2.625 * ((opts.width ?? 1920) / 1920) } : {}),
```

And the stats reporting line (~1943):

```js
stats.jniDensity = opts.jniConfig?.density ?? 2.625 * ((opts.width ?? 1920) / 1920);
```

(Scratch Variant B applied exactly these two edits; guest scale read back
5.140625 at 3760 backing, 2.625 at 1920.) Explicit `jniConfig.density` still
wins. Notes for the owner: `opts.width` is the canvas backing width as already
forwarded by `run_v2.mjs` (`width: canvas.width`); a harness booting at a
non-1920 width today gets density 2.625 and would now get the proportional
value — intentional per the law above, but worth a changelog line. No change
to `jni_env_shim.mjs` is needed (`config.density ?? 2.625` fallback remains
for Node/direct callers).

Alternative accepted form (also correct, but timing-sensitive): after the boot
lifecycle completes, `dv.setFloat32(0x13f6c9c, 2.625 * ((opts.width ?? 1920) / 1920), true)`
on the runtime DataView. The density form is preferred: the guest's own setter
stores it, so any setter re-run reproduces the right value with no hardcoded VA.

### 3b. `web/translated/index.html` — boot-time backing snippet

Insert the exact `<script>` block shown in §2 immediately before
`<script type="module" src="run_v2.mjs"></script>` (after the canvas element).
At DPR 1 / small windows it is a no-op (floor 1920×1080 = today's markup
size); at DPR 2 / 1920 CSS viewport it yields 3760×2116. No mid-session
resize; `run_v2.mjs` needs no change (it already forwards `canvas.width/height`
to the runtime, bridge, and pointer mapping, and the guest surface follows).

### What was NOT landed here

Repo `web/translated/index.html`, `run_v2.mjs`, and `scene_runtime.mjs` are
untouched by this task (their working-tree diffs pre-date/concurrent with this
session; `git diff --stat` for index.html is empty). Only this document is new.

## 4. Commands run

- Static RE (scratch scripts `elf_parse.py`, `rela.py`, `sweep.py`, `sweep2.py`,
  `sweep3.py`, `setter.py`, `callers.py`):
  `python3 …/ui_scale_scratch/sweep*.py` over `web/engine/libpayback2.so`
  read once into memory.
- Headless probes (each ≤ ~21 s browser time, own servers 8056/8057, killed
  after): `PB_PUPPETEER=…/puppeteer-core.js TAG=<tag> DPR=<1|2> PORT=<8056|8057> timeout 45 node …/ui_scale_scratch/probe.mjs`
  for `base_dpr1`, `varA_dpr2`, `varB_dpr2`, `varB_dpr1`, `varC_dpr2`.
- Band analysis: `python3 …/bands.py` (PIL) over the five runs' canvas PNGs.
- `cd web && npm test` → exit 0, **tests 195 / pass 195 / fail 0** (final repo tree).
- `git diff --check` → exit 0. `shasum -a 256 wasm_translator/scene.wasm` →
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f` ✓.
- No commit/push.

## 5. Limitations

- Headless Chrome on this Mac; DPR 2 is CDP-emulated (`devicePixelRatio`
  reads back 1 after the first synthetic mouse click — backing/guest state are
  decided at boot and read before clicks; captures are true backing pixels).
  No real Retina panel, no real Android device: this proves the port's
  guest-surface/-density path, not on-device parity. W1.7 remains BLOCKED.
- Menu + PLAY-submenu transitions only. Gameplay/match at 3760 backing, HUD
  elements that may not read the scale float, and the desktop WASD/gamepad
  contact space (`web/translated/desktop_controls.mjs` `SURFACE` 1920×1080,
  owned by the `run_v2.mjs` subagent) were **not** validated at DPR > 1.
  `run_v2.mjs` pointer mapping already scales by `canvas.width/rect.width`,
  and menu hit-testing is proven; gameplay contacts need their own check
  before the index snippet ships.
- The secondary-FBO logical-size observation (731×411 under proportional
  density) is measured but its visual cost/benefit during gameplay is not —
  the DPR-2 owner should capture one gameplay frame pair (A-style vs B-style)
  before declaring the combined fix a visual PASS.
- Writer sweep caveat as in §1: indirect stores through a copied pointer are
  not excluded; all direct and GOT-mediated paths are covered, and the live
  value behaves exactly as the single-setter model predicts in all 5 runs.
- Menu flyby camera state differs per capture; band fractions use only the
  right-hand text block, which is flyby-independent.

## 6. Regression gate (for whoever lands §3)

Headless at DPR 1 **and** CDP DPR 2, viewport 1920×1080:

1. BOOT OK, presents > 25, zero pageerrors/console errors, `firstFailure: null`.
2. Backing 1920×1080 @DPR1 / 3760×2116 @DPR2; guest scale (`0x13f6c9c` via
   runtime memory, or `stats.jniDensity`) 2.625 / 5.140625; `c84/c88` =
   backing size.
3. Menu band fractions match the DPR-1 baseline within ~0.005 (PLAY
   0.054–0.150 … HELP 0.479–0.552 by the §2 method) and text-block width
   fraction ≈ 0.240 of backing width at both DPRs.
4. Normalized PLAY click (1740,104) opens the **PLAY** submenu (not
   CUSTOMISE) at both DPRs; menu→match route still completes at DPR 1
   (existing acceptance) and is spot-checked at DPR 2.
5. `cd web && npm test` 195/195; `git diff --check` 0; `scene.wasm` SHA
   unchanged (`6543e22b…`).