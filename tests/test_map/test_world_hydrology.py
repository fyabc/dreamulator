from __future__ import annotations

import hashlib
import json
import math
from typing import TYPE_CHECKING

import numpy as np
import pytest
import tifffile

from dreamulator.map.minecraft_export import minecraft_window
from dreamulator.map.published_terrain import published_windows
from dreamulator.map.pyramid_view import project_view, river_segments
from dreamulator.map.terrain_pyramid import TerrainPyramid, build_world_hydrology
from dreamulator.map.terrain_truth import truth_pixel_sha256
from dreamulator.map.water_snapshot import WaterSnapshot
from dreamulator.map.world_hydrology import MONTH_SECONDS, OCEAN, pixel_areas_km2, solve_world_water
from dreamulator.map.world_runoff import ClimateRunoff
from dreamulator.media.carto_render import carto_snapshot

if TYPE_CHECKING:
    from pathlib import Path


def _climate(demand: float = 0) -> ClimateRunoff:
    return ClimateRunoff(np.array([[1, 0, 0]]), np.full((1, 12), 10.0), np.full((1, 12), demand))


def test_spherical_seam_poles_and_budget() -> None:
    dem = np.full((32, 64), -10.0)
    dem[8:24, :4] = np.arange(1, 5) + 10
    dem[8:24, -3:] = np.arange(8, 11)
    dem[0, 4:7] = 20
    dem[1, 4:7] = 30
    water = solve_world_water(dem, 6371, 0, _climate())
    areas = pixel_areas_km2(32, 6371)
    assert areas.sum() * 64 == pytest.approx(4 * math.pi * 6371**2)
    assert water.receiver[16, 0] == 16 * 64 + 63
    assert water.receiver[0, 5] // 64 == 0 and water.receiver[0, 5] % 64 > 32
    expected = (areas[:, None] * (dem > 0)).sum() * 10000 / MONTH_SECONDS
    assert water.discharge_m3s[water.bodies == OCEAN].sum() == pytest.approx(expected)
    assert np.all(water.receiver[dem > 0] >= 0)
    assert (water.active_months[dem > 0] == 12).all()
    with pytest.raises(ValueError, match="no ocean"):
        solve_world_water(abs(dem), 6371, 0, _climate())


@pytest.mark.parametrize("demand, spills", [(0.0, True), (1e6, False)])
def test_flat_basin_is_not_an_artificial_outlet(demand: float, spills: bool) -> None:
    dem = np.full((32, 64), 100.0)
    dem[:, 0] = -10
    dem[13:19, 26:34] = 10
    dem[12, 30] = 110
    water = solve_world_water(dem, 6371, 0, _climate(demand))
    assert water.lake_levels_m.tolist() == [100.0]
    assert bool(water.lake_outflow_m3s[0] > 0) == spills
    assert water.budget["overflow_lakes"] == int(spills)
    assert water.budget["terminal_basins"] == int(not spills)
    assert abs(water.budget["residual_m3s"]) < 1e-6


@pytest.fixture
def planet(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    directory = tmp_path / "maps" / "test"
    for folder in ("terrain", "climate", "mesh"):
        (directory / folder).mkdir(parents=True)
    heights = np.tile(np.arange(512, dtype=np.uint16), (256, 1))
    heights[:, :241] = 0
    heights[:, 272:] = 0
    meta = {
        "width": 512,
        "height": 256,
        "sha256": truth_pixel_sha256(heights),
        "radius_km": 6371,
        "sea_level_m": 0,
        "projection": "equirectangular",
        "planet_id": "test",
        "encoding": {"offset_m": 0, "scale_m": 1},
    }
    tifffile.imwrite(directory / "terrain/truth.tif", heights)
    (directory / "terrain/truth.json").write_text(json.dumps(meta), encoding="utf-8")
    (directory / "climate/climate_metadata.json").write_text(
        json.dumps({"derived_from_truth": meta["sha256"]}), encoding="utf-8"
    )
    (directory / "climate/climate_monthly.msgpack").write_bytes(b"climate")
    (directory / "mesh/cvt_mesh.msgpack.gz").write_bytes(b"geometry")
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda directory: _climate()))
    return directory


