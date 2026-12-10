# Agent playbook

Operational knowledge for working in this repository: what runs, how to measure, and
the traps that have already cost this project time. Read this after
[AGENTS.md](../AGENTS.md) and before touching the translator, the shims, or any
measurement harness.

Rules and status vocabulary live in [AGENTS.md](../AGENTS.md). Current status lives in
[PORTING_ROADMAP.md](PORTING_ROADMAP.md). This file is the *how*.

---

## 1. What this repository actually is

The original engine is a stripped Android ARM64 binary (`libpayback2.so`). There are
two independent execution tracks that share one guest contract:

| Track | Where | How the engine runs |
|---|---|---|
| Native macOS | `port/`, `play_native.sh` | The real ARM64 binary, loaded natively; ANGLE/Metal for graphics |
| Browser | `web/translated/`, `wasm_translator/` | The binary is **statically translated AArch64 → Wasm ahead of time** |

The browser track is *not* an emulator. `wasm_translator/` decodes the ARM64 ELF once
and emits a WebAssembly module whose functions correspond to guest functions. An older
Unicorn-based runtime still exists under `web/engine/` for loader/regression checks but
it is not the shipping browser path.

Layers you will touch most:

```
wasm_translator/     translator: ELF decode, instruction lowering, module emit
  build_scene.py       canonical builder (CLI entry point)
  translate_cfg.py     instruction lowering + opt-in instrumentation
  scene_runtime.mjs    JS runtime that instantiates the translated module
web/translated/      browser shell for the translated scene
web/native_shims/    C shims providing libc/GLES/OpenSL/etc. to the guest
tools/cover/         dynamic coverage measurement harness + evidence reports
```

## 2. Prerequisites

- Python 3 with `capstone` and `pyelftools` (`pip install -r requirements.txt`).
- Node with WebAssembly JSPI support (the translated scene uses JSPI for guest threads) and `cd web && npm ci`.
- Apple Silicon + Xcode toolchain for the native track (`make -C port pbnative`).
- Google Chrome for browser probes.

```bash
python3 -c "import capstone, elftools; print(capstone.__version__)"
node -e "console.log(process.version)"
```

## 3. Engine binary and assets

`web/engine/libpayback2.so` and `web/assets/` are **gitignored** (proprietary). A fresh
clone cannot run until both are placed from the original APK (`lib/arm64-v8a/libpayback2.so`
and `assets/`). The analysed build is Payback 2 v2.106.16 (versionCode 178); its SHA-256
begins `400228b627c15ce2`. `wasm_translator/symbol_map.json`, `wasm_translator/asset_manifest.json`,
and synthetic `.bin` test fixtures (`wasm_translator/make_test_fixtures.py`) are regenerated
automatically by `build_scene.py`, `validate_scene_boot.mjs`, and `run_all.sh`; `wasm_translator/alias_map.json`
is tracked.

Every measurement in this repo is tied to an artifact hash. If your hash differs, old
results do not transfer — re-baseline or say so explicitly.

## 4. Build, validate, test

```bash
# Rebuild the shipped static scene (writes wasm_translator/scene.wasm)
python3 wasm_translator/build_scene.py

# Translated-startup validation (15 checks: assets, relocations, ctors, JNI_OnLoad, ...)
node wasm_translator/validate_scene_boot.mjs
node wasm_translator/validate_scene_compile.mjs

# Full JS suite (syntax + unit + loader); the recorded baseline is 195 checks
cd web && npm test
```

Serve the browser build:

```bash
python3 -m http.server 8011 --bind 127.0.0.1
```

Then open `http://127.0.0.1:8011/web/translated/` and play
**PLAY → Campaign → Crook → One Man Army**. Do not treat a successful menu screen as
gameplay validation; enter a match.

> **`scene.wasm` is pinned.** The committed artifact's SHA-256 is
> `6543e22b250dc554...`. Never commit an instrumented build over it. `validate_scene_*`
> and the launchers reject instrumented modules on purpose.

## 5. Measuring coverage

`tools/cover/` is a measurement harness, not a product feature. Its output is evidence.

```bash
# 1. Build the derived indexes (function map + branch/pointer index). Once per clone.
python3 tools/cover/build_index.py

# 2. Build an instrumented module and run a session, then restore the pinned artifact.
tools/cover/measure.sh
```

The harness works like this:

1. Rebuild `scene.wasm` with counters compiled in (`PB_CFG_COVER=1`), keeping the
   instrumented artifact **outside** the shipped path.
