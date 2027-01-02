"""Official grid editing preserves the active map and respects branch boundaries."""

from __future__ import annotations

import os
from typing import TYPE_CHECKING

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient

from dreamulator.api_routes import worlds as worlds_route
from dreamulator.branch_manager import BranchManager
from dreamulator.build_jobs import local_compute_slot
from dreamulator.engine.astronomy import AstronomyEngine
from dreamulator.engine.orbit_preview import preview_body
from dreamulator.engine.physical_inputs import resolve_and_apply_physical_parameters
from dreamulator.engine.pipeline import _is_dirty
from dreamulator.engine.stellar_preview import preview_star
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.models.layers import Layer
from dreamulator.resolver import LayerResolver
from dreamulator.world_manager import WorldManager
from dreamulator.world_parameters import grid_engine, read_world_parameters

if TYPE_CHECKING:
    from pathlib import Path

ROOT = "/api/worlds/grid-world/world-parameters"


@pytest.fixture
def workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, Path]:
    manager = WorldManager(tmp_path)
    world = manager.create_world("grid-world", template="minimal", seed=42)
    monkeypatch.setattr(worlds_route, "_manager", manager)
    api = FastAPI()
    api.include_router(worlds_route.router)
    return TestClient(api), world


def test_save_targets_planet_input_without_a_terrain_config(workspace: tuple[TestClient, Path]):
    client, world = workspace
    (world / "layers/geological/input/terrain_config.yaml").unlink()
    grid = client.get(ROOT).json()
    assert grid["num_cells"] == 101_400
    assert grid["built_cells"] is None
    planet = world / "layers/geological/input/planets.yaml"
    initial = planet.read_text(encoding="utf-8")
    response = client.put(ROOT, json={"num_cells": 256, "revision": grid["revision"]})
    assert response.status_code == 200, response.text
    assert response.json()["num_cells"] == 216
    assert not (world / "maps").exists()

    map_dir = world / "maps/planet_terra"
    map_dir.mkdir(parents=True)
    files = {"map.yaml": "voronoi_num_cells: 256\n", "cvt_mesh.msgpack.gz": "mesh"}
    for filename, data in files.items():
        (map_dir / filename).write_text(data, encoding="utf-8")
    saved = client.put(ROOT, json={"num_cells": 320, "revision": response.json()["revision"]})
    assert saved.status_code == 200, saved.text
    assert saved.json()["built_cells"] == 256
    assert saved.json()["num_cells"] == 384
    assert (map_dir / "cvt_mesh.msgpack.gz").read_text(encoding="utf-8") == "mesh"
    assert (map_dir / "map.yaml").read_text(encoding="utf-8") == files["map.yaml"]
    updated = planet.read_text(encoding="utf-8")
    assert "# Planets for the minimal template" in updated
    inputs = yaml.safe_load(initial)
    inputs["planets"][0]["terrain"] = {"num_nodes": 384}
    assert yaml.safe_load(updated) == inputs
    assert _is_dirty(grid_engine(LayerResolver(world), 42))
    assert client.get("/api/worlds/grid-world/build-grid").json()["num_cells"] == 384


def test_branch_overrides_only_owned_geology_and_preserves_yaml(workspace: tuple[TestClient, Path]):
    client, world = workspace
    terrain = world / "layers/geological/input/terrain_config.yaml"
    config = "# author note\nterrain:\n  num_nodes: 400\n  voronoi_num_cells: 420 # active\n"
    terrain.write_text(config, encoding="utf-8")
    branches = BranchManager(world)
    fork = branches.create_branch("local-grid", Layer.GEOLOGICAL)
    late = branches.create_branch("climate-only", Layer.CLIMATE)
    url = f"{ROOT}?branch=local-grid"
    settings = client.get(url).json()
    assert settings["num_cells"] == 384
    assert settings["grid_path"] == ["terrain", "voronoi_num_cells"]
    assert settings["source"].startswith("layers/")
    saved = client.put(url, json={"num_cells": 500, "revision": settings["revision"]})
    assert saved.status_code == 200, saved.text
    assert saved.json()["num_cells"] == 600
    assert saved.json()["source"].startswith("branches/local-grid/")
    assert terrain.read_text(encoding="utf-8") == config
    assert (fork / "layers/geological/input/terrain_config.yaml").read_text(
        encoding="utf-8"
    ) == config.replace("420", "600")
    assert client.get(f"{ROOT}?branch=climate-only").json()["read_only"] == "inherited"
    assert (
        client.put(
            f"{ROOT}?branch=climate-only", json={"num_cells": 100, "revision": "0" * 64}
        ).status_code
        == 409
    )
    assert not (late / "layers/geological/input/terrain_config.yaml").exists()


