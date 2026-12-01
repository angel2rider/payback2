#!/usr/bin/env python3
"""Batch AArch64 -> WebAssembly translator.

Translates many address ranges from libpayback2.so into ONE WASM module.
Internal `bl` calls between included functions become direct WASM `call`s;
all other calls (`bl` to an excluded address, `blr`) go to env.host_call.

Invocation from Node is supported two ways:
  * `instance.exports.f_<guest_addr_hex>(a0, ..., a7)` -- one export per function
  * `instance.exports.dispatch(guest_addr, a0, ..., a7)` -- runtime dispatch

A machine-readable dispatch table of guest addresses (little-endian u64, in
range order) is written into the module's memory at DISPATCH_TABLE_BASE; its
length is exported as `func_count`.

Usage:
    python3 translate_batch.py \
        --ranges "0xe4f5c:6,0xe65b8:6,0x128588:6,0xe4e6c:6,0x101800:8" \
        --out batch.wasm
"""
import argparse
import struct
import capstone

import translate as T

# 6144 pages == 0x18000000 bytes of linear memory.  Keep the table well above
# the guest stack/memory addresses used by the validation scripts.
DISPATCH_TABLE_BASE = 0x17000000


def emit_insn(ins, funcs, warnings):
    """Translate one instruction; turn included `bl` targets into WASM calls."""
    if ins.mnemonic == "bl" and ins.operands:
        op = ins.operands[0]
        if op.type == capstone.arm64.ARM64_OP_IMM and op.imm in funcs:
            out = bytearray()
            for i in range(8):             # AArch64 argument registers X0..X7
                out += T.reg_get(i)
            out += bytes([0x10]) + T.uLeb(1 + funcs[op.imm])  # call <translated fn>
            out += T.reg_set(0)             # X0 = returned value
            return bytes(out)
    # All other instructions (including external bl / blr -> host_call) are
    # handled by the single-function translator.
    return T.translate_insn(ins, warnings)


def _branch_info(ins):
    """Return (kind, target) for a local AArch64 branch, else None."""
    if ins.mnemonic in ("cbz", "cbnz", "b") or ins.mnemonic.startswith("b.") \
            or ins.mnemonic in ("tbz", "tbnz"):
        if ins.operands and ins.operands[-1].type == capstone.arm64.ARM64_OP_IMM:
            return ins.mnemonic, ins.operands[-1].imm
    return None


def _taken_cond(ins):
    """i32 expression for 'this conditional branch is taken'.

    Mirrors translate.py's flag/condition mapping.  Returns None for an
    unconditional `b`, whose skipped region is never executed.
    """
    m = ins.mnemonic
    ops = [ins.reg_name(o.reg) if o.type == capstone.arm64.ARM64_OP_REG else
           ("#" + hex(o.imm) if o.type == capstone.arm64.ARM64_OP_IMM else "")
           for o in ins.operands]
    if m in ("cbz", "cbnz"):
        c = T.reg_get(T.reg_id(ops[0].strip())) + bytes([T.I32_WRAP, 0x45])
        return c + (bytes([0x45]) if m == "cbnz" else b"")
    if m in ("tbz", "tbnz"):
        bit = int(ops[1].replace("#", ""), 0)
        c = (T.reg_get(T.reg_id(ops[0].strip())) + T.i64const(bit) +
             bytes([T.I64_SHR_U]) + T.i64const(1) +
             bytes([T.I64_AND, T.I32_WRAP]))
        return c + (bytes([0x45]) if m == "tbz" else b"")
    if m.startswith("b."):
        cond = m[2:]
        c64 = {"eq": T.reg_get(65), "ne": T.reg_get(65) + bytes([0x50, 0xad]),
               "lt": T.reg_get(64), "gt": T.reg_get(64),
               "ge": T.reg_get(64) + bytes([0x50, 0xad]),
               "le": T.reg_get(64) + bytes([0x50, 0xad])}.get(cond, T.i64const(0))
        return c64 + bytes([T.I32_WRAP])
    return None


