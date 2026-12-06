#!/usr/bin/env python3
"""CFG-based AArch64 -> WASM translator.

Unlike translate.py (one forward/backward branch per range), this lowers every
local branch to a WASM `br_table` state machine:

    pc = entry
    loop
      block N-1 ... block 0
        br_table [b0..bN-1, exit] pc
      end
      code(b1); br loop
      ...
    end

Each block's code sets `pc` on a taken branch (or to the sequential successor)
and branches back to the loop head.  This handles arbitrary control flow.
"""

# --- watched-address counters (probe builds only) -------------------------
# PB_CFG_WATCH="0xedd14,0x133a40" maps each address to a u32 counter at
# 0x06060000 + i*8 so a probe can read cumulative hit counts after a match.
_WATCH_SLOTS = {}
_watch_env = __import__("os").environ.get("PB_CFG_WATCH")
if _watch_env:
    for _i, _a in enumerate(x for x in _watch_env.split(",") if x.strip()):
        _WATCH_SLOTS[int(_a, 16)] = _i  # ordinal; G_WATCH_BASE added at use

# PB_CFG_INDWATCH="0xaddr,..." counts how often the guest-address dispatcher is
# entered with that exact target - i.e. reaches a function through `br`/`blr`
# (indirect dispatch) rather than a direct `bl`.  This is the only way to tell
# "dead in the original" from "reached by dispatch we cannot see statically".
_INDWATCH_SLOTS = {}
_ind_env = __import__("os").environ.get("PB_CFG_INDWATCH")
if _ind_env:
    for _i, _a in enumerate(x for x in _ind_env.split(",") if x.strip()):
        _INDWATCH_SLOTS[int(_a, 16)] = _i

import argparse
import os
import re
import struct
import capstone
import json

import translate as T


def _env_flag(name):
    """Parse an opt-in flag without treating PB_CFG_*=0 as enabled."""
    return os.environ.get(name, "").strip().lower() in {"1", "true", "yes", "on"}


_FIX_FLIP = _env_flag("PB_CFG_FIX_FLIP")  # experimental: see AUDIO_INPUT_COMPLETION.md
# PB_CFG_COVER=1: per-function call counters in exported wasm i64 globals (cov_<hex>).
# Guest memory cannot hold counters - the engine rewrites every page it touches - so the
# counters live in globals and JS reads them through the export table.
_COVER = _env_flag("PB_CFG_COVER")
# Bisect knob: only instrument functions at least this many instructions long.
# 0 = every function. Lets us separate the per-entry increment cost from
# globals-section growth without touching anything else.
_COVER_MIN = int(os.environ.get("PB_CFG_COVER_MIN", "0"))
_COVER_OUT = os.environ.get("PB_CFG_COVER_OUT")


def _uleb_read(b, i):
    v = 0
    sh = 0
    while True:
        x = b[i]
        i += 1
        v |= (x & 0x7F) << sh
        if not (x & 0x80):
            return v, i
        sh += 7


def _prepend_increment(body, gi):
    """Insert `global.get gi; i64.const 1; i64.add; global.set gi` after the local
    declarations.  The body carries its own uLeb size prefix (build_cfg_body returns
    uLeb(len)+body), so the size must be rewritten after the insert."""
    b = bytes(body)
    size, i = _uleb_read(b, 0)
    body_start = i
    n, i = _uleb_read(b, i)                 # run count
    for _ in range(n):
        _, i = _uleb_read(b, i)             # locals in this run
        i += 1                              # valtype
    inc = bytes([0x23]) + T.uLeb(gi) + bytes([0x42, 0x01, 0x7c, 0x24]) + T.uLeb(gi)
    payload = b[body_start:i] + inc + b[i:]
    assert len(payload) == size + len(inc), (len(payload), size, len(inc))
    return T.uLeb(len(payload)) + payload


BRANCH_MN = {"b", "cbz", "cbnz", "tbz", "tbnz", "ret", "br", "blr"}

# Optional --preserve-state mode.  The host `env.host_call` implementation is a
# JS function that re-enters WASM helpers sharing our exported globals, so an
# indirect call can clobber GPRs, FP/SIMD registers, flags and SP.  We spill
# every exported global into dedicated wasm locals around each host call.
# Local layout (the first 10 locals are the function ABI, see build_cfg_body):
#   g0..g31  -> 10..41   (i64; g31 is SP)
#   flags    -> 42..45   (i64; N/Z/C/V at globals 64..67)
#   s0..s31  -> 46..77   (f32)
#   v0..v31  -> 78..109  (v128)
GPR_LOC, FLAG_LOC, FP_LOC, VEC_LOC = 10, 42, 46, 78

# Runtime-visible diagnostics for the guest-address dispatcher (see below).
# They are appended after the original 100 globals so existing exporters keep
# their indices (g0..31, s0..31, flags64..67, v0..31).
G_LAST_UNKNOWN, G_UNKNOWN_COUNT, G_TRAP_PC = 100, 101, 102
G_TLS_BASE, G_SLICE_BUDGET, G_GUEST_PC = 103, 104, 105
G_WATCH_BASE = 106  # PB_CFG_WATCH counters: one exported i64 global per address
BLOCK_QUANTUM = 1024


def save_state():
    """WASM code: spill all exported globals into locals."""
    out = bytearray()
    for i in range(32):                       # g0..g31 (includes SP = g31)
        out += T.reg_get(i) + bytes([0x21]) + T.uLeb(GPR_LOC + i)
    for i in range(4):                        # N/Z/C/V
        out += T.reg_get(64 + i) + bytes([0x21]) + T.uLeb(FLAG_LOC + i)
    for i in range(32):                       # s0..s31
        out += T.reg_get(32 + i) + bytes([0x21]) + T.uLeb(FP_LOC + i)
    for i in range(32):                       # v0..v31
        out += T.vget(i) + bytes([0x21]) + T.uLeb(VEC_LOC + i)
    return bytes(out)


def restore_state(native=False):
    """WASM code: reload globals after a call.

    native=True keeps X0 plus S0/V0 (D0 shares X0's global), so a locally
    compiled callee returning float/SIMD values is visible to its caller.
    The legacy host-call ABI keeps only X0 and restores every FP/vector global.
    """
    out = bytearray()
    for i in range(1, 32):                    # skip X0: it holds the result
        out += bytes([0x20]) + T.uLeb(GPR_LOC + i) + T.reg_set(i)
    for i in range(4):
        out += bytes([0x20]) + T.uLeb(FLAG_LOC + i) + T.reg_set(64 + i)
    for i in range(1 if native else 0, 32):
        out += bytes([0x20]) + T.uLeb(FP_LOC + i) + T.reg_set(32 + i)
    for i in range(1 if native else 0, 32):
        out += bytes([0x20]) + T.uLeb(VEC_LOC + i) + T.vset(i)
    return bytes(out)


