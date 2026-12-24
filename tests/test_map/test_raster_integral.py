"""Analytic checks of the equal-area integration coordinates and footprint indexing."""

from collections.abc import Callable
from dataclasses import dataclass

import numpy as np
import pytest

from dreamulator.map.raster_integral import average_raster_pixels


@dataclass
class Sample:
    function: Callable[[np.ndarray, np.ndarray], tuple[np.ndarray, np.ndarray]]

    @property
    def metadata(self):
        return {}

    def evaluate(self, lat, lon):
        assert np.all(abs(lat) < 90) and np.all(abs(lon) < 180)
        return self.function(np.sin(np.radians(lat)), np.radians(lon))


def grid(source, shape, radius=6371.0):
    rows, cols = np.ogrid[: shape[0], : shape[1]]
    return average_raster_pixels(source, rows, cols, shape=shape, radius_km=radius, quadrature=2)


def test_global_area_and_land_are_not_inferred_from_height():
    source = Sample(lambda north, east: (np.full_like(north, -4.0), east > 0))
    result = grid(source, (1, 1))
    np.testing.assert_allclose(result.area_km2, 4 * np.pi * 6371**2)
    np.testing.assert_array_equal(result.height_m, -4)
    np.testing.assert_array_equal(result.land_fraction, 0.5)


def test_equal_area_polynomial_moments_and_coarsening():
    source = Sample(lambda north, east: (east**3 + north**2, 0.5 + 0.5 * north))
    coarse = grid(source, (13, 27))
    fine = grid(source, (26, 54))
    east = np.linspace(-np.pi, np.pi, 28)
    north = np.cos(np.linspace(0, np.pi, 14))
    longitude = np.diff(east**4) / (4 * np.diff(east))
    latitude = np.diff(north**3) / (3 * np.diff(north))
    np.testing.assert_allclose(coarse.height_m, latitude[:, None] + longitude, atol=1e-12, rtol=0)
    np.testing.assert_allclose(coarse.area_km2.sum(), 4 * np.pi * 6371**2, rtol=1e-14)
    np.testing.assert_allclose((coarse.area_km2 * coarse.land_fraction).sum(), 2 * np.pi * 6371**2)
    for field in ("height_m", "land_fraction"):
        summed = (getattr(fine, field) * fine.area_km2).reshape(13, 2, 27, 2).sum(axis=(1, 3))
        np.testing.assert_allclose(
            summed / coarse.area_km2, getattr(coarse, field), atol=1e-12, rtol=0
        )


def test_poles_date_line_and_batch_order():
    source = Sample(lambda north, east: (np.sin(east) * north, np.ones_like(east)))
    rows = np.tile([0, 4095, 2047, 2048], 1031)
    cols = np.tile([0, 8191, 0, 8191], 1031)
    result = average_raster_pixels(
        source, rows, cols, shape=(4096, 8192), radius_km=2, quadrature=4
    )
    reverse = average_raster_pixels(
        source, rows[::-1], cols[::-1], shape=(4096, 8192), radius_km=1, quadrature=4
    )
    np.testing.assert_array_equal(result.height_m, reverse.height_m[::-1])
    np.testing.assert_array_equal(result.area_km2, reverse.area_km2[::-1] * 4)
    np.testing.assert_array_equal(result.land_fraction, 1)
    np.testing.assert_allclose(result.height_m[0], result.height_m[1], atol=1e-15)
    np.testing.assert_allclose(
        result.area_km2[:1], 8 * np.sin(np.pi / 8192) ** 2 * (2 * np.pi / 8192)
    )


@pytest.mark.parametrize("bad", ["shape", "nonfinite", "land"])
def test_incomplete_source_raises(bad):
    def invalid(north, east):
        if bad == "shape":
            return north.ravel(), east
        if bad == "nonfinite":
            return np.full_like(north, np.nan), east
        return north, np.full_like(east, 1.1)

    with pytest.raises(ValueError):
        grid(Sample(invalid), (1, 1))


@pytest.mark.parametrize(
    "bad",
    [
        {"rows": -1},
        {"columns": 4},
        {"columns": 2.5},
        {"shape": (0, 4)},
        {"radius_km": np.nan},
        {"quadrature": 1},
    ],
)
def test_invalid_footprint_raises(bad):
    inputs = dict(rows=0, columns=0, shape=(2, 4), radius_km=10, quadrature=2)
    with pytest.raises(ValueError):
        average_raster_pixels(Sample(lambda north, east: (north, east)), **(inputs | bad))
