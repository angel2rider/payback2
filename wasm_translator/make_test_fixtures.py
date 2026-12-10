#!/usr/bin/env python3
"""Materialize the small synthetic AArch64 instruction fixtures for translator tests.

These 15 fixtures are hand-authored unit-test instruction sequences (4–64 bytes each),
not proprietary game code. Because `wasm_translator/*.bin` is gitignored, running this
script (or invoking it automatically from `run_all.sh` / unit tests) ensures a fresh
checkout has every synthetic fixture needed by the translator validation suite.
"""

from __future__ import annotations

import argparse
from pathlib import Path
import struct

HERE = Path(__file__).resolve().parent

# Each fixture is an exact list of little-endian AArch64 32-bit instruction words.
FIXTURES: dict[str, list[int]] = {
    "aliasfunc.bin": [0x93407C20, 0xD3407C62, 0xD65F03C0],
    "bl_probe.bin": [0x94000001],
    "blr_probe.bin": [0xD63F0100],
    "br_probe.bin": [0xD61F0100],
    "brtest.bin": [0x34000040, 0x52800021, 0x52800042, 0xD65F03C0],
    "callfuncs.bin": [
        0x528000A1, 0x94000007, 0x11000400, 0xD65F03C0,
        0x00000000, 0x00000000, 0x00000000, 0x00000000,
        0x0B210000, 0xD65F03C0, 0x00000000, 0x00000000,
        0x00000000, 0x00000000, 0x00000000, 0x00000000,
    ],
    "fpfunc.bin": [0x1E220000, 0x1E200801, 0x1E212802, 0xD65F03C0],
    "hostcall.bin": [0x528000A1, 0x9400000D, 0xD65F03C0],
    "hostmem.bin": [
        0xD2800000, 0xF2A2A000, 0xD2800821, 0xD2800102, 0x9400007C, 0xD65F03C0,
    ],
    "indirect.bin": [0xD2802001, 0xD63F0020, 0xD65F03C0],
    "loop.bin": [0x52800060, 0x51000400, 0x35FFFFE0, 0xD65F03C0],
    "mathfunc.bin": [0x9B027C20, 0x9AC20820, 0xD65F03C0],
    "scheduler_loop.bin": [
        0xD2800300, 0x940003FF, 0xD1000400, 0xB5FFFFC0, 0xD65F03C0,
    ],
    "signedfunc.bin": [0x39C00020, 0xB9800422, 0xD65F03C0],
    "simdfunc.bin": [0x4E228420, 0xD65F03C0],
}


def encode_fixture(name: str) -> bytes:
    words = FIXTURES[name]
    return b"".join(struct.pack("<I", word) for word in words)


def ensure_fixtures(out_dir: Path = HERE, names: list[str] | None = None) -> list[Path]:
    """Write requested synthetic fixtures to `out_dir` if missing or stale."""
    out_dir.mkdir(parents=True, exist_ok=True)
    selected = names if names is not None else sorted(FIXTURES)
    written: list[Path] = []
    for name in selected:
        if name not in FIXTURES:
            raise KeyError(f"unknown fixture: {name}")
        target = out_dir / name
        data = encode_fixture(name)
        if not target.exists() or target.read_bytes() != data:
            target.write_bytes(data)
            written.append(target)
    return written


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", type=Path, default=HERE,
                        help="destination directory (default: wasm_translator/)")
    parser.add_argument("names", nargs="*", help="optional subset of fixture filenames")
    args = parser.parse_args()
    written = ensure_fixtures(args.out_dir, args.names or None)
    total = len(args.names) if args.names else len(FIXTURES)
    print(f"fixtures ready in {args.out_dir}: {total} total ({len(written)} written)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
