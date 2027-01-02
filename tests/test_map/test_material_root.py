import json
import pickle
from copy import deepcopy
from dataclasses import replace
from types import SimpleNamespace

import numpy as np
import pytest

from dreamulator.map import (
    _material_blocks,
    _material_relief,
    cube_grid,
    cube_hydrology,
    display_raster,
    material_coast,
    material_drainage,
    material_grid,
    material_landscape,
    material_seabed,
    material_slope,
    mountain_collision,
    mountain_detail,
    mountain_relief,
    prog_erosion,
    terrain_pipeline,
    terrain_truth,
    volcanic_complexes,
)
from dreamulator.map._material_routing import (
    _accumulate,
    disperse_outflow,
    incision_graph,
    remaining_space,
    spread_deposit,
    transport,
)
from dreamulator.map.grid_columns import (
    GridColumns,
    cell_column,
    cell_edges,
    cell_labels,
    set_cell_column,
)
from dreamulator.map.material_landscape import dissection
from dreamulator.map.models import CubeWorkGrid, CVTMesh, VoronoiCell
from dreamulator.map.orogen_profile import _AIRY_THICKENING_PER_ELEVATION, _REFERENCE_CRUST_KM
from dreamulator.map.orogen_surface import _distributed_section, _flank_slopes
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.terrain_cache import CacheConfig, TerrainCache, build_stage_fingerprint
from dreamulator.map.terrain_source_export import load_terrain_source_fields
from dreamulator.map.terrain_synthesizer import _shelf_profile, _shelf_receiver_elevation
from dreamulator.map.terrain_truth import read_cube_codes, read_truth


def config():
    return TerrainPipelineConfig(
        seed=7,
        radius_km=1100,
        num_nodes=300,
        num_plates=9,
        plate_algorithm="material",
        tectonic_mode="quick",
        initial_boundary_age_my=20,
        continent_count=2,
        truth_min_nodes=0,
        truth_width=256,
        truth_height=128,
        truth_block_px=128,
        export_width=128,
        export_height=64,
    )


