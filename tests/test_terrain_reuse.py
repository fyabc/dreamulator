"""Reusing geology requires independent evidence; a normal build remains independent."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING

import numpy as np
import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient

from dreamulator.api_routes import worlds
from dreamulator.build_origin import CONTRACT, ORIGIN, REVISIONS, build_compatibility, write_origin
from dreamulator.engine.base import EngineResult
from dreamulator.map.export import MESH_FILENAME, load_surface_grid, save_surface_grid
from dreamulator.map.grid_columns import set_cell_column
from dreamulator.map.material_grid import material_grid
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.terrain_truth import truth_pixel_sha256
from dreamulator.map.truth_sampling import truth_mesh_sha256
from dreamulator.parameter_projection import build_layer_engine
from dreamulator.resolver import LayerResolver
from dreamulator.terrain_reuse import inspect_terrain_reuse
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path

PLANET = "planet_gaia"
MAP = "maps/" + PLANET
GRID = MAP + "/mesh/" + MESH_FILENAME


def _receipt(world: Path, layer: str, names: list[str]) -> None:
    engine = build_layer_engine(world, layer, None, 42)
    assert engine
    engine.layer_output_dir.mkdir(exist_ok=True, parents=True)
    for name in names:
        path = (world if name.startswith("maps/") else engine.layer_output_dir) / name
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"{}")
    result = EngineResult(
        engine_name=layer, success=True, output_files=names, metadata={"planet_id": PLANET}
    )
    write_origin(engine, result, "2.0")


def _built(tmp_path: Path, *, native: bool = False) -> Path:
    world = WorldManager(tmp_path).create_world("isles", template="earthlike", seed=42)
    _receipt(
        world, "astronomy", ["stellar_derived.yaml", "habitable_zones.yaml", "system_catalog.yaml"]
    )
    grid = material_grid(TerrainPipelineConfig(radius_km=6371, seed=42), 6)
    save_surface_grid(world / GRID, grid)
    product = dict(source="material", authority="simulation")
    names = ["terrain/exchange.png", "geology/plates.json", "geology/continents.json"]
    if native:
        path = world / MAP / "terrain"
        path.mkdir(exist_ok=True)
        values = np.zeros((6, 64, 64), np.uint16)
        digest = truth_pixel_sha256(values)
        np.save(path / "truth.cube.npy", values)
        meta = dict(
            source="generated",
            planet_id=PLANET,
            radius_km=6371,
            sea_level_m=0,
            cube=dict(sha256=digest, face_pixels=64, projection="eac-v1"),
            derived=dict(
                mesh=truth_mesh_sha256(grid, source=digest),
                simulation_grid=dict(
                    id=grid.grid_id,
                    num_cells=grid.num_cells,
                    source_sha256=digest,
                    resampler="eac-overlap-v1",
                ),
            ),
        )
        (path / "truth.json").write_text(json.dumps(meta), encoding="utf-8")
        product.update(authority="cube", face_pixels=64, cube_sha256=digest)
        names.extend(["terrain/truth.json", "terrain/truth.cube.npy"])
    terrain = dict(
        planet_id=PLANET,
        simulation_grid=grid.metadata().model_dump(),
        terrain_product=product,
        radius_km=6371,
    )
    (world / MAP / "map.yaml").write_text(yaml.safe_dump(terrain), encoding="utf-8")
    _receipt(world, "geological", [f"{MAP}/{name}" for name in names])
    return world


def _snapshot(world: Path):
    return {
        p: (p.stat().st_mtime_ns, hashlib.sha256(p.read_bytes()).digest() if p.is_file() else None)
        for p in world.rglob("*")
    }


def test_read_only_api_and_algorithm_upgrade(tmp_path, monkeypatch):
    world = _built(tmp_path)
    monkeypatch.setattr(worlds, "_manager", WorldManager(tmp_path))
    monkeypatch.setitem(REVISIONS, "geological", REVISIONS["geological"] + 1)
    api = FastAPI()
    api.include_router(worlds.router)
    before = _snapshot(world)
    response = TestClient(api).get("/api/worlds/isles/upgrade/terrain")
    data = response.json()
    assert len(data.pop("pin_revision")) == 64
    assert data == dict(status="ready", step="complete", planet=PLANET, face_size=6, pinned=False)
    assert build_compatibility(LayerResolver(world))["protected_layers"] == ["geological"]
    assert _snapshot(world) == before
    monkeypatch.setitem(
        CONTRACT["terrain_reuse"], "geological", CONTRACT["terrain_reuse"]["geological"] + 1
    )
    assert inspect_terrain_reuse(world)["status"] == "unsupported"


@pytest.mark.parametrize(
    ("field", "expected"),
    [("temperature_C", "ready"), ("elevation", "changed"), ("peak_elevation_m", "changed")],
)
def test_static_grid_only(tmp_path, field, expected):
    world = _built(tmp_path)
    grid = load_surface_grid(world / GRID)
    set_cell_column(grid.cells, field, np.full(grid.num_cells, 31.0))
    save_surface_grid(world / GRID, grid)
    assert inspect_terrain_reuse(world)["status"] == expected


def test_browser_stage_is_reusable_and_discards_all_downstream_data(tmp_path):
    from dreamulator.build_origin import PIN
    from dreamulator.climate_copy import stage_browser_terrain, validate_stage
    from dreamulator.world_copy import plan_copy

    source = _built(tmp_path)
    grid = load_surface_grid(source / GRID)
    set_cell_column(grid.cells, "temperature_C", np.full(grid.num_cells, 31.0))
    save_surface_grid(source / GRID, grid)
    before = _snapshot(source)
    staged = tmp_path / ".climate-copy-browser" / "new"
    plan_copy(LayerResolver(source)).stage_as(staged, "new")
    pin = stage_browser_terrain(source, staged, grid.num_cells)
    assert pin == json.loads((staged / PIN).read_bytes())
    assert load_surface_grid(staged / GRID).cells[0].temperature_C is None
    validate_stage(staged, 42, ["climate", "ecology", "civilization"])
    assert _snapshot(source) == before


@pytest.mark.parametrize("native", [False, True])
def test_browser_stage_preserves_grid_and_native_terrain(tmp_path, native):
    from dreamulator.climate_copy import stage_browser_terrain

    source = _built(tmp_path, native=native)
    staged = tmp_path / ".climate-copy-browser" / "new"
    with pytest.raises(ValueError, match="Unsupported browser terrain"):
        stage_browser_terrain(source, staged, 6 * 8**2)
    assert not staged.exists()
    stage_browser_terrain(source, staged, 6 * 6**2)
    if native:
        cube = MAP + "/terrain/truth.cube.npy"
        assert (staged / cube).read_bytes() == (source / cube).read_bytes()


def test_native_height_integrity(tmp_path):
    world = _built(tmp_path, native=True)
    report = inspect_terrain_reuse(world)
    assert report["status"] == "ready" and report["face_pixels"] == 64
    with (world / MAP / "terrain/truth.cube.npy").open("ab") as stream:
        stream.write(b"changed")
    assert inspect_terrain_reuse(world)["status"] == "changed"


def test_inherited_inputs_and_downstream_documents(tmp_path):
    world = _built(tmp_path)
    branch = world / "branches/coast"
    branch.mkdir(parents=True, exist_ok=True)
    (branch / "branch.yaml").write_bytes(b"name: coast\nfork_layer: climate\n")
    (world / "layers/geological/input/history.md").write_bytes(b"# Note")
    assert inspect_terrain_reuse(world, "coast")["status"] == "ready"
    grid = load_surface_grid(world / GRID)
    set_cell_column(grid.cells, "temperature_C", np.zeros(grid.num_cells))
    save_surface_grid(branch / GRID, grid)
    assert inspect_terrain_reuse(world, "coast")["status"] == "ready"
    set_cell_column(grid.cells, "elevation", np.full(grid.num_cells, 100.0))
    save_surface_grid(branch / GRID, grid)
    assert inspect_terrain_reuse(world, "coast")["status"] == "changed"
    assert inspect_terrain_reuse(world)["status"] == "ready"
    path = world / "layers/geological/input/terrain_config.yaml"
    with path.open("a", encoding="utf-8") as stream:
        stream.write("\nnew_setting: 1\n")
    assert inspect_terrain_reuse(world, "coast") == dict(
        status="changed", step="inputs", layer="geological"
    )


@pytest.mark.parametrize(
    ("file", "expected"),
    [
        ("layers/astronomy/derived/system_catalog.yaml", "changed"),
        ("layers/geological/derived/" + ORIGIN, "invalid"),
        (MAP + "/map.yaml", "invalid"),
        (GRID, "invalid"),
    ],
)
def test_damage_blocks_diagnostic_without_repairs(tmp_path, file, expected):
    world = _built(tmp_path)
    (world / file).write_bytes(b"broken")
    before = _snapshot(world)
    assert inspect_terrain_reuse(world)["status"] == expected
    assert before == _snapshot(world)


def test_missing_evidence_is_unknown(tmp_path):
    world = WorldManager(tmp_path).create_world("old", template="earthlike", seed=42)
    before = _snapshot(world)
    assert inspect_terrain_reuse(world) == dict(status="unknown", step="origin")
    assert _snapshot(world) == before


def _mock_downstream(monkeypatch, *, fail=None):
    from dreamulator.engine import get_all_engines

    names = {
        "climate": "climate_summary.yaml",
        "ecology": "ecology_summary.yaml",
        "civilization": "settlements.json",
    }
    calls = []

    def compute(engine, parameters, *, force):
        assert force and engine.name in names
        calls.append(engine.name)
        if fail == engine.name:
            return EngineResult(engine_name=engine.name, success=False, warnings=["aborted"])
        planet = engine.maps_output_dir / PLANET
        if engine.name == "climate":
            assert not (planet / "refinement").exists()
            assert not (planet / "climate").exists()
            mesh = load_surface_grid(planet / "mesh" / MESH_FILENAME)
            assert mesh.cells[0].temperature_C is None
            assert mesh.cells[0].biome is None
            (planet / "climate").mkdir()
            (planet / "climate/climate_monthly.npz").write_bytes(b"new months")
        name = names[engine.name]
        engine.output_path(name).write_bytes(b"{}")
        return EngineResult(engine_name=engine.name, success=True, output_files=[name])

    for engine in get_all_engines():
        monkeypatch.setattr(engine, "validate_inputs", lambda self: [])
        monkeypatch.setattr(engine, "run", compute)
    return calls


def test_browser_adoption_only_resumes_verified_climate(tmp_path, monkeypatch):
    from dreamulator.climate_copy import stage_browser_terrain, verify_climate_copy
    from dreamulator.engine import get_all_engines
    from dreamulator.engine.pipeline import run_pipeline
    from dreamulator.world_copy import plan_copy

    source = _built(tmp_path)
    before = _snapshot(source)
    staged = tmp_path / ".climate-copy-browser" / "new"
    plan_copy(LayerResolver(source)).stage_as(staged, "new")
    pin = stage_browser_terrain(source, staged, 216)
    calls = _mock_downstream(monkeypatch)

    def run(start, only=None):
        run_pipeline(
            get_all_engines(),
            staged,
            42,
            force=True,
            start_layer=start,
            only_engine=only,
            staged_climate_copy=True,
        )

    with pytest.raises(ValueError):
        run("climate", "ecology")
    run("climate", "climate")
    assert calls == ["climate"]
    verify_climate_copy(staged, pin, climate_only=True)
    climate = staged / "layers/climate/derived/climate_summary.yaml"
    original = climate.read_bytes()
    climate.write_bytes(b"changed")
    with pytest.raises(ValueError, match="Inconsistent climate"):
        run("ecology")
    climate.write_bytes(original)
    run("ecology")
    verify_climate_copy(staged, pin)
    assert calls == ["climate", "ecology", "civilization"]
    with pytest.raises(ValueError, match="staging"):
        run("ecology")
    assert before == _snapshot(source)


def test_upgrade_from_older_producer_resets_grid_and_protects_copy(tmp_path, monkeypatch):
    from dreamulator.build_origin import PIN, ProtectedWriteError
    from dreamulator.climate_copy import create_climate_copy
    from dreamulator.engine import get_all_engines
    from dreamulator.engine.pipeline import run_pipeline
    from dreamulator.world_snapshot import export_snapshot, restore_snapshot

    world = _built(tmp_path)
    branch = world / "branches/coast"
    branch.mkdir(parents=True, exist_ok=True)
    (branch / "branch.yaml").write_bytes(b"name: coast\nfork_layer: climate\n")
    for key in (
        "documents/adventure.md",
        MAP + "/refinement/old",
        MAP + "/climate/old",
        "layers/civilization/derived/cities/old.json",
        "experiments/climate/old/result.json",
        "branches/coast/layers/climate/input/coast.yaml",
    ):
        (world / key).parent.mkdir(parents=True, exist_ok=True)
        (world / key).write_bytes(b"{}")
    grid = load_surface_grid(world / GRID)
    set_cell_column(grid.cells, "temperature_C", np.full(grid.num_cells, 31.0))
    save_surface_grid(world / GRID, grid)
    monkeypatch.setitem(REVISIONS, "geological", REVISIONS["geological"] + 1)
    calls = _mock_downstream(monkeypatch)
    before = _snapshot(world)
    copy = create_climate_copy(world, "fresh", "coast")
    assert _snapshot(world) == before
    assert calls == ["climate", "ecology", "civilization"]
    assert (copy / "layers/climate/input/coast.yaml").read_bytes() == b"{}"
    assert (copy / "documents/adventure.md").is_file()
    assert all(
        not (copy / key).exists()
        for key in (
            "experiments",
            "branches",
            "layers/civilization/derived/cities",
            MAP + "/refinement",
        )
    )
    for key in (
        "layers/geological/derived/" + ORIGIN,
        "layers/astronomy/derived/" + ORIGIN,
        MAP + "/geology/plates.json",
    ):
        assert (world / key).read_bytes() == (copy / key).read_bytes()
        assert not (world / key).samefile(copy / key)
    archive = tmp_path / "snapshot.tar.gz"
    export_snapshot(copy, archive)
    restored = restore_snapshot(archive, tmp_path / "restore")
    assert (restored / PIN).read_bytes() == (copy / PIN).read_bytes()
    second = create_climate_copy(restored, "second")
    assert (second / PIN).read_bytes() == (copy / PIN).read_bytes()
    assert calls == ["climate", "ecology", "civilization"] * 2
    assert build_compatibility(LayerResolver(restored))["pinned_layers"] == [
        "astronomy",
        "geological",
    ]
    with pytest.raises(ProtectedWriteError, match="Pinned"):
        run_pipeline(get_all_engines(), restored, 42, force=True)
    with pytest.raises(ValueError, match="staging"):
        run_pipeline(
            get_all_engines(), copy, 42, force=True, start_layer="climate", staged_climate_copy=True
        )


@pytest.mark.parametrize("fail", ["climate", "ecology", "civilization", "water"])
def test_climate_upgrade_aborts_without_publishing(tmp_path, monkeypatch, fail):
    from dreamulator.climate_copy import create_climate_copy

    world = _built(tmp_path, native=fail == "water")
    _mock_downstream(monkeypatch, fail=fail)
    before = _snapshot(world)
    with pytest.raises((ValueError, FileNotFoundError), match="aborted|water root"):
        create_climate_copy(world, "fresh")
    assert _snapshot(world) == before
    assert not (tmp_path / "fresh").exists()
    assert not list(tmp_path.glob(".climate-copy-*"))


def test_climate_upgrade_rejects_damaged_source_and_existing_destination(tmp_path):
    from dreamulator.climate_copy import create_climate_copy

    world = _built(tmp_path)
    before = _snapshot(world)
    with pytest.raises(FileExistsError):
        create_climate_copy(world, world.name)
    assert _snapshot(world) == before
    (world / GRID).write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="grid"):
        create_climate_copy(world, "fresh")
    assert not (tmp_path / "fresh").exists()


def test_base_lock_is_inherited_and_release_preserves_receipts(tmp_path, monkeypatch):
    from dreamulator.branch_manager import BranchManager
    from dreamulator.build_origin import ProtectedWriteError, check_build_compatibility, check_write

    world = _built(tmp_path)
    manager = BranchManager(world)
    manager.create_branch("coast", "climate")
    monkeypatch.setattr(worlds, "_manager", WorldManager(tmp_path))
    api = FastAPI()
    api.include_router(worlds.router)
    client = TestClient(api)
    url = "/api/worlds/isles/upgrade/terrain"
    before = _snapshot(world)
    token = client.get(url).json()["pin_revision"]
    request = dict(pinned=True, revision=token)
    assert client.put(url, json=request).json() == {"pinned": True}
    assert client.put(url, json=request).status_code == 409
    assert "pin_revision" not in client.get(url + "?branch=coast").json()
    for branch in (None, "coast"):
        resolver = LayerResolver(world, branch)
        assert build_compatibility(resolver)["pinned_layers"] == ["astronomy", "geological"]
        with pytest.raises(ProtectedWriteError):
            check_build_compatibility(resolver)
        for operation in CONTRACT["writers"]:
            with pytest.raises(ProtectedWriteError):
                check_write(world, branch, operation)
        with pytest.raises(ProtectedWriteError):
            manager.create_branch("bay", "climate", parent=branch)
    with pytest.raises(ProtectedWriteError):
        manager.promote_branch("coast")
    assert client.put(url, json=dict(request, pinned=False)).status_code == 409
    revision = client.get(url).json()["pin_revision"]
    release = dict(pinned=False, revision=revision)
    assert client.put(url + "?branch=coast", json=release).status_code == 409
    current = REVISIONS["geological"]
    monkeypatch.setitem(REVISIONS, "geological", current + 1)
    assert client.put(url, json=release).json() == {"pinned": False}
    after = _snapshot(world)
    assert after.keys() == before.keys()
    assert all(after[p] == before[p] for p in before if p.is_file())
    with pytest.raises(ValueError, match="incompatible"):
        check_build_compatibility(LayerResolver(world))
    monkeypatch.setitem(REVISIONS, "geological", current)
    check_build_compatibility(LayerResolver(world, "coast"))


def test_pin_blocks_stale_parameter_edits_but_allows_climate(tmp_path):
    from dreamulator.climate_copy import review_terrain_pin, set_terrain_pin
    from dreamulator.parameter_lab import ParameterLabReadOnlyError, read_lab, save_lab
    from dreamulator.world_parameters import read_world_parameters

    world = _built(tmp_path)
    before = read_lab(world, None, PLANET, read_only=False)
    review = review_terrain_pin(world, browser=True)
    set_terrain_pin(world, pinned=True, revision=review["pin_revision"])
    assert read_world_parameters(LayerResolver(world), 42).read_only == "terrain_pin"
    state = read_lab(world, None, PLANET, read_only=False)
    fields = {item["id"]: item for item in state["parameters"]}
    assert fields["planet.albedo"]["reason"] == "terrain_pin"
    assert fields["planet.co2_mole_fraction"]["editable"]
    with pytest.raises(ParameterLabReadOnlyError, match="terrain_pin"):
        save_lab(world, None, PLANET, {"planet.albedo": 0.2}, before["revision"], read_only=False)
    save_lab(
        world,
        None,
        PLANET,
        {"planet.co2_mole_fraction": 0.000724},
        state["revision"],
        read_only=False,
    )
    after = review_terrain_pin(world, browser=True)
    assert after["pin_json"] == review["pin_json"]
    set_terrain_pin(world, pinned=False, revision=after["pin_revision"])
    assert next(
        p
        for p in read_lab(world, None, PLANET, read_only=False)["parameters"]
        if p["id"] == "planet.albedo"
    )["editable"]


def test_invalid_pin_cannot_be_released(tmp_path):
    from dreamulator.build_origin import PIN
    from dreamulator.climate_copy import review_terrain_pin, set_terrain_pin

    world = _built(tmp_path)
    set_terrain_pin(world, pinned=True, revision=review_terrain_pin(world)["pin_revision"])
    revision = review_terrain_pin(world)["pin_revision"]
    (world / PIN).write_bytes(b"{}")
    assert review_terrain_pin(world)["status"] == "invalid"
    with pytest.raises(ValueError):
        set_terrain_pin(world, pinned=False, revision=revision)
    assert (world / PIN).read_bytes() == b"{}"
