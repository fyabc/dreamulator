import numpy as np
import pytest

from dreamulator.map.native_adoption import adjustment, adopt_detail, adoption_field, relief_scale
from dreamulator.map.native_spline import NativeSpline, inherit_detail, parent_means, row_weights


def test_inland_terrain_cost_tracks_peak_and_total_adjustment() -> None:
    ground = np.full((4, 4), 100.0)
    relief = relief_scale(ground, np.full(2, 1000), 2)
    np.testing.assert_array_equal(relief, np.full((8, 8), 20))
    reference = np.zeros_like(relief)
    candidate = reference.copy()
    candidate[0, 0] = 15
    assert adjustment(reference, candidate, relief)["tier"] == "normal"
    candidate[0, 0] += 0.001
    assert adjustment(reference, candidate, relief)["tier"] == "expanded"
    assert adjustment(reference, reference + 7, relief)["tier"] is None
    with pytest.raises(ValueError, match="aligned"):
        adjustment(reference, candidate[:1], relief)


@pytest.mark.parametrize("factor", [3, 8])
def test_growth_preserves_cores_exterior_and_spherical_means(factor: int) -> None:
    rng = np.random.default_rng(20261220)
    parent = rng.normal(400, 150, (16, 22))
    weights = row_weights(0, len(parent), 4096, factor)
    base = NativeSpline.fit(parent, weights).render(0, 0, *parent.shape)
    donor = rng.normal(0, 40, base.shape).astype(np.float32)
    candidate = inherit_detail(parent, donor, weights)
    tile = 2 * factor
    origin = (3 * tile, 4 * tile)
    core = {(0, 0), (0, 1), (-1, 1)}
    first = adoption_field(base.shape, tile, {(0, 0)}, origin)
    field = adoption_field(base.shape, tile, core, origin)
    assert np.all(field >= first - 1e-15)
    assert np.all(first[3 * tile : 4 * tile, 4 * tile : 5 * tile] == 1)
    assert not first[: 2 * tile].any()
    assert np.any((field > 0) & (field < 1))
    previous = adopt_detail(parent, base, candidate, first, weights)
    result = adopt_detail(parent, base, candidate, field, weights)
    np.testing.assert_array_equal(result[first == 1], previous[first == 1])
    np.testing.assert_array_equal(result[field == 1], candidate[field == 1])
    np.testing.assert_array_equal(result[field == 0], base[field == 0])
    for surface in (previous, candidate, result):
        np.testing.assert_allclose(parent_means(surface, weights), parent, atol=1e-4, rtol=0)
    for start, stop in [(9, 22), (0, 9)]:
        section = np.s_[:, start * factor : stop * factor]
        local = adoption_field(
            base[section].shape, tile, core, (origin[0], origin[1] - start * factor)
        )
        np.testing.assert_array_equal(local, field[section])
        block = adopt_detail(
            parent[:, start:stop], base[section], candidate[section], local, weights
        )
        assert block.tobytes() == result[section].tobytes()


def test_no_adjustable_pixels_and_fully_enclosed_tile() -> None:
    shape = (15, 15)
    empty = adoption_field(shape, 15, set(), (0, 0))
    enclosed = adoption_field(shape, 15, {(0, -1), (0, 1)}, (0, 0))
    assert not empty.any() and np.all(enclosed == 1)
    weights = row_weights(10, 5, 20, 3)
    base = np.zeros(shape, dtype=np.float32)
    candidate = np.tile([-1, 2, -1], (15, 5)).astype(np.float32)
    for field, expected in [(empty, base), (enclosed, candidate)]:
        result = adopt_detail(np.zeros((5, 5)), base, candidate, field, weights)
        assert result.tobytes() == expected.tobytes()


def test_invalid_grids_do_not_broadcast() -> None:
    weights = row_weights(0, 2, 2, 3)
    parent = np.zeros((2, 2))
    child = np.zeros((6, 6))
    with pytest.raises(ValueError, match="positive tile"):
        adoption_field(child.shape, 0, set(), (0, 0))
    with pytest.raises(ValueError, match="parent grid"):
        inherit_detail(parent[:, :1], child, weights)
    with pytest.raises(ValueError, match="normalized"):
        inherit_detail(parent, child, weights * 2)
    with pytest.raises(ValueError, match="matching"):
        adopt_detail(parent, child, child[:, :1], child, weights)
    with pytest.raises(ValueError, match="parent grid"):
        adopt_detail(parent[:1], child, child, child, weights)
    for invalid in [np.nan, 1.01, -0.01]:
        with pytest.raises(ValueError, match="adoption"):
            adopt_detail(parent, child, child, np.full_like(child, invalid), weights)