def _forward_segment(segment, funcs, warnings, fwd):
    """Wrap non-crossing forward branches in a list of instructions."""
    intervals = [(i, i + 1, j) for i, j in fwd if i + 1 < j]

    def crosses(a, b):
        return ((a[1] < b[1] < a[2] < b[2]) or
                (b[1] < a[1] < b[2] < a[2]))

    selected = []
    for iv in sorted(intervals, key=lambda x: (x[1], -x[2])):
        if not any(crosses(iv, s) for s in selected):
            selected.append(iv)
    dropped = [iv for iv in intervals if iv not in selected]

    opens = {s: (i, e) for i, s, e in selected}
    closes = {}
    for i, s, e in selected:
        closes.setdefault(e, []).append((i, s, e))
    handled = {i for i, _, _ in selected}

    out = bytearray()
    for idx, ins in enumerate(segment):
        for _ in reversed(closes.get(idx, [])):
            out += bytes([T.END])          # close innermost skipped span first
        if idx in opens:
            _, end_idx = opens[idx]
            cond = _taken_cond(segment[opens[idx][0]])
            if cond is None:
                out += bytes([0x41, 0x00])  # unconditional b: i32.const 0
            else:
                out += cond + bytes([0x45])  # invert -> execute only if not taken
            out += bytes([0x04, 0x40])      # if (void)
        if idx not in handled:
            out += emit_insn(ins, funcs, warnings)

    for i, _s, _e in dropped:
        warnings.append((segment[i].address, "forward branch", "crossing span; not skipped"))
    return out


def build_multi_forward_body(insns, funcs, warnings, fwd):
    """Wrap each non-crossing forward branch's skipped span in an `if` block."""
    out = _forward_segment(insns, funcs, warnings, fwd)
    code = bytearray()
    for i in range(8):
        code += bytes([0x20]) + T.uLeb(i) + T.reg_set(i)
    code += out
    code += T.reg_get(0) + bytes([T.END])
    return T.uLeb(1) + T.uLeb(1) + b"\x7e" + bytes(code)


def build_mixed_body(insns, funcs, warnings, fwd, back):
    """Handle forward branches together with one backward branch.

    Layout: [pre] loop { [target..branch-1]; br_if 0 } [post].
    Forward branches in `pre` and `post` are wrapped independently.
    """
    bidx, tidx = back
    fwd_pre = [(i, j) for i, j in fwd if j <= tidx]
    fwd_post = [(i - (bidx + 1), j - (bidx + 1)) for i, j in fwd if i > bidx]
    pre = _forward_segment(insns[:tidx], funcs, warnings, fwd_pre)
    mid = bytearray()
    for ins in insns[tidx:bidx]:
        mid += emit_insn(ins, funcs, warnings)
    cond = _taken_cond(insns[bidx])
    if cond is None:
        cond = i32const(1)
    mid += cond + bytes([0x0d, 0x00])  # br_if 0: continue the loop
    post = _forward_segment(insns[bidx + 1:], funcs, warnings, fwd_post)
    code = bytearray()
    for i in range(8):
        code += bytes([0x20]) + T.uLeb(i) + T.reg_set(i)
    code += pre + bytes([0x03, 0x40]) + mid + bytes([0x0b]) + post
    code += T.reg_get(0) + bytes([T.END])
    return T.uLeb(1) + T.uLeb(1) + b"\x7e" + bytes(code)


