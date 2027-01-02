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
    manager.create_world("sample", seed=42, template="minimal")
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
    assert len(state["parameters"]) == 24
    assert _value(state, "eps.mixed_layer_depth_m") == 50
    assert _value(state, "eps.soil_water_capacity_mm") == 500
    assert _value(state, "planet.axial_tilt_deg") == 23.4
    assert _value(state, "planet.substellar_longitude_at_epoch_deg") == 0.0
    assert _value(state, "planet.albedo") == 0.3
    assert _value(state, "planet.surface_pressure_atm") == 1.0


def test_save_pressure_only_invalidates_climate_and_downstream(setup) -> None:
    client, _ = setup
    state = _lab(client)
    response = client.put(
        "/api/worlds/sample/parameter-lab?planet=planet_terra",
        json={"revision": state["revision"], "values": {"planet.surface_pressure_atm": 1.25}},
    )
    assert response.status_code == 200, response.text
    assert _value(_lab(client), "planet.surface_pressure_atm") == 1.25
    assert response.json()["start_layer"] == "climate"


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
    assert updated["affected"] == ["astronomy"]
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


def test_busy_input_file_does_not_report_a_stale_revision(setup, monkeypatch) -> None:
    from dreamulator import parameter_lab

    client, _ = setup
    state = _lab(client)

    def busy(*args, **kwargs):
        raise parameter_lab.ParameterLabConflictError("busy")

    monkeypatch.setattr(parameter_lab, "save_lab", busy)
    response = client.put(
        "/api/worlds/sample/parameter-lab",
        params={"planet": "planet_terra"},
        json={"revision": state["revision"], "values": {"planet.albedo": 0.4}},
    )
    assert response.status_code == 409 and response.json()["detail"] == "busy"
    assert _lab(client)["revision"] == state["revision"]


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
    cells = min(grid["max_cells"], max(grid["min_cells"], 6 * 36**2))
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
        json={"name": "thicker-air", "values": {"planet.surface_pressure_atm": 1.4}},
    )
    assert response.status_code == 200, response.text
    state = response.json()
    assert state["fork_layer"] == "climate"
    assert _value(state, "planet.surface_pressure_atm") == 1.4
    branch_file = (
        manager.world_dir("sample") / "branches/thicker-air/layers/geological/input/planets.yaml"
    )
    assert (
        yaml.safe_load(branch_file.read_text(encoding="utf-8"))["planets"][0]["atmosphere"][
            "surface_pressure_atm"
        ]
        == 1.4
    )
    assert _value(_lab(client, "thicker-air"), "planet.surface_pressure_atm") == 1.4


@pytest.mark.parametrize("conflict", [False, True])
def test_parent_updates_only_inherited_fields_of_pressure_branch(setup, monkeypatch, conflict):
    client, manager = setup
    url = "/api/worlds/sample/parameter-lab"
    params = {"planet": "planet_terra"}
    response = client.post(
        url + "/branch",
        params=params,
        json={"name": "air", "values": {"planet.surface_pressure_atm": 1.4}},
    )
    assert response.status_code == 200
    root = manager.world_dir("sample")
    parent = root / "layers/geological/input/planets.yaml"
    child = root / "branches/air/layers/geological/input/planets.yaml"
    before = parent.read_bytes()
    own = child.read_bytes()
    replace = type(child).replace

    def simultaneous(self: Path, target: Path) -> Path:
        if target == child:
            child.write_bytes(own + b"\n# external\n")
            error = PermissionError("busy")
            error.winerror = 32
            raise error
        return replace(self, target)

    if conflict:
        monkeypatch.setattr(type(child), "replace", simultaneous)
    response = client.put(
        url,
        params=params,
        json={
            "revision": _lab(client)["revision"],
            "values": {"planet.axial_tilt_deg": 43, "planet.surface_pressure_atm": 1.2},
        },
    )
    if conflict:
        assert response.status_code == 409
        assert parent.read_bytes() == before
        assert child.read_bytes() == own + b"\n# external\n"
        return
    assert response.status_code == 200, response.text
    assert _value(_lab(client), "planet.surface_pressure_atm") == 1.2
    branch = _lab(client, "air")
    assert _value(branch, "planet.axial_tilt_deg") == 43
    assert _value(branch, "planet.surface_pressure_atm") == 1.4


