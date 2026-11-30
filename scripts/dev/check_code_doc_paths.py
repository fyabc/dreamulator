#!/usr/bin/env python3
"""Check code and UI strings for stale repository documentation paths.

Markdown links are covered by ``check_markdown_links.py``; this checker covers
the other direction: ``docs/...`` paths written in Python docstrings, tests,
scripts, frontend TypeScript/JSON (including the help locales), skills and
package documentation.  Those paths are not Markdown links, so a file move
would otherwise leave silent 404s.

Checks:

1. Every ``docs/<area>/...md`` literal resolves either from the repository root,
   from the referencing file's directory, or from its package root.
2. A ``#fragment`` resolves against the target's GitHub-style heading slugs.
3. The frontend help locales reference the same set of documentation paths.

Paths containing ``<``, ``{``, ``}`` or ``*`` are placeholder examples and are
skipped.  Historical snapshots, private notes, generated data and dependency
directories are outside the scan scope.

Usage::

    uv run python scripts/dev/check_code_doc_paths.py
    uv run python scripts/dev/check_code_doc_paths.py --report   # inventory only
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.parse
from pathlib import Path

SCAN_GLOBS = [
    "src/**/*.py",
    "tests/**/*.py",
    "scripts/**/*.py",
    "benchmarks/**/*.py",
    "frontend/src/**/*.ts",
    "frontend/src/**/*.tsx",
    "frontend/src/**/*.json",
    "scripts/README.md",
    "packages/**/*.md",
    ".agents/skills/**/*.md",
]

EXCLUDE_PARTS = {".git", ".venv", "node_modules", "dist", "dist-static", "work", "private"}
HISTORICAL_PREFIXES = ("docs/design/audit/", "docs/design/archive/")
DOC_PATH = re.compile(
    r"(?<![\w./-])((?:\.\./)*docs/(?:design|usage|knowledge|worldbuilding|ucc)/"
    r"[A-Za-z0-9_./<>{}*\-]+?\.md)(#[^\s`\"')]*)?"
)
PLACEHOLDER = re.compile(r"[<{}*]")
_HEADING = re.compile(r"^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$", re.MULTILINE)
HELP_GLOB = "frontend/src/i18n/locales/*/help.json"


def _slugify(heading: str) -> str:
    text = re.sub(r"`+([^`]*)`+", r"\1", heading.strip().lower()).replace("*", "")
    out: list[str] = []
    for ch in text:
        if ch == " ":
            out.append("-")
        elif ch.isalnum() or ch in "-_":
            out.append(ch)
    return "".join(out)


def _headings(path: Path) -> set[str]:
    text = path.read_text(encoding="utf-8", errors="replace")
    return {_slugify(h) for h in _HEADING.findall(text)}


def _candidate_paths(root: Path, source: Path, raw: str) -> list[Path]:
    if raw.startswith("./"):
        raw = raw[2:]
    candidates = [root / raw, source.parent / raw]
    for parent in source.parents:
        if parent.name == "packages" and parent.parent == root:
            packages_root = parent
            break
    else:
        packages_root = root / "packages"
    if source.is_relative_to(packages_root):
        package = source.relative_to(packages_root).parts[0]
        candidates.append(packages_root / package / raw)
    return candidates


def _check_anchor(path: Path, fragment: str) -> str | None:
    slug = urllib.parse.unquote(fragment.lstrip("#"))
    if not slug:
        return None
    if slug not in _headings(path):
        return f"missing anchor '#{slug}'"
    return None


def _scan_file(root: Path, path: Path) -> tuple[str, list[str]]:
    rel = path.relative_to(root).as_posix()
    failures: list[str] = []
    text = path.read_text(encoding="utf-8", errors="replace")
    for match in DOC_PATH.finditer(text):
        raw, fragment = match.group(1), match.group(2)
        if PLACEHOLDER.search(raw):
            continue
        if raw.startswith(HISTORICAL_PREFIXES):
            continue
        resolved = next((c for c in _candidate_paths(root, path, raw) if c.is_file()), None)
        if resolved is None:
            failures.append(f"{rel}: missing docs path '{raw}'")
            continue
        if fragment:
            reason = _check_anchor(resolved, fragment)
            if reason is not None:
                failures.append(f"{rel}: {raw}{fragment} [{reason}]")
    return rel, failures


def _collect_doc_paths(node: object, paths: set[str]) -> None:
    if isinstance(node, dict):
        for value in node.values():
            _collect_doc_paths(value, paths)
    elif isinstance(node, list):
        for value in node:
            _collect_doc_paths(value, paths)
    elif isinstance(node, str):
        for match in DOC_PATH.finditer(node):
            paths.add(match.group(1))


def _help_locale_sets(root: Path) -> dict[str, set[str]]:
    sets: dict[str, set[str]] = {}
    for path in sorted(root.glob(HELP_GLOB)):
        locale = path.parent.name
        data = json.loads(path.read_text(encoding="utf-8"))
        paths: set[str] = set()
        _collect_doc_paths(data, paths)
        sets[locale] = paths
    return sets


def _locale_parity(root: Path) -> list[str]:
    sets = _help_locale_sets(root)
    if len(sets) < 2:
        return []
    locales = sorted(sets)
    reference = sets[locales[0]]
    failures: list[str] = []
    for locale in locales[1:]:
        only_ref = sorted(reference - sets[locale])
        only_loc = sorted(sets[locale] - reference)
        if only_ref:
            failures.append(f"{locale}: missing help paths present in {locales[0]}: {only_ref}")
        if only_loc:
            failures.append(f"{locales[0]}: missing help paths present in {locale}: {only_loc}")
    return failures


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--report",
        action="store_true",
        help="Print the inventory but exit 0 even when paths are missing",
    )
    args = parser.parse_args()

    root = Path(__file__).resolve().parents[2]
    files: dict[str, Path] = {}
    for pattern in SCAN_GLOBS:
        for path in root.glob(pattern):
            if not path.is_file():
                continue
            if any(part in EXCLUDE_PARTS for part in path.relative_to(root).parts):
                continue
            files[path.relative_to(root).as_posix()] = path

    failures: list[str] = []
    checked = 0
    for rel in sorted(files):
        _, file_failures = _scan_file(root, files[rel])
        checked += 1
        failures.extend(file_failures)
    failures.extend(_locale_parity(root))

    print(f"Checked {checked} files: {len(failures)} missing or broken docs paths.")
    if failures:
        print()
        for failure in failures:
            print(f"  {failure}")
        if not args.report:
            sys.exit(1)
    else:
        print("All documentation paths are valid.")


if __name__ == "__main__":
    main()
