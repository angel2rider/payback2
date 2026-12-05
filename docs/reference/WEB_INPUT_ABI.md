# Payback 2 Web Input ABI — Scoped Static Recovery

Updated: 2026-11-07. **Static recovery plus isolated marshaling tests, not a
claim of working browser gameplay.** This pass owns only this new note,
[input_bridge.js](<../../web/input_bridge.js>), and
[test_input_bridge.js](<../../web/tests/test_input_bridge.js>). Worker/package/app and
existing handoff integration belongs to the parent task.

## 1. Evidence identity and limits

Target: patched [libpayback2.so](<../../web/engine/libpayback2.so>), ELF64 little-endian
AArch64, 38,570,288 bytes, SHA-256:

```text
400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd
```

All `raw` addresses below are **ELF virtual addresses**, not arbitrary file
offsets. With the worker image base `0x10000000`, guest address = base + raw.
Structure offsets are byte offsets, independent of this image base.

The `reverse-engineer-anything` skill was loaded. There are no REA MCP tools in
this session. Read-only installed `rea doctor --client dsh --json` reported CLI
6.7.0, missing DSH registration, and no configured native analysis provider.
No engine installation or configuration change was attempted. A project `.venv`
was not found; the existing `python3` already imports Capstone **5.0.7**.

**Evidence here is ordinary local static analysis**, not REA decompilation or
REA retained Evidence IDs:

- `objdump -d` over the wrapper, converter, producer, swap, clear, and pump ranges.
- Python standard-library ELF section/program-header, dynamic-symbol, and RELA
  parsing; VA-to-file mapping uses file-backed PT_LOAD ranges.
- Capstone over all file-backed `SHF_EXECINSTR` sections for direct `B`/`BL`
  references to the swap/clear definitions and PLTs (`skipdata` enabled).
- Existing [WEB_PORT_HANDOFF.md](<../research/WEB_PORT_HANDOFF.md>), relevant sections of
  [NATIVE_PORT_HANDOFF.md](<../research/NATIVE_PORT_HANDOFF.md>), the
  [worker](<../../web/wasm_engine_worker.js>), [app input transport](<../../web/app.js>), and
  [native driver](<../../port/src/main.c>) / [native JNI model](<../../port/src/jni_env.c>).

No APK/DEX analysis, native target execution, browser/server start, install,
commit/reset, or proprietary artifact modification was performed. This layout
is established for the identified patched binary, not every GameActivity SDK
version or future game update.

## 2. Exact native/JNI entry points

The method table is zero-filled in the original file at these cells; its
`R_AARCH64_RELATIVE` addends recover the name, full signature, and function.

| Method-table entry raw | Native | Exact JNI signature | Function raw / guest |
|---|---|---|---|
| `0x388828` | `onTouchEventNative` | `(JLandroid/view/MotionEvent;)Z` | `0x31d400` / `0x1031d400` |
| `0x388840` | `onKeyDownNative` | `(JLandroid/view/KeyEvent;)Z` | `0x31d458` / `0x1031d458` |
| `0x388858` | `onKeyUpNative` | `(JLandroid/view/KeyEvent;)Z` | `0x31d4b0` / `0x1031d4b0` |

All three wrapper ABIs are:

```c
jboolean wrapper(JNIEnv *env /* x0 */, jobject_or_class receiver /* x1, unused */,
                 jlong game /* x2 */, jobject java_event /* x3 */);
```

Observed wrapper behavior:

- Return zero if `game` or the corresponding callback is null.
- Touch loads callback `game + 0xb8`; key-down `+0xc0`; key-up `+0xc8`.
- Call a converter with `(env=x0, java_event=x1, native_destination=x2)`.
- Tail-call callback with `(game=x0, native_event=x1)`; its boolean is the result.
- Touch destination is raw `0x24af680`; key-down raw `0x24afd60`; key-up raw
  `0x24afda0`. These are shared native scratch objects, not Java object layouts.
- **The key wrapper does not set the event action from its own name.**
  `onKeyUpNative` still reads `KeyEvent.getAction()` via the converter.

