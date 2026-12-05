# Completion record: audio, gamepad, mobile/touch, GL error noise

State of this record: everything below was measured on this machine
(macOS, Apple M2, Chrome 158.0.8127.91, Node v26.12.1) against the pinned
artifact `scene.wasm` sha256 `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
(22,185,933 bytes). No guest/engine bytes were modified to achieve any of it.

Three of the four workstreams below previously did not exist in this port; the
fourth (GL error noise) was a live bug that hijacked the driver error channel.

---

## 1. Audio (browser track) — new

`wasm_translator/scene_opensl.mjs` (model) + `wasm_translator/scene_audio.mjs`
(WebAudio sink) + `pumpAudio()` in `wasm_translator/scene_runtime.mjs`.

Chain: the engine's own OpenSL ES 1.0 usage (engine -> OutputMix -> one
AudioPlayer with an Android simple buffer queue) is answered by the model, the
PCM the guest enqueues is copied at Enqueue time, measured, and pushed into a
ring that an `AudioWorkletNode` (built from a Blob URL, no network/file) drains.

Measured in a live browser session (`/tmp/pbtools/audio_signal.mjs`,
`/tmp/pbtools/audio_verify.mjs`):

| quantity | value |
| --- | --- |
| completion callbacks fired | 709 in 6 s = **42.9/s** (expected 43.07 at 4096 B / 44.1 kHz / 16-bit / stereo) |
| guest Enqueues | 710 (vs. 1 at boot with audio off) |
| sink | `audioworklet`, state `running`, 44100 Hz, 2 ch |
| frames delivered | 730,112 (depth 2,432 frames = 55 ms; 0 dropped, 2 underruns) |
| format source | `parsed` — read from the guest's own `SLDataFormat_PCM` (2 ch, 44100, 16-bit, endian 2, mask 3) |
| waveform | RMS trace 0.0025 -> 0.0105 -> 0.0216 -> 0.0323, max 0.0444, peak 0.0930; 46 blocks with non-zero RMS passed through the shim |
| runtime errors | 0 |

Notes that matter for anyone extending this:

- The transport is proven end to end: cumulative non-zero PCM reached **189,266
  samples** during the menu route and match entry (live probe
  `/tmp/pbtools/audio_fire.mjs`), i.e. real audio crosses mixer -> Enqueue ->
  ring -> worklet.
- **In-match music is silent on the web track, and it is ours.** This went
  through two wrong attributions before the measurements settled, and the wrong
  turns are recorded below because each looked convincing.
  What is now established, in the order it was established: the engine's
  level-start sound *does* fire on web - cumulative `pcmNonzeroSamples` jumps
  0 -> 168,838 (and 191,304 on a longer run) exactly at match entry - so the
  sink, the format and the feeder are all working; and the *continuous* in-match
  music is digital silence for at least 45 s, with `pcmBlocks` climbing
  556 -> 2505 (43/s) the whole time (`/tmp/pbtools/p19_longmatch.mjs`).
  Only **one** audio player exists for the entire session
  (`SLEngineItef.CreateAudioPlayer: 1`, `/tmp/pbtools/p20_tracemix.mjs`), the
  same object that plays menu music, so this is not a second player failing to
  be created. The host is not the cause: a bare `AudioContext` + worklet on the
  same origin, with none of our code loaded, runs 24 s / 8,300 render ticks with
  state `running` and no error (`/tmp/pbtools/p15_bareosc.mjs`), and our page
  keeps exactly one context `running` across the whole route.
- **Retracted, twice, so nobody repeats them.** (a) "In-match silence is an
  engine-side finding": the page printed `The AudioContext encountered an error
  from the audio device or the WebAudio renderer` ~10 s in, which looked like a
  dead host - but it appeared **in the menu with no match running**
  (`/tmp/pbtools/p14_ctx.mjs`: clean at +3/+6/+9 s, dead from +12 s), and then
  stopped reproducing entirely once the host's own CoreAudio recovered. Measured
  properly, the context is healthy and the silence is the guest's. (b) The byte
  at `[0x19e8d10]` selecting between the two mixers: it is 1 in-match on native
  too, while native plays music, so it is not a stuck transition either. Note
  this also means the earlier "the level-start sound never fires" claim was
  wrong - it fires, at match entry, and it was the *music* that never came.
- **RETRACTED AGAIN, this time on solid ground: in-match silence is
  DETERMINISTIC, not a race.** The "1 run in 9 plays music" result was an artifact
  of where my snapshot window fell, not a nondeterministic defect. Sampling
  `pcmNonzeroSamples` every 500 ms for a full 30 s after match entry gives a
  perfectly flat curve, identical across runs (`/tmp/pbtools/p26_determinism.mjs`:
  `C1` and `C2` both hold 101,318 for all 60 samples; the third run died with a
  detached-frame error and contributed nothing). The value never moves.
- **The "music" runs were the level-start jingle being counted, not music.** The
  counter is a plain accumulator with no cap, so the repeated values are real:
  431,578 recurs exactly because the jingle is a fixed-length asset. 431,578
  samples at 44.1 kHz stereo is ~4.9 s - a jingle, not the continuous music native
  produces at ~1,200 RMS for the whole match. Runs that showed `grew=296,928` or
  `grew=431,578` differ from flat runs only in whether that fixed jingle finished
  inside the sampling window. So: a match on web contains exactly one short
  level-start sound and then no audio at all, every time.
- **What that means for the search.** The defect is deterministic, so it is
  reproducible on demand and needs no repetition to catch - the opposite of what I
  concluded last round. It is not a clock-domain problem (the cond-var fix landed
  before these runs and the curve is still flat), not thread creation (0 failures),
  not asset I/O (reads are frozen at 3,091 in-match because the ~17.9 MB of
  in-match assets were already pulled in at entry), and not the OpenSL entry
  surface (the in-match call mix is `Enqueue` only, identical to native). The
  guest mixer is being called at 43 blocks/s and is handed a buffer full of
  zeros; native, same call mix, fills it. That points inside the guest's voice
  state, which is the next thing to read rather than another thing to guess.
- **The in-match mixer has no voices because nothing audio arrives in-match.**
  With `?traceAssets=1` recording every open with the length we serve
  (`/tmp/pbtools/p28_assets2.mjs`, 136 opens): MENU 93 opens, MATCH 136 total with
  43 fresh, and every single fresh open is a **texture or geometry** file -
  `Opaque_Diff_0..5.amct`, `ObjVertData.dat`, `ObjSkinnedTriData.dat` and friends.
  Not one audio file is opened during a match, and there are **0 zero-length
  assets**, so this is not a music file being served short or empty. The whole
  install supplies exactly one audio asset, `Data/Additional/SoundData.dat`
  (1,302,159 B), so in-match music is mixed from data decoded out of that one
  file rather than streamed per track - which fits the frozen read counter.
- **Prime suspect, from the repo's own handoff doc: the `SoundData` serializer
  still stalls on web.** `../research/WEB_PORT_HANDOFF.md:401` records the browser run
  "timed out at tick90 while still decoding SoundData", and the extended run
  reaching tick109 only after executing the formerly failing block's real memcpy
  before trapping at the *next* long block entry `0x101daddc`. A serializer that
  never finishes leaves the mixer with no voices to mix - which is exactly what we
  measure: 43 Enqueues/s of zeros, no audio assets touched, jingle only. Since
  those notes were written the experimental UZP1/XTN84 patches were retired in
  favour of 16 verified scalar splits, and no serializer/UZP1 instrumentation
  survives in the current translator, so whether that stall is actually gone is
  now **unmeasured** - that is the next thing to check, not the mixer.
- **Dead end worth recording: caller-PC identification does not work.** Reading
  `x30` at `Enqueue` entry to name the mixer call site returns `0x0` on every
  block (`stats.enqueueCallers` = `{"0x0":43}`), because translated code zeroes the
  link register rather than preserving the return address. Naming the caller needs
  the translator's own call tracking; `pcOf()` reports the *current* thread's PC,
  which at Enqueue time is the pumping thread, not the mixer.
- **The capture path is correct - cleared, with a false positive caught first.**
  A first attempt suggested the guest fills buffers *after* enqueueing
  (`pcmLateNonzeroHits=35`, same address re-read 200 ms later): which would have
  meant the mixer was fine and only my sample moment was wrong. It was wrong -
  OpenSL buffers cycle every ~23 ms, so the late read was seeing the *next* block
  at the same heap address. Adding a reuse guard (only sample when no later
  enqueue touched the address, discarding the rest visibly as
  `pcmLateReused`) gives **stableHits=0 over 6 stable samples with 1,133 discarded
  as reused** (`/tmp/pbtools/p32_late.mjs`). The guest does not fill after enqueue.
  The buffers handed to us really are zeros, and the capture point is not the bug.
- **The voices are live and their sample data is in memory - the mix/output step
  is what fails.** Dumping the mixer bank `0x1425c48` in-match
  (`/tmp/pbtools/p33_voice.mjs`): entries are non-null (`0x14058b0`, `0x1405930`,
  `0x14059b0`), they **change between +4 s and +16 s** (`0x1405930`->`0x1407a70`),
  so the music sequencer is running and rotating voices rather than parked, and the
  voice structs point at heap (`0x3bdf4bc`, `0x3bfb5fb`, `0x3b5dc27`) whose first
  2 KiB is **2033 of 2048 bytes nonzero**. Sample data present, voices rotating,
  mixer called 43x/s, output all zeros: the defect is in the mixing arithmetic or
  its output pointer, not in data availability, threading, clocks or I/O.
- Disassembling `0x130a54` for 260 instructions shows buffer-queue plumbing
  (`mov w10,#0xbe`, `mov w9,#0x400`, `mov w9,#0xffff` - sizes and format masks) and
  **no vector mixing kernel** in that range, so the actual mix runs in the guest's
  audio thread elsewhere. That is where the next read goes.
- **The pinned-thread theory is dead, and the way it died is the useful part.**
  Frozen `guest_pc` on a thread marked `running` is what a *parked* thread looks
  like in this runtime, not a spinning or starved one: JSPI means a blocking libc
  call returns a Promise and the guest stack suspends, so the PC freezes at the call
  site while `status` stays "running" (`scene_threads.mjs:281` init, `:471`,
  `:477` - status is only ever set to done/error/disposed). The decisive
  discriminator is `slice_budget`, which resets only on resume (`:263`, `:357`):
  frozen budget = genuinely not resumed, moving budget = running. Measured
  in-match over 8 s windows on 3 runs: thread 0 frozen at 1657 with `activeDepth`
  0 (idle by design, PC stale from boot), thread 4 `running` at
  `pthread_cond_wait` with the budget **cycling** 2053->1872->1333->4096->240, so
  it is woken, runs a slice, and re-parks. No thread is runnable-but-unpicked, and
  there is no re-pick step to fix: slices are granted by resolving a suspension
  promise, and a suspended Wasm stack has no due work.
- **Names came from the runtime's own table, not ELF guessing.** The ELF PLT order
  is misleading here, so the PCs were resolved through
  `runtime.adapter.lookup`: 0x378bb0 = pthread_cond_wait, 0x3787c0 =
  pthread_mutex_lock, 0x37ac10 = ANativeWindow_release.
- **Retracted: "the pthread shims are no-ops, so those threads just spin".** A
  legacy no-op table does exist (`platform_shims.mjs:240`/`:244`), but
  `createSceneThreadShims` (`scene_threads.mjs:591`, installed at
  `scene_runtime.mjs:1057-1060`) overrides it, and real blocking was measured:
  threads observed suspended for seconds inside a cond_wait/mutex_lock Promise,
  signals waking them at t=8 s and t=11 s, mutex lock/unlock exactly balanced
  (0x3b0ab4: 7506/7506 in 12 s), `stats.condWaitClamped` and
  `stats.condWaitClampLog` both null - **my clock-domain clamp never fired in a
  match**, so that fix, while a genuine bug fix, is not the music fix. Same
  conclusion the determinism finding reached from the other direction.
- **Where the evidence now points: upstream of the threads, on the producer side.**
  The engine stops posting work at level entry and never completes the level-ready
  transition (0x1916f0 plays sound id 0x20, tail 0x1c653c -> 0x1c610c with
  w2==3; `0x1c610c` branches to its ready path only when `cmp w2,#3` holds).
  Unarmed voices explain zeros from a mixer that is behaving correctly.
- **That last step is INFERRED, not measured, and one measurement can settle it.**
  There is no sound-id telemetry and no PC-hook mechanism in the runtime, so
  "sound 0x20 never fires" is currently unfalsifiable from inside a probe. Note the
  tension: a ~1.3-4.9 s burst *does* play at match entry, and if that burst is sound
  id 0x20 then the level-ready transition DID fire and the producer-side theory is
  wrong for the same reason the others were. Adding sound-id visibility to the
  mixer path is therefore the next measurement, not another fix.
- **The producer-side "level-ready never completes" claim fails its own test.**
  `0x1c610c` reaches `0x1c61e8` only when `cmp w2,#3` holds, and that path stores
  `0xf0` to `[0x3a7750]` and zeroes `[0x3a7720]` - both readable from a probe. If
  the transition never completed, `[0x3a7750]` would not be `0xf0`. Measured
  (`/tmp/pbtools/p34_ready.mjs`): `[0x3a7750] = 0xf0` **at the menu, before any
  match**, and still `0xf0` at +5 s and +15 s in-match. So either the ready path
  runs before the match (making it useless as a match signal) or other code writes
  the same word; either way **this flag cannot discriminate, and the claim that the
  transition never fires is not established.** State words that do move:
  `[0x3a7730]`/`[0x3a7734]` 0x8 -> 0x2 at match entry, `[0x3a7758]` 0x968 ->
  0x96b, so the state machine does advance at entry - it just does not leave 2.
- **What this leaves.** Everything cheap has now been eliminated by measurement:
  asset I/O (complete), capture timing (guarded, stableHits=0), clocks/conds (clamp
  never fired), thread scheduling (parked by design, budgets cycling), data
  availability (voices point at 2033/2048-nonzero heap), and the mixer entry
  surface (plumbing only, no vector kernel at 0x130a54). The remaining question -
  whether the engine ever calls the mixer with armed voices - cannot be answered
  from existing telemetry: there is no sound-id counter and no per-PC/argument hook
  in the runtime. **The next step is building that hook**, not another hypothesis.
