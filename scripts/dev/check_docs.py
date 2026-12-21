#!/usr/bin/env python3
"""Run the documentation checks and enforce handbook rules on changed public text."""

from __future__ import annotations

import argparse
import difflib
import re
import subprocess
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCOPES = ("docs", "packages", "README.md", "README.zh-CN.md", "scripts/README.md")
PROPOSALS = Path("docs/design/proposals")
PIPELINES = Path("docs/design/pipelines")
STATUS = re.compile(
    r"^(?:\*\*)?状态(?:\*\*)?[：:]\s*(草案|已接受|部分实现|已实现|已否证终止)(?=$|[\s。；，])", re.M
)
DATE = re.compile(r"立项日期[：:]?\s*(\d{4}-\d{2}(?:-\d{2})?)(?![-\d])")
IMPLEMENTATION = re.compile(r"^现行实现[：:].*$", re.M)
LINK = re.compile(r"\]\(([^)\s]+)\)")
PRIVATE_PATH = re.compile(
    r"(?<![\w-])private[/\\]|/cpfs\d*/|/mnt/workspace/|(?<![\w/])/root/"
    r"|[A-Z]:[/\\]Users[/\\]|file://|https?://[^\s/)]+/[^\s/)]+/ide/proxy/",
    re.IGNORECASE,
)
CHECKS = (
    ("check_doc_refs.py",),
    ("check_doc_refs.py", "--docs", "docs/usage"),
    ("check_doc_refs.py", "--docs", "docs/design/proposals", "--allow-missing-symbols"),
    (
        "check_doc_refs.py",
        "--docs",
        "docs/design/architecture.md",
        "docs/design/data-model.md",
        "docs/design/roadmap.md",
        "docs/design/competitor-analysis.md",
        "docs/design/audit-plan.md",
        "docs/design/profiling.md",
        "docs/design/performance-optimizations.md",
        "docs/design/web-gcm-and-frontend.md",
        "docs/design/frontend-3d-viewer.md",
        "README.md",
        "README.zh-CN.md",
        "scripts/README.md",
        "docs/knowledge",
        "docs/worldbuilding",
        "docs/ucc",
        "packages/conlang/docs",
        ".agents/skills",
        "--allow-missing-symbols",
    ),
    ("check_code_doc_paths.py",),
    ("check_markdown_links.py",),
)


def _git(root: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args], cwd=root, check=check, capture_output=True, encoding="utf-8"
    )


def _header(text: str) -> str:
    lines = iter(text.splitlines())
    for line in lines:
        if line.lstrip().startswith("# "):
            break
    header: list[str] = []
    for line in lines:
        if not line.strip() and not header:
            continue
        if not line.startswith(">"):
            break
        header.append(line[1:].strip())
    return "\n".join(header)


def _header_issues(root: Path, path: Path, header: str) -> list[str]:
    issues: list[str] = []
    status = STATUS.search(header)
    if not status:
        issues.append("文首需要规范的提案状态")
    started = DATE.search(header)
    if started:
        value = started[1]
        try:
            date.fromisoformat(value if len(value) == 10 else value + "-01")
        except ValueError:
            issues.append("立项日期无效")
    elif "长期文档，无单独立项日期" not in header:
        issues.append("文首需要立项日期或长期文档说明")
    if status and status[1] == "部分实现":
        entry = IMPLEMENTATION.search(header)
        links = LINK.findall(entry[0]) if entry else []
        targets = [(root / path.parent / link.split("#", 1)[0]).resolve() for link in links]
        if not any(
            target.suffix == ".md" and target.is_file() and target.is_relative_to(root / PIPELINES)
            for target in targets
        ):
            issues.append("部分实现的提案需要在现行实现栏链接管线文档")
    return issues


def hygiene_issues(root: Path, base: str) -> list[str]:
    """Check new proposal headers and newly added private paths against the comparison tree."""
    root = root.resolve()
    if base and set(base) == {"0"}:
        base = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
    tree = _git(root, "rev-parse", "--verify", f"{base}^{{tree}}").stdout.strip()
    changed = _git(
        root, "diff", "--name-only", "--no-renames", "--diff-filter=ACM", "-z", tree, "--", *SCOPES
    ).stdout
    added = _git(root, "ls-files", "--others", "--exclude-standard", "-z", "--", *SCOPES).stdout
    issues: list[str] = []
    for name in sorted(set(changed.split("\0")) | set(added.split("\0"))):
        path = Path(name)
        if path.suffix != ".md" or path.name in {"AGENTS.md", "CLAUDE.md"}:
            continue
        full_path = root / path
        if not full_path.is_file():
            continue
        current = full_path.read_text(encoding="utf-8")
        original = _git(root, "show", f"{tree}:{name}", check=False)
        before = original.stdout if original.returncode == 0 else ""
        if path.is_relative_to(PROPOSALS) and (
            original.returncode != 0 or _header(before) != _header(current)
        ):
            issues.extend(
                f"{name}: {issue}" for issue in _header_issues(root, path, _header(current))
            )
        lines = current.splitlines()
        diff = difflib.SequenceMatcher(None, before.splitlines(), lines, autojunk=False)
        for operation, _, _, start, end in diff.get_opcodes():
            if operation in {"insert", "replace"}:
                issues.extend(
                    f"{name}:{index + 1}: 新增的公开文档内容含本机路径或地址"
                    for index in range(start, end)
                    if PRIVATE_PATH.search(lines[index])
                )
    return issues


def main() -> int:
    """Use the same checks in a worktree, pre-push, and CI."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="HEAD", help="Git base for the changed-text checks")
    args = parser.parse_args()
    for check in CHECKS:
        result = subprocess.run(
            [sys.executable, str(ROOT / "scripts/dev" / check[0]), *check[1:]],
            cwd=ROOT,
            check=False,
        )
        if result.returncode:
            return result.returncode
    try:
        issues = hygiene_issues(ROOT, args.base)
    except subprocess.CalledProcessError as error:
        print(error.stderr.strip(), file=sys.stderr)
        return 1
    if issues:
        print("\n".join(issues), file=sys.stderr)
        return 1
    print("Changed Markdown hygiene checks passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
