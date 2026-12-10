# R4.2 audit: FPS lag & instability diagnosis (web + native) — 2026-12-10

## Claim

The reported lag is **not** a flat low-FPS problem on this host. Headless,
the web menu holds a stable ~52 presents/s and in-match play holds
~46-51 presents/s on average, but in-match frame gaps are irregular
(p95 30-39 ms, max 88-102 ms) and match entry contains a multi-second
present stall. The instability is web-track-specific: the native track
shows no corresponding menu lag headlessly (~90-97 uncapped swaps/s,
23% of one core). Root causes, ranked with evidence below:

1. All guest threads are cooperatively multiplexed on the single JS main
   thread (JSPI yields + MessageChannel), so any busy guest slice,
   host bridge, or GC pause directly becomes frame-gap variance.
2. Match entry is guest VP8L decode compute (corroborates W1.4), not I/O.
3. Per-host-call telemetry at in-match rates (~100k calls/s) is itself a
   first-order tax: object allocation and an O(8192) array shift per call.
4. Every reentrant looper/qsort callback snapshots and restores **all**
   instance globals (incl. the 64-lane FP bank) — ~24% of the entry profile.
5. Audio is coupled to the same rAF loop that steps the guest, and the
   pump is a pacing *driver*: disabling audio collapses in-match presents
   to 15.8/s. Any main-thread stall therefore starves the mixer, which
   starves presentation — a feedback loop, not independent subsystems.
6. Headless "presents/s" overstates displayed FPS: the GLES bridge only
   calls `gl.flush()` on swap and there is no vsync/backpressure in
   headless Chrome. Real-window FPS will be lower and differently paced.

## Scope and artifact identity

- Host: Apple M2, macOS 27.2.1 (see R4.1/R4.2 record), Chrome 158 headless,
  Node v26.14.0-class host (same machine/session family as prior records).