| Defined exported routine | Raw | Size | Relevant PLT / GOT raw |
|---|---:|---:|---|
| `GameActivityMotionEvent_fromJava` | `0x31e0c0` | `0x908` | `0x37ac30` / `0x390bc0` |
| `GameActivityKeyEvent_fromJava` | `0x31eb40` | `0x3b8` | `0x37ac20` / `0x390bb8` |
| `GameActivityMotionEvent_destroy` | `0x31e078` | `0x48` | `0x37ae20` |
| `GameActivityMotionEvent_getHistoricalAxisValue` | `0x31df90` | `0xe8` | — |
| `android_app_swap_input_buffers` | `0x31f178` | `0x88` | `0x378850` / `0x38f9d0` |
| `android_app_clear_motion_events` | `0x31f200` | `0x4c` | `0x378860` / `0x38f9d8` |
| `android_app_clear_key_events` | `0x31f288` | `0x08` | `0x378870` / `0x38f9e0` |
| Engine event pump | `0xea384` | ends `0xeb1ec` | calls above PLTs |
| Native touch-buffer producer | `0x31fa98` | body through `0x31fb80` | callback `(game,event)` |
| Native key-buffer producer (both directions) | `0x31fb84` | body through `0x31fc7c` | callback `(game,event)` |

**Correction to older handoff wording:** these SDK routines are **defined in
this module**, while their internal callers use interposable PLT/GOT entries.
They are not missing external libraries. A named shim must deliberately win
against the definition when intercepting them.

## 3. JNI conversion: canonical slots, getters, units

The physical table accesses establish canonical JNI, with no extra `+2` shift:

| Call | Vtable byte offset / slot | Native evidence |
|---|---|---|
| `FindClass` | `0x30` / 6 | converter first-call setup |
| `GetMethodID` | `0x108` / 33 | both converters' string-pair lookups |
| `CallIntMethodV` | `0x190` / 50 | raw `0xe6c40`, helper starts `0xe6bd4` |
| `CallLongMethodV` | `0x1a8` / 53 | raw `0xe728c`, helper starts `0xe7220` |
| `CallFloatMethodV` | `0x1c0` / 56 | raw `0xe7fe0`, helper starts `0xe7f74` |

The `V` wrappers construct the AAPCS64 32-byte `va_list`:
`{stack:u64, gr_top:u64, vr_top:u64, gr_offs:i32, vr_offs:i32}`. These observed
wrappers initialize `gr_offs=-40`, `vr_offs=-128`; integer getter parameters
(axis, pointer index, history index) are supplied through that list. Float
results must come back in **S0**, not X0. The earlier shifted-slot claim in
[NATIVE_PORT_HANDOFF.md](<../research/NATIVE_PORT_HANDOFF.md>) §6 is superseded by its later
canonical-slot correction and these actual instructions.

Both converters lazily build cached method IDs. Helper raw `0x31e9c8` reads
`ro.build.version.sdk` through `__system_property_get` and parses the SDK level.
Touch cache-ready flag: raw `0x24afeb8`; key flag: raw `0x24aff70`. Pointer axis
enabled-byte array raw `0x3b05d0` is file-backed and initially has **only axes 0
and 1 enabled**. Enabled-axis filtering occurs in conversion, not the pump's
reads of X/Y.

### 3.1 Motion record: exactly `0x6e0` (1760) bytes

Each field name below is tied to a literal getter name/signature and its output
store, not inferred just from struct similarity.

| Offset | Type | Getter / meaning |
|---:|---|---|
| `0x00` | i32 | `getDeviceId()I` |
| `0x04` | i32 | `getSource()I` |
| `0x08` | i32 | `getAction()I`, low 8 bits action, bits 8–15 pointer index |
| `0x0c` | 4 bytes | alignment padding; bridge zeroes it |
| `0x10` | i64 | `getEventTime()J` **multiplied by 1,000,000**: nanoseconds |
| `0x18` | i64 | `getDownTime()J` **multiplied by 1,000,000**: nanoseconds |
| `0x20` | i32 | `getFlags()I` |
| `0x24` | i32 | `getMetaState()I` |
| `0x28` | i32 | `getActionButton()I`, getter only on SDK ≥23; else zero |
| `0x2c` | i32 | `getButtonState()I`, getter only on SDK ≥14; else zero |
| `0x30` | i32 | `getClassification()I`, getter only on SDK ≥29; else zero |
| `0x34` | i32 | `getEdgeFlags()I` |
| `0x38` | u32 | `getPointerCount()I`, **clamped to maximum 8** |
| `0x3c` | 8 × `0xd0` | fixed inline pointer records |
| `0x6bc` | i32 | `getHistorySize()I` |
| `0x6c0` | u64 pointer | `historySize` i64 historical times, **milliseconds** |
| `0x6c8` | u64 pointer | `historySize` i64 historical times, **nanoseconds** |
| `0x6d0` | u64 pointer | historical float axes; `historySize × pointerCount × 48` floats |
| `0x6d8` | float | `getXPrecision()F` |
| `0x6dc` | float | `getYPrecision()F` |

