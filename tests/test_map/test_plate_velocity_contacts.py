"""Continuous, area-preserving velocity feedback without region-edge tracing."""

from dataclasses import replace

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.plate_bending import _sample
from dreamulator.map.plate_drift import _fit_poles, _rotation_samples
from dreamulator.map.plate_fan import solve_plate_fan, spread_directions
from dreamulator.map.plate_generator import coherent_velocity_field
from dreamulator.map.plate_velocity_contacts import _swept_gain, fit_velocity_contacts
from dreamulator.map.sphere_points import fibonacci_sphere
from dreamulator.map.terrane import triangle_area_sr


def flow(points):
    return coherent_velocity_field(points, np.array([0.6, 0.8, 0]), 8, [(np.array([0, 0, 1]), 2.5)])


def samples(mesh, velocity):
    fine = mesh.refine(0.05)
    corners = fine.vertices[fine.triangles]
    result = _rotation_samples(corners, triangle_area_sr(corners), velocity)
    return *result, np.repeat(fine.plate, 3)


def misfit(data, poles):
    points, weights, velocity, owners = data
    residual = velocity - np.cross(poles[owners], points)
    return weights @ np.sum(residual**2, axis=1)


def test_actual_swept_gain_matches_independent_full_sphere_refinement():
    shares = np.r_[np.ones(13), 1e-4]
    shares /= shares.sum()
    fan = solve_plate_fan(spread_directions(shares, np.random.default_rng(21)), shares)
    before = samples(fan.material_mesh(), flow)
    poles = _fit_poles(*before)
    result = fit_velocity_contacts(fan, flow, poles, max_spacing_rad=0.06)
    after = samples(result.mesh, flow)
    reduction = misfit(before, poles) - misfit(after, poles)
    assert reduction > 0
    grid = _sample(fan, 0.06, fan.junctions)
    estimate = _swept_gain(grid, result.offset_rad, poles[fan.owners[grid.parent]], flow)
    assert estimate == pytest.approx(reduction, rel=1e-4)
    assert misfit(after, _fit_poles(*after)) <= misfit(after, poles)
    np.testing.assert_array_equal(result.mesh.vertices[: len(fan.junctions)], fan.junctions)
    np.testing.assert_array_equal(result.mesh.plate.reshape(-1, 2), fan.owners[result.parent_arc])
    areas = np.bincount(result.mesh.plate, weights=result.mesh.partition().area_sr)
    np.testing.assert_allclose(areas, fan.area_sr, atol=1e-12, rtol=0)


def test_ring_fit_uses_only_shared_vertices_and_preserves_unlimited_steps():
    fan = solve_plate_fan(fibonacci_sphere(16))
    poles = _fit_poles(*samples(fan.material_mesh(), flow))
    anchored = fit_velocity_contacts(fan, flow, poles, max_spacing_rad=0.08)
    free = fit_velocity_contacts(fan, flow, poles, max_spacing_rad=0.08, anchored=False)
    np.testing.assert_array_equal(anchored.halvings, 0)
    np.testing.assert_array_equal(free.halvings, 0)
    np.testing.assert_array_equal(np.unique(free.endpoints), np.arange(len(free.mesh.vertices)))
    np.testing.assert_array_equal(free.parent_arc, anchored.parent_arc)
    np.testing.assert_allclose(
        free.mesh.vertices[free.endpoints], anchored.mesh.vertices[anchored.endpoints]
    )
    np.testing.assert_allclose(
        free.offset_rad[free.endpoints], anchored.offset_rad[anchored.endpoints]
    )
    partition = free.mesh.partition()
    area = np.bincount(free.mesh.plate, weights=partition.area_sr)
    np.testing.assert_allclose(area, fan.area_sr, atol=1e-12, rtol=0)


def test_velocity_units_reference_frame_and_orientation_are_not_shape_parameters():
    fan = solve_plate_fan(fibonacci_sphere(16))
    poles = _fit_poles(*samples(fan.material_mesh(), flow))
    reference = fit_velocity_contacts(fan, flow, poles, max_spacing_rad=0.08)
    rotation = Rotation.from_rotvec([0.5, -0.7, 0.2])
    frame = np.array([1.3, -0.4, 1.9])
    other = replace(
        fan,
        sites=rotation.apply(fan.sites),
        interiors=rotation.apply(fan.interiors),
        junctions=rotation.apply(fan.junctions),
        owners=fan.owners[:, ::-1],
        endpoints=fan.endpoints[:, ::-1],
    )

    def changed(points):
        return 100 * rotation.apply(flow(rotation.inv().apply(points))) + np.cross(frame, points)

    result = fit_velocity_contacts(
        other, changed, 100 * rotation.apply(poles) + frame, max_spacing_rad=0.08
    )
    np.testing.assert_array_equal(result.halvings, reference.halvings)
    restored = rotation.inv().apply(result.mesh.vertices)
    for index in range(len(fan.endpoints)):
        first = reference.endpoints[reference.parent_arc == index]
        second = result.endpoints[result.parent_arc == index][::-1, ::-1]
        np.testing.assert_allclose(restored[second], reference.mesh.vertices[first], atol=1e-12)


@pytest.mark.parametrize("pole", [np.zeros(3), np.array([0.35, 0.8, -0.73])])
def test_no_motion_or_fitted_common_rotation_does_not_amplify_roundoff(pole):
    fan = solve_plate_fan(fibonacci_sphere(14))

    def rigid(points):
        return np.cross(pole, points)

    poles = _fit_poles(*samples(fan.material_mesh(), rigid))
    result = fit_velocity_contacts(fan, rigid, poles, max_spacing_rad=0.1)
    np.testing.assert_array_equal(result.offset_rad, 0)
    np.testing.assert_array_equal(result.halvings, 0)


def test_invalid_velocity_sources_rejected():
    fan = solve_plate_fan(fibonacci_sphere(12))
    with pytest.raises(ValueError, match="pole"):
        fit_velocity_contacts(fan, flow, fan.sites[:-1], max_spacing_rad=0.1)
    with pytest.raises(ValueError, match="contact sample"):
        fit_velocity_contacts(fan, lambda points: points[:1], fan.sites, max_spacing_rad=0.1)
