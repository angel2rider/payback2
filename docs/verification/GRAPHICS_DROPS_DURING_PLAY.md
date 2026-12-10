# Mid-gameplay frame drops — GL timeline probe; no bridge change landed

Status: **PASS (SCOPED)** for the narrow claim below (headless SwiftShader, one Mac, this probe route). This record does **not** claim the user's real-window Retina session is explained; see Limitations.

## Claim

Mid-gameplay frame drops are **not** caused by bridge GL work performed after match entry. In three headless runs (DPR1/HQ-off control, DPR2/HQ-on x2) the counts of texture uploads, mip generation, shader compiles, program links, uniform-location lookups, texture creates and deletes after entry are **zero in every gameplay bucket**, while presents continue. The only present freezes occur during boot and the match-load transition, and those freezes pair with *no* GL upload activity — they are guest-side (JS thread) loading/slicing, in the FPS/runtime owner's domain. Consequently **nothing was landed in `web/gles_bridge.js`** (byte-identical; `git status` clean for it — see Gates).

## Scope / method

- Ownership respected: only `web/gles_bridge.js` was inspected for change (none landed) plus this document. `run_v2.mjs` / `scene_runtime.mjs` / `scene_threads.mjs` / `index.html` were read at most by grep for context attributes and never edited; the tree was already dirty in those files from the concurrent FPS-governor work throughout.
- Headless Chrome only via `tools/cover/launch.mjs` `launch({headless:true})` with `PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js`, own loopback servers on 127.0.0.1:8071/8072/8073 (process-killed with the probe; :8011 and any on-screen window untouched). Each run <=23 s wall (< the 25 s cap); route boot -> dismiss -> PLAY/Campaign/Crook/One Man Army -> match (same normalized clicks as `GRAPHICS_TEXTURE_VARIANTS.md`), DPR via CDP `Emulation.setDeviceMetricsOverride` before navigation.
- Instrumentation (scratch, not committed): `/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/graphics_drops/probe.mjs` wraps WebGL2 prototypes (`texImage2D`, `compressedTexImage2D`, `generateMipmap`, `compileShader`, `linkProgram`, `getUniformLocation`, `bindFramebuffer`, `drawArrays/Elements`, `bufferData/SubData`, `uniform*`, `texParameteri/f`, `flush`) and buckets counters every 250 ms in-page with phase tags (boot/menu/gameplay), `provenance.presents` samples, JS heap (`performance.memory`), `flush` timestamps and `longtask` observer entries. Raw JSON per run sits beside the probe (`dpr1_hq0_events.json`, `dpr2_hq1_events.json`, `dpr2_hq1_b_events.json`).
- Artifact identity: `wasm_translator/scene.wasm` SHA-256 `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f` before, page-reported during (every run), and after.
- Because boot+entry takes 11-19 s in this environment, the 25 s/run cap leaves 3-6 s of post-entry recording per run (not the ideal ~10 s); two DPR2 arms plus the DPR1 control corroborate each other (see Limitations).

## Timeline evidence

### Run A — DPR1, HQ off (control), port 8071

Boot lit at 10.9 s (presents 199). Entry confirmed on 2nd click sequence (entity count at `0x3a7000` reached 10); phase tagged gameplay for the final 16 buckets (~4.0 s), presents 311 -> 519 (~52 presents/s).

| GL category (host-side counts) | boot (35 bkts) | menu+entry clicks (31 bkts) | gameplay (16 bkts) |
|---|---|---|---|
| `texImage2D` calls | 53 | 7 | **0** |
| `compressedTexImage2D` calls | 279 | 1 | **0** |
| `generateMipmap` | 0 | 1 | **0** |
| `compileShader` / `linkProgram` | 58 / 29 | 0 / 0 | **0 / 0** |
| `getUniformLocation` | 284 | 0 | **0** |
| texture create / delete | 41 / 0 | 8 / 6 | **0 / 0** |
| anisotropy sets (pname 34046) | 0 | 0 | **0** |

Gameplay buckets are uniform: 13-15 presents, 13-15 flushes, ~330-1200 draws, ~1/frame post-grid `bufferData` of exactly 27648 B, ~1.4 MB/250 ms total `bufferData`, heap 227-275 MB (no trend). Flush gaps in the gameplay window: max 22 ms, median 17 ms, none >40 ms. Longtasks >100 ms: none in the whole run.

### Run B — DPR2 (3760x2116), HQ on, port 8072

Entry polling missed the transition instant (entity count -1 at confirm), which turned out to be evidence: presents froze at 495 for buckets 65-74 (~2.5 s, flush gaps 620 ms and 2068 ms) — the match-load stall. Upload-type GL work appears only in the first ~3 of those buckets (`texImage2D` 1+6, one `generateMipmap`, one `compressedTexImage2D`, one texture create); the remaining frozen buckets have **zero** GL calls of any upload kind while the guest loads. After presents resumed, the 12 active gameplay buckets (presents 508 -> 660, ~3 s) again show zero uploads/compiles/links/uniform-location lookups. Boot burst (buckets 11-22: 290 compressed uploads streaming 13-42/bucket, 58 compiles in buckets 13-15) never stalls presents (13/bucket throughout).

