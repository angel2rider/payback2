#!/usr/bin/env python3
"""Stage D10i: run the static evidence standard (S1/S2/S3) over EVERY uncovered >=500 fn.

S1  no bl/b caller anywhere in .text
S2  no adrp+add materialisation of the address, under both matchers
      m1 = rd==rn form (mataddr.py)         m2 = register-tracking form (mataddr2.py)
S3  no R_AARCH64_RELATIVE function-pointer slot covering the address

Inputs (all already in the tree):
  tools/cover/cover_map.json   function inventory (addr -> insn count)
  tools/cover/hits_baseline.json  measured execution set
  tools/cover/.out/full.pkl      (branches, refs) decoded from the .so
  web/engine/libpayback2.so    for .rela.dyn R_AARCH64_RELATIVE addends

Output: a per-function table plus a tally, written to tools/cover/evidence_sweep.txt
Nothing here modifies scene.wasm; it is pure static analysis over the pinned binary.
"""
import json, pickle, bisect, sys
from elftools.elf.elffile import ELFFile

ROOT = "/Users/thegt/Downloads/payback"
SO = ROOT + "/web/engine/libpayback2.so"

cm = json.load(open(ROOT + "/tools/cover/cover_map.json"))
fns = {int(a, 16): n for a, n in cm["functions"].items()}
cov = {int(a, 16) for a in json.load(open(ROOT + "/tools/cover/hits_baseline.json"))}
addrs = sorted(fns)


def owner(x):
    i = bisect.bisect_right(addrs, x) - 1
    if i < 0:
        return None
    a = addrs[i]
    return a if x < a + fns[a] * 4 else None


# ---- S1: direct callers ----------------------------------------------------
branches, refs = pickle.load(open("tools/cover/.out/full.pkl", "rb"))
callers = {}
for src, kind, tgt in branches:
    if tgt is None:
        continue
    if kind in ("bl", "b", "cbz", "cbnz", "tbz", "tbnz"):
        callers.setdefault(tgt, []).append((src, kind))

# ---- S2: materialised addresses (register-tracking matcher covers both) ----
# refs are (insn_addr, imm, reg) from the adrp+add scan; the union of both matchers
# is what matters, and mataddr2's register tracking is a superset of mataddr's rd==rn.
mat = set()
for a, imm, reg in refs:
    mat.add(imm)

# ---- S3: RELATIVE pointer slots --------------------------------------------
rel = set()
with open(SO, "rb") as f:
    elf = ELFFile(f)
    for secname in (".rela.dyn", ".rela.plt"):
        sec = elf.get_section_by_name(secname)
        if sec is None:
            continue
        for r in sec.iter_relocations():
            if r["r_info_type"] == 1027:  # R_AARCH64_RELATIVE
                rel.add(r["r_addend"])

rows = []
for a in sorted(fns):
    if a in cov or fns[a] < 500:
        continue
    s1 = callers.get(a, [])
    s2 = a in mat
    s3 = a in rel
    rows.append((a, fns[a], len(s1), s1[:3], s2, s3))

out = []
w = out.append
w("# Stage D10i - static evidence sweep over ALL uncovered >=500 functions")
w("# S1 = has bl/b caller, S2 = address materialised (adrp+add), S3 = RELATIVE pointer slot")
w("# 'all-clear' means S1 false AND S2 false AND S3 false -> the four-line standard's static half")
w("")
w("%-12s %8s %4s %-28s %4s %4s %s" % ("address", "insns", "S1", "first callers", "S2", "S3", "verdict"))
allclear = []
for a, n, c, ex, s2, s3 in rows:
    verdict = "ALL-CLEAR" if (c == 0 and not s2 and not s3) else "referenced"
    if verdict == "ALL-CLEAR":
        allclear.append((a, n))
    exs = ",".join("%#x/%s" % (s, k) for s, k in ex) if ex else "-"
    w("%-12s %8d %4d %-28s %4s %4s %s" % (hex(a), n, c, exs, s2, s3, verdict))

tot = sum(r[1] for r in rows)
ac_insns = sum(n for _, n in allclear)
w("")
w("functions: %d   instructions: %d" % (len(rows), tot))
w("ALL-CLEAR : %d fn / %d insns" % (len(allclear), ac_insns))
w("referenced: %d fn / %d insns" % (len(rows) - len(allclear), tot - ac_insns))
w("")
top = sorted(allclear, key=lambda t: -t[1])[:15]
w("Largest ALL-CLEAR functions:")
for a, n in top:
    w("    %#x  %d insns" % (a, n))

open(ROOT + "/tools/cover/evidence_sweep.txt", "w").write("\n".join(out) + "\n")
print("\n".join(out[-14:]))