def host_call_code(target_code, callee=None, with_target=False):
    """WASM code: call `callee` (default env.host_call) with target + X0..X7.

    `callee` is a WASM function index.  Index 0 is the imported host_call;
    larger indices are either a translated function (direct internal call) or
    the generated guest-address dispatcher.  In every case the result is left
    in X0, matching the old host_call ABI exactly.
    """
    out = bytearray()
    # env.host_call / the dispatcher take (addr, x0..x7); a compiled guest
    # function takes only (x0..x7) — passing the guest address there is invalid.
    if callee in (None, 0) or with_target:
        out += target_code
    for i in range(8):
        out += T.reg_get(i)
    out += bytes([0x10]) + T.uLeb(0 if callee is None else callee) + bytes([0x24, 0])
    return bytes(out)


def call_with_state(target_code, callee, preserve_state, with_target=False):
    """Spill globals, invoke `callee`, restore them, keep native results.

    callee 0 / None is the imported host shim (legacy X0-only result ABI);
    any WASM function index is a compiled guest call (X0+S0+V0 results).
    """
    out = bytearray()
    native = callee not in (None, 0)
    # A compiled callee follows the AArch64 ABI itself: it preserves the
    # registers it needs.  Spilling/restoring X1..X31, NZCV and V1.. here
    # clobbers its native results (notably S0/V0) and was a legacy bug.
    if preserve_state and not native:
        out += save_state()
    out += host_call_code(target_code, callee, with_target)
    if preserve_state and not native:
        out += restore_state()
    return bytes(out)


def is_local_branch(ins, start, end):
    m = ins.mnemonic
    if m not in BRANCH_MN and not m.startswith("b."):
        return False
    if m in ("ret", "br", "blr"):
        return True
    return bool(ins.operands and ins.operands[-1].type == capstone.arm64.ARM64_OP_IMM
                and start <= ins.operands[-1].imm < end)


def taken_condition(ins):
    """i32 expression for a conditional branch being taken."""
    m = ins.mnemonic
    ops = [ins.reg_name(o.reg) if o.type == capstone.arm64.ARM64_OP_REG else
           ("#" + hex(o.imm) if o.type == capstone.arm64.ARM64_OP_IMM else "")
           for o in ins.operands]
    if m in ("cbz", "cbnz"):
        reg = ops[0].strip()
        # W registers are 32-bit (i32.eqz), X registers need a real i64.eqz;
        # wrapping X to i32 made values such as 0x1_00000000 look zero.
        if reg.startswith("w"):
            c = T.reg_get(T.reg_id(reg)) + bytes([T.I32_WRAP, 0x45])
        else:
            c = T.reg_get(T.reg_id(reg)) + bytes([0x50])  # i64.eqz
        return c + (bytes([0x45]) if m == "cbnz" else b"")
    if m in ("tbz", "tbnz"):
        bit = int(ops[1].replace("#", ""), 0)
        c = (T.reg_get(T.reg_id(ops[0].strip())) + T.i64const(bit) +
             bytes([T.I64_SHR_U]) + T.i64const(1) +
             bytes([T.I64_AND, T.I32_WRAP]))
        return c + (bytes([0x45]) if m == "tbz" else b"")
    if m.startswith("b."):
        return T.cond_i32(m[2:])
    return None


