"""Tests for fixed refinement tiers and truth/preserve-detail providers."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING

import numpy as np
import pytest
from PIL import Image

from dreamulator.map.refinement_grid import make_global_grid
from dreamulator.map.refinement_store import RefinementStore
from dreamulator.map.refinement_tiers import (
    REFINEMENT_TIERS,
    apply_preserve_detail,
    get_tier,
    make_truth_tile_provider,
)

if TYPE_CHECKING:
    from pathlib import Path


def test_fixed_tier_registry() -> None:
    assert set(REFINEMENT_TIERS.keys()) == {"truth", "90m", "30m"}
    assert get_tier("90m").coarse_km == pytest.approx(23.0)
    assert get_tier("30m").coarse_km == pytest.approx(7.86)
    with pytest.raises(ValueError, match="Unknown refinement tier"):
        get_tier("120m")


def test_apply_preserve_detail_keeps_base_mean_and_adds_high_freq() -> None:
    base = np.full((128, 128), 1000.0, dtype=np.float32)
    yy, xx = np.mgrid[0:128, 0:128]
    # Low-freq bias (+400 m) + high-freq ripple (+-20 m)
    synth = (400.0 + 20.0 * np.sin(xx * 0.8) * np.cos(yy * 0.8)).astype(np.float32)
    out = apply_preserve_detail(base, synth, pixel_m=90.0, preserve_wavelength_km=1.0)
    # Mean stays anchored to base (~1000 m), NOT shifted by synth's 400 m bias
    assert float(out.mean()) == pytest.approx(1000.0, abs=1.0)
    # High-frequency ripple is preserved
    assert float(out.std()) > 5.0


def test_apply_preserve_detail_keeps_open_ocean_smooth() -> None:
    base = np.full((128, 128), -500.0, dtype=np.float32)
    yy, xx = np.mgrid[0:128, 0:128]
    synth = (20.0 * np.sin(xx * 0.8) * np.cos(yy * 0.8)).astype(np.float32)
    out = apply_preserve_detail(base, synth, pixel_m=90.0, preserve_wavelength_km=1.0)
    # No islets: the ocean keeps the base surface instead of the model's sea noise.
    assert float(out.std()) < 0.5
    assert float(out.mean()) == pytest.approx(-500.0, abs=0.5)


def test_truth_tile_provider_populates_store_and_queries(tmp_path: Path) -> None:
    planet_dir = tmp_path / "planet_test"
    (planet_dir / "terrain").mkdir(parents=True)
    raw = np.full((64, 128), 25000, dtype=np.uint16)
    Image.fromarray(raw).save(planet_dir / "terrain/truth.tif")
    meta = {
        "version": 1,
        "radius_km": 1500.0,
        "encoding": {"dtype": "uint16", "offset_m": -2000.0, "scale_m": 0.1},
        "sha256": hashlib.sha256(raw.tobytes()).hexdigest(),
    }
    (planet_dir / "terrain/truth.json").write_text(json.dumps(meta), encoding="utf-8")

    grid = make_global_grid(1500.0)
    store = RefinementStore(
        tmp_path / "store", grid, planet_id="planet_test", tile_cells=4, pixels_per_cell=16
    )
    provider = make_truth_tile_provider(planet_dir, pixels_per_cell=16)
    res = store.query_window(
        0.0, 0.0, 100.0, tier_id="truth", profile_id="default", provider=provider, output_px=48
    )
    assert res.tiles_computed > 0
    np.testing.assert_allclose(res.elevation_m, 500.0, atol=1e-3)


def test_td_tile_worker_uses_canvas_conditioning_calibration() -> None:
    import math

    from dreamulator.map.refinement_tiers import _TD_TILE_WORKER
    from dreamulator.map.td_canvas_build import DEFAULT_GENERATION

    # The worker must read the shared calibration, not hardcode its own snr.
    assert 'world.set_cond_snr(req["cond_snr"])' in _TD_TILE_WORKER
    # Upstream mixes cos(atan(snr))*cond + sin(atan(snr))*noise: the elevation
    # snr must keep conditioning dominant (weight > 0.9), else coasts vanish.
    weight = math.cos(math.atan(DEFAULT_GENERATION["cond_snr"][0]))
    assert weight > 0.9


def test_td_tile_worker_pads_conditioning_context_like_canvas() -> None:
    from dreamulator.map.refinement_tiers import _TD_TILE_WORKER

    # Bare block footprints leave the coarse U-Net context on synthetic Perlin;
    # the worker must edge-pad like td_canvas_worker and shift the origin.
    assert 'np.pad(values, pad, mode="edge")' in _TD_TILE_WORKER
    assert "origin_i=int(block_origin[0]) - pad" in _TD_TILE_WORKER
    assert "default_value=defaults[channel]" in _TD_TILE_WORKER


def test_td_tile_cache_is_per_tile_not_per_chart() -> None:
    import inspect

    from dreamulator.map.refinement_tiers import make_td_tile_provider

    # The indirect HDF5 coarse cache ignores conditioning content; a per-chart
    # file leaks one window's import footprint into later windows.
    src = inspect.getsource(make_td_tile_provider)
    assert "_r{tile_row:04d}_c{tile_col:04d}_{import_scope}_h{halo_px}.h5" in src


def test_redraw_imports_whole_chart_for_seam_free_tiles() -> None:
    import inspect

    from dreamulator.map.refinement_tiers import _TD_TILE_WORKER, make_td_tile_provider

    # Independent per-tile runs must see identical conditioning on overlapping
    # coarse cells: redraw imports the whole edge-padded chart, not a block.
    src = inspect.getsource(make_td_tile_provider)
    assert 'import_scope = "chart" if truth_provider is None else "block"' in src
    assert 'req.get("import_scope") == "chart"' in _TD_TILE_WORKER
    assert "origin_i=-pad, origin_j=-pad" in _TD_TILE_WORKER
