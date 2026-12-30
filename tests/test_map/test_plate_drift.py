"""Conservation, signed arcs and source identity under independent rigid motion."""

from dataclasses import replace

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.plate_drift import (
    ExposedMargins,
    contact_flux,
    contact_motion_sections,
    exposed_margins,
    fit_plate_drift,
    land_crossings,
)
from dreamulator.map.plate_fan import solve_plate_fan
from dreamulator.map.sphere_points import fibonacci_sphere
from dreamulator.map.terrane import MaterialMesh


def hemispheres():
    vertices = np.array(
        [[1, 0, 0], [0, 1, 0], [-1, 0, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]], float
    )
    faces = np.array([[pole, index, (index + 1) % 4] for pole in (4, 5) for index in range(4)])
    return MaterialMesh(vertices, faces, np.repeat([0, 1], 4)).refine(0.23)


def length(points):
    return 2 * np.arcsin(np.linalg.norm(points[:, 1] - points[:, 0], axis=1) / 2)


def test_area_fit_preserves_common_rotation_and_slowdown_uses_area():
    fan = solve_plate_fan(fibonacci_sphere(13))
    mesh = fan.material_mesh().refine(0.30)
    body = mesh.cut(mesh.vertices[:, 1], 0.1)
    pole = np.array([1.5, 0.7, -0.4])
    for factor in (1, 0.3):
        result = fit_plate_drift(
            body,
            lambda points: np.cross(pole, points),
            radius_km=5900,
            mean_speed_cm_yr=4,
            continental_factor=factor,
        )
        assert np.average(result.mean_speed_cm_yr, weights=fan.area_sr) == pytest.approx(4)
        solid = np.bincount(body.mesh.plate, weights=body.continental * body.geometry.area_sr)
        np.testing.assert_allclose(result.continental_fraction, solid / fan.area_sr, atol=1e-13)
        free = result.omega_rad_yr / (1 - (1 - factor) * result.continental_fraction[:, None])
        np.testing.assert_allclose(free / free[0, 0], np.tile(pole / pole[0], (13, 1)), rtol=1e-12)


def test_speed_constraint_rejects_unavailable_velocity():
    mesh = hemispheres()
    body = mesh.cut(mesh.vertices[:, 0], 0)
    with pytest.raises(ValueError, match="Stationary"):
        fit_plate_drift(
            body, np.zeros_like, radius_km=6371, mean_speed_cm_yr=4, continental_factor=1
        )
    with pytest.raises(ValueError, match="velocity"):
        fit_plate_drift(
            body,
            lambda points: points[:1],
            radius_km=6371,
            mean_speed_cm_yr=4,
            continental_factor=1,
        )


@pytest.mark.parametrize("reverse", [False, True])
def test_contact_reversal_integrates_open_and_closed_portions_separately(reverse):
    angles = np.array([-0.83, 0.41])
    points = np.column_stack((np.cos(angles), np.sin(angles), np.zeros(2)))
    if reverse:
        points = points[::-1]
    omega = np.array([[1e-6, 0, 0]])
    direction = np.array([[0, 0, 1]])
    result = contact_flux(points[None], direction, omega, radius_km=10)
    assert result.closing_km2_myr[0] == pytest.approx(100 * (1 - np.cos(0.41)))
    assert result.opening_km2_myr[0] == pytest.approx(100 * (1 - np.cos(0.83)))
    middle = np.array([1.0, 0, 0])
    parts = np.array([[points[0], middle], [middle, points[1]]])
    each = contact_flux(parts, np.tile(-direction, (2, 1)), np.tile(-omega, (2, 1)), radius_km=10)
    assert each.closing_km2_myr.sum() == pytest.approx(result.closing_km2_myr[0])
    assert each.opening_km2_myr.sum() == pytest.approx(result.opening_km2_myr[0])


def test_motion_sections_retain_edge_identity_order_and_sliding_at_speed_zeros():
    angles = np.array([-0.83, 0.41, 0.62, 0.95])
    points = np.column_stack((np.cos(angles), np.sin(angles), np.zeros(len(angles))))
    edges = points[[[0, 1], [1, 2], [1, 0], [2, 3]]]
    toward = np.tile([0, 0, 1], (4, 1))
    omega = np.tile([1e-6, 0, 3e-7], (4, 1))
    omega[-1] = 0
    sections = contact_motion_sections(edges, toward, omega, radius_km=10)
    flux = contact_flux(edges, toward, omega, radius_km=10)
    parent = sections.parent_edge
    np.testing.assert_array_equal(parent, [0, 0, 1, 2, 2, 3])
    np.testing.assert_allclose(sections.endpoints_xyz[[0, 3], 1], [[1, 0, 0]] * 2, atol=1e-15)
    np.testing.assert_array_equal(
        sections.endpoints_xyz[[0, 3], 1], sections.endpoints_xyz[[1, 4], 0]
    )
    np.testing.assert_array_equal(sections.sliding_cm_yr, flux.sliding_cm_yr[parent])
    rates = sections.net_closing_km2_myr
    np.testing.assert_array_equal(np.sign(rates), [-1, 1, 1, 1, -1, 0])
    np.testing.assert_allclose(np.bincount(parent, np.maximum(rates, 0)), flux.closing_km2_myr)
    np.testing.assert_allclose(np.bincount(parent, np.maximum(-rates, 0)), flux.opening_km2_myr)
    still = contact_motion_sections(edges, toward, omega * 0, radius_km=10)
    np.testing.assert_array_equal(still.parent_edge, np.arange(len(edges)))
    np.testing.assert_array_equal(still.net_closing_km2_myr, 0)


