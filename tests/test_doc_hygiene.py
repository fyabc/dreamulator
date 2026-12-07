"""Regression tests for the changed-document gate."""

import subprocess
from pathlib import Path

import pytest

from scripts.dev.check_docs import hygiene_issues

PROPOSALS = "docs/design/proposals/climate"
PIPELINES = "docs/design/pipelines/climate"
PROPOSAL = f"{PROPOSALS}/example.md"
PIPELINE = f"{PIPELINES}/example.md"


def _write(root: Path, path: str, text: str) -> None:
    target = root / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")


@pytest.fixture
def repo(tmp_path: Path) -> tuple[Path, str]:
    subprocess.run(["git", "init", "--quiet"], cwd=tmp_path, check=True)
    _write(tmp_path, PROPOSAL, "# 旧提案\n\n旧文档有工作目录 private/old。\n")
    _write(tmp_path, PIPELINE, "# 实现\n")
    subprocess.run(["git", "add", "."], cwd=tmp_path, check=True)
    tree = subprocess.check_output(["git", "write-tree"], cwd=tmp_path, encoding="utf-8").strip()
    return tmp_path, tree


def test_only_changed_headers_and_new_private_paths_are_gated(repo: tuple[Path, str]) -> None:
    root, base = repo
    path = root / PROPOSAL
    old = path.read_text(encoding="utf-8")
    _write(root, PROPOSAL, old + "\n补一条公开说明。\n")
    assert hygiene_issues(root, base) == []
    _write(root, PROPOSAL, old + "\n新增本机地址 https://host.example/session/ide/proxy/8001/。\n")
    assert hygiene_issues(root, base) == [f"{PROPOSAL}:5: 新增的公开文档内容含本机路径或地址"]


def test_changed_partial_status_requires_a_pipeline_link(repo: tuple[Path, str]) -> None:
    root, base = repo
    header = "# 提案\n\n> 状态：部分实现。立项日期：2026-12-08。\n"
    _write(root, PROPOSAL, header + "> 现行实现：[非管线文件](example.md)\n")
    assert hygiene_issues(root, base) == [f"{PROPOSAL}: 部分实现的提案需要在现行实现栏链接管线文档"]
    _write(root, PROPOSAL, header + "> 现行实现：[气候管线](../../pipelines/climate/example.md)\n")
    assert hygiene_issues(root, base) == []


def test_new_proposal_requires_status_and_valid_date(repo: tuple[Path, str]) -> None:
    root, base = repo
    path = f"{PROPOSALS}/new.md"
    _write(root, path, "# 新提案\n\n> 立项日期：2026-02-30。\n")
    assert hygiene_issues(root, base) == [
        f"{path}: 文首需要规范的提案状态",
        f"{path}: 立项日期无效",
    ]
