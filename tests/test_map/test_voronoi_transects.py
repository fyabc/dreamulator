"""Compare ray partitions against an exhaustive bisector arrangement."""

import numpy as np
import pytest

from dreamulator.map.display_raster import _lonlat_to_xyz
from dreamulator.map.voronoi_transects import VoronoiTransects


def equator(degrees):
    return _lonlat_to_xyz(np.asarray(degrees), np.zeros(len(degrees)))


def test_narrow_cell_between_two_pixel_edges_and_across_date_line():
    sites = equator([175, 179.25, 179.25001, 179.25002, -175])
    rays = VoronoiTransects(sites)
    result = rays.split(
        equator([174, -174]), equator([-174, 174]), radius_km=180 / np.pi, shape=(2, 4)
    )
    np.testing.assert_array_equal(result.cell[:6], [0, 1, 2, 3, 3, 4])
    np.testing.assert_array_equal(result.pixel[:6], [7, 7, 7, 7, 4, 4])
    np.testing.assert_array_equal(result.cell[6:], result.cell[5::-1])
    np.testing.assert_allclose(result.stop_km[:6], 12 - result.start_km[:5:-1], atol=1e-10)
    assert result.stop_km[2] - result.start_km[2] == pytest.approx(1e-5, abs=1e-7)


def test_pole_vertex_and_single_cell_intervals():
    partition = VoronoiTransects(equator([0, 90, 180, -90]))
    start = _lonlat_to_xyz(np.array([15, 1]), np.array([75, 10]))
    end = _lonlat_to_xyz(np.array([-165, 4]), np.array([85, 30]))
    result = partition.split(start, end, radius_km=1, shape=(4, 8))
    mask = result.stop_km - result.start_km > 1e-12
    np.testing.assert_array_equal(result.cell[mask], [0, 2, 0])
    np.testing.assert_array_equal(result.pixel[mask], [4, 0, 12])


def test_random_rays_match_every_pairwise_plane_and_pixel():
    rng = np.random.default_rng(642)
    vectors = rng.normal(size=(117, 3))
    vectors /= np.linalg.norm(vectors, axis=1)[:, None]
    sites, first, last = vectors[:17], vectors[17:67], vectors[67:]
    rays = VoronoiTransects(sites)
    spans = rays.split(first, last, radius_km=1, shape=(13, 26))
    reverse = rays.split(last, first, radius_km=1, shape=(13, 26))
    left, right = np.triu_indices(len(sites), 1)
    planes = sites[left] - sites[right]
    for index, (start, end) in enumerate(zip(first, last, strict=True)):
        length = np.arccos(start @ end)
        direction = (end - start * np.cos(length)) / np.sin(length)
        edges = np.arctan2(-planes @ start, planes @ direction) % np.pi
        positions = np.sort(np.r_[0, edges[edges < length], length])
        middle = (positions[:-1] + positions[1:]) / 2
        samples = np.cos(middle[:, None]) * start + np.sin(middle[:, None]) * direction
        winners = (samples @ sites.T).argmax(axis=1)
        expected = np.bincount(winners, weights=np.diff(positions), minlength=len(sites))
        for part in (spans, reverse):
            select = part.arc == index
            width = part.stop_km[select] - part.start_km[select]
            totals = np.bincount(part.cell[select], weights=width, minlength=len(sites))
            np.testing.assert_allclose(totals, expected, atol=1e-12, rtol=0)
        keep = spans.arc == index
        mid = (spans.start_km[keep] + spans.stop_km[keep]) / 2
        xyz = np.cos(mid[:, None]) * start + np.sin(mid[:, None]) * direction
        rows = (np.arccos(xyz[:, 1]) * 13 / np.pi).astype(int)
        cols = ((np.arctan2(xyz[:, 2], xyz[:, 0]) + np.pi) * 13 / np.pi).astype(int)
        np.testing.assert_array_equal(spans.pixel[keep], rows * 26 + cols)


@pytest.mark.parametrize("invalid", [[], [[0, 0, 0]], [[1, 0]], [[np.nan, 0, 1]]])
def test_generator_validation(invalid):
    with pytest.raises(ValueError):
        VoronoiTransects(np.array(invalid))