def test_ridge_wave_packets_ignore_independent_axis_reversals():
    size = 64
    rng = np.random.default_rng(1729)
    strike = rng.normal(size=(6 * (size // 4) ** 2, 3)).astype(np.float32)
    strike[::11] = 0
    pixels = np.arange(6 * size**2)

    def pattern():
        return mountain_detail._pattern(pixels, size, 42, 1100.0, 60.0, workers=1, strike=strike)

    expected = pattern()
    assert np.isfinite(expected).all() and np.ptp(expected) > 0
    strike[::3] *= -1
    np.testing.assert_array_equal(pattern(), expected)


def test_opposing_strikes_reinforce_instead_of_cancelling():
    strike = np.zeros((6 * 2**2, 3), dtype=np.float32)
    strike[::2, 1] = 1
    strike[1::2, 1] = -1
    center = np.array([[1.0, 0.0, 0.0]])
    np.testing.assert_array_equal(mountain_relief.sample_strike(strike, center, 2), [[0, 1, 0]])
    strike[:] = 0
    np.testing.assert_array_equal(mountain_relief.sample_strike(strike, center, 2), [[0, 0, 0]])


def test_overlapping_mountain_budgets_conserve_mass_across_faces():
    size = 16
    area = cube_hydrology.face_areas_km2(size, 6371)
    ids = np.arange(6 * size**2)
    budget = mountain_relief.Exchange.build(ids, area, 4)
    np.testing.assert_allclose(budget.parts.sum(axis=0), 1)
    request = np.where(ids < size**2, 60.0, -100.0)
    for signal in (request, budget.recenter(request, np.ones_like(request))):
        approved = budget.balance(signal)
        assert np.any(approved[: size**2] > 0) and np.any(approved[size**2 :] < 0)
        assert np.max(np.abs(approved) - np.abs(signal)) < 1e-5
        assert abs(approved @ budget.area) < 1e-10 * (np.abs(approved) @ budget.area)
    assert not budget.balance(np.abs(request)).any()


@pytest.mark.parametrize("dtype", [np.float32, np.float64])
def test_mountain_budget_matches_ordered_corner_sums(dtype):
    size = 21
    area = cube_hydrology.face_areas_km2(size, 6371)
    sites = np.arange(6 * size**2)
    budget = mountain_relief.Exchange.build(sites, area, 5)
    request = np.random.default_rng(42).normal(size=len(sites)).astype(dtype)
    request[::19] = 0
    volume = budget.area * request
    gain = np.zeros(budget.count)
    loss = np.zeros(budget.count)
    for slot, part in zip(budget.slots, budget.parts, strict=True):
        share = volume * part
        gain += np.bincount(slot, weights=np.maximum(share, 0), minlength=budget.count)
        loss += np.bincount(slot, weights=np.maximum(-share, 0), minlength=budget.count)
    moved = np.minimum(gain, loss)
    positive = moved / np.maximum(gain, 1e-15)
    negative = moved / np.maximum(loss, 1e-15)
    approved = np.zeros_like(volume)
    for slot, part in zip(budget.slots, budget.parts, strict=True):
        approved += np.where(request > 0, positive[slot], negative[slot]) * part
    np.testing.assert_array_equal(budget.balance(request), request * approved)
    fallback = mountain_relief._balance.py_func(
        request, budget.area, budget.slots, budget.parts, budget.count
    )
    np.testing.assert_array_equal(fallback, request * approved)


def test_land_seeding_matches_single_batch_across_sparse_coastlines(monkeypatch):
    size = 17
    _, points = cube_hydrology.geometry(size, 6371)
    rng = np.random.default_rng(42)
    source = rng.random((6 * size**2, 8))
    source[::3, 3] = 0
    base = rng.normal(size=len(points)) * 1000
    sites = np.flatnonzero(base > 0)
    exposure = np.tanh(base[sites] / 500)
    inputs = (base, points, source, sites, exposure, 200, size, 6371, 23)
    for array in inputs[:5]:
        array.flags.writeable = False
    serial = material_landscape._seed_land(*inputs, workers=1)
    monkeypatch.setattr(_material_blocks, "_BLOCK_SIZE", 97)
    parallel = material_landscape._seed_land(*inputs, workers=3)
    for actual, expected in zip(parallel, serial, strict=True):
        np.testing.assert_array_equal(actual, expected)
    np.testing.assert_array_equal(parallel[0][base <= 0], base[base <= 0])


def test_plain_grading_keeps_the_sea_and_highlands_and_balances_across_faces():
    area, points = cube_hydrology.geometry(32, 650)
    base = 300 + 100 * np.sin(points[:, 1] * 30)
    base[points[:, 2] > 0.7] = 1500
    base[points[:, 2] < -0.7] = -200
    stable = np.ones_like(base)
    protected = (base < 0) | (base > 800)

    def grade(workers=1, **overrides):
        seeds = base.copy()
        advanced = replace(config().advanced, **overrides)
        moved, cover = material_landscape._grade_plains(
            base, seeds, area, 650, stable, advanced, workers
        )
        efficiency = np.ones_like(base) if cover is None else 1 - cover
        weights = np.tile(area.ravel(), 6)
        np.testing.assert_array_equal(seeds[protected], base[protected])
        np.testing.assert_array_equal(efficiency[protected], 1)
        np.testing.assert_array_equal(seeds > 0, base > 0)
        assert moved == pytest.approx(np.maximum(base - seeds, 0) @ weights / 1000)
        return seeds, efficiency, moved

    seeds, efficiency, moved = grade()
    assert moved > 0 and np.std(seeds[~protected]) < np.std(base[~protected])
    assert np.all((efficiency >= 0) & (efficiency <= 1))
    assert grade(plain_roughness=0)[2] > moved > grade(plain_roughness=2)[2]
    assert grade(plain_extent=0.1)[2] < moved
    unchanged, original, volume = grade(plain_extent=0)
    np.testing.assert_array_equal(unchanged, base)
    np.testing.assert_array_equal(original, 1)
    assert volume == 0
    parallel, parallel_efficiency, _ = grade(workers=3)
    np.testing.assert_array_equal(seeds, parallel)
    np.testing.assert_array_equal(efficiency, parallel_efficiency)


def test_plain_cover_resists_small_channels_more_than_trunk_rivers():
    reference = mountain_relief.SPACING_KM**2 * prog_erosion.RUNOFF_REFERENCE_MM * 1000
    flow = reference * np.array([0, 1, 100, 1])
    cover = np.array([0.8, 0.8, 0.8, 0.0])
    shield = material_landscape._plain_shield(cover, flow)
    assert shield[0] == 0.8 and shield[1] == 0.4 and 0 < shield[2] < 0.01
    assert shield[3] == 0


def test_regional_mean_matches_serial_across_sparse_batches():
    area, points = cube_hydrology.geometry(40, 6371)
    areas = np.tile(area.ravel(), 6)
    features = np.column_stack((points, points[:, 0] ** 2))
    serial = material_landscape._regional_mean(points, areas, features, 6371)
    parallel = material_landscape._regional_mean(points, areas, features, 6371, workers=3)
    np.testing.assert_array_equal(parallel, serial)


def test_relief_blocks_keep_index_order_and_propagate_failures():
    def bounds(block):
        return block.start, block.stop

    for workers in (1, 4):
        assert _material_blocks.relief_blocks(0, workers, bounds) == []
        assert _material_blocks.relief_blocks(7, workers, bounds, size=3) == [
            (0, 3),
            (3, 6),
            (6, 7),
        ]
        with pytest.raises(ZeroDivisionError):
            _material_blocks.relief_blocks(7, workers, lambda block: 1 / (3 - block.start), size=3)


@pytest.mark.parametrize("size", [1, 2, 7, 16])
def test_drainage_neighbour_order_matches_unfolded_halo(size):
    table = cube_hydrology.halo(size)
    for cell in range(6 * size**2):
        face, local = divmod(cell, size**2)
        row, col = divmod(local, size)
        expected = np.delete(table[face, row : row + 3, col : col + 3], 4)
        np.testing.assert_array_equal(material_drainage._neighbours(table, cell), expected)


def test_encoded_spill_matches_continuous_flood_across_faces():
    size = 12
    bed = np.random.default_rng(31).integers(0, 65536, 6 * size**2, dtype=np.uint16)
    bed[:size] = 0
    bed[-1] = 65535
    ocean = np.arange(len(bed)) < size
    table = cube_hydrology.halo(size)
    _, points = cube_hydrology.geometry(size, 6371)
    expected = cube_hydrology.flood(bed.astype(float), ocean, table, points, 12345.0)[0]
    order, parent, level = material_drainage._paths(bed, ocean, table, 12345)
    np.testing.assert_array_equal(level, expected)
    rank = np.full(len(bed), -1)
    rank[order] = np.arange(len(order))
    assert np.all(rank[parent[order]] < rank[order])
    assert np.all(level[parent[order]] <= level[order])


def test_reconnect_only_new_depressions_and_conserve_volume():
    original = np.zeros((6, 12, 12), np.uint16)
    original[0, 2:10, 2:10] = 100
    original[0, 4, 4] = 25
    bed = original.copy()
    bed[0, 7, 7] = 40
    raw = bed.copy()
    moved = material_drainage.reconnect(bed, original, 6371, 0, 1)
    assert moved > 0 and bed[0, 7, 7] > 40 and bed[0, 4, 4] == 25
    np.testing.assert_array_equal(bed == 0, original == 0)
    area = cube_hydrology.face_areas_km2(12, 6371)
    delta = bed.astype(float) - raw
    assert abs((delta * area).sum()) <= 0.5 * ((delta != 0) * area).sum()
    assert material_drainage.reconnect(bed, original, 6371, 0, 1) == 0
    for value in (0, 100):
        flat = np.full_like(bed, value)
        assert material_drainage.reconnect(flat, flat.copy(), 6371, 0, 1) == 0


def test_reconnect_reserves_inherited_depth_without_freezing_deepened_floor():
    original = np.full((6, 8, 8), 180, np.uint16)
    original[0, :, 5:] = 0
    original[0, 3, 3:5] = [90, 100]
    bed = original.copy()
    assert material_drainage.reconnect(bed, original, 6371, 0, 1) == 0
    np.testing.assert_array_equal(bed, original)
    bed[0, 3, 3] = 50
    moved = material_drainage.reconnect(bed, original, 6371, 0, 1)
    expected = original.copy()
    expected[0, 3, 3:5] = [65, 85]
    np.testing.assert_array_equal(bed, expected)
    area = cube_hydrology.face_areas_km2(8, 6371)
    assert moved == pytest.approx(15 * area[3, 3] / 1000)


def test_reconnect_keeps_storage_local_to_connected_level_reaches():
    bed = np.array([0, 140, 80, 80, 120, 80], dtype=np.uint16)
    graded = np.array([0, 100, 100, 100, 100, 100], dtype=np.uint16)
    inherited = np.array([0, 0, 20, 0, 0, 20], dtype=np.uint16)
    parent = np.array([-1, 0, 1, 1, 0, 4], dtype=np.int32)
    order = np.arange(1, 6, dtype=np.int32)
    moved = material_drainage._retain_storage(bed, graded, inherited, order, parent, np.ones(6))
    np.testing.assert_array_equal(bed, [0, 120, 90, 90, 120, 80])
    assert moved == 20


def test_spill_incision_is_limited_by_basin_floor_and_never_opens_seaways():
    bed = np.zeros((6, 16, 16), np.uint16)
    bed[0, 1:-1, 1:-1] = 250
    bed[0, 2:-2, 2:-2] = 175
    bed[0, 1, 7] = 200
    initial = bed.copy()
    assert material_drainage.lower_outlets(bed, 6371, -100, 1, erosion_my=0) == 0
    np.testing.assert_array_equal(bed, initial)
    exported = material_drainage.lower_outlets(bed, 6371, -100, 1)
    assert 175 <= bed[0, 1, 7] < 200
    area = cube_hydrology.face_areas_km2(16, 6371)
    assert exported == pytest.approx(((initial.astype(float) - bed) * area).sum() / 1000)
    assert np.count_nonzero(initial != bed) == 1
    initial[0, 2:-2, 2:-2] = 10
    coast = initial <= 100
    assert material_drainage.lower_outlets(initial, 6371, -100, 1) > 0
    np.testing.assert_array_equal(initial <= 100, coast)
    assert np.all(initial[0, 2:-2, 2:-2] == 10)
    for value in (0, 200):
        flat = np.full_like(bed, value)
        assert material_drainage.lower_outlets(flat, 6371, -100, 1) == 0


def test_short_ridge_packets_match_python_at_face_joins(monkeypatch):
    points = np.array([[1, 1, 1], [1, -1, 0], [1, 0, 0]], dtype=float)
    points /= np.linalg.norm(points, axis=1, keepdims=True)
    packets = _material_relief.Packets.build(points, np.eye(3), 6.0)
    warp = np.array([0.4, 0.2, -0.3])
    native = packets.evaluate(points, warp)
    np.testing.assert_array_equal(packets._warped_batches(points, warp), native)
    assert np.any(native.real)
    nearby = points + 0.015
    nearby /= np.linalg.norm(nearby, axis=1, keepdims=True)
    ridges = packets.evaluate(nearby)
    assert np.any(ridges.imag)
    monkeypatch.setattr(_material_relief, "_evaluate", _material_relief._evaluate.py_func)
    np.testing.assert_allclose(packets.evaluate(points, warp), native, rtol=1e-6)
    np.testing.assert_allclose(packets.evaluate(nearby), ridges, rtol=1e-6)


def test_warped_batches_preserve_centre_order_across_dense_buckets():
    rng = np.random.default_rng(42)
    points = rng.normal(size=(513, 3)) * 0.01 + [0.0, 1.0, 0.0]
    points /= np.linalg.norm(points, axis=1, keepdims=True)
    packets = _material_relief.Packets.build(points, rng.normal(size=points.shape), 12.0)
    warp = rng.normal(size=len(points))
    warp[:4] = [-4, 4, -3.999999, 3.999999]
    expected = packets.evaluate(points, warp)
    assert packets._warped_batches(points, warp).tobytes() == expected.tobytes()


def test_mountain_moments_match_whole_faces_with_a_partial_last_strip():
    size = 35
    height = np.random.default_rng(52).normal(0, 2000, (6, size * 4, size * 4)).astype(np.float32)
    height[:, :8] = 0
    area = cube_hydrology.face_areas_km2(size * 4, 6371.0)
    mass = area * (height > 0)
    moments = mountain_detail._land_moments(height, area, workers=3)
    for actual, values in zip(moments, (mass, mass * height, mass * height**2), strict=True):
        expected = values.reshape(6, size, 4, size, 4).sum(axis=(2, 4))
        np.testing.assert_array_equal(actual.view(np.uint64), expected.view(np.uint64))


def test_mountain_valleys_match_vectorized_single_worker_across_faces(monkeypatch):
    height = np.random.default_rng(42).normal(800, 1500, (6, 96, 96)).astype(np.float32)
    area = cube_hydrology.face_areas_km2(96, 560.0)
    actual = mountain_detail._valleys(height, area, 560.0, 3)
    monkeypatch.setattr(mountain_detail, "sys", SimpleNamespace(platform="emscripten"))
    expected = mountain_detail._valleys(height, area, 560.0)
    assert expected.min() == 0 and expected.max() > 0
    np.testing.assert_array_equal(actual, expected)


def test_exposed_spurs_respect_drains_flat_ground_and_sea(monkeypatch):
    size = 64
    shape = (6, size, size)
    distance = np.full((6, size // 2, size // 2), 60, np.float32)
    distance[0, :, 12:16] = 0
    monkeypatch.setattr(mountain_detail, "_valleys", lambda *_: distance)
    original = np.full(shape, 2400, np.uint16)
    original[0] += (np.arange(size) % 5 * 400).astype(np.uint16)
    original[1] = 500
    original[2] = 65535
    blank = np.zeros((6, size // 4, size // 4))
    fields = mountain_relief.BeltFields(blank, blank, blank, blank + 1, np.zeros((blank.size, 3)))
    codes = original.copy()
    moved = mountain_detail.delineate(codes, fields, 320, -1000, 1.0, 13, 1)
    assert moved > 0
    assert np.any(codes[0] != original[0])
    np.testing.assert_array_equal(codes[0, 6:-6, 26:30], original[0, 6:-6, 26:30])
    np.testing.assert_array_equal(codes[1], original[1])
    np.testing.assert_array_equal(codes[4, 24:40, 24:40], original[4, 24:40, 24:40])
    np.testing.assert_array_equal(codes > 1000, original > 1000)
    repeated = original.copy()
    monkeypatch.setattr(_material_blocks, "_BLOCK_SIZE", 127)
    assert mountain_detail.delineate(repeated, fields, 320, -1000, 1.0, 13, 1, workers=3) == moved
    np.testing.assert_array_equal(codes, repeated)


def test_vent_profile_integrates_to_available_volume():
    area = cube_hydrology.face_areas_km2(32, 6371)
    radius = np.hypot(*np.ogrid[-16:16, -16:16]) / 8
    target = 1800 * area[radius < 1].sum() / 3
    height = volcanic_complexes._profile(radius.ravel(), area.ravel(), 1800, target)
    assert height.max() == 1800 and height.min() == 0
    assert height @ area.ravel() == pytest.approx(target, rel=1e-5)


def test_hotspot_bases_are_directed_toward_their_own_neighbours():
    group = [
        SimpleNamespace(kind="hotspot", base_radius_km=55, lat=0, lon=longitude)
        for longitude in (0, 1, 10)
    ]
    first, second, isolated = volcanic_complexes._links(group, None, 6371)
    for vent, neighbour in ((first, second), (second, first)):
        assert abs(vent[1] @ vent[2]) < 1e-10
        assert (neighbour[1] - vent[1]) @ vent[2] > 0
        assert vent[3][0] == 0 and vent[3][1] > 0.9
    assert not isolated[2].any() and not isolated[3].any()


def test_spreading_relief_does_not_create_islands_or_disturb_the_shelf(monkeypatch):
    height = np.full((6, 24, 24), -4500.0)
    height[:2] = -120
    height[2] = 90
    delta = np.zeros(height.size, np.float32)
    poles = np.tile([0.0, 0.0, 1.0], (6 * 4**2, 1))
    material_seabed.add_spreading_relief(delta, height, poles, 4, 6371, 7, strength=0)
    assert not delta.any()
    material_seabed.add_spreading_relief(delta, height, poles, 4, 6371, 7)
    parallel = np.zeros_like(delta)
    monkeypatch.setattr(_material_blocks, "_BLOCK_SIZE", 257)
    material_seabed.add_spreading_relief(parallel, height, poles, 4, 6371, 7, workers=3)
    np.testing.assert_array_equal(parallel, delta)
    result = height + delta.reshape(height.shape)
    np.testing.assert_array_equal(result[:3], height[:3])
    assert np.std(result[3:]) > 0 and np.max(result[3:]) < 0


def test_inherited_uplift_is_not_applied_to_all_lowlands():
    areas, points = cube_hydrology.geometry(8, 6371)
    height = np.linspace(1, 1500, len(points))
    controls, typical, _ = material_landscape.provinces(
        height,
        np.ones(len(points), int),
        np.zeros(len(points)),
        np.ones(len(points)),
        points,
        np.tile(areas.ravel(), 6),
        6371,
    )
    assert not controls[height <= typical, 0].any()
    assert np.any(controls[height > typical, 0] > 0)


def test_sediment_scatter_retains_order_at_repeated_destinations():
    indices = np.array([1, 1, 2, 1, 2, 1, 1], dtype=np.int32)
    amounts = np.array([1e16, 1, -4, -1e16, 3, 5, 0.25])
    expected = np.zeros(4)
    actual = expected.copy()
    np.add.at(expected, indices, amounts)
    _accumulate(actual, indices, amounts)
    np.testing.assert_array_equal(actual, expected)


def test_regional_rebound_shares_weights_without_mixing_the_two_budgets():
    areas, points = cube_hydrology.geometry(40, 6371)
    cut, settled, channel = np.random.default_rng(58).random((3, len(points)))
    land = cut > 0.3
    layers = (settled, channel)
    together = material_landscape.regional_return(cut, layers, areas, points, 6371, land)
    for index, layer in enumerate(layers):
        separate = material_landscape.regional_return(cut, (layer,), areas, points, 6371, land)
        np.testing.assert_array_equal(together[:, index], separate[:, 0])


def test_marine_sediment_crosses_a_wet_edge_but_not_a_land_barrier():
    size = 12
    load = np.zeros(6 * size**2)
    other = cube_hydrology.halo(size)[0, 0, 5]
    assert other >= size**2
    load[4] = 12
    ocean = load > 0
    ocean[[other, 6]] = True
    spread = disperse_outflow(load, ocean, size)
    assert spread[other] > 0 and spread[6] == 0
    assert spread.sum() == pytest.approx(load.sum())


def test_incision_routes_across_flat_faces_without_changing_spill_levels():
    size = 16
    areas, points = cube_hydrology.geometry(size, 6371)
    table = cube_hydrology.halo(size)
    height = np.full((6, size, size), 600.0)
    height[0, 1:-1, 1:-1] = 120
    height[2, 1:-1, 1:-1] = -1
    base = height.ravel()
    ocean = base <= 0
    reference = cube_hydrology.flood(base, ocean, table, points)[0]
    level, order, target = incision_graph(base, ocean, table, points, 42)
    np.testing.assert_array_equal(level, reference)
    np.testing.assert_array_equal(target, incision_graph(base, ocean, table, points, 42)[2])
    assert np.any(target != incision_graph(base, ocean, table, points, 43)[2])
    rank = np.full(len(base), -1)
    rank[order] = np.arange(order.size)
    assert np.all(rank[target[order]] < rank[order])
    assert np.all(level[target[order]] <= level[order])
    assert np.any(order // size**2 != target[order] // size**2)
    weights = np.tile(areas.ravel(), 6) * ~ocean
    flow = prog_erosion.flow_accumulation(order, target, weights)
    assert flow[ocean].sum() == pytest.approx(weights.sum())
    cut, _ = dissection(base, areas, points, 6371, 4e6, 42)
    assert np.all(cut >= 0) and np.any(cut > 0)
    assert not cut[ocean].any() and np.all(cut[~ocean] < base[~ocean])


def test_lowstand_cuts_shelf_but_routes_isolated_sinks_over_their_spills():
    size = 10
    areas, points = cube_hydrology.geometry(size, 1100)
    height = np.full((6, size, size), 120.0)
    height[0] = -200
    height[0, 4, 4] = -20
    height[2, 4, 4] = -100
    before = height.copy()
    cut, depth = dissection(height, areas, points, 1100, 4e6, 7, lowstand_m=60)
    assert 0 < cut.reshape(height.shape)[0, 4, 4] < 40
    assert depth.reshape(height.shape)[2, 4, 4] == pytest.approx(220)
    assert not cut[height.ravel() <= -60].any()
    np.testing.assert_array_equal(height, before)
    baseline = dissection(height, areas, points, 1100, 4e6, 7)
    assert baseline[0].reshape(height.shape)[0, 4, 4] == 0
    shallow = dissection(height, areas, points, 1100, 4e6, 7, lowstand_m=300)
    np.testing.assert_array_equal(shallow, baseline)


def test_lowered_spills_limit_storage_on_their_own_tributaries():
    order = np.arange(1, 8)
    receiver = np.array([-1, 0, 1, 2, 2, 0, 5, 6])
    bed = np.array([-10.0, 100, 70, 60, 130, 90, -15, 120])
    depth = np.array([10.0, 0, 30, 40, 0, 0, 105, 0])
    cut = np.array([0.0, 25, 0, 0, 30, 0, 0, 10])
    expected = [0, 0, 5, 15, 0, 0, 105, 0]
    for kernel in (remaining_space, remaining_space.py_func):
        space = kernel(order, receiver, bed, cut, depth)
        np.testing.assert_array_equal(space, expected)
    area = np.arange(1.0, 9)
    deposit, export = transport(order, receiver, area, cut, space)
    assert np.all((deposit >= 0) & (deposit <= space))
    assert deposit @ area + export.sum() == pytest.approx(cut @ area)
    cut[1] = 60
    np.testing.assert_array_equal(remaining_space(order, receiver, bed, cut, depth)[2:4], [0, 10])


def test_inherited_relief_conserves_volume_and_respects_disabled_and_wet_sites(monkeypatch):
    area, points = cube_hydrology.geometry(24, 280)
    fabric = np.cross(points, [0.0, 0.0, 1.0])
    support = (points[:, 0] > 0).astype(float)
    original = points[:, 1] * 1200 + 200 * np.sin(15 * points[:, 2])
    baseline, parallel = original.copy(), original.copy()
    mountain_detail.inherited_relief(baseline, area, fabric, support, 280, 1)
    monkeypatch.setattr(_material_blocks, "_BLOCK_SIZE", 100)
    mountain_detail.inherited_relief(parallel, area, -fabric, support, 280, 3)
    np.testing.assert_allclose(baseline, parallel, atol=1e-8, rtol=0)
    assert np.ptp(baseline - original) > 10
    protected = (original <= 0) | (points[:, 0] < -0.1)
    np.testing.assert_array_equal(baseline[protected], original[protected])
    np.testing.assert_array_equal(baseline > 0, original > 0)
    assert abs((baseline - original) @ np.tile(area.ravel(), 6)) < 1e-5


def test_transport_accounts_for_area_junctions_capacity_and_export():
    order = np.array([1, 2, 3, 4])
    receiver = np.array([-1, 0, 1, 1, 3])
    areas = np.array([2.0, 4.0, 3.0, 1.0, 2.0])
    cut = np.array([0.0, 0.0, 8.0, 0.0, 10.0])
    capacity = np.array([0.0, 2.0, 0.0, 10.0, 0.0])
    deposit, export = transport(order, receiver, areas, cut, capacity)
    assert np.all((deposit >= 0) & (deposit <= capacity))
    assert deposit[3] == pytest.approx(20 / 3)
    assert deposit[1] > 0 and not export[1:].any()
    assert deposit @ areas + export[0] == pytest.approx(cut @ areas)


def test_inland_sediment_preserves_each_basin_and_excludes_exposed_shelf():
    size = 8
    area = cube_hydrology.face_areas_km2(size, 1100)
    weights = np.tile(area.ravel(), 6)
    table = cube_hydrology.halo(size)
    origin, across, inland, shelf, isolated = table[0, 4, [1, 0, 2, 3, 4]]
    diagonal = table[0, 5, 5]
    space = np.zeros_like(weights)
    space[[origin, across, inland, shelf, isolated, diagonal]] = [10, 8, 2, 40, 8, 9]
    height = 100 - space
    height[shelf] = -1
    deposit = np.zeros_like(weights)
    deposit[[origin, shelf, isolated]] = [10, 4, 5]
    result = material_landscape.settle_basins(deposit, height, space, area)
    group = [origin, across, inland]
    fraction = 10 * weights[origin] / (space[group] @ weights[group])
    np.testing.assert_allclose(result[group], fraction * space[group])
    assert np.all(np.diff((height + result)[group]) > 0)
    np.testing.assert_allclose(result[[shelf, isolated, diagonal]], [4, 5, 0])
    assert np.all((result >= 0) & (result <= space))
    assert result @ weights == pytest.approx(deposit @ weights)
    assert deposit[origin] == 10
    assert not material_landscape.settle_basins(space * 0, height, space, area).any()


def test_shallow_deposit_crosses_cube_seams_without_leaking_or_exceeding_capacity():
    size = 8
    weights = np.tile(cube_hydrology.face_areas_km2(size, 1100).ravel(), 6)
    table = cube_hydrology.halo(size)
    origin, across, inland = table[0, 4, [1, 0, 2]]
    assert origin // size**2 != across // size**2
    assert weights[origin] != weights[inland]
    deposit = np.zeros_like(weights)
    deposit[origin] = 10
    space = np.full_like(weights, 10)
    space[inland] = 2
    active = np.zeros(len(weights), dtype=bool)
    active[[origin, across, inland]] = True
    result = spread_deposit(deposit, space, weights, active, size)
    assert 0 < result[across] < 10 and 0 < result[inland] <= 2
    assert not result[~active].any()
    assert np.all((result >= 0) & (result <= space))
    assert result @ weights == pytest.approx(deposit @ weights)
    np.testing.assert_array_equal(deposit[origin], 10)


@pytest.mark.parametrize("dtype", [np.float32, np.float64])
def test_rock_relief_is_seeded_balanced_and_tapers_into_shallow_water(monkeypatch, dtype):
    size = 100
    settings = replace(config(), shelf_break_depth_m=60)
    area = cube_hydrology.face_areas_km2(size, settings.radius_km)
    initial = np.full((6, size, size), -80.0, dtype=dtype)
    initial[0, :, ::2] = 900
    initial[0, :, 1::2] = 400
    across = cube_hydrology.halo(size)[0, 1:-1, 0]
    initial.flat[across] = -10
    axes = np.tile([0.0, 0.0, 1.0], (6 * 5**2, 1))
    relief = material_coast.coastal_relief(initial, initial, axes, 5, settings)
    half = replace(settings, advanced=replace(settings.advanced, coastal_relief_strength=0.5))
    np.testing.assert_array_equal(
        material_coast.coastal_relief(initial, initial, axes, 5, half), relief / 2
    )
    assert np.any(relief.flat[across]) and np.any(relief[0])
    assert not np.any(relief[initial <= -60])
    assert relief.dtype == dtype
    tolerance = max(1e-10, np.finfo(dtype).eps)
    assert abs((relief * area).sum()) < tolerance * (abs(relief) * area).sum()
    monkeypatch.setattr(_material_blocks, "_BLOCK_SIZE", 151)
    np.testing.assert_array_equal(
        relief, material_coast.coastal_relief(initial, initial, axes, 5, settings, workers=3)
    )
    other = replace(settings, seed=settings.seed + 1)
    assert not np.array_equal(
        relief, material_coast.coastal_relief(initial, initial, axes, 5, other)
    )
    for level in (-10.0, 10.0):
        uniform = np.full_like(initial, level)
        assert not material_coast.coastal_relief(uniform, uniform, axes, 5, settings).any()


def test_collision_spreads_on_the_rear_without_creating_load():
    retained = np.array([0.0, 80.0, 80.0, 830.0, 830.0])
    collision = np.array([True, False, True, False, True])
    cap = np.full(5, 4.6)
    peak, front, plateau, rear = _distributed_section(retained, collision, cap)
    assert np.all(peak <= cap) and plateau[-1] > 0 and peak[0] == 0
    assert rear[2] > rear[1] and front[2] < front[1]
    np.testing.assert_allclose(
        peak * ((front + rear) / 2 + plateau),
        retained * _REFERENCE_CRUST_KM / _AIRY_THICKENING_PER_ELEVATION,
    )


def test_variable_flanks_conserve_sections_and_keep_their_own_slopes():
    retained = np.array([0.0, 80.0, 80.0, 830.0, 830.0])
    collision = np.array([True, False, True, False, True])
    cap = np.full(5, 4.6)
    reference = _distributed_section(retained, collision, cap)[0]
    centre = cube_grid.pixel_directions(np.arange(5), 16)
    groups = np.column_stack((np.zeros(5), np.ones(5), collision))
    length = np.full(5, 60.0)
    slopes = _flank_slopes(centre, length, groups, reference, config())
    np.testing.assert_array_equal(
        slopes, _flank_slopes(centre, length, groups, reference, config())
    )
    assert not np.array_equal(*slopes)
    peak, front, plateau, rear = _distributed_section(retained, collision, cap, slopes)
    np.testing.assert_allclose(front * slopes[0], peak)
    np.testing.assert_allclose(rear * slopes[1], peak)
    np.testing.assert_allclose(
        peak * ((front + rear) / 2 + plateau),
        retained * _REFERENCE_CRUST_KM / _AIRY_THICKENING_PER_ELEVATION,
    )
    assert np.all(peak <= cap) and np.all(plateau >= 0)


def test_splay_transfer_never_borrows_from_another_section():
    groups = np.array([0, 0, 1, 1, 2, 2])
    index = np.array([0, 1, 1, 2, 0, 2])
    area = np.array([1.2, 2.1, 3.7])
    load = np.full(len(index), 200.0)
    change = np.array([-60.0, 0.0, 20.0, 0.0, 0.0, 0.0])
    signal = np.array([-1.0, 1.0, -1.0])
    shift = mountain_collision.transfer(groups, index, area, load, np.full(3, 0.8), change, signal)
    assert shift[0] < 0 and shift[2] > 0 and not shift[4:].any()
    assert np.all(load + change + shift >= 0)
    np.testing.assert_allclose(np.bincount(groups, weights=area[index] * shift), 0, atol=1e-10)


def test_plateau_exchange_crosses_faces_but_not_the_shore():
    radius = 6371
    size = 128
    points = cube_grid.pixel_directions(np.arange(6 * size**2), size)
    centre = np.array([1, 1, 0]) / np.sqrt(2)
    ids = np.flatnonzero(np.linalg.norm(points - centre, axis=1) * radius < 600)
    area = cube_grid.face_areas_km2(size, radius).ravel()[ids % size**2]
    codes = np.full((6, size, size), 4000, dtype=np.uint16)
    faces = ids // size**2
    assert len(np.unique(faces)) == 2
    high = faces == faces.min()
    codes.flat[ids[high]] += 1000
    codes.flat[ids[:2]] = [0, 100]
    original = codes.copy()
    domains = [mountain_collision.Plateau(points[ids], area, np.ones(len(ids)))]
    assert mountain_collision.settle(codes, domains, radius, 0, 1, 1, 2) > 0
    delta = codes.astype(float) - original
    assert not delta.flat[ids[:2]].any()
    assert delta.flat[ids[high]] @ area[high] < 0
    assert abs(delta.flat[ids] @ area) <= area.sum() / 2
    delta.flat[ids] = 0
    assert not delta.any()


def test_highland_runoff_requires_broad_elevated_ground():
    areas = np.full((24, 24), 100.0)
    height = np.zeros((6, *areas.shape))
    height[0, 12, 12] = 5000
    assert np.all(material_landscape._highland_runoff(height, areas) == 1)
    height.fill(5000)
    assert np.all(material_landscape._highland_runoff(height, areas) == 2)


def test_work_grid_borrows_geometry_and_keeps_one_live_field_column():
    mesh = material_grid.material_grid(config(), 6)
    cells = mesh.cells
    assert isinstance(cells, GridColumns)
    assert mesh.cell_xyz is cells.xyz
    assert mesh.cell_lon is cells.column("lon") and mesh.cell_lat is cells.column("lat")
    assert np.shares_memory(cells.column("x"), mesh.cell_xyz)
    rows, targets = cell_edges(cells)
    assert np.shares_memory(targets, cells.neighbors)
    assert targets.dtype == np.int32
    np.testing.assert_array_equal(rows, np.repeat(np.arange(mesh.num_cells), 4))
    borrowed = cells[np.int32(1)]
    assert borrowed.id == 1 and cells[-1].id == mesh.num_cells - 1
    assert [cell.id for cell in cells[1:5:2]] == [1, 3]
    with pytest.raises(IndexError):
        _ = cells[len(cells)]
    with pytest.raises(ValueError):
        borrowed.lon = 30.0
    with pytest.raises(AttributeError):
        cells.column("missing_field")
    with pytest.raises(ValueError):
        set_cell_column(cells, "elevation", np.ones(1))
    heights = cell_column(cells, "elevation")
    assert heights is cells.column("elevation") and heights.dtype == np.float64
    borrowed.elevation = 314.0
    assert heights[1] == 314.0
    set_cell_column(cells, "elevation", np.arange(mesh.num_cells, dtype=float))
    assert heights[1] == borrowed.elevation == 1.0


def test_work_grid_cache_preserves_nullable_fields_and_isolates_mutation():
    mesh = material_grid.material_grid(config(), 6)
    row = mesh.cells[0]
    assert row.distance_to_boundary_km == np.inf and row.habitable_coast is None
    mesh.cells[1].distance_to_boundary_km = None
    row.habitable_coast = False
    row.plate_id = "plate_004"
    assert cell_labels(mesh.cells, "plate_id")[:2].tolist() == ["plate_004", ""]
    assert mesh.cells[1].plate_id is None
    fields = ("distance_to_boundary_km", "habitable_coast", "plate_id")
    snapshot = terrain_pipeline._cell_field_arrays(mesh, fields)
    row.plate_id = None
    row.distance_to_boundary_km = None
    assert np.isnan(mesh.cells.column("distance_to_boundary_km")[0])
    terrain_pipeline._replay_cell_fields(mesh, snapshot)
    assert row.plate_id == "plate_004" and row.distance_to_boundary_km == np.inf
    snapshot["plate_id"][0] = "unrelated"
    restored = pickle.loads(pickle.dumps(mesh, protocol=pickle.HIGHEST_PROTOCOL))
    for values in (
        restored.vertices,
        restored.regions,
        restored.cells.neighbors,
        restored.cell_xyz,
    ):
        assert not values.flags.writeable
    for branch in (restored, deepcopy(mesh)):
        assert branch.cells[0].habitable_coast is False and branch.cells[1].habitable_coast is None
        assert branch.cells[0].plate_id == "plate_004" and branch.cells[1].plate_id is None
        assert branch.cells[0].distance_to_boundary_km == np.inf
        assert branch.cells[1].distance_to_boundary_km is None
        branch.cells[0].plate_id = None
        assert row.plate_id == "plate_004"


def test_work_grid_defaults_follow_cell_schema():
    mesh = material_grid.material_grid(config(), 3)
    sample = mesh.cells[0]
    original = VoronoiCell(
        id=sample.id,
        lon=sample.lon,
        lat=sample.lat,
        x=sample.x,
        y=sample.y,
        z=sample.z,
        area_km2=sample.area_km2,
        neighbors=sample.neighbors,
    )
    for name in VoronoiCell.model_fields:
        assert getattr(sample, name) == getattr(original, name), name


def test_geological_grid_has_shared_vertices_and_reciprocal_edges():
    settings = config()
    mesh = material_grid.material_grid(settings, 12)
    assert not isinstance(mesh, CVTMesh)
    assert len(mesh.vertices) == mesh.num_cells + 2
    assert sum(cell.area_km2 for cell in mesh.cells) == pytest.approx(
        4 * np.pi * settings.radius_km**2
    )
    origins, targets, first, second = material_grid.shared_edges(mesh)
    assert len(origins) == 2 * mesh.num_cells
    assert np.all(origins < targets)
    for origin, target, start, end in zip(origins, targets, first, second, strict=True):
        assert {start, end} == set(mesh.regions[origin]) & set(mesh.regions[target])
    for cell in mesh.cells:
        assert len(set(cell.neighbors)) == 4
        for other in cell.neighbors:
            assert cell.id in mesh.cells[other].neighbors
            assert len(set(mesh.regions[other]) & set(mesh.regions[cell.id])) == 2
    changed = material_grid.material_grid(replace(settings, num_nodes=750), 12)
    np.testing.assert_array_equal(mesh.cell_xyz, changed.cell_xyz)


def test_spherical_shore_crosses_faces():
    settings = config()
    mesh = material_grid.material_grid(settings, 12)
    wet = np.ones(mesh.num_cells, bool)
    wet[0] = False
    distance, source, coast = material_grid.coast_distance(mesh, wet, settings.radius_km)
    np.testing.assert_array_equal(np.sort(mesh.cells[0].neighbors), coast)
    np.testing.assert_array_equal(source[wet], 0)
    expected = settings.radius_km * np.arccos(mesh.cell_xyz[coast] @ mesh.cell_xyz[0]) / 2
    np.testing.assert_allclose(distance[coast], expected)


def test_drainage_height_preserves_area_weighted_reduction_bits():
    size = 65
    height = np.random.default_rng(42).normal(0, 3000, (6, 2 * size, 2 * size))
    with cube_grid.shared_face_areas():
        area = cube_hydrology.face_areas_km2(size, 6371.0)
        fine = cube_hydrology.face_areas_km2(2 * size, 6371.0)
        expected = (height * fine).reshape(6, size, 2, size, 2).sum(axis=(2, 4)) / area
        actual = material_landscape._drainage_height(height, fine, area)
        codes = np.clip(height + 10000, 0, 65535).astype(np.uint16)
        decoded = codes * 0.314 - 2718.28
        streamed = material_landscape._drainage_height(codes, fine, area, 0.314, -2718.28)
        assert (
            streamed.tobytes() == material_landscape._drainage_height(decoded, fine, area).tobytes()
        )
    np.testing.assert_array_equal(actual.view(np.uint64), expected.view(np.uint64))


def test_landscape_displacement_matches_cube_interpolation_across_all_seams():
    size = 10
    delta = np.random.default_rng(42).normal(size=6 * size**2)
    height = np.zeros((6, 2 * size, 2 * size))
    material_landscape._apply_delta(height, delta)
    points = cube_grid.pixel_directions(np.arange(height.size), 2 * size)
    expected = material_landscape.sample_fields(delta[:, None], points, size)
    np.testing.assert_allclose(height.ravel(), expected.ravel(), atol=1e-13)


def test_material_block_allows_detail_to_lower_land_below_sea_level(monkeypatch):
    mesh = material_grid.material_grid(config(), 6)
    for cell in mesh.cells:
        cell.elevation = 27.0
    fields = display_raster.build_display_fields(
        mesh,
        sea_level_m=25,
        radius_km=1100,
        config=display_raster.DisplayConfig(width=32, height=16, coarse_width=32, coarse_height=16),
    )
    monkeypatch.setattr(display_raster, "_detail", lambda xyz, *_: np.full(len(xyz), -7.0))
    block = display_raster.elevation_block(fields, 0, 0, 8, cube_size=16)
    np.testing.assert_array_equal(block, display_raster._encode_dem(np.full((8, 8), 20.0), fields))


def test_erosion_and_deposition_can_move_either_side_of_the_encoded_shore(monkeypatch):
    fields = SimpleNamespace(elevation_min_m=-1000, elevation_max_m=64535)
    surface = SimpleNamespace(
        config=replace(config(), sea_level_offset_m=25, shelf_break_depth_m=0)
    )
    mesh = SimpleNamespace(face_size=5)
    codes = np.full((6, 10, 10), 1024, dtype=np.uint16)
    codes[:, :, ::2] = 1026
    delta = np.repeat([-4.0, 4.0], 75)
    monkeypatch.setattr(material_landscape, "_fabric", lambda *_: np.zeros((150, 5)))
    monkeypatch.setattr(material_landscape, "_land_delta", lambda *_: (delta, delta))
    monkeypatch.setattr(material_seabed, "seabed_delta", lambda *_: (np.zeros(codes.size), 0))
    before = codes > 1025
    result = material_landscape.apply_landscape(mesh, surface, codes, fields)
    after = codes > 1025
    assert (before & ~after).any() and (~before & after).any()
    assert result["shore_crossings"] == np.count_nonzero(before != after)


def test_submerged_slope_follows_the_margin_across_cube_faces():
    settings = replace(config(), sea_level_offset_m=25)
    mesh = material_grid.material_grid(settings, 24)
    size = 160
    depth = np.where(mesh.cell_xyz[:, 0] < 0, 250, 5200)
    native = cube_grid.pixel_directions(np.arange(6 * size**2), size)[:, 0].reshape(6, size, size)
    base = np.where(native < 0, 9750, 4800).astype(np.uint16)
    limits = display_raster.ElevationRange(-9975, 55560)

    def sample(offset, workers):
        angles = np.linspace(0, 2 * np.pi, 1024, endpoint=False)
        ring = np.column_stack((np.full_like(angles, offset), np.cos(angles), np.sin(angles)))
        ring /= np.linalg.norm(ring, axis=1, keepdims=True)
        atlas = SimpleNamespace(
            margin_samples=lambda spacing: ring,
            sources_at=lambda points: points[:, 0] < offset,
        )
        surface = SimpleNamespace(
            config=settings,
            state=SimpleNamespace(owner=depth < 500, atlas=atlas),
            seafloor=SimpleNamespace(subduction=None),
        )
        slope = material_slope.shelf_slope(mesh, surface, depth, base, limits, workers)
        assert slope is not None
        result = base.copy()
        slope.apply(result, 1, 10000, settings.shelf_break_depth_m)
        return result

    result = sample(0, 1)
    np.testing.assert_array_equal(result, sample(0, 3))
    near = abs(native) < 0.006
    assert np.count_nonzero(near.any(axis=(1, 2))) == 4
    assert 6500 < np.median(result[near]) < 8000
    assert np.std(result[near]) > 100
    assert np.mean(sample(0.015, 1)[near] > result[near]) > 0.95
    np.testing.assert_array_equal(result[abs(native) > 0.25], base[abs(native) > 0.25])


def test_slope_displacement_preserves_islands_shoals_and_trenches():
    current = np.full((6, 40, 40), 7000, np.uint16)
    pixels = np.arange(6) * 1600 + 820
    current.flat[pixels] = [10500, 10000, 3500, 4500, 7000, 7000]
    slope = material_slope.ShelfSlope(
        pixels,
        np.array([10500, 10000, 3500, 7000, 7000, 7000], np.uint16),
        np.array([-1500, -2000, 1500, 2000, 4000, -1000]),
        2,
    )
    slope.apply(current, 1, 10000, 130)
    np.testing.assert_array_equal(current.flat[pixels], [10500, 10000, 3500, 4500, 9870, 6000])


def test_archived_shelf_width_reproduces_profile():
    settings = config()
    mesh = material_grid.material_grid(settings, 24)
    dry = mesh.cell_xyz[:, 0] > 0.65
    height = np.where(dry, 500.0, -4500.0)
    for cell in mesh.cells:
        if cell.x > 0.45 and cell.z > 0:
            cell.crust_type = "continental"
    trace = {}
    touched, surface = _shelf_profile(
        mesh,
        height,
        settings,
        10.0,
        np.zeros_like(height),
        np.random.default_rng(42),
        source_fields=trace,
    )
    expected, _ = _shelf_receiver_elevation(
        height[touched],
        distance_km=trace["shelf_distance_m"][touched] / 1000,
        width_km=trace["shelf_coast_width_m"][touched] / 1000,
        footprint_radius_km=np.sqrt(
            np.array([mesh.cells[index].area_km2 for index in touched]) / np.pi
        ),
        noise_fraction=np.zeros_like(surface),
        sea_level_m=0,
        shore_depth_m=10.0,
        break_depth_m=settings.shelf_break_depth_m,
    )
    np.testing.assert_allclose(surface, expected)
    assert np.all(surface < 0) and not dry[touched].any()


@pytest.mark.parametrize("legacy_mesh_cache", [False, True])
def test_standalone_root_and_changed_simulation_grid(tmp_path, monkeypatch, legacy_mesh_cache):
    settings = config()
    cache = CacheConfig(enabled=True)
    monkeypatch.setenv("DREAMULATOR_MESH_CACHE", "")
    monkeypatch.setattr(material_grid, "WORK_FACE_SIZE", 12)
    monkeypatch.setattr(
        terrain_truth, "native_face_pixels", lambda width, height, requested=None: 80
    )

    def forbidden(*args, **kwargs):
        pytest.fail("Root generation and simulation projection must be independent")

    with monkeypatch.context() as scoped:
        assert not hasattr(terrain_pipeline, "generate_cvt_mesh")
        scoped.setattr("dreamulator.map.export.load_cvt_mesh", forbidden)
        standalone = terrain_pipeline.run_terrain_pipeline(
            settings, tmp_path, root_only=True, cache=cache
        )
    assert isinstance(standalone.mesh, CubeWorkGrid)
    assert not (tmp_path / "mesh/cvt_mesh.msgpack.gz").exists()
    assert not (tmp_path / "map.yaml").exists()
    archive_path = tmp_path / "geology/tectonics.json"
    assert json.loads(archive_path.read_text(encoding="utf-8"))["cell_grid"] == "material-eac-v1"
    source_path = tmp_path / "geology/terrain_sources.npz"
    initial_sources, initial_manifest = load_terrain_source_fields(source_path)
    assert initial_manifest["source"]["grid"] == "material-eac-v1"
    original = read_truth(tmp_path)
    ledger = original.meta["material_landscape"]
    assert ledger["work_face_pixels"] == 12
    assert ledger["cut_km3"] == pytest.approx(
        ledger["basin_km3"] + ledger["outlet_km3"] + ledger["export_km3"]
    )
    cubes = read_cube_codes(tmp_path, original.meta).copy()
    if legacy_mesh_cache:
        work_config = replace(settings, num_nodes=6 * 12**2)
        old_key = build_stage_fingerprint("mesh", work_config, geography_hash="material-eac-v1")
        TerrainCache(tmp_path).save("mesh", "incompatible row layout", old_key)
    with monkeypatch.context() as scoped:
        scoped.setattr(terrain_truth, "materialize_truth", forbidden)
        scoped.setattr(terrain_pipeline, "generate_plate_state", forbidden)
        assert not hasattr(terrain_pipeline, "generate_cvt_mesh")
        scoped.setattr("dreamulator.build_precision.material_face_size", lambda nodes: 8)
        replay = terrain_pipeline.run_terrain_pipeline(
            replace(settings, num_nodes=400), tmp_path, cache=cache
        )
    count = 6 * 8**2
    assert isinstance(replay.mesh, CubeWorkGrid) and replay.mesh.num_cells == count
    assert len(replay.terrane_id) == count
    assert len(replay.continent_framework.craton_code) == count
    assert sorted(index for plate in replay.plates for index in plate.cell_ids) == list(
        range(count)
    )
    truth = read_truth(tmp_path)
    np.testing.assert_array_equal(original.values, truth.values)
    np.testing.assert_array_equal(cubes, read_cube_codes(tmp_path, truth.meta))
    np.testing.assert_array_equal(standalone.contacts.arcs_xyz, replay.contacts.arcs_xyz)
    sources, manifest = load_terrain_source_fields(source_path)
    assert manifest["source"]["grid"] == "material-eac-v1"
    assert (
        manifest["source"]["terrain_fingerprint"]
        == initial_manifest["source"]["terrain_fingerprint"]
    )
    # The standalone diagnostic also writes its working-grid samples. The native
    # pipeline aggregates directly to the requested simulation grid, separately.
    assert initial_sources.keys() - sources.keys() == {"writeback_m", "writeback_water_fraction"}
    for name, field in sources.items():
        np.testing.assert_array_equal(field, initial_sources[name], err_msg=name)
    assert json.loads(archive_path.read_text(encoding="utf-8"))["cell_grid"] == replay.mesh.grid_id
    assert len(sources["xyz"]) == 6 * 12**2
    assert manifest["source"]["truth_sha256"] == original.meta["sha256"]
    with np.load(tmp_path / "geology/tectonics.npz") as archive:
        np.testing.assert_array_equal(archive["cell_source"], replay.initial_tectonics.owner)
    with pytest.raises(ValueError, match="separate directory"):
        terrain_pipeline.run_terrain_pipeline(settings, tmp_path, root_only=True)


def test_standalone_refuses_nonmaterial_world(tmp_path):
    with pytest.raises(ValueError, match="Standalone roots"):
        terrain_pipeline.run_terrain_pipeline(
            replace(config(), plate_algorithm="cortial2019"), tmp_path, root_only=True
        )


def test_uncached_root_ignores_simulation_phase_and_order(tmp_path, monkeypatch):
    monkeypatch.setattr(material_grid, "WORK_FACE_SIZE", 12)
    monkeypatch.setattr(
        terrain_truth, "native_face_pixels", lambda width, height, requested=None: 80
    )
    settings = config()
    first, second = tmp_path / "first", tmp_path / "second"
    monkeypatch.setattr("dreamulator.build_precision.material_face_size", lambda nodes: 8)
    original = terrain_pipeline.run_terrain_pipeline(settings, first)
    monkeypatch.setattr("dreamulator.build_precision.material_face_size", lambda nodes: 12)
    changed = terrain_pipeline.run_terrain_pipeline(settings, second)
    assert original.mesh.face_size == 8 and changed.mesh.face_size == 12
    for folder in (first, second):
        assert not (folder / "terrain/truth.tif").exists()
    assert (first / "terrain/truth.cube.npy").read_bytes() == (
        second / "terrain/truth.cube.npy"
    ).read_bytes()
    np.testing.assert_array_equal(read_truth(first).values, read_truth(second).values)
    assert (first / "terrain/truth.tif").is_file()
    for filename in ("terrain_sources.npz", "tectonics.npz"):
        with (
            np.load(first / "geology" / filename) as baseline,
            np.load(second / "geology" / filename) as candidate,
        ):
            assert set(baseline.files) == set(candidate.files)
            for key in set(baseline.files) - {"cell_plate", "cell_source", "cell_reworked"}:
                np.testing.assert_array_equal(baseline[key], candidate[key], err_msg=key)


def test_native_simulation_reuses_root_without_cvt_or_tiff(tmp_path, monkeypatch):
    import yaml

    from dreamulator.map import truth_sampling
    from dreamulator.map.export import find_mesh_file, load_surface_grid
    from dreamulator.map.terrain_cache import CacheConfig

    monkeypatch.setenv("DREAMULATOR_MESH_CACHE", "")
    monkeypatch.setattr(material_grid, "WORK_FACE_SIZE", 12)
    monkeypatch.setattr(
        terrain_truth, "native_face_pixels", lambda width, height, requested=None: 80
    )

    def forbidden(*args, **kwargs):
        pytest.fail("Unexpected CVT, TIFF, or regeneration of the native root")

    assert not hasattr(terrain_pipeline, "generate_cvt_mesh")
    monkeypatch.setattr(terrain_truth, "read_truth", forbidden)
    monkeypatch.setattr(truth_sampling, "sample_truth_to_mesh", forbidden)
    hashes = set()
    for size in (8, 12):
        result = terrain_pipeline.run_terrain_pipeline(
            config(), tmp_path, cache=CacheConfig(enabled=True), simulation_face_size=size
        )
        mesh = load_surface_grid(find_mesh_file(tmp_path))
        assert mesh.num_cells == 6 * size**2
        assert mesh.face_size == size
        assert len(result.initial_tectonics.codes) == mesh.num_cells
        assert {c.plate_id for c in mesh.cells} == {p.id for p in result.plates}
        assert result.elevation_grid.shape == (64, 128)
        meta = yaml.safe_load((tmp_path / "map.yaml").read_text(encoding="utf-8"))
        assert meta["simulation_grid"]["id"] == mesh.grid_id
        archive = json.loads((tmp_path / "geology/tectonics.json").read_text(encoding="utf-8"))
        assert archive["cell_grid"] == mesh.grid_id
        truth = json.loads((tmp_path / "terrain/truth.json").read_text(encoding="utf-8"))
        hashes.add(truth["cube"]["sha256"])
        assert truth["derived"]["simulation_grid"]["id"] == mesh.grid_id
        monkeypatch.setattr(terrain_truth, "materialize_truth", forbidden)
    assert len(hashes) == 1


def test_native_simulation_rejects_legacy_world_and_incompatible_modes(tmp_path, monkeypatch):
    monkeypatch.setattr(
        terrain_truth, "native_face_pixels", lambda width, height, requested=None: 80
    )
    target = tmp_path / "map.yaml"
    target.write_text("pipeline_version: 2.0-cvt", encoding="utf-8")
    for options, match in (
        ({}, "separate directory"),
        ({"root_only": True}, "complete automatic"),
        ({"simulation_face_size": 1}, "face size"),
    ):
        with pytest.raises(ValueError, match=match):
            terrain_pipeline.run_terrain_pipeline(
                config(), tmp_path, **{"simulation_face_size": 8, **options}
            )
    assert target.read_text(encoding="utf-8") == "pipeline_version: 2.0-cvt"
    assert list(tmp_path.iterdir()) == [target]


def test_automatic_material_grid_samples_the_native_root(tmp_path, monkeypatch):
    import yaml

    from dreamulator.map.export import find_mesh_file, load_surface_grid

    monkeypatch.setattr(material_grid, "WORK_FACE_SIZE", 12)
    monkeypatch.setattr(
        terrain_truth, "native_face_pixels", lambda width, height, requested=None: 80
    )
    monkeypatch.setattr("dreamulator.build_precision.material_face_size", lambda nodes: 8)
    assert not hasattr(terrain_pipeline, "generate_cvt_mesh")
    settings = config()
    result = terrain_pipeline.run_terrain_pipeline(settings, tmp_path)
    mesh = load_surface_grid(find_mesh_file(tmp_path))
    assert mesh.grid_id == "eac-v1:face-row-column:8"
    assert mesh.num_cells == 6 * 8**2
    assert result.elevation_grid.shape == (settings.export_height, settings.export_width)
    meta = yaml.safe_load((tmp_path / "map.yaml").read_text(encoding="utf-8"))
    assert meta["simulation_grid"]["id"] == mesh.grid_id
    assert meta["terrain_product"]["authority"] == "cube"
    assert np.load(tmp_path / "terrain/truth.cube.npy").shape == (6, 80, 80)


def test_browser_cap_preserves_rotation_membership_and_order(monkeypatch):
    from types import SimpleNamespace

    from dreamulator.map import terrane_atlas

    rng = np.random.default_rng(528)
    points = rng.normal(size=(3000, 3))
    points /= np.linalg.norm(points, axis=1)[:, None]
    pole = points[7].copy()
    bound = 0.125
    points[0] = [bound / pole[0], 0, 0]
    axis = np.array([1.0, 0, 0])
    points[1:4, 0] = [np.nextafter(bound, 0), bound, np.nextafter(bound, 1)]
    expected = terrane_atlas._inside_cap(points, pole, bound)
    edge = terrane_atlas._inside_cap(points, axis, bound)
    with monkeypatch.context() as scoped:
        scoped.setattr(terrane_atlas, "sys", SimpleNamespace(platform="emscripten"))
        np.testing.assert_array_equal(terrane_atlas._inside_cap(points, pole, bound), expected)
        np.testing.assert_array_equal(terrane_atlas._inside_cap(points, axis, bound), edge)
        assert terrane_atlas._inside_cap(points[:0], pole, bound).size == 0
    assert 1 not in edge and 2 not in edge and 3 in edge
