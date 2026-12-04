# Stage D10: indirect-branch target instrumentation (PB_CFG_INDWATCH)

## What it does
The guest-address dispatcher is the single chokepoint for BOTH `br` and `blr` (scene ABI routes
both through it, translate_cfg.py ~324-338). PB_CFG_INDWATCH="0xaddr,..." appends, at dispatcher
entry, a compare-and-increment per watched target:

    local.get 0 ; i64.const <addr> ; i64.eq
    if ; global.get <gi> ; i64.const 1 ; i64.add ; global.set <gi> ; end

Counters are exported wasm i64 globals `indw_<hex>` (same discipline as `cov_<hex>`): they live
OUTSIDE guest memory, because the engine rewrites every page it touches. Probe reads max across
threads (tools/cover/indwatch_probe.mjs).

## Build (documented procedure, pinned artifact preserved)
    PB_CFG_COVER=1 PB_CFG_COVER_MIN=500 PB_CFG_COVER_OUT=/tmp/pbtools-c/cover_indwatch.json \
    PB_CFG_INDWATCH="<list>" python3 wasm_translator/build_scene.py
    cp wasm_translator/scene.wasm /tmp/pbtools-c/scene_indwatch.wasm
    python3 wasm_translator/build_scene.py            # restore pinned
Verified: 33 `indw_` exports present in the built wasm (section-7 parse, not assumed);
scene.wasm cmp-identical to /tmp/pbtools/scene_pinned_backup.wasm after every swap.

## First measurement: 0 / 33, through a real played match
    boot   presents 26  gameCount -1  indw_hit 0
    menu   presents 75  gameCount -1  indw_hit 0
    match  presents 234 gameCount 19  indw_hit 0
    played presents 292 gameCount 46  indw_hit 0
(6 movement steps + match entry; clean run, no crash; full log tools/cover/indwatch_run.log)

## TWO CAVEATS THAT INVALIDATE A STRONG READING TODAY - stated before anyone quotes the zero
1. SCOPE: only 33 of the 40 no-static-referrer functions were watched. The address list came from
   the FIRST (buggy) D9f dump, which counted a None owner as a caller and so produced 33 dead
   candidates; the corrected split is 40. 7 functions have no counters yet.
2. NO POSITIVE CONTROL YET. If the dispatcher is never entered in this session at all, indw=0 is
   silence, not evidence - exactly the "absence of a signal read as a signal" error I have already
   made twice this session. The control is: watch an address KNOWN to be reached by indirect
   dispatch, confirm its counter goes non-zero in the same session. NOT YET RUN.

=> Today's honest statement is only: "the instrumentation exists, is built into a probe wasm, is
observable from JS, and reported zero hits for 33 targets in one played session." It is NOT yet
"the 40 are dead."
