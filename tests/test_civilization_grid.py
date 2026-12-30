"""End-to-end checks using the shared JavaScript solver on a closed sphere."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

import numpy as np
import pytest

from dreamulator.engine.settlement_allocation import (
    build_settlement_document,
    validate_settlement_document,
)
from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.node_runtime import node_ts_runtime
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.models.settlement import SettlementConfig, SettlementOverridesDocument

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.models import CVTMesh
    from dreamulator.models.settlement import SettlementDocument

pytestmark = pytest.mark.skipif(not node_ts_runtime(), reason="Node runtime is required")


def _dry_sphere() -> CVTMesh:
    mesh = generate_cvt_mesh(TerrainPipelineConfig(num_nodes=64, lloyd_iterations=1, seed=7))
    for c in mesh.cells:
        c.elevation = 100
        c.water_class = "land"
        c.agriculture_score = 80
        c.temperature_C = 14
        c.precipitation_mm = 1800
        c.temperature_hottest_month_C = 22
        c.area_km2 = 10000
    return mesh


def test_native_water_excludes_submerged_centres(monkeypatch: pytest.MonkeyPatch) -> None:
    from dreamulator.engine import civilization_grid
    from dreamulator.engine.civilization_water import WaterGrid

    mesh = _dry_sphere()
    cfg = SettlementConfig()
    original = build_settlement_document(mesh, "test", "Test", cfg, products={})
    # Six 4 × 4 faces, independent of the uniformly dry environmental mesh.
    packed = b"".join(bytes([code * 0x55]) * 4 for code in (0, 1, 2, 3, 0, 0))
    water = WaterGrid(4, 4, packed, "a" * 64, cube=True)
    monkeypatch.setattr(civilization_grid, "registered_water", lambda *_: (water, False))
    updated = build_settlement_document(mesh, "test", "Test", cfg, products={})

    def classes(doc: SettlementDocument) -> set[int]:
        lon, lat = np.radians([(s.lon, s.lat) for s in doc.settlements]).T
        return set(water.sample(lon, lat))

    assert classes(original) == {0, 1, 2, 3}
    assert classes(updated) == {0}
    assert updated.inputs.hydrology == [water.document()]
    assert updated.grid and original.grid and updated.grid.network_key != original.grid.network_key
    assert updated.grid.unplaced_persons > 0


@pytest.mark.parametrize("level", [1, 2])
def test_closed_sphere(level: int, tmp_path: Path) -> None:
    mesh = _dry_sphere()
    cfg = SettlementConfig.model_validate({"grid_level": level})
    products: dict[str, Any] = {}
    doc = build_settlement_document(mesh, "test", "Test", cfg, products=products)
    assert not validate_settlement_document(doc, mesh, cfg)
    assert doc.grid and doc.grid.network_key and doc.grid.unplaced_persons == 0
    assert doc.grid.cells == sum(map(len, mesh.regions)) * (4 if level == 2 else 1)
    assert len(doc.settlements) > len(mesh.cells)
    (water,) = doc.inputs.hydrology
    assert water["schema"] == "siting-water-v1" and water["revision"] is None
    ids = {s.id for s in doc.settlements}
    assert len(ids) == len(doc.settlements)
    first = next(
        s for s in doc.settlements if sum(r.cell_id == s.cell_id for r in doc.settlements) > 1
    )
    assert sum(s.cell_id == first.cell_id for s in doc.settlements) > 1
    roads = products["roads"]
    districts = products["districts"]
    assert products["shipping"]["key"] == roads["key"] == districts["key"] == doc.grid.network_key
    assert products["shipping"]["routes"] == []
    assert districts["crossings"] == []
    assert not roads["isolated"]
    assert {v for r in roads["routes"] for v in (r["from"], r["to"])} == ids
    assert all(r["segments"] and r["length_km"] > 0 for r in roads["routes"])
    for route in roads["routes"]:
        assert route["rank"] in (0, 1, 2)
        assert all(roads["segments"][i][2] >= route["rank"] for i in route["segments"])
    assert districts["unclaimed"] == 0
    assert sum(d["area_km2"] for d in districts["districts"]) == pytest.approx(640000, abs=10)
    assert {s for d in districts["districts"] for s in d["members"]} == ids
    assert sum(len(d["members"]) for d in districts["districts"]) == len(ids)
    assert all(d["center"] in d["members"] and d["name"] for d in districts["districts"])
    edges = districts["edges"]
    assert edges and all(a != b and i != j for a, b, i, j in edges)
    assert len({tuple(sorted((a, b))) for a, b, _, _ in edges}) == len(edges)
    if level == 2:
        return
    for kind, data in products.items():
        (tmp_path / f"{kind}.json").write_text(json.dumps(data), encoding="utf8")
    renamed: dict[str, Any] = {}
    target = districts["districts"][0]["center"]
    override = SettlementOverridesDocument.model_validate(
        {"overrides": [{"id": target, "name": "Riverport"}]}
    )
    updated = build_settlement_document(
        mesh, "test", "Test", cfg, override, products=renamed, network_dir=tmp_path
    )
    assert updated.grid == doc.grid
    assert renamed["roads"] == roads
    assert renamed["districts"]["districts"][0]["name"] == "Riverport"
    assert renamed["districts"]["edges"] == edges
    excluded: dict[str, Any] = {}
    override = SettlementOverridesDocument.model_validate(
        {"overrides": [{"id": target, "exclude": True}]}
    )
    filtered = build_settlement_document(
        mesh, "test", "Test", cfg, override, products=excluded, network_dir=tmp_path
    )
    assert filtered.grid and filtered.grid.network_key != doc.grid.network_key
    assert target not in json.dumps(excluded)
    assert not validate_settlement_document(filtered, mesh, cfg)
    override = SettlementOverridesDocument.model_validate(
        {"overrides": [{"cell_id": first.cell_id, "name": "Ambiguous"}]}
    )
    with pytest.raises(ValueError, match="Ambiguous"):
        build_settlement_document(mesh, "test", "Test", cfg, override)
    first.site.child_slot = 9999
    assert any("own child claim" in e for e in validate_settlement_document(doc, mesh, cfg))


def test_native_grid_requires_explicit_cell_override_version() -> None:
    from dreamulator.map.material_grid import material_grid

    mesh = material_grid(TerrainPipelineConfig(seed=42), 8)
    overrides = SettlementOverridesDocument.model_validate(
        {"overrides": [{"cell_id": 1, "name": "Testport"}]}
    )
    with pytest.raises(ValueError, match="grid_id"):
        build_settlement_document(mesh, "test", "Test", overrides=overrides)
    overrides.grid_id = mesh.grid_id
    with pytest.raises(ValueError, match="grid_id"):
        build_settlement_document(_dry_sphere(), "test", "Test", overrides=overrides)


@pytest.mark.parametrize("size", [8, 10])
def test_native_terrain_evidence_uses_original_faces(tmp_path: Path, size: int) -> None:
    from dreamulator.engine.civilization_grid import prepare
    from dreamulator.map.manager import MapManager
    from dreamulator.map.material_grid import material_grid
    from dreamulator.map.terrain_truth import truth_pixel_sha256
    from dreamulator.map.truth_sampling import truth_mesh_sha256

    mesh = material_grid(TerrainPipelineConfig(seed=42), size)
    n = mesh.num_cells
    mesh.cells.column("water_class")[:] = "land"
    mesh.cells.column("is_lake")[:] = False
    mesh.cells.column("elevation")[:] = 100
    directory = tmp_path / "maps/test"
    (directory / "terrain").mkdir(parents=True)
    (directory / "map.yaml").write_text("planet_id: test", encoding="utf-8")
    codes = np.full((6, 32, 32), 150, dtype="<u2")
    codes[4, 15, 16] = 50
    sha = truth_pixel_sha256(codes)
    np.save(directory / "terrain/truth.cube.npy", codes)
    info = {
        "cube": {"sha256": sha, "projection": "eac-v1", "face_pixels": 32},
        "derived": {"mesh": truth_mesh_sha256(mesh, source=sha)},
        "encoding": {"scale_m": 1.0, "offset_m": -100.0},
        "sea_level_m": 0.0,
    }
    (directory / "terrain/truth.json").write_text(json.dumps(info), encoding="utf-8")
    inputs = prepare(mesh, "test", MapManager(tmp_path), np.ones(n), 1)
    assert inputs.meta["source"] == "truth" and inputs.water.cube
    np.testing.assert_array_equal(
        np.frombuffer(inputs.raster, "u1").reshape(codes.shape) == 0, codes < 100
    )
    mesh.cells.column("elevation")[0] += 1
    with pytest.raises(ValueError, match="Terrain does not match"):
        prepare(mesh, "test", MapManager(tmp_path), np.ones(n), 1)