def build_cfg_body(insns, warnings, preserve_state=False, external_calls=None,
                   translated=None, internal_calls=False, dispatch_index=None,
                   trap_unsupported=False, scene_abi=False, yield_import=False,
                   switches=None, islands=None):
    """Lower one range as a CFG state machine.

    translated     {guest address: wasm function index} for direct calls
    internal_calls route non-local indirect calls through the dispatcher
                   instead of assuming the host supplies a shim per address
    dispatch_index function index of the generated guest-address dispatcher
    switches       {br pc: scene_switches.Switch} proven jump-table targets
    islands        {branch pc: scene_switches.Island} out-of-line rejoin blocks

    Locality is decided by real ``addr_index`` membership (after islands are
    appended), not by a contiguous [start, end) range check.  Island entries
    are marked disjoint so no block can fall through into one implicitly.
    """
    start = insns[0].address
    end = start + len(insns) * 4
    addr_index = {ins.address: i for i, ins in enumerate(insns)}

    # Append out-of-line islands as disjoint blocks, keeping source PCs.
    disjoint_starts = set()
    if islands:
        work = list(insns)
        for br_pc in sorted(islands):
            isl = islands[br_pc]
            if br_pc not in addr_index or not isl.insns or \
                    isl.rejoin not in addr_index:
                continue
            entry = len(work)
            for ins in isl.insns:
                if ins.address in addr_index:
                    continue
                addr_index[ins.address] = len(work)
                work.append(ins)
            if len(work) > entry:
                disjoint_starts.add(entry)
        insns = work

    def is_local(ins):
        m = ins.mnemonic
        if m not in BRANCH_MN and not m.startswith("b."):
            return False
        if m in ("ret", "br", "blr"):
            return True
        return bool(ins.operands and ins.operands[-1].type == capstone.arm64.ARM64_OP_IMM
                    and ins.operands[-1].imm in addr_index)

    # Block starts: entry, every local branch target, and the fall-through
    # instruction after each branch (except into a disjoint island).
    starts = {0}
    for i, ins in enumerate(insns):
        if switches and ins.mnemonic == "br" and ins.address in switches:
            for tgt in switches[ins.address].local_targets(start, end):
                j = addr_index.get(tgt)
                if j is not None:
                    starts.add(j)
        scene_branch = scene_abi and (ins.mnemonic in BRANCH_MN or
                                      ins.mnemonic.startswith("b."))
        if not is_local(ins) and not scene_branch:
            continue
        if ins.mnemonic in ("ret", "br", "blr"):
            if scene_abi and i + 1 < len(insns) and ins.mnemonic in ("ret", "br"):
                starts.add(i + 1)   # tail transfer/return does not fall through
            continue
        j = addr_index.get(ins.operands[-1].imm)   # real membership
        if j is not None:
            starts.add(j)
        if i + 1 < len(insns) and (i + 1) not in disjoint_starts:
            starts.add(i + 1)
    ordered = sorted(starts)
    block_of = {idx: n for n, idx in enumerate(ordered)}
    nblocks = len(ordered)
    exit_idx = nblocks  # pc value that exits the loop

    def fallthrough(idx):
        nxt = idx + 1
        return block_of.get(nxt, exit_idx) if nxt not in disjoint_starts else exit_idx

    def block_for_address(addr):
        if addr in addr_index:
            return block_of.get(addr_index[addr], exit_idx)
        return exit_idx

    def callee_for(addr):
        """Function index to use for a guest call target."""
        if translated and addr in translated:
            return translated[addr]
        return dispatch_index if internal_calls else None

    def branch_code(ins, idx):
        m = ins.mnemonic
        if m == "ret":
            return T.i32const(exit_idx) + bytes([0x21, 9])
        if m == "br" and switches and ins.address in switches:
            # Statically proven jump table: in-range targets become local CFG
            # blocks; anything else keeps targeted dispatch through the
            # existing guest-address dispatcher (no cross-FDE inlining).
            sw = switches[ins.address]
            reg_code = T.reg_get(T.reg_id(ins.reg_name(ins.operands[0].reg)))
            out = bytearray()
            emitted = 0
            for t in sw.local_targets(start, end):
                j = addr_index.get(t)
                if j is None:
                    continue                # not a real instruction start here
                out += (reg_code + T.i64const(t) + bytes([0x51, 0x04, 0x40]) +
                        T.i32const(block_of[j]) + bytes([0x21, 9, 0x05]))
                emitted += 1
            c = callee_for(None)
            out += call_with_state(reg_code, c, preserve_state,
                                   with_target=(c == dispatch_index))
            out += T.i32const(exit_idx) + bytes([0x21, 9])
            out += bytes([0x0b]) * emitted    # one end per emitted `if`
            return bytes(out)
        if m in ("br", "blr"):
            ops = [ins.reg_name(o.reg) if o.type == capstone.arm64.ARM64_OP_REG else ""
                   for o in ins.operands]
            # Capture the target before X30 is overwritten (matters for `blr x30`).
            target_code = T.reg_get(T.reg_id(ops[0])) if ops else T.i64const(0)
            out = bytearray()
            if scene_abi and m == "blr":  # `br` does not write LR
                out += target_code + bytes([0x21, 8])          # target -> scratch
                out += T.i64const(ins.address + 4) + bytes([0x24]) + T.uLeb(30)
                target_code = bytes([0x20, 8])
            if _INDWATCH_SLOTS:
                _mn = G_INDWATCH_BASE + len(_INDWATCH_SLOTS) + 3
                _mx = _mn + 1
                # min (0 = unset): if (min == 0 || t < min) min = t
                out += target_code + bytes([0x21, 8])
                out += (bytes([0x23]) + T.uLeb(_mn) + bytes([0x50, 0x04, 0x40]) +
                        bytes([0x20, 8, 0x24]) + T.uLeb(_mn) + bytes([0x0b]))
                out += (bytes([0x20, 8]) + bytes([0x23]) + T.uLeb(_mn) +
                        bytes([0x55]) + bytes([0x04, 0x40]) +
                        bytes([0x20, 8, 0x24]) + T.uLeb(_mn) + bytes([0x0b]))
                # max
                out += (bytes([0x20, 8]) + bytes([0x23]) + T.uLeb(_mx) +
                        bytes([0x55]) + bytes([0x04, 0x40]) +
                        bytes([0x20, 8, 0x24]) + T.uLeb(_mx) + bytes([0x0b]))
                # Capture at the EMISSION SITE: target_code is the real guest target
                # here (before the call clobbers it). The dispatcher's own local 0 does
                # NOT hold it after argument shuffling - measured, see indwatch.md D10d.
                for _wa, _wi in sorted(_INDWATCH_SLOTS.items()):
                    _wg = G_INDWATCH_BASE + _wi
                    out += target_code + T.i64const(_wa) + bytes([0x51, 0x04, 0x40])
                    out += (bytes([0x23]) + T.uLeb(_wg) + T.i64const(1) +
                            bytes([0x7c, 0x24]) + T.uLeb(_wg))
                    out += bytes([0x0b])
                out += target_code + bytes([0x21, 8])          # keep target for the call
                target_code = bytes([0x20, 8])
            c = callee_for(None)
            out += call_with_state(target_code, c, preserve_state,
                                   with_target=(c == dispatch_index))
            # `br` is a tail transfer, not a call that may fall through.
            nxt = exit_idx if m == "br" else fallthrough(idx)
            out += T.i32const(nxt) + bytes([0x21, 9])
            return bytes(out)
        target = ins.operands[-1].imm
        tgt_idx = block_for_address(target)
        nxt_idx = fallthrough(idx)
        cond = taken_condition(ins)
        if tgt_idx == exit_idx and (internal_calls or scene_abi):
            # Tail call outside this range.  The legacy lowering returned 0;
            # scene ABI routes it through the same dispatcher as bl.
            c = callee_for(target)
            call = call_with_state(T.i64const(target), c, preserve_state,
                                   with_target=(c == dispatch_index))
            if cond is None:
                out = bytearray(call)
                out += T.i32const(exit_idx) + bytes([0x21, 9])
                return bytes(out)
            out = bytearray(cond + bytes([0x04, 0x40]) + call +
                            T.i32const(exit_idx) + bytes([0x21, 9, 0x05]) +
                            T.i32const(nxt_idx) + bytes([0x21, 9, 0x0b]))
            return bytes(out)
        if cond is None:  # unconditional b
            return T.i32const(tgt_idx) + bytes([0x21, 9])
        # if (cond) pc = target; else pc = fallthrough
        return (cond + bytes([0x04, 0x40]) +
                T.i32const(tgt_idx) + bytes([0x21, 9, 0x05]) +
                T.i32const(nxt_idx) + bytes([0x21, 9, 0x0b]))

    # Code for each block: all non-branch instructions, then pc/branch setup.
    block_code = {}
    for b, idx in enumerate(ordered):
        end_idx = ordered[b + 1] if b + 1 < nblocks else len(insns)
        out = bytearray()
        last_branch = False
        for j in range(idx, end_idx):
            ins = insns[j]
            if _FIX_FLIP and ins.address == 0x130ae4:
                # EXPERIMENT (PB_CFG_FIX_FLIP): drop the `sub x13,x14,x13` that turns ctr
                # into 1-ctr, so the fill writes the ACTIVE bank half the pump renders.
                continue
            if _WATCH_SLOTS and ins.address in _WATCH_SLOTS:
                # Cumulative per-address counters (opt-in, PB_CFG_WATCH=0x..,0x..).
                # Counted in an exported wasm GLOBAL, not guest memory: every page
                # of the guest address space gets rewritten during a match (measured
                # - a magic word at 0x17fff000, 0x14000000, 0x10000000 and 0x08000000
                # is clobbered within 10 s, and impossible control addresses read
                # back as -1), so any in-guest counter reports garbage.  The PC ring
                # also only holds the last 16384 instructions, i.e. milliseconds of a
                # multi-minute match, and cannot catch a one-shot call.
                gi = G_WATCH_BASE + 6 * _WATCH_SLOTS[ins.address]
                out += (bytes([0x23]) + T.uLeb(gi) + bytes([0x42, 0x01, 0x7c]) +
                        bytes([0x24]) + T.uLeb(gi))  # count += 1
                # capture the caller (x30/lr) and the first argument (x0): guest
                # x0..x31 are exported globals g0..g31, so this touches no memory
                out += (bytes([0x23, 30]) + bytes([0x24]) + T.uLeb(gi + 1))
                out += (bytes([0x23, 0]) + bytes([0x24]) + T.uLeb(gi + 2))
                out += (bytes([0x23, 8]) + bytes([0x24]) + T.uLeb(gi + 3))
                out += (bytes([0x23, 14]) + bytes([0x24]) + T.uLeb(gi + 4))
                out += (bytes([0x23, 25]) + bytes([0x24]) + T.uLeb(gi + 5))
            if _env_flag("PB_CFG_PCRING"):
                # Opt-in per-instruction PC ring for probe builds only.  The
                # single `guest_pc` global keeps just the last instruction, which
                # cannot catch a one-shot call that happens between rAF samples;
                # a ring can.  Layout (guest memory, fixed pages):
                #   0x06030008  u32  write index (monotonic)
                #   0x06040000  u32[16384]  ring of guest instruction addresses
                # Costly by design - this is a diagnostic build, never a shipped
                # artifact.  Index 0x06030008 sits inside the legacy trace page so
                # nothing else in the image claims it.
                out += (bytes([0x41]) + T.sLeb(0x06030008) + bytes([0x41]) + T.sLeb(0x06030008) +
                        bytes([0x28, 0x02, 0x00, 0x41, 0x01, 0x6a, 0x36, 0x02, 0x00]))
                out += (bytes([0x41]) + T.sLeb(0x06030008) + bytes([0x28, 0x02, 0x00]) +
                        bytes([0x41]) + T.sLeb(0x3fff) + bytes([0x71]) +
                        bytes([0x41, 0x02, 0x74]) +
                        bytes([0x41]) + T.sLeb(0x06040000) + bytes([0x6a]) +
                        bytes([0x41]) + T.sLeb(ins.address) + bytes([0x36, 0x02, 0x00]))
            if _env_flag("PB_CFG_TRACE"):
                if scene_abi:
                    out += (T.i64const(ins.address) + bytes([0x24]) +
                            T.uLeb(G_GUEST_PC))  # per-instance exported global
                else:
                    out += (bytes([0x41]) + T.sLeb(0x06030000) + T.i64const(ins.address) +
                            bytes([0x37, 0x03, 0x00]))
            if ins.mnemonic == "bl" and ins.operands and \
                    ins.operands[0].type == capstone.arm64.ARM64_OP_IMM and \
                    (preserve_state or internal_calls):
                # translate.py lowers a direct `bl` to a host_call; intercept it
                # so the state save/restore and the internal-call dispatch both
                # apply to every call site.
                target = ins.operands[0].imm
                if scene_abi:
                    out += T.i64const(ins.address + 4) + bytes([0x24]) + T.uLeb(30)
                c = callee_for(target)
                out += call_with_state(T.i64const(target), c, preserve_state,
                                       with_target=(c == dispatch_index))
                last_branch = False
            elif (is_local(ins) or
                  ins.mnemonic in ("ret", "br", "blr") or
                  (scene_abi and (ins.mnemonic in BRANCH_MN or
                                  ins.mnemonic.startswith("b.")))):
                out += branch_code(ins, j)
                last_branch = True
            else:
                T.SKIP_BRANCH_ADDRS = set()
                before = len(warnings)
                try:
                    out += T.translate_insn(ins, warnings)
                except Exception as exc:
                    warnings.append((ins.address, ins.mnemonic + " " + ins.op_str, str(exc)))
                if trap_unsupported and len(warnings) > before:
                    # Never silently skip an instruction: record its guest PC
                    # in an exported global and trap so the driver can report it.
                    out += (T.i64const(ins.address) + bytes([0x24]) +
                            T.uLeb(G_TRAP_PC) + bytes([0x00]))
                last_branch = False
        if not last_branch:
            nxt = (block_of.get(end_idx, exit_idx)
                   if end_idx not in disjoint_starts else exit_idx)
            out += T.i32const(nxt) + bytes([0x21, 9])
        if yield_import:
            # Safe cut point: every CFG block boundary.  The scheduler owns the
            # budget global; env.yield (import 1) may suspend via JSPI.
            out += (bytes([0x23]) + T.uLeb(G_SLICE_BUDGET) + bytes([0x41, 0x01, 0x6b, 0x24]) +
                    T.uLeb(G_SLICE_BUDGET))
            # Zero-only fallback.  env.yield may suspend while the scheduler
            # replenishes slice_budget (scene_threads.yieldPromise sets it to
            # opts.quantum).  Re-check after the call: seed the legacy
            # BLOCK_QUANTUM only when nobody -- scheduler or reentrant guest --
            # supplied a nonzero budget.  Plain/non-JSPI hosts, zero-quantum
            # schedulers and generic translator callers keep the old fallback.
            out += (bytes([0x23]) + T.uLeb(G_SLICE_BUDGET) + bytes([0x45, 0x04, 0x40]) +
                    bytes([0x10, 0x01]) +
                    bytes([0x23]) + T.uLeb(G_SLICE_BUDGET) + bytes([0x45, 0x04, 0x40]) +
                    T.i32const(BLOCK_QUANTUM) +
                    bytes([0x24]) + T.uLeb(G_SLICE_BUDGET) + bytes([0x0b, 0x0b]))
        out += bytes([0x0c]) + T.uLeb(nblocks - b - 1)  # br to loop header
        block_code[b] = bytes(out)

    # Emit nested blocks, then each block's tail code at the right depth.
    code = bytearray()
    for i in range(8):
        code += bytes([0x20]) + T.uLeb(i) + T.reg_set(i)
    code += bytes([0x41, 0])  # i32.const 0 -> local 9 (pc)
    code += bytes([0x21, 9])
    code += bytes([0x02, 0x40])  # outer exit block (void)
    code += bytes([0x03, 0x40])  # loop
    for n in reversed(range(nblocks)):
        code += bytes([0x02, 0x40])  # block
    # Inside block 0 the loop is at depth nblocks; exiting the loop needs nblocks+1.
    table = [T.uLeb(i) for i in range(nblocks)] + [T.uLeb(exit_idx + 1)]
    code += bytes([0x20, 9])  # local.get 9
    code += bytes([0x0e]) + T.uLeb(len(table)) + b"".join(table) + T.uLeb(exit_idx + 1)
    for b in range(nblocks):
        code += bytes([0x0b])  # end of block b; br_table target lands here
        code += block_code[b]
    code += bytes([0x0b])  # end loop
    code += bytes([0x0b])  # end outer exit block
    code += T.reg_get(0) + bytes([0x0b])

    # two locals: i64 scratch at 8, i32 pc at 9; in preserve mode also the
    # spill slots for all globals (36 i64 + 32 f32 + 32 v128).
    if preserve_state:
        locals_vec = (T.uLeb(5) + T.uLeb(1) + b"\x7e" + T.uLeb(1) + b"\x7f" +
                      T.uLeb(36) + b"\x7e" + T.uLeb(32) + b"\x7d" +
                      T.uLeb(32) + b"\x7b")
    else:
        locals_vec = T.uLeb(2) + T.uLeb(1) + b"\x7e" + T.uLeb(1) + b"\x7f"
    body = locals_vec + bytes(code)
    return T.uLeb(len(body)) + body, nblocks


