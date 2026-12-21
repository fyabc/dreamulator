#!/usr/bin/env python3
"""Check that code references in docs still point to real code.

Two checks, to keep docs faithful to the codebase as it evolves:

1. **``file:line`` references** (``filename.ext:linenumber``) — the file must
   exist and the line must be within the file's current line count.  A reference
   may name a repository path (``src/dreamulator/map/export.py:6``) or only a
   basename; a basename shared by several code files is reported as ambiguous.
2. **Backtick snake_case symbols** (`` `identifier` ``) — the identifier must
   appear somewhere in the codebase (``.py`` / ``.ts`` / ``.tsx``).  A snake_case
   identifier that no longer appears anywhere is a stale reference (renamed or
   removed symbol).  CamelCase and UPPERCASE identifiers (Köppen codes, class
   names, concept terms) are skipped as too noisy to classify automatically.

Implemented pipeline references are checked strictly.  Proposals name planned
symbols by design, so run them with ``--allow-missing-symbols``: file and line
references still fail, while unknown symbols are reported as advisory.

``archive/`` and ``audit/`` are historical snapshots; they are skipped by
default and only scanned with ``--include-history``.

Usage::

    uv run python scripts/dev/check_doc_refs.py                 # scan docs/design/pipelines
    uv run python scripts/dev/check_doc_refs.py --docs docs/design/pipelines docs/usage
    uv run python scripts/dev/check_doc_refs.py --docs docs/design/proposals \
        --allow-missing-symbols
    uv run python scripts/dev/check_doc_refs.py --docs README.md scripts/README.md \
        --allow-missing-symbols

Exit code 1 when a strict reference is stale (file missing / line out of range /
identifier not found in code), so it can gate a pre-push hook or CI step.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

_REF_LINE = re.compile(
    r"\b((?:[A-Za-z0-9_.-]+/)*[A-Za-z_][A-Za-z0-9_]*\.(?:py|ts|tsx|yaml|json)):(\d+)\b"
)
_REF_BACKTICK = re.compile(r"`([A-Za-z_][A-Za-z0-9_]*)`")
_WORD = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")

_CODE_ROOTS = ["src", "scripts", "tests", "frontend/src"]
_CODE_SUFFIXES = {".py", ".ts", ".tsx", ".yaml", ".json"}
_SKIP_PARTS = {
    ".git",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    "__pycache__",
    "node_modules",
}

# Documented-planned forward references inside implemented docs (pipelines/).
# These are symbols the design doc names but the engine hasn't implemented yet
# (marked "留第二批" / "计划中"); they are NOT stale renames.  Keep this list
# short and remove an entry once the symbol lands in code.
_PLANNED_SYMBOLS = {
    "detect_lakes_and_endorheic",  # geological-pipeline §8.5 湖泊/内流盆地（留第二批）
}

# Identifiers that belong to an external tool/environment rather than this
# repository (e.g. ExoPlaSim's Fortran diagnostics documented in usage/).
_EXTERNAL_SYMBOLS = {
    "swr_",
    "plasim_diag",
    "plasim_output",
}


def _find_project_root() -> Path:
    d = Path(__file__).resolve().parent
    while d != d.parent:
        if (d / "pyproject.toml").exists():
            return d
        d = d.parent
    return Path.cwd()


def _build_basename_map(root: Path) -> dict[str, list[Path]]:
    m: dict[str, list[Path]] = {}
    for code_root in _CODE_ROOTS:
        base = root / code_root
        if not base.exists():
            continue
        for p in base.rglob("*"):
            if p.is_file() and p.suffix in {".py", ".ts", ".tsx", ".yaml", ".json"}:
                m.setdefault(p.name, []).append(p)
    return m


def _code_identifiers(root: Path) -> set[str]:
    """All identifiers that appear anywhere in the codebase."""
    idents: set[str] = set()
    for code_root in _CODE_ROOTS:
        base = root / code_root
        if not base.exists():
            continue
        for p in base.rglob("*"):
            if p.is_file() and p.suffix in _CODE_SUFFIXES:
                text = p.read_text(encoding="utf-8", errors="replace")
                idents.update(_WORD.findall(text))
    return idents


def _is_snake_case(name: str) -> bool:
    return "_" in name and name == name.lower()


def _line_count(path: Path) -> int:
    with path.open(encoding="utf-8", errors="replace") as f:
        return sum(1 for _ in f)


def _resolve_ref_file(
    root: Path, basename_map: dict[str, list[Path]], ref: str
) -> tuple[Path | None, str | None]:
    """Resolve a ``file:line`` reference to one code file, or explain why not."""
    if "/" in ref:
        # Pipeline docs often write package-relative paths such as
        # ``map/climate_simulator.py``; try the repository root first, then the
        # source roots that such paths are relative to.
        bases = (root, root / "src", root / "src" / "dreamulator", root / "frontend" / "src")
        matches = [candidate for base in bases if (candidate := base / ref).is_file()]
        if not matches:
            return None, "FILE_NOT_FOUND"
        if len(matches) > 1:
            return None, f"AMBIGUOUS ({len(matches)} files)"
        return matches[0], None
    matches = basename_map.get(ref, [])
    if not matches:
        return None, "FILE_NOT_FOUND"
    if len(matches) > 1:
        return None, f"AMBIGUOUS ({len(matches)} files)"
    return matches[0], None


def _is_historical(rel: Path) -> bool:
    return "archive" in rel.parts or "audit" in rel.parts


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--docs",
        nargs="*",
        default=["docs/design/pipelines"],
        help="Docs directories to scan (default: docs/design/pipelines — implemented pipelines)",
    )
    parser.add_argument(
        "--allow-missing-symbols",
        action="store_true",
        help="Report unknown backtick symbols as advisory (use for proposals)",
    )
    parser.add_argument(
        "--include-history",
        action="store_true",
        help="Also scan archive/ and audit/ snapshots (off by default)",
    )
    args = parser.parse_args()

    root = _find_project_root()
    basename_map = _build_basename_map(root)
    idents = _code_identifiers(root)

    issues: list[tuple[str, str]] = []  # (location, reason)
    advisory: list[str] = []
    line_total = sym_total = skipped_total = 0
    for docs_dir in args.docs:
        base = root / docs_dir
        if not base.exists():
            print(f"WARNING: {docs_dir} not found, skipped", file=sys.stderr)
            continue
        files = [base] if base.is_file() else sorted(base.rglob("*.md"))
        for p in files:
            rel = p.relative_to(root)
            if any(part in _SKIP_PARTS for part in rel.parts):
                continue
            if not args.include_history and _is_historical(rel):
                skipped_total += 1
                continue
            rel_text = rel.as_posix()
            text = p.read_text(encoding="utf-8")

            for m in _REF_LINE.finditer(text):
                line_total += 1
                fname, lineno = m.group(1), int(m.group(2))
                target, reason = _resolve_ref_file(root, basename_map, fname)
                if reason is not None:
                    issues.append((f"{rel_text}: {fname}:{lineno}", reason))
                elif target is not None:
                    n_lines = _line_count(target)
                    if lineno > n_lines:
                        issues.append(
                            (
                                f"{rel_text}: {fname}:{lineno}",
                                f"LINE_OUT_OF_RANGE ({n_lines} lines)",
                            )
                        )

            for m in _REF_BACKTICK.finditer(text):
                name = m.group(1)
                if name in _PLANNED_SYMBOLS or name in _EXTERNAL_SYMBOLS:
                    continue  # documented-planned or external-tool reference
                if not _is_snake_case(name) or name in idents:
                    continue
                sym_total += 1
                location = f"{rel_text}: `{name}`"
                if args.allow_missing_symbols:
                    advisory.append(location)
                else:
                    issues.append((location, "NOT_IN_CODE"))

    mode = "advisory symbols" if args.allow_missing_symbols else "strict"
    print(
        f"Scanned {args.docs}: {line_total} file:line refs, {sym_total} unknown symbols "
        f"({mode}); skipped {skipped_total} historical files."
    )
    if advisory:
        print(f"\n{len(advisory)} advisory unknown symbols (planned or external names):\n")
        for loc in advisory:
            print(f"  {loc}")
    if not issues:
        print("All references are valid.")
        return

    print(f"\n{len(issues)} stale references:\n")
    for loc, reason in issues:
        print(f"  {loc}  [{reason}]")
    sys.exit(1)


if __name__ == "__main__":
    main()
