# A3 speech path — root cause of the "zero stream pointer / zero enqueue" reading

Date: 2026-12-23. Type: static recovery + one Node runtime session with an
instrumented positive control. No window opened, no browser, no audio device.
This record corrects the mechanism behind the A3 `PASS (SCOPED)` state. It does
not raise or lower that status: no guest-authored speech line is claimed.

## Claim

The port does not block the `.ama` speech path, and the two "zero" observations
that the previous waves stacked on each other are not one broken chain:

1. **The stream pointer was measured at the wrong address, and it is 0 by
   design whenever no clip is playing.** The live speech stream handle lives at
   guest `*(0x38e118)` → cell `0x14057d8`. It is written only inside the speech
   state machine, from the return value of the `.ama` open, and cleared when
   playback ends. Story mission entry — and every idle moment — therefore reads
   `0`.
2. **`obj (7,-1,0) @0x3a7068` is not a registration record.** `0x3a7060` is the
   base of a per-index `s16` state array (`ldrsh w9,[x19, w22, sxtw #1]`,
   `0x13abf4`/`0x13ac00`); `0x3a7068` is element 4 of it. "Registration
   confirmed, but streamPtr=0" compared two unrelated addresses.
3. **The `0x264c9c` zone dispatcher is not on the speech path.** It is the
   objective/sound-zone tracker: it takes the *player object* as its argument,
   fires objective events through `0x25ffb4`, allocates positional SFX through
   `0x1311b4`, and writes map-cell sound flags. It calls **none** of the speech
   entry points (`0x131b30`, `0x236e90`, `0x236eb8`, `0x236ee0`, `0x131cd8`) and
   contains **zero** indirect calls. "Zone fire sites = 0" and "enqueue counters
   = 0" are two independent facts.
4. **Speech is scripted.** `0x131b30` (enqueue: slot state 2, clip id, speaker
   object) is reached only through the say-helpers `0x236e90`/`0x236eb8`/
   `0x236ee0`, whose ~600 call sites are confined to the per-mission script
   region `0x237000`–`0x25f000` (plus `0x1889xx`, `0x1893xx`, `0x197xxx`,
   `0x198xxx`, `0x199xxx`, `0x1cebxx`). The trigger in front of that chain is
   the objective/zone gate, which never fired in the driven profiles.
5. **The zone dispatcher additionally has a caller-side gate that was closed in
   every profile measured here.** Its call site (`0x18f3ac`) requires the
   mission object type `*(*(0x38df10)+4)` to be `8` or `-1`; it read `0` in
   both routes driven, and the dispatcher's own entry marker (the store of `-1`
   to `0x3afee9c`) never appeared in any sample. That is the concrete reason no
   zone fire site fired, not a shim defect.

## Hypothesis (stated before the run)

H1: "The shim/loader cannot produce a speech stream" — falsified by the
positive control below; the guest's own path builder, asset open, and stream
slot all work in this harness on the pinned artifact.

H2: "The zero counters are a guest-state fact (no trigger reached), not a
translation or bridge defect" — supported by the static call graph and by the
runtime markers (mission type, zone table, dispatcher entry marker).

## Scope and artifact identity