def test_only_opened_half_of_a_global_contact_becomes_new_margin():
    mesh = hemispheres()
    body = mesh.cut(np.ones(len(mesh.vertices)), 0)
    common = Rotation.from_rotvec([0.17, -0.28, 0.19]).as_matrix()
    assert not len(exposed_margins(body, np.stack([common, common])).edge)
    relative = Rotation.from_rotvec([[0, 0.07, 0], [0, -0.07, 0]]).as_matrix()
    for matrices in (relative, common @ relative):
        margin = exposed_margins(body, matrices)
        assert not margin.inherited.any()
        assert length(margin.endpoints_xyz).sum() == pytest.approx(2 * np.pi, abs=1e-11)
        for owner in (0, 1):
            select = body.mesh.plate[margin.face] == owner
            assert length(margin.endpoints_xyz[select]).sum() == pytest.approx(np.pi, abs=1e-11)


def test_static_land_boundary_survives_and_dry_or_empty_cases_are_well_defined():
    mesh = hemispheres()
    rotation = np.tile(np.eye(3), (2, 1, 1))
    for level in (-2, 0, 2):
        body = mesh.cut(mesh.vertices[:, 0], level)
        result = exposed_margins(body, rotation)
        assert result.inherited.all()
        assert length(result.endpoints_xyz).sum() == pytest.approx(
            2 * np.pi if level == 0 else 0, abs=1e-11
        )
    with pytest.raises(ValueError, match="proper rotation"):
        exposed_margins(body, -rotation)


def test_paired_margins_require_visible_banks_of_a_common_source():
    mesh = hemispheres()
    body = mesh.cut(np.ones(len(mesh.vertices)), 0)
    matrices = Rotation.from_rotvec([[0, 0.07, 0], [0, -0.07, 0]]).as_matrix()
    exposed = exposed_margins(body, matrices)
    with pytest.raises(ValueError, match="explicit material sources"):
        exposed.paired(body)
    separate = replace(body, source=body.mesh.plate.copy())
    assert not len(exposed.paired(separate).edge)
    unknown = replace(body, source=np.full(len(body.mesh.plate), -1))
    assert not len(exposed.paired(unknown).edge)
    common = replace(body, source=np.zeros(len(body.mesh.plate), dtype=int))
    paired = exposed.paired(common)
    assert length(paired.reference_xyz).sum() == pytest.approx(np.pi, abs=1e-11)
    np.testing.assert_array_equal(
        exposed.face[paired.fragment], body.geometry.neighbours[paired.edge]
    )
    for rotation in (np.eye(3), matrices[0]):
        still = exposed_margins(common, np.stack([rotation, rotation])).paired(common)
        assert still.reference_xyz.shape == (0, 2, 3)


def test_paired_intervals_allow_multiple_gaps_and_one_sided_exposure():
    mesh = hemispheres()
    body = mesh.cut(np.ones(len(mesh.vertices)), 0)
    body = replace(body, source=np.zeros(len(body.mesh.plate), dtype=int))
    edge = body.split_contacts()[0]
    first, second = body.geometry.neighbours[edge]
    bounds = np.array([[0.8, 1], [0.1, 0.5], [0, 0.2], [0.4, 0.7], [0.7, 0.95]])
    start, end = mesh.vertices[body.geometry.endpoints[edge]]
    points = start + bounds[..., None] * (end - start)
    visible = ExposedMargins(
        points / np.linalg.norm(points, axis=-1, keepdims=True),
        np.full(len(bounds), edge),
        np.array([first, second, first, first, second]),
        np.zeros(len(bounds), dtype=bool),
        bounds,
    )
    pairs = visible.paired(body)
    np.testing.assert_array_equal(pairs.fragment, [[2, 1], [3, 1], [0, 4]])
    np.testing.assert_allclose(pairs.chord_fraction, [[0.1, 0.2], [0.4, 0.5], [0.8, 0.95]])
    expected = visible.endpoints_xyz[[1, 3, 0], 0]
    np.testing.assert_allclose(pairs.reference_xyz[:, 0], expected, atol=1e-14)


def test_land_crossings_recover_the_same_half_chord_after_a_common_rotation():
    mesh = hemispheres()
    body = mesh.cut(mesh.vertices[:, 0], 0)
    arc = np.array([[[-2, 0.37, 1], [2, 0.37, 1]]], dtype=float)
    arc /= np.linalg.norm(arc, axis=2, keepdims=True)
    common = Rotation.from_rotvec([0.18, -0.42, 0.55]).as_matrix()
    matrices = np.stack([common, common])
    for path, lower in ((arc, 0.5), (arc[:, ::-1], 0.0)):
        crossings = land_crossings(body, matrices, path @ common.T)
        assert crossings.start.min() == pytest.approx(lower)
        assert crossings.end.max() == pytest.approx(lower + 0.5)
        assert (crossings.end - crossings.start).sum() == pytest.approx(0.5)
        assert np.all(body.mesh.plate[crossings.face] == 0)
        empty = land_crossings(body, matrices, path @ common.T, exclude_plate=np.array([0]))
        assert not len(empty.face)
    with pytest.raises(ValueError, match="minor arcs"):
        land_crossings(body, matrices, np.stack([arc[:, 0], -arc[:, 0]], axis=1))
