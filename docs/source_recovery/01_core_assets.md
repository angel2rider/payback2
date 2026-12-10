# 01 — Core / boot / asset loading (clean-room behavioural spec)

Status: static analysis only. No window, browser, or device was launched for
this document, and no original code, asset bytes, or source text is reproduced
here. Filenames, sizes, counts, magic bytes, and guest addresses are format
facts cited to the evidence that measured them.

## Provenance and identity

| Item | Value | Evidence |
|---|---|---|
| Engine library | `web/engine/libpayback2.so`, 37 MB, stripped AArch64 ELF | `file`/`nm -D` in-session |
| Engine SHA-256 (full) | `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd` | `docs/reference/FEATURE_INVENTORY.md` header; `docs/PORTING_ROADMAP.md` baseline |
| Browser artifact | `wasm_translator/scene.wasm`, 22,185,933 B, SHA-256 `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f` | `docs/PORTING_ROADMAP.md:67` |
| Asset manifest | `wasm_translator/asset_manifest.json`, 841 entries, 112,307,652 B total | script count in-session; `docs/PORTING_ROADMAP.md:67` (841/841 assets) |
| Manifest generation | Regenerated from `web/assets/` only when missing | `wasm_translator/build_scene.py:400-407` |

Method: manifest enumeration (Python), on-disk listing/`file`, header-byte
inspection of representative files, `strings`/`nm -D` on the pinned library
read-only, and the port documents named in each section. Decoding a format
below means a standard decoder accepted it and produced the stated length;
payload contents were not copied into this spec.

---

## 1. Boot sequence

### Observed behaviour

The recovered startup order is identical in the native driver
(`port/src/main.c`) and the browser runtime (`wasm_translator/scene_runtime.mjs:6-13`),
which is strong evidence it is the guest's own order, not a host invention:

1. **ELF load.** Map `PT_LOAD` segments plus `.bss`, apply relocations
   (6,815 in the recorded browser build, `docs/PORTING_ROADMAP.md:67`).
   Input: the engine ELF. Output: a relocated image with PLT slots
   resolved to host shims.
2. **Constructors.** Run the 9 `.init_array` constructors before any JNI call
   (`wasm_translator/scene_runtime.mjs:1889`; 9/9 recorded at
   `docs/PORTING_ROADMAP.md:67`).
3. **`JNI_OnLoad`** (guest `0xeceac`, the only exported boot symbol besides the
   `initializeNativeCode` thunk — `nm -D`). Called with the `JavaVM*`;
   expected return `0x10006` (JNI 1.6). Side effect: registers the
   GameActivity lifecycle/input natives (`port/src/main.c:1379-1383`,
   `port/src/jni_env.c:64-65`).
4. **Seed host anchors after `JNI_OnLoad`.** The ports write the fake
   `JNIEnv*`, a minted id, class/VM placeholders, and the asset-manager holder
   into fixed guest globals (`port/src/main.c:1385-1389`;
   `wasm_translator/scene_runtime.mjs:1954-1962`). On Android these would be
   planted by the Java/Game SDK layer; a clean-room host must provide
   equivalent stable objects or the first guest consumers dereference null.
5. **Initialise the game object.** Internal entry `0x31c908` (exported JNI
   thunk at `0x31c894`) receives: env, an activity handle, three directory
   strings (files / obb / external — see §6), the asset manager, a null
   saved-state argument, and a `Configuration` object
   (`port/src/main.c:1395-1411`; browser twin at
   `wasm_translator/scene_runtime.mjs:1973-1986`).
   Output: a non-null opaque Game pointer; null is a hard boot failure
   in strict mode. Internally this reaches the statically linked
   `GameActivity_onCreate` (`0x31f290`) and prepares a per-thread looper
   (`ALooper_forThread` is on the recorded boot call chain,
   `wasm_translator/validate_init.mjs:79`).
6. **Five lifecycle calls** in fixed order (§2), with the native driver
   pausing ~200 ms between calls to let the game thread consume each one
   (`port/src/main.c:1430-1448`).
7. **Game thread starts.** A long-lived guest thread is created (entry
   `0x320334`, §7) and begins polling its looper/pipe; the browser validator
   requires a live game-thread pipe as a boot criterion
   (`docs/PORTING_ROADMAP.md:67`).
