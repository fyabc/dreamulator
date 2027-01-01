"""Tests for scripts/release/export_static.py markdown document rendering.

The script is not a package, so it is loaded via ``importlib``. Verifies that
``_export_dir_documents`` and ``_export_layer_data`` render template bodies
against the entity-addressed fact context (``system_catalog.yaml`` + summaries)
and emit the ``rendered`` flag, and degrade to the raw template when the
context is unavailable.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import shutil
import subprocess
import sys
from typing import TYPE_CHECKING, Any
from zipfile import ZipFile

import msgpack
import numpy as np
import pydantic
import pytest
import yaml

from dreamulator.civmap.manager import CivMapManager
from dreamulator.climate_trial import BROWSER_TRIAL_MAX_CELLS, TrialSource
from dreamulator.map.export import MESH_FILENAME, save_cvt_mesh
from dreamulator.map.koppen_product import OBSERVED_KOPPEN_FILE
from dreamulator.map.pipeline_types import TerrainPipelineConfig

if TYPE_CHECKING:
    from pathlib import Path

_ROOT = __import__("pathlib").Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module")
def export_static() -> Any:
    spec = importlib.util.spec_from_file_location(
        "export_static_under_test", _ROOT / "scripts" / "release" / "export_static.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_elevation_preview_inherits_only_identical_images(
    export_static: Any, tmp_path: Path
) -> None:
    from dreamulator.map.elevation_codec import encode_elevation

    source = tmp_path / "exchange.png"
    root, branch = tmp_path / "root", tmp_path / "branch"
    name = "elevation-preview.png"
    publish = export_static._export_elevation_preview
    source.write_bytes(encode_elevation(np.zeros((8, 16))))
    assert publish(source, root, None)
    assert (root / name).is_file()
    assert publish(source, branch, root)
    assert not (branch / name).exists()
    source.write_bytes(encode_elevation(np.ones((8, 16))))
    assert publish(source, branch, root)
    assert (branch / name).read_bytes() != (root / name).read_bytes()
    assert not publish(None, branch, root)
    assert not (branch / name).exists()


def test_private_notes_are_never_rendered(export_static: Any, tmp_path: Path) -> None:
    note = tmp_path / "note-00000000-0000-0000-0000-000000000001.md"
    note.write_text("Private {{ 42 }}", encoding="utf-8")
    private = tmp_path / "港口.md"
    private.write_text("---\nvisibility: private\n---\nprivate", encoding="utf-8")
    assert export_static._export_dir_documents(tmp_path, {}) is None
    public = tmp_path / "article.md"
    public.write_text("---\ntemplate: false\n---\n{{ x }}", encoding="utf-8")
    result = export_static._export_dir_documents(tmp_path, {"x": "secret"})
    assert len(result) == 1 and result[0]["content"] == "{{ x }}"


def test_sky_solver_is_standalone(export_static: Any, tmp_path: Path) -> None:
    """The browser runs original query sources with Pydantic but no pipeline dependencies."""
    from pathlib import Path

    from dreamulator.engine.ephemeris import sky_ephemeris
    from dreamulator.models.catalog import load_entities

    export_static._export_sky_solver(_ROOT, tmp_path)
    with ZipFile(tmp_path / "sky_solver.zip") as archive:
        assert archive.read("LICENSE") == (_ROOT / "LICENSE").read_bytes()
        assert b"GPL-3.0-only" in archive.read("notices/Project.txt")
        for name in set(archive.namelist()) - {"LICENSE", "notices/Project.txt"}:
            assert archive.read(name) == (_ROOT / "src" / name).read_bytes()
        archive.extractall(tmp_path)

    catalog = {
        "stars": [
            {
                "id": "sun",
                "luminosity_sol": 1,
                "radius_sol": 1,
                "position": {"x": 0, "y": 0, "z": 0},
            }
        ],
        "bodies": [
            {
                "id": "planet",
                "body_type": "planet",
                "parent_id": "sun",
                "physical": {"radius_km": 6400, "rotation_period_days": 1},
                "derived": {"spin_axis_ecliptic_longitude_deg": 0},
                "orbit": {
                    "semi_major_axis_au": 1,
                    "eccentricity": 0,
                    "inclination_deg": 0,
                    "mean_anomaly_epoch_deg": 0,
                    "argument_of_periapsis_deg": 0,
                    "longitude_ascending_node_deg": 0,
                    "period_days": 365,
                },
            }
        ],
    }
    # Ignore site initialization and the editable checkout so missing files cannot
    # silently resolve against the development environment.
    script = """
