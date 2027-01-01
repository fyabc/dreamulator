from __future__ import annotations

import numpy as np
import pytest

from dreamulator.map.native_landscape import settle_dry_basins, shared, valley_inlets
from dreamulator.map.native_spline import parent_means, row_weights
from dreamulator.map.native_valleys import ValleyFloor, below_junction, candidates, complete_heads


def test_valley_floor_offsets_only_projected_rise_between_banks() -> None:
    pitch = np.array([600.0, 800.0])
    rows, cols = np.indices((45, 45), dtype=float)
    slope = ValleyFloor.shoulders(3 * rows - 4 * cols, pitch, 5)
    np.testing.assert_allclose(slope[12:-12, 12:-12], 0, atol=1e-10)
    weights = np.full((9, 5), 0.2)
    parent = 100 * abs(cols[:9, :9] - 4)
    floor = ValleyFloor.fit(parent, weights, pitch, False)
    raw = floor.spline_m.copy()
    raw[21:23, 22] += 25
    raw[23, 22] -= 50
    floor.sea[21, 22] = True
    result = floor.protect(raw, parent, weights)
    assert result[21, 22] == raw[21, 22]
    assert result[22, 22] == pytest.approx(floor.spline_m[22, 22])
    assert result[23, 22] == raw[23, 22]


def test_selective_retreat_widens_existing_cuts_only_in_strong_troughs() -> None:
    from dreamulator.map.native_grade import restore_means

    spline = np.full((15, 15), 500.0)
    surface = spline.copy()
    surface[:, 7] -= 100
    floor = ValleyFloor(spline, np.full_like(spline, 300), spline < 0)
    floor.sea[:, 6] = True
    pitch = np.full(2, 720.0)
    cut = floor.bank_cut(surface, pitch, 5)
    assert cut[7, 8] > 0 and not cut[:, :8].any() and not cut[:, 9:].any()
    assert not cut[[0, -1]].any()
    weights = np.full((3, 5), 0.2)
    delta = restore_means(-cut, weights, floor.sea)
    assert not delta[floor.sea].any()
    np.testing.assert_allclose(parent_means(delta, weights), 0, atol=1e-9)
    floor.relief_m.fill(50)
    assert not floor.bank_cut(surface, pitch, 5).any()


def test_initial_network_completes_only_the_strongest_arm_of_a_short_group() -> None:
    edges = np.array([2, 2, 3, -1, 6, 6, 7, 8, -1])
    points = np.column_stack((np.arange(9), np.zeros(9)))
    cells = np.array([12, 18, 31, 32, 11, 12, 24, 25, 26], float)
    kept = edges >= 0
    active = below_junction(edges, kept)
    np.testing.assert_array_equal(np.flatnonzero(active), [2, 6, 7])
    selected = complete_heads(points, edges, active, np.ones(9), kept, cells)
    np.testing.assert_array_equal(np.flatnonzero(selected), [1, 2, 6, 7])
    assert not below_junction(edges, np.zeros_like(kept)).any()


def test_graded_trunks_preserve_depression_rims_and_parent_means() -> None:
    from dreamulator.map.native_grade import descending, shape_trunks
    from dreamulator.map.surface_process import SurfaceProcessParams

    rows, cols = np.indices((50, 50), dtype=float)
    surface = 3000 - rows**2 + 30 * abs(cols - 25)
    surface[36, 25] = 850
    weights = np.full((10, 5), 0.2)
    protected = descending(surface, 5)[-1]
    assert protected[35:38, 24:27].all()
    result = shape_trunks(surface, weights, SurfaceProcessParams().m_exp)
    assert abs(result - surface).max() > 1
    np.testing.assert_array_equal(result[protected], surface[protected])
    np.testing.assert_allclose(parent_means(result - surface, weights), 0, atol=1e-9)


def test_unbranched_trunk_reaches_its_sink_without_cutting_endpoints() -> None:
    from dreamulator.map.native_grade import grade

    surface = np.array([[150, 149, 145, 138, 107, 100, 95]], float)
    cells = np.arange(25, 32, dtype=float)
    trunk = np.array([1, 2, 3, 4, 5, 6, -1])
    cut, channel = grade(surface, cells, trunk, 5, 0.5)
    np.testing.assert_array_equal(channel, [False, True, True, True, True, True, False])
    assert cut[0] == cut[-1] == 0 and cut[2] > 0
    assert np.all(np.diff(surface.ravel() - cut) < 0)


