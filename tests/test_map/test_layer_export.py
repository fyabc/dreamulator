"""Unit tests for the headless colour layer renderers (map/export.py)."""

import json
from pathlib import Path
from zipfile import ZipFile

import numpy as np
import pytest
from PIL import Image
from typer.testing import CliRunner

from dreamulator.map.export import (
    export_cell_index_grid,
    export_elevation_png,
    render_categorical_layer,
    render_continuous_layer,
    render_terrain_layer,
    save_cvt_mesh,
    save_rgba_png,
)
from dreamulator.map.layer_contract import CATALOG, grid_metadata, read_request
from dreamulator.map.models import CVTMesh, VoronoiCell
from dreamulator.map.node_runtime import node_ts_runtime
from dreamulator.map.palettes import (
    build_adaptive_terrain_lut,
    continuous_scale,
    koppen_colors,
    whittaker_colors,
)


def _mesh() -> CVTMesh:
    """Four cells: even = land (elev 9000), odd = ocean (elev −11000)."""
    cells = []
    for i in range(4):
        lon = -135.0 + i * 90.0
        rad = float(np.radians(lon))
        is_land = i % 2 == 0
        cells.append(
            VoronoiCell(
                id=i,
                lon=lon,
                lat=0.0,
                x=float(np.cos(rad)),
                y=0.0,
                z=float(np.sin(rad)),
                elevation=9000.0 if is_land else -11000.0,
                koppen_class="Af" if is_land else None,
                biome="tropical_rainforest" if is_land else "ocean",
                agriculture_score=50.0 if is_land else None,
                habitability_score=50.0,
            )
        )
    return CVTMesh(seed=42, num_cells=len(cells), cells=cells)


# A synthetic pixel→cell index map so colour mapping is tested deterministically
# without depending on KD-tree geometry: pixel (r, c) → cell (r * 2 + c).
_INDICES = np.array([[0, 1], [2, 3]])
_SAMPLE = Path(__file__).with_name("layer_request.json")


def test_pixel_center_grid():
    grid = grid_metadata(360, 180)
    assert grid["pixel_center_deg"] == {"x0": -179.5, "y0": 89.5, "dx": 1, "dy": -1}
    indices = export_cell_index_grid(_mesh(), 4, 2, pixel_centers=True)
    np.testing.assert_array_equal(indices, [[0, 1, 2, 3], [0, 1, 2, 3]])


def test_web_request_round_trip(tmp_path, monkeypatch):
    from dreamulator.cli_export import map_app

    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(tmp_path))
    mesh = tmp_path / "example/maps/planet1/mesh/cvt_mesh.msgpack.gz"
    save_cvt_mesh(mesh, _mesh())
    runner = CliRunner()
    assert json.loads(runner.invoke(map_app, ["layer-catalog"]).stdout) == CATALOG
    args = ["layers", "example", "-o", str(tmp_path)]
    legacy = runner.invoke(map_app, [*args, "--planet", "planet1", "--grid", "12x5"])
    assert legacy.exit_code == 0, legacy.output
    assert not (tmp_path / "manifest.json").exists()
    assert sorted(p.stem for p in tmp_path.glob("*.png")) == sorted(CATALOG["cli_default"])
    with Image.open(tmp_path / "terrain.png") as image:
        assert image.size == (12, 5)
    web = [*args, "--request", str(_SAMPLE)]
    assert runner.invoke(map_app, web).exit_code == 2
    assert runner.invoke(map_app, [*web, "--grid", "2x1"]).exit_code == 2
    assert runner.invoke(map_app, [*web, "-b", "other"]).exit_code == 2
    result = runner.invoke(map_app, [*web, "--use-local-render", "--zip"])
    assert result.exit_code == 0, (result.output, result.exception)
    manifest = tmp_path / "settings.json"
    with ZipFile(tmp_path / "layers.zip") as archive:
        manifest.write_bytes(archive.read("manifest.json"))
        doc = json.loads(manifest.read_bytes())
        assert doc["schema"] == "map-layers-v1"
        assert doc["request"] == read_request(_SAMPLE).native().model_dump(by_alias=True)
        assert [item["id"] for item in doc["layers"]] == ["temperature", "terrain"]
        assert doc["layers"][0]["mask"] == "land"
        assert read_request(manifest).native() == read_request(manifest)
        result = runner.invoke(map_app, [*args, "--request", str(manifest)])
        assert result.exit_code == 0, result.output
        for item in doc["layers"]:
            assert archive.read(item["file"]) == (tmp_path / item["file"]).read_bytes()
        assert (tmp_path / "manifest.json").read_bytes() == manifest.read_bytes()


