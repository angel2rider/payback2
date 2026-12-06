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
    PB_CFG_COVER=1 PB_CFG_COVER_MIN=500 PB_CFG_COVER_OUT=tools/cover/.out/cover_indwatch.json \
    PB_CFG_INDWATCH="<list>" python3 wasm_translator/build_scene.py
    cp wasm_translator/scene.wasm tools/cover/.out/scene_indwatch.wasm
    python3 wasm_translator/build_scene.py            # restore pinned
Verified: 33 `indw_` exports present in the built wasm (section-7 parse, not assumed);
scene.wasm cmp-identical to tools/cover/.out/scene_pinned_backup.wasm after every swap.

## Second measurement WITH positive control: instrumentation proven live, targets never dispatched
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


## D10b: THE CONTROL I WAS MISSING - and it cuts both ways
Added a dedicated unconditional counter (indw_total) incrementing on EVERY dispatcher entry, exported
alongside the per-target counters. One clean played session:

    phase   presents  gameCount  indw_total   indw_hit (of 46 watched)
    boot          26         -1       24,930    0
    menu          74         -1       33,085    0
    match        241         29      131,223    0
    played       295         44      221,022    0

TWO conclusions, both load-bearing:
1. THE INSTRUMENTATION IS LIVE. 221,022 dispatcher entries were counted, so indw_hit=0 is a real
   observation, not silence. That was the whole point of the control and it now holds.
2. MY CONTROL ADDRESSES WERE BADLY CHOSEN. The 6 controls were "covered functions with zero bl
   callers" (0x267558 700, 0x2777c0 572, 0xf9298 451, 0x31c908 396, 0x229688 384, 0x1047ac 376) -
   these CAN only be entered non-directly, so I expected them to fire. They too read 0. Therefore
   the guest-address dispatcher is NOT the only non-direct entry path: those 6 must arrive by some
   other route (a tail `b` into a translated body, the host_call fallback taken when
   callee_for(None) != dispatch_index, or a host-side call_guest from JS).

## What this does and does not establish for the 40
ESTABLISHED: in one full played session the dispatcher executed 221,022 times and never once
received any of the 46 watched addresses as a target.
NOT ESTABLISHED: that the 40 are unreachable. Since even my known-only-indirect controls did not
appear there, the dispatcher is demonstrably not the complete indirect frontier. The 40 could still
be entered through the host_call fallback path, which this build does not instrument.
NEXT: instrument the br/blr -> env.host_call fallback (target in x0, c != dispatch_index) with the
same compare-and-increment, then re-run. Only when the control fires non-zero is a zero on the 40
worth anything.


## D10d: THE CAPTURE POINT IS WRONG, AND THE EVIDENCE IS UNAMBIGUOUS
Added indw_first / indw_last (the first and most recent target the dispatcher received, plus the
existing indw_total). One clean played session:

    phase   presents gameCount indw_total  first        last         indw_hit
    boot          26        -1     24,899  0x78010025   0x78010025   0
    menu          74        -1     33,133  0x78010025   0x78010025   0
    match        219        30    122,357  0x78010025   0x78010025   0
    played       294        54    254,322  0x78010025   0x78010025   0

254,322 dispatcher entries and EVERY ONE carries the identical target 0x78010025. Checked it
against the binary: the u32 and u64 patterns occur ZERO times in libpayback2.so, and the value lies
outside every PT_LOAD segment (highest end is 0x24da9f0). So it is not a guest code address at all -
it is a foreign/uninitialised value.

=> The dispatcher IS being entered 254,322 times (indw_total is trustworthy: it only counts entry),
but reading `local 0` at that point does not yield the guest target. Which means my per-target
comparisons are testing a slot that never holds the address I care about - consistent with the
controls also reading zero, and it retires the earlier reading entirely.