2. Run a browser session with a scratch copy: `cp` it in, run, `cp` the pinned backup
   back, and verify with `cmp`.
3. Read the counters from JS and diff against a baseline.

Results and per-bucket accounting: [bucket_report.md](../tools/cover/bucket_report.md). Evidence
standard: [AGENTS.md](../AGENTS.md) plus the "evidence standard" section of that report.

Depth on the instrumentation itself: [indwatch.md](../tools/cover/indwatch.md).

## 6. Traps that have already cost time

These are measured facts about this host and this engine, not preferences.

**1. `timeout` never fires on this host.** `timeout -s KILL 3 sleep 20` was observed to
return 137 only after ~903 s. A spinning guest also blocks the JS event loop, so
in-process timers do not help either. Use the external process-group watchdog:

```bash
LIMIT=420 python3 tools/cover/kill_after.py node tools/cover/<probe>.mjs
```

**2. A browser probe must never open a window over the user's applications.** Use
`tools/cover/launch.mjs`, which positions the window offscreen *and* disables occlusion
throttling. Headless is not a substitute: headless Chrome is capped at roughly 30 s of
useful runtime here, too short for a match.

**3. Guest memory cannot hold counters.** The engine rewrites every page it touches, so
counters stored in guest memory are destroyed. Counters are exported Wasm `i64` globals
(`cov_<hex>`, `indw_<hex>`), read per thread and reduced with `max` across threads.

**4. All-zero counters mean "you measured nothing".** Every probe needs a positive
control in the same session — a location known to fire. A negative result without a
firing control is not evidence. This project has already made that mistake twice.

**5. Instrumentation built with the wrong opcode still compiles, and silently measures
nothing.** If a redesign yields all zeros including the total, suspect the build, not
the engine. Verify the counter exports exist in the artifact you actually measured.

**6. Indirect-call capture is only valid at the emission site.** The translator's
`br`/`blr` emission point is the only place where the real guest target is in scope.
Reading a register inside the generated dispatcher returns the *calling function's own
start address*, which produced bogus readings (a constant `0x78010025`) until it was
caught.

**7. Coverage is session-dependent.** A function absent from one session is not
"unreachable". Distinguish *has a static referrer* from *dead in the original*, and say
which claim you are making.

**8. Do not kill the user's browser.** Probes launch their own instance; the user's
Chrome may be running with many renderer processes. Kill only the process group your
watchdog created.

## 7. Debug recipes

Disassemble guest code around an address (self-contained; no helper script needed):

```python
from capstone import Cs, CS_ARCH_ARM64, CS_MODE_ARM
from elftools.elf.elffile import ELFFile

elf = ELFFile(open("web/engine/libpayback2.so", "rb"))
text = elf.get_section_by_name(".text")
addr, count = 0x1518A0, 40
start = addr - text["sh_addr"]
for insn in Cs(CS_ARCH_ARM64, CS_MODE_ARM).disasm(text.data()[start:start + count * 4], addr):
    print("%x  %-8s %s" % (insn.address, insn.mnemonic, insn.op_str))
```

`op_str` for a branch is `'#0x...'`, and for compare-and-branch `'x0, #0x...'`. Anchor a
branch-target regex on the trailing immediate (`#?(0x[0-9a-f]+)$`); matching a bare `0x`
prefix silently matches nothing and then looks like "no static referrers exist".

Recover function bounds — the `.symtab` is stripped but `.eh_frame` is intact:

```python
from elftools.elf.elffile import ELFFile
from elftools.dwarf.callframe import FDE
elf = ELFFile(open("web/engine/libpayback2.so", "rb"))
fdes = {e["initial_location"]: e["address_range"] // 4
        for e in elf.get_dwarf_info().EH_CFI_entries() if isinstance(e, FDE)}
```

Named symbols (2,532 of them, mostly ExitGames Photon + libc++): `tools/cover/symbols.json`.
Keys are hex strings; convert with `int(k, 16)` — indexing that dict with `hex(addr)`
silently returns `None`.

## 8. Conventions that matter for review

- One root-cause fix beats several address-specific patches.
- Diagnostics stay opt-in and removable; they must not change default behaviour.
- Generated artifacts that are rebuildable stay out of commits (see `.gitignore`).
- Reports are evidence, not specifications. Reproduce a number before quoting it, and
  retract explicitly when a measurement is invalidated.
- Document the artifact hash next to any performance or coverage number.

## 9. Where to start a contribution

[PLAN.md](../PLAN.md) holds the ordered backlog. Pick the top unblocked item, write the
hypothesis and the falsifying experiment first, then implement.
