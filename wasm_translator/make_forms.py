#!/usr/bin/env python3
"""Build semantic fixtures from real instruction words in libpayback2.so."""
import struct

SO = "../web/engine/libpayback2.so"
b = open(SO, "rb").read()

def word(addr):
    return struct.unpack_from("<I", b, addr)[0]

# LDR/STR q encodings: 0x3dc00000 | Rt | Rn<<5, 0x3d800000 | Rt | Rn<<5
def ldq(rt, rn): return 0x3dc00000 | rt | (rn << 5)
def stq(rt, rn): return 0x3d800000 | rt | (rn << 5)

simd = [
    ldq(1, 0),      # ldr q1, [x0]   input A
    ldq(2, 1),      # ldr q2, [x1]   input B
    ldq(6, 0),      # ldr q6, [x0]   A -> v6 for ushr
    ldq(0, 0),      # ldr q0, [x0]   A -> v0 for cmhi
    ldq(17, 2),     # ldr q17,[x2]   input C
    word(0x122c9c), # ushr v16.4s, v6.4s, #0x18
    stq(16, 1),     # str q16, [x1]  ushr result
    word(0xf0404),  # cmhi v22.16b, v0.16b, v17.16b
    stq(22, 2),     # str q22, [x2]  cmhi mask
    word(0xf3124) | (8 << 5),  # dup v21.4s, w9 (avoid argument regs)
    stq(21, 3),     # str q21, [x3]  splat
    word(0xfba54),  # fmla v2.2s, v1.2s, v3.s[0]
    stq(2, 4),      # str q2,  [x4]  fmla result
    0xd65f03c0,     # ret
]
open("simdops.bin", "wb").write(b"".join(struct.pack("<I", w) for w in simd))

scalar = [
    word(0xffc44),  # csel w1, w1, w16, gt
    word(0xffc54),  # fcsel s23, s1, s25, gt
    word(0xffc6c),  # fcvtzs w17, s23
    word(0xf03fc),  # subs x15, x15, #0x20
    word(0xfba58),  # fmadd s0, s0, s3, s5
    0xd65f03c0,     # ret
]
open("scalarops.bin", "wb").write(b"".join(struct.pack("<I", w) for w in scalar))

# fmov immediate: find the first 'fmov sN, #imm' word in executable .text
import capstone
md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
md.detail = False
for addr in range(0xe45c0, 0x37d480, 4):
    w = word(addr)
    ins = next(md.disasm(w.to_bytes(4, "little"), addr), None)
    if ins and ins.mnemonic == "fmov" and "#" in ins.op_str and ins.op_str.startswith("s"):
        open("fmovimm.bin", "wb").write(struct.pack("<I", w) + struct.pack("<I", 0xd65f03c0))
        print("fmov immediate from", hex(addr), ins.op_str, hex(w))
        break
print("wrote simdops.bin, scalarops.bin, fmovimm.bin")