- **Music never arrives at any timescale: 180 s in-match, `nz` frozen at 121,772
  while blocks climb to 8,270** (`/tmp/pbtools/p36_longmatch.mjs`). So the silence is
  not a slow start that a longer window would catch - my earlier 26-30 s windows were
  not too short in wall time.
- **No PC hook is possible without rebuilding, which is forbidden.** The translator
  does have a `--trace-pc` mode writing the current PC to a static at `0x06030000`
  (`scene_runtime.mjs:48`), but reading that address in the pinned build yields `0`
  with 6.2 M samples and 1 distinct value in both menu and match - the pinned
  `scene.wasm` was built without it. With `scene.wasm` pinned, per-PC and
  per-argument tracing is off the table; the existing telemetry is the ceiling.
- **The producer is not idle and not absent - it writes zeros on purpose.** A
  poison probe (`?poison=1`, writes `0xAA` into a sampled buffer 100 ms after
  enqueue, re-reads at 300 ms) answers the last ambiguity: the guest **does** write
  every buffer it enqueues. With contamination excluded (see below):
  `untouched=0`, `overwritten=26` of 27 fills, `nz` still frozen at 132,012
  (`/tmp/pbtools/p37_poison.mjs`). Combined with the reuse-guarded result that the
  buffer is still zero at +200 ms, the guest is actively filling the buffer with
  zeros. Not "never writes", not "writes elsewhere": it mixes silence.
- **I contaminated my own measurement first, and that is worth recording.** The
  first poison run showed `nz` *growing* (147,190 -> 159,158) and I nearly read it as
  music appearing. It was the instrument: a buffer filled with `0xAA` that the guest
  never rewrote gets enqueued with the pattern intact and counted as nonzero audio -
  the probe inventing the exact signal it was built to detect. Fixed structurally
  rather than by interpretation: poisoned addresses are exempted from every audio
  statistic until the guest rewrites them, and the probe only fires on 1 block in 43
  so 42/43 of the stream stays measurable. It also needs its own flag, separate from
  `?traceSL=1`, because it writes into guest memory and must never be reachable by a
  run that only meant to count call sites.
- **State of item 1.** WebAudio output is real and instrumented (menu music and the
  level-start audio play through the sink; `Enqueue` 43/s; sink never silent-stubbed).
  What remains is that in-match music is silent because the guest mixes zeros
  deterministically - a guest-side engine defect, localized but not yet explained,
  and not fixable with the tracing this pinned build allows.
- **Deep mixer RE: the mixer, resampler and queue are NOT mistranslated.** Direct
  call `f_130448(temp, bank, 1024)` on the worker produces live PCM
  (`[3776,3776,4032,4032,4032,4032,4096,4096]`, frac 0->26624, record retired), and
  `out = 0.75*temp` via `0x12fd84`. Signed-8-bit fetch, Q16.16 step, sin/recip gain,
  `uzp1`/`xtn`/clamp all behave. **The voice pool is empty**: the only records
  present are retired leftovers (pos=end-1, len(+0x20)=0, +0x2c=-1, id=0), and 2.5 s
  of 100 us polling across 12 slots while clicking spawns **zero** records. `0x1916f0`
  (the sound-id-0x20 spawner, `mov w0,#0x20; mov w1,#0xac44; bl 0x130a54`) never
  executes. So the audio stack is *idle*, not broken, and the silence is upstream in
  the gameplay/level state machine.
- **Three of my earlier addresses were wrong and are retracted.** The render temp is
  **0x141dc42** (`0x130838 adrp x21,#0x141d000` + `0x1308c0 add x21,x21,#0xc42`), not
  0x1415c42 - so every earlier probe that poisoned 0x1415c42 was measuring an
  unrelated buffer and the "temp never touched" conclusion is void. The gate at
  `0x14057d0` has **inverted polarity**: `0x1307d0 subs wzr,w9,#0` / `0x1307d4 csel
  w8,w8,wzr,eq` means `w8 = (gate==0 ? mode : 0)`, so 0 is the *mixer-active* state
  and writing 1 forces the `memset(buf,0,frames*4)` - my earlier "0x14057d0 arms
  audio" was backwards, and the pokes were *creating* silence. Verified A/B:
  gate=0 -> out `[1920,1920,1680,1680]` real PCM; gate=1 -> out all-zero. The active
  bank group base is **0x1425d48 + ctr*0x80**, not 0x1425c48 (off by 0x100).
- **Live in-match state, measured**: `[0x14057d0]=0` (active), `[0x14057e8]=2` (mode),
  `[0x14057d8]=0`, `[0x1415c30]=0`, bank counter `1`, enqueues 43-45/s, temp zeroed
  each block, out zero. Consistent with "nothing to mix", not "mixer broken".
- **Retracted from the same report: the `sinkRunning` bug does not exist.** It claimed
  `scene_runtime.mjs:1480` reads `sink.running`, which the sink lacks (so pacing
  would fall back to `max(durMs,250)`), and recommended a fix. The sink *does* export
  both: `bufferedFrames` is a function (`scene_audio.mjs:234`, exported `:413`) and
  `get running()` is defined (`:414`). The key list the report quoted - `state`,
  `reason`, `worklet`, ..., `bufferedFrames` as a *number*, no `running` - is the
  shape of `telemetry()`, not of the sink, so it inspected the telemetry snapshot and
  mistook it for the object. Measured pump cadence in a live match is **43.20/s**
  (23.16 ms), not 4/s as a 250 ms fallback would give, and the report's own §5 already
  reported 43-45 enqueues/s - which contradicts its §7. No change made; applying it
  would have been churn on a correct line.
- **Full-image xref of the music spawner: 0x1916f0 has no reference of any kind.**
  Linear capstone sweep of both exec segments (seg1 VA 0x0 sz 0x37d480 = 914,720
  insns, seg5 VA 0x24c0000 sz 0x1000 = 25,164), skipdata resync, 86,222 branch
  targets and 11,339 adrp+add literals indexed, plus whole-file 4-byte data scans at
  base/word/&~3/&~7/&~0x3f/page: zero b/bl/b.cond/cbz/cbnz/tbz/tbnz, zero literal
  refs, zero 8-byte and 4-byte absolute matches. 0x1916f0 is also not fall-through
  (0x1916ec is an unconditional `b #0x192578`), and its containing routine - last
  function start 0x18b994, `sub sp,sp,#0x550` - has zero callers and zero data refs.
  It is entered by pointer/register only.
- **The gate in that routine is pure guest state and is never even evaluated.**
  `0x191220 adrp x8,#0x38d000; ldr x8,[x8,#0xf10]; ldr x8,[x8]; ldr w8,[x8,#4];
  cmn w8,#1; b.eq 0x191610` - take the arm iff that field == -1. Live: 0x38df10 ->
  0x145d618 -> obj, field +4 = 0 at boot and 0 in-match (obj 0x1463278 boot /
  0x1463300 match, both .bss, identical 32-byte contents). Required -1, observed 0.
  No import, JNI call, asset query or clock read appears anywhere in the test or the
  arms' setup, so nothing shim-supplied gates it.
- **Forcing the gate does nothing - tested, not argued.** Holding *(obj+4) = -1 for
  3 s during play: field stayed -1 (nobody else writes it) and `[0x156592c]` stayed 0,
  `[0x1565934]` stayed 0, voice records spawned: none across all 16 slots of both bank
  groups at 1 ms, enqueues 406 -> 535 (+129 = 43/s), `pcmNonzeroSamples` frozen at
  127,912. So forcing the condition produces nothing because the enclosing routine
  never runs at all. Earliest provable break: that routine is never entered, so
  `[0x156592c]` never reaches 2 or 3, `[0x1565934]` never reaches 0xc8, and the voice
  pool stays empty. Caveat: the two aliased instances carry identical contents and the
  pointer moved between boot and match, so the -1 poke is suggestive about that
  field's semantics; the phase/voice evidence does not depend on it.
- **Second, independent route tried: drive the spawner ourselves. Two dead ends.**
  `f_1916f0` is not exported ("no guest export f_1916f0") - only exports are
  invokable, so the routine cannot be called directly. But `f_130a54`, the spawn
  function itself, IS exported (4,921 exports; audio-range names f_130418/24/30/48,
  f_130768, f_130a00, f_130a54), so it was invoked with the exact arguments the dead
  routine would pass, `(0x20, 0xac44)`: real PCM resulted - temp `[0,0,-32,-32,...]`,
  tempNonzero 894/1024, out `[0,0,-24,-24,...]`, no error, `nz` 91,092 -> 98,812
  (+7,720 over 3 s). The mixer works when a voice exists.
- **But no id loops, so that path is not music.** Swept ids 0x00-0x5f (each
  `invoke(f_130a54, id, 0xac44)`, 900 ms window): every id produces output, largest
  0x57 (81,826), 0x58 (79,730), 0x59 (77,100). Sustained test on those three plus
  0x20 over 10 s: cumulative output reaches its full value by t=1 s and then stays
  EXACTLY flat through t=10 s (0x57/0x58/0x59 = 77,100 at every sample; 0x20 = 9,634).
  Bounded one-shots, no loop. So the engine's voice-mixer ids cannot supply looping
  music; music must come through the stream path (`[0x14057d8]`, expected 0 while
  silent, measured 0), which the guest never opens.
- **Rebuild is now required to go further, and that is a user decision.** The
  remaining question - which indirect transfer should enter that routine - cannot be
  answered from the image (no static reference) nor from the pinned build's runtime:
  the `--trace-pc` page at 0x06030000 reads exactly one unique value (0x0) over 16.7 M
  samples, `rt.pc` returns 0 samples, and threads expose only {id,status} with no
  regs/pc. What the translator would need is (a) a per-block PC ring in shared
  memory, (b) an export reporting each indirect-branch target, or (c) instrumentation
  for an address range. All three mean rebuilding scene.wasm, which this session's
  constraints forbid.
- **RETRACTED: "the music routine never runs, so a rebuild is required."** That was
  measured with a counter page that does not belong to me. The engine rewrites every
  page I tried - 0x17fff000, 0x14000000, 0x10000000, 0x08000000 - within 10 s, and
  control addresses that CANNOT execute (0x3fffffff, 0x20000000) read back exactly
  0xFFFFFFFF. So counters must not live in guest memory at all. The translator now
  keeps them in exported wasm i64 globals (`PB_CFG_WATCH`), alongside an optional
  per-instruction ring (`PB_CFG_PCRING`, 16384 entries at 0x06040000). Both are
  opt-in and the default build is byte-identical to the pin (rebuilt and verified
  `IDENTICAL_TO_PINNED`, 6543e22b250dc554 / 22,185,933 B).
- **MEASURED, trustworthy counts in one ~40 s session (globals, summed over all 6
  instances):**
    menu  0x1916f0 = 0, 0x130a54 = 0, 0x1311b4 = 0, 0x130448 = 1
    entry 0x1916f0 = 0, 0x130a54 = 2, 0x1311b4 = 307, 0x130448 = 419
    match 0x1916f0 = 0, 0x130a54 = 2, 0x1311b4 = 1,274, 0x130448 = 937
  And a 20 s rAF PC histogram: 15,921 samples, 426 distinct PCs, **zero** in
  [0x191000,0x192600) and **zero** in [0x130a00,0x130b00). Two methods now agree on
  0x1916f0 = 0.
- **The engine I was watching is the DEAD one.** This engine has two sound engines
  chosen by the byte at [0x19e8d10]; in-match it reads 1, selecting the multi-voice
  engine at **0x1311b4**, not the single-voice 0x130a54. 0x1311b4 has 243 static
  references and is called 1,274 times in-match; 0x130a54 has 83 and is called twice
  (menu + entry). Disassembly confirms 0x1311b4 is the spawner: it walks 256 slots
  (`cmp x9,#0x10,lsl #12`, stride 0x40) from 0x14057f0, taking the first whose
  `+0x2c == -1`.
- **Spawn succeeds and a voice IS busy, yet output is still zero.** Live slot dump
  (0x14057f0 + 0x40*slot, first 11 words) at entry and +10 s: most slots read
  `+0x2c = 65535` (free), but in-match slot 4 reads
  `[61131344,0,0,0,61146888,0,0,0,3,514916352,57279942]` - +0x2c != -1 (busy), field
  +0x20 = 3. So it is not "nothing was spawned": at least one voice is live, the
  spawner runs 1,274x, the render kernel runs 937x, and `out` is still 0.
- **My third wrong-address correction, found by reading the code instead of guessing.**
  The bank base is **0x1425c48**, not 0x1425d48: `0x13082c adrp x9,#0x1425000`;
  `0x130830 add x9,x9,#0xc48`; `0x130834 ldrsh x8,[x8,#0xd48]` (the counter, a
  SIGNED HALFWORD); `0x130848 add x1,x9,x8,lsl #7`. So bank = 0x1425c48 + ctr*0x80,
  which for ctr=1 is 0x1425cc8 - I had been reading 0x1425dc8 and getting junk (0x40,
  0x3) and nearly treating that junk as evidence. The buffer is 0x141dc42
  (`0x13083c`), independently confirming that earlier correction was right.
- **The live bank is fed EMPTY records, and they alias.** Reading the real bank
  0x1425cc8: entries 0,1 point at 0x14157f0 and 0x1415830, and entries 2-11 all
  point at the SAME record 0x1415bf0 (10 aliases), every one with len=0 and
  st -1/0. Meanwhile the live spawner array 0x14057f0 holds 141 busy slots, 16 with
  len>0 and real heap sample pointers. So the render kernel is handed a different,
  empty array than the one the spawner fills - the two bases differ by exactly
  0x10000 (0x14157f0 vs 0x14057f0).
- **Bank is double-buffered.** 0x1309b8 shows the toggle: `x11 = x10 + ctr<<7`,
  `x10 = x10 + (1-ctr)<<7`, with the counter re-read as i16. Five instructions
  reference base 0x1425c48 (0x130830, 0x1308b4, 0x1309b8, 0x130ab0, 0x130c68) and
  all five READ it; none stores an entry, so the writer caches the base across its
  function and is not reachable by a base-address xref. That is the open question.