G_INDWATCH_BASE = 1200  # PB_CFG_INDWATCH counters (one i64 global each)


def _indwatch_prologue():
    """WASM: count every dispatcher entry, then per-target hits.

    The total is the positive control: without it a zero per-target count is
    indistinguishable from "the dispatcher was never entered".
    """
    out = bytearray()
    _tg = G_INDWATCH_BASE + len(_INDWATCH_SLOTS)   # dedicated total slot
    out += bytes([0x23]) + T.uLeb(_tg) + T.i64const(1) + bytes([0x7c, 0x24]) + T.uLeb(_tg)
    _tf, _tl = _tg + 1, _tg + 2                  # first / last target seen
    out += (bytes([0x23]) + T.uLeb(_tf) + bytes([0x50]) +          # first == 0 ?
            bytes([0x04, 0x40]) + bytes([0x20, 0, 0x24]) + T.uLeb(_tf) + bytes([0x0b]))
    out += bytes([0x20, 0, 0x24]) + T.uLeb(_tl)
    for addr, i in sorted(_INDWATCH_SLOTS.items()):
        gi = G_INDWATCH_BASE + i
        out += bytes([0x20, 0]) + T.i64const(addr) + bytes([0x51])   # addr == target
        out += bytes([0x04, 0x40])                                   # if
        out += (bytes([0x23]) + T.uLeb(gi) + T.i64const(1) +
                bytes([0x7c, 0x24]) + T.uLeb(gi))                    # counter += 1
        out += bytes([0x0b])                                         # end if
    return bytes(out)


