"""Ocean-backfill behavior for land-only heightmaps."""

from __future__ import annotations

import numpy as np

from dreamulator.map.plate_inference.backfill import backfill_seafloor


def _land() -> np.ndarray:
    land = np.zeros((16, 32), dtype=bool)
    land[4:12, 8:24] = True
    return land


def test_backfill_keeps_land_and_fills_ocean() -> None:
    elev = np.zeros((16, 32), dtype=float)
    elev[_land()] = 1200.0
    out = backfill_seafloor(elev, _land(), px_km=10.0)
    np.testing.assert_array_equal(out[_land()], elev[_land()])
    assert np.all(out[~_land()] < 0.0)
    assert np.allclose(out, backfill_seafloor(elev, _land(), px_km=10.0))


def test_backfill_shelf_is_shallower_near_the_coast() -> None:
    land = _land()
    elev = np.zeros((16, 32), dtype=float)
    out = backfill_seafloor(elev, land, px_km=10.0)
    # A coastal ocean cell should be shallower than a far offshore cell.
    assert out[11, 8] > out[0, 0]


def test_backfill_all_land_is_a_noop() -> None:
    elev = np.full((4, 8), 500.0)
    land = np.ones((4, 8), dtype=bool)
    np.testing.assert_array_equal(backfill_seafloor(elev, land, px_km=10.0), elev)
