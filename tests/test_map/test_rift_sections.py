"""Material clearance, finite pole geometry and thickness of isolated openings."""

from dataclasses import replace

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.rift_sections import _circle_intervals, rift_sections, stretch_columns
from dreamulator.map.terrane import MaterialMesh, TerranePartition


def fixture():
    vertices = np.array(
        [[1, 0, 0], [0, 1, 0], [-1, 0, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]], float
    )
    triangles = np.array([[pole, index, (index + 1) % 4] for pole in (4, 5) for index in range(4)])
    mesh = MaterialMesh(vertices, triangles, np.tile([1, 1, 0, 0], 2))
    geometry = mesh.partition()
    body = TerranePartition(
        mesh, geometry, np.arange(8), np.ones(8, bool), np.zeros(8, int), np.ones(8, int)
    )
    edge = np.flatnonzero((np.sort(geometry.endpoints, axis=1) == [0, 4]).all(axis=1))
    latitude = np.array([0.2, 0.4, 0.6])
    points = np.column_stack((np.cos(latitude), np.zeros(3), np.sin(latitude)))
    return body, np.repeat(edge, 2), points[[[0, 1], [1, 2]]]


def rotations(vector):
    return Rotation.from_rotvec(np.array([[0, 0, 0], vector])).as_matrix()


@pytest.mark.parametrize("reverse", [False, True])
def test_oblique_rotation_with_common_motion_and_asymmetric_shoulders(reverse):
    body, edge, points = fixture()
    common = Rotation.from_rotvec([0.4, -0.1, 0.8]).as_matrix()
    matrices = common @ rotations([0, 0.1, 0.2])
    widths = np.array([[10.0, 17.0], [15.0, 13.0]])
    sections = rift_sections(
        body, matrices, edge, points[:, ::-1] if reverse else points, widths, radius_km=100
    )
    assert sections.usable.all()
    moved, thick = stretch_columns(widths, np.full_like(widths, 35), sections.span_km)
    np.testing.assert_allclose(moved * thick, widths * 35)
    stations = sections.material_points(moved, np.array([0, 1]))
    np.testing.assert_allclose(stations[:, 0, 0], stations[:, 1, 0])
    centre = points.sum(axis=1)
    centre /= np.linalg.norm(centre, axis=1, keepdims=True)
    owners = body.mesh.plate[body.geometry.neighbours[edge]]
    banks = np.einsum("nsij,nj->nsi", matrices[owners], centre)
    np.testing.assert_allclose(np.linalg.norm(stations, axis=-1), 1)
    arc = 2 * np.arcsin(
        np.linalg.norm(stations[:, :, 1] - banks, axis=2) * 50 / sections.circle_radius_km[:, None]
    )
    np.testing.assert_allclose(arc * sections.circle_radius_km[:, None], widths)


@pytest.mark.parametrize("vector", [[0, 0, 0], [0, 0, -0.2], [0, 0.3, 0], [0, 0, np.pi]])
def test_stationary_closing_sliding_and_half_turn_do_not_open(vector):
    body, edge, points = fixture()
    result = rift_sections(body, rotations(vector), edge, points, np.ones((2, 2)), radius_km=100)
    assert not result.opening.any()
    assert not result.usable.any()


def test_old_ocean_can_block_an_otherwise_open_pair():
    body, edge, points = fixture()
    plates = body.mesh.plate.copy()
    plates[1] = 2
    ocean = replace(body, mesh=replace(body.mesh, plate=plates), continental=plates != 2)
    matrices = Rotation.from_rotvec([[0, 0, 0], [0, 0, 0.2], [0, 0, 0.12 - np.pi / 2]]).as_matrix()
    result = rift_sections(ocean, matrices, edge, points, np.ones((2, 2)), radius_km=100)
    assert result.opening.all() and result.occupied.all()
    assert not result.usable.any()


def test_shoulders_cannot_borrow_other_sources():
    body, edge, points = fixture()
    source = np.ones(8, int)
    source[1] = 2
    field = replace(body, source=source)
    widths = np.where(body.mesh.plate[body.geometry.neighbours[edge]] == 1, 145, 20)
    result = rift_sections(field, rotations([0, 0, 0.1]), edge, points, widths, radius_km=100)
    assert result.opening.all() and not result.occupied.any()
    assert result.usable.tolist() == [True, False]
    source[0] = 2
    with pytest.raises(ValueError, match="common continental"):
        rift_sections(field, rotations([0, 0, 0.1]), edge, points, np.ones((2, 2)), radius_km=100)


def test_parallel_can_exit_and_reenter_the_same_half_space():
    basis = np.diag([0.8, 0.8, 0.6])[None]
    planes = np.array([[[-1, 0, 1], [0, 0, 1], [0, 0, 1]]], float)
    rows, start, end = _circle_intervals(planes, basis, np.array([-1.0]), np.array([1.0]))
    assert rows.tolist() == [0, 0]
    np.testing.assert_allclose(start, [-1, np.arccos(0.75)])
    np.testing.assert_allclose(end, [-np.arccos(0.75), 1])


def test_zero_budget_and_invalid_fields():
    widths = np.array([[300, 400], [200, 150]])
    thick = np.array([[30, 35], [40, 32]])
    moved, result = stretch_columns(widths, thick, np.zeros(2))
    np.testing.assert_array_equal(result, thick)
    np.testing.assert_array_equal(moved, widths)
    for invalid in (0, -1, np.inf, np.nan):
        with pytest.raises(ValueError):
            stretch_columns(widths, np.full((2, 2), invalid), np.zeros(2))
    with pytest.raises(ValueError):
        stretch_columns(widths, thick, np.array([1, -1]))