def test_inherited_mesh_uses_metadata_for_the_same_planet(workspace: tuple[TestClient, Path]):
    client, world = workspace
    branch = BranchManager(world).create_branch("climate-only", Layer.CLIMATE)
    url = f"{ROOT}?branch=climate-only"
    planet = world / "maps/planet_terra"
    planet.mkdir(parents=True)
    (planet / "map.yaml").write_text("simulation_grid: {num_cells: 153600}", encoding="utf-8")
    local = branch / "maps/planet_terra"
    (local / "mesh").mkdir(parents=True)
    (local / "mesh/cvt_mesh.msgpack.gz").touch()
    assert client.get(url).json()["built_cells"] is None
    (planet / "mesh").mkdir()
    (planet / "mesh/cvt_mesh.msgpack.gz").touch()
    grid = client.get(url).json()
    assert grid["built_cells"] == grid["num_cells"] == 153_600
    assert grid["read_only"] == "inherited"
    assert not (local / "map.yaml").exists()


def test_revision_validation_busy_and_reference_protection(workspace: tuple[TestClient, Path]):
    client, world = workspace
    settings = client.get(ROOT).json()
    update = {"num_cells": 512, "revision": settings["revision"]}
    for invalid in (99, 221_185, True, 200.5, "400"):
        assert client.put(ROOT, json={**update, "num_cells": invalid}).status_code == 422
    with local_compute_slot:
        assert client.put(ROOT, json=update).status_code == 409
    assert client.put(ROOT, json=update).status_code == 200
    assert client.put(ROOT, json={**update, "num_cells": 1024}).status_code == 409
    planet = world / "layers/geological/input/planets.yaml"
    original = planet.read_bytes()
    config = world / "world.yaml"
    data = yaml.safe_load(config.read_text(encoding="utf-8"))
    config.write_text(yaml.safe_dump({**data, "reference_anchor": True}), encoding="utf-8")
    assert client.get(ROOT).json()["read_only"] == "reference"
    assert client.put(ROOT, json=update).status_code == 409
    assert planet.read_bytes() == original


def test_planet_status_compares_climate_inputs_even_after_copy(workspace):
    from dreamulator.parameter_projection import build_layer_engine, write_input_projection

    client, world = workspace
    planet = world / "layers/geological/input/planets.yaml"
    summary = world / "layers/climate/derived/climate_summary.yaml"
    summary.parent.mkdir(parents=True)
    summary.write_text("planet_id: planet_terra\n", encoding="utf-8")

    def snapshot_changed() -> bool:
        params = read_world_parameters(LayerResolver(world), 42, allow_mtime=False)
        assert params.planet is not None
        return params.planet.needs_rebuild

    os.utime(planet, (2000000000, 2000000000))
    assert not snapshot_changed()
    engine = build_layer_engine(world, Layer.CLIMATE, None, 42)
    assert engine is not None
    write_input_projection(engine)
    original = planet.read_text(encoding="utf-8")
    planet.write_text("# same input\n" + original, encoding="utf-8")
    os.utime(planet, (2000000000, 2000000000))
    assert not client.get(ROOT).json()["planet"]["needs_rebuild"]
    document = yaml.safe_load(original)
    document["planets"][0]["rotation_period_days"] = 1.75
    planet.write_text(yaml.safe_dump(document), encoding="utf-8")
    os.utime(planet, (1000000000, 1000000000))
    assert client.get(ROOT).json()["planet"]["needs_rebuild"]
    assert snapshot_changed()


