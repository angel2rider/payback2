#!/usr/bin/env python3
"""Semantic differential checks for scene_scalar (no emulator in the path).

Each case lowers one real engine instruction, runs it in a standalone WASM
module with a chosen register/memory state, and compares the result against
hand-derived AArch64 semantics.
"""
import json
import os
import struct
import subprocess

import capstone

import translate as T
import scene_scalar as S

HERE = os.path.dirname(os.path.abspath(__file__))
SO = os.path.join(HERE, "..", "web", "engine", "libpayback2.so")
TMP = "/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode"

MD = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
MD.detail = True
SEGS = T.load_segments(SO)


def insn_at(addr):
    blob = T.bytes_at(SEGS, addr, 4)
    md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
    md.detail = True
    return next(md.disasm(blob, addr))


def lower_at(addr):
    ins = insn_at(addr)
    out = S.lower(ins)
    assert out is not None, "uncovered %s" % ins.op_str
    return ins, out


V_INIT = 0x01000000
V_DUMP = 0x01100000


def build_module(body, vregs=()):
    types = T.section(1, T.vec([b"\x60" + T.vec([b"\x7e"] * 8) + b"\x01\x7e"]))
    funcs = T.section(3, T.vec([T.uLeb(0)]))
    mem = T.section(5, T.vec([b"\x00" + T.uLeb(6144)]))
    gl = T.section(6, T.vec(
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(32)] +
        [b"\x7d\x01" + b"\x43" + struct.pack("<f", 0.0) + bytes([T.END]) for _ in range(32)] +
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(4)] +
        [b"\x7b\x01" + bytes([0xFD, 0x0C]) + bytes(16) + bytes([T.END]) for _ in range(32)]))
    exports = []
    exports.append(T.uLeb(3) + b"run" + b"\x00" + T.uLeb(0))
    exports.append(T.uLeb(6) + b"memory" + b"\x02" + T.uLeb(0))
    for i in range(32):
        nm = b"g%d" % i
        exports.append(T.uLeb(len(nm)) + nm + b"\x03" + T.uLeb(i))
    for i in range(4):
        nm = b"f%d" % (64 + i)
        exports.append(T.uLeb(len(nm)) + nm + b"\x03" + T.uLeb(64 + i))
    for i in range(32):
        nm = b"v%d" % i
        exports.append(T.uLeb(len(nm)) + nm + b"\x03" + T.uLeb(68 + i))
    ex = T.section(7, T.vec(exports))
    loc = T.uLeb(2) + T.uLeb(1) + b"\x7e" + T.uLeb(1) + b"\x7f"
    seq = bytearray(loc)
    # v128 globals are not readable from JS; shuttle them through memory.
    for n in sorted(vregs):
        seq += T.i32const(V_INIT + 16 * n) + bytes([0xFD, 0x00]) + T.uLeb(4) + \
            T.uLeb(0) + T.vset(n)
    for i in range(8):
        seq += bytes([0x20]) + T.uLeb(i) + T.reg_set(i)
    seq += body
    for n in sorted(vregs):
        seq += T.i32const(V_DUMP + 16 * n) + T.vget(n) + \
            bytes([0xFD, 0x0B]) + T.uLeb(4) + T.uLeb(0)
    seq += T.reg_get(0) + bytes([T.END])
    code = T.section(10, T.vec([T.uLeb(len(seq)) + bytes(seq)]))
    return b"\x00asm\x01\x00\x00\x00" + types + funcs + mem + gl + ex + code


