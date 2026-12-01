#!/usr/bin/env python3
"""Focused semantic spot-checks for scene_fp (FCMP NaN flags, FCVTZS, FMOV).

Encodings come from real libpayback2.so instructions, so the wasm validated is
exactly what the compiler emits.  Expected values were measured natively on
the arm64 host (Apple M2):

    fcmp 1,2 -> NZCV=8 ; fcmp 2,1 -> 2 ; fcmp 1,1 -> 6 ; fcmp NaN,x -> 3
    fcvtzs w,1e30 -> 0x7fffffff ; fmov w,s -> raw f32 bits

Run: python3 validate_scene_fp_sem.py
"""
import json
import os
import struct
import subprocess
import sys
import tempfile

import capstone

import translate as T
import scene_fp as S
import scene_scalar as SC

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.join(tempfile.gettempdir(), "scene_fp_sem")
os.makedirs(TMP, exist_ok=True)
SO = os.path.join(HERE, "..", "web", "engine", "libpayback2.so")
MD = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
MD.detail = True
MD.skipdata = True


def f32bits(f):
    return struct.unpack("<I", struct.pack("<f", f))[0]


def f64bits(f):
    return struct.unpack("<Q", struct.pack("<d", f))[0]


_INSN_CACHE = None


def _index_elf():
    """One pass over the ELF; every find_instruction() hits this cache."""
    global _INSN_CACHE
    if _INSN_CACHE is None:
        idx = {}
        for base, blob in T.load_segments(SO):
            for ins in MD.disasm(blob, base):
                if ins.id == 0:
                    continue
                idx.setdefault((ins.mnemonic, ins.op_str),
                               struct.unpack("<I", blob[ins.address - base:
                                                         ins.address - base + 4])[0])
        _INSN_CACHE = idx
    return _INSN_CACHE


def find_instruction(mnemonic, op_str):
    word = _index_elf().get((mnemonic, op_str))
    if word is None:
        raise SystemExit("no ELF instruction %s %s" % (mnemonic, op_str))
    return word


def sized(b):
    return T.uLeb(len(b)) + bytes(b)


NSET = 32  # setv0..setv31


def build(codes):
    types = T.section(1, T.vec([
        b"\x60\x02\x7e\x7e\x00",     # setvN(lo, hi)
        b"\x60\x01\x7f\x01\x7e",     # getv(reg) -> i64
        b"\x60\x00\x00",             # tests
        b"\x60\x01\x7e\x00",       # setgN(lo)
    ]))
    funcs = [0] * NSET + [1] + [2] * len(codes) + [3] * NSET
    fsec = T.section(3, T.vec([T.uLeb(x) for x in funcs]))
    mem = T.section(5, T.vec([b"\x00\x02"]))
    gl = T.section(6, T.vec(
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(32)] +
        [b"\x7d\x01" + bytes([0x43]) + b"\x00\x00\x00\x00" + bytes([T.END]) for _ in range(32)] +
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(4)] +
        [b"\x7b\x01" + bytes([0xfd, 0x0c]) + bytes(16) + bytes([T.END]) for _ in range(32)] +
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(8)]))
    exports = []
    for r in range(NSET):
        nm = ("setv%d" % r).encode()
        exports.append(bytes([len(nm)]) + nm + b"\x00" + T.uLeb(r))
    exports.append(b"\x04getv\x00" + T.uLeb(NSET))
    for i in (0, 1, 2, 3):
        nm = ("flag%d" % (64 + i)).encode()
        exports.append(bytes([len(nm)]) + nm + b"\x03" + T.uLeb(64 + i))
    for r in range(32):
        nm = ("g%d" % r).encode()
        exports.append(bytes([len(nm)]) + nm + b"\x03" + T.uLeb(r))
    for i, _ in enumerate(codes):
        nm = ("t%d" % i).encode()
        exports.append(bytes([len(nm)]) + nm + b"\x00" + T.uLeb(NSET + 1 + i))
    for r in range(NSET):
        nm = ("setg%d" % r).encode()
        exports.append(bytes([len(nm)]) + nm + b"\x00" +
                       T.uLeb(NSET + 1 + len(codes) + r))
    exp = T.section(7, T.vec(exports))
    bodies = []
    for r in range(NSET):
        b = bytearray(T.uLeb(0))
        b += (bytes([0x41]) + T.sLeb(0x10000) + bytes([0x20, 0, 0x37, 0x03, 0]) +
              bytes([0x41]) + T.sLeb(0x10008) + bytes([0x20, 1, 0x37, 0x03, 0]) +
              bytes([0x41]) + T.sLeb(0x10000) + bytes([0xfd, 0x00, 4, 0]) +
              bytes([0x24, 68 + r, T.END]))
        bodies.append(sized(b))
    b = bytearray(T.uLeb(0))
    b += (bytes([0x20, 0, 0x41, 16, 0x6c]) +
          bytes([0x41]) + T.sLeb(0x10000) + bytes([0x6a]) +
          bytes([0xfd, 0x00, 4, 0, 0x1a]) +
          bytes([0x41]) + T.sLeb(0x10000) + bytes([0x29, 0x03, 0, T.END]))
    bodies.append(sized(b))
    for c in codes:
        bodies.append(sized(b"\x00" + c + bytes([T.END])))
    for r in range(NSET):
        bodies.append(sized(bytes([0x00, 0x20, 0, 0x24, r, T.END])))
    code = T.section(10, T.vec(bodies))
    return (b"\x00asm\x01\x00\x00\x00" + types + fsec + mem + gl + exp + code)


