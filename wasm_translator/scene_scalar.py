#!/usr/bin/env python3
"""Accurate scalar integer + memory AArch64 lowering for the static Payback scene.

``lower(ins) -> bytes | None`` runs before the scene FP/SIMD lowerer.
Returning ``None`` lets that lowerer consider the instruction. Returning
``b""`` is a correct lowering of a no-op and is distinct from ``None``.

Contract
--------
  * GPR globals: g0..g31 (g31 doubles as the guest SP).  ``xzr``/``wzr`` are
    always zero when *read* and are *discarded* when written (never g31).
  * Flags: globals 64=N, 65=Z, 66=C, 67=V, each an i64 0/1.  NZCV is always
    computed at the width of the instruction's W/X register, not at 64 bits.
  * SIMD: the canonical v128 globals v0..v31 (T.vget/T.vset, indices 68..99).
    S lane0 holds f32 bits, D lane0 holds f64 bits, Q/V are full 16-byte
    values.  FP/SIMD *arithmetic* belongs to scene_fp; this module owns every
    normal ldr/str/LDP/STP form, including S/D/Q, and moves lane 0 through the
    v128 bank.
  * One i64 scratch local (index 8) is available; the i32 pc local is 9.
    No other locals may be assumed.  Values are recomputed (reads of globals
    and immediates are pure) rather than spilling to extra locals.
  * Memory is flat WASM linear memory addressed by the raw guest pointer.
  * Threads are cooperative and share one JS realm / one linear memory with
    no SharedArrayBuffer.  Guest code cannot be preempted inside one WASM
    block, so acquire/release and exclusive accesses lower to ordinary loads
    and stores; STXR reports success (status register = 0).  Barriers are
    no-ops.  This is faithful for the delivered same-realm runtime; a true
    SAB-backed multi-thread build would need real atomic instructions.

Known-wrong legacy forms inside a family handled here raise NotImplementedError
instead of silently emitting bad code, so ``--trap-unsupported`` reports them.
"""
import re

import capstone

import translate as T

A = capstone.arm64

# ---- WASM opcode bytes -------------------------------------------------------
I32_WRAP = 0xA7
I64_EXT_I32 = 0xAC          # i64.extend_i32_s
I64_EXT_U32 = 0xAD          # i64.extend_i32_u
I32_EXT8_S = 0xC0
I32_EXT16_S = 0xC1
I32_EQ = 0x46
I32_CLZ = 0x67
I32_AND = 0x71
I32_OR = 0x72
I32_ROTR = 0x78
I64_EQZ = 0x50
I64_EQ = 0x51
I64_LT_U = 0x54
I64_LT_S = 0x53
I64_GT_S = 0x55
I64_GE_U = 0x5A
I64_CLZ = 0x79
I64_ADD = 0x7C
I64_SUB = 0x7D
I64_MUL = 0x7E
I64_DIV_S = 0x7F
I64_DIV_U = 0x80
I64_AND = 0x83
I64_OR = 0x84
I64_XOR = 0x85
I64_SHL = 0x86
I64_SHR_S = 0x87
I64_SHR_U = 0x88
I64_ROTR = 0x8A
LOCAL_GET = 0x20
LOCAL_SET = 0x21
DROP = 0x1A
SELECT = 0x1B
UNREACHABLE = 0x00

I32_LOAD = 0x28
I64_LOAD = 0x29
I32_LOAD8_S = 0x2C
I32_LOAD8_U = 0x2D
I32_LOAD16_S = 0x2E
I32_LOAD16_U = 0x2F
I64_LOAD8_S = 0x30
I64_LOAD16_S = 0x32
I64_LOAD32_S = 0x34
I32_STORE = 0x36
I64_STORE = 0x37
I32_STORE8 = 0x3A
I32_STORE16 = 0x3B

SCRATCH = 8                 # i64 local
G_N, G_Z, G_C, G_V = 64, 65, 66, 67

V_LOAD = 0x00
V_STORE = 0x0B
V_CONST = 0x0C
V_AND = 0x4E
V_I8X16_SPLAT = 0x0F
V_I32X4_SPLAT = 0x11
V_I8X16_EXTRACT_U = 0x16
V_I16X8_EXTRACT_U = 0x19
V_I32X4_EXTRACT = 0x1B
V_I64X2_EXTRACT = 0x1D
V_LOAD32_ZERO = 0x5C
V_LOAD64_ZERO = 0x5D

# Capstone shift/ext enum values (numeric, kept explicit for old capstones).
SFT_LSL, SFT_LSR, SFT_ASR, SFT_ROR = 1, 3, 4, 5
EXT_UXTB, EXT_UXTH, EXT_UXTW, EXT_UXTX = 1, 2, 3, 4
EXT_SXTB, EXT_SXTH, EXT_SXTW, EXT_SXTX = 5, 6, 7, 8

NOP_MNEMONICS = frozenset((
    "nop", "bti", "hint", "paciasp", "autiasp", "pacibsp", "autibsp",
    "dmb", "dsb", "isb", "clrex", "sev", "sevl", "wfe", "wfi", "yield",
    "prfm", "esb", "psb csync", "tsb csync", "sb",
))


# ---- tiny encoding helpers (thin wrappers over translate's helpers) ---------
def _c(v):
    return T.i64const(v)


def _word(op):
    return bytes([op])


def _get(i):
    return T.reg_get(i)


def _set(i):
    return T.reg_set(i)


def _lget():
    return bytes([LOCAL_GET, SCRATCH])


def _lset():
    return bytes([LOCAL_SET, SCRATCH])