def build_function_body(insns, funcs, warnings):
    """Translate one range, replicating translate.py's branch/loop scaffolding.

    translate_insn emits `br 0` / `br_if 0` for local branches, so a forward
    conditional branch needs an enclosing `block` and a backward branch needs
    an enclosing `loop`.  SKIP_BRANCH_ADDRS tells translate_insn which depth to
    use for the forward case.  Ranges with several forward branches and no
    backward branches use build_multi_forward_body instead.
    """
    T.SKIP_BRANCH_ADDRS = set()
    start = insns[0].address
    end = start + len(insns) * 4
    addr_idx = {ins.address: i for i, ins in enumerate(insns)}
    fwd, back = [], None
    for idx, ins in enumerate(insns):
        info = _branch_info(ins)
        if info and start <= info[1] < end:
            j = addr_idx.get(info[1])
            if j is None:
                continue
            if j > idx:
                fwd.append((idx, j))
            elif back is None:
                back = (idx, j)
    if len(fwd) >= 2 and back is None:
        return build_multi_forward_body(insns, funcs, warnings, fwd)
    if fwd and back:
        tidx = addr_idx.get(back[1], 0)
        simple = all(j <= tidx or i > back[0] for i, j in fwd)
        if simple:
            return build_mixed_body(insns, funcs, warnings, fwd, back)

    branch = None
    loop = None
    for idx, ins in enumerate(insns):
        if ins.mnemonic in ("cbz", "cbnz", "b") or ins.mnemonic.startswith("b."):
            if not ins.operands:
                continue
            target = ins.operands[-1].imm
            if start <= target < end:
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
            body += emit_insn(ins, funcs, warnings)
        body += bytes([0x03, 0x40])  # loop (void)
        for ins in insns[start_idx:lidx]:
            body += emit_insn(ins, funcs, warnings)
        lins = insns[lidx]
        if lins.mnemonic == "cbnz":
            r = T.reg_id(lins.op_str.split(",")[0].strip())
            body += T.reg_get(r) + bytes([0xa7, 0x45, 0x45, 0x0d, 0x00])
        elif lins.mnemonic == "cbz":
            r = T.reg_id(lins.op_str.split(",")[0].strip())
            body += T.reg_get(r) + bytes([0x50, 0x0d, 0x00])
        elif lins.mnemonic.startswith("b."):
            cond = lins.mnemonic[2:]
            flags = {"eq": T.reg_get(65), "ne": T.reg_get(65) + bytes([0x50, 0xad]),
                     "lo": T.reg_get(66) + bytes([0x50, 0xad]),
                     "ls": T.reg_get(66) + bytes([0x50, 0xad]) + T.reg_get(65) + bytes([0x84]),
                     "hi": T.reg_get(66) + T.reg_get(65) + bytes([0x50, 0xad, 0x83])}.get(cond, T.i64const(0))
            body += flags + bytes([0xa7, 0x0d, 0x00])
        elif lins.mnemonic == "b":
            body += bytes([0x0c, 0x00])
        body += bytes([0x0b])  # end loop
        for ins in insns[lidx + 1:]:
            body += emit_insn(ins, funcs, warnings)
    elif branch:
        bidx, target = branch
        T.SKIP_BRANCH_ADDRS.add(insns[bidx].address)
        body += bytes([0x02, 0x40])  # block (void)
        for ins in insns[:bidx]:
            body += emit_insn(ins, funcs, warnings)
        body += emit_insn(insns[bidx], funcs, warnings)
        for ins in insns[bidx + 1:]:
            if ins.address == target:
                body += bytes([0x0b])  # end block
            body += emit_insn(ins, funcs, warnings)
    else:
        for ins in insns:
            body += emit_insn(ins, funcs, warnings)

    # Wrapper: X0..X7 := params, body, return X0.  One i64 local (index 8) is
    # used by cmp/subs as scratch space in translate_insn.
    code = bytearray()
    for i in range(8):
        code += bytes([0x20]) + T.uLeb(i) + T.reg_set(i)
    code += body
    code += T.reg_get(0) + bytes([T.END])
    return T.uLeb(1) + T.uLeb(1) + b"\x7e" + bytes(code)


def build_dispatch_body(funcs):
    """dispatch(addr, a0..a7) -> i64, implemented as an if/else chain."""
    code = bytearray()
    for i, (addr, _) in enumerate(funcs):
        code += bytes([0x20, 0x00])            # local.get 0 (guest address)
        code += T.i64const(addr) + bytes([0x51, 0x04, 0x7e])  # i64.eq; if (result i64)
        for j in range(1, 9):
            code += bytes([0x20]) + T.uLeb(j)  # local.get a{j-1}
        code += bytes([0x10]) + T.uLeb(1 + i)  # call translated function
        code += bytes([0x05])                  # else
    code += T.i64const(0)
    code += bytes([0x0b]) * len(funcs)         # end each if
    code += bytes([T.END])                     # end function
    return T.uLeb(0) + bytes(code)


