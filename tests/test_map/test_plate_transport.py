"""Analytic material overlays and independent spherical Voronoi checks."""

import numpy as np
import pytest
from scipy.spatial import SphericalVoronoi
from scipy.spatial.transform import Rotation

from dreamulator.map.paleo_kinematics import rotation_matrices
from dreamulator.map.plate_footprint import footprint_coverage, plate_contacts
from dreamulator.map.plate_transport import spherical_partition, transport_plates


def octants():
    vertices = np.array([[1, 0, 0], [0, 1, 0], [-1, 0, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]])
    regions = [[pole, start, (start + 1) % 4] for pole in (4, 5) for start in range(4)]
    return vertices[regions].sum(axis=1) / np.sqrt(3), vertices, regions


def verify_ledger(result):
    material = result.exclusive_km2.copy()
    covered = result.exclusive_km2.sum()
    for part in result.overlaps:
        assert np.all(np.diff(part.cells, axis=1) > 0)
        assert np.all(part.area_km2 > 0)
        np.add.at(material, part.cells, part.area_km2[:, None])
        covered += part.area_km2.sum()
    np.testing.assert_allclose(material, result.cell_area_km2, atol=1e-12, rtol=1e-12)
    np.testing.assert_allclose(covered + result.gap_km2, material.sum(), rtol=1e-13)


@pytest.mark.parametrize("angle", [0.0, 1e-8, 0.2, -0.7, np.pi / 2, 2.1, np.pi])
def test_two_hemispheres_leave_a_lune(angle):
    rotations = rotation_matrices(np.array([[0, 0, angle], [0, 0, 0]]), 1.0)
    owners = np.tile([0, 0, 1, 1], 2)
    result = transport_plates(*octants(), owners, rotations, radius_km=3, batch_size=1)
    verify_ledger(result)
    np.testing.assert_allclose(result.gap_km2, 2 * abs(angle) * 9, atol=1e-13, rtol=0)
    np.testing.assert_allclose(result.cell_area_km2, np.pi * 9 / 2, atol=1e-13, rtol=0)
    if angle == 0:
        assert result.overlaps == ()
        np.testing.assert_array_equal(result.exclusive_km2, result.cell_area_km2)


@pytest.mark.parametrize("copies", [3, 4])
def test_multiway_coverage_does_not_count_pairwise_lenses_twice(copies):
    owners = np.zeros(8, dtype=int)
    owners[:copies] = np.arange(copies)
    rotations = Rotation.from_euler("z", -np.arange(copies)[:, None] * np.pi / 2).as_matrix()
    result = transport_plates(*octants(), owners, rotations, radius_km=1, batch_size=3)
    verify_ledger(result)
    assert len(result.overlaps) == 1
    np.testing.assert_array_equal(result.overlaps[0].cells, [np.arange(copies)])
    np.testing.assert_allclose(result.overlaps[0].area_km2, [np.pi / 2], rtol=1e-14)
    np.testing.assert_allclose(result.gap_km2, (copies - 1) * np.pi / 2, rtol=1e-14)


def test_partial_triple_coverage_retains_only_the_disjoint_pairs():
    owners = np.zeros(8, dtype=int)
    owners[:3] = [0, 1, 2]
    angles = np.array([0, -np.pi / 2 + 0.2, -np.pi + 0.4])
    rotations = Rotation.from_euler("z", angles[:, None]).as_matrix()
    result = transport_plates(*octants(), owners, rotations, radius_km=1)
    verify_ledger(result)
    pair, triple = result.overlaps
    np.testing.assert_array_equal(pair.cells, [[0, 1], [1, 2]])
    np.testing.assert_allclose(pair.area_km2, [0.2, 0.2], atol=1e-14, rtol=0)
    np.testing.assert_allclose(triple.area_km2, [np.pi / 2 - 0.4], atol=1e-14, rtol=0)


def test_corotation_and_material_reordering_on_irregular_cells():
    rng = np.random.default_rng(106)
    centres = rng.normal(size=(201, 3))
    centres /= np.linalg.norm(centres, axis=1, keepdims=True)
    mesh = SphericalVoronoi(centres)
    mesh.sort_vertices_of_regions()
    owner = np.argmax(centres, axis=1)
    rotations = Rotation.from_rotvec(rng.normal(size=(3, 3)) * 0.3).as_matrix()
    shared = np.repeat(rotations[:1], 3, axis=0)
    common = transport_plates(centres, mesh.vertices, mesh.regions, owner, shared, radius_km=1)
    assert common.overlaps == ()
    np.testing.assert_allclose(common.exclusive_km2, mesh.calculate_areas(), atol=1e-13, rtol=0)
    first = transport_plates(centres, mesh.vertices, mesh.regions, owner, rotations, radius_km=1)
    verify_ledger(first)
    order = rng.permutation(len(owner))
    second = transport_plates(
        centres[order],
        mesh.vertices,
        [mesh.regions[index][::-1] for index in order],
        owner[order],
        rotations,
        radius_km=2,
        batch_size=7,
    )
    verify_ledger(second)
    np.testing.assert_allclose(first.exclusive_km2[order], second.exclusive_km2 / 4, atol=1e-13)
    for normal, changed in zip(first.overlaps, second.overlaps, strict=True):
        restored = np.sort(order[changed.cells], axis=1)
        sort = np.lexsort(restored.T[::-1])
        np.testing.assert_array_equal(normal.cells, restored[sort])
        np.testing.assert_allclose(normal.area_km2, changed.area_km2[sort] / 4, atol=1e-13)