8. **Bootstrap asset pass.** Before/at first frame the guest opens the
   bootstrap set: glyph vertex/fragment shaders, glyph texture+metrics pairs
   (small/large, high/low variants exist on disk), the three phrase files,
   character presets, one map-texture index and alpha texture, character
   diffuse/spec-mask textures, water/earth/skin/particle textures, burnt
   material, and the sound bank (`wasm_translator/asset_vfs.mjs:11-40`;
   guest filename literals corroborate the same set). Missing phrase files
   are fatal-style errors in the guest (unopenable-file diagnostics in
   `strings`), while a missing `.sav` reads as empty in both hosts.
9. **Save restore.** If present, the boot parser (`0x1eb340`) reads
   `Backup.sav` / `Payback.ini` from the files dir
   (`docs/ARCHITECTURE.md` Assets section; `docs/reference/FEATURE_INVENTORY.md` §5).
10. **First frame / menu loop** on the game thread, driven by looper wakeups
    and input bridge events (§7).

### Inputs / outputs

- Inputs: ELF image; host objects (env/VM/activity/asset-manager/config);
  three directory strings; the 841-file asset tree (§3); optional prior saves.
- Outputs: initialised Game object; running game thread; first rendered
  menu frame; possible side-effect file `<files>/receivedURL.dat` opened
  write-only even on a clean headless boot (`wasm_translator/scene_libc.mjs:25-26`).

### Complexity estimate

**Medium (2–4 engineer-weeks)** for a clean-room host that must reproduce the
ordering and object seeds; the guest-visible sequence is short, but every
step's failure mode is a null dereference deep in stripped code, so
diagnosability dominates. The renderer/event-loop that follows is a separate,
much larger subsystem.

### Open unknowns

- Exact contents the guest expects in the `Configuration` object and the
  seed slots beyond the five the ports plant.
- Whether any work is deferred from `initializeNativeCode` to the first
  surface/lifecycle call (the 200 ms pacing suggests asynchronous consumer
  threads, but the split was not traced statically here).
- Boot behaviour on a corrupt/partial save (hosts impose a 26,744-byte
  re-write; that is host policy, not proven guest behaviour —
  `wasm_translator/test_lifecycle_recovery.mjs:364-399`).

---

## 2. Lifecycle entry points

### Observed behaviour

The Java activity drives five natives, always in this order, via a fixed
8-word calling pattern (env, 0, Game*, then arguments)
(`port/src/main.c:1432-1448`; `wasm_translator/scene_runtime.mjs:219-225`):

| # | Entry (guest offset) | Arguments beyond Game* | Observed role |
|---|---|---|---|
| 1 | `onStartNative` (`0x31d0a8`) | none | Activity started; no surface yet |
| 2 | `onResumeNative` (`0x31d0c0`) | none | Activity resumed/foregrounded |
| 3 | `onWindowFocusChangedNative` (`0x31d1dc`) | focus = 1 | Window gained focus |
| 4 | `onSurfaceCreatedNative` (`0x31d1fc`) | surface handle | Surface object mapped to the native window (`ANativeWindow_fromSurface`) |
| 5 | `onSurfaceChangedNative` (`0x31d264`) | surface, width, height, 1 | Buffers sized (ports pass 1920×1080); rendering may begin |

Two further entries matter:

- **`onSaveInstanceStateNative` (`0x31d0d8`)** — not part of the five-step
  boot; it posts a save-state command (`APP_CMD_SAVE_STATE`, id `0xc`) to the
  game thread, which serialises settings/progress asynchronously
  (`port/src/main.c:1479-1495`; chain measured in
  `docs/verification/SAVE_WRITE_ROUNDTRIP.md:6`). Hosts trigger it on
  tab-hide / clean exit; consumption is async, so hosts wait before exiting.
- **Input natives** at `0x31d400` / `0x31d458` / `0x31d4b0` (touch, key-down,
  key-up) — the ports call the registered wrappers directly with synthetic
  events because there is no Java side (`port/src/main.c:104-115`).

No pause/stop/destroy native appears in either port's boot driver; the
recorded sequence ends at surface changed plus the save flush. Whether the
guest registers such entries for a real activity teardown is unproven
statically.