def _vop(code, imm=b""):
    return bytes([0xFD]) + T.uLeb(code) + imm


def _memarg(align, disp=0):
    return T.uLeb(align) + T.uLeb(disp & 0xFFFFFFFF)


def _mask(width):
    """Truncate an i64 value to ``width`` bits (all AArch64 GPR widths)."""
    return _c((1 << width) - 1) + _word(I64_AND)


# ---- register classification -------------------------------------------------
def _kind(name):
    """Return ('gpr', width, is_zero) or ('simd', letter, False)."""
    if name == "xzr":
        return ("gpr", 64, True)
    if name == "wzr":
        return ("gpr", 32, True)
    if name in ("sp", "lr", "fp"):
        return ("gpr", 64, False)
    if len(name) > 1 and name[0] in ("w", "x") and name[1:].isdigit():
        return ("gpr", 32 if name[0] == "w" else 64, False)
    if len(name) > 1 and name[0] in "vqsdbh" and name[1:].isdigit():
        return ("simd", name[0], False)
    return ("other", 0, False)


def _rid(name):
    """Canonical global index (GPR 0..31, SIMD v0..31)."""
    m = re.match(r"^[bh](\d+)$", name)
    if m:
        return int(m.group(1))
    return T.reg_id(name)


def _letter(name):
    """One-character register class used by load/store helpers."""
    k = _kind(name)
    if k[0] == "gpr":
        return "x" if k[1] == 64 else "w"
    return k[1]


def _gpr(name):
    """i64 value of a GPR (zero registers read as 0, SP reads g31)."""
    k = _kind(name)
    if k[0] == "gpr" and k[2]:
        return _c(0)
    return _get(_rid(name))


def _put(name, code):
    """Write an i64 expression to destination ``name``.

    W destinations are zero-extended from 32 bits; xzr/wzr discard the result
    without touching g31 (SP).
    """
    k = _kind(name)
    if k[0] != "gpr":
        raise NotImplementedError("non-GPR destination " + name)
    if k[2]:
        return b""                      # discard, never writes SP (g31)
    if k[1] == 32:
        return code + _word(I32_WRAP) + _word(I64_EXT_U32) + _set(_rid(name))
    return code + _set(_rid(name))


def _value_for_store(name):
    """Push the value to be stored by str/strb/strh/stp (SIMD lane 0)."""
    k = _kind(name)
    if k[0] == "gpr":
        return _gpr(name)
    idx = _rid(name)
    letter = k[1]
    if letter in ("q", "v"):
        return T.vget(idx)
    if letter == "d":
        return T.vget(idx) + _vop(V_I64X2_EXTRACT, b"\x00")
    if letter == "s":
        return T.vget(idx) + _vop(V_I32X4_EXTRACT, b"\x00")
    if letter == "b":
        return T.vget(idx) + _vop(V_I8X16_EXTRACT_U, b"\x00")
    if letter == "h":
        return T.vget(idx) + _vop(V_I16X8_EXTRACT_U, b"\x00")
    raise NotImplementedError("store from " + name)


# ---- shifted / extended operands --------------------------------------------
def _extend(code, ext):
    if ext == EXT_UXTB:
        return code + _c(0xFF) + _word(I64_AND)
    if ext == EXT_UXTH:
        return code + _c(0xFFFF) + _word(I64_AND)
    if ext == EXT_UXTW:
        return code + _word(I32_WRAP) + _word(I64_EXT_U32)
    if ext == EXT_UXTX:
        return code
    if ext == EXT_SXTB:
        return code + _word(I32_WRAP) + _word(I32_EXT8_S) + _word(I64_EXT_I32)
    if ext == EXT_SXTH:
        return code + _word(I32_WRAP) + _word(I32_EXT16_S) + _word(I64_EXT_I32)
    if ext == EXT_SXTW:
        return code + _word(I32_WRAP) + _word(I64_EXT_I32)
    if ext == EXT_SXTX:
        return code
    raise NotImplementedError("extension %d" % ext)


def _shift(code, shtype, amount, width):
    if not amount:
        return code
    if shtype == SFT_LSL:
        return code + _c(amount) + _word(I64_SHL)
    if shtype == SFT_LSR:
        return (code + (_mask(width) if width == 32 else b"") +
                _c(amount) + _word(I64_SHR_U))
    if shtype == SFT_ASR:
        if width == 32:
            code = code + _word(I32_WRAP) + _word(I64_EXT_I32)
        return code + _c(amount) + _word(I64_SHR_S)
    if shtype == SFT_ROR:
        if width == 64:
            return code + _c(amount) + _word(I64_ROTR)
        # i64.rotr works on 64 bits; emulate a 32-bit rotate.
        return ((code + _c(amount) + _word(I64_SHR_U)) +
                (code + _c(32 - amount) + _word(I64_SHL)) +
                _word(I64_OR) + _mask(32))
    raise NotImplementedError("shift type %d" % shtype)


