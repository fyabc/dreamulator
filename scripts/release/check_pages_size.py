"""Fail when the built Pages artifact approaches the GitHub Pages size cap.

GitHub Pages rejects sites above 1 GB and the failure only appears at deploy
time, after a long build.  This guard runs right after the static bundle is
built and fails early with the largest files listed, so an oversized display
raster or a stale branch directory is caught before deployment.

Usage:
    python scripts/release/check_pages_size.py frontend/dist-static
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

LIMIT_MIB = 950
MIB = 1024 * 1024


def directory_bytes(root: Path) -> int:
    """Total size of every regular file under *root*."""
    total = 0
    for path in root.rglob("*"):
        if path.is_file():
            total += path.stat().st_size
    return total


def largest_files(root: Path, count: int = 10) -> list[tuple[int, Path]]:
    files = [(path.stat().st_size, path) for path in root.rglob("*") if path.is_file()]
    return sorted(files, reverse=True)[:count]


def check(root: Path, limit_mib: int = LIMIT_MIB) -> int:
    """Return 0 when *root* fits, 1 when it exceeds the limit."""
    if not root.is_dir():
        print(f"ERROR: {root} does not exist", file=sys.stderr)
        return 1
    total = directory_bytes(root)
    limit = limit_mib * MIB
    print(f"Pages payload: {total / MIB:.1f} MiB in {root} (limit {limit_mib} MiB)")
    if total <= limit:
        return 0
    print("ERROR: the site exceeds the Pages size limit; largest files:", file=sys.stderr)
    for size, path in largest_files(root):
        print(f"  {size / MIB:8.1f} MiB  {path.relative_to(root).as_posix()}", file=sys.stderr)
    return 1


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path, help="Built static site directory")
    parser.add_argument("--limit-mib", type=int, default=LIMIT_MIB, help="Size limit in MiB")
    args = parser.parse_args()
    sys.exit(check(args.path, args.limit_mib))


if __name__ == "__main__":
    main()
