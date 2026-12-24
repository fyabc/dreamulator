"""Check spherical area and localization independently of the arc synthesis step."""

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.contact_repair import _taper, repair_contact
from dreamulator.map.plate_rings import _triangulate
from dreamulator.map.terrane import triangle_area_sr


def _chart(points):
    vectors = np.column_stack((points, np.ones(len(points))))
    return vectors / np.linalg.norm(vectors, axis=1, keepdims=True)


def _channel():
    offsets = np.array([0, 0.04, 0.08, 0.04, -0.02, 0, 0.02, -0.04, -0.08, -0.04, 0])
    proposal = _chart(np.column_stack((np.linspace(-0.5, 0.5, 11), offsets)))
    upper = _chart([(0.5, 0), (0.5, 0.4), (-0.3, 0.06), (-0.5, 0.4), (-0.5, 0)])
    lower = _chart([(0.5, 0), (0.5, -0.4), (-0.5, -0.4), (-0.5, 0)])
    return proposal, upper, lower


def _area(points):
    triangles = _triangulate(points, np.arange(len(points)))
    return triangle_area_sr(points[triangles]).sum()


def test_repair_keeps_both_areas_and_distant_vertices():
    proposal, upper, lower = _channel()
    with pytest.raises(ValueError, match="cross"):
        _area(np.vstack((proposal, upper[1:-1])))
    result = repair_contact(proposal, upper, lower)
    assert result.iterations > 0 and result.conflicts[2]
    assert not result.conflicts[5:].any()
    assert (result.retained[1:-1] == 1).any()
    np.testing.assert_array_equal(result.points[[0, -1]], proposal[[0, -1]])
    for side in (upper, lower):
        actual = _area(np.vstack((result.points, side[1:-1])))
        assert actual == pytest.approx(_area(side), abs=1e-13)
    replay = repair_contact(result.points, upper, lower)
    np.testing.assert_array_equal(replay.points, result.points)
    assert replay.iterations == 0


def test_repair_is_intrinsic_and_storage_direction_independent():
    proposal, upper, lower = _channel()
    result = repair_contact(proposal, upper, lower)
    rotation = Rotation.from_rotvec([0.37, 1.31, -0.8])
    changed = repair_contact(*(rotation.apply(item[::-1]) for item in (proposal, lower, upper)))
    np.testing.assert_array_equal(changed.conflicts, result.conflicts[::-1])
    np.testing.assert_allclose(changed.points, rotation.apply(result.points[::-1]), atol=1e-13)


def test_local_taper_bounds_both_shoulders_without_spreading_to_distant_points():
    mask = np.ones(11)
    mask[[3, 6]] = [0.1, 0.5]
    limits = np.array([1, 0.5, 0.2, 0.3, 0.2, 0.2, 0.3, 0.5, 0.5, 1])
    distance = np.r_[0, np.cumsum(limits)]
    expected = (mask + abs(distance[:, None] - distance)).min(axis=1)
    actual = _taper(mask, limits)
    np.testing.assert_allclose(actual, expected, rtol=0, atol=1e-14)
    np.testing.assert_array_equal(actual[-3:], 1)
    assert np.all(abs(np.diff(actual)) <= limits + 1e-14)


def test_repair_does_not_silently_move_junctions_or_accept_area_debt():
    proposal, upper, lower = _channel()
    with pytest.raises(ValueError, match="junctions"):
        repair_contact(proposal, upper[::-1], lower)
    with pytest.raises(ValueError, match="signed area"):
        repair_contact(proposal[[0, 2, -1]], upper, lower)
    with pytest.raises(ValueError, match="unit"):
        repair_contact(proposal * 2, upper, lower)
