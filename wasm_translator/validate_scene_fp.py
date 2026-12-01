#!/usr/bin/env python3
"""Focused validation for scene_fp.lower.

1. Disassemble real engine instructions (scene roots + optionally the whole
   executable ELF) and call ``scene_fp.lower`` on each FP/SIMD instruction.
2. Wrap every emitted byte string in a wasm function and ask Node's engine to
   validate the whole module (catches stack imbalance, wrong SIMD opcodes,
   wrong lane immediates, bad global indices, etc.).
3. Optionally run semantic spot checks (e.g. fcmp NaN flags) against values
   measured on the arm64 host.

Usage:
    python3 validate_scene_fp.py                 # scene root ranges
    python3 validate_scene_fp.py --all           # every executable PT_LOAD
    python3 validate_scene_fp.py --raw 1e203020  # single 32-bit instruction word
"""
import argparse
import collections
import json
import os
import struct
import subprocess
import sys
import tempfile

import capstone

import translate as T
import scene_fp
import build_scene as B

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.join(tempfile.gettempdir(), "scene_fp_validate")
os.makedirs(TMP, exist_ok=True)
SO = os.path.join(HERE, "..", "web", "engine", "libpayback2.so")


def build_module(codes, with_mem=True):
    """Module with the SCENE_ABI globals and one exported fN per snippet."""
    types = T.section(1, T.vec([b"\x60\x00\x00"]))
    funcs = T.section(3, T.vec([T.uLeb(0)] * len(codes)))
    mem = T.section(5, T.vec([b"\x00\x01"])) if with_mem else b""
    globs = T.section(6, T.vec(
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(32)] +
        [b"\x7d\x01" + bytes([0x43]) + b"\x00\x00\x00\x00" + bytes([T.END]) for _ in range(32)] +
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(4)] +
        [b"\x7b\x01" + bytes([0xfd, 0x0c]) + bytes(16) + bytes([T.END]) for _ in range(32)] +
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(8)]))
    exports = []
    for i in range(len(codes)):
        nm = ("f%d" % i).encode()
        exports.append(bytes([len(nm)]) + nm + b"\x00" + T.uLeb(i))
    nm = b"memory"
    if with_mem:
        exports.append(bytes([len(nm)]) + nm + b"\x02\x00")
    exp = T.section(7, T.vec(exports))
    bodies = []
    for c in codes:
        body = b"\x00" + c + bytes([T.END])
        bodies.append(T.uLeb(len(body)) + body)
    code = T.section(10, T.vec(bodies))
    return (b"\x00asm\x01\x00\x00\x00" + types + funcs + mem + globs + exp + code)


def validate(mod):
    path = os.path.join(TMP, "scene_fp_validate_%d.wasm" % os.getpid())
    with open(path, "wb") as f:
        f.write(mod)
    r = subprocess.run(["node", "-e",
        "try{new WebAssembly.Module(require('fs').readFileSync(%r));console.log('OK')}"
        "catch(e){console.log('FAIL '+e.message)}" % path],
        capture_output=True, text=True, timeout=60)
    return r.stdout.strip()


def exec_segments(data):
    phoff = struct.unpack_from("<Q", data, 0x20)[0]
    phentsize = struct.unpack_from("<H", data, 0x36)[0]
    phnum = struct.unpack_from("<H", data, 0x38)[0]
    segs = []
    for i in range(phnum):
        p = phoff + i * phentsize
        if struct.unpack_from("<I", data, p)[0] != 1:
            continue
        flags = struct.unpack_from("<I", data, p + 4)[0]
        if not flags & 1:
            continue
        off = struct.unpack_from("<Q", data, p + 8)[0]
        va = struct.unpack_from("<Q", data, p + 0x10)[0]
        sz = struct.unpack_from("<Q", data, p + 0x20)[0]
        segs.append((va, data[off:off + sz]))
    return segs


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--raw", nargs="*", help="raw 32-bit instruction words")
    ap.add_argument("--limit", type=int, default=0)
    a = ap.parse_args(argv)

    md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
    md.detail = True
    md.skipdata = True

    if a.raw:
        blob = b"".join(struct.pack("<I", int(x, 0)) for x in a.raw)
        insns = list(md.disasm(blob, 0x1000))
    elif a.all:
        segs = exec_segments(open(SO, "rb").read())
        insns = []
        for va, blob in segs:
            insns.extend(md.disasm(blob, va))
    else:
        segs = T.load_segments(SO)
        fdes = B.load_fdes(SO)
        insns = []
        for start in getattr(B, "ROOT_ADDRS", []):
            count = fdes.get(start)
            if not count:
                continue
            blob = T.bytes_at(segs, start, count * 4)
            if blob:
                insns.extend(md.disasm(blob, start))
        if not insns:  # legacy manifest fallback
            man = json.load(open(os.path.join(HERE, "scene_manifest.json")))
            for f in man.get("functions", []):
                blob = T.bytes_at(segs, int(f["addr"], 16), f["count"] * 4)
                if blob:
                    insns.extend(md.disasm(blob, int(f["addr"], 16)))
    if a.limit:
        insns = insns[:a.limit]

    codes, metas, unsupported = [], [], []
    skipped_nonfp = 0
    for ins in insns:
        if ins.mnemonic == "data" or ins.id == 0:
            skipped_nonfp += 1
            continue
        try:
            c = scene_fp.lower(ins)
        except NotImplementedError as exc:
            unsupported.append((ins.address, ins.mnemonic, ins.op_str, str(exc)))
            continue
        if c is None:
            skipped_nonfp += 1
            continue
        codes.append(c)
        metas.append((ins.address, ins.mnemonic, ins.op_str, len(c)))

    print("instructions: %d, FP lowered: %d, non-FP: %d, unsupported: %d" %
          (len(insns), len(codes), skipped_nonfp, len(unsupported)))
    cnt = collections.Counter(m[1] for m in metas)
    print("lowered mnemonics:", dict(cnt.most_common()))
    unc = collections.Counter(u[1] for u in unsupported)
    print("unsupported mnemonics:", dict(unc.most_common()))

    # Validate in chunks so a single bad snippet is easy to localise.
    CH = 200
    bad = []
    for k in range(0, len(codes), CH):
        chunk = codes[k:k + CH]
        res = validate(build_module(chunk))
        if res != "OK":
            # bisect to find the offending snippet
            for j in range(len(chunk)):
                one = validate(build_module([chunk[j]]))
                if one != "OK":
                    bad.append((metas[k + j], one))
    print("validation failures: %d" % len(bad))
    for meta, err in bad[:25]:
        print("  ", meta, err[:160])
    if unsupported:
        print("unsupported (first 15):")
        for u in unsupported[:15]:
            print("   ", u)
    return 0 if not bad else 1


if __name__ == "__main__":
    sys.exit(main())