def test_save_planet_updates_formal_forcing_without_rewriting_results(workspace):
    client, world = workspace
    planet_path = world / "layers/geological/input/planets.yaml"
    existing = yaml.safe_load(planet_path.read_text(encoding="utf-8"))
    summary = world / "layers/climate/derived/climate_summary.yaml"
    summary.parent.mkdir(parents=True)
    summary.write_text("planet_id: planet_terra\n", encoding="utf-8")
    before = client.get(ROOT).json()["planet"]
    assert before["id"] == "planet_terra"
    assert not before["needs_rebuild"]
    values = {"rotation_period_days": 1.75, "albedo": 0.0}
    update = {"planet": values, "revision": before["revision"]}
    for invalid in ({"rotation_period_days": 0}, {"albedo": 1.01}, {"albedo": True}):
        assert client.put(ROOT, json={**update, "planet": values | invalid}).status_code == 422
    with local_compute_slot:
        assert client.put(ROOT, json=update).status_code == 409
    result = client.put(ROOT, json=update)
    assert result.status_code == 200, result.text
    assert result.json()["planet"]["needs_rebuild"]
    assert client.put(ROOT, json=update).status_code == 409
    assert summary.read_text(encoding="utf-8") == "planet_id: planet_terra\n"
    existing["planets"][0].update(values)
    assert yaml.safe_load(planet_path.read_text(encoding="utf-8")) == existing
    config = TerrainPipelineConfig()
    resolve_and_apply_physical_parameters(grid_engine(LayerResolver(world), 42), config)
    assert config.rotation_period_days == 1.75
    assert not hasattr(config, "albedo")
    new_mtime = planet_path.stat().st_mtime_ns + 1_000_000
    os.utime(summary, ns=(new_mtime, new_mtime))
    assert not client.get(ROOT).json()["planet"]["needs_rebuild"]


def test_planet_settings_follow_geological_branch_and_reference_protection(workspace):
    client, world = workspace
    planet_path = world / "layers/geological/input/planets.yaml"
    original = planet_path.read_bytes()
    branches = BranchManager(world)
    branch = branches.create_branch("local-planet", Layer.GEOLOGICAL)
    inherited = branches.create_branch("climate-only", Layer.CLIMATE)
    url = f"{ROOT}?branch=local-planet"
    update = {
        "planet": {"rotation_period_days": 0.5, "albedo": 0.4},
        "revision": client.get(url).json()["planet"]["revision"],
    }
    result = client.put(url, json=update)
    assert result.status_code == 200, result.text
    assert result.json()["planet"]["source"].startswith("branches/local-planet/")
    assert (branch / "layers/geological/input/planets.yaml").exists()
    assert not (inherited / "layers/geological/input/planets.yaml").exists()
    inherited_url = f"{ROOT}?branch=climate-only"
    assert client.get(inherited_url).json()["planet"]["read_only"] == "inherited"
    assert client.put(inherited_url, json=update).status_code == 409
    config_path = world / "world.yaml"
    data = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    config_path.write_text(yaml.safe_dump({**data, "reference_anchor": True}), encoding="utf-8")
    assert client.get(ROOT).json()["planet"]["read_only"] == "reference"
    assert client.put(ROOT, json=update).status_code == 409
    assert planet_path.read_bytes() == original


STARS = "/api/worlds/grid-world/stellar-parameters"


def test_stellar_constraints_survive_save_and_build(workspace: tuple[TestClient, Path]):
    client, world = workspace
    original = world / "layers/astronomy/input/stellar.yaml"
    inputs = yaml.safe_load(original.read_text(encoding="utf-8"))
    settings = client.get(STARS).json()
    assert not settings["read_only"]
    values = {"mass": 0.8, "age_gyr": 4.6, "metallicity": 0.0}
    manual = dict(values, luminosity=0.37, temperature=5000.0)
    change = {"star_id": "star_sol", "revision": settings["revision"], "values": manual}
    saved = client.put(STARS, json=change)
    assert saved.status_code == 200, saved.text
    assert client.put(STARS, json=change).status_code == 409
    change.update(revision=saved.json()["revision"], values=values)
    forward = client.put(STARS, json=change).json()
    assert "luminosity" not in forward["stars"][0]
    assert "temperature" not in forward["stars"][0]
    predicted = preview_star(values)
    inverse = {"luminosity": predicted["luminosity"], "age_gyr": 4.6, "metallicity": 0.0}
    change.update(revision=forward["revision"], values=inverse)
    result = client.put(STARS, json=change)
    assert result.status_code == 200, result.text
    authored = original.read_text(encoding="utf-8")
    assert "# Stellar system" in authored
    assert yaml.safe_load(authored)["orbits"] == inputs["orbits"]
    assert "mass" not in yaml.safe_load(authored)["stars"][0]
    output = world / "layers/astronomy/derived"
    AstronomyEngine(
        world_dir=world,
        seed=42,
        layer_input_dirs={
            "astronomy": original.parent,
            "geological": world / "layers/geological/input",
        },
        layer_derived_dirs={},
        layer_output_dir=output,
    ).run()
    built = yaml.safe_load((output / "stellar_derived.yaml").read_text(encoding="utf-8"))["stars"][
        0
    ]
    for key in ("mass", "luminosity", "temperature", "radius"):
        assert built["computed_" + key] == predicted[key]