### Inputs / outputs

- Inputs: env, Game*, surface handle, dimensions, focus flag.
- Outputs: window binding, buffer geometry, looper wakeups
  (`ALooper_wake` counts are instrumented in the browser runtime,
  `wasm_translator/scene_runtime.mjs:1390`), and on save: the two 26,744-byte
  files of §6.

### Complexity estimate

**Low–medium (≈1 week)** for the five calls themselves; **medium** once the
asynchronous surface-to-window mapping and save-command consumption (thread
hand-off, §7) are included.

### Open unknowns

- Pause/stop/destroy and surface-destroyed paths; rotation/resize mid-session.
- Whether `onWindowFocusChangedNative` with focus = 0 suspends the loop.
- The meaning of the trailing argument word in the 8-word pattern (hosts pass 0).

---

## 3. Asset directory layout — the 842 question

### Observed behaviour

The manifest contains **841** entries, not 842 (script-verified;
`docs/PORTING_ROADMAP.md:67`). No 842nd entry exists in
`wasm_translator/asset_manifest.json`. The only plausible 842nd
game-relevant file outside the manifest is the bundled music track
(`web/audio/music.m4a`, recorded in `docs/reference/FEATURE_INVENTORY.md`
header), which lives outside `web/assets/` and is therefore excluded by the
manifest generator (`wasm_translator/build_scene.py:400-407`). That
reconciliation is a hypothesis; the correct statement for a clean-room
implementation is **841 manifest assets**.

All 841 entries by top-level group (script count, total 112,307,652 B):

| Top-level group | Count | Notes |
|---|---:|---|
| `Data/` | 809 | The game proper; sub-groups below |
| (root files) | 28 | 26 extensionless opaque blobs (~75–222 KB each) + `dic` + `oauth_consumer.properties` |
| `ad-viewer/` | 2 | SDK JavaScript (ads); no guest reference found |
| `dexopt/` | 2 | Baseline-profile artifacts; no guest reference found |

`Data/` sub-groups:

| Group | Count | Contents |
|---|---:|---|
| `Data/Speech/` | 514 | `.ama` clips (§4.4) |
| `Data/Additional/` | 110 | 100 top-level files + `Glyphs/` (8) + `Particle/` (2) |
| `Data/Maps/` | 109 | 12 numbered packs × 7 files (84) + `MapTextures/` (25) |
| `Data/Shaders/` | 76 | `.glsl` vertex/fragment pairs (38 pairs) |

By extension (whole manifest): `.ama` 514, `.amct` 103, `.glsl` 76,
`.pak` 48, `.dat` 41, extensionless 27, `.cmap` 12, `.zones` 12, `.webp` 3,
`.js` 2, `.prof` 1, `.profm` 1, `.properties` 1 = 841.

Within `Data/Additional/` the 100 top-level files split by role (filename
evidence only): texture packs (`.amct`, incl. 35 `_hq` high-quality variants
across the tree), structure/geometry tables (`ObjStructure*.dat` ×13,
`Obj*Vert/TriData.dat` family, skinned/morph/lighting companions),
character animation tables, route tables (`MapRoute.dat`,
`MapRouteData.dat`), `charPresets.dat`, the three `Phrases_*.dat` files
(§4.6), and `SoundData.dat` (§4.5). `Glyphs/` holds four small/large ×
high/low texture+metrics pairs; `Particle/` holds two additive/alpha
particle textures.

The 28 root blobs have opaque random-looking names and no extension. No
guest string references them by name in the sampled `strings` output; they
are most consistent with SDK/analytics payloads packed into the APK asset
tree. A clean-room build should treat them as **do-not-care** unless a
runtime trace proves a guest open.

### Inputs / outputs

- Input: a directory tree mirroring the APK `assets/` root.
- Output: a manifest of `{path, size}` per file; the host preloads bytes
  into an in-memory map keyed by normalised path (§5).

### Complexity estimate

**Low (<1 week)** to mirror the layout and manifest; the cost is storage
(~107 MiB) and preload time, not logic.

### Open unknowns

- Purpose of the 26 opaque root blobs and `dic`.
- Whether `ad-viewer/` / `dexopt/` are ever opened by the guest (assumed no).

---

