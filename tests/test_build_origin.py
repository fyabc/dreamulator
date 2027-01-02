"""Keep generator provenance distinct from the app packaging a world."""

import hashlib
import json

import pytest

from dreamulator.build_origin import ORIGIN, REVISIONS, build_compatibility, saved_origins
from dreamulator.engine.base import BaseEngine, EngineResult
from dreamulator.engine.pipeline import run_pipeline
from dreamulator.models.layers import Layer
from dreamulator.parameter_projection import load_input_projection
from dreamulator.resolver import LayerResolver
from dreamulator.world_layer_status import compute_build_plan
from dreamulator.world_manager import WorldManager
from dreamulator.world_snapshot import export_snapshot, restore_snapshot


class Star(BaseEngine):
    name = "astronomy"
    layer = Layer.ASTRONOMY
    input_files = ["stellar.yaml"]
    output_files = ["star.yaml"]

    def run(self, parameters=None, *, force=False):
        self.output_path(self.output_files[0]).write_bytes(b"star: 1")
        return EngineResult(engine_name=self.name, success=True, output_files=self.output_files)


class Planet(Star):
    name = "geological"
    layer = Layer.GEOLOGICAL
    requires = ["astronomy"]
    input_files = ["star.yaml"]
    output_files = ["planet.yaml"]


@pytest.fixture
def built(tmp_path):
    world = WorldManager(tmp_path / "source").create_world(
        "old-world", template="earthlike", seed=42
    )
    run_pipeline([Star, Planet], world, 42, producer_version="2.0.0")
    return world


def test_repackage_preserves_producer_and_projected_inputs(tmp_path, built):
    records = saved_origins(LayerResolver(built))
    star = records["astronomy"]
    assert star["outputs"]["star.yaml"] == hashlib.sha256(b"star: 1").hexdigest()
    assert records["geological"]["upstream"] == {"astronomy": star["revision"]}
    original = load_input_projection(built / "layers/astronomy/derived")
    assert original is not None
    archive = tmp_path / "world.tar.gz"
    export_snapshot(built, archive)
    restored = restore_snapshot(archive, tmp_path / "target")
    assert saved_origins(LayerResolver(restored)) == records
    assert load_input_projection(restored / "layers/astronomy/derived") == original
    assert compute_build_plan(restored).build_origin == {
        "versions": ["2.0.0"],
        "protected_layers": [],
    }
    assert run_pipeline([Star, Planet], restored, 42, producer_version="2.1.0") == []
    assert saved_origins(LayerResolver(restored)) == records


@pytest.mark.parametrize("cause", ["algorithm", "damage", "unknown"])
def test_protection_precedes_first_write_even_with_force(built, monkeypatch, cause):
    record = built / "layers/geological/derived" / ORIGIN
    if cause == "algorithm":
        monkeypatch.setitem(REVISIONS, "geological", REVISIONS["geological"] + 1)
    elif cause == "unknown":
        record.write_text(json.dumps({"format": 99}), encoding="utf-8")
    else:
        record.write_bytes(b"broken")
    before = {p: p.stat().st_mtime_ns for p in built.rglob("*") if p.is_file()}
    assert build_compatibility(LayerResolver(built))["protected_layers"] == ["geological"]
    with pytest.raises(ValueError, match="protected.*geological"):
        run_pipeline([Star, Planet], built, 42, force=True)
    assert {p: p.stat().st_mtime_ns for p in built.rglob("*") if p.is_file()} == before


@pytest.mark.parametrize(
    "layer,blocked",
    [
        ("geological", ["region", "city", "lab", "branch"]),
        ("climate", ["region", "city", "lab", "branch"]),
        ("ecology", ["city", "branch"]),
        ("civilization", ["city", "branch"]),
    ],
)
def test_derived_write_dependencies(built, layer, blocked):
    from dreamulator.build_origin import ProtectedWriteError, check_write

    data = built / "layers" / layer / "derived"
    data.mkdir(parents=True, exist_ok=True)
    (data / ORIGIN).write_bytes(b"damaged")
    assert build_compatibility(LayerResolver(built))["protected_operations"] == blocked
    for op in ("region", "city", "lab", "branch"):
        if op in blocked:
            with pytest.raises(ProtectedWriteError):
                check_write(built, None, op)
        else:
            check_write(built, None, op)


def test_operation_revision_and_inherited_guard(built, monkeypatch):
    from dreamulator.branch_manager import BranchManager
    from dreamulator.build_origin import WRITERS, ProtectedWriteError, check_write

    branches = BranchManager(built)
    inherited = branches.create_branch("trial", "climate")
    monkeypatch.setitem(WRITERS["region"], "revision", 2)
    plan = compute_build_plan(built, "trial")
    assert plan.build_origin["protected_operations"] == ["region", "city"]
    check_write(built, "trial", "lab")
    with pytest.raises(ProtectedWriteError):
        check_write(built, "trial", "region")
    monkeypatch.setitem(WRITERS["branch"], "revision", 2)
    with pytest.raises(ProtectedWriteError):
        check_write(built, "trial", "lab", fork=True)
    with pytest.raises(ProtectedWriteError):
        branches.create_branch("nested", "climate", parent="trial")
    assert not (built / "branches/nested").exists()
    with pytest.raises(ProtectedWriteError):
        branches.promote_branch("trial", "promoted")
    assert inherited.exists() and not (built.parent / "promoted").exists()


