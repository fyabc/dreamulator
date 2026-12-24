from dataclasses import astuple

import numpy as np
import pytest
from scipy.spatial.transform import Rotation

from dreamulator.map.opening_strip import opening_births, opening_strip

OMEGA = np.array([0.0, 0.0, 1e-8])
RADIUS_KM = 6371.0


def point(longitude, level):
    horizontal = np.sqrt(1 - level**2)
    return np.array([horizontal * np.cos(longitude), horizontal * np.sin(longitude), level])


def relay(level):
    return np.array([[point(-0.1, -0.4), point(-0.1, level)], [point(0.1, level), point(0.1, 0.4)]])


def measure(initial, proposed, years=2e6, omega=OMEGA):
    return opening_strip(initial, proposed, omega, years=years, radius_km=RADIUS_KM)


def test_inherited_transform_does_not_generate_crust_on_its_length():
    original = relay(0.12)
    for years in (0, 2e6):
        result = measure(original, original, years)
        assert result.minimum_years == 0
        assert result.east_excess_km2 == result.west_excess_km2 == result.signed_shift_km2 == 0
        assert result.opened_km2 == pytest.approx(0.8 * years * 1e-8 * RADIUS_KM**2)


def test_moving_one_junction_crosses_only_one_old_margin():
    source, target = relay(0.1), relay(-0.2)
    result = measure(source, target)
    assert result.minimum_years == pytest.approx(40e6)
    assert result.west_excess_km2 == 0
    assert result.east_excess_km2 == pytest.approx(0.3 * 0.19 * RADIUS_KM**2)
    assert result.signed_shift_km2 == pytest.approx(0.3 * 0.2 * RADIUS_KM**2)
    opposite = measure(source, target, omega=-OMEGA)
    assert opposite.west_excess_km2 == pytest.approx(result.east_excess_km2)
    assert opposite.east_excess_km2 == 0
    assert measure(source, target, years=41e6).east_excess_km2 == 0
    faster = measure(source, target, years=1e6, omega=2 * OMEGA)
    assert faster.minimum_years == pytest.approx(result.minimum_years / 2)
    assert faster.east_excess_km2 == pytest.approx(result.east_excess_km2)


def test_oblique_rift_and_equal_area_step_have_two_distinct_excesses():
    target = relay(0)
    source = target.reshape(-1, 3)[[0, -1]][None]
    result = measure(source, target)
    assert result.minimum_years == pytest.approx(20e6)
    assert result.east_excess_km2 == pytest.approx(result.west_excess_km2, abs=1e-7)
    assert result.east_excess_km2 > 0
    assert result.signed_shift_km2 == pytest.approx(0, abs=1e-7)
    assert measure(source, target, years=0).east_excess_km2 > result.east_excess_km2
    midpoint = point(0, 0)
    split = np.array([[source[0, 0], midpoint], [midpoint, source[0, 1]]])
    for other in (measure(split, target), measure(source[::-1, ::-1], target[::-1, ::-1])):
        np.testing.assert_allclose(astuple(other), astuple(result), rtol=1e-11, atol=1e-7)
    rotation = Rotation.from_rotvec([0.8, 1.2, -0.2]).as_matrix()
    rotated = measure(source @ rotation.T, target @ rotation.T, omega=rotation @ OMEGA)
    np.testing.assert_allclose(astuple(rotated), astuple(result), rtol=1e-11, atol=1e-7)


def test_reject_folds_gaps_poles_and_changed_endpoints():
    source = relay(0)
    gap = source.copy()
    gap[1, 0] = point(0.1, 0.05)
    with pytest.raises(ValueError, match="same pole latitude"):
        measure(source, gap)
    folded = np.array([[point(0, 0.5), point(2.5, 0.55)]])
    with pytest.raises(ValueError, match="turns back"):
        measure(folded, folded)
    backtrack = source.copy()
    backtrack[1] = backtrack[1, ::-1]
    with pytest.raises(ValueError, match="monotonically"):
        measure(source, backtrack)
    with pytest.raises(ValueError, match="pole"):
        measure(np.array([[point(0, -1), point(0, 0)]]), source)
    other = source.copy()
    other[0, 0] = point(-0.2, -0.4)
    with pytest.raises(ValueError, match="fixed rift endpoints"):
        measure(source, other)
    with pytest.raises(ValueError, match="half a turn"):
        measure(source, source, years=4e8)
    with pytest.raises(ValueError, match="nonzero"):
        measure(source, source, omega=OMEGA * 0)
    with pytest.raises(ValueError, match="duration"):
        measure(source, source, years=-1)


def test_near_turning_point_preserves_input_endpoints():
    angle = np.pi / 2 - 1e-5
    end = np.array([np.cos(angle), np.sin(angle) * 0.6, np.sin(angle) * 0.8])
    start = point(0, 0)
    axis = np.array([[start, end]])
    tip = np.arctan2(end[1], end[0])
    alternative = np.array([[start, point(0, 0.5)], [point(tip, 0.5), end]])
    result = measure(axis, alternative)
    assert result.minimum_years > 0
    assert result.east_excess_km2 > 0
    assert result.west_excess_km2 > 0


def test_births_exclude_old_material_jumps_and_segment_ends():
    source = relay(0.1)
    points = np.stack(
        [
            point(-0.1, 0),
            point(-0.095, 0),
            point(-0.1075, 0),
            point(0, 0.1),
            point(-0.11, 0),
            point(0.1, 0.41),
            point(-0.1, -0.4),
            point(0.1, 0.3),
        ]
    )
    result = opening_births(source, source, OMEGA, points, years=2e6)
    np.testing.assert_array_equal(result.flank, [0, 1, -1, 0, 0, 0, 0, 0])
    np.testing.assert_array_equal(result.candidate_segment, [0, 0, 0, -1, -1, -1, -1, 1])
    np.testing.assert_allclose(result.age_years[:3], [0, 1e6, 1.5e6])
    np.testing.assert_allclose(result.birth_xyz[:3], np.tile(points[0], (3, 1)))
    assert np.isnan(result.age_years[3:7]).all()
    assert np.isnan(result.birth_xyz[3:7]).all()
    assert np.isnan(opening_births(source, source, OMEGA, points, years=0).age_years).all()
    with pytest.raises(ValueError, match="transfer old material"):
        opening_births(source, relay(-0.1), OMEGA, points, years=2e6)


def test_migrating_ridge_has_two_distinct_half_rates_and_original_indices():
    source = relay(0.1)
    target = relay(-0.1)
    points = np.stack([point(0.175, 0), point(-0.175, 0), point(0.1, 0)])
    result = opening_births(source, target, OMEGA, points, years=100e6)
    np.testing.assert_allclose(result.age_years, [25e6, 275e6 / 7, 0])
    np.testing.assert_array_equal(result.initial_segment, 0)
    np.testing.assert_array_equal(result.candidate_segment, 1)
    reversed_result = opening_births(
        source[::-1, ::-1], target[::-1, ::-1], -OMEGA, points, years=100e6
    )
    np.testing.assert_array_equal(reversed_result.initial_segment, 1)
    np.testing.assert_array_equal(reversed_result.candidate_segment, 0)
    np.testing.assert_array_equal(reversed_result.flank, -result.flank)
    np.testing.assert_allclose(reversed_result.birth_xyz, result.birth_xyz, atol=1e-14)
    np.testing.assert_allclose(reversed_result.age_years, result.age_years)