### Run C — DPR2 (3760x2116), HQ on, port 8073 (clean entry)

Entry on 1st sequence (entity count 62). 24 gameplay buckets (~6 s), presents 496 -> 738. Every bucket: zero `texImage2D`, `compressedTexImage2D`, `generateMipmap`, `compileShader`, `linkProgram`, `getUniformLocation`, texture create/delete. Steady-state per bucket: ~10-15 presents/flushes, ~330-760 draws, ~90-150 `bufferData` calls (~1.6-2.6 MB), post-grid 27648 B once per frame, ~2-5.5k uniform calls, heap 180-276 MB (no growth trend).

The one slow section — buckets 13-18, ~1.5 s at 5-6 presents/250 ms (~20-24 fps) — has **proportionally less** of everything: draws fall to 126-291 (from ~500-700), uniform calls to 0.6-1.9k (from 3-5.5k), `bufferData` bytes to ~0.8-1.5 MB (from ~2 MB). A GPU/upload-bound stall would keep draw submission high while presents lag; instead the guest simply submits fewer frames. Flush gaps over the whole gameplay window: max 89 ms, median 17 ms, p95 58 ms (the slow section). Longtasks in the run: 63/70/53/52 ms, three of them during boot; none correlates with a GL spike.

### Steady-state per-frame work that does exist (both arms)

- `bufferData`: ~1.5-2.6 MB per 250 ms bucket (~6-10 MB/s) copied by the bridge via `readBytes` (`web/gles_bridge.js:584`), including the 27648 B / 1152-vert post grid exactly once per present. The largest single buckets (~5.4 MB DPR1, ~5.9 MB DPR2 run B) coincide with **normal** present counts (13-15/bucket) — no gap correlation.
- Uniform setters: ~300-900 host calls per frame (guest sets uniforms per draw); all steady bookkeeping, no spikes aligned with gaps.
- `bindFramebuffer`: 2/frame (FBO + default), steady.

### Context / present path (static inspection)

