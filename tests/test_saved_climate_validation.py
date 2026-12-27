"""Validation scores the saved climate in the selected model scope."""

import json
from pathlib import Path

import pytest

from dreamulator.map import fast_climate
from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.export import MESH_FILENAME, load_cvt_mesh_model, save_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.validate_climate import (
    koppen_sampling_grid_sha256,
    run_validation,
    validate_zonal_temperature,
)
from dreamulator.world_manager import WorldManager


def _model_map(scope: Path, temperature: float, solver: str = "orogen") -> Path:
    directory = scope / "maps" / "planet_gaia"
    mesh = generate_cvt_mesh(TerrainPipelineConfig(num_nodes=180, seed=42, lloyd_iterations=1))
    for cell in mesh.cells:
        cell.temperature_C = temperature - abs(cell.lat) * 0.5
        cell.precipitation_mm = 900
        cell.koppen_class = "Cfb"
    mesh_path = directory / MESH_FILENAME
    save_cvt_mesh(mesh_path, mesh)
    (directory / "climate_metadata.json").write_text(
        json.dumps({"koppen_source": "model", "climate_solver": solver}), encoding="utf-8"
    )
    return mesh_path


def _branch(world: Path, name: str, layer: str, parent: str | None = None) -> Path:
    directory = world / "branches" / name
    directory.mkdir(parents=True)
    metadata = {"name": name, "fork_layer": layer, "parent": parent}
    (directory / "branch.yaml").write_text(json.dumps(metadata), encoding="utf-8")
    return directory


@pytest.mark.parametrize("solver", ["orogen", "ebm"])
def test_validation_scores_saved_model_without_rebuilding(tmp_path, monkeypatch, solver) -> None:
    world = WorldManager(tmp_path).create_world("saved", seed=42, template="earthlike")
    _model_map(world, 15)
    model = _branch(world, "model", "climate")
    mesh_path = _model_map(model, 23, solver)
    _branch(world, "later", "ecology", parent="model")
    contents = mesh_path.read_bytes()

    def reject_rebuild(*args, **kwargs):
        pytest.fail("validation must read the saved climate")

    monkeypatch.setattr(fast_climate, "simulate_fast_climate", reject_rebuild)
    report = run_validation(
        "saved", "planet_gaia", branch="later", datasets="era5", data_dir=str(tmp_path)
    )
    assert report["model_result"]["requested_branch"] == "later"
    assert report["model_result"]["source_branch"] == "model"
    assert report["model_result"]["solver"] == solver
    assert report["temperature"] == validate_zonal_temperature(load_cvt_mesh_model(mesh_path))
    assert mesh_path.read_bytes() == contents


def test_unbuilt_climate_branch_and_earth_reference_require_a_saved_model(tmp_path) -> None:
    # A pre-existing reference world can be read even though new worlds cannot claim its ID.
    fixture = WorldManager(tmp_path).create_world("reference", seed=42)
    world = fixture.rename(tmp_path / "earth")
    root = world / "world.yaml"
    root.write_text(
        root.read_text(encoding="utf-8").replace("name: reference", "name: earth"), encoding="utf-8"
    )
    _model_map(world, 15)
    _branch(world, "unbuilt", "climate")
    reference = run_validation("earth", "planet_gaia", data_dir=str(tmp_path))
    assert "Select an Earth model branch" in reference["error"]
    report = run_validation("earth", "planet_gaia", branch="unbuilt", data_dir=str(tmp_path))
    assert "Build the climate layer" in report["error"]


def test_spatial_reference_must_match_the_scored_mesh(tmp_path) -> None:
    world = WorldManager(tmp_path).create_world("saved", seed=42, template="earthlike")
    mesh_path = _model_map(world, 23)
    observations = mesh_path.with_name("koppen_obs.json")
    observations.write_text(
        json.dumps(
            {
                "seed": 42,
                "num_cells": 180,
                "sampling_grid_sha256": "0" * 64,
                "cells": {"1": "Cfb"},
            }
        ),
        encoding="utf-8",
    )
    report = run_validation(
        "saved", "planet_gaia", spatial=True, datasets="beck2018", data_dir=str(tmp_path)
    )
    assert "different mesh" in report["koppen_spatial"]["error"]
    assert not report["overall_passed"]
    actual = json.loads(observations.read_text(encoding="utf-8"))
    actual["sampling_grid_sha256"] = koppen_sampling_grid_sha256(load_cvt_mesh_model(mesh_path))
    observations.write_text(json.dumps(actual), encoding="utf-8")
    aligned = run_validation(
        "saved", "planet_gaia", spatial=True, datasets="beck2018", data_dir=str(tmp_path)
    )
    assert aligned["koppen_spatial"]["grid_alignment"] == "indexed_coordinates_sha256"
