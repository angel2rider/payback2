# Payback 2 forced-flow audit — original native ownership

> **Historical scoped audit (2026-11-07).** Preserve its static-analysis evidence, but do not treat its status or suggested next steps as current. See [the current architecture](../ARCHITECTURE.md) and [roadmap](../PORTING_ROADMAP.md).

Updated 2026-11-07. Read-only static audit for the parent web-port task. **No
browser, native execution, replay, shared-source edit, or playable claim.**

## Evidence boundary

Target: [patched engine](<../../web/engine/libpayback2.so>), 38,570,288-byte AArch64 ELF,
SHA-256 `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`.
Raw addresses are ELF virtual addresses; guest = `0x10000000 + raw`.

The REA skill/recovery/native guides were loaded. REA MCP/native configuration
is unavailable as recorded in [the active handoff](<WEB_PORT_HANDOFF.md#L366>);
no installation/configuration was attempted. Evidence is local `objdump`,
existing Python ELF parsing, and Capstone over file-backed executable sections,
not REA retained Evidence IDs. Source corroboration comes from the current
[worker](<../../web/wasm_engine_worker.js>) and [native handoff](<NATIVE_PORT_HANDOFF.md>).

## 1. The broad fast jump crosses function/stack boundaries

The original async loader is raw **`0x229688..0x229c84`**, normal RET at `0x229c4c`.
It reserves `0x80` bytes, saves X29/LR at SP+`0x50`, and saves X20/X19 at +`0x70`.
Raw **`0x2298cc` is `BL 0xf8ca4`**. It is not a branch to its own epilogue.

The worker instead sets X19=`BASE+0x2464eb8`, X20=`BASE+0x2464000`, then jumps to
raw `0x22a37c`. That location is inside a **different** helper beginning
**`0x22a1fc`** (NOT `0x22a0f4`), which has a `0x30`-byte frame with D8 at SP,
X29/LR at +8, X21 at +`0x18`, X20/X19 at +`0x20`.

Its native tail is:

```asm
22a37c  mov w0, #1
22a380  mov w1, wzr
22a384  bl  226404
22a388  strb wzr, [x19]        ; ready=0 on this old-resource path
22a38c  mov w0, #1
22a390  mov w1, #1
22a394  mov w19, #1
22a398  bl  226404
22a39c  bl  1272b8            ; glFlush tail wrapper
22a3a0  strb w19, [x20,#eb8]   ; ready=1 after setup/flush
22a3a4  ...                  ; restore DIFFERENT helper frame
22a3b4  ret
```

**Critical:** removing the forced STOP at `0x22a3a4` while retaining the fast jump
would restore D8/X29/LR/X19/X20 from the wrong loader frame and advance SP by only
`0x30`, rather than `0x80`. The pair must be removed together. The STOP currently
conceals this mismatch; it is not a legitimate loader completion milestone.

## 2. Exactly what the jump skips

### Character/apparel texture helper `0xf8ca4..0xf9204`

The skipped call loads 26 AMCT files through `0x121368` and publishes returned
texture IDs around raw `0x396528..0x39658c`:

- male/female diffuse, normal-base, normal-diff, spec-mask;
- eye diffuse, normal, spec-mask;
- apparel opaque diffuse/spec-normal/mask-metal groups 0 and 1;
- object opaque diffuse/spec-normal/mask-metal groups 0 and 1;
- burnt diffuse/normal/specular.

The initial male diffuse ID publication is `0xf8cf4 -> [0x396528]`; the final
burnt spec ID publication is `0xf91f0 -> [0x39658c]`. Conditional high-quality
branches mean not every texture is loaded in every mode; they are still real
resource writes, not evidence of cosmetic-only work.

### Remainder of native loader `0x2298d0..0x229c28`

Six opaque map texture calls at `0x2298f8/0x229930/0x229960/0x229990/0x2299c0/
0x2299f0` publish IDs at `0x3afe50..0x3afe64` (`Opaque_Diff_0..5.amct`).

The following geometry/physics/route files call **`0x18b040(path,outPointer)`**.
This helper preserves X1 in X19 (`0x18b054`), opens/reads the asset, decodes via
`0x127438`, then **`STR X0,[X19]` at `0x18b0a4`** publishes the resulting pointer.
The relocation addends recover these output cells:

| Loader call raw | Asset basename | Published pointer raw |
|---|---|---|
| `229a14` | [ObjNewVertData.dat](<../../web/assets/Data/Additional/ObjNewVertData.dat>) | `1a26360` |
| `229a28` | [ObjVertData.dat](<../../web/assets/Data/Additional/ObjVertData.dat>) | `1a26368` |
| `229a48` | [ObjSkinnedTriData.dat](<../../web/assets/Data/Additional/ObjSkinnedTriData.dat>) | `1a26350` |
| `229a68` | [ObjSkinnedVertData.dat](<../../web/assets/Data/Additional/ObjSkinnedVertData.dat>) | `1a26348` |
| `229a88` | [ObjMorphData.dat](<../../web/assets/Data/Additional/ObjMorphData.dat>) | `1a26340` |
| `229aa8` | [ObjLightingDiffData.dat](<../../web/assets/Data/Additional/ObjLightingDiffData.dat>) | `1a26358` |
| `229ad8` | [ObjTriData.dat](<../../web/assets/Data/Additional/ObjTriData.dat>) | `1a26370` |
| `229aec` | [ObjHullVertData.dat](<../../web/assets/Data/Additional/ObjHullVertData.dat>) | `1a26378` |
| `229b00` | [ObjHullTriData.dat](<../../web/assets/Data/Additional/ObjHullTriData.dat>) | `1a26380` |
| `229b14` | [ObjHullEdgeData.dat](<../../web/assets/Data/Additional/ObjHullEdgeData.dat>) | `1a26388` |
| `229b34` | [SkinBaseHullVertData.dat](<../../web/assets/Data/Additional/SkinBaseHullVertData.dat>) | `1a26390` |
| `229b48` | [SkinBaseHullTriData.dat](<../../web/assets/Data/Additional/SkinBaseHullTriData.dat>) | `1a26398` |
| `229b5c` | [SkinBaseHullEdgeData.dat](<../../web/assets/Data/Additional/SkinBaseHullEdgeData.dat>) | `1a263a0` |
| `229b70` | [MapRouteData.dat](<../../web/assets/Data/Additional/MapRouteData.dat>) | `24945c0` |

It also skips helper calls `228af0` (`229ab8`), `1cecb0` (`229b80`), `233304`
(`229b8c`), `271c00` (`229b9c`, with S0 seeded), and `2809e0` (`229ba0`). Full
semantics of those helpers were not recovered in this bounded audit.

Then it skips real scratch arenas and worker synchronization:

| Call/store raw | Original effect |
|---|---|
| `229ba8/229bb4` | malloc `0x400000`; pointer -> `2464ee0` |
| `229bbc/229bc0` | malloc `0x400000`; pointer -> `2464f08` |
| `229bc8/229bcc` | malloc `0x800000`; pointer -> `2464f10` |
| `229bd0..229bdc` | pthread_self / pthread_getschedparam |
| `229be4` | lock mutex `2464fac` |
| `229bec..229bf8` | pthread_attr_init / setdetachstate(1) |
| `229c04/229c1c` | pthread_create(entry=`22d4c4`, arg=NULL, output=`2464f00`) |
| `229c18` | native busy byte `2464eb5` := 0 |
| `229c24` | unlock mutex `2464f5c` |
| `229c28..229c4c` | canary check and balanced original loader return |

PLT labels from nearest `objdump` symbols are misleading. Decoded PLT/GOT and the
existing oracle table establish malloc `378750 ->38f950`, free `378760 ->38f958`,
mutex lock/unlock `3787c0/3787d0 ->38f988/38f990`, pthread_create `378930 ->38fa40`,
attr_init `378ba0 ->38fb78`, sched_yield `378fd0 ->38fd90`, pthread_join
`378f70 ->38fd60`, and self/getschedparam/setdetachstate `3796c0/3796d0/3796e0 ->
390108/390110/390118`. These oracle slots have no ordinary naming relocations.

## 3. Native busy and ready have different owners

**Busy byte raw `2464eb5`:** indicates native load/request work in progress.
Original writes found and manually verified:

- clear at async loader `229c18`;
- set to 1 at request producer `228a74` / `228aa4`, after publishing request
  coordinates/index around `3afe40` / `2464fd8` and cleaning the selected slot;
- clear at native persistent request worker `22d564`, then unlock its mutex.

The `22d4c4` worker is a persistent native job loop, not a one-shot texture loader.
It waits on request index `3afe40`, processes nonnegative slots via `217774`, then
clears busy at `22d564`. Index -1 continues waiting; other negative exit values
reach its balanced return `22d570..22d584`. Do not deactivate it merely because
it is repeatedly waiting at a valid PC. Initial busy-setting outside these
examined paths remains unestablished; zero BSS alone is not runtime evidence.

**Ready byte raw `2464eb8`:** describes the native GPU/resource setup lifecycle.
It is not synonymous with the CPU loader returning:

- helper `22a0f4` checks ready==1; waits for busy to clear; commits pending work;
  optionally destroys old resources; then clears ready at `22a1e8`;
- helper `22a1fc` checks ready==1; if so, waits for busy and follows existing-
  resource path `22a360..22a388` (clears ready there);
- if ready!=1, `22a264..22a35c` creates resources from the scratch pointers above
  by calling `11152c` multiple times. It publishes returned handles at raw
  `2464fec/2464ff0/2464ff4` (stores `22a2a0/22a2bc/22a2dc`) and
  `24653dc/24653e0/24653e4` (stores `22a310/22a32c/22a34c`), and initializes native
  sentinels/counters. These offsets derive from X19=`2464ee0`; formats remain native.
- native `11152c` really calls glGenTextures at `1115fc` and glBindTexture at
  `111608`; this is not merely a scene marker.
- after the two `226404(1,0)` / `226404(1,1)` passes (or initial-resource variant),
  native `glFlush` wrapper `1272b8` runs at `22a39c`, then ready is set to 1 at
  `22a3a0` and the helper returns normally.

Thus the current seed ready=1 and scheduler loader-return ready=1 can make the
first genuine `22a1fc` call incorrectly skip new-resource creation. Setting busy=0
in unrelated hooks can admit incomplete CPU data, not just accelerate polling.

## 4. The wait patch is a gate, not initialization

Original helper **`22a02c`** takes W0 -> W19. For W0==0 it uses the loop beginning
`22a098`; it locks `2464f84`, reads busy under lock at `22a0b8`, unlocks at
`22a0c0`, and **`TBNZ W22,#0,22a0a0` at `22a0c4`** repeats while busy is set.
Original word `0x3707fef6` (little-endian bytes `f6 fe 07 37`).

The native fallthrough `22a0c8` must remain `CBZ W19,22a0e4`:
W19==0 returns with its own balanced `0x30` frame; W19!=0 unwinds and tail-calls
`226404(1,0)` at `22a0e0`. The W0!=0 branch also waits under the busy gate before
that tail call. Neither helper owns publication of ready=1.

Direct static callers of `22a02c` are raw `127114`, `18fac0`, `192ba4`, `1c3254`,
`1c6798`. At `18fabc`, W0 is explicitly zero before `18fac0` calls the wait; its
normal return at `18fac4` then calls `13f5e0`. NOP-ing the retry permits this
consumer to continue before native work is complete.

Other direct entry callers: `22a0f4` from `18cce8`/`1a5f20`; `22a1fc` from
`1a5478` (followed by `22747c`). All file-backed `SHF_EXECINSTR` B/BL targets were
scanned; no original direct loader path into `22a37c` was found. Indirect and
exception-generated transfers are outside that bounded claim.

## 5. `226404` actually consumes/publishes pending resources

The current hook writes busy=0 / ready=1 at entry of a real function. Native
`226404` checks control W0 / flag `2464eb0`, joins old thread `2464ee8`, takes the
pending object from `2464ef0`, publishes it to **active `2464ed8` at `226490`**,
and clears the pending slot at `226494`. It creates native GPU/buffer handles
via `1180ac` where needed. W1 governs additional resource work: if enabled and
criteria match, it allocates `0x3f0`, publishes pending `2464ef0` at `2265b8`, sets
flag `2464eb0` at `2265d8`, and starts worker `22662c` at `2265f4`.

Clearing unrelated load busy at every `226404` invocation changes admission into
this protocol. The `22a384` hook likewise overwrites native-owned flags before a
real commit call. Keep read-only milestones if useful, but remove their flag
writes; do not call entry into these helpers a proof of active 3D gameplay.

## 6. Safe staged removal plan for the parent

1. **Prepare evidence before behavior changes:** first-error pause, actual draw/
   presentation counters, balanced thread-return detection; log native busy/ready
   and the geometry/scratch publications above. The old `loader` variable in the
   scheduler is computed but unused, so it does not gate main execution.
2. **Remove harmless-to-control mutations first:** make `226404` and `22a384`
   hooks read-only. This preserves PC/frame/actual native calls. Do not remove
   `22a3a4` STOP alone while the `2298cc` cross-function jump still exists.
3. **Restore the interdependent native chain atomically:** remove fast jump,
   forced STOP, ready=1 startup seed, and scheduler ready=1 completion writes;
   restore original `22a0c4` instruction. Leave `22a0c8` intact. Prefer native
   `229c18` / `22d564` busy writes and `22a3a0` ready publication; CPU loader RET
   must not manufacture GPU readiness. The zero startup seeds are not needed to
   emulate initialized zero BSS, but runtime ownership should be measured rather
   than guessed. Let original `229688` / `22a1fc` return with their own frames.
4. **Ensure cooperative progress:** keep corrected native-ret0 sched_yield
   behavior and instruction-count round robin. A restored wait may use its whole
   quantum but backgrounds must still progress. Preserve waiting request worker
   `22d4c4`; do not turn a wait PC or transient loader error into fake completion.
5. **If isolation requires a temporary narrow bypass:** replacing ONLY the
   original BL at `2298cc` with NOP preserves the loader's own continuation and
   later geometry/scratch/thread setup. It still omits 26 real character/apparel/
   burnt texture IDs and must be labeled incomplete/untextured, not correct.
   It is much narrower than jumping to another function. Prefer supporting the
   decoder rather than retaining even this omission; use no fake ready signals.
6. **Verify restored milestones:** non-null geometry outputs and scratch arenas;
   native spawn `22d4c4`; natural busy-clear/wait return; actual native texture
   creation/commit/flush and ready store; then real presented scene + input.
   Native shaders alone, zero-error boot, a STOP-address hit, or UI 'Engine Running'
   do not establish a playable port.

### Risks and unknowns

Restoration reaches many currently skipped AMCT/LZMA/object helpers and may reveal
more Unicorn long-block faults or imported API gaps. A legitimate native worker
can be long-lived; current scheduler's five-error deactivation is not equivalent
to successful native completion. Mutex shims are currently no-op cooperative
models; their ordering must stay deterministic. Full semantics of `228af0`,
`1cecb0`, `233304`, `271c00`, `2809e0`, all native resource formats, indirect entry
paths, and exact initial busy lifecycle outside the audited writers remain
unresolved. This note establishes control/data effects, not that every restored
path succeeds in a browser. No shared edits or proprietary payloads authored.