def build_dispatch_body(entries):
    """dispatch(addr, x0..x7) -> i64: table-driven guest call router.

    The single imported env.host_call keeps its original (addr, x0..x7) ABI;
    the dispatcher handles translated targets locally and only falls back to
    the host for genuinely external PLT/JNI addresses.  Unknown targets are
    recorded in globals 100/101 so the runtime can report them deterministically.
    """
    out = bytearray()
    for i in range(8):                     # x0..x7 = incoming args
        out += bytes([0x20]) + T.uLeb(i + 1) + T.reg_set(i)
    if _INDWATCH_SLOTS:
        out += _indwatch_prologue()
    out += bytes([0x02, 0x40])             # block (common return point)
    for addr, fidx in entries:
        out += bytes([0x20, 0]) + T.i64const(addr) + bytes([0x51])  # addr == entry
        out += bytes([0x04, 0x40])         # if
        for i in range(8):                 # translated functions take x0..x7
            out += bytes([0x20]) + T.uLeb(i + 1)
        out += bytes([0x10]) + T.uLeb(fidx) + bytes([0x24, 0])      # call f; x0 = result
        out += bytes([0x0c, 0x01])         # br 1 -> exit block
        out += bytes([0x0b])               # end if
    out += bytes([0x20, 0]) + bytes([0x24]) + T.uLeb(G_LAST_UNKNOWN)
    out += (bytes([0x23]) + T.uLeb(G_UNKNOWN_COUNT) + T.i64const(1) +
            bytes([0x7c, 0x24]) + T.uLeb(G_UNKNOWN_COUNT))
    out += bytes([0x20, 0])
    for i in range(8):
        out += bytes([0x20]) + T.uLeb(i + 1)
    out += bytes([0x10, 0x00, 0x24, 0])    # host_call(addr, x0..x7)
    out += bytes([0x0b])                   # end block
    out += T.reg_get(0) + bytes([T.END])
    body = T.uLeb(0) + bytes(out)
    return T.uLeb(len(body)) + body