- Browser artifact: `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (re-verified at audit end; see Cleanup). 402,653,184 B linear memory.
- Native: pre-built `port/pbnative`, `PB_HEADLESS=1` only (offscreen).
- Web route: `web/translated/index.html` -> `run_v2.mjs` ->
  `createSceneRuntime()` strict, 1920x1080 canvas
  (`web/translated/index.html:46`), viewport 1280x760.
- **No on-screen window was opened.** Every Chrome run used
  `tools/cover/launch.mjs` with `launch({ headless: true })` and
  self-limited to a 24 s budget (Chrome detaches ~30 s headless).
  Native ran only with `PB_HEADLESS=1`.
- Probe (scratch, outside repo):
  `/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/r42_fps_probe2.mjs`
  (clean/profile modes; `r42_fps_probe3.mjs` = same with `?audio=0`).
  It clears localStorage/sessionStorage and reloads before measuring,
  installs a timestamp setter on `provenance.presents`, a rAF-gap
  recorder, a longtask PerformanceObserver (available: yes), and a 250 ms
  sampler of `runtime.stats.callCount`, thread states
  (`runtime.threads.all()`), audio telemetry
  (`window.__PB_STATIC.getAudio()`), WASM byteLength and
  `performance.memory`. Match entry uses `tools/cover/nav.mjs`
  `makeNav().enterMatch()` verbatim.

## Exact commands (all exit 0)

    PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js node /private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/r42_fps_probe2.mjs clean
    # wall 20.25 s (execute), Chrome elapsed 19,048 ms, exit 0

    PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js node /private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/r42_fps_probe2.mjs profile
    # wall 20.71 s, Chrome elapsed 19,857 ms, exit 0
    # (CDP Profiler 1 ms sampling interval, started before enterMatch,
    #  stopped after entry; profile numbers are entry-window only)

    PB_PUPPETEER=/opt/homebrew/lib/node_modules/@modelcontextprotocol/server-puppeteer/node_modules/puppeteer-core/lib/cjs/puppeteer/puppeteer-core.js node /private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode/r42_fps_probe3.mjs clean
    # wall 19.77 s, exit 0; probe3 = probe2 with ?audio=0 on page URLs

    PB_HEADLESS=1 PB_HOLD=8 PB_ASSETS=web/assets PB_DATA_DIR=<scratch>/data /usr/bin/time -l ./port/pbnative web/engine/libpayback2.so engine
    # wall 9.15 s, exit 0

An earlier exploratory run (`r42_fps_probe.mjs clean`, wall 21.32 s,
exit 0, Chrome 20,178 ms) used a flawed entry race that abandoned
`enterMatch()` clicks mid-sequence; its match window is **not** used
for steady-state claims below. Its one usable observation — a 3,594.9 ms
present gap with presents frozen at 240 while `callCount` climbed
61k -> 153k and a 1,180 ms longtask fired — is consistent with the
entry-decode finding and with W1.4, so it is cited only as corroboration.

## Measured results — web (headless)

### Menu steady state (2 s windows; setter timestamps)

| Run | presents/s (buckets) | gap ms p50/p95/max/mean/sd | rAF gap p50/p95/max |
|---|---|---|---|
| clean | 51.5 ([52, 51]) | 20.1 / 20.6 / 21.6 / 19.42 / 1.59 | 16.7 / 16.8 / 16.8 |
| profile | 52.0 ([52, 52]) | 20.3 / 20.7 / 21.6 / 19.16 / 1.79 | 16.7 / 16.7 / 16.8 |
| ?audio=0 | 52.5 ([52, 53]) | 19.7 / 20.9 / 21.4 / 18.90 / 1.85 | 16.7 / 16.7 / 16.8 |

Menu is stable and essentially audio-independent. Reload-to-BOOT OK:
1,922 ms (clean run, after clear+reload), BOOT OK with 34 presents at
first joint poll. WASM memory fixed at 402,653,184 B throughout (no
growth: initial = maximum by construction). Threads at menu: 6 ids,
`0-4:running, 5:done`. Audio pre-/post-gesture: state `pumping`,
callbacks 8 -> 19 over the menu window (~4/s token rate — the 250 ms
pace branch, `scene_runtime.mjs:1655`).

> Discrepancy to note: R4.1/R4.2 measured 31.9 presents/s menu (250 ms
> poll, 5 s window, n=1). This audit measures 51.5-53.3/s with setter
> timestamps. Both cannot be the same steady state; candidates are
> warmup/JIT state, system load, or poll-vs-setter methodology. This
> audit trusts its own setter data for *within-run* comparisons
> (menu vs match vs audio-off) and does not claim either absolute
> number transfers to a real window. Re-measurement is in the gate.

### Match entry

`enterMatch()` succeeded on try 1 in both clean runs
(6,811 ms clean; 7,262 ms profile run; 7,288 ms audio-off run),
marker (`0x3a7000` int16) 88 / 57 / 61 at entry exit.
During entry, presents advance at roughly half the menu rate
(clean: 147 -> 290 presents over the 6.8 s entry = ~21/s) while
host-call count explodes (menu end 58,122 -> entry exit 345,501).
Longtasks recorded: clean run one 183 ms task at t=4150 ms (perf
clock) and one 72 ms task; the exploratory run recorded a 1,180 ms
longtask during entry clicks. No longtasks in steady menu windows.

### In-match steady state (5 s windows)

| Run | presents/s (1 s buckets) | gap ms p50/p95/max/mean/sd | rAF gap p50/p95/max |
|---|---|---|---|
| clean | 46.2 ([38, 55, 50, 51, 37]) | 17.5 / 39.4 / 88.0 / 21.57 / 10.49 | 16.7 / 16.8 / 33.3 |
| profile* | 51.4 ([42, 49, 56, 53, 57]) | 17.4 / 30.2 / 102.1 / 19.45 / 7.59 | 16.7 / 16.7 / 50.0 |
| ?audio=0 | **15.8 ([19, 11, 14, 20, 15])** | **67.7 / 124.3 / 203.6 / 63.10 / 34.17** | 16.7 / 16.7 / 66.7 |

*Profiler was stopped before the match window; sampling overhead is
entry-window only, but the run is still a different session (n=1 each).

Key readings:

- **rAF stays perfect (~60 Hz) while presents hitch.** The display
  cadence is not the bottleneck headlessly; guest presentation itself
  is irregular. Per-second buckets swing 37-57/s in-match vs a flat
  51-53/s in menu.
- **Host-call rate rises ~10x in match:** ~9-10k calls/s in menu
  (33,020 at reload boot -> 58,122 at menu end) vs **101,364 calls/s**
  (clean, last-6-samples tail) and 105,905 calls/s (profile run).
  Every one of those calls pays the telemetry + register-shim tax (H3).
- **Audio callbacks run at the expected cadence in-match** when audio
  is on: 40.8/s (clean tail), 43.2/s (profile tail) — matching the
  42-43 blocks/s established in AUDIO_INPUT_COMPLETION.md
  (4096 B / 44.1 kHz / 16-bit / stereo = 43.07/s). State `running`
  (nav clicks are a real gesture, so the sink unlocked). The audio
  pump cost itself is not the lag; **turning audio off starves the
  match** (15.8/s, p50 gap 67.7 ms, host-call rate halves to
  ~51,771/s): the buffer-queue callback is part of how the guest
  advances. Menu is unaffected (52.5/s either way).
- Threads in match: 8 ids, pattern `0,1,2,4,6,7:running; 3,5:done`
  (clean). No thread in `error` state; `firstFailure == null`,
  `unresolved == 0`, 0 pageerrors/console errors in every run.
- Heap: CDP `Runtime.getHeapUsage` usedSize menu 43,612,956 B ->
  match 144,969,072 B (clean); `performance.memory.usedJSHeapSize`
  fluctuates 383-556 MB between 250 ms samples in-match vs 433-482 MB
  in menu, i.e. large-allocation churn with GC happening between
  samples. (Profile run's match heap read 34,943,820 B used after a
  profiler-triggered GC — heap-after-GC variance is itself the signal;
  n=1.) WASM linear memory never grows (fixed cap).

### CDP profile, entry window (7,190 ms wall, 5,916 samples, 1 ms interval)

Self-time top entries (total 7,237,011 us):

| Function | % | Notes |
|---|---|---|
| (idle) | 9.63 | main thread idle-waiting on macrotasks |
| AudioContext | 7.32 | host audio render thread accounting |
| (anon) scene_threads.mjs:228 | 6.79 | `snapshotGlobals` map line |
| wasm-function[2280] | 6.42 | guest (index only; no name section) |
| (program) | 6.18 | unattributed native |
| restoreGlobals scene_threads.mjs:241ff | 6.02 | global restore loop |
| set value / get value | 4.88 / 3.91 | WebAssembly.Global accessors |
| wasm-function[1460] / [1464] / [1462] | 3.80 / 2.96 / 2.31 | guest |
| snapshotGlobals (named) | 2.45 | |
| wasm-function[4812] / [4814] | 2.23 / 2.22 | guest |
| reg_write_i64 host_adapter.mjs:87ff | 1.66 | per-host-call register writes |
| invokeNested scene_threads.mjs:428ff | 1.63 | reentrant-callback wrapper |
| (garbage collector) | 1.21 | GC self time (entry window) |

(JS-side snapshot/restore/global-accessor overhead sums to roughly a
quarter of entry-window CPU. Wasm indices are not mapped back to
guest `f_*` names in this run; W1.4's mapping — 42.0% in `f_3009b0`
VP8L Huffman, 7.1% `f_f67c8`, 4.0% `f_266f78` — remains the guest-side
attribution for the same window class.)

## Measured results — native (headless, menu only)

`PB_HOLD=8`: exit 0, wall 9.11 s (user 2.10 s, sys 0.28 s), max RSS
329,531,392 B, peak footprint 436,241,560 B. Swap intervals:
96.4 / 97.1 / 91.8 / 91.5 / 90.2 fps (uncapped offscreen pbuffer, no
vsync — not comparable to web presents/s). Audio device sink:
enqueues=358 callbacks=357 dropped=0 at 42.92/s over 8.318 s.
No taps were injected, so this is menu pacing only; in-match native
pacing is unmeasured here. For contrast, the native audio feeder is
paced by absolute deadlines on its own thread
(`port/src/opensles_shim.c:479-497`, timer pump), independent of
any frame loop — the web track has no equivalent decoupling.

## Root-cause hypotheses (ranked)

### H1 — Single-thread cooperative multiplexing (severity: High, web)

All 8 guest threads are separate Wasm instances on one JS thread
(`wasm_translator/scene_threads.mjs:1-46` header contract).
Executed slices are bounded only by the CFG-block quantum
(`quantum: opts.quantum ?? 4096`, `scene_runtime.mjs:486`;
decrement/check at every block boundary, `translate_cfg.py:498-513`,
legacy `BLOCK_QUANTUM = 1024` at `translate_cfg.py:114`), and a yield
is a MessageChannel macrotask (`scene_threads.mjs:257-268`, macrotask
queue at `scene_threads.mjs:65-95`). Consequence: a compute-heavy
slice (decode, mixer, render submission) delays every other guest
thread, the audio pump, input dispatch, and the next rAF-driven
`step()` (`web/translated/run_v2.mjs:992-1016` — next frame is
scheduled only after the current async step settles). Evidence: rAF
gaps stay 16.7 ms while present gaps degrade to p95 30-39 ms in
match — the hitch is *inside* guest/bridge work on the main thread,
not display pacing. The 9.63% (idle) in the entry profile shows the
same thread also spends time parked between macrotasks.

### H2 — Match-entry guest decode stall (severity: High, web entry UX)

Entry presents collapse to ~21/s with a 2.5 s class present gap at 1x
(10.65-10.75 s at 4x CPU throttle, W1.4). This audit corroborates:
6.8-7.3 s nav-to-marker>10, a 1,180 ms longtask during entry in the
exploratory run, and host-call explosions during entry. W1.4's
profile attributes 42.0% to `f_3009b0` (VP8L Huffman) with asset
I/O already complete (17,873,318 B / 3,091 calls) and the sampler
ticking throughout — i.e. guest decode compute on already-loaded
assets, not port I/O. No port-side fix makes guest decode cheaper;
the port-side lever is keeping yields fine-grained during load so
presentation/audio degrade gracefully instead of freezing (see fixes).

### H3 — Per-host-call telemetry tax at match rates (severity: High-Medium, web)

`recordCall` (`scene_runtime.mjs:371-387`) runs for **every**
host call: it increments the counter, linearly finds the thread
record (`:373`), allocates a call object (`:374-376`), and —
once the 8,192-entry ring fills (`:377-378`) — calls
`stats.calls.shift()` on an 8,192-element array **per call**,
then spreads the object again for `thread.lastHost` with two
extra register reads (`:381-383`). At the measured in-match rate
of ~101-106k host calls/s, that is ~100k object allocations and
~100k 8k-element array shifts per second, forever, in the shipped
path — not behind a diagnostic flag. This is the cleanest
smallest-fix item found. (Precedent in-repo: unbounded-name
inflation was already recognised as a hazard at
`scene_runtime.mjs:142`.)

### H4 — Full-global snapshot/restore per reentrant callback (severity: Medium, web)

`invokeNested` (`scene_threads.mjs:429-436`) snapshots every
mutable global plus the 32x64-bit FP bank (two wasm calls per lane)
before any reentrant guest callback and restores after
(`scene_threads.mjs:227-253`). Callers: looper callbacks
(`scene_threads.mjs:782`), thread-exit callbacks
(`scene_threads.mjs:1017`), and qsort comparators
(`scene_libc.mjs:707`). In an input/render-heavy match the looper
path fires per event; the entry profile puts snapshot+restore+
global get/set at ~24% of CPU. Note the audio pump does **not** use
this path (it uses `threads.invoke` on a dedicated worker
instance, `scene_runtime.mjs:1585-1600`) — audio cost is not H4.

### H5 — Audio pump coupled to rAF; pump is a driver, not overhead (severity: Medium, web)

`pumpAudio()` is invoked only from the rAF frame loop after
`step()` (`run_v2.mjs:1007-1009`), paced to the 23.22 ms
buffer duration when the sink runs and to a 250 ms token pace before
the first gesture (`scene_runtime.mjs:1648-1667`; sink-running
branch and callback-in-flight guard at `:1646-1655`).
A/B proof: `?audio=0` leaves menu untouched (52.5/s) but collapses
in-match to 15.8 presents/s with p50 gap 67.7 ms and halves the
host-call rate — the guest is *waiting* on the missing callbacks.
Implications: (a) do not "optimise" by slowing the pump; (b) any
main-thread stall (H1-H4) delays pump callbacks, the mixer thread
waits, and presentation stalls behind it — the feedback loop behind
the bucket variance; (c) pre-gesture menu music runs at the 250 ms
token pace (~4 callbacks/s observed), which is deliberate
(`scene_runtime.mjs:1652-1654` comment) but means first-load
behaviour differs from post-click behaviour; (d) hidden-tab rAF
throttling pauses the pump entirely (known, W1.4/L7) while guest
threads keep presenting — audio and video clocks diverge by design.

### H6 — Presents counter is not displayed FPS (severity: Medium for measurement validity)

The bridge's `eglSwapBuffers` handler does `gl.flush()` and
counts a present (`web/gles_bridge.js:1214-1224`); the runtime
counts the same event again as provenance
(`run_v2.mjs:475-493`, throttled UI text only). Nothing waits for
compositor/vsync, and headless Chrome has no display backpressure.
The canvas is 1920x1080 (`index.html:46`) even in a 1280x760
viewport, so real-window cost includes larger draws + compositing
that headless does not reproduce. Therefore headless presents/s is
an upper-bound proxy for swap *submission* rate, and the user's
visible-window experience ("very laggy, unstable FPS") is expected
to be worse than every number in this audit. This audit was
constrained to headless-only runs; the real-window number remains
unmeasured and is the first gate below.

### H7 — Allocation churn / GC pauses (severity: Medium-Low, web)

H3 allocates ~100k objects/s in-match; H4 allocates snapshot arrays
(+64 BigInt lanes) per nested callback; `recordCall` also retains
`bootCalls`/`calls` windows. Observed: performance.memory
usedJSHeapSize swings of tens of MB between 250 ms samples in-match,
CDP usedSize growing menu -> match (43.6 MB -> 145.0 MB clean run;
audio-off 44.2 MB -> 120.3 MB), GC 1.21% self-time in the entry
profile with (program) 6.18% unattributed. Minor GC pauses plausibly
contribute to the p95/max tail (88-102 ms gaps) but are not the
primary cause: gaps of 30-40 ms with a perfect rAF clock point at
slice/bridge work (H1/H3/H4) first.

### Native contrast

Native menu pacing is smooth and cheap (user 2.10 s / 9.11 s wall =
23% of one core) because guest threads are real OS threads and the
audio feeder is deadline-paced independently
(`opensles_shim.c:479-497`). The native swap counter
(`port/src/egl_shim.c:1948-1967`) likewise reports uncapped
offscreen pacing, not vsync performance. In-match native pacing was
not measured (no input taps in this audit) — "native is fine" is
proven only for menu.

## Suggested fixes (smallest first, with risk)

1. **Ring-buffer the call trace; stop shifting.** Replace
   `stats.calls.shift()` (`scene_runtime.mjs:377`) with a
   head-index ring or overwrite-in-place ring, and make the
   per-thread lookup a `Map` keyed by thread id (`:373`).
   Optionally skip object allocation entirely when no diagnostic
   consumer is attached (keep `callCount` + `lastHost`).
   *Risk: Low.* Pure host-side bookkeeping; existing tests that read
   `stats.calls` tail semantics must be checked. Expected: removes
   a perpetual ~100k/s allocation+memmove tax in-match.
2. **Thread the quantum as a diagnostic knob and A/B it.**
   `opts.quantum` already exists (`scene_runtime.mjs:486`);
   expose `?quantum=N` in run_v2 and measure presents variance at
   1024 / 4096 / 16384 in menu and match. *Risk: Low (measurement
   only).* Larger quantum = fewer macrotask yields but coarser
   fairness (worse entry responsiveness); smaller = the reverse.
   Pick per-phase (fine during load/entry, coarse in steady match)
   only if data supports it.
3. **Decouple the audio pump from rAF.** Drive `pumpAudio`-class
   pacing from a timer aligned to the buffer clock (the native
   timer-pump shape, `opensles_shim.c:479-497`) or from the
   AudioWorklet render callback, keeping the existing single-flight
   guard (`scene_runtime.mjs:1646`) and due computation
   (`:1662-1668`). *Risk: Medium.* Pacing drift/overrun must keep
   the `audioPumpDue` invariants (2-3 buffer cushion,
   ~46-70 ms); hidden-tab semantics change (pump should still pause
   when the tab is hidden — visibility gate required). Expected:
   audio no longer starves behind render hitches (breaks the H5
   feedback loop); does not by itself fix H1/H3.
4. **Reuse snapshot buffers in invokeNested.** Cache the bindings
   array (already cached, `scene_threads.mjs:206-222`) and reuse
   flat value/FP arrays instead of allocating per call
   (`:227-253`). *Risk: Medium.* Reentrancy correctness is the
   whole point of the snapshot; buffer reuse must be per-thread and
   save/restore must remain exception-safe (`try/finally` at
   `:433-435`). Expected: cuts the ~24% entry-window JS overhead
   and its GC churn.
5. **Reduce per-host-call register traffic.** The host import writes
   X0-X7 and reads X0 back through exported globals on every call
   (`scene_threads.mjs:307-319`, `host_adapter.mjs:73-104`);
   profile shows reg_write/reg_read at ~2.4% combined self-time in
   entry, likely more in match. Cache the `g0..g7` Global objects
   per instance instead of property lookups. *Risk: Medium-Low.*
   Must preserve the ABI exactly (other shims read the same globals);
   validate with `validate_scene_threads.mjs`.
6. **Measure the real window before deeper surgery.** Run the same
   probe offscreen-but-visible via `tools/cover/launch.mjs`
   defaults (headless: false, window at -4000,-4000) — explicitly
   *not* done in this audit per its headless-only constraint — and
   record compositor-presented frames (e.g. `requestVideoFrameCallback`
   on the canvas) alongside guest swaps. *Risk: Low (measurement).*
   This decides how much of the user's lag is H6 (display path)
   vs H1-H5.
7. **Entry-load grace (larger, later).** During match entry, keep the
   quantum fine and/or defer nonessential guest threads so
   presentation and audio stay alive through the ~2.5 s decode.
   Guest decode itself (`f_3009b0`) is not port-fixable without
   changing guest behaviour, which is out of scope.
   *Risk: Medium-High.* Needs per-thread priority knowledge; do not
   attempt before 1-4 are measured.

## Limitations

- Headless Chrome only (task constraint): no real-window, vsync,
  compositor, or visible-display measurement. Headless presents/s is
  a swap-submission proxy (H6), not user-perceived FPS.
- n=1 per configuration. Menu/match/audio-off comparisons are
  within-session-family, not distributions. The R4.1 menu number
  (31.9/s) vs this audit (51.5-53.3/s) discrepancy is unresolved.
- Profiler run perturbs the entry window it measures (1 ms sampling);
  its match window is a separate session.
- `?audio=0` run showed a different thread-state pattern
  (7 threads, different done-set), so part of its collapse could be
  session variance — but menu parity (52.5 vs 51.5-52.0/s) plus the
  halved host-call rate make a pure-variance explanation unlikely.
- Marker semantics: `0x3a7000` int16 is used only as the
  `nav.mjs` entry gate (>10); its in-match drift (120 held for
  ~0.75 s, small decreases) is not interpreted as FPS.
- In-match gameplay was passive (no driving input after entry);
  input-heavy play may add looper/snapshot load (H4).
- Native: menu only, offscreen, uncapped; no in-match native data.
- Probe overhead: the in-page sampler (250 ms), rAF recorder, and
  presents setter add small main-thread work; menu rAF gaps staying
  at 16.7 ms p50 suggests it does not distort cadence materially,
  but absolute present rates carry probe overhead in the conservative
  direction.

## Regression gate

- Re-run the three exact probe commands above (clean, profile,
  audio-off): expect exit 0, BOOT OK after clear+reload
  (~1,922 ms this audit), zero pageerrors, `firstFailure == null`,
  menu ~52 presents/s flat buckets, match buckets variance and
  p95/max gaps recorded (not asserted — no budget exists yet, P8),
  audio callbacks ~41-43/s in-match when on, and audio-off match
  presents materially below audio-on. Any fix must move these
  numbers in the predicted direction (fix 1: host-call rate at equal
  presents should cost less CPU/profile time; fix 3: audio-off
  penalty should shrink or vanish as a pacing effect).
- Native: re-run the `time -l` command; expect exit 0,
  `[swap]` intervals ~90-97 fps offscreen, audio ~42.9/s
  dropped=0, no crash markers.
- Existing gates that must stay green: `cd web && npm test`,
  `node wasm_translator/validate_scene_threads.mjs`,
  `node wasm_translator/validate_scene_compile.mjs`,
  `node wasm_translator/test_scene_save_roundtrip.mjs`,
  `node wasm_translator/test_lifecycle_recovery.mjs`,
  `node wasm_translator/test_music_bridge.mjs`.

## Suggested status (parent to apply)

- R4.2 diagnosis: the lag complaint is **reproduced as variance +
  entry stall**, not as uniformly low FPS. Menu: no defect found
  headlessly. In-match variance: Medium-High (web). Entry stall:
  High (web, guest-compute bound, corroborates W1.4/M2).
  Desktop budgets (P8) should be defined on p95/max frame gaps and
  entry-stall duration, not mean presents/s.
- This record does not update PLAN.md / PORTING_ROADMAP.md / README.

## Cleanup verification

- `wasm_translator/scene.wasm` SHA-256 re-verified after all runs:
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`.
- No probe Chrome, no `pbnative`, and no probe `http.server`
  process remained at session end (ephemeral probe ports closed by
  the probes; the user's pre-existing server on 8011 and their
  regular Chrome were not touched).
- Scratch probes/outputs live outside the repo under the approved
  temp dir (`r42_fps_probe*.mjs`, `r42_*.out`) for inspection.
- Only this file was created in the repo by this audit; no source,
  engine, asset, PLAN, roadmap, or README files were modified.
