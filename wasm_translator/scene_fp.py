#!/usr/bin/env python3
"""Accurate FP/SIMD lowering for the SCENE_ABI AArch64 -> WASM translator.

Hook contract (called by the compiler instead of ``translate.translate_insn``
when ``scene_abi`` is active)::

    lower(ins) -> bytes | None

* ``None``      -- the instruction is not FP/SIMD.  The scalar agent (normal
                   integer/GPR code and *all* ordinary memory, including
                   ldr/str/ldur/stur/ldp/stp of S/D/Q) owns it.
* ``bytes``     -- raw WASM instructions (no locals section / no ``end``),
                   ready to be appended to the current function body.
* NotImplementedError -- the instruction *is* FP/SIMD but this module does not
                   implement it yet.  The compiler MUST trap on this (record
                   the guest PC and emit an ``unreachable``) instead of
                   falling back to ``translate.translate_insn``: the legacy
                   lowering uses a different register model and would silently
                   produce wrong results.

Register model (SCENE_ABI, single canonical v128 bank)
-----------------------------------------------------
There is exactly one bank of 32 v128 globals at indices ``68 + r`` (the
``vN`` globals exported by ``translate_cfg.build_module``).  S0/D0/Q0/V0 all
name the *same* global 68.  A scalar S write zeroes bits 32..127, a scalar D
write zeroes bits 64..127, and a Q/V write sets all 128 bits -- exactly the
AArch64 aliasing rules.  No scalar value ever lives in the f32 globals 32..63
or in an X global: GPRs are still globals 0..31, and D is never X0.  The host
adapter reaches the bank through ``get_fp_bits(reg)`` / ``set_fp_bits(...)``
which read/write the low 64 bits via scratch memory.

Scratch locals: none.  Every lowering below is a pure expression tree on the
WASM operand stack; global scratch local 8 (i64) and 9 (i32 pc) are untouched,
so no extra locals are needed.  TODO for the compiler owner: make sure the
state save/restore around host calls spills ONLY the v128 bank (globals 68..99)
for FP/SIMD values, and stops restoring s0/v0 separately from two banks.

Fidelity notes (see REPORT at the bottom of the file):
* ``fmadd``/``fmsub``/``fmla``/``fmls`` are mul+add/sub (two roundings) because
  core WASM has no fused multiply-add.
* FP NaN *payloads* follow WASM canonicalisation, not the engine's exact bits.
* FMAXNM/FMINNM vector forms use WASM min/max (NaN propagation differs).
"""

import re
import struct

import capstone

import translate as T


# ---------------------------------------------------------------------------
# Core WASM numeric / SIMD opcodes (verified against Node 2026 wasm engine)
# ---------------------------------------------------------------------------
I32_WRAP = T.I32_WRAP          # 0xa7
I64_EXT_U32 = T.I64_EXT_U32    # 0xad
I64_EXT_S32 = 0xac
I32_REINTERPRET_F32 = 0xbc
I64_REINTERPRET_F64 = 0xbd
F32_REINTERPRET_I32 = 0xbe
F64_REINTERPRET_I64 = 0xbf
F32_CONST, F64_CONST = 0x43, 0x44
I32_EQZ, I32_EQ, I32_NE = 0x45, 0x46, 0x47
I32_LT_U, I32_GT_S, I32_GT_U = 0x49, 0x4a, 0x4b
I32_AND, I32_OR, I32_XOR = 0x71, 0x72, 0x73
TRUNC_SAT = 0xfc               # prefix: 0..7 = scalar non-trapping converts

F32 = dict(abs=0x8b, neg=0x8c, ceil=0x8d, floor=0x8e, trunc=0x8f,
           nearest=0x90, sqrt=0x91, add=0x92, sub=0x93, mul=0x94,
           div=0x95, min=0x96, max=0x97, copysign=0x98,
           eq=0x5b, ne=0x5c, lt=0x5d, gt=0x5e, le=0x5f, ge=0x60)
F64 = dict(abs=0x99, neg=0x9a, ceil=0x9b, floor=0x9c, trunc=0x9d,
           nearest=0x9e, sqrt=0x9f, add=0xa0, sub=0xa1, mul=0xa2,
           div=0xa3, min=0xa4, max=0xa5, copysign=0xa6,
           eq=0x61, ne=0x62, lt=0x63, gt=0x64, le=0x65, ge=0x66)

# 0xfd-prefixed SIMD opcodes
V_CONST, V_SHUFFLE, V_SWIZZLE = 0x0c, 0x0d, 0x0e
V_NOT, V_AND, V_ANDNOT, V_OR, V_XOR, V_BITSELECT = 0x4d, 0x4e, 0x4f, 0x50, 0x51, 0x52
SPLAT = {"b": 0x0f, "h": 0x10, "s": 0x11, "d": 0x12, "fs": 0x13, "fd": 0x14}
EXTRACT = {"b": 0x16, "h": 0x19, "s": 0x1b, "d": 0x1d, "fs": 0x1f, "fd": 0x21}
EXTRACT_S = {"b": 0x15, "h": 0x18}
REPLACE = {"b": 0x17, "h": 0x1a, "s": 0x1c, "d": 0x1e, "fs": 0x20, "fd": 0x22}
CMP_I = {"b": 0x23, "h": 0x2d, "s": 0x37, "d": 0xd6}
CMP_F32 = dict(eq=0x41, ne=0x42, lt=0x43, gt=0x44, le=0x45, ge=0x46)
CMP_F64 = dict(eq=0x47, ne=0x48, lt=0x49, gt=0x4a, le=0x4b, ge=0x4c)
SHL = {"b": 0x6b, "h": 0x8b, "s": 0xab, "d": 0xcb}
SHR_S = {"b": 0x6c, "h": 0x8c, "s": 0xac, "d": 0xcc}
SHR_U = {"b": 0x6d, "h": 0x8d, "s": 0xad, "d": 0xcd}
ADD = {"b": 0x6e, "h": 0x8e, "s": 0xae, "d": 0xce}
SUB = {"b": 0x71, "h": 0x91, "s": 0xb1, "d": 0xd1}
MUL = {"h": 0x95, "s": 0xb5, "d": 0xd5}
SAT_ADD_S = {"b": 0x6f, "h": 0x8f}
SAT_ADD_U = {"b": 0x70, "h": 0x90}
SAT_SUB_S = {"b": 0x72, "h": 0x92}
SAT_SUB_U = {"b": 0x73, "h": 0x93}
MIN_S = {"b": 0x76, "h": 0x96, "s": 0xb6}
MIN_U = {"b": 0x77, "h": 0x97, "s": 0xb7}
MAX_S = {"b": 0x78, "h": 0x98, "s": 0xb8}
MAX_U = {"b": 0x79, "h": 0x99, "s": 0xb9}
ABS_I = {"b": 0x60, "h": 0x80, "s": 0xa0, "d": 0xc0}
NEG_I = {"b": 0x61, "h": 0x81, "s": 0xa1, "d": 0xc1}
NARROW_S = {"b": 0x65, "h": 0x85}
NARROW_U = {"b": 0x66, "h": 0x86}
EXTEND_LOW_S = {"h": 0x87, "s": 0xa7, "d": 0xc7}
EXTEND_LOW_U = {"h": 0x89, "s": 0xa9, "d": 0xc9}
EXTMUL_LOW_S = {"h": 0x9c, "s": 0xbc}
EXTMUL_LOW_U = {"h": 0x9e, "s": 0xbe}
F32V = dict(abs=0xe0, neg=0xe1, sqrt=0xe3, add=0xe4, sub=0xe5,
            mul=0xe6, div=0xe7, min=0xe8, max=0xe9)
F64V = dict(abs=0xec, neg=0xed, sqrt=0xef, add=0xf0, sub=0xf1,
            mul=0xf2, div=0xf3, min=0xf4, max=0xf5)

LANE_BITS = {"b": 8, "h": 16, "s": 32, "d": 64}
CMP_NAMES = {
    "cmeq": "eq", "cmhi": "gt_u", "cmhs": "ge_u", "cmgt": "gt_s",
    "cmge": "ge_s", "cmle": "le_s", "cmlt": "lt_s",
    "fcmeq": "eq", "fcmgt": "gt", "fcmge": "ge", "fcmlt": "lt",
    "fcmle": "le",
}
CMP_OFF = {"eq": 0, "ne": 1, "lt_s": 2, "lt_u": 3, "gt_s": 4,
           "gt_u": 5, "le_s": 6, "le_u": 7, "ge_s": 8, "ge_u": 9,
           "lt": 2, "gt": 4, "le": 6, "ge": 8}


# ---------------------------------------------------------------------------
# Small emitters
# ---------------------------------------------------------------------------
def _vconst16(bs):
    assert len(bs) == 16
    return T.vop(V_CONST, bs)


def _lo_mask(nbytes):
    """v128 mask selecting the low ``nbytes`` bytes (AArch64 64-bit view)."""
    return _vconst16(bytes([0xff]) * nbytes + bytes(16 - nbytes))


def _masked(out, full):
    """Append `and mask64` when the AArch64 layout is a 64-bit (narrow) view."""
    if not full:
        out += _lo_mask(8) + T.vop(V_AND)
    return out


def _f32const(v):
    return bytes([F32_CONST]) + struct.pack("<f", v)


def _f64const(v):
    return bytes([F64_CONST]) + struct.pack("<d", v)


def _gs(r):
    return T.reg_get(T.reg_id(r))


def _gs_r(r):
    return T.reg_get(int(r))


def _setg(r, code, wide=False):
    """Write a computed i32/i64 value to GPR global r."""
    if not wide:
        code += bytes([I64_EXT_U32])
    return code + T.reg_set(int(r))


def _get_s(r):
    """f32 value = low f32 lane of canonical v128 global r."""
    return T.vget(r) + T.vop(EXTRACT["fs"], b"\x00")


def _get_d(r):
    """f64 value = low f64 lane of canonical v128 global r."""
    return T.vget(r) + T.vop(EXTRACT["fd"], b"\x00")


def _set_s(r, code):
    """Write f32 to S alias (zero bits 32..127 of the v128 bank entry)."""
    return _vconst16(bytes(16)) + code + T.vop(REPLACE["fs"], b"\x00") + T.vset(r)


def _set_d(r, code):
    """Write f64 to D alias (zero bits 64..127 of the v128 bank entry)."""
    return _vconst16(bytes(16)) + code + T.vop(REPLACE["fd"], b"\x00") + T.vset(r)


def _get_s_bits(r):
    return T.vget(r) + T.vop(EXTRACT["s"], b"\x00")


def _get_d_bits(r):
    return T.vget(r) + T.vop(EXTRACT["d"], b"\x00")


def _set_s_bits(r, code):
    return _vconst16(bytes(16)) + code + T.vop(REPLACE["s"], b"\x00") + T.vset(r)


def _set_d_bits(r, code):
    return _vconst16(bytes(16)) + code + T.vop(REPLACE["d"], b"\x00") + T.vset(r)


def _zero_vec():
    return _vconst16(bytes(16))


# ---------------------------------------------------------------------------
# Operand parsing
# ---------------------------------------------------------------------------
_RE_LAYOUT = re.compile(r"([vq])(\d+)\.(\d*)([bhsd])")
_RE_LANE = re.compile(r"\[(0x[0-9a-fA-F]+|\d+)\]")
_RE_VREG = re.compile(r"\b[ vq]?([vq])(\d+)")


def _split_ops(op_str):
    """Split on commas that are not inside [] or {}."""
    out, cur, depth = [], [], 0
    for ch in op_str:
        if ch in "[{":
            depth += 1
        elif ch in "]}":
            depth -= 1
        if ch == "," and depth == 0:
            out.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
    if cur:
        out.append("".join(cur).strip())
    return out


def _operands(ins):
    toks = _split_ops(ins.op_str)
    out = []
    for idx, op in enumerate(ins.operands):
        if op.type == capstone.arm64.ARM64_OP_REG:
            name = ins.reg_name(op.reg)
            if name == "lr":
                name = "x30"
            elif name == "fp":
                name = "x29"
            # capstone drops the .8b/.16b/.4s suffix from reg_name(); restore
            # it from the textual operand so lane widths stay accurate.
            if idx < len(toks):
                m = re.search(r"[vq]\d+(?:\.\d*[bhsd])?(?:\[[^\]]+\])?", toks[idx])
                if m and re.match(r"[vq]\d+", name):
                    name = m.group(0)
            out.append(name)
        elif op.type == capstone.arm64.ARM64_OP_IMM:
            out.append("#" + hex(op.imm))
        elif getattr(capstone.arm64, "ARM64_OP_FP", None) is not None and \
                op.type == capstone.arm64.ARM64_OP_FP:
            out.append("#" + repr(op.fp))
        elif op.type == capstone.arm64.ARM64_OP_MEM:
            base = ins.reg_name(op.mem.base) if op.mem.base else "xzr"
            out.append("[" + base + (", #" + hex(op.mem.disp) if op.mem.disp else "") + "]")
        else:
            out.append("")
    return out


def _layout(tok, default=("s", 1, True)):
    """Return (letter, count, full128) for a vector-register operand."""
    m = _RE_LAYOUT.search(tok)
    if m:
        letter = m.group(4)
        count = int(m.group(3)) if m.group(3) else 16 // LANE_BITS[letter]
        return letter, count, count * LANE_BITS[letter] == 128
    return default


def _vreg(tok):
    m = re.match(r"[vqds](\d+)", tok.strip())
    return int(m.group(1)) if m else None


def _fp_reg(tok):
    """Register index for a scalar FP alias (bN/hN/sN/dN) or v/q alias."""
    m = re.match(r"[a-z]?(\d+)", tok.strip())
    if not m:
        raise NotImplementedError("scene_fp: scalar FP register " + tok)
    return int(m.group(1))


def _reject_fp16(ins, ops):
    if any(re.match(r"h\d+", t.strip()) for t in ops):
        raise NotImplementedError("scene_fp: FP16 form " + ins.op_str)