def _operand(op, ins, width, signed=False):
    """WASM i64 expression for a data-processing operand at ``width`` bits."""
    if op.type == A.ARM64_OP_IMM:
        v = op.imm
        sh = getattr(op, "shift", None)
        if sh is not None and sh.value:
            if sh.type == SFT_LSL:
                v <<= sh.value
            elif sh.type == SFT_LSR:
                v = (v & ((1 << width) - 1)) >> sh.value
            else:
                raise NotImplementedError("unsupported immediate shift")
        v &= (1 << width) - 1
        code = _c(v)
    elif op.type == A.ARM64_OP_REG:
        name = ins.reg_name(op.reg)
        k = _kind(name)
        if k[0] != "gpr":
            raise NotImplementedError("non-GPR data operand " + name)
        code = _gpr(name)
        ext = getattr(op, "ext", 0)
        sh = getattr(op, "shift", None)
        sh_amt = sh.value if sh is not None else 0
        sh_type = sh.type if sh is not None else 0
        if ext:
            code = _extend(code, ext)
            if sh_amt:
                code += _c(sh_amt) + _word(I64_SHL)
        elif sh_amt:
            code = _shift(code, sh_type, sh_amt, width)
    else:
        raise NotImplementedError("operand type %d" % op.type)
    if signed and width == 32:
        # For SDIV/UDIV W variants the divisor/dividend must be sign-extended.
        return code + _word(I32_WRAP) + _word(I64_EXT_I32)
    if width == 32 and not signed:
        return code + _mask(32)
    return code


def _two_operands(ins, width, signed=False):
    return (_operand(ins.operands[1], ins, width, signed),
            _operand(ins.operands[2], ins, width, signed))


# ---- flags -------------------------------------------------------------------
def _nz(width):
    """N and Z from the masked result in the scratch local."""
    # The shifted/masked result is already i64; flags globals are i64 too.
    return (_lget() + _c(width - 1) + _word(I64_SHR_U) + _c(1) + _word(I64_AND) +
            _set(G_N) +
            _lget() + _c(0) + _word(I64_EQ) + _word(I64_EXT_U32) + _set(G_Z))


def _overflow(width, a, b, result_expr, sub):
    """Signed overflow bit: sign bit of ((a^b) & (a^result)) for SUB,
    or sign bit of (~(a^b) & (a^result)) for ADD."""
    out = bytearray()
    out += a + b + _word(I64_XOR)
    if not sub:
        out += _c(-1) + _word(I64_XOR)
    out += a + result_expr + _word(I64_XOR)
    out += (_word(I64_AND) + _c(width - 1) + _word(I64_SHR_U) + _c(1) +
            _word(I64_AND) + _set(G_V))
    return bytes(out)


def _flags_sub(a, b, width):
    """NZCV for a-b (CMP / SUBS).  Leaves masked result in scratch."""
    out = bytearray()
    out += a + b + _word(I64_SUB) + _mask(width) + _lset()
    out += _nz(width)
    out += a + b + _word(I64_GE_U) + _word(I64_EXT_U32) + _set(G_C)
    out += _overflow(width, a, b, _lget(), True)
    return bytes(out)


def _flags_add(a, b, width):
    """NZCV for a+b (CMN / ADDS).  Leaves masked result in scratch."""
    out = bytearray()
    out += a + b + _word(I64_ADD) + _mask(width) + _lset()
    out += _nz(width)
    out += _lget() + a + _word(I64_LT_U) + _word(I64_EXT_U32) + _set(G_C)
    out += _overflow(width, a, b, _lget(), False)
    return bytes(out)


def _flags_logic(a, b, width):
    """NZCV for ANDS/TST: N/Z from result, C=V=0."""
    out = bytearray()
    out += a + b + _word(I64_AND) + _mask(width) + _lset()
    out += _nz(width)
    out += _c(0) + _set(G_C) + _c(0) + _set(G_V)
    return bytes(out)


def _nzcv_imm(ins, ops):
    """The 4-bit NZCV immediate operand of CCMP/CCMN.

    The condition code is encoded in the instruction, not an operand, so the
    LAST immediate operand is always NZCV (the compare operand may also be an
    immediate).
    """
    imms = [op.imm for op in ops if op.type == A.ARM64_OP_IMM]
    return imms[-1] if imms else 0


def _cond(ins):
    return ins.op_str.rsplit(",", 1)[-1].strip()


def _if_i64(cond_code, then_code, else_code):
    return cond_code + bytes([0x04, 0x7E]) + then_code + bytes([0x05]) + else_code + bytes([0x0B])


def _if_void(cond_code, then_code, else_code):
    return cond_code + bytes([0x04, 0x40]) + then_code + bytes([0x05]) + else_code + bytes([0x0B])


# ---- memory addressing -------------------------------------------------------
def _mem_base(op, ins):
    name = ins.reg_name(op.mem.base)
    k = _kind(name)
    if k[0] == "gpr" and k[2]:
        return name, _c(0)
    return name, _gpr(name)


def _mem_addr(op, ins):
    """i64 effective address: base + (index extended/shifted) + disp."""
    _, code = _mem_base(op, ins)
    if op.mem.index:
        iname = ins.reg_name(op.mem.index)
        idx = _gpr(iname)
        ext = getattr(op, "ext", 0)
        sh = getattr(op, "shift", None)
        sh_type = sh.type if sh is not None else 0
        sh_amt = sh.value if sh is not None else 0
        if ext:
            idx = _extend(idx, ext)
            if sh_amt:
                idx += _c(sh_amt) + _word(I64_SHL)
        elif sh_amt:
            # W index with `lsl` means uxtw in AArch64 addressing.
            if _kind(iname)[1] == 32:
                idx = _extend(idx, EXT_UXTW)
            idx = _shift(idx, sh_type, sh_amt, 64)
        code += idx + _word(I64_ADD)
    if op.mem.disp:
        code += _c(op.mem.disp) + _word(I64_ADD)
    return code


def _writeback(name, delta):
    """Update a base register, discarding writes to the zero register."""
    k = _kind(name)
    if k[0] != "gpr" or k[2]:
        return b""
    return delta + _set(_rid(name))


