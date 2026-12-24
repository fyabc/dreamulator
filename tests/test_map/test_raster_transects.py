"""Analytic and independent sampling checks of finite spherical transects."""

import numpy as np
import pytest

from dreamulator.map.display_raster import _lonlat_to_xyz
from dreamulator.map.raster_transects import great_circle_spans


def spans(first, last, shape=(18, 36)):
    return great_circle_spans(
        _lonlat_to_xyz(*np.array(first).T),
        _lonlat_to_xyz(*np.array(last).T),
        shape=shape,
        radius_km=180 / np.pi,
    )


def test_equator_crosses_date_line_in_both_directions():
    result = spans([(165, 0), (-165, 0)], [(-165, 0), (165, 0)])
    np.testing.assert_array_equal(result.arc, np.repeat([0, 1], 4))
    np.testing.assert_array_equal(result.pixel // 36, 9)
    np.testing.assert_array_equal(result.pixel % 36, [34, 35, 0, 1, 1, 0, 35, 34])
    np.testing.assert_allclose(result.start_km, [0, 5, 15, 25] * 2, atol=1e-12)
    np.testing.assert_allclose(result.stop_km, [5, 15, 25, 30] * 2, atol=1e-12)


@pytest.mark.parametrize("hemisphere", [1, -1])
def test_pole_changes_longitude_without_crossing_every_meridian(hemisphere):
    result = spans([(15, 75 * hemisphere)], [(-165, 85 * hemisphere)])
    np.testing.assert_array_equal(result.pixel % 36, [19, 19, 1])
    np.testing.assert_array_equal(result.pixel // 36, [1, 0, 0] if hemisphere > 0 else [16, 17, 17])
    np.testing.assert_allclose(result.stop_km, [5, 15, 20], atol=1e-12)


def test_both_crossings_of_a_parallel_are_retained():
    forward = spans([(-65, 75)], [(65, 75)], shape=(18, 1))
    reverse = spans([(65, 75)], [(-65, 75)], shape=(18, 1))
    np.testing.assert_array_equal(forward.pixel, [1, 0, 1])
    np.testing.assert_array_equal(reverse.pixel, forward.pixel[::-1])
    np.testing.assert_allclose(forward.stop_km, reverse.stop_km[-1] - reverse.start_km[::-1])


def test_exact_meridians_belong_to_eastern_pixels_including_date_line():
    longitude = np.arange(-180, 180, 10)
    high = np.full_like(longitude, 85)
    first = np.column_stack([longitude, high])
    last = np.column_stack([longitude, -high])
    for result in (spans(first, last), spans(last, first)):
        np.testing.assert_array_equal(result.arc, np.repeat(np.arange(36), 18))
        np.testing.assert_array_equal(result.pixel % 36, result.arc)


def test_random_arc_partition_against_interior_points():
    rng = np.random.default_rng(113)
    points = rng.normal(size=(2, 80, 3))
    first, last = points / np.linalg.norm(points, axis=-1, keepdims=True)
    shape = (77, 151)
    result = great_circle_spans(first, last, shape=shape, radius_km=1)
    reverse = great_circle_spans(last, first, shape=shape, radius_km=1)
    lengths = np.arccos((first * last).sum(axis=1))
    widths = result.stop_km - result.start_km
    np.testing.assert_allclose(np.bincount(result.arc, weights=widths), lengths, atol=1e-13)
    np.testing.assert_allclose(
        np.bincount(result.pixel, weights=widths),
        np.bincount(reverse.pixel, weights=reverse.stop_km - reverse.start_km),
        atol=2e-13,
    )
    for fraction in (0.001, 0.5, 0.999):
        station = result.start_km + fraction * widths
        rest = lengths[result.arc] - station
        sample = (
            np.sin(rest[:, None]) * first[result.arc] + np.sin(station[:, None]) * last[result.arc]
        )
        longitude = np.arctan2(sample[:, 2], sample[:, 0])
        latitude = np.arctan2(sample[:, 1], np.hypot(sample[:, 0], sample[:, 2]))
        column = ((longitude + np.pi) * shape[1] / (2 * np.pi)).astype(int)
        row = ((np.pi / 2 - latitude) * shape[0] / np.pi).astype(int)
        np.testing.assert_array_equal(row * shape[1] + column, result.pixel)


@pytest.mark.parametrize("last", [[1, 0, 0], [-1, 0, 0], [0, 2, 0], [0, np.nan, 0]])
def test_degenerate_arcs_are_not_assigned_a_direction(last):
    with pytest.raises(ValueError):
        great_circle_spans(np.array([[1, 0, 0]]), np.array([last]), shape=(10, 20), radius_km=1)
