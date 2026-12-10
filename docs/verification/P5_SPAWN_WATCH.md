# P5 / W1.3 in-match music: spawn-path watch probe

## Claim

After match entry, the guest render kernel keeps mixing and the host pump keeps
delivering blocks, but no music voice is spawned or re-parameterised: the
continuous in-match music is silent because the guest producer path stops, not
because the host fails to pump.

## Scope

- Host: Apple Silicon macOS, Node.js v26.12.1, Google Chrome **headless**
  (no window), watched scene built from the pinned engine.
- Engine `web/engine/libpayback2.so`: SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`.
- Scene: pinned `wasm_translator/scene.wasm` (22,185,933 bytes, SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`) was
  backed up and a `PB_CFG_WATCH` build was swapped in for the run; the pinned
  artifact was restored and byte-compared afterwards (`RESTORED_PINNED_OK`).
- URL: `?enginedrive=0&allowInstrumented=1` so `nz` reflects guest output only.
- Watched entries (instruction addresses verified as true function prologues):
  `0x1916f0` music/id-0x20 spawner, `0x130a54` single-voice spawn/promote,
  `0x130978` per-voice parameter setter, `0x130448` render kernel,
  `0x1309f0` flip, `0x130984` stop-all.

## Evidence

Match entered on navigation try 2. Counters at entry, then deltas sampled every
500 ms for 16 samples (8 s):

```text
base: 130448=423 130978=4 130984=1 1309f0=1 130a54=6 1916f0=0  nz=111210 blocks=563
T0..T15 delta: only watch_130448 grows, 22 -> 356
final: 130448 +356, blocks +356 (563 -> 919), nz unchanged 111210
       130a54 +0, 1916f0 +0, 130978 +0, 1309f0 +0, 130984 +0
```

A separate bank-half probe in the same configuration showed the rendered bank
half holding live gated records during entry (`len` 30720/24576/18432, gate 64,
growing `nz` 87594 -> 431578), after which those records were released
(`len=0, gate=0`) while blocks kept climbing and `nz` froze.

## Limitations

- One headless run per probe; no visual/OCR confirmation of the menu screen.
- The probe shows where execution stops, not why the producer stops; the music
  trigger and song bookkeeping still need mapping.
- Headless Chrome is not a real device; mobile browser gates remain open.
- Counter instrumentation changes timing; counts are evidence of reachability,
  not a performance measurement.

## Regression gate

Repeat the watched run with the same watch set: while `nz` is flat and blocks
climb, `watch_130448` must keep growing and the spawn-path counters must be zero
(failure signature). After a fix, `watch_130a54`/`watch_1916f0` must grow and
`nz` must rise during sustained match play in the same probe.

## Follow-up: bank-refill hypothesis (H1) refuted

H1 was: the countdown at `0x1526214` gates `0x173c60`, the only driver of the
`0x130c14` bank refill, so an expired countdown would leave a stale bank.
Statically, `0x130c14` has exactly one caller (`0x17579c`, inside `0x173c60`)
and `0x1526214` is written at `0x1749c0` (0), `0x174f80`, `0x18f354`
(`0x3c0 - elapsed`) and `0x18f394` (`0x2d0`).

A watched headless run measured after match entry over 8 s:

```text
countdown[0x1526214] = 0 for every sample
watch_130448 (render) +349   watch_173c60 (driver) +432
watch_130c14 (refill) +432   watch_130a54 (spawn) +0   watch_1916f0 +0
nz frozen at 137808 while blocks climbed 580 -> 929
```

So the driver and refill keep running with the countdown at zero; H1 is refuted.

## Follow-up: voice-level result

Watching the sample-read instructions and the release site in a second headless
run:

```text
watch_130630/34 (sample reads) +0     watch_1306dc/e0 (sample reads) +0
watch_131558 (release marks slot free) +108
watch_130c14 (refill) +60              watch_130448 (render) +268
nz frozen at 123226 while blocks climbed 586 -> 854
```

The refill runs and voices keep being released, but no sample is ever read, so
no playable voice remains: the soundtrack producer stops spawning after entry
and the existing voices drain out. The next question is which sequencer should
keep calling the spawn path.

## Follow-up: Android music-bridge state (measured)

With the pinned scene (no instrumentation of this subsystem), reading the
bridge cells directly before and after match entry:

```text
                track[0x396500]  started[0x3b255c]  active[0x3b07d8]  latch[0x3b3590]  jingle[0x2462500]  flag[0x3a7100]
before entry    -3               0                  0                0               0                 1
after entry     -3               0                  0                1               1                 0
```

The bridge latches "done" and requests a jingle without ever holding a real
track index or a started state. This is consistent with the Java
`ANDROID_startMusic` surface being unimplemented by the host JNI shim, but the
native port has no MediaPlayer implementation either while native is recorded
as playing continuous music, so the Java path is not yet proven to be the
in-match soundtrack source. That attribution is under review.

## Follow-up: music queue is empty, and the game ships its own music

Queue/player cells after match entry (headless, watched scene):

```text
[0x3a702c] player state = 2 (active)     [0x131cd8] player tick keeps running (+364/6 s)
[0x3a7034] queue index = -1              queue 0x1425e10: no entries
[0x131820] queue reset = 0 (never re-armed)   [0x1425dec] countdown = 0
```

So the player is alive but has nothing queued, and nothing re-arms it.

The Android Java source (jadx, `PaybackActivity.java`) shows `startMusic(i)`:
- `i == -2`: plays the bundled `R.raw.music` (`res/raw/music.m4a`,
  1,601,847 bytes in `extracted_apkm/base.apk`), looping, volume 1.0.
- `i == -1`: plays all device songs; `i >= 0`: a device playlist; volume 0.2.
- `ANDROID_startMusic` is the JNI entry; the web shim has no handler for it, and
  the measured track index stayed `-3` with the done latch set.

The built-in music therefore exists as a real game asset and is playable by the
port once the host bridge and the `-2` playlist selection are implemented;
device-library playback remains Android-only.
