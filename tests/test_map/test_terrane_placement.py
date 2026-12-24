import numpy as np
import pytest

from dreamulator.map.spherical_terrain import SphericalCoastGeometry
from dreamulator.map.terrane_placement import (
    AtlasCrossings,
    atlas_crossings,
    interior_sites,
    place_terranes,
)


def test_whole_atlas_uses_inverse_rotation_and_preserves_contact_weights():
    quarter = np.array([[0, -1, 0], [1, 0, 0], [0, 0, 1]])
    result = atlas_crossings(
        np.stack((np.eye(3), quarter, quarter.T)),
        np.eye(3),
        np.array([5, 3, 2]),
        lambda points: (points[:, 0] > 0, points[:, 0] >= 0),
    )
    np.testing.assert_array_equal(result.nucleus_km, [5, 3, 0])
    np.testing.assert_array_equal(result.continental_km, [10, 10, 7])
    assert result.select() == 2


def test_atlas_retains_baseline_land_limit_and_breaks_ties_stably():
    result = AtlasCrossings(np.array([4, 0, 1, 1, 1]), np.array([8, 9, 8, 7, 7]))
    assert result.select() == 3


def test_atlas_rejects_reflection_and_inconsistent_material():
    points = np.eye(3)

    def invalid(local):
        return local[:, 0] > 0, local[:, 0] < 0

    with pytest.raises(ValueError, match="proper"):
        atlas_crossings(-points[None], points, np.ones(3), invalid)
    with pytest.raises(ValueError, match="continental"):
        atlas_crossings(points[None], points, np.ones(3), invalid)


def _place(cores, sites, samples, ocean, score, turns=4):
    return place_terranes(
        np.asarray(cores),
        np.arange(1, len(cores) + 1),
        np.asarray(sites),
        np.asarray(samples),
        np.ones(len(samples)),
        np.asarray(ocean),
        score,
        spacing=(50, 60, 2),
        orientations=turns,
    )


def test_clearance_maxima_are_on_both_sides_of_equator():
    probes = np.vstack((np.eye(3), -np.eye(3)))
    arcs = probes[[0, 1, 3, 4, 0]]
    geometry = SphericalCoastGeometry(np.stack((arcs[:-1], arcs[1:]), axis=1), 6371)
    np.testing.assert_array_equal(interior_sites(geometry, probes), [2, 5])


def test_transport_preserves_shape_and_original_order_at_antipode():
    cores = np.eye(3)[:2]
    sites = np.array([[0, -1, 0], [0, 0, 1]])
    result = _place(cores, sites, [sites[1]], [True], lambda _, query: query[:, 1], 1)
    np.testing.assert_array_equal(result.site, [1, 0])
    np.testing.assert_allclose(np.linalg.det(result.rotation), 1, atol=1e-12)
    actual = np.einsum("ijk,ik->ij", result.rotation, cores)
    np.testing.assert_allclose(actual, sites[result.site], atol=1e-12)
    np.testing.assert_array_equal(result.rotation, result.transport)


def test_origin_spin_avoids_marine_contacts_before_other_edges():
    samples = np.array([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]])
    centre = [[0, 0, 1]]
    result = _place(
        centre, centre, samples, [True, True, False, False], lambda _, query: abs(query[:, 0]) - 0.5
    )
    assert result.turn[0] in (1, 3)
    assert result.marine_cost[0] == 0
    assert result.total_cost[0] == pytest.approx(0.5)


def test_spacing_is_not_silently_relaxed():
    with pytest.raises(ValueError, match="spacing"):
        _place(
            np.eye(3)[:2],
            [[1, 0, 0], [0.8, 0.6, 0]],
            [[1, 0, 0]],
            [False],
            lambda _, query: query[:, 0],
        )


def test_invalid_score_is_rejected():
    with pytest.raises(ValueError, match="finite score"):
        _place(
            np.eye(3)[:1],
            np.eye(3),
            [[1, 0, 0]],
            [True],
            lambda _, query: np.full(len(query), np.nan),
        )
