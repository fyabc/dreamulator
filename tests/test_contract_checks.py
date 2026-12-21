"""Tests for cross-file contract checks and change-impact warnings."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from scripts.dev import check_change_impact as impact
from scripts.dev import contract_checks as checks

if TYPE_CHECKING:
    from pathlib import Path


def _write(root: Path, relative: str, text: str) -> None:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def test_i18n_parity_normalizes_plural_suffixes(tmp_path: Path) -> None:
    _write(
        tmp_path,
        "frontend/src/i18n/locales/zh-CN/common.json",
        json.dumps({"items": {"count": "{{count}} 项"}}),
    )
    _write(
        tmp_path,
        "frontend/src/i18n/locales/en/common.json",
        json.dumps({"items": {"count_one": "{{count}} item", "count_other": "{{count}} items"}}),
    )
    assert checks.i18n_issues(tmp_path) == []
    _write(
        tmp_path,
        "frontend/src/i18n/locales/en/common.json",
        json.dumps({"other": {"label": "Other"}}),
    )
    assert checks.i18n_issues(tmp_path) == [
        "i18n common.json: zh-CN 有、en 缺少 items.count",
        "i18n common.json: en 有、zh-CN 缺少 other.label",
    ]


def test_literal_i18n_keys_are_checked_against_locale_leaves(tmp_path: Path) -> None:
    _write(
        tmp_path, "frontend/src/i18n/locales/zh-CN/common.json", json.dumps({"ok": {"label": "好"}})
    )
    _write(
        tmp_path, "frontend/src/i18n/locales/en/common.json", json.dumps({"ok": {"label": "Good"}})
    )
    _write(tmp_path, "frontend/src/App.tsx", "t('ok.label')\nt('missing.label')\n")
    issues = checks.literal_i18n_issues(tmp_path)
    assert issues == ["frontend/src/App.tsx:2: i18n key 不存在 missing.label"]


def test_parameter_registry_bilingual_copy_check(tmp_path: Path) -> None:
    _write(
        tmp_path,
        "src/dreamulator/parameter_registry.json",
        json.dumps({"parameters": [{"id": "planet.albedo"}]}),
    )
    _write(
        tmp_path,
        "frontend/src/i18n/locales/zh-CN/map.json",
        json.dumps(
            {
                "parameterLab": {
                    "params": {"planet": {"albedo": {"label": "反照率", "help": "说明"}}}
                }
            }
        ),
    )
    _write(
        tmp_path,
        "frontend/src/i18n/locales/en/map.json",
        json.dumps(
            {
                "parameterLab": {
                    "params": {"planet": {"albedo": {"label": "Albedo", "help": "Help"}}}
                }
            }
        ),
    )
    assert checks.parameter_registry_issues(tmp_path) == []
    _write(
        tmp_path,
        "frontend/src/i18n/locales/en/map.json",
        json.dumps(
            {"parameterLab": {"params": {"planet": {"albedo": {"label": "Albedo", "help": ""}}}}}
        ),
    )
    assert checks.parameter_registry_issues(tmp_path) == [
        "参数词条缺失或非法：en planet.albedo.help"
    ]


def test_static_client_delegation_check(tmp_path: Path) -> None:
    _write(tmp_path, "frontend/src/api/client.ts", "staticApi.present()\nstaticApi.missing()\n")
    _write(
        tmp_path,
        "frontend/src/api/staticClient.ts",
        "const staticApi = {\n  present: async () => null,\n}\n",
    )
    assert checks.static_client_issues(tmp_path) == [
        "client.ts 委托的静态方法未在 staticClient.ts 定义：missing"
    ]


def test_change_impact_warns_for_missing_companion_changes(tmp_path: Path) -> None:
    _write(tmp_path, "frontend/src/i18n/locales/zh-CN/common.json", json.dumps({"a": "甲"}))
    _write(tmp_path, "frontend/src/i18n/locales/en/common.json", json.dumps({"a": "A"}))
    warnings = impact.impact_warnings({"frontend/src/api/client.ts"}, root=tmp_path)
    assert any("能力清单或能力矩阵" in warning for warning in warnings)
    assert any("对应测试" in warning for warning in warnings)
    warnings = impact.impact_warnings(
        {
            "frontend/src/api/client.ts",
            "docs/design/pipelines/frontend/static-capability-matrix.md",
            "tests/test_result_contract.py",
        },
        root=tmp_path,
    )
    assert warnings == []
    warnings = impact.impact_warnings({"src/dreamulator/parameter_registry.json"}, root=tmp_path)
    assert any("map.json" in warning for warning in warnings)


def test_change_impact_checks_locale_changes_and_deleted_ui_references(tmp_path: Path) -> None:
    _write(
        tmp_path, "frontend/src/i18n/locales/zh-CN/common.json", json.dumps({"a": "甲", "b": "乙"})
    )
    _write(tmp_path, "frontend/src/i18n/locales/en/common.json", json.dumps({"a": "A"}))
    _write(tmp_path, "frontend/src/OldPanel.tsx", "export const OldPanel = 1\n")
    _write(tmp_path, "frontend/src/Page.tsx", "import { OldPanel } from './OldPanel'\n")
    warnings = impact.impact_warnings(
        {"frontend/src/i18n/locales/en/common.json"},
        {"frontend/src/OldPanel.tsx"},
        root=tmp_path,
    )
    assert any("i18n common.json" in warning for warning in warnings)
    assert any("OldPanel" in warning for warning in warnings)