def build_dense_dispatch_body(n):
    """dispatch(addr, x0..x7) -> i64 using a binary search over a data table.

    Addresses live in a sorted little-endian u64 array at DISPATCH_TABLE_BASE;
    the funcref table is filled in the same order.  This scales to thousands of
    functions (the linear if-chain does not).
    """
    lo, hi, mid = 9, 10, 11          # locals after the 9 i64 params
    out = bytearray()
    for i in range(8):
        out += bytes([0x20]) + T.uLeb(i + 1) + T.reg_set(i)  # x0..x7 = args
    if _INDWATCH_SLOTS:
        out += _indwatch_prologue()
    out += bytes([0x41, 0]) + bytes([0x21]) + T.uLeb(lo)    # lo = 0
    out += bytes([0x41]) + T.sLeb(n) + bytes([0x21]) + T.uLeb(hi)
    out += bytes([0x02, 0x40]) + bytes([0x03, 0x40])        # block + loop
    out += (bytes([0x20, lo, 0x20, hi, 0x4f]) + bytes([0x0d, 0x01]))  # lo>=hi -> exit
    out += (bytes([0x20, lo, 0x20, hi, 0x6a, 0x41, 0x01, 0x76]) +
            bytes([0x21, mid]))                             # mid=(lo+hi)>>1
    out += (bytes([0x41]) + T.sLeb(DISPATCH_TABLE_BASE & 0x7fffffff) +
            bytes([0x20, mid, 0x41, 0x08, 0x6c, 0x6a, 0x29]) + T.uLeb(3) + T.uLeb(0))
    out += bytes([0x20, 0, 0x54]) + bytes([0x04, 0x40])     # table[mid] < addr
    out += bytes([0x20, mid, 0x41, 0x01, 0x6a, 0x21, lo])  # lo = mid+1
    out += bytes([0x05, 0x20, mid, 0x21, hi, 0x0b])         # else hi = mid
    out += bytes([0x0c, 0x00, 0x0b, 0x0b])                  # br loop; end loop; end block
    out += bytes([0x20, lo, 0x21, mid])                     # mid = final lo
    # found? (lo < n and table[lo] == addr)
    out += bytes([0x20, lo, 0x41]) + T.sLeb(n) + bytes([0x49]) + bytes([0x04, 0x40])
    out += (bytes([0x41]) + T.sLeb(DISPATCH_TABLE_BASE & 0x7fffffff) +
            bytes([0x20, lo, 0x41, 0x08, 0x6c, 0x6a, 0x29]) + T.uLeb(3) + T.uLeb(0))
    out += bytes([0x20, 0, 0x51]) + bytes([0x04, 0x40])     # if addr == table[lo]
    for i in range(8):
        out += bytes([0x20]) + T.uLeb(i + 1)
    out += bytes([0x20, mid])                               # table index
    out += bytes([0x11]) + T.uLeb(1) + T.uLeb(0)            # call_indirect type 1, table 0
    out += bytes([0x24, 0]) + T.reg_get(0) + bytes([0x0f, 0x0b, 0x0b])  # return x0
    out += (bytes([0x20, 0, 0x24]) + T.uLeb(G_LAST_UNKNOWN) +
            bytes([0x23]) + T.uLeb(G_UNKNOWN_COUNT) + bytes([0x42, 0x01, 0x7c, 0x24]) +
            T.uLeb(G_UNKNOWN_COUNT))
    out += bytes([0x20, 0])
    for i in range(8):
        out += bytes([0x20]) + T.uLeb(i + 1)
    out += bytes([0x10, 0x00, 0x24, 0])
    out += T.reg_get(0) + bytes([T.END])
    body = (T.uLeb(3) + b"\x01\x7f" * 3) + bytes(out)
    return T.uLeb(len(body)) + body


DISPATCH_TABLE_BASE = 0x17000000
FP_SCRATCH = 0x17001000


def build_fp_bit_helpers():
    """get_fp_bits(i32)->i64 and set_fp_bits(i32,i64,i32)->void.

    The scene FP/SIMD lowering uses the v128 bank as canonical storage; these
    helpers expose/ingest the low 64 bits (D-alias) for JNI/GL/math bridges.
    """
    def sized(body):
        return T.uLeb(len(body)) + bytes(body)

    get = bytearray(T.uLeb(0))
    for i in range(32):
        get += bytes([0x20, 0, 0x41]) + T.sLeb(i) + bytes([0x46, 0x04, 0x40])
        get += T.vget(i) + bytes([0xfd, 0x1d, 0x00, 0x0f, 0x0b])  # i64x2.extract_lane 0
    get += bytes([0x42, 0, 0x0b])

    setf = bytearray(T.uLeb(1) + b"\x01\x7e")   # local 3 = masked bits
    setf += (bytes([0x20, 2, 0x41, 0x20, 0x46, 0x04, 0x40, 0x20, 1]) +
             bytes([0x42]) + T.sLeb(0xffffffff) + bytes([0x83, 0x21, 3, 0x05, 0x20, 1, 0x21, 3, 0x0b]))
    for i in range(32):
        setf += bytes([0x20, 0, 0x41]) + T.sLeb(i) + bytes([0x46, 0x04, 0x40])
        setf += (T.vget(i) + bytes([0x20, 3, 0xfd, 0x1e, 0x00]) +
                 bytes([0x42, 0, 0xfd, 0x1e, 0x01]) +
                 T.vset(i) + bytes([0x0b]))      # replace lanes 0 and 1
    setf += bytes([0x0b])

    geth = bytearray(T.uLeb(0))
    for i in range(32):
        geth += bytes([0x20, 0, 0x41]) + T.sLeb(i) + bytes([0x46, 0x04, 0x40])
        geth += T.vget(i) + bytes([0xfd, 0x1d, 0x01, 0x0f, 0x0b])  # extract lane 1
    geth += bytes([0x42, 0, 0x0b])

    seth = bytearray(T.uLeb(0))
    for i in range(32):
        seth += bytes([0x20, 0, 0x41]) + T.sLeb(i) + bytes([0x46, 0x04, 0x40])
        seth += (T.vget(i) + bytes([0x20, 1, 0xfd, 0x1e, 0x01]) + T.vset(i) +
                 bytes([0x0b]))
    seth += bytes([0x0b])
    return sized(get), sized(setf), sized(geth), sized(seth)


