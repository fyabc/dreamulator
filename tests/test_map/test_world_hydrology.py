from __future__ import annotations

import hashlib
import json
import math
from itertools import permutations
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
from dreamulator.map.world_hydrology import (
    MONTH_SECONDS,
    OCEAN,
    LakeBudget,
    LakeReplay,
    lake_levels,
    monthly_discharge_m3s,
    pixel_areas_km2,
    route_world_water,
    solve_world_water,
)
from dreamulator.map.world_runoff import ClimateRunoff
from dreamulator.media.carto_render import carto_snapshot

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.models import CubeSurfaceGrid


def _climate(demand: float = 0) -> ClimateRunoff:
    return ClimateRunoff(np.array([[1, 0, 0]]), np.full((1, 12), 10.0), np.full((1, 12), demand))


def test_cube_months_preserve_dense_reductions_across_batches() -> None:
    from dreamulator.map.cube_hydrology import CubeClimate

    generator = np.random.default_rng(71)
    positions = generator.normal(size=(23, 3))
    positions /= np.linalg.norm(positions, axis=1, keepdims=True)
    depths = generator.random((23, 12)) ** 5
    climate = CubeClimate(ClimateRunoff(positions, depths, -depths), generator.random((256, 256)))
    cells = np.arange(3, 392617, dtype=np.int32)
    ids = generator.integers(-1, 5, size=len(cells), dtype=np.int32)
    dense = climate.volumes(cells, False)
    inflow = np.zeros((5, 12))
    series = climate.runoff(cells, ids, inflow)
    assert series.total_m3 == dense.sum()
    for month in range(12):
        np.testing.assert_array_equal(series.month_m3(month), dense[:, month])
        expected = np.bincount(ids + 1, dense[:, month])[1:]
        np.testing.assert_array_equal(inflow[:, month], expected)


@pytest.mark.parametrize(("size", "n"), [(4, 64), (3, 40), (19, 160)])
def test_cube_climate_conserves_each_month_across_face_resolutions(size: int, n: int) -> None:
    from dreamulator.map.cube_grid import face_areas_km2
    from dreamulator.map.cube_hydrology import CubeClimate

    rng = np.random.default_rng(22)
    cells = np.arange(6 * n**2, dtype=np.int32)
    depths = rng.random((6 * size**2, 12)).astype(np.float32)
    demand = depths - 0.5
    source = ClimateRunoff(np.zeros((len(depths), 3)), depths, demand, size)
    areas = face_areas_km2(n, 6371)
    climate = CubeClimate(source, areas)
    dense = climate.volumes(cells, False)
    loss = climate.volumes(cells, True)
    # Every face must conserve the coarse integral, even for corner pixels
    # shared by four cells, signed evaporation, and non-integer scale ratios.
    weights = face_areas_km2(size, 6371).reshape(1, -1, 1) * 1000
    for field, volumes in ((depths, dense), (demand, loss)):
        expected = np.sum(field.reshape(6, -1, 12) * weights, axis=1)
        np.testing.assert_allclose(
            volumes.reshape(6, -1, 12).sum(axis=1), expected, rtol=1e-10, atol=1e-5
        )
    if n % size == 0:
        assert climate.coverage is not None and climate.coverage.lookup is None
    # Replay the same unordered selection as a land source and as lake inflow.
    rng.shuffle(cells)
    ids = rng.integers(-1, 4, len(cells))
    inflow = np.zeros((4, 12))
    series = climate.runoff(cells, ids, inflow)
    assert series.total_m3 == dense[cells].sum()
    for month in range(12):
        np.testing.assert_allclose(series.month_m3(month), dense[cells, month], rtol=1e-14)
        np.testing.assert_array_equal(
            inflow[:, month], np.bincount(ids + 1, dense[cells, month])[1:]
        )


def test_cube_climate_handles_points_on_either_side_of_a_seam() -> None:
    from dreamulator.map.cube_grid import cell_index

    size = 4
    depths = np.repeat(np.arange(6 * size**2)[:, None], 12, axis=1)
    source = ClimateRunoff(np.zeros((len(depths), 3)), depths, -depths, size)
    # Geographic pixel centres on either side of the date line and near both poles.
    pixels = np.array([0, 359, 360 * 90, 360 * 91 - 1, 360 * 180 - 1])
    lat, lon = np.divmod(pixels, 360)
    y, x = np.deg2rad(89.5 - lat), np.deg2rad(lon - 179.5)
    vectors = np.stack([np.cos(x) * np.cos(y), np.sin(x) * np.cos(y), np.sin(y)], axis=1)
    expected = depths[cell_index(vectors, size)]
    np.testing.assert_array_equal(source.sample(pixels, 360, lake=False), expected)
    np.testing.assert_array_equal(source.sample(pixels, 360, lake=True), -expected)


@pytest.mark.parametrize("size", [7, 256])
def test_striped_flood_matches_dense_across_seams(size: int) -> None:
    from dreamulator.map import cube_hydrology

    level = 215.0 - 1e-6
    height = np.random.default_rng(733).integers(213, 222, 6 * size**2).astype(np.float32)
    ocean = height <= np.float64(level)
    vectors = cube_hydrology.geometry(size, 6371.0)[1]
    dense = cube_hydrology.flood(height, ocean, cube_hydrology.halo(size), vectors, level)
    strips = cube_hydrology._root_flood(height, ocean, size, level)
    for actual, reference in zip(strips, dense, strict=True):
        assert actual.tobytes() == reference.tobytes()
    table = cube_hydrology.halo(size)
    filled, order, parents = cube_hydrology.flood(height, ocean, table, None, level)
    for strip in table:
        local = vectors[np.maximum(strip.ravel(), 0)]
        cube_hydrology._steepest_batched(strip, local, filled, parents)
    cube_hydrology._check_order(ocean, order, parents)
    np.testing.assert_array_equal(parents, dense[2])


def test_monthly_batches_match_scalar_at_discharge_threshold() -> None:
    from dreamulator.map import world_hydrology

    threshold = world_hydrology.REGIME_ACTIVE_DISCHARGE_M3S * MONTH_SECONDS
    amounts = np.array([0.0, -0.0, np.nextafter(threshold, 0), threshold, threshold * 2])
    reference = (amounts.copy(), np.arange(len(amounts), dtype=float), np.zeros(len(amounts), "u1"))
    actual = tuple(column.copy() for column in reference)
    for month in range(12):
        reference[0][:] = actual[0][:] = np.roll(amounts, month)
        world_hydrology._record_month(*reference)
        world_hydrology._record_month_batched(*actual)
        for left, right in zip(reference, actual, strict=True):
            assert left.tobytes() == right.tobytes()


def test_native_root_checks_half_available_memory(monkeypatch: pytest.MonkeyPatch) -> None:
    from dreamulator.map.terrain_pyramid import _check_root_budget
    from dreamulator.utils import resources

    limit = 2 * (80 * 6 * 2560**2 + 2**30)
    monkeypatch.setattr(resources, "available_memory_bytes", lambda: limit - 1)
    with pytest.raises(MemoryError, match="Insufficient memory"):
        _check_root_budget(8192, 4096, 2560, native=True)
    monkeypatch.setattr(resources, "available_memory_bytes", lambda: limit)
    _check_root_budget(8192, 4096, 2560, native=True)
    with pytest.raises(MemoryError, match="Insufficient memory"):
        _check_root_budget(8192, 4096, 2560, native=False)


def test_common_graph_routes_one_lake_across_faces() -> None:
    ocean = np.array([True, False, False, False, False, False]).reshape(6, 1, 1)
    labels = np.array([0, 0, 1, 1, 0, 0], dtype=np.int32).reshape(ocean.shape)
    levels = lake_levels(labels, np.array([0, 2, 8, 8, 10, 12]))
    order = np.arange(1, 6, dtype=np.int32)
    receiver = np.arange(-1, 5, dtype=np.int32)
    observed = []

    def volumes(cells: np.ndarray, lake: bool) -> np.ndarray:
        return np.full((len(cells), 12), 2.0 if lake else 5.0)

    def check(month: int, flow: np.ndarray, source: np.ndarray, budget: LakeBudget) -> None:
        assert flow[0] == pytest.approx(11.0)
        assert flow[2:4].sum() == pytest.approx(10.0)
        assert source.sum() == 15.0
        assert budget.spill_m3[0, month] == pytest.approx(6.0)
        observed.append(month)

    water = route_world_water(
        ocean,
        order,
        receiver,
        labels,
        levels,
        volumes,
        cell_areas_km2=np.ones((1, 1)),
        observe_month=check,
    )
    assert water.catchment_km2 is not None
    np.testing.assert_array_equal(water.catchment_km2.ravel(), [5, 5, 1, 3, 2, 1])
    assert observed == list(range(12))
    assert water.receiver.shape == ocean.shape
    assert water.lake_levels_m.tolist() == [8.0]
    assert water.lake_outlets.tolist() == [1]
    assert water.budget["residual_m3s"] == pytest.approx(0)


def test_registration_requires_both_limits_on_the_same_pixel() -> None:
    from dreamulator.map.world_hydrology import RIVER_AREA_KM2, RIVER_Q_M3S, river_mask

    for tier, minimum in RIVER_Q_M3S.items():
        area = RIVER_AREA_KM2[tier]
        registered = river_mask(tier, minimum * np.array([1, 2, 0.5]), area * np.array([1, 0.5, 2]))
        np.testing.assert_array_equal(registered, [True, False, False])


def test_closed_lake_retains_upstream_area() -> None:
    ocean = np.array([True, False, False, False])

    def volumes(cells: np.ndarray, lake: bool) -> np.ndarray:
        return np.full((len(cells), 12), 100.0 if lake else 1.0)

    water = route_world_water(
        ocean,
        np.arange(1, 4),
        np.arange(-1, 3),
        np.array([0, 0, 1, 0]),
        np.array([12.0]),
        volumes,
        cell_areas_km2=np.array([10.0, 2.0, 3.0, 4.0]),
    )
    np.testing.assert_array_equal(water.lake_outflow_m3s, [0])
    np.testing.assert_array_equal(water.catchment_km2, [2, 2, 7, 4])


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
    budget = LakeReplay(water, _climate(demand), 6371).root
    assert (budget.storage_change_m3(0) is not None) == spills
    assert budget.annual_loss_m3[0] == pytest.approx(
        water.budget["net_lake_loss_m3s"] * 12 * MONTH_SECONDS
    )
    outlets = np.flatnonzero(water.bodies == OCEAN)
    upstream = np.empty_like(budget.spill_m3)
    monthly = monthly_discharge_m3s(
        water, _climate(demand), 6371, outlets, upstream_spills_m3s=upstream
    )
    np.testing.assert_allclose(upstream, budget.spill_m3 / MONTH_SECONDS)
    np.testing.assert_allclose(monthly.mean(axis=1), water.discharge_m3s.flat[outlets])
    with pytest.raises(ValueError, match="submerged"):
        monthly_discharge_m3s(water, _climate(demand), 6371, np.array([15 * 64 + 30]))


def test_exterior_lake_control_survives_equal_saddles_but_not_a_lower_breach() -> None:
    from dreamulator.map.native_water import NativeGrid, nested_drainage, review_exterior_spill

    dem = np.full((32, 64), -5.0)
    dem[4:28, 20:44] = 40
    dem[13:19, 29:35] = 5
    dem[4:13, 31] = np.arange(12, 21)
    dem[19:28, 31] = np.arange(20, 11, -1)
    dem[16, 20:28] = np.arange(10, 18)
    water = solve_world_water(dem, 6371, 0, _climate())
    grid = NativeGrid(4, 20, (24, 24), 1)
    patch = dem[15:18, 28:32].repeat(3, 0).repeat(3, 1)
    anchor = 24 * 24 + 4 * 12 + 7

    def review() -> int:
        solution = nested_drainage(
            dem[4:28, 20:44], patch, (11, 8, 14, 12), native_rows=(4, 32), radius_km=6371
        )
        return review_exterior_spill(water, grid, solution, 0, anchor)

    assert review() == water.lake_outlets[0]
    patch[4, :3] = 18
    patch[[3, 5], :3] = 51
    with pytest.raises(ValueError, match="minimum spill level"):
        review()


def test_annual_lake_fingerprint_sums_each_contributor_before_merging() -> None:
    from dreamulator.map.world_hydrology import _lake_budget

    local = np.full((2, 12), 0.1)
    local[1] = np.arange(12) + 0.7
    demand = np.zeros_like(local)
    demand[0] = 100
    result = _lake_budget(np.array([1, 0]), np.array([-1, 0]), local, demand)
    np.testing.assert_array_equal(result.supply_m3[0], local[0] + result.spill_m3[1])
    expected = local[0].sum() + result.spill_m3[1].sum()
    assert result.annual_loss_m3[0] == expected
    assert result.supply_m3[0].sum() == pytest.approx(expected)


def test_nearly_balanced_lake_keeps_subannual_precision(monkeypatch: pytest.MonkeyPatch) -> None:
    from dreamulator.map import world_hydrology

    demand = np.full((1, 12), 3e10)
    local = demand.copy()
    local[0, 0] += 3 * np.spacing(local[0, 0])
    args = np.array([0]), np.array([-1]), local, demand
    budget = world_hydrology._lake_budget(*args)
    np.testing.assert_array_equal(budget.spill_m3, local - demand)
    broken = budget.spill_m3.copy()
    broken[0, 0] += 1
    monkeypatch.setattr(world_hydrology, "monthly_outflow_cascade", lambda *_: (broken, {}))
    with pytest.raises(ValueError, match="Lake outflow"):
        world_hydrology._lake_budget(*args)


def test_lake_partitions_replace_runoff_once_and_cascade_in_every_order() -> None:
    dem = np.full((32, 64), -2.0)
    dem[7:25, 5:50] = np.arange(1, 46) * 10 + np.abs(np.arange(-9, 9))[:, None] * 3
    dem[13:19, 12:18] = 20
    dem[13:19, 32:38] = 150
    climate = _climate(10)
    climate.runoff_mm[:, :3] = 0
    water = solve_world_water(dem, 6371, 0, climate)
    replay = LakeReplay(water, climate, 6371)
    assert replay.basins.downstream.tolist() == [-1, 0]
    original = replay.root
    storage = original.storage_change_m3(1)
    assert storage is not None and (storage[:3] < 0).all() and (storage[3:] > 0).any()
    assert storage.sum() == pytest.approx(0, abs=1e-3)
    assert not original.spill_m3[:, :3].any()
    np.testing.assert_allclose(
        original.supply_m3[0], replay.basins.local_m3[0] + original.spill_m3[1]
    )
    sources = np.flatnonzero((replay.basins.first == 1) & (water.bodies.ravel() >= 0))
    rows, cols = np.divmod(sources, 64)
    quadrant = (rows >= 16) * 2 + (cols >= 35)
    pixels = np.array([sources[quadrant == part][0] for part in range(4)])
    unit = 1000 * replay.areas[pixels // 64, None] * climate.runoff_mm
    results = {}
    for order in permutations(range(4)):
        for count in range(1, 5):
            indexes = list(order[:count])
            trial = replay.replace_sources(
                pixels[indexes].repeat(2), np.tile([-2, OCEAN], count), np.tile([0.75, 0.25], count)
            )
            np.testing.assert_array_equal(trial.demand_m3, original.demand_m3)
            lost = unit[indexes].sum(axis=0) * 0.25
            np.testing.assert_allclose(trial.supply_m3[1], original.supply_m3[1] - lost)
            np.testing.assert_allclose(
                trial.supply_m3[0], replay.basins.local_m3[0] + trial.spill_m3[1]
            )
            assert trial.spill_m3[0].sum() == pytest.approx(original.spill_m3[0].sum() - lost.sum())
            other = results.setdefault(tuple(sorted(indexes)), trial.spill_m3)
            np.testing.assert_array_equal(trial.spill_m3, other)
    assert replay.replace_sources(pixels, np.full(4, -2), np.ones(4)) is original
    delta = np.zeros_like(original.supply_m3)
    delta[1] = -unit.sum(axis=0) * 0.25 / MONTH_SECONDS
    changed = replay.reroute_inflows(delta)
    np.testing.assert_allclose(changed.spill_m3, results[(0, 1, 2, 3)])
    with pytest.raises(ValueError, match="overdraws"):
        replay.reroute_inflows(-2 * replay.basins.local_m3 / MONTH_SECONDS)
    for shares in ([0.5, 0.4], [1, 1]):
        with pytest.raises(ValueError, match="partitions"):
            replay.replace_sources(pixels[:1].repeat(2), np.array([-2, -1]), np.array(shares))
    for pixel, target in ((pixels[0], -3), (pixels[0], 0), (13 * 64 + 32, -1)):
        with pytest.raises(ValueError, match="source replacement"):
            replay.replace_sources(np.array([pixel]), np.array([target]), np.ones(1))


def test_monthly_replay_preserves_nested_seasonal_gauges() -> None:
    dem = np.full((16, 32), -10.0)
    dem[4:12, 10:18] = np.arange(1, 9) * 10
    climate = _climate()
    climate.runoff_mm[:, :4] = 0
    water = solve_world_water(dem, 6371, 0, climate)
    start = 8 * 32 + 14
    next_pixel = int(water.receiver.flat[start])
    stations = np.array([next_pixel, start, next_pixel])
    result = monthly_discharge_m3s(water, climate, 6371, stations)
    assert not result[:, :4].any()
    assert (result[:, 4:] > 0).all()
    assert result[0, 4] > result[1, 4]
    np.testing.assert_array_equal(result[0], result[2])
    np.testing.assert_allclose(result.mean(axis=1), water.discharge_m3s.flat[stations])
    with pytest.raises(ValueError, match="does not match"):
        monthly_discharge_m3s(water, _climate(), 6371, stations)


def _planet_inputs(tmp_path: Path) -> Path:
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
    from dreamulator.map.export import save_cvt_mesh
    from dreamulator.map.models import CVTMesh, VoronoiCell

    cell = VoronoiCell(id=0, lon=0, lat=0, x=1)
    mesh = CVTMesh(seed=42, num_cells=1, cells=[cell], regions=[[]])
    save_cvt_mesh(directory / "mesh/cvt_mesh.msgpack.gz", mesh)
    return directory


@pytest.fixture
def planet(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    directory = _planet_inputs(tmp_path)
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda directory: _climate()))
    return directory


def test_water_registration_tracks_geometry_not_ecology(planet: Path) -> None:
    from dreamulator.map.export import load_cvt_mesh_model, save_cvt_mesh
    from dreamulator.map.terrain_pyramid import StaleHydrologyError, _sources

    archive = planet / "mesh/cvt_mesh.msgpack.gz"
    original = _sources(planet, {"mesh_combined": ""})
    revision = build_world_hydrology(planet)
    mesh = load_cvt_mesh_model(archive)
    mesh.cells[0].soil_fertility = "high"
    save_cvt_mesh(archive, mesh)
    assert _sources(planet, original) != original
    assert TerrainPyramid(planet).revision == revision
    mesh.cells[0].x = -1.0
    save_cvt_mesh(archive, mesh)
    with pytest.raises(StaleHydrologyError):
        TerrainPyramid(planet)


def test_rebuild_restores_missing_channel_without_losing_windows(planet: Path) -> None:
    revision = build_world_hydrology(planet)
    folder = TerrainPyramid(planet).directory
    (folder / "windows").mkdir()
    retained = folder / "windows" / "retained.json"
    retained.write_bytes(b"{}")
    (folder / "receiver.npy").unlink()
    assert build_world_hydrology(planet) == revision
    assert TerrainPyramid(planet).revision == revision
    assert retained.read_bytes() == b"{}"


@pytest.mark.parametrize("cube_size", [None, 64])
def test_siting_water_tracks_only_current_matching_roots(
    planet: Path, cube_size: int | None
) -> None:
    from dreamulator.engine.civilization_water import SEA, registered_water, with_water_status
    from dreamulator.map.manager import MapManager

    manager = MapManager(planet.parents[1])
    assert registered_water(manager, "test") == (None, False)
    revision = build_world_hydrology(planet, cube_size=cube_size)
    water, stale = registered_water(manager, "test")
    assert water and water.revision == revision and not stale
    assert water.cube == (cube_size is not None)
    sample = water.sample(np.radians([0, 90, -90, 180]), np.zeros(4))
    assert sample[0] != SEA and np.all(sample[1:] == SEA)
    doc = {"planet": {"id": "test"}, "inputs": {"hydrology": [water.document()]}}
    assert with_water_status(doc, manager.world_dir, None) == doc
    legacy = {"planet": {"id": "test"}}
    assert with_water_status(legacy, manager.world_dir, None)["water_update_available"]
    assert "water_update_available" not in legacy
    (planet / "climate/climate_monthly.msgpack").write_bytes(b"new climate")
    assert registered_water(manager, "test") == (None, True)


def test_cube_registration_and_legacy_reopen(planet: Path) -> None:
    from dreamulator.map.cube_grid import solid_angle

    legacy = build_world_hydrology(planet)
    revision = build_world_hydrology(planet, cube_size=64, activate=False)
    assert TerrainPyramid(planet).revision == legacy
    assert build_world_hydrology(planet, cube_size=64) == revision
    store = TerrainPyramid(planet)
    assert store.revision == revision != legacy
    assert store.grid is not None and store.grid.grid_id == store.meta["grid_id"]
    assert len(store.meta["tiles"]) == 24 and len(store.meta["monthly_routing"]) == 12
    assert store.elevation_m is not None and not store.elevation_m.flags.writeable
    assert store.water.bodies.shape == store.elevation_m.shape == (6, 64, 64)
    indices = np.arange(64)
    areas = solid_angle(indices, indices[:, None], 64)
    mean = (store.elevation_m * areas).sum() / (4 * np.pi)
    assert mean == pytest.approx(np.arange(241, 272).sum() / 512, abs=1e-6)
    assert abs(store.water.budget["residual_m3s"]) < 1e-6
    assert TerrainPyramid(planet, legacy).truth.width == 512
    with pytest.raises(ValueError, match="longitude-latitude"):
        store.window(top=1, left=2, bottom=3, right=5)
    with pytest.raises(ValueError, match="even"):
        build_world_hydrology(planet, cube_size=63)
    assert TerrainPyramid(planet).revision == revision
    with (store.directory / "elevation_m.npy").open("ab") as stream:
        stream.write(b"corrupt")
    with pytest.raises(ValueError, match="elevation_m"):
        TerrainPyramid(planet, revision)


def _native_heights(planet: Path) -> np.ndarray:
    path = planet / "terrain/truth.json"
    meta = json.loads(path.read_bytes())
    values = np.zeros((6, 64, 64), np.uint16)
    values[4] = np.arange(64, dtype=np.uint16)[:, None] + 100
    meta["cube"] = {"face_pixels": 64, "projection": "eac-v1", "sha256": truth_pixel_sha256(values)}
    path.write_text(json.dumps(meta), encoding="utf-8")
    np.save(planet / "terrain/truth.cube.npy", values, allow_pickle=False)
    return values


def _native_climate(planet: Path, radius_km: float = 6371) -> CubeSurfaceGrid:
    from dreamulator.map.export import export_climate_layers, save_surface_grid
    from dreamulator.map.grid_columns import set_cell_column
    from dreamulator.map.material_grid import material_grid
    from dreamulator.map.pipeline_types import TerrainPipelineConfig
    from dreamulator.map.truth_sampling import truth_mesh_sha256

    _native_heights(planet)
    config = TerrainPipelineConfig(radius_km=radius_km, seed=42)
    grid = material_grid(config, 6)
    n = grid.num_cells
    set_cell_column(grid.cells, "elevation", np.full(n, 100.0))
    object.__setattr__(grid, "_t_monthly_c", np.full((n, 12), 12.0, np.float32))
    object.__setattr__(grid, "_p_monthly_mm", np.full((n, 12), 100.0, np.float32))
    path = planet / "terrain/truth.json"
    meta = json.loads(path.read_bytes())
    meta["radius_km"] = radius_km
    meta["derived"] = {"mesh": truth_mesh_sha256(grid, source=meta["cube"]["sha256"])}
    path.write_text(json.dumps(meta), encoding="utf-8")
    archive = planet / "mesh/cvt_mesh.msgpack.gz"
    save_surface_grid(archive, grid)
    export_climate_layers(grid, planet / "climate", config, diagnostic_pngs=False)
    return grid


def test_water_tracks_native_climate_and_terrain_but_not_biomes(tmp_path: Path) -> None:
    from dreamulator.map.export import save_surface_grid
    from dreamulator.map.grid_columns import set_cell_column
    from dreamulator.map.terrain_pyramid import StaleHydrologyError

    planet = _planet_inputs(tmp_path)
    grid = _native_climate(planet)
    n = grid.num_cells
    path = planet / "terrain/truth.json"
    meta = json.loads(path.read_bytes())
    archive = planet / "mesh/cvt_mesh.msgpack.gz"
    revision = build_world_hydrology(planet)
    assert TerrainPyramid(planet).meta["inputs"]["climate_grid"] == grid.grid_id
    climate_path = planet / "climate/climate_metadata.json"
    climate = json.loads(climate_path.read_bytes())
    climate["temperature_range_c"] = [-75, 75]
    climate_path.write_text(json.dumps(climate), encoding="utf-8")
    assert TerrainPyramid(planet).revision == revision
    path.write_text(json.dumps({**meta, "derived": {"mesh": "0" * 64}}), encoding="utf-8")
    with pytest.raises(StaleHydrologyError):
        TerrainPyramid(planet)
    path.write_text(json.dumps(meta), encoding="utf-8")
    set_cell_column(grid.cells, "npp_gc_m2_yr", np.arange(n, dtype=float))
    save_surface_grid(archive, grid)
    assert TerrainPyramid(planet).revision == revision
    set_cell_column(grid.cells, "elevation", np.full(n, 101.0))
    save_surface_grid(archive, grid)
    with pytest.raises(StaleHydrologyError):
        TerrainPyramid(planet)
    with pytest.raises(ValueError, match="Monthly climate"):
        ClimateRunoff.read(planet)
    with pytest.raises(ValueError, match="native terrain"):
        build_world_hydrology(planet)