def _lane(tok):
    m = _RE_LANE.search(tok)
    return int(m.group(1), 0) if m else 0


def _is_gpr(tok):
    return bool(re.match(r"[wx]\d+|sp|xzr|wzr|lr|fp", tok.strip()))


def _is_scalar_fp(tok):
    return bool(re.match(r"[sdh]\d+", tok.strip()))


def _is_vec(tok):
    return bool(re.match(r"[vq]\d+", tok.strip()))


# Mnemonics that are *always* FP/SIMD (including SVE/SME, which we trap).
FP_ALWAYS = set("""
fmov fabs fneg fsqrt fadd fsub fmul fdiv fmax fmin fmaxnm fminnm fmulx fabd
fmadd fmsub fnmadd fnmsub fnmul fcmp fcmpe fccmp fccmpe fcsel fcvt fcvtas fcvtau
fcvtms fcvtmu fcvtps fcvtpu fcvtzs fcvtzu scvtf ucvtf
faddp fmaxp fminp fmaxnmp fminnmp fmaxv fminv fmaxnmv fminnmv faddv
frintn frintp frintm frintz
movi mvni dup ins umov smov
ld1 st1 ld1r ld2 ld2r ld3 ld3r ld4 ld4r st2 st3 st4
ushr sshr shl ushl sshl usra ssra uqshl sqshl sqshlu uqrshl sqrshl urshr srshr ursra srsra
ushll sshll ushll2 sshll2 shrn shrn2 rshrn rshrn2
uaddw saddw usubw ssubw uaddw2 saddw2 usubw2 ssubw2
uaddlp saddlp uadalp sadalp uabd sabd uaba saba uabdl sabdl uabdl2 sabdl2
uaddl saddl usubl ssubl uaddl2 saddl2 usubl2 ssubl2 xtn xtn2 sqxtn sqxtn2 uqxtn uqxtn2
sqxtun sqxtun2 sqshrun sqshrun2 sqrshrn sqrshrn2
umull2 smull2 umlal2 smlal2 umlsl smlsl mla mls
uzp1 uzp2 zip1 zip2 trn1 trn2 ext tbl tbx bsl bit bif
cmeq cmhi cmhs cmgt cmge cmle cmlt cmtst fcmeq fcmgt fcmge fcmlt fcmle fcmtst
sqadd sqsub uqadd uqsub shadd uhadd srhadd urhadd smax smin umax umin addv uaddv smaxv sminv umaxv uminv
sadic qdmulh sqdmulh sqrdmulh sqdmulh2 pmull pmull2 sha1h sha1su0 sha1su1
sha256h sha256h2 sha256su0 sha256su1 aesd aese aesmc aesimc
crc32b crc32h crc32w crc32x crc32cb crc32ch crc32cw crc32cx
""".split())

# Ambiguous mnemonics: FP only when the destination is an FP/vector register.
FP_IF_DEST_FP = {"mov", "add", "sub", "mul", "and", "orr", "eor", "bic",
                 "orn", "mvn", "not", "neg", "umull", "smull", "umlal",
                 "smlal", "smlsl", "umlsl", "rev64", "rev32", "rev16"}

# Normal memory is owned by the scalar agent (it writes the same canonical
# bank via set_fp_bits/get_fp_bits); do not lower it here.
SCALAR_MEMORY = {"ldr", "ldur", "ldrb", "ldrh", "ldrsh", "ldrsb", "ldrsw",
                 "ldursw", "ldurb", "ldurh", "ldursh", "str", "stur",
                 "strb", "strh", "sturb", "sturh", "ldp", "stp", "ldpsw",
                 "prfm", "prfum", "ldar", "stlr", "ldarb", "stlr"}


def _classify(ins, ops):
    m = ins.mnemonic
    if m in SCALAR_MEMORY:
        return False
    if m in FP_ALWAYS:
        return True
    if m in FP_IF_DEST_FP:
        if ops and (_is_vec(ops[0]) or _is_scalar_fp(ops[0])):
            return True
        # A GPR destination with a vector-lane source (mov w8, v0.s[1]) is
        # still a canonical FP/SIMD op: fall through to the generic check.
    # Any SVE/SME predicate or scalable vector operand is an FP form we do not
    # support; trap instead of letting legacy silently mis-lower it.
    if ops and re.match(r"[zp]\d+", ops[0]):
        return True
    # Any vector / scalar-FP operand belongs to the canonical v128 bank.
    # Legacy must never see it (it uses f32 globals and aliases D with X).
    # Unhandled forms go through _HANDLERS and raise -> explicit PC trap.
    if any(re.match(r"[vq]\d+", t.strip()) or re.match(r"[sdh]\d+", t.strip())
           for t in ops if t and not t.startswith("#")):
        return True
    return False


def lower(ins):
    """Public hook: see module docstring for the return-value contract."""
    ops = _operands(ins)
    if not _classify(ins, ops):
        return None
    m = ins.mnemonic
    # FP16 arithmetic is not represented in this ABI; individual handlers
    # reject h-register sources.  H is a valid *reduction destination* alias.
    fn = _HANDLERS.get(m)
    if fn is None:
        raise NotImplementedError("scene_fp: unsupported FP/SIMD form %s %s"
                                  % (m, ins.op_str))
    out = bytearray()
    try:
        fn(ins, ops, out)
    except NotImplementedError:
        raise
    except Exception as exc:
        # Any parse/shape failure on an FP form means "not covered" -- never
        # let it degrade into a silently wrong legacy lowering.
        raise NotImplementedError("scene_fp: unsupported FP/SIMD form %s %s (%s)" %
                                  (m, ins.op_str, exc)) from exc
    return bytes(out)


# ---------------------------------------------------------------------------
# FMOV -- scalar bit-copies, immediates and vector lane transfers
# ---------------------------------------------------------------------------
def _imm_num(tok):
    s = tok.strip()
    if s.startswith("#"):
        s = s[1:]
    if s.startswith("="):
        s = s[1:]
    return float(s)


def _fmov(ins, ops, out):
    if len(ops) < 2:
        # ``fmov sN, #imm`` where capstone sometimes folds the immediate.
        m = re.search(r"#[^,]+", ins.op_str)
        if not m:
            raise NotImplementedError("scene_fp: fmov form " + ins.op_str)
        ops = [ops[0], m.group(0)]
    dst, src = ops[0], ops[1]

    # half precision is not implemented anywhere in this translator
    if "h" in re.findall(r"\bh\d+\b", " ".join(ops)):
        raise NotImplementedError("scene_fp: FP16 fmov " + ins.op_str)

    # scalar immediate
    if src.startswith("#"):
        val = _imm_num(src)
        if _is_vec(dst):
            letter, _, full = _layout(dst)
            if letter == "s":
                code = _f32const(val) + T.vop(SPLAT["fs"])
            elif letter == "d":
                code = _f64const(val) + T.vop(SPLAT["fd"])
            else:
                raise NotImplementedError("scene_fp: fmov vector imm " + ins.op_str)
            out += code
            _masked(out, full)
            out += T.vset(_vreg(dst))
            return
        if dst.startswith("d"):
            out += _set_d(T.reg_id(dst), _f64const(val))
        elif dst.startswith("s"):
            out += _set_s(T.reg_id(dst), _f32const(val))
        else:
            raise NotImplementedError("scene_fp: fmov immediate " + ins.op_str)
        return

    # vector lane -> scalar  (fmov s0, v1.s[0] / fmov d0, v1.d[0])
    lm = _RE_LANE.search(src)
    if lm and _is_vec(src) and (dst.startswith(("s", "d"))):
        r = _vreg(src)
        lane = int(lm.group(1), 0)
        letter, _, _ = _layout(src, ("s", 1, False))
        if dst.startswith("d") and letter == "d":
            out += _set_d(T.reg_id(dst),
                          T.vget(r) + T.vop(EXTRACT["fd"], bytes([lane])))
        elif dst.startswith("s") and letter == "s":
            out += _set_s(T.reg_id(dst),
                          T.vget(r) + T.vop(EXTRACT["fs"], bytes([lane])))
        else:
            raise NotImplementedError("scene_fp: fmov lane " + ins.op_str)
        return

    # scalar -> vector lane (fmov v0.s[0], w1 / fmov v0.d[1], x1)
    lm = _RE_LANE.search(dst)
    if lm and _is_vec(dst):
        r = _vreg(dst)
        lane = int(lm.group(1), 0)
        letter, _, _ = _layout(dst, ("s", 1, False))
        if letter == "s" and _is_gpr(src):
            code = _gs(src) + bytes([I32_WRAP, F32_REINTERPRET_I32])
            out += T.vget(r) + code + T.vop(REPLACE["fs"], bytes([lane])) + T.vset(r)
        elif letter == "d" and _is_gpr(src):
            code = _gs(src) + bytes([F64_REINTERPRET_I64])
            out += T.vget(r) + code + T.vop(REPLACE["fd"], bytes([lane])) + T.vset(r)
        else:
            raise NotImplementedError("scene_fp: fmov lane insert " + ins.op_str)
        return

    # vector copy: fmov v0.2d, v1.2d
    if _is_vec(dst) and _is_vec(src):
        out += T.vget(_vreg(src)) + T.vset(_vreg(dst))
        return

    # scalar register -> scalar register
    if dst.startswith("s") and src.startswith("s"):
        out += _set_s_bits(T.reg_id(dst), _get_s_bits(T.reg_id(src)))
    elif dst.startswith("d") and src.startswith("d"):
        out += _set_d_bits(T.reg_id(dst), _get_d_bits(T.reg_id(src)))
    # W/S bit copies
    elif dst.startswith("s") and src.startswith("w"):
        out += _set_s_bits(T.reg_id(dst), _gs(src) + bytes([I32_WRAP]))
    elif dst.startswith("w") and src.startswith("s"):
        out += _setg(T.reg_id(dst), _get_s_bits(T.reg_id(src)))
    elif dst.startswith("x") and src.startswith("s"):
        # FMOV Xd, Sn is not a real AArch64 instruction; keep old behaviour.
        out += _setg(T.reg_id(dst), _get_s_bits(T.reg_id(src)), wide=True)
    # X/D bit copies
    elif dst.startswith("d") and src.startswith("x"):
        out += _set_d_bits(T.reg_id(dst), _gs(src))
    elif dst.startswith("x") and src.startswith("d"):
        out += _setg(T.reg_id(dst), _get_d_bits(T.reg_id(src)), wide=True)
    # W/D bit copies (low 32 bits of D)
    elif dst.startswith("d") and src.startswith("w"):
        out += _set_d_bits(T.reg_id(dst), _gs(src) + bytes([I64_EXT_U32]))
    elif dst.startswith("w") and src.startswith("d"):
        out += _setg(T.reg_id(dst), _get_d_bits(T.reg_id(src)))
    else:
        raise NotImplementedError("scene_fp: fmov form " + ins.op_str)


# ---------------------------------------------------------------------------
# Scalar FP arithmetic / conversions
# ---------------------------------------------------------------------------
def _fp_src(tok, wide, as_bits=False):
    """WASM code pushing an f32/f64 value for a scalar FP operand."""
    if tok.startswith("#"):
        v = _imm_num(tok)
        return (_f64const(v) if wide else _f32const(v))
    r = T.reg_id(tok)
    if as_bits:
        return _get_d_bits(r) if wide else _get_s_bits(r)
    return _get_d(r) if wide else _get_f32(r)


def _get_f32(r):
    return _get_s(r)


def _scalar_arith(opname, ins, ops, out):
    _reject_fp16(ins, ops)
    wide = ops[0].startswith("d")
    tbl = F64 if wide else F32
    def src(i):
        return _fp_src(ops[i], wide)
    dst = T.reg_id(ops[0])
    write = _set_d if wide else _set_s

    if opname in ("fadd", "fsub", "fmul", "fdiv", "fmax", "fmin", "fabs",
                  "fneg", "fsqrt"):
        if opname in ("fabs", "fneg", "fsqrt"):
            out += write(dst, src(1) + bytes([tbl[opname.split("f", 1)[1]
                                                    if opname != "fabs" else "abs"]]))
        else:
            out += write(dst, src(1) + src(2) + bytes([tbl[opname[1:]]]))
        return

    if opname in ("fmaxnm", "fminnm"):
        # NaN-aware: prefer the numeric operand (AArch64 FMAXNM/FMINNM).
        opc = tbl["max" if opname == "fmaxnm" else "min"]
        def isnan(i):
            return src(i) + src(i) + bytes([tbl["eq"], I32_EQZ])
        # r1 = isnan(b) ? a : op(a, b)
        r1 = (src(1) + src(1) + src(2) + bytes([opc]) + isnan(2) + bytes([0x1b]))
        # r2 = isnan(a) ? b : r1
        out += write(dst, src(2) + r1 + isnan(1) + bytes([0x1b]))
        return

    if opname in ("fmadd", "fmsub", "fnmadd", "fnmsub"):
        # FMSUB is addend - product; FNMSUB is product - addend.
        left, addend = src(1), src(3)
        if opname in ("fmsub", "fnmadd"):
            left += bytes([tbl["neg"]])
        if opname in ("fnmadd", "fnmsub"):
            addend += bytes([tbl["neg"]])
        out += write(dst, left + src(2) + bytes([tbl["mul"]]) + addend + bytes([tbl["add"]]))
        return

    if opname == "fnmul":
        out += write(dst, src(1) + src(2) + bytes([tbl["mul"], tbl["neg"]]))
        return

    if opname == "fmulx":
        # FMAX* alternative; treat as fmul (rarely used scalar form).
        out += write(dst, src(1) + src(2) + bytes([tbl["mul"]]))
        return

    if opname in ("fcvtas", "fcvtau", "fcvtms", "fcvtmu", "fcvtps", "fcvtpu"):
        rnd = {"fcvtas": "nearest", "fcvtau": "nearest", "fcvtms": "floor",
               "fcvtmu": "floor", "fcvtps": "ceil", "fcvtpu": "ceil"}[opname]
        val = src(1) + bytes([tbl[rnd]])
        trunc_sat = 0xfc
        if ops[0].startswith("w"):
            sub = 0x01 if opname.endswith("u") else 0x00
            if wide:
                sub = 0x03 if opname.endswith("u") else 0x02
        else:
            sub = 0x05 if opname.endswith("u") else 0x04
            if wide:
                sub = 0x07 if opname.endswith("u") else 0x06
        out += _setg(T.reg_id(ops[0]), val + bytes([trunc_sat, sub]))
        return

    raise NotImplementedError("scene_fp: scalar FP form " + ins.op_str)