def run_case(body, regs=None, flags=None, vecs=None, mem=None, args=None):
    """Return (exports snapshot, stdout/stderr) after running one lowered body."""
    vregs = set(range(32))  # always dump every v128 bank member
    path = os.path.join(TMP, "scalar_sem.wasm")
    with open(path, "wb") as f:
        f.write(build_module(body, vregs))
    script = r"""
const fs=require('fs');
const m=new WebAssembly.Module(fs.readFileSync(process.argv[1]));
const i=new WebAssembly.Instance(m,{});
const spec=JSON.parse(process.argv[2]);
function U(x){return BigInt.asUintN(64,BigInt(x));}
const VINIT=0x01000000, VDUMP=0x01100000;
for(const [k,v] of Object.entries(spec.regs||{})) i.exports[k].value=U(v);
for(const [k,v] of Object.entries(spec.flags||{})) i.exports[k].value=U(v);
const view=new Uint8Array(i.exports.memory.buffer);
for(const [k,v] of Object.entries(spec.mem||{})){
  view.set(Buffer.from(v[1],'hex'),Number(BigInt(v[0])));
}
for(const [k,v] of Object.entries(spec.vecs||{})){
  const n=Number(k.slice(1));
  view.set(Buffer.from(v,'hex'),VINIT+16*n);
}
const a=(spec.args||[0,0,0,0,0,0,0,0]).map(U);
i.exports.run(...a);
const out={};
for(let n=0;n<32;n++) out['g'+n]=i.exports['g'+n].value.toString();
for(const n of [64,65,66,67]) out['f'+n]=i.exports['f'+n].value.toString();
for(const n of spec.vregs||[]) out['v'+n]=Buffer.from(view.slice(VDUMP+16*n,VDUMP+16*n+16)).toString('hex');
for(const k of Object.keys(spec.mem||{})){
  const a=Number(BigInt(spec.mem[k][0])); const len=spec.mem[k][1].length/2;
  out['mem:'+k]=Buffer.from(view.slice(a,a+len)).toString('hex');
}
console.log(JSON.stringify(out));
"""
    # JSON Numbers lose precision above 2^53; send all i64 values as strings.
    spec = {"regs": {k: str(v) for k, v in (regs or {}).items()},
            "flags": {k: str(v) for k, v in (flags or {}).items()},
            "vecs": vecs or {}, "mem": mem or {},
            "vregs": sorted(vregs),
            "args": [str(v) for v in (args if args is not None else [0] * 8)]}
    r = subprocess.run(["node", "-e", script, path, json.dumps(spec)],
                       capture_output=True, text=True)
    if r.returncode or not r.stdout.strip():
        raise RuntimeError("node failed: " + r.stderr[:400])
    return json.loads(r.stdout.strip())


def hx(v, width=64):
    if isinstance(v, str):
        v = int(v)
    return str(v & ((1 << width) - 1))


def vecbytes(hexstr):
    assert len(hexstr) == 32
    return hexstr


CASES = []


def case(name, addr, regs=None, flags=None, vecs=None, mem=None, check=None,
         args=None):
    CASES.append((name, addr, regs or {}, flags or {}, vecs or {}, mem or {},
                  check, args))


# --- pre/post-index and pair writeback ---------------------------------------
def c_stp_sp_pre(o):
    assert hx(o["g31"]) == hx(0x1000 - 0x30), o["g31"]
    assert o["mem:a"] == "aa00000000000000bb00000000000000", o.get("mem:a")


case("stp x29,x30,[sp,#-0x30]! pre-index", 0x31D8B0,
     regs={"g31": 0x1000, "g29": 0xAA, "g30": 0xBB},
     mem={"a": [0xFD0, "00" * 16]}, check=c_stp_sp_pre)


def c_ldp_post(o):
    assert hx(o["g29"]) == hx(0x11) and hx(o["g30"]) == hx(0x22)
    assert hx(o["g31"]) == hx(0x2000 + 0x20)


case("ldp x29,x30,[sp],#0x20 post-index", 0xED1F4,
     regs={"g31": 0x2000},
     mem={"a": [0x2000, "11000000000000002200000000000000"]}, check=c_ldp_post)


def c_str_q_pre(o):
    assert hx(o["g28"]) == hx(0x3000 + 0x50)
    assert o["mem:a"] == "00112233445566778899aabbccddeeff", o.get("mem:a")


case("str q0,[x28,#0x50]! pre-index", 0x31C964,
     regs={"g28": 0x3000},
     vecs={"v0": vecbytes("00112233445566778899aabbccddeeff")},
     mem={"a": [0x3050, "00" * 16]}, check=c_str_q_pre)


def c_str_xzr(o):
    assert o["mem:a"] == "00" * 8, o.get("mem:a")
    assert hx(o["g31"]) == hx(0x1234), "SP clobbered by xzr store"


case("str xzr,[x0,#0x170] zero store, SP intact", 0x31F398,
     regs={"g31": 0x1234}, args=[0x4000, 0, 0, 0, 0, 0, 0, 0],
     mem={"a": [0x4170, "aa" * 8]}, check=c_str_xzr)


def c_narrow_stores(o):
    assert o["mem:a"] == "aa7856aa", o["mem:a"]


case("strh w8 updates exactly two bytes", 0xE4B78,
     regs={"g8": 0x12345678, "g9": 0x5001, "g12": 1},
     mem={"a": [0x5002, "aa" * 4]}, check=c_narrow_stores)