WHERE THE CAPTURE MUST MOVE: to the `br`/`blr` emission site in translate_cfg.py (~line 333), where
the target register IS known symbolically (`target_code = T.reg_get(...)` before X30 is clobbered),
rather than inside the generated dispatcher after argument shuffling. Instrument there, keep
indw_total at the dispatcher as the entry-count control, and only then trust per-target numbers.

STATUS OF THE 40: still unknown. Nothing measured so far - neither the earlier 0/33, nor 0/46 with
dead controls, nor this constant-target run - supports calling them dead. The instrument has to be
proven to fire on a known-reached address first.


## D10e: CAPTURE MOVED TO THE EMISSION SITE - STILL A CONSTANT. STOPPING TO BUILD A KNOWN CASE.
Moved the compare-and-increment from inside the generated dispatcher to the br/blr emission site
(translate_cfg.py ~line 333), where target_code is the real guest target before the call clobbers
it. Added indw_tmin/indw_tmax (min/max target seen) so the target RANGE becomes visible without
having to guess a control address. Two things went wrong, in order:

1. FIRST BUILD INVALID: I hand-encoded the min/max compares as 0x82/0x84 (not i64 compare opcodes;
   i64.gt_s is 0x55). build_scene.py did not write the artifact, my script copied the previously
   built (pinned) file, and the probe dutifully reported all zeros against a stale module. Caught it
   only because indw_total also read 0 - a zero-everything run is the signature of "measured nothing".
   Fixed to 0x55 and rebuilt.
2. SECOND BUILD VALID, RESULT STILL CONSTANT:

    phase   presents gameCount indw_total  tmin         tmax         indw_hit
    boot          26        -1     24,921  0x78010028   0x78010028   0
    menu          74        -1     33,305  0x78010028   0x78010028   0
    match        285        36    215,975  0x78010028   0x78010028   0
    played       340        57    307,781  0x78010028   0x78010028   0

307,781 br/blr transfers counted, and the min AND max target are the same constant 0x78010028 -
again a value that occurs nowhere in the .so and is outside every PT_LOAD (as with 0x78010025 at the
dispatcher capture point; the two differ by 3, i.e. adjacent slots). A min==max over 307k samples is
not plausible engine behaviour.

CONCLUSION: the bug is in MY instrumentation encoding, not in the engine and not in the reachability
question. Both capture points disagree with the constants they are supposed to read in the same
characteristic way, which points at how I address/write the exported globals rather than at where I
placed the probe.

STOP RULE I am applying: no more full-session rebuilds until the mechanism is validated on a KNOWN
case. Next step is a minimal fixture, not another probe run:
  - a two-instruction guest function whose only indirect transfer has a compile-time-known target,
  - built with PB_CFG_INDWATCH watching exactly that target,
  - assert indw_total == 1 and indw_<that target> == 1.
Only after that fixture passes is a session-wide zero on the 40 worth anything. Until then the status
of the 40 remains UNKNOWN - no reading so far (0/33, 0/46, or either constant) bears on it.


## D10f: MINIMAL FIXTURE - THE MECHANISM IS VALIDATED. And it exposes how to read the session data.
Built a two-instruction fixture instead of another 8-minute session: guest 0x1000 = `movz x1,#0x1040;
br x1`, guest 0x1040 = `ret`, translated with internal_calls + dense_dispatch + scene_abi, watching
exactly 0x1040 (tools/cover/fx_run.mjs instantiates it in node with env.host_call/yield/memory stubs).

POSITIVE CASE (watch 0x1040, the true target):
    after: indw_total 2, indw_1040 2, tmin 0x1040, tmax 0x1040   -> FX_PASS
NEGATIVE CONTROL (watch 0x2000, which is never targeted):
    after: indw_total 2, indw_2000 absent, tmin 0x1040, tmax 0x1040  -> FX_FAIL (as required)
So: the per-target compare-and-increment DOES fire on a known-reached target, and indw_tmin/tmax
report the true branch target. The instrument is sound in principle.