def _fcvtzs(ins, ops, out):
    _reject_fp16(ins, ops)
    unsigned = ins.mnemonic.endswith("u")
    src = ops[1]
    wide_src = src.startswith("d")
    val = _get_d(T.reg_id(src)) if wide_src else _get_s(T.reg_id(src))
    fbits = 0
    if len(ops) > 2 and ops[2].startswith("#"):
        fbits = int(ops[2][1:], 0)
    if fbits:
        val += (_f64const(float(1 << fbits)) if wide_src
                else _f32const(float(1 << fbits)))
        val += bytes([F64["mul"] if wide_src else F32["mul"]])
    if ops[0].startswith(("s", "d")):
        # FCVTZS/FCVTZU Sd,Sn / Dd,Dn: result goes back into the canonical
        # v128 bank as integer bits, not into a GPR global.
        dst_wide = ops[0].startswith("d")
        if dst_wide:
            sub = 0x07 if unsigned else 0x06
            out += _set_d_bits(T.reg_id(ops[0]), val + bytes([TRUNC_SAT, sub]))
        else:
            sub = 0x01 if unsigned else 0x00
            out += _set_s_bits(T.reg_id(ops[0]), val + bytes([TRUNC_SAT, sub]))
        return
    if ops[0].startswith("w"):
        sub = (0x01 if unsigned else 0x00) if not wide_src else (0x03 if unsigned else 0x02)
        out += _setg(T.reg_id(ops[0]), val + bytes([TRUNC_SAT, sub]))
    else:
        sub = (0x05 if unsigned else 0x04) if not wide_src else (0x07 if unsigned else 0x06)
        out += _setg(T.reg_id(ops[0]), val + bytes([TRUNC_SAT, sub]), wide=True)


def _scvtf(ins, ops, out):
    _reject_fp16(ins, ops)
    unsigned = ins.mnemonic.startswith("u")
    dst = ops[0]
    src = ops[1]
    wide_dst = dst.startswith("d")
    fbits = 0
    if len(ops) > 2 and ops[2].startswith("#"):
        fbits = int(ops[2][1:], 0)
    tbl = F64 if wide_dst else F32
    if src.startswith("w"):
        code = _gs(src) + bytes([I32_WRAP])
        conv = (0xb8 if unsigned else 0xb7) if wide_dst else (0xb3 if unsigned else 0xb2)
        code += bytes([conv])
    elif src.startswith("x"):
        code = _gs(src)
        conv = (0xba if unsigned else 0xb9) if wide_dst else (0xb5 if unsigned else 0xb4)
        code += bytes([conv])
    elif src.startswith(("s", "d")) and dst.startswith(("s", "d")):
        # Real SIMD/FP SCVTF Sd,Sn / Dd,Dn: the SOURCE register holds integer
        # bits, not an f32/f64 value.  Convert those bits like a GPR source.
        wide_src = src.startswith("d")
        code = (_get_d_bits(T.reg_id(src)) if wide_src
                else _get_s_bits(T.reg_id(src)))
        if wide_src:
            conv = (0xba if unsigned else 0xb9) if wide_dst else \
                   (0xb5 if unsigned else 0xb4)
        else:
            conv = (0xb8 if unsigned else 0xb7) if wide_dst else \
                   (0xb3 if unsigned else 0xb2)
        code += bytes([conv])
    else:
        raise NotImplementedError("scene_fp: scvtf form " + ins.op_str)
    if fbits:
        code += (_f64const(1.0 / (1 << fbits)) if wide_dst
                 else _f32const(1.0 / (1 << fbits)))
        code += bytes([tbl["mul"]])
    out += (_set_d(T.reg_id(dst), code) if wide_dst else _set_s(T.reg_id(dst), code))


def _fcvt_round(ins, ops, out):
    _reject_fp16(ins, ops)
    """FCVTAS/FCVTAU/FCVTMS/FCVTMU/FCVTPS/FCVTPU -> nearest/floor/ceil + trunc_sat."""
    m = ins.mnemonic
    rnd = {"fcvtas": "nearest", "fcvtau": "nearest", "fcvtms": "floor",
           "fcvtmu": "floor", "fcvtps": "ceil", "fcvtpu": "ceil"}[m]
    wide_src = ops[1].startswith("d")
    tbl = F64 if wide_src else F32
    val = _get_d(T.reg_id(ops[1])) if wide_src else _get_s(T.reg_id(ops[1]))
    val += bytes([tbl[rnd]])
    if ops[0].startswith("w"):
        sub = (0x01 if m.endswith("u") else 0x00) if not wide_src else \
              (0x03 if m.endswith("u") else 0x02)
        out += _setg(T.reg_id(ops[0]), val + bytes([TRUNC_SAT, sub]))
    else:
        sub = (0x05 if m.endswith("u") else 0x04) if not wide_src else \
              (0x07 if m.endswith("u") else 0x06)
        out += _setg(T.reg_id(ops[0]), val + bytes([TRUNC_SAT, sub]), wide=True)


def _fcvt(ins, ops, out):
    _reject_fp16(ins, ops)
    dst, src = ops[0], ops[1]
    if dst.startswith("d") and src.startswith("s"):
        out += _set_d(T.reg_id(dst), _get_s(T.reg_id(src)) + bytes([0xbb]))
    elif dst.startswith("s") and src.startswith("d"):
        out += _set_s(T.reg_id(dst), _get_d(T.reg_id(src)) + bytes([0xb6]))
    else:
        raise NotImplementedError("scene_fp: fcvt form " + ins.op_str)


def _fcmp(ins, ops, out):
    _reject_fp16(ins, ops)
    wide = ops[0].startswith("d")
    tbl = F64 if wide else F32
    def src(i):
        return _fp_src(ops[i], wide) if i < len(ops) else (
            _f64const(0.0) if wide else _f32const(0.0))
    def isnan(i):
        return src(i) + src(i) + bytes([tbl["eq"], I32_EQZ])
    def cmp(op, i, j):
        return src(i) + src(j) + bytes([tbl[op]])
    u = isnan(0) + isnan(1) + bytes([I32_OR])
    ordered = u + bytes([I32_EQZ])
    # N = ordered && a < b ; Z = ordered && a == b
    # C = unordered || a >= b ; V = unordered
    out += ordered + cmp("lt", 0, 1) + bytes([I32_AND, I64_EXT_U32, 0x24, 64])
    out += ordered + cmp("eq", 0, 1) + bytes([I32_AND, I64_EXT_U32, 0x24, 65])
    out += u + cmp("ge", 0, 1) + bytes([I32_OR, I64_EXT_U32, 0x24, 66])
    out += u + bytes([I64_EXT_U32, 0x24, 67])


def _fccmp(ins, ops, out):
    """FCCMP/FCCMPE: conditional floating-point compare.

    If the AArch64 condition is true against the *current* NZCV, compare and
    set flags exactly as FCMP (including unordered => N0 Z0 C1 V1).  If false,
    load the four flag bits from the #nzcv immediate.  FCCMPE also raises an
    invalid-operation exception on a quiet NaN; FPSR exceptions are not
    modelled by this ABI, but its flag results are identical.
    """
    cond = ins.op_str.split(",")[-1].strip()
    nzcv = 0
    if len(ops) > 2 and ops[2].startswith("#"):
        nzcv = int(ops[2].replace("#", "").replace("=", ""), 0)
    true_code = bytearray()
    _fcmp(ins, ops[:2], true_code)
    false_code = bytearray()
    for flag, shift in ((64, 3), (65, 2), (66, 1), (67, 0)):
        false_code += T.i64const((nzcv >> shift) & 1) + bytes([0x24, flag])
    out += (T.cond_i32(cond) + bytes([0x04, 0x40]) + true_code +
            bytes([0x05]) + false_code + bytes([0x0b]))


def _fcsel(ins, ops, out):
    _reject_fp16(ins, ops)
    cond = ins.op_str.split(",")[-1].strip()
    wide = ops[0].startswith("d")
    ty = 0x7c if wide else 0x7d
    val = (T.cond_i32(cond) + bytes([0x04, ty]) +
           _fp_src(ops[1], wide) + bytes([0x05]) +
           _fp_src(ops[2], wide) + bytes([0x0b]))
    out += (_set_d(T.reg_id(ops[0]), val) if wide
            else _set_s(T.reg_id(ops[0]), val))


# ---------------------------------------------------------------------------
# MOVI / MVNI -- construct the exact 16-byte pattern, never guess a splat
# ---------------------------------------------------------------------------
def _movi(ins, ops, out):
    tok = ops[0].strip()
    letter, count, full = _layout(tok, ("d", 1, False))
    if tok.startswith("d") and not tok.startswith("."):
        letter, count, full = "d", 1, False
    es = LANE_BITS[letter] // 8
    # MOVI/MVNI D and .2D: capstone supplies the already-expanded 64-bit
    # pattern (possibly as a negative hex), not a bare imm8.  Never truncate.
    m = re.search(r"#\s*(-?(?:0x[0-9a-f]+|\d+))", ins.op_str, re.I)
    if not m:
        raise NotImplementedError("scene_fp: movi without immediate " + ins.op_str)
    imm = int(m.group(1), 0)
    if letter == "d":
        mask = (1 << 64) - 1
        val = imm & mask
        if ins.mnemonic == "mvni":
            val = (~val) & mask
        pat = val.to_bytes(8, "little") * count
        if not full:
            pat += bytes(16 - len(pat))
        out += _vconst16(pat[:16]) + T.vset(_vreg(tok))
        return
    imm &= 0xff
    sm = re.search(r"\b(lsl|msl)\s+#\s*(\d+)", ins.op_str, re.I)
    sh, msl = (int(sm.group(2), 0), sm.group(1).lower() == "msl") if sm else (0, False)
    mask = (1 << (es * 8)) - 1
    if msl:
        # MSL: (imm << shift) | low-ones; inversion happens once, for MVNI.
        val = ((imm << sh) | ((1 << sh) - 1)) & mask
    else:
        val = (imm << sh) & mask
    if ins.mnemonic == "mvni":
        val = (~val) & mask
    pat = val.to_bytes(es, "little") * count
    if not full:
        pat += bytes(16 - len(pat))
    out += _vconst16(pat[:16]) + T.vset(_vreg(tok))


# ---------------------------------------------------------------------------
# Lane insert / extract: DUP, INS, UMOV, SMOV, FMOV lane forms
# ---------------------------------------------------------------------------
def _dup(ins, ops, out):
    dst = ops[0]
    src = ops[1]
    letter, count, full = _layout(dst)
    r = _vreg(dst)
    if _is_gpr(src):
        if letter == "d":
            code = _gs(src) + T.vop(SPLAT["d"])
        else:
            code = _gs(src) + bytes([I32_WRAP]) + T.vop(SPLAT[letter])
    elif _is_vec(src):
        sr = _vreg(src)
        lane = _lane(src)
        sl, _, _ = _layout(src, (letter, 1, False))
        # DUP is a bit-preserving lane copy: integer extract feeds integer
        # splat.  f32x4/f64x2.extract_lane would produce a float and fail V8
        # validation when splatted into i32x4/i64x2.
        code = T.vget(sr) + T.vop(EXTRACT[sl], bytes([lane])) + T.vop(SPLAT[letter])
    else:
        raise NotImplementedError("scene_fp: dup form " + ins.op_str)
    out += code
    _masked(out, full)
    out += T.vset(r)


def _ins_lane(ins, ops, out):
    dst, src = ops[0], ops[1]
    r = _vreg(dst)
    lane = _lane(dst)
    letter, _, _ = _layout(dst, ("s", 1, False))
    ek = REPLACE[letter]
    if _is_gpr(src):
        code = _gs(src) if letter == "d" else _gs(src) + bytes([I32_WRAP])
    elif _is_vec(src):
        sl, _, _ = _layout(src, (letter, 1, False))
        # Integer lane-pair bit copy (mov v24.d[1], v22.d[0] at 0xf316c):
        # i64x2.extract_lane -> i64x2.replace_lane, never f64x2.extract.
        code = T.vget(_vreg(src)) + T.vop(EXTRACT[sl], bytes([_lane(src)]))
    else:
        raise NotImplementedError("scene_fp: ins form " + ins.op_str)
    out += T.vget(r) + code + T.vop(ek, bytes([lane])) + T.vset(r)


def _mov_lane(ins, ops, out):
    """UMOV / SMOV: vector lane -> GPR."""
    dst, src = ops[0], ops[1]
    sr = _vreg(src)
    letter, _, _ = _layout(src, ("s", 1, False))
    lane = _lane(src)
    signed = ins.mnemonic == "smov"
    if letter == "b":
        code = T.vget(sr) + T.vop(EXTRACT_S["b"] if signed else EXTRACT["b"], bytes([lane]))
    elif letter == "h":
        code = T.vget(sr) + T.vop(EXTRACT_S["h"] if signed else EXTRACT["h"], bytes([lane]))
    elif letter in ("s", "d"):
        code = T.vget(sr) + T.vop(EXTRACT[letter], bytes([lane]))
        if signed and letter == "s":
            code += bytes([I64_EXT_S32])
    else:
        raise NotImplementedError("scene_fp: umov/smov form " + ins.op_str)
    if dst.startswith("x"):
        if letter != "d" and not (signed and letter == "s"):
            code += bytes([I64_EXT_U32 if not signed else I64_EXT_S32])
        out += code + T.reg_set(T.reg_id(dst))
    else:
        out += code + bytes([I64_EXT_U32]) + T.reg_set(T.reg_id(dst))


