#!/usr/bin/env python3
"""Build an address -> symbol-name map from an AArch64 ELF's PLT/GOT.

The translator turns `bl #target` into `host_call(target, X0..X7)`, so the
host side needs to know which imported C function a PLT stub stands for.
This script decodes the standard AArch64 PLT stub sequence

    adrp x16, page
    ldr  x17, [x16, #got_offset]
    add  x16, x16, #got_offset
    br   x17

recovers the .got.plt slot from the adrp/ldr immediates, and looks that slot
up in the dynamic relocations (R_AARCH64_JUMP_SLOT / GLOB_DAT / IRELATIVE).
The result is a flat JSON map with both `0x...` and decimal keys so the JS
adapter can look up an i64 call target directly.

Pure stdlib; no pyelftools / readelf required.

    python3 make_symbol_map.py --so ../web/engine/libpayback2.so \
        --out symbol_map.json
"""
import argparse
import json
import os
import struct

# ELF64 section types we care about.
SHT_STRTAB = 3
SHT_RELA = 4
SHT_DYNSYM = 11

# AArch64 dynamic relocation types.
R_AARCH64_GLOB_DAT = 1025
R_AARCH64_JUMP_SLOT = 1026
R_AARCH64_IRELATIVE = 1032


class ElfError(Exception):
    pass


class Elf64:
    def __init__(self, data):
        self.data = data
        if data[:4] != b"\x7fELF" or data[4] != 2 or data[5] != 1:
            raise ElfError("expected a little-endian 64-bit ELF file")
        self.e_shoff = struct.unpack_from("<Q", data, 0x28)[0]
        self.e_shentsize = struct.unpack_from("<H", data, 0x3A)[0]
        self.e_shnum = struct.unpack_from("<H", data, 0x3C)[0]
        self.e_shstrndx = struct.unpack_from("<H", data, 0x3E)[0]
        if self.e_shentsize < 64 or self.e_shoff == 0 or self.e_shnum == 0:
            raise ElfError("ELF has no usable section header table")
        self.sections = []
        for i in range(self.e_shnum):
            off = self.e_shoff + i * self.e_shentsize
            (name, typ, flags, addr, foff, size, link, info, align, entsize) = \
                struct.unpack_from("<IIQQQQIIQQ", data, off)
            self.sections.append(dict(index=i, name_off=name, type=typ, flags=flags,
                                      addr=addr, offset=foff, size=size, link=link,
                                      info=info, align=align, entsize=entsize,
                                      name=""))
        if self.e_shstrndx >= len(self.sections):
            raise ElfError("bad e_shstrndx")
        shstr = self.blob(self.sections[self.e_shstrndx])
        for sec in self.sections:
            end = shstr.find(b"\0", sec["name_off"])
            if end < 0:
                raise ElfError("unterminated section name")
            sec["name"] = shstr[sec["name_off"]:end].decode("utf-8", "replace")

    def blob(self, sec):
        start, size = sec["offset"], sec["size"]
        if start + size > len(self.data):
            raise ElfError("section %s extends past EOF" % sec["name"])
        return self.data[start:start + size]

    def section(self, name):
        for sec in self.sections:
            if sec["name"] == name:
                return sec
        return None

    def dynsymbols(self):
        """Return the dynamic symbol table as a list of names."""
        sec = None
        for candidate in self.sections:
            if candidate["type"] == SHT_DYNSYM:
                sec = candidate
                break
        if sec is None:
            return []
        strsec = self.sections[sec["link"]]
        strings = self.blob(strsec)
        out = []
        blob = self.blob(sec)
        for off in range(0, len(blob), 24):
            st_name = struct.unpack_from("<I", blob, off)[0]
            end = strings.find(b"\0", st_name)
            if end < 0:
                name = ""
            else:
                name = strings[st_name:end].decode("utf-8", "replace")
            out.append(name)
        return out

    def relocations(self):
        """Yield (r_offset, r_type, symbol_name) for every RELA relocation."""
        syms = self.dynsymbols()
        for sec in self.sections:
            if sec["type"] != SHT_RELA:
                continue
            blob = self.blob(sec)
            for off in range(0, len(blob), 24):
                r_offset, r_info, r_addend = struct.unpack_from("<QQq", blob, off)
                r_type = r_info & 0xFFFFFFFF
                symidx = r_info >> 32
                if r_type == R_AARCH64_IRELATIVE:
                    name = "__irelative_%x" % (r_addend & 0xFFFFFFFFFFFFFFFF)
                elif 0 < symidx < len(syms):
                    name = syms[symidx]
                else:
                    name = ""
                yield r_offset, r_type, name


