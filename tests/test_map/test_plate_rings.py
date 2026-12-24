import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.plate_rings import _triangulate, contact_rings, plate_ring_mesh
from dreamulator.map.terrane import triangle_area_sr


def _chart(points):
    vertices = np.column_stack((points, np.ones(len(points))))
    return vertices / np.linalg.norm(vertices, axis=1, keepdims=True)


def _octants():
    vertices = np.vstack((np.eye(3), -np.eye(3), [2**-0.5, 2**-0.5, 0]))
    rings = [
        np.array([first, 6, second, third] if (first, second) == (0, 1) else [first, second, third])
        for first in (0, 3)
        for second in (1, 4)
        for third in (2, 5)
    ]
    return vertices, rings


def test_reentrant_ring_matches_three_disjoint_rectangles():
    vertices = _chart(
        [(-2, -2), (2, -2), (2, 2), (0.1, 2), (0.1, -1), (-0.1, -1), (-0.1, 2), (-2, 2)]
    )
    ring = np.arange(len(vertices))
    triangles = _triangulate(vertices, ring)
    assert triangles.shape == (6, 3)
    assert np.all(np.linalg.det(vertices[triangles]) > 0)
    extended = np.vstack((vertices, _chart([(-2, -1), (2, -1)])))
    reference = [[0, 1, 9], [0, 9, 8], [9, 2, 3], [9, 3, 4], [8, 5, 6], [8, 6, 7]]
    assert triangle_area_sr(vertices[triangles]).sum() == pytest.approx(
        triangle_area_sr(extended[reference]).sum(), abs=1e-13
    )
    rotation = Rotation.from_rotvec([1.1, -0.3, 2.3])
    for order in (np.roll(ring, 3), ring[::-1]):
        np.testing.assert_array_equal(_triangulate(rotation.apply(vertices), order), triangles)


def test_collinear_vertices_are_preserved_on_all_four_sides():
    side = np.column_stack((np.arange(-5, 5), np.full(10, -5)))
    corners = [side, side[:, ::-1] * [-1, 1], -side, side[:, ::-1] * [1, -1]]
    vertices = _chart(np.vstack(corners))
    ring = np.arange(len(vertices))
    triangles = _triangulate(vertices, ring)
    assert np.all(np.linalg.det(vertices[triangles]) > 0)
    edges = triangles[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2)
    unique, counts = np.unique(np.sort(edges, axis=1), axis=0, return_counts=True)
    assert set(map(tuple, unique[counts == 1])) == {
        tuple(sorted(edge)) for edge in zip(ring, np.roll(ring, -1), strict=True)
    }


def test_closed_octants_keep_split_edge_and_owners():
    vertices, rings = _octants()
    mesh = plate_ring_mesh(vertices, rings)
    partition = mesh.partition()
    np.testing.assert_array_equal(np.bincount(mesh.plate), [2, 2, 1, 1, 1, 1, 1, 1])
    np.testing.assert_allclose(np.bincount(mesh.plate, weights=partition.area_sr), np.pi / 2)
    adjacent = mesh.plate[partition.neighbours]
    contacts = {
        tuple(edge): sorted(pair)
        for edge, pair in zip(partition.endpoints, adjacent, strict=True)
        if pair[0] != pair[1]
    }
    assert len(contacts) == 13
    assert contacts[0, 6] == contacts[1, 6] == [0, 1]
    reconstructed = contact_rings(
        np.array(list(contacts))[::-1, ::-1], np.array(list(contacts.values()))[::-1]
    )
    rebuilt = plate_ring_mesh(vertices, reconstructed)
    np.testing.assert_array_equal(rebuilt.triangles, mesh.triangles)
    alternate = plate_ring_mesh(vertices, [np.roll(ring[::-1], 1) for ring in rings])
    np.testing.assert_array_equal(alternate.triangles, mesh.triangles)


def test_contact_graph_rejects_disconnected_or_branched_boundaries():
    cycle = np.array([[0, 1], [1, 2], [2, 0]])
    pairs = np.tile([0, 1], (6, 1))
    with pytest.raises(ValueError, match="single connected"):
        contact_rings(np.vstack((cycle, cycle + 3)), pairs)
    for edges in (np.vstack((cycle, cycle + 2)), np.vstack((cycle, cycle)), cycle[:2]):
        with pytest.raises(ValueError, match="two neighbours"):
            contact_rings(edges, pairs[: len(edges)])
    with pytest.raises(ValueError, match="distinct"):
        contact_rings(cycle, np.zeros_like(cycle))
    with pytest.raises(ValueError, match="contiguous"):
        contact_rings(cycle, pairs[:3] + 1)


@pytest.mark.parametrize(
    ("points", "reason"),
    [
        ([(0, 0), (1, 1), (0, 1), (1, 0)], "cross"),
        ([(0, 0), (1, 0), (0.5, 0), (0, 1)], "backtrack"),
        ([(0, 0), (0, 0), (0, 1)], "Coincident"),
        ([(0, 0)] * 3, "Coincident"),
        ([(0, 0), (1, 0), (1, 1), (0.5, 0), (0, 1)], "touch"),
    ],
)
def test_reject_invalid_geometry(points, reason):
    with pytest.raises(ValueError, match=reason):
        _triangulate(_chart(points), np.arange(len(points)))


def test_reject_invalid_topology_and_open_hemisphere_limit():
    vertices, rings = _octants()
    for invalid in (rings[:-1], [*rings, rings[0]], [*rings[1:], np.array([0, 1, 2])]):
        with pytest.raises(ValueError, match="shared"):
            plate_ring_mesh(vertices, invalid)
    for ring in ([0, 1, 2, 0], [0, -1, 2], [0, 1, 7]):
        with pytest.raises(ValueError, match="distinct"):
            plate_ring_mesh(vertices, [np.array(ring)])
    with pytest.raises(ValueError, match="hemisphere"):
        plate_ring_mesh(vertices, [np.array([0, 1, 3, 4])])
    with pytest.raises(ValueError, match="unit"):
        plate_ring_mesh(vertices * 2, rings)