case("str h0 extracts the low SIMD lane", 0x1799E4,
     regs={"g8": 0x5000 - 0x14eb},
     vecs={"v0": vecbytes("7856341200000000ffeeddccbbaa9988")},
     mem={"a": [0x5000, "aa" * 4]}, check=c_narrow_stores)


def c_ldrsb_post(o):
    assert o["g9"] == str(0xFFFFFF80), o["g9"]
    assert o["g26"] == str(0x5001), o["g26"]


case("ldrsb w9 sign-extends into W with post-index", 0xE688C,
     regs={"g26": 0x5000}, mem={"a": [0x5000, "80aa"]}, check=c_ldrsb_post)


def c_ldp_aliased_base(o):
    assert o["g8"] == "17" and o["g9"] == "34", (o["g8"], o["g9"])


case("ldp w8,w9,[x8] uses the original address for both loads", 0x12B478,
     regs={"g8": 0x4200}, mem={"a": [0x4200, "1100000022000000"]}, check=c_ldp_aliased_base)


def c_ldr_literal_d(o):
    assert o["v1"] == "785634120000f03f" + "00" * 8, o["v1"]


case("ldr d1 loads a PC-relative literal and zeros the high half", 0x326CC8,
     vecs={"v1": "ab" * 16}, mem={"a": [0x326E90, "785634120000f03f"]}, check=c_ldr_literal_d)

# --- ADR and register-offset loads -------------------------------------------
case("adr x9", 0xE66C8, check=lambda o: (_ for _ in ()).throw(AssertionError(o))
     if hx(o["g9"]) != hx(0x63DC0) else None)


def c_ldrb_reg(o):
    assert hx(o["g11"]) == hx(0x42), o["g11"]


case("ldrb w11,[x9,x8] jump-table", 0xE66D4,
     regs={"g9": 0x5000, "g8": 3},
     mem={"a": [0x5003, "42"]}, check=c_ldrb_reg)


def c_add_shift(o):
    assert hx(o["g10"]) == hx(0x100 + 3 * 4), o["g10"]


case("add x10,x10,x11,lsl #2", 0xE66D8,
     regs={"g10": 0x100, "g11": 3}, check=c_add_shift)


def c_lsl_w(o):
    assert o["g10"] == "10", o["g10"]


case("lsl w10,w10,#1 shifts and clears upper bits", 0xE4A24,
     regs={"g10": 0x80000005}, check=c_lsl_w)


def c_msub_w(o):
    assert o["g8"] == "9", o["g8"]


case("msub w8,w8,w9,w0 subtracts the product from the accumulator", 0xEEFCC,
     regs={"g8": 6, "g9": 7}, args=[51, 0, 0, 0, 0, 0, 0, 0], check=c_msub_w)


def c_ldr_ext(o):
    assert hx(o["g9"]) == hx(0x12345678), o["g9"]


# Real instruction ldr w9,[x9,w0,sxtw #2] lives at a scene address; locate it.
def find_addr(text, mnemonic=None):
    md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
    md.detail = True
    for start, count in [(0xECEAC, 852), (0x18B968, 9930), (0x31C908, 1200),
                         (0x1160E4, 2072), (0x31D8B0, 32), (0x31F290, 148)]:
        blob = T.bytes_at(SEGS, start, count * 4)
        if blob is None:
            continue
        for ins in md.disasm(blob, start):
            if ins.op_str == text and (mnemonic is None or ins.mnemonic == mnemonic):
                return ins.address
    raise RuntimeError("not found: " + text)


A_LDR_EXT = find_addr("w9, [x9, w0, sxtw #2]")
case("ldr w9,[x9,w0,sxtw #2] sign-ext index", A_LDR_EXT,
     regs={"g9": 0x6000}, args=[0xFFFFFFFE, 0, 0, 0, 0, 0, 0, 0],
     mem={"a": [0x5FF8, "78563412"]}, check=c_ldr_ext)

# --- width-correct NZCV ------------------------------------------------------
def c_cmp_w4(o):
    # w8=0xffffffff, cmp w8,#4 => diff=0xfffffffb, N=1,Z=0,C=1,V=0
    assert (hx(o["f64"]), hx(o["f65"]), hx(o["f66"]), hx(o["f67"])) == \
           ("1", "0", "1", "0"), (o["f64"], o["f65"], o["f66"], o["f67"])


case("cmp w8,#4 (0xffffffff) width-correct NZCV", find_addr("w8, #4"),
     regs={"g8": 0xFFFFFFFF}, check=c_cmp_w4)


