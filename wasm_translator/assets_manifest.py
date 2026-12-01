#!/usr/bin/env python3
"""Emit asset_manifest.json for the statically translated browser demo.

Walks ../web/assets and writes a deterministic JSON array of
{"path": <posix relative path>, "size": <bytes>} entries. The browser fetches
each entry from /assets/<path> into the synchronous AssetVFS before boot.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_ASSETS = HERE.parent / "web" / "assets"
DEFAULT_OUTPUT = HERE / "asset_manifest.json"


def build_manifest(assets_dir: Path) -> list[dict[str, object]]:
    if not assets_dir.is_dir():
        raise SystemExit(f"asset directory not found: {assets_dir}")
    entries: list[dict[str, object]] = []
    for file in sorted(assets_dir.rglob("*")):
        if not file.is_file():
            continue
        if any(part.startswith(".") for part in file.relative_to(assets_dir).parts):
            continue  # skip .DS_Store and other hidden files
        rel = file.relative_to(assets_dir).as_posix()
        entries.append({"path": rel, "size": file.stat().st_size})
    return entries


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets", type=Path, default=DEFAULT_ASSETS,
                        help="source asset tree (default: ../web/assets)")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUTPUT,
                        help="manifest output path (default: ./asset_manifest.json)")
    args = parser.parse_args()

    entries = build_manifest(args.assets)
    args.out.write_text(json.dumps(entries, indent=2) + "\n", encoding="utf-8")
    total = sum(int(e["size"]) for e in entries)
    print(f"wrote {args.out}: {len(entries)} assets, {total} bytes")


if __name__ == "__main__":
    main()