- Host: Apple Silicon macOS, node v26.15.0, loadavg 5.3–5.8 during the runs.
- Engine `web/engine/libpayback2.so` SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd` (pinned).
- `wasm_translator/scene.wasm` SHA-256
  `60936c6ef49ecba95c5420000bb1d689998c999250a65a9a896fe36a14560656`
  (22,208,594 B) — rebuilt during this session by `build_scene.py` and came out
  byte-identical to the pin.
- Disassembly: `capstone` 5.0.7 over the file-backed `PT_LOAD` text segment;
  every address below is a guest virtual address of the pinned engine.
- Runtime probe: `tools/cover/a3_speech_probe.mjs` (added here, Node only,
  mock GL, offline assets, no audio output). Address map in
  [A3 speech queue ABI](../reference/A3_SPEECH_QUEUE_ABI.md).

## Boundary — what was and was not exercised

Exercised: menu → PLAY → Campaign → Crook → One Man Army (Brawl) and a second
menu cell that opened an objective-style mission; on-foot stick input; and one
*injected* speech request (diagnostic, see below).

Not exercised: a guest-authored speech trigger (no objective zone was entered in
a mission whose type gate was open), Story Ep1 on foot, real audio output, or any
browser/GPU path. Nothing here is device validation.

## Evidence

### 1. Static: the speech path and its reachable entries

| Fact | Evidence |
|---|---|
| Enqueue = `0x131b30(x0=speaker, w1=clip, w2=mode)`: writes ring slot `+0`=speaker, `+8`=2, `+9`=w2, `+0xc`=s16 clip, bumps count `0x1425dec`, write cursor `0x3a7038` | `0x131b30`–`0x131c00` |
| Ring is 16×0x10 at `0x1425e10`; cursors `0x3a7034` (read, written by the tick) / `0x3a7038` (write); pending-list copy at `0x1425f10` with count `0x1425df0` | `0x131ab8`, `0x131c04`, `0x131d1c`–`0x131d3c` |
| Speech tick `0x131cd8` runs only when `byte[0x3a702c]==2`, then dispatches ring slot state 1/2/3 | `0x131cfc`–`0x131d58` |
| Path builder: `w2=*(0x3afe90)`, `w3=*(0x3afe94)`, `w4=slot+0xc` into `"Data/Speech/%d%d-%d.wav.ama"` (`0x66234`), opened by `0x12dc50`; fallback format `"Data/Speech/%d%d-%dm.wav.ama"` (`0x6472a`) | `0x131e28`–`0x131ed4` |
| `0x12dc50` = stream object (`0x42d60` B) + asset open (`0xec72c`) + decode thread (`0x378930`, body `0x12d278`); `0x12dd6c` releases it | `0x12dc50`–`0x12dd68` |
| The stream handle slot is `*(0x38e118)` (RELATIVE addend `0x14057d8`): free → `str x0,[x21]` → read by the playback tick | `0x131e28`–`0x131ed4`, `0x1347f0`, reloc at `0x38e118` |
| Callers of `0x131b30`: only the say-helpers `0x236e90`/`0x236eb8` and the script region (`0x1889a8`, `0x1893d0`, `0x197688`, `0x198aa8`, `0x199610`, `0x1ceb1c`, `0x236eb4`, `0x236edc`, `0x236fe4`, then ~600 sites in `0x237000`–`0x25f000`) | exhaustive `b`/`bl` scan of the text segment |
| Say-helpers are entered from the objective-event dispatch `0x25ffb4`, which switches on a mission object (`0x3afee90`) into one of five per-mode script functions (`0x245cdc`, `0x2556c0`, `0x258194`, `0x25a508`, `0x25d580`) | `0x25ffb4`–`0x260084` |
| `0x264c9c` callees (whole function): `0x149b18`×19 (object by id), `0x1311b4`×4 (SFX allocator), `0x25ffb4`×4, `0x264884`×4, `0x195884`×3, `0x26e480`×2, `0x1ce3d4`×2, … — **no speech entry point, no `blr`** | exhaustive scan `0x264c9c`–`0x266600` |
| Dispatcher gate: primary path needs `byte[playerObj+0x1733]==2`; per-kind paths need `|Δx|,|Δy|` inside `0x80e8` (`±16` world units at 11 fractional bits) or `0x1680`/`0x2ee0`/`0x2710`/`0x1000`, plus `[obj+0x16e4]==player group`, `[obj+0x164c]≥1`, `[obj+0x1780]==0` | `0x264d6c`–`0x264edc`, `0x2653f0`–`0x265600` |
| Dispatcher call site is gated on `*(*(0x38df10)+4) ∈ {8,-1}`; on entry it stores `-1` to `0x3afee9c` | `0x18f3a0`–`0x18f404`, `0x264cdc` |
| `0x3a7060` is an `s16` state array read as `ldrsh w9,[x19, w22, sxtw #1]`; values used as object type codes (`4`, `0xf`, `0x15`) | `0x13abf4`, `0x13ac00`, `0x264bb0`, `0x264ae4` |

### 2. Runtime: driven profiles (no trigger, and why)

Command (both routes, no injection):

```bash
node tools/cover/a3_speech_probe.mjs                     # Brawl route
PB_ROUTE=mission node tools/cover/a3_speech_probe.mjs    # objective-style mission
```

Representative samples (full JSON per sample is printed by the probe):

| Marker | Brawl route | Second mission | Meaning |
|---|---|---|---|
| `missionType` = `*(*(0x38df10)+4)` | `0` throughout | `0` throughout | dispatcher call gate (`8`/`-1`) closed |
| dispatcher entry marker `0x3afee9c` | constant non-`-1` | constant non-`-1` | dispatcher never executed in these profiles |
| zone table count | `0` | `0` (one earlier menu cell reached `6`) | no objective zones registered |
| player object | `0x1a27288`, type byte `+0x1733 = 1` | same | primary dispatcher path needs `2` |
| player position under stick input | `x 73.43→71.26`, `y 28.54→22.11` over 5.6 s | moves likewise | synthetic on-foot/vehicle input **does** move the player |
| speech ring / tick state / stream | `0 / 0 / 0` | `0 / 0 / 0` | nothing enqueued, nothing playing — expected |
| `.ama` opens | none | none | consistent with (4) |
| `stats.errors` | `[]` | `[]` | no bridge/translation failures |

Two corrections to earlier readings fall out of this table:

- "Locomotion unproven / joystick produced no displacement" is a statement about
  the profiles where the guest tick was blocked, not about the input bridge: with
  `down` + `move` dispatched to the touch stick (`194,862 → 194,660`) the player
  object moves by ~2–6 world units in every run.
- The player object *is* locatable without the ID search: slot
  `0x1528a40 + i32(0x1563d08)·0x108`, `entIdx = i16(slot+0xb4)`, object
  `i64(0x1526a38 + entIdx·8)`; position is an `s32` pair at `+4`/`+8` with 11
  fractional bits.

### 3. Runtime positive control: the guest's own loader, end to end

`PB_INJECT=1` writes **one** request into the speech ring exactly as `0x131b30`
does (slot state 2, clip 86, speaker = the live player object, count +1, path
ids zeroed). This is a host-initiated diagnostic, not a guest trigger, and must
never be reported as speech working in gameplay.

```bash
PB_ROUTE=mission PB_INJECT=1 node tools/cover/a3_speech_probe.mjs
```

```text
INJECT {"speaker":"0x1a27288","slot":"0x1425e10","tickGate":2,"tickState":0}
inj0   ring.n 1, slot{state 2, clip 86}          tickState 0  stream 0
inj4   ring.n 0, cursor 0                        tickState 2  stream 80909888   (0x4d2c940)
inj11  ring.n 0                                  tickState 2  stream 80909888
SPEECHOPENS ["Data/Speech/00-86.wav.ama"]
ERRORS []
```

The guest's own speech tick consumed the request, built the path with its own
format string, opened `Data/Speech/00-86.wav.ama` through the guest asset path,
and published a live stream handle at `*(0x38e118)`. `00-86` is the same clip
Wave-13 recorded for the Story Ep1 booth, which ties this control to the scoped
pass.

## Limitations

- **No guest-authored speech line was produced.** The positive control is
  host-injected; it proves the loader/stream machinery, not the trigger.
- The zone dispatcher was never observed executing, so its fire-site entry
  conditions are recovered statically (`0x264c9c`–`0x266600`) and not confirmed
  by a runtime hit. The mission-object type gate (`8`/`-1`) is a measured
  *closure* of the call site in the profiles driven, not proof that no mission in
  the game ever opens it.
- One earlier menu cell did register 6 zone-table entries, but the dispatcher
  entry marker was still absent there; whether that mission type was `8`/`-1` is
  unmeasured (the route is blind-click, not identified by name).
- Position/type/group offsets are for the pinned engine only. Field meanings
  (`+0x1733` as an object/state code, `+0x16e4` as group, `+0x164c` as state) are
  inferred from the comparisons in `0x264d6c`–`0x265600`, not from a schema.
- Node/mock-GL evidence only: no browser, no GPU, no audio device, no real
  speaker audibility.
- Emulated/browser-track evidence is not device validation (AGENTS.md).

## Verdict

**The premise was wrong; corrected understanding recorded.** The port's speech
transport (path builder → asset open → stream slot → playback tick) works on the
pinned artifact, verified end to end in Node with a live stream handle. The
driven profiles produced no speech because no scripted say was reached: the
objective/zone dispatcher that fronts the story scripts was never called in them
(mission object type `0`, not `8`/`-1`) and its own zone gate needs the player
inside an objective window with matching group/state. The two numbers that
earlier waves used as the symptom — `streamPtr == 0` at `0x3a7068`, and the
dispatcher's zone fire sites at `0` — measure an idle-by-design slot at an
unrelated address and an unrelated subsystem respectively.

A3 stays `PASS (SCOPED)` on the Wave-13 evidence. The next lever is unchanged in
substance but is now precisely defined: drive a mission whose
`*(*(0x38df10)+4)` is `8`/`-1` and get the on-foot player inside one of its
objective windows (or repeat the Wave-13 Story booth route), then assert a
*guest-authored* ring entry (`0x1425dec > 0`) and a live `*(0x14057d8)`.

## Regression gate

- `node tools/cover/a3_speech_probe.mjs` (Brawl route) → player object resolves
  and moves under stick input; `stats.errors` empty; no `.ama` open.
- `PB_ROUTE=mission PB_INJECT=1 node tools/cover/a3_speech_probe.mjs` →
  `SPEECHOPENS` contains `Data/Speech/00-86.wav.ama`, ring count returns to 0,
  `tickState` 2, and `*(0x14057d8)` non-zero. A failure here falsifies the
  "loader works" half of this record.
- A pass on A3 requires the same assertions with the request produced by the
  guest (no `PB_INJECT`).