def c_cmps_adds(o):
    # adds w0,w0,#1 with w0=0x7fffffff: result=0x80000000 -> N=1,Z=0,C=0,V=1
    assert (hx(o["f64"]), hx(o["f65"]), hx(o["f66"]), hx(o["f67"])) == \
           ("1", "0", "0", "1"), (o["f64"], o["f65"], o["f66"], o["f67"])
    assert hx(o["g14"]) == hx(0x80000000)


case("adds w14,w14,w13 signed overflow", find_addr("w14, w14, w13"),
     regs={"g14": 0x7FFFFFFF, "g13": 1}, check=c_cmps_adds)

# --- divide by zero ----------------------------------------------------------
A_UDIV = find_addr("w13, w11, w9")
def c_udiv_zero(o):
    assert hx(o["g13"]) == "0", o["g13"]
case("udiv w13,w11,w9 divisor=0", A_UDIV,
     regs={"g11": 7, "g9": 0}, check=c_udiv_zero)

# --- bitfields ---------------------------------------------------------------
A_UBFX = find_addr("w9, w8, #0xf, #1")
def c_ubfx(o):
    assert hx(o["g9"]) == hx(0x1), o["g9"]
case("ubfx w9,w8,#0xf,#1 (single bit)", A_UBFX,
     regs={"g8": 0x8000}, check=c_ubfx)


def c_sbfx_bind_quaternion_negative(o):
    assert hx(o["g14"]) == hx(0xFFFFC000), o["g14"]


def c_sbfx_bind_quaternion_positive(o):
    assert hx(o["g14"]) == hx(0x3FFF), o["g14"]


case("sbfx w14,w12,#0,#15 decodes a negative bind quaternion component", 0x229058,
     regs={"g12": 0x4000}, check=c_sbfx_bind_quaternion_negative)
case("sbfx w14,w12,#0,#15 excludes the packed high bit", 0x229058,
     regs={"g12": 0xBFFF}, check=c_sbfx_bind_quaternion_positive)


def c_sbfiz_w_negative(o):
    assert hx(o["g8"]) == hx(0xFFFC0008), o["g8"]


case("sbfiz w8,w22,#3,#16 keeps the sign above the inserted field", 0x187A40,
     regs={"g22": 0x8001}, check=c_sbfiz_w_negative)


def c_sbfx_x_negative(o):
    assert hx(o["g24"]) == hx(0x100123 - (1 << 21)), o["g24"]


case("sbfx x24,x28,#11,#21 sign-extends to all 64 bits", 0x13DE1C,
     regs={"g28": (0x100123 << 11) | 0x7FF}, check=c_sbfx_x_negative)

A_BFI = find_addr("w2, w8, #0x18, #8")
def c_bfi(o):
    # (0x0 & ~0xff000000) | ((0x5a << 24) & 0xff000000) = 0x5a000000
    assert hx(o["g2"]) == hx(0x5A000000), o["g2"]
case("bfi w2,w8,#0x18,#8", A_BFI,
     regs={"g2": 0, "g8": 0x5A}, check=c_bfi)

# --- SIMD loads/stores via v128 bank -----------------------------------------
def c_ldr_s(o):
    assert hx(o["g10"]) == hx(0x4000)
    # v0 lane 0 (little-endian bytes) = 0x3f800000 -> f32 1.0
    assert o["v0"][:8] == "0000803f", o["v0"]
case("ldr s0,[x10] into v128 lane0", find_addr("s0, [x10]"),
     regs={"g10": 0x4000}, mem={"a": [0x4000, "0000803f"]}, check=c_ldr_s)


def c_str_s(o):
    assert o["mem:a"] == "0000803f", o.get("mem:a")
case("str s0,[x23,#0x10] from v128 lane0", find_addr("s0, [x23, #0x10]"),
     regs={"g23": 0x7000}, vecs={"v0": vecbytes("0000803f" + "00" * 12)},
     mem={"a": [0x7010, "00000000"]}, check=c_str_s)


def c_stp_q(o):
    assert o["mem:a"] == "aa" * 16 + "bb" * 16, o.get("mem:a")
case("stp q0,q1,[sp,#0x60]", find_addr("q0, q1, [sp, #0x60]"),
     regs={"g31": 0x8000},
     vecs={"v0": vecbytes("aa" * 16), "v1": vecbytes("bb" * 16)},
     mem={"a": [0x8060, "00" * 32]}, check=c_stp_q)

# --- release store -----------------------------------------------------------
def c_stlr(o):
    assert o["mem:a"] == "2a000000", o.get("mem:a")
