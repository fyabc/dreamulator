"""Cross-check analytic contact integrals against spatial velocities and area."""

import numpy as np
import pytest
from scipy.integrate import quad_vec
from scipy.spatial.transform import Rotation

from dreamulator.map.circle_contact import circle_contact, minor_circle_axes, sample_circle
from dreamulator.map.plate_drift import contact_flux
from dreamulator.map.terrane import triangle_area_sr

AXIS = np.array([0.0, 0.0, 1.0])
OMEGA = np.array([1.1, 0.7, -0.55]) * 1e-8
RADIUS = 6371.0


def circle(height, angles):
    radius = np.sqrt(1 - height**2)
    return np.stack(
        (radius * np.cos(angles), radius * np.sin(angles), np.full_like(angles, height)), axis=-1
    )


@pytest.mark.parametrize("height", [-0.8, 0.0, 0.41, 0.999])
@pytest.mark.parametrize("sweep", [0.07, 2.1, 5.93])
def test_oblique_rotation_against_direct_projection(height, sweep):
    rotation = Rotation.from_rotvec([1.3, -0.4, 2.1]).as_matrix()
    points = circle(height, np.array([0.0, sweep])) @ rotation
    axis, omega = AXIS @ rotation, OMEGA @ rotation
    length = RADIUS * np.sqrt(1 - height**2) * sweep

    def projected(angle):
        position = circle(height, angle) @ rotation
        velocity = np.cross(omega, position) * RADIUS * 1e5
        tangent = np.array([-np.sin(angle), np.cos(angle), 0.0]) @ rotation
        normal = velocity @ np.cross(position, tangent)
        return np.array([max(normal, 0), max(-normal, 0), velocity @ tangent])

    expected = quad_vec(projected, 0, sweep, epsabs=1e-12, epsrel=1e-12)[0] / sweep
    for sign in (1, -1):
        result = circle_contact(
            points[None, ::sign], sign * axis[None], sign * omega[None], radius_km=RADIUS
        )
        assert result.length_km[0] == pytest.approx(length, rel=1e-12)
        flux = result.flux
        actual = [
            flux.closing_km2_myr[0] / (10 * length),
            flux.opening_km2_myr[0] / (10 * length),
            flux.sliding_cm_yr[0],
        ]
        np.testing.assert_allclose(actual, expected, atol=1e-11, rtol=1e-11)


@pytest.mark.parametrize("height", [-0.61, 0.48])
def test_subdivision_preserves_both_signs_and_corrected_area(height):
    angles = np.array([0.0, 0.05, 0.6, 2.45, 4.8, 5.1])
    points = circle(height, angles)
    edges = np.concatenate((points[None, [0, -1]], np.stack((points[:-1], points[1:]), axis=1)))
    axes = np.tile(AXIS, (len(edges), 1))
    result = circle_contact(edges, axes, np.tile(OMEGA, (len(edges), 1)), radius_km=RADIUS)
    flux = result.flux
    sliding_integral = result.length_km * flux.sliding_cm_yr
    for values in (flux.closing_km2_myr, flux.opening_km2_myr, sliding_integral):
        assert values[0] == pytest.approx(values[1:].sum(), rel=1e-12)
    triangles = np.concatenate((edges, np.sign(height) * axes[:, None]), axis=1)
    signed = triangle_area_sr(triangles) * np.sign(np.linalg.det(triangles))
    corrected = signed + result.area_correction_sr
    assert corrected[0] == pytest.approx(corrected[1:].sum(), abs=2e-14)
    assert corrected[0] == pytest.approx(angles[-1] * (np.sign(height) - height), abs=2e-14)
    north = np.concatenate((edges, axes[:, None]), axis=1)
    signed_north = triangle_area_sr(north) * np.sign(np.linalg.det(north))
    cap = (signed_north + result.area_correction_sr) % (4 * np.pi)
    np.testing.assert_allclose(cap, (1 - height) * np.r_[angles[-1], np.diff(angles)], atol=2e-14)


def test_parallel_and_stationary_rotations_have_no_normal_flux():
    edges = np.tile(circle(0.6, np.array([0.3, 1.2])), (3, 1, 1))
    axes = np.tile(AXIS, (3, 1))
    omega = np.array([-1, 0, 1])[:, None] * axes * 1e-8
    result = circle_contact(edges, axes, omega, radius_km=RADIUS)
    np.testing.assert_array_equal(result.flux.opening_km2_myr, 0)
    np.testing.assert_array_equal(result.flux.closing_km2_myr, 0)
    np.testing.assert_allclose(result.flux.sliding_cm_yr, [-5.0968, 0, 5.0968])


def test_equator_agrees_with_minor_great_circle_flux():
    points = circle(0.0, np.array([0.0, 1.6]))[None]
    result = circle_contact(points, AXIS[None], OMEGA[None], radius_km=RADIUS)
    expected = contact_flux(points, AXIS[None], OMEGA[None], radius_km=RADIUS)
    np.testing.assert_allclose(result.flux.closing_km2_myr, expected.closing_km2_myr)
    np.testing.assert_allclose(result.flux.opening_km2_myr, expected.opening_km2_myr)
    np.testing.assert_allclose(result.flux.sliding_cm_yr, expected.sliding_cm_yr)
    np.testing.assert_array_equal(result.area_correction_sr, 0)


@pytest.mark.parametrize("last", [AXIS, -AXIS, [0, 1, 0], [0, -1, 0], [2, 0, 0], [np.nan, 0, 0]])
def test_reject_degenerate_or_inconsistent_arcs(last):
    with pytest.raises(ValueError):
        circle_contact(np.array([[[0, 1, 0], last]]), AXIS[None], OMEGA[None], radius_km=RADIUS)


@pytest.mark.parametrize("height", [-0.83, 0.0, 0.57])
def test_curvature_recovers_latitude_and_directed_pole(height):
    rotation = Rotation.from_rotvec([0.35, -2.6, 0.44]).as_matrix()
    distances = np.array([0.0, 0.2, 0.42, 0.96, 1.0])
    points = circle(height, 0.7 + 2.55 * distances) @ rotation
    curvature = height / (RADIUS * np.sqrt(1 - height**2))
    for sign in (1, -1):
        edges = points[None, ::sign][:, [0, -1]]
        axes = minor_circle_axes(edges, np.array([sign * curvature]), radius_km=RADIUS)
        np.testing.assert_allclose(axes[0], sign * AXIS @ rotation, atol=1e-14)
        stations = distances if sign > 0 else 1 - distances
        sampled = sample_circle(edges, axes, stations)[0]
        np.testing.assert_array_equal(sampled[[0, -1]], points[[0, -1]])
        np.testing.assert_allclose(sampled, points, atol=1e-14)


def test_circle_span_limit_and_major_arc_sampling():
    endpoints = np.array([[[0.6, -0.8, 0], [0.6, 0.8, 0]]])
    axes = minor_circle_axes(endpoints, np.array([0.75]), radius_km=1)
    np.testing.assert_allclose(axes, [[1, 0, 0]], atol=1e-14)
    with pytest.raises(ValueError, match="span"):
        minor_circle_axes(endpoints, np.array([0.76]), radius_km=1)
    half = sample_circle(endpoints, -AXIS[None], np.array([0.5]))
    np.testing.assert_allclose(half[0, 0], [-1, 0, 0], atol=1e-14)
    with pytest.raises(ValueError, match="fractions"):
        sample_circle(endpoints, axes, np.array([np.nan]))