def test_branch_blocks_parameters_before_its_fork_layer(setup) -> None:
    client, manager = setup
    from dreamulator.branch_manager import BranchManager

    BranchManager(manager.world_dir("sample")).create_branch("climate-dev", "climate")
    state = _lab(client, "climate-dev")
    tilt = next(item for item in state["parameters"] if item["id"] == "planet.axial_tilt_deg")
    pressure = next(
        item for item in state["parameters"] if item["id"] == "planet.surface_pressure_atm"
    )
    assert tilt["editable"] is False and tilt["reason"] == "fork"
    assert pressure["editable"] is True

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
    from dreamulator.parameter_projection import build_layer_engine

    engine = build_layer_engine(world, "climate", "whole-world", 42)
    assert engine is not None
    assert engine.find_input("terrain_config.yaml") == config.parent / "terrain_config.yaml"
    assert not (world / "branches/whole-world/layers/climate/input/terrain_config.yaml").exists()


def test_read_lab_reports_status_and_branch_inheritance(setup) -> None:
    client, manager = setup
    from dreamulator.branch_manager import BranchManager

    root = _lab(client)
    assert root["read_only_reason"] is None
    by_id = {item["id"]: item for item in root["parameters"]}
    assert by_id["planet.axial_tilt_deg"]["status"] == "editable"
    assert by_id["planet.axial_tilt_deg"]["inherited"] is False

    BranchManager(manager.world_dir("sample")).create_branch("climate-dev", "climate")
    branch = _lab(client, "climate-dev")
    assert branch["fork_layer"] == "climate"
    by_id = {item["id"]: item for item in branch["parameters"]}
    tilt = by_id["planet.axial_tilt_deg"]
    assert tilt["editable"] is False and tilt["reason"] == "fork"
    assert tilt["status"] == "fork"
    assert tilt["inherited"] is True
    pressure = by_id["planet.surface_pressure_atm"]
    assert pressure["editable"] is True
    assert pressure["status"] == "inherited"
    assert pressure["inherited"] is True


def test_missing_parameter_reports_missing_and_rejects_save(setup) -> None:
    client, manager = setup
    path = manager.world_dir("sample") / "layers/geological/input/planets.yaml"
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    data["planets"][0].pop("substellar_longitude_at_epoch_deg")
    path.write_text(yaml.safe_dump(data, sort_keys=False), encoding="utf-8")
    state = _lab(client)
    parameter = next(
        item
        for item in state["parameters"]
        if item["id"] == "planet.substellar_longitude_at_epoch_deg"
    )
    assert parameter["value"] is None
    assert parameter["editable"] is False
    assert parameter["reason"] == "missing"
    assert parameter["status"] == "missing"
    response = client.put(
        "/api/worlds/sample/parameter-lab",
        params={"planet": "planet_terra"},
        json={
            "revision": state["revision"],
            "values": {"planet.substellar_longitude_at_epoch_deg": 10.0},
        },
    )
    assert response.status_code == 409


def test_reference_root_reports_read_only_reason(setup) -> None:
    client, manager = setup
    config = manager.world_dir("sample") / "world.yaml"
    data = yaml.safe_load(config.read_text(encoding="utf-8"))
    config.write_text(
        yaml.safe_dump({**data, "reference_anchor": True}, sort_keys=False), encoding="utf-8"
    )
    state = _lab(client)
    assert state["read_only"] is True
    assert state["read_only_reason"] == "reference"
    for parameter in state["parameters"]:
        assert parameter["editable"] is False
        assert parameter["status"] == "read_only"
        assert parameter["reason"] == "read_only"