def build_module(ranges, data, so=None, preserve_state=False,
                 internal_calls=False, strict=False,
                 warnings_out=None, stats_out=None, internal_allow=None,
                 trap_unsupported=False, dense_dispatch=False, scene_abi=False,
                 aliases=None, switches=None, islands=None):
    md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
    md.detail = True
    cached_segs = T.load_segments(so) if (so and data is None) else None
    funcs = []
    warnings = warnings_out if warnings_out is not None else []
    for start, count in ranges:
        blob = None
        if data is not None:
            blob = data[start:start + count * 4]
        elif so:
            blob = T.bytes_at(cached_segs, start, count * 4)
        if blob is None:
            raise SystemExit(f"address range {start:#x} not file-backed")
        funcs.append((start, list(md.disasm(blob, start))))

    func_base = 2 if scene_abi else 1   # env.host_call (+ env.yield) imports
    dispatch_index = func_base + len(funcs) if internal_calls else None
    translated = {addr: func_base + i for i, (addr, _) in enumerate(funcs)}
    # Only the allowlisted entries are routed internally.  Roots such as the
    # game event loop are left on host_call so the runtime keeps its budgets
    # and its special callback/JNI shims.
    call_targets = ({a: i for a, i in translated.items()
                     if internal_allow is None or a in internal_allow}
                    if internal_calls else {})
    if aliases:
        for plt_addr, real_addr in aliases.items():
            if real_addr in call_targets:
                call_targets[plt_addr] = call_targets[real_addr]

    # types: one import (host_call), one function type () -> i64
    types = [b"\x60" + T.vec([b"\x7e"] * 9) + b"\x01\x7e",
             b"\x60" + T.vec([b"\x7e"] * 8) + b"\x01\x7e"]
    if scene_abi:                       # fp bit helpers + yield
        types += [b"\x60\x01\x7f\x01\x7e", b"\x60\x03\x7f\x7e\x7f\x00",
                  b"\x60\x00\x00", b"\x60\x02\x7f\x7e\x00"]
    type_sec = T.section(1, T.vec(types))
    imports = [b"\x03env\x09host_call\x00\x00"]
    if scene_abi:
        # Scheduler ABI: env.memory is shared between instances in one realm,
        # env.yield is a JSPI-awaitable suspension point, host_call is unchanged.
        imports += [b"\x03env\x05yield\x00\x04",
                    b"\x03env\x06memory\x02\x00" + T.uLeb(6144)]
    imp_sec = T.section(2, T.vec(imports))
    func_types = [1] * len(funcs) + ([0] if internal_calls else [])
    if scene_abi:
        func_types += [2, 3, 2, 5]
    func_sec = T.section(3, T.vec([T.uLeb(t) for t in func_types]))
    mem_sec = b"" if scene_abi else T.section(5, T.vec([b"\x00" + T.uLeb(6144)]))
    table_sec = elem_sec = data_sec = b""
    if internal_calls and dense_dispatch:
        table_sec = T.section(4, T.vec([b"\x70\x00" + T.uLeb(len(call_targets))]))
        entries = sorted(call_targets.items())
        elem_sec = T.section(9, T.vec([b"\x00" + bytes([0x41, 0, 0x0b]) +
                                       T.vec([T.uLeb(i) for _, i in entries])]))
        table_bytes = b"".join(struct.pack("<Q", a) for a, _ in entries)
        data_sec = T.section(11, T.vec([b"\x00" + bytes([0x41]) +
                                        T.sLeb(DISPATCH_TABLE_BASE) + bytes([0x0b]) +
                                        T.uLeb(len(table_bytes)) + table_bytes]))
    nglobals = 102 if internal_calls else 100
    if trap_unsupported:
        nglobals = max(nglobals, G_TRAP_PC + 1)
    if scene_abi:
        nglobals = max(nglobals, G_GUEST_PC + 1)
    if _WATCH_SLOTS:
        nglobals = max(nglobals, G_WATCH_BASE + 6 * len(_WATCH_SLOTS))
    if _INDWATCH_SLOTS:
        nglobals = max(nglobals, G_INDWATCH_BASE + len(_INDWATCH_SLOTS) + 6)
    g_cover = 0
    if _COVER:
        g_cover = max(nglobals, G_WATCH_BASE + 6 * len(_WATCH_SLOTS), G_GUEST_PC + 1) + 8
        nglobals = g_cover + len(funcs)
    globals_sec = T.section(6, T.vec(
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(32)] +
        [b"\x7d\x01" + b"\x43" + b"\x00\x00\x00\x00" + bytes([T.END]) for _ in range(32)] +
        [b"\x7e\x01" + T.i64const(0) + bytes([T.END]) for _ in range(4)] +
        [b"\x7b\x01" + bytes([0xfd, 0x0c]) + bytes(16) + bytes([T.END]) for _ in range(32)] +
        [(b"\x7f\x01" + T.i32const(0) if i == G_SLICE_BUDGET else
          b"\x7e\x01" + T.i64const(0)) + bytes([T.END])
         for i in range(100, nglobals)]))

    codes = []
    for addr, insns in funcs:
        body, nb = build_cfg_body(insns, warnings, preserve_state=preserve_state,
                                  translated=call_targets, internal_calls=internal_calls,
                                  dispatch_index=dispatch_index,
                                  trap_unsupported=trap_unsupported,
                                  scene_abi=scene_abi, yield_import=scene_abi,
                                  switches=switches, islands=islands)
        if _COVER and len(insns) >= _COVER_MIN:
            body = _prepend_increment(body, g_cover + len(codes))
        codes.append(body)
        if stats_out is not None:
            stats_out.setdefault("blocks", {})[addr] = nb
        print(f"cfg {addr:#x}: {len(insns)} instructions, {nb} blocks")
    if internal_calls:
        if dense_dispatch:
            codes.append(build_dense_dispatch_body(len(call_targets)))
        else:
            codes.append(build_dispatch_body(sorted(call_targets.items())))
    if scene_abi:
        codes.extend(build_fp_bit_helpers())
    code_sec = T.section(10, T.vec(codes))

    exports = []
    def add_export(name, kind, idx):
        if kind == 3 and idx >= nglobals:
            raise ValueError(f"export {name!r} references global {idx}, only {nglobals} exist")
        exports.append(bytes([len(name)]) + name + bytes([kind]) + T.uLeb(idx))
    for i, (addr, _) in enumerate(funcs):
        add_export(("f_" + hex(addr)[2:]).encode(), 0, func_base + i)
    if _COVER:
        for i, (addr, insns) in enumerate(funcs):
            add_export(("cov_" + hex(addr)[2:]).encode(), 3, g_cover + i)
        if _COVER_OUT:
            with open(_COVER_OUT, "w") as f:
                json.dump({"functions": {"%x" % a: len(ins) for a, ins in funcs},
                           "total_functions": len(funcs),
                           "total_instructions": sum(len(ins) for _, ins in funcs)}, f)
    add_export(b"memory", 2, 0)
    for i in range(32):
        add_export(f"g{i}".encode(), 3, i)
        add_export(f"s{i}".encode(), 3, 32 + i)
        add_export(f"v{i}".encode(), 3, 68 + i)
    for i in range(64, 68):
        add_export(f"flag{i}".encode(), 3, i)
    if internal_calls:
        add_export(b"dispatch", 0, dispatch_index)
        add_export(b"last_unknown", 3, G_LAST_UNKNOWN)
        add_export(b"unknown_count", 3, G_UNKNOWN_COUNT)
    if trap_unsupported:
        add_export(b"trap_pc", 3, G_TRAP_PC)
    if scene_abi:
        add_export(b"call_guest", 0, dispatch_index)
        add_export(b"tls_base", 3, G_TLS_BASE)
        add_export(b"slice_budget", 3, G_SLICE_BUDGET)
        add_export(b"get_fp_bits", 0, dispatch_index + 1)
        add_export(b"set_fp_bits", 0, dispatch_index + 2)
        add_export(b"get_fp_high_bits", 0, dispatch_index + 3)
        add_export(b"set_fp_high_bits", 0, dispatch_index + 4)
        add_export(b"guest_pc", 3, G_GUEST_PC)
        if _INDWATCH_SLOTS:
            _tb2 = G_INDWATCH_BASE + len(_INDWATCH_SLOTS)
            add_export(b"indw_total", 3, _tb2)
            add_export(b"indw_first", 3, _tb2 + 1)
            add_export(b"indw_last", 3, _tb2 + 2)
            add_export(b"indw_tmin", 3, _tb2 + 3)
            add_export(b"indw_tmax", 3, _tb2 + 4)
            for _a, _i2 in sorted(_INDWATCH_SLOTS.items()):
                add_export(("indw_%x" % _a).encode(), 3, G_INDWATCH_BASE + _i2)
        for _a, _gi in sorted(_WATCH_SLOTS.items()):
            _s0 = G_WATCH_BASE + 6 * _gi
            add_export(("watch_%x" % _a).encode(), 3, _s0)
            add_export(("watchlr_%x" % _a).encode(), 3, _s0 + 1)
            add_export(("watchx0_%x" % _a).encode(), 3, _s0 + 2)
            add_export(("watchx8_%x" % _a).encode(), 3, _s0 + 3)
            add_export(("watchx14_%x" % _a).encode(), 3, _s0 + 4)
            add_export(("watchx25_%x" % _a).encode(), 3, _s0 + 5)
        if (_COVER or _INDWATCH_SLOTS or _WATCH_SLOTS or
                _env_flag("PB_CFG_PCRING") or _FIX_FLIP):
            # Export-name marker also covers diagnostics that inject or remove
            # instructions without adding cov_/indw_/watch_* globals.
            add_export(b"pb_instrumented", 3, G_GUEST_PC)
    export_sec = T.section(7, T.vec(exports))

    if warnings:
        print(f"{len(warnings)} translation warnings")
        if strict:
            detail = "; ".join(f"{hex(a)}: {m} {o}" for a, m, o in warnings[:20])
            raise SystemExit(f"strict mode: {len(warnings)} unsupported instructions: {detail}")
    return (b"\x00asm\x01\x00\x00\x00" + type_sec + imp_sec + func_sec + table_sec +
            mem_sec + globals_sec + export_sec + elem_sec + code_sec + data_sec)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ranges", required=True, help="start:count,start:count")
    ap.add_argument("--file", help="raw instruction bytes")
    ap.add_argument("--so", default="../web/engine/libpayback2.so")
    ap.add_argument("--out", required=True)
    ap.add_argument("--preserve-state", action="store_true",
                    help="spill/restore all globals and SP around every host_call "
                         "(default off: existing validators keep their behaviour)")
    ap.add_argument("--auto-preserve", action="store_true",
                    help="like --preserve-state, but only when more than one range "
                         "is translated (still opt-in; default output is unchanged)")
    ap.add_argument("--trace-pc", action="store_true",
                    help="store each guest PC at 0x06030000 for failure diagnostics")
    ap.add_argument("--internal-calls", action="store_true",
                    help="route known translated targets via a generated "
                         "br_table-style dispatcher; fall back to host_call only "
                         "for genuinely external addresses")
    ap.add_argument("--strict", action="store_true",
                    help="fail the build if any instruction is unsupported")
    ap.add_argument("--trap-unsupported", action="store_true",
                    help="store the guest PC in trap_pc and execute `unreachable` "
                         "instead of silently skipping an unsupported instruction")
    ap.add_argument("--dense-dispatch", action="store_true",
                    help="binary-search a data table + call_indirect instead of a "
                         "linear if-chain (required for thousands of functions)")
    ap.add_argument("--scene-abi", action="store_true",
                    help="imported env.memory/yield, call_guest/tls_base/slice_budget "
                         "exports, X30 return addresses and block-quantum yields")
    ap.add_argument("--switches", action="store_true",
                    help="statically recover proven intra-function jump-table "
                         "targets from the guest ELF (opt-in for probes)")
    ap.add_argument("--islands", action="store_true",
                    help="append statically recovered out-of-line rejoin islands "
                         "(opt-in for probes)")
    a = ap.parse_args()
    if a.trace_pc:
        __import__("os").environ["PB_CFG_TRACE"] = "1"
    ranges = []
    for part in a.ranges.split(","):
        s, c = part.split(":")
        ranges.append((int(s, 0), int(c, 0)))
    data = open(a.file, "rb").read() if a.file else None
    switches = islands = None
    if a.switches or a.islands:
        if data is not None:
            raise SystemExit("--switches/--islands need --so, not --file")
        import scene_switches
        fdes = scene_switches.load_fdes(a.so)
        segs = T.load_segments(a.so)
        idx = scene_switches.build_inst_index(a.so, fdes, segs)
        if a.switches:
            switches = scene_switches.discover(a.so, fdes=fdes, segs=segs,
                                               inst_index=idx)
        if a.islands:
            islands = scene_switches.discover_islands(a.so, fdes=fdes,
                                                      segs=segs, inst_index=idx)
    preserve = a.preserve_state or (a.auto_preserve and len(ranges) > 1)
    out = build_module(ranges, data, a.so, preserve_state=preserve,
                       internal_calls=a.internal_calls, strict=a.strict,
                       trap_unsupported=a.trap_unsupported,
                       dense_dispatch=a.dense_dispatch, scene_abi=a.scene_abi,
                       switches=switches, islands=islands)
    open(a.out, "wb").write(out)
    print(f"wrote {a.out}: {len(out)} bytes")


if __name__ == "__main__":
    main()
