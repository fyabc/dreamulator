from dataclasses import replace
from types import SimpleNamespace

import numpy as np
import pytest
from scipy.spatial import cKDTree

from dreamulator.map import cube_grid, material_arcs, material_headlands, material_lowlands
from dreamulator.map.pipeline_types import TerrainPipelineConfig, lonlat_to_xyz
from dreamulator.map.subduction_surface import subduction_bands
from dreamulator.map.tectonic_contacts import ContactKind, ContactRegister


def _arc(count, radius, offset):
    angles = np.linspace(-0.15, 0.15, count + 1)
    vertices = np.column_stack((np.cos(angles), np.sin(angles), np.zeros_like(angles)))
    arcs = np.stack([vertices[:-1], vertices[1:]], axis=1)
    normal = np.tile([0.0, 0, 1], (count, 1))
    centre = material_headlands.unit(arcs.sum(axis=1))
    return ContactRegister(
        **{
            **dict.fromkeys(ContactRegister.__annotations__),
            "kind": np.full(count, ContactKind.ISLAND_ARC),
            "arc_reachable": np.ones(count, bool),
            "arcs_xyz": arcs,
            "upper_side": np.ones(count, int),
            "toward_second_xyz": normal,
            "edge_plates": np.array([[0, 1]]),
            "parent_edge": np.zeros(count, int),
            "length_km": np.diff(angles) * radius,
            "closing_cm_yr": np.linspace(1, 4, count),
            "sliding_cm_yr": np.zeros(count),
            "arc_xyz": centre * np.cos(offset / radius) + normal * np.sin(offset / radius),
        }
    )


def test_arc_migration_stops_at_first_obstruction_and_skips_other_contacts(monkeypatch):
    contacts = _arc(4, 6371, 250)
    contacts.kind[2] = ContactKind.CONTINENTAL_ARC
    contacts.arc_reachable[3] = False
    atlas = SimpleNamespace(
        plates_at=lambda points: np.ones(len(points)),
        sources_at=lambda points: np.array([0, 275 < points[1, 2] * 6371 < 300]),
    )
    monkeypatch.setattr(material_arcs, "noise", lambda *args: np.ones(2))
    fixed = material_arcs.fronts(contacts, atlas, 6371, 250, 42, variation=0)
    np.testing.assert_allclose(fixed.arc_xyz, contacts.arc_xyz)
    result = material_arcs.fronts(contacts, atlas, 6371, 250, 42)
    distances = 6371 * np.arcsin(result.arc_xyz[:, 2])
    assert distances[0] > 350 and 265 < distances[1] < 276
    np.testing.assert_array_equal(result.arc_xyz[2:], contacts.arc_xyz[2:])


def test_shifted_platform_keeps_volume_trench_and_matches_work_sites():
    size = 96
    shape = (6, size, size)
    config = TerrainPipelineConfig(radius_km=6371, initial_boundary_age_my=20, seed=42)
    contacts = _arc(60, config.radius_km, 350)
    fixed = subduction_bands(contacts, config, shape=shape)
    migrated = subduction_bands(contacts, config, shape=shape, cube_size=size)
    areas = np.tile(cube_grid.face_areas_km2(size, config.radius_km).ravel(), 6)
    assert migrated.platform_m @ areas == pytest.approx(fixed.platform_m @ areas, rel=1e-12)
    assert np.all(migrated.platform_m >= 0)
    assert not np.array_equal(migrated.platform_m, fixed.platform_m)
    np.testing.assert_array_equal(migrated.trench_m, fixed.trench_m)
    sites = cube_grid.to_engine_xyz(cube_grid.pixel_directions(np.arange(len(areas)), size))
    sampled = subduction_bands(contacts, config, sites=sites, cube_size=size)
    original = subduction_bands(contacts, config, sites=sites)
    assert sampled.platform_m @ areas == pytest.approx(original.platform_m @ areas, rel=1e-12)
    np.testing.assert_allclose(sampled.platform_m, migrated.platform_m, atol=0.01, rtol=0)
    inactive = replace(contacts, arc_reachable=np.zeros(60, bool))
    assert not subduction_bands(inactive, config, shape=shape, cube_size=size).platform_m.any()


def test_rear_branch_stays_attached_but_does_not_span_the_trench(monkeypatch):
    monkeypatch.setattr(material_arcs, "noise", lambda points, *args: np.zeros(len(points)))
    config = TerrainPipelineConfig(
        seed=42, shelf_break_depth_m=60, coastal_plain_max_elevation_m=500
    )
    spine = np.array([[1.0, 0.0, 0.0]])
    inland = np.array([[0.0, 1.0, 0.0]])
    points = material_headlands.unit(np.array([[1, 0, 0], [1, -0.1, 0], [1, 0.2, 0]]))
    shelf, crest, count = material_arcs.rear_branches(
        spine, inland, np.array([2000]), points, 6371, 125, config, np.random.default_rng(42)
    )
    assert count == 1 and crest[0] > 0
    np.testing.assert_array_equal(shelf, [1, 0, 0])


def test_hotspot_intervals_keep_endpoints_and_age_order_across_dateline():
    chain = [
        SimpleNamespace(lon=lon, lat=0, age_myr=age, base_radius_km=90)
        for age, lon in enumerate([176, 178, 180, -178, -176])
    ]
    points, ages = material_arcs.episodes(chain, np.random.default_rng(42), 6371)
    np.testing.assert_allclose(points[[0, -1]], [lonlat_to_xyz(176, 0), lonlat_to_xyz(-176, 0)])
    assert np.all(points[:, 0] < -0.99)
    np.testing.assert_array_equal(ages[[0, -1]], [0, 4])
    assert np.all(np.diff(ages) > 0) and np.ptp(np.diff(ages)) > 0


def test_headland_stops_at_plate_crossing_even_when_owner_returns():
    roots = {
        "coast": np.array([[1.0, 0, 0]]),
        "direction": np.array([[0.0, 1, 0]]),
        "plate": np.array([2]),
        "strength_m": np.array([3000.0]),
    }
    atlas = SimpleNamespace(
        plates_at=lambda points: np.where((points[:, 2] > 0.012) & (points[:, 2] < 0.02), 1, 2)
    )
    fields = SimpleNamespace(pressure=np.full((6, 16, 16), 2000.0))
    tracks = material_headlands.paths(
        roots, fields, np.full((6, 64, 64), 3000), 6371, 1, atlas, cKDTree([[-1, 0, 0]])
    )
    np.testing.assert_array_equal(tracks["reach_km"], [80])


def test_mountain_lowlands_protect_sea_lake_and_crests_and_limit_deep_cuts():
    config = TerrainPipelineConfig(
        radius_km=1000, coastal_plain_width_km=100, coastal_plain_max_elevation_m=500, seed=42
    )
    source = np.full((6, 192, 192), 6100, dtype="u2")
    source[0] = 4900
    source[1, :15] = 7800
    source[2, 80:105, 80:105] = 4600
    codes = source.copy()
    assert material_lowlands.lowlands(codes, config, -5000, 1, 1) > 0
    assert (codes <= source).all() and (source - codes).max() <= 1000
    np.testing.assert_array_equal(codes > 5000, source > 5000)
    np.testing.assert_array_equal(codes[[0, 2]], source[[0, 2]])
    np.testing.assert_array_equal(codes[1, :15], source[1, :15])
    repeat = source.copy()
    material_lowlands.lowlands(repeat, config, -5000, 1, 2)
    np.testing.assert_array_equal(codes, repeat)
