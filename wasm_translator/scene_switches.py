#!/usr/bin/env python3
"""Static, build-time recovery of AArch64 clang jump-table (``br``) targets.

This module is intentionally independent of the CFG lowering.  It only reads
the guest ELF (no interpreter/JS execution, no runtime traces).  It recognises
the canonical clang/LLVM AArch64 switch lowering::

    cmp   wIdx, #Hi            ; unsigned bounds check -> default block
    b.hi  <default>
    ...
    adr   xTab, #<rodata>      ; or adrp + add
    ldrb  wOff, [xTab, wIdx]   ; ldrh/ldr for wider tables
    adr   xBase, #<landing pads>
    add   xDst, xBase, wOff, lsl #2
    br    xDst                 ; <- recovered site

and, for absolute-address tables::

    ldr   xDst, [xTab, wIdx, lsl #3]
    br    xDst

Every candidate is accepted only if the table is file-backed, the derived
count is small and bounded by a nearby comparison, *all* derived targets are
4-byte aligned instruction starts inside known FDE bodies, and there are at
least two distinct targets.  A candidate whose targets leave the owning FDE
is kept as a lower-confidence "cross-function tail dispatch" entry; such a
``br`` is already handled correctly by the existing guest-address dispatcher
and does not need local CFG blocks.

``discover_islands()`` recovers out-of-line code islands that a direct branch
leaves an FDE to enter and whose final branch resumes at the immediately
following PC of that same FDE (two such islands exist in the guest ELF).

The caller decides how to feed ``Switch.local_targets(start, end)`` and the
islands into the CFG; the compiler-owner files are not modified here.
"""
from __future__ import annotations

import argparse
import json
import struct
from collections import Counter
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

import capstone
from elftools.dwarf.callframe import FDE
from elftools.elf.elffile import ELFFile

import translate as T

MAX_TABLE_ENTRIES = 4096
MAX_BACKWARD_SCAN = 24          # instructions searched for adr/bounds/load
MAX_LOOKBACK = 16               # instructions searched for the bounds compare

A64 = capstone.arm64
BRANCH_CONDS = ("b.eq", "b.ne", "b.hi", "b.ls", "b.lo", "b.hs",
                "b.ge", "b.lt", "b.gt", "b.le", "b.mi", "b.pl", "b.vc", "b.vs")


# --------------------------------------------------------------------------- #
# Data model
# --------------------------------------------------------------------------- #
@dataclass(frozen=True)
class Switch:
    """One statically recovered indirect branch and its complete target set."""
    br: int                  # guest PC of the `br` instruction
    owner: int               # start VA of the owning FDE function
    table: int               # VA of the jump-table bytes
    width: int               # 1 / 2 / 4 / 8 bytes per entry
    count: int               # number of entries actually read
    base: Optional[int]      # landing-pad base for offset tables (None: absolute)
    scale: int               # target bytes per table unit (4 or 8, else 1)
    targets: Tuple[int, ...]  # sorted unique guest PCs
    pattern: str             # "offset" or "absolute"
    confidence: str          # "high" (intra-function) or "medium" (cross-FDE)
    offset_ext: int = 0      # ARM64_EXT_* used on the table offset in `add`

    @property
    def local(self) -> Tuple[int, ...]:
        """Targets inside the owning FDE (safe as local CFG block starts)."""
        return tuple(t for t in self.targets
                     if self.owner <= t < self.owner + 4 * self._owner_insns)

    # `_owner_insns` is attached by discover() via object.__setattr__ so the
    # frozen dataclass stays hashable; default 0 keeps standalone instances safe.
    _owner_insns: int = 0

    def local_targets(self, start: int, end: int) -> Tuple[int, ...]:
        """Targets inside an arbitrary translated range [start, end)."""
        return tuple(t for t in self.targets if start <= t < end)

    @property
    def foreign(self) -> Tuple[int, ...]:
        return tuple(t for t in self.targets if t not in self.local)

    def as_row(self) -> dict:
        return {
            "br": hex(self.br),
            "owner": hex(self.owner),
            "table": hex(self.table),
            "width": self.width,
            "count": self.count,
            "base": hex(self.base) if self.base is not None else None,
            "scale": self.scale,
            "pattern": self.pattern,
            "confidence": self.confidence,
            "offset_ext": self.offset_ext,
            "targets": [hex(t) for t in self.targets],
            "local_targets": [hex(t) for t in self.local],
            "foreign_targets": [hex(t) for t in self.foreign],
        }