def test_stellar_branch_and_invalid_constraints(workspace: tuple[TestClient, Path]):
    client, world = workspace
    manager = BranchManager(world)
    manager.create_branch("stars", Layer.ASTRONOMY)
    manager.create_branch("late", Layer.GEOLOGICAL)
    revision = client.get(STARS).json()["revision"]
    values = {"age_gyr": 5, "metallicity": 0, "luminosity": 1}
    update = {"star_id": "star_sol", "revision": revision, "values": values}
    assert client.put(STARS + "?branch=late", json=update).status_code == 409
    assert client.put(STARS + "?branch=stars", json=update).status_code == 200
    assert client.get(STARS).json()["revision"] == revision
    for invalid in ({"mass": 0.02}, {"temperature": 0}, {"luminosity": 1e-12}, {"radius": 1}):
        bad = dict(update, values={**values, **invalid})
        assert client.put(STARS, json=bad).status_code == 422
    assert client.get(STARS).json()["revision"] == revision


@pytest.mark.parametrize("basis", ["axis", "period", "flux", "apsides"])
def test_orbit_constraints_survive_star_edit_and_build(
    workspace: tuple[TestClient, Path], basis: str
):
    client, world = workspace
    settings = client.get(STARS).json()
    record = settings["orbits"][0]
    values = dict(
        inclination_deg=20,
        longitude_ascending_node_deg=30,
        argument_of_periapsis_deg=40,
        mean_anomaly_epoch_deg=50,
        basis=basis,
    )
    if basis == "apsides":
        values.update(near=0.8, far=1.2)
    else:
        values.update(eccentricity=0.2)
        values[basis] = {"axis": 1, "period": 365.25, "flux": 1}[basis]
    payload = dict(body_id=record["body_id"], revision=settings["revision"], values=values)
    response = client.put(STARS, json=payload)
    assert response.status_code == 200, response.text
    old = response.json()
    assert client.put(STARS, json=payload).status_code == 409
    response = client.put(
        STARS,
        json=dict(
            star_id="star_sol",
            revision=old["revision"],
            values=dict(mass=0.8, luminosity=0.25, age_gyr=4.6, metallicity=0),
        ),
    )
    assert response.status_code == 200, response.text
    saved = client.get(STARS).json()["orbits"][0]
    assert saved.get("orbit_constraint", {"basis": "axis"})["basis"] == basis
    assert saved["eccentricity"] == pytest.approx(0.2)
    assert saved["epoch_year"] == record["epoch_year"]
    assert saved["mean_anomaly_epoch_deg"] == 50
    output = world / "layers/astronomy/derived"
    AstronomyEngine(
        world_dir=world,
        seed=42,
        layer_input_dirs={
            "astronomy": world / "layers/astronomy/input",
            "geological": world / "layers/geological/input",
        },
        layer_derived_dirs={},
        layer_output_dir=output,
    ).run()
    built = yaml.safe_load((output / "system_catalog.yaml").read_text(encoding="utf-8"))
    assert built["orbits"][0] == saved
    if basis == "period":
        assert built["bodies"][0]["orbit"]["period_days"] == pytest.approx(365.25)
        assert saved["semi_major_axis_au"] < old["orbits"][0]["semi_major_axis_au"]
    else:
        assert saved["semi_major_axis_au"] == pytest.approx(0.5 if basis == "flux" else 1.0)


def test_orbit_rejects_bad_geometry_and_stale_mass(workspace: tuple[TestClient, Path]):
    client, world = workspace
    before = client.get(STARS).json()
    request = {"body_id": "planet_terra", "revision": before["revision"]}
    base = dict(
        inclination_deg=0,
        longitude_ascending_node_deg=0,
        argument_of_periapsis_deg=0,
        mean_anomaly_epoch_deg=0,
    )
    for invalid in [
        dict(basis="axis", axis=0.001, eccentricity=0),
        dict(basis="apsides", near=2, far=1),
        dict(basis="period", period=-12, eccentricity=0),
        dict(basis="axis", axis=1, eccentricity=1),
    ]:
        assert client.put(STARS, json={**request, "values": {**base, **invalid}}).status_code == 422
    assert client.get(STARS).json() == before
    planets = world / "layers/geological/input/planets.yaml"
    data = yaml.safe_load(planets.read_text(encoding="utf-8"))
    data["planets"][0]["mass"] = 2.0
    planets.write_text(yaml.safe_dump(data), encoding="utf-8")
    stale = client.put(
        STARS,
        json={**request, "values": dict(base, basis="period", period=100, eccentricity=0)},
    )
    assert stale.status_code == 409 and "changed since" in stale.json()["detail"]
    assert client.get(STARS).json()["revision"] != before["revision"]