## 4. Formats encountered

### 4.1 `.amct` textures — 103 files

- Observed: every `.amct` begins with the same 4-byte magic `TCMA`
  (103/103, script census). Sizes span 335 B to ~5.1 MB. 36 live under
  `Data/Maps/` (12 map textures + 24 `MapTextures/`), 67 under
  `Data/Additional/` (character, apparel, object, skin, eye, particle,
  skydome, water/earth, burnt, CRT and camera-dirt groups). 35 files are
  `_hq.amct` siblings of a base texture; the host substitutes the `_hq`
  variant when available (`wasm_translator/asset_vfs.mjs:305-358` behaviour).
- Guest behaviour: the loader constructs paths with an `.amct` suffix
  pattern (`strings`); the three `.webp` skydomes in `Data/Additional/` are
  present on disk but the loader only ever asks for the `.amct` sibling
  (`docs/reference/FEATURE_INVENTORY.md` §4). A clean-room loader may
  therefore ignore `.webp` entirely.
- Inputs/outputs: file bytes in; decoded image + dimensions out (exact
  sub-format — compression, mip layout, channel order — **not** determined
  in this pass; only the magic and size census are asserted).
- Open unknowns: internal chunk layout, whether payloads are compressed,
  alpha/premultiply conventions, and which fields the header's post-magic
  words denote (dimensions were not decoded here).
- Complexity: **High (4–8 weeks)** — an undocumented texture container
  with per-group variants; needs header-field correlation against the
  guest's upload sizes, which static reads alone cannot finish.

### 4.2 `.cmap` map companions — 12 files (one per map pack)

- Observed: `Data/Maps/<n>.cmap` for n = 0..11, 8,775–36,742 B each.
  File headers match the LZMA-Alone family, and a standard LZMA-Alone
  decoder expands them (e.g. map 0: 14,756 B to 983,040 B decoded).
  Decoded length 983,040 suggests a regular grid over the map —
  consistent with a spatial/collision grid, but the cell semantics are
  **not** asserted here.
- Inputs/outputs: compressed bytes in; a fixed-size decoded grid per map out.
- Open unknowns: cell meaning, stride/origin, whether all 12 decode to
  the same shape (only map 0 was expanded in this pass).
- Complexity: **Medium (2–3 weeks)** — decompression is standard;
  semantics need correlation with spawn/physics behaviour.

### 4.3 `.zones` map companions — 12 files

- Observed: `Data/Maps/<n>.zones`, 674–864 B, **not** LZMA (plain binary;
  identical leading words across files suggest a small header followed by
  packed records).
- Guest behaviour: opened per map alongside `.cmap`/`.amct` (guest path
  literals `Data/Maps/%d.zones` etc.).
- Inputs/outputs: bytes in; a short list of zone records out (record
  layout unproven).
- Open unknowns: record fields (centre/extents/type?), count derivation,
  coordinate units.
- Complexity: **Medium (1–3 weeks)** — tiny files, but meaning lives in
  gameplay code, not the header.

### 4.4 `.ama` speech clips — 514 files

- Observed: `Data/Speech/` holds 514 files (72–30,524 B), named with
  numeric prefixes and optional gender suffix letters; guest path literals
  include equivalent format patterns for plain and gendered variants.
  The guest statically links an Opus decoder (public symbols present) and
  the inventory records the container as Opus-based
  (`docs/reference/FEATURE_INVENTORY.md` §6). Headers are not WAV/Opus
  standard framing, so a thin per-file wrapper must be stripped first.
- Inputs/outputs: clip bytes in; PCM frames into the guest mixer out
  (speech shares the OpenSL queue with SFX).
- Open unknowns: wrapper header layout, sample format/rate negotiation,
  whether clips are mono, and the filename-to-event index mapping (the
  numeric names were not resolved here).
- Complexity: **Medium (2–4 weeks)** — Opus decode is off-the-shelf;
  wrapper + naming/index correlation is the work. (Encoding is out of
  scope: the guest encoder path is never reached in recorded flows.)

### 4.5 `SoundData.dat` — 1 file, 1,302,159 B