def test_saving_inherited_branch_parameter_creates_override_and_conflicts(setup) -> None:
    client, manager = setup
    from dreamulator.branch_manager import BranchManager

    world = manager.world_dir("sample")
    BranchManager(world).create_branch("climate-dev", "climate")
    params = {"planet": "planet_terra", "branch": "climate-dev"}
    original = _lab(client, "climate-dev")
    pressure = next(
        item for item in original["parameters"] if item["id"] == "planet.surface_pressure_atm"
    )
    assert pressure["status"] == "inherited"
    assert pressure["editable"] is True

    response = client.put(
        "/api/worlds/sample/parameter-lab",
        params=params,
        json={
            "revision": original["revision"],
            "values": {"planet.surface_pressure_atm": 1.4},
        },
    )
    assert response.status_code == 200, response.text
    updated = response.json()
    assert updated["revision"] != original["revision"]
    saved = next(
        item for item in updated["parameters"] if item["id"] == "planet.surface_pressure_atm"
    )
    assert saved["value"] == 1.4
    assert saved["status"] == "editable"
    assert saved["inherited"] is False
    assert saved["source"].startswith("branches/climate-dev/")
    branch_file = world / "branches/climate-dev/layers/geological/input/planets.yaml"
    document = yaml.safe_load(branch_file.read_text(encoding="utf-8"))
    assert document["planets"][0]["atmosphere"]["surface_pressure_atm"] == 1.4
    assert _value(_lab(client), "planet.surface_pressure_atm") == 1.0

    stale = client.put(
        "/api/worlds/sample/parameter-lab",
        params=params,
        json={
            "revision": original["revision"],
            "values": {"planet.surface_pressure_atm": 1.41},
        },
    )
    assert stale.status_code == 409
    reloaded = _lab(client, "climate-dev")
    assert reloaded["revision"] == updated["revision"]
    saved_again = client.put(
        "/api/worlds/sample/parameter-lab",
        params=params,
        json={
            "revision": reloaded["revision"],
            "values": {"planet.surface_pressure_atm": 1.41},
        },
    )
    assert saved_again.status_code == 200, saved_again.text
    assert _value(saved_again.json(), "planet.surface_pressure_atm") == 1.41


def test_carbon_balances_nitrogen_and_preserves_other_gases(setup) -> None:
    client, manager = setup
    path = manager.world_dir("sample") / "layers/geological/input/planets.yaml"
    url = "/api/worlds/sample/parameter-lab?planet=planet_terra"
    key = "planet.co2_mole_fraction"
    assert _value(_lab(client), key) is None
    response = client.put(url, json={"values": {key: 0.0008}, "revision": _lab(client)["revision"]})
    assert response.status_code == 200, response.text
    assert response.json()["start_layer"] == "climate"
    mixture = yaml.safe_load(path.read_text(encoding="utf-8"))["planets"][0]["atmosphere"][
        "composition"
    ]
    assert mixture == {"CO2": 0.0008, "N2": 0.7792, "O2": 0.21, "Ar": 0.01}
    assert _value(_lab(client), key) == 0.0008
    before = path.read_bytes()
    response = client.put(url, json={"values": {key: 0.8}, "revision": _lab(client)["revision"]})
    assert response.status_code in (400, 422)
    assert path.read_bytes() == before


def test_atmosphere_changes_are_atomic_and_balance_after_all_edits(setup) -> None:
    client, manager = setup
    path = manager.world_dir("sample") / "layers/geological/input/planets.yaml"
    url = "/api/worlds/sample/parameter-lab?planet=planet_terra"
    request = {"planet.co2_mole_fraction": 0.8, "planet.o2_mole_fraction": 0.1}
    response = client.put(url, json={"values": request, "revision": _lab(client)["revision"]})
    assert response.status_code == 200, response.text
    assert response.json()["composition"] == pytest.approx(
        {"CO2": 0.8, "O2": 0.1, "Ar": 0.01, "N2": 0.09}
    )
    before = path.read_bytes()
    response = client.put(url, json={"values": {"planet.h2_mole_fraction": 0.2}})
    assert response.status_code in (400, 422)
    assert path.read_bytes() == before


