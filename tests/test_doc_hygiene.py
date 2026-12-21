"""Regression tests for the changed-document gate."""

import subprocess
from pathlib import Path

import pytest

from scripts.dev.check_docs import CHECKS, SCOPES, deprecated_copy_issues, hygiene_issues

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


def test_check_docs_covers_usage_and_full_public_scope() -> None:
    commands = [" ".join(check) for check in CHECKS]
    assert any(
        "docs/usage" in command and "--allow-missing-symbols" not in command for command in commands
    )
    broad = next(
        command
        for command in commands
        if "--allow-missing-symbols" in command and "docs/knowledge" in command
    )
    for scope in (
        "README.md",
        "scripts/README.md",
        "docs/design/architecture.md",
        "docs/design/roadmap.md",
        "docs/worldbuilding",
        "docs/ucc",
        "packages",
        ".agents/skills",
    ):
        assert scope in broad
    assert ".agents/skills" in SCOPES


def test_changed_docs_reject_historical_wording_but_allow_archives(repo: tuple[Path, str]) -> None:
    root, base = repo
    _write(root, PIPELINE, "# 实现\n\n这个流程此前采用旧参数。\n")
    assert hygiene_issues(root, base) == [
        f"{PIPELINE}:3: 新增的公开文档含历史表述「此前」，请写当前设定（历史留在 git/CHANGELOG）"
    ]
    _write(root, "docs/design/audit/wave99.md", "# 审计\n\n该流程已修正，旧值不再使用。\n")
    assert hygiene_issues(root, base) == [
        f"{PIPELINE}:3: 新增的公开文档含历史表述「此前」，请写当前设定（历史留在 git/CHANGELOG）"
    ]


def test_skill_documents_are_in_changed_text_scope(repo: tuple[Path, str]) -> None:
    root, base = repo
    path = ".agents/skills/example/SKILL.md"
    _write(root, path, "# 技能\n\n这个流程此前采用旧参数。\n")
    assert hygiene_issues(root, base) == [
        f"{path}:3: 新增的公开文档含历史表述「此前」，请写当前设定（历史留在 git/CHANGELOG）"
    ]


def test_deprecated_copy_blacklist_scans_docs_and_locales(tmp_path: Path) -> None:
    _write(tmp_path, str(Path("docs") / "usage" / "old.md"), "旧的区域数据来源入口\n")
    _write(
        tmp_path,
        "frontend/src/i18n/locales/zh-CN/map.json",
        '{"label": "区域数据来源"}',
    )
    _write(tmp_path, "docs/design/audit/wave99.md", "区域数据来源")
    issues = deprecated_copy_issues(tmp_path, ("区域数据来源",))
    assert issues == [
        "docs/usage/" + "old.md:1: 含已废弃的界面文案或符号「区域数据来源」",
        "frontend/src/i18n/locales/zh-CN/map.json:1: 含已废弃的界面文案或符号「区域数据来源」",
    ]