def test_cube_refinement_keeps_native_climate_overlap(tmp_path: Path) -> None:
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.cube_view import window_tiles
    from dreamulator.map.models import Terrain720m, WaterMode

    planet = _planet_inputs(tmp_path)
    _native_climate(planet, radius_km=160)
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    assert store.meta["inputs"]["climate_overlap"] == "eac-area-v1"

    def terrain() -> CubeTerrain:
        return CubeTerrain(store, Terrain720m.SPLINE, water_mode=WaterMode.SIMPLE)

    grid = terrain().grid
    coarse = CubePair.build(terrain(), window_tiles(grid, "720m", 80, 0, 1))
    tiles = window_tiles(grid, "90m", 80, 0, 1)
    fine = CubePair.build(terrain(), tiles, base=coarse)
    assert CubePair.open(store, fine.revision).manifest["root"] == store.revision

    path = planet / "climate/climate_metadata.json"
    meta = json.loads(path.read_bytes())
    meta["grid_terrain_sha256"] = "f" * 64
    path.write_text(json.dumps(meta), encoding="utf-8")
    with pytest.raises(ValueError, match="Stale terrain or climate"):
        CubePair.build(terrain(), tiles, base=coarse)


def test_flight_lake_levels_are_scoped_to_the_pair() -> None:
    from dreamulator.map.region_sheet import _flight_lake_levels

    root = np.array([20.0, 35.0])
    codes = np.array([-4, -1, -3, -4, -2])
    for local_level in (8.5, 41.0):
        local = {"-3": {"level_m": 12.0}, "-4": {"level_m": local_level}}
        levels = _flight_lake_levels(codes, root, local)
        np.testing.assert_array_equal(levels, [local_level, 20.0, 12.0, local_level, 35.0])
    np.testing.assert_array_equal(root, [20.0, 35.0])
    np.testing.assert_array_equal(_flight_lake_levels(codes[[1, 4]], root, {}), root)
    for invalid in ({}, {"-3": {"level_m": math.nan}}):
        with pytest.raises(ValueError, match="lake/3"):
            _flight_lake_levels(codes[2:3], root, invalid)


def test_cube_pair_rechecks_native_climate_by_area(tmp_path: Path) -> None:
    from dreamulator.map.cube_grid import Tile
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.models import Terrain720m

    planet = _planet_inputs(tmp_path)
    _native_climate(planet)
    path = planet / "terrain/truth.json"
    meta = json.loads(path.read_bytes())
    meta["radius_km"] = 160.0
    path.write_text(json.dumps(meta), encoding="utf-8")
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    assert store.meta["inputs"]["climate_overlap"] == "eac-area-v1"
    pair = CubePair.build(CubeTerrain(store, Terrain720m.SPLINE), [Tile(2, 0, 0)])
    assert CubePair.open(store, pair.revision).read(2).root == store.revision


def test_featured_overview_checks_cube_climate_overlap(tmp_path: Path) -> None:
    import shutil

    from dreamulator.map.manager import MapManager
    from scripts.release.featured_windows import DIRECTORY, package_assets, read_bundle

    planet = _planet_inputs(tmp_path)
    _native_climate(planet)
    parent = build_world_hydrology(planet)
    restored = tmp_path / "release/maps/test"
    shutil.copytree(planet, restored, ignore=shutil.ignore_patterns("refinement"))
    for key, body in package_assets(MapManager(tmp_path), planet, {}, set()):
        target = restored / DIRECTORY / key
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(body)
    windows, products = read_bundle(restored, {})
    assert not windows and set(products) == {f"overview/{parent}.msgpack"}
    manifest = restored / DIRECTORY / "manifest.json"
    data = json.loads(manifest.read_bytes())
    assert data["inputs"]["climate_overlap"] == "eac-area-v1"
    data["inputs"]["climate_overlap"] = "eac-center-v1"
    manifest.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(ValueError, match="Invalid featured window manifest"):
        read_bundle(restored, {})


@pytest.mark.parametrize("name, dtype", [("receiver", "i4"), ("discharge_m3s", "f8")])
def test_large_water_column_preserves_npy_bytes(tmp_path: Path, name: str, dtype: str) -> None:
    from dreamulator.map.water_columns import column_path, read_column, release_pages, write_columns

    size = 258
    values = np.arange(6 * size**2, dtype=dtype).reshape(6, size, size)
    values[..., 0] = -1
    expected = write_columns(tmp_path, {name: values}, native=True)[name]
    path = column_path(tmp_path, name)
    assert path.name.endswith(".shuffle-v1.gz")
    restored = read_column(tmp_path, name, expected, size)
    assert not restored.flags.writeable and restored.tobytes() == values.tobytes()
    mapped = read_column(tmp_path, name, expected, size, regional=True)
    release_pages(mapped)
    assert not mapped.flags.writeable and mapped.tobytes() == values.tobytes()
    np.save(tmp_path / f"{name}.npy", values, allow_pickle=False)
    assert hashlib.sha256((tmp_path / f"{name}.npy").read_bytes()).hexdigest() == expected
    path.write_bytes(path.read_bytes()[:-1])
    with pytest.raises(ValueError, match=name):
        read_column(tmp_path, name, expected, size)


def test_browser_water_columns_use_the_archive_npy_contract(
    planet: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import gzip
    from types import SimpleNamespace

    from dreamulator.map import terrain_pyramid, water_columns

    browser = SimpleNamespace(platform="emscripten")
    monkeypatch.setattr(terrain_pyramid, "sys", browser)
    monkeypatch.setattr(water_columns, "sys", browser)
    _native_heights(planet)
    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    elevation = store.directory / "elevation_m.npy"
    assert hashlib.sha256(elevation.read_bytes()).hexdigest() == store.meta["files"]["elevation_m"]
    values = np.arange(6 * 320**2, dtype="i4").reshape(6, 320, 320)
    columns = {"receiver": values, "discharge_m3s": values.astype(float)}
    hashes = water_columns.write_columns(planet, columns, native=True)
    for name, digest in hashes.items():
        raw = gzip.decompress((planet / f"{name}.npy.gz").read_bytes())
        assert hashlib.sha256(raw).hexdigest() == digest
        assert digest == water_columns.column_digest(columns[name])


def test_regional_columns_fall_back_when_scratch_is_full(monkeypatch: pytest.MonkeyPatch) -> None:
    from dreamulator.map import water_columns

    def unavailable(*args: object) -> None:
        raise OSError("No free space")

    monkeypatch.setattr(water_columns.os, "posix_fallocate", unavailable, raising=False)
    values = water_columns.column_buffer(np.dtype("<i4"), 16, True)
    assert values.base is None and values.shape == (6, 16, 16)


def test_native_cube_build_never_remaps_the_exchange_grid(planet: Path) -> None:
    import gzip
    from unittest.mock import patch

    from dreamulator.map import terrain_pyramid

    values = _native_heights(planet)
    path = planet / "terrain/truth.json"
    meta = json.loads(path.read_bytes())
    ground = planet / "terrain/truth.cube.npy"
    exchange = planet / "terrain/truth.tif"
    exchange.unlink()
    revision = build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    assert not exchange.exists()
    assert store.revision == revision and store.meta["registration"] == "native-eac-v1"
    assert store.meta["pixels_sha256"] == meta["cube"]["sha256"]
    np.testing.assert_array_equal(store.elevation_m, values)
    elevation = store.directory / "elevation_m.npy"
    assert not elevation.exists() and not store.elevation_m.flags.writeable
    np.save(elevation, store.elevation_m, allow_pickle=False)
    assert hashlib.sha256(elevation.read_bytes()).hexdigest() == store.meta["files"]["elevation_m"]
    np.testing.assert_array_equal(TerrainPyramid(planet).elevation_m, store.elevation_m)
    elevation.unlink()
    np.testing.assert_array_equal(TerrainPyramid(planet).elevation_m, store.elevation_m)
    assert not store.water.receiver.flags.writeable
    with patch.object(terrain_pyramid, "read_column", wraps=terrain_pyramid.read_column) as load:
        bodies, spill = TerrainPyramid.siting_columns(planet, revision)
        assert [call.args[1] for call in load.call_args_list] == ["bodies", "lake_outflow_m3s"]
        np.testing.assert_array_equal(bodies, store.water.bodies)
        np.testing.assert_array_equal(spill, store.water.lake_outflow_m3s)
    packed = store.directory / "receiver.npy.gz"
    raw = store.directory / "receiver.npy"
    raw.write_bytes(gzip.decompress(packed.read_bytes()))
    assert hashlib.sha256(raw.read_bytes()).hexdigest() == store.meta["files"]["receiver"]
    packed.unlink()
    mixed = TerrainPyramid.for_preview(planet, revision)
    np.testing.assert_array_equal(mixed.water.receiver, store.water.receiver)
    broken = store.directory / "catchment_km2.npy.gz"
    broken.write_bytes(broken.read_bytes()[:-1])
    with pytest.raises(ValueError, match="catchment_km2"):
        TerrainPyramid.siting_columns(planet, revision)
    with pytest.raises(ValueError, match="catchment_km2"):
        TerrainPyramid.for_preview(planet, revision)
    assert build_world_hydrology(planet) == revision
    assert raw.exists() and not packed.exists()
    assert TerrainPyramid.for_preview(planet, revision).revision == revision
    meta["mountain_surface"] = {"fold_residual_km3": 1.0e-9}
    path.write_text(json.dumps(meta), encoding="utf-8")
    assert TerrainPyramid(planet).revision == build_world_hydrology(planet) == revision
    path.write_text(json.dumps(dict(meta, sea_level_m=20)), encoding="utf-8")
    with pytest.raises(ValueError, match="Stale"):
        TerrainPyramid(planet, revision)
    path.write_text(json.dumps(meta), encoding="utf-8")
    with pytest.raises(ValueError, match="resized"):
        build_world_hydrology(planet, cube_size=128)
    values[2, 3, 4] = 8
    np.save(ground, values, allow_pickle=False)
    with pytest.raises(ValueError, match="Stale"):
        TerrainPyramid(planet, revision)
    with pytest.raises(ValueError, match="Corrupt"):
        build_world_hydrology(planet)
    ground.unlink()
    with pytest.raises(ValueError, match="Missing native cube"):
        build_world_hydrology(planet)


@pytest.fixture
def cube_store(planet: Path) -> TerrainPyramid:
    heights = np.tile(np.arange(512, dtype=np.uint16), (256, 1))
    heights[:, :64] = 0
    path = planet / "terrain/truth.json"
    meta = json.loads(path.read_bytes())
    meta["radius_km"] = 160.0
    meta["sha256"] = truth_pixel_sha256(heights)
    tifffile.imwrite(planet / "terrain/truth.tif", heights)
    path.write_text(json.dumps(meta), encoding="utf-8")
    (planet / "climate/climate_metadata.json").write_text(
        json.dumps({"derived_from_truth": meta["sha256"]}), encoding="utf-8"
    )
    return TerrainPyramid(planet, build_world_hydrology(planet, cube_size=64))


def test_matching_obsolete_root_is_not_current(cube_store: TerrainPyramid, tmp_path: Path) -> None:
    from dreamulator.engine.civilization_water import SCHEMA, with_water_status
    from dreamulator.map.published_terrain import pyramid_root
    from dreamulator.map.window_catalog import revision_dir
    from scripts.release.publish_world_data import _check_release_siting

    root = pyramid_root(cube_store.planet)
    path = tmp_path / "layers/civilization/derived/settlements.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    water = {"schema": SCHEMA, "revision": cube_store.revision}
    doc = {"planet": {"id": "test"}, "inputs": {"hydrology": [water]}}
    path.write_text(json.dumps(doc), encoding="utf-8")
    _check_release_siting(tmp_path, None)
    payload = json.dumps(dict(cube_store.meta, routing="obsolete")).encode()
    revision = hashlib.sha256(payload).hexdigest()
    directory = revision_dir(root, revision)
    directory.mkdir()
    (root / "current").write_text(revision, encoding="utf-8")
    water["revision"] = revision
    path.write_text(json.dumps(doc), encoding="utf-8")
    for contents in (None, b"{}", payload):
        if contents is not None:
            (directory / "manifest.json").write_bytes(contents)
        assert with_water_status(doc, tmp_path, None)["water_update_available"]
        assert "water_update_available" not in doc
        with pytest.raises(ValueError, match="Stale settlement hydrology"):
            _check_release_siting(tmp_path, None)


@pytest.mark.parametrize("native,legacy_mesh", [(False, False), (False, True), (True, False)])
def test_global_water_without_windows(
    cube_store: TerrainPyramid,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    native: bool,
    legacy_mesh: bool,
) -> None:
    import importlib
    import shutil
    from pathlib import Path

    from dreamulator.api_routes import maps
    from dreamulator.map.manager import MapManager
    from dreamulator.map.published_terrain import overview_revision

    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "scripts/release"))
    featured = importlib.import_module("featured_windows")
    export = importlib.import_module("export_static")
    if native:
        _native_heights(cube_store.planet)
        cube_store = TerrainPyramid(cube_store.planet, build_world_hydrology(cube_store.planet))
        assert (cube_store.directory / "catchment_km2.npy.gz").is_file()
        assert not (cube_store.directory / "catchment_km2.npy").exists()
    parent = cube_store.revision
    assert overview_revision(cube_store.planet) == parent
    local, remote = tmp_path / "local", tmp_path / "remote"
    key = f"overview/{parent}.msgpack"
    manager = MapManager(tmp_path)
    monkeypatch.setattr(maps, "_get_map_manager", lambda *_: manager)
    monkeypatch.setattr(manager, "get_map_metadata_result", lambda _: {})
    assert maps.get_map_meta("sample", "test")["water_overview"] == parent
    response = maps.get_published_terrain("sample", "test", key)
    meta: dict[str, object] = {}
    assert not export._export_region_assets(
        manager, "test", local, release=False, pins={}, meta=meta
    )
    assert meta["water_overview"] == parent
    restored = tmp_path / "restored"
    planet = restored / "maps/test"
    shutil.copytree(cube_store.planet, planet, ignore=shutil.ignore_patterns("refinement"))
    for name, body in featured.package_assets(manager, cube_store.planet, {}, set()):
        target = planet / featured.DIRECTORY / name
        target.parent.mkdir(exist_ok=True, parents=True)
        target.write_bytes(body)
    manifest = planet / featured.DIRECTORY / "manifest.json"
    original = manifest.read_bytes()
    data = json.loads(original)
    proof = data.pop("root_manifest")
    manifest.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(ValueError, match="Missing current hydrology"):
        featured.read_bundle(planet, {})
    data["root_manifest"] = proof + " "
    manifest.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(ValueError, match="Corrupt hydrology"):
        featured.read_bundle(planet, {})
    data["root_manifest"] = json.dumps(dict(json.loads(proof), routing="obsolete"))
    data["parent"] = hashlib.sha256(data["root_manifest"].encode()).hexdigest()
    manifest.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(ValueError, match="Stale hydrology"):
        featured.read_bundle(planet, {})
    manifest.write_bytes(original)
    if legacy_mesh:
        data = json.loads(manifest.read_bytes())
        data["inputs"].pop("climate_positions")
        mesh = planet / "mesh/cvt_mesh.msgpack.gz"
        data["inputs"]["mesh_combined"] = "0" * 64
        manifest.write_text(json.dumps(data), encoding="utf-8")
        with pytest.raises(ValueError, match="Invalid featured window manifest"):
            featured.read_bundle(planet, {})
        data["inputs"]["mesh_combined"] = hashlib.sha256(mesh.read_bytes()).hexdigest()
        manifest.write_text(json.dumps(data), encoding="utf-8")
    meta.clear()
    from dreamulator.engine.civilization_water import SCHEMA

    water = {"schema": SCHEMA, "revision": "0" * 64}
    doc = {
        "planet": {"id": "test"},
        "inputs": {"hydrology": [water]},
        "water_update_available": True,
    }
    with pytest.raises(ValueError, match="Stale settlement"):
        export._export_region_assets(
            MapManager(restored), "test", remote, release=True, pins={}, settlements=doc
        )
    assert doc["water_update_available"] and not remote.exists()
    water["revision"] = parent
    assert not export._export_region_assets(
        MapManager(restored), "test", remote, release=True, pins={}, meta=meta, settlements=doc
    )
    assert "water_update_available" not in doc
    assert meta["water_overview"] == parent
    assert response.body == (local / key).read_bytes() == (remote / key).read_bytes()
    assert not (remote / "windows/index.json").exists()
    (planet / featured.DIRECTORY / key).write_bytes(b"bad")
    with pytest.raises(ValueError, match="Corrupt featured product"):
        featured.read_bundle(planet, {})


@pytest.mark.parametrize("missing", ["catchment_km2.npy.gz", "manifest.json"])
def test_incomplete_native_root_has_no_overview(planet: Path, missing: str) -> None:
    from dreamulator.map.published_terrain import overview_revision

    _native_heights(planet)
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    assert overview_revision(planet) == store.revision
    (store.directory / missing).unlink()
    assert overview_revision(planet) is None


def test_featured_cube_release(
    cube_store: TerrainPyramid, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import importlib
    import shutil
    from pathlib import Path

    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.cube_view import window_tiles
    from dreamulator.map.manager import MapManager
    from dreamulator.map.models import Terrain720m, WaterMode

    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "scripts/release"))
    featured = importlib.import_module("featured_windows")
    export = importlib.import_module("export_static")
    terrain = CubeTerrain(cube_store, Terrain720m.SPLINE, water_mode=WaterMode.STRICT)
    pair = CubePair.build(terrain, window_tiles(terrain.grid, "30m", 0, -45, 0.5))
    digest, extra, unselected = [
        cube_store.export_view(
            0,
            -45,
            span,
            tier="30m",
            output=tmp_path / "view.json",
            publish=True,
            pair=pair.revision,
        )
        for span in (0.5, 0.45, 0.4)
    ]
    pins = {digest: (cube_store.revision, pair.revision, "strict")}
    restored = tmp_path / "restored"
    planet = restored / "maps/test"
    shutil.copytree(cube_store.planet, planet, ignore=shutil.ignore_patterns("refinement"))
    bundle = planet / featured.DIRECTORY
    with pytest.raises(ValueError, match="Missing featured"):
        featured.read_bundle(planet, pins)
    for key, body in featured.package_assets(
        MapManager(tmp_path), cube_store.planet, pins, {digest, extra}
    ):
        target = bundle / key
        target.parent.mkdir(exist_ok=True, parents=True)
        assert not target.exists()
        target.write_bytes(body)
    assert len(list((bundle / "overview").glob("*"))) == 1
    assert not (bundle / f"windows/{unselected}.json").exists()
    out = tmp_path / "site"
    (out / "ground").mkdir(parents=True)
    stale = out / f"ground/{unselected}.30m.msgpack"
    stale.write_bytes(b"old")
    from dreamulator.engine.civilization_water import SCHEMA, with_water_revision

    water = {"schema": SCHEMA, "revision": cube_store.revision}
    doc = {
        "planet": {"id": "test"},
        "inputs": {"hydrology": [water]},
        "water_update_available": True,
    }
    assert export._export_region_assets(
        MapManager(restored), "test", out, release=True, pins=pins, settlements=doc
    )
    assert "water_update_available" not in doc
    assert with_water_revision(doc, "other")["water_update_available"]
    assert with_water_revision(doc, None)["water_update_available"]
    assert with_water_revision({}, cube_store.revision)["water_update_available"]
    assert not with_water_revision({}, None)
    water["stale"] = True
    assert with_water_revision(doc, cube_store.revision)["water_update_available"]
    index = (out / "windows/index.json").read_bytes()
    assert set(json.loads(index)["windows"]) == {digest, extra}
    assert not stale.exists()
    assert len(list((out / "ground").glob("*"))) == 6
    assert (out / f"flights/{digest}.msgpack").is_file()
    assert not (out / "manifest.json").exists()
    with pytest.raises(ValueError, match="manifest"):
        featured.read_bundle(planet, {unselected: pins[digest]})
    with pytest.raises(ValueError, match="strict"):
        featured.read_bundle(planet, {digest: (cube_store.revision, "f" * 64, "strict")})
    truth = planet / "terrain/truth.json"
    original = truth.read_bytes()
    truth.write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match="manifest"):
        featured.read_bundle(planet, pins)
    truth.write_bytes(original)
    (bundle / f"flights/{digest}.msgpack").write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="Corrupt"):
        export._export_region_assets(MapManager(restored), "test", out, release=True, pins=pins)
    assert (out / "windows/index.json").read_bytes() == index


def test_cube_sparse_refinement_conserves_rotated_seam_and_corner(
    cube_store: TerrainPyramid,
) -> None:
    from dreamulator.map.cube_grid import Edge, Tile
    from dreamulator.map.cube_refinement import CubeTerrain, aggregate, parent_support, tile_areas
    from dreamulator.map.models import Terrain720m

    first = CubeTerrain(cube_store, Terrain720m.SPLINE)
    second = CubeTerrain(cube_store, Terrain720m.SPLINE)
    grid = first.grid
    for depth in (2, 3, 4):
        tile = Tile(depth, grid.level(depth).count, 0)
        other, edge = grid.neighbour(tile, Edge.NORTH)
        assert edge == Edge.EAST
        second.build(other)
        for part in (tile, other):
            values = first.build(part)
            np.testing.assert_array_equal(values, second.build(part))
            assert not values.flags.writeable
            parent = first.sample(depth - 1, parent_support(grid, part, 0))
            means = aggregate(values, tile_areas(grid, part), grid.level(depth).ratio)
            np.testing.assert_allclose(means, parent, rtol=0, atol=1e-10)
    with pytest.raises(ValueError, match="10m"):
        first.build(Tile(5, 0, 0))


