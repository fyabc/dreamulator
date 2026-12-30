"""Geometric invariants for material-dependent spherical plate contacts."""

from dataclasses import replace

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.plate_bending import bend_plate_contacts
from dreamulator.map.plate_fan import solve_plate_fan, spread_directions
from dreamulator.map.sphere_points import fibonacci_sphere


def uniform(points):
    return np.ones(len(points)), np.zeros_like(points)


def material(points, axis=(1.0, 0.0, 0.0)):
    projection = points @ axis
    return 1 + projection**2, 2 * projection[:, None] * axis


def line_integral(result):
    start, end = result.mesh.vertices[result.endpoints].transpose(1, 0, 2)
    length = 2 * np.arcsin(np.linalg.norm(end - start, axis=1) / 2)
    midpoint = (start + end) / np.linalg.norm(start + end, axis=1, keepdims=True)
    tangent = (end - start) / np.linalg.norm(end - start, axis=1, keepdims=True)
    weight = (1 + np.sinc(length / np.pi)) / 2
    mean_cost = 1 + weight * midpoint[:, 0] ** 2 + (1 - weight) * tangent[:, 0] ** 2
    return np.sum(length * mean_cost)


def test_fixed_junctions_and_area_do_not_prevent_material_descent():
    fan = solve_plate_fan(fibonacci_sphere(12))
    straight = bend_plate_contacts(fan, uniform, max_spacing_rad=0.07)
    bent = bend_plate_contacts(fan, material, max_spacing_rad=0.07)
    np.testing.assert_array_equal(straight.offset_rad, 0)
    assert abs(bent.offset_rad).max() > 0.01
    assert line_integral(bent) < line_integral(straight)
    for result in (straight, bent):
        mesh = result.mesh
        np.testing.assert_array_equal(mesh.vertices[: len(fan.junctions)], fan.junctions)
        np.testing.assert_array_equal(mesh.plate.reshape(-1, 2), fan.owners[result.parent_arc])
        np.testing.assert_array_equal(mesh.triangles[:, :2], np.repeat(result.endpoints, 2, axis=0))
        np.testing.assert_allclose(np.linalg.norm(mesh.vertices, axis=1), 1, atol=1e-14, rtol=0)
        areas = np.bincount(mesh.plate, weights=mesh.partition().area_sr)
        np.testing.assert_allclose(areas, fan.area_sr, atol=1e-12, rtol=0)
        starts = np.r_[0, np.flatnonzero(np.diff(result.parent_arc)) + 1]
        ends = np.r_[starts[1:], len(result.endpoints)] - 1
        np.testing.assert_array_equal(result.endpoints[starts, 0], fan.endpoints[:, 0])
        np.testing.assert_array_equal(result.endpoints[ends, 1], fan.endpoints[:, 1])


def test_rotation_and_contact_reversal_recover_the_same_geometry():
    fan = solve_plate_fan(fibonacci_sphere(14))
    original = bend_plate_contacts(fan, material, max_spacing_rad=0.08)
    rotation = Rotation.from_rotvec([0.32, -1.2, 2.3])
    rotated = replace(
        fan,
        sites=rotation.apply(fan.sites),
        junctions=rotation.apply(fan.junctions),
        interiors=rotation.apply(fan.interiors),
        endpoints=fan.endpoints[:, ::-1],
        owners=fan.owners[:, ::-1],
    )
    axis = rotation.apply([1.0, 0.0, 0.0])
    result = bend_plate_contacts(rotated, lambda pts: material(pts, axis), max_spacing_rad=0.08)
    np.testing.assert_array_equal(result.halvings, original.halvings)
    recovered = rotation.inv().apply(result.mesh.vertices)
    for index in range(len(fan.endpoints)):
        before = original.endpoints[original.parent_arc == index]
        after = result.endpoints[result.parent_arc == index][::-1, ::-1]
        np.testing.assert_allclose(
            recovered[after], original.mesh.vertices[before], atol=1e-13, rtol=0
        )


def test_limited_steps_preserve_microplates_without_folding():
    shares = np.array([1.0] * 11 + [1e-5])
    shares /= shares.sum()
    sites = spread_directions(shares, np.random.default_rng(95))
    fan = solve_plate_fan(sites, shares)

    def steep(points):
        phase = 100 * points[:, 0]
        gradient = np.zeros_like(points)
        gradient[:, 0] = 100 * np.cos(phase)
        return 2 + np.sin(phase), gradient

    result = bend_plate_contacts(fan, steep, max_spacing_rad=0.12)
    assert result.halvings.max() > 0
    areas = np.bincount(result.mesh.plate, weights=result.mesh.partition().area_sr)
    np.testing.assert_allclose(areas, shares * 4 * np.pi, atol=1e-11, rtol=0)


@pytest.mark.parametrize("spacing", [0, -1, np.nan, np.inf, 4])
def test_invalid_spacing(spacing):
    with pytest.raises(ValueError, match="angular interval"):
        bend_plate_contacts(solve_plate_fan(fibonacci_sphere(6)), uniform, max_spacing_rad=spacing)


def test_unindexable_contact_counts_fail_before_allocation():
    with pytest.raises(ValueError, match="more triangles"):
        bend_plate_contacts(
            solve_plate_fan(fibonacci_sphere(6)), uniform, max_spacing_rad=np.nextafter(0, 1)
        )


@pytest.mark.parametrize(
    ("cost", "gradient", "message"),
    [(0, 0, "line cost"), (np.nan, 0, "line cost"), (1, np.inf, "gradient")],
)
def test_invalid_material(cost, gradient, message):
    def invalid(points):
        return np.full(len(points), cost), np.full_like(points, gradient)

    with pytest.raises(ValueError, match=message):
        bend_plate_contacts(solve_plate_fan(fibonacci_sphere(6)), invalid, max_spacing_rad=0.2)