def test_root_publication_and_joint_fallback(planet: Path, tmp_path: Path) -> None:
    from dreamulator.map.manager import MapManager

    revision = build_world_hydrology(planet)
    assert build_world_hydrology(planet) == revision
    pyramid = TerrainPyramid(planet)
    assert pyramid.revision == revision
    west = pyramid.window(top=124, left=249, bottom=132, right=256)
    east = pyramid.window(top=124, left=256, bottom=132, right=263)
    assert set(west["tiles"]).isdisjoint(east["tiles"])
    exits = [edge for edge in east["river_sections"] if edge["direction"] == "out"]
    entries = [edge for edge in west["river_sections"] if edge["direction"] == "in"]
    assert entries and entries == [{**edge, "direction": "in"} for edge in exits]
    assert west["water"][3][-1] == east["water"][3][0]
    output = tmp_path / "native.json"
    manager = MapManager(tmp_path)
    pyramid.export_view(0, 0, 700, tier="30m", output=output, publish=False)
    assert not published_windows(manager, "test")
    digest = pyramid.export_view(0, 0, 700, tier="30m", output=output, publish=True)
    assert digest == hashlib.sha256(output.read_bytes()).hexdigest()
    assert published_windows(manager, "test")[f"windows/{digest}.json"] == output.read_bytes()
    asset = f"windows/{digest}.json"
    assert published_windows(manager, "test", asset=asset) == {asset: output.read_bytes()}
    index = published_windows(manager, "test", asset="windows/index.json")
    assert list(index) == ["windows/index.json"]
    assert list(json.loads(index["windows/index.json"])["windows"]) == [digest]
    assert not published_windows(manager, "test", asset="windows/unknown.json")
    assert not published_windows(MapManager(tmp_path, branch="other"), "test")
    snapshot = WaterSnapshot(output, revision=digest, parent=revision)
    view = snapshot.registered_view()
    assert view["tier"] == "truth" and view["fallback"] == "no_joint_fine_coverage"
    assert len(view["tiles"]) == 2
    assert len(river_segments(view)[0]) > 0
    projected = project_view(view, 64, 64)
    height, water = minecraft_window(view, 64, 64)
    np.testing.assert_array_equal(height, projected["elevation_m"])
    assert water.channels.any() and water.revision == revision
    carto_snapshot(snapshot, tmp_path / "sheet", res=64, dpi=40)
    receipt = json.loads((tmp_path / "sheet/topo.source.json").read_bytes())
    assert receipt["parent"] == revision and receipt["tiles"] == view["tiles"]
    assert receipt["river_segments"] == len(river_segments(view)[0])
    (planet / "climate/climate_monthly.msgpack").write_bytes(b"changed")
    assert not published_windows(manager, "test")
    with pytest.raises(ValueError, match="Stale"):
        TerrainPyramid(planet, revision)


def test_same_pixels_survive_recompression_but_not_a_changed_cell(planet: Path) -> None:
    revision = build_world_hydrology(planet)
    path = planet / "terrain/truth.tif"
    pixels = tifffile.imread(path)
    original = path.read_bytes()
    tifffile.imwrite(path, pixels, compression="deflate")
    assert path.read_bytes() != original
    for metadata in (planet / "terrain/truth.json", planet / "climate/climate_metadata.json"):
        contents = json.loads(metadata.read_bytes())
        metadata.write_text(json.dumps(contents, indent=2), encoding="utf-8", newline="\r\n")
    assert TerrainPyramid(planet).revision == build_world_hydrology(planet) == revision
    pixels[32, 256] += 1
    tifffile.imwrite(path, pixels)
    with pytest.raises(ValueError, match="pixel digest"):
        TerrainPyramid(planet)
    with pytest.raises(ValueError, match="pixel digest"):
        build_world_hydrology(planet)


def test_corrupt_root_never_becomes_a_different_window(planet: Path) -> None:
    revision = build_world_hydrology(planet)
    directory = TerrainPyramid(planet, revision).directory
    (directory / "receiver.npy").write_bytes(b"broken")
    with pytest.raises(ValueError, match="Corrupt hydrology data"):
        TerrainPyramid(planet)