def sx(value, bits):
    sign = 1 << (bits - 1)
    return (value ^ sign) - sign


def decode_plt_stub(word, pc):
    """Decode `adrp x16, page; ldr x17, [x16, #off]` -> GOT address."""
    if (word & 0x9F000000) != 0x90000000:  # adrp x16
        return None
    immlo = (word >> 29) & 3
    immhi = (word >> 5) & 0x7FFFF
    imm = sx((immhi << 2) | immlo, 21)
    page = (pc & ~0xFFF) + (imm << 12)
    return page


def decode_ldr_offset(word):
    """Immediate byte offset of a 64-bit `ldr xN, [xM, #imm]`."""
    if (word & 0xFFC00000) != 0xF9400000:
        return None
    return ((word >> 10) & 0xFFF) << 3


def build_map(path):
    with open(path, "rb") as f:
        data = f.read()
    elf = Elf64(data)
    got_symbol = {}
    reloc_count = 0
    for offset, rtype, name in elf.relocations():
        if not name:
            continue
        reloc_count += 1
        got_symbol.setdefault(offset, name)

    plt = elf.section(".plt")
    plt_got = elf.section(".got.plt")
    got_low = plt_got["addr"] if plt_got else 0
    got_high = got_low + (plt_got["size"] if plt_got else 0)

    entries = {}       # "0x..." keys
    aliases = {}       # decimal / bare-hex keys
    stubs = 0
    if plt:
        blob = elf.blob(plt)
        # First 0x20 bytes of an AArch64 PLT are the resolver header.
        for off in range(0x20, len(blob) - 7, 0x10):
            pc = plt["addr"] + off
            adrp = struct.unpack_from("<I", blob, off)[0]
            ldr = struct.unpack_from("<I", blob, off + 4)[0]
            page = decode_plt_stub(adrp, pc)
            imm = decode_ldr_offset(ldr)
            if page is None or imm is None:
                continue
            got = page + imm
            stubs += 1
            name = got_symbol.get(got)
            if not name:
                continue
            if got_low and not (got_low <= got < got_high):
                continue
            keys = {"0x%x" % pc: name, "%x" % pc: name, str(pc): name}
            entries.update(keys)
            aliases["0x%x" % got] = name
            aliases[str(got)] = name

    result = dict(entries)
    result.update(aliases)
    result["__meta__"] = {
        "source": os.path.basename(path),
        "plt_stub_count": stubs,
        "relocation_count": reloc_count,
        "resolved_count": len(entries) // 3,
        "note": "keys are AArch64 PLT call targets (or .got.plt slots); "
                "values are imported symbol names",
    }
    return result


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--so", default=os.path.join(here, "..", "web", "engine", "libpayback2.so"))
    ap.add_argument("--out", default=os.path.join(here, "symbol_map.json"))
    args = ap.parse_args()
    mapping = build_map(args.so)
    with open(args.out, "w") as f:
        json.dump(mapping, f, indent=1, sort_keys=True)
        f.write("\n")
    meta = mapping["__meta__"]
    print("wrote %s: %d PLT stubs, %d resolved symbols (%d relocations)" % (
        args.out, meta["plt_stub_count"], meta["resolved_count"], meta["relocation_count"]))
    for name in ("glClearColor", "glClear", "glTexImage2D", "powf", "strlen"):
        hits = [k for k, v in mapping.items() if k.startswith("0x") and v == name]
        print("  %-14s %s" % (name, hits[:3]))


if __name__ == "__main__":
    main()