- Observed: `Data/Additional/SoundData.dat`, opened during bootstrap
  (`wasm_translator/asset_vfs.mjs` bootstrap list). Header belongs to the
  LZMA-Alone family, but a strict standard decoder rejects it
  (non-default properties/dictionary), unlike the phrase files of §4.6.
  Role, from name + bootstrap timing: the sound-bank index/metadata the
  mixer consults before playing speech/SFX material. No finer structure
  is asserted.
- Inputs/outputs: bytes in; bank metadata out (undecoded here).
- Open unknowns: framing variant, record layout, how entries bind to clip
  names or sound ids.
- Complexity: **High (4–6 weeks)** — custom-framed container behind a
  mixer; needs dynamic tracing to bind records to audible events.

### 4.6 `Phrases_*.dat` — 3 files (localisation)

Behavioural structure only (full derivation in
`docs/reference/FEATURE_INVENTORY.md` §1.1, re-verified by size here):

| File | Compressed | Decoded (LZMA-Alone) | Behavioural role |
|---|---:|---:|---|
| `Phrases_data.dat` | 122,039 B | 368,638 B | Single NUL-separated text blob holding every language's strings |
| `Phrases_main.dat` | 13,029 B | 53,000 B = 13,250 u32 | Offset table, ids 1351–4000, 5 banks × 2,650 |
| `Phrases_level.dat` | 3,774 B | 54,000 B = 13,500 u32 | Offset table, ids 0–449, 5 banks × 2,700 slots |

- Observed getter behaviour: id ranges dispatch to different tables /
  block strides; an empty slot (sentinel `0xffffffff`) falls back to bank 1;
  banks correspond to languages de/en/es/fr/it with bank 1 (en) as the
  built-in fallback; a further id range forwards to a level-phrase path.
  Every resolved string is also pushed to the Java layer by the guest.
  (Specific string contents are deliberately not reproduced here.)
- Inputs: phrase id + current language bank. Outputs: resolved string
  (or fallback), plus a host notification.
- Open unknowns: exact bank-selection source (system locale mapping is
  host-supplied), the forwarded range's table, and which ids are live in
  this build versus legacy text.
- Complexity: **Low–medium (1–2 weeks)** — the best-understood format in
  the tree; standard LZMA plus a u32 offset walk.

### 4.7 Other `.dat` / `.pak` payloads and `.glsl` shaders

- Map packs (`.pak` ×48): per map, four companions (`env/ref/rem/vis`),
  84 KB–1.15 MB each, LZMA-family headers that strict decoders reject
  (same framing caveat as §4.5). Roles are filename-suggested only
  (environment / reflection / removed-object / visibility data); none is
  asserted. Complexity: **High**, gated on the same framing recovery as
  `SoundData.dat`.
- Geometry/structure tables (`Obj*.dat`, ~30 files): vertex/triangle,
  skinned, morph, lighting, hull and per-structure tables; some are raw,
  some LZMA-wrapped (e.g. the large vertex/triangle tables). Complexity:
  **High** — record layouts are guest-internal array formats.
- Route/preset tables: `MapRoute.dat` (LZMA-wrapped), `MapRouteData.dat`,
  `charPresets.dat`, `MapTextures/Info.dat`, glyph `.dat` companions —
  small indexes whose semantics follow their consumers. Complexity:
  **Medium**.
- Shaders (`.glsl` ×76): plain-text vertex/fragment sources in 38 pairs,
  loaded by the bootstrap pass and compiled by the guest-side shader worker
  (§7). A clean-room engine needs equivalent programs, not these files,
  unless pixel-parity with the original renderer is required.
  Complexity: **Medium** (authoring equivalent shaders) to **High**
  (byte-identical output).

---

## 5. File I/O expectations

### Observed behaviour

Two disjoint namespaces meet at `fopen`:

1. **Read-only assets** under the APK asset root, opened via the
   asset-manager API (`AAssetManager_open/getLength/getRemainingLength/
   read/seek64/close/getBuffer`; native also `openFileDescriptor`).
   Path normalisation strips leading `/`, `./`, `assets/`, and `files/`
   prefixes before lookup (`wasm_translator/asset_vfs.mjs:43-56`;
   `wasm_translator/scene_libc.mjs:64-80`). Assets reject write intent.
   Hosts preload the whole tree into memory so guest reads are synchronous.
