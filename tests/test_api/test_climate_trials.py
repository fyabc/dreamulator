"""Local trial products use formal climate fields and never write to their source world."""

from __future__ import annotations

import hashlib
import json
from time import monotonic
from typing import TYPE_CHECKING

import msgpack
import numpy as np
import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient

from dreamulator.api_routes import climate_trials, worlds
from dreamulator.engine.climate import ClimateEngine
from dreamulator.map.export import (
    MESH_FILENAME,
    export_elevation_png,
    load_cvt_mesh_model,
    save_cvt_mesh,
)
from dreamulator.resolver import LayerResolver
from dreamulator.world_manager import WorldManager
from dreamulator.world_snapshot import export_snapshot, restore_snapshot
from tests.legacy_cvt import LegacyGridConfig as TerrainPipelineConfig
from tests.legacy_cvt import generate_cvt_mesh

if TYPE_CHECKING:
    from pathlib import Path

ENDPOINT = "/api/worlds/sample/maps/planet_gaia/climate-trials"
SAVED = "/api/worlds/sample/climate-results"


@pytest.fixture
def trial_world(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, Path, Path]:
    manager = WorldManager(tmp_path / "worlds")
    world = manager.create_world("sample", seed=5, template="earthlike")
    derived = world / "layers/astronomy/derived"
    derived.mkdir(parents=True)
    (derived / "stellar_derived.yaml").write_text("{}\n", encoding="utf-8")
    config_path = world / "layers/geological/input/terrain_config.yaml"
    config_path.write_text("terrain:\n  export_width: 128\n  export_height: 64\n", encoding="utf-8")
    branch = world / "branches/pinned"
    branch.mkdir(parents=True)
    (branch / "branch.yaml").write_text(
        "name: pinned\nfork_layer: climate\nclimate_source: gcm\n", encoding="utf-8"
    )
    monkeypatch.setattr(climate_trials, "_manager", manager)
    monkeypatch.setattr(worlds, "_manager", manager)
    monkeypatch.setattr(climate_trials, "_runs", {})
    app = FastAPI()
    app.include_router(climate_trials.router)
    app.include_router(worlds.router)
    return TestClient(app), world, world / "maps/planet_gaia" / MESH_FILENAME


def test_trial_requires_correct_body_mesh_and_ignores_reference_root(trial_world) -> None:
    client, world, _ = trial_world
    other_mesh = world / "maps/planet_other" / MESH_FILENAME
    save_cvt_mesh(other_mesh, {"seed": 1, "num_cells": 1, "cells": [{"id": 0, "lat": 0, "lon": 0}]})
    assert client.get(f"{ENDPOINT}/inputs").json() == {"detail": "build_mesh"}
    assert client.get(f"{ENDPOINT}/inputs", params={"branch": "missing"}).status_code == 404
    assert client.post(ENDPOINT, json={"branch": ".."}).status_code == 422
    assert client.post(ENDPOINT, json={"forcing": {"albedo": 2}}).status_code == 422
    world_yaml = world / "world.yaml"
    values = yaml.safe_load(world_yaml.read_text(encoding="utf-8"))
    values["reference_anchor"] = True
    world_yaml.write_text(yaml.safe_dump(values), encoding="utf-8")
    assert client.post(ENDPOINT, json={}).json() == {"detail": "reference_anchor"}


