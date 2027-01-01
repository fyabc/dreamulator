"""Apply the browser's creation examples to the Python service, API and CLI."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient
from typer.testing import CliRunner

from dreamulator.api_routes import worlds
from dreamulator.cli import app
from dreamulator.world_creation import DEFAULT_TEMPLATE, STARTER_TAG, WorldCreateRequest
from dreamulator.world_manager import WorldManager

ROOT = Path(__file__).resolve().parents[1]
CASES = json.loads(
    (ROOT / "frontend/src/projects/worldCreation.cases.json").read_text(encoding="utf-8")
)


@pytest.fixture
def creation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, Path]:
    monkeypatch.setattr(worlds, "_manager", WorldManager(tmp_path / "api"))
    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(tmp_path / "cli"))
    api = FastAPI()
    api.include_router(worlds.router)
    return TestClient(api), tmp_path


def test_naming_option(creation: tuple[TestClient, Path]) -> None:
    client, root = creation
    assert client.post("/api/worlds", json={"name": "a", "naming": "bad"}).status_code == 422
    created = client.post("/api/worlds", json={"name": "named", "naming": "syllabic"})
    assert created.is_success, created.text
    result = CliRunner().invoke(app, ["init", "named", "--naming", "syllabic"])
    assert result.exit_code == 0, result.stdout
    for source in ("cli", "api"):
        path = root / source / "named/layers/civilization/input/settlement_config.yaml"
        assert yaml.safe_load(path.read_text(encoding="utf-8"))["naming"] == "syllabic"


@pytest.mark.parametrize("case", CASES)
def test_creation_contract(case: dict[str, Any], creation: tuple[TestClient, Path]) -> None:
    client, root = creation
    settings = dict(case["input"])
    name = settings.pop("id")
    response = client.post("/api/worlds", json={"name": name, **settings})
    # JSON strings and numbers are distinct. CLI options always arrive as text.
    if isinstance(settings.get("seed"), str):
        assert response.status_code == 422
        return
    args = ["init"]
    for key, value in settings.items():
        args.extend([f"--{key}", str(value)])
    result = CliRunner().invoke(app, [*args, "--", name])
    if not case["ok"]:
        assert response.status_code == 422, response.text
        assert result.exit_code != 0
        assert not any((root / "api").iterdir())
        assert not list((root / "cli").glob("*/world.yaml"))
        return
    assert result.exit_code == 0, result.output
    assert response.status_code == 201, response.text
    template = ROOT / "data/templates" / settings.get("template", "earthlike")
    for origin in ("api", "cli"):
        world = root / origin / name
        config = yaml.safe_load((world / "world.yaml").read_text(encoding="utf-8"))
        assert config["metadata"]["description"] == case.get("title", name)
        assert config["metadata"]["tags"].count(STARTER_TAG) == 1
        seed = config["seed"]["seed"]
        assert 0 <= seed <= 2147483647 and seed == settings.get("seed", seed)
        for path in template.glob("layers/*/input/*.yaml"):
            assert path.read_bytes() == (world / path.relative_to(template)).read_bytes()


def test_default_template_uses_material_and_offers_fast_plates() -> None:
    by_id = {item.id: item for item in WorldManager.list_templates(starters_only=True)}
    assert by_id[DEFAULT_TEMPLATE].plate_algorithm == "material"
    assert by_id[DEFAULT_TEMPLATE].num_nodes == 153_600
    assert by_id[DEFAULT_TEMPLATE].material_section is not None
    assert by_id["minimal"].material_section is None


@pytest.mark.parametrize("algorithm", [None, "material", "cortial2019"])
def test_creation_plates(creation: tuple[TestClient, Path], algorithm: str | None) -> None:
    client, root = creation
    options = {"plate_algorithm": algorithm} if algorithm else {}
    response = client.post("/api/worlds", json={"name": "coast", "seed": 42, **options})
    assert response.status_code == 201, response.text
    args = ["init", "coast", "--seed", "42"]
    if algorithm:
        args.extend(["--plate-algorithm", algorithm])
    result = CliRunner().invoke(app, args)
    assert result.exit_code == 0, result.output
    for folder in [root / "cli/coast", root / "api/coast"]:
        terrain = folder / "layers/geological/input/terrain_config.yaml"
        assert "plate_algorithm: " + (algorithm or "material") in terrain.read_text(
            encoding="utf-8"
        )
    invalid = {"name": "unsupported", "template": "minimal", "plate_algorithm": "material"}
    assert client.post("/api/worlds", json=invalid).status_code == 422


def test_title_length_in_unicode_code_points() -> None:
    title = "🌏" * 120
    assert WorldCreateRequest(name="test", title=f" {title} ").title == title
    with pytest.raises(ValueError):
        WorldCreateRequest(name="test", title=title + "a")


@pytest.mark.parametrize(
    ("opts", "cells"),
    [
        ({}, 153600),
        ({"quality": "draft"}, 55296),
        ({"quality": "standard"}, 153600),
        ({"quality": "fine"}, 221184),
        ({"num_cells": 221184}, 221184),
        ({"plate_algorithm": "cortial2019", "num_cells": 100}, 216),
        ({"plate_algorithm": "cortial2019", "num_cells": 12345}, 12696),
        ({"plate_algorithm": "cortial2019"}, 153600),
        ({"plate_algorithm": "cortial2019", "quality": "fine"}, 221184),
        ({"template": "minimal"}, 101400),
        ({"template": "minimal", "quality": "draft"}, 55296),
        ({"template": "minimal", "quality": "draft", "truth_face_pixels": 320}, 55296),
        ({"plate_algorithm": "material", "truth_face_pixels": 640}, 153600),
    ],
)
def test_grid_selection(
    creation: tuple[TestClient, Path], opts: dict[str, Any], cells: int
) -> None:
    from dreamulator.resolver import LayerResolver
    from dreamulator.world_parameters import grid_engine

    client, root = creation
    response = client.post("/api/worlds", json={"name": "grid", "seed": 0, **opts})
    assert response.status_code == 201, response.text
    args = ["init", "grid", "--seed", "0"]
    for key, value in opts.items():
        args.extend(["--cells" if key == "num_cells" else "--" + key.replace("_", "-"), str(value)])
    cli = CliRunner().invoke(app, args)
    assert cli.exit_code == 0, cli.output
    face = opts.get("truth_face_pixels", 2560)
    assert f"{face} px per terrain face" in cli.output
    if "plate_algorithm" not in opts and "template" not in opts:
        terrain = root / "api/grid/layers/geological/input/terrain_config.yaml"
        assert yaml.safe_load(terrain.read_text(encoding="utf-8"))["terrain"]["num_nodes"] == cells
    assert grid_engine(LayerResolver(root / "cli/grid"), 0).preview_mesh_cells() == (cells, False)
    status = client.get("/api/worlds/grid/world-parameters").json()
    assert status["num_cells"] == cells
    profile = status["precision"]
    assert profile["terrain_face_pixels"] == face
    if not profile["material_face_pixels"] or "truth_face_pixels" in opts:
        assert profile["truth_min_cells"] <= cells
    if "truth_face_pixels" in opts:
        assert profile["truth_min_cells"] == 0
    assert profile["truth_width"] == {320: 1024, 640: 2048, 2560: 8192}[face]


@pytest.mark.parametrize(
    "opts",
    [
        {"num_cells": 99},
        {"num_cells": 200001},
        {"num_cells": 200000},
        {"plate_algorithm": "cortial2019", "num_cells": 221185},
        {"num_cells": True},
        {"num_cells": 123.5},
        {"quality": "high"},
        {"num_cells": 100, "quality": "standard"},
    ],
)
def test_bad_grid_does_not_publish(creation: tuple[TestClient, Path], opts: dict[str, Any]) -> None:
    client, root = creation
    assert client.post("/api/worlds", json={"name": "grid", **opts}).status_code == 422
    assert not any((root / "api").iterdir())
    result = CliRunner().invoke(app, ["init", "grid", "--quality", "draft", "--cells", "100"])
    assert result.exit_code != 0
    assert not (root / "cli/grid").exists()


def test_build_rasters_checked_before_scheduling(creation: tuple[TestClient, Path]) -> None:
    from dreamulator.build_precision import terrain_precision
    from dreamulator.map.pipeline_types import TerrainPipelineConfig

    client, root = creation
    assert client.post("/api/worlds", json={"name": "grid"}).status_code == 201
    plan = "/api/worlds/grid/build-plan"
    assert client.get(plan).json()["terrain_error"] is None
    terrain = root / "api/grid/layers/geological/input/terrain_config.yaml"
    # The 8192:1536 ratio is valid. An exchange raster with the wrong aspect is not.
    terrain.write_text(
        terrain.read_text(encoding="utf-8").replace("export_width: 1536", "export_width: 1535"),
        encoding="utf-8",
    )
    assert "2:1" in client.get(plan).json()["terrain_error"]
    response = client.post("/api/worlds/grid/build-jobs", json={})
    assert response.status_code == 422 and "2:1" in response.text
    cfg = TerrainPipelineConfig(truth_width=8191)
    precision = terrain_precision(cfg)
    precision.validate_grid(50000)
    with pytest.raises(ValueError, match="truth"):
        precision.validate_grid(200000)
    precision.validate_grid(200000, allow_truth=False)
    with pytest.raises(ValueError, match="truth"):
        terrain_precision(cfg, browser=True).validate_grid(200000)
    terrain_precision(cfg, imported=True).validate_grid(200000)


def test_heightmap_creation_is_atomic(creation: tuple[TestClient, Path]) -> None:
    import hashlib

    from PIL import Image

    from dreamulator.map.elevation_input import SOURCE_MANIFEST, load_elevation_sources

    client, root = creation
    path = root / "source.png"
    image = Image.new("L", (64, 32))
    image.putdata(list(range(256)) * 8)
    image.save(path)
    image_bytes = path.read_bytes()

    def create(data: bytes, **kwargs: Any) -> Any:
        return client.post(
            "/api/worlds/from-heightmap",
            files={"file": (path.name, data, "image/png")},
            data={"settings": json.dumps({"name": "coast", "seed": 0, **kwargs})},
        )

    assert create(b"broken").status_code == 422
    assert create(image_bytes, num_cells=99).status_code == 422
    assert not any((root / "api").iterdir())
    response = create(image_bytes, quality="draft")
    assert response.status_code == 201, response.text
    assert response.json()["output_resolution"] == [64, 32]
    assert create(image_bytes).status_code == 409
    settings = client.get("/api/worlds/coast/world-parameters").json()
    assert settings["num_cells"] == 55296 and settings["precision"]["mode"] == "imported"
    cli = CliRunner().invoke(
        app, ["init", "coast", "--seed", "0", "--heightmap", str(path), "--quality", "draft"]
    )
    assert cli.exit_code == 0, cli.output
    for side in ("api", "cli"):
        folder = root / side / "coast/layers/geological/input"
        source = load_elevation_sources(folder / SOURCE_MANIFEST)[response.json()["planet_id"]]
        assert source.sha256 == hashlib.sha256(image_bytes).hexdigest()
        assert "num_nodes: 55296" in (folder / "terrain_config.yaml").read_text(encoding="utf-8")


def test_starter_overrides_survive_grid_write_and_preserve_unexposed_inputs(
    creation: tuple[TestClient, Path],
) -> None:
    from copy import deepcopy

    client, root = creation
    opts = {
        "planet.rotation_period_days": 1.25,
        "planet.axial_tilt_deg": 35,
        "planet.surface_pressure_atm": 1.1,
        "planet.co2_mole_fraction": 0.0008,
        "planet.substellar_longitude_at_epoch_deg": -85,
    }
    response = client.post(
        "/api/worlds",
        json={
            "name": "custom",
            "seed": 0,
            "preset": "ocean",
            "num_cells": 55296,
            "parameters": opts,
        },
    )
    assert response.status_code == 201, response.text
    cli = CliRunner().invoke(
        app,
        [
            "init",
            "custom",
            "--seed",
            "0",
            "--preset",
            "ocean",
            "--parameters",
            json.dumps(opts),
            "--cells",
            "55296",
        ],
    )
    assert cli.exit_code == 0, cli.output
    path = Path("layers/geological/input/planets.yaml")
    template = ROOT / "data/templates/earthlike" / path
    original = template.read_text(encoding="utf-8")
    expected = deepcopy(yaml.safe_load(original))
    planet = expected["planets"][0]
    planet.update(
        rotation_period_days=1.25, axial_tilt_deg=35, substellar_longitude_at_epoch_deg=-85
    )
    planet["atmosphere"]["surface_pressure_atm"] = 1.1
    planet["atmosphere"]["composition"].update(CO2=0.0008, N2=0.7804)
    planet["hydrosphere"]["water_coverage"] = 0.85
    for origin in ("api", "cli"):
        result = (root / origin / "custom" / path).read_text(encoding="utf-8")
        assert yaml.safe_load(result) == expected
        assert original.splitlines()[0] in result
    assert template.read_text(encoding="utf-8") == original


@pytest.mark.parametrize(
    "opts",
    [
        {"preset": "ocean", "template": "minimal"},
        {"preset": "unknown"},
        {"parameters": {"planet.mass": 2}},
        {"parameters": {"planet.rotation_period_days": 0}},
        {"parameters": {"planet.water_coverage": 1.2}},
        {"parameters": {"planet.albedo": True}},
        {"parameters": {"planet.axial_tilt_deg": "5"}},
        {"parameters": {"planet.greenhouse_warming_k": -1}},
        {"parameters": {"planet.surface_pressure_atm": 0}},
    ],
)
def test_invalid_starter_parameters_leave_no_world(
    creation: tuple[TestClient, Path], opts: dict[str, Any]
) -> None:
    client, root = creation
    result = client.post("/api/worlds", json={"name": "invalid", **opts})
    assert result.status_code == 422, result.text
    assert not list((root / "api").iterdir())


def test_starter_land_override_disables_water_control(
    creation: tuple[TestClient, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    import shutil

    from dreamulator import world_manager

    client, root = creation
    template = root / "templates/locked"
    shutil.copytree(ROOT / "data/templates/minimal", template)
    with (template / "layers/geological/input/terrain_config.yaml").open(
        "a", encoding="utf-8"
    ) as out:
        out.write("\ntarget_land_fraction: 0.4\n")
    monkeypatch.setattr(world_manager, "_templates_dir", lambda: root / "templates")
    assert "planet.water_coverage" not in WorldManager.get_template("locked").parameter_defaults
    response = client.post(
        "/api/worlds",
        json={"name": "locked", "template": "locked", "parameters": {"planet.water_coverage": 0.2}},
    )
    assert response.status_code == 422


def test_explicit_value_wins_over_preset(creation: tuple[TestClient, Path]) -> None:
    client, root = creation
    response = client.post(
        "/api/worlds",
        json={"name": "dry", "preset": "land", "parameters": {"planet.water_coverage": 0.45}},
    )
    assert response.status_code == 201
    doc = yaml.safe_load(
        (root / "api/dry/layers/geological/input/planets.yaml").read_text(encoding="utf-8")
    )
    assert doc["planets"][0]["hydrosphere"]["water_coverage"] == 0.45


def test_minimal_gases_are_optional_and_written_together(creation: tuple[TestClient, Path]) -> None:
    client, root = creation
    response = client.post(
        "/api/worlds",
        json={
            "name": "mixture",
            "template": "minimal",
            "parameters": {"planet.co2_mole_fraction": 0.0004, "planet.he_mole_fraction": 0.02},
        },
    )
    assert response.status_code == 201, response.text
    path = root / "api/mixture/layers/geological/input/planets.yaml"
    doc = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert doc["planets"][0]["atmosphere"]["composition"] == pytest.approx(
        {"CO2": 0.0004, "N2": 0.7596, "O2": 0.21, "He": 0.02, "Ar": 0.01}
    )


def test_cube_presets_and_official_inputs() -> None:
    from dreamulator.build_precision import material_face_size, simulation_face_size
    from dreamulator.map.pipeline_types import TerrainImportRecipe
    from dreamulator.world_creation import GRID_PRESETS

    for name, face in (("draft", 96), ("standard", 160), ("fine", 192)):
        assert (
            material_face_size(GRID_PRESETS[name])
            == simulation_face_size(GRID_PRESETS[name])
            == face
        )
    for budget, face in ((50_000, 92), (200_000, 182)):
        assert simulation_face_size(budget) == face
        with pytest.raises(ValueError, match="preset"):
            material_face_size(budget)

    def config(world: str) -> dict[str, Any]:
        path = ROOT / "data/worlds" / world / "layers/geological/input/terrain_config.yaml"
        return yaml.safe_load(path.read_text(encoding="utf-8"))

    demo = config("demo")["terrain"]
    assert demo["num_nodes"] == GRID_PRESETS["standard"]
    assert not {"jitter_sigma", "lloyd_iterations"} & demo.keys()
    earth = config("earth")["terrain_import"]
    assert earth["mesh_nodes"] == TerrainImportRecipe().mesh_nodes == GRID_PRESETS["standard"]
    index = json.loads((ROOT / "data/dev-data/index.json").read_text(encoding="utf-8"))
    for entry in index["entries"]:
        if entry["planet_id"] == "planet_earth":
            assert entry["recipe"]["mesh_nodes"] == earth["mesh_nodes"]