def test_eps_surface_inheritance_and_limits(setup) -> None:
    client, manager = setup
    url = "/api/worlds/sample/parameter-lab"
    state = _lab(client)

    def update(values):
        return client.put(
            url,
            params={"planet": state["planet"]},
            json={"revision": state["revision"], "values": values},
        )

    assert update({"eps.melting_snow_albedo": 0.95}).status_code == 422
    assert update({"eps.mixed_layer_depth_m": 0}).status_code == 422
    assert update({"eps.land_roughness_m": 1, "eps.mixed_layer_depth_m": 35}).status_code == 200
    assert update({"eps.land_roughness_m": 3}).status_code == 409
    state = _lab(client)
    response = client.post(
        url + "/branch",
        params={"planet": state["planet"]},
        json={
            "name": "shallow",
            "revision": state["revision"],
            "values": {"eps.mixed_layer_depth_m": 10},
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["fork_layer"] == "climate"
    assert _value(_lab(client, "shallow"), "eps.land_roughness_m") == 1
    assert _value(_lab(client, "shallow"), "eps.mixed_layer_depth_m") == 10
    assert _value(_lab(client), "eps.mixed_layer_depth_m") == 35
    assert (
        manager.world_dir("sample") / "branches/shallow/layers/climate/input/eps.yaml"
    ).is_file()


@pytest.mark.parametrize("external", [False, True])
def test_planet_write_retries_a_windows_reader_without_overwriting_edits(
    setup, monkeypatch: pytest.MonkeyPatch, external: bool
) -> None:
    client, manager = setup
    path = manager.world_dir("sample") / "layers/geological/input/planets.yaml"
    original = path.read_bytes()
    replace = type(path).replace
    attempts = 0

    def transient(self: Path, target: Path) -> Path:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            if external:
                path.write_bytes(original + b"\n# external edit\n")
            error = PermissionError("busy")
            error.winerror = 5
            raise error
        return replace(self, target)

    before = _lab(client)
    monkeypatch.setattr(type(path), "replace", transient)
    response = client.put(
        "/api/worlds/sample/parameter-lab?planet=planet_terra",
        json={"revision": before["revision"], "values": {"planet.axial_tilt_deg": 17}},
    )
    assert response.status_code == (409 if external else 200)
    assert attempts == (1 if external else 2)
    if external:
        assert path.read_bytes() == original + b"\n# external edit\n"
    else:
        assert _value(_lab(client), "planet.axial_tilt_deg") == 17


def test_planet_choices_and_independent_writes(setup) -> None:
    client, manager = setup
    path = manager.world_dir("sample") / "layers/geological/input/planets.yaml"
    data = yaml.safe_load(path.read_bytes())
    data["planets"].append({**data["planets"][0], "id": "second", "name": "Beta"})
    path.write_text(yaml.safe_dump(data), encoding="utf-8")
    base = "/api/worlds/sample"
    choices = client.get(base + "/world-parameters").raise_for_status().json()["planets"]
    assert [item["id"] for item in choices] == ["planet_terra", "second"]
    url = base + "/parameter-lab?planet=second"
    revision = client.get(url).raise_for_status().json()["revision"]
    saved = client.put(url, json={"revision": revision, "values": {"planet.axial_tilt_deg": 14}})
    assert _value(saved.raise_for_status().json(), "planet.axial_tilt_deg") == 14
    assert _value(_lab(client), "planet.axial_tilt_deg") == 23.4
    assert client.get(url + "&scope=climate").status_code != 200