@dataclass(frozen=True)
class Island:
    """An out-of-line code island that rejoins its owner's FDE body.

    ``insns`` are Capstone instructions with their *source* PCs retained; they
    are appended to the owning function's CFG as separate, disjoint blocks.
    """
    branch: int                       # direct b in the owning FDE
    owner: int                        # owning FDE start
    entry: int                        # island first PC
    insns: Tuple[object, ...]         # capstone instructions, source PCs kept
    rejoin: int                       # PC in the owner resumed by the island

    def as_row(self) -> dict:
        return {
            "branch": hex(self.branch),
            "owner": hex(self.owner),
            "entry": hex(self.entry),
            "rejoin": hex(self.rejoin),
            "instructions": [hex(i.address) + " " + i.mnemonic + " " + i.op_str
                             for i in self.insns],
        }


# --------------------------------------------------------------------------- #
# ELF helpers
# --------------------------------------------------------------------------- #
def load_fdes(so: str) -> Dict[int, int]:
    """{function start VA: instruction count} from exact .eh_frame FDEs."""
    with open(so, "rb") as f:
        entries = [e for e in ELFFile(f).get_dwarf_info().EH_CFI_entries()
                   if isinstance(e, FDE)]
    return {e["initial_location"]: e["address_range"] // 4 for e in entries}


def build_inst_index(so: str, fdes: Dict[int, int], segs=None,
                     md=None) -> Tuple[set, Dict[int, int]]:
    """All instruction starts in FDE bodies, and addr -> owning FDE start."""
    if segs is None:
        segs = T.load_segments(so)
    if md is None:
        md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
        md.detail = True
    starts, owner = set(), {}
    for fn, n in fdes.items():
        blob = T.bytes_at(segs, fn, n * 4)
        if blob is None:
            continue
        for ins in md.disasm(blob, fn):
            starts.add(ins.address)
            owner[ins.address] = fn
    return starts, owner


def _canon(reg: Optional[str]) -> Optional[str]:
    """Canonical 64-bit register name (Wn/Xn alias -> xn)."""
    if not reg or reg in ("wzr", "xzr", "wsp", "sp"):
        return None
    if reg[0] in "wx" and reg[1:].isdigit():
        return "x" + reg[1:]
    return reg


def _writes(ins) -> List[str]:
    """Explicit *and* implicit register writes.

    Capstone's ``regs_write`` list only covers implicit writes.  Using it to
    invalidate propagated ADR/ADRP constants lets an explicit ``mov x9, ...``
    leave a stale constant for x9, which would silently misresolve a jump
    table.  ``regs_access()[1]`` is the full write set.
    """
    try:
        _, writes = ins.regs_access()
    except Exception:
        writes = (ins.regs_write if isinstance(ins.regs_write, (list, tuple))
                  else ins.regs_write())
    out = []
    for rid in writes:
        if rid == 0:
            continue
        name = ins.reg_name(rid)
        if name:
            out.append(name)
    return out


def _static_values(insns) -> List[dict]:
    """Forward-propagate adr/adrp(+add) constants; snapshot before each insn."""
    snapshots: List[dict] = []
    known: Dict[str, int] = {}
    for ins in insns:
        snapshots.append(dict(known))
        ops = ins.operands
        m = ins.mnemonic
        dst = _canon(ins.reg_name(ops[0].reg)) if ops and ops[0].type == A64.ARM64_OP_REG else None
        if m in ("adr", "adrp") and dst and len(ops) >= 2 and ops[1].type == A64.ARM64_OP_IMM:
            # Capstone reports the resolved address (pc+imm for adr, page+imm
            # for adrp) as op.imm.  This is what subsequent add/ldr use.
            known[dst] = ops[1].imm
        elif m == "add" and dst and len(ops) == 3 and \
                ops[1].type == A64.ARM64_OP_REG and ops[2].type == A64.ARM64_OP_IMM:
            src = _canon(ins.reg_name(ops[1].reg))
            if src == dst and dst in known:
                known[dst] += ops[2].imm
            else:
                known.pop(dst, None)
        else:
            for w in _writes(ins):
                c = _canon(w)
                if c:
                    known.pop(c, None)
    return snapshots


def _index_aliases(insns, j_ldr: int, idx_reg: str) -> set:
    """Follow `mov wIdx, wSrc` copies backwards to the compared operand."""
    aliases = {_canon(idx_reg)}
    for k in range(j_ldr - 1, max(-1, j_ldr - 12), -1):
        ins = insns[k]
        if ins.mnemonic not in ("mov", "movz", "movn") or len(ins.operands) != 2:
            continue
        dst, src = ins.operands
        if dst.type != A64.ARM64_OP_REG:
            continue
        d = _canon(ins.reg_name(dst.reg))
        if d not in aliases:
            continue
        if src.type == A64.ARM64_OP_REG:
            aliases.add(_canon(ins.reg_name(src.reg)))
        elif src.type == A64.ARM64_OP_IMM:
            aliases.add(None)  # constant index: no useful compare
    return aliases


def _bound_count(insns, j_ldr: int, idx_reg: str) -> Optional[int]:
    """Derive a conservative entry count from a nearby `cmp idx,#imm; b.<cond>`.

    Several compares on the same operand are possible (clang emits a second
    range into the same table); the largest valid upper bound is taken.
    """
    want = _index_aliases(insns, j_ldr, idx_reg)
    counts = []
    lo = max(0, j_ldr - MAX_LOOKBACK)
    for k in range(j_ldr - 1, lo - 1, -1):
        ins = insns[k]
        if ins.mnemonic not in ("cmp", "cmn", "subs", "adds"):
            continue
        ops = ins.operands
        if len(ops) < 2 or ops[0].type != A64.ARM64_OP_REG or \
                ops[1].type != A64.ARM64_OP_IMM:
            continue
        if _canon(ins.reg_name(ops[0].reg)) not in want:
            continue
        imm = ops[1].imm
        if ins.mnemonic == "cmn":
            continue
        if imm < 0 or imm > MAX_TABLE_ENTRIES:
            continue
        # clang may spill between the compare and its branch (e.g. the
        # `str x9,[sp,#8]` in FDE 0x31efb0).  Skip such instructions, but
        # stop if one overwrites the compared register: the bound no longer
        # applies to the table index.
        for t in range(k + 1, min(k + 7, j_ldr)):
            between = insns[t]
            if between.mnemonic in BRANCH_CONDS:
                # Only unsigned guards that route out-of-range flow away from
                # the table (b.hi) or take the table path (b.ls) are accepted.
                # Signed b.ge/b.hs would need a sign proof we do not have.
                if between.mnemonic in ("b.hi", "b.ls"):
                    counts.append(imm + 1)   # idx <= imm -> valid
                break
            if between.mnemonic == "nop":
                continue
            writes = {_canon(w) for w in _writes(between)}
            if writes & {"nzcv"} or want & writes:
                break                        # flags or index clobbered
        # A bounds branch must still have been found above, else counts is
        # empty and this candidate is rejected.
    if not counts:
        return None
    return max(counts)


def _table_kind(ins) -> Optional[Tuple[int, int]]:
    """Return (entry width, index scale) for a table-load instruction."""
    m = ins.mnemonic
    if m == "ldrb":
        return 1, 0
    if m == "ldrh":
        return 2, 1
    if m == "ldr":
        ops = ins.operands
        if len(ops) >= 4 and ops[0].type == A64.ARM64_OP_REG and \
                ins.reg_name(ops[0].reg).startswith("x"):
            return 8, 3                       # absolute address table
        return 4, 0
    return None


def _shift_of(ins) -> Optional[int]:
    """Shift amount of the final `add Rd,Rb,Ri,lsl #s` (or None)."""
    if ins.mnemonic != "add" or len(ins.operands) != 3:
        return None
    ops = ins.operands
    if ops[2].type != A64.ARM64_OP_REG:
        return None
    s = ops[2].shift
    if s.type != capstone.arm64.ARM64_SFT_LSL:
        return None
    return s.value


_SIGNED_EXT = {A64.ARM64_EXT_SXTB, A64.ARM64_EXT_SXTH,
               A64.ARM64_EXT_SXTW, A64.ARM64_EXT_SXTX}
_UNSIGNED_EXT = {A64.ARM64_EXT_INVALID, A64.ARM64_EXT_UXTB,
                 A64.ARM64_EXT_UXTH, A64.ARM64_EXT_UXTW, A64.ARM64_EXT_UXTX}


def _offset_ext(ins, width: int) -> Optional[int]:
    """Extension applied to the table value in `add xDst,xBase,wOff,<ext> #s`.

    Returns the extension id, or None for an unsupported/mismatched form.
    """
    if ins.mnemonic != "add" or len(ins.operands) != 3 or \
            ins.operands[2].type != A64.ARM64_OP_REG:
        return None
    ext = ins.operands[2].ext
    if ext not in _SIGNED_EXT | _UNSIGNED_EXT:
        return None
    # A byte/halfword unsigned extension cannot meaningfully consume a wider
    # table entry; fail closed rather than silently truncating offsets.
    if ext in (A64.ARM64_EXT_UXTB, A64.ARM64_EXT_SXTB) and width > 1:
        return None
    if ext in (A64.ARM64_EXT_UXTH, A64.ARM64_EXT_SXTH) and width > 2:
        return None
    return ext


def _as_offset(value: int, ext: int) -> int:
    """Interpret a decoded table entry with the add's register extension."""
    if ext in _UNSIGNED_EXT:
        return value
    bits = {A64.ARM64_EXT_SXTB: 8, A64.ARM64_EXT_SXTH: 16,
            A64.ARM64_EXT_SXTW: 32, A64.ARM64_EXT_SXTX: 64}[ext]
    sign = 1 << (bits - 1)
    return value - (1 << bits) if value & sign else value


# --------------------------------------------------------------------------- #
# Discovery
# --------------------------------------------------------------------------- #
def discover(so: str, fdes: Optional[Dict[int, int]] = None,
             segs=None, md=None,
             inst_index: Optional[Tuple[set, Dict[int, int]]] = None,
             rejections: Optional[List[dict]] = None) -> Dict[int, Switch]:
    """Recover all statically verifiable jump-table ``br`` sites.

    Returns ``{br_pc: Switch}``.  ``rejections`` optionally receives one row
    per candidate that failed validation (with a reason), for auditing.
    """
    if fdes is None:
        fdes = load_fdes(so)
    if segs is None:
        segs = T.load_segments(so)
    if inst_index is None:
        inst_index = build_inst_index(so, fdes, segs, md)
    inst_starts, fde_owner = inst_index
    if md is None:
        md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
        md.detail = True

    def reject(pc, reason, **extra):
        if rejections is not None:
            row = {"br": hex(pc), "reason": reason}
            row.update({k: (hex(v) if isinstance(v, int) else v)
                        for k, v in extra.items()})
            rejections.append(row)

    found: Dict[int, Switch] = {}
    for fn, n in sorted(fdes.items()):
        blob = T.bytes_at(segs, fn, n * 4)
        if blob is None:
            continue
        insns = list(md.disasm(blob, fn))
        if not insns:
            continue
        snaps = _static_values(insns)
        for j, ins in enumerate(insns):
            if ins.mnemonic != "br" or not ins.operands or \
                    ins.operands[0].type != A64.ARM64_OP_REG:
                continue
            dst = _canon(ins.reg_name(ins.operands[0].reg))
            pc = ins.address

            # --- shape B: absolute address table ---------------------------
            # `ldr xDst, [xTab, xIdx, lsl #3]` directly before `br xDst`.
            table = width = count = None
            base = None
            scale = 1
            pattern = ""
            offset_ext = 0
            j_ldr = j_idx = None
            idx_reg = None
            for k in range(j - 1, max(-1, j - MAX_BACKWARD_SCAN), -1):
                prev = insns[k]
                if prev.mnemonic != "ldr":
                    continue
                ops = prev.operands
                if len(ops) < 4 or ops[0].type != A64.ARM64_OP_REG or \
                        _canon(prev.reg_name(ops[0].reg)) != dst:
                    continue
                if ops[1].type != A64.ARM64_OP_MEM:
                    continue
                mem = ops[1].mem
                tab = _canon(prev.reg_name(mem.base))
                idx = _canon(prev.reg_name(mem.index)) if mem.index else None
                kind = _table_kind(prev)
                if kind is None or kind[0] != 8 or tab is None or idx is None:
                    continue
                tv = snaps[k].get(tab)
                if tv is None:
                    continue
                table, width, pattern = tv, 8, "absolute"
                scale = 8
                j_ldr, j_idx, idx_reg = k, mem.index, idx
                break

            # --- shape A: exact clang relative form ------------------------
            #   adr xTab, #rodata
            #   ldr{b|h} wOff, [xTab, xSub{, lsl #k}]
            #   adr xBase, #landing-pads
            #   add xDst, xBase, wOff, lsl #2      <- immediately before br
            #   br xDst
            # No displacement, no computed table address, no guessed count.
            if table is None:
                add_k = None
                # clang can schedule a couple of unrelated instructions
                # between the add and the br; keep the window short.
                for k in range(j - 1, max(-1, j - 8), -1):
                    prev = insns[k]
                    if prev.mnemonic == "add" and len(prev.operands) == 3 and \
                            prev.operands[0].type == A64.ARM64_OP_REG and \
                            _canon(prev.reg_name(prev.operands[0].reg)) == dst:
                        # The computed target must survive to the br.
                        if any(dst in {_canon(w) for w in _writes(insns[t])}
                               for t in range(k + 1, j)):
                            add_k = None
                        else:
                            add_k = k
                        break
                if add_k is None:
                    continue
                add = insns[add_k]
                sh = _shift_of(add)
                if sh not in (0, 1, 2, 3):
                    continue
                base_reg = _canon(add.reg_name(add.operands[1].reg)) \
                    if add.operands[1].type == A64.ARM64_OP_REG else None
                bv = snaps[add_k].get(base_reg) if base_reg else None
                if bv is None:
                    reject(pc, "no_static_base")
                    continue
                base = bv
                scale = 1 << sh
                idx = add.operands[2]
                if idx.type != A64.ARM64_OP_REG:
                    continue
                want = _canon(add.reg_name(idx.reg))
                for k in range(add_k - 1, max(-1, add_k - 6), -1):
                    prev = insns[k]
                    if prev.mnemonic not in ("ldrb", "ldrh", "ldr"):
                        continue
                    ops = prev.operands
                    if len(ops) < 2 or ops[0].type != A64.ARM64_OP_REG or \
                            _canon(prev.reg_name(ops[0].reg)) != want:
                        continue
                    if ops[1].type != A64.ARM64_OP_MEM:
                        continue
                    kind = _table_kind(prev)
                    mem = ops[1].mem
                    if kind is None or kind[0] == 8 or mem.index == 0 or \
                            mem.disp != 0:
                        continue                    # not a relative table load
                    shift = ops[1].shift
                    if not ((shift.type == A64.ARM64_SFT_LSL and
                             shift.value == kind[1]) or
                            (shift.type == 0 and kind[1] == 0 and
                             shift.value == 0)):
                        continue                    # index scale must match width
                    tab = _canon(prev.reg_name(mem.base)) if mem.base else None
                    if tab is None:
                        continue
                    tv = snaps[k].get(tab)
                    if tv is None:
                        continue
                    table, width, pattern = tv, kind[0], "offset"
                    j_ldr, j_idx, idx_reg = k, mem.index, prev.reg_name(mem.index)
                    break
                if table is None:
                    reject(pc, "no_static_table")
                    continue
                ext = _offset_ext(add, width)
                if ext is None:
                    reject(pc, "unsupported_offset_ext", table=table)
                    continue
                offset_ext = ext

            # A table load must be a register-offset load.
            if j_ldr is None or j_idx is None:
                reject(pc, "no_table_load")
                continue
            # Bounds: the compare operand is the 32-bit alias of the index
            # register (e.g. w8 for x8) used in the table load.
            if isinstance(j_idx, int):
                idx_reg = insns[j_ldr].reg_name(j_idx)
            count = _bound_count(insns, j_ldr, idx_reg or "")
            if count is None or count < 2 or count > MAX_TABLE_ENTRIES:
                reject(pc, "no_bounds", table=table, width=width)
                continue
            raw = T.bytes_at(segs, table, count * width)
            if raw is None or len(raw) != count * width:
                reject(pc, "table_not_file_backed", table=table, count=count)
                continue
            vals = []
            for i in range(count):
                if width == 1:
                    vals.append(raw[i])
                elif width == 2:
                    vals.append(struct.unpack_from("<H", raw, 2 * i)[0])
                elif width == 4:
                    vals.append(struct.unpack_from("<I", raw, 4 * i)[0])
                else:
                    vals.append(struct.unpack_from("<Q", raw, 8 * i)[0])
            if pattern == "absolute":
                targets = [v for v in vals]
            else:
                targets = [base + scale * _as_offset(v, offset_ext) for v in vals]
            # Validation: strict, whole-table acceptance.
            if any(t % 4 for t in targets):
                reject(pc, "unaligned_target", table=table)
                continue
            if any(t not in inst_starts for t in targets):
                reject(pc, "target_not_instruction_start", table=table)
                continue
            if any(t not in fde_owner for t in targets):
                reject(pc, "target_outside_fde", table=table)
                continue
            unique = tuple(sorted(set(targets)))
            if len(unique) < 2:
                reject(pc, "fewer_than_two_targets", table=table)
                continue
            local = tuple(t for t in unique if fn <= t < fn + 4 * n)
            conf = "high" if len(local) == len(unique) else "medium"
            sw = Switch(br=pc, owner=fn, table=table, width=width,
                        count=count, base=base, scale=scale, targets=unique,
                        pattern=pattern, confidence=conf,
                        offset_ext=offset_ext)
            object.__setattr__(sw, "_owner_insns", n)
            found[pc] = sw
    return found


def discover_islands(so: str, fdes: Dict[int, int], segs=None, md=None,
                     inst_index: Optional[Tuple[set, Dict[int, int]]] = None,
                     rejections: Optional[List[dict]] = None) -> Dict[int, Island]:
    """Find out-of-line islands jumped to from a FDE and rejoining it.

    Accepted only when a direct `b` in an FDE targets a non-FDE PC, the code at
    that PC is file-backed and disjoint from every FDE body, it contains no
    call/indirect branch, and its final direct `b` resumes at exactly the PC
    following the original branch (still inside that same FDE).
    """
    if segs is None:
        segs = T.load_segments(so)
    if inst_index is None:
        inst_index = build_inst_index(so, fdes, segs, md)
    _, fde_owner = inst_index
    if md is None:
        md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
        md.detail = True

    found: Dict[int, Island] = {}
    for fn, n in sorted(fdes.items()):
        blob = T.bytes_at(segs, fn, n * 4)
        if blob is None:
            continue
        insns = list(md.disasm(blob, fn))
        local = {i.address for i in insns}
        for br in insns:
            if br.mnemonic != "b" or len(br.operands) != 1 or \
                    br.operands[0].type != A64.ARM64_OP_IMM:
                continue
            entry = br.operands[0].imm
            if entry in local or entry in fde_owner:
                continue                     # normal local/tail branch
            raw = T.bytes_at(segs, entry, 8 * 4)
            if raw is None:
                continue
            island: List[object] = []
            rejoin = None
            for i in md.disasm(raw, entry):
                if i.address in fde_owner:
                    break
                island.append(i)
                if i.mnemonic == "b" and len(i.operands) == 1 and \
                        i.operands[0].type == A64.ARM64_OP_IMM:
                    rejoin = i.operands[0].imm
                    break
                if i.mnemonic in ("br", "blr", "ret") or i.mnemonic.startswith("b.") or \
                        i.mnemonic in ("cbz", "cbnz", "tbz", "tbnz"):
                    break                    # not a straight-line island
                if len(island) >= 8:
                    break
            if rejoin != br.address + 4 or rejoin not in local or \
                    not (2 <= len(island) <= 8):
                if rejections is not None and rejoin is not None:
                    rejections.append({"island_branch": hex(br.address),
                                       "entry": hex(entry),
                                       "rejoin": hex(rejoin),
                                       "reason": "rejoin_not_next_pc"})
                continue
            found[br.address] = Island(branch=br.address, owner=fn,
                                       entry=entry, insns=tuple(island),
                                       rejoin=rejoin)
    return found


def manifest_report(switches: Dict[int, Switch],
                    islands: Optional[Dict[int, Island]] = None,
                    rejections: Optional[List[dict]] = None) -> dict:
    """JSON-friendly summary for scene_manifest.json / scratch validation."""
    by_conf = Counter(s.confidence for s in switches.values())
    by_pattern = Counter(s.pattern for s in switches.values())
    local_targets = sum(len(s.local) for s in switches.values())
    return {
        "generator": "wasm_translator/scene_switches.py",
        "method": "static ELF .eh_frame + Capstone jump-table pattern recovery",
        "switches": len(switches),
        "islands": len(islands or {}),
        "local_switch_sites": sum(1 for s in switches.values() if s.local),
        "distinct_local_targets": local_targets,
        "by_confidence": dict(by_conf),
        "by_pattern": dict(by_pattern),
        "rows": [switches[k].as_row() for k in sorted(switches)],
        "island_rows": [(islands or {})[k].as_row() for k in sorted(islands or {})],
        "rejections": rejections or [],
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--so", default="../web/engine/libpayback2.so")
    ap.add_argument("--json", help="write full report as JSON")
    a = ap.parse_args(argv)
    rej: List[dict] = []
    fdes = load_fdes(a.so)
    segs = T.load_segments(a.so)
    idx = build_inst_index(a.so, fdes, segs)
    switches = discover(a.so, fdes=fdes, segs=segs, inst_index=idx,
                        rejections=rej)
    islands = discover_islands(a.so, fdes=fdes, segs=segs, inst_index=idx,
                               rejections=rej)
    rep = manifest_report(switches, islands, rej)
    print(f"switches: {rep['switches']} sites, "
          f"{rep['local_switch_sites']} with local targets, "
          f"{rep['distinct_local_targets']} distinct local targets, "
          f"{rep['islands']} islands; {len(rej)} rejected candidates")
    for isl in sorted(islands.values(), key=lambda x: x.branch):
        print(f"  island {isl.branch:#x} -> {isl.entry:#x} rejoin {isl.rejoin:#x}")
    for s in sorted(switches.values(), key=lambda x: x.br):
        print(f"  {s.br:#x} owner {s.owner:#x} conf={s.confidence} "
              f"{s.pattern} table={s.table:#x} w={s.width} n={s.count} "
              f"targets={len(s.targets)} local={len(s.local)}")
    if a.json:
        with open(a.json, "w") as f:
            json.dump(rep, f, indent=2, sort_keys=True)
        print("wrote", a.json)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
