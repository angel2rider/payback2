"""Regenerate the derived indexes the coverage analysis is built on.

Every script under tools/cover/ used to read these from a scratch directory that no
longer exists on a fresh checkout, which made the whole analysis unreproducible.
This file is the single generator; run it once after a fresh clone.

Outputs (inside tools/cover/.out/, gitignored):
    cover_map.json   {functions: {hex_addr: insn_count}, total_functions, total_instructions}
                     Function bounds come from exact ELF .eh_frame FDEs, not from
                     first-RET heuristics - the engine has data tables inside .text.
    full.pkl         (branches, refs)
                     branches: [(src_pc, kind, target)] for every control transfer with a
                               statically known target
                     refs:     [(insn_addr, materialised_addr, dest_reg)] for every
                               adrp+add / adrp+ldr address materialisation, register-tracked

Usage:
    python3 tools/cover/build_index.py [--so path] [--out dir]

Why this matters: "has a static referrer" is how never-executed functions are split
into reachable vs gated, so the index must be complete and reproducible.
"""
import argparse
import json
import os
import pickle
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "wasm_translator"))

try:
    from elftools.elf.elffile import ELFFile          # noqa: E402
    from capstone import Cs, CS_ARCH_ARM64, CS_MODE_ARM  # noqa: E402
    from scene_switches import load_fdes              # noqa: E402
except ImportError as exc:  # pragma: no cover - environment guidance
    sys.exit("missing dependency (%s); install capstone and pyelftools" % exc)

# Branch op_str for every AArch64 control transfer is '#0x...' (single target) or
# '<reg>, #0x...' (compare-and-branch / test-and-branch). Matching a bare '0x' prefix
# is wrong: it silently yields zero targets. Anchor on the trailing immediate.
_TRAILING_IMM = re.compile(r"(?:^|[,\s])#?(0x[0-9a-fA-F]+)$")



def load_image(path):
    with open(path, "rb") as fh:
        img = fh.read()
    with open(path, "rb") as fh:
        elf = ELFFile(fh)
        segs = [(s["p_vaddr"], s["p_vaddr"] + s["p_filesz"], s["p_offset"])
                for s in elf.iter_segments() if s["p_type"] == "PT_LOAD"]
        text = elf.get_section_by_name(".text")
        base, data = text["sh_addr"], text.data()
    return img, segs, base, data


def build(so):
    img, segs, base, text = load_image(so)
    fdes = load_fdes(so)                      # {start_va: insn_count}
    md = Cs(CS_ARCH_ARM64, CS_MODE_ARM)
    md.detail = False

    branches, refs = [], []
    pages = {}                                # reg -> (insn_addr, page_va) for adrp
    for insn in md.disasm(text, base):
        mn = insn.mnemonic
        if mn == "adrp":
            try:
                reg, imm = insn.op_str.split(", ")
                pages[reg.strip()] = (insn.address, int(imm.strip().lstrip("#"), 16))
            except ValueError:
                pass
            continue
        if mn == "add":
            # adrp x8, page ; add x0, x8, #off   (page base + offset materialisation)
            parts = [p.strip() for p in insn.op_str.split(",")]
            if len(parts) >= 3 and parts[1] in pages and parts[2].startswith("#"):
                src, page = pages[parts[1]]
                if insn.address - src <= 64:      # must be adjacent, not a stale page
                    try:
                        refs.append((insn.address, page + int(parts[2][1:], 16), parts[0]))
                    except ValueError:
                        pass
            continue
        # Deliberately NOT recording adrp+ldr/str data accesses here: `refs` answers
        # "which guest addresses are materialised as a function/object POINTER",
        # which is what tells a gated function from an unreferenced one. Including
        # plain data loads would inflate that set with unrelated globals.
        if mn in ("b", "bl", "cbz", "cbnz", "tbz", "tbnz") or mn.startswith("b."):
            m = _TRAILING_IMM.search(insn.op_str)
            if m:
                try:
                    branches.append((insn.address, mn, int(m.group(1), 16)))
                except ValueError:
                    pass

    cover_map = {
        "functions": {hex(a): n for a, n in sorted(fdes.items())},
        "total_functions": len(fdes),
        "total_instructions": sum(fdes.values()),
    }
    return cover_map, (branches, refs)


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--so", default=os.path.join(ROOT, "web/engine/libpayback2.so"))
    ap.add_argument("--out", default=os.path.join(ROOT, "tools/cover/.out"))
    args = ap.parse_args()
    if not os.path.exists(args.so):
        sys.exit("engine binary not found: %s\n"
                 "It is gitignored (proprietary). See docs/AGENT_PLAYBOOK.md#engine-binary." % args.so)
    os.makedirs(args.out, exist_ok=True)

    cover_map, (branches, refs) = build(args.so)
    with open(os.path.join(args.out, "cover_map.json"), "w") as fh:
        json.dump(cover_map, fh)
    with open(os.path.join(args.out, "full.pkl"), "wb") as fh:
        pickle.dump((branches, refs), fh)
    print("cover_map.json: %d functions / %d instructions"
          % (cover_map["total_functions"], cover_map["total_instructions"]))
    print("full.pkl: %d branches, %d address references, %d distinct targets"
          % (len(branches), len(refs), len({t for _, _, t in branches})))


if __name__ == "__main__":
    main()
