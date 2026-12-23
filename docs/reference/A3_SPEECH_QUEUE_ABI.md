# A3 speech queue and objective-zone ABI (pinned engine `400228b6…66b7fd`)

Durable symbol facts recovered 2026-12-23 from the pinned `libpayback2.so`.
Addresses are guest virtual addresses; offsets are byte offsets. Evidence and
the measurement that confirms them: [A3 speech path record](../verification/AUDIT_A3_SPEECH_PATH_ROOT_CAUSE.md).

## Speech request queue

| Address | What |
|---|---|
| `0x1425e10` | request ring, 16 slots × `0x10` |
| slot `+0` | `x0` passed to the enqueue (speaker object) |
| slot `+8` | state byte: `1` start/idle sentinel, `2` play clip, `3` flush |
| slot `+9` | mode byte from the enqueue's `w2` |
| slot `+0xa` | byte from `x0`'s low byte in the state-1 enqueue |
| slot `+0xc` | `s16` clip id (`-1` = no clip / subtitle only) |
| `0x1425f10` | pending-list copy of the ring slot, count at `0x1425df0` |
| `0x1425dec` | ring count |
| `0x3a7034` | read cursor (advanced by the tick) |
| `0x3a7038` | write cursor; 15-slot wrap (`>0xe → 0`) |
| `0x1425de4` | playback state used by the tick (`1`/`2`/`3`) |
| `0x3a702c` | speech tick gate byte; the tick returns unless this is `2` |
| `0x3a7020` | current speaker id (`-1` when a clip starts) |
| `0x3a7028` | timer/threshold compared against the mount offset |
| `0x3a7030` | current voice/channel from the enqueue byte |

## Functions

| Address | Role |
|---|---|
| `0x131b30` | enqueue "play clip": `x0` speaker, `w1` clip id, `w2` mode → slot state 2 |
| `0x131ab8` | enqueue state 1 (`w0` byte) |
| `0x131c04` | enqueue state 3 (flush) |
| `0x131cd8` | speech tick: gate byte, ring read cursor, state dispatch |
| `0x12dc50` | open `.ama` stream: 0x42d60 B object, asset open `0xec72c`, decode thread `0x378930` (body `0x12d278`) |
| `0x12dd6c` | release stream |
| `0x1347c0`–`0x134a68` | playback state machine; calls the speech tick at `0x134a68` |
| `0x236e90` / `0x236eb8` | say-clip helpers (mode 1 / mode 2) around `0x131b30` |
| `0x236ee0` | say-text (subtitle only) helper, 10-slot text ring at `0x24945f2` |
| `0x25ffb4` | objective-event dispatch: per-script "done" byte at `0x38eac0`, then one of the per-mode script functions |

## Stream handle

- `*(0x38e118)` is a GCC-style GOT cell (`R_AARCH64_RELATIVE`, addend
  `0x14057d8`). The **stream pointer itself lives at `0x14057d8`**: zero when
  nothing is playing, a heap pointer while a clip is open.
- Path format `"Data/Speech/%d%d-%d.wav.ama"` at `0x66234`, retry format
  `"Data/Speech/%d%d-%dm.wav.ama"` at `0x6472a`; the two leading `%d` come from
  `*(0x3afe90)` / `*(0x3afe94)` (GOT addends `0x3afe90`/`0x3afe94`), the third is
  the slot clip id.

## Objective / sound-zone dispatcher (`0x264c9c`…`0x266600`)

- Argument `x0` is the **player object** resolved from
  `i64(0x1526a38 + i16(0x1528a40 + i32(0x1563d08)·0x108 + 0xb4)·8)`.
- Runtime zone table `0x2497e30`, count at `0x2496cf8` (`s16`), stride `0x24`,
  built from the definition list `0x2496d00` (stride `0x28`, count
  `0x3afee98`) by `0x264b1c`, capped at `0x63` entries.
- Entry fields after the copy: `+0` id (def `+4`), `+4` kind (def `+8`, ≤`0x44`
  selects a jump-table path), `+8`/`+0xc` zone centre, `+0x10` object/state id,
  `+0x14` active byte, `+0x18` kind2, `+0x1c` re-check countdown (decremented by
  `*(0x1564918)`).
- Primary path requires `byte[playerObj+0x1733] == 2`; per-kind paths use
  distance windows `0x80e8` (±16 world units), `0x1680`, `0x2ee0`, `0x2710`,
  `0x1000`, plus `[obj+0x16e4] == player group`, `[obj+0x164c] ≥ 1`,
  `[obj+0x1780] == 0`.
- Entry stores `-1` into `0x3afee9c`; that slot is the cheapest "did the
  dispatcher run" marker.
- Call site `0x18f3ac` requires `*(*(0x38df10)+4)` (mission object type) to be
  `8` or `-1`. `0x190dbc` and `0x18cff0` call the sibling entry points
  `0x2645ac`/`0x264884`.
- The dispatcher touches audio only through the SFX allocator `0x1311b4`
  (positional zone sounds) and `0x131508` (release via `0x264884`). It has no
  path to the speech enqueue and no indirect calls.
- Object type/state codes at `+0x1733` observed statically: `4` (written at
  `0x264ae4`), `0xf` and `0x15` (read at `0x264c00`/`0x264c1c`), `2` (dispatcher
  primary path); in-match player object reads `1`.

## Player object

- Slot `0x1528a40 + i32(0x1563d08)·0x108`; `entIdx = s16(slot+0xb4)`; object
  `i64(0x1526a38 + entIdx·8)`.
- `+4`/`+8`: `s32` world position pair, 11 fractional bits (`>>11` for units).
- `+0x1733` type/state byte, `+0x16e4` group (`s16`), `+0x164c` state (`s16`),
  `+0x1780` flag (`s16`).