def test_cube_relief_repeats_on_overlap_and_preserves_parent_land_means() -> None:
    from dreamulator.map.cube_refinement import aggregate, relief_waves
    from dreamulator.map.native_landscape import _remove_checkerboard
    from dreamulator.map.native_valleys import _perturb

    pixels = np.arange(30 * 30).reshape(30, 30)
    waves = relief_waves(71, 64, 5, pixels)
    np.testing.assert_array_equal(waves[4:20], relief_waves(71, 64, 5, pixels[4:20]))
    areas = 1 + pixels / 1000
    sea = pixels < 130
    base = pixels.astype(float)
    _perturb(base, sea, areas, 5, waves)
    assert not np.array_equal(base, pixels)
    np.testing.assert_array_equal(base[sea], pixels[sea])
    np.testing.assert_allclose(aggregate(base - pixels, areas, 5), 0, atol=1e-10)
    pattern = (-1.0) ** np.indices(base.shape).sum(axis=0)
    correction = _remove_checkerboard(pattern, ~sea)
    assert not correction[sea].any()
    for axis in (0, 1):
        np.testing.assert_allclose(correction.sum(axis=axis), 0)
    np.testing.assert_array_equal((pattern + correction)[8:-2, 2:-2], 0)


def test_valley_samples_wrap_and_match_an_independent_crop() -> None:
    crossing = candidates((9, 14), np.array([11, -5]), 27, 64)
    np.testing.assert_array_equal(crossing, candidates((9, 14), np.array([11, 59]), 27, 64))
    east = crossing[crossing[:, 1] >= 4.5] - (0, 5)
    np.testing.assert_allclose(east, candidates((9, 9), np.array([11, 0]), 27, 64), atol=1e-12)


def test_shared_faces_preserve_means_and_independent_core_across_meridian() -> None:
    factor = 7
    side = 4
    width = 64

    def fetch(row: int, col: int) -> np.ndarray:
        assert 0 <= col < width
        return np.full((side * factor + 2,) * 2, row + col, dtype="f4")

    def render(box: tuple[int, int, int, int]) -> np.ndarray:
        return shared(box, width, factor, side, fetch)

    box = (9, 61, 15, 67)
    whole = render(box)
    parent = np.repeat(np.repeat([[68, 8], [72, 12]], 3, axis=0), 3, axis=1)
    np.testing.assert_allclose(
        parent_means(whole, row_weights(9, 6, 32, factor)), parent, atol=1e-5
    )
    assert np.max(abs(np.diff(whole[:, 20:22], axis=1))) < 60
    core = render((11, 63, 13, 65))
    east = render((11, 1, 13, 3))
    west = render((11, -3, 13, -1))
    bottom = render((13, 61, 15, 67))
    top = render((9, 61, 11, 67))
    np.testing.assert_array_equal(whole, np.vstack([top, np.hstack([west, core, east]), bottom]))
    for row in (9, 12):
        for col in (61, 64):
            piece = render((row, col, row + 3, col + 3))
            north, left = (row - 9) * factor, (col - 61) * factor
            np.testing.assert_array_equal(whole[north : north + 21, left : left + 21], piece)
    with pytest.raises(ValueError, match="Invalid regional"):
        render((9, 0, 15, 65))


def test_inflow_enters_low_land_but_not_the_open_frame() -> None:
    grid = np.ones((6, 6))
    grid[0] = -1
    land = np.ones_like(grid, bool)
    land[:, 1] = False
    land[3:, 3:] = False
    sources = valley_inlets(grid, land, np.array([[6, 0], [0, 4]]), 3)
    expected = np.zeros_like(grid)
    expected[1:3, 2] = 3
    np.testing.assert_array_equal(sources, expected)


def test_inland_settling_depends_on_outlets_and_preserves_parent_means() -> None:
    weights = row_weights(12, 3, 32, 5)
    ground = np.full((15, 15), 50.0)
    ground[7, 7] = 5
    support = np.full((5, 5), 50.0)
    support[1:-1, 1:-1] = parent_means(ground, weights)
    settled = settle_dry_basins(ground, support, weights, (12, 32))
    assert settled[7, 7] > ground[7, 7]
    np.testing.assert_allclose(parent_means(settled, weights), support[1:-1, 1:-1], atol=1e-5)
    assert ground[7, 7] == 5
