"""Check spherical overlaps against analytic sectors and independent polygon areas."""

import numpy as np
import pytest
from scipy.spatial import SphericalVoronoi

from dreamulator.map.raster_overlap import raster_overlaps


def _dense(centres, vertices, regions, shape, radius=6371.0, batch=11):
    weights = np.zeros((len(centres), np.prod(shape)))
    for part in raster_overlaps(
        centres, vertices, regions, shape=shape, radius_km=radius, batch_cells=batch
    ):
        assert np.all(part.area_km2 > 0)
        assert len(np.unique(part.cell * weights.shape[1] + part.pixel)) == len(part.cell)
        assert not weights[part.cell, part.pixel].any()
        weights[part.cell, part.pixel] = part.area_km2
    return weights.reshape(len(centres), *shape)


@pytest.mark.parametrize("phase", [0.0, 0.123, np.pi / 2, np.pi - 0.3])
@pytest.mark.parametrize("shape", [(1, 1), (5, 9), (16, 32)])
def test_octants_with_polar_vertices_and_arbitrary_longitude(phase, shape):
    angles = phase + np.arange(4) * (np.pi / 2)
    equator = np.column_stack((np.cos(angles), np.zeros(4), np.sin(angles)))
    vertices = np.vstack((equator, [0, 1, 0], [0, -1, 0]))
    regions = [[pole, col, (col + 1) % 4] for pole in (4, 5) for col in range(4)]
    points = np.mean(vertices[regions], axis=1)
    points /= np.linalg.norm(points, axis=1, keepdims=True)
    actual = _dense(points, vertices, regions, shape, radius=1)
    columns = np.linspace(-np.pi, np.pi, shape[1] + 1)
    rows = np.cos(np.linspace(0, np.pi, shape[0] + 1))
    for index, start in enumerate(angles):
        spans = np.zeros(shape[1])
        for turn in (-2, -1, 0, 1):
            lower = start + 2 * np.pi * turn
            spans += np.maximum(
                0, np.minimum(columns[1:], lower + np.pi / 2) - np.maximum(columns[:-1], lower)
            )
        north = -np.diff(np.maximum(rows, 0))[:, None] * spans
        np.testing.assert_allclose(actual[index], north, atol=1e-14, rtol=0)
        np.testing.assert_allclose(actual[index + 4], north[::-1], atol=1e-14, rtol=0)


def test_partition_of_each_pixel_and_each_cell_is_independent_of_grid_and_order():
    points = np.random.default_rng(837).normal(size=(130, 3))
    points /= np.linalg.norm(points, axis=1, keepdims=True)
    mesh = SphericalVoronoi(points)
    mesh.sort_vertices_of_regions()
    radius = 6371.0
    first = _dense(points, mesh.vertices, mesh.regions, (32, 64), radius)
    second = _dense(points, mesh.vertices, mesh.regions, (64, 128), radius, batch=19)
    paired = second.reshape(len(points), 32, 2, 64, 2).sum(axis=(2, 4))
    np.testing.assert_allclose(first, paired, atol=1e-7, rtol=0)
    expected = mesh.calculate_areas() * radius**2
    np.testing.assert_allclose(first.sum(axis=(1, 2)), expected, atol=1e-7, rtol=0)
    pixels = -np.diff(np.cos(np.linspace(0, np.pi, 33))) * (2 * np.pi / 64) * radius**2
    np.testing.assert_allclose(first.sum(axis=0), np.tile(pixels[:, None], 64), atol=1e-7, rtol=0)
    reverse = [region[::-1] for region in mesh.regions[::-1]]
    changed = _dense(points[::-1], mesh.vertices, reverse, (32, 64), radius * 2, batch=3)
    np.testing.assert_allclose(changed[::-1] / 4, first, atol=1e-7, rtol=0)
    assert len(np.flatnonzero(first[:, 0].sum(axis=1))) >= 1
    assert np.any((first[:, :, 0].sum(axis=1) > 0) & (first[:, :, -1].sum(axis=1) > 0))


def test_one_arc_enters_and_leaves_a_latitude_band_between_its_endpoints():
    lat = np.radians([30.0, 30.0, 0.0])
    lon = np.radians([-60.0, 60.0, 0.0])
    points = np.column_stack((np.cos(lat) * np.cos(lon), np.sin(lat), np.cos(lat) * np.sin(lon)))
    centre = np.mean(points, axis=0, keepdims=True)
    centre /= np.linalg.norm(centre)
    result = _dense(centre, points, [[0, 1, 2]], (4, 8), radius=1)[0]
    assert result[0].sum() > 0
    np.testing.assert_allclose(result, result[:, ::-1], atol=1e-14, rtol=0)
    np.testing.assert_array_equal(result[2:], 0)
    area = 2 * np.arctan2(
        abs(np.linalg.det(points)), 1 + (points * np.roll(points, 1, axis=0)).sum()
    )
    np.testing.assert_allclose(result.sum(), area, atol=1e-14, rtol=0)


def test_one_arcminute_sweep_at_a_nearly_meridional_edge():
    centre = np.array([[0.24153445487374117, -0.6207165389053781, -0.7459035362821206]])
    vertices = np.array(
        [
            [0.24243056910483152, -0.6201012361333009, -0.7461245714419675],
            [0.2421294986253483, -0.621331866835147, -0.7451979717837325],
            [0.24063801800256301, -0.6213310516424608, -0.7456816133958727],
            [0.2409391514518845, -0.6201004214465596, -0.7466081921727385],
        ]
    )
    expected = 0.0
    for triangle in (vertices[[0, 1, 2]], vertices[[2, 3, 0]]):
        expected += 2 * np.arctan2(
            abs(np.linalg.det(triangle)), 1 + (triangle * np.roll(triangle, 1, axis=0)).sum()
        )
    for order in ([0, 1, 2, 3], [3, 2, 1, 0]):
        (part,) = raster_overlaps(centre, vertices, [order], shape=(10800, 21600), radius_km=1)
        assert np.all(part.area_km2 > 0)
        np.testing.assert_allclose(part.area_km2.sum(), expected, rtol=1e-9, atol=0)


@pytest.mark.parametrize("region", [[0, 0, 2], [0, 1], [0, 1, 3], [0, 1, -1]])
def test_rejects_invalid_cell(region):
    with pytest.raises(ValueError):
        _dense(np.ones((1, 3)) / np.sqrt(3), np.eye(3), [region], (16, 32))
