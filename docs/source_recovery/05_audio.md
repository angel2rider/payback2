# 05 — Audio subsystem (clean-room behavioral spec)

Status: behavioural specification derived from static reading of the verification records and host shims named in the evidence index (§10). No code or assets are reproduced beyond the observable contract; addresses are cited only as evidence anchors. Where sources conflict, the latest reconciled measurement wins and the conflict is listed in §9/§11 rather than silently resolved.

Artifact identity for cited measurements unless noted: `scene.wasm` SHA-256 `6543e22b…189f` (22,185,933 B); engine `libpayback2.so` SHA-256 `400228b6…b7fd`; bundled music `music.m4a` SHA-256 `b5c8af7a…50fb8` (1,601,847 B, byte-identical to APK `res/raw/music.m4a`); `SoundData.dat` 1,302,159 B (sha256 prefix `2b0bd1a0…`).

## 1. Architecture

Three independent audio paths must not be conflated: (a) guest-mixed PCM (SFX, menu/jingle, speech) through a single OpenSL ES 1.0 buffer-queue player to a host sink (§2–§4); (b) guest-decoded speech clips served as opaque blobs (§5); (c) Android-Java-style music playback owned entirely by the host, never entering the PCM sink or its gain staging (§6). Path (c) is proven end-to-end; path (a) is proven for menu/jingle output and unproven for in-match per-voice output (§3.3).

## 2. OpenSL buffer/callback contract

Established (live measurements, menu and match):