# ---------------------------------------------------------------------------
# Vector bitwise / integer arithmetic
# ---------------------------------------------------------------------------
def _vec_bitwise(ins, ops, out):
    dst = ops[0]
    r = _vreg(dst)
    m = ins.mnemonic
    if m in ("mvn", "not") or (m in ("not",) and len(ops) < 3):
        out += T.vget(_vreg(ops[1])) + T.vop(V_NOT)
    elif m == "bic":
        out += T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[2])) + T.vop(V_ANDNOT)
    elif m == "orn":
        out += (T.vget(_vreg(ops[2])) + T.vop(V_NOT) +
                T.vget(_vreg(ops[1])) + T.vop(V_OR))
    elif m == "and":
        out += T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[2])) + T.vop(V_AND)
    elif m == "orr":
        out += T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[2])) + T.vop(V_OR)
    elif m == "eor":
        out += T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[2])) + T.vop(V_XOR)
    else:
        raise NotImplementedError("scene_fp: vector bitwise " + ins.op_str)
    letter, _, full = _layout(dst)
    _masked(out, full)
    out += T.vset(r)


def _lane_splat_operand(tok, letter):
    """Shared checked operand path for integer MUL/MLA/MLS.

    A by-lane operand (vN.s[2]) is an integer lane extract followed by an
    integer splat; a plain vector operand is just a global get.  Splatting
    lanes keeps bit patterns intact (never f32/f64.extract_lane).
    """
    if _RE_LANE.search(tok):
        if not _is_vec(tok):
            raise NotImplementedError("scene_fp: lane operand " + tok)
        sl, _, _ = _layout(tok, (letter, 1, False))
        if sl != letter:
            raise NotImplementedError("scene_fp: lane width mismatch " + tok)
        lane = _lane(tok)
        if lane >= 128 // LANE_BITS[letter]:
            raise NotImplementedError("scene_fp: bad lane index " + tok)
        return (T.vget(_vreg(tok)) + T.vop(EXTRACT[letter], bytes([lane])) +
                T.vop(SPLAT[letter]))
    return T.vget(_vreg(tok))


def _vec_int_mla(ins, ops, out):
    """MLA/MLS integer vector: Vd = Vd +/- Vn * Vm (mod 2^lane bits)."""
    dst = ops[0]
    letter, _, full = _layout(dst)
    if letter not in ("b", "h", "s", "d"):
        raise NotImplementedError("scene_fp: %s on %s" % (ins.mnemonic, letter))
    a = T.vget(_vreg(ops[1]))
    b = _lane_splat_operand(ops[2], letter)
    acc = T.vget(_vreg(dst))
    opcode = ADD[letter] if ins.mnemonic == "mla" else SUB[letter]
    if letter == "b":
        # Wasm has no i8x16.mul. Multiply each half as words, then keep
        # the low byte of each product (modular arithmetic, no saturation).
        low = a + b + T.vop(EXTMUL_LOW_U["h"])
        high = a + b + T.vop(EXTMUL_LOW_U["h"] + 1) if full else _zero_vec()
        product = low + high + T.vop(V_SHUFFLE, bytes(range(0, 32, 2)))
    else:
        product = a + b + T.vop(MUL[letter])
    out += acc + product + T.vop(opcode)
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _vec_int_arith(ins, ops, out):
    dst = ops[0]
    letter, count, full = _layout(dst)
    r = _vreg(dst)
    m = ins.mnemonic
    if m == "add" and letter in ADD:
        opc = ADD[letter]
    elif m == "sub" and letter in SUB:
        opc = SUB[letter]
    elif m == "mul" and letter in MUL:
        opc = MUL[letter]
    elif m in ("neg", "abs"):
        opc = (NEG_I if m == "neg" else ABS_I)[letter]
        out += T.vget(_vreg(ops[1])) + T.vop(opc)
        _masked(out, full)
        out += T.vset(r)
        return
    else:
        raise NotImplementedError("scene_fp: vector integer %s %s" % (m, ins.op_str))
    second = (_lane_splat_operand(ops[2], letter) if m == "mul"
              else T.vget(_vreg(ops[2])))
    out += T.vget(_vreg(ops[1])) + second + T.vop(opc)
    _masked(out, full)
    out += T.vset(r)


def _vec_sat_arith(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    tbl = {"sqadd": SAT_ADD_S, "uqadd": SAT_ADD_U,
           "sqsub": SAT_SUB_S, "uqsub": SAT_SUB_U}[ins.mnemonic]
    if letter == "s" and ins.mnemonic == "uqsub":
        # Core SIMD has no i32x4.sub_sat_u.  result = a-b, clamped to 0:
        # mask = b >u a ; bitselect(mask, 0, a-b).
        a = T.vget(_vreg(ops[1]))
        b = T.vget(_vreg(ops[2]))
        cond = b + a + T.vop(CMP_I["s"] + CMP_OFF["gt_u"])  # b >u a
        diff = a + b + T.vop(SUB["s"])
        # v128.bitselect here is driven as (trueVec, falseVec, mask) by the
        # canonical emitter: select zero where b >u a, otherwise diff.
        out += _zero_vec() + diff + cond + T.vop(V_BITSELECT)
        _masked(out, full)
        out += T.vset(_vreg(dst))
        return
    if letter not in tbl:
        raise NotImplementedError("scene_fp: saturating %s on %s" % (ins.mnemonic, letter))
    out += (T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[2])) +
            T.vop(tbl[letter]))
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _vec_minmax(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    tbl = {"smin": MIN_S, "umin": MIN_U, "smax": MAX_S, "umax": MAX_U}[ins.mnemonic]
    if letter not in tbl:
        raise NotImplementedError("scene_fp: %s on %s" % (ins.mnemonic, letter))
    out += T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[2])) + T.vop(tbl[letter])
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _vec_cmp(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    cond = CMP_NAMES[ins.mnemonic]
    is_fp = ins.mnemonic.startswith("f")
    if is_fp:
        if letter == "h":
            raise NotImplementedError("scene_fp: FP16 vector compare " + ins.op_str)
        wide = letter == "d"
        tbl = CMP_F64 if wide else CMP_F32
        opc = tbl[cond]
        a = T.vget(_vreg(ops[1]))
        if ops[2].startswith("#"):
            b = _vconst16(bytes(16))
        else:
            b = T.vget(_vreg(ops[2]))
        out += a + b + T.vop(opc)
    else:
        if letter not in CMP_I or cond not in CMP_OFF:
            raise NotImplementedError("scene_fp: compare %s on %s" % (ins.mnemonic, letter))
        a = T.vget(_vreg(ops[1]))
        if ops[2].startswith("#"):
            b = _vconst16(bytes(16))
        else:
            b = T.vget(_vreg(ops[2]))
        out += a + b + T.vop(CMP_I[letter] + CMP_OFF[cond])
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _cmtst(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    out += (T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[2])) + T.vop(V_AND) +
            _vconst16(bytes(16)) + T.vop(CMP_I[letter] + CMP_OFF["ne"]))
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _right_shift(src, letter, shift, signed):
    # AArch64 can shift by the full lane width; Wasm masks its shift count.
    bits = LANE_BITS[letter]
    if shift == bits:
        if not signed:
            return _zero_vec()
        shift -= 1
    opcode = SHR_S[letter] if signed else SHR_U[letter]
    return src + T.i32const(shift) + T.vop(opcode)


def _rounded_right_shift(src, letter, shift, signed):
    # Add the highest discarded bit after shifting to avoid lane overflow.
    bit = _right_shift(src, letter, shift - 1, False)
    one = _vconst16(_splat_bytes(letter, 1, False))
    return (_right_shift(src, letter, shift, signed) + bit + one +
            T.vop(V_AND) + T.vop(ADD[letter]))


