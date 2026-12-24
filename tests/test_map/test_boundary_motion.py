"""Checks for signed spherical contact averages, independent of the plate classifier."""

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.boundary_motion import contact_velocity_cm_yr


def test_quarter_arc_velocity_and_traversal_symmetries() -> None:
    points = np.array([[[1.0, 0, 0], [0, 1.0, 0]]])
    toward = np.array([[0.0, 0, 1.0]])
    omega = np.array([[2.0, -1.0, -4.0]]) * 1e-5
    expected = [[6 / np.pi, -4.0]]
    for rotation in (np.eye(3), Rotation.from_rotvec([0.5, -0.7, 2.1]).as_matrix()):
        for order in (points, points[:, ::-1]):
            for sign in (-1, 1):
                velocity = contact_velocity_cm_yr(
                    order @ rotation, sign * toward @ rotation, sign * omega @ rotation, radius_km=1
                )
                np.testing.assert_allclose(velocity, expected, rtol=1e-14)


def test_split_arc_preserves_integral_and_zero_motion() -> None:
    angles = np.array([0.0, 0.01, 0.6, 1.9, 2.65])
    vertices = np.column_stack([np.cos(angles), np.sin(angles), np.zeros_like(angles)])
    pieces = np.stack([vertices[:-1], vertices[1:]], axis=1)
    edges = np.concatenate([pieces, vertices[None, [0, -1]]])
    toward = np.tile([0.0, 0, 1.0], (len(edges), 1))
    omega = np.tile([0.7, -1.2, 3.0], (len(edges), 1)) * 1e-8
    values = contact_velocity_cm_yr(edges, toward, omega, radius_km=6371.0)
    np.testing.assert_allclose(np.diff(angles) @ values[:-1], angles[-1] * values[-1], atol=1e-13)
    zero = contact_velocity_cm_yr(edges, toward, omega * 0.0, radius_km=6371.0)
    np.testing.assert_array_equal(zero, np.zeros_like(values))


@pytest.mark.parametrize("scale", [1.0, -1.0, 0.0, np.nan])
def test_undefined_edge_is_not_a_transform(scale: float) -> None:
    edges = np.array([[[1.0, 0, 0], [scale, 0, 0]]])
    with pytest.raises(ValueError):
        contact_velocity_cm_yr(edges, np.ones((1, 3)), np.zeros((1, 3)), radius_km=6371)
