"""Tests for the repository regional hydrology channel (canvas S2 family)."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np

from dreamulator.map.region_hydrology import (
    compute_region_hydrology,
    load_hydrology,
    river_threshold_cells_for_q,
    store_hydrology,
    window_fingerprint,
)

if TYPE_CHECKING:
    from pathlib import Path


def _demo_dem() -> np.ndarray:
    # Sloping plain draining east + a closed inland basin + ocean strip west.
    yy, xx = np.mgrid[0:64, 0:64]
    elev = 120.0 + 1.5 * xx - 70.0 * np.exp(-((xx - 30) ** 2 + (yy - 32) ** 2) / 60.0)
    elev[:, :6] = -80.0
    return elev.astype(np.float32)


def test_channels_lakes_and_regime_are_consistent() -> None:
    elev = _demo_dem()
    hyd = compute_region_hydrology(elev, km_per_px=0.5)
    assert hyd.channels.sum() > 0
    assert hyd.perennial.sum() > 0
    assert (hyd.perennial & ~hyd.channels).sum() == 0  # perennial subset of channels
    assert hyd.lakes.sum() > 0
    assert (hyd.lake_level_m[hyd.lakes] > elev[hyd.lakes]).all()
    assert (hyd.channels & (elev <= 0)).sum() == 0  # no channels in ocean
    # accumulation grows downstream along receivers
    flat_acc = hyd.accumulation.ravel()
    recv = hyd.receiver.ravel()
    land = elev.ravel() > 0
    downstream = recv[land & (recv >= 0)]
    assert (flat_acc[downstream] >= flat_acc[land & (recv >= 0)] - 1e-9).all()


def test_arid_weight_suppresses_headwaters() -> None:
    elev = _demo_dem()
    wet = compute_region_hydrology(
        elev, km_per_px=0.5, temp_c=np.full_like(elev, 20.0), precip_mm=np.full_like(elev, 1200.0)
    )
    dry = compute_region_hydrology(
        elev, km_per_px=0.5, temp_c=np.full_like(elev, 25.0), precip_mm=np.full_like(elev, 60.0)
    )
    assert dry.channels.sum() < wet.channels.sum()
    assert dry.perennial.sum() <= wet.perennial.sum()


def test_store_load_roundtrip_and_fingerprint(tmp_path: Path) -> None:
    elev = _demo_dem()
    hyd = compute_region_hydrology(elev, km_per_px=0.5)
    key = window_fingerprint(elev, 10.0, 40.0, 32.0)
    store_hydrology(tmp_path, key, hyd, meta={"lat": 10.0, "lon": 40.0, "span_km": 32.0})
    back = load_hydrology(tmp_path, key)
    assert back is not None
    np.testing.assert_allclose(back.accumulation, hyd.accumulation, rtol=1e-5)
    np.testing.assert_array_equal(back.channels, hyd.channels)
    np.testing.assert_array_equal(back.lakes, hyd.lakes)
    # a changed elevation or conditioning fingerprint invalidates the key
    other = window_fingerprint(elev + 1.0, 10.0, 40.0, 32.0)
    assert other != key
    assert load_hydrology(tmp_path, other) is None
    rebuilt_climate = window_fingerprint(elev, 10.0, 40.0, 32.0, climate_sha="new-sha")
    assert rebuilt_climate != key
    assert load_hydrology(tmp_path, rebuilt_climate) is None


def test_mc_export_consumes_hydrology_water_above_sea(tmp_path: Path) -> None:
    from dreamulator.map.minecraft_export import export_elevation_to_minecraft

    elev = _demo_dem()
    hyd = compute_region_hydrology(elev, km_per_px=0.5)
    summary = export_elevation_to_minecraft(
        elev, tmp_path / "mc_hydro", hydrology=hyd, trees=False, seed=3
    )
    assert summary.rivers_cells == int(hyd.channels.sum())
    assert summary.lake_cells == int(hyd.lakes.sum())
    assert (tmp_path / "mc_hydro" / "region" / "r.0.0.mca").is_file()
    without = export_elevation_to_minecraft(elev, tmp_path / "mc_plain", trees=False, seed=3)
    assert without.rivers_cells == 0
    assert without.lake_cells == 0


def test_window_fingerprint_rectangular_distinct_and_square_stable() -> None:
    elev = _demo_dem()
    square = window_fingerprint(elev, 10.0, 40.0, 32.0)
    square_explicit = window_fingerprint(elev, 10.0, 40.0, 32.0, span_km_y=32.0)
    rect = window_fingerprint(elev, 10.0, 40.0, 32.0, span_km_y=20.0)
    assert square == square_explicit  # default y == x keeps square keys stable
    assert rect != square


def test_lowered_channel_threshold_adds_streams() -> None:
    elev = _demo_dem()
    base = compute_region_hydrology(elev, km_per_px=0.5)
    lowered = compute_region_hydrology(elev, km_per_px=0.5, river_min_q_m3s=0.05)
    assert lowered.channels.sum() > base.channels.sum()
    assert (base.channels & ~lowered.channels).sum() == 0  # stricter set stays a subset
    assert (lowered.channels & (elev <= 0)).sum() == 0
    assert river_threshold_cells_for_q(0.05, 0.5) < river_threshold_cells_for_q(2.1, 0.5)
    base_key = window_fingerprint(elev, 10.0, 40.0, 32.0)
    assert window_fingerprint(elev, 10.0, 40.0, 32.0, river_min_q_m3s=0.05) != base_key
