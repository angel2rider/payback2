#!/usr/bin/env python3
"""Measure form-level AArch64 -> WASM coverage across the whole engine binary.

Iterates every SHF_EXECINSTR section, decodes with capstone and runs
translate_insn() on each instruction, counting emitted code, warnings and
exceptions. Safe: translate_insn() has no side effects beyond its warnings list.
"""
import capstone
import struct
import sys
from collections import Counter

from translate import translate_insn

SO = "../web/engine/libpayback2.so"

def sections(path):
    b = open(path, "rb").read()
    e_shoff, = struct.unpack_from("<Q", b, 0x28)
    e_shentsize, e_shnum, e_shstrndx = struct.unpack_from("<HHH", b, 0x3a)
    sh = []
    for i in range(e_shnum):
        o = e_shoff + i * e_shentsize
        name, typ, flags, addr, off, size = struct.unpack_from("<IIQQQQ", b, o)
        sh.append((name, typ, flags, addr, off, size))
    strtab = sh[e_shstrndx]
    names = b[strtab[4]:strtab[4] + strtab[5]]
    out = []
    for name, typ, flags, addr, off, size in sh:
        nm = names[name:names.find(b"\0", name)].decode()
        if flags & 0x4 and size:  # SHF_EXECINSTR
            out.append((nm, addr, b[off:off + size]))
    return out

def main():
    md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
    md.detail = True
    ok = warn = exc = 0
    warn_by_mn = Counter()
    mn = Counter()
    for name, addr, data in sections(SO):
        for ins in md.disasm(data, addr):
            mn[ins.mnemonic] += 1
            w = []
            try:
                translate_insn(ins, w)
                if w:
                    warn += 1
                    warn_by_mn[ins.mnemonic] += 1
                else:
                    ok += 1
            except Exception:
                exc += 1
                warn_by_mn[ins.mnemonic] += 1
    total = ok + warn + exc
    print(f"instructions: {total}")
    print(f"emitted:      {ok}  ({100*ok/total:.2f}%)")
    print(f"warnings:     {warn}  ({100*warn/total:.2f}%)")
    print(f"exceptions:   {exc}  ({100*exc/total:.2f}%)")
    print(f"distinct mnemonics: {len(mn)}")
    print("top remaining gaps:")
    for m, c in warn_by_mn.most_common(20):
        print(f"  {m:12s} {c:7d}  ({100*c/total:.2f}%)")

if __name__ == "__main__":
    main()
