"""Tests for the machine-readable static capability manifest and matrix table."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from scripts.dev import check_capability_matrix as matrix

if TYPE_CHECKING:
    from pathlib import Path


def _write(root: Path, relative: str, text: str = "x\n") -> None:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _fixture(tmp_path: Path, *, methods: list[str] | None = None) -> tuple[Path, Path, Path]:
    _write(tmp_path, "frontend/src/feature.ts")
    _write(tmp_path, "tests/test_feature.py")
    _write(
        tmp_path,
        "frontend/src/api/staticClient.ts",
        "const staticApi = {\n  getThing: async () => null,\n}\n",
    )
    _write(tmp_path, "frontend/src/api/client.ts", "staticApi.getThing()\n")
    manifest = {
        "schema": "static-capability-matrix-v1",
        "rows": [
            {
                "id": "thing",
                "name": "Things",
                "static": "可",
                "api": "可",
                "cli": "可",
                "notes": "测试行",
                "ui": ["world"],
                "files": ["frontend/src/feature.ts"],
                "static_evidence": ["frontend/src/feature.ts"],
                "tests": ["tests/test_feature.py"],
                "static_client": methods if methods is not None else ["getThing"],
            }
        ],
    }
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
    matrix_path = tmp_path / "matrix.md"
    matrix_path.write_text(
        f"# Matrix\n\n{matrix.START}\n{matrix.render_table(manifest)}\n{matrix.END}\n",
        encoding="utf-8",
    )
    return tmp_path, manifest_path, matrix_path


def test_capability_manifest_matches_rendered_matrix(tmp_path: Path) -> None:
    root, manifest_path, matrix_path = _fixture(tmp_path)
    assert matrix.matrix_issues(root, manifest_path, matrix_path) == []


def test_capability_manifest_reports_missing_evidence_and_drift(tmp_path: Path) -> None:
    root, manifest_path, matrix_path = _fixture(tmp_path, methods=["missingMethod"])
    (root / "frontend/src/feature.ts").unlink()
    matrix_path.write_text(
        "# Matrix\n\n<!-- capability-matrix:start -->\nwrong\n<!-- capability-matrix:end -->\n",
        encoding="utf-8",
    )
    issues = matrix.matrix_issues(root, manifest_path, matrix_path)
    assert any("不存在" in issue for issue in issues)
    assert any("staticClient.ts 缺少方法" in issue for issue in issues)
    assert any("能力矩阵表" in issue for issue in issues)


def test_capability_matrix_update_is_generated_from_manifest(tmp_path: Path) -> None:
    root, manifest_path, matrix_path = _fixture(tmp_path)
    matrix_path.write_text(
        "# Matrix\n\n<!-- capability-matrix:start -->\nold\n<!-- capability-matrix:end -->\n",
        encoding="utf-8",
    )
    matrix.update_matrix(root, manifest_path, matrix_path)
    assert matrix.matrix_issues(root, manifest_path, matrix_path) == []
    assert "| Things |" in matrix_path.read_text(encoding="utf-8")


def test_repository_capability_manifest_is_valid() -> None:
    assert matrix.matrix_issues() == []
