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


def test_grid_tables_follow_creation_rules(tmp_path: Path) -> None:
    root, manifest_path, matrix_path = _fixture(tmp_path)
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["grid_labels"] = {"draft": "快速", "standard": "标准", "fine": "精细"}
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    rules = json.loads((matrix.ROOT / matrix.CREATION).read_text(encoding="utf-8"))
    grid = rules["grid"]
    grid["faces"]["fine"] = 200
    grid["terrainFaces"] = [240, 480, 960]
    grid["browserMaxTerrainFace"] = 480
    _write(root, matrix.CREATION.as_posix(), json.dumps(rules))
    matrix.update_matrix(root, manifest_path, matrix_path)
    text = matrix_path.read_text(encoding="utf-8")
    assert "| 精细 `fine` | 200 格 | 240,000 格 |" in text
    assert "| 静态站窄屏 | 快速 | 240 像素 | 240、480 |" in text
    assert "| 本机 API 网页窄屏 | 快速 | 960 像素 | 240、480、960 |" in text
    assert matrix.matrix_issues(root, manifest_path, matrix_path) == []
    grid["browserMaxTerrainFace"] = 960
    _write(root, matrix.CREATION.as_posix(), json.dumps(rules))
    assert any(
        "能力矩阵表" in issue for issue in matrix.matrix_issues(root, manifest_path, matrix_path)
    )


def test_documented_defaults_match_world_creation() -> None:
    from dreamulator.map.elevation_input import imported_face_pixels
    from dreamulator.models.settlement import SettlementConfig
    from dreamulator.world_creation import GRID_PRESETS, HEIGHTMAP_CELLS, WorldCreateRequest
    from dreamulator.world_manager import WorldManager

    request = WorldCreateRequest(name="sample")
    templates = {t.id: t for t in WorldManager.list_templates(starters_only=True)}
    starter = templates[request.template]
    assert starter.id == "earthlike" and starter.plate_algorithm == "material"
    assert request.resolve_cells(starter.num_nodes, material=True) == GRID_PRESETS["standard"]
    assert GRID_PRESETS["standard"] == HEIGHTMAP_CELLS
    assert templates["minimal"].plate_algorithm == "cortial2019"
    assert templates["minimal"].material_section is None
    assert templates["minimal"].num_nodes == 101_400
    assert imported_face_pixels(2048, 1024, 160) == 512
    assert SettlementConfig().grid_level == 1 and SettlementConfig().naming == "regional"
    text = (matrix.ROOT / matrix.MATRIX).read_text(encoding="utf-8")
    assert f"| CLI 和直接调用 API | 标准 | {starter.precision.terrain_face_pixels} 像素 |" in text