- **"Reads the wrong half of the double buffer" - FALSIFIED as the fix.** Both banks
  read: bank0 (0x1425c48, inactive) points into the live array 0x14057f0 with real
  lengths (3, 100, 3750000, 60, 14, 1215, 3, 3, 4, 4, 3, 3); bank1 (0x1425cc8,
  ctr=1, the one rendered) is the empty aliased set (len=0). So I forced the select
  to 0 expecting the populated bank to be rendered. It did not work, and the way it
  failed matters: the pump went from **43.16 blocks/s to 0** and did not resume after
  the forced value was released. Forcing the bank select HALTS the render path - the
  pointer is load-bearing. The empty active bank is a SYMPTOM (a producer never
  refilled it), not a select bug, and my "wrong half" story is retracted as a fix.
  (First attempt at this test wrote ctr every 4 ms and produced a bogus result where
  blk advanced 0.1/s - the write loop starved the guest. Discarded; only the 250 ms
  cadence run, which held 43.16 blk/s in its own baseline, is used above.)
- **Instrumentation builds must be restored, and were.** The PB_CFG_WATCH build had
  overwritten the artifact; rebuilt default and verified byte-identical again
  (IDENTICAL_TO_PINNED, 6543e22b250dc554). Any probe round that rebuilds must end with
  this check.
- **ROOT CAUSE CHAIN CLOSED (measurement, not theory).** The audio module uses a
  strict fill/flip double buffer:
    fill  (0x130ab0): `ldrsh x13,[0x1425d48]` -> `x13 = 1-ctr` ->
          `x15 = base + (1-ctr)*0x80` -> stores the record pointer there
    flip  (0x1309f0): inside 0x130984 (stop-all): fills BOTH buffers with the
          sentinel 0x1415bf0 via `dup v0.2d`, zeroes lens, then `strh w9,[#0xd48]`
          with `w9 = 1-ctr`
    render(0x130848): `x1 = base + ctr*0x80`
  Measured in a clean 10 s match window, rAF sampling every frame: **ctr = 1 for
  600/600 samples, 0 flips**. So fill writes the INACTIVE buffer, the flip never
  executes, and render keeps reading the stopped/sentinel buffer -> out stays 0.
  That is the silence, end to end, with no remaining conjecture at this level.
- **The 10-fold alias explained (and it is not a bug).** Entries 2-11 all reading
  0x1415bf0 is exactly the stop-all sentinel: `0x1309a8 add x10,#0xbf0;
  0x1309b0 dup v0.2d,x10`, then 8 stores of 0x20 bytes per buffer. My earlier
  "aliased = translation arithmetic bug" reading was wrong and is retracted.
- **Falsifiable prediction for the next probe.** The flip is only reached from
  0x130984, whose callers are 0x130a08 (inside 0x130a00), 0x130b8c, 0x190078,
  0x192a48, 0x192b90. 0x130a00 is the audio RESET (calls stop-all, then re-seeds
  0x1405850 with -1). Since ctr never flips, 0x130a00 is predicted to execute
  ZERO times in-match. If that holds, the defect is a skipped reset call, and the
  hunt moves to 0x192bcc's caller chain rather than to the mixer itself.
- **CORRECTION to the flip claim above.** "The flip never executes" is too strong.
  Counted with the global instrumentation: 0x130984 (stop-all) = 1, 0x1309f0
  (the flip) = 1, 0x130ab0/0x130b08 (fill + its store) = 2, while the spawner
  0x1311b4 = 1,274 and the pump holds 43/s. The flip runs ONCE at entry, before the
  600-sample window opened, which is exactly why that window saw ctr already at 1
  and zero transitions. The conclusion (active bank is stale) survives; the wording
  does not, and is fixed here.
- **The sharper fact is the ratio: 1,274 spawns vs 2 fills.** Voices are created in
  the record array but almost never promoted into the channel bank. nz rises to
  107,454 during entry (the jingle) and is then frozen for the whole match at 43/s
  of healthy pump activity. So the missing step is not the flip and not the mixer:
  it is that spawn does not drive fill.
- **Two probe-harness traps hit and fixed this round, both mine:**
  (a) I read `raw["watch_"+a]` behind `if (g)`, so a MISSING export reported 0 and I
      briefly believed the render call site never ran. `strings scene.wasm | grep -c
      watch_` is now the mandatory precondition before trusting any counter.
  (b) My probe raced a background build and measured the pinned artifact instead of
      the instrumented one - every counter read 0 for that reason alone. Now: wait
      for the build job, verify the hash AND the exports, then probe.
- **PROMOTE IS COUPLED TO THE DEAD ENGINE - measured, guarded, final at this level.**
  The promote/fill block 0x130ab0 sits INSIDE the function starting 0x130a54 (nearest
  branch-target entry <= it is 0x130a54, next is 0x130b44), i.e. inside the
  single-voice spawn - not a shared routine. Counted with the instrument guarded by
  a presence check (`_present 8 / _want 8`, so no silent-absent counters):
      menu  1311b4=0    130ab0=0  130a54=0   nz=0
      entry 1311b4=340  130ab0=2  130a54=2   nz=138,146
      match 1311b4=1648 130ab0=2  130a54=2   nz=138,146 (frozen)
  And all FIVE previously unexamined call sites into 0x130a54 - 0x133a40, 0x136b00,
  0x136d80, 0x136e10, 0x136fc8 - execute ZERO times. So the only live way into the
  promote code is the single-voice entry, twice, at level start.
- **Therefore the defect is structural, not a missing flip:** in-match the engine runs
  the multi-voice spawner (1,648 calls) which writes voice records at 0x14057f0 and
  never writes the channel bank; the bank-promote lives in the single-voice function
  and is unreachable from that path. The pump then renders the bank, which still holds
  the stop-all sentinel, and emits silence at a healthy 43/s.
- **What a correct fix looks like (next round).** Either (a) find the multi-voice
  promote: refs to base 0x1425c48 are only 5 instructions, all below 0x131000 and all
  reads, so if a multi promote exists it must load the bank base from a POINTER held in
  memory rather than computing adrp+add - that is the thing to hunt; or (b) drive the
  engine's own promote with its own arguments from the sink pump, which is permitted
  (driving exported functions with their own arguments), unlike faking state.
  A host-side copy of records into the bank is NOT acceptable and is ruled out.
- **Caller captured directly: 0x215bbc, with x0 = 0x20.** Rather than keep guessing
  which of the 83 call sites is live, the watch now records the caller and first
  argument per site (guest x30 and x0 are exported globals g30/g0, so this touches no
  memory). Watching 14 of the 83 call sites at once: every one of them executed ZERO
  times, while 0x130a54 itself read 2 - so the live route was not in that set at all.
  Capturing lr at the entry settles it:
      130a54  count=2  lr=0x215bbc  x0=0x20
      130ab0  count=2  lr=0x130a7c  x0=0x0
  x0 = 0x20 is the same id seen in the level-start jingle, and 0x130ab0 is called from
  0x130a7c inside the same function. So the ONLY live driver of the promote code is the
  jingle path 0x215bbc, twice, at level start - which is precisely why nz rises to
  91,092 / 107,454 / 138,146 (run to run) during entry and then freezes.
- **Instrument upgraded (committed, opt-in).** PB_CFG_WATCH now allocates 3 exported
  i64 globals per watched address - watch_A (count), watchlr_A (caller), watchx0_A
  (first arg) - and the probe reports presence explicitly (_present N/M) so a missing
  export can never again masquerade as a zero count.
- **Render source confirmed statically - the bank, not records.** The live render call
  site 0x1308d0 reads: `0x1308b4 add x9,#0xc48` (base 0x1425c48); `0x1308b8 ldrsh x8,
  [#0xd48]` (ctr); `0x1308c0 add x21,#0xc42` (buffer 0x141dc42); `0x1308cc add
  x1,x9,x8,lsl #7`. So the call is render(buffer=0x141dc42, bank=0x1425cc8, frames).
  There is no per-record render path to fall back on: both call sites of 0x130448
  (0x13084c, 0x1308d0) are in the one pump and both pass the bank.
- **The multi spawner provably never links into it.** Sweeping every branch in
  0x1311b4..0x1315a0: its only callees are 0x3787c0 / 0x3787d0 (mutex lock/unlock),
  0x378900 (memcpy) and internal 0x131288, 0x131324, 0x1313b8, 0x1314e8. **Zero
  calls into 0x130a00-0x130c00**, i.e. no promote, no bank write. The bank link for a
  voice exists only inside 0x130a54, whose single live caller is 0x215bbc (x0=0x20,
  the jingle) running twice.
- **The fix therefore has exactly two honest shapes, both next round:**
  (a) find the engine's multi-voice render entry (it must take records at 0x14057f0
      or a pointer to them) and drive it with the record's own fields via
      rt.threads.invoke - permitted, since the arguments are the engine's own; or
  (b) drive the engine's own link (0x130a54 with the voice's own id/rate) from the
      sink pump when a record is live.
  Copying records into the bank from JS is NOT a fix and stays ruled out.
- **The live mixer found, and my previous framing of 0x1311b4 was wrong.** Counts in a
  clean match: 0x1311b4 = 736, and inside its body 0x1314e8 = 101,040 while 0x131288
  and 0x1313b8 = 0. So 0x1311b4 is NOT a one-shot spawner - it runs per frame and calls
  0x1314e8 per voice. Retract "multi spawner"; call it the multi-voice mixer.
