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
