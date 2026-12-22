"""CivilizationEngine wiring for G4 phase 1A settlements."""

from __future__ import annotations

from typing import TYPE_CHECKING

from pydantic import TypeAdapter

from dreamulator.engine.civilization import CivilizationEngine
from dreamulator.engine.settlement_allocation import validate_settlement_document
from dreamulator.map.export import find_mesh_file, load_cvt_mesh_model
from dreamulator.map.models import CVTMesh, VoronoiCell
from dreamulator.models.settlement import SettlementDocument

if TYPE_CHECKING:
    from pathlib import Path


def _cell(
    cid: int,
    lon: float,
    *,
    water_class: str = "land",
    neighbors: list[int] | None = None,
) -> VoronoiCell:
    return VoronoiCell(
        id=cid,
        lon=lon,
        lat=0.0,
        elevation=100.0 if water_class == "land" else -100.0,
        crust_type="continental" if water_class == "land" else "oceanic",
        water_class=water_class,
        area_km2=10_000.0,
        temperature_C=12.0,
        precipitation_mm=1500.0,
        temperature_hottest_month_C=22.0,
        distance_to_coast_km=0.0 if water_class == "ocean" else 100.0,
        soil_fertility="medium" if water_class == "land" else None,
        neighbors=neighbors or [],
    )


def _write_world(tmp_path: Path) -> Path:
    cells = [
        _cell(0, -30.0, water_class="ocean", neighbors=[1]),
        _cell(1, -20.0, neighbors=[0, 2]),
        _cell(2, -10.0, neighbors=[1]),
    ]
    mesh = CVTMesh(
        seed=7,
        num_cells=len(cells),
        cells=cells,
        adjacency={str(c.id): list(c.neighbors) for c in cells},
    )
    planet_dir = tmp_path / "maps" / "p"
    planet_dir.mkdir(parents=True)
    (planet_dir / "cvt_mesh.json").write_bytes(TypeAdapter(CVTMesh).dump_json(mesh))
    geo_input = tmp_path / "layers" / "geological" / "input"
    geo_input.mkdir(parents=True)
    (geo_input / "planets.yaml").write_text(
        "planets:\n  - id: p\n    name: P\n    orbits: star_a\n    mass: 1.0\n    radius: 1.0\n",
        encoding="utf-8",
    )
    (tmp_path / "layers" / "ecology" / "derived").mkdir(parents=True)
    return tmp_path


def _engine(world_dir: Path) -> CivilizationEngine:
    return CivilizationEngine(
        world_dir,
        seed=7,
        layer_input_dirs={
            "geological": world_dir / "layers" / "geological" / "input",
            "civilization": world_dir / "layers" / "civilization" / "input",
        },
        layer_derived_dirs={
            "geological": world_dir / "layers" / "geological" / "input",
            "ecology": world_dir / "layers" / "ecology" / "derived",
        },
        layer_output_dir=world_dir / "layers" / "civilization" / "derived",
        maps_output_dir=world_dir / "maps",
    )


def test_engine_writes_valid_settlements_and_applies_overrides(tmp_path: Path) -> None:
    world_dir = _write_world(tmp_path)
    civ_input = world_dir / "layers" / "civilization" / "input"
    civ_input.mkdir(parents=True)
    (civ_input / "settlement_overrides.yaml").write_text(
        "overrides:\n  - id: civ/settlement/000001\n    name: Testport\n    lock: true\n",
        encoding="utf-8",
    )
    result = _engine(world_dir).run()
    assert result.success, result.warnings
    settle_path = world_dir / "layers" / "civilization" / "derived" / "settlements.json"
    assert settle_path.is_file()
    assert str(settle_path) in result.output_files
    doc = SettlementDocument.model_validate_json(settle_path.read_text(encoding="utf-8"))
    assert doc.summary.n_settlements > 0
    assert doc.inputs.overrides_sha256 is not None
    named = [r for r in doc.settlements if r.name == "Testport"]
    assert len(named) == 1 and named[0].locked is True
    assert named[0].source.value == "author"
    mesh = load_cvt_mesh_model(find_mesh_file(world_dir / "maps" / "p"))
    assert validate_settlement_document(doc, mesh) == []

    before = settle_path.read_bytes()
    (civ_input / "settlement_config.yaml").write_text(
        "calibration:\n  f_arable: 0.99\n", encoding="utf-8"
    )
    failed = _engine(world_dir).run()
    assert not failed.success
    assert any("settlement_config.yaml" in warning for warning in failed.warnings)
    assert settle_path.read_bytes() == before