Historical milliseconds are obtained with `getHistoricalEventTime(I)J` and
stored unchanged at the `+0x6c0` array. The same result multiplied by 1,000,000 is
stored in the `+0x6c8` array (raw `0x31e790..0x31e7bc`). Historical axis index is
`((historyIndex * pointerCount + pointerIndex) * 48 + axis)`; the accessor loads
that float at raw `0x31dff4..0x31e004`.

A pointer record starts at `event + 0x3c + index * 0xd0`:

| Pointer-relative offset | Type | Meaning / exact getter |
|---:|---|---|
| `0x00` | i32 | `getPointerId(I)I` |
| `0x04` | i32 | `getToolType(I)I` |
| `0x08` | float[48] | `getAxisValue(II)F` with `(axis, pointerIndex)` |
| `0xc8` | float | `getRawX(I)F`, cached only on SDK ≥29; else zero |
| `0xcc` | float | `getRawY(I)F`, cached only on SDK ≥29; else zero |

Axes 0/1 are X/Y; other bridge-supplied Android axis values are pressure=2,
size=3, touchMajor=4, touchMinor=5, orientation=8. Their conventional Android
semantics are host marshaling choices; **the examined game pump only reads X/Y**.
All other axes are zero in the bridge. The byte offsets and 48-axis extent are
observed static ABI facts.

### 3.2 Key record: exactly `0x40` (64) bytes

| Offset | Type | Getter / meaning |
|---:|---|---|
| `0x00` | i32 | `getDeviceId()I` |
| `0x04` | i32 | `getSource()I` |
| `0x08` | i32 | `getAction()I`, DOWN=0, UP=1 |
| `0x0c` | 4 bytes | alignment padding |
| `0x10` | i64 | `getEventTime()J` ×1,000,000 |
| `0x18` | i64 | `getDownTime()J` ×1,000,000 |
| `0x20` | i32 | `getFlags()I` |
| `0x24` | i32 | `getMetaState()I` |
| `0x28` | i32 | `getModifiers()I`, SDK ≥13; else zero |
| `0x2c` | i32 | `getRepeatCount()I` |
| `0x30` | i32 | `getKeyCode()I` |
| `0x34` | i32 | `getScanCode()I` |
| `0x38` | i32 | `getUnicodeChar()I` (the no-argument overload) |
| `0x3c` | 4 bytes | tail alignment padding |

Conversion's final stores are raw `0x31eeac..0x31eee4`. The key-down and key-up
wrappers both use this same conversion and same buffering callback.

## 4. `android_app`, double-buffer headers, ownership

Observed in `GameActivity_onCreate` / thread setup:

- `game + 0x38` points to `android_app` (published at raw `0x31f4b4`).
- App allocation is **`0x178` bytes** (raw `0x31f370`, allocator call `0x31f384`).
- Embedded input header 0: **app + `0x58`**; header 1: **app + `0x88`**.
- Current **write** buffer index: i32 **app + `0xb8`**, initially zero.
- App mutex starts at **`+0xc0`**; initialization raw `0x31f3cc..0x31f3d4`.
- Key filter pointer **app + `0x168`**, motion filter **app + `0x170`**.
- Looper pointer **app + `0x30`**, initialized at raw `0x320414`.

Each `android_input_buffer` header is exactly **`0x30` bytes**:

```c
/* AArch64 little-endian; size_t and pointers are 64-bit. */
struct recovered_android_input_buffer {
    uint64_t motionEvents;          // +0x00 -> GameActivityMotionEvent[]
    uint64_t motionEventsCount;     // +0x08
    uint64_t motionEventsCapacity;  // +0x10
    uint64_t keyEvents;             // +0x18 -> GameActivityKeyEvent[]
    uint64_t keyEventsCount;        // +0x20
    uint64_t keyEventsCapacity;     // +0x28
};
```

Raw `0x320388..0x3203d0` allocates **16 ×0x6e0 motion records** and **4 ×0x40 key
records** for each embedded header, storing initial capacities 16 and 4.

### Native producers and swap

The touch producer `(game,event)` at raw `0x31fa98`:

1. Resolve `app=*(game+0x38)`, lock `app+0xc0`.
2. If a motion filter exists, invoke `(event)` and reject on bit-0 false.
3. Select header `app+0x58 + writeIndex*0x30`.
4. Double capacity / reallocate when count reaches capacity.
5. **Shallow-copy exactly `0x6e0` bytes**, then increment its u64 count.
6. Unlock and return 1; rejected filter returns 0.