def test_physical_preview_tracks_only_direct_satellites():
    system = dict(
        stars=[dict(id="sun", mass=1)],
        bodies=[
            dict(id=key, mass_earth=1, radius_km=6371) for key in ("host", "peer", "moon", "inner")
        ],
        orbits=[
            dict(body_id="host", parent_id="sun", semi_major_axis_au=1),
            dict(body_id="peer", parent_id="sun", semi_major_axis_au=2),
            dict(body_id="moon", parent_id="host", semi_major_axis_au=0.004),
            dict(
                body_id="inner",
                parent_id="host",
                semi_major_axis_au=0.002,
                orbit_constraint=dict(basis="period", period=5),
            ),
        ],
    )
    one, two = [preview_body(system, "host", dict(mass=m, radius=1)) for m in (1, 2)]
    assert one["gravity"] == pytest.approx(9.81)
    assert one["density"] == pytest.approx(5.51, abs=0.01)
    assert one["escape"] == pytest.approx(11.19, abs=0.01)
    assert [o["id"] for o in two["orbits"]] == ["host", "moon", "inner"]
    assert two["orbits"][1]["period"] < one["orbits"][1]["period"]
    assert two["orbits"][2]["period"] == pytest.approx(5)
    assert two["orbits"][2]["axis"] > one["orbits"][2]["axis"]
    assert system["bodies"][0]["mass_earth"] == 1
    assert system["orbits"][3]["semi_major_axis_au"] == 0.002


def test_body_save_preserves_period_and_rolls_back_failure(
    workspace: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
):
    from dreamulator import stellar_parameters as module

    client, world = workspace
    stellar = world / "layers/astronomy/input/stellar.yaml"
    geo = world / "layers/geological/input/planets.yaml"
    data = yaml.safe_load(stellar.read_text(encoding="utf-8"))
    data["orbits"][0]["orbit_constraint"] = {"basis": "period", "period": 300}
    stellar.write_text(yaml.safe_dump(data), encoding="utf-8")
    settings = client.get(STARS).json()
    before = stellar.read_bytes(), geo.read_bytes()
    values = dict(mass=1.5, radius=1.1, planet_type="ocean_world")
    update = dict(physical_id="planet_terra", revision=settings["revision"], values=values)
    for wrong in [
        dict(mass=-1),
        dict(radius=0),
        dict(radius=30000),
        dict(planet_type="sun"),
        dict(parent_id="moon"),
    ]:
        bad = {**update, "values": {**values, **wrong}}
        assert client.put(STARS, json=bad).status_code == 422
    original_save = module._save_input

    def fail_second(*args):
        if args[0] == geo:
            raise ValueError("simulated failure")
        original_save(*args)

    with monkeypatch.context() as m:
        m.setattr(module, "_save_input", fail_second)
        assert client.put(STARS, json=update).status_code == 422
    assert before == (stellar.read_bytes(), geo.read_bytes())
    response = client.put(STARS, json=update)
    assert response.status_code == 200, response.text
    assert client.put(STARS, json=update).status_code == 409
    saved = response.json()
    assert saved["orbits"][0]["parent_id"] == data["orbits"][0]["parent_id"]
    assert saved["orbits"][0]["semi_major_axis_au"] < 1
    planet = yaml.safe_load(before[1])["planets"][0]
    assert yaml.safe_load(geo.read_bytes())["planets"][0] == {**planet, **values}
    output = world / "layers/astronomy/derived"
    AstronomyEngine(
        world_dir=world,
        seed=42,
        layer_input_dirs={"astronomy": stellar.parent, "geological": geo.parent},
        layer_derived_dirs={},
        layer_output_dir=output,
    ).run()
    built = yaml.safe_load((output / "system_catalog.yaml").read_bytes())["bodies"][0]
    assert built["physical"]["gravity_m_s2"] == pytest.approx(9.81 * 1.5 / 1.1**2, abs=0.001)
    assert built["orbit"]["period_days"] == pytest.approx(300)


