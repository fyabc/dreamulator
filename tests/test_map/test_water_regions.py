from itertools import permutations

import numpy as np
import pytest

from dreamulator.map.native_spline import parent_means, row_weights
from dreamulator.map.water_regions import WaterRegion, WetRun, review_surface, wet_spans

LAKE = WaterRegion("lake:basin", 0.0, ((23, 23), (23, 24), (24, 23), (24, 24), (6, 15)))


def lake_ground() -> np.ndarray:
    ground = np.full((48, 48), 0.5)
    ground[12:36, 12:36] = -1.0
    ground[6:12, 15] = -2.0
    return ground


def quarters(ground: np.ndarray) -> dict[tuple[int, int], np.ndarray]:
    return {
        (row, col): block
        for row, band in enumerate(np.vsplit(ground, 2))
        for col, block in enumerate(np.hsplit(band, 2))
    }


def test_mixed_shores_survive_every_partial_refinement_order() -> None:
    fine = lake_ground()
    coarse = parent_means(fine, row_weights(32000, 16, 64000, 3))
    children = quarters(fine)
    original = quarters(coarse)
    frozen = review_surface(original, (24, 24), (LAKE,))
    assert frozen == {
        (0, 0, "east"): (WetRun(12, 24, LAKE.identity),),
        (0, 0, "south"): (WetRun(12, 24, LAKE.identity),),
        (0, 1, "south"): (WetRun(0, 12, LAKE.identity),),
        (1, 0, "east"): (WetRun(0, 12, LAKE.identity),),
    }
    for order in permutations(children):
        tiles = {key: original[key] for key in order}
        for key in order:
            tiles[key] = children[key]
            assert review_surface(tiles, (24, 24), (LAKE,), pinned=frozen) == frozen


def test_equal_shores_area_volume_means_and_center_can_hide_a_cut_inlet() -> None:
    fine = lake_ground()
    cut = fine.copy()
    cut[9:12, 15] = 0.5
    cut[9:12, 17] = -2.0
    weights = row_weights(32000, 16, 64000, 3)
    np.testing.assert_array_equal(parent_means(fine, weights), parent_means(cut, weights))
    np.testing.assert_array_equal((fine <= 0).sum(axis=1), (cut <= 0).sum(axis=1))
    np.testing.assert_array_equal(np.minimum(fine, 0).sum(axis=1), np.minimum(cut, 0).sum(axis=1))
    frozen = review_surface(quarters(fine), (24, 24), (LAKE,))
    center = WaterRegion(LAKE.identity, LAKE.level_m, LAKE.anchors[:-1])
    assert review_surface(quarters(cut), (24, 24), (center,), pinned=frozen) == frozen
    with pytest.raises(ValueError, match="Disconnected"):
        review_surface(quarters(cut), (24, 24), (LAKE,), pinned=frozen)


def test_shore_can_move_at_a_joint_seam_but_not_a_frozen_seam() -> None:
    fine = lake_ground()
    frozen = review_surface(quarters(fine), (24, 24), (LAKE,))
    fine[12:14, 23:25] = 1.0
    assert review_surface(quarters(fine), (24, 24), (LAKE,)) != frozen
    with pytest.raises(ValueError, match="edge changed"):
        review_surface(quarters(fine), (24, 24), (LAKE,), pinned=frozen)


def test_island_splits_seam_but_the_far_tile_reconnects_the_bays() -> None:
    ground = np.full((6, 12), -1.0)
    ground[2:4, :8] = 1.0
    body = WaterRegion("lake:loop", 0.0, ((0, 0), (5, 0)))
    edges = review_surface({(0, 0): ground[:, :6], (0, 1): ground[:, 6:]}, (6, 6), (body,))
    assert edges[0, 0, "east"] == (WetRun(0, 2, body.identity), WetRun(4, 6, body.identity))
    assert wet_spans(np.ones(3, bool), 3) == ((0, 9),)
    assert wet_spans(np.zeros(3, bool), 3) == ()


def test_interior_basins_do_not_merge_at_a_corner_or_share_a_channel() -> None:
    ground = np.ones((6, 6))
    ground[1:3, 1:3] = ground[3:5, 3:5] = -1
    bodies = (WaterRegion("lake:a", 0, ((2, 2),)), WaterRegion("lake:b", 0, ((3, 3),)))
    assert review_surface({(0, 0): ground}, ground.shape, bodies) == {}
    ground[2, 3] = 0
    with pytest.raises(ValueError, match="merged"):
        review_surface({(0, 0): ground}, ground.shape, bodies)


def test_pinned_shore_edits_conserve_spherical_means_without_changing_other_parents() -> None:
    from dreamulator.map.native_repair import fit_shore_contacts

    raw = np.full((6, 6), 101.0, np.float32)
    raw[:3, 3:] = 99
    original = raw.copy()
    weights = row_weights(0, 2, 4096, 3)
    parent = parent_means(raw, weights)
    wet = np.zeros(raw.shape, bool)
    dry = wet.copy()
    wet[0, :2] = True
    dry[0, 3:5] = True
    result = fit_shore_contacts(raw, parent, weights, 100, wet=wet, dry=dry)
    assert (result[wet] < 100).all() and (result[dry] > 100).all()
    np.testing.assert_allclose(parent_means(result, weights), parent, atol=1e-4, rtol=0)
    np.testing.assert_array_equal(raw, original)
    np.testing.assert_array_equal(result[3:], raw[3:])
    np.testing.assert_array_equal(
        fit_shore_contacts(result, parent, weights, 100, wet=wet, dry=dry), result
    )
    wet[:3, :3] = True
    with pytest.raises(ValueError, match="incompatible"):
        fit_shore_contacts(raw, parent, weights, 100, wet=wet, dry=dry)