def _vec_shift(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst, ("d", 1, False))  # scalar D shares the low i64 lane
    if not ops[2].startswith("#"):
        raise NotImplementedError("scene_fp: variable shift " + ins.op_str)
    shift = int(ops[2][1:], 0)
    src = T.vget(_vreg(ops[1]))
    if ins.mnemonic == "shl":
        out += src + T.i32const(shift) + T.vop(SHL[letter])
    else:
        out += _right_shift(src, letter, shift, ins.mnemonic == "sshr")
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _vec_rshift(ins, ops, out):
    """Shift right, optionally round and/or add to the destination."""
    dst = ops[0]
    letter, _, full = _layout(dst, ("d", 1, False))
    shift = int(ops[2][1:], 0)
    m = ins.mnemonic
    src = T.vget(_vreg(ops[1]))
    shift_right = _rounded_right_shift if m[1] == "r" else _right_shift
    val = shift_right(src, letter, shift, m.startswith("s"))
    if m.endswith("sra"):
        val = T.vget(_vreg(dst)) + val + T.vop(ADD[letter])
    out += val
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _vec_sat_shift(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    m = ins.mnemonic
    if m not in ("uqshl", "sqshl", "sqshlu") or not ops[2].startswith("#"):
        raise NotImplementedError("scene_fp: %s form %s" % (m, ins.op_str))
    sh = int(ops[2][1:], 0)
    a = T.vget(_vreg(ops[1]))
    shifted = a + T.i32const(sh) + T.vop(SHL[letter])
    bits = LANE_BITS[letter]
    umax = (1 << bits) - 1
    smax = (1 << (bits - 1)) - 1
    smin = -(1 << (bits - 1))
    if m == "uqshl":
        shifted += _vconst16(_splat_bytes(letter, umax, False)) + T.vop(MIN_U[letter])
    elif m == "sqshl":
        shifted += (_vconst16(_splat_bytes(letter, smax, True)) + T.vop(MAX_S[letter]) +
                    _vconst16(_splat_bytes(letter, smin, True)) + T.vop(MIN_S[letter]))
    else:
        shifted += (_vconst16(_splat_bytes(letter, umax, False)) + T.vop(MIN_U[letter]))
    out += shifted
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _splat_bytes(letter, val, signed):
    n = LANE_BITS[letter] // 8
    if signed:
        span = 1 << (8 * n)
        val = ((val + (span >> 1)) % span) - (span >> 1)
        raw = val.to_bytes(n, "little", signed=True)
    else:
        raw = (val & ((1 << (8 * n)) - 1)).to_bytes(n, "little")
    return raw * (16 // n)


def _vec_variable_shift(ins, ops, out):
    """USHL / SSHL: per-lane variable shift by the *signed low 8 bits* of Vm.

    AArch64: negative amounts mean right shift (logical for USHL, arithmetic
    for SSHL); magnitudes >= lane width give zero / sign-fill respectively.
    WASM shifts use modulo counts, so every count is clamped before use.
    """
    dst = ops[0]
    letter, count, full = _layout(dst)
    if letter not in ("b", "h", "s", "d"):
        raise NotImplementedError("scene_fp: variable shift on " + letter)
    arithmetic = ins.mnemonic == "sshl"
    bits = LANE_BITS[letter]
    wide = letter == "d"
    const = T.i64const if wide else T.i32const
    op_and = 0x83 if wide else I32_AND
    op_shl = 0x86 if wide else 0x74
    op_shr_u = 0x88 if wide else 0x76
    op_shr_s = 0x87 if wide else 0x75
    op_ge_u = 0x5a if wide else 0x4f            # >= unsigned
    op_lt_s = 0x53 if wide else 0x48            # < signed
    op_sub = 0x7d if wide else 0x6b
    se = (64 if wide else 32) - 8

    result = _zero_vec()
    for lane in range(count):
        src = T.vget(_vreg(ops[1])) + T.vop(EXTRACT[letter], bytes([lane]))
        raw = T.vget(_vreg(ops[2])) + T.vop(EXTRACT[letter], bytes([lane]))
        amt8 = raw + const(0xff) + bytes([op_and])
        # sign-extend the signed 8-bit amount (BOTH USHL and SSHL)
        s8 = (amt8 + const(se) + bytes([op_shl]) +
              const(se) + bytes([op_shr_s]))
        neg = const(0) + s8 + bytes([op_sub])
        is_neg = s8 + const(0) + bytes([op_lt_s])
        mag = neg + s8 + is_neg + bytes([0x1b])   # abs(s8): neg if negative

        ge_bits = mag + const(bits) + bytes([op_ge_u])
        clamped = const(bits - 1) + mag + ge_bits + bytes([0x1b])

        # left: src << mag (clamped), zero when mag >= bits
        left = src + clamped + bytes([op_shl])
        left = const(0) + left + ge_bits + bytes([0x1b])

        if arithmetic:
            # SSHL right: arithmetic.  b/h lanes need sign extension first.
            asrc = src
            if letter == "b":
                asrc = (src + const(24) + bytes([op_shl]) +
                        const(24) + bytes([op_shr_s]))
            elif letter == "h":
                asrc = (src + const(16) + bytes([op_shl]) +
                        const(16) + bytes([op_shr_s]))
            right = asrc + clamped + bytes([op_shr_s])
            signfill = asrc + const(bits - 1) + bytes([op_shr_s])
            right = signfill + right + ge_bits + bytes([0x1b])
        else:
            # USHL right: logical, zero when mag >= bits
            right = src + clamped + bytes([op_shr_u])
            right = const(0) + right + ge_bits + bytes([0x1b])

        # select(true, false, cond): right if negative else left
        lane_val = right + left + is_neg + bytes([0x1b])
        result += lane_val + T.vop(REPLACE[letter], bytes([lane]))
    out += result
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _vec_widen_shift(ins, ops, out):
    dst = ops[0]
    letter, count, full = _layout(dst)
    m = ins.mnemonic
    high = m.endswith("2")
    unsigned = m.startswith("u")
    tbl = EXTEND_LOW_U if unsigned else EXTEND_LOW_S
    if letter not in tbl:
        raise NotImplementedError("scene_fp: widen %s on %s" % (m, letter))
    ext = tbl[letter] + (1 if high else 0)
    sh = int(ops[2][1:], 0) if len(ops) > 2 and ops[2].startswith("#") else 0
    out += (T.vget(_vreg(ops[1])) + T.vop(ext) + T.i32const(sh) +
            T.vop(SHL[letter]))
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _narrow_lanes(src, sl, dl, mode):
    """Narrow a v128 expression to 8 result bytes in the low half."""
    if mode != "trunc" and dl in NARROW_U:
        if mode == "sat_u":
            # Wasm narrow_u interprets its inputs as signed. Clamp AArch64's
            # unsigned inputs before the narrowing operation can see their MSB.
            maximum = (1 << LANE_BITS[dl]) - 1
            src += _vconst16(_splat_bytes(sl, maximum, False)) + T.vop(MIN_U[sl])
        opcode = NARROW_S[dl] if mode == "sat_s" else NARROW_U[dl]
        return src + _zero_vec() + T.vop(opcode)
    if mode != "trunc" and sl == "d":
        # No i64x2 min/max or narrow: clamp per scalar lane, wrap to i32.
        lo, hi = (-0x80000000, 0x7fffffff) if mode == "sat_s" else (0, 0xffffffff)
        gt = 0x56 if mode == "sat_u" else 0x55   # i64.gt_u / gt_s
        code = _zero_vec()
        for k in range(2):
            v = src + T.vop(EXTRACT["d"], bytes([k]))
            over = v + T.i64const(hi) + bytes([gt])
            v = T.i64const(hi) + v + over + bytes([0x1b])
            if mode != "sat_u":
                under = v + T.i64const(lo) + bytes([0x53])  # i64.lt_s
                v = T.i64const(lo) + v + under + bytes([0x1b])
            code += v + bytes([I32_WRAP]) + T.vop(REPLACE["s"], bytes([k]))
        return code
    # Byte-shuffle truncation: keep the low bytes of every source lane.
    es_src = LANE_BITS[sl] // 8
    es_dst = LANE_BITS[dl] // 8
    idx = [lane * es_src + byte for lane in range(16 // es_src)
           for byte in range(es_dst)]
    idx += [16 + i for i in range(8)]
    return src + _zero_vec() + T.vop(V_SHUFFLE, bytes(idx))


def _vec_narrow(ins, ops, out):
    dst, source = ops[:2]
    m = ins.mnemonic
    high = m.endswith("2")
    dl, count, _ = _layout(dst, (None, 0, False))
    sl, _, source_full = _layout(source, (None, 0, False))
    if (not source_full or dl not in ("b", "h", "s") or
            LANE_BITS[sl] != 2 * LANE_BITS[dl] or count * LANE_BITS[dl] != (128 if high else 64)):
        raise NotImplementedError("scene_fp: vector narrow " + ins.op_str)
    op = m.removesuffix("2")
    mode = {"xtn": "trunc", "shrn": "trunc", "rshrn": "round", "sqxtn": "sat_s", "uqxtn": "sat_u",
            "sqxtun": "sat_s_to_u", "sqshrun": "sat_s_to_u", "sqrshrn": "sat_s"}[op]
    src = T.vget(_vreg(source))
    if len(ops) == 3:
        shift = int(ops[2][1:], 0)
        if op in ("sqrshrn", "rshrn"):
            shift_right = _rounded_right_shift
        else:
            shift_right = _right_shift
        src = shift_right(src, sl, shift, op != "shrn")
    narrowed = _narrow_lanes(src, sl, dl, mode)
    if high:
        # High destination half = narrowed result; low half is preserved.
        out += (T.vget(_vreg(dst)) + narrowed +
                T.vop(V_SHUFFLE, bytes(list(range(8)) + [16 + i for i in range(8)])))
    else:
        out += narrowed              # low form zeroes the high half
    out += T.vset(_vreg(dst))


def _vec_widen_mul(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    m = ins.mnemonic
    high = m.endswith("2")
    unsigned = m.startswith("u")
    add = "mlal" in m
    sub = "mlsl" in m
    tbl = EXTMUL_LOW_U if unsigned else EXTMUL_LOW_S
    if letter not in tbl:
        raise NotImplementedError("scene_fp: widen multiply %s on %s" % (m, letter))
    if len(ops) > 2 and _is_vec(ops[2]) and _RE_LANE.search(ops[2]):
        raise NotImplementedError("scene_fp: widen multiply by lane " + ins.op_str)
    sh_code = tbl[letter] + (1 if high else 0)
    code = (T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[2])) + T.vop(sh_code))
    if add:
        code = T.vget(_vreg(dst)) + code + T.vop(ADD[letter])
    elif sub:
        code = T.vget(_vreg(dst)) + code + T.vop(SUB[letter])
    out += code
    _masked(out, full)
    out += T.vset(_vreg(dst))


# ---------------------------------------------------------------------------
# Shuffles / table lookups / bit selects
# ---------------------------------------------------------------------------
def _shuffle_pair(ins, ops, out):
    m = ins.mnemonic
    dst = ops[0]
    letter, count, full = _layout(dst)
    es = LANE_BITS[letter] // 8
    n = (16 if full else 8) // es
    a = T.vget(_vreg(ops[1]))
    b = T.vget(_vreg(ops[2]))
    idx = []
    if m.startswith("uzp"):
        parity = 0 if m == "uzp1" else 1
        for j in range(n):
            k = 2 * j + parity
            # n is the ACTIVE lanes per source: 16/es for a full 128-bit
            # view, but 8/es for a narrow 64-bit view.  Switching to Vm at
            # 16/es would consume Vn's inactive high half.
            base = 0 if k < n else 16
            k %= n
            idx += [base + k * es + o for o in range(es)]
    elif m.startswith("zip"):
        half = n // 2
        off = 0 if m == "zip1" else half
        for j in range(half):
            idx += [(off + j) * es + o for o in range(es)]
            idx += [16 + (off + j) * es + o for o in range(es)]
    elif m.startswith("trn"):
        off = 0 if m == "trn1" else 1
        idx = []
        for j in range(n // 2):
            e = 2 * j + off
            idx += [e * es + o for o in range(es)]
            idx += [16 + e * es + o for o in range(es)]
    else:
        raise NotImplementedError("scene_fp: shuffle " + ins.op_str)
    idx = (idx + [0] * 16)[:16]
    out += a + b + T.vop(V_SHUFFLE, bytes(idx))
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _ext(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    sh = int(ops[3][1:], 0) if len(ops) > 3 and ops[3].startswith("#") else 0
    if full:
        # Vn bytes 0..15 concatenated with Vm bytes 16..31, rotated by sh.
        idx = [(sh + i) % 32 for i in range(16)]
    else:
        # 64-bit view: concatenate the LOW 8 bytes of Vn (Wasm indices 0..7)
        # with the LOW 8 bytes of Vm (Wasm indices 16..23).  A rotated index
        # >= 8 must be mapped into Vm's half, not Vn's inactive high bytes.
        idx = []
        for i in range(8):
            x = (sh + i) % 16
            idx.append(x if x < 8 else 8 + x)
        idx += [0] * 8
    out += (T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[2])) +
            T.vop(V_SHUFFLE, bytes(idx)))
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _rev(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    group = {"rev64": 8, "rev32": 4, "rev16": 2}[ins.mnemonic]
    es = LANE_BITS[letter] // 8            # reverse elements, preserve their bytes
    per_group = max(1, group // es)
    idx = []
    for base in range(0, 16, group):
        for i in range(group):
            elem = i // es
            idx.append(base + (per_group - 1 - elem) * es + (i % es))
    # i8x16.shuffle is binary: the second operand is ignored by our index
    # pattern but must still be on the stack (REV64/REV32 V8 failure).
    out += (T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[1])) +
            T.vop(V_SHUFFLE, bytes(idx[:16])))
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _tbl(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    braced = re.search(r"\{([^}]*)\}", ins.op_str)
    if not braced:
        raise NotImplementedError("scene_fp: tbl form " + ins.op_str)
    tables = re.findall(r"v\d+", braced.group(1))[:4]
    if not tables:
        raise NotImplementedError("scene_fp: tbl form " + ins.op_str)
    # The index register is independent of the brace list: the last raw
    # comma-separated token (capstone operand indices inside a register list
    # do not line up with the textual operands).
    indices = T.vget(_vreg(_split_ops(ins.op_str)[-1]))
    chunks = []
    for k, table in enumerate(tables):
        adj = indices
        if k:
            adj = (adj + T.i32const((-16 * k) & 0xff) + T.vop(SPLAT["b"]) +
                   T.vop(ADD["b"]))
        chunks.append(T.vget(_vreg(table)) + adj + T.vop(V_SWIZZLE))
    # Wasm swizzle returns 0 for indices >= 16.  After each bias, only one
    # table's 16-byte range is in 0..15, so OR-ing the swizzles is exact.
    out += chunks[0]
    for chunk in chunks[1:]:
        out += chunk + T.vop(V_OR)
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _bitwise_select(ins, ops, out):
    """BSL/BIT/BIF verified on Apple M2 against the native encodings."""
    d, n, m = (_vreg(ops[0]), _vreg(ops[1]), _vreg(ops[2]))
    # v128.bitselect(a, b, mask) selects a where mask bits are 1.
    if ins.mnemonic == "bsl":       # Vd = (Vn & Vd) | (Vm & ~Vd)
        out += T.vget(n) + T.vget(m) + T.vget(d) + T.vop(V_BITSELECT)
    elif ins.mnemonic == "bit":     # Vd = (Vn & Vm) | (Vd & ~Vm)
        out += T.vget(n) + T.vget(d) + T.vget(m) + T.vop(V_BITSELECT)
    else:                           # bif: (Vd & Vm) | (Vn & ~Vm)
        out += T.vget(d) + T.vget(n) + T.vget(m) + T.vop(V_BITSELECT)
    letter, _, full = _layout(ops[0])
    _masked(out, full)
    out += T.vset(d)


def _sqdmulh(ins, ops, out):
    """SQDMULH: signed saturating doubling multiply high.

    (a*b*2) >> width == (a*b) >> (width-1); the latter avoids 64-bit overflow
    for 32-bit lanes.  Results saturate to the signed lane range.
    """
    dst = ops[0]
    letter, count, full = _layout(dst)
    if letter not in ("h", "s"):
        raise NotImplementedError("scene_fp: sqdmulh on " + letter)
    extract = EXTRACT_S["h"] if letter == "h" else EXTRACT["s"]
    replace = REPLACE[letter]
    bits = LANE_BITS[letter]
    hi = (1 << (bits - 1)) - 1
    lo = -(1 << (bits - 1))
    shift = bits - 1

    by_lane = bool(_RE_LANE.search(ops[2]))
    lane_index = int(_RE_LANE.search(ops[2]).group(1), 0) if by_lane else 0
    if by_lane and lane_index >= 128 // bits:
        raise NotImplementedError("scene_fp: sqdmulh lane " + ops[2])

    result = _zero_vec()
    for lane in range(count):
        a = T.vget(_vreg(ops[1])) + T.vop(extract, bytes([lane]))
        b_index = lane_index if by_lane else lane
        b = T.vget(_vreg(ops[2])) + T.vop(extract, bytes([b_index]))
        shifted = (a + bytes([I64_EXT_S32]) + b + bytes([I64_EXT_S32, 0x7e]) +
                   T.i64const(shift) + bytes([0x87]))     # i64.mul, shr_s
        # clamp high then low (plain select: true, false, cond)
        over = shifted + T.i64const(hi) + bytes([0x55])   # i64.gt_s
        clamped = (T.i64const(hi) + shifted + over + bytes([0x1b]))
        under = clamped + T.i64const(lo) + bytes([0x53])  # i64.lt_s
        val = (T.i64const(lo) + clamped + under + bytes([0x1b, I32_WRAP]) +
               T.vop(replace, bytes([lane])))
        result += val
    out += result
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _pairwise_add_long(ins, ops, out):
    """UADDLP/SADDLP and UADALP/SADALP.

    Sum adjacent source pairs into destination lanes twice as wide; the
    accumulating variants add to the existing destination lanes.  UADDL is a
    different (non-pairwise) operation and is not handled here.
    """
    dst = ops[0]
    dl, count, full = _layout(dst)
    sl, _, _ = _layout(ops[1], ("b" if dl == "h" else "h", 1, False))
    signed = ins.mnemonic.startswith("s")
    accumulate = "adalp" in ins.mnemonic
    if dl not in ("h", "s", "d") or sl not in ("b", "h", "s"):
        raise NotImplementedError("scene_fp: pairwise add " + ins.op_str)
    if LANE_BITS[sl] * 2 != LANE_BITS[dl]:
        raise NotImplementedError("scene_fp: pairwise widths " + ins.op_str)

    extract = EXTRACT_S[sl] if signed else EXTRACT[sl]
    if sl == "s":
        extract = EXTRACT["s"]       # i32 lanes; signedness only affects sum
    replace = REPLACE[dl]
    acc_extract = EXTRACT_S["h"] if dl == "h" else EXTRACT[dl]

    result = _zero_vec()
    for i in range(count):
        a = T.vget(_vreg(ops[1])) + T.vop(extract, bytes([2 * i]))
        b = T.vget(_vreg(ops[1])) + T.vop(extract, bytes([2 * i + 1]))
        val = a + bytes([I64_EXT_U32 if not signed and sl != "s" else
                         I64_EXT_S32 if signed and sl != "s" else I64_EXT_S32]) + \
              b + bytes([I64_EXT_U32 if not signed and sl != "s" else
                         I64_EXT_S32 if signed and sl != "s" else I64_EXT_S32,
                         0x7c])            # i64.add
        if accumulate:
            prev = T.vget(_vreg(dst)) + T.vop(acc_extract, bytes([i]))
            if dl != "d":
                prev += bytes([I64_EXT_U32])
            val += prev + bytes([0x7c])
        if dl != "d":
            val += bytes([I32_WRAP])
        result += val + T.vop(replace, bytes([i]))
    out += result
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _abs_diff(ins, ops, out):
    """UABD/SABD and UABA/SABA, with wrap at the lane width."""
    dst = ops[0]
    letter, _, full = _layout(dst)
    signed = ins.mnemonic.startswith("s")
    accumulate = ins.mnemonic.endswith("a")
    min_op = MIN_S[letter] if signed else MIN_U[letter]
    max_op = MAX_S[letter] if signed else MAX_U[letter]
    a, b = T.vget(_vreg(ops[1])), T.vget(_vreg(ops[2]))
    if accumulate:
        out += T.vget(_vreg(dst))  # Read the accumulator before writing any lane.
    out += (a + b + T.vop(max_op) + a + b + T.vop(min_op) +
            T.vop(SUB[letter]))
    if accumulate:
        out += T.vop(ADD[letter])
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _abs_diff_long(ins, ops, out):
    """UABDL/SABDL and '2' high-half forms: widen absolute differences."""
    dst = ops[0]
    dl, count, full = _layout(dst)
    sl = {"h": "b", "s": "h", "d": "s"}.get(dl)
    if sl is None or dl not in ("h", "s", "d"):
        raise NotImplementedError("scene_fp: abs-diff widen " + ins.op_str)
    signed = ins.mnemonic.startswith("s")
    high = ins.mnemonic.endswith("2")
    bits = LANE_BITS[sl]
    mask = (1 << bits) - 1
    ex = (EXTRACT_S[sl] if sl in EXTRACT_S else EXTRACT[sl]) if signed else EXTRACT[sl]
    # ADDL2/UABDL2 write the destination's HIGH lanes, sourced from the
    # source vector's high half (lane index count).
    off = count if high else 0

    def lane(reg, i):
        return T.vget(_vreg(reg)) + T.vop(ex, bytes([off + i]))

    result = T.vget(_vreg(dst)) if high else _zero_vec()
    for k in range(count // 2 if high else count):
        src_idx = count + k if high else k         # high source half
        dst_idx = count // 2 + k if high else k    # high destination half
        a, b = T.vget(_vreg(ops[1])) + T.vop(ex, bytes([src_idx])), \
               T.vget(_vreg(ops[2])) + T.vop(ex, bytes([src_idx]))
        diff = a + bytes([I64_EXT_S32 if signed else I64_EXT_U32]) + \
               b + bytes([I64_EXT_S32 if signed else I64_EXT_U32, 0x7d])
        val = diff + T.i64const(mask) + bytes([0x83, I32_WRAP])
        result += val + T.vop(REPLACE[dl], bytes([dst_idx]))
    out += result
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _widen_addsub(ins, ops, out):
    """U/S ADDL, ADDW, SUBL, SUBW (and high-half '2' variants).

    ADDL/SUBL widen *both* source lanes; ADDW/SUBW widen only the narrow
    (second) source and keep the first source at destination width.
    """
    dst = ops[0]
    dl, _, full = _layout(dst)
    if dl not in ("h", "s", "d"):
        raise NotImplementedError("scene_fp: widen add/sub dest " + ins.op_str)
    m = ins.mnemonic
    high = m.endswith("2")
    base = m[:-1] if high else m
    signed = base.startswith("s")
    is_sub = "sub" in base
    is_long = base.endswith("l")
    tbl = EXTEND_LOW_S if signed else EXTEND_LOW_U
    ext = tbl[dl] + (1 if high else 0)

    a = T.vget(_vreg(ops[1]))
    if is_long:
        a = a + T.vop(ext)
    b = T.vget(_vreg(ops[2])) + T.vop(ext)
    out += a + b + T.vop(SUB[dl] if is_sub else ADD[dl])
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _halving(ins, ops, out):
    """Full-precision halving add (overflow cannot wrap).

    SHADD  = (a & b) + ((a ^ b) >>s 1)
    UHADD  = (a & b) + ((a ^ b) >>u 1)
    SRHADD = (a | b) - ((a ^ b) >>s 1)
    URHADD = (a | b) - ((a ^ b) >>u 1)
    Splitting the common and differing bits avoids overflowing a lane
    before the division by two.
    """
    dst = ops[0]
    letter, _, full = _layout(dst)
    m = ins.mnemonic
    signed = m.startswith("s")
    rounded = m in ("srhadd", "urhadd")
    a = T.vget(_vreg(ops[1]))
    b = T.vget(_vreg(ops[2]))
    xor = a + b + T.vop(V_XOR)
    shifted = xor + T.i32const(1) + T.vop(SHR_S[letter] if signed else SHR_U[letter])
    if rounded:
        base = a + b + T.vop(V_OR)
        val = base + shifted + T.vop(SUB[letter])
    else:
        base = a + b + T.vop(V_AND)
        val = base + shifted + T.vop(ADD[letter])
    out += val
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _fabd(ins, ops, out):
    """FABD: absolute difference |a - b| (f32/f64, scalar or vector)."""
    _reject_fp16(ins, ops)
    dst = ops[0]
    if _is_vec(dst):
        letter, _, full = _layout(dst)
        if letter == "h":
            raise NotImplementedError("scene_fp: FP16 fabd " + ins.op_str)
        wide = letter == "d"
        tbl = F64V if wide else F32V
        out += (T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[2])) +
                T.vop(tbl["sub"]) + T.vop(tbl["abs"]))
        _masked(out, full)
        out += T.vset(_vreg(dst))
        return
    wide = dst.startswith("d")
    tbl = F64 if wide else F32
    get = _get_d if wide else _get_s
    val = (get(T.reg_id(ops[1])) + get(T.reg_id(ops[2])) +
           bytes([tbl["sub"], tbl["abs"]]))
    out += (_set_d(T.reg_id(dst), val) if wide else _set_s(T.reg_id(dst), val))


def _frint(ins, ops, out):
    """FRINT scalar/vector rounding mode aliases."""
    # Only the exact, FPCR-independent modes are covered.  FRINTA is
    # ties-away (WASM nearest is ties-even); FRINTI/FRINTX depend on FPCR.
    mode = {"frintn": "nearest", "frintp": "ceil", "frintm": "floor",
            "frintz": "trunc"}[ins.mnemonic]
    dst = ops[0]
    if _is_vec(dst):
        letter, _, full = _layout(dst)
        if letter == "h":
            raise NotImplementedError("scene_fp: FP16 frint " + ins.op_str)
        tbl = {("f32", "ceil"): 0x67, ("f32", "floor"): 0x68,
               ("f32", "trunc"): 0x69, ("f32", "nearest"): 0x6a,
               ("f64", "ceil"): 0x74, ("f64", "floor"): 0x75,
               ("f64", "trunc"): 0x7a, ("f64", "nearest"): 0x94}
        key = ("f64" if letter == "d" else "f32", mode)
        out += T.vget(_vreg(ops[1])) + T.vop(tbl[key])
        _masked(out, full)
        out += T.vset(_vreg(dst))
        return
    wide = dst.startswith("d")
    tbl = F64 if wide else F32
    val = _get_d(T.reg_id(ops[1])) if wide else _get_s(T.reg_id(ops[1]))
    val += bytes([tbl[mode]])
    out += _set_d(T.reg_id(dst), val) if wide else _set_s(T.reg_id(dst), val)


def _bitimm_pattern(ins, ops):
    """Shared AdvSIMD modified-immediate decode for BIC/ORR immediate."""
    dst = ops[0]
    letter, count, full = _layout(dst)
    if letter == "d":
        raise NotImplementedError("scene_fp: bitmask imm .2d " + ins.op_str)
    m = re.search(r"#\s*(-?(?:0x[0-9a-f]+|\d+))", ins.op_str, re.I)
    if not m:
        raise NotImplementedError("scene_fp: bitmask imm " + ins.op_str)
    imm = int(m.group(1), 0) & 0xff
    sm = re.search(r"\b(lsl|msl)\s+#\s*(\d+)", ins.op_str, re.I)
    sh = int(sm.group(2), 0) if sm else 0
    mask = (1 << (LANE_BITS[letter])) - 1
    if sm and sm.group(1).lower() == "msl":
        val = ((imm << sh) | ((1 << sh) - 1)) & mask
    else:
        val = (imm << sh) & mask
    pat = val.to_bytes(LANE_BITS[letter] // 8, "little") * count
    if not full:                       # Q=0: high half must be zero
        pat += bytes(16 - len(pat))
    return letter, full, _vconst16(pat[:16])


def _bic_imm(ins, ops, out):
    """BIC Vd.<layout>, #imm{, lsl/msl #sh}: Vd = Vd & ~expanded_imm."""
    _, full, pattern = _bitimm_pattern(ins, ops)
    # Vn is the destination itself: Vd = Vd & ~imm.
    out += T.vget(_vreg(ops[0])) + pattern + T.vop(V_ANDNOT)
    _masked(out, full)
    out += T.vset(_vreg(ops[0]))


def _orr_imm(ins, ops, out):
    """ORR Vd.<layout>, #imm{, lsl/msl #sh}: Vd = Vd | expanded_imm."""
    _, full, pattern = _bitimm_pattern(ins, ops)
    out += T.vget(_vreg(ops[0])) + pattern + T.vop(V_OR)
    _masked(out, full)
    out += T.vset(_vreg(ops[0]))


# ---------------------------------------------------------------------------
# Horizontal reductions
# ---------------------------------------------------------------------------
def _horizontal(ins, ops, out):
    """Across-vector reductions: result is the low lane of the destination
    v128 global; all upper bits are zeroed (ADDV/UMAXV/.../FADDV)."""
    src = ops[1]
    letter, count, full = _layout(src, ("s", 4, True))
    wide = letter == "d"
    sr = _vreg(src)
    m = ins.mnemonic
    dst = ops[0].strip()
    dm = re.match(r"[a-z]", dst)
    dl = dm.group(0) if dm else "s"
    if dl not in ("b", "h", "s", "d"):
        raise NotImplementedError("scene_fp: reduction dest " + ins.op_str)
    dr = _fp_reg(dst)
    vsrc = T.vget(sr)
    if not full:                      # 64-bit source view: upper lanes ignored
        vsrc = vsrc + _lo_mask(8) + T.vop(V_AND)

    if m.startswith("f"):
        if dl == "h" or letter == "h":
            raise NotImplementedError("scene_fp: FP16 reduction " + ins.op_str)
        key = {"faddv": "add", "fmaxv": "max", "fminv": "min",
               "fmaxnmv": "max", "fminnmv": "min"}.get(m)
        if key is None:
            raise NotImplementedError("scene_fp: FP reduction " + ins.op_str)
        tbl = F64 if letter == "d" else F32
        ek = "fd" if letter == "d" else "fs"
        val = vsrc + T.vop(EXTRACT[ek], b"\x00")
        for i in range(1, count):
            val += vsrc + T.vop(EXTRACT[ek], bytes([i])) + bytes([tbl[key]])
        out += (_set_d(dr, val) if dl == "d" else _set_s(dr, val))
        return

    val_is_i64 = m in ("addv", "uaddv")
    if m in ("addv", "uaddv"):
        # Integer sum: lanes are zero-extended, accumulate as i64, truncate.
        val = T.i64const(0)
        for i in range(count):
            lane = vsrc + T.vop(EXTRACT[letter], bytes([i]))
            if letter != "d":
                lane += bytes([I64_EXT_U32])
            val += lane + bytes([0x7c])          # i64.add
    elif m in ("smaxv", "sminv", "umaxv", "uminv"):
        # Horizontal min/max via butterfly shuffle + elementwise min/max:
        # constant-size code instead of an exponentially growing expression.
        tbl = {"smaxv": MAX_S, "sminv": MIN_S,
               "umaxv": MAX_U, "uminv": MIN_U}[m]
        if letter == "d":
            # No i64x2 min/max opcode: scalar two-lane compare/select.
            cmp_op = {"smaxv": 0x55, "sminv": 0x53,
                      "umaxv": 0x56, "uminv": 0x54}[m]
            def lane(i):
                return T.vget(sr) + T.vop(EXTRACT["d"], bytes([i]))
            prev = lane(0)
            for i in range(1, count):
                nxt = lane(i)
                prev = prev + nxt + prev + nxt + bytes([cmp_op, 0x1b])
            val = prev
            val_is_i64 = True
        else:
            opc = tbl[letter]
            v = vsrc
            es = LANE_BITS[letter] // 8
            nlanes = 16 // es
            k = nlanes // 2
            while k:
                off = k * es
                partner = (v + v + T.vop(V_SHUFFLE,
                           bytes([(i + off) % 16 for i in range(16)])))
                v = v + partner + T.vop(opc)
                k //= 2
            val = v + T.vop(EXTRACT[letter], b"\x00")
    else:
        raise NotImplementedError("scene_fp: reduction " + ins.op_str)

    if dl == "d":
        if not val_is_i64:
            val += bytes([I64_EXT_U32])
        out += _zero_vec() + val + T.vop(REPLACE["d"], b"\x00") + T.vset(dr)
    else:
        if val_is_i64:
            val += bytes([I32_WRAP])
        out += _zero_vec() + val + T.vop(REPLACE[dl], b"\x00") + T.vset(dr)


# ---------------------------------------------------------------------------
# Vector FP arithmetic and conversions
# ---------------------------------------------------------------------------
def _vec_fp_arith(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    if letter == "h":
        raise NotImplementedError("scene_fp: FP16 vector op " + ins.op_str)
    wide = letter == "d"
    tbl = F64V if wide else F32V
    m = ins.mnemonic
    srcs = []
    for tok in ops[1:]:
        lm = _RE_LANE.search(tok)
        if lm and _is_vec(tok):
            sl, _, _ = _layout(tok, ("s", 1, False))
            k = "fd" if sl == "d" else "fs"
            srcs.append(("lane", T.vget(_vreg(tok)) + T.vop(EXTRACT[k], bytes([int(lm.group(1), 0)]))))
        elif _is_vec(tok):
            srcs.append(("vec", T.vget(_vreg(tok))))
        elif tok.startswith("#"):
            srcs.append(("imm", (_f64const(_imm_num(tok)) if wide else _f32const(_imm_num(tok)))))
        else:
            raise NotImplementedError("scene_fp: vector FP operand " + ins.op_str)
    def as_vec(item):
        if item[0] == "vec":
            return item[1]
        if item[0] == "lane":
            return item[1] + T.vop(SPLAT["fd" if wide else "fs"])
        raise NotImplementedError("scene_fp: vector FP scalar operand " + ins.op_str)
    if m in ("fadd", "fsub", "fmul", "fdiv", "fmax", "fmin", "fmaxnm", "fminnm",
             "fabs", "fneg", "fsqrt", "fmulx"):
        key = {"fadd": "add", "fsub": "sub", "fmul": "mul", "fmulx": "mul",
               "fdiv": "div", "fmax": "max", "fmaxnm": "max", "fmin": "min",
               "fminnm": "min", "fabs": "abs", "fneg": "neg", "fsqrt": "sqrt"}[m]
        code = (as_vec(srcs[0]) + T.vop(tbl[key]) if key in ("abs", "neg", "sqrt")
                else as_vec(srcs[0]) + as_vec(srcs[1]) + T.vop(tbl[key]))
        out += code
    elif m in ("fmla", "fmls"):
        # Vd is also the accumulator: Vd = Vd +/- Vn * Vm (2 source operands).
        out += (T.vget(_vreg(dst)) + as_vec(srcs[0]) + as_vec(srcs[1]) +
                T.vop(tbl["mul"]) + T.vop(tbl["add" if m == "fmla" else "sub"]))
    elif m in ("faddp", "fmaxp", "fminp", "fmaxnmp", "fminnmp"):
        es = 2 if wide else 1
        idx = []
        for g in range(0, 16, 2 * es):
            idx += [g + es + o for o in range(es)] + [g + o for o in range(es)]
            idx += [16 + g + es + o for o in range(es)] + [16 + g + o for o in range(es)]
        key = {"faddp": "add", "fmaxp": "max", "fminp": "min",
               "fmaxnmp": "max", "fminnmp": "min"}[m]
        out += (T.vget(_vreg(ops[1])) + T.vget(_vreg(ops[2])) +
                T.vop(V_SHUFFLE, bytes(idx[:16])) + T.vop(tbl[key]))
    else:
        raise NotImplementedError("scene_fp: vector FP " + ins.op_str)
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _scalar_fmla(ins, ops, out):
    _reject_fp16(ins, ops)
    dst = T.reg_id(ops[0])
    wide = ops[0].startswith("d")
    tbl = F64 if wide else F32
    lm = _RE_LANE.search(ins.op_str)
    if not lm:
        raise NotImplementedError("scene_fp: scalar fmla form " + ins.op_str)
    lane = int(lm.group(1), 0)
    r = _vreg(ops[2])
    k = "fd" if wide else "fs"
    # Sd/Dd is the accumulator: Sd = Sd +/- Sn * Vm.s[l].
    acc = _get_d(dst) if wide else _get_s(dst)
    code = (acc + _fp_src(ops[1], wide) + T.vget(r) +
            T.vop(EXTRACT[k], bytes([lane])) +
            bytes([tbl["mul"], tbl["sub" if ins.mnemonic == "fmls" else "add"]]))
    out += (_set_d(dst, code) if wide else _set_s(dst, code))


def _scalar_fpair(ins, ops, out):
    """FADDP/FMAXP/FMINP with a scalar destination: lanes 0 and 1 of Vn."""
    wide = ops[0].startswith("d")
    tbl = F64 if wide else F32
    key = {"faddp": "add", "fmaxp": "max", "fminp": "min",
           "fmaxnmp": "max", "fminnmp": "min"}.get(ins.mnemonic)
    if key is None:
        raise NotImplementedError("scene_fp: pairwise " + ins.op_str)
    r = _vreg(ops[1])
    k = "fd" if wide else "fs"
    val = (T.vget(r) + T.vop(EXTRACT[k], bytes([0])) +
           T.vget(r) + T.vop(EXTRACT[k], bytes([1])) +
           bytes([tbl[key]]))
    out += (_set_d(T.reg_id(ops[0]), val) if wide else _set_s(T.reg_id(ops[0]), val))


def _vec_convert(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    m = ins.mnemonic
    src_letter, _, _ = _layout(ops[1], (letter, 1, False))
    if letter == "h" or src_letter == "h":
        raise NotImplementedError("scene_fp: FP16 convert " + ins.op_str)
    src = T.vget(_vreg(ops[1]))
    if m in ("scvtf", "ucvtf"):
        # Core SIMD only converts i32x4 -> f32x4; there is no
        # i64x2 -> f64x2 convert opcode.  Do not mis-lower a .2d form.
        if letter != "s":
            raise NotImplementedError("scene_fp: vector %s on %s" % (m, letter))
        out += src + T.vop(0xfa if m == "scvtf" else 0xfb)
        _masked(out, full)
        out += T.vset(_vreg(dst))
        return
    if m in ("fcvtzs", "fcvtzu"):
        unsigned = m == "fcvtzu"
        fbits = 0
        fm = re.search(r"#\s*(0x[0-9a-f]+|\d+)", ins.op_str, re.I)
        if fm:
            fbits = int(fm.group(1), 0)
        if letter == "s":
            val = src
            if fbits:
                # Fixed-point FCVTZS scales by exactly 2^fbits first.
                val += (_vconst16(struct.pack("<f", float(1 << fbits)) * 4) +
                        T.vop(0xe6))                 # f32x4.mul
            out += val + T.vop(0xf9 if unsigned else 0xf8)
            _masked(out, full)
            out += T.vset(_vreg(dst))
            return
        if letter != "d":
            raise NotImplementedError("scene_fp: vector %s on %s" % (m, letter))
        # No i64x2.trunc_sat_f64x2 opcode: extract each f64 lane and use
        # scalar i64.trunc_sat_f64_s/u, then reinsert.  This preserves AArch64
        # saturation on out-of-range values and zero for NaNs.
        sub = 0x07 if unsigned else 0x06
        result = _zero_vec()
        for lane in range(2):
            val = src + T.vop(EXTRACT["fd"], bytes([lane]))
            if fbits:
                # Lane value is a scalar f64 here: scalar f64.mul only.
                val += _f64const(float(1 << fbits)) + bytes([F64["mul"]])
            result += val + bytes([TRUNC_SAT, sub]) + T.vop(REPLACE["d"], bytes([lane]))
        out += result
        out += T.vset(_vreg(dst))
        return
    if m in ("fcvtl", "fcvtl2", "fcvtn", "fcvtn2"):
        _, dst_count, _ = _layout(dst)
        src_letter, src_count, _ = _layout(ops[1], (letter, 1, False))
        expected = {"fcvtl": ("s", 2, 2), "fcvtl2": ("s", 4, 2),
                    "fcvtn": ("d", 2, 2), "fcvtn2": ("d", 2, 4)}[m]
        if (src_letter, src_count, dst_count) != expected:
            raise NotImplementedError("scene_fp: %s layout %s" % (m, ins.op_str))
        if m in ("fcvtl", "fcvtl2"):
            vec = src
            if m == "fcvtl2":
                # Promote the HIGH two f32 lanes: shift them to low first.
                vec = (src + _zero_vec() + T.vop(V_SHUFFLE,
                       bytes(list(range(8, 16)) + [16 + i for i in range(8)])))
            out += vec + T.vop(0x5f)            # f64x2.promote_low_f32x4
            out += T.vset(_vreg(dst))
            return
        if letter != "s":
            raise NotImplementedError("scene_fp: %s on %s" % (m, letter))
        narrowed = src + T.vop(0x5e)           # f32x4.demote_f64x2_zero
        if m == "fcvtn2":
            # Place the two f32 results in the HIGH half, preserving low.
            out += (T.vget(_vreg(dst)) + narrowed +
                    T.vop(V_SHUFFLE, bytes(list(range(8)) + [16 + i for i in range(8)])))
        else:
            out += narrowed
        _masked(out, full)
        out += T.vset(_vreg(dst))
        return
    raise NotImplementedError("scene_fp: vector convert " + ins.op_str)


# ---------------------------------------------------------------------------
# Structure lane loads/stores
# ---------------------------------------------------------------------------
def _memaddr(parts):
    base = T.reg_get(T.reg_id(parts[0].strip()))
    disp = int(parts[1].strip()[1:], 0) if len(parts) > 1 and "#" in parts[1] else 0
    return base, base + (T.i64const(disp) if disp else b"") + bytes([I32_WRAP])


def _lane_struct(ins):
    m = re.search(r"\{(v\d+)\.([bhsd])\}\[([^\]]+)\]", ins.op_str)
    if not m:
        raise NotImplementedError("scene_fp: structure form " + ins.op_str)
    return int(m.group(1)[1:]), m.group(2), int(m.group(3), 0)


def _ld1_lane(ins, ops, out):
    r, letter, lane = _lane_struct(ins)
    base, addr = _memaddr(ops[1].strip("[]").split(","))
    if letter == "b":
        val = addr + bytes([0x2d]) + T.uLeb(0) + T.uLeb(0)
    elif letter == "h":
        val = addr + bytes([0x2e]) + T.uLeb(1) + T.uLeb(0)
    elif letter == "s":
        val = addr + bytes([0x28]) + T.uLeb(2) + T.uLeb(0)
    elif letter == "d":
        val = addr + bytes([0x29]) + T.uLeb(3) + T.uLeb(0)
    else:
        raise NotImplementedError("scene_fp: ld1 lane " + ins.op_str)
    out += T.vget(r) + val + T.vop(REPLACE[letter], bytes([lane])) + T.vset(r)
    base_reg = T.reg_id(ops[1].strip("[]").split(",")[0].strip())
    if len(ops) > 2 and ops[2].startswith("#"):
        out += base + T.i64const(int(ops[2][1:], 0)) + bytes([0x7c]) + T.reg_set(base_reg)
    elif len(ops) > 2 and _is_gpr(ops[2]):
        out += base + _gs(ops[2]) + bytes([0x7c]) + T.reg_set(base_reg)


def _st1_lane(ins, ops, out):
    sr, letter, lane = _lane_struct(ins)
    base, addr = _memaddr(ops[1].strip("[]").split(","))
    if letter == "b":
        val = T.vget(sr) + T.vop(EXTRACT["b"], bytes([lane])) + bytes([0x3a]) + T.uLeb(0) + T.uLeb(0)
    elif letter == "h":
        val = T.vget(sr) + T.vop(EXTRACT["h"], bytes([lane])) + bytes([0x3b]) + T.uLeb(1) + T.uLeb(0)
    elif letter == "s":
        val = T.vget(sr) + T.vop(EXTRACT["s"], bytes([lane])) + bytes([0x36]) + T.uLeb(2) + T.uLeb(0)
    elif letter == "d":
        val = T.vget(sr) + T.vop(EXTRACT["d"], bytes([lane])) + bytes([0x37]) + T.uLeb(3) + T.uLeb(0)
    else:
        raise NotImplementedError("scene_fp: st1 lane " + ins.op_str)
    out += addr + val
    base_reg = T.reg_id(ops[1].strip("[]").split(",")[0].strip())
    if len(ops) > 2 and ops[2].startswith("#"):
        out += base + T.i64const(int(ops[2][1:], 0)) + bytes([0x7c]) + T.reg_set(base_reg)
    elif len(ops) > 2 and _is_gpr(ops[2]):
        out += base + _gs(ops[2]) + bytes([0x7c]) + T.reg_set(base_reg)


# ---------------------------------------------------------------------------
# Dispatch
# ---------------------------------------------------------------------------
def _fp_arith(opname):
    """Route a floating-point arithmetic mnemonic to the scalar or vector form."""
    def f(ins, ops, out):
        if ops and _is_vec(ops[0]):
            _vec_fp_arith(ins, ops, out)
        else:
            _scalar_arith(opname, ins, ops, out)
    return f


def _vec_count(ins, ops, out):
    dst = ops[0]
    letter, _, full = _layout(dst)
    if letter != "b":
        raise NotImplementedError("scene_fp: cnt on " + letter)
    out += T.vget(_vreg(ops[1])) + T.vop(0x62)   # i8x16.popcnt
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _vec_addp(ins, ops, out):
    """Place the adjacent-pair sums of Vn before those of Vm."""
    dst, src1, src2 = ops
    letter, count, full = _layout(dst)
    lane_bytes = LANE_BITS[letter] // 8
    even = [base + lane * lane_bytes + byte
            for base in (0, 16)
            for lane in range(0, count, 2)
            for byte in range(lane_bytes)]
    odd = [index + lane_bytes for index in even]
    padding = [0] * (16 - len(even))
    sources = T.vget(_vreg(src1)) + T.vget(_vreg(src2))
    out += (sources + T.vshuffle(even + padding) +
            sources + T.vshuffle(odd + padding) + T.vop(ADD[letter]))
    _masked(out, full)
    out += T.vset(_vreg(dst))


def _addp(ins, ops, out):
    dst, src = ops[0], ops[1]
    if dst.startswith("d") and _is_vec(src):
        sl, _, _ = _layout(src, ("d", 2, True))
        if sl != "d":
            raise NotImplementedError("scene_fp: addp form " + ins.op_str)
        r = _vreg(src)
        val = (T.vget(r) + T.vop(EXTRACT["d"], bytes([0])) +
               T.vget(r) + T.vop(EXTRACT["d"], bytes([1])) +
               T.i64const(0) + bytes([T.I64_ADD, T.I64_ADD]))
        # ADDP Dd, Vn.2D is integer modulo 2^64, not an f64 add.
        out += _set_d_bits(T.reg_id(dst), val)
        return
    raise NotImplementedError("scene_fp: addp form " + ins.op_str)


def _vec_move(ins, ops, out):
    if len(ops) < 2:
        raise NotImplementedError("scene_fp: vector move " + ins.op_str)
    dst, src = ops[0], ops[1]
    # Scalar SIMD MOV from a vector element is an alias of DUP(element):
    # `mov bN/hN/sN/dN, vM.<letter>[k]` writes the k-th element of Vm to
    # element 0 of the aliased v128 bank entry and zeroes all upper bits.
    # It is distinct from GPR UMOV (handled below) and from whole-vector copy.
    if (_RE_LANE.search(src) and _is_vec(src) and
            re.match(r"[bdsh]\d+$", dst.strip())):
        dst_letter = dst.strip()[0]
        letter, _, _ = _layout(src, (dst_letter, 1, False))
        if letter != dst_letter:
            raise NotImplementedError("scene_fp: mov lane letter " + ins.op_str)
        code = (_zero_vec() + T.vget(_vreg(src)) +
                T.vop(EXTRACT[letter], bytes([_lane(src)])) +
                T.vop(REPLACE[letter], b"\x00") + T.vset(_fp_reg(dst)))
        out += code
        return
    if _RE_LANE.search(ops[0]) and _is_vec(ops[0]):
        _ins_lane(ins, ops, out)       # mov v4.b[0], w20 / v4.b[0], v5.b[1]
        return
    if _RE_LANE.search(ops[1]) and (_is_gpr(ops[0]) or _is_vec(ops[0])):
        _mov_lane(ins, ops, out)       # mov w0, v4.b[0]
        return
    if not _is_vec(ops[1]):
        raise NotImplementedError("scene_fp: vector move " + ins.op_str)
    out += T.vget(_vreg(ops[1])) + T.vset(_vreg(ops[0]))


_HANDLERS = {
    "fmov": _fmov,
    "fadd": _fp_arith("fadd"), "fsub": _fp_arith("fsub"),
    "fmul": _fp_arith("fmul"), "fdiv": _fp_arith("fdiv"),
    "fmax": _fp_arith("fmax"), "fmin": _fp_arith("fmin"),
    "fmaxnm": _fp_arith("fmaxnm"), "fminnm": _fp_arith("fminnm"),
    "fabs": _fp_arith("fabs"), "fneg": _fp_arith("fneg"),
    "fsqrt": _fp_arith("fsqrt"),
    "fmadd": lambda i, o, b: _scalar_arith("fmadd", i, o, b),
    "fmsub": lambda i, o, b: _scalar_arith("fmsub", i, o, b),
    "fnmadd": lambda i, o, b: _scalar_arith("fnmadd", i, o, b),
    "fnmsub": lambda i, o, b: _scalar_arith("fnmsub", i, o, b),
    "fnmul": lambda i, o, b: _scalar_arith("fnmul", i, o, b),
    "fmulx": lambda i, o, b: (_vec_fp_arith(i, o, b) if _is_vec(o[0]) else
                              _scalar_arith("fmulx", i, o, b)),
    "fcmp": _fcmp, "fcmpe": _fcmp,
    "fccmp": _fccmp, "fccmpe": _fccmp,
    "fcsel": _fcsel,
    "fcvtzs": lambda i, o, b: (_vec_convert(i, o, b) if _is_vec(o[0]) else _fcvtzs(i, o, b)),
    "fcvtzu": lambda i, o, b: (_vec_convert(i, o, b) if _is_vec(o[0]) else _fcvtzs(i, o, b)),
    "scvtf": lambda i, o, b: (_vec_convert(i, o, b) if _is_vec(o[0]) else _scvtf(i, o, b)),
    "ucvtf": lambda i, o, b: (_vec_convert(i, o, b) if _is_vec(o[0]) else _scvtf(i, o, b)),
    "fcvt": _fcvt,
    **{k: _fcvt_round for k in ("fcvtas", "fcvtau", "fcvtms", "fcvtmu", "fcvtps", "fcvtpu")},
    "movi": _movi, "mvni": _movi,
    "dup": _dup, "ins": _ins_lane, "umov": _mov_lane, "smov": _mov_lane,
    "cnt": _vec_count, "addp": lambda i, o, b: (_vec_addp(i, o, b) if _is_vec(o[0]) else _addp(i, o, b)), "fabd": _fabd,
    **{k: _abs_diff for k in ("uabd", "sabd", "uaba", "saba")},
    **{k: _abs_diff_long for k in ("uabdl", "sabdl", "uabdl2", "sabdl2")},
    "sqdmulh": _sqdmulh, "sqdmulh2": _sqdmulh,
    **{k: _widen_addsub for k in (
        "uaddw", "saddw", "usubw", "ssubw", "uaddw2", "saddw2", "usubw2", "ssubw2",
        "uaddl", "saddl", "usubl", "ssubl", "uaddl2", "saddl2", "usubl2", "ssubl2")},
    **{k: _halving for k in ("shadd", "uhadd", "srhadd", "urhadd")},
    **{k: _pairwise_add_long for k in ("uaddlp", "saddlp", "uadalp", "sadalp")},
    **{k: _frint for k in ("frintn", "frintp", "frintm", "frintz")},
    "mov": _vec_move,
    "and": _vec_bitwise,
    "orr": lambda i, o, b: (_orr_imm(i, o, b) if len(o) > 1 and o[1].startswith("#")
                            else _vec_bitwise(i, o, b)),
    "eor": _vec_bitwise,
    "bic": lambda i, o, b: (_bic_imm(i, o, b) if len(o) > 1 and o[1].startswith("#")
                            else _vec_bitwise(i, o, b)),
    "orn": _vec_bitwise, "mvn": _vec_bitwise,
    "not": _vec_bitwise,
    "add": lambda i, o, b: (_vec_int_arith(i, o, b) if _is_vec(o[0]) else _vec_fp_arith(i, o, b)),
    "sub": lambda i, o, b: (_vec_int_arith(i, o, b) if _is_vec(o[0]) else _vec_fp_arith(i, o, b)),
    "mul": lambda i, o, b: (_vec_int_arith(i, o, b) if _is_vec(o[0]) else _vec_fp_arith(i, o, b)),
    "mla": _vec_int_mla, "mls": _vec_int_mla,
    "neg": _vec_int_arith, "abs": _vec_int_arith,
    "sqadd": _vec_sat_arith, "uqadd": _vec_sat_arith,
    "sqsub": _vec_sat_arith, "uqsub": _vec_sat_arith,
    "smin": _vec_minmax, "umin": _vec_minmax, "smax": _vec_minmax, "umax": _vec_minmax,
    **{k: _vec_cmp for k in CMP_NAMES},
    "cmtst": _cmtst,
    "shl": _vec_shift, "ushr": _vec_shift, "sshr": _vec_shift,
    "ushl": _vec_variable_shift, "sshl": _vec_variable_shift,
    "usra": _vec_rshift, "ssra": _vec_rshift,
    "ursra": _vec_rshift, "srsra": _vec_rshift,
    "uqshl": _vec_sat_shift, "sqshl": _vec_sat_shift, "sqshlu": _vec_sat_shift,
    "urshr": _vec_rshift, "srshr": _vec_rshift,
    "ushll": _vec_widen_shift, "sshll": _vec_widen_shift,
    "ushll2": _vec_widen_shift, "sshll2": _vec_widen_shift,
    "xtn": _vec_narrow, "sqxtn": _vec_narrow, "uqxtn": _vec_narrow,
    "xtn2": _vec_narrow, "sqxtn2": _vec_narrow, "uqxtn2": _vec_narrow,
    "shrn": _vec_narrow, "shrn2": _vec_narrow,
    "sqxtun": _vec_narrow, "sqxtun2": _vec_narrow,
    "sqshrun": _vec_narrow, "sqshrun2": _vec_narrow,
    "sqrshrn": _vec_narrow, "sqrshrn2": _vec_narrow,
    "rshrn": _vec_narrow, "rshrn2": _vec_narrow,
    "umull": _vec_widen_mul, "smull": _vec_widen_mul,
    "umull2": _vec_widen_mul, "smull2": _vec_widen_mul,
    "umlal": _vec_widen_mul, "smlal": _vec_widen_mul,
    "umlal2": _vec_widen_mul, "smlal2": _vec_widen_mul,
    "umlsl": _vec_widen_mul, "smlsl": _vec_widen_mul,
    "uzp1": _shuffle_pair, "uzp2": _shuffle_pair,
    "zip1": _shuffle_pair, "zip2": _shuffle_pair,
    "trn1": _shuffle_pair, "trn2": _shuffle_pair,
    "ext": _ext, "rev64": _rev, "rev32": _rev, "rev16": _rev,
    "tbl": _tbl, "tbx": _tbl,
    "bsl": _bitwise_select, "bit": _bitwise_select, "bif": _bitwise_select,
    "addv": _horizontal, "uaddv": _horizontal,
    "faddv": _horizontal, "fmaxv": _horizontal, "fminv": _horizontal,
    "fmaxnmv": _horizontal, "fminnmv": _horizontal,
    "smaxv": _horizontal, "sminv": _horizontal, "umaxv": _horizontal, "uminv": _horizontal,
    "faddp": lambda i, o, b: (_scalar_fpair(i, o, b) if _is_scalar_fp(o[0]) else _vec_fp_arith(i, o, b)),
    "fmaxp": lambda i, o, b: (_scalar_fpair(i, o, b) if _is_scalar_fp(o[0]) else _vec_fp_arith(i, o, b)),
    "fminp": lambda i, o, b: (_scalar_fpair(i, o, b) if _is_scalar_fp(o[0]) else _vec_fp_arith(i, o, b)),
    "fmaxnmp": lambda i, o, b: (_scalar_fpair(i, o, b) if _is_scalar_fp(o[0]) else _vec_fp_arith(i, o, b)),
    "fminnmp": lambda i, o, b: (_scalar_fpair(i, o, b) if _is_scalar_fp(o[0]) else _vec_fp_arith(i, o, b)),
    "fmla": lambda i, o, b: (_scalar_fmla(i, o, b) if _is_scalar_fp(o[0]) else _vec_fp_arith(i, o, b)),
    "fmls": lambda i, o, b: (_scalar_fmla(i, o, b) if _is_scalar_fp(o[0]) else _vec_fp_arith(i, o, b)),
    "fcvtl": _vec_convert, "fcvtn": _vec_convert,
    "fcvtl2": _vec_convert, "fcvtn2": _vec_convert,
    "ld1": _ld1_lane, "st1": _st1_lane,
}


# ---------------------------------------------------------------------------
# REPORT / coordination notes for the compiler owner
# ---------------------------------------------------------------------------
# HOOK CONTRACT
#   import scene_fp; code = scene_fp.lower(ins)
#   None                 -> not FP/SIMD, use the scalar translator (it owns
#                           normal memory, including ldr/str of S/D/Q).
#   bytes                -> raw WASM instructions, stack-neutral, to append to
#                           the current function body.
#   NotImplementedError  -> FP/SIMD form not covered: record guest PC and emit
#                           unreachable/trap.  NEVER fall back to
#                           translate.translate_insn for these (legacy uses
#                           f32 globals 32..63 and aliases D with X, which is
#                           incompatible with the SCENE_ABI canonical bank).
#
# REGISTER BANK / HELPERS
#   All S/D/Q/V registers are global 68+r (v128).  S writes zero bits 32..127,
#   D writes zero bits 64..127, lane writes preserve all other bits.  GPR
#   results of umov/smov/fmov/fcvtzs are written to globals 0..31 as usual.
#   Host adapter uses the compiler-exported
#       get_fp_bits(reg: i32) -> i64
#       set_fp_bits(reg: i32, bits: i64, width: i32) -> void
#   which read/write the low 64 bits of that same v128 bank.  No X0/D0 alias,
#   no stale scalar shadow registers.
#
# SCRATCH LOCALS
#   None required.  Every lowering is a pure expression on the WASM operand
#   stack; local 8 (i64 scratch) and local 9 (i32 pc/block) are untouched, so
#   no extra locals need to be declared by the compiler.
#
# FIDELITY / APPROXIMATIONS
#   * fmadd/fmsub/fnmadd/fnmsub and vector fmla/fmls: mul+add/sub (two
#     roundings) because core WASM has no fused multiply-add.  fmulx vector is
#     lowered as fmul (differs only for special NaN inputs).
#   * FP NaN payloads follow WASM canonicalisation; the AArch64 payload bits
#     are not preserved (comparison *flags* and NaN-vs-number behaviour are).
#   * FMAXNM/FMINNM vector forms use f32x4/f64x2 min/max (NaN propagation
#     differs when one operand is a quiet NaN); scalar forms are exact.
#   * UQSUB/UQADD on .4s has no base-SIMD saturating i32 opcode; trapped.
#
# PRECISE UNSUPPORTED FORMS (raise NotImplementedError)
#   * SVE/SME/BF16: z/p registers, bfmmla, FP16 h-register forms.
#   * Structure loads/stores with more than one lane/register (ld1 {v0.4s,...},
#     st1/st2/st3/st4 structure forms); single-lane ld1/st1 ARE supported.
#   * Vector fcvtzs/fcvtzu/scvtf/ucvtf on .2d (no i64x2<->f64x2 convert opcode).
#   * Widening multiply (umull/smull/umlal/smlal/...) with .2d destination or
#     by-lane (indexed) source; narrowing high-half xtn2/sqxtn2/uqxtn2.
#   * Register-shift forms of uqshl/sqshl/uqrshl/sqrshl; saturating add/sub
#     on .4s; pmull/crypto/dot-product; scalar FCVT* variants with #fbits on
#     d sources (rare).
#
# VALIDATION (run on Hy4 / Apple M2)
#   python3 validate_scene_fp.py          -- 369 FP instructions in the 16
#       authentic scene/shader/boot/UI root FDEs: 0 unsupported, 0 WASM
#       validation failures (real capstone instructions, Node engine).
#   python3 validate_scene_fp_sem.py      -- 6/6 semantic checks vs native
#       AArch64 results (FCMP lt/gt/eq/NaN NZCV, FCVTZS saturation, FMOV bits).
#   Full ELF sweep: 71,902 FP/SIMD instructions lowered with no crashes;
#       remaining unsupported forms are listed above.
