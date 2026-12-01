#!/usr/bin/env python3
"""Ahead-of-time AArch64 -> WebAssembly translator (proof of concept).

Reads a function from libpayback2.so, decodes it with capstone, and emits a
standalone .wasm module that performs the same operations on the same guest
memory. This is the foundation for option 2 (static binary translation), as
opposed to the runtime Unicorn emulator used by web/.

Usage:
    python3 translate.py --address 0xe4f5c --count 6 --out demo.wasm
"""
import argparse
import struct
import capstone
import re

U32 = 0xffffffff
RANGE_START = 0
RANGE_END = 0
SKIP_BRANCH_ADDRS = set()
# Scene-only: index of a mutable `tls_base` global.  Legacy unit artifacts keep
# the hard-coded 0x06000000 TLS address.
TLS_GLOBAL = None
SCENE_ABI = False
# The scene lowerers share one FP/SIMD bank. Legacy lowering uses a different
# register model and cannot fill gaps in that bank.
SCENE_LOWERERS = None
LOWERER_ERRORS = []

# ---- WASM binary encoding helpers -------------------------------------------

def uLeb(n):
    out = bytearray()
    while True:
        b = n & 0x7f
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)

def sLeb(n):
    out = bytearray()
    while True:
        b = n & 0x7f
        n >>= 7
        done = (n == 0 and not (b & 0x40)) or (n == -1 and (b & 0x40))
        out.append(b if done else b | 0x80)
        if done:
            return bytes(out)

def vec(items):
    return uLeb(len(items)) + b"".join(items)

def section(sid, payload):
    return bytes([sid]) + uLeb(len(payload)) + payload

def i32const(v):
    return b"\x41" + sLeb(v if v < 0x80000000 else v - 0x100000000)

def i64const(v):
    v &= 0xffffffffffffffff  # mask to 64 bits before signed LEB encoding
    return b"\x42" + sLeb(v if v < 0x8000000000000000 else v - 0x10000000000000000)

GLOBAL_GET = 0x23
GLOBAL_SET = 0x24
I32_LOAD = 0x28
I32_STORE = 0x36
I64_ADD = 0x7c
I64_SUB = 0x7d
I64_MUL = 0x7e
I64_AND = 0x83
I64_OR = 0x84
I64_XOR = 0x85
I64_SHL = 0x86
I64_SHR_U = 0x88
I32_WRAP = 0xa7
I64_EXT_U32 = 0xad
END = 0x0b

def reg_get(i):
    return bytes([GLOBAL_GET]) + uLeb(i)

def reg_set(i):
    return bytes([GLOBAL_SET]) + uLeb(i)

def cond_i32(cond):
    """WASM code producing i32 0/1 for an AArch64 condition code.
    Flag globals: 64=N, 65=Z, 66=C, 67=V (all i64 0/1)."""
    z = reg_get(65) + bytes([I32_WRAP])
    n = reg_get(64) + bytes([I32_WRAP])
    c = reg_get(66) + bytes([I32_WRAP])
    v = reg_get(67) + bytes([I32_WRAP])
    z0, c0, n0 = z + b"\x45", c + b"\x45", n + b"\x45"
    nv, nnev = n + v + b"\x46", n + v + b"\x47"
    return {
        "eq": z, "ne": z0, "cs": c, "hs": c, "cc": c0, "lo": c0,
        "mi": n, "pl": n0, "vs": v, "vc": v + b"\x45",
        "hi": c + z0 + b"\x71", "ls": c0 + z + b"\x72",
        "ge": nv, "lt": nnev, "gt": z0 + nv + b"\x71",
        "le": z + nnev + b"\x72", "al": i32const(1), "nv": i32const(0),
    }.get(cond, i32const(0))

# ---- SIMD lowering helpers -------------------------------------------------
LANES = {"b": (16, 8), "h": (8, 16), "s": (4, 32), "d": (2, 64)}
SIMD_CMP = {
    "b": {"eq":0x23,"ne":0x24,"lt_s":0x25,"lt_u":0x26,"gt_s":0x27,"gt_u":0x28,"le_s":0x29,"le_u":0x2a,"ge_s":0x2b,"ge_u":0x2c},
    "h": {"eq":0x2d,"ne":0x2e,"lt_s":0x2f,"lt_u":0x30,"gt_s":0x31,"gt_u":0x32,"le_s":0x33,"le_u":0x34,"ge_s":0x35,"ge_u":0x36},
    "s": {"eq":0x37,"ne":0x38,"lt_s":0x39,"lt_u":0x3a,"gt_s":0x3b,"gt_u":0x3c,"le_s":0x3d,"le_u":0x3e,"ge_s":0x3f,"ge_u":0x40},
    "d": {"eq":0xd6,"ne":0xd7,"lt_s":0xd8,"gt_s":0xd9,"le_s":0xda,"ge_s":0xdb},
}
SIMD_CMP_F = {"eq":0x41,"ne":0x42,"lt":0x43,"gt":0x44,"le":0x45,"ge":0x46}
SIMD_SHL  = {"b":0x6b,"h":0x8b,"s":0xab,"d":0xcb}
SIMD_SHR_U= {"b":0x6d,"h":0x8d,"s":0xad,"d":0xcd}
SIMD_SHR_S= {"b":0x6c,"h":0x8c,"s":0xac,"d":0xcc}
SIMD_SPLAT_U = {"b":0x0f,"h":0x10,"s":0x11,"d":0x12}
SIMD_EXT_U = {"b":0x16,"h":0x19,"s":0x1b,"d":0x1d}

def vget(i):
    return reg_get(68 + i)

def vset(i):
    return reg_set(68 + i)

def vop(code, imm=b""):
    return bytes([0xfd]) + uLeb(code) + imm

def vlayout(name):
    mm = re.match(r"[vq]\d+\.(\d+)([bhsd])", name)
    return (int(mm.group(1)), mm.group(2)) if mm else (4, "s")

def ins_layout(ins, idx=0):
    """Capstone drops the '.16b' suffix from reg_name(); read it from op_str."""
    toks = ins.op_str.split(",")
    if idx < len(toks):
        m = re.search(r"[vq]\d+\.(\d+)([bhsd])", toks[idx])
        if m:
            return (int(m.group(1)), m.group(2))
        m = re.search(r"[vq]\d+\.([bhsd])\[", toks[idx])  # v1.b[4] lane form
        if m:
            return (LANES[m.group(1)][0], m.group(1))
    return (4, "s")

def vshuffle(indices):
    if len(indices) != 16:
        raise ValueError("i8x16.shuffle needs exactly 16 lane indices")
    return vop(0x0d, bytes(indices))

def vsimd_cmp(cond, layout, fp=False):
    if fp:
        return vop(SIMD_CMP_F.get(cond, 0x41))
    return vop(SIMD_CMP.get(layout, SIMD_CMP["s"]).get(cond, 0x37))

# ---- ELF helpers ------------------------------------------------------------

def load_segments(path):
    data = open(path, "rb").read()
    phoff = struct.unpack_from("<Q", data, 0x20)[0]
    phentsize = struct.unpack_from("<H", data, 0x36)[0]
    phnum = struct.unpack_from("<H", data, 0x38)[0]
    segs = []
    for i in range(phnum):
        p = phoff + i * phentsize
        if struct.unpack_from("<I", data, p)[0] != 1:  # PT_LOAD
            continue
        off = struct.unpack_from("<Q", data, p + 8)[0]
        va = struct.unpack_from("<Q", data, p + 0x10)[0]
        sz = struct.unpack_from("<Q", data, p + 0x20)[0]
        segs.append((va, data[off:off + sz]))
    return segs

def bytes_at(segs, va, n):
    for base, blob in segs:
        if base <= va and va + n <= base + len(blob):
            return blob[va - base:va - base + n]
    return None

def reg_id(name):
    """Map capstone register name to our global index (0..30 for X0..X30)."""
    vm = re.match(r"[vq](\d+)", name)
    if vm:
        return int(vm.group(1))
    if name.startswith("s") and name[1:].isdigit():
        return int(name[1:])
    if name.startswith("d") and name[1:].isdigit():
        return int(name[1:])
    if name in ("fp", "x29"):
        return 29
    if name in ("lr", "x30"):
        return 30
    if name in ("sp", "xzr", "wzr"):
        return 31
    if name[0] in ("x", "w"):
        try:
            return int(name[1:])
        except ValueError:
            pass
    raise ValueError("unsupported register " + name)

# ---- Instruction translation ------------------------------------------------

