#!/usr/bin/env python3
"""Validate the machine-readable capability manifest and its Markdown table.

The manifest is the single source for the three-end capability table. Source
and test paths must exist, every listed static API method must be defined in
``staticClient.ts`` and delegated from ``client.ts``, and the Markdown table
between the capability-matrix markers must match the manifest exactly.
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
MANIFEST = Path("docs/design/pipelines/frontend/static-capability-manifest.json")
MATRIX = Path("docs/design/pipelines/frontend/static-capability-matrix.md")
CREATION = Path("src/dreamulator/world_creation.json")
START = "<!-- capability-matrix:start -->"
END = "<!-- capability-matrix:end -->"
EXPORT_SCRIPT = Path("scripts/release/export_static.py")
CLIENT = Path("frontend/src/api/client.ts")
STATIC_CLIENT = Path("frontend/src/api/staticClient.ts")
ROW_KEYS = {
    "id",
    "name",
    "static",
    "api",
    "cli",
    "notes",
    "ui",
    "files",
    "static_evidence",
    "tests",
}
UI_SURFACES = {
    "world",
    "data",
    "map2d",
    "map3d",
    "region",
    "explorer",
    "sky",
    "stellar",
    "lab",
    "civmap",
    "developer",
    "cli",
    "api",
}
_TABLE_HEADER = "| 流程 | 静态 | API | CLI | 依赖与静态阻塞点 |\n|---|---|---|---|---|"


def _cell(value: str) -> str:
    return value.replace("|", "\\|")


def _build_tables(grid: dict[str, Any], labels: dict[str, str]) -> str:
    faces = grid["faces"]
    pixels = grid["terrainFaces"]
    limit = grid["browserMaxTerrainFace"]
    max_cells = 6 * max(faces.values()) ** 2
    lines = [
        "#### 环境模拟档位",
        "",
        "| 两端共用的档位 | 每面边长 | 全球格数 |",
        "|---|---:|---:|",
    ]
    for key, side in faces.items():
        lines.append(f"| {labels[key]} `{key}` | {side} 格 | {6 * side**2:,} 格 |")
    lines.extend(
        [
            "",
            f"Cortial 和高度图导入还可指定 {grid['min']:,} 至 {max_cells:,} 格的预算。"
            "系统将每面边长取到最接近的偶数，至少为 6 格。Material 只接受表中档位对应的格数。",
            "",
            "#### 生成地形的默认配置",
            "",
            "表中列出首次进入新建页且没有导入配置时的类地 Material 默认值。"
            "窄屏指视口宽度小于 1024 个 CSS 像素。CLI 和直接调用 API 均不依赖屏幕宽度。",
            "",
            "| 创建入口 | 环境模拟 | 地形与水文每面默认边长 | 可选边长（像素） |",
            "|---|---|---:|---|",
        ]
    )
    for entry, quality, static in (
        ("静态站宽屏", "standard", True),
        ("静态站窄屏", "draft", True),
        ("本机 API 网页宽屏", "standard", False),
        ("本机 API 网页窄屏", "draft", False),
        ("CLI 和直接调用 API", "standard", False),
    ):
        choices = "、".join(str(p) for p in pixels if not static or p <= limit)
        default = pixels[0] if static else max(pixels)
        lines.append(f"| {entry} | {labels[quality]} | {default} 像素 | {choices} |")
    return "\n".join(lines)


def render_table(manifest: dict[str, Any], root: Path = ROOT) -> str:
    lines = [_TABLE_HEADER]
    if "grid_labels" in manifest:
        grid = json.loads((root / CREATION).read_text(encoding="utf-8"))["grid"]
        lines.insert(0, _build_tables(grid, manifest["grid_labels"]) + "\n\n### 各端操作与限制\n")
    for row in manifest["rows"]:
        lines.append(
            f"| {_cell(row['name'])} | {_cell(row['static'])} | {_cell(row['api'])} | "
            f"{_cell(row['cli'])} | {_cell(row['notes'])} |"
        )
    return "\n".join(lines)


def _matrix_table(text: str) -> tuple[int, int] | None:
    start = text.find(START)
    end = text.find(END)
    if start < 0 or end < 0 or end < start:
        return None
    return start + len(START), end


def matrix_issues(
    root: Path = ROOT,
    manifest_path: Path | None = None,
    matrix_path: Path | None = None,
) -> list[str]:
    root = root.resolve()
    manifest_path = (root / (manifest_path or MANIFEST)).resolve()
    matrix_path = (root / (matrix_path or MATRIX)).resolve()
    issues: list[str] = []
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError) as error:
        return [f"{MANIFEST}: 无法读取能力清单（{error}）"]
    if manifest.get("schema") != "static-capability-matrix-v1":
        issues.append(f"{MANIFEST}: schema 需要为 static-capability-matrix-v1")
    rows = manifest.get("rows")
    if not isinstance(rows, list) or not rows:
        return issues + [f"{MANIFEST}: rows 必须是非空数组"]

    static_path, client_path = root / STATIC_CLIENT, root / CLIENT
    static_ts = static_path.read_text(encoding="utf-8") if static_path.is_file() else ""
    client_ts = client_path.read_text(encoding="utf-8") if client_path.is_file() else ""
    method = re.compile(r"^  (?:async )?(\w+)(?:\(|:\s*(?:async )?(?:\(|\w+,\s*$))", re.M)
    defined = set(method.findall(static_ts))
    delegated = set(re.findall(r"staticApi\.(\w+)", client_ts))

    seen: set[str] = set()
    for index, row in enumerate(rows):
        where = f"{MANIFEST} rows[{index}]"
        if not isinstance(row, dict):
            issues.append(f"{where}: 行必须是对象")
            continue
        missing = ROW_KEYS - set(row)
        if missing:
            issues.append(f"{where}: 缺少字段 {sorted(missing)}")
            continue
        row_id = row["id"]
        if not isinstance(row_id, str) or not row_id:
            issues.append(f"{where}: id 必须是非空字符串")
        elif row_id in seen:
            issues.append(f"{where}: id 重复 {row_id}")
        else:
            seen.add(row_id)
            where = f"{MANIFEST} {row_id}"
        for key in ("name", "static", "api", "cli", "notes"):
            if not isinstance(row[key], str) or not row[key].strip():
                issues.append(f"{where}: {key} 必须是非空字符串")
        surfaces = row["ui"]
        if (
            not isinstance(surfaces, list)
            or not surfaces
            or any(not isinstance(item, str) or item not in UI_SURFACES for item in surfaces)
        ):
            issues.append(f"{where}: ui 必须是受支持的界面表面列表 {sorted(UI_SURFACES)}")
        for field in ("files", "static_evidence", "tests"):
            paths = row[field]
            if not isinstance(paths, list) or any(not isinstance(item, str) for item in paths):
                issues.append(f"{where}: {field} 必须是路径数组")
                continue
            for relative in paths:
                if not (root / relative).is_file():
                    issues.append(f"{where}: {field} 指向不存在的文件 {relative}")
        if not str(row["static"]).startswith(("不可", "无前端")) and not row["static_evidence"]:
            issues.append(f"{where}: 静态可用行需要 static_evidence")
        if not row["tests"] and not str(row.get("verification_note", "")).strip():
            issues.append(f"{where}: 需要测试文件或 verification_note")
        methods = row.get("static_client", [])
        if not isinstance(methods, list) or any(not isinstance(item, str) for item in methods):
            issues.append(f"{where}: static_client 必须是字符串数组")
        else:
            for method in methods:
                if method not in defined:
                    issues.append(f"{where}: staticClient.ts 缺少方法 {method}")
                if method not in delegated:
                    issues.append(f"{where}: client.ts 未委托 staticApi.{method}")

    text = matrix_path.read_text(encoding="utf-8") if matrix_path.is_file() else ""
    bounds = _matrix_table(text)
    if bounds is None:
        issues.append(f"{MATRIX}: 缺少能力矩阵生成标记 {START} / {END}")
    else:
        current = text[bounds[0] : bounds[1]].strip("\n")
        expected = render_table(manifest, root)
        if current != expected:
            issues.append(f"{MATRIX}: 能力矩阵表与 {MANIFEST} 不一致；运行 --update 重新生成")
    return issues


def update_matrix(
    root: Path = ROOT,
    manifest_path: Path | None = None,
    matrix_path: Path | None = None,
) -> None:
    root = root.resolve()
    manifest_path = (root / (manifest_path or MANIFEST)).resolve()
    matrix_path = (root / (matrix_path or MATRIX)).resolve()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    text = matrix_path.read_text(encoding="utf-8")
    bounds = _matrix_table(text)
    if bounds is None:
        raise ValueError(f"{matrix_path} lacks {START} / {END}")
    matrix_path.write_text(
        text[: bounds[0]] + "\n" + render_table(manifest, root) + "\n" + text[bounds[1] :],
        encoding="utf-8",
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--update", action="store_true", help="Rewrite the matrix table from the manifest"
    )
    args = parser.parse_args()
    if args.update:
        update_matrix()
        print("Capability matrix table updated.")
        return 0
    issues = matrix_issues()
    if issues:
        print("\n".join(issues))
        return 1
    print("Capability manifest and matrix checks passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