def test_non_rotation_and_partial_sphere_rejected():
    centres, vertices, regions = octants()
    owners = np.zeros(8, dtype=int)
    for invalid in (np.diag([-1, 1, 1]), np.eye(3) * 1.5, np.full((3, 3), np.nan)):
        with pytest.raises(ValueError):
            transport_plates(centres, vertices, regions, owners, invalid[None], radius_km=1)
    with pytest.raises(ValueError, match="cover"):
        transport_plates(
            centres[:-1], vertices, regions[:-1], owners[:-1], np.eye(3)[None], radius_km=1
        )


def test_duplicate_octant_cannot_cancel_an_equal_area_hole():
    centres, vertices, regions = octants()
    centres[0], regions[0] = centres[1], regions[1]
    with pytest.raises(ValueError, match="neighbour"):
        transport_plates(centres, vertices, regions, np.zeros(8, int), np.eye(3)[None], radius_km=1)


@pytest.mark.parametrize("angle", [0.0, 1e-7, 0.23, np.pi / 2])
def test_independent_grid_splits_each_octant_by_the_exact_lune(angle):
    centres, vertices, regions = octants()
    source = spherical_partition(centres, vertices, regions)
    rotation = Rotation.from_euler("z", angle)
    solver = spherical_partition(rotation.apply(centres), rotation.apply(vertices), regions)
    coverage = footprint_coverage(source, solver, radius_km=3, batch_size=1)
    matrix = np.zeros((8, 8))
    np.add.at(matrix, (coverage.face, coverage.cell), coverage.area_km2)
    expected = np.eye(8) * (np.pi / 2 - angle)
    expected[np.arange(8), [3, 0, 1, 2, 7, 4, 5, 6]] += angle
    np.testing.assert_allclose(matrix, 9 * expected, atol=1e-13, rtol=0)
    values = np.arange(8) + 0.5
    fragments = coverage.distribute(values, source.area_sr * 9)
    np.testing.assert_allclose(coverage.collect(fragments), values, atol=1e-13, rtol=0)
    weights = np.arange(8) * 0.25
    changed = coverage.collect(fragments * weights[coverage.cell])
    np.testing.assert_allclose(changed, values * (expected @ weights) / (np.pi / 2), atol=1e-13)


def test_grid_exchange_is_reciprocal_with_different_face_counts():
    source = spherical_partition(*octants())
    points = np.random.default_rng(32).normal(size=(111, 3))
    points /= np.linalg.norm(points, axis=1, keepdims=True)
    mesh = SphericalVoronoi(points)
    mesh.sort_vertices_of_regions()
    solver = spherical_partition(points, mesh.vertices, mesh.regions)
    first = footprint_coverage(source, solver, radius_km=1, batch_size=23)
    second = footprint_coverage(solver, source, radius_km=1)
    matrix = np.zeros((8, len(points)))
    np.add.at(matrix, (first.face, first.cell), first.area_km2)
    np.testing.assert_allclose(matrix.sum(axis=0), mesh.calculate_areas(), atol=1e-13, rtol=0)
    np.add.at(matrix, (second.cell, second.face), -second.area_km2)
    np.testing.assert_allclose(matrix, 0, atol=1e-13)


@pytest.mark.parametrize("junction", [True, False])
def test_oriented_arcs_are_independent_of_face_vertex_order_and_winding(junction):
    centres, vertices, regions = octants()
    names = np.array(["east", "north", "west", "south", "front", "back"])
    plates = np.array(["one"] * 4 + ["two"] * 2 + ["three" if junction else "two"] * 2)
    source = spherical_partition(centres, vertices, regions)
    arcs = plate_contacts(source, names, plates)
    ids, counts = np.unique(arcs.nodes, return_counts=True)
    assert sorted(ids[counts == 3]) == (["east", "west"] if junction else [])
    assert len(arcs.nodes) == (6 if junction else 4)
    pole = np.cross(arcs.endpoints_xyz[:, 0], arcs.endpoints_xyz[:, 1])
    side = (pole[:, None] * centres[arcs.faces]).sum(axis=2)
    assert np.all(side[:, 0] > 0) and np.all(side[:, 1] < 0)
    inverted = spherical_partition(
        centres[::-1], vertices[::-1], (5 - np.asarray(regions)[::-1, ::-1]).tolist()
    )
    other = plate_contacts(inverted, names[::-1], plates[::-1])
    for key in ("nodes", "plates", "endpoints_xyz"):
        np.testing.assert_array_equal(getattr(arcs, key), getattr(other, key))
    with pytest.raises(ValueError, match="unique"):
        plate_contacts(source, np.repeat("same", len(names)), plates)