def translate_insn(ins, warnings):
    if SCENE_ABI and SCENE_LOWERERS:
        for lower in SCENE_LOWERERS:
            try:
                result = lower(ins)
            except NotImplementedError as exc:
                warnings.append((ins.address, ins.mnemonic, str(exc)))
                return b""
            except Exception as exc:
                LOWERER_ERRORS.append((ins.address, lower.__module__, str(exc)))
                raise
            if result is not None:
                return result
        warnings.append((ins.address, ins.mnemonic, ins.op_str))
        return b""
    m = ins.mnemonic
    ops = []
    for op in ins.operands:
        if op.type == capstone.arm64.ARM64_OP_REG:
            ops.append(ins.reg_name(op.reg))
        elif op.type == capstone.arm64.ARM64_OP_IMM:
            ops.append("#" + hex(op.imm))
        elif op.type == capstone.arm64.ARM64_OP_MEM:
            base = ins.reg_name(op.mem.base)
            ops.append("[" + base + (", #" + hex(op.mem.disp) if op.mem.disp else "") + "]")
    out = bytearray()

    def rd(i):
        if ops[i] in ("xzr", "wzr"):
            return i64const(0)
        return reg_get(reg_id(ops[i]))

    def wr(i):
        r = reg_set(reg_id(ops[i]))
        if ops[i].startswith("w"):
            r = bytes([I32_WRAP, I64_EXT_U32]) + r
        return r

    def imm(i):
        return int(ops[i].replace("#", "").replace("=", ""), 0)

    if m in ("mov", "movz") and len(ops) == 2 and ops[1].startswith("#"):
        out += i32const(imm(1) & U32) + bytes([I64_EXT_U32]) + wr(0)
    elif m in ("mov", "movz") and len(ops) == 2 and not ops[1].startswith("#"):
        out += rd(1) + wr(0)
    elif m in ("mul", "udiv", "sdiv") and len(ops) == 3:
        opc = {"mul": 0x7e, "udiv": 0x80, "sdiv": 0x7f}[m]
        out += rd(1) + (i64const(int(ops[2].replace("#", ""), 0)) if ops[2].startswith("#") else rd(2))
        out += bytes([opc]) + wr(0)
    elif m in ("tbz", "tbnz") and len(ops) == 3:
        # bit test: emit if(bit==expected) br block (forward skip)
        bit = int(ops[1].replace("#", ""), 0)
        out += rd(0) + i64const(bit) + bytes([I64_SHR_U]) + i64const(1) + bytes([I64_AND, I32_WRAP])
        if m == "tbz":
            out += bytes([0x45])  # i32.eqz -> 1 if bit zero
        if ins.address in SKIP_BRANCH_ADDRS:
            out += bytes([0x04, 0x40, 0x0c, 0x01, 0x0b])
        else:
            out += bytes([0x04, 0x40]) + i64const(0) + bytes([0x0f, 0x0b])
    elif m == "mov" and len(ops) == 2 and ops[0].startswith(("v", "q")) and ops[1].startswith(("v", "q")):
        out += vget(reg_id(ops[1])) + vset(reg_id(ops[0]))
    elif m in ("and", "orr", "eor", "mvn", "not") and ops and ops[0].startswith(("v", "q")):
        code = {"and": 0x4e, "orr": 0x50, "eor": 0x51, "mvn": 0x4d, "not": 0x4d}[m]
        out += vget(reg_id(ops[1]))
        if len(ops) > 2:
            out += vget(reg_id(ops[2]))
        out += vop(code) + vset(reg_id(ops[0]))
    elif m == "orn" and len(ops) == 3:
        # OR with inverted operand (shift is folded into rd(2) by capstone).
        out += rd(1) + rd(2) + i64const(-1) + bytes([I64_XOR, I64_OR]) + wr(0)
    elif m in ("add", "sub", "and", "orr", "eor", "lsl", "lsr") and len(ops) == 3:
        out += rd(1)
        if ops[2].startswith("#"):
            out += i64const(imm(2))
        else:
            out += rd(2)
        out += bytes([{
            "add": I64_ADD, "sub": I64_SUB, "and": I64_AND, "orr": I64_OR,
            "eor": I64_XOR, "lsl": I64_SHL, "lsr": I64_SHR_U
        }[m]]) + wr(0)
    elif m == "subs" and len(ops) == 3:
        out += rd(1) + (i64const(int(ops[2].replace("#", ""), 0)) if ops[2].startswith("#") else rd(2))
        out += bytes([I64_SUB, 0x21, 8, 0x20, 8]) + wr(0)
        out += bytes([0x20, 8, 0x50, 0xad, 0x24, 65])  # Z
        out += bytes([0x20, 8]) + i64const(63) + bytes([I64_SHR_U, 0x24, 64])  # N
    elif m in ("ldursw", "ldursb") and len(ops) == 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        out += reg_get(reg_id(parts[0]))
        if len(parts) > 1:
            out += i64const(int(parts[1].replace("#", ""), 0)) + bytes([I64_ADD])
        out += bytes([I32_WRAP, 0x28]) + uLeb(2) + uLeb(0) + bytes([0xac]) + wr(0)
    elif m == "ldr" and len(ops) == 2 and "[" in ops[1] and "]" in ins.op_str and ins.op_str.count("#") > 0 and ins.op_str.rstrip().endswith(("[x21], #0x78",)):
        pass
    elif m in ("ldrsb", "ldrsw") and len(ops) == 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        out += reg_get(reg_id(parts[0]))
        if len(parts) > 1:
            out += (i64const(int(parts[1].replace("#", ""), 0)) if len(parts) > 1 else b"") + bytes([I64_ADD])
        out += bytes([I32_WRAP, 0x2c if m == "ldrsb" else 0x28]) + uLeb(0) + uLeb(0)
        out += bytes([0xac]) + wr(0)  # i64.extend_i32_s
    elif m == "ldr" and re.search(r"\[\s*(x\d+),\s*(w\d+|x\d+),\s*(uxtw|lsl)\s+#2\]", ins.op_str):
        match = re.search(r"\[\s*(x\d+),\s*(w\d+|x\d+),\s*(uxtw|lsl)\s+#2\]", ins.op_str)
        out += reg_get(reg_id(match.group(1))) + reg_get(reg_id(match.group(2))) + i64const(2) + bytes([I64_SHL, I64_ADD, I32_WRAP])
        out += bytes([I32_LOAD]) + uLeb(2) + uLeb(0) + bytes([I64_EXT_U32]) + wr(0)
    elif m in ("ldrh", "ldurh") and len(ops) >= 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        out += reg_get(reg_id(parts[0]))
        if len(parts) > 1:
            out += i64const(int(parts[1].replace("#", ""), 0)) + bytes([I64_ADD])
        out += bytes([I32_WRAP, 0x2e]) + uLeb(1) + uLeb(0) + bytes([I64_EXT_U32]) + wr(0)
    elif m == "ldrh" and re.search(r"\[\s*(x\d+),\s*(w\d+|x\d+)", ins.op_str):
        match = re.search(r"\[\s*(x\d+),\s*(w\d+|x\d+)", ins.op_str)
        parts = [match.group(1), match.group(2)]
        idx_name = parts[1]
        out += reg_get(reg_id(parts[0]))
        out += reg_get(reg_id(idx_name)) + bytes([I64_ADD])
        out += bytes([I32_WRAP, 0x2e]) + uLeb(1) + uLeb(0) + bytes([I64_EXT_U32]) + wr(0)
    elif m in ("ldrb", "ldurb", "ldarb") and len(ops) == 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        out += reg_get(reg_id(parts[0]))
        if len(parts) > 1:
            out += i64const(int(parts[1].replace("#", ""), 0)) + bytes([I64_ADD])
        out += bytes([I32_WRAP])
        out += bytes([0x2d]) + uLeb(0) + uLeb(0)  # i32.load8_u
        out += bytes([I64_EXT_U32]) + wr(0)
    elif m == "strh" and len(ops) >= 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        base = parts[0]
        out += reg_get(reg_id(base))
        if len(parts) > 1:
            out += i64const(int(parts[1].replace("#", ""), 0)) + bytes([I64_ADD])
        out += bytes([I32_WRAP]) + rd(0) + bytes([I32_WRAP, 0x3b]) + uLeb(1) + uLeb(0)
        if len(ops) >= 3 and ops[2].startswith("#"):
            out += (reg_get(reg_id(base)) + i64const(int(ops[2].replace("#", ""), 0)) +
                    bytes([I64_ADD]) + reg_set(reg_id(base)))
    elif m in ("ldrb", "ldurb", "ldarb") and len(ops) >= 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        disp = parts[1] if len(parts) > 1 else (ops[2] if len(ops) > 2 else None)
        out += reg_get(reg_id(parts[0]))
        if disp:
            out += i64const(int(disp.replace("#", ""), 0)) + bytes([I64_ADD])
        out += bytes([I32_WRAP, 0x2d]) + uLeb(0) + uLeb(0) + bytes([I64_EXT_U32]) + wr(0)
    elif m in ("ldrh", "ldurh") and len(ops) >= 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        disp = parts[1] if len(parts) > 1 else (ops[2] if len(ops) > 2 else None)
        out += reg_get(reg_id(parts[0]))
        if disp:
            out += i64const(int(disp.replace("#", ""), 0)) + bytes([I64_ADD])
        out += bytes([I32_WRAP, 0x2e]) + uLeb(1) + uLeb(0) + bytes([I64_EXT_U32]) + wr(0)
    elif m in ("strb", "sturb") and len(ops) == 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        out += reg_get(reg_id(parts[0]))
        if len(parts) > 1:
            out += i64const(int(parts[1].replace("#", ""), 0)) + bytes([I64_ADD])
        out += bytes([I32_WRAP])
        out += rd(0) + bytes([I32_WRAP, 0x3a]) + uLeb(0) + uLeb(0)  # i32.store8
    elif m == "ldr" and re.search(r"\[(x\d+)\],\s*#(0x[0-9a-f]+|\d+)", ins.op_str):
        mt = re.search(r"\[(x\d+)\],\s*#(0x[0-9a-f]+|\d+)", ins.op_str)
        base, disp = mt.group(1), int(mt.group(2), 0)
        out += reg_get(reg_id(base)) + bytes([I32_WRAP])
        if ops[0].startswith("x"):
            out += bytes([0x29]) + uLeb(3) + uLeb(0) + wr(0)
        else:
            out += bytes([I32_LOAD]) + uLeb(2) + uLeb(0) + bytes([I64_EXT_U32]) + wr(0)
        out += reg_get(reg_id(base)) + i64const(disp) + bytes([I64_ADD]) + reg_set(reg_id(base))
    elif m in ("ldr", "ldur", "str", "stur") and len(ops) >= 2 and "[" in ops[1] and ops[0].startswith(("q", "d", "s")):
        parts = ops[1].strip("[]").split(", ")
        base = parts[0]
        post = None
        if len(ops) >= 3 and ops[2].startswith("#"):
            post = int(ops[2].replace("#", ""), 0)  # [Rn], #imm
            disp = None
        else:
            disp = parts[1] if len(parts) > 1 else None
        out += reg_get(reg_id(base))
        if disp:
            out += i64const(int(disp.replace("#", ""), 0)) + bytes([I64_ADD])
        out += bytes([I32_WRAP])
        r = reg_id(ops[0])
        if m.startswith("l"):
            if ops[0].startswith("q"):
                out += bytes([0xfd]) + uLeb(0x00) + uLeb(4) + uLeb(0) + vset(r)
            elif ops[0].startswith("d"):
                out += bytes([0x29]) + uLeb(3) + uLeb(0) + reg_set(r)
            else:
                out += bytes([0x2a]) + uLeb(2) + uLeb(0) + bytes([0x24, 32 + r])
        else:
            if ops[0].startswith("q"):
                out += vget(r) + bytes([0xfd]) + uLeb(0x0b) + uLeb(4) + uLeb(0)
            elif ops[0].startswith("d"):
                out += reg_get(r) + bytes([0x37]) + uLeb(3) + uLeb(0)
            else:
                out += bytes([0x23, 32 + r]) + bytes([0x38]) + uLeb(2) + uLeb(0)
        if post is not None:
            out += reg_get(reg_id(base)) + i64const(post) + bytes([I64_ADD]) + reg_set(reg_id(base))
    elif m in ("ldr", "ldur") and len(ops) == 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        out += reg_get(reg_id(parts[0]))  # base register
        if len(parts) == 2:
            out += (i64const(int(parts[1].replace("#", ""), 0)) if len(parts) > 1 else b"") + bytes([I64_ADD])
        out += bytes([I32_WRAP])
        if ops[0].startswith("x"):         # X loads are 8 bytes
            out += bytes([0x29]) + uLeb(3) + uLeb(0) + wr(0)
        else:
            out += bytes([I32_LOAD]) + uLeb(2) + uLeb(0) + bytes([I64_EXT_U32]) + wr(0)
    elif m == "str" and len(ops) == 3 and "[" in ops[1] and ops[2].startswith("#"):
        parts = ops[1].strip("[]").split(", ")
        base, disp = parts[0], int(ops[2].replace("#", ""), 0)
        out += reg_get(reg_id(base)) + bytes([I32_WRAP]) + rd(0)
        if ops[0].startswith("x"):
            out += bytes([0x37]) + uLeb(3) + uLeb(0)      # i64.store
        else:
            out += bytes([I32_WRAP, I32_STORE]) + uLeb(2) + uLeb(0)
        out += reg_get(reg_id(base)) + i64const(disp) + bytes([I64_ADD]) + reg_set(reg_id(base))
    elif m in ("str", "stlr") and len(ops) == 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        out += reg_get(reg_id(parts[0]))  # base
        if len(parts) == 2 and parts[1].startswith("#"):
            out += (i64const(int(parts[1].replace("#", ""), 0)) if len(parts) > 1 else b"") + bytes([I64_ADD])
        out += bytes([I32_WRAP])
        if ops[0].startswith("x"):         # X stores are 8 bytes, W stores 4
            out += rd(0) + bytes([0x37]) + uLeb(3) + uLeb(0)  # i64.store
        else:
            out += rd(0) + bytes([I32_WRAP, I32_STORE]) + uLeb(2) + uLeb(0)
    elif m == "adrp" and len(ops) == 2 and ops[1].startswith("#"):
        out += i64const(int(ops[1].replace("#", ""), 0)) + wr(0)
    elif m == "movk" and len(ops) >= 2 and ops[1].startswith("#"):
        shift = 16 if "lsl #16" in ins.op_str or "lsl #0x10" in ins.op_str else 0
        imm = int(ops[1].replace("#", ""), 0) << shift
        mask = (0xffffffffffffffff if ops[0].startswith("x") else U32) ^ (0xffff << shift)
        out += rd(0) + i64const(mask & U32) + bytes([I64_AND])
        out += i64const(imm & U32) + bytes([I64_OR]) + wr(0)
    elif m == "cmp" and len(ops) == 2:
        def operand(i):
            if ops[i].startswith("#"):
                return i64const(int(ops[i].replace("#", ""), 0))
            return rd(i) + bytes([I32_WRAP, I64_EXT_U32])
        # diff -> local 8
        out += operand(0) + operand(1) + bytes([I64_SUB, 0x21, 8])
        # N = diff >> 63
        out += bytes([0x20, 8]) + i64const(63) + bytes([I64_SHR_U, 0x24, 64])
        # Z = diff == 0
        out += bytes([0x20, 8, 0x50, 0xad, 0x24, 65])
        # C = a >=u b (recompute operands)
        out += operand(0) + operand(1) + bytes([0x5a, 0xad, 0x24, 66])
        # V approximated as 0
        out += i64const(0) + bytes([0x24, 67])
    elif m == "csel" and len(ops) >= 3:
        cond = ins.op_str.split(", ")[-1].strip()
        out += cond_i32(cond) + bytes([0x04, 0x7e])  # if (result i64)
        out += rd(1) + bytes([0x05]) + rd(2) + bytes([0x0b]) + wr(0)
    elif m == "fmov" and len(ops) >= 1:
        dst = ops[0]
        src = ops[1] if len(ops) > 1 else "#" + ins.op_str.split("#")[-1].split(",")[0]
        if src.startswith("#"):
            val = float(ins.op_str.split("#")[-1].split(",")[0])
            if dst.startswith("d"):
                # d globals hold raw IEEE-754 bits in an i64 global.
                bits = struct.unpack("<Q", struct.pack("<d", val))[0]
                out += i64const(bits) + reg_set(reg_id(dst))
            else:
                out += bytes([0x43]) + struct.pack("<f", val) + bytes([0x24, 32 + reg_id(dst)])
        elif dst.startswith("s") and src.startswith("s"):
            out += bytes([0x23, 32 + reg_id(src), 0x24, 32 + reg_id(dst)])
        elif dst.startswith("s") and src.startswith("w"):
            out += rd(1) + bytes([I32_WRAP, 0xbe, 0x24, 32 + reg_id(dst)])  # f32.reinterpret_i32
        elif dst.startswith("w") and src.startswith("s"):
            out += bytes([0x23, 32 + reg_id(src), 0xbc, I64_EXT_U32]) + wr(0)  # i32.reinterpret_f32
        elif dst.startswith("x") and src.startswith("s"):
            out += bytes([0x23, 32 + reg_id(src), 0xbc, I64_EXT_U32]) + wr(0)
        elif dst.startswith("d") and src.startswith("w"):
            out += rd(1) + bytes([I32_WRAP, I64_EXT_U32]) + reg_set(reg_id(dst))
        elif dst.startswith("w") and src.startswith("d"):
            out += reg_get(reg_id(src)) + bytes([I32_WRAP, I64_EXT_U32]) + wr(0)
        elif dst.startswith("d") and src.startswith("x"):
            out += rd(1) + reg_set(reg_id(dst))
        elif dst.startswith("x") and src.startswith("d"):
            out += rd(1) + wr(0)
        elif dst.startswith("d") and src.startswith("d"):
            out += reg_get(reg_id(src)) + reg_set(reg_id(dst))
        else:
            warnings.append((ins.address, "fmov " + ins.op_str, "unsupported form"))
    elif m == "fnmul" and len(ops) == 3:
        out += bytes([0x23, 32 + reg_id(ops[1]), 0x23, 32 + reg_id(ops[2]), 0x94])
        out += bytes([0x43]) + struct.pack("<I", 0x80000000) + bytes([0x92, 0x24, 32 + reg_id(ops[0])])  # f32.sub 0 - x
    elif m in ("fadd", "fsub", "fmul", "fdiv") and len(ops) == 3:
        opc = {"fadd": 0x92, "fsub": 0x93, "fmul": 0x94, "fdiv": 0x95}[m]
        out += bytes([0x23, 32 + reg_id(ops[1]), 0x23, 32 + reg_id(ops[2]), opc, 0x24, 32 + reg_id(ops[0])])
    elif m == "scvtf" and len(ops) >= 2:
        if ops[1].startswith("w"):
            val = rd(1) + bytes([I32_WRAP])
            conv = 0xb2 if ops[0].startswith("s") else 0xb7  # f32/f64.convert_i32_s
        else:
            val = rd(1)
            conv = 0xb4 if ops[0].startswith("s") else 0xb9  # f32/f64.convert_i64_s
        out += val + bytes([conv])
        if ops[0].startswith("s"):
            out += bytes([0x24, 32 + reg_id(ops[0])])
        else:
            out += bytes([0xbd]) + reg_set(reg_id(ops[0]))  # i64.reinterpret_f64: d globals hold bits
    elif m in ("sxtw", "uxtw") and len(ops) == 2:
        out += rd(1) + bytes([I32_WRAP, 0xac if m == "sxtw" else I64_EXT_U32]) + wr(0)
    elif m in ("ubfx", "sbfx", "ubfm", "sbfm") and len(ops) >= 3:
        bits = [int(x.strip().replace("#", ""), 0) for x in ins.op_str.split(",")[1:] if x.strip().startswith("#")]
        lsb, width = bits[0], bits[1]
        out += rd(1) + i64const(lsb) + bytes([I64_SHR_U])
        mask = (1 << (width + 1)) - 1
        out += i64const(mask) + bytes([I64_AND]) + wr(0)
    elif m == "fcmp" and len(ops) >= 1:
        is64 = len(ops) > 0 and ops[0].startswith("d")
        def fp_operand(i):
            if i >= len(ops) or ops[i].startswith("#"):
                return (bytes([0x44]) + struct.pack("<d", 0.0) if is64 else
                        bytes([0x43]) + struct.pack("<f", 0.0))
            if ops[i].startswith("d"):
                return reg_get(reg_id(ops[i])) + bytes([0xbf])  # f64.reinterpret_i64
            return bytes([0x23, 32 + reg_id(ops[i])])
        eqop, gtop = (0x61, 0x64) if is64 else (0x5b, 0x60)
        out += fp_operand(0) + fp_operand(1) + bytes([eqop, 0xad, 0x24, 65])
        out += fp_operand(0) + fp_operand(1) + bytes([gtop, 0xad, 0x24, 64])
    elif m == "fcsel" and len(ops) >= 3:
        cond = ins.op_str.split(",")[-1].strip()
        out += cond_i32(cond) + bytes([0x04, 0x40])
        out += bytes([0x23, 32 + reg_id(ops[1]), 0x24, 32 + reg_id(ops[0])])
        out += bytes([0x05])
        out += bytes([0x23, 32 + reg_id(ops[2]), 0x24, 32 + reg_id(ops[0])])
        out += bytes([0x0b])
    elif m in ("movi", "mvni") and ops and ops[0].startswith(("v", "q", "d")):
        imm = 0
        if "#" in ins.op_str:
            try: imm = int(ins.op_str.split("#")[-1].split(",")[0], 0)
            except ValueError: imm = 0
        lane = 8 if ".2d" in ins.op_str else 4
        pat = b"".join((imm & ((1 << (lane * 8)) - 1)).to_bytes(lane, "little") for _ in range(16 // lane))
        out += bytes([0xfd, 0x0c]) + pat + bytes([0x24, 68 + reg_id(ops[0])])
    # ---- NEON / SIMD forms --------------------------------------------------
    elif m in ("ushr", "sshr", "shl") and len(ops) == 3 and ops[0].startswith("v"):
        n, layout = ins_layout(ins, 0)
        shift = int(ops[2].replace("#", ""), 0) if ops[2].startswith("#") else 0
        tbl = {"ushr": SIMD_SHR_U, "sshr": SIMD_SHR_S, "shl": SIMD_SHL}[m]
        out += vget(reg_id(ops[1])) + i32const(shift) + vop(tbl[layout]) + vset(reg_id(ops[0]))
    elif m == "dup" and len(ops) >= 2 and ops[0].startswith("v"):
        n, layout = ins_layout(ins, 0)
        lane = 0
        lm = re.search(r"\[(\d+)\]", ins.op_str)
        if lm: lane = int(lm.group(1))
        if ops[1].startswith(("w", "x")):
            val = rd(1) + (bytes([I32_WRAP]) if layout != "d" else b"")
            out += val + vop(SIMD_SPLAT_U[layout])
        else:
            out += vget(reg_id(ops[1])) + vop(SIMD_EXT_U[layout], bytes([lane])) + vop(SIMD_SPLAT_U[layout])
        out += vset(reg_id(ops[0]))
    elif m in ("cmeq", "fcmeq", "fcmlt", "fcmgt", "fcmge", "fcmle") and \
            len(ops) >= 3 and ops[0].startswith("v") and ops[2].startswith("#"):
        # vector compare against an immediate zero (splat a zero lane).
        n, layout = ins_layout(ins, 0)
        cond = {"cmeq": "eq", "fcmeq": "eq", "fcmlt": "lt",
                "fcmgt": "gt", "fcmge": "ge", "fcmle": "le"}[m]
        splat = SIMD_SPLAT_U.get(layout, 0x11)
        out += (bytes([0x42, 0]) if splat == 0x12 else bytes([0x41, 0])) + vop(splat)
        out += vget(reg_id(ops[1])) + vsimd_cmp(cond, layout, m.startswith("f"))
        out += vset(reg_id(ops[0]))
    elif m in ("cmhi", "cmhs", "cmgt", "cmge", "cmeq", "cmle", "cmlt", "fcmgt", "fcmge", "fcmeq", "fcmlt", "fcmle") and len(ops) >= 3 and ops[0].startswith("v"):
        n, layout = ins_layout(ins, 0)
        cond = {"cmhi":"gt_u","cmhs":"ge_u","cmgt":"gt_s","cmge":"ge_s","cmeq":"eq",
                "cmle":"le_s","cmlt":"lt_s","fcmgt":"gt","fcmge":"ge","fcmeq":"eq",
                "fcmlt":"lt","fcmle":"le"}[m]
        out += vget(reg_id(ops[1])) + vget(reg_id(ops[2])) + vsimd_cmp(cond, layout, m.startswith("f"))
        out += vset(reg_id(ops[0]))
    elif m in ("umull", "smull", "umull2", "smull2") and len(ops) >= 3 and ops[0].startswith("v"):
        n, layout = ins_layout(ins, 0)
        high = m.endswith("2")
        code = (0xbe if m.startswith("u") else 0xbc) if layout == "s" else (0xde if m.startswith("u") else 0xdc)
        if high:
            mask = vshuffle(list(range(8, 16)) + list(range(8, 16)))
            hi = lambda r: vget(r) + vget(r) + mask
            out += hi(reg_id(ops[1])) + hi(reg_id(ops[2]))
        else:
            out += vget(reg_id(ops[1])) + vget(reg_id(ops[2]))
        out += vop(code) + vset(reg_id(ops[0]))
    elif m in ("xtn", "xtn2") and len(ops) >= 2 and ops[0].startswith("v"):
        n, layout = ins_layout(ins, 0)
        code = (0x66 if m.startswith("u") else 0x65) if layout == "b" else (0x86 if m.startswith("u") else 0x85)
        src = vget(reg_id(ops[1]))
        if m.endswith("2"):
            src += vget(reg_id(ops[1])) + vshuffle(list(range(8, 16)) + list(range(8, 16)))
        # WASM narrowing takes two vectors (low half from a, high half from b).
        out += src + bytes([0x41, 0]) + vop(0x11) + vop(code) + vset(reg_id(ops[0]))
    elif m in ("ushll", "sshll", "ushll2", "sshll2") and len(ops) >= 3 and ops[0].startswith("v"):
        n, layout = ins_layout(ins, 0)
        sh = int(ops[2].replace("#", ""), 0) if ops[2].startswith("#") else 0
        ext = (0xa9 if m.startswith("u") else 0xa7) if layout == "s" else (0xc9 if m.startswith("u") else 0xc7)
        src = vget(reg_id(ops[1]))
        if m.endswith("2"):
            src += vget(reg_id(ops[1])) + vshuffle(list(range(8, 16)) + list(range(8, 16)))
        out += src + vop(ext) + i32const(sh) + vop(SIMD_SHL[layout]) + vset(reg_id(ops[0]))
    elif m in ("uzp1", "uzp2", "zip1", "zip2", "trn1", "trn2") and len(ops) >= 3 and ops[0].startswith("v"):
        n = LANES[ins_layout(ins, 0)[1]][0]   # logical lanes in the v128
        logical = []
        if m.startswith("uzp"):
            parity = 0 if m == "uzp1" else 1
            logical = list(range(parity, n, 2)) + [16 + i for i in range(parity, n, 2)]
        elif m.startswith("zip"):
            off = 0 if m == "zip1" else n // 2
            logical = [i for p in range(off, off + n // 2) for i in (p, 16 + p)]
        else:
            off = 0 if m == "trn1" else 1
            logical = [i for p in range(off % 2, n, 2) for i in (p, 16 + p)]
        idx = [x for x in logical for _ in range(16 // n)]  # always 16 mask bytes
        out += vget(reg_id(ops[1])) + vget(reg_id(ops[2])) + vshuffle(idx) + vset(reg_id(ops[0]))
    elif m == "ext" and len(ops) >= 3 and ops[0].startswith("v"):
        sh = int(ops[3].replace("#", ""), 0) if len(ops) > 3 and ops[3].startswith("#") else 0
        out += vget(reg_id(ops[1])) + vget(reg_id(ops[2])) + vshuffle([(sh + i) % 32 for i in range(16)]) + vset(reg_id(ops[0]))
    elif m == "rev64" and len(ops) >= 2 and ops[0].startswith("v"):
        n = LANES[ins_layout(ins, 0)[1]][1] // 8
        idx = [g + n - 1 - (i % n) for g in (0, 8) for i in range(8)]
        out += vget(reg_id(ops[1])) + vget(reg_id(ops[1])) + vshuffle(idx) + vset(reg_id(ops[0]))
    elif m == "tbl" and len(ops) >= 3 and ops[0].startswith("v"):
        src = re.findall(r"v\d+", ins.op_str)
        out += vget(reg_id(src[1] if len(src) > 1 else ops[1])) + vget(reg_id(ops[-1])) + vop(0x0e)
        out += vset(reg_id(ops[0]))
    elif m in ("bsl", "bit", "bif") and len(ops) >= 3 and ops[0].startswith("v"):
        out += vget(reg_id(ops[1])) + vget(reg_id(ops[2])) + vget(reg_id(ops[1])) + vop(0x52)
        out += vset(reg_id(ops[0]))
    elif m in ("sqadd", "sqsub", "uqadd", "uqsub") and len(ops) >= 3 and ops[0].startswith("v"):
        n, layout = ins_layout(ins, 0)
        base = {"sqadd":0x6f,"uqadd":0x70,"sqsub":0x72,"uqsub":0x73}[m]
        out += vget(reg_id(ops[1])) + vget(reg_id(ops[2])) + vop(base + {"b":0,"h":0x20,"s":0x40}.get(layout,0)) + vset(reg_id(ops[0]))
    elif m in ("smax", "smin", "umax", "umin") and len(ops) >= 3 and ops[0].startswith("v"):
        n, layout = ins_layout(ins, 0)
        base = {"smax":0x78,"smin":0x76,"umax":0x79,"umin":0x77}[m]
        out += vget(reg_id(ops[1])) + vget(reg_id(ops[2])) + vop(base + {"b":0,"h":0x20,"s":0x40}.get(layout,0)) + vset(reg_id(ops[0]))
    elif m in ("fmla", "fmls") and len(ops) >= 3 and ops[0].startswith("v"):
        lm = re.search(r"\[(\d+)\]", ins.op_str)
        out += vget(reg_id(ops[1]))
        if lm:
            out += vget(reg_id(ops[2])) + vop(0x1f, bytes([int(lm.group(1))])) + vop(0x13)
        else:
            out += vget(reg_id(ops[2]))
        out += vop(0xe6) + vget(reg_id(ops[0])) + vop(0xe4 if m == "fmla" else 0xe5)
        out += vset(reg_id(ops[0]))
    elif m == "umov" and len(ops) >= 2 and ops[1].startswith("v"):
        n, layout = ins_layout(ins, 1)
        lm = re.search(r"\[(\d+)\]", ins.op_str)
        out += vget(reg_id(ops[1])) + vop(SIMD_EXT_U[layout], bytes([int(lm.group(1)) if lm else 0])) + bytes([I64_EXT_U32]) + wr(0)
    elif m in ("addv", "uaddv") and len(ops) >= 2 and ops[1].startswith("v"):
        n, layout = ins_layout(ins, 1)
        out += i64const(0)
        for i in range(n):
            out += vget(reg_id(ops[1])) + vop(SIMD_EXT_U[layout], bytes([i])) + bytes([I64_EXT_U32, I64_ADD])
        splat = SIMD_SPLAT_U.get(layout, 0x0f)
        out += (i64const(0) if splat == 0x12 else bytes([I32_WRAP])) + vop(splat)
        out += vset(reg_id(ops[0]))
    elif m in ("add", "mul", "sub") and len(ops) == 3 and ops[0].startswith("v") and "." in ops[0]:
        ty = ops[0].split(".")[1]
        ty = {"16b":"b","8h":"h","4s":"s","2d":"d","2s":"s","4h":"h","8b":"b"}.get(ty, ty)
        opc = {"b": {"add": 0x6e, "sub": 0x71},
               "h": {"add": 0x8e, "sub": 0x91, "mul": 0x95},
               "s": {"add": 0xae, "sub": 0xb1, "mul": 0xb5},
               "d": {"add": 0xce, "sub": 0xd1, "mul": 0xd5}}.get(ty, {}).get(m)
        if opc is None:
            warnings.append((ins.address, "simd " + m + " " + ty, "unsupported"))
        else:
            out += bytes([0x23]) + uLeb(68 + reg_id(ops[1]))
            out += bytes([0x23]) + uLeb(68 + reg_id(ops[2]))
            out += bytes([0xfd]) + uLeb(opc) + bytes([0x24, 68 + reg_id(ops[0])])
    elif m == "mrs" and "tpidr" in ins.op_str:
        out += (reg_get(TLS_GLOBAL) if TLS_GLOBAL is not None else
                i64const(0x06000000)) + wr(0)
    elif m in ("stur", "sturb", "sturh") and len(ops) == 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        out += reg_get(reg_id(parts[0]))
        if len(parts) > 1:
            out += i64const(int(parts[1].replace("#", ""), 0)) + bytes([I64_ADD])
        out += bytes([I32_WRAP])
        opc, align = (0x37, 3) if m == "stur" else ((0x3a, 0) if m == "sturb" else (0x3b, 1))
        if m == "stur" and not ops[0].startswith("x"):
            opc, align = I32_STORE, 2   # stur wRn stores only 4 bytes
        val = rd(0) if m == "stur" else rd(0) + bytes([I32_WRAP])
        if opc == I32_STORE:
            val += bytes([I32_WRAP])
        out += val + bytes([opc]) + uLeb(align) + uLeb(0)
    elif m == "blr" and len(ops) == 1:
        out += reg_get(reg_id(ops[0]))
        for i in range(8):
            out += reg_get(i)
        out += bytes([0x10, 0x00, 0x24, 0])  # host_call(target, X0..X7) -> X0
    elif m == "adr" and len(ops) == 2 and ops[1].startswith("#"):
        out += i64const(int(ops[1].replace("#", ""), 0)) + wr(0)
    elif m == "movn" and len(ops) == 2 and ops[1].startswith("#"):
        val = (~int(ops[1].replace("#", ""), 0)) & U32
        out += i64const(val) + wr(0)
    elif m == "bl" and ops and ops[0].startswith("#"):
        target = int(ops[0].replace("#", ""), 0)
        out += i64const(target)
        for i in range(8):
            out += reg_get(i)
        out += bytes([0x10, 0x00, 0x24, 0])  # call host_call; X0 = result
    elif m == "mvn" and len(ops) == 2:
        out += rd(1) + i64const(-1) + bytes([I64_XOR]) + wr(0)
    elif m in ("madd", "msub") and len(ops) == 4:
        out += rd(1) + rd(2) + bytes([I64_MUL]) + rd(3) + bytes([I64_ADD if m == "madd" else I64_SUB]) + wr(0)
    elif m == "bfi" and len(ops) >= 4:
        bits = [int(x.strip().replace("#", ""), 0) for x in ins.op_str.split(",")[1:] if x.strip().startswith("#")]
        lsb, width = bits[0], bits[1]
        mask = ((1 << (width + 1)) - 1) << lsb
        out += rd(0) + i64const(mask & U32 if ops[0].startswith("w") else mask) + bytes([I64_AND])
        out += rd(1) + i64const(lsb) + bytes([I64_SHL])
        out += i64const(mask & U32 if ops[0].startswith("w") else mask) + bytes([I64_AND, I64_OR]) + wr(0)
    elif m == "cmn" and len(ops) == 2:
        out += rd(0) + (i64const(int(ops[1].replace("#", ""), 0)) if ops[1].startswith("#") else rd(1))
        out += bytes([I64_ADD, 0x21, 8])  # sum -> local 8
        out += bytes([0x20, 8]) + i64const(63) + bytes([I64_SHR_U, 0x24, 64])
        out += bytes([0x20, 8, 0x50, 0xad, 0x24, 65])
    elif m in ("smaddl", "umaddl") and len(ops) == 4:
        signed = m == "smaddl"
        cast = lambda i: (bytes([I32_WRAP, 0xac]) if signed else bytes([I32_WRAP, I64_EXT_U32]))
        out += rd(1) + cast(1) + rd(2) + cast(2) + bytes([I64_MUL])
        out += rd(3) + bytes([I64_ADD]) + wr(0)
    elif m == "csinc" and len(ops) >= 3:
        cond = ins.op_str.split(",")[-1].strip()
        c = {"eq": reg_get(65), "ne": reg_get(65) + bytes([0x50, 0xad]),
             "gt": reg_get(64), "ge": reg_get(64), "lt": reg_get(64) + bytes([0x50, 0xad]),
             "le": reg_get(64) + bytes([0x50, 0xad])}.get(cond, i64const(0))
        out += c + bytes([I32_WRAP, 0x04, 0x7e]) + rd(1) + bytes([0x05]) + rd(2) + i64const(1) + bytes([I64_ADD, 0x0b]) + wr(0)
    # ---- big coverage pass (Nov 27) -----------------------------------------
    elif m in ("fmadd", "fmsub", "fmsubadd", "fnmadd", "fnmsub") and len(ops) == 4:
        # sD = sN*sM (+/-) sA ; f32 ops, fneg for fn*
        negate = m.startswith("fn")
        sub = m in ("fmsub", "fnmsub")
        out += bytes([0x23, 32 + reg_id(ops[1]), 0x23, 32 + reg_id(ops[2]), 0x94])  # f32.mul
        out += bytes([0x23, 32 + reg_id(ops[3]), 0x93 if sub else 0x92])  # f32.sub/add
        if negate:
            out += bytes([0x8c])  # f32.neg (correct: negate the f32 value, not its int bits)
        out += bytes([0x24, 32 + reg_id(ops[0])])
    elif m in ("ldrsh", "ldursh") and len(ops) >= 2 and "[" in ops[1]:
        parts = ops[1].strip("[]").split(", ")
        disp = parts[1] if len(parts) > 1 else (ops[2] if len(ops) > 2 else None)
        out += reg_get(reg_id(parts[0]))
        if disp:
            out += i64const(int(disp.replace("#", ""), 0)) + bytes([I64_ADD])
        out += bytes([I32_WRAP, 0x2f]) + uLeb(1) + uLeb(0) + bytes([0xac]) + wr(0)
    elif m == "asr" and len(ops) == 3:
        out += rd(1) + (i64const(int(ops[2].replace("#", ""), 0)) if ops[2].startswith("#") else rd(2))
        out += bytes([0x87]) + wr(0)  # i64.shr_s
    elif m == "fcvtzs" and len(ops) >= 2:
        if ops[1].startswith("s"):
            out += bytes([0x23, 32 + reg_id(ops[1])])
            out += (bytes([0xa8, I64_EXT_U32]) if ops[0].startswith("w") else bytes([0xae]))
        else:
            out += reg_get(reg_id(ops[1])) + bytes([0xbf, 0xb0])  # f64.reinterpret_i64, i64.trunc_f64_s
        out += wr(0)
    elif m in ("ucvtf", "scvtf") and len(ops) >= 2 and ops[0].startswith("v"):
        n, layout = ins_layout(ins, 0)
        if layout == "s":
            out += vget(reg_id(ops[1])) + vop(0xfb if m == "ucvtf" else 0xfa) + vset(reg_id(ops[0]))
        elif layout == "d":
            # convert low 32-bit lanes to f32 as an approximation
            out += vget(reg_id(ops[1])) + vop(0xfb if m == "ucvtf" else 0xfa) + vset(reg_id(ops[0]))
        else:
            out += vget(reg_id(ops[1])) + vset(reg_id(ops[0]))
    elif m in ("ucvtf", "scvtf") and len(ops) >= 2:
        if ops[1].startswith("w") or ops[1].startswith("x"):
            out += rd(1) + bytes([I32_WRAP, 0xb2 if m == "scvtf" else 0xb3])
        elif ops[1].startswith("s"):
            out += bytes([0x23, 32 + reg_id(ops[1])])  # already f32; bit-copy
        elif ops[1].startswith("d"):
            # f64 -> f32: reinterpret i64 bits as f64, then demote.
            out += reg_get(reg_id(ops[1])) + bytes([0xbf, 0xb6])
        else:
            out += rd(1) + bytes([I32_WRAP, 0xb2])
        out += bytes([0x24, 32 + reg_id(ops[0])])
    elif m == "fcvt" and len(ops) == 2:
        # f64.promote_f32 = 0xbb, f32.demote_f64 = 0xb6,
        # f64.reinterpret_i64 = 0xbf (d globals hold raw f64 bits as i64).
        dst64, src64 = ops[0].startswith("d"), ops[1].startswith("d")
        if src64:
            src = reg_get(reg_id(ops[1]))  # d globals: i64 bit patterns 0..31
        else:
            src = bytes([0x23, 32 + reg_id(ops[1])])  # s globals: f32 32..63
        if dst64:
            # Round-trip through scratch memory: produce an f64 value, store
            # it as f64, reload as i64 bits for the d-register global.
            addr = bytes([0x41]) + sLeb(0x70000000)
            value = src + (bytes([0xbf]) if src64 else bytes([0xbb]))
            out += (addr + value + bytes([0x39, 0x03, 0x00]) + addr +
                    bytes([0x29, 0x03, 0x00]) + reg_set(reg_id(ops[0])))
        else:
            out += src
            if src64:
                out += bytes([0xbf, 0xb6])  # i64 bits -> f64 -> f32
            out += bytes([0x24, 32 + reg_id(ops[0])])
    elif m == "fsqrt" and len(ops) == 2:
        out += bytes([0x23, 32 + reg_id(ops[1]), 0x91, 0x24, 32 + reg_id(ops[0])])
    elif m == "fneg" and len(ops) == 2:
        out += bytes([0x23, 32 + reg_id(ops[1]), 0x8c, 0x24, 32 + reg_id(ops[0])])  # f32.neg
    elif m in ("ccmp", "ccmn") and len(ops) >= 4:
        cond = ins.op_str.split(",")[-1].strip()
        nzcv = int(ops[2].replace("#", ""), 0) if ops[2].startswith("#") else 0
        def ccval(i):
            return (i64const(int(ops[i].replace("#", ""), 0))
                    if ops[i].startswith("#") else rd(i))
        out += ccval(0) + ccval(1) + bytes([I64_SUB if m == "ccmp" else I64_ADD,
                                             0x21, 8])
        out += cond_i32(cond) + bytes([0x04, 0x40])
        # condition true: N/Z from the result, C/V conservatively clear
        out += bytes([0x20, 8, 0x50, 0xad, 0x24, 65])       # Z
        out += bytes([0x20, 8]) + i64const(63) + bytes([I64_SHR_U, 0x24, 64])
        out += i64const(0) + bytes([0x24, 66, 0x24, 67])
        out += bytes([0x05])
        # condition false: flags come from the NZCV immediate
        out += i64const((nzcv >> 3) & 1) + bytes([0x24, 64])
        out += i64const((nzcv >> 2) & 1) + bytes([0x24, 65])
        out += i64const((nzcv >> 1) & 1) + bytes([0x24, 66])
        out += i64const(nzcv & 1) + bytes([0x24, 67])
        out += bytes([0x0b])
    elif m == "cset" and len(ops) >= 1:
        cond = ins.op_str.split(",")[-1].strip()
        out += cond_i32(cond) + bytes([0x04, 0x7e]) + i64const(1) + bytes([0x05]) + i64const(0) + bytes([0x0b]) + wr(0)
    elif m == "csetm" and len(ops) >= 1:
        cond = ins.op_str.split(",")[-1].strip()
        ones = U32 if ops[0].startswith("w") else 0xffffffffffffffff
        out += cond_i32(cond) + bytes([0x04, 0x7e]) + i64const(ones) + bytes([0x05])
        out += i64const(0) + bytes([0x0b]) + wr(0)
    elif m in ("smull", "umull") and len(ops) == 3:
        # Widening multiply: sign- or zero-extend both 32-bit sources.
        cast = bytes([I32_WRAP, 0xac]) if m == "smull" else bytes([I32_WRAP, I64_EXT_U32])
        out += rd(1) + cast + rd(2) + cast + bytes([I64_MUL]) + wr(0)
    elif m == "sbfiz" and len(ops) == 4 and ops[2].startswith("#") and ops[3].startswith("#"):
        # SBFIZ is SBFM: insert `width` low bits of (src << lsb), sign-extended.
        lsb = int(ops[2].replace("#", ""), 0)
        width = int(ops[3].replace("#", ""), 0)
        mask = (1 << width) - 1
        shift = 64 - width
        out += rd(1) + i64const(lsb) + bytes([I64_SHL])
        out += i64const(mask) + bytes([I64_AND])
        if shift:
            out += i64const(shift) + bytes([I64_SHL]) + i64const(shift) + bytes([0x87])  # i64.shr_s
        out += wr(0)
    elif m == "cinc" and len(ops) >= 2:
        cond = ins.op_str.split(",")[-1].strip()
        out += cond_i32(cond) + bytes([0x04, 0x7e])
        out += rd(1) + i64const(1) + bytes([I64_ADD, 0x05]) + rd(1) + bytes([0x0b]) + wr(0)
    elif m == "tst" and len(ops) >= 2:
        out += rd(0) + (rd(1) if len(ops) > 1 and not ops[1].startswith("#") else i64const(int(ops[1].replace("#", ""), 0) if len(ops) > 1 and ops[1].startswith("#") else 0))
        out += bytes([I64_AND, 0x21, 8]) + bytes([0x20, 8, 0x50, 0xad, 0x24, 65])
    elif m == "bic" and len(ops) == 3:
        out += rd(1) + (i64const(int(ops[2].replace("#", ""), 0)) if ops[2].startswith("#") else rd(2))
        out += i64const(-1) + bytes([I64_XOR, I64_AND]) + wr(0)
    elif m in ("umull", "smull") and len(ops) == 4:
        signed = m == "smull"
        cast = (bytes([I32_WRAP, 0xac]) if signed else bytes([I32_WRAP, I64_EXT_U32]))
        out += rd(1) + cast + rd(2) + cast + bytes([I64_MUL]) + wr(0)
    elif m == "ubfiz" and len(ops) == 4:
        bits = [int(x.strip().replace("#", ""), 0) for x in ins.op_str.split(",")[1:] if x.strip().startswith("#")]
        lsb, width = bits[0], bits[1]
        mask = ((1 << (width + 1)) - 1) << lsb
        out += rd(1) + i64const(lsb) + bytes([I64_SHL]) + i64const(mask) + bytes([I64_AND]) + wr(0)
    elif m in ("uxtb", "uxth", "sxth", "sxtb") and len(ops) == 2:
        bits = 8 if m.endswith("b") else 16
        out += rd(1) + i64const((1 << bits) - 1) + bytes([I64_AND])
        if m.startswith("s"):
            out += i64const(1 << (bits - 1)) + bytes([I64_XOR]) + i64const(1 << (bits - 1)) + bytes([I64_SUB])
        out += wr(0)
    elif m == "neg" and len(ops) == 2:
        out += i64const(0) + rd(1) + bytes([I64_SUB]) + wr(0)
    elif m == "adds" and len(ops) == 3:
        out += rd(1) + (i64const(int(ops[2].replace("#", ""), 0)) if ops[2].startswith("#") else rd(2))
        out += bytes([I64_ADD, 0x21, 8, 0x20, 8]) + wr(0)
        out += bytes([0x20, 8, 0x50, 0xad, 0x24, 65])
    elif m in ("paciasp", "autiasp", "bti", "nop"):
        pass
    elif m in ("br", "blr") and ops:
        out += (reg_get(reg_id(ops[0])) if not ops[0].startswith("#") else i64const(int(ops[0].replace("#", ""), 0)))
        for i in range(8):
            out += reg_get(i)
        out += bytes([0x10, 0x00, 0x24, 0])  # host_call(target, regs) -> X0
    elif m in ("ldp", "stp") and len(ops) >= 3 and "[" in ops[2]:
        # ldp/stp Rt, Rt2, [Rn, #imm] or [Rn], #imm (post-index).
        # Width matters: W pairs are 4 bytes apart, X/D pairs 8, Q pairs 16.
        parts = ops[2].strip("[]").split(", ")
        base = reg_id(parts[0])
        disp = int(parts[1].replace("#", ""), 0) if len(parts) > 1 else 0
        post = len(ops) >= 4 and ops[3].startswith("#")
        def pair_width(op):
            n = op.strip()
            if n.startswith(("q", "v")): return 16, "v"
            if n.startswith("w"): return 4, "w"
            return 8, "x"
        widths = [pair_width(ops[0]), pair_width(ops[1])]
        step = widths[0][0]
        def addr(extra):
            return (reg_get(base) + i64const(disp + extra) +
                    bytes([I64_ADD, I32_WRAP]))
        for k in (0, 1):
            size, kind = widths[k]
            out += addr(k * step)
            if m == "ldp":
                if kind == "v":
                    out += bytes([0xfd, 0x00]) + uLeb(4) + uLeb(0) + vset(reg_id(ops[k]))
                elif kind == "w":
                    out += bytes([I32_LOAD]) + uLeb(2) + uLeb(0) + bytes([I64_EXT_U32]) + wr(k)
                else:
                    out += bytes([0x29]) + uLeb(3) + uLeb(0) + wr(k)
            else:
                if kind == "v":
                    out += vget(reg_id(ops[k])) + bytes([0xfd, 0x0b]) + uLeb(4) + uLeb(0)
                elif kind == "w":
                    out += rd(k) + bytes([I32_WRAP, I32_STORE]) + uLeb(2) + uLeb(0)
                else:
                    out += rd(k) + bytes([0x37]) + uLeb(3) + uLeb(0)
        if post:
            out += reg_get(base) + i64const(int(ops[3].replace("#", ""), 0)) + bytes([I64_ADD]) + reg_set(base)
    elif m == "rev" and len(ops) == 2:
        # byte-swap a 32-bit value using WASM i32 arithmetic
        x = rd(1) + bytes([I32_WRAP])
        I32_AND, I32_OR, I32_SHR_U, I32_SHL = 0x71, 0x72, 0x76, 0x74
        out += x + i32const(24) + bytes([I32_SHL])
        for src, dst in ((8, 16), (16, 8)):
            out += x + i32const(src) + bytes([I32_SHR_U]) + i32const(0xff) + bytes([I32_AND]) + i32const(dst) + bytes([I32_SHL, I32_OR])
        out += x + i32const(24) + bytes([I32_SHR_U, I32_OR])
        out += bytes([I64_EXT_U32]) + wr(0)
    elif m.startswith("b.") and ops and ops[0].startswith("#"):
        cond = m[2:]
        if ins.address in SKIP_BRANCH_ADDRS:
            out += cond_i32(cond) + bytes([0x04, 0x40, 0x0c, 0x01, 0x0b])
        else:
            out += cond_i32(cond) + bytes([0x04, 0x40]) + i64const(0) + bytes([0x0f, 0x0b])
    elif m in ("cbz", "cbnz") and len(ops) == 2:
        # condition for skipping the following block: cbz -> reg==0, cbnz -> reg!=0
        cond = reg_get(reg_id(ops[0])) + bytes([0xa7, 0x45])  # i32.wrap, i32.eqz
        if m == "cbnz":
            cond += bytes([0x45])  # eqz again -> (x != 0)
        target = ins.operands[-1].imm if ins.operands and hasattr(ins.operands[-1], "imm") else 0
        target = ins.operands[-1].imm if ins.operands and hasattr(ins.operands[-1], "imm") else 0
        if ins.address in SKIP_BRANCH_ADDRS:
            out += cond + bytes([0x04, 0x40, 0x0c, 0x01, 0x0b])
        else:
            out += cond + bytes([0x04, 0x40]) + i64const(0) + bytes([0x0f, 0x0b])
    elif m == "b" and len(ops) == 1:
        out += i64const(0) + bytes([0x0f])  # return 0
    elif m == "ret":
        pass
    elif m == "nop":
        pass
    else:
        warnings.append((ins.address, m, ins.op_str))
    return bytes(out)

# ---- Module builder ---------------------------------------------------------

def build_module(body, nglobals=100):
    # Type: (i64 x8) -> i64
    params = vec([b"\x7e"] * 8)
    # Two types: host_call (i64 x9)->i64 and run (i64 x8)->i64
    host_params = vec([b"\x7e"] * 9)
    type_sec = section(1, vec([b"\x60" + host_params + b"\x01\x7e",
                               b"\x60" + params + b"\x01\x7e"]))
    imp_sec = section(2, vec([
        bytes([3]) + b"env" + bytes([9]) + b"host_call" + b"\x00" + uLeb(0)]))
    func_sec = section(3, vec([uLeb(1)]))
    mem_sec = section(5, vec([b"\x00" + uLeb(6144)]))  # 264 MiB, guest addresses fit
    globals_sec = section(6, vec(
        [b"\x7e\x01" + i64const(0) + bytes([END]) for _ in range(32)] +
        [b"\x7d\x01" + b"\x43" + struct.pack("<f", 0.0) + bytes([END]) for _ in range(32)] +
        [b"\x7e\x01" + i64const(0) + bytes([END]) for _ in range(4)] +
        [b"\x7b\x01" + bytes([0xfd, 0x0c]) + bytes(16) + bytes([END]) for _ in range(32)]))
    export_items = [
        bytes([3]) + b"run" + b"\x00" + uLeb(1),
        bytes([6]) + b"memory" + b"\x02" + uLeb(0),
    ]
    for i in range(32):
        nm = f"g{i}".encode()
        export_items.append(bytes([len(nm)]) + nm + b"\x03" + uLeb(i))
    for i in range(32):
        nm = f"s{i}".encode()
        export_items.append(bytes([len(nm)]) + nm + b"\x03" + uLeb(32 + i))
    for i in range(32):
        nm = f"v{i}".encode()
        export_items.append(bytes([len(nm)]) + nm + b"\x03" + uLeb(68 + i))
    for i in range(64, 68):
        nm = f"flag{i}".encode()
        export_items.append(bytes([len(nm)]) + nm + b"\x03" + uLeb(i))
    exports = vec(export_items)
    export_sec = section(7, exports)

    # run(a0..a7): set X0..X7, translate body, return X0
    code = bytearray()
    for i in range(8):
        code += bytes([0x20]) + uLeb(i) + reg_set(i)
    code += body
    code += reg_get(0) + bytes([END])
    # Function body = vec(locals) + instructions + end
    body_bytes = uLeb(1) + uLeb(1) + b"\x7e" + bytes(code)
    code_sec = section(10, vec([uLeb(len(body_bytes)) + body_bytes]))

    return b"\x00asm\x01\x00\x00\x00" + type_sec + imp_sec + func_sec + mem_sec + globals_sec + export_sec + code_sec

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--so", default="../web/engine/libpayback2.so")
    ap.add_argument("--file", help="translate raw instruction bytes from this file")
    ap.add_argument("--address", required=True)
    ap.add_argument("--count", type=int, default=8)
    ap.add_argument("--out", default="demo.wasm")
    a = ap.parse_args()

    global RANGE_START, RANGE_END
    start = int(a.address, 0)
    RANGE_START, RANGE_END = start, start + a.count * 4
    if a.file:
        blob = open(a.file, "rb").read()[:a.count * 4]
    else:
        segs = load_segments(a.so)
        blob = bytes_at(segs, start, a.count * 4)
        if blob is None:
            raise SystemExit("address range not file-backed")

    md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
    md.detail = True
    warnings = []
    insns = list(md.disasm(blob, start))
    # Support one forward conditional branch per translated range: wrap the
    # skipped instructions in a WASM block so `br 0` can jump over them.
    global SKIP_BRANCH_ADDRS
    SKIP_BRANCH_ADDRS = set()
    branch = None
    loop = None
    for idx, ins in enumerate(insns):
        if ins.mnemonic in ("cbz", "cbnz", "b") or ins.mnemonic.startswith("b."):
            if not ins.operands: continue
            target = ins.operands[-1].imm
            if start <= target < start + a.count * 4:
                if target > ins.address:
                    branch = (idx, target)
                elif target <= ins.address and loop is None:
                    loop = (idx, target)
                break
    body = bytearray()
    if loop:
        lidx, target = loop
        start_idx = next((j for j, x in enumerate(insns) if x.address == target), 0)
        for ins in insns[:start_idx]:
            body += translate_insn(ins, warnings)
        body += bytes([0x03, 0x40])  # loop (void)
        for ins in insns[start_idx:lidx]:
            body += translate_insn(ins, warnings)
        lins = insns[lidx]
        if lins.mnemonic == "cbnz":
            body += reg_get(reg_id(lins.op_str.split(",")[0].strip())) + bytes([0xa7, 0x45, 0x45, 0x0d, 0x00])  # i32.eqz twice; br_if 0
        elif lins.mnemonic == "cbz":
            body += reg_get(reg_id(lins.op_str.split(",")[0])) + bytes([0x50, 0x0d, 0x00])
        elif lins.mnemonic.startswith("b."):
            cond = lins.mnemonic[2:]
            body += cond_i32(cond) + bytes([0x0d, 0x00])  # br_if 0
        elif lins.mnemonic == "b":
            body += bytes([0x0c, 0x00])  # br 0
        body += bytes([0x0b])  # end loop
        for ins in insns[lidx + 1:]:
            body += translate_insn(ins, warnings)
    elif branch:
        bidx, target = branch
        SKIP_BRANCH_ADDRS.add(insns[bidx].address)
        body += bytes([0x02, 0x40])  # block (void)
        for ins in insns[:bidx]:
            body += translate_insn(ins, warnings)
        body += translate_insn(insns[bidx], warnings)
        for ins in insns[bidx + 1:]:
            if ins.address == target:
                body += bytes([0x0b])  # end block
            body += translate_insn(ins, warnings)
    else:
        for ins in insns:
            body += translate_insn(ins, warnings)
    module = build_module(bytes(body))
    open(a.out, "wb").write(module)
    print(f"wrote {a.out}: {len(module)} bytes, {a.count} instructions")
    if warnings:
        print("unsupported instructions:")
        for addr, m, o in warnings:
            print(f"  0x{addr:x}: {m} {o}")

if __name__ == "__main__":
    main()
