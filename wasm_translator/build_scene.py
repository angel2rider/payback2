#!/usr/bin/env python3
"""Deterministic FDE-based builder for scene.wasm.

Function bounds come from the ELF `.eh_frame` FDE table (exact, not first-RET
or hand-guessed).  The default profile is `full`: every FDE function with a
dense binary-searched call_indirect dispatcher; `fde` is a bounded closure of
the 16 validated entrypoints and `roots` is the root set only.

All builds use --preserve-state, --trace-pc, --trap-unsupported and the dense
dispatcher.  The **default** is the full scene/scheduler ABI (env.memory /
env.yield, call_guest, tls_base, slice_budget, get/set_fp_bits, X30 return
addresses, block-quantum yields, statically recovered switch blocks and
out-of-line rejoin islands).  `--legacy-abi` and `--legacy-lowerings` are
explicit opt-outs kept only for historical probes.

All three canonical lowerers (scene_scalar, scene_simd_memory, scene_fp) are
required in a standard build: a missing/broken module fails the build instead
of silently emitting legacy lowerings.  A candidate module is V8-compiled
before it may replace the final artifact; writes are deterministic and atomic.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from collections import Counter, deque

import capstone
from elftools.elf.elffile import ELFFile
from elftools.dwarf.callframe import FDE

import translate as T
import translate_cfg as C

HERE = os.path.dirname(os.path.abspath(__file__))


def scratch_dir():
    """Portable scratch location for atomic staging (PB_SCRATCH_DIR override)."""
    return os.environ.get("PB_SCRATCH_DIR") or tempfile.gettempdir()

ROOT_ENTRIES = [
    (0xECEAC, "JNI_OnLoad"), (0x18B968, "GL_shader_bootstrap"),
    (0x111B70, "shader_compile_wrapper"), (0x1119BC, "shader_compile_helper"),
    (0x111840, "shader_compile_worker"), (0x31C908, "initializeNativeCode"),
    (0x31D0A8, "onStartNative"), (0x31D0C0, "onResumeNative"),
    (0x31D1DC, "onWindowFocusChangedNative"), (0x31D1FC, "onSurfaceCreatedNative"),
    (0x31D264, "onSurfaceChangedNative"), (0x31F290, "engine_thread_helper"),
    (0x320334, "game_thread"), (0xECF84, "android_event_loop"),
    (0xEB1F0, "render_frame"), (0x1160E4, "render_scene"),
]
ROOT_ADDRS = [a for a, _ in ROOT_ENTRIES]
BOOT_ADDRS = {0xECEAC, 0x31C908, 0x111840, 0x1119BC, 0x111B70}
# The JS input bridge already produces native-format buffers; these three PLTs
# stay host-overridden even though their symbols are defined in the ELF.
HOST_OVERRIDE_PLTS = {0x378850, 0x378860, 0x378870}
# Exact non-FDE callable: context-save/restore routine (BTI JC, saves x0..x30,
# SP, D0..31, returns 0; 0x37858c starts a separate tail thunk).  Included as
# the bounded test for the first missing non-FDE entrypoint.
EXTRA_NON_FDE = [(0x3784F0, 39), (0x378450, 40)]


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_fdes(so):
    with open(so, "rb") as f:
        elf = ELFFile(f)
        entries = [e for e in elf.get_dwarf_info().EH_CFI_entries()
                   if isinstance(e, FDE)]
    return {e["initial_location"]: e["address_range"] // 4 for e in entries}


def load_imports(so_path):
    sym_path = os.path.join(HERE, "symbol_map.json")
    if not os.path.exists(sym_path):
        import make_symbol_map
        mapping = make_symbol_map.build_map(so_path)
        payload = json.dumps(mapping, indent=1, sort_keys=True) + chr(10)
        atomic_write(sym_path, payload.encode())
    sym = json.load(open(sym_path))
    alias = json.load(open(os.path.join(HERE, "alias_map.json")))
    out = {}
    for table in (sym, alias):
        for key, name in table.items():
            if key.startswith("0x") and isinstance(name, str):
                out[int(key, 16)] = name
    return out


def plt_aliases(so, fdes, imports):
    """Map *real* defined PLT stubs to their FDE bodies.

    Stub addresses are decoded from `adrp x16 / ldr x17,[x16,#off]`, not
    inferred from relocation order (the PLT has a 0x20 resolver header and
    oracle slots).  GOT offsets come from .rela.plt r_offset, whose symbol
    st_value is the real body.  Undefined slots stay host imports; the three
    android_app input PLTs stay host-overridden by design.  No name fallback:
    an oracle-tagged unrelated slot must never be remapped by symbol name.
    """
    import struct
    from make_symbol_map import Elf64, decode_plt_stub, decode_ldr_offset
    raw = open(so, "rb").read()
    elf = Elf64(raw)
    aliases = {}
    with open(so, "rb") as f:
        pyelf = ELFFile(f)
        rel = pyelf.get_section_by_name(".rela.plt")
        dyn = pyelf.get_section_by_name(".dynsym")
        got_to_real = {}
        for r in rel.iter_relocations():
            sym = dyn.get_symbol(r["r_info_sym"])
            if sym["st_shndx"] == "SHN_UNDEF":
                continue
            real = int(sym["st_value"])
            if real in fdes:
                got_to_real[int(r["r_offset"])] = real
    plt = elf.section(".plt")
    if not plt:
        return aliases
    blob = elf.blob(plt)
    for off in range(0x20, len(blob) - 7, 0x10):
        pc = int(plt["addr"]) + off
        page = decode_plt_stub(struct.unpack_from("<I", blob, off)[0], pc)
        imm = decode_ldr_offset(struct.unpack_from("<I", blob, off + 4)[0])
        if page is None or imm is None:
            continue
        got = page + imm
        if got in got_to_real and pc not in HOST_OVERRIDE_PLTS:
            aliases[pc] = got_to_real[got]
    return aliases


def scan_targets(segs, md, ranges):
    calls, indirect = Counter(), Counter()
    for start, count in ranges:
        blob = T.bytes_at(segs, start, count * 4)
        if blob is None:
            continue
        for ins in md.disasm(blob, start):
            if ins.mnemonic in ("blr", "br"):
                indirect[ins.address] += 1
            elif ins.mnemonic in ("bl", "b") and ins.operands and \
                    ins.operands[-1].type == capstone.arm64.ARM64_OP_IMM:
                calls[ins.operands[-1].imm] += 1
    return calls, indirect


def fde_closure(fdes, segs, md, roots, max_funcs, max_insns):
    """Reachable FDE functions, boot-path first, with hard compile budgets."""
    seen = set(roots)
    queue = deque(roots)
    while queue:
        addr = queue.popleft()
        count = fdes.get(addr, 0)
        if not count:
            continue
        blob = T.bytes_at(segs, addr, count * 4)
        if blob is None:
            continue
        for ins in md.disasm(blob, addr):
            if ins.mnemonic in ("bl", "b") and ins.operands and \
                    ins.operands[-1].type == capstone.arm64.ARM64_OP_IMM:
                tgt = ins.operands[-1].imm
                if tgt in fdes and tgt not in seen:
                    seen.add(tgt)
                    queue.append(tgt)
    ranked = sorted(seen, key=lambda a: (a not in BOOT_ADDRS, a))
    chosen, total = [], 0
    for addr in ranked:
        n = fdes[addr]
        if len(chosen) >= max_funcs or total + n > max_insns:
            continue
        chosen.append(addr)
        total += n
    return chosen, len(seen)


def atomic_write(path, data, tmp_dir=None):
    tmp_dir = tmp_dir or scratch_dir()
    os.makedirs(tmp_dir, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix="scene_build_", dir=tmp_dir)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        try:
            os.replace(tmp, path)
        except OSError:
            staged = path + ".stage." + str(os.getpid())
            shutil.copyfile(tmp, staged)
            os.replace(staged, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def verify_v8(path):
    """Compile a candidate in V8; surface function index + byte offset on error."""
    script = ("const fs=require('fs');"
              "new WebAssembly.Module(fs.readFileSync(process.argv[1]));")
    try:
        proc = subprocess.run(["node", "-e", script, path],
                              capture_output=True, text=True)
    except OSError as exc:
        raise SystemExit(f"V8 verification unavailable ({exc}); artifact not written")
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()[:2000]
        raise SystemExit(f"V8 verification failed ({detail}); artifact not written")


def publish_verified(path, data):
    """V8-verify a candidate staged by mkstemp, then atomically rename it."""
    out_dir = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(out_dir, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix="scene_candidate_", suffix=".wasm", dir=out_dir)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        verify_v8(tmp)                     # raises before touching the artifact
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp) and not os.environ.get("PB_KEEP_BAD_SCENE"):
            os.unlink(tmp)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--so", default=os.path.join(HERE, "..", "web", "engine", "libpayback2.so"))
    ap.add_argument("--out", default=os.path.join(HERE, "scene.wasm"))
    ap.add_argument("--manifest", default=os.path.join(HERE, "scene_manifest.json"))
    ap.add_argument("--profile", choices=("fde", "roots", "full"), default="full",
                    help="full (default) emits every FDE function; fde is a bounded subset")
    ap.add_argument("--max-funcs", type=int, default=192)
    ap.add_argument("--max-insns", type=int, default=60000)
    ap.add_argument("--legacy-abi", action="store_true",
                    help="keep env.memory defined and omit yield/call_guest ABI "
                         "(default: full scene/scheduler ABI)")
    ap.add_argument("--legacy-lowerings", action="store_true",
                    help="historical probe only: skip scene_scalar/scene_fp and "
                         "use legacy lowerings (default: both required)")
    ap.add_argument("--strict", action="store_true")
    ap.add_argument("--no-trace-pc", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    a.scene_abi = not a.legacy_abi
    a.scene_lowerers = not a.legacy_lowerings

    if not a.no_trace_pc:
        os.environ["PB_CFG_TRACE"] = "1"
    else:
        os.environ.pop("PB_CFG_TRACE", None)
    md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_LITTLE_ENDIAN)
    md.detail = True
    fdes = load_fdes(a.so)
    segs = T.load_segments(a.so)
    imports = load_imports(a.so)
    missing = [hex(x) for x in ROOT_ADDRS if x not in fdes]
    if missing:
        raise SystemExit("roots without FDE: " + ", ".join(missing))

    if a.profile == "roots":
        selected = list(ROOT_ADDRS)
        closure_size = len(selected)
    elif a.profile == "full":
        selected = sorted(fdes)
        closure_size = len(selected)
    else:
        selected, closure_size = fde_closure(fdes, segs, md, ROOT_ADDRS,
                                             a.max_funcs, a.max_insns)
    ranges = [(addr, fdes[addr]) for addr in selected] + list(EXTRA_NON_FDE)
    calls, indirect = scan_targets(segs, md, ranges)

    T.LOWERER_ERRORS.clear()
    integration = {"scene_scalar": None, "scene_simd_memory": None,
                   "scene_fp": None}
    if a.scene_lowerers:
        T.SCENE_ABI = True
        lowers = []
        # Order matters: structure/memory lowerer must see an instruction
        # before the FP lowerer can claim or reject it.
        for name in ("scene_scalar", "scene_simd_memory", "scene_fp"):
            try:
                lowers.append(__import__(name).lower)
                integration[name] = "loaded"
            except Exception as exc:
                integration[name] = f"unavailable: {exc}"
                raise SystemExit(f"required scene lowerer {name} unavailable: {exc}")
        T.SCENE_LOWERERS = lowers
    else:
        T.SCENE_LOWERERS = None
    if a.scene_abi:
        T.TLS_GLOBAL = C.G_TLS_BASE

    # Static switch targets and out-of-line rejoin islands are part of the
    # standard scene build; legacy-lowerings probes keep the old behaviour.
    switches, islands, switch_rejections = {}, {}, []
    switch_info = {"enabled": False}
    if a.scene_lowerers:
        import scene_switches
        inst_index = scene_switches.build_inst_index(a.so, fdes, segs, md)
        switches = scene_switches.discover(a.so, fdes=fdes, segs=segs,
                                           inst_index=inst_index,
                                           rejections=switch_rejections)
        islands = scene_switches.discover_islands(a.so, fdes=fdes, segs=segs,
                                                  inst_index=inst_index,
                                                  rejections=switch_rejections)
        switch_info = scene_switches.manifest_report(switches, islands,
                                                     switch_rejections)

    aliases = plt_aliases(a.so, fdes, imports)
    warnings, stats = [], {}
    total_insns = sum(c for _, c in ranges)
    instrumentation = {
        "coverage": C._COVER,
        "coverage_min": C._COVER_MIN if C._COVER else 0,
        "indirect_watch": [hex(addr) for addr in sorted(C._INDWATCH_SLOTS)],
        "watch": [hex(addr) for addr in sorted(C._WATCH_SLOTS)],
        "pc_ring": C._env_flag("PB_CFG_PCRING"),
        "fix_flip": C._FIX_FLIP,
        "trace_pc": not a.no_trace_pc,
    }
    instrumentation["instrumented"] = any((
        instrumentation["coverage"], instrumentation["indirect_watch"],
        instrumentation["watch"], instrumentation["pc_ring"],
        instrumentation["fix_flip"],
    ))
    digest = None
    if not a.dry_run:
        module = C.build_module(
            ranges, None, a.so, preserve_state=True, internal_calls=True,
            strict=a.strict, warnings_out=warnings, stats_out=stats,
            internal_allow=None, trap_unsupported=True, dense_dispatch=True,
            scene_abi=a.scene_abi, aliases=aliases,
            switches=switches, islands=islands)
        # Never replace the final artifact with a module V8 cannot compile.
        publish_verified(a.out, module)
        digest = hashlib.sha256(module).hexdigest()
        print(f"wrote {a.out}: {len(module)} bytes sha256={digest[:16]} (V8 verified)")
    manifest = {
        "generator": "wasm_translator/build_scene.py",
        "schema": 2,
        "bounds": "ELF .eh_frame FDE exact ranges",
        "profile": a.profile,
        "scene_abi": a.scene_abi,
        "trace_pc": not a.no_trace_pc,
        "instrumentation": instrumentation,
        "output": os.path.basename(a.out),
        "sha256": digest,
        "elf_sha256": sha256(a.so),
        "limits": {"max_funcs": a.max_funcs, "max_insns": a.max_insns},
        "totals": {"fde_functions_total": len(fdes), "functions": len(ranges),
                   "instructions": total_insns, "warnings": len(warnings),
                   "reachable_fde_functions": closure_size,
                   "external_targets": len(calls),
                   "indirect_sites": sum(indirect.values())},
        "scene_lowerers": integration,
        "lowerer_errors": len(T.LOWERER_ERRORS),
        "v8_verified": not a.dry_run,
        "switches": switch_info,
        "defined_plt_aliases": len(aliases),
        "host_override_plts": [hex(x) for x in sorted(HOST_OVERRIDE_PLTS)],
        "functions": [
            {"addr": hex(addr), "count": fdes[addr],
             "name": dict(ROOT_ENTRIES).get(addr, "reachable-FDE"),
             "root": addr in ROOT_ADDRS, "boot": addr in BOOT_ADDRS,
             "blocks": stats.get("blocks", {}).get(addr, 0)}
            for addr in selected] + [
            {"addr": hex(a), "count": c, "name": "non-FDE context-save",
             "kind": "extra-non-fde", "root": False, "boot": False,
             "blocks": stats.get("blocks", {}).get(a, 0)}
            for a, c in EXTRA_NON_FDE],
        "external_targets": [
            {"addr": hex(addr), "refs": refs,
             "import": imports.get(addr), "fde": addr in fdes}
            for addr, refs in sorted(calls.items(), key=lambda kv: (-kv[1], kv[0]))],
        "warnings": [{"addr": hex(x[0]), "insn": x[1],
                      "detail": x[2] if len(x) > 2 else ""} for x in warnings],
        "runtime_contract": {
            "host_call": "env.host_call(addr: i64, x0..x7: i64) -> i64",
            "scene_abi": ("env.memory, env.yield() -> void; exports call_guest, "
                          "tls_base, slice_budget, get_fp_bits, set_fp_bits"),
            "trap_pc": "exported global 0x06030000 PC trace + trap_pc on unreachable",
        },
    }
    if not a.dry_run:
        atomic_write(a.manifest, (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode())
        print(f"wrote {a.manifest}")
        asset_manifest_path = os.path.join(HERE, "asset_manifest.json")
        assets_dir = os.path.join(HERE, "..", "web", "assets")
        if not os.path.exists(asset_manifest_path) and os.path.isdir(assets_dir):
            from pathlib import Path
            import assets_manifest
            entries = assets_manifest.build_manifest(Path(assets_dir))
            atomic_write(asset_manifest_path, (json.dumps(entries, indent=2) + "\n").encode())
            print(f"wrote {asset_manifest_path}: {len(entries)} assets")
    print(f"summary: {len(ranges)}/{len(fdes)} FDE functions, {total_insns} insns, "
          f"{len(warnings)} warnings, {len(calls)} external targets")
    for addr, mnemonic, op in warnings[:20]:
        print(f"  WARN {hex(addr)}: {mnemonic} {op}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
