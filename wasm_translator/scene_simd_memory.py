"""Canonic AArch64 Advanced SIMD *structure* load/store lowering.

Scope (registered ahead of scene_fp in T.SCENE_LOWERERS):
  ld1r (81 in the shipped ELF)
  ld1/st1 multiple-register full forms (35 + 34 = 69)
  ld2/ld3/ld4 and st2/st3/st4 full interleaved forms
  multi-register lane forms (ld4/st2/st3/st4, incl. register post-index)

No dependency on scene_fp: only public helpers from translate.py are used for
globals, LEBs and memory addressing.  scene_fp's single-lane ld1/st1 remain
its responsibility; this module returns None for forms it does not own and
raises NotImplementedError for structure forms it cannot lower faithfully.

Capstone evidence: for these instructions reg operands carry only the vector
register *number*; the ".2s/.b/.8b" layout and the "[lane]" index live in
op_str.  Post-index is either "#imm" in op_str or an extra x-register operand.
"""
import re

import translate as T

STRUCTURES = {
    "ld1", "st1", "ld1r", "ld2", "ld2r", "ld3", "ld3r", "ld4", "ld4r",
    "st2", "st3", "st4",
}
LANES_BYTES = {"b": 1, "h": 2, "s": 4, "d": 8}
# Wasm lane extract/replace/splat opcodes (prefix 0xfd), per lane width.
EXTRACT = {"b": 0x16, "h": 0x19, "s": 0x1b, "d": 0x1d}
REPLACE = {"b": 0x17, "h": 0x1a, "s": 0x1c, "d": 0x1e}
LOAD = {"b": (0x2d, 0), "h": (0x2e, 1), "s": (0x28, 2), "d": (0x29, 3)}
STORE = {"b": (0x3a, 0), "h": (0x3b, 1), "s": (0x36, 2), "d": (0x37, 3)}

_OPSTR = re.compile(
    r"^\{([^}]*)\}(?:\[(0x[0-9a-fA-F]+|\d+)\])?,\s*"
    r"\[([^\]]+)\](?:,\s*(#[^\s,]+|[xw]\d+|sp|xzr))?$")
_VEC = re.compile(r"^v(\d+)(?:\.(\d+)?([bhsd]))?$")


def _zero_vec():
    return T.vop(0x0c, bytes(16))  # v128.const 0


def _parse(ins):
    """Return (regs, letter, count, lane, base, disp, post) for a structure op."""
    m = _OPSTR.match(ins.op_str.strip())
    if not m:
        raise NotImplementedError(f"scene_simd_memory: unparsed structure form {ins.op_str}")
    regs, lane, mem, post = m.group(1), m.group(2), m.group(3), m.group(4)
    toks = [t.strip() for t in regs.split(",")]
    layouts = []
    for tok in toks:
        vm = _VEC.match(tok)
        if not vm:
            raise NotImplementedError(f"scene_simd_memory: vector operand {tok!r} in {ins.op_str}")
        layouts.append(vm)
    letters = {v.group(3) for v in layouts}
    if len(letters) != 1:
        raise NotImplementedError("scene_simd_memory: mixed lane widths " + ins.op_str)
    letter = layouts[0].group(3)
    counts = {int(v.group(2)) if v.group(2) else None for v in layouts}
    if len(counts) != 1:
        raise NotImplementedError("scene_simd_memory: mixed lane counts " + ins.op_str)
    count = counts.pop()
    if letter is None:
        raise NotImplementedError("scene_simd_memory: missing layout " + ins.op_str)
    if lane is not None:
        lane = int(lane, 0)
        n = 16 // LANES_BYTES[letter]
        if lane >= n:
            raise NotImplementedError(f"scene_simd_memory: lane {lane} outside .{n}{letter}")
        if count is not None and count != n:
            raise NotImplementedError("scene_simd_memory: lane form with explicit count " + ins.op_str)
        count = n
    parts = [p.strip() for p in mem.split(",")]
    base = parts[0]
    if len(parts) > 2:
        raise NotImplementedError("scene_simd_memory: extended addressing " + ins.op_str)
    disp = int(parts[1], 0) if len(parts) == 2 else 0
    return ([int(v.group(1)) for v in layouts], letter, count, lane, base, disp, post)