def test_cube_transition_promotes_to_core_and_conserves_area(
    cube_store: TerrainPyramid, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map.cube_grid import Tile
    from dreamulator.map.cube_refinement import CubeTerrain, aggregate, parent_support, tile_areas
    from dreamulator.map.models import Terrain720m

    terrain = CubeTerrain(cube_store, Terrain720m.VALLEYS)
    core, corner = Tile(2, 2, 2), Tile(2, 1, 1)
    grid = terrain.grid
    factor = grid.level(2).ratio
    spline = CubeTerrain(cube_store, Terrain720m.SPLINE)

    def candidate(tile: Tile, ratio: int) -> np.ndarray:
        base = spline.build(tile)
        return base + np.arange(base.shape[1]) % ratio

    monkeypatch.setattr(terrain, "_blend", candidate)
    terrain.cover([core])
    original = terrain.build(core)
    partial = terrain.build(corner)
    baseline = spline.build(corner)
    assert abs(partial[-1, -1] - baseline[-1, -1]) > 1
    assert abs(partial[0, 0] - baseline[0, 0]) < 0.01
    areas = tile_areas(grid, corner)
    expected = terrain.root.ravel()[parent_support(grid, corner, 0)]
    np.testing.assert_allclose(aggregate(partial, areas, factor), expected, atol=1e-10, rtol=0)
    terrain.cover([corner, core])
    np.testing.assert_array_equal(terrain.build(core), original)
    assert not np.array_equal(terrain.build(corner), partial)
    assert abs(terrain.build(corner)[0, 0] - baseline[0, 0]) > 1


def test_sparse_inland_water_uses_only_direct_parent_and_counts_once(
    cube_store: TerrainPyramid,
) -> None:
    from dreamulator.map.cube_drainage import route_tiles, water_coverage
    from dreamulator.map.cube_grid import Edge, Tile
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.models import Terrain720m, WaterMode

    terrain = CubeTerrain(cube_store, Terrain720m.SPLINE, water_mode=WaterMode.STRICT)
    grid = terrain.grid
    core = Tile(4, 0, grid.level(4).count // 2)
    other, _ = grid.neighbour(core, Edge.WEST)
    coverage = water_coverage(grid, [core, other])
    assert len(coverage[4]) == 2
    parent = None
    for depth, parts in coverage.items():
        result = route_tiles(terrain, parts, parent)
        repeat = route_tiles(terrain, [*reversed(parts), parts[0]], parent)
        np.testing.assert_array_equal(result.discharge_m3s, repeat.discharge_m3s)
        np.testing.assert_array_equal(result.catchment_km2, repeat.catchment_km2)
        assert abs(result.audit["area_residual_km2"]) < 1e-7
        assert np.all(result.catchment_km2 > 0)
        assert abs(result.ledger()["residual_m3s"]) < 1e-9
        assert result.runoff_m3s.sum() > 0
        assert np.array_equal(result.receiver < 0, result.outside_parent >= 0)
        faces = result.pixels // grid.level(depth).size ** 2
        assert np.any((result.receiver >= 0) & (faces != faces[result.receiver]))
        parent = result
    with pytest.raises(ValueError, match="direct coarser"):
        route_tiles(terrain, [core])
    with pytest.raises(ValueError, match="Mismatched"):
        route_tiles(terrain, [core], parent)


def test_cube_trial_cli_is_explicit_and_never_an_accepted_pair(
    cube_store: TerrainPyramid, tmp_path: Path
) -> None:
    from typer.testing import CliRunner

    from dreamulator.cli import app

    target = tmp_path / "trial"
    args = [
        "region",
        "hydrology-refine",
        tmp_path.name,
        "--data-dir",
        str(tmp_path.parent),
        "--revision",
        cube_store.revision,
        "--tier",
        "720m",
        "--terrain-720m",
        "spline",
        "--trial-output",
        str(target),
    ]
    runner = CliRunner()
    for invalid in (
        [],
        ["--tile", "2,0,1", "--window", "0", "-45", "1"],
        ["--window", "91", "-45", "1"],
        ["--tile", "3,0,1"],
        ["--tile", "2,0"],
        ["--tile", "2,0,1", "--terrain-90m", "td"],
    ):
        assert runner.invoke(app, [*args, *invalid]).exit_code != 0
        assert not target.exists()
    result = runner.invoke(app, [*args, "--tile", "2,0,1"])
    assert result.exit_code == 0, result.output
    report = json.loads((target / "trial.json").read_bytes())
    assert report == json.loads(result.output)
    assert report["state"] == "trial" and report["root"] == cube_store.revision
    assert report["water_mode"] == "simple" and report["strict_verified"] is False
    assert not (cube_store.directory / "pairs").exists()
    with np.load(target / "depth-2.npz", allow_pickle=False) as arrays:
        assert np.isfinite(arrays["ground_m"]).all()
        assert len(arrays["pixels"]) == report["levels"][0]["pixels"]
    assert runner.invoke(app, [*args, "--tile", "2,0,1"]).exit_code != 0


def test_cube_cli_window_extends_and_exports_with_identical_footprint(
    cube_store: TerrainPyramid, tmp_path: Path
) -> None:
    from typer.testing import CliRunner

    from dreamulator.cli import app

    runner = CliRunner()
    args = [
        "region",
        "hydrology-refine",
        tmp_path.name,
        "--data-dir",
        str(tmp_path.parent),
        "--revision",
        cube_store.revision,
        "--window",
        "0",
        "-45",
        "0.5",
    ]
    base = runner.invoke(app, [*args, "--tier", "720m", "--terrain-720m", "spline"])
    assert base.exit_code == 0, base.output
    refined = runner.invoke(app, [*args, "--tier", "30m", "--parent", base.output.strip()])
    assert refined.exit_code == 0, refined.output
    view = cube_store.around(0, -45, 0.5, tier="30m", pair=refined.output.strip())
    assert view["tier"] == "30m" and view["fallback"] is None
    assert view["water_mode"] == "simple" and view["strict_verified"] is False
    assert (
        runner.invoke(
            app,
            [*args, "--tier", "30m", "--parent", base.output.strip(), "--water-mode", "display"],
        ).exit_code
        != 0
    )
    assert len(view["tiles"]) >= 2


@pytest.mark.parametrize("water_mode", ["strict", "display", "simple"])
def test_city_reads_pinned_cube_window(
    cube_store: TerrainPyramid, tmp_path: Path, water_mode: str
) -> None:
    from dreamulator.city.frame import WindowRef
    from dreamulator.city.joint import city_window_inputs
    from dreamulator.city.plan import build_city_plan
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.cube_view import window_tiles
    from dreamulator.map.models import Terrain720m, WaterMode

    mode = WaterMode(water_mode)
    display = mode != WaterMode.STRICT
    preview_only = mode == WaterMode.DISPLAY
    terrain = CubeTerrain(cube_store, Terrain720m.SPLINE, water_mode=mode)
    lon = -136 if display else -45
    span = 2 if display else 0.5
    tiles = window_tiles(terrain.grid, "30m", 0, lon, span)
    pair = CubePair.build(terrain, tiles)
    output = tmp_path / "city.json"
    digest = cube_store.export_view(
        0, lon, span, tier="30m", output=output, publish=True, pair=pair.revision
    )
    planet = cube_store.planet
    if preview_only:
        with pytest.raises(ValueError, match="simple or strict water"):
            build_city_plan(planet, {}, window=digest)
    frame, water = city_window_inputs(
        planet, digest, local_preview=preview_only, clearance_margin_m=20
    )
    assert isinstance(frame.ref, WindowRef)
    assert frame.ref.pair == pair.revision and frame.ref.parent == cube_store.revision
    assert frame.tile_sha256 == digest
    assert frame.ref.state == ("display" if display else "accepted")
    assert frame.ref.water_mode == water_mode
    np.testing.assert_allclose(frame.px_to_latlon(*frame.latlon_to_px(0, lon)), (0, lon), atol=1e-8)
    raster = project_view(json.loads(output.read_bytes()), frame.width, frame.height)
    np.testing.assert_array_equal(frame.elevation_m, raster["elevation_m"])
    np.testing.assert_array_equal(water.discharge_m3s, raster["discharge_m3s"])
    np.testing.assert_array_equal(water.ocean_mask(frame), raster["ocean"])
    np.testing.assert_array_equal(water.region.lakes, raster["lakes"])
    np.testing.assert_array_equal(water.region.channels, raster["channels"])
    settlement = {
        "id": "civ/settlement/example",
        "tier": "city",
        "population": 10000,
        "site": {"lat": 10, "lon": lon},
    }
    with pytest.raises(ValueError, match="outside"):
        build_city_plan(planet, settlement, window=digest, local_preview=preview_only)
    coarse = cube_store.export_view(0, lon, span, tier="truth", output=output, publish=True)
    with pytest.raises(ValueError, match="30m"):
        build_city_plan(planet, settlement, window=coarse, local_preview=True)
    (cube_store.directory / "windows" / f"{digest}.json").write_bytes(output.read_bytes())
    with pytest.raises(ValueError, match="Corrupt registered window"):
        build_city_plan(planet, settlement, window=digest, local_preview=True)


def test_cube_returns_are_not_new_imports_and_update_external_flow() -> None:
    from dreamulator.map.cube_drainage import _external_share, _monthly_route, exterior_paths
    from dreamulator.map.cube_water_audit import FlowGraph

    receiver = np.array([3, 3, -1, 4, 2])
    bodies = np.array([0, 0, -1, 0, 0])
    returning, terminal = exterior_paths(np.array([3, 3, 2]), np.array([4]), receiver, bodies)
    np.testing.assert_array_equal(returning, [0, 0, -1])
    np.testing.assert_array_equal(terminal, [0, 0, -1])
    area = _external_share(np.array([30.0]), np.array([10.0, 15.0, 50.0]), returning)
    np.testing.assert_array_equal(area, [5.0])
    months = np.arange(1.0, 13.0)
    previous = np.array([3, 4, 11, 7, 10])[:, None] * months
    runoff = np.array([1, 2, 1, 4])[:, None] * months
    local = np.array([-1, -1, -1, 2])
    outlets = np.arange(3)
    inlets = np.array([2])
    monthly, imports, audit = _monthly_route(
        local,
        runoff,
        inlets,
        previous[[4]],
        outlets,
        previous[:3],
        returning,
        np.array([2, 2, -1, -1]),
    )
    np.testing.assert_array_equal(imports, [0, 0, 3 * months.mean(), 0])
    np.testing.assert_array_equal(monthly[2], previous[2])
    assert audit["return_paths"] == 2
    assert not any(audit["monthly_residual_m3s"])
    original = FlowGraph.connect(receiver, previous, np.zeros(5, bool), np.array([-1]))
    updated, _, delta = original.refine(
        np.arange(5) < 3, np.array([0, 1, 2, 1]), local, monthly, inlets, outlets
    )
    np.testing.assert_array_equal(delta, np.tile(-4 * months, (2, 1)))
    np.testing.assert_array_equal(updated.monthly[-1], 6 * months)
    with pytest.raises(ValueError, match="cyclic"):
        exterior_paths(np.array([0]), np.array([], int), np.array([1, 0]), np.zeros(2))


def test_cube_edges_combine_same_direction_but_not_reverse_or_point_contacts() -> None:
    from dreamulator.map.cube_grid import CubeGrid
    from dreamulator.map.cube_water_audit import FlowGraph, _groups

    grid = CubeGrid.plan(6371)
    count = grid.level(1).count
    tiles = np.array([0, 0, count, count, 0, count + 1])
    graph = FlowGraph.connect(
        np.array([2, 3, 4, -1, 5, -1]), np.ones((6, 12)), np.zeros(6, bool), np.array([-1, -1])
    )
    sections = _groups(graph, tiles, grid, 1)
    assert set(sections) == {(0, count, -1), (count, 0, -1)}
    np.testing.assert_array_equal(sections[0, count, -1], [0, 1])
    np.testing.assert_array_equal(sections[count, 0, -1], [2])


def test_cube_short_returns_preserve_monthly_inflows_and_ignore_remote_paths() -> None:
    from dreamulator.map.cube_water_audit import FlowGraph, _short_returns
    from dreamulator.map.river_routing import accumulate

    links = np.array([2, 2, 3, 4, 5, -1])
    order = accumulate(links, np.ones(len(links), np.int64))
    tiles = np.array([0, 0, 1, 1, 0, 1])
    local = np.arange(1, 13, dtype=float)
    monthly = np.stack([local, 2 * local, 3 * local, 3 * local + 1, 3 * local + 1, 3 * local + 1])
    graph = FlowGraph.connect(links, monthly, np.zeros(6, bool), np.array([-1]))
    pixels = np.array([0, 10, 1, 11, 20, 21])

    def paired(limit: int) -> np.ndarray:
        return _short_returns(graph, tiles, np.array([4, 3, 1, 0]), order, pixels, 10, limit)

    np.testing.assert_array_equal(paired(2), 3 * local + 1)
    graph.virtual[4] = True
    np.testing.assert_array_equal(paired(2), 3 * local)
    np.testing.assert_array_equal(paired(1), np.zeros(12))
    pixels[3] = pixels[2]
    np.testing.assert_array_equal(paired(1), 3 * local)
    graph.virtual[2] = True
    np.testing.assert_array_equal(paired(4), np.zeros(12))
    graph.virtual[2] = False
    tiles[3] = 2
    np.testing.assert_array_equal(paired(4), np.zeros(12))


@pytest.mark.parametrize("change", ["bend", "opposite", "seasonal", "cutoff"])
def test_cube_rechecks_both_directions_of_the_same_river_bend(change: str) -> None:
    from dreamulator.map.cube_grid import CubeGrid
    from dreamulator.map.cube_water_audit import FlowGraph, compare_flows

    grid = CubeGrid.plan(6371)
    level = grid.level(3)
    start = level.edges[1] - 1
    ids = start + np.array([0, 1, 0, 1, 1, 0]) + level.size * np.array([0, 0, 1, 1, 2, 2])
    reverse = 0.1 if change == "cutoff" else 2.0
    original = np.repeat(np.array([[20, 20, 20, 20, reverse, reverse]]).T, 12, axis=1)
    monthly = original.copy()
    monthly[1:3] = 0
    if change == "opposite":
        monthly[[0, 3, 4, 5]] -= 2
    elif change == "seasonal":
        monthly[[0, 3]] += np.tile([-1, 1], 6)
    elif change == "cutoff":
        monthly[[4, 5]] = 0
    links = np.array([1, 2, 3, -1, 5, -1])
    direct = np.array([3, 3, 0, -1, 5, -1])
    if change in ("opposite", "cutoff"):
        direct[4] = 3
    terminals = np.array([-1, -1])
    reference = FlowGraph.connect(links, original, np.zeros(6, bool), terminals)
    candidate = FlowGraph.connect(direct, monthly, np.zeros(6, bool), terminals)
    report = compare_flows(
        grid,
        4,
        ids,
        np.arange(6),
        reference,
        candidate,
        candidate.sources(),
        np.zeros(6),
        np.array([3, 5]),
        np.array([3, 5]),
        np.full(6, 100.0),
    )
    forward, backward = report["crossings"]
    assert not forward["raw_passed"] and not backward["raw_passed"]
    assert forward["through"]["reference_m3s"] == 20
    assert backward["through"]["reference_m3s"] == pytest.approx(reverse)
    assert all(item["through"]["passed"] for item in report["crossings"]) == (change == "bend")
    assert report["passed"] == (change == "bend")


def test_cube_edge_includes_unaffected_parallel_reaches() -> None:
    from dreamulator.map.cube_drainage import _complete_edges
    from dreamulator.map.cube_grid import CubeGrid

    grid = CubeGrid.plan(6371, 64)
    size = grid.level(1).size
    starts = np.array([size // 2 - 1, size * 10 + size // 2 - 1])
    receiver = np.full(6 * size**2, -1, dtype=np.int64)
    receiver[starts] = starts + 1
    frame = _complete_edges(grid, 1, np.array([starts[0], starts[0] + 1]), receiver, None)
    np.testing.assert_array_equal(frame, np.sort(np.r_[starts, starts + 1]))


def test_cube_edge_requires_one_registered_donor_then_counts_all_parallel_flow() -> None:
    from dreamulator.map.cube_grid import CubeGrid
    from dreamulator.map.cube_water_audit import FlowGraph, compare_flows

    grid = CubeGrid.plan(6371)
    level = grid.level(3)
    start = level.edges[1] - 1
    ids = np.array([start, start + level.size, start + 1])
    flux = np.array([1.0, 0.05, 1.05])
    graph = FlowGraph.connect(
        np.array([2, 2, -1]), np.tile(flux[:, None], (1, 12)), np.zeros(3, bool), np.array([-1])
    )

    def sections(area: float) -> list[dict]:
        result = compare_flows(
            grid,
            4,
            ids,
            np.arange(3),
            graph,
            graph,
            np.array([1.0, 0.05, 0.0]),
            np.zeros(3),
            np.array([2]),
            np.array([2]),
            np.array([area, 100, area + 100]),
        )
        return result["crossings"]

    assert not sections(1.0)
    assert sections(20.0)[0]["reference_m3s"] == pytest.approx(1.05)


def test_cube_divide_uses_parent_bodies_and_preserves_fixed_ground() -> None:
    from dreamulator.map.cube_valleys import ValleyFloor

    pixels = np.arange(15)
    groups = pixels // 5
    ground = 100.0 + pixels.astype(float)
    areas = 1.0 + pixels / 10
    fixed = (pixels == 0) | (pixels >= 10)
    bodies = np.where(groups == 1, -2, -1)
    neighbours = pixels[:, None] + np.arange(-1, 2)
    neighbours[-1, -1] = -1
    floor = ValleyFloor(neighbours, groups, areas, fixed, bodies, groups, 5)
    candidate = floor._divide(ground)
    assert candidate is not None
    assert candidate[4] > ground[4] and candidate[5] > ground[5]
    np.testing.assert_array_equal(candidate[fixed], ground[fixed])
    change = candidate - ground
    np.testing.assert_allclose(np.bincount(groups, areas * change), 0, atol=1e-12)
    assert np.all(abs(change) <= floor._relief(ground)[groups] + 1e-12)
    assert floor._divide(np.full_like(ground, 100.0)) is None
    bodies[:] = -1
    assert floor._divide(ground) is None


def test_cube_valley_cut_is_bounded_conservative_and_requires_revalidation() -> None:
    from types import SimpleNamespace

    from dreamulator.map.cube_valleys import ValleyFloor

    ground = np.array([10.0, 10.5, 8.0, 15.0, 22.0, 14.0])
    links = np.array([5, 2, -1, 1, 3, 2])
    reach = SimpleNamespace(
        ground_m=ground,
        filled_m=ground,
        receiver=links,
        receiving_body=np.array([0, 0, -1, 0, 0, 0]),
        return_index=np.full(6, -1),
        discharge_m3s=np.array([20, 0, 20, 0, 0, 20]),
    )
    areas = np.arange(1.0, 7.0)
    fixed = np.array([False, False, False, False, True, False])
    floor = ValleyFloor(
        np.array([[1, 5], [0, 2], [1, 5], [1, 4], [3, -1], [0, 2]]),
        np.array([0, 0, 0, 0, 0, 1]),
        areas,
        fixed,
        np.full(6, -1),
        np.array([0, 0, 0, 0, 0, 1]),
        5,
    )
    attempts = []

    def reroute(surface: np.ndarray) -> SimpleNamespace:
        attempts.append(surface)
        return SimpleNamespace(audit={"passed": len(attempts) == 2}, ground_m=surface)

    assert floor.fit(reach, reroute) is reach
    accepted = floor.fit(reach, reroute)
    assert accepted.ground_m[1] < accepted.ground_m[0] < ground[0]
    assert accepted.ground_m[3] > ground[3]
    np.testing.assert_array_equal(accepted.ground_m[4:], ground[4:])
    assert areas @ (accepted.ground_m - ground) == pytest.approx(0, abs=1e-12)
    fixed[1] = True
    assert floor.fit(reach, reroute) is reach
    fixed[1] = False
    ground[1] = 500.0
    assert floor.fit(reach, reroute) is reach
    assert len(attempts) == 2


@pytest.mark.parametrize(
    ("reference", "candidate", "body", "passed"),
    [
        (0.38, 0.26, -1, True),
        (0.12, 0, -1, False),
        (31.5, 31.35, -1, True),
        (1000, 994, -1, False),
        (1000, 1000, -2, False),
    ],
)
def test_cube_crossing_preserves_direction_body_and_monthly_budget(
    reference: float,
    candidate: float,
    body: int,
    passed: bool,
) -> None:
    from dreamulator.map.cube_grid import CubeGrid
    from dreamulator.map.cube_water_audit import FlowGraph, compare_flows

    grid = CubeGrid.plan(6371)
    level = grid.level(3)
    start = level.edges[1] - 1
    ids = np.array([start, start + level.size, start + 1])

    def graph(links: list[int], discharge: float, destination: int) -> FlowGraph:
        monthly = np.repeat(np.array([[reference], [candidate], [discharge]], float), 12, axis=1)
        return FlowGraph.connect(
            np.array(links), monthly, np.zeros(3, bool), np.array([-1, destination])
        )

    report = compare_flows(
        grid,
        4,
        ids,
        np.arange(3),
        graph([2, -1, -1], reference, -1),
        graph([-1, 2, -1], candidate, body),
        np.array([reference, candidate, 0]),
        np.zeros(3),
        np.array([1, 2]),
        np.array([0, 2]),
        np.full(3, 100.0),
    )
    assert report["passed"] is passed
    assert report["crossings"][0]["lost_m3s"] == pytest.approx(reference)
    if body != -1:
        assert report["redirected"][0]["diagnostic_only"]
        assert not report["crossings"][0]["passed"]


@pytest.mark.parametrize(
    ("depth", "relative_allowance", "body_floor"), [(2, 30.0, 5.0), (3, 10.0, 0.1), (4, 5.0, 0.01)]
)
def test_cube_flow_limits_follow_child_tier(
    depth: int, relative_allowance: float, body_floor: float
) -> None:
    from dreamulator.map.cube_grid import CubeGrid
    from dreamulator.map.cube_snapshot import TIERS
    from dreamulator.map.cube_water_audit import FlowGraph, compare_flows, flow_allowance_m3s
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    tier = TIERS[depth - 1]
    assert flow_allowance_m3s(tier, 0.05) == pytest.approx(body_floor)
    assert flow_allowance_m3s(tier, 0.05, crossing=True) == pytest.approx(
        max(body_floor, 0.1 * CHANNEL_Q_M3S)
    )
    grid = CubeGrid.plan(6371)
    start = grid.level(depth - 1).edges[1] - 1
    ids = np.array([start, start + 1])
    outlet = np.array([1])

    def graph(delta: float) -> FlowGraph:
        monthly = np.full((2, 12), 1000.0) + np.tile([-delta, delta], 6)
        return FlowGraph.connect(np.array([1, -1]), monthly, np.zeros(2, bool), np.array([-1]))

    for delta, passed in ((relative_allowance, True), (relative_allowance + 0.01, False)):
        report = compare_flows(
            grid,
            depth,
            ids,
            np.arange(2),
            graph(0),
            graph(delta),
            np.array([1000.0, 0.0]),
            np.zeros(2),
            outlet,
            outlet,
            np.full(2, 1e6),
        )
        for key in ("crossings", "bodies"):
            (item,) = report[key]
            assert item["allowance_m3s"] == pytest.approx(relative_allowance)
            assert item["passed"] is passed


@pytest.mark.parametrize("depth", [2, 3, 4])
@pytest.mark.parametrize("external", [False, True])
def test_cube_local_divide_shift_is_diagnostic_but_imports_are_protected(
    depth: int, external: bool
) -> None:
    from dreamulator.map.cube_grid import CubeGrid
    from dreamulator.map.cube_snapshot import TIERS
    from dreamulator.map.cube_water_audit import FlowGraph, compare_flows
    from dreamulator.map.world_hydrology import RIVER_Q_M3S

    def graph(destinations: list[int]) -> FlowGraph:
        return FlowGraph.connect(
            np.array([-1, -1]), np.full((2, 12), 10.0), np.zeros(2, bool), np.array(destinations)
        )

    ids = np.arange(2)
    amount = np.full(2, 10.0)
    report = compare_flows(
        CubeGrid.plan(6371),
        depth,
        ids,
        ids,
        graph([-1, -2]),
        graph([-2, -1]),
        np.zeros(2) if external else amount,
        amount if external else np.zeros(2),
        ids,
        ids,
        np.full(2, 100.0),
    )
    assert all(item["passed"] for item in report["bodies"])
    (movement,) = report["redirected"]
    assert movement["allowance_m3s"] == pytest.approx(max(RIVER_Q_M3S[TIERS[depth - 1]], 0.1))
    assert movement["moved_m3s"] == 20.0 > movement["allowance_m3s"]
    assert movement["diagnostic_only"] is not external
    assert movement["passed"] is not external
    assert report["passed"] is not external


@pytest.mark.parametrize(("sign", "belt"), [(1, "mid_n"), (-1, "mid_s")])
@pytest.mark.parametrize("tier", ["90m", "30m"])
def test_td_blends_belts_by_position_on_both_grids(
    cube_store: TerrainPyramid,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    sign: int,
    belt: str,
    tier: str,
) -> None:
    from dreamulator.map import native_td

    prepared = []

    def prepare(self, chart):
        prepared.append(chart.chart_id)
        return {"height": chart.chart_id}

    def sample(self, chart, lat, lon, **kwargs):
        assert chart.padded_lat_min_deg <= lat.min() <= lat.max() <= chart.padded_lat_max_deg
        offset = 100 if chart.chart_id == "eq" else 200
        return np.asarray(np.broadcast_arrays(lat, lon)[1] + offset, dtype=np.float32), 1, 2

    monkeypatch.setattr(native_td, "make_td_tile_provider", lambda *args, **kwargs: None)
    monkeypatch.setattr(native_td.TDField, "_prepare", prepare)
    monkeypatch.setattr(native_td.RefinementStore, "_sample_chart_window", sample)
    field = native_td.TDField(cube_store, tier, None, tmp_path)
    lat = sign * np.array([22.0, 24.0, 25.0, 26.0, 28.0])[:, None]
    lon = np.array([[2.0, 3.0]])
    donor, record = field.sample(lat, lon)
    assert donor.dtype == np.float32
    np.testing.assert_array_equal(donor[[0, 2, 4], 0], [102, 152, 202])
    assert np.all(np.diff(donor, axis=0) > 0)
    assert record["chart"] == f"eq+{belt}" and record["tiles"] == 6
    assert record["conditioning"] == {"eq.height": "eq", f"{belt}.height": belt}
    rows = np.array([[0, 1], [2, 1]])
    subset, _ = field.sample(lat[rows, 0], np.broadcast_to(lon, rows.shape))
    np.testing.assert_array_equal(subset, donor[rows, [0, 1]])
    single, record = field.sample(sign * np.array([[49.99]]), lon)
    np.testing.assert_array_equal(single, lon + 200)
    assert record["chart"] == belt and record["conditioning"] == {"height": belt}
    assert record["tiles"] == 3 and prepared == ["eq", belt]
    with pytest.raises(ValueError, match="nonpolar"):
        field.sample(sign * np.array([[49.0, 50.0]]), lon)
    with pytest.raises(ValueError, match="date-line"):
        field.sample(lat, np.array([[-179.0, 179.0]]))


def test_parent_flow_weights_and_block_overlap(cube_store: TerrainPyramid, tmp_path: Path) -> None:
    from dreamulator.map import parent_flow, parent_flow_worker

    parent_flow_worker.verify(parent_flow_worker.WEIGHTS, parent_flow_worker.FLOW_HASH)
    with np.load(parent_flow_worker.WEIGHTS, allow_pickle=False) as data:
        assert data["0.weight"].shape == (48, 11, 3, 3)
        assert data["8.weight"].shape == (4, 48, 3, 3)
        assert all(np.isfinite(data[name]).all() for name in data)
    with pytest.raises(ValueError, match="weights"):
        parent_flow_worker.verify(parent_flow_worker.WEIGHTS, "invalid")
    field = parent_flow.ParentField(cube_store, "90m", None, tmp_path)
    chart = field.grid.chart("eq")
    axis = np.array([-64.5, -32, 0, 64, 700, 768, 800.5, 832])
    weights = dict(parent_flow.blocks(chart, axis[:, None], axis[None, :]))
    np.testing.assert_allclose(sum(weights.values()), 1, atol=1e-12)
    assert weights["eq", -256, -256][2, 2] == 0.25
    assert weights["eq", -256, -256][3, 4] == 1


def test_parent_flow_worker_streams_ready_blocks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from contextlib import nullcontext
    from types import SimpleNamespace
    from unittest.mock import Mock

    from dreamulator.map import parent_flow_worker

    (tmp_path / "jobs.json").write_text('{"recipe": {"seed": 42}}', encoding="utf-8")
    runtime = SimpleNamespace(set_num_threads=Mock(), no_grad=nullcontext)
    factory = Mock()
    factory.return_value.predict.side_effect = lambda source, top, left: source + top - left

    def origins():
        np.save(tmp_path / "source-0.npy", np.array([[1.0]]))
        yield "[10, 5]\n"
        assert np.load(tmp_path / "result-0.npy").item() == 6.0
        np.save(tmp_path / "source-1.npy", np.array([[7.0]]))
        yield "[-3, 2]\n"

    monkeypatch.setattr(parent_flow_worker, "import_module", lambda name: runtime)
    monkeypatch.setattr(parent_flow_worker, "ParentFlow", factory)
    monkeypatch.setattr(parent_flow_worker.sys, "stdin", origins())
    parent_flow_worker.run(tmp_path)
    factory.assert_called_once_with({"seed": 42})
    assert np.load(tmp_path / "result-1.npy").item() == 2.0


def test_cube_td_recipe_selection(cube_store: TerrainPyramid, tmp_path: Path) -> None:
    from types import SimpleNamespace

    from dreamulator.map import native_td, parent_flow
    from dreamulator.map.cube_grid import CubeGrid

    def select(base=None):
        return native_td.TDField.for_cube(cube_store, "90m", None, tmp_path, base)

    assert isinstance(select(), parent_flow.ParentField)
    record = native_td.model_identity("90m")
    old = SimpleNamespace(manifest={"levels": [{"depth": 3, "td": [record]}]})
    assert select(old).identity == record
    record["generator"] = "unknown"
    with pytest.raises(ValueError, match="recipe"):
        select(old)
    cube_store.grid = CubeGrid.plan(6817, 2560)
    assert cube_store.grid.level(3).ratio == 9
    assert select().identity == native_td.model_identity("90m")


@pytest.mark.parametrize("legacy", [False, True])
def test_cube_td_cli_reuses_model_blocks_and_pins_recipe(
    cube_store: TerrainPyramid, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, legacy: bool
) -> None:
    from scipy.spatial import cKDTree
    from typer.testing import CliRunner

    from dreamulator.cli import app
    from dreamulator.map import native_e3, native_td, parent_flow, parent_flow_worker
    from dreamulator.map.cube_pair import CubePair

    calls = []

    def predict_parent(checkout, folder, recipe, origins):
        assert recipe["flow_sha256"] == parent_flow_worker.FLOW_HASH
        for index, origin in enumerate(origins):
            source = np.load(folder / f"source-{index}.npy", allow_pickle=False)
            assert source.shape == (parent_flow.SIDE, parent_flow.SIDE)
            assert np.isfinite(source).all() and np.ptp(source) > 0
            calls.append(("90m", *origin))
            np.save(folder / f"result-{index}.npy", source)

    monkeypatch.setattr(parent_flow, "run_worker", predict_parent)
    monkeypatch.setattr(parent_flow, "STRIDE", 256)
    monkeypatch.setattr(parent_flow, "MARGIN", 64)
    monkeypatch.setattr(parent_flow, "SIDE", 384)

    def provider(*args, tier_id, **kwargs):
        def predict(chart, row, col, top, left, bottom, right):
            calls.append((tier_id, chart.chart_id, row, col))
            return np.zeros(((bottom - top) * 256, (right - left) * 256), dtype=np.float32), {}

        return predict

    monkeypatch.setattr(native_td, "make_td_tile_provider", provider)
    climate = (cKDTree([[1, 0, 0]]), *(np.zeros(1) for _ in range(4)), "hash")
    monkeypatch.setattr(native_td, "_load_climate_cells", lambda planet: climate)
    monkeypatch.setattr(
        native_td, "_load_truth_elevation", lambda planet: pytest.fail("projection")
    )
    runner = CliRunner()
    args = [
        "region",
        "hydrology-refine",
        tmp_path.name,
        "--data-dir",
        str(tmp_path.parent),
        "--revision",
        cube_store.revision,
        "--window",
        "0",
        "-45",
        "0.5",
    ]
    base = runner.invoke(
        app, [*args, "--tier", "90m", "--terrain-720m", "spline", "--terrain-90m", "td"]
    )
    assert base.exit_code == 0, base.output
    assert calls and len(calls) == len(set(calls)) and {call[0] for call in calls} == {"90m"}
    monkeypatch.setattr(parent_flow, "run_worker", lambda *args: pytest.fail("recomputed parent"))
    parent = [*args, "--parent", base.output.strip(), "--tier", "30m"]
    assert runner.invoke(app, [*parent, "--terrain-90m", "spline"]).exit_code != 0
    with monkeypatch.context() as historical:
        if legacy:
            resolve = native_td.cube_generator
            historical.setattr(
                native_td,
                "cube_generator",
                lambda grid, tier, base: (
                    native_td.GENERATOR if tier == "30m" else resolve(grid, tier, base)
                ),
            )
        refined = runner.invoke(app, [*parent, "--terrain-30m", "td"])
    assert refined.exit_code == 0, refined.output
    pair = CubePair.open(cube_store, refined.output.strip())
    assert {call[0] for call in calls} == ({"90m", "30m"} if legacy else {"90m"})
    for record in pair.manifest["levels"][1]["td"]:
        assert record["generator"] == parent_flow.ParentField.GENERATOR
        assert len(record["conditioning"]) == record["tiles"]
    for level, tier in zip(pair.manifest["levels"][1:], ("90m", "30m"), strict=True):
        assert len(level["td"]) == len(level["tiles"])
        if tier == "30m" and not legacy:
            assert all(
                record["model_revision"] == native_e3.REVISION
                and record["generator"] == native_e3.E3Field.GENERATOR
                and record["parent_sha256"]
                and record["detail_sha256"]
                for record in level["td"]
            )
            continue
        assert all(
            record["model_revision"] == native_td.model_identity(tier)["model_revision"]
            for record in level["td"]
        )
    monkeypatch.setattr(
        native_td,
        "make_td_tile_provider",
        lambda *args, **kwargs: pytest.fail("unexpected inference"),
    )
    rerun = runner.invoke(app, [*args, "--tier", "30m", "--parent", pair.revision])
    assert rerun.output.strip() == pair.revision


def test_e3_frozen_support_and_integrity(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from dreamulator.map import native_e3

    params = native_e3.load_weights()
    parent = np.random.default_rng(42).normal(600, 12, (80, 96))

    def predict(surface):
        return native_e3.predict(surface, np.full((80, 3), 1 / 3), np.array([85.0, 93.0]), params)

    delta = predict(parent)
    np.testing.assert_array_equal(predict(-parent), -delta)
    np.testing.assert_allclose(delta.reshape(80, 3, 96, 3).mean((1, 3)), 0, atol=1e-5)
    np.testing.assert_array_equal(delta[:, 96:144], predict(parent[:, :80])[:, 96:144])
    np.testing.assert_array_equal(predict(np.full_like(parent, 12)), 0)
    path = tmp_path / "e3.npz"
    monkeypatch.setattr(native_e3, "WEIGHTS", path)
    with pytest.raises(ValueError, match="Missing E3"):
        native_e3.load_weights()
    path.write_bytes(b"invalid")
    with pytest.raises(ValueError, match="Unexpected E3"):
        native_e3.load_weights()


def test_joint_e3_needs_no_td_checkout_at_rotated_seam(
    cube_store: TerrainPyramid,
    planet: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import msgpack

    from dreamulator.map import native_e3
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.cube_view import window_tiles
    from dreamulator.map.manager import MapManager
    from dreamulator.map.models import Terrain720m
    from dreamulator.map.region_sheet import region_ground, region_sheet
    from dreamulator.region_joint import JointRequest, plan_joint, register_window, run_joint

    terrain = CubeTerrain(cube_store, Terrain720m.SPLINE)
    parent = CubePair.build(terrain, window_tiles(terrain.grid, "90m", 45, 90, 2, 2))
    request = JointRequest.model_validate(
        dict(
            kind="joint",
            world="test",
            planet="test",
            root=cube_store.revision,
            parent=parent.revision,
            lat=45,
            lon=90,
            span_km=0.5,
            span_km_y=0.5,
            water_mode="simple",
            tier="30m",
            detail="td",
        )
    )
    with monkeypatch.context() as missing:
        missing.setattr(native_e3, "WEIGHTS", tmp_path / "missing.npz")
        assert plan_joint(planet, request, 1)[0].reason == "model"
    plan, checkout = plan_joint(planet, request, 1)
    assert not plan.reason and checkout is None and plan.estimate_bytes > 0
    assert [level.generator for level in plan.levels] == ["spline", "spline", "e3"]
    assert len(plan.levels[-1].faces) == 2
    run_joint(plan, planet, tmp_path, checkout)
    digest = register_window(planet, plan, tmp_path)
    manager = MapManager(tmp_path)
    payload = published_windows(manager, "test")[f"windows/{digest}.json"]
    sheet = msgpack.unpackb(region_sheet(payload, digest), raw=False)
    packet = msgpack.unpackb(region_ground(manager, payload, digest, tier="30m"), raw=False)
    assert sheet["ground"] and sheet["digest"] == packet["digest"] == digest
    assert packet["lod"] == packet["rivers"]["tier"] == "30m"
    assert packet["pair"] == json.loads(payload)["pair"]


def test_e3_rotated_seam_extension_with_fixed_parent(cube_store: TerrainPyramid) -> None:
    from dreamulator.map.cube_drainage import water_coverage
    from dreamulator.map.cube_grid import Edge, Tile
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.models import Terrain720m, WaterMode
    from dreamulator.map.native_e3 import E3Field

    def fresh() -> CubeTerrain:
        return CubeTerrain(
            cube_store,
            Terrain720m.SPLINE,
            fields={4: E3Field(cube_store)},
            water_mode=WaterMode.SIMPLE,
        )

    grid = fresh().grid
    count = grid.level(4).count
    core = Tile(4, count + count // 2, 0)
    other, edge = grid.neighbour(core, Edge.NORTH)
    assert edge in (Edge.WEST, Edge.EAST)
    plan = water_coverage(grid, [core, other])
    parent = CubePair.build(
        CubeTerrain(cube_store, Terrain720m.SPLINE, water_mode=WaterMode.SIMPLE), plan[3]
    )
    together = CubePair.build(fresh(), [core, other], base=parent)
    for start, end in ((core, other), (other, core)):
        first = CubePair.build(fresh(), [start], base=parent)
        extended = CubePair.build(fresh(), [end], base=CubePair.open(cube_store, first.revision))
        assert extended.revision == together.revision


@pytest.mark.parametrize("mode", ["display", "simple"])
def test_joint_web_rectangle_reuses_seam_and_rejects_stale_root(
    cube_store: TerrainPyramid, planet: Path, tmp_path: Path, mode: str
) -> None:
    from dreamulator.map.manager import MapManager
    from dreamulator.map.published_terrain import region_candidates
    from dreamulator.region_joint import JointRequest, plan_joint, register_window, run_joint

    request = JointRequest.model_validate(
        {
            "kind": "joint",
            "world": "test",
            "planet": "test",
            "root": cube_store.revision,
            "lat": 0,
            "lon": -45,
            "span_km": 2,
            "span_km_y": 1,
            "water_mode": mode,
            "tier": "90m",
        }
    )
    polar = request.model_copy(update={"lat": 70, "detail": "td"})
    assert plan_joint(planet, polar, 1)[0].reason == "domain"
    initial, td = plan_joint(planet, request, 1)
    assert not initial.reason and not initial.reuse and td is None
    assert [level.tier for level in initial.levels] == ["720m", "90m"]
    assert all(len(level.faces) == 2 and level.transition for level in initial.levels)
    run_joint(initial, planet, tmp_path, td)
    manager = MapManager(tmp_path)
    assert not region_candidates(manager, "test")["windows"]
    first = register_window(planet, initial, tmp_path)
    window = region_candidates(manager, "test")["windows"][first]
    assert window["water_mode"] == mode and window["strict_verified"] is False
    small = request.model_copy(update={"parent": window["pair"], "span_km_y": 0.5})
    kept, td = plan_joint(planet, small, 1)
    assert kept.reuse and not kept.reason and kept.estimate_bytes < initial.estimate_bytes
    assert all(level.retained == level.cores for level in kept.levels)
    run_joint(kept, planet, tmp_path, td)
    second = register_window(planet, kept, tmp_path)
    assert first != second
    windows = published_windows(manager, "test")
    assert json.loads(windows[f"windows/{second}.json"])["view"]["span_km_y"] == 0.5
    assert f"windows/{first}.json" in windows

    import msgpack

    from dreamulator.map.region_sheet import region_ground, region_sheet

    payload = windows[f"windows/{first}.json"]
    sheet = msgpack.unpackb(region_sheet(payload, first), raw=False)
    assert sheet["ground"] and sheet["lod"]
    packet = msgpack.unpackb(region_ground(manager, payload, first), raw=False)
    assert packet["digest"] == first and packet["pair"] == window["pair"]
    assert packet["rivers"]["tier"] == "90m"
    assert [level["tier"] for level in packet["levels"]] == ["720m", "90m"]
    import gzip

    from dreamulator.map.region_sheet import region_overview

    for slot, tier in enumerate(("720m", "90m")):
        part = msgpack.unpackb(region_ground(manager, payload, first, tier=tier), raw=False)
        assert part["lod"] == part["rivers"]["tier"] == tier
        assert part["levels"] == [packet["levels"][slot]]
        assert ("root_lakes" in part) == (slot == 0)
        assert all(1 <= d <= slot + 2 for d in part["rivers"]["depths"])
    assert part["rivers"] == packet["rivers"]
    with pytest.raises(ValueError, match="tier"):
        region_ground(manager, payload, first, tier="30m")
    with pytest.raises(ValueError, match="Stale"):
        region_overview(manager, "test", "0" * 64)
    overview = msgpack.unpackb(
        gzip.decompress(region_overview(manager, "test", packet["parent"])), raw=False
    )
    assert overview["parent"] == packet["parent"]
    assert len(overview["lakes"]) == 6 * ((overview["size"] ** 2 + 7) // 8)
    assert len(overview["edges"]) == 8 * len(overview["regime"])
    assert all(i < len(overview["positions"]) // 8 for i in np.frombuffer(overview["edges"], "<u4"))
    root_lakes = packet["root_lakes"]
    assert 0 < root_lakes["size"] <= 1024 and root_lakes["step"] > 0
    assert len(root_lakes["bits"]) in {0, (root_lakes["size"] ** 2 + 7) // 8}
    for level in packet["levels"]:
        shape = (level["height"], level["width"])
        assert max(shape) <= 1024
        mask = np.frombuffer(level["alpha"], dtype="u1").reshape(shape)
        assert np.any((mask > 0) & (mask < 255))
        assert len(level["marine"]) == (mask.size + 7) // 8
        assert len(level["lakes"]) in {0, len(level["marine"])}
        if level["lakes"]:
            assert not any(a & b for a, b in zip(level["marine"], level["lakes"], strict=True))
        assert "flow" not in level and "segments" not in level
        # This window straddles a cube seam. Both sides of the centre have support.
        centre = -level["top"], -level["left"]
        assert mask[centre] and mask[centre[0], centre[1] - 1]
    with pytest.raises(ValueError, match="digest"):
        region_ground(manager, payload, second)

    with pytest.raises(ValueError, match="water mode"):
        plan_joint(planet, small.model_copy(update={"water_mode": "strict"}), 1)
    with pytest.raises(ValueError, match="root has changed"):
        plan_joint(planet, small.model_copy(update={"root": "0" * 64}), 1)
    large = request.model_copy(update={"span_km": 100, "span_km_y": 50, "tier": "30m"})
    over, _ = plan_joint(planet, large, 1)
    assert over.reason == "size" and over.scale and 0 < over.scale < 1
    reduced = large.model_copy(update={"span_km": 100 * over.scale, "span_km_y": 50 * over.scale})
    assert plan_joint(planet, reduced, 1)[0].reason is None


def test_lake_links_stay_in_one_basin_and_only_join_live_outlets() -> None:
    from dreamulator.map.cube_grid import pixel_stencils
    from dreamulator.map.region_rivers import _lake_links

    size = 8
    bodies = np.zeros(6 * size**2, dtype=np.int32)
    # The nearest shortcut leads through a different lake. Another lake is closed.
    bodies[[18, 26, 34, 35, 36, 28, 20]] = -1
    bodies[19] = -2
    bodies[37] = -3
    across = int(pixel_stencils(np.array([7]), size)[0, 1, 2])
    bodies[[7, across]] = -4
    links, widths = _lake_links(bodies, size, np.array([18, 19, 37, 7]), np.array([20, across]))
    assert np.all(bodies[links[:, 0]] == bodies[links[:, 1]])
    routes = dict(links.tolist())
    assert routes == {18: 26, 26: 35, 35: 28, 28: 20, 7: across}
    assert widths[links[:, 0] == 7].item() == 1
    assert widths[links[:, 0] == 18].item() == 3
    assert not _lake_links(bodies, size, np.array([37]), np.array([20]))[0].size


def test_visible_spill_joins_only_an_adjacent_remaining_cell_of_its_own_lake() -> None:
    from unittest.mock import Mock

    from dreamulator.map.region_rivers import _Layer, _spill_contacts
    from dreamulator.map.world_hydrology import WorldWater

    water = Mock(spec=WorldWater)
    water.lake_outlets = np.array([5, 10])
    water.lake_outflow_m3s = np.array([7.0, 0.0])
    water.bodies = np.zeros((6, 4, 4), dtype=int)
    water.bodies.flat[[0, 4]] = -1
    water.bodies.flat[[1, 9]] = -2
    wet = water.bodies.ravel() < 0
    root = _Layer(0, np.arange(96), np.full(96, -1), ~wet, np.ones(96), ~wet, wet)
    drawn = np.array([5, 10])
    shore, exits, flow = _spill_contacts(water, root, 4, drawn)
    assert (shore.tolist(), exits.tolist(), flow.tolist()) == ([4], [5], [7.0])
    assert not _spill_contacts(water, root, 4, np.array([10]))[0].size
    wet[[0, 4]] = False
    assert not _spill_contacts(water, root, 4, drawn)[0].size


def test_joint_web_rivers_replace_covered_edges_and_follow_the_actual_low_contact() -> None:
    from unittest.mock import Mock

    from dreamulator.map.cube_drainage import CubeDrainage
    from dreamulator.map.cube_grid import CubeLevel
    from dreamulator.map.region_rivers import _attach, _edges, _Layer

    # Parent row 4,5,6,7; child replaces 5 and 6 with two rows of four.
    parent = _Layer(
        0,
        np.arange(4, 8),
        np.array([1, 2, 3, -1]),
        np.ones(4, bool),
        np.ones(4),
        np.zeros(4, bool),
    )
    patch = Mock(spec=CubeDrainage)
    patch.pixels = np.array([18, 19, 20, 21, 26, 27, 28, 29])
    patch.ground_m = np.array([9, 8, 7, 6, 4, 3, 2, 1])
    patch.receiver = np.array([-1, -1, -1, -1, 5, 6, 7, -1])
    patch.outside_parent = np.array([-1] * 7 + [7])
    patch.return_index = np.array([-1] * 7 + [4])
    patch.registered.return_value = np.array([False] * 4 + [True, False, True, True])
    patch.discharge_m3s = np.ones(8)
    patch.monthly_m3s = np.ones((8, 12))
    fine = _attach(parent, patch, CubeLevel(8, 2, 1, (0, 8)))
    layers = [parent, fine]
    sources, targets = _edges(layers, np.empty(0, dtype=np.int64))
    # The inlet is pixel 26, not the higher pixel 18. Do not draw the
    # accounting return shortcut from 29 back to 26.
    assert list(zip(sources, targets, strict=True)) == [(0, 8), (8, 9), (9, 10), (10, 11), (11, 3)]
    # A below-threshold connector may not leak into the registered sheet.
    assert 9 not in _edges(layers, np.array([27]))[0]
    fine.flow[5] = 0
    assert 9 not in _edges(layers, np.empty(0, dtype=np.int64))[0]


@pytest.mark.parametrize("mode", ["simple", "display"])
def test_display_water_crosses_coast_and_keeps_its_quality_label(
    cube_store: TerrainPyramid,
    tmp_path: Path,
    mode: str,
) -> None:
    from dreamulator.map.cube_drainage import water_coverage
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.cube_view import window_tiles
    from dreamulator.map.manager import MapManager
    from dreamulator.map.models import Terrain720m, WaterMode
    from dreamulator.map.water_snapshot import query_published_site

    def fresh() -> CubeTerrain:
        return CubeTerrain(cube_store, Terrain720m.SPLINE, water_mode=WaterMode(mode))

    grid = fresh().grid
    tiles = window_tiles(grid, "30m", 0, -136, 2)
    plan = water_coverage(grid, tiles)
    strict = CubeTerrain(cube_store, Terrain720m.SPLINE, water_mode=WaterMode.STRICT)
    with pytest.raises(ValueError, match="inland"):
        CubePair.build(strict, plan[2])
    coarse = CubePair.build(fresh(), plan[2])
    with pytest.raises(ValueError, match="water modes"):
        CubePair.build(strict, tiles, base=coarse)
    pair = CubePair.build(fresh(), tiles, base=coarse)
    assert pair.revision == CubePair.build(fresh(), tiles).revision
    assert pair.manifest["state"] == "display" and not pair.manifest["strict_verified"]
    assert pair.manifest["water_mode"] == mode
    for depth in (2, 3, 4):
        patch = pair.read(depth)
        wet = patch.submerged()
        assert wet.any() and not wet.all() and not patch.registered()[wet].any()
        assert np.all(patch.receiver[wet] == -1)
        assert np.all(patch.ground_m[wet] <= cube_store.meta["sea_level_m"])
        np.testing.assert_allclose(patch.audit["monthly_residual_m3s"], 0, atol=1e-9)
        assert abs(patch.ledger()["residual_m3s"]) < 1e-9
    output = tmp_path / "coast.json"
    digest = cube_store.export_view(
        0, -136, 2, tier="30m", output=output, publish=True, pair=pair.revision
    )
    published = published_windows(MapManager(tmp_path), "test")
    payload = published[f"windows/{digest}.json"]
    assert payload == output.read_bytes()
    view = json.loads(payload)
    import msgpack

    from dreamulator.map.published_terrain import region_candidates
    from dreamulator.map.region_sheet import region_sheet

    assert region_candidates(MapManager(tmp_path), "test") == json.loads(
        published["windows/index.json"]
    )
    packet = msgpack.unpackb(region_sheet(payload, digest), raw=False)
    assert packet["digest"] == digest and packet["parent"] == cube_store.revision
    assert packet["display"] and packet["pair"] == pair.revision
    assert len(packet["mask"]) == packet["width"] * packet["height"]
    assert 1 in packet["mask"] and len(packet["elevation"]) == 4 * len(packet["mask"])
    assert len(packet["flow"]) == 4 * len(packet["regime"])
    flight = msgpack.unpackb(region_sheet(payload, digest, flight=MapManager(tmp_path)), raw=False)
    from dreamulator.map.region_sheet import region_ground

    layers = msgpack.unpackb(region_ground(MapManager(tmp_path), payload, digest), raw=False)
    assert len(layers["levels"]) == 3
    assert packet["ground"] and "ground" not in flight
    fine = layers["levels"][-1]
    assert any(fine["marine"])
    chart = layers["rivers"]
    assert chart["tier"] == "30m" and "rivers" not in flight
    lines = np.frombuffer(chart["segments"], "<f4").reshape(-1, 4)
    assert len(lines) == len(chart["regime"]) == len(chart["flow"]) // 4
    assert len(chart["width_m"]) == len(chart["flow"])
    assert len(np.unique(lines, axis=0)) == len(lines)
    depths = np.frombuffer(chart["depths"], "u1").reshape(-1, 2)
    assert len(depths) == len(lines)
    assert np.all((depths >= 1) & (depths <= 4))
    assert np.all(np.abs(depths[:, 0].astype(int) - depths[:, 1]) <= 1)
    assert len(chart["spacing_m"]) == 4
    assert not np.any(depths[:, 0] == 4)  # No fine channels in this coastal fixture.
    drawn = {tuple(line) for line in lines}
    assert all(
        tuple(line) in drawn for line in np.frombuffer(packet["segments"], "<f4").reshape(-1, 4)
    )
    assert packet["width_m"] == flight["width_m"]
    from dreamulator.map.channel_width import hydraulic_width_m

    np.testing.assert_allclose(
        np.frombuffer(flight["width_m"], "<f4"),
        hydraulic_width_m(np.frombuffer(packet["flow"], "<f4")),
        rtol=1e-6,
    )
    assert flight["mask"] == packet["mask"] and flight["segments"] == packet["segments"]
    assert packet["lake_levels"] == flight["lake_levels"]
    assert len(flight["lake_levels"]) == 4 * packet["mask"].count(2)
    assert np.isfinite(np.frombuffer(flight["surround"], dtype="<f4")).all()
    mask = np.frombuffer(packet["mask"], dtype="u1").reshape(packet["height"], packet["width"])
    borders = np.r_[mask[0], mask[-1], mask[:, 0], mask[:, -1]]
    scale = 3 if 1 in borders else 2
    assert len(flight["surround"]) == scale**2 * len(packet["elevation"])
    collar = flight["surround_water"]
    assert len(collar["mask"]) == scale**2 * len(packet["mask"])
    assert len(collar["lake_levels"]) == 4 * collar["mask"].count(2)
    assert set(collar["mask"]) <= {0, 1, 2}
    assert len(collar["segments"]) == len(collar["flow"]) * 4
    np.testing.assert_allclose(
        np.frombuffer(collar["width_m"], "<f4"),
        hydraulic_width_m(np.frombuffer(collar["flow"], "<f4")),
        rtol=1e-6,
    )
    with pytest.raises(ValueError, match="digest"):
        region_sheet(payload + b" ", digest)
    assert view["water_mode"] == mode and not view["strict_verified"]
    assert view["fallback"] is None and view["tier"] == "30m"
    assert "ocean" in view["water"]
    query = {"lat": 0, "lon": -136, "radius_km": 1, "kinds": ["ocean"], "max_spacing_m": 100}
    result = query_published_site(payload, "test", digest, cube_store.revision, query)
    assert result["status"] == "found" and result["strict_verified"] is False
    assert result["water_mode"] == mode


def test_simple_repairs_uphill_reach_without_moving_fixed_banks() -> None:
    from dreamulator.map.cube_simple import profile
    from dreamulator.map.cube_valleys import GRADE_M

    ground = np.array([100.0, 40.0, 80.0, 20.0])
    fixed = np.array([True, False, False, True])
    fitted = profile(
        ground,
        np.array([1, 2, 3, -1]),
        np.array([True, True, True, False]),
        fixed,
        np.full(4, np.inf),
        GRADE_M,
    )
    np.testing.assert_array_equal(fitted[fixed], ground[fixed])
    assert np.all(np.diff(fitted) < 0)
    assert fitted[1] > ground[1] and fitted[2] < ground[2]


@pytest.mark.parametrize("ratio", [3, 8, 9])
@pytest.mark.parametrize("change", [-60.0, 60.0])
def test_simple_banks_taper_only_the_displacement(ratio: int, change: float) -> None:
    from dreamulator.map.cube_simple import fit_banks

    grid = np.arange(21**2).reshape(21, 21)
    graph = np.lib.stride_tricks.sliding_window_view(np.pad(grid, 1, constant_values=-1), (3, 3))
    graph = graph.reshape(-1, 9)
    distance = abs(grid.ravel() % 21 - 10)
    beds = distance == 0
    original = 300.0 + grid.ravel() % 7
    ground = original.copy()
    ground[beds] += change
    ground[distance == 1] += change / 4
    protected = (graph < 0).any(axis=1)
    protected[grid[2, [9, 11]]] = True
    fixed = protected | beds | (distance > (ratio + 1) // 2)
    before = ground.copy()
    fit_banks(original, ground, graph, beds, protected, ratio, 0.0)
    np.testing.assert_array_equal(ground[fixed], before[fixed])
    fraction = (ground - original) / change
    assert np.all((fraction >= 0) & (fraction <= 1))
    section = fraction[grid[10, 10:]]
    assert 1 > section[1] > 0.25 and section[2] > 0
    assert np.all(np.diff(section) <= 0)
    np.testing.assert_allclose(section, fraction[grid[10, 10::-1]], atol=1e-12)


def test_simple_bank_cut_cannot_open_a_passage_below_sea_level() -> None:
    from dreamulator.map.cube_simple import fit_banks

    grid = np.arange(81).reshape(9, 9)
    graph = np.lib.stride_tricks.sliding_window_view(np.pad(grid, 1, constant_values=-1), (3, 3))
    graph = graph.reshape(-1, 9)
    original = np.full(81, 30.0)
    beds = grid.ravel() % 9 == 4
    ground = original.copy()
    ground[beds] -= 20
    sea = 29.0
    low = ground <= sea
    fit_banks(original, ground, graph, beds, (graph < 0).any(axis=1), 3, sea)
    np.testing.assert_array_equal(ground <= sea, low)


def test_simple_coastal_pool_stores_water_before_spilling() -> None:
    from dreamulator.map.cube_simple import month_account

    pool = {
        "bed": np.array([-1.0]),
        "sill": 1.0,
        "area": np.array([MONTH_SECONDS]),
        "initial": MONTH_SECONDS,
        "capacity": 2 * MONTH_SECONDS,
        "outlet": 1,
        "demand": np.full((1, 12), 100.0),
    }
    result = month_account(pool, np.full(12, 0.6))
    np.testing.assert_allclose(result["levels_m"][:3], [0.5, 1.0, 1.0])
    np.testing.assert_allclose(result["out_m3s"][:3], [0.0, 0.0, 0.5], atol=1e-12)
    np.testing.assert_allclose(result["net_loss_m3s"], 0.1)


def test_simple_repair_reassigns_drowned_lake_and_tributary_without_new_water() -> None:
    from types import SimpleNamespace

    from dreamulator.map.cube_drainage import CubeDrainage
    from dreamulator.map.cube_grid import CubeLevel, pixel_directions, pixel_stencils
    from dreamulator.map.cube_simple import repair
    from dreamulator.map.cube_topology import sparse_indices

    level = CubeLevel(32, 2, 1, (0, 32))
    root = SimpleNamespace(
        grid=SimpleNamespace(level=lambda depth: level),
        meta={"sea_level_m": 0.0},
        water=SimpleNamespace(
            bodies=np.full(6 * 16**2, OCEAN),
            lake_outlets=np.empty(0, int),
            lake_outflow_m3s=np.empty(0),
            lake_basins=None,
        ),
    )
    pixels = (np.arange(10, 17)[:, None] * level.size + np.arange(10, 17)).ravel()
    graph = sparse_indices(pixels, pixel_stencils(pixels, level.size).reshape(-1, 9))
    bed = np.full(49, -10.0)
    bed[23] = -1.0
    codes = np.full(49, OCEAN)
    codes[[23, 24]] = [0, -1]
    levels = np.zeros(49)
    levels[[23, 24]] = [-1.0, -3.0]
    receiver = np.full(49, -1)
    receiver[23] = 24
    monthly = np.zeros((49, 12))
    monthly[[23, 24]] = np.arange(12) / 1000
    areas = np.ones(49)
    data = CubeDrainage(
        root="test",
        generator="test",
        depth=2,
        pixels=pixels,
        ground_m=bed,
        filled_m=levels,
        receiver=receiver,
        outside_parent=np.full(49, -1),
        return_index=np.full(49, -1),
        receiving_body=codes,
        runoff_m3s=np.where(codes == 0, monthly.mean(axis=1), 0),
        imports_m3s=np.zeros(49),
        discharge_m3s=monthly.mean(axis=1),
        catchment_km2=areas + (codes == -1),
        monthly_m3s=monthly,
        exterior_pixels=np.empty(0, int),
        exterior_delta_m3s=np.empty(0),
        audit={"uphill_river_pixels": 0, "local_lakes": {"-1": {"level_m": -3.0}}},
    )
    result = repair(
        root,
        data,
        None,
        graph,
        pixel_directions(pixels, level.size),
        areas,
        np.zeros(49, bool),
        np.empty((0, 12)),
    )
    assert np.all(result.receiving_body == OCEAN) and np.all(result.receiver == -1)
    assert np.all(result.filled_m == 0) and not result.audit["local_lakes"]
    assert result.audit["repair"]["coast"]["marine_lake_pixels"] == 1
    np.testing.assert_allclose(result.monthly_m3s.sum(axis=0), monthly[23])
    np.testing.assert_allclose(result.catchment_km2, areas)
    np.testing.assert_allclose(result.audit["monthly_residual_m3s"], 0, atol=1e-12)


def test_simple_sea_requires_four_connected_low_ground_and_proven_open_water() -> None:
    from dreamulator.map.cube_simple import marine_contact

    grid = np.arange(49).reshape(7, 7)
    graph = np.lib.stride_tricks.sliding_window_view(np.pad(grid, 1, constant_values=-1), (3, 3))
    graph = graph.reshape(-1, 9)
    bed = np.full(49, 6.0)
    bed[[21, 22, 23, 24, 26, 32, 16, 9]] = [0, 5, 1, 2, 1, 1, 2, 2]
    codes = np.zeros(49, dtype=int)
    codes[21] = OCEAN
    codes[[23, 24, 26, 32, 9]] = -2
    excluded = grid.ravel() == 16
    proven = codes == OCEAN
    wet = codes < 0
    joined = marine_contact(bed, graph, 5.0, proven, excluded, wet, codes)
    assert np.flatnonzero(joined).tolist() == [22, 23, 24]
    assert not marine_contact(bed, graph, 5.0, np.zeros(49, bool), excluded, wet, codes).any()
    assert not marine_contact(bed, graph, 4.9, proven, excluded, wet, codes).any()


@pytest.mark.parametrize(("initial", "expected"), [(14.0, 0.0), (-3.0, -3.0)])
def test_simple_shore_stops_at_water_surface_not_the_other_bed(
    initial: float, expected: float
) -> None:
    from dreamulator.map.cube_simple import fit_shores

    grid = np.arange(25).reshape(5, 5)
    graph = np.lib.stride_tricks.sliding_window_view(np.pad(grid, 1, constant_values=-1), (3, 3))
    bed = np.full(25, 20.0)
    bed[[11, 12]] = [-40, -30]
    levels = bed.copy()
    levels[[11, 12]] = [initial, 0]
    codes = np.zeros(25, dtype=int)
    codes[[11, 12]] = [-2, OCEAN]
    fit_shores(
        bed,
        graph.reshape(-1, 9),
        np.zeros((25, 3)),
        codes < 0,
        codes,
        levels,
        np.full(25, -1),
        np.full(25, -1),
        np.zeros(25, bool),
        codes == -2,
    )
    assert levels[11] == expected and levels[12] == 0
    assert bed[12] == -30


def test_simple_seasonal_spills_share_a_channel_with_less_fall_than_the_grade() -> None:
    from dreamulator.map.cube_simple import accounting, cap_spill, profile, spill_paths

    receiver = np.array([2, 2, 3, 4, -1, -1])
    wet = np.array([False, False, False, False, True, False])
    bed = np.array([-7.0, 2.0, -2.0, 4.0, -16.0, 10.0])
    levels = np.where(wet, 0.0, bed)
    caps = np.array([0.01, 2.0, np.inf, np.inf, np.inf, np.inf])
    sources = np.zeros((6, 12))
    sources[:2, 6] = [0.02, 0.03]
    monthly, _, _, area, visible = accounting(
        receiver, np.full(6, -1), sources, np.ones(6), np.full(6, -1), [], wet, "90m"
    )
    assert not visible.any()
    np.testing.assert_allclose(monthly[4], sources.sum(axis=0))
    assert area[4] == 5
    stages = levels.copy()
    paths = spill_paths(receiver, wet, [0, 1], stages)
    assert np.flatnonzero(paths).tolist() == [0, 1, 2, 3]
    np.testing.assert_array_equal(stages[:5], [4, 4, 4, 4, 0])
    fitted = profile(levels, receiver, paths, wet, caps, 0.01)
    cap_spill(fitted, receiver, wet, 0, caps[0])
    assert fitted[0] <= caps[0] and fitted[4] == 0
    assert np.all(fitted[paths] >= fitted[receiver[paths]])


def test_simple_lake_follows_low_banks_and_releases_high_shore_at_pass() -> None:
    from dreamulator.map.cube_simple import endpoints, fit_shores

    grid = np.arange(49).reshape(7, 7)
    graph = np.lib.stride_tricks.sliding_window_view(np.pad(grid, 1, constant_values=-1), (3, 3))
    graph = graph.reshape(-1, 9)
    bed = np.full(49, 20.0)
    bed[[22, 23, 24, 25, 26, 17, 16, 32]] = [11, 3, 4, 8, 1, 9, 7, 0]
    wet = np.isin(grid.ravel(), [22, 23])
    levels = np.where(wet, 14.0, bed)
    codes = np.where(wet, -2, 0)
    receiver = np.full(49, -1)
    receiver[[21, 24, 25]] = [22, 25, 26]
    fixed = grid.ravel() == 25
    overrides = fit_shores(
        bed,
        graph,
        np.zeros((49, 3)),
        wet,
        codes,
        levels,
        receiver,
        np.full(49, -1),
        fixed,
        wet.copy(),
    )
    assert overrides == {"-2": 8.0}
    assert np.flatnonzero(wet).tolist() == [16, 23, 24]
    assert np.all(levels[wet] == 8.0)
    assert np.all(codes[wet] == -2) and not codes[22]
    assert np.all(receiver[wet] == -1)
    assert codes[endpoints(receiver)[21]] == -2
    assert receiver[25] == 26 and bed[25] == 8.0


def test_simple_shore_cannot_cross_a_sill_to_another_basin() -> None:
    from dreamulator.map.cube_simple import shoreline

    sides = np.array([[-1, 1], [0, 2], [1, 3], [2, 4], [3, -1]])
    cells, level = shoreline(
        np.array([0]),
        np.array([2.0, 3.0, 6.0, 1.0, 0.0]),
        sides,
        np.array([False, False, False, False, True]),
        10.0,
        np.full(5, -1),
    )
    assert level == 6.0
    assert cells.tolist() == [0, 1]


def test_child_lake_port_routes_only_the_prescribed_spill_to_its_downstream() -> None:
    from types import SimpleNamespace

    from dreamulator.map.cube_simple import child_spills, endpoints

    monthly = np.arange(1.0, 13.0)
    port = {
        "start": 0,
        "actual": -2,
        "level_m": 10.0,
        "monthly_m3s": monthly.tolist(),
        "area_km2": 800.0,
    }
    parent = SimpleNamespace(
        pixels=np.array([100, 101, 102]),
        receiver=np.array([1, 2, -1]),
        audit={"repair": {"ports": {"-1": port}}},
    )
    data = SimpleNamespace(ground_m=np.array([6.0, 7.0, 8.0, 12.0, 4.0, 0.0]))
    graph = np.full((6, 9), -1)
    graph[:-1, 5] = np.arange(1, 6)
    graph[1:, 3] = np.arange(5)
    receiver = np.array([-1, 0, 1, 2, 5, -1])
    sources = np.ones((6, 12))
    sources[1:3] += np.array([[0.25], [0.75]]) * monthly
    area = np.zeros(6)
    paths, caps = child_spills(
        parent,
        np.array([99, 100, 100, 101, 101, 102]),
        data,
        graph,
        receiver,
        np.full(6, -1),
        np.array([-1, 0, 0, 0, 0, -2]),
        sources,
        area,
        np.array([1, 1, 3, 1, 1, 1]),
        np.zeros(6, bool),
    )
    start = paths[0]["start"]
    assert endpoints(receiver)[start] == 5
    assert caps[start] == 10 and area[start] == 800
    np.testing.assert_allclose(sources[start], monthly + 1)
    np.testing.assert_allclose(sources.sum(axis=0), monthly + 6)


def test_simple_spill_starts_at_the_first_shared_bank_before_descent() -> None:
    from dreamulator.map.cube_simple import _bank_contact

    graph = np.full((5, 9), -1)
    graph[0, 8] = 4
    graph[1:3, 3] = 4
    receiver = np.array([1, 2, 3, -1, -1])
    codes = np.array([0, 0, 0, -1, -1])
    wet = np.array([False, False, False, False, True])
    bed = np.array([10.0, 10, 10, 3, 1])
    assert _bank_contact(0, -1, graph, receiver, codes, wet, bed, 10) == 1
    bed[1] = 9
    assert _bank_contact(0, -1, graph, receiver, codes, wet, bed, 10) == 0


def test_flight_lake_level_uses_joint_override_for_root_and_local_lakes() -> None:
    from dreamulator.map.region_sheet import _flight_lake_levels

    local = {"-1": {"level_m": 8.0}, "-3": {"level_m": 7.0}}
    root = np.array([14.0, 20.0])
    levels = _flight_lake_levels(np.array([-1, -3, -2, -1]), root, local)
    np.testing.assert_array_equal(levels, [8.0, 7.0, 20.0, 8.0])
    with pytest.raises(ValueError, match="lake/1"):
        _flight_lake_levels(np.array([-1]), root, {"-1": {"level_m": math.nan}})
    with pytest.raises(ValueError, match="Invalid root lake level"):
        _flight_lake_levels(np.array([-1]), np.array([math.nan]), {})


def test_display_sea_crosses_parent_edges_but_not_dry_saddles_or_lakes() -> None:
    from dreamulator.map.cube_drainage import _connected_sea

    graph = np.full((6, 9), -1, dtype=np.int64)
    graph[:-1, 5] = np.arange(1, 6)
    graph[1:, 3] = np.arange(5)
    graph[0, 8] = 5
    wet = _connected_sea(
        graph, np.array([True, True, True, True, False, True]), np.array([OCEAN, 0, -1, 0, 0, 0])
    )
    assert wet.tolist() == [True, True, False, False, False, False]


def test_display_flat_routing_prefers_the_lower_pass() -> None:
    from dreamulator.map.cube_drainage import _low_paths

    ground = np.array([0.0, 3.0, 0.5, 1.0])
    graph = np.array([[1, 2], [0, 3], [0, 3], [1, 2]])
    receiver = np.array([1, 3, 3, -1])
    _low_paths(ground, np.full(4, 3.0), graph, receiver, np.full(4, -1))
    assert receiver.tolist() == [2, 3, 3, -1]


@pytest.mark.parametrize("mode", ["simple", "display"])
def test_only_simple_90m_uses_slope_for_both_routing_passes(
    cube_store: TerrainPyramid, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    from dreamulator.map import cube_drainage, cube_simple
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.cube_view import window_tiles
    from dreamulator.map.models import Terrain720m, WaterMode

    terrain = CubeTerrain(cube_store, Terrain720m.SPLINE, water_mode=WaterMode(mode))
    calls = []
    route = cube_drainage._low_paths

    def record(ground, filled, graph, receiver, bridges, geometry):
        calls.append(None if geometry is None else geometry[1])
        route(ground, filled, graph, receiver, bridges, geometry)

    monkeypatch.setattr(cube_drainage, "_low_paths", record)
    monkeypatch.setattr(cube_simple, "_low_paths", record)
    CubePair.build(terrain, window_tiles(terrain.grid, "30m", 0, -136, 2))
    size = terrain.grid.level(3).size
    expected = [None, None, size, size, None, None] if mode == "simple" else [None] * 3
    assert calls == expected


def test_simple_flat_routing_avoids_traversing_a_steep_bank() -> None:
    from dreamulator.map.cube_drainage import _low_paths
    from dreamulator.map.cube_grid import pixel_directions

    size = 128
    vectors = pixel_directions(np.array([8128, 8129, 8256, 8257, 8001]), size)
    ground = np.array([0.0, 0.0, 1.0, 0.0, -10.0])
    graph = np.array([[1, 2, -1], [0, 3, 4], [0, 3, -1], [1, 2, -1], [1, -1, -1]])
    filled = np.ones(5)
    bridges = np.full(5, -1)
    receiver = np.array([2, 3, 3, -1, 1])
    _low_paths(ground, filled, graph, receiver, bridges)
    assert receiver.tolist() == [1, 3, 3, -1, 1]
    _low_paths(ground, filled, graph, receiver, bridges, (vectors, size))
    assert receiver.tolist() == [2, 3, 3, -1, 1]


def test_simple_does_not_charge_distance_across_an_exterior_return() -> None:
    from dreamulator.map.cube_drainage import _low_paths
    from dreamulator.map.cube_grid import pixel_directions

    size = 128
    vectors = pixel_directions(np.array([8128, 8129, 8256, 60000, 8385]), size)
    graph = np.array([[1, 2], [0, -1], [0, 4], [-1, -1], [2, -1]])
    receiver = np.array([2, -1, 4, -1, -1])
    bridges = np.array([-1, 3, -1, -1, -1])
    _low_paths(np.zeros(5), np.zeros(5), graph, receiver, bridges, (vectors, size))
    assert receiver.tolist() == [1, -1, 4, -1, -1]


def test_native_valley_settings_bind_the_root_and_change_only_refinement(planet: Path) -> None:
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.pipeline_types import ValleySettings

    _native_heights(planet)
    path = planet / "terrain/truth.json"
    meta = json.loads(path.read_bytes())
    meta["radius_km"] = 160.0
    path.write_text(json.dumps(meta), encoding="utf-8")
    baseline = TerrainPyramid(planet, build_world_hydrology(planet))
    assert baseline.valleys_720m == ValleySettings()
    original = CubeTerrain(baseline)._solve(4, 16, 16)
    meta["valleys_720m"] = {"erosion_my": 0, "retreat_my": 0, "incision_depth": 0}
    path.write_text(json.dumps(meta), encoding="utf-8")
    with pytest.raises(ValueError, match="Stale"):
        TerrainPyramid(planet, baseline.revision)
    updated = TerrainPyramid(planet, build_world_hydrology(planet))
    assert updated.revision != baseline.revision
    assert updated.valleys_720m == ValleySettings(erosion_my=0, retreat_my=0, incision_depth=0)
    np.testing.assert_array_equal(updated.elevation_m, baseline.elevation_m)
    modified = CubeTerrain(updated)._solve(4, 16, 16)
    assert np.isfinite(modified).all() and not np.array_equal(original, modified)


def test_cube_pair_keeps_its_valley_recipe_when_extended(cube_store: TerrainPyramid) -> None:
    from dreamulator.map.cube_grid import Tile
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.models import Terrain720m, ValleyRecipe

    core = Tile(2, 0, 1)
    current = CubeTerrain(cube_store)
    assert current.valley_recipe == CubePair.recipe_for(None) == ValleyRecipe.SELECTIVE
    assert CubeTerrain(cube_store, Terrain720m.SPLINE).valley_recipe is None
    for recipe in (None, *ValleyRecipe):
        pair = CubePair.build(CubeTerrain(cube_store, valley_recipe=recipe), [core])
        reopened = CubePair.open(cube_store, pair.revision)
        assert CubePair.recipe_for(reopened) == recipe
        if recipe != current.valley_recipe:
            with pytest.raises(ValueError, match="valley recipes"):
                CubePair.build(current, [core], base=reopened)


def test_cube_pair_extends_across_seam_without_order_dependence(cube_store: TerrainPyramid) -> None:
    from dreamulator.map.cube_drainage import water_coverage
    from dreamulator.map.cube_grid import Edge, Tile
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.models import Terrain720m

    def fresh() -> CubeTerrain:
        return CubeTerrain(cube_store, Terrain720m.SPLINE)

    grid = fresh().grid
    core = Tile(4, 0, grid.level(4).count // 2)
    other, _ = grid.neighbour(core, Edge.WEST)
    plan = water_coverage(grid, [core, other])
    coarse = CubePair.build(fresh(), plan[2])
    first = CubePair.build(fresh(), [other], base=coarse)
    extended = CubePair.build(fresh(), [core], base=first)
    assert extended.revision == CubePair.build(fresh(), [core, other]).revision
    assert first.manifest["levels"][-1]["cores"] == [list(other)]
    assert len(first.manifest["levels"][-1]["tiles"]) == 9
    assert len(extended.manifest["levels"][-1]["tiles"]) == 12
    assert CubePair.open(cube_store, coarse.revision).manifest == coarse.manifest
    with pytest.raises(ValueError, match="generator"):
        CubePair.build(CubeTerrain(cube_store, Terrain720m.VALLEYS), [core], base=coarse)


def test_cube_pair_pins_each_stage_and_rejects_modified_arrays(cube_store: TerrainPyramid) -> None:
    from dreamulator.map.cube_grid import Tile
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.models import Terrain720m

    terrain = CubeTerrain(cube_store, Terrain720m.SPLINE)
    tile = Tile(2, 0, 1)
    pair = CubePair.build(terrain, [tile])
    assert CubePair.build(terrain, [tile, tile]).revision == pair.revision
    patch = pair.read(2)
    assert patch.audit["passed"] and not patch.ground_m.flags.writeable
    np.testing.assert_array_equal(patch.discharge_m3s, patch.monthly_m3s.mean(axis=1))
    with pytest.raises(ValueError, match="coverage"):
        pair.read(3)
    (pair.directory / "depth-2.npz").write_bytes(b"bad")
    with pytest.raises(ValueError, match="Corrupt cube pair level"):
        CubePair.open(cube_store, pair.revision)


@pytest.mark.parametrize(
    ("lat", "lon"), [(90, 0), (-89, 180), (0, -45), (math.degrees(math.asin(1 / math.sqrt(3))), 45)]
)
def test_cube_window_keeps_native_addresses_through_faces_and_poles(
    cube_store: TerrainPyramid, tmp_path: Path, lat: float, lon: float
) -> None:
    import msgpack

    from dreamulator.map.manager import MapManager
    from dreamulator.map.region_sheet import region_sheet
    from dreamulator.map.water_snapshot import query_published_site

    output = tmp_path / "window.json"
    digest = cube_store.export_view(lat, lon, 32, tier="truth", output=output, publish=True)
    windows = published_windows(MapManager(tmp_path), "test")
    payload = windows[f"windows/{digest}.json"]
    assert payload == output.read_bytes()
    flight = msgpack.unpackb(region_sheet(payload, digest, flight=MapManager(tmp_path)), raw=False)
    assert np.isfinite(np.frombuffer(flight["elevation"], "<f4")).all()
    assert flight["view"]["lat"] == lat
    assert flight["digest"] == digest
    snap = WaterSnapshot(payload, revision=digest, parent=cube_store.revision)
    view = snap.registered_view()
    assert "global_width" not in view
    native = np.array(view["pixels"])
    np.testing.assert_array_equal(view["elevation_m"], cube_store.elevation_m.ravel()[native])
    if lon in (-45, 45):
        assert len(np.unique(native // 64**2)) == (2 if lon == -45 else 3)
    raster = project_view(view, 67, 53)
    assert np.isfinite(raster["elevation_m"]).all()
    assert raster["ocean"].shape == (53, 67)
    assert np.isfinite(river_segments(view)[0]).all()
    query = {"lat": lat, "lon": lon, "radius_km": 10, "kinds": ["ocean"], "max_spacing_m": 5000}
    result = query_published_site(payload, "test", digest, cube_store.revision, query)
    assert result["status"] in {"found", "no_match"}
    assert snap.nearest(**{**query, "radius_km": 45})["status"] == "missing"
    with pytest.raises(ValueError, match="coverage"):
        cube_store.around(lat, lon, 32, tier="90m")
    assert cube_store.around(lat, lon, 32, tier="90m", allow_fallback=True)["tier"] == "truth"


def test_cube_pair_refuses_failed_ancestor(
    cube_store: TerrainPyramid, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import cube_drainage
    from dreamulator.map.cube_grid import Tile
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.models import Terrain720m, WaterMode

    original = cube_drainage.compare_flows

    def reject(*args):
        result = original(*args)
        if args[1] == 2:
            result["passed"] = False
        return result

    monkeypatch.setattr(cube_drainage, "compare_flows", reject)
    terrain = CubeTerrain(cube_store, Terrain720m.SPLINE, water_mode=WaterMode.STRICT)
    with pytest.raises(ValueError, match="rejected"):
        CubePair.build(terrain, [Tile(3, 1, 1)])
    assert not list((cube_store.directory / "pairs").iterdir())


@pytest.mark.parametrize(
    ("supply", "expected", "transfers"),
    [
        (0.5, [0.5, 0, 0, 0, 0, 0], 0),
        (3, [1, 1, 0, 0, 0.5, 0.5], 1),
        (5.5, [1, 1, 0.5, 1, 1, 1], 0),
    ],
)
def test_closed_lakes_share_water_only_across_a_reached_sill(
    supply: float, expected: list[float], transfers: int
) -> None:
    from dreamulator.map.cube_lakes import solve

    ground = np.array([0, 1, 3, 1, 0, 0], dtype=float)
    graph = np.arange(6)[:, None] + [-1, 0, 1]
    graph[-1, -1] = -1
    result = solve(ground, graph, np.array([supply, 0, 0, 0, 0, 0]), np.ones(6))
    np.testing.assert_allclose(result["fraction"], expected)
    assert np.count_nonzero(result["landing"] >= 0) == transfers
    assert len(result["stage"]) == (1 if supply > 5 else 2)


def test_cube_dry_endpoint_keeps_monthly_flow_and_subpixel_budget(
    planet: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map.cube_grid import pixel_directions
    from dreamulator.map.cube_pair import CubePair
    from dreamulator.map.cube_refinement import CubeTerrain
    from dreamulator.map.models import Terrain720m

    climate = _climate(1e7)
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda directory: climate))
    values = _native_heights(planet)
    values[4, 30:33, 30:33] = 10
    values[4, 31, 31] = 1
    np.save(planet / "terrain/truth.cube.npy", values, allow_pickle=False)
    path = planet / "terrain/truth.json"
    meta = json.loads(path.read_bytes())
    meta["cube"]["sha256"] = truth_pixel_sha256(values)
    meta["radius_km"] = 160.0
    path.write_text(json.dumps(meta), encoding="utf-8")
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    water = store.water
    sinks = water.dry_ends()
    assert len(sinks) == 1 and 0 < sinks["fraction"][0] < 1
    cells = sinks["pixel"]
    assert water.receiver.ravel()[cells[0]] == -1 and water.bodies.ravel()[cells[0]] == 0
    flow = monthly_discharge_m3s(water, climate, 160, cells)
    assert flow.min() > 0
    replay = LakeReplay(water, climate, 160)
    np.testing.assert_allclose(flow * MONTH_SECONDS, replay.root.demand_m3)
    assert abs(water.budget["residual_m3s"]) < 1e-9
    terrain = CubeTerrain(store, Terrain720m.SPLINE)
    tile = terrain.grid.locate(2, pixel_directions(cells, 64)[0])
    patch = CubePair.build(terrain, [tile]).read(2)
    dry = patch.dry_mask()
    assert dry.sum() == 1 and not (patch.registered() | patch.submerged())[dry].any()
    assert (patch.receiver[dry] == -1).all() and (patch.outside_parent[dry] == -1).all()
    assert patch.dry_budget_km2[dry][0] == pytest.approx(
        replay.areas[31, 31] * sinks["fraction"][0]
    )
    np.testing.assert_allclose(patch.audit["monthly_residual_m3s"], 0, atol=1e-9)


def test_cube_flood_nonzero_sea_and_no_outlet() -> None:
    from dreamulator.map.cube_hydrology import solve_cube_water

    ground = np.full((6, 8, 8), 215.0)
    with pytest.raises(ValueError, match="ocean outlet"):
        solve_cube_water(ground, 400, _climate(), 210.0)
    with pytest.raises(ValueError, match="ocean outlet"):
        solve_cube_water(ground.astype("f4"), 400, _climate(), 214.999999)
    ground[0] = 205.0
    water, _, monthly = solve_cube_water(ground, 400, _climate(), 210.0)
    reference, _, _ = solve_cube_water(ground - 210, 400, _climate())
    np.testing.assert_array_equal(water.receiver, reference.receiver)
    assert (water.bodies[0] == OCEAN).all()
    assert all(record["relative"] < 1e-12 for record in monthly)


def test_global_rim_retains_fine_ground_without_fabricating_water(
    planet: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import coastal_review, terrain_preview
    from dreamulator.map.inland_pair import InlandRejectionError, refine_inland
    from dreamulator.map.native_spline import parent_means, row_weights

    scales = {"overview": 1, "intermediate": 3, "90m": 6, "30m": 18}
    for module in (terrain_preview, coastal_review):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    for box in ((0, 250, 2, 253), (254, 0, 256, 2)):
        with pytest.raises(InlandRejectionError) as failure:
            refine_inland(store, box, "30m", terrain_720m="spline")
        report = failure.value.report
        assert failure.value.tier == "720m" and report["accepted_parent"] is None
        assert report["tiers"]["720m"]["failures"] == ["unsupported_footprint"]
        folder = store.directory / "candidates" / report["requested_candidate"]
        manifest = json.loads((folder / "manifest.json").read_bytes())
        assert manifest["tier"] == "30m" and tuple(manifest["box"]) == box
        assert manifest["state"] == "unverified" and manifest["water"] is None
        top, left, bottom, right = box
        root = store.truth.metres(store.truth.values[top:bottom, np.arange(left, right) % 512])
        field = np.load(folder / "elevation_m.npy", allow_pickle=False)
        weights = row_weights(top, len(root), store.truth.height, scales["30m"])
        np.testing.assert_allclose(parent_means(field, weights), root, atol=1e-4, rtol=0)
    with pytest.raises(ValueError, match="outside the root grid"):
        refine_inland(store, (122, 510, 124, 1023), "30m")
    assert not (store.directory / "pairs").exists()
    for box in ((128, 510, 130, 512), (122, 510, 124, 514)):
        joint = refine_inland(store, box, "30m", terrain_720m="spline")
        assert joint.report["schema"] == "coastal-water-review-v1"
        assert all(not record["failures"] for record in joint.report["tiers"].values())
    view = store.around(90 - 123 * store.step, -180, 30, tier="30m", pair=joint.revision)
    assert not view["fallback"] and set(view["bodies"]) == {"ocean"}


@pytest.fixture
def lake_store(planet: Path, monkeypatch: pytest.MonkeyPatch) -> TerrainPyramid:
    from dreamulator.map import coastal_review

    def runoff(self, pixels, width, *, lake):
        rows, cols = np.divmod(pixels, width)
        return ((rows == 128) & (cols == 290))[:, None] * np.arange(12)[None, :]

    monkeypatch.setattr(ClimateRunoff, "sample", runoff)
    scales = {"overview": 1, "intermediate": 3, "90m": 6, "30m": 18}
    monkeypatch.setattr(
        coastal_review,
        "native_subdivision_plan",
        lambda *_: {"subdivisions_per_native_pixel": scales},
    )
    heights = np.zeros((256, 512), np.uint16)
    heights[84:172, 180:320] = 50 + np.arange(140)
    heights[104:152, 208:256] = 28 + np.arange(48)
    heights[104:152, 256:320] = 78 + 3 * np.arange(64)
    meta = json.loads((planet / "terrain/truth.json").read_bytes())
    meta["sha256"] = truth_pixel_sha256(heights)
    tifffile.imwrite(planet / "terrain/truth.tif", heights)
    (planet / "terrain/truth.json").write_text(json.dumps(meta), encoding="utf-8")
    (planet / "climate/climate_metadata.json").write_text(
        json.dumps({"derived_from_truth": meta["sha256"]}), encoding="utf-8"
    )
    return TerrainPyramid(planet, build_world_hydrology(planet))


def test_lake_shore_replays_external_river_and_exports_verified_stack(
    lake_store: TerrainPyramid, tmp_path: Path
) -> None:
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError, refine_inland

    store = lake_store
    box = (124, 252, 132, 260)
    middle = refine_inland(store, box, "720m", terrain_720m="spline")
    fine = refine_inland(store, box, "30m", parent=middle.revision)
    cold = TerrainPyramid(store.planet)
    assert InlandPair.open(cold, fine.revision).report == fine.report
    assert fine.report["tiers"]["720m"] == middle.report["tiers"]["720m"]
    assert fine.report["lake"]["identity"] == "lake/1"
    assert fine.report["previous_pair"] == middle.revision
    for record in fine.report["tiers"].values():
        assert sum(item["incoming_m3s"] for item in record["exchanges"]) > 0
        np.testing.assert_allclose(record["lake_supply_m3"], fine.report["lake"]["supply_m3"])
        np.testing.assert_allclose(
            np.add(record["audited_supply_m3"], fine.report["lake"]["unchanged_supply_m3"]),
            record["lake_supply_m3"],
        )
        assert record["verified_rings"][1] > 1
        assert record["wet_edges"]["west"] and not record["wet_edges"]["east"]
    output = tmp_path / "lake.json"
    revision = cold.export_view(
        -0.35, 0, 220, tier="30m", pair=fine.revision, output=output, publish=True
    )
    view = WaterSnapshot(output, revision=revision, parent=store.revision).registered_view()
    assert view["tiles"] == {"30m/lake": fine.revision} and not view["fallback"]
    assert view["bodies"]["lake/1"]["level_m"] == store.water.lake_levels_m[0]
    assert any(item.get("downstream") == "lake/1" for item in view["bodies"].values())
    wet = np.asarray(view["water"]) == "lake/1"
    assert np.array_equal(np.asarray(view["receiver_pixel"]) < 0, wet)
    with pytest.raises(InlandRejectionError) as failure:
        refine_inland(cold, (100, 204, 156, 260), "720m", terrain_720m="spline")
    report = failure.value.report
    path = store.directory / "candidates" / report["requested_candidate"] / "manifest.json"
    assert json.loads(path.read_bytes())["water"] is None
    assert InlandPair.open(cold, middle.revision).report == middle.report


@pytest.fixture
def valley_lake(lake_store: TerrainPyramid, monkeypatch: pytest.MonkeyPatch) -> TerrainPyramid:
    from dreamulator.map import coastal_review, native_landscape, terrain_preview

    monkeypatch.setattr(
        terrain_preview, "native_subdivision_plan", coastal_review.native_subdivision_plan
    )

    def landscape(store, box, factor):
        altered = next(coastal_review.coastal_surfaces(store, box, 1))[0].copy()
        altered[:, ::factor] += 0.01
        altered[:, 1::factor] -= 0.01
        return altered

    monkeypatch.setattr(native_landscape, "landscape", landscape)
    return lake_store


def test_pinned_lake_replays_the_same_valley_baseline(valley_lake: TerrainPyramid) -> None:
    from dreamulator.map import coastal_review, native_landscape
    from dreamulator.map.inland_pair import refine_inland

    lake_store = valley_lake
    box = (124, 252, 132, 260)
    original, *_ = next(coastal_review.coastal_surfaces(lake_store, box, 1))
    middle = refine_inland(lake_store, box, "720m")
    record = middle.report["tiers"]["720m"]
    assert record["terrain_cost"]["generator"] == native_landscape.GENERATOR
    assert not np.array_equal(middle.tiers["720m"].elevation_m, original)
    surface = refine_inland(lake_store, box, "90m", parent=middle.revision)
    assert surface.report["tiers"]["720m"] == record


def test_valley_coastal_stack_crosses_the_meridian(
    planet: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import coastal_review, native_landscape, terrain_preview
    from dreamulator.map.inland_pair import refine_inland

    scales = {"overview": 1, "intermediate": 3, "90m": 6, "30m": 18}
    for module in (coastal_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    box = (122, 510, 124, 514)
    pair = refine_inland(store, box, "720m")
    assert pair.report["schema"] == "coastal-water-review-v1"
    assert pair.report["tiers"]["720m"]["terrain_cost"]["generator"] == native_landscape.GENERATOR
    np.testing.assert_array_equal(pair.tiers["720m"].elevation_m, np.zeros((6, 12)))


@pytest.mark.parametrize("generator", ["spline", "valleys"])
def test_lake_rectangles_replay_without_replacing_old_surfaces(
    valley_lake: TerrainPyramid, generator: str
) -> None:
    from dreamulator.map import native_landscape
    from dreamulator.map.inland_pair import InlandPair, refine_inland

    lake_store = valley_lake
    boxes = [
        (top, left, top + 4, right)
        for top in (124, 128)
        for left, right in ((248, 252), (252, 260))
    ]
    parts = [refine_inland(lake_store, box, "30m", terrain_720m=generator) for box in boxes]
    versions = tuple(item.revision for item in parts)
    north = InlandPair.join_cores(lake_store, versions[:2])
    cold = TerrainPyramid(lake_store.planet)
    joined = InlandPair.join_cores(cold, (north.revision, *versions[2:]))
    assert InlandPair.join_cores(cold, versions[::-1]).revision == joined.revision
    assert joined.report["lake_join"]["pairs"] == list(versions)
    if generator == "valleys":
        assert (
            joined.report["tiers"]["720m"]["terrain_cost"]["generator"]
            == native_landscape.GENERATOR
        )
        spline = refine_inland(cold, boxes[0], "30m", terrain_720m="spline")
        with pytest.raises(ValueError, match="same 720m terrain generator"):
            InlandPair.join_cores(cold, (spline.revision, versions[1]))
    for tier, product in joined.tiers.items():
        record = joined.report["tiers"][tier]
        np.testing.assert_allclose(record["lake_supply_m3"], joined.report["lake"]["supply_m3"])
        originals = [item.tiers[tier].elevation_m for item in parts]
        np.testing.assert_array_equal(product.elevation_m, np.block([originals[:2], originals[2:]]))
    mixed = refine_inland(cold, boxes[0], "720m", terrain_720m="spline")
    with pytest.raises(ValueError, match="matching tiers"):
        InlandPair.join_cores(cold, (mixed.revision, versions[1]))
    with pytest.raises(ValueError, match="overlap"):
        InlandPair.join_cores(cold, (north.revision, versions[0]))
    with pytest.raises(ValueError, match="rectangle"):
        InlandPair.join_cores(cold, versions[:3])
    for item in parts:
        assert InlandPair.open(cold, item.revision).report == item.report


def test_diagonal_lake_contact_uses_lowest_unprotected_saddle() -> None:
    from dreamulator.map.lake_review import _DetachedWaterError
    from dreamulator.map.native_water import LakeRoutingError

    water = np.eye(2, dtype=bool)
    isolated = water.copy()
    isolated[1, 1] = False
    issue = _DetachedWaterError(water, isolated)
    terrain = np.array([[-1, 0.03], [0.5, -2]])
    dry = np.zeros_like(water)
    np.testing.assert_array_equal(issue.bridge(terrain, dry), [[True, True], [False, True]])
    dry[0, 1] = True
    np.testing.assert_array_equal(issue.bridge(terrain, dry), [[True, False], [True, True]])
    dry[1, 0] = True
    with pytest.raises(LakeRoutingError, match="No free saddle"):
        issue.bridge(terrain, dry)


def test_lake_join_rejects_new_shared_wet_interval() -> None:
    from dreamulator.map.inland_review import _digest
    from dreamulator.map.lake_review import verify_lake_piece
    from dreamulator.map.native_water import LakeRoutingError

    mask = np.ones((4, 4), bool)
    mask[0, 2] = False
    record = {"factor": 2, "lake_mask": _digest(mask[:, :2]), "wet_edges": {"east": [[1, 4]]}}
    verify_lake_piece(mask, (10, 10, 12, 12), (10, 10, 12, 11), record)
    mask[0, 2] = True
    with pytest.raises(LakeRoutingError, match="contact changed"):
        verify_lake_piece(mask, (10, 10, 12, 12), (10, 10, 12, 11), record)
    mask[2, 0] = False
    with pytest.raises(LakeRoutingError, match="coverage changed"):
        verify_lake_piece(mask, (10, 10, 12, 12), (10, 10, 12, 11), record)


def test_native_coast_separates_river_from_its_marine_receiver(planet: Path) -> None:
    from dreamulator.map.inland_pair import InlandPair
    from dreamulator.map.inland_review import InlandFields
    from dreamulator.map.inland_view import _cut

    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    revision = "b" * 64
    links = np.arange(1, 17, dtype=np.int32).reshape(4, 4)
    links[:, -1] = -1
    fields = InlandFields(
        np.tile(np.array([3, 2, 1, -1], np.float32), (4, 1)),
        links.ravel(),
        np.full(16, 10.0),
        np.full(16, 12, np.uint8),
    )
    report = {
        "schema": "coastal-water-review-v1",
        "tiers": {"30m": {"factor": 4}},
        "fine_box": [128, 240, 129, 241],
    }
    pair = InlandPair(revision, store.revision, report, {"30m": fields})
    view = _cut(store, pair, "30m", "30m", (512, 960, 513, 964), (128, 240, 129, 241), 0)
    assert view["tiles"] == {"30m/coast": revision}
    assert view["water"][0][-1] == "ocean"
    assert view["bodies"]["ocean"] == {"kind": "ocean", "level_m": 0}
    assert view["bodies"][view["water"][0][-2]]["downstream"] == "ocean"
    assert view["receiver_pixel"][0][-2:] == [512 * 2048 + 963, -1]
    assert view["discharge_m3s"][0][-1] == 10.0


@pytest.mark.parametrize(("rivers", "shift"), [((), 0), ((125, 130), 0), ((125, 130), 271)])
def test_coastal_stack_tracks_separate_mouths_and_pinned_parent(
    planet: Path,
    monkeypatch: pytest.MonkeyPatch,
    rivers: tuple[int, ...],
    shift: int,
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    from dreamulator.cli import app
    from dreamulator.map import coastal_review
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError, refine_inland
    from dreamulator.map.native_water import MarineRoutingError

    def runoff(self, pixels, width, *, lake):
        rows, cols = np.divmod(pixels, width)
        sources = np.isin(rows, rivers) & (cols == (259 + shift) % width)
        return sources[:, None] * np.linspace(15, 45, 12)[None, :]

    monkeypatch.setattr(ClimateRunoff, "sample", runoff)
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    monkeypatch.setattr(
        coastal_review,
        "native_subdivision_plan",
        lambda *_: {"subdivisions_per_native_pixel": scales},
    )
    path = planet / "terrain/truth.json"
    meta = json.loads(path.read_bytes())
    heights = tifffile.imread(planet / "terrain/truth.tif")
    heights[:, :241] = np.arange(241)
    heights = np.roll(heights, shift, axis=1)
    meta["sha256"] = truth_pixel_sha256(heights)
    meta["encoding"]["offset_m"] = -240.5
    tifffile.imwrite(planet / "terrain/truth.tif", heights)
    path.write_text(json.dumps(meta), encoding="utf-8")
    (planet / "climate/climate_metadata.json").write_text(
        json.dumps({"derived_from_truth": meta["sha256"]}), encoding="utf-8"
    )
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    box = (122, 237 + shift, 134, 246 + shift)
    middle = refine_inland(store, box, "720m", terrain_720m="spline")
    assert set(middle.tiers) == {"720m"}
    assert set(middle.report["mouths"]) == {str(row * 512 + (241 + shift) % 512) for row in rivers}
    fine = refine_inland(store, box, "30m", parent=middle.revision)
    assert fine.report["previous_pair"] == middle.revision
    assert fine.report["marine_access"] == middle.report["marine_access"]
    for key in ("marine_access", "mouths"):
        with pytest.raises(ValueError, match="Parent marine access"):
            InlandPair._check_parents(middle, {**fine.report, key: None})
    changed = {**fine.report["tiers"]["720m"], "secondary_contacts_yx": {"extra": [[1, 2]]}}
    with pytest.raises(ValueError, match="Parent marine contacts"):
        InlandPair._check_parents(middle, {**fine.report, "tiers": {"720m": changed}})
    cold = TerrainPyramid(planet)
    assert InlandPair.open(cold, fine.revision).report == fine.report
    direct = refine_inland(cold, box, "30m", terrain_720m="spline")
    command = [
        "region",
        "hydrology-refine",
        tmp_path.name,
        "--data-dir",
        str(tmp_path.parent),
        "--revision",
        store.revision,
        "--tier",
        "30m",
        "--terrain-720m",
        "spline",
        "--box",
        *map(str, box),
    ]
    accepted = CliRunner().invoke(app, command)
    assert accepted.exit_code == 0, accepted.output
    assert accepted.stdout.strip() == direct.revision
    with pytest.raises(ValueError, match="coarser coastal parent"):
        InlandPair.build_coast(store, box, "720m", prior=middle)
    for tier, record in fine.report["tiers"].items():
        assert record == direct.report["tiers"][tier]
        assert set(record["mouth_cells_yx"]) == set(fine.report["mouths"])
        assert record["season"]["monthly_m3s"] == fine.report["root_season"]["monthly_m3s"]
        assert not record["failures"]
    view = cold.window(
        top=124, left=239 + shift, bottom=132, right=244 + shift, tier="30m", pair=fine.revision
    )
    assert not view["fallback"] and view["bodies"]["ocean"]["level_m"] == 0
    assert sum(body.get("downstream") == "ocean" for body in view["bodies"].values()) == len(rivers)
    with pytest.raises(ValueError, match="same root rectangle"):
        refine_inland(cold, (123, 238, 132, 245), "90m", parent=middle.revision)
    with monkeypatch.context() as patch:

        def reject(*args):
            raise MarineRoutingError("A registered river lost or shared its marine outlet")

        patch.setattr(coastal_review, "_match_mouths", reject)
        with pytest.raises(InlandRejectionError) as failure:
            refine_inland(cold, box, "30m", terrain_720m="spline")
        report = failure.value.report
        assert failure.value.tier == "720m" and report["requested_tier"] == "30m"
        assert [item["tier"] for item in report["attempts"]] == ["720m", "90m", "30m"]
        version = report["requested_candidate"]
        for tier in ("30m", "90m", "720m"):
            folder = store.directory / "candidates" / version
            manifest = json.loads((folder / "manifest.json").read_bytes())
            assert manifest["water"] is None and manifest["tier"] == tier
            assert manifest["attempts"][0]["adjustment"]["peak_m"] == 0
            np.testing.assert_array_equal(
                np.load(folder / "elevation_m.npy"), fine.tiers[tier].elevation_m
            )
            version = manifest["parent"]
        assert version == store.revision
        rejected = CliRunner().invoke(app, command)
        assert rejected.exit_code == 1, rejected.output
        assert json.loads(rejected.stderr)["candidate"] == report["requested_candidate"]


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
    with pytest.raises(ValueError, match="No verified 30m coverage"):
        pyramid.export_view(0, 0, 700, tier="30m", output=output, publish=True)
    assert not output.exists()
    pyramid.export_view(0, 0, 700, tier="30m", output=output, publish=False, allow_fallback=True)
    assert not published_windows(manager, "test")
    digest = pyramid.export_view(
        0, 0, 700, tier="30m", output=output, publish=True, allow_fallback=True
    )
    assert digest == hashlib.sha256(output.read_bytes()).hexdigest()
    assert digest == pyramid.export_view(
        0.0,
        0.0,
        700.0,
        tier="30m",
        output=tmp_path / "floats.json",
        publish=False,
        allow_fallback=True,
    )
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


def test_site_query_pins_the_complete_current_window(
    planet: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from dreamulator.api_routes import maps
    from dreamulator.map.manager import MapManager
    from dreamulator.map.water_snapshot import query_published_site
    from dreamulator.world_manager import WorldManager

    parent = build_world_hydrology(planet)
    pyramid = TerrainPyramid(planet)
    path = tmp_path / "site.json"
    revision = pyramid.export_view(
        0, 0, 700, allow_fallback=True, tier="30m", output=path, publish=True
    )
    query = {
        "lat": 0,
        "lon": 0,
        "radius_km": 200,
        "kinds": ["perennial_river"],
        "max_spacing_m": 200_000,
    }
    denied = query_published_site(path.read_bytes(), "test", revision, parent, query)
    assert denied["status"] == "insufficient_precision" and denied["distance_km"] is None
    query["allow_fallback"] = True
    expected = query_published_site(path.read_bytes(), "test", revision, parent, query)
    assert expected["status"] == "found" and expected["geometry"] == "native_pixel_footprint"
    assert expected["tier"] == "truth" and expected["fallback"] == "no_joint_fine_coverage"
    monkeypatch.setattr(maps, "_manager", WorldManager(tmp_path.parent))
    app = FastAPI()
    app.include_router(maps.router)
    client = TestClient(app)
    url = f"/api/worlds/{tmp_path.name}/maps/test/terrain-pyramid/site"
    request = {**query, "revision": revision, "parent": parent}
    assert client.post(url, json=request).json() == expected
    assert client.post(url, json={**request, "allow_fallback": False}).json() == denied
    assert client.post(url, json={**request, "allow_fallback": "false"}).status_code == 422
    assert client.post(url + "?branch=other", json=request).json()["status"] == "missing"
    assert client.post(url, json={**request, "parent": "0" * 64}).json()["status"] == "stale"
    assert client.post(url, json={**request, "allow_simulation": True}).status_code == 422
    assert client.post(url, json={**request, "kinds": ["pond"]}).status_code == 422
    invalid = json.loads(path.read_bytes())
    invalid["elevation_m"][0][0] += 1
    payload = json.dumps(invalid, separators=(",", ":"), sort_keys=True).encode()
    forged = hashlib.sha256(payload).hexdigest()
    (pyramid.directory / "windows" / f"{forged}.json").write_bytes(payload)
    assert not published_windows(MapManager(tmp_path), "test", asset=f"windows/{forged}.json")
    assert client.post(url, json={**request, "revision": forged}).json()["status"] == "missing"


def test_rejected_native_pair_is_pinned_without_replacing_the_authority(
    planet: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import inland_review
    from dreamulator.map.manager import MapManager

    root = build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    manager = MapManager(tmp_path)
    monkeypatch.setattr(
        inland_review,
        "native_subdivision_plan",
        lambda *_: {"subdivisions_per_native_pixel": {"intermediate": 2, "90m": 4, "30m": 12}},
    )
    box = (125, 254, 131, 258)
    ground = store.truth.metres(store.truth.values[125:131, 254:258]).astype("<f4")
    middle = ground.repeat(2, 0).repeat(2, 1)
    surface = middle.repeat(2, 0).repeat(2, 1)
    fine = surface[4:-4, 4:-4].repeat(3, 0).repeat(3, 1)
    prior = store.export_view(
        0, 0, 300, allow_fallback=True, tier="30m", output=tmp_path / "old.json", publish=True
    )
    old_windows = published_windows(manager, "test")
    old_key = f"windows/{prior}.json"
    assert old_windows[old_key] == (tmp_path / "old.json").read_bytes()
    review = store.review_inland(box, 256, middle, surface, fine=((126, 255, 130, 257), fine))
    receipt = store.directory / "reviews" / f"{review}.json"
    payload = receipt.read_bytes()
    result = json.loads(payload)
    assert result["root"] == root and result["tiers"]["720m"]["failures"]
    assert result["inlet_count"] == 6
    assert result["root_season"]["max_residual_m3s"] < 1e-9
    for index, section in enumerate(result["sections"]):
        monthly = result["root_season"]["monthly_m3s"][f"forward/{index}"]
        assert np.mean(monthly) == pytest.approx(
            store.water.discharge_m3s.flat[section["source_pixel"]]
        )
    for record in result["tiers"].values():
        if record["season"] is None:
            assert "unverified_monthly_storage" in record["failures"]
        else:
            assert set(record["season"]["comparisons"]) == set(record["budgets"])
            assert record["season"]["max_residual_m3s"] < 1e-9
    assert "ancestor_rejected" in result["tiers"]["30m"]["failures"]
    assert set(result["tiers"]["30m"]["budgets"]) == {"truth", "720m", "90m"}
    assert published_windows(manager, "test") == old_windows
    original = store.around(0, 0, 300, allow_fallback=True, tier="30m")
    path = tmp_path / "fallback.json"
    revision = store.export_view(
        0, 0, 300, allow_fallback=True, tier="30m", output=path, publish=True, review=review
    )
    view = WaterSnapshot(path, revision=revision, parent=root).registered_view()
    assert view.pop("rejection") == {
        "revision": review,
        "tier": "720m",
        "failures": result["tiers"]["720m"]["failures"],
    }
    assert view.pop("fallback") == "joint_water_rejected"
    assert original.pop("fallback") == "no_joint_fine_coverage"
    assert view == original
    assert TerrainPyramid(planet).revision == root
    assert published_windows(manager, "test")[old_key] == old_windows[old_key]
    assert (
        json.loads(published_windows(manager, "test")["windows/index.json"])["windows"][revision][
            "rejection"
        ]["revision"]
        == review
    )
    with pytest.raises(ValueError, match="outside"):
        store.around(0, 30, 300, allow_fallback=True, tier="30m", review=review)
    surface[0, 0] += 1
    with pytest.raises(ValueError, match="parent means"):
        store.review_inland(box, 256, middle, surface)
    assert list(receipt.parent.glob("*.json")) == [receipt]
    receipt.write_bytes(payload[::-1])
    assert published_windows(manager, "test") == old_windows
    receipt.unlink()
    assert published_windows(manager, "test") == old_windows


def test_independent_spline_stack_checks_ungauged_outlets_without_preview(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (60000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    box = (125, 254, 131, 258)
    middle = InlandPair.build_intermediate(store, box, 256, terrain_720m="spline")
    assert middle.report["sections"] == [] and middle.report["destinations"]
    assert middle.preview == store.revision
    assert set(middle.tiers) == {"720m"}
    assert middle.report["tiers"]["720m"]["terrain_cost"]["adjustment"]["peak_m"] == 0
    surface = InlandPair.build_surface(store, middle.revision)
    fine = InlandPair.extend_spline(store, surface.revision, (126, 255, 130, 257), repair=True)
    assert fine.report["tiers"]["30m"]["budgets"].keys() == {"truth", "720m", "90m"}
    assert not (store.directory / "preview").exists()
    reopened = TerrainPyramid(planet)
    assert InlandPair.open(reopened, fine.revision).report == fine.report
    path = tmp_path / "ungauged.json"
    reopened.export_view(0, 0, 10, tier="30m", pair=fine.revision, output=path, publish=False)
    view = json.loads(path.read_bytes())
    assert view["tier"] == "30m" and view["river_sections"] and not view["fallback"]
    thresholds = store.meta["river_q_m3s"]
    for section in view["river_sections"]:
        assert thresholds["30m"] <= section["q_m3s"] < thresholds["truth"]
    near_sea = InlandPair.build_intermediate(
        store, (125, 250, 131, 254), None, terrain_720m="spline"
    )
    assert near_sea.report["fixed_water_pixels"] > 0
    assert near_sea.report["schema"] == "inland-water-review-v1"
    assert near_sea.report["tiers"]["720m"]["season"]["max_residual_m3s"] < 1e-9
    assert InlandPair.open(reopened, near_sea.revision).report == near_sea.report
    with pytest.raises(InlandRejectionError, match="new_lake") as rejected:
        InlandPair.build_intermediate(store, (125, 242, 131, 246), 244, terrain_720m="spline")
    folder = store.directory / "candidates" / rejected.value.report["unverified_candidate"]
    manifest = json.loads((folder / "manifest.json").read_bytes())
    assert manifest["water"] is None and manifest["parent"] == store.revision
    assert (
        manifest["ground"]
        == hashlib.sha256(np.load(folder / "elevation_m.npy").tobytes()).hexdigest()
    )
    assert InlandPair.open(reopened, fine.revision).report == fine.report


def test_inland_dateline_support_preserves_the_downstream_pixel_and_monthly_sources(
    planet: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, refine_inland
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (60000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    terrain = planet / "terrain/truth.tif"
    heights = np.roll(tifffile.imread(terrain), 256, axis=1)
    meta = json.loads((planet / "terrain/truth.json").read_bytes())
    meta["sha256"] = truth_pixel_sha256(heights)
    tifffile.imwrite(terrain, heights)
    (planet / "terrain/truth.json").write_text(json.dumps(meta), encoding="utf-8")
    (planet / "climate/climate_metadata.json").write_text(
        json.dumps({"derived_from_truth": meta["sha256"]}), encoding="utf-8"
    )
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    for left in (0, 510):
        box = (125, left, 131, left + 2)
        frame = inland_review._reference(store, box, 5)
        source = 8 * frame.grid.shape[1] + (5 - left) % 512
        assert frame.links[source] == source - 1
        assert frame.destinations[str(128 * 512 + 498)]["sea"] == 128 * 512 + 496
        middle = refine_inland(store, box, "720m", terrain_720m="spline")
        assert middle.report["split"] is None
        assert middle.report["tiles"] == [[0, 0, 6, 2]] and not middle.report["sections"]
        assert InlandPair.open(TerrainPyramid(planet), middle.revision).report == middle.report
        record = middle.report["tiers"]["720m"]
        assert not record["failures"] and record["terrain_cost"]["adjustment"]["peak_m"] == 0

    root = store.window(top=125, left=510, bottom=131, right=514)
    assert set(root["tiles"]) == {"truth/0/0", "truth/0/1"}
    np.testing.assert_array_equal(root["elevation_m"], heights[125:131, [510, 511, 0, 1]])
    for item in root["river_sections"]:
        source, target = item["from_pixel"], item["to_pixel"]
        assert abs(source % 512 - target % 512) < 256
    joint = refine_inland(store, (126, 511, 130, 513), "30m", terrain_720m="spline")
    assert joint.report["box"] == [124, 509, 132, 515]
    assert joint.report["tiles"][:2] == [[0, 0, 8, 3], [0, 3, 8, 6]]
    edge = refine_inland(store, (126, 0, 130, 2), "30m", terrain_720m="spline")
    assert edge.report["box"] == [124, 510, 132, 516]
    assert edge.report["fine_box"] == [126, 512, 130, 514]
    resumed = refine_inland(store, (126, 0, 130, 2), "30m", parent=edge.report["previous_pair"])
    assert resumed.revision == edge.revision
    cut = store.around(0, -180 + store.step, 15, tier="30m", pair=edge.revision)
    assert -180 < cut["grid"]["west_deg"] < -180 + store.step
    with pytest.raises(ValueError, match="longitude chart"):
        refine_inland(store, (126, 0, 130, 2), "30m", preview=store.revision)
    for tier, pair in (("truth", None), ("30m", joint.revision)):
        span = 330 if pair is None else 60
        seam = store.around(0, -180, span, tier=tier, pair=pair)
        east = store.around(0, 180, span, tier=tier, pair=pair)
        assert seam["water"] == east["water"] and seam["grid"] == east["grid"]
        assert seam["receiver_pixel"] == east["receiver_pixel"]
        assert seam["grid"]["west_deg"] < 180
        width = seam["global_width"]
        links = np.asarray(seam["receiver_pixel"])
        assert (links[:, links.shape[1] // 2] % width == width - 1).all()
        assert not seam["fallback"] and seam["tier"] == tier
        projected = project_view(seam, 31, 33)
        assert np.isfinite(projected["elevation_m"]).all()
        np.testing.assert_allclose(
            projected["elevation_m"], project_view(east, 31, 33)["elevation_m"]
        )
        target = planet / f"{tier}-seam.json"
        version = store.export_view(
            0, -180, span, tier=tier, pair=pair, output=target, publish=True
        )
        snapshot = WaterSnapshot(target, revision=version, parent=store.revision)
        assert snapshot.status == "accepted"
        for column in (-1, 0):
            lon = (column % width + 0.5) * 360 / width - 180
            result = snapshot.nearest(
                lat=-180 / width,
                lon=lon,
                radius_km=90 if not pair else 10,
                kinds=["perennial_river"],
                max_spacing_m=100000,
            )
            if pair:
                assert result["status"] == "found"
                assert result["pixel_q_m3s"] >= store.meta["river_q_m3s"][tier]
            else:
                assert result["status"] == "no_match"


def test_ocean_snapshot_wraps_native_pixels_and_queries(planet: Path) -> None:
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    target = planet / "ocean-seam.json"
    version = store.export_view(0, 180, 360, tier="truth", output=target, publish=False)
    snapshot = WaterSnapshot(target, revision=version, parent=store.revision)
    width = store.truth.width
    for column in (-1, 0):
        lon = (column % width + 0.5) * store.step - 180
        result = snapshot.nearest(
            lat=-store.step / 2, lon=lon, radius_km=90, kinds=["ocean"], max_spacing_m=100000
        )
        assert result["status"] == "found"
        assert result["pixel"] == width // 4 * width + column % width
        assert result["nearest"]["lon"] == pytest.approx(lon)


def test_valley_cli_builds_only_the_requested_intermediate(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from click import unstyle
    from typer.testing import CliRunner

    from dreamulator.cli import app
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair
    from dreamulator.map.native_landscape import GENERATOR

    climate = _climate()
    climate.runoff_mm[:] = 0.001
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 3, "90m": 6, "30m": 18}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    root = build_world_hydrology(planet)
    args = [
        "region",
        "hydrology-refine",
        tmp_path.name,
        "--data-dir",
        str(tmp_path.parent),
        "--revision",
        root,
        "--tier",
        "720m",
        "--box",
        "121",
        "249",
        "125",
        "253",
    ]
    runner = CliRunner()
    failure = runner.invoke(app, [*args, "--terrain-720m", "unknown"])
    assert failure.exit_code != 0 and "valleys" in failure.output
    for option in ("--parent", "--preview"):
        for generator in ("valleys", "spline"):
            failure = runner.invoke(app, [*args, "--terrain-720m", generator, option, root])
            assert failure.exit_code != 0 and "Omit --terrain-720m" in unstyle(failure.output)
    result = runner.invoke(app, args)
    assert result.exit_code == 0, result.output
    explicit = runner.invoke(app, [*args, "--terrain-720m", "valleys"])
    assert explicit.exit_code == 0 and explicit.stdout == result.stdout
    store = TerrainPyramid(planet, root)
    pair = InlandPair.open(store, result.stdout.strip())
    assert set(pair.tiers) == {"720m"}
    assert pair.tiers["720m"].elevation_m.shape == (12, 12)
    cost = pair.report["tiers"]["720m"]["terrain_cost"]
    assert cost["generator"] == GENERATOR and cost["settling"]["peak_m"] >= 0
    other = runner.invoke(app, [*args, "--terrain-720m", "spline"])
    assert other.exit_code == 0 and other.stdout != result.stdout
    spline = InlandPair.open(store, other.stdout.strip())
    assert spline.report["tiers"]["720m"]["terrain_cost"]["generator"] == "native-spline-v1"
    assert not (store.directory / "preview").exists()


def test_joint_cli_td_respects_pinned_tiers_and_unverified_ancestors(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from typer.testing import CliRunner

    from dreamulator.cli import app
    from dreamulator.map import inland_review, native_td, terrain_preview
    from dreamulator.map.inland_pair import InlandPair
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (60000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    calls = []

    def provider(*args, tier_id, model_revision, **kwargs):
        calls.append((tier_id, model_revision))
        return None

    def sample(self, chart, lat, lon, **kwargs):
        rows, cols = np.indices((len(lat), lon.size))
        return ((rows + cols) % 2 * 0.0001).astype("<f4"), 0, 1

    monkeypatch.setattr(native_td, "make_td_tile_provider", provider)
    monkeypatch.setattr(native_td, "_load_climate_cells", lambda *_: (None,) * 6)
    monkeypatch.setattr(native_td, "_chart_channels", lambda *_: {"elevation_m": np.ones((2, 2))})
    monkeypatch.setattr(native_td.RefinementStore, "_sample_chart_window", sample)
    root = build_world_hydrology(planet)
    store = TerrainPyramid(planet, root)
    args = [
        "region",
        "hydrology-refine",
        tmp_path.name,
        "--data-dir",
        str(tmp_path.parent),
        "--revision",
        root,
        "--tier",
        "30m",
        "--terrain-30m",
        "td",
    ]
    runner = CliRunner()
    fresh = [*args, "--terrain-720m", "spline", "--terrain-90m", "td"]
    box = ["--box", "126", "255", "130", "257"]
    accepted = runner.invoke(app, [*fresh, *box])
    assert accepted.exit_code == 0, accepted.output
    pair = InlandPair.open(store, accepted.stdout.strip())
    assert [item[0] for item in calls] == ["90m", "30m"]
    assert calls[0][1] != calls[1][1]
    for tier, key in (("90m", "terrain_cost"), ("30m", "source")):
        assert pair.report["tiers"][tier][key]["generator"] == native_td.GENERATOR
    pinned = [*args, "--parent", pair.report["previous_pair"], *box]
    invalid = runner.invoke(app, [*pinned, "--terrain-90m", "td"])
    assert invalid.exit_code != 0 and "only for a new" in invalid.output
    retry = runner.invoke(app, pinned)
    assert retry.stdout == accepted.stdout and len(calls) == 3
    rejected = runner.invoke(app, [*fresh, "--box", "126", "244", "130", "246"])
    assert rejected.exit_code == 1, rejected.output
    record = json.loads(rejected.stderr)
    assert record["failed_tier"] == "720m" and record["water"] is None
    assert calls[-2:] == calls[:2] and len(calls) == 5


def test_refinement_cli_keeps_requested_ground_if_parent_cannot_be_verified(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from typer.testing import CliRunner

    from dreamulator.cli import app
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, refine_inland
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (60000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    root = build_world_hydrology(planet)
    store = TerrainPyramid(planet, root)
    args = [
        "region",
        "hydrology-refine",
        tmp_path.name,
        "--data-dir",
        str(tmp_path.parent),
        "--revision",
        root,
        "--tier",
        "30m",
    ]
    runner = CliRunner()
    unsupported = runner.invoke(app, [*args, "--box", "126", "255", "130", "257"])
    assert unsupported.exit_code != 0 and "subdivision" in unsupported.output
    assert not (store.directory / "pairs").exists()
    args.extend(["--terrain-720m", "spline", "--box"])
    accepted = runner.invoke(app, [*args, "126", "255", "130", "257"])
    assert accepted.exit_code == 0, accepted.output
    pair = InlandPair.open(store, accepted.stdout.strip())
    assert pair.reserved == ((125, 254, 131, 258), (126, 255, 130, 257))
    assert pair.tiers["30m"].elevation_m.shape == (48, 24)
    previous = pair.report["previous_pair"]
    repeat = refine_inland(store, (126, 255, 130, 257), "30m", parent=previous)
    assert repeat.revision == pair.revision
    with pytest.raises(ValueError, match="coarser"):
        refine_inland(store, (126, 255, 130, 257), "30m", parent=pair.revision)
    with pytest.raises(ValueError, match="not both"):
        refine_inland(store, (126, 255, 130, 257), "30m", parent=previous, preview=root)
    rejected = runner.invoke(app, [*args, "126", "244", "130", "246"])
    assert rejected.exit_code == 1 and not rejected.stdout, rejected.output
    record = json.loads(rejected.stderr)
    assert record["state"] == "unverified" and record["water"] is None
    assert record["failed_tier"] == "720m" and record["requested_tier"] == "30m"
    assert "new_lake" in record["failures"] and "unverified_monthly_storage" in record["failures"]
    version = record["candidate"]
    for tier, shape in (("30m", (48, 24)), ("90m", (24, 16)), ("720m", (16, 12))):
        folder = store.directory / "candidates" / version
        assert {item.name for item in folder.iterdir()} == {"manifest.json", "elevation_m.npy"}
        payload = (folder / "manifest.json").read_bytes()
        assert hashlib.sha256(payload).hexdigest() == version
        manifest = json.loads(payload)
        assert manifest["water"] is None and manifest["tier"] == tier
        assert np.load(folder / "elevation_m.npy").shape == shape
        version = manifest["parent"]
    assert version == root
    assert InlandPair.open(store, pair.revision).report == pair.report
    with monkeypatch.context() as patch:
        from dreamulator.map.native_spline import ParentMeanError

        def reject_mean(*args: object, **kwargs: object) -> None:
            raise ParentMeanError("Child ground does not reproduce its parent")

        patch.setattr(inland_review, "inland_contacts", reject_mean)
        rejected_mean = runner.invoke(app, [*args, "126", "255", "130", "257"])
        assert rejected_mean.exit_code == 1, rejected_mean.output
        failure = json.loads(rejected_mean.stderr)
        assert failure["failures"] == ["parent_mean"] and failure["water"] is None
        folder = store.directory / "candidates" / failure["candidate"]
        assert np.load(folder / "elevation_m.npy").shape == (48, 24)
        assert InlandPair.open(store, pair.revision).report == pair.report
    with monkeypatch.context() as patch:
        patch.setattr("dreamulator.utils.resources.available_memory_bytes", lambda: 512)
        with pytest.raises(MemoryError):
            refine_inland(store, (126, 255, 130, 257), "30m")


def test_ungauged_reservation_only_reports_visits_without_changing_terrain(
    planet: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import inland_pair, inland_review

    scales = {"intermediate": 3, "90m": 6, "30m": 18}
    monkeypatch.setattr(
        inland_review,
        "native_subdivision_plan",
        lambda *_: {"subdivisions_per_native_pixel": scales},
    )
    terrain = planet / "terrain/truth.tif"
    heights = tifffile.imread(terrain)
    heights[:, 244] = 4 + abs(np.arange(256) - 128)
    heights[128, 241:244] = (1, 2, 3)
    meta = json.loads((planet / "terrain/truth.json").read_bytes())
    meta["sha256"] = truth_pixel_sha256(heights)
    tifffile.imwrite(terrain, heights)
    (planet / "terrain/truth.json").write_text(json.dumps(meta), encoding="utf-8")
    (planet / "climate/climate_metadata.json").write_text(
        json.dumps({"derived_from_truth": meta["sha256"]}), encoding="utf-8"
    )
    store = TerrainPyramid(planet, build_world_hydrology(planet))
    box = (124, 256, 132, 260)
    area = (125, 257, 131, 259)
    base = store.truth.metres(store.truth.values[124:132, 256:260])
    raw = np.tile(256.0 + (np.arange(12) - 1) / 3, (24, 1)).astype("<f4")
    raw[2, 10:12] += (-0.25, 0.25)
    raw[3, 9:12] += (-0.25, 0.25, 0)
    original = raw.copy()
    before = inland_review.review_inland(store, box, None, raw, reserved=(area,))
    assert not before["sections"] and not before["tiers"]["720m"]["failures"]
    depths = {(1, 1, 7, 3): 1}
    assert inland_pair._incompatible_reservation(before, "720m", depths)
    report, fields, _ = inland_pair._fit_parent(
        store,
        box,
        None,
        store.revision,
        raw,
        np.ones_like(raw),
        base=base,
        reserved=(area,),
        target_720m=None,
    )
    assert inland_pair._incompatible_reservation(report, "720m", depths)
    np.testing.assert_array_equal(fields["720m"].elevation_m, original)
    accepted = fields["720m"]
    replay = inland_review.review_inland(store, box, None, accepted.elevation_m, reserved=(area,))
    assert replay["tiers"] == report["tiers"]
    np.testing.assert_array_equal(raw, original)


def test_nested_transition_preserves_the_ring_and_both_core_orders(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from typer.testing import CliRunner

    from dreamulator.cli import app as cli
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError, refine_inland
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (60000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    outer = (123, 253, 133, 260)
    area = (124, 254, 132, 259)
    core_box = (125, 255, 131, 258)
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.build_intermediate(
            store, outer, 256, reserved=(core_box, area), terrain_720m="spline"
        )
    middle = InlandPair.build_intermediate(
        store, outer, 256, reserved=(area, core_box), terrain_720m="spline"
    )
    check = InlandPair.preflight(store, middle.revision, area, core=core_box)
    assert list(map(tuple, middle.report["tiles"])) == check["tiles"]
    assert check["audit_core"] == core_box and not check["tiers"]["720m"]["failures"]
    assert check["tiles"][2:] == [(1, 1, 9, 3), (1, 3, 9, 6), (2, 2, 8, 3), (2, 3, 8, 5)]
    assert check["tiers"]["720m"]["projection"]["tiles"] == check["tiles"][2:]
    narrow = refine_inland(store, (126, 255, 130, 256), "720m", terrain_720m="spline")
    assert narrow.report["split"] is None
    assert narrow.report["tiles"] == [[0, 0, 6, 2], [0, 2, 6, 3], [1, 1, 5, 2]]
    assert narrow.report["target_720m"] == [126, 255, 130, 256]
    assert not narrow.reserved
    assert len(narrow.report["tiers"]["720m"]["budgets"]["truth"]) == 3
    narrow_child = refine_inland(store, (126, 255, 130, 256), "90m", parent=narrow.revision)
    assert narrow_child.report["tiles"] == narrow.report["tiles"]
    assert len(narrow_child.report["tiers"]["90m"]["budgets"]["truth"]) == 3
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.preflight(store, middle.revision, area, core=area)
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.build_surface(store, middle.revision, crop=(123, 254, 132, 259))
    surface = InlandPair.build_surface(store, middle.revision, crop=area)
    repeat = refine_inland(store, core_box, "30m", parent=middle.revision)
    assert repeat.report["split"] == 256
    assert repeat.report["previous_pair"] == surface.revision
    for tier, count in (("720m", 2), ("90m", 4), ("30m", 6)):
        record = repeat.report["tiers"][tier]
        assert len(record["exchanges"]) == count
        assert all(len(group) == count for group in record["budgets"].values())
        assert record.get("projection", {}).get("tiles", []) == repeat.report["tiles"][count:]
        assert len(record["budgets"]) == count // 2
    unreserved = InlandPair.build_intermediate(store, outer, 256, terrain_720m="spline")
    late = refine_inland(store, core_box, "30m", parent=unreserved.revision)
    intermediate = InlandPair.open(store, late.report["previous_pair"])
    assert intermediate.report["planned_core"] == list(core_box)
    assert intermediate.report["tiles"] == late.report["tiles"] == surface.report["tiles"]
    assert intermediate.report["previous_pair"] == unreserved.revision
    np.testing.assert_array_equal(
        late.tiers["720m"].elevation_m, unreserved.tiers["720m"].elevation_m
    )
    with monkeypatch.context() as patch:
        compare = inland_review._compare

        def reject_ancestor(trace, prior, failures, limit, **kwargs):
            if len(trace.grids) == 2:
                failures.add("inherited_runoff")
            return compare(trace, prior, failures, limit, **kwargs)

        patch.setattr(inland_review, "_compare", reject_ancestor)
        with pytest.raises(InlandRejectionError) as rejected:
            refine_inland(store, core_box, "30m", parent=unreserved.revision)
        failure = rejected.value.report
        assert failure["tiers"]["90m"]["failures"] == ["ancestor_rejected"]
        folder = store.directory / "candidates" / failure["requested_candidate"]
        manifest = json.loads((folder / "manifest.json").read_bytes())
        assert manifest["tier"] == "30m" and manifest["water"] is None
        assert manifest["parent"] == failure["unverified_candidate"]
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.extend_spline(store, surface.revision, (125, 254, 131, 258))
    cores = tuple(
        InlandPair.extend_spline(store, surface.revision, (125, left, 131, left + 1), repair=True)
        for left in (255, 257)
    )
    versions = tuple(core.revision for core in cores)
    pair = InlandPair.join_separated(store, versions)
    cold = TerrainPyramid(planet)
    reverse = InlandPair.join_separated(cold, versions[::-1])
    assert reverse.revision == pair.revision
    for version in (middle, surface, *cores, reverse):
        assert version.reserved == (area, core_box)
        tiles = list(map(tuple, version.report["tiles"]))
        assert len(tiles) == len(set(tiles))
    assert len(pair.report["tiers"]["30m"]["grids"]) == 5
    np.testing.assert_array_equal(
        pair.tiers["30m"].elevation_m,
        np.concatenate([core.tiers["30m"].elevation_m.ravel() for core in cores]),
    )
    for tier, previous in (("720m", middle), ("90m", surface)):
        np.testing.assert_array_equal(
            pair.tiers[tier].elevation_m, previous.tiers[tier].elevation_m
        )
        assert pair.report["tiers"][tier]["season"] == previous.report["tiers"][tier]["season"]
    for record in pair.report["tiers"].values():
        assert not record["failures"]
        assert all(abs(tile["residual_m3s"]) < 1e-10 for tile in record["exchanges"])
        for outlet, expected in pair.report["root_season"]["monthly_m3s"].items():
            np.testing.assert_allclose(record["season"]["monthly_m3s"][outlet], expected)
    gap = cold.window(top=127, left=256, bottom=129, right=257, tier="90m", pair=pair.revision)
    assert gap["tier"] == "90m" and not gap["fallback"]
    np.testing.assert_array_equal(gap["elevation_m"], surface.tiers["90m"].elevation_m[12:20, 8:12])

    runner = CliRunner()
    command = [
        "region",
        "hydrology-join",
        tmp_path.name,
        "--revision",
        store.revision,
        "--data-dir",
        str(tmp_path.parent),
    ]
    replay = runner.invoke(cli, [*command, "--pair", versions[1], "--pair", versions[0]])
    assert replay.exit_code == 0 and replay.stdout.strip() == pair.revision, replay.output
    bridge = InlandPair.extend_spline(store, surface.revision, (125, 256, 131, 257), repair=True)
    joined = runner.invoke(cli, [*command, "--pair", pair.revision, "--pair", bridge.revision])
    assert joined.exit_code == 0, joined.output
    complete = InlandPair.open(TerrainPyramid(planet), joined.stdout.strip())
    reordered = InlandPair.join_cores(cold, (versions[1], bridge.revision, versions[0]))
    assert reordered.revision == complete.revision
    assert complete.report["fine_box"] == list(core_box)
    assert len(complete.report["protected_boxes"]) == 3
    np.testing.assert_array_equal(
        complete.tiers["30m"].elevation_m,
        np.hstack([item.tiers["30m"].elevation_m for item in (cores[0], bridge, cores[1])]),
    )
    for original in (*cores, pair, bridge):
        assert InlandPair.open(cold, original.revision).report == original.report
    with pytest.raises(ValueError, match="overlap"):
        InlandPair.join_cores(cold, (versions[0], pair.revision))
    assert runner.invoke(cli, [*command, "--pair", versions[0]]).exit_code != 0

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from dreamulator.api_routes import refinement_repo

    monkeypatch.setattr(refinement_repo, "_planet_dir", lambda *_: planet)
    app = FastAPI()
    app.include_router(refinement_repo.router)
    client = TestClient(app)
    url = "/api/worlds/example/maps/test/refinement-repo/hydrology-window"
    params = {"lat": 0, "lon": 0, "tier": "30m", "pair": pair.revision, "span_km": 10}
    assert client.get(url, params=params).status_code == 422
    coarse = client.get(url, params={**params, "allow_fallback": True})
    assert coarse.status_code == 200, coarse.text
    assert coarse.headers["X-Terrain-Tier"] == "90m"
    assert coarse.headers["X-Terrain-Fallback"] == "no_joint_fine_coverage"
    assert float(coarse.headers["X-Terrain-Spacing-M"]) == pytest.approx(
        math.radians(store.step / 4) * 6371000
    )
    assert client.get(url, params={**params, "local_preview": True}).status_code == 422
    direct = client.get(url, params={**params, "lon": -store.step / 2})
    assert direct.status_code == 200 and direct.headers["X-Terrain-Tier"] == "30m"


def test_core_groups_support_partial_edges_only_when_the_union_is_rectangular() -> None:
    from dreamulator.map.inland_pair import _assemble_cores

    west = ((1, 1, 3, 2), np.full((4, 2), 1, dtype="<f4"))
    north = ((1, 2, 2, 3), np.full((2, 2), 2, dtype="<f4"))
    south = ((2, 2, 3, 3), np.full((2, 2), 3, dtype="<f4"))
    island = ((1, 4, 2, 5), np.full((2, 2), 4, dtype="<f4"))
    with pytest.raises(ValueError, match="complete rectangle"):
        _assemble_cores([west, north], 2)
    merged, single = _assemble_cores([island, north, west, south], 2)
    assert merged[0] == (1, 1, 3, 3) and single[0] == island[0]
    np.testing.assert_array_equal(merged[1], np.hstack([west[1], np.vstack([north[1], south[1]])]))
    np.testing.assert_array_equal(single[1], island[1])


@pytest.mark.parametrize("amplitude", [0.0, 0.03125])
def test_native_intermediate_uses_its_own_candidate_without_finer_donor(
    planet: Path, monkeypatch: pytest.MonkeyPatch, amplitude: float
) -> None:
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (6000 * pixel_areas_km2(256, 6371)[128])
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    box = (125, 254, 131, 258)
    preview = terrain_preview.TerrainPreview(store)
    preview.add("root", "overview", box, store.truth.metres(store.truth.values[125:131, 254:258]))
    columns = np.arange(508, 516)
    heights = (columns + 0.5) / 2 - 0.5 + np.where(columns % 2, amplitude, -amplitude)
    baseline = np.tile(heights, (12, 1)).astype("<f4")
    for offset in (6, 0):
        preview.add(
            f"band-{offset}",
            "intermediate",
            (250 + offset, 508, 256 + offset, 516),
            baseline[offset : offset + 6],
            parent="root",
            inference={"amplitude": amplitude},
        )
    revision = preview.publish()
    if amplitude:
        with pytest.raises(InlandRejectionError, match="local_runoff") as rejected:
            InlandPair.adopt_intermediate(store, revision, box, 256)
        measured = rejected.value.report["tiers"]["720m"]["terrain_cost"]
        assert not (store.directory / "pairs").exists()
    else:
        direct = InlandPair.adopt_intermediate(store, revision, box, 256)
        measured = direct.report["tiers"]["720m"]["terrain_cost"]
    assert measured["baseline"] == hashlib.sha256(baseline.tobytes()).hexdigest()
    assert measured["adjustment"]["peak_m"] == 0 and measured["correction"] is None
    if amplitude:
        with pytest.raises(InlandRejectionError) as automatic:
            InlandPair.adopt_intermediate(store, revision, box, 256, repair=True)
        receipt = automatic.value.report
        folder = store.directory / "candidates" / receipt["unverified_candidate"]
        assert {path.name for path in folder.iterdir()} == {"manifest.json", "elevation_m.npy"}
        manifest = json.loads((folder / "manifest.json").read_bytes())
        assert manifest["state"] == "unverified" and manifest["water"] is None
        assert manifest["parent"] == revision and manifest["ground"] == measured["baseline"]
        np.testing.assert_array_equal(np.load(folder / "elevation_m.npy"), baseline)
        assert not (store.directory / "pairs").exists()
    else:
        auto = InlandPair.adopt_intermediate(store, revision, box, 256, repair=True)
        assert [item["stage"] for item in auto.report["attempts"]] == ["baseline"]
        np.testing.assert_array_equal(auto.tiers["720m"].elevation_m, baseline)
    delta = np.zeros_like(baseline)
    if amplitude:
        delta[:, ::2], delta[:, 1::2] = amplitude, -amplitude
    else:
        delta[4, 2:4] = [-0.03125, 0.03125]
    edited = InlandPair.adopt_intermediate(store, revision, box, 256, correction_m=delta)
    cost = edited.report["tiers"]["720m"]["terrain_cost"]
    assert cost["baseline"] == measured["baseline"] and cost["adjustment"]["peak_m"] == 0.03125
    np.testing.assert_array_equal(edited.tiers["720m"].elevation_m, baseline + delta)
    with pytest.raises(ValueError, match="Incomplete"):
        InlandPair.adopt_intermediate(store, revision, (125, 253, 131, 258), 256)
    with pytest.raises(InlandRejectionError, match="terrain_adjustment"):
        InlandPair.adopt_intermediate(store, revision, box, 256, correction_m=delta * 640)


def test_joint_pair_requires_every_ancestor_and_reopens_without_the_preview(
    planet: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from dreamulator.map import inland_review, terrain_preview
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError
    from dreamulator.map.manager import MapManager
    from dreamulator.map.water_snapshot import query_published_site
    from dreamulator.map.world_hydrology import CHANNEL_Q_M3S

    climate = _climate()
    climate.runoff_mm[:] = CHANNEL_Q_M3S * MONTH_SECONDS / (6000 * pixel_areas_km2(256, 6371)[128])
    climate.runoff_mm[:, :4] = 0
    climate.runoff_mm[:, 4:] *= 1.5
    monkeypatch.setattr(ClimateRunoff, "read", staticmethod(lambda *_: climate))
    scales = {"overview": 1, "intermediate": 2, "90m": 4, "30m": 12}
    detail = 1 / 128
    for module in (inland_review, terrain_preview):
        monkeypatch.setattr(
            module, "native_subdivision_plan", lambda *_: {"subdivisions_per_native_pixel": scales}
        )
    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    box, crop = (125, 254, 131, 258), (126, 255, 130, 257)

    def stage(*, flat: bool) -> str:
        preview = terrain_preview.TerrainPreview(store)
        ground = store.truth.metres(store.truth.values[125:131, 254:258])
        preview.add("control", "overview", box, ground)
        for side in ("east", "west"):
            parent = "control"
            for tier in ("intermediate", "90m", "30m"):
                scale = scales[tier]
                top, left, bottom, right = crop if tier == "30m" else box
                if side == "west":
                    right = 256
                else:
                    left = 256
                bounds = (top * scale, left * scale, bottom * scale, right * scale)
                row = np.arange(bounds[1], bounds[3])
                values = row // scale if flat else (row + 0.5) / scale - 0.5
                if not flat and tier in {"90m", "30m"}:
                    values += np.where((row // (scale // 4)) % 2, detail, -detail)
                field = np.tile(values, (bounds[2] - bounds[0], 1))
                key = f"{side}-{tier}"
                preview.add(key, tier, bounds, field, parent=parent, inference={"plane": not flat})
                parent = key
        return preview.publish()

    revision = stage(flat=False)
    accepted = InlandPair.adopt(store, revision, box, 256, fine_box=crop)
    assert set(accepted.tiers) == {"720m", "90m", "30m"}
    assert accepted.preview == revision
    assert accepted.tiers["30m"].elevation_m.shape == (48, 24)
    assert not accepted.tiers["30m"].receiver.flags.writeable
    assert accepted.tiers["30m"].active_months.max() == 8
    assert InlandPair.adopt(store, revision, box, 256, fine_box=crop).revision == accepted.revision
    middle = accepted.tiers["720m"].elevation_m
    first = InlandPair.adopt_intermediate(store, revision, box, 256, middle)
    assert set(first.tiers) == {"720m"}
    assert first.report["tiers"]["720m"]["terrain_cost"]["relative_to_short"]["tier"] == "normal"
    changed = middle.copy()
    changed[4, 4:6] += [20, -20]
    with pytest.raises(InlandRejectionError, match="terrain_adjustment"):
        InlandPair.adopt_intermediate(store, revision, box, 256, changed)
    surface = accepted.tiers["90m"].elevation_m
    smooth = surface.copy()
    smooth[:, ::2] += detail
    smooth[:, 1::2] -= detail
    with pytest.raises(InlandRejectionError, match="shortwave_loss"):
        InlandPair.extend_surface(store, first.revision, smooth)
    second = InlandPair.extend_surface(store, first.revision, surface)
    assert second.report["previous_pair"] == first.revision
    assert set(second.tiers) == {"720m", "90m"}
    with pytest.raises(ValueError, match="verified 90m"):
        InlandPair.extend_spline(store, first.revision, crop)
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.extend_spline(store, second.revision, (126, 256, 130, 258))
    single_versions = set()
    siblings = []
    for left in (255, 256):
        core = (126, left, 130, left + 1)
        preflight = InlandPair.preflight(store, second.revision, core)
        assert preflight["tiles"] == [(0, 0, 6, 2), (0, 2, 6, 4), (1, left - 254, 5, left - 253)]
        for single in (
            InlandPair.extend_spline(store, second.revision, core),
            InlandPair.adopt(store, revision, box, 256, fine_box=core),
        ):
            single_versions.add(single.revision)
            if single.report.get("previous_pair") == second.revision:
                siblings.append(single.revision)
            assert single.tiers["30m"].elevation_m.shape == (48, 12)
            assert len(single.report["tiers"]["30m"]["budgets"]["truth"]) == 3
            for tier in ("720m", "90m"):
                np.testing.assert_array_equal(
                    single.tiers[tier].elevation_m, second.tiers[tier].elevation_m
                )
                np.testing.assert_array_equal(
                    single.tiers[tier].receiver, second.tiers[tier].receiver
                )
            output = tmp_path / f"core-{single.revision}.json"
            longitude = (left + 0.5) * store.step - 180
            digest = store.export_view(
                0, longitude, 12, tier="30m", pair=single.revision, output=output, publish=False
            )
            view = WaterSnapshot(output, revision=digest, parent=store.revision).registered_view()
            assert view["tiles"] == {"30m/core": single.revision}
            assert view["tier"] == "30m" and view["fallback"] is None
            outer = store.around(
                0, -longitude, 12, allow_fallback=True, tier="30m", pair=single.revision
            )
            assert outer["tier"] == "90m" and outer["fallback"] == "no_joint_fine_coverage"
    joined = InlandPair.join_adjacent(store, *siblings)
    assert InlandPair.join_adjacent(store, *reversed(siblings)).revision == joined.revision
    assert joined.report["protected_boxes"] == [[126, 255, 130, 256], [126, 256, 130, 257]]
    with pytest.raises(ValueError, match="distinct"):
        InlandPair.join_separated(store, (siblings[0], siblings[0]))
    with pytest.raises(ValueError, match="parent gap"):
        InlandPair.join_separated(store, tuple(siblings))
    cities = [
        InlandPair.extend_spline(store, second.revision, (row, 255, row + 1, 257))
        for row in (126, 129)
    ]
    versions = tuple(city.revision for city in cities)
    separate = InlandPair.join_separated(store, versions)
    assert InlandPair.join_separated(store, versions[::-1]).revision == separate.revision
    single_versions.update((*versions, separate.revision))
    packed = separate.tiers["30m"]
    np.testing.assert_array_equal(
        packed.elevation_m,
        np.concatenate([city.tiers["30m"].elevation_m.ravel() for city in cities]),
    )
    for row, city in zip((126, 129), cities, strict=True):
        latitude = 90 - (row + 0.5) * store.step
        window = store.around(latitude, 0, 12, tier="30m", pair=separate.revision)
        original = store.around(latitude, 0, 12, tier="30m", pair=city.revision)
        assert window["tier"] == "30m" and window["fallback"] is None
        for field in ("elevation_m", "receiver_pixel", "discharge_m3s", "bodies"):
            assert window[field] == original[field]
    with pytest.raises(ValueError, match="No verified 30m coverage"):
        store.around(0, 0, 12, tier="30m", pair=separate.revision)
    gap = store.around(0, 0, 12, allow_fallback=True, tier="30m", pair=separate.revision)
    assert gap["tier"] == "90m" and gap["fallback"] == "no_joint_fine_coverage"
    with pytest.raises(ValueError, match="full edge"):
        InlandPair.join_adjacent(store, siblings[0], siblings[0])
    with pytest.raises(ValueError, match="same parent"):
        InlandPair.join_adjacent(store, siblings[0], second.revision)
    baseline = InlandPair.extend_spline(store, second.revision, crop)
    direct = InlandPair.extend_spline(store, second.revision, crop, repair=True)
    assert direct.report["attempts"][0]["changed_pixels"] == 0
    np.testing.assert_array_equal(direct.tiers["30m"].receiver, baseline.tiers["30m"].receiver)
    with pytest.raises(ValueError, match="manual and automatic"):
        InlandPair.extend_spline(store, second.revision, crop, repair=True, correction_m=surface)
    assert baseline.report["previous_pair"] == second.revision
    assert baseline.report["tiers"]["30m"]["source"] == {"recipe": "native-spline-v1", "halo": 4}
    assert baseline.tiers["30m"].elevation_m.shape == (48, 24)
    correction = np.zeros_like(baseline.tiers["30m"].elevation_m)
    with pytest.raises(ValueError, match="float32 spline correction"):
        InlandPair.extend_spline(store, second.revision, crop, correction_m=correction[:1])
    with pytest.raises(ValueError, match="parent means"):
        InlandPair.extend_spline(store, second.revision, crop, correction_m=correction + 1)
    correction[8, 6:8] = [20, -20]
    with pytest.raises(InlandRejectionError, match="terrain_adjustment"):
        InlandPair.extend_spline(store, second.revision, crop, correction_m=correction)
    correction[8, 6:8] = [0.001, -0.001]
    edited = InlandPair.extend_spline(store, second.revision, crop, correction_m=correction)
    assert (
        edited.report["tiers"]["30m"]["source"]["baseline"]
        == baseline.report["tiers"]["30m"]["ground"]
    )
    assert edited.report["tiers"]["30m"]["source"]["adjustment"]["tier"] == "normal"
    np.testing.assert_array_equal(
        edited.tiers["30m"].elevation_m, baseline.tiers["30m"].elevation_m + correction
    )
    cut = store.around(0, 0, 30, tier="30m", pair=baseline.revision)
    assert cut["tier"] == "30m" and cut["fallback"] is None
    assert cut["global_width"] == 512 * 12
    assert store.around(0, 0, 30, allow_fallback=True, tier="30m")["tier"] == "truth"
    assert (
        store.around(0, 0, 700, allow_fallback=True, tier="30m", pair=baseline.revision)["tier"]
        == "truth"
    )
    middle_cut = store.window(
        top=127, left=255, bottom=129, right=257, tier="720m", pair=second.revision
    )
    assert middle_cut["tier"] == "720m"
    assert (
        store.around(0, 0, 30, allow_fallback=True, tier="720m", pair=second.revision)["tier"]
        == "truth"
    )
    with pytest.raises(ValueError, match="pinned"):
        store.around(0, 0, 30, tier="90m", pair="bad", allow_fallback=True)
    output = tmp_path / "paired.json"
    digest = store.export_view(
        0, 0, 30, allow_fallback=True, tier="30m", pair=second.revision, output=output, publish=True
    )
    fine = WaterSnapshot(output, revision=digest, parent=store.revision).registered_view()
    assert fine["tier"] == "90m" and fine["fallback"] == "no_joint_fine_coverage"
    assert fine["pair"] == second.revision
    assert fine["grid"]["step_deg"] == store.step / 4
    np.testing.assert_array_equal(fine["elevation_m"], surface[8:16, 4:12])
    assert fine["bodies"] and fine["river_sections"]
    assert all(body["kind"] == "seasonal_river" for body in fine["bodies"].values())
    west = store.window(top=127, left=255, bottom=129, right=256, tier="90m", pair=second.revision)
    east = store.window(top=127, left=256, bottom=129, right=257, tier="90m", pair=second.revision)
    exits = [item for item in east["river_sections"] if item["direction"] == "out"]
    entries = [item for item in west["river_sections"] if item["direction"] == "in"]
    assert entries and entries == [dict(item, direction="in") for item in exits]
    assert west["water"][0][-1] == east["water"][0][0]
    assert east["receiver_pixel"][0][0] == 127 * 4 * 2048 + 256 * 4 - 1
    published = published_windows(MapManager(tmp_path), "test")
    assert published[f"windows/{digest}.json"] == output.read_bytes()
    assert json.loads(published["windows/index.json"])["windows"][digest]["pair"] == second.revision
    query = {
        "lat": 0,
        "lon": 0,
        "radius_km": 40,
        "kinds": ["seasonal_river"],
        "max_spacing_m": 30000,
    }
    denied = query_published_site(output.read_bytes(), "test", digest, store.revision, query)
    assert denied["status"] == "insufficient_precision"
    query["allow_fallback"] = True
    actual = query_published_site(output.read_bytes(), "test", digest, store.revision, query)
    assert actual["status"] == "found"
    unpinned = json.loads(output.read_bytes())
    del unpinned["pair"]
    payload = json.dumps(unpinned).encode("utf-8")
    unverified = query_published_site(
        payload, "test", hashlib.sha256(payload).hexdigest(), store.revision, query
    )
    assert unverified["status"] == "corrupt"
    proof = store.review_inland(box, 256, middle, surface)
    reviews = store.directory / "reviews"
    for key, value in (("box", [124, 254, 130, 258]), ("split", 255)):
        report = json.loads((reviews / f"{proof}.json").read_bytes())
        report[key] = value
        report["tiers"]["30m"] = {"failures": ["local_runoff"]}
        report["fine_box"] = crop
        payload = json.dumps(report).encode("utf-8")
        other = hashlib.sha256(payload).hexdigest()
        (reviews / f"{other}.json").write_bytes(payload)
        with pytest.raises(ValueError, match="different footprint or split"):
            store.around(
                0, 0, 30, allow_fallback=True, tier="30m", pair=second.revision, review=other
            )
    for tier in second.tiers:
        assert (
            baseline.report["tiers"][tier]["receiver"] == second.report["tiers"][tier]["receiver"]
        )
        assert (
            baseline.report["tiers"][tier]["terrain_cost"]
            == second.report["tiers"][tier]["terrain_cost"]
        )
    with pytest.raises(ValueError, match="verified 90m"):
        InlandPair.extend_spline(store, baseline.revision, crop)
    for pair in (first, second):
        report = InlandPair.preflight(store, pair.revision, crop)
        assert report["audit_box"] == crop and report["fine_box"] is None
        assert report["previous_pair"] == pair.revision
        assert set(report["tiers"]) == set(pair.tiers)
        assert len(report["tiles"]) == 4
        for tier, record in report["tiers"].items():
            assert json.loads(json.dumps(record)) == accepted.report["tiers"][tier]
    with pytest.raises(ValueError, match="strictly inside"):
        InlandPair.preflight(store, first.revision, (126, 256, 130, 256))
    with pytest.raises(ValueError, match="only parent"):
        InlandPair.preflight(store, accepted.revision, crop)
    with pytest.raises(ValueError, match="cannot publish"):
        inland_review.review_inland(store, box, 256, middle, audit_box=crop, products={})
    bad = surface.copy()
    bad[8, 8:10] += [20, -20]
    with pytest.raises(InlandRejectionError, match="terrain_adjustment"):
        InlandPair.extend_surface(store, first.revision, bad)
    assert InlandPair.open(store, first.revision).report == first.report
    rejected = stage(flat=True)
    with pytest.raises(ValueError, match="Stale preview"):
        InlandPair.adopt(store, revision, box, 256, fine_box=crop)
    with pytest.raises(ValueError, match="Rejected joint"):
        InlandPair.adopt(store, rejected, box, 256, fine_box=crop)
    directory = store.directory / "pairs" / accepted.revision
    assert {path.name for path in directory.parent.iterdir()} == {
        *single_versions,
        joined.revision,
        direct.revision,
        first.revision,
        second.revision,
        baseline.revision,
        edited.revision,
        accepted.revision,
    }
    assert InlandPair.open(store, accepted.revision).preview == revision
    assert TerrainPyramid(planet).revision == store.revision
    target = directory / "720m-active_months.npy"
    # Windows prevents truncating a file while the accepted pair has it memory-mapped.
    with target.open("r+b") as stream:
        stream.seek(-1, 2)
        damaged = stream.read(1)[0] ^ 1
        stream.seek(-1, 2)
        stream.write(bytes([damaged]))
    with pytest.raises(ValueError, match="Corrupt joint"):
        InlandPair.open(store, accepted.revision)


def test_preview_is_atomic_and_never_adopts_ground(planet: Path, tmp_path: Path) -> None:
    from dreamulator.map.manager import MapManager
    from dreamulator.map.node_runtime import node_ts_runtime
    from dreamulator.map.terrain_preview import TerrainPreview, published_preview

    if node_ts_runtime() is None:
        pytest.skip("Node >= 22.18 required for native grid registration")
    build_world_hydrology(planet)
    store = TerrainPyramid(planet)
    manager = MapManager(tmp_path)
    preview = TerrainPreview(store)
    view = store.window(top=125, left=254, bottom=127, right=258, allow_fallback=True, tier="30m")
    root = np.asarray(view["elevation_m"])
    preview.add("root", "overview", (125, 254, 127, 258), root)
    scale = preview.scales["intermediate"]
    for side, left in enumerate((254, 256)):
        box = (125 * scale, left * scale, 127 * scale, (left + 2) * scale)
        tile = root[:, left - 254 : left - 252].repeat(scale, 0).repeat(scale, 1)
        preview.add(str(side), "intermediate", box, tile, parent="root", inference={"seed": 42})
    with pytest.raises(ValueError, match="Overlapping"):
        preview.add("more", "intermediate", box, tile, parent="root", inference={"seed": 42})
    assert not published_preview(manager, "test")
    revision = preview.publish()
    paths = published_preview(manager, "test")
    assert f"preview/{revision}.json" in paths
    assert not published_preview(MapManager(tmp_path, "other"), "test")
    assert not published_windows(manager, "test")
    reopened = TerrainPreview.open(store)
    assert np.array_equal(reopened.read("1"), tile)
    reopened.records["root"]["inference"] = {"new": True}
    with pytest.raises(ValueError, match="Stale"):
        reopened.publish()
    asset = paths[f"preview/{preview.records['0']['path']}"]
    payload = asset.read_bytes()
    asset.unlink()
    assert not published_preview(manager, "test")
    asset.write_bytes(payload[::-1])
    assert not published_preview(manager, "test")
    asset.write_bytes(payload)
    index = paths["preview/index.json"]
    index.write_text(json.dumps({"parent": "0" * 64, "revision": revision}), encoding="utf-8")
    assert not published_preview(manager, "test")
    assert (
        TerrainPyramid(planet).window(
            top=125, left=254, bottom=127, right=258, allow_fallback=True, tier="30m"
        )
        == view
    )
    assert view["fallback"] == "no_joint_fine_coverage"
    preview.publish()
    assert published_preview(manager, "test")
    (planet / "climate/climate_monthly.msgpack").write_bytes(b"changed")
    assert not published_preview(manager, "test")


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


def test_flight_shore_follows_sea_level_only_with_ocean_support() -> None:
    from dreamulator.map.region_sheet import _coastal_heights
    from dreamulator.map.world_hydrology import OCEAN

    bodies = np.array([0, OCEAN, 0, -1, OCEAN])
    samples = np.array([[1, 0.4], [3, 0.6], [-3, 0], [1, 0.4], [3, 1]])
    heights = _coastal_heights(samples, bodies, 2)
    np.testing.assert_array_equal(heights, samples[:, 0])
    np.testing.assert_array_equal(bodies, [OCEAN, 0, 0, -1, OCEAN])
