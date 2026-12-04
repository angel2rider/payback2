# Uncovered functions >= 500 instructions, bucketed with evidence

Generated from tools/cover/symbols.json (2,532 real symbols from .symtab/.dynstr),
tools/cover/cover_map.json (function/instruction inventory) and hits_baseline.json
(measured execution set). Names are the engine's own; 'unnamed-engine-body' means no
symbol covers the address, not that the function is unreachable.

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