def test_cli_protected_city_and_region_do_not_touch_files(built, monkeypatch, capsys):
    import typer

    from dreamulator.build_origin import WRITERS
    from dreamulator.cli_city import city_build
    from dreamulator.cli_region_grid import region_hydrology_build

    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(built.parent))
    (built / "maps" / "planet").mkdir(parents=True)
    monkeypatch.setitem(WRITERS["region"], "revision", 2)
    before = set(built.rglob("*"))
    with pytest.raises(typer.Exit):
        city_build(built.name, "civ/settlement/000001", "voronoi")
    assert "protected" in capsys.readouterr().out
    with pytest.raises(typer.BadParameter, match="protected"):
        region_hydrology_build(built.name, data_dir=built.parent)
    assert set(built.rglob("*")) == before


def test_old_format_one_receipt_is_initial_writer_revision(built, monkeypatch):
    from dreamulator.build_origin import WRITERS, _digest

    path = built / "layers/geological/derived" / ORIGIN
    data = json.loads(path.read_bytes())
    del data["revision"], data["writers"]
    data["revision"] = _digest(data)
    path.write_text(json.dumps(data), encoding="utf-8")
    assert not build_compatibility(LayerResolver(built))["protected_layers"]
    monkeypatch.setitem(WRITERS["region"], "revision", 2)
    assert build_compatibility(LayerResolver(built))["protected_operations"] == ["region", "city"]


def test_protected_region_export_uses_scratch_directory(tmp_path, built, monkeypatch):
    import msgpack
    import numpy as np
    from PIL import Image

    from dreamulator.cli_region_grid import region_export
    from dreamulator.map.export import MESH_FILENAME, _climate_grid_identity, save_surface_grid
    from dreamulator.map.material_grid import material_grid
    from dreamulator.map.pipeline_types import TerrainPipelineConfig

    planet = built / "maps/planet"
    for name in ("climate", "terrain", "mesh"):
        (planet / name).mkdir(parents=True)
    raw = np.linspace(10000, 50000, 64 * 128, dtype=np.uint16).reshape(64, 128)
    Image.fromarray(raw).save(planet / "terrain/truth.tif")
    meta = {
        "version": 1,
        "radius_km": 1500.0,
        "encoding": {"dtype": "uint16", "offset_m": -2000.0, "scale_m": 0.1},
        "sha256": hashlib.sha256(raw.tobytes()).hexdigest(),
    }
    (planet / "terrain/truth.json").write_text(json.dumps(meta), encoding="utf-8")
    mesh = material_grid(TerrainPipelineConfig(radius_km=1500), 4)
    save_surface_grid(planet / "mesh" / MESH_FILENAME, mesh)
    values = np.zeros((len(mesh.cells), 12), dtype="<i2").tobytes()
    (planet / "climate/climate_monthly.msgpack").write_bytes(
        msgpack.packb(
            {
                **_climate_grid_identity(mesh),
                "dtype": "int16",
                "months": 12,
                "num_cells": len(mesh.cells),
                "t_monthly": values,
                "t_scale": 1,
                "t_offset": 15,
                "p_monthly": values,
                "p_scale": 1,
                "p_offset": 80,
            }
        )
    )
    monkeypatch.setitem(REVISIONS, "geological", 99)

    def files():
        return {p: p.read_bytes() if p.is_file() else None for p in built.rglob("*")}

    before = files()
    region_export(built.name, 0, 0, tmp_path / "export", data_dir=built.parent, output_px=64)
    assert np.load(tmp_path / "export/elevation.npy").shape == (64, 64)
    assert before == files()


def test_pressure_incremental_refresh_matches_full_catalog_and_receipts(tmp_path):
    import yaml

    from dreamulator.engine.astronomy import AstronomyEngine
    from dreamulator.parameter_lab import save_lab

    class Geology(Planet):
        input_files = ["stellar_derived.yaml"]

    class Climate(Star):
        name = "climate"
        layer = Layer.CLIMATE
        requires = ["astronomy", "geological"]
        input_files = ["planets.yaml"]
        output_files = ["climate.yaml"]

    world = WorldManager(tmp_path / "source").create_world("air", template="earthlike", seed=42)
    engines = [AstronomyEngine, Geology, Climate]
    run_pipeline(engines, world, 42)
    catalog = world / "layers/astronomy/derived/system_catalog.yaml"
    save_lab(
        world, None, None, {"planet.surface_pressure_atm": 1.2}, revision=None, read_only=False
    )
    result = run_pipeline(engines, world, 42)
    assert [item.engine_name for item in result] == ["climate"]
    after = catalog.read_bytes()
    bodies = yaml.safe_load(after)["bodies"]
    assert any(b.get("atmosphere", {}).get("surface_pressure_atm") == 1.2 for b in bodies)
    receipts = saved_origins(LayerResolver(world))
    assert not run_pipeline(engines, world, 42)
    run_pipeline(engines, world, 42, force=True)
    assert catalog.read_bytes() == after
    assert saved_origins(LayerResolver(world)) == receipts
