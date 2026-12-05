# Engine coverage harness

Measures how much of `libpayback2.so`'s translated code actually executes.

This is a session-dependent measurement, not a port-completion score. The current
triage and evidence standard are in [bucket_report.md](bucket_report.md); rerun
the commands below before treating the baseline numbers as current.

    PB_CFG_COVER=1 PB_CFG_COVER_OUT=tools/cover/cover_map.json python3 wasm_translator/build_scene.py
    cp wasm_translator/scene.wasm /tmp/pbtools-c/scene_cover.wasm   # instrumented, NEVER ship
    python3 wasm_translator/build_scene.py                          # restore pinned

Then `./tools/cover/measure.sh '{"matches":2,"seconds":90,"pause":true}' hits.json`
swaps the instrumented wasm in, runs a real-input session, swaps the pinned artifact back,
and verifies the restore. `python3 tools/cover/report.py hits.json` prints coverage.

Counters live in exported wasm i64 globals (`cov_<hex>`), not guest memory: the engine
rewrites every page it touches, so in-guest counters report garbage (measured).

## Baseline (2 matches, 90 s each, pause round trip, 14-state menu exploration)
    fn 794/4808 = 16.5%    insns 241,824/675,875 = 35.8%
    insns>=500   81/222 = 36.5%   insns>=2000  23/40 = 57.5%
    unresolved host calls: 0

## Uncovered by keyword bucket (functions / instructions)
    unknown 2987 / 337,922     script 111 / 40,529    fs  308 / 21,287
    input    203 / 13,900      ui     168 / 8,841     render 89 / 5,339
    network   82 / 2,142       video   44 / 1,963     audio  22 / 2,128

`bulk.py` re-derives the buckets; `triage.py 0xADDR,...` inspects one function's callees
(call counts, whether covered, size) and the strings it references.
