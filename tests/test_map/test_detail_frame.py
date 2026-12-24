"""Check the geometry of the unsigned strike projector independently of relief noise."""

import numpy as np

from dreamulator.map.display_raster import _lonlat_to_xyz, axial_displacement_xyz


def test_axial_displacement_follows_raster_rows_and_columns() -> None:
    lon = np.array([-180, -133, -90, 0, 45, 90, 180], dtype=float)
    lat = np.array([-72, 60, 0, 0, -45, 0, -72], dtype=float)
    points = _lonlat_to_xyz(lon, lat)
    east = _lonlat_to_xyz(lon + 0.01, lat) - _lonlat_to_xyz(lon - 0.01, lat)
    south = _lonlat_to_xyz(lon, lat - 0.01) - _lonlat_to_xyz(lon, lat + 0.01)
    east /= np.linalg.norm(east, axis=1, keepdims=True)
    south /= np.linalg.norm(south, axis=1, keepdims=True)
    vectors = 2 * east - 3 * south + 5 * points
    for theta in (0, np.pi / 4, np.pi / 2, -np.pi / 6, np.pi):
        axis = np.cos(theta) * east + np.sin(theta) * south
        projected = axial_displacement_xyz(
            points,
            vectors,
            np.full(len(lon), np.cos(2 * theta)),
            np.full(len(lon), np.sin(2 * theta)),
        )
        expected = axis * (vectors * axis).sum(axis=1, keepdims=True)
        np.testing.assert_allclose(projected, expected, atol=1e-11, rtol=0)
        np.testing.assert_allclose(projected[0], projected[-1], atol=1e-11, rtol=0)


def test_zero_strength_and_undefined_pole_have_no_axis() -> None:
    points = np.array([[0, 1, 0], [0, -1, 0], [1, 0, 0]], dtype=float)
    strength = np.array([1.0, 1.0, 0.0])
    result = axial_displacement_xyz(points, np.ones_like(points), strength, np.zeros(3))
    np.testing.assert_array_equal(result, np.zeros_like(result))


def test_near_vertical_axis_has_no_sign_jump_and_attenuates_linearly() -> None:
    points = np.tile([1.0, 0, 0], (3, 1))
    vectors = np.tile([0.0, 1, 2], (3, 1))
    projected = axial_displacement_xyz(
        points, vectors, np.array([-1.0, -1.0, -0.5]), np.array([-1e-12, 1e-12, 0.0])
    )
    np.testing.assert_allclose(projected[0], projected[1], rtol=0, atol=3e-12)
    np.testing.assert_array_equal(projected[2], [0.0, 0.5, 0.0])
