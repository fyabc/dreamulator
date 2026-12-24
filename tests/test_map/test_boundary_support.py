"""Analytic and rotated controls for an unknown contact between plate samples."""

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.boundary_support import contact_cone


def columns() -> np.ndarray:
    return np.array([[[-1, height, 10], [1, height, 10]] for height in (0, -1, 1)], dtype=float)


@pytest.mark.parametrize("sign", [-1, 1])
def test_parallel_rows_bound_an_interior_extremum(sign: int) -> None:
    samples = columns()
    omega = np.array([0.0, 5e-5, 0]) * sign
    result = contact_cone(samples, omega, radius_km=1)
    assert result is not None
    np.testing.assert_allclose(result.angles_rad, [-np.pi / 4, np.pi / 4], atol=1e-14)
    np.testing.assert_allclose(result.closing_cm_yr, sorted([sign * 5 / np.sqrt(2), sign * 5]))
    np.testing.assert_allclose(result.pole_xyz, [1, 0, 0], atol=1e-14)


def test_single_pair_does_not_fix_a_normal() -> None:
    result = contact_cone(columns()[:1], np.array([-3e-5, 4e-5, 0]), radius_km=1)
    assert result is not None
    np.testing.assert_allclose(result.angles_rad, [-np.pi / 2, np.pi / 2], atol=1e-14)
    np.testing.assert_allclose(result.closing_cm_yr, [-3, 5])
    stationary = contact_cone(columns(), np.zeros(3), radius_km=6371)
    assert stationary is not None and stationary.closing_cm_yr == (0.0, 0.0)


def test_offset_rotations_and_exchanging_sides_preserve_speed() -> None:
    samples = columns()
    samples[1, 0, 0] = 0.3
    omega = np.array([3.0e-9, 5.0e-9, -8e-9])
    original = contact_cone(samples, omega, radius_km=6371)
    assert original is not None and abs(original.pole_xyz[2]) > 0.001
    rotation = Rotation.from_rotvec([2.0, 0.2, -1.4]).as_matrix()
    for sign in (-1, 1):
        rotated = samples[[0, 2, 1], ::sign] @ rotation
        result = contact_cone(rotated, sign * omega @ rotation, radius_km=6371)
        assert result is not None
        np.testing.assert_allclose(result.angles_rad, original.angles_rad, atol=1e-14)
        np.testing.assert_allclose(result.closing_cm_yr, original.closing_cm_yr, atol=1e-13)
        np.testing.assert_allclose(result.pole_xyz, sign * original.pole_xyz @ rotation, atol=1e-14)
        assert np.all(rotated[:, 0] @ result.pole_xyz < 0)
        assert np.all(rotated[:, 1] @ result.pole_xyz > 0)


def test_touching_or_overlapping_sides_have_no_strict_separator() -> None:
    samples = columns()
    samples[1, 0] = samples[2, 1]
    assert contact_cone(samples, np.zeros(3), radius_km=1) is None
    samples[1] = columns()[1, ::-1]
    assert contact_cone(samples, np.zeros(3), radius_km=1) is None


@pytest.mark.parametrize(
    "case", ["shape", "centre", "hemisphere", "same", "antipodal", "nonfinite"]
)
def test_undefined_reference(case: str) -> None:
    samples = columns()
    if case == "shape":
        samples = samples[:, 0]
    elif case == "centre":
        samples[1, 0] = 0
    elif case == "hemisphere":
        samples[1, 1, 2] = -1
    elif case == "same":
        samples[0, 0] = samples[0, 1]
    elif case == "antipodal":
        samples[0, 0] = -samples[0, 1]
    else:
        samples[1, 0, 2] = np.nan
    with pytest.raises(ValueError):
        contact_cone(samples, np.zeros(3), radius_km=1)
