"""Independent least-squares and topology checks for spherical region contraction."""

from itertools import combinations

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.paleo_kinematics import fit_rotation
from dreamulator.map.plate_drift import _rotation_samples
from dreamulator.map.plate_fan import solve_plate_fan
from dreamulator.map.plate_generator import coherent_velocity_field
from dreamulator.map.plate_regions import merge_rotation_regions, select_rotation_exchanges
from dreamulator.map.sphere_points import fibonacci_sphere


def flow(points):
    return coherent_velocity_field(
        points, np.array([0.6, 0, -0.8]), 5.0, [(np.array([0, 1, 0]), 2.3)]
    )


def test_each_contraction_minimizes_direct_shared_rotation_residual():
    size = 21
    fan = solve_plate_fan(fibonacci_sphere(size))
    result = merge_rotation_regions(fan, flow, 4)
    mesh = fan.material_mesh()
    points, weights, velocity = _rotation_samples(
        mesh.vertices[mesh.triangles], mesh.partition().area_sr, flow
    )
    owner = np.repeat(mesh.plate, 3)
    labels = np.arange(size)

    def error(mask):
        pole = fit_rotation(points[mask], velocity[mask], weights[mask])
        delta = np.cross(pole, points[mask]) - velocity[mask]
        return weights[mask] @ np.sum(delta**2, axis=1)

    for step, pair in enumerate(result.children):
        edges = np.unique(np.sort(labels[fan.owners], axis=1), axis=0)
        edges = edges[edges[:, 0] != edges[:, 1]]
        assert len(edges) == 3 * (size - step) - 6
        neighbours = {index: set() for index in np.unique(labels)}
        for left, right in edges:
            neighbours[left].add(right)
            neighbours[right].add(left)
        masks = {index: labels[owner] == index for index in neighbours}
        costs = {index: error(mask) for index, mask in masks.items()}
        options = [
            (error(masks[left] | masks[right]) - costs[left] - costs[right], left, right)
            for left, right in edges
            if len(neighbours[left] & neighbours[right]) == 2
        ]
        best, left, right = min(options)
        np.testing.assert_array_equal(pair, [left, right])
        assert result.cost_increments[step] == pytest.approx(best, abs=1e-12, rel=1e-12)
        labels[np.isin(labels, pair)] = size + step
    np.testing.assert_array_equal(result.labels, np.unique(labels, return_inverse=True)[1])
    expected = sum(error(labels[owner] == index) for index in np.unique(labels))
    assert result.initial_error + result.cost_increments.sum() == pytest.approx(expected)
    np.testing.assert_allclose(result.area_sr, np.bincount(result.labels, weights=fan.area_sr))
    assert result.area_sr.sum() == pytest.approx(4 * np.pi)


def test_coordinates_reference_rotation_and_reordering_preserve_groups():
    points = fibonacci_sphere(75)
    reference = merge_rotation_regions(solve_plate_fan(points), flow, 11)
    rotation = Rotation.from_rotvec([0.6, -0.4, 0.7]).as_matrix()
    pole = np.array([1.2, 0.3, -0.7])
    order = np.random.default_rng(74).permutation(len(points))
    fan = solve_plate_fan(points[order] @ rotation.T)

    def changed(points):
        return flow(points @ rotation) @ rotation.T + np.cross(pole, points)

    moved = merge_rotation_regions(fan, changed, 11)
    np.testing.assert_array_equal(moved.labels, reference.labels[order])
    np.testing.assert_allclose(moved.cost_increments, reference.cost_increments, atol=1e-12)
    np.testing.assert_allclose(moved.poles_cm_yr, reference.poles_cm_yr @ rotation.T + pole)


def test_rigid_field_and_zero_velocity_do_not_require_nonzero_merge_cost():
    fan = solve_plate_fan(fibonacci_sphere(23))
    pole = np.array([0.6, -1.8, 0.41])
    rigid = merge_rotation_regions(fan, lambda points: np.cross(pole, points), 6)
    np.testing.assert_allclose(rigid.poles_cm_yr, np.tile(pole, (6, 1)), atol=1e-12)
    assert rigid.cost_increments.sum() + rigid.initial_error < 1e-24
    first = merge_rotation_regions(fan, np.zeros_like, 4)
    second = merge_rotation_regions(fan, np.zeros_like, 4)
    np.testing.assert_array_equal(first.children, second.children)
    np.testing.assert_array_equal(first.cost_increments, 0)
    untouched = merge_rotation_regions(fan, flow, len(fan.sites))
    np.testing.assert_array_equal(untouched.labels, np.arange(len(fan.sites)))
    assert not len(untouched.children)


def test_invalid_region_count_or_flow_is_rejected():
    fan = solve_plate_fan(fibonacci_sphere(15))
    for count in (2, 16, 5.4):
        with pytest.raises(ValueError, match="four plates"):
            merge_rotation_regions(fan, flow, count)
    with pytest.raises(ValueError, match="finite velocity"):
        merge_rotation_regions(fan, lambda points: np.full_like(points, np.nan), 5)


def test_global_exchange_matches_exhaustive_refits_with_competing_bids():
    points = fibonacci_sphere(200)
    owners = np.tile([2, 4, 10, 13, 18], 40)
    weights = np.linspace(0.01, 0.05, len(points))
    velocity = flow(points)
    pairs = np.array([*combinations(np.unique(owners), 2), (2, 4), (13, 4)])
    rng = np.random.default_rng(31)
    transfers = [
        rng.choice(np.flatnonzero(np.isin(owners, pair)), 23, replace=False) for pair in pairs
    ]

    def error(labels):
        total = 0.0
        for plate in np.unique(labels):
            mask = labels == plate
            pole = fit_rotation(points[mask], velocity[mask], weights[mask])
            delta = np.cross(pole, points[mask]) - velocity[mask]
            total += weights[mask] @ np.sum(delta**2, axis=1)
        return total

    selected, gains = select_rotation_exchanges(points, weights, velocity, owners, pairs, transfers)
    original = error(owners)
    best = 0.0
    for count in (1, 2):
        for group in combinations(range(len(pairs)), count):
            if len(np.unique(pairs[list(group)])) != 2 * count:
                continue
            labels = owners.copy()
            for slot in group:
                changed = transfers[slot]
                labels[changed] = pairs[slot].sum() - owners[changed]
            gain = original - error(labels)
            assert gains[list(group)].sum() == pytest.approx(gain, abs=1e-12)
            best = max(best, gain)
    assert len(np.unique(pairs[selected])) == 2 * len(selected)
    assert gains[selected].sum() == pytest.approx(best, abs=1e-12)
    assert best > gains.max() > 0


def test_exchange_preserves_rigid_rotation_and_rejects_invalid_moves():
    points = fibonacci_sphere(100)
    owners = np.arange(100) % 4
    weights = np.ones(100)
    velocity = np.cross([2.0, -0.8, 1.0], points)
    pairs = np.array([[0, 1]])
    arguments = points, weights, velocity, owners, pairs
    selected, gains = select_rotation_exchanges(*arguments, [np.array([0, 1, 5])])
    assert len(selected) == 0
    np.testing.assert_allclose(gains, 0.0, atol=1e-12)
    for invalid in ([0, 0], [2], [-1], [100], np.flatnonzero(owners == 1)):
        with pytest.raises(ValueError):
            select_rotation_exchanges(*arguments, [np.asarray(invalid)])
