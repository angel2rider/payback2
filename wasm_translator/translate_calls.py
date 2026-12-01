#!/usr/bin/env python3
"""Translate two cooperating AArch64 functions into one WASM module.

Proves `bl` can become a real WebAssembly `call` between translated functions,
with register state passed through the shared guest globals.
"""
import argparse
import struct
import capstone

U32 = 0xffffffff
G = 0x23
S = 0x24
I32_WRAP = 0xa7
I64_EXT_U32 = 0xad
I64_ADD = 0x7c
I64_SUB = 0x7d
END = 0x0b


def uLeb(n):
    out = bytearray()
    while True:
        b = n & 0x7f
        n >>= 7
        out.append(b | 0x80 if n else b)
        if not n:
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


def i64const(v):
    return b"\x42" + sLeb(v if v < 0x8000000000000000 else v - 0x10000000000000000)


def gg(i):
    return bytes([G]) + uLeb(i)


def gs(i):
    return bytes([S]) + uLeb(i)


def load_segments(path):
    data = open(path, "rb").read()
    phoff = struct.unpack_from("<Q", data, 0x20)[0]
    pe = struct.unpack_from("<H", data, 0x36)[0]
    pn = struct.unpack_from("<H", data, 0x38)[0]
    out = []
    for i in range(pn):
        p = phoff + i * pe
        if struct.unpack_from("<I", data, p)[0] != 1:
            continue
        off = struct.unpack_from("<Q", data, p + 8)[0]
        va = struct.unpack_from("<Q", data, p + 0x10)[0]
        sz = struct.unpack_from("<Q", data, p + 0x20)[0]
        out.append((va, data[off:off + sz]))
    return out


def bytes_at(segs, va, n):
    for base, blob in segs:
        if base <= va and va + n <= base + len(blob):
            return blob[va - base:va - base + n]
    return None


def reg_id(name):
    if name in ("fp", "x29"):
        return 29
    if name in ("lr", "x30"):
        return 30
    if name in ("sp", "xzr", "wzr"):
        return 31
    return int(name[1:])


def translate(ins, calls, warnings):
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
        return i64const(0) if ops[i] in ("xzr", "wzr") else gg(reg_id(ops[i]))

    def wr(i):
        r = gs(reg_id(ops[i]))
        return bytes([I32_WRAP, I64_EXT_U32]) + r if ops[i].startswith("w") else r

    if m == "mov" and len(ops) == 2:
        if ops[1].startswith("#"):
            out += i64const(int(ops[1].replace("#", ""), 0)) + wr(0)
        else:
            out += rd(1) + wr(0)
    elif m in ("add", "sub") and len(ops) == 3:
        out += rd(1) + (i64const(int(ops[2].replace("#", ""), 0)) if ops[2].startswith("#") else rd(2))
        out += bytes([I64_ADD if m == "add" else I64_SUB]) + wr(0)
    elif m == "bl" and len(ops) == 1:
        target = int(ops[0].replace("#", ""), 0) if ops and ops[0].startswith("#") else 0
        if target in calls:
            for i in range(8):
                out += gg(i)
            out += bytes([0x10]) + uLeb(calls[target])  # call
            out += gs(0)
    elif m == "ret":
        pass
    elif m == "nop":
        pass
    else:
        warnings.append((ins.address, m, ins.op_str))
    return bytes(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--so", default="../web/engine/libpayback2.so")
    ap.add_argument("--func", action="append", required=True, help="address:count")
    ap.add_argument("--out", default="calls.wasm")
    ap.add_argument("--file", help="use a raw binary file instead of the ELF")
    a = ap.parse_args()

    funcs = []
    for spec in a.func:
        addr, count = spec.split(":")
        funcs.append((int(addr, 0), int(count)))
    calls = {addr: i for i, (addr, _) in enumerate(funcs)}
    raw = open(a.file, "rb").read() if a.file else None
    segs = load_segments(a.so) if raw is None else None

    bodies = []
    for addr, count in funcs:
        blob = raw[addr:addr + count * 4] if raw is not None else bytes_at(segs, addr, count * 4)
        if blob is None:
            raise SystemExit(f"address 0x{addr:x} not file-backed")
        md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
        md.detail = True
        warnings = []
        body = bytearray()
        for ins in md.disasm(blob, addr):
            body += translate(ins, calls, warnings)
        if warnings:
            for wa, wm, wo in warnings:
                print(f"warning 0x{wa:x}: {wm} {wo}")
        # set X0-X7 from params, run, return X0
        code = bytearray()
        for i in range(8):
            code += bytes([0x20]) + uLeb(i) + gs(i)
        code += body + gg(0) + bytes([END])
        bodies.append(bytes(code))

    nglobals = 32
    params = vec([b"\x7e"] * 8)
    type_sec = section(1, vec([b"\x60" + params + b"\x01\x7e"]))
    func_sec = section(3, vec([uLeb(0)] * len(funcs)))
    mem_sec = section(5, vec([b"\x00" + uLeb(6144)]))
    globals_sec = section(6, vec([b"\x7e\x01" + i64const(0) + bytes([END]) for _ in range(nglobals)]))
    exp = []
    for (addr, _), i in zip(funcs, range(len(funcs))):
        nm = f"f{i}".encode()
        exp.append(bytes([len(nm)]) + nm + b"\x00" + uLeb(i))
    for i in range(nglobals):
        nm = f"g{i}".encode()
        exp.append(bytes([len(nm)]) + nm + b"\x03" + uLeb(i))
    export_sec = section(7, vec(exp))
    code_items = []
    for b in bodies:
        item = uLeb(0) + b
        code_items.append(uLeb(len(item)) + item)
    code_sec = section(10, vec(code_items))
    module = b"\x00asm\x01\x00\x00\x00" + type_sec + func_sec + mem_sec + globals_sec + export_sec + code_sec
    open(a.out, "wb").write(module)
    print(f"wrote {a.out}: {len(module)} bytes, {len(funcs)} functions")


if __name__ == "__main__":
    main()