def test_trial_rechecks_grid_budget_before_queueing(trial_world, monkeypatch) -> None:
    client, _, mesh_path = trial_world
    # Only the prefix should be read, independent of the configured world size.
    header = {"format": "mesh-columns-v1", "seed": 42, "num_cells": 200_000}
    mesh_path.parent.mkdir(parents=True, exist_ok=True)
    mesh_path.write_bytes(msgpack.packb(header) + b"not a mesh")
    required = 2 * 200_000 * 32 * 1024
    available = required - 1
    monkeypatch.setattr(climate_trials, "available_memory_bytes", lambda: available)
    calls = []
    monkeypatch.setattr(climate_trials, "_execute", lambda *args: calls.append(args[-1]))
    warning = client.get(f"{ENDPOINT}/inputs").json()["memory_shortfall"]
    assert warning == {
        "cells": 200_000,
        "required_available_bytes": required,
        "available_bytes": available,
    }
    response = client.post(ENDPOINT, json={})
    assert response.status_code == 409 and response.json()["detail"] == "memory_budget"
    assert not calls and not climate_trials._runs
    available = required
    assert client.get(f"{ENDPOINT}/inputs").json()["memory_shortfall"] is None
    assert client.post(ENDPOINT, json={}).status_code == 202
    assert calls == [required // 2]


def test_unfinished_trial_cannot_be_saved(trial_world, tmp_path) -> None:
    client, world, _ = trial_world
    output = tmp_path / ("a" * 32)
    output.mkdir()
    climate_trials._runs[output.name] = climate_trials._Run(
        "sample", "planet_gaia", output, monotonic()
    )
    assert client.post(f"{ENDPOINT}/{output.name}/save").json() == {"detail": "trial_not_finished"}
    assert client.post(f"{ENDPOINT}/{output.name}/branch", json={"name": "tilted"}).json() == {
        "detail": "trial_not_finished"
    }
    assert not (world / "experiments").exists()


def test_trial_accepts_near_synchronous_forcing_and_rejects_explicit_zero_co2(
    trial_world, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, world, mesh_path = trial_world
    monkeypatch.setattr(climate_trials, "_execute", lambda *_: None)
    save_cvt_mesh(mesh_path, {"seed": 1, "num_cells": 1, "cells": [{"id": 0, "lat": 0, "lon": 0}]})
    settings = client.get(f"{ENDPOINT}/inputs").json()
    year = settings["orbital_period_days"]
    assert year > 300
    assert settings["co2_mole_fraction"] == 0.000362
    assert settings["climate_input"]["orbitalPeriodS"] == year * 86400
    assert settings["climate_input"]["seaLevelPressurePa"] == 101325.0
    response = client.post(ENDPOINT, json={"forcing": {"rotation_period_days": year}})
    assert response.status_code == 202, response.text
    planets_path = world / "layers/geological/input/planets.yaml"
    planets = yaml.safe_load(planets_path.read_text(encoding="utf-8"))
    planet = planets["planets"][0]
    planet["rotation_period_days"] = year
    planet["atmosphere"]["composition"]["CO2"] = 0
    planets_path.write_text(yaml.safe_dump(planets), encoding="utf-8")
    assert client.get(f"{ENDPOINT}/inputs").json()["rotation_period_days"] == year
    assert client.post(ENDPOINT, json={}).json() == {"detail": "fast_zero_co2"}
    response = client.post(ENDPOINT, json={"forcing": {"rotation_period_days": 1}})
    assert response.status_code == 409
    assert response.json() == {"detail": "fast_zero_co2"}
    assert len(climate_trials._runs) == 1


def test_old_radiation_keys_are_ignored_but_parent_warming_still_blocks(trial_world) -> None:
    client, world, mesh_path = trial_world
    save_cvt_mesh(mesh_path, {"seed": 1, "num_cells": 1, "cells": [{"id": 0, "lat": 0, "lon": 0}]})
    branch_inputs = world / "branches/pinned/layers/climate/input"
    branch_inputs.mkdir(parents=True)
    (branch_inputs / "climate_forcing.yaml").write_text(
        "albedo: 0\ngreenhouse_warming_k: 45\n", encoding="utf-8"
    )
    options = client.get(f"{ENDPOINT}/inputs", params={"branch": "pinned"}).json()
    assert "legacyAlbedoOverride" not in options["climate_input"]
    assert "legacyGreenhouseOverrideK" not in options["climate_input"]
    assert client.post(ENDPOINT, json={"forcing": {"greenhouse_warming_k": 40}}).status_code == 422

    terrain = world / "layers/geological/input/terrain_config.yaml"
    terrain.write_text("climate:\n  sub_planet_warming_c: 1.8\n", encoding="utf-8")
    physical = client.get(f"{ENDPOINT}/inputs").json()["climate_input"]
    assert physical["legacySubPlanetWarmingK"] == 1.8
    blocked = client.post(ENDPOINT, json={})
    assert blocked.status_code == 409
    assert blocked.json() == {"detail": "climate_legacy_sub_planet"}
    assert not climate_trials._runs


def test_world_defaults_exclude_formal_climate_spin_overrides(trial_world) -> None:
    client, world, mesh_path = trial_world
    save_cvt_mesh(mesh_path, {"seed": 1, "num_cells": 1, "cells": [{"id": 0, "lat": 0, "lon": 0}]})
    source = client.get(f"{ENDPOINT}/inputs").json()
    branch_inputs = world / "branches/pinned/layers/climate/input"
    branch_inputs.mkdir(parents=True)
    (branch_inputs / "climate_forcing.yaml").write_text(
        "axial_tilt_deg: 33.44\nrotation_period_days: 2\n", encoding="utf-8"
    )
    options = client.get(f"{ENDPOINT}/inputs", params={"branch": "pinned"}).json()
    assert options["world_parameters"] == source["world_parameters"]
    assert options["world_parameters"]["axial_tilt_deg"] == source["axial_tilt_deg"]
    assert options["world_parameters"]["rotation_period_days"] == source["rotation_period_days"]
    assert options["climate_input"]["obliquityDeg"] == 33.44
    assert options["climate_input"]["rotationPeriodS"] == 172800


def test_fast_trial_capture_uses_canonical_elevation_artifact(trial_world, tmp_path: Path) -> None:
    from dreamulator.climate_trial import _capture_surface
    from dreamulator.map.layout import PlanetLayout

    _, world, mesh_path = trial_world
    layout = PlanetLayout.for_planet(mesh_path.parent, "planet_gaia")
    layout.path("map_yaml", for_write=True).write_text(
        "planet_id: planet_gaia\nwidth: 128\nheight: 64\n"
        "simulation_grid: {id: 'eac-v1:face-row-column:160', face_size: 160, num_cells: 153600}\n",
        encoding="utf-8",
    )
    layout.path("exchange_png", for_write=True).write_bytes(b"canonical heightmap")
    layout.path("truth_json", for_write=True).write_text('{"sha256": "truth"}', encoding="utf-8")
    output = tmp_path / "trial-surface"
    output.mkdir()
    _capture_surface(world, "planet_gaia", "pinned", output)

    assert (output / "elevation.png").read_bytes() == b"canonical heightmap"
    saved = json.loads((output / "surface.json").read_text(encoding="utf-8"))
    assert saved["width"] == 128
    assert saved["simulation_grid"]["id"] == "eac-v1:face-row-column:160"
    assert (output / "source-truth.json").is_file()


@pytest.mark.parametrize("downstream_ok", [True, False])
def test_fast_adoption_can_replace_pinned_eps_climate(
    trial_world, tmp_path: Path, monkeypatch, downstream_ok: bool
) -> None:
    from dreamulator import adoption_build
    from dreamulator.build_jobs import BuildSummary
    from dreamulator.climate_trial import (
        TrialForcing,
        TrialInputs,
        TrialRequest,
        resolve_trial_source,
        trial_config_json,
    )
    from dreamulator.fast_climate_adoption import _FAST_MAP_FILES
    from dreamulator.gcm.fields import GCM_FIELDS_FILENAME, provenance_path
    from dreamulator.models.layers import Layer

    client, world, mesh = trial_world
    save_cvt_mesh(mesh, {"seed": 1, "num_cells": 1, "cells": [{"id": 0, "lat": 0, "lon": 0}]})
    branch = world / "branches/pinned"
    pin = branch / "layers/climate/input" / GCM_FIELDS_FILENAME
    pin.parent.mkdir(parents=True)
    pin.write_bytes(b"old EPS climate")
    provenance_path(pin).write_text("{}", encoding="utf-8")

    output = tmp_path / ("f" * 32)
    output.mkdir()
    request = TrialRequest(branch="pinned", forcing=TrialForcing(axial_tilt_deg=30.0))
    source = resolve_trial_source(world, "planet_gaia", "pinned")
    request.forcing.apply(source.config)
    inputs = TrialInputs(
        solver="orogen",
        solver_version="fixture",
        mesh_sha256=hashlib.sha256(mesh.read_bytes()).hexdigest(),
        config_sha256=hashlib.sha256(
            trial_config_json(source.config, co2_mole_fraction=source.co2_mole_fraction).encode()
        ).hexdigest(),
        forcing=TrialForcing.from_config(source.config),
        radius_km=source.config.radius_km,
        climate_input=source.physical_input(),
    )
    (output / "request.json").write_text(request.model_dump_json(), encoding="utf-8")
    (output / "inputs.json").write_text(inputs.model_dump_json(), encoding="utf-8")
    (output / "climate_summary.yaml").write_text("climate_solver: orogen\n", encoding="utf-8")
    for filename in _FAST_MAP_FILES:
        (output / filename).write_bytes(
            mesh.read_bytes() if filename == MESH_FILENAME else b"trial"
        )
    climate_trials._runs[output.name] = climate_trials._Run(
        "sample", "planet_gaia", output, monotonic(), state="succeeded", finished=monotonic()
    )

    endpoint = f"{ENDPOINT}/{output.name}/adopt"
    from dreamulator.build_origin import ORIGIN, read_origin

    receipt = world / "layers/geological/derived" / ORIGIN
    receipt.parent.mkdir(parents=True, exist_ok=True)
    receipt.write_bytes(b"broken")
    try:
        assert client.post(endpoint).status_code == 409
        eps = client.post(
            "/api/worlds/sample/maps/planet_gaia/eps-climate",
            params={"branch": "pinned"},
            files={"file": ("result.json", b"{}", "application/json")},
        )
        assert eps.status_code == 409 and "protected" in eps.text
        assert client.post(endpoint, params={"new_branch": "other"}).status_code == 409
        assert not (world / "branches/other").exists()
        assert pin.read_bytes() == b"old EPS climate"
    finally:
        receipt.unlink()
    rejected = client.post(endpoint).json()
    rejected_job = client.get(f"/api/worlds/sample/build-jobs/{rejected['id']}").json()
    assert rejected_job["result"]["errors"] == ["trial_parameters_changed"]
    assert pin.read_bytes() == b"old EPS climate"

    # This single-cell fixture contains placeholder climate files. Exercise the real
    # adoption and protected workspace, substituting only the numeric worker.
    def downstream(staged, seed, *, branch, start_layer, force, on_progress):
        assert staged != world and branch == "pinned"
        assert start_layer == Layer.ECOLOGY and force and on_progress
        product = staged / "branches/pinned/layers/ecology/derived/eco.json"
        product.parent.mkdir(parents=True, exist_ok=True)
        product.write_text("{}", encoding="utf-8")
        if downstream_ok:
            return BuildSummary(status="success", engines_run=2, success=2)
        return BuildSummary(status="failed", engines_run=1, failed=1, errors=["eco failed"])

    monkeypatch.setattr(adoption_build, "run_build_in_subprocess", downstream)
    response = client.post(endpoint, params={"save_trial_parameters": True})
    assert response.status_code == 202, response.text
    job = client.get(f"/api/worlds/sample/build-jobs/{response.json()['id']}").json()
    assert job["state"] == ("succeeded" if downstream_ok else "failed"), job
    assert job["result"]["success"] == (3 if downstream_ok else 1)
    assert job["result"]["errors"] == (
        [] if downstream_ok else ["climate_downstream_failed", "eco failed"]
    )
    assert (branch / "layers/ecology/derived/eco.json").exists() == downstream_ok
    adopted = read_origin(branch / "layers/climate/derived" / ORIGIN, "climate")
    assert (
        adopted["outputs"]["climate_summary.yaml"]
        == hashlib.sha256((output / "climate_summary.yaml").read_bytes()).hexdigest()
    )
    assert not pin.exists()
    assert not provenance_path(pin).exists()
    assert (
        yaml.safe_load((branch / "branch.yaml").read_text(encoding="utf-8"))["climate_source"]
        == "engine"
    )
    assert (
        client.get(f"{ENDPOINT}/inputs", params={"branch": "pinned"}).json()["axial_tilt_deg"] == 30
    )


def test_api_formal_build_uses_its_planned_climate_solver(trial_world) -> None:
    from dreamulator.map.fast_climate import fast_climate_runtime

    if fast_climate_runtime() is None:
        pytest.skip("Requires Node.js 22.18 or newer")
    client, world, mesh_path = trial_world
    mesh = generate_cvt_mesh(TerrainPipelineConfig(num_nodes=320, lloyd_iterations=1, seed=5))
    for cell in mesh.cells:
        cell.elevation = 500.0 if cell.lon < 0 else -500.0
    save_cvt_mesh(mesh_path, mesh)
    mesh_path.with_name("map.yaml").write_text(
        "planet_id: planet_gaia\nwidth: 128\nheight: 64\n", encoding="utf-8"
    )
    branch = world / "branches/auto-climate"
    branch.mkdir()
    (branch / "branch.yaml").write_text(
        "name: auto-climate\nfork_layer: climate\n", encoding="utf-8"
    )
    endpoint = "/api/worlds/sample"
    response = client.get(f"{endpoint}/build-plan", params={"branch": branch.name})
    assert response.status_code == 200, response.text
    planned = response.json()["climate_build"]
    assert planned == {"solver": "orogen", "reason": None, "blocked": False}
    build = client.post(
        f"{endpoint}/build-jobs", json={"branch": branch.name, "engine": "climate", "force": True}
    )
    assert build.status_code == 202, build.text
    job = client.get(f"{endpoint}/build-jobs/{build.json()['id']}").json()
    assert job["state"] == "succeeded", job
    assert job["result"]["climate_build"] == planned

    planets_path = world / "layers/geological/input/planets.yaml"
    summary_path = branch / "layers/climate/derived/climate_summary.yaml"
    planets_text = planets_path.read_text(encoding="utf-8")
    summary_text = summary_path.read_text(encoding="utf-8")
    planets = yaml.safe_load(planets_text)
    planets["planets"][0]["atmosphere"]["greenhouse_factor"] = 45
    planets_path.write_text(yaml.safe_dump(planets), encoding="utf-8")
    summary = yaml.safe_load(summary_text)
    summary["climate_solver"] = "ebm"
    summary_path.write_text(yaml.safe_dump(summary), encoding="utf-8")
    prior_legacy = client.get(f"{endpoint}/build-plan", params={"branch": branch.name}).json()
    assert prior_legacy["climate_build"] == {
        "solver": "orogen",
        "reason": None,
        "blocked": False,
    }
    summary.pop("climate_solver")
    summary.pop("climate_source")
    summary_path.write_text(yaml.safe_dump(summary), encoding="utf-8")
    assert (
        client.get(f"{endpoint}/build-plan", params={"branch": branch.name}).json()["climate_build"]
        == prior_legacy["climate_build"]
    )
    planets_path.write_text(planets_text, encoding="utf-8")
    summary_path.write_text(summary_text, encoding="utf-8")

    forcing = branch / "layers/climate/input/climate_forcing.yaml"
    forcing.parent.mkdir(parents=True, exist_ok=True)
    forcing.write_text("greenhouse_warming_k: 45\n", encoding="utf-8")
    compatibility = client.get(f"{endpoint}/build-plan", params={"branch": branch.name}).json()
    assert compatibility["climate_build"] == {
        "solver": "orogen",
        "reason": None,
        "blocked": False,
    }
    forcing.write_text("solver: orogen\ngreenhouse_warming_k: 45\n", encoding="utf-8")
    pinned = client.get(f"{endpoint}/build-plan", params={"branch": branch.name}).json()
    assert pinned["climate_build"] == {
        "solver": "orogen",
        "reason": None,
        "blocked": False,
    }

    from dreamulator.map.export import find_mesh_file

    branch_mesh = find_mesh_file(branch / "maps" / "planet_gaia")
    assert branch_mesh is not None
    rebuilt = client.post(
        f"{endpoint}/build-jobs", json={"branch": branch.name, "engine": "climate", "force": True}
    )
    assert rebuilt.status_code == 202
    job = client.get(f"{endpoint}/build-jobs/{rebuilt.json()['id']}").json()
    assert job["state"] == "succeeded", job
    assert job["result"]["climate_build"] == pinned["climate_build"]


def test_trial_atmosphere_overrides_are_isolated(trial_world) -> None:
    from dreamulator.climate_trial import TrialForcing, resolve_trial_source

    client, world, mesh_path = trial_world
    save_cvt_mesh(mesh_path, {"seed": 1, "num_cells": 1, "cells": [{"id": 0, "lat": 0, "lon": 0}]})
    source = resolve_trial_source(world, "planet_gaia", None)
    before = source.physical_input()
    trial = source.with_forcing(TrialForcing(surface_pressure_hpa=810.6, co2_mole_fraction=0.0008))
    assert trial.physical_input().co2_mole_fraction == 0.0008
    assert trial.physical_input().sea_level_pressure_pa == 81060
    assert trial.config.surface_pressure_hpa == 810.6
    assert source.physical_input() == before
    for invalid in [{"surface_pressure_hpa": 0}, {"co2_mole_fraction": 1.1}, {"albedo": 0.3}]:
        assert client.post(ENDPOINT, json={"forcing": invalid}).status_code == 422
    response = client.post(ENDPOINT, json={"forcing": {"co2_mole_fraction": 0}})
    assert response.status_code == 409 and response.json()["detail"] == "fast_zero_co2"


def test_branch_trial_matches_formal_fast_climate_and_saves_independently(
    trial_world, tmp_path, monkeypatch
) -> None:
    from dreamulator.map.fast_climate import fast_climate_runtime

    if fast_climate_runtime() is None:
        pytest.skip("Requires Node.js 22.18 or newer")
    client, world, mesh_path = trial_world
    mesh = generate_cvt_mesh(TerrainPipelineConfig(num_nodes=320, lloyd_iterations=1, seed=5))
    for cell in mesh.cells:
        cell.elevation = 500.0 if cell.lon < 0 else -500.0
        cell.cloud_total_frac = 0.7
        cell.biome = "inherited"
    save_cvt_mesh(mesh_path, mesh)
    source_raster = mesh_path.parent / "elevation.png"
    export_elevation_png(np.zeros((64, 128)), source_raster)
    metadata_path = mesh_path.parent / "map.yaml"
    metadata_path.write_text(
        "planet_id: planet_gaia\nwidth: 128\nheight: 64\npipeline_version: etopo1-import\n",
        encoding="utf-8",
    )
    plates_path = mesh_path.with_name("plates.json")
    plates = [{"id": "p1", "name": "Mainland", "extra": {"source": "legacy"}}]
    plates_path.write_text(json.dumps({"plates": plates}), encoding="utf-8")
    branch_maps = world / "branches/pinned/maps/planet_gaia"
    branch_maps.mkdir(parents=True)
    (branch_maps / "climate_monthly.msgpack").write_bytes(b"ignored inherited result")
    before = {path: path.read_bytes() for path in world.rglob("*") if path.is_file()}
    response = client.get(f"{ENDPOINT}/inputs", params={"branch": "pinned"})
    assert response.status_code == 200
    assert response.json()["axial_tilt_deg"] == 23.44

    response = client.post(ENDPOINT, json={"branch": "pinned"})
    assert response.status_code == 202
    assert response.json()["state"] == "queued"
    job_id = response.json()["id"]
    status = client.get(f"{ENDPOINT}/{job_id}").json()
    assert status["state"] == "succeeded", status
    assert status["cells"] == 320
    assert status["stage"] == "export"
    assert client.get(f"{ENDPOINT}/{job_id}/products/yearly").status_code == 200
    assert client.get(f"{ENDPOINT}/{job_id}/products/mesh").status_code == 200
    assert (
        client.get(ENDPOINT.replace("planet_gaia", "planet_other") + f"/{job_id}").status_code
        == 404
    )
    assert client.get(f"{ENDPOINT}/{job_id}/products/request.json").status_code == 422

    trial_dir = climate_trials._runs[job_id].output
    trial = load_cvt_mesh_model(trial_dir / MESH_FILENAME)
    assert all(cell.cloud_total_frac is None and cell.biome is None for cell in trial.cells)
    assert all(cell.koppen_class for cell in trial.cells)

    layers = LayerResolver(world).resolve_all_layers()
    formal_maps = tmp_path / "formal-maps"
    formal_output = tmp_path / "formal-derived"
    formal_output.mkdir()
    formal_engine = ClimateEngine(
        world,
        5,
        layer_input_dirs={
            layer.value: source.input_dir for layer, source in layers.items() if source.input_dir
        },
        layer_derived_dirs={
            layer.value: source.derived_dir
            for layer, source in layers.items()
            if source.derived_dir
        },
        maps_output_dir=formal_maps,
        layer_output_dir=formal_output,
    )
    formal = formal_engine.run()
    assert formal.success, formal.warnings
    assert formal.metadata["climate_solver"] == "orogen"
    formal_dir = formal_maps / "planet_gaia"
    from dreamulator.map.export import find_mesh_file
    from dreamulator.map.layout import PlanetLayout

    formal_layout = PlanetLayout.for_planet(formal_dir, "planet_gaia")
    formal_mesh = find_mesh_file(formal_dir)
    assert formal_mesh is not None
    for actual, expected in zip(trial.cells, load_cvt_mesh_model(formal_mesh).cells, strict=True):
        assert (actual.temperature_C, actual.precipitation_mm, actual.koppen_class) == (
            expected.temperature_C,
            expected.precipitation_mm,
            expected.koppen_class,
        )
    trial_monthly = client.get(f"{ENDPOINT}/{job_id}/products/monthly")
    assert trial_monthly.status_code == 200
    formal_monthly = formal_layout.read_path("climate_monthly_msgpack")
    assert formal_monthly is not None
    assert msgpack.unpackb(trial_monthly.content) == msgpack.unpackb(formal_monthly.read_bytes())
    assert {path: path.read_bytes() for path in world.rglob("*") if path.is_file()} == before

    save_url = f"{ENDPOINT}/{job_id}/save"
    surface = trial_dir / "surface.json"
    captured = surface.read_bytes()
    surface.unlink()
    assert client.post(save_url).json() == {"detail": "trial_surface_missing"}
    surface.write_bytes(captured)

    products = {
        asset: client.get(f"{ENDPOINT}/{job_id}/products/{asset}").content
        for asset in ("mesh", "monthly", "yearly")
    }
    products["elevation"] = before[source_raster]
    source_raster.write_bytes(b"surface replaced after the run")
    response = client.post(save_url)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["solver"] == "orogen"
    assert result["id"] == job_id
    assert result["branch"] == "pinned"
    assert result["surface"]["width"] == 128
    assert result["surface"]["pipeline_version"] == "etopo1-import"
    assert result["inputs"]["forcing"]["axial_tilt_deg"] == 23.44
    assert result["inputs"]["climate_input"]["obliquityDeg"] == 23.44
    assert result["inputs"]["climate_input"]["co2MoleFraction"] == 0.000362
    summary = yaml.safe_load((formal_output / "climate_summary.yaml").read_text(encoding="utf-8"))
    assert summary["climate_input"] == result["inputs"]["climate_input"]
    assert result["inputs"]["mesh_sha256"] == hashlib.sha256(before[mesh_path]).hexdigest()
    assert client.post(save_url).json() == result
    assert client.post(save_url.replace("planet_gaia", "planet_other")).status_code == 404
    assert client.get(SAVED).json() == [result]
    assert source_raster.read_bytes() == b"surface replaced after the run"
    source_raster.write_bytes(before[source_raster])

    rerun = client.post(ENDPOINT, json={"branch": "pinned", "forcing": {"axial_tilt_deg": 63.44}})
    rerun_id = rerun.json()["id"]
    rerun_monthly = client.get(f"{ENDPOINT}/{rerun_id}/products/monthly").content
    assert rerun_monthly != trial_monthly.content
    fork_url = f"{ENDPOINT}/{rerun_id}/branch"
    assert client.post(fork_url, json={"name": "../escape"}).status_code == 422
    mesh_path.write_bytes(before[mesh_path] + b"changed")
    assert client.post(fork_url, json={"name": "tilted"}).json() == {
        "detail": "trial_source_changed"
    }
    mesh_path.write_bytes(before[mesh_path])
    planets_path = world / "layers/geological/input/planets.yaml"
    planets = yaml.safe_load(before[planets_path])
    planets["planets"][0]["atmosphere"]["composition"]["CO2"] = 0.0008
    planets_path.write_text(yaml.safe_dump(planets), encoding="utf-8")
    assert client.post(fork_url, json={"name": "tilted"}).json() == {
        "detail": "trial_source_changed"
    }
    planets_path.write_bytes(before[planets_path])
    assert client.post(fork_url, json={"name": "tilted"}).status_code == 201
    assert client.post(fork_url, json={"name": "tilted"}).json() == {
        "detail": "trial_branch_exists"
    }
    fork_dir = world / "branches/tilted"
    fork_layer = fork_dir / "layers/climate"
    fork_map = fork_dir / "maps/planet_gaia"
    assert (
        yaml.safe_load((fork_dir / "branch.yaml").read_text(encoding="utf-8"))["parent"] == "pinned"
    )
    assert (fork_dir / "layers/ecology/derived/ecology_summary.yaml").is_file()
    assert (fork_dir / "layers/civilization/derived/settlements.json").is_file()
    fork_layout = PlanetLayout.for_planet(fork_map, "planet_gaia")
    assert fork_layout.path("exchange_png").read_bytes() == before[source_raster]
    fork_metadata = yaml.safe_load((fork_map / "map.yaml").read_text(encoding="utf-8"))
    assert fork_metadata["pipeline_version"] == "etopo1-import"
    assert plates_path.read_bytes() == before[plates_path]
    assert json.loads(fork_layout.path("plates_json").read_text(encoding="utf-8")) == plates
    assert fork_layout.path("climate_monthly_msgpack").read_bytes() == rerun_monthly
    assert (
        client.get(f"{ENDPOINT}/inputs", params={"branch": "tilted"}).json()["axial_tilt_deg"]
        == 63.44
    )
    layers = LayerResolver(world, "tilted").resolve_all_layers()
    rebuilt = ClimateEngine(
        world,
        5,
        layer_input_dirs={
            layer.value: source.input_dir for layer, source in layers.items() if source.input_dir
        },
        layer_derived_dirs={
            layer.value: source.derived_dir
            for layer, source in layers.items()
            if source.derived_dir
        },
        maps_output_dir=fork_dir / "maps",
        layer_output_dir=fork_layer / "derived",
    ).run()
    assert rebuilt.success, rebuilt.warnings
    assert rebuilt.metadata["climate_solver"] == "orogen"
    assert fork_layout.path("climate_monthly_msgpack").read_bytes() == rerun_monthly
    assert {path: path.read_bytes() for path in before} == before

    archive = tmp_path / "sample.tar.gz"
    export_snapshot(world, archive)
    restored = restore_snapshot(archive, tmp_path / "restored")
    monkeypatch.setattr(climate_trials, "_manager", WorldManager(restored.parent))
    climate_trials._runs.clear()
    assert client.get(f"{ENDPOINT}/{job_id}").status_code == 404
    assert (
        client.get(f"{ENDPOINT}/inputs", params={"branch": "tilted"}).json()["axial_tilt_deg"]
        == 63.44
    )
    restored_fork = restored / fork_map.relative_to(world)
    assert (restored_fork / "climate" / "climate_monthly.msgpack").read_bytes() == rerun_monthly
    assert client.get(f"{SAVED}/{job_id}").json() == result
    for asset, expected in products.items():
        assert client.get(f"{SAVED}/{job_id}/products/{asset}").content == expected
    assert client.delete(f"{SAVED}/{job_id}").status_code == 204
    assert client.get(SAVED).json() == []
    assert client.get(f"{SAVED}/{job_id}").status_code == 404
    assert {path: (restored / path.relative_to(world)).read_bytes() for path in before} == before


def test_trial_resolves_mesh_under_nested_mesh_dir(trial_world) -> None:
    from dreamulator.climate_trial import resolve_trial_source

    _client, world, mesh_path = trial_world
    mesh = generate_cvt_mesh(TerrainPipelineConfig(num_nodes=80, seed=5, lloyd_iterations=1))
    nested_mesh = mesh_path.parent / "mesh" / mesh_path.name
    nested_mesh.parent.mkdir(parents=True, exist_ok=True)
    save_cvt_mesh(nested_mesh, mesh)

    source = resolve_trial_source(world, "planet_gaia", branch="pinned")
    assert source.mesh_path == nested_mesh


def test_climate_branch_inherits_derived_from_truth(trial_world) -> None:
    import json

    _client, world, mesh_path = trial_world
    mesh = generate_cvt_mesh(TerrainPipelineConfig(num_nodes=80, seed=5, lloyd_iterations=1))
    for cell in mesh.cells:
        cell.elevation = 500.0 if cell.lon < 0 else -500.0
    nested_mesh = mesh_path.parent / "mesh" / mesh_path.name
    nested_mesh.parent.mkdir(parents=True, exist_ok=True)
    save_cvt_mesh(nested_mesh, mesh)

    truth_dir = world / "maps" / "planet_gaia" / "terrain"
    truth_dir.mkdir(parents=True, exist_ok=True)
    expected_sha = "deadbeef" * 8
    (truth_dir / "truth.json").write_text(json.dumps({"sha256": expected_sha}), encoding="utf-8")

    branch_dir = world / "branches" / "ebm_branch"
    branch_dir.mkdir(parents=True, exist_ok=True)
    (branch_dir / "branch.yaml").write_text(
        "name: ebm_branch\nfork_layer: climate\n", encoding="utf-8"
    )
    layers = LayerResolver(world, "ebm_branch").resolve_all_layers()
    result = ClimateEngine(
        world,
        5,
        layer_input_dirs={
            layer.value: source.input_dir for layer, source in layers.items() if source.input_dir
        },
        layer_derived_dirs={
            layer.value: source.derived_dir
            for layer, source in layers.items()
            if source.derived_dir
        },
        maps_output_dir=branch_dir / "maps",
        layer_output_dir=branch_dir / "layers" / "climate" / "derived",
    ).run(force=True)
    assert result.success, result.warnings

    meta_path = branch_dir / "maps" / "planet_gaia" / "climate" / "climate_metadata.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    assert meta.get("derived_from_truth") == expected_sha
