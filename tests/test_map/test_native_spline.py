import numpy as np
import pytest
from scipy.ndimage import zoom

from dreamulator.map.native_spline import NativeSpline, parent_means, row_weights


def test_spline_support_wraps_longitude_and_turns_half_a_world_at_the_poles() -> None:
    from dreamulator.map.native_spline import globe_support, support_weights

    grid = np.arange(32).reshape(4, 8)
    support = globe_support(grid, (0, 0, 4, 8), 1)
    np.testing.assert_array_equal(support[1:-1, 0], grid[:, -1])
    np.testing.assert_array_equal(support[1:-1, -1], grid[:, 0])
    np.testing.assert_array_equal(support[0, 1:-1], np.roll(grid[0], 4))
    np.testing.assert_array_equal(support[-1, 1:-1], np.roll(grid[-1], 4))
    assert support[0, 0] == grid[0, 3] and support[-1, -1] == grid[-1, 4]
    weights = support_weights(-1, 6, 4, 3)
    np.testing.assert_array_equal(weights[1:-1], row_weights(0, 4, 4, 3))
    np.testing.assert_array_equal(weights[0], weights[1, ::-1])
    np.testing.assert_array_equal(weights[-1], weights[-2, ::-1])
    with pytest.raises(ValueError, match="rectangle"):
        globe_support(grid, (0, -1, 2, 2), 1)


@pytest.mark.parametrize("factor", [1, 3, 7, 8])
@pytest.mark.parametrize("top", [0, 2902, 4085])
def test_shared_spline_conserves_each_parent_with_detail(factor: int, top: int) -> None:
    rng = np.random.default_rng(20261220)
    parent = rng.normal(250, 300, (11, 15))
    detail = rng.normal(3, 16, (11 * factor, 15 * factor)).astype(np.float32)
    weights = row_weights(top, 11, 4096, factor)
    spline = NativeSpline.fit(parent - parent_means(detail, weights), weights)
    complete = spline.render(0, 0, 11, 15)
    expected = zoom(
        spline.coefficients_m, factor, order=3, mode="nearest", grid_mode=True, prefilter=False
    )
    np.testing.assert_allclose(complete, expected, atol=1e-5, rtol=1e-7)
    edges = np.cos(np.arange(top * factor, (top + 11) * factor + 1) * np.pi / (4096 * factor))
    areas = -np.diff(edges).reshape(11, factor)
    actual = parent_means(complete + detail, areas / areas.sum(axis=1, keepdims=True))
    np.testing.assert_allclose(actual, parent, atol=1e-4, rtol=1e-7)
    for north, west, south, east in [(4, 5, 11, 15), (0, 0, 7, 9), (3, 4, 5, 6), (0, 14, 1, 15)]:
        block = spline.render(north, west, south, east)
        gold = complete[north * factor : south * factor, west * factor : east * factor]
        assert block.tobytes() == gold.tobytes()


def test_reject_incomplete_children_and_outside_parent() -> None:
    with pytest.raises(ValueError, match="parent rows"):
        row_weights(4088, 10, 4096, 8)
    weights = row_weights(0, 2, 4096, 3)
    with pytest.raises(ValueError, match="complete native"):
        parent_means(np.zeros((6, 5)), weights)
    spline = NativeSpline.fit(np.ones((2, 1)), weights)
    np.testing.assert_array_equal(spline.render(0, 0, 2, 1), np.ones((6, 3)))
    with pytest.raises(ValueError, match="outside"):
        spline.render(0, -1, 2, 1)