def run_js(mod, lines):
    path = os.path.join(TMP, "scene_fp_sem_%d.wasm" % os.getpid())
    open(path, "wb").write(mod)
    js = ("const m=new WebAssembly.Module(require('fs').readFileSync(%r));\n"
          "const i=new WebAssembly.Instance(m,{}).exports;\nconst o=[];\n%s\n"
          "console.log(JSON.stringify(o));\n" % (path, "\n".join(lines)))
    r = subprocess.run(["node", "-e", js], capture_output=True, text=True, timeout=60)
    if r.returncode:
        raise RuntimeError(r.stderr)
    return json.loads(r.stdout.strip())


def main():
    specs = [
        # Regression: `mov sN, vM.s[k]` must extract element k into the low
        # 32 bits of the aliased v128 bank entry and zero bits 32..127.
        # scene_fp._vec_move previously did a whole Vn -> Vd copy here.
        # Live block at 0x27c97c (integrator in f_27b8c0).
        # Exact real encodings: 0x27c97c is mov s16,v0.s[1] (0x5e0c0410).
        # Nonzero high 64 must be discarded; raw bit patterns distinguish
        # integer lane copies from FP conversions.
        ("mov_s_lane1_live", None, [("mov", "s16, v0.s[1]", 0x5e0c0410)],
         [(0, 0xdeadbeef41100000, 0xfedcba9876543210)],
         "vector16", ["00000000deadbeef", "0000000000000000"]),
        ("mov_s_lane0", None, [("mov", "s16, v0.s[0]", 0x5e040410)],
         [(0, 0xdeadbeef41100000, 0xfedcba9876543210)],
         "vector16", ["0000000041100000", "0000000000000000"]),
        ("mov_s_upper_alias", None, [("mov", "s16, v16.s[3]", 0x5e1c0610)],
         [(16, f32bits(2.0) | f32bits(3.0) << 32, f32bits(4.0) | f32bits(9.0) << 32)],
         "vector16", ["0000000041100000", "0000000000000000"]),
        ("mov_d1_upper", None, [("mov", "d1, v0.d[1]", 0x5e180401)],
         [(0, 0x0807060504030201, 0x100f0e0d0c0b0a09)],
         "vector1", ["100f0e0d0c0b0a09", "0000000000000000"]),
        ("mov_b1", None, [("mov", "b16, v0.b[1]", 0x5e030410)],
         [(0, 0x0807060504030201, 0x100f0e0d0c0b0a09)],
         "vector16", ["0000000000000002", "0000000000000000"]),
        ("mov_h1", None, [("mov", "h16, v0.h[1]", 0x5e060410)],
         [(0, 0x0807060504030201, 0x100f0e0d0c0b0a09)],
         "vector16", ["0000000000000403", "0000000000000000"]),
        # Preserved forms: vector-to-vector copy, GPR lane extract, vector insert.
        ("mov_vec_copy", None, [("mov", "v1.16b, v0.16b")],
         [(0, 0x0807060504030201, 0x100f0e0d0c0b0a09)],
         "vector1", ["0807060504030201", "100f0e0d0c0b0a09"]),
        ("mov_gpr_lane", None, [("mov", "w8, v0.s[1]")],
         [(0, f32bits(2.0) | f32bits(9.0) << 32, 0)], "g8", [f32bits(9.0)]),
        ("mov_vec_insert", None, [("mov", "v4.b[0], w20")],
         [(4, 0x1122334455667788, 0x99aabbccddeeff00), (20, 0x5a, "g")],
         "vector4", ["112233445566775a", "99aabbccddeeff00"]),
        ("fcmp_lt", "fcmp", "s0, s1", [(0, f32bits(1.0)), (1, f32bits(2.0))], "nzcv", [1, 0, 0, 0]),
        ("fcmp_gt", "fcmp", "s0, s1", [(0, f32bits(2.0)), (1, f32bits(1.0))], "nzcv", [0, 0, 1, 0]),
        ("fcmp_eq", "fcmp", "s0, s1", [(0, f32bits(2.0)), (1, f32bits(2.0))], "nzcv", [0, 1, 1, 0]),
        ("fcmp_nan", "fcmp", "s0, s1", [(0, f32bits(float("nan"))), (1, f32bits(1.0))], "nzcv", [0, 0, 1, 1]),
        ("fcvtzs_sat", "fcvtzs", "w9, s0", [(0, f32bits(1e30))], "g9", [0x7fffffff]),
        ("fmov_ws", "fmov", "w8, s0", [(0, f32bits(1.5))], "g8", [f32bits(1.5)]),
        # fccmp: cond true uses FCMP flags, false loads #nzcv exactly.
        ("fccmp_true", "fccmp", "s1, s0, #8, mi",
         [(0, f32bits(1.0)), (1, f32bits(2.0))], "nzcv", [0, 0, 1, 0], "Nprior"),
        ("fccmp_false", "fccmp", "s1, s0, #8, mi",
         [(0, f32bits(1.0)), (1, f32bits(2.0))], "nzcv", [1, 0, 0, 0]),
        ("fccmp_nan_true", "fccmp", "s1, s0, #8, mi",
         [(0, f32bits(float("nan"))), (1, f32bits(1.0))], "nzcv", [0, 0, 1, 1], "Nprior"),
        ("fccmp_false_5", "fccmp", "s24, s29, #5, nv",
         [(24, f32bits(1.0)), (29, f32bits(2.0))], "nzcv", [0, 1, 0, 1]),
        # Real-PC SCVTF/FCVTZS chains from the glViewport path (0xeb408..0xeb488),
        # the FP-destination FCVTZS alias (0x16044), and signed/unsigned/scaled
        # GPR forms from the same ELF.
        ("scvtf_i32pos", None,
         [("scvtf", "s8, s1"), ("fmov", "w2, s8")],
         [(1, 1920)], "g2", [f32bits(1920.0)]),
        ("scvtf_i32neg", None,
         [("scvtf", "s8, s1"), ("fmov", "w2, s8")],
         [(1, (-200) & 0xffffffff)], "g2", [f32bits(-200.0)]),
        ("viewport_chain", None,
         [("scvtf", "s8, s1"), ("scvtf", "s9, s2"),
          ("fcvtzs", "w2, s9"), ("fcvtzs", "w3, s8")],
         [(1, 1920), (2, 1080)], "gpair", [1080, 1920]),
        ("fcvtzs_fp_dst", None,
         [("fcvtzs", "s1, s30"), ("fmov", "w2, s1")],
         [(30, f32bits(1080.0))], "g2", [1080]),
        ("fcvtzs_fp_dst_neg", None,
         [("fcvtzs", "s1, s30"), ("fmov", "w2, s1")],
         [(30, f32bits(-1080.0))], "g2", [(-1080) & 0xffffffff]),
        ("fcvtzs_gpr", None, [("fcvtzs", "w2, s9")],
         [(9, f32bits(1080.0))], "g2", [1080]),
        ("scvtf_scaled_signed", None,
         [("scvtf", "s0, w12, #7"), ("fmov", "w2, s0")],
         [(12, 1000, "g")], "g2", [f32bits(1000.0 / 128)]),
        ("ucvtf_unsigned", None,
         [("ucvtf", "s0, w25"), ("fmov", "w2, s0")],
         [(25, 0xffffffff, "g")], "g2", [f32bits(float(0xffffffff))]),
        # Live texture-load / glyph-render / fmodf-following traps.
        ("frintm_neg", None,
         [("frintm", "s0, s0"), ("fmov", "w2, s0")],
         [(0, f32bits(-1.5))], "g2", [f32bits(-2.0)]),
        ("frintz_neg", None,
         [("frintz", "s1, s1"), ("fmov", "w2, s1")],
         [(1, f32bits(-1.5))], "g2", [f32bits(-1.0)]),
        ("bic_imm_lsl8", None,
         [("bic", "v7.4s, #0xff, lsl #8"), ("fmov", "w9, s7")],
         [(7, 0x0000ff00)], "g9", [0]),
        ("bic_imm_no_shift", None,
         [("bic", "v7.4s, #0xff"), ("fmov", "w9, s7")],
         [(7, 0xffffffff)], "g9", [0xffffff00]),
        # Live game-thread fault after sincosf: 0x280aa0 fabd s0,s0,s1.
        ("fabd_live_pc", None,
         [("fabd", "s0, s0, s1"), ("fmov", "w8, s0")],
         [(0, f32bits(1.0)), (1, f32bits(3.0))], "g8", [f32bits(2.0)]),
        ("fabd_negative", None,
         [("fabd", "s0, s0, s1"), ("fmov", "w8, s0")],
         [(0, f32bits(-3.0)), (1, f32bits(1.0))], "g8", [f32bits(4.0)]),
        # The second lane distinguishes subtraction from a valid SIMD division.
        ("fabd_vector", None,
         [("fabd", "v0.2s, v0.2s, v4.2s"), ("mov", "w8, v0.s[1]")],
         [(0, f32bits(9.0) << 32 | f32bits(4.0)),
          (4, f32bits(3.0) << 32 | f32bits(2.0))], "g8", [f32bits(6.0)]),
        # Live post-powf fault: 0x1d7294 shadd v1.2s,v2.2s,v4.2s.
        ("shadd_live_pc", None,
         [("shadd", "v1.2s, v2.2s, v4.2s"), ("fmov", "w5, s1")],
         [(2, 3), (4, 5)], "g5", [4]),
        ("shadd_negative", None,
         [("shadd", "v1.2s, v2.2s, v4.2s"), ("fmov", "w5, s1")],
         [(2, 0xfffffffd), (4, 0xfffffffc)], "g5", [4294967292]),
        ("shadd_max_edge", None,
         [("shadd", "v1.2s, v2.2s, v4.2s"), ("fmov", "w5, s1")],
         [(2, 0x7fffffff), (4, 0x7fffffff)], "g5", [0x7fffffff]),
        ("uhadd_max_edge", None,
         [("uhadd", "v0.16b, v0.16b, v1.16b"), ("fmov", "w8, s0")],
         [(0, 0xffffffff), (1, 0xffffffff)], "g8", [0xffffffff]),
        ("urhadd_rounding", None,
         [("urhadd", "v0.8b, v0.8b, v2.8b"), ("fmov", "w8, s0")],
         [(0, 255), (2, 0)], "g8", [128]),
        # Live worker fault 0x260bd0 after addw2 warnings, plus 0x126410
        # capture/downsample widening and narrow-shift forms.
        ("uaddw2_live", None,
         [("uaddw2", "v20.4s, v21.4s, v0.8h"), ("fmov", "w11, s20")],
         [(21, 5), (0, 0, 250)], "g11", [255]),
        ("uaddl_edge", None,
         [("uaddl", "v0.8h, v1.8b, v0.8b"), ("fmov", "w8, s0")],
         [(1, 0xff), (0, 0xff)], "g8", [510]),
        ("shrn_edge", None,
         [("shrn", "v5.8b, v0.8h, #2"), ("fmov", "w9, s5")],
         [(0, 0x7fff)], "g9", [255]),
        # The accumulator after the live MLA at 0x26372c shifts without rounding.
        ("usra_live", None,
         [("usra", "v0.2s, v3.2s, #8"), ("fmov", "w8, s0")],
         [(0, 5), (3, 0xff80)], "g8", [260]),
        ("ssra_negative", None,
         [("ssra", "v1.2s, v0.2s, #8"), ("fmov", "w8, s1")],
         [(1, 5), (0, 0xfffffeff)], "g8", [3]),
        ("srshr_negative", None,
         [("srshr", "v21.16b, v19.16b, #1"), ("fmov", "w10, s21")],
         [(19, 0xfd)], "g10", [0xff]),
        ("srsra_negative", None,
         [("srsra", "v2.8h, v6.8h, #3"), ("fmov", "w8, s2")],
         [(2, 100), (6, 0xfff4)], "g8", [99]),
        ("fmsub_order", None,
         [("fmsub", "s1, s0, s11, s1"), ("fmov", "w8, s1")],
         [(0, f32bits(2)), (11, f32bits(3)), (1, f32bits(5))], "g8", [f32bits(-1)]),
        # In the loading projection's rotation builder (0x1a5fcc).
        ("fnmsub_rotation", None,
         [("fnmsub", "s16, s3, s9, s4"), ("fmov", "w8, s16")],
         [(3, 0), (9, 0), (4, f32bits(-1))], "g8", [f32bits(1)]),
        # Live game-thread MLA and by-lane integer multiply-add with overflow.
        ("mla_live", None,
         [("mla", "v3.2s, v1.2s, v0.2s"), ("fmov", "w9, s3")],
         [(3, 0xffffffff), (1, 2), (0, 3)], "g9", [5]),
        # Authentic by-lane forms, with lane0 deliberately different from the
        # selected lane so ignoring the lane selector fails the differential.
        ("mla_by_lane", None,
         [("mla", "v3.4s, v5.4s, v0.s[2]"), ("fmov", "w9, s3")],
         [(3, 1), (5, 2), (0, 3, 5)], "g9", [11]),       # 1 + 2*5, not 1 + 2*3
        ("mul_by_lane", None,
         [("mul", "v2.4s, v3.4s, v2.s[1]"), ("fmov", "w8, s2")],
         [(3, 4), (2, 9 | (6 << 32))], "g8", [24]),       # 4*6, not 4*9
        ("mls_overflow", None,
         [("mls", "v0.8h, v8.8h, v3.h[0]"), ("fmov", "w8, s0")],
         [(0, 1), (8, 2), (3, 3)], "g8", [0xfffb]),
        # Narrow shuffles: inactive high halves must never be consumed.
        ("uzp1_narrow_h", None,
         [("uzp1", "v2.4h, v2.4h, v3.4h"), ("fmov", "x28, d2")],
         [(2, 0x0004000300020001, 0xdeaddeaddeaddead),
          (3, 0x0008000700060005, 0)], "gbig28", "0007000500030001"),
        ("ext_narrow_8b", None,
         [("ext", "v1.8b, v4.8b, v21.8b, #4"), ("fmov", "x15, d1")],
         [(4, 0x0706050403020100, 0xaaaaaaaaaaaaaaaa),
          (21, 0x0f0e0d0c0b0a0908, 0xbbbbbbbbbbbbbbbb)],
         "gbig15", "0b0a090807060504"),
        # Live 0x123158 vector f64 -> i64 conversion (saturation/NaN).
        ("fcvtzs_v2d_sat", None,
         [("fcvtzs", "v1.2d, v1.2d"), ("fmov", "x15, d1")],
         [(1, struct.unpack("<Q", struct.pack("<d", 1e30))[0],
           0x7ff8000000000000)], "gbig15", "7fffffffffffffff"),
        ("fcvtzs_v2d_neg", None,
         [("fcvtzs", "v1.2d, v1.2d"), ("fmov", "x15, d1")],
         [(1, struct.unpack("<Q", struct.pack("<d", -1e30))[0], 0)],
         "gbig15", "8000000000000000"),
        # Fixed-point .4s and high-lane / high-half conversion register values.
        ("fcvtzs_fbits_4s", None,
         [("fcvtzs", "v0.4s, v0.4s, #0x10"), ("fmov", "w8, s0")],
         [(0, f32bits(1.5))], "g8", [98304]),
        ("fcvtzs_v2d_high_nan", None,
         [("fcvtzs", "v1.2d, v1.2d"), ("mov", "x10, v1.d[1]")],
         [(1, f64bits(1e30), 0x7ff8000000000000)], "gbig10", "0000000000000000"),
        ("fcvtn2_high_retain", None,
         [("fcvtn2", "v1.4s, v0.2d"), ("fmov", "x15, d1"),
          ("mov", "x10, v1.d[1]")],
         [(1, (f32bits(10.0) << 32) | f32bits(9.0), 0xdeadbeefdeadbeef),
          (0, f64bits(1.5), f64bits(-2.5))],
         "gbigpair15_10", ["4120000041100000", "c02000003fc00000"]),
        ("fcvtl2_high", None,
         [("fcvtl2", "v1.2d, v0.4s"), ("fmov", "x15, d1"),
          ("mov", "x10, v1.d[1]")],
         [(0, 0xdeadbeefdeadbeef,
           (f32bits(-2.5) << 32) | f32bits(1.5))],
         "gbigpair15_10", ["3ff8000000000000", "c004000000000000"]),
        # Live same-FDE ORR immediate with four distinct lanes.
        ("orr_imm_lanes", None,
         [("orr", "v7.4s, #1"), ("fmov", "w9, s7"),
          ("mov", "w14, v7.s[1]"), ("mov", "w16, v7.s[2]"),
          ("mov", "w13, v7.s[3]")],
         [(7, 0x0000000100000000, 0x0000000300000002)],
         "gquad9_14_16_13", [1, 1, 3, 3]),
        # Bit-select argument order with distinct mask/data bytes.
        ("bsl_order", None,
         [("bsl", "v0.16b, v23.16b, v22.16b"), ("fmov", "x11, d0")],
         [(0, 0x1111111111111111), (23, 0xaaaaaaaaaaaaaaaa),
          (22, 0x5555555555555555)], "gbig11", "4444444444444444"),
        ("bit_order", None,
         [("bit", "v0.16b, v5.16b, v6.16b"), ("fmov", "x11, d0")],
         [(0, 0x1111111111111111), (5, 0xaaaaaaaaaaaaaaaa),
          (6, 0x5555555555555555)], "gbig11", "0000000000000000"),
        ("bif_order", None,
         [("bif", "v0.16b, v1.16b, v3.16b"), ("fmov", "x11, d0")],
         [(0, 0x1111111111111111), (1, 0xaaaaaaaaaaaaaaaa),
          (3, 0x5555555555555555)], "gbig11", "bbbbbbbbbbbbbbbb"),
        # TBL: brace-scoped tables, out-of-range indices (0xff) zero.
        ("tbl_single_range", None,
         [("tbl", "v13.16b, {v1.16b}, v5.16b"), ("fmov", "x0, d13")],
         [(1, 0x0706050403020100, 0x0f0e0d0c0b0a0908),
          (5, 0x03ff201f100f0500, 0x07281808c8211101)],
         "gbig0", "03000000000f0500"),
        ("tbl_two_tables", None,
         [("tbl", "v13.16b, {v2.16b, v3.16b}, v5.16b"), ("fmov", "x0, d13")],
         [(2, 0x0706050403020100, 0x0f0e0d0c0b0a0908),
          (3, 0x1716151413121110, 0x1f1e1d1c1b1a1918),
          (5, 0x03ff201f100f0500, 0x07281808c8211101)],
         "gbig0", "0300001f100f0500"),
        # FreeObject tail: plain X MUL must use 64-bit operands (0x1cf640),
        # W MUL stays 32-bit, and the long UMADDL stays 32-bit-sourced.
        ("mul_x_high", None,
         [("mul", "x11, x19, x10")],
         [(19, 0x1a42a68, "g"), (10, 0x04e9159b2bddf437, "g")],
         "gbig11", "aed03460e6783c58"),
        ("mul_w_low", None,
         [("mul", "w13, w13, w8")],
         [(13, 0x1a42a68, "g"), (8, 0x04e9159b2bddf437, "g")],
         "gbig13", "00000000e6783c58"),
        ("umaddl_long", None,
         [("umaddl", "x9, w8, w10, x9")],
         [(8, 18, "g"), (10, 0x1870, "g"), (9, 0x1a27288, "g")],
         "gbig9", "0000000001a42a68"),
        # The Brawl loader converts signed halfwords to saturated pixels.
        # Check both halves of the destination, including in-place narrowing.
        ("sqxtun_brawl", "sqxtun", "v0.8b, v0.8h",
         [(0, 0x007f0000ffff8000, 0x7fff010000ff0080)],
         "vector0", ["ffffff807f000000", "0000000000000000"]),
        ("sqxtun2_high", "sqxtun2", "v16.16b, v2.8h",
         [(2, 0x007f0000ffff8000, 0x7fff010000ff0080),
          (16, 0x0807060504030201, 0xf8f7f6f5f4f3f2f1)],
         "vector16", ["0807060504030201", "ffffff807f000000"]),
        ("sqshrun_signed", "sqshrun", "v16.8b, v7.8h, #6",
         [(7, 0x0040003fffff8000, 0x7fff40003fff0080)],
         "vector16", ["ffffff0201000000", "0000000000000000"]),
        ("sqrshrn_signed_round", "sqrshrn", "v22.8b, v19.8h, #7",
         [(19, 0x0040003fffbfffc0, 0x7fff3fbfc0408000)],
         "vector22", ["7f7f81800100ff00", "0000000000000000"]),
        ("sqrshrn2_high", "sqrshrn2", "v22.16b, v21.8h, #7",
         [(21, 0x0040003fffbfffc0, 0x7fff3fbfc0408000),
          (22, 0x0807060504030201, 0xf8f7f6f5f4f3f2f1)],
         "vector22", ["0807060504030201", "7f7f81800100ff00"]),
        # Live 0x2de198 sqdmulh v5.8h,v4.8h,v0.8h (native: 1000*1000 -> 30).
        ("sqdmulh_live", None,
         [("sqdmulh", "v5.8h, v4.8h, v0.8h"), ("umov", "w1, v5.h[0]")],
         [(4, 1000), (0, 1000)], "g1", [30]),
        ("sqdmulh_negative", None,
         [("sqdmulh", "v5.8h, v4.8h, v0.8h"), ("umov", "w1, v5.h[0]")],
         [(4, 1000), (0, 0xfffffc18)], "g1", [65505]),
        ("sqdmulh_saturate", None,
         [("sqdmulh", "v5.8h, v4.8h, v0.8h"), ("umov", "w1, v5.h[0]")],
         [(4, 0x8000), (0, 0x8000)], "g1", [32767]),
        ("sqdmulh_by_lane", None,
         [("sqdmulh", "v16.8h, v6.8h, v4.h[2]"), ("umov", "w2, v16.h[0]")],
         [(6, 1000), (4, 1000 << 32)], "g2", [30]),
        # Live 0x2e086c pairwise widening add, with 8-bit overflow carried
        # into 16-bit lanes (native sums above).
        ("uaddlp_live", None,
         [("uaddlp", "v0.4h, v0.8b"), ("umov", "w15, v0.h[0]"),
          ("umov", "w16, v0.h[1]")],
         [(0, 0x000000000001ff0201)], "gpair15_16", [3, 0x100]),
        ("saddlp_signed", None,
         [("saddlp", "v0.4h, v0.8b"), ("umov", "w15, v0.h[0]"),
          ("umov", "w16, v0.h[1]")],
         [(0, 0x000000007fff80ff)], "gpair15_16", [0xff7f, 0x7e]),
        ("uaddlp_full", None,
         [("uaddlp", "v0.8h, v0.16b"), ("umov", "w15, v0.h[0]")],
         [(0, 0x000000000001ff01, 0)], "g15", [0x100]),
        # Same-FDE related traps: vector ADDP (pairwise horizontal add) and
        # RSHRN (rounding shift-right narrow).
        ("addp_vec", None,
         [("addp", "v0.4h, v0.4h, v0.4h"), ("umov", "w15, v0.h[0]"),
          ("umov", "w16, v0.h[1]")],
         [(0, 0x0003000200010001, 0x0006000500040003)],
         "gpair15_16", [2, 5]),
        ("rshrn_round", None,
         [("rshrn", "v1.8b, v1.8h, #3"), ("umov", "w24, v1.b[0]"),
          ("umov", "w9, v1.b[1]")],
         [(1, 0x0010000800040002)], "gpair24_9", [0, 1], "encoded-0f0d8c21"),
        # First-hand user-table trap 0x2defc4 and related absolute-difference
        # forms (native: uabd(250,10)=240, sabd(100,-30)=130).
        ("uabd_live", None,
         [("uabd", "v5.16b, v22.16b, v23.16b"), ("umov", "w8, v5.b[0]")],
         [(22, 250), (23, 10)], "g8", [240]),
        ("uabd_same", None,
         [("uabd", "v5.16b, v22.16b, v23.16b"), ("umov", "w8, v5.b[0]")],
         [(22, 250), (23, 250)], "g8", [0]),
        ("sabd_signed", None,
         [("sabd", "v6.16b, v3.16b, v6.16b"), ("umov", "w11, v6.b[0]")],
         [(3, 0xe2), (6, 100)], "g11", [130], "encoded-4e267466"),
        ("uabdl2_high", None,
         [("uabdl2", "v16.4s, v25.8h, v5.8h"), ("mov", "w14, v16.s[2]")],
         [(25, 0, 250), (5, 0, 10)], "g14", [240]),
        # Exact mission-load sequence at 0x182ba0..0x182ba8: accumulate the
        # signed absolute differences and clear the upper 64 bits.
        ("saba_game_thread", None,
         [("sabd", "v2.2s, v0.2s, v1.2s"), ("dup", "v2.2s, v2.s[1]"),
          ("saba", "v2.2s, v0.2s, v1.2s")],
         [(0, 0x00000014fffffffb), (1, 0xfffffff60000000a), (2, 0, -1)],
         "vector2", ["0000003c0000002d", "0000000000000000"]),
        ("saba_signed_wrap_alias", None,
         [("saba", "v0.2s, v0.2s, v1.2s", 0x0ea17c00)],
         [(0, 0x7fffffff80000000, -1), (1, 0x8000000000000000)],
         "vector0", ["7ffffffe00000000", "0000000000000000"]),
        ("saba_4s_upper_lanes", None,
         [("saba", "v2.4s, v0.4s, v1.4s", 0x4ea17c02)],
         [(0, 10, 9 << 32), (1, 3, 40 << 32), (2, 1, 4 << 32)],
         "vector2", ["0000000000000008", "0000002300000000"]),
        ("saba_signed_bytes", None,
         [("saba", "v2.8b, v0.8b, v1.8b", 0x0e217c02)],
         [(0, 250), (1, 10), (2, 250, -1)],
         "vector2", ["000000000000000a", "0000000000000000"]),
        ("uaba_unsigned_wrap_alias", None,
         [("uaba", "v1.16b, v0.16b, v1.16b", 0x6e217c01)],
         [(0, 10, 10 << 56), (1, 250, 250 << 56)],
         "vector1", ["00000000000000ea", "ea00000000000000"]),
        ("saba_signed_halfwords", None,
         [("saba", "v2.4h, v0.4h, v1.4h", 0x0e617c02)],
         [(0, 0xffff), (1, 4), (2, 4, -1)],
         "vector2", ["0000000000000009", "0000000000000000"]),

        # ADDP arrangements: native arm64 measurements on Apple M2 with
        # v1.lo=0xfffe80017f020000 v1.hi=0x123456789abcdef0,
        # v2.lo=0x01fe80817f020000 v2.hi=0xfedcba9876543210.
        ("addp_8b_distinct", None,
         [("addp", "v0.8b, v1.8b, v2.8b", 0x0e22bc20)],
         [(1, 0xfffe80017f020000, 0x123456789abcdef0),
          (2, 0x01fe80817f020000, 0xfedcba9876543210)],
         "vector0", ["ff018100fd818100", "0000000000000000"]),
        ("addp_16b_wrap_full", None,
         [("addp", "v0.16b, v1.16b, v2.16b", 0x4e22bc20)],
         [(1, 0xfffe80017f020000, 0x123456789abcdef0),
          (2, 0x01fe80817f020000, 0xfedcba9876543210)],
         "vector0", ["46ce56cefd818100", "da52ca42ff018100"]),
        ("addp_4h_distinct_upper_zero", None,
         [("addp", "v0.4h, v1.4h, v2.4h", 0x0e62bc20)],
         [(1, 0xfffe80017f020000, 0x123456789abcdef0),
          (2, 0x01fe80817f020000, 0xfedcba9876543210)],
         "vector0", ["827f7f027fff7f02", "0000000000000000"]),
        ("addp_8h_full", None,
         [("addp", "v0.8h, v1.8h, v2.8h", 0x4e62bc20)],
         [(1, 0xfffe80017f020000, 0x123456789abcdef0),
          (2, 0x01fe80817f020000, 0xfedcba9876543210)],
         "vector0", ["68ac79ac7fff7f02", "b974a864827f7f02"]),
        ("addp_2s_upper_zero", None,
         [("addp", "v0.2s, v1.2s, v2.2s", 0x0ea2bc20)],
         [(1, 0xfffe80017f020000, 0x123456789abcdef0),
          (2, 0x01fe80817f020000, 0xfedcba9876543210)],
         "vector0", ["810080817f008001", "0000000000000000"]),
        ("addp_4s_wrap_full", None,
         [("addp", "v0.4s, v1.4s, v2.4s", 0x4ea2bc20)],
         [(1, 0xfffe80017f020000, 0x123456789abcdef0),
          (2, 0x01fe80817f020000, 0xfedcba9876543210)],
         "vector0", ["acf135687f008001", "7530eca881008081"]),
        ("addp_2d_wrap_full", None,
         [("addp", "v0.2d, v1.2d, v2.2d", 0x4ee2bc20)],
         [(1, 0xfffe80017f020000, 0x123456789abcdef0),
          (2, 0x01fe80817f020000, 0xfedcba9876543210)],
         "vector0", ["1232d67a19bedef0", "00db3b19f5563210"]),
        ("addp_2d_scalar", None,
         [("addp", "d0, v1.2d", 0x5ef1b820)],
         [(1, 0xfffe80017f020000, 0x123456789abcdef0),
          (2, 0x01fe80817f020000, 0xfedcba9876543210)],
         "vector0", ["1232d67a19bedef0", "0000000000000000"]),
        # Exact libwebp VP8 DC helper at 0x2e086c..0x2e0894:
        # uaddlp -> ADDP .4h -> RSHRN #3 -> DUP. Native output 0x20 x8.
        ("addp_dc_helper_webp", None,
         [("uaddlp", "v0.4h, v0.8b"),
          ("addp", "v0.4h, v0.4h, v0.4h", 0x0e60bc00),
          ("rshrn", "v0.8b, v0.8h, #3", 0x0f0d8c00),
          ("dup", "v0.8b, v0.b[0]")],
         [(0, 0x000000000001ff0201, 0)],
         "vector0", ["2020202020202020", "0000000000000000"]),
        # Each source can also be the destination. The same pairwise sums
        # as in the distinct-source .4h case must survive, with upper bits zero.
        ("addp_4h_vd_aliases_vn", None,
         [("addp", "v0.4h, v0.4h, v3.4h", 0x0e63bc00)],
         [(0, 0xfffe80017f020000, 0x123456789abcdef0),
          (3, 0x01fe80817f020000, 0xfedcba9876543210)],
         "vector0", ["827f7f027fff7f02", "0000000000000000"]),
        ("addp_4h_vd_aliases_vm", None,
         [("addp", "v3.4h, v2.4h, v3.4h", 0x0e63bc43)],
         [(2, 0xfffe80017f020000, 0x123456789abcdef0),
          (3, 0x01fe80817f020000, 0xfedcba9876543210)],
         "vector3", ["827f7f027fff7f02", "0000000000000000"]),
        ("saba_8h_upper_lanes", None,
         [("saba", "v2.8h, v0.8h, v1.8h", 0x4e617c02)],
         [(0, 0, 200), (1, 0, 50), (2, 0, 100)],
         "vector2", ["0000000000000000", "00000000000000fa"]),
    ]
    codes, lines, expect = [], [], []
    for k, (label, m, op, inputs, kind, want, *rest) in enumerate(specs):
        forms = op if isinstance(op, list) else [(m, op)]
        code = bytearray()
        for fm, fo, *encoding in forms:
            if encoding:
                word = encoding[0]
            elif fm == "saddlp":
                word = 0x0e202800
            elif fm == "rshrn" and rest and rest[0].startswith("encoded-"):
                word = int(rest[0][8:], 16)
            elif fm == "sabd" and rest and rest[0].startswith("encoded-"):
                word = int(rest[0][8:], 16)
            elif fm == "uadalp":
                word = 0x0e206800
            elif fm == "sadalp":
                word = 0x0e202c00
            else:
                word = find_instruction(fm, fo)
            ins = next(MD.disasm(struct.pack("<I", word), 0))
            if encoding:
                assert (ins.mnemonic, ins.op_str) == (fm, fo)
            lowered = S.lower(ins)
            if lowered is None:
                lowered = SC.lower(ins)
            assert lowered is not None, (fm, fo)
            code += lowered
        if kind.startswith("vector"):
            reg = int(kind[6:])
            for lane in range(2):
                code += T.vget(reg) + T.vop(S.EXTRACT["d"], bytes([lane])) + T.reg_set(lane)
        codes.append(bytes(code))
        if rest and rest[0] == "Nprior":
            lines.append("i.flag64.value=1n; i.flag65.value=0n; i.flag66.value=0n; i.flag67.value=0n;")
        for inp in inputs:
            reg, lo = inp[0], inp[1]
            if len(inp) > 2 and inp[2] == "g":
                lines.append("i.setg%d(%dn);" % (reg, lo & ((1 << 64) - 1)))
            else:
                hi = inp[2] if len(inp) > 2 and isinstance(inp[2], int) else 0
                lines.append("i.setv%d(%dn,%dn);" %
                             (reg, lo & ((1 << 64) - 1), hi & ((1 << 64) - 1)))
        lines.append("i.t%d();" % k)
        if kind == "nzcv":
            lines.append("o.push([Number(i.flag64.value),Number(i.flag65.value),"
                         "Number(i.flag66.value),Number(i.flag67.value)]);")
        elif kind.startswith("gpair") and kind != "gpair":
            a, b = kind[5:].split("_")
            lines.append("o.push([Number(i.g%s.value),Number(i.g%s.value)]);" % (a, b))
        elif kind.startswith("gquad"):
            regs = kind[5:].split("_")
            vals = ",".join("Number(i.g%s.value)" % r for r in regs)
            lines.append("o.push([%s]);" % vals)
        elif kind.startswith(("gbigpair", "vector")):
            a, b = (0, 1) if kind.startswith("vector") else kind[8:].split("_")
            lines.append("o.push([BigInt.asUintN(64,i.g%s.value).toString(16).padStart(16,'0'),"
                         "BigInt.asUintN(64,i.g%s.value).toString(16).padStart(16,'0')]);"
                         % (a, b))
        elif kind.startswith("gbig"):
            reg = kind[4:]
            lines.append("o.push(BigInt.asUintN(64,i.g%s.value).toString(16).padStart(16,'0'));" % reg)
        elif kind == "gpair":
            lines.append("o.push([Number(i.g2.value),Number(i.g3.value)]);")
        else:
            lines.append("o.push([Number(i.g%d.value)]);" % int(kind[1:]))
        expect.append((label, want))
    rows = run_js(build(codes), lines)
    fails = 0
    for (label, want), got in zip(expect, rows):
        if isinstance(got, str):
            got = [got]
        if isinstance(want, str):
            want = [want]
        ok = list(got) == want
        print("%-14s %s got=%s want=%s" % (label, "PASS" if ok else "FAIL", got, want))
        fails += not ok
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