case("stlr w0,[x8] release store", find_addr("w0, [x8]"),
     regs={"g8": 0x9000}, args=[0x2A, 0, 0, 0, 0, 0, 0, 0],
     mem={"a": [0x9000, "00000000"]}, check=c_stlr)

# --- CCMP with an immediate NZCV (condition false => flags from immediate) ----
def c_ccmp_nzcv(o):
    # ccmp x13,x11,#2,hs with C=0 (hs false): NZCV imm 2 => N=0,Z=0,C=1,V=0
    assert (hx(o["f64"]), hx(o["f65"]), hx(o["f66"]), hx(o["f67"])) == \
           ("0", "0", "1", "0"), (o["f64"], o["f65"], o["f66"], o["f67"])


case("ccmp x13,x11,#2,hs condition false", find_addr("x13, x11, #2, hs"),
     flags={"f64": 0, "f65": 0, "f66": 0, "f67": 0}, check=c_ccmp_nzcv)

# --- SDIV INT_MIN / -1 guard (must not trap and must return INT_MIN) ----------
def c_sdiv_ovf(o):
    assert hx(o["g0"]) == hx(1 << 63), o["g0"]


A_SDIV = None
for _a, _c in [(0xECEAC, 852), (0x18B968, 9930), (0x31C908, 1200),
               (0x1160E4, 2072)]:
    _blob = T.bytes_at(SEGS, _a, _c * 4)
    _md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
    _md.detail = True
    for _i in _md.disasm(_blob, _a):
        if _i.mnemonic == "sdiv" and _i.op_str.startswith("x"):
            A_SDIV = (_i.address, _i.op_str)
            break
    if A_SDIV:
        break
if A_SDIV:
    case("sdiv %s INT_MIN/-1 guard" % A_SDIV[1], A_SDIV[0],
         args=[1 << 63, (1 << 64) - 1, 0, 0, 0, 0, 0, 0], check=c_sdiv_ovf)

# --- D-register load uses v128 lane 0 ----------------------------------------
def c_ldr_d(o):
    assert o["v0"][:16] == "000000000000f03f", o["v0"]


A_LDR_D = find_addr("d0, [x8, #0x398]", "ldr")
case("ldr d0,[x8,#0x398] into v128 lane0", A_LDR_D,
     regs={"g8": 0xA000 - 0x398}, mem={"a": [0xA000, "000000000000f03f"]},
     check=c_ldr_d)


# Crafted-instruction cases (not present in the scene ranges).
RAW_CASES = []
import struct as _struct


def case_raw(name, word, check, regs=None, args=None, flags=None):
    RAW_CASES.append((name, word, check, regs or {}, args or [0] * 8, flags or {}))


def c_sdiv_min(o):
    assert hx(o["g0"]) == hx(1 << 63), o["g0"]


# sdiv x0, x1, x2 with x1 = INT64_MIN and x2 = -1 must return INT64_MIN, not trap.
case_raw("sdiv INT64_MIN/-1 no trap", 0x9AC20C20, c_sdiv_min,
         args=[0, 1 << 63, (1 << 64) - 1, 0, 0, 0, 0, 0])


def c_sdiv_zero(o):
    assert hx(o["g0"]) == "0", o["g0"]


case_raw("sdiv divisor=0 returns 0", 0x9AC20C20, c_sdiv_zero,
         args=[0, 9, 0, 0, 0, 0, 0, 0])


def main():
    passed = failed = 0
    for name, addr, regs, flags, vecs, mem, check, args in CASES:
        ins, body = lower_at(addr)
        out = run_case(body, regs, flags, vecs, mem, args)
        try:
            check(out)
        except AssertionError as exc:
            failed += 1
            print("FAIL %-58s 0x%x: %s" % (name, addr, exc))
        else:
            passed += 1
            print("PASS %-58s 0x%x: %s" % (name, addr, ins.op_str))
    for name, word, check, regs, args, flags in RAW_CASES:
        md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
        md.detail = True
        ins = next(md.disasm(_struct.pack("<I", word), 0))
        body = S.lower(ins)
        assert body is not None, "uncovered raw " + ins.op_str
        out = run_case(body, regs, flags, {}, {}, args)
        try:
            check(out)
        except AssertionError as exc:
            failed += 1
            print("FAIL %-58s %s: %s" % (name, ins.op_str, exc))
        else:
            passed += 1
            print("PASS %-58s %s" % (name, ins.op_str))
    print("scalar semantic checks: %d PASS, %d FAIL" % (passed, failed))
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
