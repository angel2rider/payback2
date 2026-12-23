# Engine coverage harness

Measures how much of `libpayback2.so`'s translated code actually executes.

This is a session-dependent measurement, **not** a port-completion score. The current
triage and the evidence standard are in [bucket_report.md](bucket_report.md); rerun the
commands below before treating any number here as current.

## Setup (once per clone)

The engine binary is gitignored. Put it at `web/engine/libpayback2.so`, then build the
derived indexes the analysis reads:

```bash
python3 tools/cover/build_index.py
# -> tools/cover/.out/cover_map.json   function bounds from exact .eh_frame FDEs
# -> tools/cover/.out/full.pkl         (branches, refs) branch and pointer index
```

Everything the harness writes goes to `tools/cover/.out/` (gitignored). Probes import
`./launch.mjs` and `./nav.mjs` from this directory; there are no dependencies outside
the repository.

## Measure

```bash
# Build an instrumented module. The instrumented artifact NEVER ships.
PB_CFG_COVER=1 PB_CFG_COVER_MIN=0 \
PB_CFG_COVER_OUT=tools/cover/.out/cover_hits.json \
python3 wasm_translator/build_scene.py
cp wasm_translator/scene.wasm tools/cover/.out/scene_cover.wasm
python3 wasm_translator/build_scene.py      # restore the pinned artifact

# Run a real-input session; the script swaps the instrumented wasm in, runs, and
# restores the exact pinned scene + manifest through an exit trap.
LIMIT=600 bash tools/cover/measure.sh '{"matches":2,"seconds":90,"pause":true}' tools/cover/.out/hits.json

# Report
python3 tools/cover/report.py tools/cover/.out/hits.json
```

`tools/cover/kill_after.py` is the only reliable watchdog on this host: `timeout` does
not fire here, and an in-process timer cannot interrupt a spinning guest. Use it:

```bash
LIMIT=420 python3 tools/cover/kill_after.py node tools/cover/<probe>.mjs
```

Coverage browser launchers opt in with `?allowInstrumented=1`; Node probe validators
use `PB_ALLOW_INSTRUMENTED=1`. Normal launchers reject diagnostic exports so an
instrumented artifact cannot silently pass as a production scene. Never use the opt-in
for acceptance.

Counters live in exported wasm i64 globals (`cov_<hex>`), not guest memory: the engine
rewrites every page it touches, so in-guest counters report garbage (measured).

## Baseline

Best recorded session (guarded run, 943 s wall clock, 2026-12-03, engine `400228b6`):

```
fn   823/4808 = 17.1%      insns 284,372/675,875 = 42.1%
```

Earlier 2-match run for comparison (same harness, shorter session):

```
fn   794/4808 = 16.5%      insns 241,824/675,875 = 35.8%
insns>=500  81/222 = 36.5%   insns>=2000  23/40 = 57.5%
unresolved host calls: 0
```

The spread between those two sessions is the point: coverage is session-dependent, so a
single run is not a plateau claim and a function missing from one run is not proof of
unreachability.

## Scripts

| Script | Purpose |
|---|---|
| `build_index.py` | Regenerate `cover_map.json` and `full.pkl` from the engine ELF |
| `measure.sh` | Swap in instrumented wasm, run a scripted session, restore pinned |
| `report.py` | Print coverage summary from a hits file |
| `bulk.py` | Re-derive the keyword buckets over uncovered functions |
| `triage.py 0xADDR,...` | Inspect one function: callees, call counts, covered?, strings |
| `evidence_sweep.py` | Static half of the evidence standard over every uncovered ≥500 function |
| `symbols.py` | Dump the engine symbol table and cross-reference coverage |
| `launch.mjs` | Offscreen, unthrottled Chrome launcher (never covers user windows) |
| `nav.mjs` | Menu navigation with assertion against engine-owned markers |
| `kill_after.py` | External process-group watchdog (`timeout` is unreliable here) |
| `a3_speech_probe.mjs` | Node-only (no browser) speech-path probe: drives menus, samples the speech request ring, stream handle, objective-zone table and player object. `PB_INJECT=1` is a labelled diagnostic that injects one request, never a guest trigger. See [A3 speech path record](../../docs/verification/AUDIT_A3_SPEECH_PATH_ROOT_CAUSE.md) |

## Pitfalls that invalidate a measurement

- **All zeros means nothing was measured.** Include a positive control in the same run.
- **Wrong opcode encoding builds successfully and silently counts nothing.** Verify the
  counter exports exist in the artifact you actually ran.
- **Indirect-call capture is only valid at the translator's `br`/`blr` emission site.**
  Reading a register inside the generated dispatcher yields the calling function's own
  start address, which is a constant.
- **Never diagnose from a stale artifact.** Compare artifact hashes before and after.