2. **Writable platform files** under the files dir (§6), opened with
   `fopen` modes `rb`/`wb` through the bounded libc layer; writes flush to
   the host store on `fflush`/`fclose`. Per-file and path caps in the ports
   are host policy, not guest facts.

The guest's own stdio touches only platform files at boot: even a clean
boot opens `<files>/receivedURL.dat` write-only
(`wasm_translator/scene_libc.mjs:25-26`), and reads the save pair of §6 when
present. Save filenames found as guest literals (behavioural roles in
`docs/reference/FEATURE_INVENTORY.md` §5): `Payback.ini` and `Backup.sav`
(settings/customisation/progress; the verified pair), `Resume_.sav` /
`_Resume_.sav`, `Retry.sav`, `Slot%d.ini` present as names with unverified
behaviour, and `receivedURL.dat` (persisted invite/deep-link string;
degraded in ports because the content never arrives).

### Inputs / outputs

Guest path + mode in; file handle or C-style failure out. Missing `.sav`
reads as zero-length in both ports (host convenience — a clean-room host
should preserve the guest-visible effect: no save must not crash the boot
parser).

### Complexity estimate

**Low–medium (1–2 weeks)** — a read-only map + a small writable overlay
with flush-on-close semantics reproduces the guest-visible contract.

### Open unknowns

- Whether `Resume_`/`Retry`/`Slot` files are live in this build or legacy.
- Exact open-mode set the guest uses beyond `rb`/`wb` (append modes were
  not observed in the recorded native traces cited here).

---

## 6. Files dir, saves, and host stores

### Observed behaviour

`initializeNativeCode` receives three Java directory strings —
`getFilesDir()`, `getObbDir()`, `getExternalFilesDir(null)` — in that order
(`port/src/main.c:27-30`). The guest writes saves straight into the **files
dir**. Hosts mirror the split:

- Native: `$PB_DATA_DIR` or `~/Library/Application Support/Payback2/`,
  containing `files/`, `obb/`, `external/` (created at boot, mode 0755) —
  `port/src/main.c:36-55`.
- Browser: synthetic `/files`, `/obb`, `/external` strings
  (`wasm_translator/scene_runtime.mjs:1973-1976`); the writable overlay is
  persisted to `localStorage` under a `pbvfs:` prefix with a path index
  (`wasm_translator/scene_runtime.mjs:845-861`), rehydrated at next boot.

**Save contract (measured):** both `Payback.ini` and `Backup.sav` are
exactly **26,744 bytes** and byte-identical to each other after a save;
across boots they differ in a handful of volatile-counter bytes
(`docs/verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md:49-52`). Write path:
guest save entry, then save-state command, then serializer, then writer;
read path: boot parser `0x1eb340`. Corrupt short files are overwritten with
a fresh 26,744-byte pair by the guest serializer in recorded tests
(host-asserted).

### Complexity estimate

**Low (3–5 days)** for the file pair + overlay; the 26,744-byte layout
itself is guest-serialised state and a clean-room engine owns it outright
only if it also reimplements settings/progression semantics (out of scope
for this document).

### Open unknowns

- Byte-level save layout (deliberately not decoded here; opaque blob).
- Immediate-unload durability (browser `pagehide` is best-effort;
  `docs/ARCHITECTURE.md` Assets section) and Android byte-for-byte equivalence.

---

## 7. Threading model observed

### Observed behaviour

- **Main/UI thread:** calls `JNI_OnLoad`, `initializeNativeCode`, and the
  five lifecycle natives (§2); feeds input through the GameActivity bridge
  wrappers. Waits (200 ms pacing on native) for the game thread to consume
  surface events rather than blocking on them.
- **Game thread (long-lived):** created with `pthread_create` at guest
  entry `0x320334`; runs the `android_main` event loop (`0xecf84`) —
  prepares its own looper (`ALooper_prepare`/`ALooper_forThread`), registers
  a pipe read-end with `ALooper_addFd`, and blocks in
  `ALooper_pollOnce`/`pollAll`. Lifecycle and input events arrive as pipe
  writes; the browser runtime counts these (live game-thread pipe) and
  treats a thread that never polls as a boot failure
  (`wasm_translator/scene_runtime.mjs:2035-2060`). The thread is spawned
  once and never restarted within a session.
