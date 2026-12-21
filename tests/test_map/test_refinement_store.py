"""Tests for the fixed-grid refinement tile store and on-demand window query."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import numpy as np
import pytest

from dreamulator.map.refinement_grid import RefinementChartSpec, make_global_grid
from dreamulator.map.refinement_store import RefinementStore

if TYPE_CHECKING:
    from pathlib import Path


def _analytic_elevation(lat_deg: np.ndarray, lon_deg: np.ndarray) -> np.ndarray:
    """Smooth analytic elevation field on the sphere for exact stitching checks."""
    lat_r = np.radians(lat_deg)
    lon_r = np.radians(lon_deg)
    return (1200.0 * np.cos(lat_r) * np.cos(2.0 * lon_r) + 500.0 * np.sin(3.0 * lat_r)).astype(
        np.float32
    )


def _make_provider(pixels_per_cell: int):
    def provider(
        chart: RefinementChartSpec,
        tile_row: int,
        tile_col: int,
        r0_cell: int,
        c0_cell: int,
        r1_cell: int,
        c1_cell: int,
    ) -> tuple[np.ndarray, dict[str, Any]]:
        tile_px = (r1_cell - r0_cell) * pixels_per_cell
        pr, pc = np.mgrid[0:tile_px, 0:tile_px]
        cell_r = r0_cell + (pr + 0.5) / pixels_per_cell - 0.5
        cell_c = c0_cell + (pc + 0.5) / pixels_per_cell - 0.5
        lat, lon = chart.cell_to_latlon(cell_r, cell_c)
        return _analytic_elevation(lat, lon), {"algorithm": "analytic-test", "seed": 42}

    return provider


def test_store_roundtrip_checksum_and_coverage(tmp_path: Path) -> None:
    grid = make_global_grid(6371.0)
    store = RefinementStore(
        tmp_path / "repo",
        grid,
        planet_id="planet_test",
        conditioning_sha256="cond-sha",
        tile_cells=4,
        pixels_per_cell=16,
    )
    arr = np.full((64, 64), 321.5, dtype=np.float32)
    rec = store.put_tile("90m", "default", "eq", 2, -1, arr, provenance={"seed": 7})
    n_tiles = grid.chart("eq").width // 4
    assert rec.tile_col == n_tiles - 1
    assert store.has_tile("90m", "default", "eq", 2, -1)

    reopened = RefinementStore.open(tmp_path / "repo")
    loaded, rec2 = reopened.get_tile("90m", "default", "eq", 2, n_tiles - 1)
    assert rec2 == rec
    np.testing.assert_array_equal(loaded, arr)
    assert reopened.coverage_summary("90m", "default") == {"eq": [(2, n_tiles - 1)]}

    # Tampering triggers checksum error
    npz_path = tmp_path / "repo/tiles/90m/default/eq" / f"r0002_c{n_tiles - 1:04d}.npz"
    np.savez_compressed(npz_path, elevation_m=arr + 1.0)
    with pytest.raises(ValueError, match="checksum mismatch"):
        reopened.get_tile("90m", "default", "eq", 2, -1)

    # Deleting removes both files and the coverage entry; a second delete is a no-op.
    assert reopened.delete_tile("90m", "default", "eq", 2, -1) is True
    assert not reopened.has_tile("90m", "default", "eq", 2, -1)
    assert reopened.coverage_summary("90m", "default") == {}
    assert reopened.delete_tile("90m", "default", "eq", 2, -1) is False


def test_query_window_caches_reuses_and_handles_antimeridian_and_boundaries(
    tmp_path: Path,
) -> None:
    grid = make_global_grid(6371.0)
    store = RefinementStore(
        tmp_path / "repo",
        grid,
        planet_id="planet_test",
        tile_cells=4,
        pixels_per_cell=16,
    )
    provider = _make_provider(16)

    # 1. Cold query at equator, then overlapping query reuses cached tiles
    res_a = store.query_window(
        0.0, 10.0, 150.0, tier_id="90m", profile_id="default", provider=provider, output_px=64
    )
    assert res_a.charts_used == ("eq",)
    assert res_a.tiles_computed > 0
    assert res_a.tiles_hit == 0
    np.testing.assert_allclose(
        res_a.elevation_m, _analytic_elevation(res_a.lat_deg, res_a.lon_deg), atol=2.0
    )

    res_b = store.query_window(
        0.0, 10.5, 150.0, tier_id="90m", profile_id="default", provider=provider, output_px=64
    )
    assert res_b.tiles_hit > 0

    # 2. Antimeridian wrap at lon=180°
    res_wrap = store.query_window(
        0.0, 180.0, 150.0, tier_id="90m", profile_id="default", provider=provider, output_px=64
    )
    assert res_wrap.charts_used == ("eq",)
    np.testing.assert_allclose(
        res_wrap.elevation_m, _analytic_elevation(res_wrap.lat_deg, res_wrap.lon_deg), atol=2.0
    )

    # 3. Boundary latitude crossing at 25°N blends eq + mid_n cleanly
    res_bnd = store.query_window(
        25.0, 20.0, 150.0, tier_id="90m", profile_id="default", provider=provider, output_px=64
    )
    assert set(res_bnd.charts_used) == {"eq", "mid_n"}
    np.testing.assert_allclose(
        res_bnd.elevation_m, _analytic_elevation(res_bnd.lat_deg, res_bnd.lon_deg), atol=2.5
    )

    # 4. Small local window near 25°N with blend_boundaries=False uses single chart via overlap
    res_local = store.query_window(
        25.0,
        20.0,
        80.0,
        tier_id="90m",
        profile_id="default",
        provider=provider,
        output_px=48,
        blend_boundaries=False,
    )
    assert res_local.charts_used == ("mid_n",)


def test_conditioning_query_bypasses_elevation_tile_cache(tmp_path: Path) -> None:
    """A conditioning-channel query must read its provider, not cached elevation tiles."""
    grid = make_global_grid(6371.0)
    store = RefinementStore(
        tmp_path / "repo",
        grid,
        planet_id="planet_test",
        tile_cells=4,
        pixels_per_cell=16,
    )
    provider = _make_provider(16)
    store.query_window(
        0.0, 10.0, 150.0, tier_id="90m", profile_id="default", provider=provider, output_px=64
    )
    coverage_before = store.coverage_summary("90m", "default")
    assert coverage_before != {}

    def climate_provider(
        chart: RefinementChartSpec,
        tile_row: int,
        tile_col: int,
        r0_cell: int,
        c0_cell: int,
        r1_cell: int,
        c1_cell: int,
    ) -> tuple[np.ndarray, dict[str, Any]]:
        tile_px = (r1_cell - r0_cell) * 16
        return np.full((tile_px, tile_px), 25.0, dtype=np.float32), {"source": "climate-test"}

    res = store.query_window(
        0.0,
        10.0,
        150.0,
        tier_id="90m",
        profile_id="default",
        provider=climate_provider,
        output_px=64,
        cache_tiles=False,
    )
    np.testing.assert_allclose(res.elevation_m, 25.0, rtol=1e-5)
    assert res.tiles_hit == 0
    # The bypass neither reads nor writes the elevation tile store.
    assert store.coverage_summary("90m", "default") == coverage_before


def test_query_window_rectangular_isotropic_pitch(tmp_path: Path) -> None:
    grid = make_global_grid(6371.0)
    store = RefinementStore(
        tmp_path / "repo", grid, planet_id="planet_test", tile_cells=4, pixels_per_cell=16
    )
    provider = _make_provider(16)
    res = store.query_window(
        0.0,
        10.0,
        150.0,
        tier_id="90m",
        profile_id="default",
        provider=provider,
        output_px=64,
        output_px_y=38,
        span_km_y=90.0,
    )
    assert res.elevation_m.shape == (38, 64)
    np.testing.assert_allclose(
        res.elevation_m, _analytic_elevation(res.lat_deg, res.lon_deg), atol=2.0
    )
    # window_tiles coverage is rectangular too (independent row/col ranges).
    tiles = store.window_tiles(0.0, 10.0, 150.0, output_px=64, output_px_y=38, span_km_y=90.0)
    assert tiles
    with pytest.raises(ValueError, match="isotropic pixel pitch"):
        store.query_window(
            0.0,
            10.0,
            150.0,
            tier_id="90m",
            profile_id="default",
            provider=provider,
            output_px=64,
            output_px_y=10,
            span_km_y=90.0,
        )


def test_query_window_persisted_only_clips_missing_edge_tiles(tmp_path: Path) -> None:
    """A window matching a persisted tile box should not compute neighbours."""
    grid = make_global_grid(6371.0)
    store = RefinementStore(
        tmp_path / "repo", grid, planet_id="planet_test", tile_cells=4, pixels_per_cell=16
    )
    chart = grid.chart("eq")
    provider = _make_provider(16)
    tile_row, tile_col = 5, 10
    r0, c0, r1, c1 = store.tile_bounds_cells(tile_row, tile_col)
    tile_arr, prov = provider(chart, tile_row, tile_col, r0, c0, r1, c1)
    store.put_tile("90m", "default", "eq", tile_row, tile_col, tile_arr, provenance=prov)

    center_lat, center_lon = chart.cell_to_latlon(np.array([r0 + 1.5]), np.array([c0 + 1.5]))
    # A square window larger than the 4-cell tile spills into the neighbours'
    # edge pixels; persisted-only clipping must serve the centre tile without
    # calling the provider for the unpresented neighbours.
    lat_deg = float(center_lat[0])
    lon_deg = float(center_lon[0])
    span_km = 94.0

    def forbidden_provider(*args: Any, **kwargs: Any) -> tuple[np.ndarray, dict[str, Any]]:
        raise AssertionError("provider must not be called in persisted-only mode")

    res = store.query_window(
        lat_deg,
        lon_deg,
        span_km,
        tier_id="90m",
        profile_id="default",
        provider=forbidden_provider,
        output_px=96,
        clip_to_available=True,
    )
    assert res.tiles_hit == 1
    assert res.tiles_computed == 0
    assert res.elevation_m.shape == (96, 96)
    # The tile interior follows the analytic field; the clamped fringe may
    # duplicate the edge value instead of extrapolating the neighbour.
    middle = slice(20, 76)
    np.testing.assert_allclose(
        res.elevation_m[middle, middle],
        _analytic_elevation(res.lat_deg, res.lon_deg)[middle, middle],
        atol=3.0,
    )


def test_current_fingerprint_ignores_stale_tiles(tmp_path: Path) -> None:
    grid = make_global_grid(6371.0)
    store = RefinementStore(
        tmp_path / "repo", grid, planet_id="planet_test", tile_cells=4, pixels_per_cell=16
    )
    fingerprint = {"schema": "v1", "truth_sha256": "truth-a", "climate_sha256": "climate-a"}

    def provider(
        chart: RefinementChartSpec,
        tile_row: int,
        tile_col: int,
        r0_cell: int,
        c0_cell: int,
        r1_cell: int,
        c1_cell: int,
    ) -> tuple[np.ndarray, dict[str, Any]]:
        return np.zeros((64, 64), dtype=np.float32), {"conditioning_fingerprint": fingerprint}

    store.query_window(
        0.0, 10.0, 150.0, tier_id="90m", profile_id="default", provider=provider, output_px=48
    )
    assert store.coverage_summary("90m", "default") != {}
    reopened = RefinementStore.open(tmp_path / "repo")
    assert all(
        reopened.has_tile("90m", "default", chart, row, col)
        for chart, coords in reopened.coverage_summary("90m", "default").items()
        for row, col in coords
    )

    drifted = RefinementStore.open(
        tmp_path / "repo",
        current_fingerprint={
            "schema": "v1",
            "truth_sha256": "truth-b",
            "climate_sha256": "climate-a",
        },
    )
    assert not any(
        drifted.has_tile("90m", "default", chart, row, col)
        for chart, coords in drifted.coverage_summary("90m", "default").items()
        for row, col in coords
    )