def _pair_wb(ins, ops, mem, base_name):
    """Base update for LDP/STP.  Returns bytes."""
    wb = getattr(ins, "writeback", False)
    if not wb:
        return b""
    if getattr(ins, "post_index", False):
        if len(ops) < 4 or ops[3].type != A.ARM64_OP_IMM:
            raise NotImplementedError("post-index pair without immediate")
        delta = _gpr(base_name) + _c(ops[3].imm) + _word(I64_ADD)
    else:
        delta = _gpr(base_name) + _c(mem.mem.disp) + _word(I64_ADD)
    return _writeback(base_name, delta)


# ---- load/store helpers ------------------------------------------------------
def _load_value(letter, addr_i64, idx, signed_word=False):
    """Emit a load from ``addr_i64`` (i64) into register class ``letter``."""
    out = bytearray()
    out += addr_i64 + _word(I32_WRAP)
    if letter == "x":
        out += bytes([I64_LOAD]) + _memarg(3) + _set(idx)
    elif letter == "w":
        if signed_word:
            # i64.load32_s already sign-extends 32 -> 64.
            out += bytes([I64_LOAD32_S]) + _memarg(2) + _set(idx)
        else:
            out += bytes([I32_LOAD]) + _memarg(2) + _word(I64_EXT_U32) + _set(idx)
    elif letter == "s":
        out += _vop(V_LOAD32_ZERO) + _memarg(2) + T.vset(idx)
    elif letter == "d":
        out += _vop(V_LOAD64_ZERO) + _memarg(3) + T.vset(idx)
    elif letter in ("q", "v"):
        out += _vop(V_LOAD) + _memarg(4) + T.vset(idx)
    else:
        raise NotImplementedError("load into " + letter)
    return bytes(out)


def _store_value(letter, addr_i64, name, idx):
    out = bytearray()
    out += addr_i64 + _word(I32_WRAP)
    val = _value_for_store(name)
    if letter == "x":
        out += val + bytes([I64_STORE]) + _memarg(3)
    elif letter == "w":
        out += val + _word(I32_WRAP) + bytes([I32_STORE]) + _memarg(2)
    elif letter == "s":
        out += val + bytes([I32_STORE]) + _memarg(2)
    elif letter == "d":
        out += val + bytes([I64_STORE]) + _memarg(3)
    elif letter in ("q", "v"):
        out += val + _vop(V_STORE) + _memarg(4)
    elif letter in ("b", "h"):
        # Low SIMD lane as a scalar byte/halfword store.
        out += val + bytes([I32_STORE8 if letter == "b" else I32_STORE16])
        out += _memarg(0 if letter == "b" else 1)
    else:
        raise NotImplementedError("store of " + letter)
    return bytes(out)