def _address(base, disp, offset):
    """i32 linear-memory address for base + disp + offset."""
    out = T.reg_get(T.reg_id(base))
    if disp:
        out += T.i64const(disp) + bytes([T.I64_ADD])
    if offset:
        out += T.i64const(offset) + bytes([T.I64_ADD])
    return out + bytes([T.I32_WRAP])


def _post_index(base, post):
    """Update the base register *after* all transfers (native writeback)."""
    if post is None:
        return b""
    if post.startswith("#"):
        value = T.i64const(int(post[1:], 0))
    elif re.fullmatch(r"[xw]\d+|sp|xzr", post):
        value = T.reg_get(T.reg_id(post))
    else:
        raise NotImplementedError(f"scene_simd_memory: post-index {post!r}")
    return T.reg_get(T.reg_id(base)) + value + bytes([T.I64_ADD]) + T.reg_set(T.reg_id(base))


def _load_lane(letter, address):
    opcode, align = LOAD[letter]
    return address + bytes([opcode]) + T.uLeb(align) + T.uLeb(0)


def _store_lane(letter, address, value):
    opcode, align = STORE[letter]
    return address + value + bytes([opcode]) + T.uLeb(align) + T.uLeb(0)


def _replace_lane(reg, letter, lane, value):
    return T.vget(reg) + value + T.vop(REPLACE[letter], bytes([lane])) + T.vset(reg)


def lower(ins):
    """Public hook: canonical structure load/store bytes, None for other forms."""
    mnemonic = ins.mnemonic
    if mnemonic not in STRUCTURES:
        return None
    regs, letter, count, lane, base, disp, post = _parse(ins)
    width = LANES_BYTES[letter]
    nregs = len(regs)
    is_store = mnemonic.startswith("st")
    replicated = mnemonic.endswith("r")

    # Single-lane ld1/st1 (and single-register full ld1/st1) belong to scene_fp.
    if nregs == 1 and not replicated:
        return None
    if replicated and nregs != 1:
        raise NotImplementedError("scene_simd_memory: replicated multi-register form " + ins.op_str)
    if (mnemonic.startswith("ld1") or mnemonic.startswith("st1")) and nregs > 1 and lane is not None:
        raise NotImplementedError("scene_simd_memory: ld1/st1 multi-register lane form " + ins.op_str)

    out = bytearray()
    if replicated:
        # LDnR: one element, replicated to every lane of the destination.
        if is_store:
            raise NotImplementedError("scene_simd_memory: store-replicate " + ins.op_str)
        # LD1R replicates to the *specified* lane count; lanes outside the
        # layout are zeroed (e.g. {v0.2s} writes two 32-bit lanes only).
        value = _load_lane(letter, _address(base, disp, 0))
        code = bytearray(_zero_vec())
        for e in range(count):
            code += value + T.vop(REPLACE[letter], bytes([e]))
        out += code + T.vset(regs[0])
    elif lane is not None:
        # Structure lane transfer: one element per register at index [lane].
        # Every other bit of every destination vector is preserved exactly.
        for k, reg in enumerate(regs):
            offset = k * width
            if is_store:
                out += _store_lane(letter, _address(base, disp, offset),
                                   T.vget(reg) + T.vop(EXTRACT[letter], bytes([lane])))
            else:
                out += _replace_lane(reg, letter, lane, _load_lane(letter, _address(base, disp, offset)))
    else:
        # Full structure transfer.  LD1/ST1 are contiguous register blocks;
        # LD2/3/4 and ST2/3/4 deinterleave/interleave elements by structure.
        group = int(mnemonic[2]) if mnemonic[2].isdigit() else 1
        if group not in (1, 2, 3, 4):
            raise NotImplementedError("scene_simd_memory: structure count " + ins.op_str)
        for k, reg in enumerate(regs):
            if is_store:
                for e in range(count):
                    index = (k * count + e) if group == 1 else (e * group + k)
                    out += _store_lane(letter, _address(base, disp, index * width),
                                       T.vget(reg) + T.vop(EXTRACT[letter], bytes([e])))
            else:
                code = bytearray(_zero_vec())
                for e in range(count):
                    index = (k * count + e) if group == 1 else (e * group + k)
                    code += _load_lane(letter, _address(base, disp, index * width))
                    code += T.vop(REPLACE[letter], bytes([e]))
                out += code + T.vset(reg)
    out += _post_index(base, post)
    return bytes(out)