TWO ARTIFACTS TO CORRECT FOR, both measured here rather than guessed:
1. DOUBLE COUNTING: one `br` produced counter 2. Magnitude is ~2x; presence/absence is unaffected.
   So per-target counters may be read as "was it ever a target", not as an exact call count.
2. indw_first (measured inside the dispatcher) reported 0x1000 - the CALLING function's own start
   address - not the target 0x1040. That is the concrete reason the dispatcher-capture numbers were
   meaningless, and it tells me what local 0 actually holds there.

STILL UNRECONCILED: in the real session run with this same emission-site code, indw_tmin ==
indw_tmax == 0x78010028 over 307,781 transfers, whereas the fixture correctly reports 0x1040.
Same instrument, opposite behaviour, so the difference is in the real module's operand form (the
target register is not where the fixture's is), not in the counter machinery. Until that is
explained, session-wide per-target zeros remain UNUSABLE. Next: run the fixture through the real
module path - pick a br/blr site in libpayback2.so reached early (e.g. inside the boot FDE), watch
its single target, and assert it fires before scaling to the 40.


## D10g: RECONCILED. The per-target channel works in the REAL module; the 40 are never br/blr targets.
Solution to the fixture-vs-session contradiction was to stop watching the addresses I was CURIOUS about
and watch one that MUST fire. Scanned the binary for br/blr sites whose target register holds a
compile-time constant (adrp+add or movz feeding the branch register) and that live in a COVERED
function - a control by construction. Wrote the code to look for:
    bx/br/blr sites cross-referenced with mataddr pairs, restricted to covered owners
Candidates found (tools/cover/gate... see scan output): 0x1b250c br x9 -> 0x38d14c (in fn
0x1b2284, 16,366 insns, covered), 0xeb2a0 blr x8 -> 0x3b2150, 0x31cba4 blr x8 -> 0x24af624
(12 sites), 0xf29e8 blr x8 -> 0x3b112c, and 0x3211c0 blr x9 -> 0x320320.
Watched 8 of those constants PLUS the 40, one clean played session:

    phase   presents gameCount indw_total  indw_3204b4  the 40   tmin/tmax
    boot          26        -1     24,937          10       0     0x78010028
    menu          75        -1     33,133          10       0     0x78010028
    match        315        83    296,621          10       0     0x78010028
    played       389        97    440,003          10       0     0x78010028

RESULTS
1. THE INSTRUMENT IS VALID IN THE REAL MODULE. Control 0x3204b4 - a constant-target blr - fired 10
   times, while 440,003 br/blr transfers were counted. So a zero on a watched address IS meaningful:
   the compare sees real targets, not garbage.
2. The 40 bucket-B functions were NEVER a br/blr target in a full played session. Combined with what
   was already established statically (no bl caller, no adrp+add materialisation under either
   matcher, no R_AARCH64_RELATIVE pointer slot) and dynamically (never entered - they are uncovered),
   this is now four independent lines of evidence pointing the same way.
3. THE EARLIER CONTROLS THAT READ ZERO ARE EXPLAINED. Functions with no bl caller need not be br/blr
   targets at all - they can be entered by a tail `b` into a translated body, or from the host. That
   was a bad control choice, not an instrument failure. Correct control = constant-target branch
   inside a covered function. Recorded so I do not repeat it.
4. indw_tmin/indw_tmax remain UNRELIABLE (constant 0x78010028) - they read local 8, which is not the
   branch target in real functions. The per-target counters do not depend on that path and are valid.
   The min/max feature is therefore withdrawn rather than debugged further; presence/absence per
   address is what the question needs.

STANDING BUCKET FOR THE 40 (update to dispatch99.txt): NOT DEAD-PROVEN, but now "no static referrer
AND never an indirect target in a full played session". The remaining hypotheses are (a) genuinely
dead in the original build, or (b) reached only through a data-driven trigger the port cannot
produce (the same class as the cloud-save merge). Distinguishing them needs a trigger we do not have,
not a better instrument.