import json, sys
sys.path.extend(sys.argv[1:])
sys.modules.update(numpy=None, astropy=None)
from dreamulator.engine.ephemeris import sky_ephemeris
from dreamulator.models.catalog import load_entities
print(sky_ephemeris(load_entities(json.load(sys.stdin)), "planet", 36, 15, 0).model_dump_json())
"""
    packages = Path(pydantic.__file__).resolve().parents[1]
    result = subprocess.run(
        [sys.executable, "-I", "-S", "-c", script, str(tmp_path), str(packages)],
        input=json.dumps(catalog),
        stdout=subprocess.PIPE,
        encoding="utf-8",
        check=True,
    )
    expected = sky_ephemeris(load_entities(catalog), "planet", 36, 15, 0)
    assert json.loads(result.stdout) == expected.model_dump(mode="json")


def test_template_discovery_across_cli_api_and_static(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi.testclient import TestClient
    from typer.testing import CliRunner

    from dreamulator import world_manager
    from dreamulator.api import app as api
    from dreamulator.api_routes import worlds
    from dreamulator.cli import app

    source = world_manager._templates_dir()
    templates = tmp_path / "templates"
    for name in ("earthlike", "minimal"):
        shutil.copytree(source / name, templates / name)
    third = templates / "island"
    shutil.copytree(source / "minimal", third)
    terrain = "layers/geological/input/terrain_config.yaml"
    (third / terrain).write_text("terrain:\n  num_nodes: 45678\n", encoding="utf-8")
    local = templates / "local"
    shutil.copytree(source / "minimal", local)
    with (local / "template.yaml").open("a", encoding="utf-8") as file:
        file.write("\nstarter: false\n")
    monkeypatch.setattr(world_manager, "_templates_dir", lambda: templates)
    monkeypatch.setattr(export_static, "_templates_dir", lambda: templates)
    manager = world_manager.WorldManager(tmp_path / "worlds")
    monkeypatch.setattr(worlds, "_manager", manager)
    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(manager.worlds_dir))
    runner = CliRunner()
    listing = runner.invoke(app, ["templates"])
    assert listing.exit_code == 0
    assert "island" in listing.output and "local" in listing.output
    result = runner.invoke(app, ["init", "cli-test", "--template", "island", "--seed", "42"])
    assert result.exit_code == 0, result.output

    client = TestClient(api)
    registry = client.get("/api/templates").json()
    assert [item["id"] for item in registry] == ["earthlike", "island", "minimal"]
    assert registry[1]["num_nodes"] == 6 * 88**2
    settings = {"name": "api-test", "title": "Island", "template": "island", "seed": 42}
    for invalid in ("../minimal", "local", "unknown"):
        response = client.post("/api/worlds", json={**settings, "template": invalid})
        assert response.status_code in (404, 422)
        assert not (manager.worlds_dir / "api-test").exists()
    assert client.post("/api/worlds", json=settings).status_code == 201
    export_static._export_starter_templates(tmp_path)
    data = json.loads((tmp_path / "starter-templates.json").read_text(encoding="utf-8"))
    assert [v["info"] for v in data.values()] == registry
    assert "local" not in data
    assert data["earthlike"]["info"]["plate_algorithm"] == "material"
    assert data["earthlike"]["info"]["material_section"] is not None
    assert data["earthlike"]["info"]["parameter_defaults"]["planet.water_coverage"] == 0.708
    assert data["earthlike"]["info"]["presets"]["land"]["values"]["planet.water_coverage"] == 0.5
    assert "plate_algorithm: material" in data["earthlike"]["inputs"][terrain]
    for name in ("api-test", "cli-test"):
        world = manager.world_dir(name)
        assert not (world / "template.yaml").exists()
        for path, contents in data["island"]["inputs"].items():
            assert (world / path).read_text(encoding="utf-8") == contents

    (third / "template.yaml").write_text("order: invalid\n", encoding="utf-8")
    with pytest.raises(ValueError, match="order"):
        manager.list_templates()


def test_interrupted_water_export_preserves_previous_pair(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    directory = tmp_path / "windows"
    before = {"windows/index.json": b'{"windows":{"old":{}}}', "windows/old.json": b"first pair"}
    after = {"windows/index.json": b'{"windows":{"new":{}}}', "windows/new.json": b"second pair"}
    export_static._export_water_windows(directory, before)

    def fail(*args: object) -> None:
        raise OSError("interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(export_static, "_write_map_bytes", fail)
        with pytest.raises(OSError, match="interrupted"):
            export_static._export_water_windows(directory, after)
    assert (directory / "index.json").read_bytes() == before["windows/index.json"]
    assert (directory / "old.json").read_bytes() == b"first pair"
    export_static._export_water_windows(directory, after)
    assert (directory / "index.json").read_bytes() == after["windows/index.json"]
    assert not (directory / "old.json").exists()
    export_static._export_water_windows(directory, {})
    assert not list(directory.iterdir())


def test_static_water_export_rejects_mixed_review_versions(
    export_static: Any, tmp_path: Path
) -> None:
    index = {"windows": {"cut": {"rejection": {"revision": "a"}}}}
    payload = {"fallback": "joint_water_rejected", "rejection": {"revision": "b"}}
    files = {
        "windows/index.json": json.dumps(index).encode(),
        "windows/cut.json": json.dumps(payload).encode(),
    }
    with pytest.raises(ValueError, match="Mismatched"):
        export_static._export_water_windows(tmp_path, files)
    assert not (tmp_path / "index.json").exists()


def test_static_water_export_rejects_undisclosed_fallback(
    export_static: Any, tmp_path: Path
) -> None:
    record = {"tier": "truth", "requested_tier": "30m", "fallback": None}
    files = {
        "windows/index.json": json.dumps({"windows": {"cut": record}}).encode(),
        "windows/cut.json": json.dumps({**record, "fallback": "no_joint_fine_coverage"}).encode(),
    }
    with pytest.raises(ValueError, match="Mismatched terrain and water fallback"):
        export_static._export_water_windows(tmp_path, files)
    assert not (tmp_path / "index.json").exists()


def test_static_water_export_rejects_mixed_pair_versions(
    export_static: Any, tmp_path: Path
) -> None:
    index = {"windows": {"cut": {"tier": "90m", "pair": "a" * 64}}}
    payload = {"tier": "90m", "pair": "b" * 64}
    files = {
        "windows/index.json": json.dumps(index).encode(),
        "windows/cut.json": json.dumps(payload).encode(),
    }
    with pytest.raises(ValueError, match="Mismatched terrain and water pair"):
        export_static._export_water_windows(tmp_path, files)
    assert not (tmp_path / "index.json").exists()


def _write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        f.write(text)


def _write_yaml(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        yaml.safe_dump(data, f, allow_unicode=True)


def test_browser_trial_exports_resolved_grid_and_respects_budget(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mesh = tmp_path / "cvt_mesh.msgpack.gz"
    config = TerrainPipelineConfig(axial_tilt_deg=63.44, surface_pressure_hpa=1200.0)

    def resolve(world: Path, planet: str, branch: str | None) -> TrialSource:
        assert (world, planet, branch) == (tmp_path, "planet_test", "model")
        return TrialSource(config, mesh)

    monkeypatch.setattr(export_static, "resolve_trial_source", resolve)
    export_static._export_browser_trial(tmp_path, "planet_test", "model", tmp_path, mesh, 18032)
    manifest = tmp_path / "climate_trial.json"
    trial = json.loads(manifest.read_text(encoding="utf-8"))
    assert trial["mesh"] == mesh.name
    assert trial["cells"] == 18032
    assert trial["forcing"]["axial_tilt_deg"] == 63.44
    assert trial["config"]["surface_pressure_hpa"] == 1200.0
    assert trial["climateInput"]["obliquityDeg"] == 63.44
    assert trial["climateInput"]["co2MoleFraction"] is None
    assert trial["worldParameters"] == {"axial_tilt_deg": 63.44, "rotation_period_days": 1.0}
    assert not (tmp_path / "climate_trial_mesh.bin").exists()

    export_static._export_browser_trial(
        tmp_path, "planet_test", "model", tmp_path, mesh, BROWSER_TRIAL_MAX_CELLS + 1
    )
    assert json.loads(manifest.read_text(encoding="utf-8")) == {
        "version": 1,
        "reason": "browser_grid_limit",
        "climateInput": trial["climateInput"],
        "worldParameters": trial["worldParameters"],
    }


def test_browser_trial_uses_distinct_source_grid_when_needed(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source_mesh = tmp_path / "parent" / "cvt_mesh.json"
    _write(source_mesh, '{"num_cells": 1200}')
    displayed_mesh = tmp_path / "branch" / "cvt_mesh.msgpack.gz"
    source = TrialSource(TerrainPipelineConfig(), source_mesh)
    monkeypatch.setattr(export_static, "resolve_trial_source", lambda *_args: source)

    export_static._export_browser_trial(
        tmp_path, "planet_test", "model", tmp_path, displayed_mesh, 600
    )
    manifest = json.loads((tmp_path / "climate_trial.json").read_text(encoding="utf-8"))
    assert manifest["cells"] == 1200
    assert manifest["mesh"] == "climate_trial_mesh.bin"
    assert (tmp_path / manifest["mesh"]).read_bytes() == source_mesh.read_bytes()


def test_browser_trial_does_not_enable_reference_anchor(export_static: Any, tmp_path: Path) -> None:
    _write_yaml(tmp_path / "world.yaml", {"reference_anchor": True})
    export_static._export_browser_trial(tmp_path, "planet_earth", None, tmp_path, None, None)
    assert json.loads((tmp_path / "climate_trial.json").read_text(encoding="utf-8")) == {
        "version": 1,
        "reason": "reference_anchor",
    }


def test_browser_build_trial_manifest_matches_static_export(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator import browser_build

    world = tmp_path / "world"
    planet = "planet_gaia"
    mesh = world / "maps" / planet / "mesh" / "cvt_mesh.msgpack.gz"
    mesh.parent.mkdir(parents=True)
    mesh.write_bytes(b"mesh")
    source = TrialSource(
        TerrainPipelineConfig(axial_tilt_deg=31.0, surface_pressure_hpa=950.0),
        mesh,
        co2_mole_fraction=0.0004,
    )
    monkeypatch.setattr(browser_build, "resolve_trial_source", lambda *_args: source)
    monkeypatch.setattr(export_static, "resolve_trial_source", lambda *_args: source)
    browser_build.write_browser_trial(world, planet, {"voronoi_num_cells": 18032})
    built = json.loads((world / "maps" / planet / "climate_trial.json").read_text(encoding="utf-8"))
    output = tmp_path / "static"
    output.mkdir()
    export_static._export_browser_trial(world, planet, None, output, mesh, 18032)
    exported = json.loads((output / "climate_trial.json").read_text(encoding="utf-8"))
    assert built["mesh"] == "mesh/cvt_mesh.msgpack.gz"
    assert exported["mesh"] == "cvt_mesh.msgpack.gz"
    assert {key: value for key, value in built.items() if key != "mesh"} == {
        key: value for key, value in exported.items() if key != "mesh"
    }


def test_browser_build_trial_manifest_reports_blockers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator import browser_build
    from dreamulator.climate_trial import TrialUnavailableError

    world = tmp_path / "world"
    planet = "planet_gaia"
    mesh = world / "maps" / planet / "mesh" / "cvt_mesh.msgpack.gz"
    manifest = world / "maps" / planet / "climate_trial.json"

    def unavailable(*_args: object) -> TrialSource:
        raise TrialUnavailableError("build_mesh")

    monkeypatch.setattr(browser_build, "resolve_trial_source", unavailable)
    browser_build.write_browser_trial(world, planet, {"voronoi_num_cells": 123})
    assert json.loads(manifest.read_text(encoding="utf-8")) == {
        "version": 1,
        "reason": "build_mesh",
    }

    source = TrialSource(TerrainPipelineConfig(), mesh)
    monkeypatch.setattr(browser_build, "resolve_trial_source", lambda *_args: source)
    browser_build.write_browser_trial(
        world, planet, {"voronoi_num_cells": BROWSER_TRIAL_MAX_CELLS + 1}
    )
    assert json.loads(manifest.read_text(encoding="utf-8")) == {
        "version": 1,
        "reason": "browser_grid_limit",
        "climateInput": source.physical_input().model_dump(by_alias=True),
        "worldParameters": source.world_parameters().model_dump(mode="json"),
    }

    def broken(*_args: object) -> TrialSource:
        raise ValueError("broken source")

    monkeypatch.setattr(browser_build, "resolve_trial_source", broken)
    browser_build.write_browser_trial(world, planet, {"voronoi_num_cells": 123})
    assert json.loads(manifest.read_text(encoding="utf-8")) == {
        "version": 1,
        "reason": "build_inputs",
    }


def test_legacy_trial_exports_projection_heights_without_replacing_displayed_mesh(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map.elevation_codec import encode_elevation
    from dreamulator.map.export import load_cvt_mesh_model
    from dreamulator.map.models import CVTMesh, VoronoiCell

    planet = tmp_path / "planet_test"
    planet.mkdir()
    source = planet / MESH_FILENAME
    save_cvt_mesh(
        source,
        CVTMesh(
            seed=1,
            num_cells=1,
            cells=[VoronoiCell(id=0, lon=0, lat=0, x=1, elevation=100, water_class="land")],
        ),
    )
    (planet / "elevation.png").write_bytes(encode_elevation(np.full((2, 4), 0.5)))
    _write_yaml(
        planet / "map.yaml",
        {
            "planet_id": planet.name,
            "width": 4,
            "height": 2,
            "pipeline_version": "etopo1-import",
            "elevation_min_m": -100,
            "elevation_max_m": 900,
        },
    )
    monkeypatch.setattr(
        export_static,
        "resolve_trial_source",
        lambda *_: TrialSource(TerrainPipelineConfig(), source),
    )
    before = source.read_bytes()
    export_static._export_browser_trial(tmp_path, planet.name, None, planet, source, 1)
    result = json.loads((planet / "climate_trial.json").read_text(encoding="utf-8"))
    assert result["mesh"] == "climate_trial_mesh.bin"
    trial = load_cvt_mesh_model(planet / result["mesh"])
    assert trial.land_mean_elevation_m == pytest.approx([400], abs=0.02)
    assert source.read_bytes() == before


def test_civmap_index_without_boundaries(export_static: Any, tmp_path: Path) -> None:
    output = tmp_path / "out"
    export_static._export_civmap_reference(tmp_path / "demo", output)
    index = output / "civmap" / "metadata.json"
    assert json.loads(index.read_text(encoding="utf-8")) == {"levels": {}}


@pytest.mark.parametrize("legacy", [False, True])
def test_export_civmap_reference_matches_api(
    export_static: Any, tmp_path: Path, legacy: bool
) -> None:
    world = tmp_path / "earth"
    root_reference = world / "maps" / "earth_reference"
    legacy_reference = world / "layers" / "geological" / "input" / "maps" / "earth_reference"
    root_reference.mkdir(parents=True)
    reference = legacy_reference if legacy else root_reference
    boundary = {
        "type": "FeatureCollection",
        "features": [{"type": "Feature", "id": "GRC-2884", "properties": {"iso_a2": "GR"}}],
    }
    _write(reference / "adm1.geojson", json.dumps(boundary))
    if not legacy:
        _write(legacy_reference / "adm0.geojson", "{}")
        _write(reference / "metadata.json", '{"levels":{"adm0":{},"adm1":{"features":1}}}')

    manager = CivMapManager(world)
    assert manager.list_available_levels() == ["adm1"]
    assert manager.get_boundary_geojson("adm1") == boundary
    output = tmp_path / "out"
    export_static._export_civmap_reference(world, output)
    civmap = output / "civmap"
    metadata = json.loads((civmap / "metadata.json").read_text(encoding="utf-8"))
    assert metadata["levels"] == {"adm1": {} if legacy else {"features": 1}}
    mapping = json.loads((civmap / "mapping.json").read_text(encoding="utf-8"))
    assert mapping == manager.get_country_province_mapping() == {"GR": ["GRC-2884"]}
    assert (civmap / "adm1.geojson").read_bytes() == (reference / "adm1.geojson").read_bytes()


TEMPLATE_DOC = (
    '---\ntitle: "Sample"\ntype: stellar\ntags: [t]\n---\n'
    "太阳日 {{ entities.planet_test.solar_day_days | round2 }} 天\n"
)
# Render context (entity-addressed) passed directly to _export_dir_documents.
CONTEXT: dict[str, object] = {"entities": {"planet_test": {"solar_day_days": 3.4157}}}
# system_catalog.yaml written by _build_world — build_fact_context flattens it
# to the same entity shape as CONTEXT.
SAMPLE_CATALOG: dict[str, object] = {
    "stars": [],
    "bodies": [
        {
            "id": "planet_test",
            "name": "Test",
            "body_type": "planet",
            "derived": {"solar_day_days": 3.4157},
        }
    ],
}


@pytest.fixture
def doc_dir(tmp_path: Path) -> Path:
    d = tmp_path / "docs"
    _write(d / "sample.md", TEMPLATE_DOC)
    return d


def test_export_dir_documents_renders(export_static: Any, doc_dir: Path) -> None:
    docs = export_static._export_dir_documents(doc_dir, CONTEXT)
    assert docs is not None
    assert len(docs) == 1
    doc = docs[0]
    assert doc["rendered"] is True
    assert doc["content"] == "太阳日 3.42 天\n"
    assert doc["title"] == "Sample"
    assert doc["frontmatter"]["type"] == "stellar"


def test_export_dir_documents_degrades_without_context(export_static: Any, doc_dir: Path) -> None:
    docs = export_static._export_dir_documents(doc_dir, None)
    assert docs is not None
    doc = docs[0]
    assert doc["rendered"] is False
    assert "{{ entities.planet_test.solar_day_days | round2 }}" in doc["content"]


def test_export_dir_documents_empty_returns_none(export_static: Any, tmp_path: Path) -> None:
    empty = tmp_path / "empty"
    empty.mkdir()
    assert export_static._export_dir_documents(empty, CONTEXT) is None
    assert export_static._export_dir_documents(tmp_path / "missing", CONTEXT) is None


def _build_world(world: Path) -> None:
    _write(world / "world.yaml", "name: test-world\n")
    _write(world / "layers" / "astronomy" / "input" / "stellar.yaml", "stars: []\n")
    _write(world / "layers" / "astronomy" / "input" / "sample.md", TEMPLATE_DOC)
    _write_yaml(world / "layers" / "astronomy" / "derived" / "system_catalog.yaml", SAMPLE_CATALOG)
    _write(world / "design-notes" / "note.md", TEMPLATE_DOC)


def test_empty_overview_tab_exports(export_static: Any, tmp_path: Path) -> None:
    world = tmp_path / "test-world"
    _write(world / "world.yaml", "name: test-world\n")
    result = export_static._export_layer_data(world)
    for layer in ("astronomy", "geological", "climate", "ecology", "civilization", "design-notes"):
        assert result[f"{layer}_documents"] == []
    assert result["climate"] is None
    assert result["climate_summary"] is None
    assert result["ecology"] is None


def test_life_overview_resolves_layers_and_ignores_mismatched_districts(
    export_static: Any, tmp_path: Path
) -> None:
    world = tmp_path / "example"
    _build_world(world)
    eco = "layers/ecology/derived/ecology_summary.yaml"
    _write_yaml(
        world / eco,
        {
            "planet": {"id": "p"},
            "n_land": 3,
            "biome_counts": {"ice": 1, "tundra": 2, "ocean": 9, "lake": 1},
            "npp_gc_m2_yr": {"land": {"area_weighted_mean": float("nan")}},
        },
    )
    civ = "layers/civilization/derived"
    sites = [{"id": str(i), "population": i, "tier": "town"} for i in range(1, 7)]
    _write(
        world / civ / "settlements.json",
        json.dumps(
            {
                "planet": {"id": "p"},
                "settlements": sites,
                "summary": {"total_supported_population": 158},
                "grid": {"network_key": "test", "capacity_persons": 192},
                "naming": {"regions": [{}, {}]},
            }
        ),
    )
    districts = world / civ / "districts.json"
    _write(districts, '{"key":"old","planet":"p","districts":[{}]}')
    branch = world / "branches" / "tree"
    _write_yaml(branch / "branch.yaml", {"name": "tree", "fork_layer": "ecology"})
    data = export_static._export_layer_data(world, "tree")["life_summary"]
    assert data["ecology"]["basis"] == "cells"
    assert data["ecology"]["biomes"] == {"ice": 1, "tundra": 2}
    assert data["ecology"]["npp"] is None
    summary = data["civilization"]
    assert summary["districts"] is None
    assert summary["population"] == 21
    assert summary["supported_population"] == 158
    assert summary["capacity"] == 192
    assert summary["tiers"] == {"town": 6}
    assert summary["regions"] == 2
    assert [site["id"] for site in summary["largest"]] == list("65432")
    _write(districts, '{"key":"test","planet":"p","districts":[{}]}')
    _write(branch / civ / "settlements.json", "{}")
    from dreamulator.life_overview import life_overview

    assert life_overview(world)["civilization"]["districts"] == 1
    assert life_overview(world, "tree")["civilization"] == {"error": True}
    assert life_overview(world, "tree")["ecology"] == data["ecology"]


def test_life_overview_weights_only_matching_biomes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator import life_overview as module

    world = tmp_path / "world"
    mesh = world / "mesh"
    _write(mesh, "fixture")
    monkeypatch.setattr(module.MapManager, "find_map_artifact", lambda *_: mesh)
    monkeypatch.setattr(
        module, "_areas", lambda *_: ({"ice": 20, "tundra": 2}, {"ice": 1, "tundra": 2})
    )
    path = world / "layers/ecology/derived/ecology_summary.yaml"
    for count in (2, 3):
        _write_yaml(
            path,
            {
                "planet": {"id": "p"},
                "n_land": count + 1,
                "biome_counts": {"ice": 1, "tundra": count},
            },
        )
        result = module.life_overview(world)
        assert result["civilization"] is None
        assert result["ecology"]["basis"] == ("area" if count == 2 else "cells")
        assert result["ecology"]["biomes"]["ice"] == (20 if count == 2 else 1)


def test_climate_overview_inherits_results_separately_from_settings(
    export_static: Any, tmp_path: Path
) -> None:
    world = tmp_path / "example"
    _build_world(world)
    _write(world / "layers/climate/input/climate.yaml", "author: test\n")
    path = "layers/climate/derived/climate_summary.yaml"
    _write(world / path, "temperature_C: {global: {mean: 0}, ocean: {mean: .nan}}\n")
    branch = world / "branches" / "warm"
    _write_yaml(branch / "branch.yaml", {"name": "warm", "fork_layer": "climate"})
    result = export_static._export_layer_data(world, "warm")
    assert result["climate"] == {"author": "test"}
    assert result["climate_summary"]["temperature_C"] == {
        "global": {"mean": 0},
        "ocean": {"mean": None},
    }
    _write(branch / path, "temperature_C: {global: {mean: 17}}\ngcm_provenance: private-path\n")
    summary = export_static._export_layer_data(world, "warm")["climate_summary"]
    assert summary == {"temperature_C": {"global": {"mean": 17}}}


def test_climate_overview_only_uses_observed_raster_ranges(tmp_path: Path) -> None:
    from dreamulator.climate_overview import climate_overview

    world = tmp_path / "example"
    _build_world(world)
    planet = world / "maps" / "rock"
    _write(planet / "map.yaml", "planet_id: rock\n")
    metadata = planet / "climate/climate_metadata.json"
    _write(metadata, '{"temperature_range_c": [-90, 70], "koppen_source": "model"}')
    assert climate_overview(world) is None
    _write(metadata, '{"temperature_range_c": [-43, 28], "koppen_source": "observed"}')
    result = climate_overview(world)
    assert result and result["planet"]["id"] == "rock"
    assert result["temperature_C"]["global"] == {"min": -43, "max": 28}


def test_export_layer_data_renders_documents(export_static: Any, tmp_path: Path) -> None:
    world = tmp_path / "test-world"
    _build_world(world)

    result = export_static._export_layer_data(world)
    assert "astronomy_documents" in result
    astro = result["astronomy_documents"]
    sample = next(d for d in astro if d["filename"] == "sample.md")
    assert sample["rendered"] is True
    assert sample["content"] == "太阳日 3.42 天\n"

    assert "design-notes_documents" in result
    note = result["design-notes_documents"][0]
    assert note["rendered"] is True
    assert note["content"] == "太阳日 3.42 天\n"


def test_export_layer_data_branch_without_derived_degrades(
    export_static: Any, tmp_path: Path
) -> None:
    world = tmp_path / "test-world"
    _build_world(world)
    branch = world / "branches" / "unbuilt"
    _write_yaml(branch / "branch.yaml", {"name": "unbuilt", "fork_layer": "astronomy"})
    _write(branch / "layers" / "astronomy" / "input" / "stellar.yaml", "stars: []\n")
    _write(branch / "layers" / "astronomy" / "input" / "sample.md", TEMPLATE_DOC)

    result = export_static._export_layer_data(world, "unbuilt")
    astro = result["astronomy_documents"]
    sample = next(d for d in astro if d["filename"] == "sample.md")
    assert sample["rendered"] is False
    assert "{{ entities.planet_test.solar_day_days | round2 }}" in sample["content"]


def test_worlds_index_lists_every_exported_world_after_a_partial_run(
    export_static: Any, tmp_path: Path
) -> None:
    """A partial ``--worlds`` export must not truncate the index: worlds
    exported by an earlier run stay reachable from worlds.json. A world
    deleted from the source drops out, and its lingering output is reported."""
    output = tmp_path / "out"
    for name in ("earth", "demo", "gone"):
        _write(output / "worlds" / name / "world.json", "{}")
    _write(output / "worlds" / "broken" / "other.json", "{}")  # no world.json
    (output / "worlds" / ".partial").mkdir(parents=True)  # hidden staging dir

    indexed, stale = export_static._write_worlds_index(output, {"earth", "demo"})
    assert indexed == ["demo", "earth"]
    assert stale == ["gone"]
    assert json.loads((output / "worlds.json").read_text(encoding="utf-8")) == ["demo", "earth"]


def test_export_layer_data_ships_a_build_plan_snapshot(export_static: Any, tmp_path: Path) -> None:
    """The static site renders the same layer strip as the local app from the
    exported plan: engine layers with freshness, and the branch fork scoping
    of the live build-plan endpoint."""
    world = tmp_path / "test-world"
    _build_world(world)
    # A plan needs a loadable world.yaml (metadata + seed); the bare fixture
    # config is treated as unparseable and exports no plan, like other data.
    _write(
        world / "world.yaml",
        "name: test-world\nmetadata:\n  name: test-world\n  created: '2026-11-28'\n"
        "  modified: '2026-11-28'\nseed:\n  seed: 42\n",
    )

    plan = export_static._export_layer_data(world)["build-plan"]
    assert plan["read_only"] is False
    names = [layer["name"] for layer in plan["layers"]]
    assert "astronomy" in names
    astronomy = next(layer for layer in plan["layers"] if layer["name"] == "astronomy")
    assert astronomy["derived_fresh"] == "unverified"
    assert astronomy["freshness_basis"] is None
    assert "astronomy" not in plan["recompute"]
    if plan["start_layer"] is not None:
        assert plan["recompute"][0] == plan["start_layer"]

    branch = world / "branches" / "climate-dev"
    _write_yaml(branch / "branch.yaml", {"name": "climate-dev", "fork_layer": "climate"})
    branched = export_static._export_layer_data(world, "climate-dev")["build-plan"]
    assert branched["fork_layer"] == "climate"
    branched_names = [layer["name"] for layer in branched["layers"]]
    assert branched_names[0] == "climate"
    assert set(branched_names) < set(names)


def test_static_world_parameters_keep_read_only_reason(export_static: Any) -> None:
    from dreamulator.world_parameters import WorldParameters, WorldPlanet

    planet = WorldPlanet(
        id="p",
        name="P",
        source="layers/geological/input/planets.yaml",
        rotation_period_days=1.0,
        albedo=0.3,
        read_only=None,
        revision="abc",
        needs_rebuild=False,
    )
    editable = WorldParameters(
        num_cells=100_000,
        reuses_mesh=False,
        source="terrain_config.yaml",
        read_only=None,
        revision="grid",
        planet=planet,
    )
    published = export_static._static_world_parameters(editable)
    assert published.read_only == "published"
    assert published.revision is None
    assert published.planet is not None
    assert published.planet.read_only == "published"
    assert published.planet.revision is None

    reference = editable.model_copy(
        update={
            "read_only": "reference",
            "revision": None,
            "planet": planet.model_copy(update={"read_only": "reference", "revision": None}),
        }
    )
    assert export_static._static_world_parameters(reference) == reference


def test_export_sky_background_enriches_and_earth_culture_falls_back(
    export_static: Any, tmp_path: Path
) -> None:
    from dreamulator.engine.galaxy_physics import load_earth_constellations

    world = tmp_path / "earth"
    _build_world(world)
    _write(
        world / "world.yaml",
        "metadata:\n  name: earth\n  created: '2026-12-21'\n  modified: '2026-12-21'\n"
        "seed:\n  seed: 42\n",
    )
    background = {"frame": "ecliptic", "stars": [], "deep_sky": []}
    _write_yaml(world / "layers" / "astronomy" / "derived" / "sky_background.yaml", background)

    result = export_static._export_layer_data(world)

    assert len(result["sky_background"]["stars"]) > 0
    assert result["sky_culture"] == load_earth_constellations()
    assert len(result["sky_culture"]["cultures"]) > 0


def test_export_layer_data_exports_shared_galaxy_neighborhood(
    export_static: Any, tmp_path: Path
) -> None:
    from dreamulator.engine.galaxy_physics import world_galaxy_neighborhood
    from dreamulator.world_manager import WorldManager

    world = WorldManager(tmp_path / "worlds").create_world(
        "galaxy-world", seed=7, template="earthlike"
    )
    result = export_static._export_layer_data(world)
    assert result["galaxy_neighborhood"] == world_galaxy_neighborhood(world).model_dump(mode="json")


def test_export_layer_data_keeps_the_resolved_catalog_epoch(
    export_static: Any, tmp_path: Path
) -> None:
    world = tmp_path / "test-world"
    _build_world(world)
    branch = world / "branches" / "new-epoch"
    _write_yaml(branch / "branch.yaml", {"name": "new-epoch", "fork_layer": "astronomy"})
    branch_epoch = {"label": "J0"}
    _write_yaml(
        branch / "layers" / "astronomy" / "input" / "stellar.yaml",
        {"stars": [], "reference_epoch": branch_epoch},
    )
    _write_yaml(
        branch / "layers" / "astronomy" / "derived" / "system_catalog.yaml",
        {**SAMPLE_CATALOG, "reference_epoch": branch_epoch},
    )
    background = {"frame": "ecliptic", "stars": []}
    _write_yaml(world / "layers" / "astronomy" / "derived" / "sky_background.yaml", background)

    base = export_static._export_layer_data(world)
    assert "reference_epoch" not in base["system_catalog"]
    assert base["sky_background"] == background
    assert base["sky_culture"] is None
    resolved = export_static._export_layer_data(world, "new-epoch")
    assert resolved["system_catalog"]["reference_epoch"] == branch_epoch
    assert resolved["sky_background"] is None


def test_monthly_field_index(export_static: Any, tmp_path: Path) -> None:
    path = tmp_path / "climate_monthly.msgpack"
    assert export_static._monthly_fields(None) == []
    path.write_bytes(b"unreadable")
    assert export_static._monthly_fields(path) is None
    path.write_bytes(
        msgpack.packb(
            {"months": 12, "t_monthly": bytes(200_000), "t_scale": 1.0, "p_monthly": b"abc"}
        )
    )
    assert export_static._monthly_fields(path) == ["p_monthly", "t_monthly"]


def test_export_map_data_branch_overlay_without_elevation(
    export_static: Any, tmp_path: Path
) -> None:
    """Branch-only planet (no root maps): a climate-fork branch maps dir
    lacking terrain products must still be exported (the static frontend
    would otherwise fall back to root climate), and must NOT get empty
    plates placeholders (those would shadow root's real files)."""
    world = tmp_path / "test-world"
    _build_world(world)
    branch_maps = world / "branches" / "gcm" / "maps" / "planet_x"
    _write_yaml(world / "branches" / "gcm" / "branch.yaml", {"name": "gcm"})
    branch_maps.mkdir(parents=True)
    (branch_maps / "climate_monthly.msgpack").write_bytes(b"gcm-monthly")

    out = tmp_path / "out" / "maps"
    planets = export_static._export_map_data(world, out, branch="gcm")

    assert planets == ["planet_x"]
    assert (out / "planet_x" / "climate_monthly.msgpack").read_bytes() == b"gcm-monthly"
    assert not (out / "planet_x" / "elevation.png").exists()
    assert not (out / "planet_x" / "plates.json").exists()
    import json as _json

    assert _json.loads((out / "maps.json").read_text(encoding="utf-8")) == ["planet_x"]


def test_export_map_data_branch_omits_files_identical_to_root(
    export_static: Any, tmp_path: Path
) -> None:
    """Branch map output keeps only files that differ from the root export.

    The static client resolves a missing branch file by fetching the root
    path, which serves the identical bytes; copying every root file into
    each branch doubled the Pages payload.  The combined mesh and the
    browser-trial manifest stay in the branch directory because the browser
    climate trial loads the mesh straight from it.
    """
    world = tmp_path / "test-world"
    _build_world(world)
    root_maps = world / "maps" / "planet_x"
    _write_yaml(root_maps / "map.yaml", {"planet_id": "planet_x"})
    (root_maps / "elevation.png").write_bytes(b"root-png")
    (root_maps / "climate_monthly.msgpack").write_bytes(b"root-monthly")
    (root_maps / "climate_yearly.msgpack").write_bytes(b"root-yearly")
    _write(root_maps / "plates.json", '{"plates": [{"id": "root-plate"}]}')
    mesh = _tiny_mesh(1)
    save_cvt_mesh(root_maps / MESH_FILENAME, mesh)
    branch_maps = world / "branches" / "gcm" / "maps" / "planet_x"
    _write_yaml(world / "branches" / "gcm" / "branch.yaml", {"name": "gcm"})
    branch_maps.mkdir(parents=True)
    (branch_maps / "climate_monthly.msgpack").write_bytes(b"gcm-monthly")
    # The build copies the inherited mesh into the branch directory, so the
    # branch's map metadata matches root and its split pair is identical.
    save_cvt_mesh(branch_maps / MESH_FILENAME, mesh)

    root_out = tmp_path / "out" / "maps"
    assert export_static._export_map_data(world, root_out, branch=None) == ["planet_x"]
    branch_out = tmp_path / "out" / "branches" / "gcm" / "maps"
    assert export_static._export_map_data(
        world, branch_out, branch="gcm", root_maps_out=root_out
    ) == ["planet_x"]

    planet_out = branch_out / "planet_x"
    # The branch's own climate wins and is written.
    assert (planet_out / "climate_monthly.msgpack").read_bytes() == b"gcm-monthly"
    catalog = root_out / "planet_x" / "plates.json"
    assert json.loads(catalog.read_text(encoding="utf-8")) == [{"id": "root-plate"}]
    # Identical-to-root files are omitted in favour of the client's fallback.
    for name in (
        "elevation.png",
        "climate_yearly.msgpack",
        "plates.json",
        "meta.json",
        "mesh_geometry.msgpack.gz",
        "mesh_fields.msgpack.gz",
    ):
        assert not (planet_out / name).exists(), name
    # The combined mesh and trial manifest stay for the browser climate trial.
    assert (planet_out / MESH_FILENAME).is_file()
    assert (planet_out / "climate_trial.json").is_file()
    import json as _json

    assert _json.loads((branch_out / "maps.json").read_text(encoding="utf-8")) == ["planet_x"]
    # The omitted paths are declared so the client reads root without a 404.
    shared = _json.loads((branch_out / "shared.json").read_text(encoding="utf-8"))
    assert "planet_x/elevation.png" in shared
    assert "planet_x/climate_yearly.msgpack" in shared
    assert all("mesh_geometry" not in name and "mesh_fields" not in name for name in shared)
    assert "planet_x/climate_monthly.msgpack" not in shared
    assert "planet_x/cvt_mesh.msgpack.gz" not in shared
    assert "planet_x/climate_trial.json" not in shared
    assert "planet_x/plates.json" in shared

    # An explicit empty branch catalog must override the inherited plates.
    _write(branch_maps / "geology/plates.json", '{"plates":[]}')
    export_static._export_map_data(world, branch_out, branch="gcm", root_maps_out=root_out)
    assert json.loads((planet_out / "plates.json").read_text(encoding="utf-8")) == []
    assert "planet_x/plates.json" not in json.loads(
        (branch_out / "shared.json").read_text(encoding="utf-8")
    )


def _tiny_mesh(cells: int) -> dict:
    return {
        "num_cells": cells,
        "cells": [
            {"id": i, "lon": 0.0, "lat": 0.0, "temperature_C": float(cells), "neighbors": []}
            for i in range(cells)
        ],
        "vertices": [],
        "regions": [],
        "seed": cells,
    }


def test_explorer_projection_keeps_source_columns_and_deduplicates(
    export_static: Any, tmp_path: Path
) -> None:
    from dreamulator.map.export import decode_mesh_payload

    root = tmp_path / "root"
    branch = tmp_path / "branch"
    elevation = tmp_path / "elevation.png"
    elevation.write_bytes(b"height")
    for directory in (root, branch):
        directory.mkdir()
        save_cvt_mesh(directory / MESH_FILENAME, _tiny_mesh(7))
    project = export_static._export_explore_surface
    info = project(root, None, 7, elevation)
    name = export_static.SURFACE_FILENAME
    data = (root / name).read_bytes()
    assert info == {
        "sha256": hashlib.sha256(data).hexdigest(),
        "bytes": len(data),
        "elevation_bytes": elevation.stat().st_size,
    }
    full = decode_mesh_payload((root / MESH_FILENAME).read_bytes())
    reduced = decode_mesh_payload(data)
    assert set(reduced) == {"format", "columns", "num_cells"}
    assert reduced["format"] == "explore-surface-v1"
    assert reduced["columns"] == {k: full["columns"][k] for k in export_static.SURFACE_COLUMNS}
    assert project(branch, root, 7, elevation) == info
    assert not (branch / name).exists()
    save_cvt_mesh(branch / MESH_FILENAME, _tiny_mesh(8))
    assert project(branch, root, 8, elevation) != info
    assert (branch / name).exists()
    assert project(branch, root, None, elevation) is None
    assert not (branch / name).exists()


def _write_monthly(map_dir: Path, cells: int, temperature_c: float) -> None:
    """Legacy int16 monthly climate (see load_climate_monthly) for ``cells`` cells."""
    months = np.full(cells * 12, round((temperature_c - 15.0) / 0.1), dtype="<i2")
    (map_dir / "climate_monthly.msgpack").write_bytes(
        msgpack.packb(
            {
                "num_cells": cells,
                "months": 12,
                "t_monthly": months.tobytes(),
                "t_scale": 0.1,
                "t_offset": 15.0,
                "p_monthly": np.zeros(cells * 12, dtype="<i2").tobytes(),
                "p_scale": 1.0,
                "p_offset": 50.0,
            }
        )
    )


def _refuse_encode(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("an unchanged mesh must not be re-encoded")

    monkeypatch.setattr("dreamulator.map.export.save_cvt_mesh", refuse)
    monkeypatch.setattr("dreamulator.map.export.load_cvt_mesh", refuse)


def test_cloud_atlas_matches_mesh_in_api_and_static_export(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from dreamulator.api_routes import maps
    from dreamulator.map.manager import MapManager
    from dreamulator.media.cloud_atlas import atlas_path

    monkeypatch.chdir(tmp_path)
    world = tmp_path / "test-world"
    _build_world(world)
    planet = world / "maps" / "planet_x"
    _write_yaml(planet / "map.yaml", {"planet_id": "planet_x", "radius_km": 6500})
    (planet / "elevation.png").write_bytes(b"png")
    mesh = planet / MESH_FILENAME
    save_cvt_mesh(mesh, _tiny_mesh(7))
    out = tmp_path / "out" / "maps"
    app = FastAPI()
    app.include_router(maps.router)
    monkeypatch.setattr(maps, "_get_map_manager", lambda *_: MapManager(world))
    client = TestClient(app)
    route = "/api/worlds/test-world/maps/planet_x"
    assert client.get(f"{route}/cloud-atlas.png").status_code == 404
    atlas = atlas_path(mesh, 6500)
    atlas.parent.mkdir(parents=True)
    atlas.write_bytes(b"two shells")
    export_static._export_map_data(world, out)
    meta = json.loads((out / "planet_x/meta.json").read_text(encoding="utf-8"))
    assert meta["cloud_atlas"] == client.get(f"{route}/meta").json()["cloud_atlas"]
    assert (
        client.get(f"{route}/cloud-atlas.png").content
        == (out / "planet_x/cloud-atlas.png").read_bytes()
    )
    save_cvt_mesh(mesh, _tiny_mesh(9))
    export_static._export_map_data(world, out)
    assert "cloud_atlas" not in client.get(f"{route}/meta").json()
    assert "cloud_atlas" not in json.loads((out / "planet_x/meta.json").read_text(encoding="utf-8"))


def test_export_refuses_settlements_from_another_grid(export_static: Any, tmp_path: Path) -> None:
    world = tmp_path / "test-world"
    _build_world(world)
    planet = world / "maps/planet_x"
    _write_yaml(planet / "map.yaml", {"planet_id": "planet_x"})
    (planet / "elevation.png").write_bytes(b"png")
    save_cvt_mesh(planet / MESH_FILENAME, _tiny_mesh(7))
    doc = {"planet": {"id": "planet_x"}, "inputs": {"grid_id": "eac-v1:face-row-column:160"}}
    with pytest.raises(ValueError, match="Settlement grid mismatch"):
        export_static._export_map_data(world, tmp_path / "out/maps", settlements=doc)


def test_export_map_data_reuses_an_unchanged_mesh_export(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Encoding the mesh is the slowest part of an export. A second export
    of the same source keeps the files and cell count without running the
    encoder; a changed source re-encodes and refreshes the record."""
    world = tmp_path / "test-world"
    _build_world(world)
    root_maps = world / "maps" / "planet_x"
    _write_yaml(root_maps / "map.yaml", {"planet_id": "planet_x"})
    (root_maps / "elevation.png").write_bytes(b"png")
    save_cvt_mesh(root_maps / MESH_FILENAME, _tiny_mesh(7))

    out = tmp_path / "out" / "maps"
    planet_out = out / "planet_x"
    export_static._export_map_data(world, out, branch=None)
    names = (MESH_FILENAME,)
    first = {name: (planet_out / name).read_bytes() for name in names}

    _refuse_encode(monkeypatch)
    export_static._export_map_data(world, out, branch=None)
    for name, data in first.items():
        assert (planet_out / name).read_bytes() == data
    record = json.loads((planet_out / export_static.MESH_EXPORT_RECORD).read_text(encoding="utf-8"))
    assert record["num_cells"] == 7

    monkeypatch.undo()
    save_cvt_mesh(root_maps / MESH_FILENAME, _tiny_mesh(9))
    export_static._export_map_data(world, out, branch=None)
    assert (planet_out / MESH_FILENAME).read_bytes() != first[MESH_FILENAME]
    record = json.loads((planet_out / export_static.MESH_EXPORT_RECORD).read_text(encoding="utf-8"))
    assert record["num_cells"] == 9


def test_export_map_data_mesh_reuse_preserves_branch_trial_archive(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A climate branch publishes its own authoritative archive."""
    world = tmp_path / "test-world"
    _build_world(world)
    root_maps = world / "maps" / "planet_x"
    _write_yaml(root_maps / "map.yaml", {"planet_id": "planet_x"})
    (root_maps / "elevation.png").write_bytes(b"png")
    save_cvt_mesh(root_maps / MESH_FILENAME, _tiny_mesh(7))
    branch_maps = world / "branches" / "gcm" / "maps" / "planet_x"
    _write_yaml(world / "branches" / "gcm" / "branch.yaml", {"name": "gcm"})
    branch_maps.mkdir(parents=True)
    gcm = _tiny_mesh(7)
    gcm["cells"][0]["temperature_C"] = 99.0
    save_cvt_mesh(branch_maps / MESH_FILENAME, gcm)

    root_out = tmp_path / "out" / "maps"
    branch_out = tmp_path / "out" / "branches" / "gcm" / "maps"
    geometry, fields = "mesh_geometry.msgpack.gz", "mesh_fields.msgpack.gz"

    def export_both() -> set[str]:
        export_static._export_map_data(world, root_out, branch=None)
        export_static._export_map_data(world, branch_out, branch="gcm", root_maps_out=root_out)
        return set(json.loads((branch_out / "shared.json").read_text(encoding="utf-8")))

    branch_planet = branch_out / "planet_x"
    assert f"planet_x/{MESH_FILENAME}" not in export_both()
    assert not (branch_planet / geometry).exists()
    assert not (branch_planet / fields).exists()
    combined = (branch_planet / MESH_FILENAME).read_bytes()
    assert combined != (root_out / "planet_x" / MESH_FILENAME).read_bytes()

    _refuse_encode(monkeypatch)
    assert f"planet_x/{MESH_FILENAME}" not in export_both()
    assert (branch_planet / MESH_FILENAME).read_bytes() == combined
    assert not (branch_planet / geometry).exists()
    assert not (branch_planet / fields).exists()


def test_export_map_data_reuses_an_unchanged_td_packet(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The TD packet (mesh + monthly climate) is the other expensive encode:
    an unchanged climate keeps the exported packet without recomputing it, a
    changed month recomputes it."""
    world = tmp_path / "test-world"
    _build_world(world)
    root_maps = world / "maps" / "planet_x"
    _write_yaml(root_maps / "map.yaml", {"planet_id": "planet_x"})
    (root_maps / "elevation.png").write_bytes(b"png")
    save_cvt_mesh(root_maps / MESH_FILENAME, _tiny_mesh(7))
    _write_monthly(root_maps, 7, 20.0)

    out = tmp_path / "out" / "maps"
    planet_out = out / "planet_x"
    export_static._export_map_data(world, out, branch=None)
    packet = planet_out / "td-source.msgpack"
    assert packet.is_file()
    first = packet.read_bytes()
    record = json.loads((planet_out / export_static.MESH_EXPORT_RECORD).read_text(encoding="utf-8"))
    assert record["td"]["fingerprint"]

    def refuse(*_args: object, **_kwargs: object) -> bytes:
        raise AssertionError("an unchanged climate must not recompute the TD packet")

    monkeypatch.setattr(export_static, "terrain_packet", refuse)
    export_static._export_map_data(world, out, branch=None)
    assert packet.read_bytes() == first

    monkeypatch.undo()
    _write_monthly(root_maps, 7, 30.0)
    export_static._export_map_data(world, out, branch=None)
    assert packet.read_bytes() != first


def test_export_map_data_reuses_a_td_packet_shared_with_root(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A branch inheriting root's climate has its TD packet dropped as
    identical to root. A later export must keep that declaration without
    recomputing the packet, and recompute it once root's climate changes."""
    world = tmp_path / "test-world"
    _build_world(world)
    root_maps = world / "maps" / "planet_x"
    _write_yaml(root_maps / "map.yaml", {"planet_id": "planet_x"})
    (root_maps / "elevation.png").write_bytes(b"png")
    save_cvt_mesh(root_maps / MESH_FILENAME, _tiny_mesh(7))
    _write_monthly(root_maps, 7, 20.0)
    _write_yaml(
        world / "branches" / "fork" / "branch.yaml", {"name": "fork", "fork_layer": "climate"}
    )

    root_out = tmp_path / "out" / "maps"
    branch_out = tmp_path / "out" / "branches" / "fork" / "maps"

    def export_both() -> set[str]:
        export_static._export_map_data(world, root_out, branch=None)
        export_static._export_map_data(world, branch_out, branch="fork", root_maps_out=root_out)
        return set(json.loads((branch_out / "shared.json").read_text(encoding="utf-8")))

    assert "planet_x/td-source.msgpack" in export_both()
    assert not (branch_out / "planet_x" / "td-source.msgpack").exists()

    def refuse(*_args: object, **_kwargs: object) -> bytes:
        raise AssertionError("a packet still shared with root must not be recomputed")

    monkeypatch.setattr(export_static, "terrain_packet", refuse)
    assert "planet_x/td-source.msgpack" in export_both()
    assert not (branch_out / "planet_x" / "td-source.msgpack").exists()

    monkeypatch.undo()
    # Root's climate changed: both sides recompute once (the branch's verdict
    # was recorded against the old root), then settle as shared again.
    original = export_static.terrain_packet
    calls: list[int] = []
    monkeypatch.setattr(
        export_static,
        "terrain_packet",
        lambda *a, **k: (calls.append(1), original(*a, **k))[1],
    )
    _write_monthly(root_maps, 7, 30.0)
    assert "planet_x/td-source.msgpack" in export_both()
    assert len(calls) == 2
    assert "planet_x/td-source.msgpack" in export_both()
    assert len(calls) == 2


def test_export_preserves_observed_koppen_only_with_its_mesh(
    export_static: Any, tmp_path: Path
) -> None:
    world = tmp_path / "test-world"
    _build_world(world)
    root_maps = world / "maps" / "planet_x"
    branch_maps = world / "branches" / "model" / "maps" / "planet_x"
    _write_yaml(root_maps / "map.yaml", {"planet_id": "planet_x"})
    _write(root_maps / "climate_metadata.json", '{"koppen_source":"observed"}')
    (root_maps / "elevation.png").write_bytes(b"root-png")
    (root_maps / OBSERVED_KOPPEN_FILE).write_bytes(b"observed-class-pixels")
    _write_yaml(world / "branches" / "model" / "branch.yaml", {"name": "model"})
    mesh = _tiny_mesh(1)
    save_cvt_mesh(root_maps / MESH_FILENAME, mesh)

    out = tmp_path / "out" / "maps"
    planet_out = out / "planet_x"
    export_static._export_map_data(world, out, branch="model")
    assert (planet_out / OBSERVED_KOPPEN_FILE).read_bytes() == b"observed-class-pixels"
    assert json.loads((planet_out / "meta.json").read_text(encoding="utf-8"))["koppen"] == {
        "source": "observed",
        "raster": True,
    }

    branch_maps.mkdir(parents=True)
    save_cvt_mesh(branch_maps / MESH_FILENAME, mesh)
    (branch_maps / "climate_monthly.msgpack").write_bytes(b"model-monthly")
    export_static._export_map_data(world, out, branch="model")
    assert not (planet_out / OBSERVED_KOPPEN_FILE).exists()
    assert json.loads((planet_out / "meta.json").read_text(encoding="utf-8"))["koppen"] == {
        "source": "model",
        "same_grid_monthly": True,
    }


def test_export_map_data_root_writes_placeholders(export_static: Any, tmp_path: Path) -> None:
    """Root export keeps the elevation gate and empty plates
    placeholders (404-noise avoidance) — unchanged by the branch fix."""
    world = tmp_path / "test-world"
    _build_world(world)
    root_maps = world / "maps" / "planet_x"
    root_maps.mkdir(parents=True)
    (root_maps / "elevation.png").write_bytes(b"png")

    out = tmp_path / "out" / "maps"
    planets = export_static._export_map_data(world, out, branch=None)

    assert planets == ["planet_x"]
    import json as _json

    assert _json.loads((out / "planet_x" / "plates.json").read_text(encoding="utf-8")) == []


def test_export_map_data_drops_stale_display(export_static: Any, tmp_path: Path) -> None:
    """The satellite picture is composed in the browser; no server display
    product ships. A display directory left by an older build is dropped."""
    world = tmp_path / "test-world"
    _build_world(world)
    root_maps = world / "maps" / "planet_x"
    root_maps.mkdir(parents=True)
    (root_maps / "elevation.png").write_bytes(b"png")
    display = root_maps / "display"
    display.mkdir(parents=True)
    (display / "colour.jpg").write_bytes(b"colour")
    (display / "meta.json").write_text("{}", encoding="utf-8")
    (display / "dem16.tif").write_bytes(b"dem")
    (display / "tiles" / "z3").mkdir(parents=True)
    (display / "tiles" / "z3" / "0_0.jpg").write_bytes(b"tile")

    out = tmp_path / "out" / "maps"
    export_static._export_map_data(world, out, branch=None)

    assert not (out / "planet_x" / "display").exists()


def test_native_terrain_scope_and_revision_match_api(
    export_static: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from dreamulator.api_routes import maps
    from dreamulator.world_manager import WorldManager

    world = tmp_path / "test-world"
    _build_world(world)
    planet = world / "maps" / "planet_x"
    _write_yaml(planet / "map.yaml", {"planet_id": "planet_x"})
    (planet / "elevation.png").write_bytes(b"png")
    truth = {"width": 8, "height": 4, "radius_km": 6371, "sha256": "a" * 64}
    _write(planet / "terrain" / "truth.json", json.dumps(truth))
    pyramid = planet / "refinement" / "terrain-pyramid"
    payload = np.array([42], dtype="<f4").tobytes()
    digest = hashlib.sha256(payload).hexdigest()
    asset = f"assets/{digest}.f32"
    (pyramid / "assets").mkdir(parents=True)
    (pyramid / asset).write_bytes(payload)
    record = {"path": asset, "sha256": digest, "level": "90m", "state": "adopted"}
    manifest = {
        "schema": "dreamulator-terrain-native-authority-v1",
        "registration": "global-equirectangular-pixel-centre",
        "source_elevation_sha256": truth["sha256"],
        "native_shape_yx": [4, 8],
        "radius_km": 6371,
        "records": {"tile": record},
    }
    _write(pyramid / "native.json", json.dumps(manifest))
    monkeypatch.setattr(maps, "_manager", WorldManager(tmp_path))
    app = FastAPI()
    app.include_router(maps.router)
    client = TestClient(app)
    prefix = "/api/worlds/test-world/maps/planet_x"
    out = tmp_path / "out" / "maps"
    export_static._export_map_data(world, out, branch=None)
    exported = out / "planet_x" / "terrain-pyramid"
    metadata = json.loads((out / "planet_x" / "meta.json").read_text(encoding="utf-8"))
    assert metadata["native_refinement"] == client.get(f"{prefix}/meta").json()["native_refinement"]
    assert metadata["native_refinement"]["tiles"] == {"90m": 1, "30m": 0}
    for name in ("native.json", asset):
        response = client.get(f"{prefix}/terrain-pyramid/{name}")
        assert response.content == (exported / name).read_bytes()
    assert client.get(f"{prefix}/terrain-pyramid/native.json?branch=other").status_code == 404
    assert client.get(f"{prefix}/terrain-pyramid/assets/unknown.f32").status_code == 404
    for state, source_hash in (("candidate", truth["sha256"]), ("adopted", "b" * 64)):
        record["state"] = state
        manifest["source_elevation_sha256"] = source_hash
        _write(pyramid / "native.json", json.dumps(manifest))
        export_static._export_map_data(world, out, branch=None)
        assert not exported.exists()
        assert "native_refinement" not in client.get(f"{prefix}/meta").json()
        assert client.get(f"{prefix}/terrain-pyramid/{asset}").status_code == 404


def test_export_map_data_ships_the_truth_only_while_it_exists(
    export_static: Any, tmp_path: Path
) -> None:
    """The viewer reads the elevation truth as a 16-bit PNG.  It is rendered
    from terrain/truth.tif when that exists and dropped once it is gone."""
    import tifffile

    world = tmp_path / "test-world"
    _build_world(world)
    root_maps = world / "maps" / "planet_x"
    root_maps.mkdir(parents=True)
    (root_maps / "elevation.png").write_bytes(b"png")
    out = tmp_path / "out" / "maps"
    truth_out = out / "planet_x" / "truth.png"

    export_static._export_map_data(world, out, branch=None)
    assert not truth_out.exists()

    values = (np.arange(16, dtype=np.uint32).reshape(2, 8) * 4093).astype(np.uint16)
    (root_maps / "terrain").mkdir()
    tifffile.imwrite(root_maps / "terrain" / "truth.tif", values)
    (root_maps / "terrain" / "truth.json").write_text(
        json.dumps({"encoding": {"dtype": "uint16", "offset_m": 0.0, "scale_m": 1.0}}),
        encoding="utf-8",
    )
    export_static._export_map_data(world, out, branch=None)
    assert truth_out.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"

    shutil.rmtree(root_maps / "terrain")
    export_static._export_map_data(world, out, branch=None)
    assert not truth_out.exists()


def test_export_map_data_ships_climate_truth_and_td_source(
    export_static: Any, tmp_path: Path
) -> None:
    """A published world keeps all three refinement assets together."""
    import tifffile

    world = tmp_path / "test-world"
    _build_world(world)
    root_maps = world / "maps" / "planet_x"
    _write_yaml(root_maps / "map.yaml", {"planet_id": "planet_x"})
    (root_maps / "elevation.png").write_bytes(b"png")
    save_cvt_mesh(root_maps / MESH_FILENAME, _tiny_mesh(7))
    _write_monthly(root_maps, 7, 20.0)
    values = (np.arange(16, dtype=np.uint32).reshape(2, 8) * 4093).astype(np.uint16)
    (root_maps / "terrain").mkdir()
    tifffile.imwrite(root_maps / "terrain" / "truth.tif", values)
    (root_maps / "terrain" / "truth.json").write_text(
        json.dumps(
            {
                "width": 8,
                "height": 2,
                "encoding": {"dtype": "uint16", "offset_m": 0.0, "scale_m": 1.0},
                "sha256": hashlib.sha256(values.astype("<u2").tobytes()).hexdigest(),
            }
        ),
        encoding="utf-8",
    )

    out = tmp_path / "out" / "maps"
    planet_out = out / "planet_x"
    export_static._export_map_data(world, out, branch=None, has_settlements=True)
    assert json.loads((planet_out / "meta.json").read_text(encoding="utf-8"))["static_layers"] == {
        "monthly_fields": ["p_monthly", "t_monthly"],
        "yearly": False,
        "settlements": True,
        "network": False,
        "shipping": False,
        "naming_regions": False,
    }
    assert (planet_out / "climate_monthly.msgpack").is_file()
    assert (planet_out / "truth.png").read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"
    packet = msgpack.unpackb((planet_out / "td-source.msgpack").read_bytes(), raw=False)
    assert packet["cells"] == 7
    assert set(packet["fields"]) == {
        "elevation_m",
        "temperature_mean_c",
        "temperature_std_c",
        "precipitation_total_mm",
        "precipitation_cv_pct",
    }


def test_export_cities_writes_catalog_and_plans(export_static: Any, tmp_path: Path) -> None:
    world = tmp_path / "world"
    derived = world / "layers" / "civilization" / "derived"
    cities = derived / "cities"
    cities.mkdir(parents=True)
    plan = {
        "schema": "city-plan-v1",
        "version": 1,
        "settlement_id": "civ/settlement/050088",
        "settlement": {"id": "civ/settlement/050088", "name": None, "tier": "metropolis"},
        "recipe": {"style": "voronoi", "seed": 42},
        "checks": {
            "passed": True,
            "violations": [],
            "invariants": {},
            "block_count": 10,
            "parcel_count": 50,
            "building_count": 40,
            "street_count": 20,
            "bridge_count": 1,
        },
        "content_sha256": "abc",
    }
    (cities / "050088.json").write_text(json.dumps(plan), encoding="utf-8")
    preview = {**plan, "hydrology": {"source": "local-preview"}}
    (cities / "050089.json").write_text(json.dumps(preview), encoding="utf-8")
    out = tmp_path / "out"
    out.mkdir()
    (out / "cities").mkdir()
    (out / "cities" / "stale.json").write_text("{}", encoding="utf-8")
    export_static._export_cities(world, out)
    catalog = json.loads((out / "cities.json").read_text(encoding="utf-8"))
    assert catalog["schema"] == "city-catalog-v1"
    assert [entry["settlement_key"] for entry in catalog["cities"]] == ["050088"]
    assert (out / "cities" / "050088.json").is_file()
    assert not (out / "cities" / "050089.json").exists()
    assert not (out / "cities" / "stale.json").exists()


def test_native_mesh_and_explore_surface_share_geometry(export_static: Any, tmp_path: Path) -> None:
    from dreamulator.map.export import decode_mesh_payload, save_surface_grid
    from dreamulator.map.material_grid import material_grid
    from dreamulator.map.pipeline_types import TerrainPipelineConfig

    mesh = material_grid(TerrainPipelineConfig(radius_km=6300, seed=42), 8)
    world = tmp_path / "test-world"
    _build_world(world)
    directory = world / "maps" / "planet_x"
    _write_yaml(directory / "map.yaml", {"planet_id": "planet_x"})
    (directory / "elevation.png").write_bytes(b"png")
    path = directory / MESH_FILENAME
    save_surface_grid(path, mesh)
    out = tmp_path / "out" / "maps"
    export_static._export_map_data(world, out, branch=None)
    planet = out / "planet_x"
    assert (planet / MESH_FILENAME).read_bytes() == path.read_bytes()
    surface = decode_mesh_payload((planet / export_static.SURFACE_FILENAME).read_bytes())
    assert surface["grid"] == decode_mesh_payload(path.read_bytes())["grid"]