The key producer at `0x31fb84` does the equivalent with `0x40` byte records and
the key fields/capacity. Both key callbacks installed by `GameActivity_onCreate`
point to this same producer. Default filter addresses are raw `0x3202d0`
(key: rejects numeric codes 24,25,27,164,168,169) and `0x320320`
(motion: accepts source exactly `0x1002`).

`android_app_swap_input_buffers(app)` at `0x31f178` locks the mutex and examines
the **current writer**'s motion/key counts. If both are zero, it returns NULL and
leaves the index unchanged. Otherwise it returns that writer's embedded header,
flips the index modulo 2, and unlocks. The consumer borrows the returned header
until it clears its counts. It does not allocate or deep-copy events.

### Native destruction/clear

`GameActivityMotionEvent_destroy(event)` at `0x31e078` sends non-null pointers
`+0x6d0`, `+0x6c0`, then `+0x6c8` to the delete thunk (raw PLT `0x379920`). It
does **not free the inline event struct** or zero those pointer fields.

`android_app_clear_motion_events(buffer)` at `0x31f200` walks backwards using
stride `0x6e0`, invokes destroy, and decrements `buffer+8` until zero. Key clear
at `0x31f288` just writes u64 zero to **buffer+0x20**.

**Ownership conclusion (static value flow):** after accepted conversion and
shallow-copy, historical arrays are owned by the queued copy and released by
motion clear. Cleanup of allocations on the filter-rejected path was not found
in the examined wrapper/producer bodies; its overall ownership remains unknown.
The bridge avoids both hazards by using **historySize=0 and all three historical
pointers NULL**, with worker-lifetime arenas containing inline event records.

## 5. What this game's pump actually consumes

At raw `0xea3b4`, the pump calls swap through its PLT, then checks motion count
`buffer+8`. Raw `0xea44c..0xea478` establishes:

```text
event      = *(buffer+0) + eventIndex*0x6e0
action     = i32(event+8)
index      = (action >> 8) & 0xff
pointer    = event + 0x3c + index*0xd0
id         = i32(pointer+0)
x,y        = float(pointer+8), float(pointer+0xc)
pointerCnt = i32(event+0x38)
```

DOWN=0 and POINTER_DOWN=5 share the press path (`0xea690`); UP=1 and
POINTER_UP=6 share release (`0xea7cc`); MOVE=2 (`0xea4f8`) iterates all pointers
using count and stride `0xd0`. X/Y are converted to integer coordinates and may
also be transformed by existing orientation/scaling globals; the bridge passes
surface pixel coordinates and does not duplicate that game transform.

**CANCEL=3 is a game-specific trap for a generic Android adapter:** raw
`0xea828` cancels **only the selected pointer ID**, not every pointer in the
record. For example, the first tracked-ID match at `0xea850` branches to
`0xea404` (clear one slot/decrement count); the second at `0xea86c` branches to
`0xeb138` with slot index 1, then returns to the outer event loop. Therefore the
bridge emits **one CANCEL record, pointerCount=1, per cancelled contact**, rather
than one standard multi-pointer CANCEL that would leave other contacts held.
A DOM pointercancel with a pointerId cancels that contact; focus loss cancels all.
This adaptation follows observed consumer instructions; its success in a real
browser has not been measured here.

After motion processing/clear, the key loop at `0xeb160..0xeb1b4` uses key pointer
`buffer+0x18`, count `buffer+0x20`, stride `0x40`. It only tests:

```text
i32(key+0x30) == 4   // Android BACK
and i32(key+8) == 1 // UP
```

Only that case invokes raw **`0x1ac498`**. All other key codes/actions in this
pump are ignored. Thus Escape/BrowserBack → Android BACK=4 provides an evidenced
back/menu event on release. Canonically encoding arrows/WASD/Enter **does not
establish keyboard driving/gameplay controls**; that would require additional
consumer evidence or a deliberate virtual-touch/control layer.

### Interception coverage: PLT/GOT override is sufficient here

Capstone direct-branch scan covered executable sections:

- section 14: raw `0xe45c0`, size `0x293fdc`;
- section 15: raw `0x37859c`, size `0x10c`;
- section 16: raw `0x3786b0`, size `0x4dd0`.

The **only** direct `B`/`BL` matches to these three definitions or their PLTs were:

