"""Send the map's original samples to the web raster renderer in one Node process."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import numpy as np

from .grid_columns import cell_column
from .mesh_columns import cube_grid_spec
from .models import CubeSurfaceGrid, MapMetadata, SurfaceGrid
from .node_runtime import node_ts_runtime

_PACKAGE = Path(__file__).resolve().parents[1]


def render_web_layers(
    layers: list[str], width: int, mesh: SurfaceGrid, meta: MapMetadata, elevation: Path
) -> tuple[dict[str, np.ndarray], dict[str, dict[str, Any]]]:
    """Return north-first RGBA and renderer metadata before opening the output files."""
    node = node_ts_runtime()
    if not node:
        raise ValueError("Browser rendering requires Node.js 22.18+ or use --use-local-render")
    source = _PACKAGE / "_node_map/frontend/src/viewers"
    if not source.is_dir():
        source = _PACKAGE.parents[1] / "frontend/src/viewers"
    if not source.is_dir():
        raise ValueError("The shared map renderer is missing from this installation")

    with TemporaryDirectory(prefix="dreamulator-layers-") as directory:
        folder = Path(directory)
        columns = [
            "id",
            "lat",
            "lon",
            "elevation",
            "is_lake",
            "temperature_C",
            "precipitation_mm",
            "agriculture_score",
        ]
        cube = isinstance(mesh, CubeSurfaceGrid)
        if not cube:
            columns.extend(("x", "y", "z"))
        water = []
        if any(name != "terrain" for name in layers):
            water = cell_column(mesh.cells, "water_class", object).tolist()
            with (folder / "cells.bin").open("wb") as stream:
                for name in columns:
                    cell_column(mesh.cells, name).astype("<f8", copy=False).tofile(stream)
        payload = {
            "layers": layers,
            "width": width,
            "columns": columns,
            "water": water,
            "grid": cube_grid_spec(mesh) if isinstance(mesh, CubeSurfaceGrid) else None,
            "elevation": str(elevation.resolve()),
            "minM": meta.elevation_min_m,
            "maxM": meta.elevation_max_m,
            "seaLevelM": meta.sea_level_m,
            "meta": {
                "width": meta.width,
                "height": meta.height,
                "elevation_import": bool(meta.elevation_import),
            },
        }
        (folder / "input.json").write_text(json.dumps(payload, allow_nan=False), encoding="utf-8")
        result = subprocess.run(
            [node, str(_PACKAGE / "node_layers.mjs"), str(source)],
            cwd=directory,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
        )
        if result.returncode:
            raise ValueError(f"Browser rendering failed: {result.stderr.strip()[-1200:]}")
        metadata = json.loads((folder / "layers.json").read_text(encoding="utf-8"))
        frames = {
            name: np.fromfile(folder / f"{name}.rgba", dtype=np.uint8).reshape(width // 2, width, 4)
            for name in layers
        }
        return frames, metadata