# ---- integer ALU helpers -----------------------------------------------------
def _rev(code, width, group_bytes):
    out = bytearray(_c(0))
    for i in range(width // 8):
        dst_byte = i // group_bytes * group_bytes + (group_bytes - 1 - i % group_bytes)
        out += (code + _c(8 * i) + _word(I64_SHR_U) + _c(0xFF) + _word(I64_AND) +
                _c(8 * dst_byte) + _word(I64_SHL) + _word(I64_OR))
    return bytes(out)


def _mul_high(a, b, signed):
    """Upper 64 bits of a 128-bit product, computed from 32-bit limbs."""
    lo_a, lo_b = a + _mask(32), b + _mask(32)
    hi_a = a + _c(32) + _word(I64_SHR_U)
    hi_b = b + _c(32) + _word(I64_SHR_U)
    lo_carry = lo_a + lo_b + _word(I64_MUL) + _c(32) + _word(I64_SHR_U)
    middle = hi_a + lo_b + _word(I64_MUL) + lo_carry + _word(I64_ADD)
    carry = (lo_a + hi_b + _word(I64_MUL) + _lget() + _mask(32) +
             _word(I64_ADD) + _c(32) + _word(I64_SHR_U))
    out = (middle + _lset() + hi_a + hi_b + _word(I64_MUL) +
           _lget() + _c(32) + _word(I64_SHR_U) + _word(I64_ADD) + carry + _word(I64_ADD))
    if signed:
        # A negative operand differs from its unsigned interpretation by 2^64.
        out += (a + _c(63) + _word(I64_SHR_S) + b + _word(I64_AND) + _word(I64_SUB) +
                b + _c(63) + _word(I64_SHR_S) + a + _word(I64_AND) + _word(I64_SUB))
    return out


def _div(ins, ops, mn, width):
    signed = mn == "sdiv"
    a = _operand(ops[1], ins, width, signed)
    b = _operand(ops[2], ins, width, signed)
    divop = I64_DIV_S if signed else I64_DIV_U
    plain = a + b + _word(divop)
    if width == 32:
        plain += _mask(32)
    if signed:
        # INT_MIN / -1 yields INT_MIN on AArch64 but traps in WASM.
        minv = -(1 << (width - 1))
        ovf = (a + _c(minv) + _word(I64_EQ) + b + _c(-1) +
               _word(I64_EQ) + _word(I32_AND))
        else_code = _if_i64(ovf, _c(minv), plain)
    else:
        else_code = plain
    # A zero divisor yields 0 on AArch64 (never traps).
    zero = b + _c(0) + _word(I64_EQ)
    return _if_i64(zero, _c(0), else_code)


# =============================================================================
# Public entry point
# =============================================================================
def lower(ins):
    m = ins.mnemonic
    ops = list(ins.operands)

    # ---- no-ops / barriers (cooperative single-realm threads) -----------------
    if m in NOP_MNEMONICS:
        return b""

    # ---- branches, FP/SIMD arithmetic, indirect calls: not ours --------------
    if m in ("b", "bl", "br", "blr", "ret", "cbz", "cbnz", "tbz", "tbnz") or \
            m.startswith("b."):
        return None

    if not ops:
        return None

    # ---- ADR / ADRP ----------------------------------------------------------
    if m in ("adr", "adrp") and ops[0].type == A.ARM64_OP_REG and \
            len(ops) >= 2 and ops[1].type == A.ARM64_OP_IMM:
        return _put(ins.reg_name(ops[0].reg), _c(ops[1].imm))

    # ---- TLS base ------------------------------------------------------------
    if m == "mrs" and "tpidr" in ins.op_str:
        base = _get(T.TLS_GLOBAL) if getattr(T, "TLS_GLOBAL", None) is not None \
            else _c(0x06000000)
        return _put(ins.reg_name(ops[0].reg), base)

    # ---- immediate moves -----------------------------------------------------
    if m in ("mov", "movz", "movn", "movk") and len(ops) >= 2 and \
            ops[0].type == A.ARM64_OP_REG:
        dst = ins.reg_name(ops[0].reg)
        k = _kind(dst)
        if k[0] != "gpr":
            return None                         # fmov/movi-style: scene_fp
        width = k[1]
        if ops[1].type == A.ARM64_OP_IMM:
            imm = ops[1].imm
            sh = getattr(ops[1], "shift", None)
            amt = sh.value if sh is not None else 0
            if sh is not None and sh.type == SFT_LSL and amt:
                imm <<= amt
            imm &= (1 << width) - 1
            if m == "movn":
                imm = (~imm) & ((1 << width) - 1)
            code = _c(imm)
            if m == "movk":
                if amt == 0:
                    mask = ((1 << width) - 1) ^ 0xFFFF
                    code = (_gpr(dst) + _c(mask) + _word(I64_AND) + _c(imm) +
                            _word(I64_OR))
                else:
                    mask = ((1 << width) - 1) ^ (0xFFFF << amt)
                    code = (_gpr(dst) + _c(mask) + _word(I64_AND) + _c(imm) +
                            _word(I64_OR))
            return _put(dst, code)
        if m == "mov" and ops[1].type == A.ARM64_OP_REG:
            src = ins.reg_name(ops[1].reg)
            if _kind(src)[0] != "gpr":
                return None
            return _put(dst, _gpr(src))
        raise NotImplementedError("mov form: " + ins.op_str)

    # ---- three-operand integer ALU -------------------------------------------
    if m in ("add", "sub", "adds", "subs", "and", "orr", "eor", "eon", "orn", "bic",
             "ands", "bics", "lsl", "lsr", "asr", "ror") and len(ops) >= 3:
        dst = ins.reg_name(ops[0].reg) if ops[0].type == A.ARM64_OP_REG else ""
        k = _kind(dst)
        if k[0] != "gpr":
            return None                         # SIMD add/sub/etc: scene_fp
        width = k[1]
        a, b = _two_operands(ins, width)
        if m == "adds":
            return _flags_add(a, b, width) + _put(dst, _lget())
        if m == "subs":
            return _flags_sub(a, b, width) + _put(dst, _lget())
        if m in ("ands", "bics"):
            if m == "bics":
                b = _c(-1) + b + _word(I64_XOR)
            return _flags_logic(a, b, width) + _put(dst, _lget())
        if m in ("add", "sub"):
            op = I64_ADD if m == "add" else I64_SUB
            return _put(dst, a + b + _word(op))
        if m in ("and", "orr", "eor", "bic", "orn", "eon"):
            if m in ("bic", "orn", "eon"):
                b = _c(-1) + b + _word(I64_XOR)
            opcode = {"and": I64_AND, "orr": I64_OR, "eor": I64_XOR,
                      "bic": I64_AND, "orn": I64_OR, "eon": I64_XOR}[m]
            return _put(dst, a + b + _word(opcode))
        if m == "ror" and width == 32:
            return _put(dst, a + _word(I32_WRAP) + b + _word(I32_WRAP) +
                        _word(I32_ROTR) + _word(I64_EXT_U32))
        if m == "asr" and width == 32:
            a += _word(I32_WRAP) + _word(I64_EXT_I32)
        amount = b + _c(width - 1) + _word(I64_AND) if width == 32 else b
        opcode = {"lsl": I64_SHL, "lsr": I64_SHR_U, "asr": I64_SHR_S, "ror": I64_ROTR}[m]
        return _put(dst, a + amount + _word(opcode))

    # ---- NZCV-setting compares -----------------------------------------------
    if m in ("cmp", "cmn") and len(ops) >= 2:
        r0 = ops[0]
        width = 64 if _kind(ins.reg_name(r0.reg))[1] == 64 else 32
        a = _operand(r0, ins, width)
        b = _operand(ops[1], ins, width)
        if m == "cmp":
            return _flags_sub(a, b, width)
        return _flags_add(a, b, width)

    if m == "tst" and len(ops) >= 2:
        width = 64 if _kind(ins.reg_name(ops[0].reg))[1] == 64 else 32
        a = _operand(ops[0], ins, width)
        b = _operand(ops[1], ins, width)
        return _flags_logic(a, b, width)

    # ---- CCMP / CCMN ---------------------------------------------------------
    if m in ("ccmp", "ccmn") and len(ops) >= 3:
        width = 64 if _kind(ins.reg_name(ops[0].reg))[1] == 64 else 32
        a = _operand(ops[0], ins, width)
        b = _operand(ops[1], ins, width)
        nzcv = _nzcv_imm(ins, ops)
        true_flags = _flags_sub(a, b, width) if m == "ccmp" else _flags_add(a, b, width)
        false_flags = b""
        for i, g in enumerate((G_N, G_Z, G_C, G_V)):
            false_flags += _c((nzcv >> (3 - i)) & 1) + _set(g)
        return _if_void(T.cond_i32(_cond(ins)), true_flags, false_flags)

    # ---- conditional selects -------------------------------------------------
    if m in ("csel", "csinc", "csinv", "csneg", "cinc", "cinv",
             "cneg", "cset", "csetm") and ops and \
            ops[0].type == A.ARM64_OP_REG:
        dst = ins.reg_name(ops[0].reg)
        k = _kind(dst)
        if k[0] != "gpr":
            return None
        cond = T.cond_i32(_cond(ins))
        ones = (1 << k[1]) - 1
        if m == "csel":
            out = _if_i64(cond, _gpr(ins.reg_name(ops[1].reg)),
                          _gpr(ins.reg_name(ops[2].reg)))
        elif m == "csinc":
            out = _if_i64(cond, _gpr(ins.reg_name(ops[1].reg)),
                          _gpr(ins.reg_name(ops[2].reg)) + _c(1) + _word(I64_ADD))
        elif m == "csinv":
            out = _if_i64(cond, _gpr(ins.reg_name(ops[1].reg)),
                          _gpr(ins.reg_name(ops[2].reg)) + _c(-1) + _word(I64_XOR))
        elif m == "csneg":
            out = _if_i64(cond, _gpr(ins.reg_name(ops[1].reg)),
                          _c(0) + _gpr(ins.reg_name(ops[2].reg)) + _word(I64_SUB))
        elif m == "cinc":
            val = _gpr(ins.reg_name(ops[1].reg))
            out = _if_i64(cond, val + _c(1) + _word(I64_ADD), val)
        elif m == "cinv":
            val = _gpr(ins.reg_name(ops[1].reg))
            out = _if_i64(cond, val + _c(-1) + _word(I64_XOR), val)
        elif m == "cneg":
            val = _gpr(ins.reg_name(ops[1].reg))
            out = _if_i64(cond, _c(0) + val + _word(I64_SUB), val)
        elif m == "cset":
            out = _if_i64(cond, _c(1), _c(0))
        else:  # csetm
            out = _if_i64(cond, _c(ones), _c(0))
        return _put(dst, out)

    # ---- multiplies ----------------------------------------------------------
    if m in ("mul", "madd", "msub", "mneg", "smull", "umull", "smaddl", "umaddl",
             "smsubl", "umsubl", "smnegl", "umnegl", "smulh", "umulh") and \
            len(ops) >= 3 and ops[0].type == A.ARM64_OP_REG:
        dst = ins.reg_name(ops[0].reg)
        k = _kind(dst)
        if k[0] != "gpr":
            return None
        if m in ("smulh", "umulh"):
            a, b = _two_operands(ins, 64)
            return _put(dst, _mul_high(a, b, signed=m == "smulh"))
        # Only real long/widening forms take 32-bit source lanes.  Plain MUL
        # (and MNEG) must multiply at the destination register width.
        wide = m.endswith("l") and m != "mul"
        a, b = _two_operands(ins, 32 if wide else k[1], signed=wide and m.startswith("s"))
        product = a + b + _word(I64_MUL)
        if len(ops) == 4:
            acc = _operand(ops[3], ins, k[1])
            out = acc + product + _word(I64_SUB if "sub" in m else I64_ADD)
        elif "neg" in m:
            out = _c(0) + product + _word(I64_SUB)
        else:
            out = product
        return _put(dst, out)

    # ---- divide (with zero / overflow guards) --------------------------------
    if m in ("udiv", "sdiv") and len(ops) >= 3 and ops[0].type == A.ARM64_OP_REG:
        dst = ins.reg_name(ops[0].reg)
        width = _kind(dst)[1]
        return _put(dst, _div(ins, ops, m, width))

    # ---- neg / mvn / rev -----------------------------------------------------
    if m in ("neg", "negs", "mvn", "clz") and len(ops) >= 2 and ops[0].type == A.ARM64_OP_REG:
        dst = ins.reg_name(ops[0].reg)
        kind = _kind(dst)
        if kind[0] != "gpr":
            return None
        width = kind[1]
        src = _operand(ops[1], ins, width)
        if m == "neg":
            return _put(dst, _c(0) + src + _word(I64_SUB))
        if m == "negs":
            return _flags_sub(_c(0), src, width) + _put(dst, _lget())
        if m == "clz":
            code = (_word(I32_WRAP) + _word(I32_CLZ) + _word(I64_EXT_U32)
                    if width == 32 else _word(I64_CLZ))
            return _put(dst, src + code)
        return _put(dst, src + _c(-1) + _word(I64_XOR))

    if m in ("rev", "rev16", "rev32") and len(ops) == 2 and ops[0].type == A.ARM64_OP_REG:
        dst = ins.reg_name(ops[0].reg)
        kind = _kind(dst)
        if kind[0] != "gpr":
            return None
        width = kind[1]
        group_bytes = {"rev": width // 8, "rev16": 2, "rev32": 4}[m]
        return _put(dst, _rev(_operand(ops[1], ins, width), width, group_bytes))

    # ---- extends -------------------------------------------------------------
    if m in ("uxtb", "uxth", "uxtw", "sxtb", "sxth", "sxtw") and len(ops) == 2:
        dst = ins.reg_name(ops[0].reg)
        src = ins.reg_name(ops[1].reg)
        ext = {
            "uxtb": EXT_UXTB, "uxth": EXT_UXTH, "uxtw": EXT_UXTW,
            "sxtb": EXT_SXTB, "sxth": EXT_SXTH, "sxtw": EXT_SXTW,
        }[m]
        return _put(dst, _extend(_gpr(src), ext))

    # ---- bitfields -----------------------------------------------------------
    if m in ("ubfx", "sbfx", "ubfiz", "sbfiz", "bfi", "bfxil", "extr") and \
            len(ops) >= 3 and ops[0].type == A.ARM64_OP_REG:
        dst = ins.reg_name(ops[0].reg)
        width = _kind(dst)[1]
        imms = [op.imm for op in ops if op.type == A.ARM64_OP_IMM]
        mask_w = (1 << width) - 1
        if m in ("ubfx", "sbfx"):
            lsb, bits = imms[0], imms[1]
            src = _operand(ops[1], ins, width)
            field = (src + _c(lsb) + _word(I64_SHR_U) + _c((1 << bits) - 1) +
                     _word(I64_AND))
            if m == "sbfx":
                # Even W operands live in i64 values until _put truncates them.
                shift = _c(64 - bits)
                field += shift + _word(I64_SHL) + shift + _word(I64_SHR_S)
            return _put(dst, field)
        if m in ("ubfiz", "sbfiz"):
            lsb, bits = imms[0], imms[1]
            src = _operand(ops[1], ins, width)
            low = src + _c((1 << bits) - 1) + _word(I64_AND)
            if m == "sbfiz":
                shift = _c(64 - bits)
                low += shift + _word(I64_SHL) + shift + _word(I64_SHR_S)
            return _put(dst, low + _c(lsb) + _word(I64_SHL) + _mask(width))
        if m == "bfi":
            lsb, bits = imms[0], imms[1]
            fmask = (((1 << bits) - 1) << lsb) & mask_w
            src = _operand(ops[1], ins, width)
            inserted = (src + _c(lsb) + _word(I64_SHL) + _c(fmask) + _word(I64_AND))
            out = (_gpr(dst) + _c(mask_w ^ fmask) + _word(I64_AND) + inserted +
                   _word(I64_OR))
            return _put(dst, out)
        if m == "bfxil":
            # Extract the `bits`-wide field at `lsb` of the source and put it
            # in the LOW bits of the destination (alias of BFM).
            lsb, bits = imms[0], imms[1]
            lowmask = (1 << bits) - 1
            src = _operand(ops[1], ins, width)
            inserted = (src + _c(lsb) + _word(I64_SHR_U) + _c(lowmask) +
                        _word(I64_AND))
            out = (_gpr(dst) + _c(mask_w ^ lowmask) + _word(I64_AND) +
                   inserted + _word(I64_OR))
            return _put(dst, out)
        # extr: concat(Rn,Rm) >> lsb, low width bits.
        lsb = imms[0]
        hi = _operand(ops[1], ins, width)
        lo = _operand(ops[2], ins, width)
        if width == 32:
            out = (hi + _c(32) + _word(I64_SHL) + lo + _word(I64_OR) +
                   _c(lsb) + _word(I64_SHR_U) + _mask(32))
        else:
            if lsb == 0:
                out = lo
            else:
                out = (lo + _c(lsb) + _word(I64_SHR_U) + hi +
                       _c(64 - lsb) + _word(I64_SHL) + _word(I64_OR))
        return _put(dst, out)

    # ---- loads and stores ----------------------------------------------------
    mem_mn = {
        "ldr", "ldur", "str", "stur", "ldrb", "ldurb", "strb", "sturb",
        "ldrh", "ldurh", "strh", "sturh", "ldrsb", "ldursb", "ldrsh",
        "ldursh", "ldrsw", "ldursw", "ldar", "ldarb", "ldarh",
        "stlr", "stlrb", "stlrh", "ldaxr", "stlxr",
        "ldxr", "stxr", "ldxp", "stxp", "ldaxp", "stlxp",
    }
    if m in mem_mn:
        return _single_mem(ins, ops, m)

    if m in ("ldp", "stp", "ldpsw", "ldnp", "stnp", "ldarp", "stlp"):
        return _pair_mem(ins, ops, m)

    # ---- everything else belongs to another lowerer -------------------------
    return None


# =============================================================================
# Single-register memory operations
# =============================================================================
def _single_mem(ins, ops, m):
    if m in ("ldxp", "stxp", "ldaxp", "stlxp"):
        # Exclusive pair accesses are not covered; never mis-lower them.
        raise NotImplementedError("exclusive pair " + m)
    store = m.startswith(("str", "stur", "stlr")) or m in ("stlxr", "stxr")
    excl = m in ("ldxr", "stxr", "ldaxr", "stlxr", "ldxp", "stxp")
    # Locate the memory operand.
    mem_idx = next((i for i, op in enumerate(ops) if op.type == A.ARM64_OP_MEM), None)
    if mem_idx is None:
        if m == "ldr" and len(ops) == 2 and ops[1].type == A.ARM64_OP_IMM:
            dest = ins.reg_name(ops[0].reg)
            return _load_value(_letter(dest), _c(ops[1].imm), _rid(dest))
        raise NotImplementedError("no memory operand: " + ins.op_str)
    mem = ops[mem_idx]
    reg_ops = [i for i, op in enumerate(ops) if op.type == A.ARM64_OP_REG]
    if not reg_ops:
        raise NotImplementedError("no data register: " + ins.op_str)
    # For STXR/STLXR the first register is the status output, the second the
    # value to store; for STXP the first is status then two values.
    if m in ("stxr", "stlxr"):
        value_op = ops[reg_ops[1]]
        status_op = ops[reg_ops[0]] if len(reg_ops) > 1 else None
    elif m in ("stxp", "stxp"):
        value_op = ops[reg_ops[1]]
        status_op = ops[reg_ops[0]]
    else:
        value_op = ops[reg_ops[0]]
        status_op = None

    base_name, _ = _mem_base(mem, ins)
    addr = _mem_addr(mem, ins)
    out = bytearray()

    if store:
        vname = ins.reg_name(value_op.reg)
        if m in ("strb", "sturb", "stlrb", "strh", "sturh", "stlrh"):
            halfword = m.endswith("h")
            opcode = I32_STORE16 if halfword else I32_STORE8
            out += addr + _word(I32_WRAP) + _gpr(vname) + _word(I32_WRAP)
            out += _word(opcode) + _memarg(int(halfword))
        else:
            out += _store_value(_letter(vname), addr, vname, _rid(vname))
        if excl and status_op is not None:
            out += _put(ins.reg_name(status_op.reg), _c(0))
    else:
        name = ins.reg_name(ops[reg_ops[0]].reg)
        kind = _kind(name)
        idx = _rid(name)
        if kind[0] == "gpr":
            signed_word = m in ("ldrsw", "ldursw")
            letter = "x" if (kind[1] == 64 and not signed_word) else "w"
            if m in ("ldrb", "ldurb", "ldarb"):
                out += addr + _word(I32_WRAP) + bytes([I32_LOAD8_U]) + _memarg(0)
                out += _word(I64_EXT_U32) + _set(idx)
            elif m in ("ldrh", "ldurh", "ldarh"):
                out += addr + _word(I32_WRAP) + bytes([I32_LOAD16_U]) + _memarg(1)
                out += _word(I64_EXT_U32) + _set(idx)
            elif m in ("ldrsb", "ldursb"):
                op = I64_LOAD8_S if kind[1] == 64 else I32_LOAD8_S
                out += addr + _word(I32_WRAP) + bytes([op]) + _memarg(0)
                if kind[1] == 32:
                    out += _word(I64_EXT_U32)
                out += _set(idx)
            elif m in ("ldrsh", "ldursh"):
                op = I64_LOAD16_S if kind[1] == 64 else I32_LOAD16_S
                out += addr + _word(I32_WRAP) + bytes([op]) + _memarg(1)
                if kind[1] == 32:
                    out += _word(I64_EXT_U32)
                out += _set(idx)
            else:
                out += _load_value(letter, addr, idx, signed_word=signed_word)
        else:
            letter = kind[1]
            if letter in ("b", "h"):
                # Load byte/halfword into lane 0, zero the rest of the vector.
                w = 1 if letter == "b" else 2
                out += addr + _word(I32_WRAP)
                out += bytes([I32_LOAD8_U if w == 1 else I32_LOAD16_U])
                out += _memarg(0 if w == 1 else 1)
                out += _vop(V_I32X4_SPLAT)
                out += _vop(V_CONST, bytes([0xFF, 0xFF, 0xFF, 0xFF]) + bytes(12))
                out += _vop(V_AND) + T.vset(idx)
            else:
                out += _load_value(letter, addr, idx)

    # Writeback.
    wb = getattr(ins, "writeback", False)
    if wb:
        if getattr(ins, "post_index", False):
            wb_ops = [op for op in ops if op.type == A.ARM64_OP_IMM]
            if not wb_ops:
                raise NotImplementedError("post-index without immediate")
            delta = _gpr(base_name) + _c(wb_ops[-1].imm) + _word(I64_ADD)
        else:
            delta = _gpr(base_name) + _c(mem.mem.disp) + _word(I64_ADD)
        out += _writeback(base_name, delta)
    return bytes(out)


# =============================================================================
# Pair memory operations
# =============================================================================
PAIR_STEP = {"w": 4, "x": 8, "s": 4, "d": 8, "q": 16, "v": 16}


def _pair_mem(ins, ops, m):
    store = m in ("stp", "stnp", "stlp")
    mem = next(op for op in ops if op.type == A.ARM64_OP_MEM)
    base_name, _ = _mem_base(mem, ins)
    r0, r1 = ins.reg_name(ops[0].reg), ins.reg_name(ops[1].reg)
    l0, l1 = _letter(r0), _letter(r1)
    if l0 not in PAIR_STEP or l1 not in PAIR_STEP:
        raise NotImplementedError("pair register class")
    step = 4 if m == "ldpsw" else PAIR_STEP[l0]
    addr = _mem_addr(mem, ins)
    out = bytearray()
    if not store and _kind(r0)[0] == "gpr" and _rid(r0) == _rid(base_name):
        # The first result can overwrite the address register (ldp w8,w9,[x8]).
        out += addr + _lset()
        addr = _lget()
    for n, name, letter in ((0, r0, l0), (1, r1, l1)):
        element_addr = addr + _c(step) + _word(I64_ADD) if n else addr
        idx = _rid(name)
        if store:
            out += _store_value(letter, element_addr, name, idx)
        elif m == "ldpsw":
            out += (element_addr + _word(I32_WRAP) + bytes([I64_LOAD32_S]) + _memarg(2) +
                    _set(idx))
        else:
            out += _load_value(letter, element_addr, idx)
    out += _pair_wb(ins, ops, mem, base_name)
    return bytes(out)
