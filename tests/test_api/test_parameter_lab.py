"""Tests for the parameter lab read/save/save-as-branch API."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient

from dreamulator.api_routes import worlds as worlds_module
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path


@pytest.fixture
def setup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    manager = WorldManager(tmp_path / "worlds")
    manager.create_world("sample", seed=42)
    monkeypatch.setattr(worlds_module, "_manager", manager)
    app = FastAPI()
    app.include_router(worlds_module.router)
    with TestClient(app) as client:
        yield client, manager


def _lab(client: TestClient, branch: str | None = None) -> dict:
    params = {"planet": "planet_terra"}
    if branch:
        params["branch"] = branch
    response = client.get("/api/worlds/sample/parameter-lab", params=params)
    assert response.status_code == 200, response.text
    return response.json()


def _value(state: dict, parameter_id: str) -> float | None:
    return next(item["value"] for item in state["parameters"] if item["id"] == parameter_id)


def test_read_lab_returns_registry_values(setup) -> None:
    client, _ = setup
    state = _lab(client)
    assert state["planet"] == "planet_terra"
    assert state["read_only"] is False
    assert len(state["parameters"]) == 5
    assert _value(state, "planet.axial_tilt_deg") == 23.4
    assert _value(state, "planet.substellar_longitude_at_epoch_deg") == 0.0
    assert _value(state, "planet.albedo") == 0.3
    assert _value(state, "planet.greenhouse_warming_k") == 33.0


def test_save_lab_writes_the_planet_file(setup) -> None:
    client, manager = setup
    state = _lab(client)
    response = client.put(
        "/api/worlds/sample/parameter-lab",
        params={"planet": "planet_terra"},
        json={"revision": state["revision"], "values": {"planet.albedo": 0.35}},
    )
    assert response.status_code == 200, response.text
    updated = response.json()
    assert _value(updated, "planet.albedo") == 0.35
    assert updated["affected"] == ["astronomy", "climate"]
    assert updated["start_layer"] == "astronomy"

    path = manager.world_dir("sample") / "layers/geological/input/planets.yaml"
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert data["planets"][0]["albedo"] == 0.35


def test_save_rejects_a_stale_revision(setup) -> None:
    client, _ = setup
    response = client.put(
        "/api/worlds/sample/parameter-lab",
        params={"planet": "planet_terra"},
        json={"revision": "stale", "values": {"planet.albedo": 0.4}},
    )
    assert response.status_code == 409


def test_save_rejects_out_of_range_values(setup) -> None:
    client, _ = setup
    state = _lab(client)
    response = client.put(
        "/api/worlds/sample/parameter-lab",
        params={"planet": "planet_terra"},
        json={"revision": state["revision"], "values": {"planet.albedo": 1.5}},
    )
    assert response.status_code == 422


def test_save_as_branch_forks_at_the_earliest_consumer(setup) -> None:
    client, manager = setup
    state = _lab(client)
    response = client.post(
        "/api/worlds/sample/parameter-lab/branch",
        params={"planet": "planet_terra"},
        json={
            "name": "albedo-high",
            "revision": state["revision"],
            "values": {"planet.albedo": 0.4},
        },
    )
    assert response.status_code == 200, response.text
    state = response.json()
    assert state["branch"] == "albedo-high"
    assert state["fork_layer"] == "astronomy"
    assert _value(state, "planet.albedo") == 0.4

    branch_file = (
        manager.world_dir("sample") / "branches/albedo-high/layers/geological/input/planets.yaml"
    )
    data = yaml.safe_load(branch_file.read_text(encoding="utf-8"))
    assert data["planets"][0]["albedo"] == 0.4

    assert _value(_lab(client, "albedo-high"), "planet.albedo") == 0.4


def test_save_as_branch_rejects_stale_world_inputs_without_creating_a_branch(setup) -> None:
    client, manager = setup
    response = client.post(
        "/api/worlds/sample/parameter-lab/branch",
        params={"planet": "planet_terra"},
        json={"name": "stale-edit", "revision": "stale", "values": {"planet.albedo": 0.4}},
    )
    assert response.status_code == 409
    assert not (manager.world_dir("sample") / "branches/stale-edit").exists()


def test_save_as_branch_applies_drafts_from_multiple_layers(setup) -> None:
    client, _ = setup
    base = "/api/worlds/sample"
    planet = {"planet": "planet_terra"}
    climate = client.get(f"{base}/parameter-lab", params={**planet, "scope": "climate"}).json()
    world = _lab(client)
    grid = client.get(f"{base}/world-parameters").json()
    cells = min(grid["max_cells"], max(grid["min_cells"], 8192))
    draft = {
        "name": "combined",
        "values": {"planet.axial_tilt_deg": 30},
        "revision": world["revision"],
        "climate_values": {"planet.axial_tilt_deg": 40},
        "climate_revision": climate["revision"],
        "grid": {"num_cells": cells, "revision": grid["revision"]},
    }
    response = client.post(f"{base}/parameter-lab/branch", params=planet, json=draft)
    assert response.status_code == 200, response.text
    assert response.json()["fork_layer"] == "astronomy"
    assert _value(_lab(client, "combined"), "planet.axial_tilt_deg") == 30
    after = client.get(
        f"{base}/parameter-lab",
        params={**planet, "scope": "climate", "branch": "combined"},
    ).json()
    assert _value(after, "planet.axial_tilt_deg") == 40
    assert client.get(f"{base}/world-parameters?branch=combined").json()["num_cells"] == cells
    assert _value(_lab(client), "planet.axial_tilt_deg") == 23.4


def test_save_as_branch_for_climate_only_parameter_forks_at_climate(setup) -> None:
    client, manager = setup
    response = client.post(
        "/api/worlds/sample/parameter-lab/branch",
        params={"planet": "planet_terra"},
        json={"name": "warm-greenhouse", "values": {"planet.greenhouse_warming_k": 40.0}},
    )
    assert response.status_code == 200, response.text
    state = response.json()
    assert state["fork_layer"] == "climate"
    assert _value(state, "planet.greenhouse_warming_k") == 40.0
    branch_file = (
        manager.world_dir("sample")
        / "branches/warm-greenhouse/layers/geological/input/planets.yaml"
    )
    assert (
        yaml.safe_load(branch_file.read_text(encoding="utf-8"))["planets"][0]["atmosphere"][
            "greenhouse_factor"
        ]
        == 40.0
    )
    assert _value(_lab(client, "warm-greenhouse"), "planet.greenhouse_warming_k") == 40.0


def test_branch_blocks_parameters_before_its_fork_layer(setup) -> None:
    client, manager = setup
    from dreamulator.branch_manager import BranchManager

    BranchManager(manager.world_dir("sample")).create_branch("climate-dev", "climate")
    state = _lab(client, "climate-dev")
    tilt = next(item for item in state["parameters"] if item["id"] == "planet.axial_tilt_deg")
    greenhouse = next(
        item for item in state["parameters"] if item["id"] == "planet.greenhouse_warming_k"
    )
    assert tilt["editable"] is False and tilt["reason"] == "fork"
    assert greenhouse["editable"] is True

    response = client.put(
        "/api/worlds/sample/parameter-lab",
        params={"planet": "planet_terra", "branch": "climate-dev"},
        json={"revision": None, "values": {"planet.axial_tilt_deg": 30.0}},
    )
    assert response.status_code == 409


def test_climate_workspace_saves_overrides_then_promotes_tilt_to_the_world(setup) -> None:
    client, manager = setup
    from dreamulator.branch_manager import BranchManager

    world = manager.world_dir("sample")
    climate = BranchManager(world).create_branch("climate-dev", "climate")
    endpoint = "/api/worlds/sample/parameter-lab"
    params = {"planet": "planet_terra", "branch": "climate-dev", "scope": "climate"}
    original = client.get(endpoint, params=params).json()
    response = client.put(
        endpoint,
        params=params,
        json={
            "revision": original["revision"],
            "values": {"planet.axial_tilt_deg": 31, "planet.rotation_period_days": 2},
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["start_layer"] == "climate"
    assert _value(_lab(client, "climate-dev"), "planet.axial_tilt_deg") == 23.4
    config = climate / "layers/climate/input/climate_forcing.yaml"
    assert yaml.safe_load(config.read_text(encoding="utf-8")) == {
        "axial_tilt_deg": 31,
        "rotation_period_days": 2,
    }
    (config.parent / "terrain_config.yaml").write_text("seed: 99\n", encoding="utf-8")
    fork_params = {"planet": "planet_terra", "branch": "climate-dev"}
    request = {"name": "whole-world", "values": {"planet.axial_tilt_deg": 35}}
    stale = client.post(
        endpoint + "/branch",
        params=fork_params,
        json={**request, "climate_revision": original["revision"]},
    )
    assert stale.status_code == 409
    assert not (world / "branches/whole-world").exists()

    fork = client.post(
        endpoint + "/branch",
        params=fork_params,
        json={**request, "climate_revision": response.json()["revision"]},
    )
    assert fork.status_code == 200, fork.text
    assert fork.json()["fork_layer"] == "astronomy"
    assert _value(fork.json(), "planet.axial_tilt_deg") == 35
    new_scope = {**params, "branch": "whole-world"}
    new = client.get(endpoint, params=new_scope).json()
    assert _value(new, "planet.axial_tilt_deg") == 35
    assert _value(new, "planet.rotation_period_days") == 2
    assert _value(client.get(endpoint, params=params).json(), "planet.axial_tilt_deg") == 31
    assert (world / "branches/whole-world/layers/climate/input/terrain_config.yaml").read_text(
        encoding="utf-8"
    ) == "seed: 99\n"