| Property | Value |
|---|---|
| Engine OpenSL entry | `slCreateEngine` only (PLT 0x378910); all other calls via host-supplied vtables |
| Object graph | one engine → one OutputMix → one AudioPlayer (exactly 1 player/session, same object menu and match) |
| Source format | `SLDataFormat_PCM`: 2 ch, 44,100 Hz (44,100,000 milliHz), 16-bit samples in 16-bit containers, channel mask 3, little-endian; locator `AndroidSimpleBufferQueue`, `numBuffers = 2` |
| Block | 4096 bytes = 1024 stereo frames ≈ 23.22 ms |
| Cadence | 44100/1024 = **43.07 blocks/s**; measured 42.9–43.2 callbacks/s (709 callbacks / 710 enqueues in 6 s browser; native 43.1/s; audit gate 788 @ 42.99/s) |
| Callback | BufferQueue `RegisterCallback` stores guest callback 0xeb500 (ctx 0); Play `SetPlayState(3=PLAYING)` at setup. Host pump fires it on its own worker instance (game thread's instance is process-lifetime and would never be re-entered). Identity: N callbacks → N fresh enqueues. One trap in callback disables audio, records `audio.disabledReason`, frame loop continues |
| Copy semantics | PCM copied at **Enqueue time** into host ring; guest reuses one static block, so late re-reads see the next block. Capture-at-enqueue with reuse guard is proven correct (`stableHits=0` / 1,133 guarded samples) |
| Idle | Pre-gesture sink idle, pump throttled token pace; `?audio=0` = no sink, no pumps |

Requirements: REQ-A1 same object model, unknown IID = feature-unsupported (no fake success). REQ-A2 parse format from guest data source, fallback 2ch/44.1k/16-bit/mask3/LE recorded. REQ-A3 exactly one callback per consumed block, never synchronously inside Enqueue, never on game thread. REQ-A4 deadline pacing not fixed sleep; bounded device-bringup budget (native 300 ms side thread) then labelled timer-feeder fallback that proves cadence/PCM only, never device output. REQ-A5 cumulative `pcmBlocks`/`pcmNonzeroSamples` are the only trustworthy flow signal; last-block RMS is misleading.

## 3. SFX voice/bank model

### 3.1 Established

- Single-voice spawn entry (anchor 0x130a54) takes (sound id, rate). Driven with its own args (0x20, 0xac44) it produces real PCM (894/1024 nonzero temp, +7,720 nonzero out). Ids 0x00–0x5f all produce bounded one-shots (largest 0x57/0x58/0x59, plateau by ~1 s): **no id loops**, so it cannot supply continuous music.
- Render kernel (0x130448) called directly with a live bank produces live PCM: signed-8-bit fetch, Q16.16 step, sin/recip gain, uzp1/xtn narrowing, clamp all behave; observed `out = 0.75*temp` via 0x12fd84. It is a 16-slot record loop from a pointer table; free slots cleared (`rec+0x20=0`, `rec+0x2c=-1`); entry count gate passes in match (captured 0x100).
- Voice records: 0x40-byte slots, array anchor 0x14057f0. Fields observed: `+0x00`/`+0x10` sample-base pointers (heap, advance between snapshots), `+0x20` gate-like word (0 on some live records, nonzero others; stop writes 0 — state/volume semantics **hypothesized only**), `+0x24/+0x28` position fields building fetch index, `+0x2c` id or -1 free.
- Channel bank double-buffered: two 0x80 halves (base anchor 0x1425c48), 12 record pointers each, i16 counter select; fill writes inactive half, flip inside stop-all (0x130984) toggles, render reads active into temp 0x141dc42. Stop-all fills both halves with sentinel record + zero lengths — aliased bank = stopped state, not a bug.
- Allocator (0x1311b4, corrected Wave 3 — supersedes the earlier release-path reading of this function in AUDIO_INPUT_COMPLETION): x0=sound id, `+0x2c=w2>>2` busy store, companion cell 0x3a7000 is count/high-water; RELEASE is 0x131508. See [Wave 3 record](verification/WAVE3_2026-12-11.md) §4.
- Sample fetch reads a halfword table via pointer cell `*(0x38e0f8)` → table 0x1529ac0 (captured runs), indexed by record position + second field. Fetch sites executed **172 times total** in a clean match vs ~2.6M/min expected for one live voice; table and record sample base frozen menu→match.

### 3.2 Proven in-match PCM producer — and its limit

Host pump driving 0x130a54 (only while sink running AND starving) yields advancing PCM in match (+597,602 samples/+124 calls/12 s; default-on +129,370/+29, 0 fails). Expressly a **jingle-voice top-up with fixed args (0x20, 0xac44)** — a documented substitute, not evidence the guest allocator works.

### 3.3 Still unproven

No observation shows the guest's in-match allocator seeding sample base/position/id, promoting to bank, and advancing per sample to completion. Conflicting probes: spawn-watch (single-voice/music-spawner/setter +0 after entry, render +356/8 s, releases +108, **zero sample reads**, refill driver +432 with countdown 0 — refill hypothesis refuted; music queue empty index -1, reset never re-armed, player tick alive) vs direct-read probe (bank populated at match with live records, bases advance, nz frozen — discriminator inside per-voice path, candidate `rec+0x20`). Common ground: pump/render at 43/s, nonzero PCM frozen after entry jingle, no sustained guest-allocated per-voice production proven. Already ruled out: host sink/context, thread scheduling (parked JSPI = frozen PC by design, slice budgets cycle), clocks/conds (clamp never fired), asset I/O (in-match opens texture/geometry only), capture timing, OpenSL surface (Enqueue-only, same as native).

Requirement: clean-room mixer acceptance = match-entry probe asserting sustained (minutes) nonzero growth attributable to guest-allocated voices, not the §3.2 top-up, on both targets.

## 4. SoundData blob + descriptor behavior

- `Data/Additional/SoundData.dat` (1,302,159 B) is the **only** guest-mixing audio asset; in-match music/SFX are mixed from data decoded out of it, not streamed per track (frozen read counter; 43 fresh in-match opens all texture/geometry, 0 audio, 0 zero-length). Served byte-complete pre-match; load chain executes in covered code.
- **Internal descriptor layout unknown**: no searched source documents entry stride, id→offset/length, or sample encoding. Proven descriptor tables are only (a) voice-record/bank tables (§3.1) and (b) playlist table (§6). Host must treat blob as opaque guest-decoded input; host parsing is **not** the reference behaviour. Historical "serializer stalls on web" note is superseded/unmeasured (§8).
- Inherited open probe: whether spawned voice sample pointers lie inside the SoundData mapping; which slot group release frees vs render consumes.

## 5. Opus `.ama` speech

514 clips `Data/Speech/`, ~2.6 MB, 8-byte magic `d4768e4b 00000100` (research record) wrapping Opus. **Guest decodes Opus itself**; zero host `.ama` handling in runtime/VFS (grep). Bucket: 53 opus functions / 4,532 insns, reachable only if a stream decodes Opus vs PCM. Delivered via §2 PCM queue, not a side channel. **Audibility unverified both tracks** (audit A3): no run triggers a line and attributes PCM delta. Opus encode never executes; voice chat out of scope. Requirement: serve blobs byte-identical, decode in-engine, acceptance = triggered in-match line with attributable nonzero delta.

## 6. Java MediaPlayer music bridge

Surface: `ANDROID_startMusic(int)` / `ANDROID_stopMusic()` via JNI CallVoidMethodV (slot 62); int read from AAPCS64 va_list first saved GP register (proven via sequential phrase indices through same helper).

### 6.1 Track mapping

Guest playlist index n (settings+0x1c0, §7) maps in updater 0xee3f8 (and re-select 0xee2c4 same): n=0→**-3** stop; n=1→**-1** all device songs; n≥2→**n-2** Java playlist (host "Payback music" n=2→track 0). Track **-2** bundled is a separate branch (guest cell 0x3a70f0==6 at 0xee27c), not from playlist setting.

### 6.2 Host behaviour

- -2 and host-playlist 0: bundled file looping volume 1.0; re-request same/sibling while playing = no-op not restart (Java returns early same track).
- < -2 (i.e. -3): stop — pause **and rewind 0**, clear desired/pending; guest `stopMusic()` same. (Background pause differs: no rewind, §9.)
- -1 and other ≥0: unsupported here, never play, warn once per track, return false. Android semantics: -1 all device, ≥0 playlist, **volume 0.2**.
- Blocked `play()` (autoplay): recorded, retried only on next user gesture.
- Host playlist synthesis: exactly 1 ("Payback music", id 1), permission-processed=true, updated=true exactly once (getter clears, one guest rebuild). Guest list: 3 entries × 0x18 `{char name[16]; int64 id}` [stop, all device, Payback music]. Permission denied ⇒ guest zeroes index — host must report granted. Boot alone: `stopMusic` once, `startMusic` never — nothing auto-starts. Real-input proof: OPTIONS 0→1→2, at 2 `loop=true volume=1 currentTime advancing`.

### 6.3 Open

Whether in-match ever selects -2/playlist unproven: bridge cells after entry show track -3, never started, done-latch set, jingle requested, queue empty — but native (no MediaPlayer either) is recorded playing continuous music, so Java-path attribution is under review. Bridge is independent of §2 sink: no shared gain/limiter, balance unmeasured (A2). Native bundled-bridge parity unverified.

## 7. Volumes/settings fields

| Field | Behaviour |
|---|---|
| settings+0x1c0 (base [0x38dad0]) | Playlist index 0/1/2 per §6.1; default 0 clean boot; persisted in settings save; zeroed on permission denial |
| Java music volume | Bundled (-2/host 0): 1.0 loop. Device (-1/≥0): 0.2 |
| Guest render gain | `out=0.75*temp` observed once — not yet a spec constant |
| rec+0x20 | Hypothesis only (§3.1) — must not ship as known volume knob |
| OPTIONS rows | Controls/Graphics/Camera/**Music playlist kind38 phrase2786**/Speed units. **No SFX/music/speech volume sliders found** in any searched source; no host volume fields beyond bridge 1.0 |

Requirement: expose exactly the playlist index; keep bridge gain independent of PCM gain until balance measured; invent no volume settings.

## 8. Retractions/superseded (do not re-assert)

From AUDIO_INPUT_COMPLETION.md chronological log (latest = §3.3 + 2026-12-10 audit): (1) nondeterministic/race silence — retracted, deterministic flat 101,318/30 s, frozen at 180 s. (2) Host AudioContext death — retracted, bare-page control healthy, guest buffers are zeros. (3) Selector byte 0x19e8d10 stuck — retracted, =1 in-match on native too. (4) Level-start never fires — wrong, fires at entry ~1.3–4.9 s fixed burst (431,578 samples = jingle not music). (5) SoundData serializer prime suspect — superseded/unmeasured. (6) Guest fills after enqueue — falsified (reuse-guarded). (7) Pthread no-ops/spin/starve — retracted, real blocking shims override legacy, parked JSPI frozen PC normal, cond clamp never fired. (8) Level-ready never completes — fails own test (0xf0 at menu). (9) Addresses: temp 0x141dc42 not 0x1415c42; gate 0x14057d0 polarity inverted (0=active, poking 1 caused silence); bank base vs counter cell 0x100 apart repeatedly conflated. (10) sinkRunning/250 ms bug — nonexistent, cadence 43.20/s. (11) First "routine never runs, rebuild required" — invalid (counters in guest memory overwritten); counters must live in host globals. (12) Bank never populated/wrong-half/flip-never/fill-fix — each retracted; eighth correction: live records at match, reconciled by ctr offset, final sharpened contradiction (busy voice + working kernel + 43/s ⇒ wrong data/bank; slot-group + SoundData-mapping probes outstanding) supersedes all — **no bank theory settled**. (13) 0x1311b4 spawner/1,634 voices — retracted, release path, arg=record index; itself superseded 2026-12-11 (WAVE3 §4): 0x1311b4 is the ALLOCATOR (arg=sound id), release is 0x131508. (14) 0x130978 101,040× — retracted, 4×; 0x131558 mix destination — retracted, marks free. (15) Count-gate skips mixing — falsified (0x100 passes). (16) Kernel writes buffer sink never reads — retracted, pointer cell is source sample table. (17) Completion "item1 closed/soundtrack restored" for §3.2 top-up — superseded by audit A1 (High) + spawn-watch. P5_SPAWN H1 countdown-gated refill likewise refuted.

## 9. Pause/lifecycle

Guest PCM: PLAYING at setup, no guest pause path in evidence. Host: pre-gesture idle+throttled pump; gesture-only resume; callback fault disables once, recorded. Music: hide→pause in place (no rewind), remember wasPlaying; guest stop while hidden wins; guest start while hidden deferred; show→resume only if wasPlaying/deferred, blocked play still needs real gesture (visibility ≠ gesture); guest stop always pause+rewind. Page order: hide→cancel pointers, clear escape gate, music pauseForBackground, save; show→resumeAudio only if previously unlocked, then resumeFromBackground. Proven headless (lifecycle 10/10, bridge 8/8). Gaps: no AudioContext statechange/interruption listener — OS interruption recovers only next gesture (L2); WebGL loss stops stepping/pauses music/saves/reload-required by design (L1); iOS/WebKit unlock untested on hardware.

## 10. Complexity + evidence index

| Piece | Complexity | Confidence |
|---|---|---|
| OpenSL model + 43.07/s pump | Medium | High |
| Music bridge (§6) | Low–Medium | High web / unverified native |
| Records/bank/kernel structures | Medium | Medium (fields partly hypothesized) |
| In-match allocator/promoter | **High** | **Low — unlocated** |
| SoundData internal format | **High** | **Low — undocumented** |
| Opus .ama decode | Medium (standard codec) | Existence medium, audibility unverified |
| Balance speech/music/SFX | Medium | Low |
| Lifecycle/interruption | Medium | Medium desktop / low mobile HW |

Evidence: `docs/verification/P5_MUSIC_BRIDGE.md`, `P5_SPAWN_WATCH.md`, `AUDIO_INPUT_COMPLETION.md` §1+retractions, `AUDIT_AUDIO_INPUT_ASSETS_SAVES.md` (A1/A2/A3/L1/L2); `wasm_translator/scene_opensl.mjs`, `wasm_translator/music_bridge.mjs`; `docs/reference/FEATURE_INVENTORY.md` §6; `docs/research/APK_ANALYSIS.md` (.ama note, historical).

Top unknowns: (1) in-match allocator + rendered slot group; (2) SoundData descriptor format + sample-pointer containment; (3) queue re-arm / -2 selection in match; (4) rec+0x20 & setter-cell semantics, reader of setter cell; (5) triggered .ama delta + balance; (6) mobile interruption recovery.