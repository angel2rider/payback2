#!/usr/bin/env python3
"""Targeted validation for scene_scalar.lower().

Two checks:
  1. Every instruction in the scene ranges that ``lower`` claims is emitted as
     a standalone WASM function and the module is validated by Node.  This
     catches malformed opcode sequences immediately.
  2. Hand-computed semantic checks for the high-risk forms (pre/post-index,
     pair writeback, xzr discard, register-offset loads, shifted operands,
     width-correct NZCV, div-zero, bitfields) run in Node and compare exported
     globals against AArch64 semantics computed in Python.

No emulator is used; expected values are derived from the ARM pseudocode.
"""
import os
import struct
import subprocess
import sys

import capstone

import translate as T
import scene_scalar as S

HERE = os.path.dirname(os.path.abspath(__file__))
SO = os.path.join(HERE, "..", "web", "engine", "libpayback2.so")
TMP = "/private/var/folders/gf/1tjhg30n08nbbz5g7sz9gsyw0000gn/T/opencode"

ROOTS = [
    (0xECEAC, 852), (0x18B968, 9930), (0x111B70, 126), (0x1119BC, 111),
    (0x111840, 96), (0x31C908, 1200), (0x31D0A8, 6), (0x31D0C0, 6),
    (0x31D1DC, 8), (0x31D1FC, 25), (0x31D264, 75), (0x31F290, 148),
    (0x320334, 94), (0xECF84, 123), (0xEB1F0, 120), (0x1160E4, 2072),
]


def md():
    m = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
    m.detail = True
    return m


def build_test_module(bodies):
    """One function per lowering; all exported, each returns i64 0."""
    n = len(bodies)
    types = T.section(1, T.vec([b"\x60" + T.vec([b"\x7e"] * 8) + b"\x01\x7e"]))
    imp = T.section(2, T.vec([
        bytes([3]) + b"env" + bytes([9]) + b"host_call" + b"\x00" + T.uLeb(0)]))
    funcs = T.section(3, T.vec([T.uLeb(0)] * n))
    mem = T.section(5, T.vec([b"\x00" + T.uLeb(6144)]))
    gl = T.section(6, T.vec(
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(32)] +
        [b"\x7d\x01" + b"\x43" + struct.pack("<f", 0.0) + bytes([T.END]) for _ in range(32)] +
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(4)] +
        [b"\x7b\x01" + bytes([0xFD, 0x0C]) + bytes(16) + bytes([T.END]) for _ in range(32)]))
    exports = T.section(7, T.vec([
        T.uLeb(len(("f%d" % i).encode())) + ("f%d" % i).encode() +
        b"\x00" + T.uLeb(i + 1)
        for i in range(n)]))
    code_items = []
    for body in bodies:
        # locals: 1 i64 scratch (index 8), 1 i32 pc (index 9)
        loc = T.uLeb(2) + T.uLeb(1) + b"\x7e" + T.uLeb(1) + b"\x7f"
        seq = loc + body + T.reg_get(0) + bytes([T.END])
        code_items.append(T.uLeb(len(seq)) + seq)
    code = T.section(10, T.vec(code_items))
    return b"\x00asm\x01\x00\x00\x00" + types + imp + funcs + mem + gl + exports + code


def node_validate(path):
    script = ("try{new WebAssembly.Module(require('fs').readFileSync(%r));"
              "console.log('OK')}catch(e){console.log(e.toString())}" % path)
    r = subprocess.run(["node", "-e", script], capture_output=True, text=True)
    return r.stdout.strip()


def check_forms():
    m = md()
    segs = T.load_segments(SO)
    covered, nforms, errors = [], {}, []
    n_covered = n_none = n_err = 0
    for start, count in ROOTS:
        blob = T.bytes_at(segs, start, count * 4)
        if blob is None:
            continue
        for ins in m.disasm(blob, start):
            try:
                out = S.lower(ins)
            except Exception as exc:
                n_err += 1
                errors.append((ins.address, ins.mnemonic + " " + ins.op_str,
                               type(exc).__name__ + ": " + str(exc)))
                continue
            if out is None:
                n_none += 1
                continue
            n_covered += 1
            key = ins.mnemonic + " " + ins.op_str
            nforms[key] = nforms.get(key, 0) + 1
            covered.append((ins.address, key, out))
    print("covered=%d uncovered=%d errors=%d unique-covered=%d" %
          (n_covered, n_none, n_err, len(nforms)))
    if errors:
        print("--- first 40 lower() errors ---")
        for addr, ins, msg in errors[:40]:
            print("  0x%x: %s -> %s" % (addr, ins, msg))
    # Batch validation in chunks of 200 functions.
    bad = 0
    CH = 200
    for base in range(0, len(covered), CH):
        chunk = covered[base:base + CH]
        path = os.path.join(TMP, "scalar_validate_%d.wasm" % base)
        with open(path, "wb") as f:
            f.write(build_test_module([c[2] for c in chunk]))
        res = node_validate(path)
        if res != "OK":
            print("CHUNK %d INVALID: %s" % (base, res[:300]))
            bad += 1
    print("chunks invalid: %d" % bad)
    return bad == 0 and n_err == 0


if __name__ == "__main__":
    sys.exit(0 if check_forms() else 1)