def build_module(bodies, funcs):
    n = len(funcs)
    dispatch_idx = n + 1  # 0 is the imported host_call

    # types: 0 = host_call/dispatch (i64 x9)->i64, 1 = function (i64 x8)->i64
    host_params = T.vec([b"\x7e"] * 9)
    fn_params = T.vec([b"\x7e"] * 8)
    type_sec = T.section(1, T.vec([
        b"\x60" + host_params + b"\x01\x7e",
        b"\x60" + fn_params + b"\x01\x7e",
    ]))

    imp_sec = T.section(2, T.vec([
        bytes([3]) + b"env" + bytes([9]) + b"host_call" + b"\x00" + T.uLeb(0)]))

    func_sec = T.section(3, T.vec([T.uLeb(1)] * n + [T.uLeb(0)]))
    mem_sec = T.section(5, T.vec([b"\x00" + T.uLeb(6144)]))

    # 32 X regs, 32 S regs, 4 flags/temps, 32 V regs -- same layout as
    # translate.py -- plus two exported i32 metadata globals.
    globals_items = (
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(32)] +
        [b"\x7d\x01" + b"\x43" + struct.pack("<f", 0.0) + bytes([T.END]) for _ in range(32)] +
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(4)] +
        [b"\x7b\x01" + bytes([0xfd, 0x0c]) + bytes(16) + bytes([T.END]) for _ in range(32)] +
        [b"\x7f\x01" + T.i32const(n) + bytes([T.END]),
         b"\x7f\x01" + T.i32const(DISPATCH_TABLE_BASE) + bytes([T.END])]
    )
    globals_sec = T.section(6, T.vec(globals_items))

    exp = []
    def add_export(name, kind, idx):
        nb = name if isinstance(name, bytes) else name.encode()
        exp.append(bytes([len(nb)]) + nb + bytes([kind]) + T.uLeb(idx))
    for (addr, _), i in zip(funcs, range(n)):
        add_export("f_" + hex(addr)[2:], 0x00, 1 + i)
    add_export(b"dispatch", 0x00, dispatch_idx)
    add_export(b"memory", 0x02, 0)
    for i in range(32):
        add_export("g%d" % i, 0x03, i)
        add_export("s%d" % i, 0x03, 32 + i)
        add_export("v%d" % i, 0x03, 68 + i)
    for i in range(64, 68):
        add_export("flag%d" % i, 0x03, i)
    add_export(b"func_count", 0x03, 100)
    add_export(b"dispatch_table_base", 0x03, 101)
    export_sec = T.section(7, T.vec(exp))

    # Dispatch table: guest addresses as little-endian u64 in range order.
    table = b"".join(struct.pack("<Q", addr) for addr, _ in funcs)
    data = bytes([0x00]) + T.i32const(DISPATCH_TABLE_BASE) + bytes([T.END]) + T.uLeb(len(table)) + table
    data_sec = T.section(11, T.vec([data]))

    code_items = []
    for b in bodies + [build_dispatch_body(funcs)]:
        code_items.append(T.uLeb(len(b)) + b)
    code_sec = T.section(10, T.vec(code_items))

    return (b"\x00asm\x01\x00\x00\x00" + type_sec + imp_sec + func_sec +
            mem_sec + globals_sec + export_sec + code_sec + data_sec)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--so", default="../web/engine/libpayback2.so")
    ap.add_argument("--file", help="translate raw instruction bytes from this file")
    ap.add_argument("--ranges", required=True,
                    help="comma-separated start:count pairs, e.g. 0xe4f5c:6,0xe65b8:6")
    ap.add_argument("--out", default="batch.wasm")
    a = ap.parse_args()

    funcs = []
    for spec in a.ranges.split(","):
        spec = spec.strip()
        if not spec:
            continue
        addr_s, count_s = spec.split(":")
        funcs.append((int(addr_s, 0), int(count_s, 0)))
    if not funcs:
        raise SystemExit("no ranges given")

    calls = {addr: i for i, (addr, _) in enumerate(funcs)}
    if len(calls) != len(funcs):
        raise SystemExit("duplicate function addresses in --ranges")

    raw = open(a.file, "rb").read() if a.file else None
    segs = T.load_segments(a.so) if raw is None else None
    md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
    md.detail = True

    bodies = []
    total_warnings = []
    for addr, count in funcs:
        if raw is not None:
            blob = raw[addr:addr + count * 4]
        else:
            blob = T.bytes_at(segs, addr, count * 4)
        if blob is None or len(blob) < count * 4:
            raise SystemExit("address range 0x%x not file-backed" % addr)
        insns = list(md.disasm(blob, addr))
        if not insns:
            raise SystemExit("no instructions decoded at 0x%x" % addr)
        warnings = []
        body = build_function_body(insns, calls, warnings)
        bodies.append(body)
        for wa, wm, wo in warnings:
            total_warnings.append((addr, wa, wm, wo))

    module = build_module(bodies, funcs)
    open(a.out, "wb").write(module)
    print("wrote %s: %d bytes, %d functions" % (a.out, len(module), len(funcs)))
    for fa, wa, wm, wo in total_warnings:
        print("  warning in 0x%x at 0x%x: %s %s" % (fa, wa, wm, wo))


if __name__ == "__main__":
    main()
