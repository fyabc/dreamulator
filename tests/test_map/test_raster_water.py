import math

import numpy as np
import pytest
from scipy.integrate import quad

from dreamulator.map.raster_water import SurfaceClass, bilinear_water_coverage


def dense(values, wet=None, sea=0.0, block=2):
    surface = bilinear_water_coverage(
        values, values < sea if wet is None else wet, sea_level_m=sea, block_rows=block
    )
    assert np.all(np.diff(surface.pixel) > 0)
    result = np.stack([surface.fraction(kind) for kind in SurfaceClass], axis=-1)
    assert result.min() >= -1e-11 and result.max() <= 1 + 1e-11
    np.testing.assert_allclose(result.sum(axis=-1), 1, atol=1e-11, rtol=0)
    return result


def meridian(values, row, col):
    """Integrate exposed meridian arcs along longitude, independently of the slice kernel."""
    height, width = values.shape
    step = math.pi / height
    centre = (row + 0.5) * step

    def part(vertical, horizontal):
        other = np.clip(row + vertical, 0, height - 1)
        side = (col + horizontal) % width
        inner = values[row, [col, side]]
        outer = (inner + values[other, [col, side]]) / 2
        stops = []
        for edge in (inner, outer):
            if edge[0] * edge[1] < 0:
                stops.append(edge[0] / (edge[0] - edge[1]))

        def arc(offset):
            base = (1 - offset) * inner[0] + offset * inner[1]
            end = (1 - offset) * outer[0] + offset * outer[1]
            if max(base, end) <= 0:
                return 0.0
            begin, finish = centre, centre + vertical * step / 2
            if min(base, end) < 0:
                cut = begin + (finish - begin) * base / (base - end)
                if base < 0:
                    begin = cut
                else:
                    finish = cut
            return abs(math.cos(begin) - math.cos(finish))

        return quad(arc, 0, 0.5, points=stops, epsabs=1e-13, epsrel=1e-12)[0]

    full = math.cos(row * step) - math.cos((row + 1) * step)
    return sum(part(vertical, side) for vertical in (-1, 1) for side in (-1, 1)) / full


@pytest.mark.parametrize("shape", [(1, 1), (1, 6), (6, 1), (5, 13)])
def test_uniform_with_nonzero_datum(shape):
    for kind in SurfaceClass:
        values = np.full(shape, 12.5)
        if kind != SurfaceClass.AT_LEVEL:
            values += 4 if kind == SurfaceClass.EXPOSED else -4
        result = dense(values, np.full(shape, kind == SurfaceClass.OCEAN), sea=12.5)
        np.testing.assert_array_equal(result[..., kind], 1)


def test_longitude_seam_and_latitude_cap():
    slope = np.tile([1.0, 1, -3, -3], (9, 1))
    expected = np.tile([0.75, 0.75, 0, 0], (9, 1))
    np.testing.assert_allclose(dense(slope)[..., 0], expected, atol=1e-14)
    polar = np.full((4096, 2), -3.0)
    polar[0] = 1
    fraction = (np.sin(0.75 * np.pi / 8192) / np.sin(np.pi / 8192)) ** 2
    np.testing.assert_allclose(dense(polar, block=64)[0, :, 0], fraction, atol=1e-14, rtol=0)


def test_level_shelf_and_thin_tip():
    level = np.array([[0.0, 0, -1, 1]])
    np.testing.assert_allclose(dense(level)[0, :, 3], [0.5, 0.5, 0, 0], atol=1e-14)
    tip = np.full((3, 5), -1.0)
    tip[1, 2] = 1e-5
    result = dense(tip)
    assert 0 < result[1, 2, 0] < 1e-9
    assert np.count_nonzero(result[..., 0]) == 1


@pytest.mark.parametrize("depth", [0.5, 1.0, 1.00000001, 2.0])
def test_saddle_and_enclosed_component(depth):
    values = np.ones((6, 8))
    values[2, 7] = values[3, 0] = -depth
    ocean = values < 0
    ocean[3, 0] = depth > 1
    result = dense(values, ocean)
    assert result[2, 7, 1] > 0
    assert result[3, 0, 2 if depth <= 1 else 1] > 0
    assert (result[..., 2].sum() == 0) == (depth > 1)
    np.testing.assert_allclose(result[2, 7, 0], meridian(values, 2, 7), atol=1e-9, rtol=0)
    np.testing.assert_allclose(result, dense(values[:, ::-1], ocean[:, ::-1])[:, ::-1], atol=1e-13)


def test_split_water_in_one_pixel():
    values = np.ones((5, 8))
    values[2, (1, 3)] = -3
    ocean = np.zeros_like(values, dtype=bool)
    ocean[2, 1] = True
    result = dense(values, ocean)
    assert result[2, 2, 1] > 0 and result[2, 2, 2] > 0
    np.testing.assert_allclose(result[2, 2, 1], result[2, 2, 2], atol=1e-14)


def test_random_meridians_and_reblocking():
    rng = np.random.default_rng(278)
    values = rng.integers(-30, 31, (11, 19)).astype(float)
    values[5:8, 3:7] = 0
    result = dense(values)
    np.testing.assert_array_equal(result, dense(values + 15, sea=15, block=7))
    np.testing.assert_array_equal(result, np.roll(dense(np.roll(values, 3, 1)), -3, 1))
    np.testing.assert_allclose(result, dense(values[::-1])[::-1], atol=1e-13, rtol=0)
    reference = np.array([meridian(values, *index) for index in np.ndindex(values.shape)])
    np.testing.assert_allclose(result[..., 0].ravel(), reference, atol=1e-9, rtol=0)


@pytest.mark.parametrize(
    "grid,mask,block",
    [
        ([[1]], [[True]], 1),
        ([[0]], [[True]], 1),
        ([[1]], [[False]], 0),
        ([[1]], [[0]], 2),
        ([[np.nan]], [[False]], 2),
        ([[1, 2]], [[False]], 1),
        ([], [], 1),
    ],
)
def test_invalid_coverage(grid, mask, block):
    with pytest.raises(ValueError):
        bilinear_water_coverage(np.array(grid), np.array(mask), sea_level_m=0, block_rows=block)