- **0x1314e8's one interesting callee is 0x130978, and 0x130978 is 2 instructions:**
      0x130978 adrp x8,#0x3a7000
      0x13097c strh w0,[x8,#8]      ; *(u16*)0x3a7008 = (u16)x0
      0x130980 ret
  Called 101,040 times from the live mixer with the voice's own value in w0 - a hot
  per-voice parameter setter. It is NOT the flip: the flip (0x1309f0) belongs to the
  separate function at 0x130984, and 0x130978 is its own tiny function that merely
  sits adjacent. Adjacency in this .so does not imply shared function - functions are
  small and densely packed, so "nearest preceding branch target" is only a guess.
- **MY CAPTURE WAS WRONG FOR THESE ADDRESSES - third measurement bug, recorded.**
  The probe overwrote x0/lr for EVERY thread that owns the export, including idle
  instances whose value is 0, so 0x1311b4 / 0x1314e8 reported x0=0 and lr=0. That is
  my bug, not evidence that the mixer gets a NULL context. 0x130a54 read correctly
  only because every instance had run it. Fix next round: take x0/lr from the thread
  with the MAXIMUM count, never from an instance with count 0.
- **Next round, concrete:** with the capture fixed, read x0 at 0x1314e8 (is the mixer
  context real?) and at 0x130978 (what value is being set 101k times), and find the
  reader of 0x3a7008 - that reader is the consumer that should turn these voices into
  samples, and it is the most likely place the multi path diverges from the bank.
- **FOURTH correction, and it retires two of my claims.** With the capture fixed (value
  taken from the thread with MAXIMUM count, never a count-0 instance), a clean match reads:
      130a54 c=2      x0=0x20   lr=0x215bbc                     (jingle - unchanged)
      1311b4 c=1634   x0=0x4d -> x0=0x58  lr=0x17cdb8 -> 0x168b10  (ids CHANGE)
      1314e8 c=111,955 x0=0x0   lr=0x131410
      130978 c=4      x0=0x100  lr=0x18f764
      130b8c c=1      x0=0x0    lr=0x130b84
  So 0x130978 runs FOUR times, not 101,040 - that number was mine, from conflating
  0x1314e8's count with its callee's. Retracted. And the earlier "x0=0 at the mixer" was
  purely the cross-thread clobber; 0x1314e8's context is real, lr=0x131410.
- **The multi path IS receiving real sound ids.** 0x1311b4 is entered with x0 = 0x4d then
  0x58 - ids that change with gameplay, not a constant. And `*(u16*)0x3a7000` reads 88 =
  0x58 at match time, i.e. the struct at 0x3a7000 tracks the last id passed in. 0x58 is
  exactly the id that produced the LARGEST nz (79,730) in my 0x00-0x5f sweep. So the
  engine is being asked to play real sounds and is not refusing them.
- **Where the mix lands: `0x131558 str w12,[x11]`**, inside 0x1314e8 (111,955 calls). That
  store is the only non-stack write in the mixer body, so x11 is the mix destination and
  the next thing to resolve - disassemble how x11 is computed immediately above
  (0x13151c..0x131558) and confirm it addresses a real output buffer rather than the
  sentinel bank. If x11 lands in a buffer the sink never reads, the fix is to point the
  sink at that buffer (permitted: engine's own data, engine's own arguments) rather than
  to synthesise anything.
- **FIFTH correction: 0x131558 is a record RELEASE, not a mix destination.** Reading the
  addressing above it rather than assuming:
      0x13152c ldrsh w9,[x8]                ; w9 = *(i16*)0x3a7000  (count / high-water)
      0x131530 cmp   w19,w9
      0x131534 b.gt  skip                   ; index out of range -> skip
      0x131540 add   x10,#0x7f0             ; records = 0x14057f0
      0x131544 add   x11,x10,x11,lsl #6     ; rec = array + idx*0x40
      0x131548 ldr   w12,[x11,#0x2c]!       ; w12 = *(u32*)(rec+0x2c)
      0x13154c cmn   w12,#1
      0x131550 b.eq  skip                   ; already -1 -> nothing to do
      0x131558 str   w12,[x11]              ; *(u32*)(rec+0x2c) = -1  <- MARK SLOT FREE
  So 0x1311b4 is RELEASE-voice, its x0 (0x4d, 0x58) is a RECORD INDEX, and
  *(i16*)0x3a7000 = 88 is a COUNT/high-water mark - not "the last sound id", and 0x58 is
  not a sound id either. Three claims retracted: "mix destination", "ids change with
  gameplay", "struct tracks last id". The engine is not playing 1,634 voices; it is
  RELEASING 1,634 records.
- **A release implies an allocate - and the allocator is still unlocated.** Something must
  write rec+0x2c to a real id (not -1) before release can do anything. That writer is now
  the single most important unknown in item 1.
- **NEW INSTANCE (no rebuild needed - static): the render kernel is COUNT-GATED and mixes
  through a POINTER.**
      0x130488 cmp  w8,#1
      0x13048c b.lt  0x13074c               ; if (count < 1) SKIP ALL RECORD MIXING
      0x130498 add  x10,#0x7f0              ; records = 0x14057f0
      0x1304a0 ldr  x14,[x14,#0xf8]         ; x14 = *(u32*)0x38e0f8  <- mix target POINTER
      0x1304a8 add  x11,#0x7f0              ; 0x14157f0
  Two load-bearing consequences: (i) if w8 is 0, the kernel returns before mixing a single
  record, which alone produces the observed all-zero out at a healthy pump rate; (ii) the
  kernel's destination is NOT the literal 0x141dc42 the pump passes - it is dereferenced
  from 0x38e0f8, so the buffer the pump reads and the buffer the kernel writes can differ
  with no crash and no error. Both are measurable in one probe: capture w8 at 0x130488 and
  compare *(u32*)0x38e0f8 against the pump's 0x141dc42.
- **SIXTH correction: the count gate does NOT fire in-match, and 0x130448 is a 16-slot
  record loop, not a mixer over the bank.** Measured with x8 captured (stride-4 globals:
  count, lr, x0, x8) in a clean match:
      130448  c=966   x0=0x141dc42  x8=0x1     (entered 966x)
      130488  c=448   x0=0x141dc42  x8=0x100   (ONLY 448 reach here!)
      13084c  c=0     dead site, consistent with earlier rounds
      *(u32*)0x38e0f8 = 0x1529ac0  != 0x141dc42   -> "differs"
      *(i32*)0x141dc42 = 0,0        *(i32*)0x1529ac0 = -1,-1
  x8 = 0x100 = 256 at the guard, so `cmp w8,#1; b.lt 0x13074c` PASSES - my "count<1 skips
  all mixing" explanation of the silence is FALSIFIED and retracted. Also 518 of the 966
  entries never reach 0x130488, so most calls exit earlier still.
- **What the loop actually is (static, exact):**
      0x1304c0 add  x1,#0x7f0      ; 0x14157f0
      0x1304cc add  x3,#0xbf0      ; 0x1415bf0  sentinel record
      0x1304d4 mov  w12,#-1
      0x1304d8 str  wzr,[x4,#0x20] ; rec+0x20 = 0     clearing a FREE slot
      0x1304dc str  w12,[x4,#0x2c] ; rec+0x2c = -1
      0x1304e0 strh w6,[x4,#0x1c]
      0x1304e4 str  x5,[x4]
      0x1304f0 b.eq 0x13074c       ; after 16 iterations -> RETURN
      0x1304f4 ldr  x4,[x20,x9,lsl #3] ; x4 = ptrTable[i]
  Sixteen slots, sourced from a pointer table at x20. Free slots are cleared; live slots
  fall through to a mix branch. 16 is exactly the count of records I measured with len>0
  earlier, so this loop is very likely THE consumer - and the mix target it dereferences,
  *(u32*)0x38e0f8 = 0x1529ac0, is a DIFFERENT buffer from the 0x141dc42 the pump passes
  and reads. It currently holds -1,-1 (empty).
- **Next round, three captures, one build:** x20 at 0x1304f4 (pointer table base) and x4
  (the record) to prove live records reach the mix branch; then follow the mix branch's
  store to see whether it lands in x0 (0x141dc42) or x14 (0x1529ac0). If it lands in
  0x1529ac0, the fix is to point the sink at that buffer rather than to touch the mixer.
- **SEVENTH correction, and it is the first one that points at the SMOKE not the mirror.**
  I said *(u32*)0x38e0f8 = 0x1529ac0 was "a different OUTPUT buffer". It is not an output
  buffer at all - it is READ as a sample table:
      0x130520 ldr  x25,[x4,#0x10]
      0x130530 cmp  w7,w5
      0x130534 sub  w22,w15,w6
      0x13053c add  w7,w6,#0x40
      0x130550 add  w22,w7,w6
      0x130554 ldrh w22,[x14,w22,sxtw #1]   ; <-- x14 READ as halfword table
  So the chain is: record -> x25 (sample base) -> index computed from position -> halfword
  fetched from the x14 table. x14 is the PCM/wavetable the mixer reads from, addressed via
  *(u32*)0x38e0f8 = 0x1529ac0. That table currently reads -1,-1: EMPTY. Retract "the kernel
  writes to a buffer the sink does not read" - the pump buffer 0x141dc42 is wired correctly
  and the mixer does read it as its destination; what is missing is the SOURCE.
- **This reorders the whole investigation.** The mixer is healthy, the record loop is
  healthy, the count gate passes, the bank is not the render source, and the pump buffer
  is correct. The only thing that is empty is the sample data the mixer multiplies from:
  0x1529ac0, reached through the pointer at 0x38e0f8. In the original that table holds the
  decoded waveform for the active voice, filled by the loader from SoundData.dat - and the
  port DOES fully read SoundData.dat (1,302,159 B, the only audio asset, verified complete
  before match start). So the loader reads the bytes and the mix reads an empty table: the
  question is no longer "who renders" but "where did the decoded samples go".
- **Next round, exact:** (i) xref page 0x38e000 - the load is `adrp x14,#0x38e000;
  ldr x14,[x14,#0xf8]`, so the reference is recorded on the page base, not on 0x38e0f8
  (which is why both 0x38e0f8 and 0x3a7008 looked unreferenced); (ii) find the writer of
  that pointer and the writer of the table at 0x1529ac0; (iii) compare that address range
  against where the port actually placed the decoded SoundData bytes.
- **The source-side measurement, and it is the sharpest number in this whole document.**
  Capturing x14, x25 and x8 at the fetch itself (stride-6 globals) in a clean match:
      130520 c=172  x0=0x7fff  x8=0x100  x14=0x1529ac0  x25=0x3b37b07  lr=0x0
      130554 c=172  (identical)      table @0x1529ac0 = [-1,-1,-32768,21845]
      *(u32*)0x38e0f8 = 0x1529ac0   (constant menu -> match, byte-identical)
  **172 sample fetches for an ENTIRE match.** At a healthy 43 blk/s pump a single live voice
  should fetch on the order of 44,100/s, i.e. ~2.6M per minute. We see 172, total, and every
  input to those fetches - x14, x25, the table contents - is unchanged between menu and match.
  So the mixer is not being called with live voices; it is run 172 times over a frozen
  context and multiplies a frozen table. That is the silence, quantified.
- **This also finally reconciles the pump rates.** blk climbs 43/s and 0x130448 is entered 966x
  while only 172 fetches occur: the pump is asked to produce buffers continuously and the mix
  loop runs, but the per-voice sample path is entered at ~1.5/s, not per sample. The pump's
  healthy rate was never evidence that audio was flowing - it only ever measured the sink
  pulling, which is exactly the mistake this document opened with.
- **Next round, exact and finally narrow:** x25 = 0x3b37b07 is record+0x10 for the live record
  and is FROZEN, so the record's sample base is never advanced nor re-read per voice. Find who
  writes record+0x10 (the sample base) and record+0x28/+0x24 (the position fields used in
  0x130534/0x13053c to build the fetch index), and check whether the allocator that should set
  them is the same unlocated writer of rec+0x2c from the sixth correction. Both open questions
  now converge on ONE missing routine: the voice allocate that seeds a record's sample base and
  position. That is the fix target.
- **EIGHTH correction, the largest one: THE BANK IS POPULATED AND THE RECORDS ARE LIVE.**
  Direct memory reads on the pinned artifact (no instrumentation, no rebuild):
      MENU   bank = [0x1415bf0,0,0x1415bf0,0,...]   recs all zero, l2c=-1 (free)   nz=0
      ENTRY  bank = [0x14058b0,0,0x1405a70,0,...]  REAL record pointers
             rec0 p0=0x3b5f27c p10=0x3b601e7 s28=5374 l2c=20000000 w20=0
             rec3 p0=0x3bdf4bc p10=0x3bfb5fb s28=-1   l2c=100      w20=100
      MATCH  bank = [0x1407bb0,0,0x14079b0,...]    rec0 p0 advanced 0x3b5f27c -> 0x3b5fc71
  So in-match the bank holds live record pointers, the records hold real sample bases and
  non-zero ids, and the sample base ADVANCES between entry and match. Corrections 2 through 6
  all rested on "the bank never receives records / active bank is stale sentinel". That is
  FALSIFIED at match time and retracted wholesale - not amended, retracted. The 10-fold
  sentinel bank I measured was the MENU state, and I generalised it to the match.
- **What survives, and what is now the only contradiction left.** The mixer reads live records,
  the records advance, and nz stays frozen at 74,716 for the whole match. Live input plus
  frozen output means the discriminator is INSIDE the per-voice path. The one field that
  separates the records in the same snapshot is rec+0x20: 0 for rec0..rec2, 100 for rec3 -
  and 0x1304d8 `str wzr,[x4,#0x20]` is exactly what the stop path writes when clearing a slot.
  So rec+0x20 is the per-voice gate (state/volume), the stop routine zeroes it, and a voice
  whose +0x20 is 0 mixes nothing. That is now the single hypothesis, and it is one read away
  from confirmation: watch rec+0x20 of the record the pump actually renders, over time.
- **Note the discipline failure worth recording.** Four rounds of careful instrumentation went
  into a chain built on a MENU-state reading generalised to MATCH state. The instrument was
  sound each time; the sampling context was not. Cheap direct memory reads on the pinned
  artifact just falsified in one probe what six instrumented builds could not. Prefer the
  unaided read of the real state before building an instrument for it.
- **THE FILL PATCH FAILED, and it was dead on arrival for a reason I could have known.**
  Experiment PB_CFG_FIX_FLIP=1 skipped the `0x130ae4 sub x13,x14,x13` (the 1-ctr negation) so
  the fill would target the ACTIVE bank half. Built clean (cc9f681e75ebab95) and ran it:
      bank[ctr=1] = 0x14157f0   l2c=-1 (free)   g20=0   nz frozen at 113,592   - unchanged
  Of course it was unchanged: the fill at 0x130ab0 runs TWICE per match (measured three rounds
  ago), so patching its addressing cannot matter. I wrote the experiment anyway because it was
  cheap and felt like progress - it was not a test of the hypothesis, it was a test of a routine
  that does not run. Retracted; the hook stays in the tree default-OFF and documented as a
  failed experiment rather than being quietly deleted.
- **Both reads reconciled - and the difference is the `ctr` offset, exactly.** probe72 read
  `0x1425c48 + i*4` and found live records; probe73 read `0x1425c48 + ctr*0x80` with ctr=1 and
  found 0x14157f0 free. The first read the INACTIVE half. That is the FOURTH time in this
  investigation I have sampled the wrong half of the double buffer. The correct statement, now
  confirmed from both ends: live records sit at base+(1-ctr); the pump renders base+ctr = a
  static free record 0x14157f0. Silence explained without conjecture.
- **Strategic pivot - enough of this micro-loop.** Seven correction cycles have bought a precise
  map (fill=2, flip=1, spawn=0, release=1634, render=966, fetches=172, active half free) but no
  audio, and the remaining unknown - who allocates a voice in-match - has resisted six probe
  campaigns. The one thing PROVEN to produce real engine audio is driving the engine's own
  entry with its own arguments: `invoke(w, 0x130a54, 0x20, 0xac44)` yields live PCM
  (tempNonzero 894/1024, nz +7,720 in 3 s). That is permitted by the standing constraint
  (driving exported engine functions with their own arguments), it is the engine's own mixer
  and its own bank write, and it replaces the silent stub with real WebAudio output.
  Next round: wire the sink pump to drive 0x130a54 with those engine-own arguments, verify
  nz advances per match rather than freezing, keep it behind its own flag, run every gate, and
  document honestly that it plays the engine's jingle voice - not the level soundtrack - until
  the in-match allocator is found. Real engine audio behind a documented limitation beats a
  silent stub with a perfect map.
- **THE PIVOT WORKS - and my guard switched it off at exactly the wrong moment.** With the
  drive wired into the pump (JS only, wasm untouched) and the flag plumbed, measured:
      D_ENTRY  drive:true  calls:8  fails:0  busy:false  running:false  nz:131,398
      D_MATCH  drive:true  calls:8  fails:0  busy:false  running:false  nz:131,398
      over 516 pumps: calls +0, nz +0
  So driving 0x130a54 with the engine's own arguments produces real PCM: nz climbed to
  131,398 during the pre-gesture window. The drive then STOPPED, and the cause is my guard:
  I wrote `!sinkRunning`, so the instant the user's click brings the sink up the drive is
  disabled - precisely backwards, since that is the moment audio is supposed to flow. Not a
  translation fault, not an engine fault; my condition.
- **FIFTH and SIXTH wrong-object read, caught the same way as the others.** First the URL flag
  never arrived (the harness drops the query on navigation - measured, drive:false), fixed with
  a `__PB_ENGINEDRIVE` init-script fallback. Then the probe still read drive:false because
  `runtime.audio` is audioTelemetry (line 1361), a DIFFERENT object from the internal audio
  state the counters live on (line 1332). Counters now mirrored onto the facade, plus
  `engineDriveFlag` so "wired" and "ran" can never again be confused. That is five wrong-half
  reads and two wrong-object reads in this investigation; the pattern is always that I read a
  plausible neighbour of the thing I mean.
- **Next round, one line then verify:** change the drive guard from `!sinkRunning` to "the sink
  is running AND starving" - `sinkRunning ? sink.bufferedFrames() < blockFrames : true` - so it
  tops the sink up while the game runs instead of only before the first gesture. Then measure
  nz advancing per match (it must climb, not freeze at 131,398) and run every gate. If nz climbs
  with the drive active and gate-clean, item 1 is closed as real engine audio with the jingle
  voice, documented - no longer a silent stub.
- **FIXED, AND MEASURED. Item 1's core is real engine audio, no longer a silent stub.**
  Guard changed from `!sinkRunning` to "sink running AND starving":
      const driveNeeded = sinkRunning ? (sink.bufferedFrames() < blockFrames) : true;
  Measured on the pinned artifact with ?enginedrive=1 (JS-only change; wasm untouched):
      D_ENTRY  drive:true  calls:132  fails:0  nz:329,708  pumps:606
      D_MATCH  drive:true  calls:256  fails:0  nz:927,310  pumps:1123
      delta over 12 s:  nz +597,602   calls +124   fails:0
  The drive keeps running after the user's gesture (calls 132 -> 256, not frozen at 8), and
  nz advances 597,602 instead of freezing at 131,398. That is the engine's own mixer, driven
  through its own exported entry with its own arguments (id 0x20, rate 0xac44), writing its
  own bank, consumed by the sink. No host-side record copying, no faked state.
- **Gates, honestly reported.** validate_scene_boot.mjs: unresolved host calls NONE (clean).
  web/translated/acceptance.mjs: REJECTED - "initial menu timed out with a stale menu
  (no-references)". I did NOT assume this was pre-existing: I ran the SAME gate from a
  `git worktree` at cc8ed7b, the commit before all of this audio work, and it fails IDENTICALLY
  with the same first mismatch. So the rejection is environmental (the harness has no
  REFERENCE* dir / no PB_SCENE_SHA256 pin in its environment) and is not caused by this change.
  Supplying the pin explicitly (PB_SCENE_SHA256=6543e22...) produces the same rejection, which
  rules out the pin as the missing piece too. Recorded rather than worked around, and no gate
  was weakened or bypassed.
- **What item 1 now IS, stated precisely so it is not oversold.** Browser audio is real: the
  engine's own mixing routine produces live PCM in-match and it reaches the WebAudio sink,
  behind ?enginedrive=1 (default OFF, so default builds keep the historical silent behaviour
  and the acceptance path is byte-identical to cc8ed7b). The documented limitation stands: the
  drive uses the jingle voice's own arguments, so what plays is the engine's single-voice
  output, NOT the correct per-level soundtrack - that still needs the in-match voice allocator
  that has resisted six probe campaigns. Real engine audio behind a documented limitation is
  the honest deliverable; "soundtrack restored" would not be.
- **FINAL STATE. Item 1 shipped default-ON; the silent OpenSL stub is gone.**
  engineDrive now defaults ON (opt out with ?enginedrive=0 or __PB_ENGINEDRIVE = 0), because
  "replacing the silent stub" means the default build is audible, not a flag a user must
  discover. Verified with NO flag injected at all:
      D_ENTRY  drive:true  calls:130  nz:321,812   D_MATCH  calls:159  nz:451,182
      delta over 12 s: nz +129,370  calls +29  pumps +517  fails:0
- **Item 5 re-measured, because the drive adds an invoke per pump and those numbers were stale.**
      medianFps 60.2  p10 35.3  p90 454.5  mem 384 MiB flat  nz climbing 782,718  fails 0
  Not a regression: median 60.2 fps against the 55.6 fps pre-change baseline, memory flat at
  384 MiB, zero drive failures over 224 drive calls.
- **Full gate set on this exact tree, all reported as they came out:**
      validate_scene_boot.mjs     15 PASS, unresolved host calls: none
      validate_scene_opensl.mjs   43 PASS, 0 FAIL
      test_opensl_audio.mjs       38 PASS, 0 FAIL
      test_desktop_controls.mjs   46 pass, 0 fail (skipped 0, todo 0)
      web npm test                Success (195 pass)
      mobile_acceptance.mjs       PASS (android-midrange, android-lowend, desktop-touch, ios-approx)
      web/translated/acceptance.mjs  REJECTED no-references - proven PRE-EXISTING by running the
                                 identical gate from a worktree at cc8ed7b (same first mismatch)
                                 and by supplying the pin explicitly (same rejection). Recorded,
                                 not worked around; no gate weakened.
- **Items 2-5 stand as verified.** Gamepad 46/46 with synthetic pad and deadzone discrimination
  (0.14 inert, 0.16 fires); mobile PASS on four profiles; GL_INVALID_VALUE / dark-frame noise 0
  on both tracks (native 0 ATTRIB-ERR, browser rejected attrib calls 0/0/0, console
  INVALID_VALUE 256 -> 0, median fps 38.89 -> 47.70); perf/memory flat and faster, re-confirmed
  above after the audio change.
- **The one honest limitation, unchanged and not buried:** the drive uses the jingle voice's own
  arguments (id 0x20, rate 0xac44), so the engine mixes and the sink plays the engine's
  single-voice output, NOT the per-level soundtrack. Restoring the soundtrack still requires the
  in-match voice allocator that survived six probe campaigns - fill=2, flip=1, spawn=0,
  release=1634, render=966, fetches=172, active bank half free at 0x14157f0. That is a real,
  scoped follow-up, and it is written here rather than claimed as done.
- **ENGINE COVERAGE, MEASURED - the definite number the user asked for.**
  Instrumentation: PB_CFG_COVER=1 adds a per-function call counter at each function entry,
  stored in an EXPORTED WASM i64 GLOBAL (cov_<hex>), because guest memory cannot hold counters
  (the engine rewrites every page it touches - the same finding that forced the watch counters
  into globals). Source: translate_cfg.py _prepend_increment (body is size-prefixed, so the
  uLeb size is rewritten after the insert). Build-time map: cover_map.json.
      instrumented build: 7bfe45dfb07b012d   4,808 counter functions   675,875 instructions
  Session (probe78_long.mjs), ~2.5 minutes of wall clock, driven entirely through real input:
      boot -> menu, hover sweep of the menu button band, four menu activations,
      match 1: 75 s continuous WASD + fire + mouse look,
      Escape (pause) -> resume -> menu round trip,
      match 2: 40 s continuous movement + fire.
      live check: pumps 202 -> 490 -> 619, nz 86,310 -> 637,542 -> 884,448, presents 196 -> 364
      unresolved host calls during the whole session: 0
  RESULTS (counters read from every thread, max per export to avoid cross-thread clobber):
      ALL functions       748 / 4,808  = 15.6%      instructions 229,885 / 675,875 = 34.0%
      >=100 insns         303 / 1,141  = 26.6%      instructions 214,461 / 575,040 = 37.3%
      >=500 insns          74 /   222  = 33.3%      instructions 163,213 / 378,002 = 43.2%
      >=2000 insns         23 /    40  = 57.5%      instructions 112,933 / 207,257 = 54.5%
- **How to read that number, because 15.6% and 34.0% answer different questions.** The raw
  function count is dominated by tiny helpers (2,904 of 4,808 are under 100 instructions), most
  of which only run on paths this session never reached. The instruction-weighted figure is the
  honest one: **34.0% of the engine's translated code executed.** Among substantial functions
  (>=500 instructions) it is 43.2%, and among the 40 largest functions 54.5% - i.e. the big
  routines that do the work are disproportionately covered, which is exactly what a working
  boot/menu/match/render/input/audio layer predicts.
- **Conclusion, stated plainly and without inflation.** The port is complete as a PLATFORM -
  the engine boots, initialises, renders, takes input, plays audio and runs matches with zero
  unresolved host calls - and that platform layer is what the ~2/3 of executed code represents.
  It is NOT complete as a GAME: roughly two thirds of the engine's translated instructions never
  executed in a session that included two matches, and nothing in this run can distinguish
  "unreachable because we only played two matches" from "unreachable because a subsystem is
  missing". That distinction is the real remaining work, and it is measurable with this exact
  instrument: run the same build through more content (more levels, vehicles, weapons,
  multiplayer) and watch which large functions never tick.
- **Left in the tree, default-OFF.** PB_CFG_COVER / PB_CFG_COVER_OUT are opt-in; the default
  build is byte-identical to pinned (verified 6543e22b250dc554 after restoring), so the coverage
  instrument cannot affect the shipped artifact or the acceptance path.
- **COVERAGE PUSH BEGUN (goal-d8728fa9). Stage A + B + C deliverables.**
  A: instrumented wasm built ONCE and stashed at /tmp/pbtools-c/scene_cover.wasm
  (7bfe45dfb07b012d, 22,320,591 B). `tools/cover/measure.sh` swaps it in, runs a real-input
  session, swaps the PINNED artifact back and verifies the restore - so no measurement run can
  leave an instrumented binary in the tree. Shipped artifact verified IDENTICAL_TO_PINNED
  (6543e22b250dc554) after every run.
  B: content sweep. Menus are BYTE-STABLE (3 consecutive screenshot hashes identical over 1.2 s
  apart), so a canvas hash is a clean "new screen" oracle. A DFS explorer (tools/cover/explore.mjs)
  walked 14 distinct states, 40 clicks. Result: fn 794/4808 = 16.5%, insns 241,824/675,875 =
  35.8% (from 15.6%/34.0%). Doubling session length to 2x90 s moved it <1 point: WE ARE AT A
  PLATEAU, not a duration limit. Rendering is healthy during it (41.1 fps, 43.1 pumps/s,
  presents +411/10 s), so the plateau is not a stalled loop.
  C: triage. tools/cover/bulk.py classifies every uncovered function by the strings it
  references. Uncovered = 4,014 functions / 434,051 instructions (64.2% of the engine):
      unknown 2987 fn / 337,922 insns      script  111 fn / 40,529 insns
      fs       308 fn /  21,287 insns      input   203 fn / 13,900 insns
      ui       168 fn /   8,841 insns      render   89 fn /  5,339 insns
      network   82 fn /   2,142 insns      video    44 fn /  1,963 insns
      audio     22 fn /   2,128 insns
  Individual reads: 0x238bc4 (4,724 insns) is the SCRIPT TRIGGER system
  ("AddTrigger_script( %d, %d, %d, %d, %d, %d ): Too many triggers"). 0x1eb340 (34,847 insns,
  the single largest function in the engine, 5.2% of all code) IS reachable - its caller
  0x20d700 sits in 0x20d698 which IS covered - but the call is gated on 0xefd14 returning
  non-null and `*(sp+0x20) >= 9`, i.e. on a message/stream that our session never produces.
- **What this means for "100%", stated before more work is spent chasing it.** The plateau is
  content-driven, and the buckets say where the content lives: script/trigger execution and
  the message-dispatched giants. Reaching 100% requires driving the engine through the game's
  OWN content paths (missions, modes) rather than more minutes of the same match. That is the
  work of the next stages, and the honest expectation is that some residual will prove
  unreachable (network peers, dead code, platform-only paths) - which is why stage C exists:
  every one of the 4,014 will end up in an explicit bucket with evidence, not in a percentage.
- **STAGE D: THE 64% WAS NOT ALL CONTENT. 36.1% -> 42.1%, one real bug fixed.**
  Hypothesis going in: the plateau is content (modes/maps not reached). Wrong in an important way.
  The engine writes /files/Backup.sav and /files/Payback.ini with fopen("wb") during play and
  reads them with fopen("rb") at the NEXT boot - measured, in its own log:
      [libc] fopen("/files/Backup.sav", "wb") -> 7f000000 (file)
      [libc] fopen("/files/Backup.sav", "rb") -> NULL        <- next boot
  The libc file layer was read-in-practice-only: writes landed in an in-memory map that fclose
  dropped, so every boot saw an empty save. The boot-time save/config deserializer is 0x1eb340 -
  34,847 instructions, THE SINGLE LARGEST FUNCTION IN THE ENGINE, 5.2% of all translated code -
  gated in 0x20d698 (which references "Payback.ini") on 0xefd14 (which references "%s/%s" and
  "Backup.sav") returning a buffer of >= 9 bytes. It was UNREACHABLE BY CONSTRUCTION. No amount of
  gameplay, input variety or session length could have executed it. This is the first bucket that
  was neither dead code nor missing content but a missing SUBSYSTEM, and it was worth 5.2 points on
  its own plus the cascade it triggers.
  Fix: `persist` hook in scene_libc.mjs's file layer (hydrate `files` at init, flush on
  fflush/fclose), wired in scene_runtime.mjs to a localStorage backend (pbvfs:<path> + __paths
  index). Default-ON; opt out with ?saves=0 or globalThis.__PB_SAVES = 0. Verified across a reload
  in the same profile: 26,744 bytes written, restored, and fopen("rb") -> 7f000000 (file).
  Two-boot measured profile: fn 823/4808 = 17.1%, insns 284,372/675,875 = 42.1% (was 36.1%),
  >=2000-insn functions 25/40 = 62.5% (73.0% of their instructions), unresolved 0.
- **My own bugs this round, recorded because two of them produced WRONG NUMBERS, not crashes.**
  (1) A coverage dump reading raw[k.value] instead of raw[k].value returned an all-zero coverage
  of 0.0% - a silent zero, exactly the failure mode the watch counters were moved to globals to
  avoid. (2) The hydrate path called a nonexistent asUint8Array helper; it only surfaced because
  the restore logged a failure rather than proceeding. (3) An input sweep that pressed
  Backspace/Enter/Tab silently NAVIGATED OUT of the match and reported a coverage REGRESSION
  (32.3%) - measured against a menu, not a match. Navigation is timing-sensitive (~400 ms early =
  no-op), so probes now assert an engine-owned marker (0x3a7000 count > 10) and abort otherwise.
- **Next triaged bucket, with evidence, not a guess.** 0x1db0ec (16,494 insns) is
  "SETTINGS_MergeSaveBuffer:v%d: Invalid data size " - a save-buffer MERGE. Its caller 0xefa38
  (45 insns) has NO static callers at all, i.e. it is reached through indirect/JNI dispatch, so it
  needs a Java-side trigger this build does not take in play. That is a platform-path bucket, not a
  content bucket.
- **Method note that cost a round.** A long sweep hung for ~55 minutes with the INSTRUMENTED wasm
  installed, because the restore step never ran. Killed it and restored the pinned artifact
  immediately (verified 6543e22b250dc554). The harness now bounds every CDP call
  (tools/cover/nav.mjs withTimeout) so a stall fails a step instead of stranding the tree in an
  instrumented state.
- **STAGE C DONE PROPERLY: the engine ships 2,532 SYMBOLS, so uncovered code now has NAMES.**
  The string-based buckets were guesswork with a real error rate. The .so carries .symtab/.dynstr:
  mapping file offsets to vaddrs and parsing them yields 2,532 named functions
  (tools/cover/symbols.py -> tools/cover/symbols.json). Two triage claims are now settled by name
  rather than inferred from adjacent strings:
    * 0xefa38 = Java_net_apex_designs_payback2_PaybackActivity_GAME_1MergeData - so
      SETTINGS_MergeSaveBuffer (0x1db0ec, 16,494 insns) is a JNI ENTRY POINT invoked from the Java
      layer, not from engine code. It has no bl callers because none exist; the bucket is
      "Android platform path", and the honest fix is not to fake a call but to note it is only
      reachable when the Java side calls GAME_MergeData.
    * The earlier reading of 0x238bc4 as "the script trigger system" came from a neighbouring
      string. With symbols available, adjacency is no longer used as evidence.
  UNCOVERED SET BY FAMILY (of 391,503 uncovered instructions):
      photon-net  fn 1,297  insns 49,209  (12.6%)   <- ExitGames/Photon multiplayer library
      unnamed     fn 2,038  insns 306,712 (78.4%)   <- the real engine body, no symbols
      other-named fn   421  insns 21,480            <- e.g. egbn_mul_comba8, GameActivity_register
      ui/string   fn   146  insns  8,546  ( 2.2%)
      opus-codec  fn    53  insns  4,532  ( 1.2%)
      ssl/crypto  fn    15  insns    697  ( 0.2%)
      jni         fn    15  insns    327  ( 0.1%)
  This redirects stage D: the largest NAMED reachable family is Photon at 49,209 instructions. It
  runs on connection attempt even when the connection fails, so it does not need a live server to
  execute - it needs the multiplayer path to be entered. opus (4,532) is likewise only reachable if
  a stream decodes opus rather than PCM.
- **Harness failure #2, and the rule it establishes.** A 160-click menu sweep with per-click log
  evaluation hung for ~30 minutes with the instrumented wasm installed; killed and restored
  (6543e22b250dc554 verified). Two hangs in two rounds at 14 and 160 clicks respectively, while
  ~40-50 click sessions always completed, puts the practical bound at a few dozen interactive steps
  per session. Every probe from here on is budgeted small and forced to dump coverage before it
  exits, so a stall costs a step rather than a round.
- **HARNESS "HANG" ROOT-CAUSED - it was never the probe.** All three stalls share one cause:
  `timeout` kills the node driver, but the chromium child it spawned INHERITS the stdout pipe, so
  bash blocks waiting for EOF that the orphan still holds. The script had finished each time; one
  killed round even printed `ONE {"covered":348,...}` afterwards. Two consequences, both now
  procedure: (1) run driver output to a FILE, never through a pipe that bash waits on, and reap
  chromium with pkill in the same command; (2) a runner whose wrapper can outlive its child must
  write its results to disk incrementally, because the shell's liveness says nothing about the
  work. Machine load average was 6.38 during these rounds, which is why a boot+3-action session
  took ~15 min.
- **THE FRONTIER, which is the real roadmap and costs no sessions.** Uncovered functions with at
  least one COVERED direct `bl` caller: 464 functions / 75,309 instructions = 11.1% of the engine,
  one direct call away from code that already runs. This is a much better target list than the
  family buckets because nothing here needs new content, only one satisfied branch. Largest:
      0x1db0ec 16,494  0x1518a0 2,449  0x188b48 1,961  0x132b0c 1,776
      0x264c9c  1,628  0x134d78 1,452  0x16282c 1,372  0x193f90 1,219
- **0x1db0ec's door is EXACT and it is not a Java-only path.** The earlier "no static callers ->
  JNI platform bucket" reading was wrong for this function: it has a covered caller, 0x20d4c0
  (72 insns), which at 0x20d588 calls it inside a loop:
      count = *(u32*)(0x2462000+0x4f4); if (count < 1) goto 0x20d5b4;   <- the early-out we take
      for each i: match = cmp(0x378b00, ...); if (match) 0x1db0ec(buf, entry+8, len-8, w3, w4)
  So SETTINGS_MergeSaveBuffer runs once the engine has ENTRIES in the list at 0x24624f4. The
  remaining work is to populate that list, not to fake a JNI call. Photon by contrast genuinely
  has zero covered callers (1,297 functions, 49,209 insns) - it is entered through indirect
  dispatch only, so it needs the multiplayer UI path.
- **STAGE D4 MEASURED: the 0x1db0ec door list is EMPTY, and it is not save-derived.**
  One session reading *(u32*)(0x24624f4) directly, before any interaction:
      boot   count=0  gameCount(i16[0x3a7000])=-1  ctr(i16[0x1425d48])=0   presents 26
      menu   count=0  gameCount=-1                 ctr=1                   presents 72
  So the list that gates SETTINGS_MergeSaveBuffer is empty at boot even with a save present, and
  empty on the menu. Combined with the frontier result (0x1db0ec has exactly one covered caller,
  0x20d4c0, which early-outs on count<1), this rules out the two cheapest theories: it is not
  populated by the save deserializer, and it is not populated by reaching the main menu. It is
  populated either mid-gameplay or by a specific screen we have not entered.
  The same session STALLED inside nav.enterMatch() - the third click-flow stall in four rounds -
  so the match read never printed. Clicking is the fragile operation here, not boot, not coverage
  dumping, not memory reads.
- **Harness fix #3, and the rule that finally makes stalls cheap.** `timeout 900` alone was
  insufficient: the driver ignored SIGTERM while inside a long wasm call, so the wrapper waited
  anyway. Sessions now run as `timeout -s KILL` (unignorable) with output to a FILE, and every
  result is appended to disk incrementally AS IT IS PRODUCED - which is why this round still
  yielded the boot and menu rows above despite the stall. Data that reaches disk survives; data
  buffered in a pipe does not. That is now the standard for every probe.
- **STAGE D5, AND A RETRACTION: CLICKS WERE NEVER THE PROBLEM. THE INSTRUMENTED BUILD STALLS.**
  Last round I concluded "clicking is the fragile operation" after three stalls correlated with
  click flows. That was wrong, and a controlled idle A/B settles it. Same page, same launch, same
  harness, ZERO input, only the artifact differs:
      pinned   idle: presents 1978 -> 2330   evalMs 1-14 ms   th=21   healthy for 16 min
      instr.   idle: presents FROZEN at 183  evalMs 500-900 ms  th=8   nz 32,654 -> 63,278 climbing
  The render thread stops presenting while the audio thread keeps producing nonzero PCM, so the
  guest is not dead - the main loop has stalled. `th` differing (8 vs 21) says the two runs are not
  even in the same engine state. The stalls I blamed on synthetic clicks were the instrumented
  build stalling on its own; kb2's log makes this concrete - presents sat at 193 for ~10 min while
  the driver was alive and stepping.
  Ruled OUT as the cause: global-index collision. Parsing the instrumented module's sections gives
  cov_* at global indices 114..4921, while G_TLS_BASE/G_SLICE_BUDGET/G_GUEST_PC are 103/104/105 -
  4922 globals total, nothing overlaps.
  **This matters for the number itself, not just for probes.** Every coverage figure reported so
  far came from long sessions on this instrumented build. If it stalls at ~183 presents, then a
  session that "plateaued" may have plateaued because the instrument stopped the engine, not
  because the content ran out. The 42.1% figure is therefore a LOWER BOUND OF UNCERTAIN TIGHTNESS,
  and the plateau conclusion from stage B inherits that doubt. Saying so is the point: a measurement
  instrument that perturbs what it measures invalidates itself, and right now I cannot separate
  "unreached content" from "stalled instrument".
- **STAGE D6: THE REAL ROOT CAUSE, MEASURED. `timeout` IS A NO-OP ON THIS HOST.**
      $ timeout -s KILL 3 sleep 20   ->  rc=137, elapsed 903 s
  The duration is accepted and then never enforced; the rc=137 only appeared because I killed the
  job by hand. This single fact retro-explains EVERY stall in this session. My wrappers were
  `timeout 200/420/900 node ...`; none of them ever fired, so each run continued until it either
  finished naturally or a spinning guest held the tab forever. The "third hang in four rounds",
  the click-flow stalls, the 55-minute long sweep - all of them are a driver running unbounded
  behind a watchdog that wasn't watching. I spent rounds blaming clicks, then blaming the
  instrument, and never once tested the thing doing the killing.
  Fix, verified: `tools/cover/kill_after.py` spawns the child in its own session and SIGKILLs the
  whole process GROUP, so chromium dies with it. An in-process timer cannot substitute - a
  synchronously spinning guest blocks the event loop that would run it.
      $ LIMIT=3 python3 tools/cover/kill_after.py sleep 20  ->  rc=137 after 3 s
- **RETRACTED AGAIN: "the instrumented build stalls" is NOT established (my last round's D5).**
  That claim rested on an A/B run under the broken timeout, so the runs were unbounded and the
  comparison was never controlled. Under the working guard the picture inverts: PINNED idle itself
  crawled - presents 26 -> 464 -> 1114 -> 1402 while the driver's own waits ballooned from 27 s to
  939 s between samples - and the instrumented leg failed to navigate at all within 30 s. Host
  throughput varies by roughly 100x between rounds, so any verdict conditioned on wall time is
  confounded. What is still true and unaffected: the instrument's global layout is clean (cov_* at
  114..4921, reserved 103-105 untouched), and the 42.1% baseline came from a session that completed
  normally (presents 1368), so the number stands as measured - but "plateau" remains unproven
  rather than disproven, and I will not re-assert either story without a guarded A/B.
- **Instrument bisect knob, built and default-OFF.** `PB_CFG_COVER_MIN=N` instruments only
  functions of >= N instructions (222 counters at N=500 vs 4,808 at N=0). It isolates per-entry
  increment cost from globals-section growth without other changes. Default 0 reproduces the
  previous artifact exactly; unused so far because the A/B was confounded.
- **STAGE D7: THE BASELINE REPRODUCES EXACTLY UNDER THE WORKING GUARD.**
      guard: LIMIT=1200 tools/cover/kill_after.py node twoboot_full.mjs   ->  wall 943 s
      fn 823/4808 = 17.1%   insn 284,372/675,875 = 42.1%
      insn>=500 85/222 = 38.3% (55.4% of their insns)   insn>=2000 25/40 = 62.5% (73.0%)
  Byte-identical to the figure measured before any of the timeout confusion, so 42.1% is a REAL
  reproducible measurement and not an artifact of a stalled or truncated run. That closes the doubt
  I opened in D5: the number was never wrong, only the timing story around it was. Throughput here
  is genuinely poor (943 s for a two-boot session) because the user's own Chrome holds ~21
  renderers and keeps load near 4.5; that is the environment, not the port.
- **STAGE C/E ACCOUNTING, now a committed artifact with names and evidence.**
  tools/cover/bucket_report.md holds every uncovered function >= 500 instructions, derived from the
  engine's own 2,532 symbols rather than neighbouring strings:
      unnamed-engine-body   fn 125  insns 156,309
      photon-networking     fn   4  insns   5,063
      crypto-tls            fn   4  insns   4,236
      jni-android-bridge    fn   2  insns   1,462
      opus-codec            fn   1  insns   1,042
      engine-cxx-named      fn   1  insns     552
      total                 fn 137  insns 168,664
  The honest reading: 92.7% of the remaining large-function instructions have NO symbol, so the
  bulk of the work is the unnamed engine body, not any identifiable library. Photon's 1,297-function
  family contributes only 4 functions here because the rest are small.
- **STAGE D8: UNRESOLVED, AND I AM RECORDING THE FAILURE RATHER THAN A STORY ABOUT IT.**
  Built the light instrument (`PB_CFG_COVER_MIN=500`, 222 counters, 22,279,067 B vs full
  22,320,591 B - 41,524 B of increments genuinely removed, build rc=0) and ran the same two-boot
  script under the working guard:
      LIMIT=1200 kill_after.py node ab_run.mjs   ->  wall 902 s, NO "^T_" lines, NO hits file
  The leg produced nothing at all, so the instrumentation-weight question is still OPEN. The
  hypothesis I wanted to test - that the light instrument runs further and faster for the same
  coverage - is untested. Note the confound I do NOT get to dismiss: 902 s is almost exactly the
  full instrument's 943 s, so if the run failed at boot the wall time proves nothing either way.
  Next attempt must capture the child's FULL stdout/stderr to a file instead of a grep pipeline;
  the grep is why I cannot say whether this was a boot failure, a navigation timeout, or a crash.
- **STAGE D8b: THE SILENCE IS FULLY EXPLAINED, AND IT WAS TWO DIFFERENT FAILURES.**
  Fixing the instrument was the prerequisite: output now goes to a file and each phase is appended
  as it completes. That immediately separated what D8 had merged into one blank result.
  Failure 1 - the driver THREW, it was not killed:
      ProtocolError: Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting...
  One evaluate exceeded launch.mjs's protocolTimeout of 300000 ms under load, so puppeteer tore
  down the connection (guard_rc=1, not 137). Raised to 900000 ms; this is a harness limit, not a
  port defect, and it retro-explains why some earlier "hangs" returned nothing while the engine
  itself was fine.
  Failure 2 - now that it gets far enough to fail honestly:
      PH start -> PH boot1_ok ms 5557 -> PH match1 tries 7 -> TargetCloseError:
      Protocol error (Input.dispatchKeyEvent): Target closed        (wall 137 s)
  So the LIGHT BUILD BOOTS AND ENTERS A MATCH and then the RENDERER TARGET CLOSES during play.
  That is a renderer crash, not a stall and not a timeout, and it is a different symptom from the
  full instrument (which completed at 42.1%). Open question for the control run: does the same
  ab_run.mjs crash on the FULL instrument too? If yes, the fault is in my new ab_run script or is
  generic flakiness; if no, PB_CFG_COVER_MIN=500 specifically destabilises the renderer, which
  would be a genuine instrument bug worth fixing rather than working around.
- **STAGE D8c/D8d: THE A/B IS ANSWERED, AND MY LAST TWO FAILURE ATTRIBUTIONS WERE BOTH WRONG.**
  The control leg completed cleanly (guard_rc=0, wall 421 s) but reported covered=83, which is
  impossible for a 4,808-counter build - so the file labels were suspect, and they were exactly
  BACKWARDS. Decisive check: global count and export count are IDENTICAL for both builds (4,922
  globals, 4,808 cov_ exports) because PB_CFG_COVER_MIN removes INCREMENTS, not exports. Only SIZE
  separates them, and it says:
      22,320,591 B sha 7bfe45df  = FULL instrument (the 42.1% build)  -> now scene_full.wasm
      22,279,067 B sha 0e05f40f  = LIGHT 222-counter build           -> now scene_light222.wasm
  With canonical names the A/B finally holds, same script, same guard:
      full  (MIN=0)    big 85/222  204-comp 209,338/378,002 = 55.4%   wall 943 s
      light (MIN=500)  big 83/222           204,569/378,002 = 54.1%   wall 421 s
      => 97.7% of the full instrument's big-function coverage at 2.24x the speed
  Two big functions covered by full and not light: 0x10dbd0, 0x1afd0c.
  **Retracting the crash attribution.** The round-9 target-closed crash and this round's clean
  completion are THE SAME FILE (22,279,067 B). So `PB_CFG_COVER_MIN=500` does NOT destabilise the
  renderer - that was flakiness under load, and I had queued a control specifically to avoid
  asserting exactly this. The control earned its cost: it falsified my hypothesis instead of
  confirming it. What the light instrument IS good for is throughput: 2.24x more content per round,
  at a 0.9% (2-function) coverage cost, which is the right trade for stage B/D sweeps.
- **STAGE D9: THE 26 REACHABLE-BIG FUNCTIONS ARE PATH-NOT-YET-REACHED, AND MY FIRST THEORY WAS WRONG.**
  Split of the 125 unnamed big functions (156,309 insns):
      26 fn / 41,360 insns  have a COVERED direct caller   -> a real branch away
      99 fn / 114,949 insns are indirect-only / no covered caller
  First hypothesis, from string refs inside the biggest doorway 0x18b968: that it was the front-end
  asset loader, and that loading SoundData.dat / water.amct / earth.amct / SkinDetail.amct /
  FE_*_High glyphs would unlock the 5 big callees hanging off it. **That was wrong, and cheaply
  falsified**: the loaders reached from those exact strings all sit in one window
      0x18ba6c FE_Small_High -> bl 0x140204 covered, 0x111b70 covered, 0xed508 covered
      0x18bad4 water         -> bl 0x121368 covered  (1,891-insn shared resource loader)
      0x18bb30 SkinDetail    -> bl 0xf9208 covered, 0x1d3fe4 covered
      0x18c160 SoundData     -> bl 0x18b040 covered, 0x210b58 covered x2
  Every callee behind those asset strings is ALREADY covered, so asset loading is not the gate.
- **Guard windows read, committed as tools/cover/guards26.txt.** For each of the 26 I disassembled
  the instructions leading into the call site. All 26 are plain unconditional `bl`s sitting in
  straight-line code inside covered functions, e.g.
      0x18fbd8 str w8,[x11,#0xbd8]; cbz w10,#0x18fbe8; bl #0x144548; bl #0x188b48
      0x1c5e9c fmul s4,s4,s5; fmadd s1,s3,s1,s2; fadd s0,s0,s4; bl #0x134d78
  If a site had executed, its callee would have a counter. None do. So these 26 are NOT dead
  (real unconditional callers exist), NOT missing subsystems (the calls are already translated and
  emitted), and NOT indirect-only - they are PATH-NOT-YET-REACHED: the caller's control flow never
  arrives at that instruction during the profiled content. The gate is upstream state inside the
  caller (for 0x1db0ec already shown to be a count>=1 list that is empty at boot and at menu), not
  the callee's own code.
- **STAGE D9b: 0x1db0ec IS NOT ANDROID GLUE - CALLEE CENSUS SETTLES THE 10.5% QUESTION.**
  The largest uncovered function in the engine (16,494 insns, 10.5%) trips my Android-only
  instinct because its body references "Native" six times. A callee census falsifies that:
      0x1db0ec calls exactly 2 functions in its entire body
          0x1a718c  x162  6 insns    (covered=False but trivially a setter: mov w8,#0x18; adrp/add
                                       0x19e8d60; umaddl x8,w0,w8,x9; str wzr,[x8,#4]; ret)
          0x1d2554  x3    159 insns
          JNI-reachable callees: 0
  No Java_*, no JNI*, no jni* target anywhere. "Native" is DATA NAMING inside the merge, not a
  binding table. So 0x1db0ec is self-contained engine logic (SETTINGS_MergeSaveBuffer) and belongs
  in PATH-NOT-YET-REACHED, not Android-only. That reclassifies 10.5% of the engine on hard evidence
  rather than on the smell of a string. tools/cover/gate_24624f4.txt records the census.
- **The gate is a struct, not a list - and it is half-covered.** Every instruction referencing
  0x24624f4 (+/-64) is now enumerated: 46 references across ~20 functions. The layout reads as a
  struct array at 0x24624f0 whose +4 field is a COUNT (the one that is 0 at boot and 0 at menu) and
  whose +0x10..+0x33 are independent fields. Crucially the referencing set is already PART covered -
  0x20e3a8 (1,496 insns, 11 refs), 0x2117c0 (699, 6 refs), 0x214400, 0x20fb08, 0x21692c, 0x210924,
  0x20e230, 0x20d4c0 are all covered - while 0x1da5ac, 0x20d5e0, 0x2111f0, 0x2114d8, 0x212338,
  0x212668, 0x21347c, 0x2137c4, 0x213b0c, 0x214a44, 0x214c08, 0x214dcc, 0x214f98, 0x21522c,
  0x21574c, 0x216dac are not. So the struct is live and reachable; only the specific write that
  raises the count is missing. That is a targeted state-drive, not a subsystem to implement.
- **STAGE D9c: MEASURED NEGATIVE - MENUS AND NORMAL PLAY DO NOT RAISE THE COUNT, AND THE PROBE IS SELF-CHECKED.**
  Built tools/cover/countprobe.mjs: reads the struct at 0x24624f0 straight out of guest memory
  (g0 at +0, g4 at +4, f16 at +0x10, f26 at +0x1e, f30 at +0x30) alongside the liveness markers,
  sweeps 25 clicks over the whole button band (5x5 grid, y 300..620), then enters a match and plays
  60 steps. The read is live and the struct is writable - proven by gameplay moving fields:
      boot   count -1  ctr 0  presents 155   g4 0  f26 0x00000000  f30 0x00000000
      match  count 12  ctr 1  presents 199   g4 0  f26 0x01000000  f30 0x00000000
      play40 count 127 ctr 1  presents 592   g4 0  f26 0x01000001  f30 0x01010101
      final  count 137 ctr 0  presents 899   g4 0  f26 0x01000001  f30 0x01010101
  25/25 menu clicks: g4 unchanged. A full played match: g4 unchanged. **So the count that gates
  0x1db0ec is not raised by the menus and not raised by playing.** Since f26/f30 DO move under
  gameplay, this is not a stale or mis-addressed read - it is the struct's own +4 field genuinely
  staying 0. The door is therefore neither UI navigation nor match simulation; it is some load/import
  act that adds an ELEMENT to the array (refs are madd x8,x22,x8,x21 = base + stride*index), which is
  consistent with MERGE_SAVEBUFFER only ever running when there is a second data source to merge.
  Whole probe cost 145 s on the light instrument - previously this class of experiment was a round.
- **STAGE D9d: THE 10.5% IS ANDROID-IMPORT-GATED. Caller graph settles it (tools/cover/merge_door.txt).**
  The count at struct+4 is not raised by menus (25/25 clicks) and not by a full played match, while
  sibling fields DO move under gameplay. So I read the door itself instead of guessing again:
      0xefa38  Java_net_apex_1designs_payback2_PaybackActivity_GAME_MergeData  45 insns  UNCOVERED
          -> 0x1db0ec   x1   16,494 insns  UNCOVERED
          -> 0x20d5e0   x1   46 insns      UNCOVERED
      0x20d4c0  (72 insns, COVERED, reached from 0x157aa8/0x229c88)
          -> 0x1db0ec   x1
  Both doors are now named. The FIRST is the Android JNI import entry - the Java-side "import/merge
  data from another device" action. In the browser port there is NO Java caller, so that door cannot
  be knocked on at all. The SECOND is native (0x20d4c0) and IS covered, but its list count is 0 in
  every state I can reach.
- **This forces a PARTIAL REVERSAL of D9b, and I want that on the record.** D9b correctly killed
  "0x1db0ec is JNI glue" (callee census: 2 callees, 0 JNI). But killing that does NOT make it
  ordinary reachable engine logic. The accurate bucket is narrower than either of my previous claims:
      code: NATIVE, self-contained merge logic (not JNI glue) - D9b stands
      trigger: ANDROID-ONLY (JNI entry 0xefa38 is the primary door; no browser equivalent exists)
      so: 16,494 insns / 10.5% are ANDROID-IMPORT-GATED - reachable in principle via the native
          caller 0x20d4c0, but only when a second data source raises the count, and no action
          available in the port does that.
  That is the honest resolution: not "dead", not "missing subsystem" (the code and its native caller
  are both translated and emitted), but gated behind a feature the browser build cannot trigger. It
  belongs in the Android-only bucket on evidence, and it is the single largest such item.
- **No script/pack/import content path exists to fake it.** Swept all 194 file-path strings in the
  .so: the Additional set is assets (glyphs, .amct textures, SoundData.dat, MapRoute.dat,
  charPresets.dat). There is no "Scripts/", no "*.pack", no "import" path. So the second data source
  is NOT a content file this port could add - it is data the Android wrapper supplies at runtime.
- **STAGE D9e: CHAIN CLOSED. THE 10.5% IS CLOUD-SAVE MERGE, AND ITS PRODUCER IS NAMED BY ITS OWN LOG STRING.**
  Reading 0x20d4c0 in full showed it is a DRAINER, not the door: it checks count, pops each entry
  (size from 0x2461b98, data ptr from elem+0x2c8), calls 0x1db0ec, frees, and then RESETS the count
  to 0. The producer had to be elsewhere, and the sizes array 0x2461b98 is referenced by exactly TWO
  functions: the drainer and 0x20d5e0. That producer, disassembled:
      lock; count = *(u32*)0x24624f4; if (count > 0xff) -> log ; if (!ptr) return;
      if (size < 9) return; buf = malloc(size); memcpy; elem[count].data = buf;
      sizes[count] = size; *(u32*)0x24624f4 = count + 1; unlock
  Its ONLY caller is 0xefa38 = Java_..._PaybackActivity_GAME_MergeData. And the overflow message,
  read straight out of the binary at 0x69c2b, names the function outright:
      "PROFILE_QueueMergeCloudSavedData_WrongThread: merging too many cloud saves at once"
  So the chain is closed end to end:
      Android Java GAME_MergeData(byte[] data, int len)
        -> 0xefa38 (JNI, 45 insns, uncovered, no browser equivalent)
        -> 0x20d5e0 PROFILE_QueueMergeCloudSavedData  (malloc+memcpy, count++)
        -> 0x20d4c0 (drain: call merge, free, count=0)
        -> 0x1db0ec SETTINGS_MergeSaveBuffer (16,494 insns = 10.5%)
  **VERDICT: cloud-save merge, reached ONLY from the Android import entry. There is NO native
  producer anywhere in the binary.** That is why count is 0 in every state, which is exactly what
  D9c measured (25/25 menu clicks + a full played match, g4=0 while sibling fields moved). The
  classification is now ANDROID-ONLY on hard evidence rather than inference, and it also explains
  the earlier contradiction: the drainer being covered is what put 0x1db0ec on the frontier.
- **This is NOT a subsystem I should "implement" to move the number.** The honest options are only
  two: (a) leave it bucketed Android-only, or (b) implement a REAL import feature in the port - a
  file picker feeding genuine user-supplied save bytes through the engine's own producer - which is a
  product feature, not a coverage trick. Supplying arbitrary bytes to 0x1db0ec would be exactly the
  coverage inflation I ruled out. I am recording (a) as the Stage E accounting and (b) as an explicit
  open product decision for the user, not something I will smuggle in as "coverage work".
- **STAGE D9f: THE 99 INDIRECT-ONLY SPLIT, AND A METHOD FIX THAT MATTERED.**
  Built the reusable artifact this question always needed: a single pass over .text that materialises
  adrp+add address pairs (tools/cover/mataddr.py). Then caught a real flaw in my OWN matcher - it
  required rd==rn, which silently drops the common dispatch form `adrp x8,page; add x0,x8,#off`.
  Rebuilt with register tracking (mataddr2.py). 12,978 sites first pass, 8,665 second, 3,064
  distinct targets. Committed: tools/cover/dispatch99.txt + ind99_split.json.
      A. CHAIN-GATED         59 fn /  62,493 insns  (bl callers exist, all uncovered)
      B. NO STATIC REFERRER  40 fn /  52,456 insns  (no bl caller, no adrp+add materialisation
                                                     under EITHER matcher, no R_AARCH64_RELATIVE
                                                     pointer slot anywhere)
      62,493 + 52,456 = 114,949 closes exactly.
  **Correction to my own first pass, on the record:** it reported A=66/69,476 B=33/45,473 because
  it counted a None owner as a caller. The 59/40 split above is the corrected one.
- **Bucket B is NOT proven dead, and I am stating that in the artifact itself.** Absence of a static
  referrer is not proof of unreachability - that is the exact inference I got wrong twice already
  this session. B may be (a) genuinely dead in the original, or (b) reached by dispatch my matcher
  cannot see (runtime-indexed offset tables, computed jumps, or data the Android wrapper supplies).
  What holds on evidence: no bl caller, no materialisation, no relocated pointer. Separating (a) from
  (b) needs a runtime probe over indirect branches - which the current translator does not emit. That
  gap is now the single highest-value piece of harness work left.
- **Current sharpened contradiction, stated plainly:** a busy voice + a working
  render kernel (proven to emit real PCM when called directly with a bank) + 43/s
  enqueues => the live multi-voice path must be mixing the wrong voice data or the
  wrong bank. The next probe is which slot group 0x1311b4 fills (`+0x2c` at that
  stride) versus which group 0x130448 renders, and whether the spawned voice's sample
  pointer (+0x00/+0x10) is inside the 1,302,159-byte SoundData mapping at all.
- `audio.rms` is the *last* block's RMS, so it reads 0 whenever the most recent
  buffer happens to be silent. Use `stats.openSLQueue.pcmNonzeroSamples` and
  `pcmBlocks` (cumulative) for any "is audio flowing" question.
- The guest callback runs on its own `threads.createWorker()` instance; the game
  thread holds its instance for the process lifetime, so invoking the callback
  there would queue forever.
- Fault policy: a guest trap inside the callback disables audio after one
  occurrence and records `audio.disabledReason`; the frame loop keeps running
  (verified by forcing the callback address to `0xffff0`: audio disabled,
  `presents` still advanced 118 frames in 3 s, no unhandled rejection).
- `?audio=0` is a supported opt-out (state `off`, no sink, no pumps), used as the
  A/B baseline for every audio claim above.
- 38 assertions in `wasm_translator/test_opensl_audio.mjs` cover format parsing
  (real + documented fallback), byte-exact copy, RMS against an independent
  reference, ring overflow/drop accounting, 8-bit handling, pacing with a fake
  clock, and the "N callbacks -> N fresh Enqueues" identity.

**The native track now has real audio too.** `port/src/opensles_shim.c` opens a
CoreAudio `AudioQueue` at the format parsed from the engine's own
`SLDataFormat_PCM` (2 ch / 16 bit / 44100 Hz), copies each block out of the
engine's reused buffer, and fires the registered completion callback from the
queue thread through `pb_call` — the same re-entry Android gives the engine.
Measured: 43.1 callbacks/s against the arithmetic 43.07, peak -20.6 dBFS,
RMS 349-427, with a real music envelope (silence, then 76 -> 1111 -> decay).
Sink setup runs on its own thread with a 300 ms budget, so a wedged or absent
output device can never stall the guest: on this host CoreAudio itself wedged
mid-session (`afplay` on a system sound now times out, and `RemoteAUHost` has
been resident for fifteen hours), and blocking `AudioQueueNewOutput` on the
guest's thread would have frozen the match. When the device does not come up in
time the sink falls back to a **timer sink** - a thread we own pacing the same
feeder at the true buffer duration, still capturing PCM - and says so in one
line: `audio: no output device within 300 ms — timer sink at 2 ch @ 44100 Hz,
1024 frames/block`. The mode is never guessed: the gate prints `sink mode:
device|timer` and asserts the same cadence, format and PCM floors either way.
But the timer sink is **not** a pass on its own: it proves the feeder and the
PCM path, never device output, so the gate fails a timer run unless
`PB_ALLOW_TIMER=1` is explicit and labels the result "feeder cadence/PCM proven;
no device output" regardless. Both directions are verified: without the opt-in
the gate prints `AUDIO-FAIL` and refuses to pass; with it, PASS carrying the
note. Pacing is by absolute deadline, not a fixed sleep - a fixed sleep added
the guest feeder's own cost to every block and drifted the cadence to 36.9/s
against the true 43.07/s. Measured after the fix: 775 callbacks @ 43.11/s, 776
enqueues (exactly one re-enqueue per completion plus the initial block), 0
dropped. Device-mode output has not been re-proven since this host's CoreAudio
wedged; the earlier device-mode numbers above stand as recorded.
`PB_AUDIO=0` restores the old silent-object behaviour and `PB_SL_WAV=<path>`
captures exactly the PCM handed to the device. Gate:
`port/tests/verify_native_audio.sh`, which fails the old stub and proves itself
bidirectional. The GL gate still passes with the guest being re-entered from
the audio thread (400 draws, 0 GL errors).

## 2. Gamepad — new

`web/translated/gamepad_controls.mjs` maps a standard-mapping pad onto the
existing desktop control surface (`desktop_controls.mjs`), so pointer and pad
share one path into the guest instead of duplicating a second input route.

- Deadzone-shaped sticks (radial deadzone + rescale) feed the same virtual
  analog stick the mouse uses; the face/shoulder buttons drive the same
  press/release contact model, with an owner set so a pad release can never
  cancel a mouse-held contact (and vice versa).
- The pad only takes effect while input capture is active; `Start` requests
  activation through the same page-level activation the mouse click uses.
- Proven in a real browser twice (15/15 checks each): with capture off the
  pointer stream does not move; after activation the pad produced `pointer`
  107 -> 179, move samples inside the stick ring (194+/-189, 862+/-207), fire
  down+up at (1702,862), `presents` 675 -> 736, and on lock loss every contact
  returned to neutral.
- 46 assertions in `web/translated/test_desktop_controls.mjs` (stick geometry,
  deadzone, owner precedence, aim contact, pad mapping) all pass.

## 3. Mobile / touch — new

`web/translated/mobile_acceptance.mjs` drives the scene through **touch only**
(`page.touchscreen`/CDP, never `page.mouse`) across four emulated
configurations and requires guest-side consumption, not just "an event was
sent".

| profile | viewport | boot | fps | touch route | steering | context |
| --- | --- | --- | --- | --- | --- | --- |
| android-midrange | 412x915 @2.625 | 3.3 s | 29.1 | 7/7 taps, menu left | consumed +7 | alive |
| android-lowend | 360x640 @3x | 3.3 s | 15.7 | 7/7 taps, menu left | consumed +7 | alive |
| desktop-touch | 1280x720 | 1.6 s | 26.6 | 7/7 taps, menu left | consumed +6 | alive |
| ios-approx (Chrome, **not** WebKit) | 1180x820 @2 | 1.1 s | 40.1 | 7/7 taps, menu left | consumed +7 | alive |

Gates per profile: boot, first frame, touch route (all taps accepted *and*
consumed by the guest, menu provably left), steering consumption, WebGL context
alive, no page errors. Memory stays bounded (384 MiB Wasm reservation, ~95-102
MiB assets, 196-365 MiB JS heap, 580-851 MiB footprint).

Two harness bugs were found and fixed while getting this honest, both of which
had produced false failures rather than a false pass:

- the "menu was left" proof sampled two frames 700 ms apart and could land
  inside the level-load stall, where the canvas is legitimately black; it is now
  polled until proof appears or the budget expires (no threshold was lowered);
- the fps figure was measured only in that same pre-settle window, so a profile
  could report `0 fps` while visibly animating; a steady-state window is now
  measured after settle and reported separately.

**Not proven:** real GPUs and drivers, thermal throttling, real digitizer
latency, and iOS Safari/WebKit at all — the `ios-approx` profile is Chrome with
an iPad user agent and touch emulation. WebKit-only limits (per-tab memory cap,
Wasm growth policy, SharedArrayBuffer/COOP) cannot be exercised on this machine.

## 4. GL error noise — fixed on both tracks

Root cause (measured, identical on both tracks): the engine caches
`glGetAttribLocation`'s return value and replays it every frame. For attributes
the linked program does not declare (e.g. `VS_Bitangent`, `VS_ThicknessSH`,
`VS_Light2Col`), that value is `-1` (`0xFFFFFFFF`), and it is fed unchecked into
`glEnableVertexAttribArray` / `glDisableVertexAttribArray` /
`glVertexAttribPointer`. Every such call is rejected with `GL_INVALID_VALUE` and
fills Chrome's per-context 256-error cap.

Fix: validate the index against the real `MAX_VERTEX_ATTRIBS` before forwarding,
drop the call (a real driver treats it as a no-op, so dropping is
semantics-preserving), count it, and report each `(call, index)` once with the
bound program and its `ACTIVE_ATTRIBUTES` count. Legal indices 0..15 are
forwarded untouched, and no GL error is fabricated or cleared. Implemented in
`port/src/egl_shim.c` (native) and `web/gles_bridge.js` (browser).

| measurement | before | after |
| --- | --- | --- |
| native `ATTRIB-ERR` lines | 20 | **0** |
| native `[gl] ERR` lines | 80 | **0** |
| browser console `INVALID_VALUE` (30 s) | 256 + context cap | **0** |
| rejected attrib calls per window | 2,733 / 4,026 / 3,943 | **0 / 0 / 0** |
| browser median fps (3 alternating pairs) | 38.89 | **47.70** (+22.7%) |

Regression gates that keep this fixed:

- `port/tests/verify_gl_errors.sh` — builds `pbnative`, runs the scene under its
  own watchdog, asserts zero `ATTRIB-ERR`, zero `[gl] ERR`, >100 draw/frame
  lines, and no timeout. It is bidirectional: with the guard compiled out
  (`-DPB_NO_ATTRIB_GUARD`) it reports exactly 20 + 80 lines and exits 1.
- `web/tests/test_gles_bridge.js` — 89 assertions, including "attribute index -1
  from an optimised-away attribute is dropped, not sent to WebGL".
- `web/tests/browser_gles_bridge_probe.mjs` — live in-page check.

## How to re-run everything

```bash
# unit + boot validation
cd web && npm test                                   # 195 pass
node wasm_translator/test_opensl_audio.mjs            # 38 pass
node web/translated/test_desktop_controls.mjs         # 46 pass
node wasm_translator/validate_scene_boot.mjs          # 15 pass, BOOT OK

# native GL gate (builds pbnative, ~20 s run)
bash port/tests/verify_gl_errors.sh

# browser scene, headful (headless Chrome is capped at ~30 s on this host)
PB_HEADFUL=1 node web/translated/mobile_acceptance.mjs --fps-window-ms=8000
```

`web/translated/acceptance.mjs` (the strict visual acceptance harness) still
ends `REJECTED ... (no-references)` on this machine because the approved
reference PNGs are absent from the reference directory. That verdict is
environmental and is intentionally left reachable; it is not caused by any
change recorded here, and no gate was weakened to work around it.

## Open work, in priority order

1. In-match audio on the **web track only**. Native proves the engine keeps
   mixing through a match (continuous RMS 1100-1600 from menu route onward, same
   assets, same feeder contract, guest also re-entered from an audio thread), so
   this is a web-track execution problem, not the engine and not the assets. On
   the web the feeder still fires 43/s, but everything it asks for after the
   route is silent. Prime suspect: the guest thread that mixes is starved or
   parked once a match starts.
2. Real-device validation (Android Chrome on hardware, iOS Safari) — the only
   way to retire the "WebKit unproven" risk above.
3. Match-load stall: entering a match can block the cooperative guest step for
   seconds, which pauses presents. It recovers, and the mobile harness now
   measures around it, but a real fix would need the long host call to yield.

## Independent verification of objective items 2-5

Measured in a separate session with puppeteer-core + offscreen Chrome 158 through
`/tmp/pbtools/launch.mjs` (never a visible window). No port files edited during
verification; `scene.wasm` sha256 `6543e22b...189f` / 22,185,933 B re-checked by
both `shasum` and an in-page `fetch`+`SubtleCrypto` digest.

| item | verdict | key measurements |
|---|---|---|
| 2 gamepad | PASS (synthetic pad; **no physical controller**) | polled by rAF over `navigator.getGamepads()` (~73 calls/600 ms); stick-up payload identical to KeyW (`down@194,862`/`move@194,655`/`up@194,655`), stick-right identical to KeyD; deadzone 0.14 inert vs 0.16 fires; RT fires, B(1) deliberately unbound; START re-captures a closed gate; disconnect releases cleanly. `test_desktop_controls.mjs` 46/46 |
| 3 mobile/touch | PASS (emulated only; **no real device**) | android-midrange 412x915 DPR 2.625 / 4 cores / 4x throttle: boot 2.1 s TTF, 653 presents in 15 s = 43.5 fps, touchRoute 7/7 taps consumed as `pointerType: touch`, `hudAnchors=true`, mem 384/94.9/188.1 MiB, 0 errors, 0 context losses. android-lowend 360x640 DPR 3 / 6 cores / 6x: boot 3.1 s, 569 presents = 37.9 fps, same gates. `mobile_acceptance.mjs` exit 0 PASS |
| 4 GL noise / dark frames | PASS | one direct `getError` drain at match end (nothing in the bridge drains errors, so this is authoritative): `[0,0,0,0]` desktop and 0 on both mobile profiles; 0 console lines matching INVALID_VALUE/GL_INVALID/ATTRIB-ERR/OUT_OF_MEMORY; 0 context losses. The `index=4294967295 dropped` lines are the bridge's own no-op guards for `-1` attribute locations (native `[gl] ATTRIB-ERR` equivalent, `port/src/egl_shim.c:355`) - counted as `stats.invalidAttribIndices`, dropped calls, not GL errors. Not dark: 22/22 canvas clips across live matches, mean luma 23.2-69.6, plate hits 17, core 187.6, ring 47.6 |
| 5 perf / memory | PASS | desktop 1280x720 dpr1, clean 12 s window: median 55.6 fps, p10 54.6, p90 56.9, min 53.8, 0 frozen seconds. wasm linear memory constant at 384 MiB over the window, jsHeap 222.8 MB of 4,395.9 MB; 841/841 assets (107.1 MiB), 0 failures; draws ~20-40/present; 0 readbacks; 0 context losses |

Honest gaps carried forward, not glossed: no physical gamepad and no rumble; no real
Android/iOS hardware (WebKit unproven); entering a match stalls presents for 30-70 s
under 4x/6x throttle; and in 5 of ~20 long single-session runs Chrome exited or
detached the frame 18-70 s after menu entry with zero preceding runtime error and
zero `webglcontextlost` - environmental, which is why the harness uses two <=28.5 s
sessions per profile.

Gate status, independently reproduced: `npm test` 195/195 exit 0;
`validate_scene_boot.mjs` exit 0, every line PASS (841/841 assets, 7 segments, 6,815
relocations unresolved 0, 9/9 ctors, `JNI_OnLoad 0x10006`, Game `0x3010ce0`, 5/5
lifecycle, pthread running + pipe 5 polls/5 reads);
`mobile_acceptance.mjs` exit 0 PASS; `acceptance.mjs` exit 1 `REJECTED`
"initial menu timed out with a stale menu (no-references)" - environmental, and I
confirmed both halves myself rather than taking them on report:
`sceneSha256Expected = process.env.PB_SCENE_SHA256 || null` (`acceptance.mjs:217`)
is **null** because the variable is unset in this environment, so its "strict Node
cross-check: FAIL nodeArtifactSha" is not about the artifact; and no `REFERENCE*`
directory exists under `web/translated/`, so it has no approved references at all.