- Context is created by the host, not the bridge: `web/translated/run_v2.mjs:348` — `getContext("webgl2", {preserveDrawingBuffer:true, alpha:false})`; observed attributes both arms: `{alpha:false, antialias:true, depth:true, stencil:false, preserveDrawingBuffer:true, powerPreference:"default", desynchronized:false}`. `preserveDrawingBuffer:true` and the default MSAA are real-GPU present costs, but the creation site is outside this task's ownership and the attribute is load-bearing for the `toDataURL()` capture route used by prior audits; flagged for the host/FPS owner, not changed here.
- Canvas: DPR2 backing 3760x2116 vs CSS 1882x1060 (2.000x nominal, 4 px effective mismatch) — the compositor rescales every presented frame. CSS sizing lives in `index.html` (FPS owner's file); noted only.
- `eglSwapBuffers` (`web/gles_bridge.js:1214-1224`) is flush-only when `onPresent` is supplied: `gl.flush()`, counter++, notify. No `finish`, no readback, no `readPixels` anywhere in the present path.
- `glCompileShader` (`:872-883`) and `glLinkProgram` (`:902-913`) query status synchronously after dispatch — a potential pipeline drain, but measured host durations total ~0 ms and all 58 compiles / 29 links are boot-phase in every run.
- `glGetUniformLocation` (`:434-446`) has **no cache**: every call decodes the name via `cString` (`:344-353`, one `mem_read` per byte), calls host `getUniformLocation`, and mints a fresh guest token. Measured guest behaviour makes this moot mid-play: 284 calls, all at boot, **0 after entry in all three runs** — the guest caches locations itself. A bridge-side cache would also break the existing contract test expecting distinct tokens per call (`web/tests/test_gles_bridge.js:355-366`, `[2,4]` for two identical calls), and `web/tests/` is outside this task's ownership. Not landed.
- Uniform setters (`:385-424`) allocate small `Array.from` spreads and a typed-array view over a `readBytes` copy; `location()` (`:379-384`) is a Map get. At ~10-28k calls/s this is steady background cost with no measured correlation to present gaps; the dominant per-call cost is the Unicorn register reads inherent to the shim design.
- Anisotropy: the guest **never** sets pname 34046 in any run (total 0), confirming the prior audit. The bridge advertises `GL_EXT_texture_filter_anisotropic` only if the host extension resolves (`:786`, core=false). Nothing to cap.

## Verdict per hypothesis

| # | Hypothesis | Verdict |
|---|---|---|
| H1 | Mid-play texture streaming (uploads/mipmaps after entry) causes drops | **Disproven** — zero upload-type calls after entry in all runs/arms; uploads are boot + match-load-transition only |
| H2 | Mid-play shader compile/link stalls | **Disproven** — 58 compiles / 29 links, boot only |
| H3 | Missing uniform-location cache costs per-frame time | **Real code smell, zero gameplay traffic** — guest caches (284 boot, 0 gameplay); caching would break `test_gles_bridge.js:355-366` token contract. Not landed |
| H4 | Per-frame `bufferData` reallocation of the post grid hitches frames | **No correlation** — steady 1/frame; largest buckets present normally. Converting to `bufferSubData` would *remove* orphaning and could stall a real GPU. Not landed |
| H5 | Present path stalls (finish/readback in swap) | **Disproven** — flush-only (`:1218-1223`) |
| H6 | Drops are guest JS-thread slices / scene-content bound | **Supported** — load freezes with zero GL work; the one gameplay slow section scales draws+uniforms+buffer proportionally *down* |
| H7 | Real-GPU DPR2 fill/HQ/compositor cost at 3760x2116 | **Not measured** (SwiftShader headless has no compositor/vsync/GPU fill model) — remains the plausible mechanism for the user's real-window report; belongs to the host/FPS owners (`run_v2.mjs:348`, CSS sizing) |

## Landed / reverted changes

**None.** `web/gles_bridge.js` is unchanged (final `git status` clean for it and for `web/tests/test_gles_bridge.js`). Per the landing rule (measured gap/GL-time improvement required), no prototype was applied: every candidate mitigation targets traffic that measurably does not occur after entry (H3) or traffic whose change would be neutral-to-harmful (H4), and H1/H2/H5 have no defect to fix. The drops observed headlessly correlate purely with guest-side slicing/loading (H6).

## Gates (commands + exit codes)

| Command | Exit | Result |
|---|---|---|
| DPR1/HQ0 probe run (port 8071) | 0 | BOOT OK, 0 pageerrors, entered, 16 gameplay buckets |
| DPR2/HQ1 probe run B (port 8072) | 0 | BOOT OK, 0 pageerrors; match-load freeze captured |
| DPR2/HQ1 probe run C (port 8073) | 0 | BOOT OK, 0 pageerrors, entered 1st try, 24 gameplay buckets |
| `cd web && npm test` | 0 | tests 195 / pass 195 / fail 0 |
| `git diff --check` | 0 | clean |
| `shasum -a 256 wasm_translator/scene.wasm` | 0 | `6543e22b...3189f` unchanged |
| `git status --short web/gles_bridge.js web/tests/test_gles_bridge.js` | 0 | empty (bridge byte-identical) |

## Limitations

- Headless SwiftShader only: no real GPU, no compositor, no vsync, no Retina display. H7 (the user's actual environment) cannot be confirmed or excluded by this evidence; it needs a real-window GPU timeline (e.g. Chrome tracing on the user's machine), which the 25 s headless cap here cannot produce.
- Post-entry recording is 3-6 s/run (25 s cap minus ~11-19 s to entry), not the ideal ~10 s continuous play. A streaming hitch rarer than once-per-several-seconds of play could be missed; three concordant runs (both arms, zero upload calls in 52 combined gameplay buckets) make a systematic mid-play streaming mechanism very unlikely.
- Entity-count entry detection (`0x3a7000`) is the prior probes' route marker, read-only; run B's phase tag is offset by the loading stall (analysed as such above).
- The concurrent FPS-governor edits to `run_v2.mjs`/`scene_runtime.mjs` were present in the tree during these runs; captures use the tree as-is. If that work changes present pacing, this record's fps figures (not its GL-work zeroes) would need re-measurement.
- Heap is `performance.memory.usedJSHeapSize` (Chrome-only, sampled); GPU memory is not observable headlessly.

## Regression gate

Re-run the scratch probe (DPR1/HQ0 and DPR2/HQ1): after entry, all gameplay buckets must show 0 for `texImage2D`, `compressedTexImage2D`, `generateMipmap`, `compileShader`, `linkProgram`, `getUniformLocation`; anisotropy sets 0; 284 boot-phase uniform-location calls / 58 compiles / 29 links; BOOT OK, 0 pageerrors, `firstFailure null`. Plus `cd web && npm test` 195/195, `git diff --check` 0, scene.wasm SHA-256 `6543e22b...` unchanged. Any future bridge change to the uniform-token contract (`:434-446`) must additionally update and pass `web/tests/test_gles_bridge.js:355-366`.

## Scratch evidence

`/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/graphics_drops/`: `probe.mjs`, `dpr1_hq0_events.json`, `dpr2_hq1_events.json`, `dpr2_hq1_b_events.json`, `npm_test.out`. Not committed.