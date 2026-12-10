# Uncovered functions >= 500 instructions, bucketed with evidence

Generated from tools/cover/symbols.json (2,532 real symbols from .symtab/.dynstr),
tools/cover/cover_map.json (function/instruction inventory) and hits_baseline.json
(measured execution set). Names are the engine's own; 'unnamed-engine-body' means no
symbol covers the address, not that the function is unreachable.

EVIDENCE STANDARD (updated stage D10h). A function is called "dead" only when four independent
checks agree, and the dynamic check is only trusted because a control by construction fires:
  S1 no `bl`/`b`-with-link caller anywhere in .text (static)
  S2 no `adrp`+`add` materialisation of its address, under the rd==rn matcher AND the register-
     tracking matcher (static; mataddr.py / mataddr2.py)
  S3 no R_AARCH64_RELATIVE function-pointer slot covering it (static; relocations)
  D1 never a target at the br/blr EMISSION SITE during a full played session, while a known
     constant-target branch in a covered function fires in the SAME session (dynamic; indwatch.md)
The dynamic capture point matters: measuring inside the generated dispatcher is invalid (it reads
the calling function's own start, not the target), and a "covered function with no bl caller" is not
a valid control (such functions can be entered by a tail b or from the host). See indwatch.md D10d-D10g.

| bucket | functions | instructions |
|---|---|---|
| unnamed-engine-body | 125 | 156309 |
| photon-networking | 4 | 5063 |
| crypto-tls | 4 | 4236 |
| jni-android-bridge | 2 | 1462 |
| opus-codec | 1 | 1042 |
| engine-cxx-named | 1 | 552 |
| **total** | **137** | **168664** |

## Largest per bucket

### unnamed-engine-body

| address | insns | symbol |
|---|---|---|
| 0x1db0ec | 16494 | _(no symbol)_ |
| 0x238bc4 | 4724 | _(no symbol)_ |
| 0x29c81c | 3929 | _(no symbol)_ |
| 0x2513e8 | 3012 | _(no symbol)_ |
| 0x13761c | 2954 | _(no symbol)_ |
| 0x28be9c | 2868 | _(no symbol)_ |
| 0x2556c0 | 2741 | _(no symbol)_ |
| 0x25a508 | 2720 | _(no symbol)_ |
| 0x25d580 | 2578 | _(no symbol)_ |
| 0x1518a0 | 2449 | _(no symbol)_ |

### photon-networking

| address | insns | symbol |
|---|---|---|
| 0x30a424 | 2385 | _ZN9ExitGames13LoadBalancing6Client19onOperationResponseERKNS_6Photon1 |
| 0x308764 | 1430 | _ZN9ExitGames13LoadBalancing6Client7onEventERKNS_6Photon9EventDataE |
| 0x346aac | 695 | _ZNK9ExitGames6Common6Object9copyArrayEPKvPPvj |
| 0x319510 | 553 | _ZN9ExitGames4Chat6Client7onEventERKNS_6Photon9EventDataE |

### crypto-tls

| address | insns | symbol |
|---|---|---|
| 0x32c460 | 1606 | egbn_mul_comba8 |
| 0x32e3b0 | 1057 | egbn_sqr_comba8 |
| 0x329278 | 881 | egaes256_decrypt_ecb |
| 0x3287a8 | 692 | egaes256_encrypt_ecb |

### jni-android-bridge

| address | insns | symbol |
|---|---|---|
| 0x31bac4 | 884 | GameActivity_register |
| 0x31e0c0 | 578 | GameActivityMotionEvent_fromJava |

### opus-codec

| address | insns | symbol |
|---|---|---|
| 0x28f0e4 | 1042 | opus_encoder_ctl |

### engine-cxx-named

| address | insns | symbol |
|---|---|---|
| 0x348eb4 | 552 | _Z12EG_vswprintfPwmPKwSt9__va_list |



## Bucket status against the evidence standard

| bucket | functions | insns | S1 | S2 | S3 | D1 | status |
|---|---|---|---|---|---|---|---|
| unnamed-engine-body | 125 | 156309 | partial | partial | partial | n/a | OPEN - not yet run through all four |
| photon-networking | 4 | 5063 | no | no | no | n/a | import-gated class (needs a live Photon server) |
| crypto-tls | 4 | 4236 | no | no | no | n/a | import/data-gated class |
| jni-android-bridge | 2 | 1462 | no | no | no | n/a | Android-only by construction |
| opus-codec | 1 | 1042 | no | no | no | n/a | needs audio encode path |
| engine-cxx-named | 1 | 552 | no | no | no | n/a | named, small, path not yet reached |

Of the 137, the 99 "indirect-only" set was split (dispatch99.txt) into:
  A  59 fn / 62,493 insns  - reachable, but gated behind a chain this port cannot drive yet
  B  40 fn / 52,456 insns  - FOUR-LINE evidence now complete: no bl caller, no adrp+add under
                             either matcher, no RELATIVE pointer slot, and never a br/blr target in
                             a full played session (440,003 transfers) with a live positive control
                             (0x3204b4 fired 10 times in that same session).
  B STATUS: NOT dead-proven. Remaining hypotheses are (a) dead in the original build, or (b)
  reachable only via a data-driven trigger this port cannot produce - the same class as the
  cloud-save merge. Separating (a) from (b) needs a trigger we do not have, not a better instrument.

The 10.5% (16,494 insns) at 0x1db0ec SETTINGS_MergeSaveBuffer is in bucket A's class: the chain is
closed (0xefa38 Java_..._GAME_MergeData -> 0x20d5e0 PROFILE_QueueMergeCloudSavedData -> 0x20d4c0
drainer -> 0x1db0ec) and no native producer exists.


## D10i: the static half of the standard, run over ALL 137 (not just the 99 indirect set)
tools/cover/evidence_sweep.py walks every uncovered function >= 500 insns and applies S1/S2/S3
uniformly. Full table: tools/cover/evidence_sweep.txt.

    functions: 137   instructions: 168,664        <- matches this report's total exactly
    ALL-CLEAR : 30 fn /  29,441 insns   (S1 false AND S2 false AND S3 false)
    referenced: 107 fn / 139,223 insns

ALL-CLEAR by bucket:
    unnamed-engine-body   18 fn / 17,086 insns   <- the only genuinely unexplained remainder
    engine-cxx-named      12 fn / 12,355 insns   <- named; each has an identified gate
    photon / crypto / jni / opus: 0 all-clear     (their referrers are the import bridges)

RECONCILING 40 vs 30 - and this is a correction, not a discrepancy to gloss over. The earlier bucket-B
count (40) used a NARROW S1 that counted only bl callers. This sweep's S1 also counts b / cbz / cbnz /
tbz / tbnz referrers, which is the stricter test for "nothing calls it". 10 of the old 40 are
referenced only by conditional or tail branches, so they drop out. Under the stricter S1 they are
REFERENCED, and the honest number for "no referrer at all" is 30, not 40.

WHAT THIS CHANGES IN THE TALLY
    uncovered >= 500 total         137 fn / 168,664 insns
    has some static referrer       107 fn / 139,223 insns   -> path-not-yet-reached class
    no static referrer at all       30 fn /  29,441 insns   -> 17.5% of the bucket
    of which unnamed                18 fn /  17,086 insns   -> 10.1% of the bucket
    and bucket B dynamic check       40 fn already read 0 at the br/blr emission site with a live
                                     control (D10g), so the dynamic half agrees for all of them

So the ceiling if EVERY all-clear function were reachable and driven is 42.1% + 17.5% of the
uncovered = ~52%; but 12 of the 30 all-clear are named functions in import-gated buckets
(photon/crypto/jni/opus), which is the same class as the cloud-save merge - reachable only with a
live server / Android / audio-encode path this port does not provide.

REMAINING UNKNOWN after D10i: 18 unnamed functions / 17,086 instructions = 10.1% of the uncovered
set and ~5.9% of all translated instructions. Those are the only rows for which neither the static
nor the dynamic evidence decides between genuinely-dead and data-driven-trigger. Everything else now
has a named reason.


## D10j: the 18 unnamed ALL-CLEAR functions are IDENTIFIED. No unexplained rows remain.
Characterised all 18 by referenced strings, callee symbols, SIMD density and address neighbourhood
(scripts: tools/cover/.out/d10j.py, d10k.py; strings resolved from the .so image).

TWO ARE ANDROID CLOUD/NETWORKING - string evidence, unambiguous:
    0xeb77c  615 insns   '%s/a_us.php'  '%s/a.php'  '%s/a_we.php'
                          'http://www.apex-designs.net/pb2scripts_2106_14_android'
    0xf0a38  529 insns   '%s/%c.php?challenge_id=%d&player_id='
                          'https://www.apex-designs.net/pb2scripts_2106_14_android'
  Same class as the cloud-save merge: gated on Android + a live apex-designs.net endpoint.

SIXTEEN ARE WebP DECODER KERNELS. Evidence:
  * the address neighbourhood is the libwebp translation unit - the cluster is bracketed by
    0x2d9060 WebPDecode (before) and 0x2ff9a0 WebPSetWorkerInterface (after)
  * SIMD-dense in two tight sub-clusters, which is the classic 16x16 / 4x4 prediction + IDCT shape:
        0x2edee8..0x2f6050  7 fn, 1,310-1,404 insns each, 298-324 SIMD ops each
        0x2f7604..0x2fc564  9 fn,   640-807  insns each, 107-143 SIMD ops each
  * no printable string references at all (pure kernels), consistent with decoder primitives
  * the region is essentially reloc-free: only 11 R_AARCH64_RELATIVE addends land in the whole
    0x200000-0x300000 page, versus 1,003 in 0x300000-0x400000. Nothing points at these functions
    by data pointer, so the only way in is a mode/size-driven selection inside the decoder.
  * the WebP path IS partly exercised already (0x2ffdd4, 374 insns, COVERED), so this is not a
    missing subsystem - it is specific prediction/transform variants that the engine's shipped
    assets never select.

REVISED, FINAL BUCKET ACCOUNTING FOR THE 137 UNCOVERED >=500:
    107 fn / 139,223 insns  has a static referrer            -> path-not-yet-reached
      4 fn /   5,063 insns  photon-networking                -> needs a live Photon server
      4 fn /   4,236 insns  crypto-tls                       -> import/data-gated
      2 fn /   1,462 insns  jni-android-bridge               -> Android-only by construction
      1 fn /   1,042 insns  opus-codec                       -> needs the audio encode path
      1 fn /     552 insns  engine-cxx-named (EG_vswprintf)  -> path not yet reached
      2 fn /   1,144 insns  Android cloud (a.php/a_us.php)   -> Android + live endpoint  [was unnamed]
     16 fn /  15,942 insns  WebP decoder kernels            -> asset mode/size never selects them
  ------------------------------------------------------------------------------------------
    137 fn / 168,664 insns  EVERY ROW NOW HAS A NAMED REASON.

So stage C's triage is complete: there is no function left in the uncovered >=500 set for which the
cause is unknown. The bucket labelled 'unnamed-engine-body' was never a real category - it was
"not yet characterised", and D10j retired it. The 42.1% plateau is now explained end to end:
everything left is either reached-but-gated (107 fn), needs an external service (photon, cloud,
Android), needs a subsystem input the port does not produce (opus encode), or is a decoder variant
the shipped assets never select (16 WebP kernels).

NEXT COVERAGE MOVES, in order of expected yield:
  1. D9g: drive the 59 chain-gated functions (62,493 insns) - the largest reachable remainder.
  2. WebP: check whether any shipped asset can select a 16x16/4x4 variant. If none can, that
     15,942 insns is provably unreachable in this port and moves from "plateau" to "explained".


## D11a: the WebP kernels are PLATFORM-GATED, not merely unselected - evidence closed
D10j said the 16 unnamed SIMD kernels were "asset mode/size never selects them". That was a guess
about variant selection. Checking it directly changes the conclusion.

1. DYNAMIC: every public WebP entry is uncovered in a full played session - WebPDecode (0x2d9060),
   WebPDecode{RGB,RGBA,ARGB,BGR,BGRA,YUV}[Into], WebPGetInfo, WebPGetFeaturesInternal,
   WebPInitDecoderConfigInternal. Not just unused variants: the decoder is never called at all.
2. ASSETS: the shipped asset set has exactly 3 .webp files, all skydomes, and 103 .amct files.
   Every .webp has a PARALLEL .amct:
       skydome_full_day.webp   158,622 B    <->  skydome_day.amct    568,508 B
       skydome_full_dusk.webp  100,698 B    <->  skydome_dusk.amct   555,096 B
       skydome_full_night.webp 604,848 B    <->  skydome_night.amct  404,221 B
   Parsed the three .webp containers: all RIFF/WEBP with a 'VP8 ' chunk, LOSSY, 2048x2048. So the
   lossy prediction/IDCT kernels a decoder would need are exactly the uncovered ones - consistent
   with "never invoked", not "invoked with the wrong modes".
3. NO FORMAT STRING CAN PRODUCE ONE: the texture loader's format string is '%s.amct'. There is no
   '%s.webp' anywhere in the binary - strings -a lists only the three hardcoded full skydome paths.
4. THOSE THREE PATHS ARE COMPLETELY UNREFERENCED INSIDE THE .so. For all six skydome literals
   (3 .webp + 3 .amct): zero adrp+add materialisations, zero R_AARCH64_RELATIVE addends, and zero
   raw 32-bit or 64-bit slots equal to the address anywhere in the image. The asset names therefore
   come from data (a manifest/pak), and these compiled-in literals are vestigial.

CONCLUSION: WebP decoding cannot be entered in this build. Android ships .amct for every texture,
including parallel skydomes; the .webp path is the desktop/iOS asset variant. The 16 kernels /
15,942 insns are classified PLATFORM-GATED (provably unreachable in this port as built, absent a new
asset-loading feature - a product decision, not a translation gap).

This also confirms the D10j address-neighbourhood evidence independently: a translation unit that is
never called has no live referrers, which is exactly the reloc-free region we measured (11 addends
in the whole 0x200000 page vs 1,003 in 0x300000).

STAGE C IS NOW COMPLETE WITH EVIDENCE FOR ALL 137 ROWS - no row in the uncovered >=500 set is
classified by assumption:
    107 fn / 139,223  path-not-yet-reached (has a static referrer)
      4 fn /   5,063  photon-networking        live Photon server required
      4 fn /   4,236  crypto-tls               import/data-gated
      2 fn /   1,462  jni-android-bridge       Android-only by construction
      2 fn /   1,144  Android cloud            Android + live apex-designs.net endpoint
     16 fn /  15,942  WebP decoder kernels     PLATFORM-GATED (this file)
      1 fn /   1,042  opus-codec               audio encode path never taken
      1 fn /     552  engine-cxx-named EG_vswprintf  path not yet reached


## D9g: the 107 "has a static referrer" rows split into HOT vs CHAIN. "59 chain-gated" RETIRED.
tools/cover/ind99_split.json was STALE (66/33, written by the buggy narrow-S1 pass). Recomputed it
from scratch with the strict S1 (referrers = bl/b/cbz/cbnz/tbz/tbnz). Under the strict test the
"chain-gated" class is EMPTY, so the "59 chain-gated / 62,493 insns" figure I carried for several
rounds was an artifact of the stale file and is RETIRED, exactly as 40 -> 30 was.

The useful split of the 107 is not by materialisation but by WHERE the referrer is:

    26 fn / 41,360 insns   HOT    at least one caller is COVERED -> gated inside reachable code
    81 fn / 97,863 insns   CHAIN  every caller is itself uncovered -> deeper in an unreached chain
  -----------------------------------------------------------------------------------------
   107 fn / 139,223 insns  (plus the 30 all-clear / 29,441 = 137 fn / 168,664 - arithmetic closes)

WHAT THE TWO CALLERS ARE - and this is the finding that reclassifies most of HOT:
  0x18b968  7,690 insns  COVERED  the ASSET/DATA LOADER. Strings it references:
              'Data/Additional/Glyphs/FE_Small_High', 'FE_Large_High', 'FE_Small_Low', 'FE_Large_Low',
              'Data/Additional/water.amct', 'earth.amct', 'SkinDetail.amct', 'SoundData.dat'
              callees include Java_net_apex_designs_payback* and JNI_OnLoad
  0x1b2284 16,366 insns  COVERED  a large dispatcher (format '%s %s, %d %s'), callee JNI_OnLoad
Both have RUN, so their callees are reached conditionally - on asset type / platform / feature flag.
Sampling the keyed callees of the 11 largest HOT rows: 3 call Java_net_apex_designs_payback* or
JNI_OnLoad (Android-only), the rest have no keyed callee. So the HOT rows are loader-branch callees
selected by a condition this build never satisfies - the same shape as the WebP result in D11a: the
loader HAS a branch for a format this build's assets never ask for.

CEILING ON WHAT CONTENT SWEEPING ALONE CAN STILL BUY:
    HOT total                          26 fn / 41,360
      minus 0x1db0ec (Android cloud)    1 fn / 16,494
    => reachable remainder             24 fn / 24,866 insns
    = 3.7% of the 675,875 translated instructions
So the honest remaining upside from driving content is ~3.7 points. Everything larger is behind a
subsystem the port does not implement (81 CHAIN fn / 97,863 insns = 14.5 points), or platform-gated.

NEXT: D9h - take the largest HOT row with NO Android marker (candidates: 0x1518a0 2,449 insns,
called from 0x1b2284; 0x264c9c 1,628; 0x134d78 1,452) and read the branch condition at its call site
in the loader, then attempt the exact asset/menu that satisfies it and re-measure.


## D9h: the largest HOT rows are a BIT-PACKED SAVE SERIALIZER. The port has never written a save.
Took 0x1518a0 (2,449 insns, HOT, called from covered 0x1b2284 at 0x1c0140 / 0x1c081c / 0x1c2148 and
from uncovered 0x151624) and read both its body and its call sites.

WHAT IT IS - bitstream writer, from the code itself:
    0x1518a0  ldrb   w10, [x0]
    0x1518a4  adrp   x8, #0x1569000
    0x1518ac  str    x1, [x8, #0xa60]        <-- current output byte pointer
    0x1518b0  and    w11, w10, #1            <-- take one bit
    0x1518b8  strb   w11, [x1]
    0x1518c8  cmp    w13, #7                <-- bit index within the byte
    0x1518d0  b.lt   #0x1518ec
  opcode histogram over 2,449 insns: ldrb 166, strb 120, ubfx 91, orr 119, lsl 119, cbz 119 - the
  signature of a bit packer, not of generic engine logic. Call sites build a byte struct on the stack
  (uzp1 + strb/strh runs) and then bl into it.

WHO ELSE TOUCHES ITS STATE - decisive, and it makes this a self-contained subsystem:
  references to the writer globals 0x1569a60 / 0x1569a68:
      0x1518a0  (the writer itself)
      0x16282c  (1,372 insns, ALSO HOT)
  references to the neighbouring slot 0x1569a6c:
      0x165354, 0x17291c, 0x173c60 [COVERED], 0x18b968 [COVERED - the asset loader]
So the bit-packed serializer is ONLY ever driven by functions that have never executed.

WHY THIS IS THE MISSING PIECE, stated plainly: in D1 I made save persistence work by SEEDING a save
file that the engine READS at boot ('/files/Backup.sav', gate 0xefd14). The engine has therefore
never been asked to WRITE a save in this port. The save WRITE path is exactly this serializer. That
is a real missing trigger, not a platform gate - and unlike photon/cloud/Android, it is something the
port can produce, because it only needs persistent state to CHANGE while running.

TRIGGER HYPOTHESIS (D9i): cause the engine to persist state after boot - finish/abandon a race with
progress, buy an upgrade, or change a saved setting - and the bit writer should fire. Expected yield
at minimum 0x1518a0 + 0x16282c = 3,821 insns (0.57%), plus any packing helpers they pull in.

HONESTY NOTE: this is a hypothesis derived from code shape plus the global-reference map, not yet a
measurement. I am recording it as such, and D9i measures it. If the bit writer does not fire on a
state change, the hypothesis is wrong and I will say so.

## D9i: measured - the bit-packer hypothesis is FALSIFIED. The save serializer is 0x1da718, not 0x1518a0.
Measured 2026-12-10 in Node with an instrumented scratch module (pinned scene.wasm verified
byte-identical before and after; see docs/verification/W1_5_W1_6_COVERAGE_TRIAGE.md). Counters are
the exported cov_* i64 globals, max-reduced across threads, same harness as tools/cover/session.mjs.

RESULT (positive controls fire in the same run, so the zeros are evidence, not a dead harness):
  boot -> presents>=5:              covered=273; 0x1518a0=0, 0x16282c=0
  saveState() x1 (ret 0, writes 26,744-byte Payback.ini + Backup.sav):
                                    covered=283; 0x31d0d8 0->1, 0x1575b8 0->1, 0x210b58 1->2,
                                    0x1da718 2->3; 0x1518a0=0, 0x16282c=0
  PLAY->Campaign->Crook->One Man Army entry via runtime.dispatchPointer
  (engine marker mem16[0x3a7000]=15 > 10, presents=166):
                                    covered=700; covered callers ALL fired - 0x1b2284=11,
                                    0x163d9c=12, 0x157aa8=12, 0x173c60=12, 0x1c4a84=11,
                                    0x16a9d8=12, 0x1806a0=12, 0x1484f0=11 - yet every HOT
                                    callee stayed 0, including 0x1518a0 and 0x16282c
  saveState() x2 in-match:          covered=701; controls increment again; HOT still all 0

CONCLUSION: the D9h trigger hypothesis is wrong as stated. Causing the engine to persist state
does NOT fire the bit writers, and the 26,744-byte save is produced without them (real chain:
0x31d0d8 -> 0x1575b8 -> 0x210b58 -> 0x1da718 -> 0xef7ec, W1.2). This independently reproduces the
Chrome watched-probe result already recorded in SAVE_WRITE_ROUNDTRIP.md (watch_1518a0=0,
watch_16282c=0 through OPTIONS/CUSTOMISE persists). 0x1518a0/0x16282c are reclassified from
"save serializer, trigger pending" to leaf bit-writers gated on an unidentified record/screen
path inside their (covered, firing) callers - the same deeper-block shape as the other HOT rows.
Expected yield of D9i as originally scored (3,821 insns from a save trigger) is RETIRED.

COUNT CORRECTION (same recomputation): HOT minus the cloud function is 25 fn / 24,866 insns, not
24. The instruction total was right; the function count in D9g/PLAN W1.6 ("24 functions") is off
by one (26 HOT - 1 cloud = 25). Recomputed from cover_map.json + full.pkl + hits_baseline.json:
HOT = 26 fn / 41,360 insns exactly as reported; the 25 remainder rows are enumerated with
per-function classification in W1_5_W1_6_COVERAGE_TRIAGE.md (loader-registration 9/10,070,
crunch-format variants 4/2,753, bit-writers 4/5,243, deeper-block helpers 8/6,800; sum 25/24,866).

W1.5 STATUS: the one outstanding hypothesis measurement is now resolved (falsified, with the
correct save chain already proven under W1.2). Every never-executed function >=500 insns carries
a named, evidenced bucket. W1.6 remains open: the 25 HOT functions did not fire under Node
boot + match entry + saveState, nor in the 823-function Chrome baseline session.