@pytest.mark.skipif(node_ts_runtime() is None, reason="Node >= 22.18 required")
def test_replay_web_layers_keeps_ocean_and_matches_direct_export(tmp_path, monkeypatch):
    from dreamulator.cli_export import map_app

    monkeypatch.setenv("DREAMULATOR_DATA_DIR", str(tmp_path))
    planet = tmp_path / "example/maps/planet1"
    mesh = _mesh()
    for cell in mesh.cells:
        cell.water_class = "land" if cell.elevation > 0 else "ocean"
        cell.temperature_C = 10
        cell.precipitation_mm = 500
    save_cvt_mesh(planet / "mesh/cvt_mesh.msgpack.gz", mesh)
    (planet / "map.yaml").write_text(
        "planet_id: planet1\nwidth: 4\nheight: 2\npipeline_version: etopo1-import\n",
        encoding="utf-8",
    )
    export_elevation_png(np.array([[9000, -11000] * 2] * 2), planet / "elevation.png")
    runner = CliRunner()
    args = ["layers", "example", "--planet", "planet1", "-o", str(tmp_path)]
    request = json.loads(_SAMPLE.read_bytes())
    for name in ("precipitation", "agriculture"):
        request["layers"].append({"id": name, "render": "smooth", "month": None})
    source = tmp_path / "web.json"
    source.write_text(json.dumps(request), encoding="utf-8")
    result = runner.invoke(map_app, [*args, "--request", str(source)])
    assert result.exit_code == 0, result.output
    manifest = json.loads((tmp_path / "manifest.json").read_bytes())
    assert manifest["request"] == request
    assert [layer["mask"] for layer in manifest["layers"]] == ["valid", "global", "valid", "land"]
    assert manifest["layers"][0]["interpolation"] == "spherical-climate-grid"
    for name in ("temperature", "precipitation"):
        with Image.open(tmp_path / f"{name}.png") as image:
            assert image.getchannel("A").getextrema() == (255, 255)
    layers = ",".join(item["id"] for item in request["layers"])
    direct = runner.invoke(map_app, [*args, "--layers", layers, "--grid", "1024x512", "--zip"])
    assert direct.exit_code == 0, direct.output
    with ZipFile(tmp_path / "layers.zip") as archive:
        for record in manifest["layers"]:
            assert archive.read(record["file"]) == (tmp_path / record["file"]).read_bytes()
    local = runner.invoke(map_app, [*args, "--request", str(source), "--use-local-render"])
    assert local.exit_code == 0, local.output
    with Image.open(tmp_path / "temperature.png") as image:
        assert image.getchannel("A").getextrema() == (0, 255)


def test_invalid_web_request(tmp_path):
    target = tmp_path / "layers.json"
    sample = json.loads(_SAMPLE.read_bytes())
    first = sample["layers"][0]
    for overrides in (
        {"schema": "unknown"},
        {"width": 4096},
        {"path": "out"},
        {"layers": [first, first]},
        {"layers": [{**first, "render": "unknown"}]},
        {"layers": [{**first, "month": 7}]},
        {"layers": [{**first, "id": "npp"}]},
        {"registration": "edge"},
    ):
        target.write_text(json.dumps({**sample, **overrides}), encoding="utf-8")
        with pytest.raises(ValueError):
            read_request(target)


def test_render_categorical_koppen():
    mesh = _mesh()
    rgba = render_categorical_layer(
        mesh, _INDICES, "koppen_class", koppen_colors(), ocean_fallback="Ocean"
    )
    # Land cell 0 (Af) → blue; ocean cell 1 (None) → ocean fallback.
    assert tuple(int(v) for v in rgba[0, 0]) == (0, 0, 255, 255)
    assert tuple(int(v) for v in rgba[0, 1]) == (26, 82, 118, 255)


def test_render_categorical_biome():
    mesh = _mesh()
    rgba = render_categorical_layer(mesh, _INDICES, "biome", whittaker_colors())
    # Land rainforest → (27,94,32); ocean → (21,101,192).
    assert tuple(int(v) for v in rgba[0, 0]) == (49, 122, 34, 255)
    assert tuple(int(v) for v in rgba[0, 1]) == (21, 101, 192, 255)


def test_render_continuous_agriculture_land_only():
    mesh = _mesh()
    rgba = render_continuous_layer(
        mesh,
        _INDICES,
        "agriculture_score",
        continuous_scale("agriculture"),
        normalize=lambda s: s / 100.0,
        land_only=True,
        sea_level=0.0,
    )
    # Land score 50 → yellow; ocean score None → transparent.
    assert tuple(int(v) for v in rgba[0, 0]) == (238, 210, 90, 255)
    assert tuple(int(v) for v in rgba[0, 1]) == (0, 0, 0, 0)


def test_render_continuous_habitability_ocean_masked():
    mesh = _mesh()
    rgba = render_continuous_layer(
        mesh,
        _INDICES,
        "habitability_score",
        continuous_scale("habitability"),
        normalize=lambda s: s / 100.0,
        land_only=True,
        sea_level=0.0,
    )
    # Land score 50 → amber; ocean cell has score 50 but is masked → transparent.
    assert tuple(int(v) for v in rgba[0, 0]) == (220, 180, 80, 255)
    assert tuple(int(v) for v in rgba[0, 1]) == (0, 0, 0, 0)


def test_render_terrain_layer():
    mesh = _mesh()
    lut = build_adaptive_terrain_lut(-11000.0, 9000.0, 0.0)
    rgba = render_terrain_layer(mesh, _INDICES, lut, -11000.0, 9000.0, 0.0)
    assert rgba.shape == (2, 2, 4)
    # Land at max elevation → peak white, fully opaque.
    assert tuple(int(v) for v in rgba[0, 0]) == (255, 255, 255, 255)
    # Ocean cell is darkened (r channel below the raw LUT ocean value).
    assert rgba[0, 1, 3] == 255
    assert int(rgba[0, 1, 0]) < int(lut[0, 0])


def test_export_cell_index_grid_shape():
    mesh = _mesh()
    indices = export_cell_index_grid(mesh, width=8, height=4)
    assert indices.shape == (4, 8)
    assert np.issubdtype(indices.dtype, np.integer)
    assert int(indices.min()) >= 0 and int(indices.max()) < mesh.num_cells


def test_save_rgba_png(tmp_path):
    rgba = np.zeros((2, 2, 4), dtype=np.uint8)
    rgba[0, 0] = [255, 0, 0, 255]
    path = tmp_path / "layer.png"
    save_rgba_png(rgba, path)

    img = Image.open(path)
    assert img.mode == "RGBA"
    assert img.size == (2, 2)
    assert img.getpixel((0, 0)) == (255, 0, 0, 255)