def test_add_planet_and_satellites_protect_assets_and_primary(workspace: tuple[TestClient, Path]):
    client, world = workspace

    def update(**payload):
        return client.put(
            STARS, json=dict(revision=client.get(STARS).json()["revision"], **payload)
        )

    def add(key, parent, preset):
        return update(structure="add", values=dict(id=key, parent=parent, name=key, preset=preset))

    host = "planet_0123456789abcdef"
    moon = "satellite_0123456789abcdef"
    assert add(host, "star_sol", "gas").status_code == 200
    assert add(host, "star_sol", "rock").status_code == 422
    assert add(moon, host, "large").status_code == 200
    assert add("satellite_2222222222222222", moon, "small").status_code == 422
    output = world / "layers/astronomy/derived"
    AstronomyEngine(
        world_dir=world,
        seed=42,
        layer_input_dirs={k: world / "layers" / k / "input" for k in ["astronomy", "geological"]},
        layer_derived_dirs={},
        layer_output_dir=output,
    ).run()
    catalog = yaml.safe_load((output / "system_catalog.yaml").read_bytes())
    assert catalog["target_body_id"] == "planet_terra"
    assert next(b for b in catalog["bodies"] if b["id"] == moon)["parent_id"] == host

    def remove(key, *group):
        return update(structure="remove", target=key, confirmed=[key, *group])

    assert remove("planet_terra").status_code == 409
    assert remove(host).status_code == 409
    (world / "maps" / moon).mkdir(parents=True)
    assert remove(host, moon).status_code == 409
    assert remove(moon).status_code == 409
    assert client.get(STARS).json()["protected"][moon] == "assets"


def test_structure_delete_requires_exact_current_group(workspace: tuple[TestClient, Path]):
    client, world = workspace
    before = client.get(STARS).json()
    settings = before
    planet = "planet_1123456789abcdef"
    moon = "satellite_1123456789abcdef"
    for key, parent, preset in [(planet, "star_sol", "rock"), (moon, planet, "icy")]:
        response = client.put(
            STARS,
            json=dict(
                structure="add",
                revision=settings["revision"],
                values=dict(id=key, name=key, parent=parent, preset=preset),
            ),
        )
        assert response.status_code == 200, response.text
        settings = response.json()
    payload = dict(structure="remove", target=planet, confirmed=[planet, moon])
    assert client.put(STARS, json=dict(revision=before["revision"], **payload)).status_code == 409
    response = client.put(STARS, json=dict(revision=settings["revision"], **payload))
    assert response.status_code == 200, response.text
    assert response.json()["bodies"] == before["bodies"]
    assert response.json()["orbits"] == before["orbits"]


def test_branch_inherited_moon_prevents_deletion(workspace: tuple[TestClient, Path]):
    client, world = workspace
    moon = "satellite_abcdef1234567890"
    response = client.put(
        STARS,
        json=dict(
            structure="add",
            revision=client.get(STARS).json()["revision"],
            values=dict(id=moon, name="Moon", parent="planet_terra", preset="small"),
        ),
    )
    assert response.status_code == 200
    BranchManager(world).create_branch("later", Layer.CLIMATE)
    assert client.get(STARS).json()["protected"][moon] == "branch"
    assert (
        client.put(
            STARS,
            json=dict(
                structure="remove",
                target=moon,
                confirmed=[moon],
                revision=response.json()["revision"],
            ),
        ).status_code
        == 409
    )


def test_nested_geography_upload_only_writes_to_target(workspace: tuple[TestClient, Path]) -> None:
    from io import BytesIO

    from PIL import Image

    client, world = workspace
    manager = BranchManager(world)
    parent = manager.create_branch("land", Layer.GEOLOGICAL)
    child = manager.create_branch("shore", Layer.GEOLOGICAL, parent="land")
    manager.create_branch("air", Layer.CLIMATE, parent="shore")
    source = parent / "layers/geological/input/geography_raster.png"
    source.write_bytes(b"original")
    data = BytesIO()
    Image.new("L", (64, 32), color=128).save(data, format="PNG")
    files = {"file": ("raster.png", data.getvalue(), "image/png")}
    url = "/api/worlds/grid-world/geography-raster"
    response = client.post(url, params={"branch": "shore"}, files=files)
    assert response.status_code == 200, response.text
    target = child / "layers/geological/input/geography_raster.png"
    assert target.is_file()
    assert source.read_bytes() == b"original"
    assert client.post(url, params={"branch": "air"}, files=files).status_code == 422
