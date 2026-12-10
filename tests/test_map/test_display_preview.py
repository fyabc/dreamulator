"""The fast 4K display preview written after the ecology build."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

import yaml

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.display_preview import PREVIEW_WIDTH, generate_display_preview
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.terrain_truth import materialize_truth

if TYPE_CHECKING:
    from pathlib import Path


def _mesh():
    cfg = TerrainPipelineConfig(num_nodes=400, seed=7)
    mesh = generate_cvt_mesh(cfg)
    for cell in mesh.cells:
        land = cell.z >= 0.0
        cell.elevation = 800.0 if land else -1200.0
        cell.water_class = "land" if land else "ocean"
    return mesh


def test_preview_writes_map_keys_and_does_not_downgrade_a_full_display(tmp_path: Path) -> None:
    planet = tmp_path / "maps" / "p"
    planet.mkdir(parents=True)
    (planet / "map.yaml").write_text(
        yaml.safe_dump({"planet_id": "p", "sea_level_m": 0.0, "radius_km": 6371.0}),
        encoding="utf-8",
    )
    mesh = _mesh()
    materialize_truth(
        mesh,
        planet / "terrain",
        planet_id="p",
        sea_level_m=0.0,
        radius_km=6371.0,
        seed=7,
        width=128,
        height=64,
        block_px=32,
        workers=1,
    )
    meta = generate_display_preview(
        planet,
        "p",
        mesh,
        sea_level_m=0.0,
        radius_km=6371.0,
        seed=7,
        workers=1,
    )
    assert meta is not None and meta["width"] == PREVIEW_WIDTH
    data = yaml.safe_load((planet / "map.yaml").read_text(encoding="utf-8"))
    assert data["display_preview"] is True
    assert data["display_width"] == PREVIEW_WIDTH

    # A full display is newer authority; a later build preview must not overwrite it.
    full_meta = planet / "display" / "meta.json"
    full = json.loads(full_meta.read_text(encoding="utf-8"))
    full["width"] = 16_384
    full["height"] = 8_192
    full_meta.write_text(json.dumps(full), encoding="utf-8")
    again = generate_display_preview(
        planet,
        "p",
        mesh,
        sea_level_m=0.0,
        radius_km=6371.0,
        seed=7,
        workers=1,
    )
    assert again is not None and again["width"] == 16_384