- **Shader-compile worker:** a second guest entry (`0x111840`, with wrapper
  `0x111b70` and helper `0x1119bc`) is exported as a boot root
  (`wasm_translator/build_scene.py:46-56`), consistent with off-main-thread
  shader compilation during the GL bootstrap. Its synchronisation partner
  was not traced statically.
- **Synchronisation vocabulary (guest imports):** `pthread_create`,
  mutex initialise/lock/trylock/unlock (+ attrs), condition timed waits
  (deadlines on the monotonic clock — the browser libc passes its scheduler
  clock for exactly this reason, `wasm_translator/scene_libc.mjs:100-104`),
  `pipe`/`read`/`write`/`close`, and the `ALooper_*` family
  (`prepare/forThread/addFd/removeFd/wake/pollOnce/pollAll/acquire/release`).
  A looper wake is a pipe write to the registered read-end; waits are true
  blocking waits, not spins, in both ports (the browser uses per-thread
  WASM instances over one shared memory with promise-based waits —
  `wasm_translator/scene_threads.mjs:1-40` — a host mechanism, not a guest
  requirement).

No thread ever touches the read-only asset map concurrently in recorded
traces beyond ordinary concurrent opens; asset handles are per-open cursors.

### Inputs / outputs

Lifecycle calls, input events, surface changes (§2), and save commands (§6)
all funnel to the game thread via its looper pipe. Outputs: rendered frames,
audio queue submissions, save-file writes. A clean-room implementation must
preserve the observable parts: surface events are consumed asynchronously,
and save completion is not signalled synchronously to the caller.

### Complexity estimate

**Medium–high (3–6 weeks)** — the pattern (one long-lived loop thread +
looper pipe + a compile worker) is standard, but reproducing wake/poll
ordering and monotonic-clock condvar semantics faithfully in a browser
host is the hard part; on a native host with real pthreads it drops to
**low–medium**.

### Open unknowns

- Shader worker's queueing/back-pressure and join discipline.
- Whether additional guest workers exist beyond the game thread and shader
  worker (audio is queue-driven through host objects, §4.4, with no
  separate guest audio thread evidenced here).
- Looper timeout values and idle behaviour (power management).

---

## 8. Cross-cutting summary for a clean-room reimplementation

| Subsystem | Guest-visible contract | Effort | Biggest unknown |
|---|---|---|---|
| Boot + lifecycle (§§1–2) | Fixed 9-ctor, JNI_OnLoad, init, 5 lifecycle calls; async surface/save consumption | 2–4 wk | Seed-object expectations |
| Asset layout (§3) | 841 files; `Data/{Speech,Additional,Maps,Shaders}` tree | <1 wk | Root opaque blobs (likely SDK) |
| `.amct` (§4.1) | `TCMA` magic; `_hq` substitution; `.webp` ignored | 4–8 wk | Internal chunk layout |
| `.cmap`/`.zones` (§§4.2–4.3) | Per-map companions; `.cmap` standard-LZMA grid | 2–3 wk | Cell/zone semantics |
| `.ama` speech (§4.4) | 514 Opus-based clips behind a thin wrapper | 2–4 wk | Wrapper + name-to-event index |
| `SoundData.dat` / `.pak` (§§4.5, 4.7) | Custom-framed LZMA-family containers | 4–6 wk | Framing variant + records |
| `Phrases_*.dat` (§4.6) | 2 u32 offset tables + NUL blob, 5 banks, en fallback | 1–2 wk | Live id ranges |
| File I/O + saves (§§5–6) | Read-only assets; writable files dir; twin 26,744-B saves | 1–2 wk | Save byte layout (opaque) |
| Threading (§7) | Main + game loop thread (looper/pipe) + shader worker | 3–6 wk (browser) | Worker synchronisation |

## Reproduction (static only)

    shasum -a 256 web/engine/libpayback2.so wasm_translator/scene.wasm
    python3 -c "import json; d=json.load(open('wasm_translator/asset_manifest.json')); print(len(d))"
    nm -D web/engine/libpayback2.so

Verification performed for this document is recorded in the handoff:
`scene.wasm` SHA-256 unchanged, `git diff --check` clean, and this file is
the only addition under `docs/source_recovery/`.