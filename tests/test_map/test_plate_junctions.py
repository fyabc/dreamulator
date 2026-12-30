"""Constrained motion of spherical three-way plate contacts."""

from dataclasses import replace

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.plate_fan import solve_plate_fan, spread_directions
from dreamulator.map.plate_junctions import _area_system, _objective, relax_plate_contacts
from dreamulator.map.sphere_points import fibonacci_sphere


def material(points, axis=(1.0, 0.0, 0.0)):
    projection = points @ axis
    return 1 + projection**2, 2 * projection[:, None] * axis


def uniform(points):
    return np.ones(len(points)), np.zeros_like(points)


def test_endpoint_variations_agree_with_independent_spherical_differences():
    fan = solve_plate_fan(fibonacci_sphere(12))
    points = fan.junctions
    counts = np.arange(len(fan.endpoints)) % 9 + 2
    first, last = points[fan.endpoints].transpose(1, 0, 2)
    sign = np.sign(np.sum(np.cross(first, last) * fan.interiors[fan.owners[:, 0]], axis=1))
    _, jacobian = _area_system(fan, points, sign)
    _, gradient, _ = _objective(points, fan.endpoints, counts, material)
    offsets = np.cross(points, np.random.default_rng(37).normal(size=points.shape))
    step = 1e-5
    areas, costs = [], []
    for factor in (step, -step, 2 * step, -2 * step):
        moved = points + factor * offsets
        moved /= np.linalg.norm(moved, axis=1, keepdims=True)
        mesh = replace(fan, junctions=moved).material_mesh()
        areas.append(np.bincount(mesh.plate, weights=mesh.partition().area_sr))
        costs.append(_objective(moved, fan.endpoints, counts, material)[0])
    coefficients = np.array([8, -8, -1, 1]) / (12 * step)
    actual = coefficients @ np.array(areas)
    np.testing.assert_allclose(actual[1:], jacobian @ offsets.ravel(), atol=1e-9, rtol=0)
    assert coefficients @ costs == pytest.approx(np.sum(gradient * offsets), abs=1e-8)


def test_uniform_tetrahedron_is_stationary():
    sites = np.array([[1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]]) / np.sqrt(3)
    fan = solve_plate_fan(sites)
    result = relax_plate_contacts(fan, uniform, max_spacing_rad=0.12)
    np.testing.assert_array_equal(result.contacts.mesh.vertices[:4], fan.junctions)
    np.testing.assert_array_equal(result.halvings, 0)


@pytest.mark.parametrize("force", [uniform, material])
def test_junctions_move_without_losing_area_or_plate_pairs(force):
    shares = np.array([1.0] * 13 + [1e-5])
    shares /= shares.sum()
    fan = solve_plate_fan(spread_directions(shares, np.random.default_rng(95)), shares)
    result = relax_plate_contacts(fan, force, max_spacing_rad=0.08)
    contacts = result.contacts
    mesh = contacts.mesh
    tips = mesh.vertices[: len(fan.junctions)]
    assert np.max(abs(tips - fan.junctions)) > 1e-3
    counts = np.full(len(fan.endpoints), 100)
    assert (
        _objective(tips, fan.endpoints, counts, force)[0]
        < _objective(fan.junctions, fan.endpoints, counts, force)[0]
    )
    for check in (mesh, replace(fan, junctions=tips).material_mesh()):
        areas = np.bincount(check.plate, weights=check.partition().area_sr)
        np.testing.assert_allclose(areas, fan.area_sr, atol=1e-12, rtol=0)
    np.testing.assert_array_equal(mesh.plate.reshape(-1, 2), fan.owners[contacts.parent_arc])
    starts = np.r_[0, np.flatnonzero(np.diff(contacts.parent_arc)) + 1]
    ends = np.r_[starts[1:], len(contacts.endpoints)] - 1
    np.testing.assert_array_equal(contacts.endpoints[starts, 0], fan.endpoints[:, 0])
    np.testing.assert_array_equal(contacts.endpoints[ends, 1], fan.endpoints[:, 1])


def test_junctions_are_invariant_to_rotation_and_arc_reversal():
    fan = solve_plate_fan(fibonacci_sphere(18))
    original = relax_plate_contacts(fan, material, max_spacing_rad=0.1)
    rotation = Rotation.from_rotvec([0.13, -1.2, 2.4])
    rotated = replace(
        fan,
        sites=rotation.apply(fan.sites),
        interiors=rotation.apply(fan.interiors),
        junctions=rotation.apply(fan.junctions),
        endpoints=fan.endpoints[:, ::-1],
        owners=fan.owners[:, ::-1],
    )
    axis = rotation.apply([1, 0, 0])
    other = relax_plate_contacts(rotated, lambda pts: material(pts, axis), max_spacing_rad=0.1)
    np.testing.assert_array_equal(original.halvings, other.halvings)
    np.testing.assert_array_equal(original.contacts.parent_arc, other.contacts.parent_arc)
    before = original.contacts.mesh.vertices[original.contacts.endpoints]
    after = rotation.inv().apply(other.contacts.mesh.vertices)[other.contacts.endpoints]
    for parent in range(len(fan.owners)):
        mask = original.contacts.parent_arc == parent
        np.testing.assert_allclose(before[mask], after[mask][::-1, ::-1], atol=1e-12, rtol=0)


@pytest.mark.parametrize("spacing", [0, -1, np.nan, np.inf, 5, np.nextafter(0, 1)])
def test_reject_invalid_spacing(spacing):
    with pytest.raises(ValueError, match="interval"):
        relax_plate_contacts(
            solve_plate_fan(fibonacci_sphere(8)), material, max_spacing_rad=spacing
        )
