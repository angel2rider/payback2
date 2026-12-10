# 08 — Persistence behaviour and clean-room feasibility / effort estimate

Status of this document: static, clean-room behavioural specification. It
describes observable save/settings behaviour and the feasibility of
(a) recovering original source by decompilation and (b) writing a clean-room
clone. It contains offsets, counts and hashes only — no save bytes and no
copied code. Evidence is cited to the verification records named inline;
nothing here was measured by launching a window, browser, emulator or device
for this document.

Artifact identity (re-verified for this document):
`wasm_translator/scene.wasm` sha256
`6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
(22,185,933 B); engine `web/engine/libpayback2.so` sha256
`400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`
(38,570,288 B).

---

## (a) Save and settings formats — behavioural spec

### A.1 The two proven files: `Payback.ini` and `Backup.sav` twins

- Both files are always exactly **26,744 bytes** and are **byte-identical
  twins in every snapshot measured** (port clean boot, Android before/after,
  cross-load re-save, reverse cross-load re-save, native boots):
  `docs/verification/P6_ANDROID_SAVE_COMPARISON.md` (artifact table),
  `docs/verification/P6_ANDROID_REVERSE_CROSSLOAD.md`,
  `docs/verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md`.
- Layout used by all comparisons: an 8-byte header followed by payload, so
  `payload_off = file_off - 8`. Header word 1 (file[0:4], little-endian) is
  the **version word, value 47 in every file from every source** (Android,
  port, native). Header word 2 (file[4:8]) behaves as a checksum word
  (see A.5).
- Guest role (feature-inventory classification): settings/customisation +
  progress, with `Backup.sav` as the full mirror of `Payback.ini`
  (`docs/reference/FEATURE_INVENTORY.md` §5).
- Why two identical files exist is **not** established behaviourally; the
  safe behavioural statement is "whatever is written to one is written to
  the other in the same serialization". A clone may keep the twin-file
  contract for compatibility or collapse it internally, but a
  compatibility save must reproduce both files.

### A.2 Write path (proven, both tracks)

The serializer chain, measured with watch counters and byte diffs in Chrome,
Node and native headless runs
(`docs/verification/SAVE_WRITE_ROUNDTRIP.md`,
`docs/verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md`):

1. `onSaveInstanceStateNative` (guest 0x31d0d8) sends `APP_CMD_SAVE_STATE`
   (0xc).
2. Dispatch: 0x1575b8 → 0x210b58 → **0x1da718 (the 26,744-byte serializer)**
   → 0xef7ec (file writer).
3. Host triggers proven to fire it: browser `visibilitychange` to hidden
   (tab switch), explicit `runtime.saveState()`, and native clean exit when
   `PB_SAVE_STATE=1`. A second immediate `saveState()` on the same runtime
   with no frames stepped produces a **byte-identical** file — there is no
   per-save counter; volatile bytes are fixed at boot, not per save
   (`P6_ANDROID_SAVE_COMPARISON.md`).
4. Earlier hypothesis falsified: candidate addresses 0x1518a0 / 0x16282c
   never execute (`watch = 0`); they are not the save writer
   (`SAVE_WRITE_ROUNDTRIP.md`; correction recorded in
   `FEATURE_INVENTORY.md` §5, referencing `tools/cover/bucket_report.md` D9h).

### A.3 Read / restore path and parser behaviour (behavioural, not a format dump)

- Boot-time deserializer is guest **0x1eb340**, at 34,847 instructions the
  single largest function in the engine (5.2% of all translated code)
  (`docs/verification/AUDIO_INPUT_COMPLETION.md`). A clone does not need to
  reproduce its internal structure — only its observable contract:
  - It is gated on a buffer of at least 9 bytes being returned for the save
    file (caller 0x20d698; probe 0xefd14 referencing `"%s/%s"` and
    `Backup.sav`).
  - On success there is no `SETTINGS_ReadSaveBuffer` error; that log string
    is the observable failure marker used by every gate below (its absence
    plus a reached menu loop is the acceptance signal).
  - Related merge entry **SETTINGS_MergeSaveBuffer (0x1db0ec, 16,494 insns)**
    logs `"SETTINGS_MergeSaveBuffer:v%d: Invalid data size"` on malformed
    input and is reached via indirect/JNI dispatch (caller 0xefa38 has no
    static callers); it is the cloud-merge-shaped path, not the normal boot
    read (`AUDIO_INPUT_COMPLETION.md`; scoped out as a service path in
    `FEATURE_INVENTORY.md` §7.2).
- **Tagged-record encoding: not decoded in the cited evidence.** No record
  in `P6_*`, `SAVE_WRITE_ROUNDTRIP.md`, `N2_4_*` or `FEATURE_INVENTORY.md`
  establishes a tag/length record grammar, field order, or per-record
  semantics for the payload. What is established behaviourally is only:
  (i) the payload is treated as opaque/obfuscated by probes — a single-byte
  flip on the native track did **not** persist as a settings change (output
  reverted apart from volatile bytes), so ciphertext flips are not a valid
  mutation method (`N2_4_NATIVE_SAVE_ROUNDTRIP.md` Limitations);
  (ii) truncated/corrupt seeds (37 B ini / 19 B sav) recover to a rewritten
  valid 26,744 B save with no crash (`N2_4_*` boot 3);
  (iii) the parser is length/version-tolerant enough that a port-generated
  file with a differently-computed header word is accepted (A.5).
  A clean-room clone that must read *original* saves therefore still needs
  a dedicated format-recovery pass (differential toggling of one setting at
  a time on the reference build); a clone that only needs its *own* save
  format does not, and should define a documented format instead of
  mimicking the unknown one.

### A.4 Settings singleton: known fields, and one falsified hypothesis

Settings live in a runtime singleton at guest 0x245b0b0 (reached via
`[0x38dad0]`), per `docs/verification/P5_MUSIC_BRIDGE.md`.

| Field | Location / encoding evidence | Status |
|---|---|---|
| Music playlist index | singleton **+0x1c0**; updater 0xee3f8 maps list index `n`: 0→stop(-3), 1→all device songs(-1), ≥2→Java playlist index `n-2`; writing 2 selects the bundled-music playlist (`P5_MUSIC_BRIDGE.md`) | **Known** (offset + semantics) |
| Speed units (MPH/KM/H) | OPTIONS row kind 38, phrases MPH=3217 / KM/H=3218 (`FEATURE_INVENTORY.md` §2); persisted through tab-hide and reload (OCR-verified KM/H survives) (`SAVE_WRITE_ROUNDTRIP.md`) | **Persisted, offset unknown** — see falsified test below |
| Gender (Customise > Body) | Persisted through the same round-trip (OCR-verified) (`SAVE_WRITE_ROUNDTRIP.md`) | **Persisted, offset unknown** |
| All other OPTIONS/Controls/Graphics/Camera/Customise fields | enumerated in `FEATURE_INVENTORY.md` §2 tables | **Enumerated UI, offsets unknown** |

Falsified hypothesis (important, do not re-try blindly): under the direct
"payload starts at the settings singleton" mapping, singleton+0x150
(payload 0x150 / file 0x158) is 0x57 in Android-before, Android-after, port
default, port re-boot and cross-load files alike, and the surrounding bytes
are identical before vs after a KM/H toggle — so **KM/H is not at
settings+0x150 under that mapping** (`P6_ANDROID_SAVE_COMPARISON.md`,
settings+0x150 test). Either the settings block does not start at payload 0,
or the field is encoded non-obviously (the payload is obfuscated, A.3).
The Android-after snapshot also mixed a Brawl match start with the toggle,
so its 6 non-noise single-byte deltas (payload 0x29c, 0x31c, 0x1c38, 0x1c3c,
0x1e5c, 0x643c) are KM/H candidates **or** match-running state — inseparable
from that snapshot alone.

Volatile (per-boot, not per-save) payload regions, established by
same-runtime vs fresh-boot diffs: dense early-payload runs, patterned
2-byte fields across payload 0xe6–0x18b, and noise offsets payload
0xa6–0xa7, 0xe1–0xe3, 0x219–0x21b, 0x270–0x277 (first-boot zeros at several
of these become populated on a later boot). A byte-identical clean-default
parity claim is therefore not even well-defined until boot conditions are
matched (`P6_ANDROID_SAVE_COMPARISON.md` apples-to-apples table: port clean
boot vs Android-before differed by 260 bytes / 97 runs, but the profiles
were not matched — Android profile pre-existing with stars/progress, port
empty-persist, no OPTIONS visit).

### A.5 Header checksum word (file[4:8]) — algorithm unknown

- The word changes on every re-serialization, and port-generated files
  carrying a port-computed word are accepted on port reload and by original
  Android (A.6), so it behaves like a checksum — but **no tested candidate
  matched on any file** (LE or BE): byte-sum mod 2^32, XOR-of-bytes,
  u32-LE sum, u16-LE sum, CRC-32, CRC-32C, Adler-32, FNV-1/1a, djb2, sdbm,
  including header-zeroed variants for CRC-32/CRC-32C/FNV-1a
  (`P6_ANDROID_SAVE_COMPARISON.md`, candidate table). Possibly seeded,
  partial-coverage (e.g. settings-block only), or a custom mix.
- Behavioural ambiguity that remains open: acceptance of a port save by
  Android cannot distinguish "Android validates the word and it passes"
  from "Android ignores/repairs the word" (`P6_ANDROID_REVERSE_CROSSLOAD.md`
  Limitations). For a clone: if original-save interchange is a goal, the
  algorithm must be recovered by targeted experiments (vary one byte,
  observe the word); if not, a clone should write its own documented
  checksum and accept that original Android may or may not accept its files.

### A.6 Cross-load results — both directions PASS (SCOPED), menu/OPTIONS only

Forward (Android → port), `P6_ANDROID_SAVE_COMPARISON.md`:
port boots seeded with the Android-before bytes, restores both files
(26,744 B each), opens `Backup.sav` read-only, no `SETTINGS_ReadSaveBuffer`
error, no guest fault, reaches the menu loop (5 presents), re-saves.
Re-save vs input: **17 differing bytes / 8 runs** — header word plus the
known volatile offsets; KM/H/match candidate bytes and the whole patterned
region preserved byte-for-byte.

Reverse (port → original Android on MuMu emulator),
`P6_ANDROID_REVERSE_CROSSLOAD.md`: port clean-boot save installed as both
files boots normal Android to the main menu, no save-error dialog, OPTIONS
shows **Speed units = KM/H**, logcat has 0 hits for
`SETTINGS_ReadSaveBuffer` / `checksum` / `FATAL` / `SIGSEGV` / `SIGABRT`.
Android re-serializes during boot preserving the port bytes except
**29 differing bytes / 12 runs** (header word + volatile set) — i.e. it did
not wholesale replace the port save with a fresh default (a fresh default
differs from the pre-test device save by 267 bytes / 104 runs).

Scoped limits (both directions): single tested boots, menu/OPTIONS view
only — no Speed-units toggle round-trip on the loaded save, no match start,
no gameplay/pause/match-end persistence; MuMu is an emulated SM-S9180, not
physical hardware; which payload field encodes KM/H was not decoded, so
"KM/H displayed" does not by itself prove the field was read from the
loaded bytes vs defaulted. Status is `PASS (SCOPED)` in both records and in
`PLAN.md` W1.1 / `docs/PORTING_ROADMAP.md` P6 row — not full
interchangeability.

### A.7 Resume / Retry / Slot files — names only, behaviour UNVERIFIED

Engine string literals (from `strings` on the .so, `FEATURE_INVENTORY.md` §5):
`Resume_.sav`, `_Resume_.sav`, `Retry.sav`, `Slot%d.ini` (plus
`receivedURL.dat`, a persisted invite/deep-link string, DEGRADED because
invite content never arrives).

- No dedicated verification exists for any of them. The audit probe after a
  proven save flow found localStorage keys exactly
  `pbvfs:Backup.sav`, `pbvfs:Payback.ini`, `pbvfs:__paths` — **no
  Resume/Retry/Slot keys** (`docs/verification/AUDIT_AUDIO_INPUT_ASSETS_SAVES.md` S1).
- Plausible roles from names only: mid-mission resume snapshot
  (Resume_/_Resume_), retry snapshot, numbered profile slots (Slot%d).
  These are **name inferences, not behaviour**.
- The generic host mechanism (any guest `/files/*` path persists via the
  pbvfs store / native `<PB_DATA_DIR>/files/`) would carry these files if
  the guest writes them — but no test has driven mid-mission death/retry,
  pause-resume, or slot write. Tracked as S1 (Medium-High, NOT STARTED) in
  `PLAN.md`: "each path writes and reloads changed state" is the acceptance
  criterion, currently unmet.
- Clone implication: budget a discovery pass (drive death → retry, pause →
  resume, slot create/load on a reference build, observe which names appear
  and when) before specifying these formats; do not design slot/resume
  semantics from the names alone.

### A.8 Track status summary

| Track | Write | Reload / restore | Changed-settings proof | Open |
|---|---|---|---|---|
| Browser (W1.1/W1.2) | `PASS (SCOPED)` tab-hide + `saveState()`; W1.2 `COMPLETE` | via 0x1eb340; corrupt recovery in Node gate (4/4) | Speed units KM/H + Gender survive Chrome reload (OCR) | Immediate `pagehide` unload race (S2) |
| Native macOS (N2.4) | `PASS (SCOPED)` headless 3-boot gate via 0x31d0d8 (`PB_SAVE_STATE=1`, fixed 1 s flush wait) | Reads existing save back, re-saves, truncated-seed recovery | **None** — headless gate makes no UI input; no native pending-edit proof | Window-close autosave (no signal handler), native UI-edited mutation |
| Android ↔ port (P6) | Both directions `PASS (SCOPED)` (A.6) | — | — | Checksum algorithm, KM/H field, gameplay-scope boots, real hardware |

Regression gates that must stay green: `node wasm_translator/test_scene_save_roundtrip.mjs`,
`PB_HEADLESS=1 port/tests/verify_native_save.sh`, and the P6 cross-load
procedures in the two P6 records.

---

## (b) Decompilation feasibility — honest assessment

### B.1 What the binary actually is

- `libpayback2.so`: 38,570,288 B ARM64 ELF; `scene.wasm` (translated):
  22,185,933 B. Translated-code inventory: **675,875 instructions**
  (`docs/PORTING_ROADMAP.md` baseline; `tools/cover/bucket_report.md`).
- **No symbol table**: `nm web/engine/libpayback2.so` → "no symbols".
  All game-logic functions are address-only (the port's own naming is
  `f_<addr>`, e.g. `f_31d0d8`).
- Dynamic symbols do exist (2,772 defined), but they are almost entirely
  third-party/library surfaces, verified by demangling this document's run:
  ~2,443 C++-mangled names dominated by **ExitGames Photon (~1,762)** and
  **libstdc++/libc++ + ABI runtime (~483)**, plus GameActivity/GameTextInput
  glue (~44), `JNI_OnLoad` + 12 `Java_...GAME_*` cloud/screenshot JNI
  entry points, EGBN crypto (~81), WebP VP8* decoders, and ~53 Opus symbols.
  (The brief's shorthand "libc++ symbols only" is close but imprecise:
  the accurate statement is "library/third-party dynsym only; no named
  game code".) Statically linked third-party code is thus identifiable —
  and equally thus confirmed *not* to be the game's own recovered logic.

### B.2 What disassembly / decompilation can yield

Proven by the existing port's own evidence base:

- Function boundaries, call graphs and xrefs (enough to build the
  AArch64→WASM translator and the coverage buckets in `bucket_report.md`).
- Data-table recovery: menu/OPTIONS tables, phrase-id banks and the
  feature inventory (`FEATURE_INVENTORY.md` was built largely this way).
- ABI contracts at call sites (e.g. the va_list GP-register layout behind
  `ANDROID_startMusic`, `P5_MUSIC_BRIDGE.md`) and save-path identification
  by watch counters (0x31d0d8 → 0x1da718).
- Known-constant and string recovery (save file names, error strings such
  as `SETTINGS_ReadSaveBuffer`, `SETTINGS_MergeSaveBuffer:v%d...`).

### B.3 What it cannot yield — and sample complexity

- **No original names, types, comments, or project structure.** Types were
  erased by compilation and optimisation (inlining, tail calls, vectorised
  idioms, identical-code folding); a decompiler emits `f_1da718`-grade
  pseudocode with invented locals (`a1`, `v3`, …). Recovering *a* name for
  a function is archaeology, not decompilation — the port spent whole
  verification records per subsystem to name a handful of entry points.
- **Scale check**: the two save functions alone are 34,847 insns
  (deserializer 0x1eb340) and 16,494 insns (merge 0x1db0ec); the script/
  trigger system at 0x238bc4 is 4,724 insns and message-dispatched giants
  dominate the never-executed remainder (`AUDIO_INPUT_COMPLETION.md`
  Stage C/D notes; `bucket_report.md`: 137 uncovered ≥500-insn functions
  each needed an evidenced bucket). Decompiled output for a 16k-insn
  optimised function is thousands of lines of goto-heavy pseudocode whose
  *behavioural equivalence to the original* still has to be proven —
  decompilation moves the verification burden, it does not remove it.
- **No build system, source layout, or asset pipeline.** Headers, macros,
  templates, shader sources, and the tools that authored the 841 manifest
  assets (`FEATURE_INVENTORY.md` §4) leave no trace recoverable as source.
- **Statically linked libraries are mingled** (Photon, Opus, WebP, crypto):
  separating "game code" from library code is heuristic; any "recovered
  source" would either copy third-party code (licence problem) or stub it.

### B.4 Why "recovered original source" is impossible (not merely hard)

1. The shipped artefact is the *output* of a compiler/linker, not an
   encoding of the source: information destroyed by compilation (comments,
   names, types, structure, dead code, macro/template provenance) is not
   present in the binary in any form — decompilers reconstruct *a*
   program with equivalent-ish behaviour, never *the* program.
2. Optimisation is many-to-one: infinitely many sources compile to the
   same stripped code; choosing among them is invention, not recovery.
3. Even a perfect behavioural decompilation of all 675,875 instructions
   would be a *new* codebase requiring the same differential testing
   against the original as any rewrite — at which point the honest framing
   is "clean-room reimplementation guided by decompiled pseudocode", with
   the added licence risk of copying decompiled third-party/library code.
4. The existing project already demonstrates the ceiling empirically:
   years of records name entry points by address and classify functions
   into buckets; none claims recovered source.

Conclusion: decompilation is a **behavioural-specification aid** (and is
exactly how docs 01–07 were produced), not a source-recovery method. Any
plan budgeted as "decompile → compile" is under-scoped by an order of
magnitude.

---

## (c) Clean-room rewrite: recommendation, modules, plan, estimate

### C.1 Decision needed first: asset policy (blocking, not cosmetic)

The original assets — 841 manifest entries incl. 12 map packs × 7 files,
514 `.ama` speech clips, 76 shaders, vehicles/weapons/textures and bundled
music (`FEATURE_INVENTORY.md` §4) — are copyrighted works of the original
rightsholder. A *distributable* clone needs replacement assets or a licence;
shipping the extracted assets is only defensible for private,
non-distributed experimentation, which is the current port's posture
(proprietary inputs are documented inputs, not redistributable source:
`SAVE_WRITE_ROUNDTRIP.md` clean-checkout scope).

| Option | Consequence for estimate |
|---|---|
| **Licensed original assets** | Clone reuses formats; work is engine + loaders. Fastest path to visual parity; still needs licence + asset-format readers (the formats are undocumented — reverse-engineering them is a workstream of its own). |
| **Replacement assets (clean-room art)** | Add an art-production workstream comparable in size to the code (12 maps × 7-file packs, 28 vehicles, 10 weapons, 514 speech lines or replacement VO…). This dominates schedule and needs its own budget/creative direction. Gameplay tuning (vehicle/physics feel) must also be re-derived behaviourally. |
| **Private-only clone with original assets** | Legally fine for personal use; cannot be published — must be stated plainly to whoever funds the work, before estimating. |

**Recommendation:** decide this before Phase 1 staffing. The estimates in
C.4 assume *licensed original assets* for code, plus a separately-quoted
replacement-art track if distribution is required. Do not let
"we'll swap the art later" hide the cost: asset *loaders* written against
original formats are wasted work under the replacement option (new formats
would be chosen instead), so the decision changes what to build, not just
what it ships with.

### C.2 Recommended stack (one codebase, browser + native)

- **Language/core:** TypeScript shared simulation + UI + save layers,
  compiled once, run in-browser directly and in a native shell on macOS.
  Rationale: the deliverable's hard requirement is two targets from one
  behavioural spec; TS gives the fastest iteration on menu/gameplay logic
  (the bulk of a clone), first-class WebGL2/WebAudio, and parity testing in
  plain Node gates (the port's own gates already run this way).
  *Alternative considered:* C++17/CMake + Emscripten (browser) + Metal/ANGLE
  (native) — better peak performance and closer to a traditional game
  engine, but roughly ×1.5–2 the iteration cost for UI/mode logic and it
  forfeits the existing JS-side test culture. Choose C++ only if a
  performance budget on low-end hardware is proven to exclude TS/WebGL2
  (roadmap R4.2 budgets are currently unmet even by the binary port —
  see `PLAN.md` F1/F2 — so a rewrite must not assume headroom).
- **Rendering:** WebGL2 (broadest current browser reach; WebGPU as a later
  backend behind the same renderer interface). Loaders against the chosen
  asset policy (C.1).
- **Audio:** Web Audio graph (PCM mixing modelled on the observed OpenSL
  queue contract, docs 04) in browser; native shell exposes the same
  interface over CoreAudio via the shell bridge.
- **Native macOS shell:** thin WKWebView/Tauri-style host around the same
  web build (window, file-backed save dir mirroring `<PB_DATA_DIR>/files/`,
  keyboard/mouse/gamepad forwarding). A later native renderer is an
  optimisation, not a requirement for behavioural parity.
- **Save format:** new, documented, versioned (see A.3/A.5): 26,744 B
  twin-file shape and the header-version word 47 are worth mimicking *only
  if* original-save interchange is an explicit goal — in which case budget
  the checksum/KM/H-field recovery experiments in A.5/A.4 as a named task.
  Otherwise define fields from the singleton inventory (A.4) and the
  FEATURE_INVENTORY §2 tables, with per-field round-trip gates modelled on
  `test_scene_save_roundtrip.mjs`.
- **Testing:** headless Node gates per subsystem modelled on the existing
  ones (save round-trip 4/4, music bridge 8/8, native 3-boot save gate),
  plus reference-capture acceptance once approved references exist
  (`PLAN.md` W1.7 is BLOCKED on exactly this evidence).

### C.3 Module breakdown mapped to docs 01–07

Module names below follow the subsystem order of this source-recovery
series (docs 01–07); re-point the doc numbers if the series renumbers.

| Clone module | Spec source (docs 01–07 series) | Core contents | Existing port evidence that transfers |
|---|---|---|---|
| Platform/boot/lifecycle shell | doc 01 — boot, JNI/lifecycle ABI | Window/surface lifecycle, pause/resume, focus, storage roots, error-sink behaviour | ABI contracts in `docs/ARCHITECTURE.md`; lifecycle records (M3.5); native `port/src/main.c` data-dir mapping |
| Renderer + asset loaders | doc 02 — graphics/assets | WebGL2 scene graph, texture/mesh/map-pack loaders (per C.1 decision), shader-variant handling | Asset manifest counts (§4: 841 entries, 12×7 map packs); GL-error guard records; G1 DPR findings |
| Input | doc 03 — input/controls | Keyboard/mouse/touch/gamepad adapters → one guest-shaped input event model; OPTIONS invert/sensitivity semantics | Input ABI notes; synthetic pad/touch gates (physical-device proof still owed — I2) |
| Audio | doc 04 — audio | PCM mixer (SFX/speech voices), bundled-music bridge behaviour, playlist model (index semantics from A.4) | Music bridge record (P5/W1.3): playlist mapping, track -2/-3 semantics; OpenSL queue contract |
| World/gameplay simulation | doc 05 — modes/maps/vehicles/weapons/physics/NPC | Fixed-step sim: 9 modes, 12 maps, 28 vehicles, 10 weapons, AI/cops, collision (entity-table discovery is an open item, P3) | Feature inventory §3 (modes/vehicles/weapons enumerated); physics audit (P1/P2 unconfirmed hypotheses — treat as unknowns, not spec) |
| Menus/modes/campaign UI | doc 06 — menus/settings/customise | All §2 screens, phrase-table-driven text, campaign progression, custom-match setup | `FEATURE_INVENTORY.md` §2 tables (phrase ids + addresses per screen) |
| Persistence + services boundary | doc 07 + this doc (08) — saves/settings, unavailable services | Save serializer/parser (A.2–A.3), twin-file store, slot/resume/retry *after* A.7 discovery; explicitly-degraded multiplayer/cloud/ads stubs (never faked as working, R4.3 posture) | This document §(a); both P6 cross-load records; FEATURE_INVENTORY §7 scope classifications |

Cross-cutting: deterministic/headless test harness (no window needed for
sim/save gates), reference-capture tooling, and the evidence standard of
`AGENTS.md` (claim/scope/evidence/limitations/regression gate per feature).

### C.4 Phased vertical-slice plan and effort (person-weeks)

Assumes C.1 = licensed original assets, one experienced game-programmer
(2 assumed for ranges), TS/WebGL2 stack (C.2). Replacement art, original-save
interchange (A.5), multiplayer (M1, HIGH gap in `PLAN.md`), and mobile-browser
hardware proof (M3.x NOT STARTED) are **excluded** and quoted separately if
wanted. Ranges are honest-wide because gameplay *feel* (vehicle handling, AI,
weapon balance) is nowhere documented in the binary recovery to date — it
must be tuned against a reference build, which is the schedule risk.

| Phase | Slice / exit criterion | Effort (person-weeks) |
|---|---|---|
| 0 | Foundations: repo, TS build, headless harness, asset loaders for ONE map pack + vehicle + weapon, reference-capture pipe | 3–5 |
| 1 | **Vertical slice:** menu → PLAY → one map → driving + on-foot shooting vs bots → pause → save & reload (settings + progress) on browser; same build in native shell. This is the demoable "clone works" gate. | 10–16 |
| 2 | Content breadth: remaining 11 maps, 27 vehicles, 9 weapons, all 9 modes (local/Custom), campaign/story progression, customise/options completion | 16–28 |
| 3 | Audio completeness: in-match per-voice SFX/speech (the port's A1 HIGH gap — a rewrite must beat it, not inherit it), music balance (A2), triggered speech (A3) | 4–8 |
| 4 | Persistence completion: slot/resume/retry after A.7 discovery, corrupt-save recovery, immediate-unload save (S2), (optional) original-save interchange incl. checksum recovery (A.5) | 3–6 (+3–5 if interchange in scope) |
| 5 | Hardening/parity: reference-capture visual acceptance (W1.7-shaped gate), performance budgets on low-end targets (R4.2), physical gamepad/touch (I2), mobile-browser hardware pass (M3.1–M3.4) | 8–14 |
| **Total (licensed assets)** | | **≈44–77 person-weeks** (≈11–18 months for one FTE; ≈6–10 months for a tight 2-person team, before art) |
| Replacement-art track (if distributing without a licence) | 12 maps, vehicles/weapons/characters, VO or text-substitute for 514 clips, music | **+30–60 person-weeks**, dominates total; schedule set by art staffing, not code |

For calibration: the *binary-translation port* (not a rewrite) is itself
still `PASS (SCOPED)` rather than `COMPLETE` on most roadmap rows after the
recorded effort (`docs/PORTING_ROADMAP.md` target matrix: mobile cells
NOT STARTED, save/gamepad/audio cells scoped, multiplayer NOT STARTED),
with open High items F1 (match-entry stall) and A1/M1. A rewrite does not
make those problems disappear — it re-encounters the same unspecified
behaviour (physics feel, AI, audio when, entity tables — PLAN P3) without
the original binary to arbitrate. That is the main reason the ranges above
are wide: Phase 1's exit ("feels like the reference on one map") is the
riskiest 10–16 weeks in the table.

### C.5 What already-built port artefacts transfer (and what does not)

Transfers directly as *specification/evidence* (not as code):

- This docs 01–08 series + `docs/reference/FEATURE_INVENTORY.md` +
  `docs/verification/*` behavioural records (every "smallest change"
  experiment, watch-counter addresses, diff offset catalogues).
- ABI/behaviour contracts: save path chain (A.2), settings-singleton field
  semantics where known (A.4), playlist mapping, JNI surface classification
  (`FEATURE_INVENTORY.md` §7), coverage buckets naming what each
  never-executed function *is* (`tools/cover/bucket_report.md`).
- Test *designs* and gates: save round-trip, music bridge, native save
  3-boot, P6 cross-load procedures — re-implementable against the clone.
- Asset *inventory* (counts, names, formats-by-extension) from the manifest.

Does **not** transfer:

- `wasm_translator/` translator and `scene.wasm`, `port/src/` shims: these
  run the original binary; a clone has no guest ABI to satisfy. (Their
  *contracts* transfer; their code does not.)
- Original assets, unless licensed (C.1).
- Any claim of gameplay-feel parity: the port never had to *author* vehicle
  physics, AI, or weapon balance — only to execute the original's. Those
  behaviours are the least-documented part of the recovery (P1–P3 open)
  and are new work in a rewrite, not transferred knowledge.

### C.6 Overall feasibility statement

- **Continuing the binary port** to the roadmap's declared targets is
  feasible and partially proven (`PASS (SCOPED)` broadly on desktop;
  mobile-hardware and multiplayer cells open; High items F1/A1/M1 tracked).
  It is the only path that can claim *behavioural identity* with the
  original, because it executes the original.
- **Clean-room rewrite** is feasible as a *behavioural clone* — a game
  with the same menus, modes, maps-in-structure, vehicles-in-name and save
  contract — in ≈44–77 person-weeks with licensed assets (C.4), more with
  replacement art. It cannot claim identity with the original engine, and
  its hardest parts (feel, AI, physics, audio-when) are precisely the
  parts the binary recovery has *not* yet specified.
- **"Recovered original source"** via decompilation is not feasible at any
  budget, for the information-theoretic reasons in B.4. Anyone proposing
  it should be asked which of B.2's proven yields they actually need —
  those are already in docs 01–07.

---

## Evidence index for this document

| Claim area | Primary records |
|---|---|
| Twin 26,744 B files, header v47, volatile set, checksum candidates exhausted, settings+0x150 falsified | `docs/verification/P6_ANDROID_SAVE_COMPARISON.md` |
| Reverse cross-load (Android accepts port save, KM/H, 29 B diff, clean logcat) | `docs/verification/P6_ANDROID_REVERSE_CROSSLOAD.md` |
| Browser write path 0x31d0d8→0x1da718, tab-hide round-trip, clean-checkout inputs | `docs/verification/SAVE_WRITE_ROUNDTRIP.md` |
| Native write/reload/corrupt-recovery, `PB_SAVE_STATE`, flip-probe limit | `docs/verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md` |
| File roster incl. Resume/Retry/Slot names-only status; menu/settings/mode/map/vehicle/weapon inventory; asset counts (841 / 12×7 / 514 / 76) | `docs/reference/FEATURE_INVENTORY.md` §2–§5 |
| Settings singleton 0x245b0b0, playlist +0x1c0 semantics | `docs/verification/P5_MUSIC_BRIDGE.md` |
| Deserializer 0x1eb340 (34,847 insns), MergeSaveBuffer 0x1db0ec, ≥9-byte gate | `docs/verification/AUDIO_INPUT_COMPLETION.md` (Stage C/D) |
| S1/S2 open save items, probe key-set evidence | `docs/verification/AUDIT_AUDIO_INPUT_ASSETS_SAVES.md` |
| Overall status matrix, 675,875-insn inventory, open High items | `docs/PORTING_ROADMAP.md`, `PLAN.md`, `tools/cover/bucket_report.md` |
| Symbol situation (no symtab; dynsym breakdown) | `nm` / `nm -D` / `c++filt` on `web/engine/libpayback2.so`, run for this document (counts in B.1) |

Limitations of this document: static analysis of records only; no new
runtime experiments; doc-number mapping in C.3 follows this series' stated
order (01–07 subsystems) and should be re-pointed if the series renumbers;
effort ranges in C.4 are estimates from scope inventory, not measured
velocities.