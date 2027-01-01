"""Exercise the water root as part of the regular world build."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

import numpy as np
import pytest
import yaml

from dreamulator.engine import get_all_engines
from dreamulator.engine.geological import GeologicalEngine
from dreamulator.engine.pipeline import run_pipeline
from dreamulator.map import fast_climate, terrain_pyramid
from dreamulator.map.published_terrain import pyramid_root
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path


def test_ecology_uses_only_registered_inland_water_by_spherical_area() -> None:
    from dreamulator.engine.ecology import _lake_cells
    from dreamulator.map.world_hydrology import OCEAN

    root = np.zeros((6, 8, 8), np.int32)
    root[0] = OCEAN
    root[1] = -1
    root[2] = 1
    root[3, :3, :3] = -4
    lakes = _lake_cells(root, 2).reshape(6, 2, 2)
    assert lakes[1].all()
    assert lakes[3, 0, 0]
    assert lakes.sum() == 5


def test_build_registers_water_before_ecology_and_reuses_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    if fast_climate.fast_climate_runtime() is None:
        pytest.skip("Requires the fast climate runtime")
    world = WorldManager(tmp_path).create_world("rivers", template="earthlike", seed=42)
    planet = world / "maps/planet_gaia"
    original = GeologicalEngine._load_terrain_config

    def small_config(engine):
        config, authored = original(engine)
        config.num_nodes = 512
        config.num_plates = 8
        config.plate_algorithm = "cortial2019"
        config.truth_min_nodes = 0
        config.truth_block_px = 64
        config.truth_width = 256
        config.truth_height = 128
        config.export_width = 128
        config.export_height = 64
        return config, authored

    monkeypatch.setattr(GeologicalEngine, "_load_terrain_config", small_config)
    engines = get_all_engines()
    events = []
    results = run_pipeline(engines, world, seed=42, on_progress=events.append)
    assert len(results) == 5 and all(result.success for result in results), results
    steps = [event.step.name for event in events if event.step]
    assert (
        steps.index("export_climate")
        < steps.index("global_hydrology")
        < steps.index("read_ecology")
    )
    climate = next(result for result in results if result.engine_name == "climate")
    assert climate.metadata["phase_timings"]["global_hydrology"] > 0
    root = terrain_pyramid.TerrainPyramid(planet)
    assert root.meta["inputs"]["climate_overlap"] == "eac-center-v1"
    revision = root.revision
    assert climate.metadata["hydrology_revision"] == revision
    summary = world / "layers/climate/derived/climate_summary.yaml"
    assert yaml.safe_load(summary.read_bytes())["hydrology_revision"] == revision
    settlements = world / "layers/civilization/derived/settlements.json"
    (evidence,) = json.loads(settlements.read_bytes())["inputs"]["hydrology"]
    assert evidence["revision"] == revision and not evidence["stale"]
    assert run_pipeline(engines, world, seed=42) == []
    pointer = pyramid_root(planet) / "current"
    pointer.unlink()
    rebuilt = run_pipeline(engines, world, seed=42)
    assert [result.engine_name for result in rebuilt] == ["climate", "ecology", "civilization"]
    assert terrain_pyramid.TerrainPyramid(planet).revision == revision

    from dreamulator.branch_manager import BranchManager

    BranchManager(world).create_branch("coast", "climate")
    fork = world / "branches/coast/maps/planet_gaia"
    branch_results = run_pipeline(engines, world, seed=42, branch="coast", force=True)
    assert all(result.success for result in branch_results), branch_results
    assert terrain_pyramid.TerrainPyramid(fork).revision == revision
    assert pointer.read_text(encoding="utf-8") == revision

    def refuse(directory):
        raise MemoryError("insufficient memory for the water root")

    monkeypatch.setattr(terrain_pyramid, "build_world_hydrology", refuse)
    failed = run_pipeline(engines, world, seed=42, start_layer="climate", force=True)
    assert len(failed) == 1 and not failed[0].success
    assert "Global hydrology" in failed[0].warnings[-1]
    assert pointer.read_text(encoding="utf-8") == revision
