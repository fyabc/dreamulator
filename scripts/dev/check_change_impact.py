#!/usr/bin/env python3
"""Warn about required companion changes for API, fixture, locale and entry edits.

This starts as an advisory gate for pre-push and CI. It prints warnings and exits
0 unless ``--strict`` is passed.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from scripts.dev import contract_checks  # noqa: E402

API_SYNC_FILES = {
    "frontend/src/api/client.ts",
    "frontend/src/api/staticClient.ts",
    "scripts/release/export_static.py",
}
CAPABILITY_FILES = {
    "docs/design/pipelines/frontend/static-capability-manifest.json",
    "docs/design/pipelines/frontend/static-capability-matrix.md",
}
PARAMETER_FILES = {
    "src/dreamulator/parameter_registry.json",
    "src/dreamulator/parameter_registry.py",
}
PARAMETER_LOCALES = {
    "frontend/src/i18n/locales/zh-CN/map.json",
    "frontend/src/i18n/locales/en/map.json",
}
PARAMETER_TESTS = {
    "tests/test_parameter_registry.py",
    "tests/test_api/test_parameter_lab.py",
    "frontend/src/api/parameterRegistry.test.ts",
}
LOCALE_PREFIX = "frontend/src/i18n/locales/"


def _git(root: Path, *args: str) -> list[str]:
    result = subprocess.run(
        ["git", *args], cwd=root, check=False, capture_output=True, encoding="utf-8"
    )
    if result.returncode:
        return []
    return [line for line in result.stdout.splitlines() if line]


def changed_files(root: Path = ROOT, base: str = "HEAD") -> tuple[set[str], set[str]]:
    """Return (changed, deleted) paths relative to ``base`` plus untracked files."""
    root = root.resolve()
    changed = set(_git(root, "diff", "--name-only", "--no-renames", "--diff-filter=ACMR", base))
    deleted = set(_git(root, "diff", "--name-only", "--no-renames", "--diff-filter=D", base))
    changed.update(_git(root, "ls-files", "--others", "--exclude-standard"))
    return changed, deleted


def _is_test(path: str) -> bool:
    return path.startswith("tests/") or ".test." in path or path.endswith("_test.py")


def _ui_delete_residue(root: Path, deleted: set[str]) -> list[str]:
    issues: list[str] = []
    source_root = root / "frontend/src"
    if not source_root.is_dir():
        return issues
    sources = [
        path
        for path in source_root.rglob("*")
        if path.is_file() and path.suffix in {".ts", ".tsx", ".json"}
    ]
    for relative in sorted(deleted):
        path = Path(relative)
        if not relative.startswith("frontend/src/") or path.suffix not in {".ts", ".tsx"}:
            continue
        if _is_test(relative) or path.stem in {"index", "main", "types"}:
            continue
        stem = path.stem
        for candidate in sources:
            if candidate.relative_to(root).as_posix() == relative:
                continue
            text = candidate.read_text(encoding="utf-8", errors="replace")
            if stem in text:
                issues.append(
                    f"删除了旧 UI 文件 {relative}，但 {candidate.relative_to(root).as_posix()} "
                    f"仍出现 {stem}；请同步清理引用、文案和文档"
                )
                break
    return issues


def impact_warnings(
    changed: set[str], deleted: set[str] | None = None, root: Path = ROOT
) -> list[str]:
    root = root.resolve()
    deleted = deleted or set()
    warnings: list[str] = []
    if changed & API_SYNC_FILES:
        if not changed & CAPABILITY_FILES:
            warnings.append(
                "修改了 API/静态导出三件套，但未同步静态能力清单或能力矩阵 "
                f"({', '.join(sorted(API_SYNC_FILES))})"
            )
        if not any(_is_test(path) for path in changed):
            warnings.append("修改了 API/静态导出三件套，但未同步对应测试")
    if changed & PARAMETER_FILES:
        if not set(PARAMETER_LOCALES).issubset(changed):
            warnings.append("修改了参数注册表，但未同时更新中英文 map.json 的词条")
        if not changed & PARAMETER_TESTS:
            warnings.append("修改了参数注册表，但未同步参数注册表或参数实验台测试")
        registry_issues = contract_checks.parameter_registry_issues(root)
        warnings.extend(registry_issues)
    if any(path.startswith(LOCALE_PREFIX) for path in changed):
        warnings.extend(contract_checks.i18n_issues(root))
        warnings.extend(contract_checks.literal_i18n_issues(root))
    warnings.extend(_ui_delete_residue(root, deleted))
    return warnings


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="HEAD", help="Git base for changed paths")
    parser.add_argument("--strict", action="store_true", help="Exit 1 when warnings are found")
    args = parser.parse_args()
    changed, deleted = changed_files(ROOT, args.base)
    warnings = impact_warnings(changed, deleted, ROOT)
    for warning in warnings:
        print(f"[change-impact] {warning}")
    if not warnings:
        print("[change-impact] No companion-change warnings.")
    return 1 if args.strict and warnings else 0


if __name__ == "__main__":
    raise SystemExit(main())