| Raw caller | Target | GOT raw to override |
|---:|---:|---:|
| `0xea3b4` | `BL 0x378850` swap | `0x38f9d0` |
| `0xeb158` | `BL 0x378860` clear motion | `0x38f9d8` |
| `0xeb1b4` | `BL 0x378870` clear key | `0x38f9e0` |

No direct `B`/`BL` to the raw definitions was found within that boundary. Prefer
an **explicit named override set** for the three functions when resolving
relocations; raw-entry traps are unnecessary for these observed callsites.
Indirect/generated calls are outside this bounded negative claim.

## 6. Why the existing host models are insufficient

The [worker's original input handlers](<../../web/wasm_engine_worker.js>) destructure
coordinates/key code but call the wrappers using the same dummy jobject. Its
JNI integer/float getter slots are not populated with the event getters above,
so there is no marshaling of x/y, pointerCount, key action, or keyCode.

The [native driver](<../../port/src/main.c#L57-L130>) and
[native JNI model](<../../port/src/jni_env.c#L460-L496>) are useful source corroboration,
not proof of correct key delivery:

- Motion state supplies one pointer, no history, source `0x1002`, per-method
  getter dispatch, and proper float-returning helpers.
- `pb_input_key()` selects down/up wrapper but `pb_jni_set_key()` does not set
  action/event/down timestamps. The KeyEvent getter branch also lacks
  `getAction`, falling back to zero. The wrappers themselves do not force UP.
  **Do not copy this bug**: direct key records must explicitly encode action 1.
- Motion `getAxisValue` there maps all non-Y axes to X; it is only adequate for
  the observed initial X/Y enabled-axis set, not a general 48-axis model.

No dedicated `native/` or `harness/` directory was found; the relevant existing
input model is in the linked `port/src` files, with a JNI copy under
[web/native_shims/jni_env.c](<../../web/native_shims/jni_env.c>).

## 7. Isolated browser bridge and integration contract

[input_bridge.js](<../../web/input_bridge.js>) is a classic script installing
`globalThis.PaybackInputBridge` (or `self.PaybackInputBridge` in a Worker).
It does not import ESM, alter guest registers, call Java wrappers, patch native
code, inspect global app addresses, or touch DOM/server/tool configuration.

Suggested integration, **owned by the parent task**:

```js
importScripts('input_bridge.js');
const inputState = PaybackInputBridge.createState();
const input = PaybackInputBridge.create({
  memory: {
    read: (address, size) => engine.mem_read(address, size),
    write: (address, bytes) => engine.mem_write(address, Array.from(bytes)),
    alloc: size => guestAlloc(size),
  },
  state: inputState,
  clock: () => performance.now(), // monotonic milliseconds; see epoch caveat below
  width: 1920, height: 1080,
});

// Register BEFORE resolving relocations, and prefer these three names even
// though dynsym defines them. Register again alone is not enough if the loader
// has already bound their GOT entries to the native definitions.
registerShim('android_app_swap_input_buffers', () => input.swapInputBuffers());
registerShim('android_app_clear_motion_events', e => {
  input.clearMotionEvents(Number(e.reg_read_i64(uc.ARM64_REG_X0)));
  return 0;
});
registerShim('android_app_clear_key_events', e => {
  input.clearKeyEvents(Number(e.reg_read_i64(uc.ARM64_REG_X0)));
  return 0;
});

// Incoming worker messages: queue only, do NOT re-enter Unicorn/JNI input natives.
input.enqueuePointer(payload);
input.enqueueKey(payload);
// blur / hidden / lost focus:
input.cancelAll();
// wake the game's looper/scheduler using the worker's existing wake mechanism.
```

The parent should forward these payloads:

```js
{ type: 'down'|'move'|'up'|'cancel', pointerId, x, y,
  pressure, pointerType: 'touch'|'mouse'|'pen', buttons,
  timeStamp: event.timeStamp, shiftKey, altKey, ctrlKey, metaKey }
{ code: event.code, key: event.key, isDown, repeat: event.repeat,
  timeStamp: event.timeStamp, shiftKey, altKey, ctrlKey, metaKey }
```

- Coordinates are **surface pixels**, not CSS pixels or normalized 0..1 values.
  Defaults match the legacy 1920×1080 app payload. Bounds are `[0,width-1]` and
  `[0,height-1]`; NaN/Infinity is rejected; pressure is clamped to 0..1.
- Absent pointerId means legacy ID 0 for down/move/up. Browser IDs are remapped
  stably to Android IDs 0..7. Reject a ninth contact; never truncate a snapshot
  while leaving an invalid action index. UP includes the released contact in
  that event, then removes it from later snapshots.
- `cancel` with a pointerId cancels just that contact. Omitted pointerId or
  `cancelAll()` cancels all held contacts by separate single-pointer CANCEL
  records. `cancelAll()` also emits UP for each held key.
- Timestamps accept `timeStampNs` (nonnegative signed-int64 BigInt or safe integer)
  or `timeStampMs` / `timeStamp` (finite nonnegative milliseconds). Default is
  injected `clock()`. They are stored as BigInt nanoseconds; backward arrivals
  clamp to the last accepted time. `timestamp` is **not** an accepted alias.
- The browser and worker monotonic epochs must be aligned by the integrating
  caller if their clock origins differ. Unit/layout correctness is established;
  a real Android boot-time epoch is not supplied implicitly.
- Gesture down time is the first contact's DOWN and persists through additional
  contacts. Keys maintain independent original down time and repeat count.
- Canonical DOM code mapping includes Escape/BrowserBack, letters, digits,
  arrows, Enter/Space, modifiers, navigation, function keys, and numpad. Unknown
  codes return false; optional numeric `androidKeyCode` bypasses the DOM lookup.
  Meta/modifier flags can be passed as Android i32 fields or derived from the
  four DOM boolean modifiers. No undocumented WASD-to-game-control mapping.
- `enqueuePointer`/`enqueueKey` return false without changing accepted contact
  or key state on invalid inputs/capacity refusal. Host pending queues are
  bounded (defaults 256 motion /128 key), reserve space for releases, and
  coalesce consecutive MOVE/autorepeat records without dropping transitions.
- Two **owned**, guest-allocated `0x30` headers with inline fixed-capacity arrays
  are allocated once (defaults 16 motion /4 key per buffer). No app-header
  writes or unbounded per-event guest allocation. Headers publish counts last;
  memory callbacks must be synchronous and enforce actual mapped-memory bounds.
- `swapInputBuffers()` returns 0 if empty or both buffers are still borrowed.
  It does not overwrite a buffer until **both counts are zero**. Clear methods
  accept only owned header pointers and never delete historical pointers.
- Leaving the original native clear routines bound is also memory-safe for
  these zero-history records; the bridge recognizes their zero count stores.
  Overriding all three is simpler and avoids invoking unnecessary native glue.
- Arrays/headers persist for Worker lifetime; recreate the bridge only with a
  fresh queue state. Exposed state is diagnostic/injection state, not a contract
  for externally editing queued records. `setSurfaceSize(w,h)` changes future
  bounds and clamps all active contacts without mutating already-queued samples.
- The cached engine JNI anchors (e.g. raw `0x3b2120`) are still needed by other
  game code. Bypassing Java **for input only** does not remove global JNI setup.

## 8. Verification, unanswered questions, and completion boundary

Run from the repository root (no package changes required):

```bash
node --check web/input_bridge.js
node --test web/tests/test_input_bridge.js
```

**Observed result: 17/17 Node VM regressions pass**, including exact header,
motion/pointer/key byte layouts; nanosecond/down-time values; eight-contact and
action-index handling; native-aware multi-contact CANCEL fanout; per-contact
cancel; resize bounds; key code/repeat/modifier/Unicode mapping; queue release
reservation/coalescing; double-buffer ownership; native count-store recognition;
and malformed input, memory failures, short reads, or corrupted headers.

These regressions run **the actual isolated classic script with injected guest
memory and queue state**, not the ARM binary and not a browser. They establish
marshaling and queue behavior, not real menu/game response.

Remaining unknowns / deliberately unimplemented:

1. Actual browser rendering/input response and gameplay: blocked by the broader
   runtime/render work in [WEB_PORT_HANDOFF.md](<../research/WEB_PORT_HANDOFF.md>); not tested
   here and not proven by a READY/Engine Running HUD.
2. Keyboard gameplay controls beyond BACK release: ignored by the examined pump.
3. Historical motion sampling: exact owning layout recovered, but bridge emits
   none and therefore allocates/frees no historical arrays.
4. Native cleanup of filter-rejected converted events, indirect/generated
   references, and any separate controller/text-input consumers outside the
   examined event pump.
5. Real clock epoch alignment, coordinate rotation/density under resized
   presentation, and device-specific scan-code/gamepad semantics.

The three scoped files contain no proprietary payloads. Existing uncommitted
work remains preserved; the parent should integrate and run its broader tests.
