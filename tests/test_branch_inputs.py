"""Multi-level branch overrides must agree across editors, plans and engines."""

import os
from pathlib import Path

import pytest
import yaml

from dreamulator.branch_manager import BranchManager
from dreamulator.engine.climate import ClimateEngine, geological_mesh_candidates
from dreamulator.models.layers import Layer
from dreamulator.parameter_lab import read_climate_lab, save_as_branch, save_lab
from dreamulator.parameter_projection import build_layer_engine, compute_input_projection
from dreamulator.resolver import LayerResolver
from dreamulator.world_manager import WorldManager
from dreamulator.world_parameters import WorldGridUpdate, read_world_parameters


@pytest.fixture
def world(tmp_path: Path) -> Path:
    return WorldManager(tmp_path).create_world("probe", seed=42, template="earthlike")


def _grid_branch(world: Path, parent: str | None) -> None:
    grid = read_world_parameters(LayerResolver(world, parent), 42)
    assert grid.revision
    save_as_branch(
        world,
        parent,
        "mesh",
        None,
        {},
        grid_update=WorldGridUpdate(num_cells=55296, revision=grid.revision),
    )


def test_parent_planet_reaches_child_climate_and_projection(world: Path) -> None:
    values = {"planet.axial_tilt_deg": 33, "planet.surface_pressure_atm": 1.2}
    save_as_branch(world, None, "tilted", None, values)
    _grid_branch(world, "tilted")
    engine = build_layer_engine(world, Layer.CLIMATE, "mesh", 42)
    assert isinstance(engine, ClimateEngine)
    path = world / "branches/tilted/layers/geological/input/planets.yaml"
    assert engine.find_input("planets.yaml") == path
    settings = read_world_parameters(LayerResolver(world, "mesh"), 42)
    assert settings.planet and settings.planet.source == path.relative_to(world).as_posix()
    assert settings.planet.read_only is None
    assert settings.num_cells == 55296
    before = compute_input_projection(engine)
    assert path.relative_to(world).as_posix() in before.files
    save_lab(
        world, None, None, {"planet.surface_pressure_atm": 1.8}, revision=None, read_only=False
    )
    assert compute_input_projection(engine) == before
    save_lab(
        world, "tilted", None, {"planet.surface_pressure_atm": 1.4}, revision=None, read_only=False
    )
    assert compute_input_projection(engine) != before


def test_parent_grid_survives_child_planet_override(world: Path) -> None:
    _grid_branch(world, None)
    save_as_branch(world, "mesh", "tilted", None, {"planet.axial_tilt_deg": 40})
    settings = read_world_parameters(LayerResolver(world, "tilted"), 42)
    assert settings.num_cells == 55296
    assert settings.source == "branches/mesh/layers/geological/input/terrain_config.yaml"
    assert read_world_parameters(LayerResolver(world), 42).num_cells == 153600


def test_climate_forcing_follows_nearest_file(world: Path) -> None:
    manager = BranchManager(world)
    parent = manager.create_branch("warm", "climate")
    path = parent / "layers/climate/input/climate_forcing.yaml"
    path.write_text("rotation_period_days: 1.5\n", encoding="utf-8")
    child = manager.create_branch("other", "climate", parent="warm")
    folder = child / "layers/climate/input"
    (folder / "eps.yaml").write_text("{}\n", encoding="utf-8")
    manager.create_branch("leaf", "climate", parent="other")
    engine = build_layer_engine(world, Layer.CLIMATE, "leaf", 42)
    assert isinstance(engine, ClimateEngine)
    assert engine.branch_forcing.rotation_period_days == 1.5
    state = read_climate_lab(world, "leaf", None, read_only=False)
    field = next(p for p in state["parameters"] if p["id"] == "planet.rotation_period_days")
    assert field["value"] == 1.5
    assert field["source"] == path.relative_to(world).as_posix()
    (folder / path.name).write_text("rotation_period_days: 2\n", encoding="utf-8")
    assert engine.find_input(path.name) == folder / path.name
    assert path.read_text(encoding="utf-8") == "rotation_period_days: 1.5\n"


def test_climate_uses_nearest_ancestor_mesh(world: Path) -> None:
    manager = BranchManager(world)
    parent = manager.create_branch("land", "geological")
    child = manager.create_branch("air", "climate", parent="land")
    mesh = Path("maps/planet/mesh/cvt_mesh.msgpack.gz")
    for scope in (parent, world):
        (scope / mesh).parent.mkdir(parents=True)
        (scope / mesh).touch()
    candidates, _ = geological_mesh_candidates(
        {}, {}, child / "maps", planet_id="planet", world_dir=world
    )
    assert candidates[0] == parent / mesh
    # The child has an atmospheric override and a writable copy of its parent's mesh.
    (child / "layers/geological/input").mkdir(parents=True)
    (child / "layers/geological/input/planets.yaml").touch()
    (child / mesh).parent.mkdir(parents=True)
    (child / mesh).touch()
    for i, scope in enumerate((child, parent, world), 1):
        os.utime(scope / mesh, (i, i))
    candidates, _ = geological_mesh_candidates(
        {}, {}, child / "maps", planet_id="planet", world_dir=world
    )
    assert candidates[0] == parent / mesh
    from dreamulator.map.manager import MapManager

    manager.create_branch("other", "climate", parent="land")
    assert MapManager(world, "other").list_planets_with_maps() == ["planet"]


@pytest.mark.parametrize("root_built", [False, True])
def test_bootstrap_writes_catalog_only_in_owning_branch(world: Path, root_built: bool) -> None:
    from dreamulator.engine import get_all_engines
    from dreamulator.engine.pipeline import run_pipeline

    engines = get_all_engines()
    root = world / "layers/astronomy/derived/system_catalog.yaml"
    if root_built:
        run_pipeline(engines, world, 42, only_engine="astronomy")
    original = root.read_bytes() if root_built else None
    save_as_branch(world, None, "tilted", None, {"planet.axial_tilt_deg": 33})
    _grid_branch(world, "tilted")

    # Stop before numerical terrain work. Astronomy must already be ready.
    class StopError(Exception):
        pass

    def stop(event):
        if event.engine == "geological" and event.state == "validating":
            raise StopError

    with pytest.raises(StopError):
        run_pipeline(engines, world, 0, branch="mesh", on_progress=stop)
    parent = world / "branches/tilted/layers/astronomy/derived/system_catalog.yaml"
    from dreamulator.build_origin import ORIGIN, read_origin

    assert read_origin(parent.parent / ORIGIN, "astronomy")["seed"] == "42"
    data = yaml.safe_load(parent.read_text(encoding="utf-8"))
    assert data["bodies"][0]["physical"]["axial_tilt_deg"] == 33
    assert (root.read_bytes() if root.exists() else None) == original
