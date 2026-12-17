"""Tests for the five-chart global refinement grid and versioned conditioning fields."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING

import numpy as np
import pytest
from PIL import Image

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.export import MESH_FILENAME, save_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.refinement_grid import (
    CHANNEL_NAMES,
    DEFAULT_TILE_STRIDE_CELLS,
    SCHEMA_VERSION,
    build_global_conditioning,
    load_global_conditioning,
    make_global_grid,
)

if TYPE_CHECKING:
    from pathlib import Path


def test_five_chart_grid_anisotropy_and_tile_stride_alignment() -> None:
    grid = make_global_grid(6371.0)
    assert [c.chart_id for c in grid.charts] == ["eq", "mid_n", "mid_s", "pole_n", "pole_s"]
    for chart in grid.charts:
        assert chart.max_anisotropy < 1.19, f"{chart.chart_id}: {chart.max_anisotropy}"
        if chart.kind == "belt":
            assert chart.periodic_x
            assert chart.width % DEFAULT_TILE_STRIDE_CELLS == 0
            n_tiles = chart.width // DEFAULT_TILE_STRIDE_CELLS
            assert chart.wrap_tile_col(-1, DEFAULT_TILE_STRIDE_CELLS) == n_tiles - 1
            assert chart.wrap_tile_col(n_tiles, DEFAULT_TILE_STRIDE_CELLS) == 0
        else:
            assert not chart.periodic_x
            assert chart.height == chart.width


def test_coordinate_roundtrip_belts_and_polar_caps() -> None:
    grid = make_global_grid(6371.0)
    # Test belt roundtrip
    for chart_id, test_lats in (
        ("eq", np.array([-20.0, 0.0, 20.0])),
        ("mid_n", np.array([30.0, 40.0, 50.0])),
        ("mid_s", np.array([-50.0, -40.0, -30.0])),
    ):
        chart = grid.chart(chart_id)
        lons = np.array([-179.0, 0.0, 123.4])
        r, c = chart.latlon_to_cell(test_lats, lons)
        lat2, lon2 = chart.cell_to_latlon(r, c)
        np.testing.assert_allclose(lat2, test_lats, atol=1e-6)
        np.testing.assert_allclose(lon2, lons, atol=1e-6)

    # Test polar cap roundtrip (N and S)
    for chart_id, test_lats in (
        ("pole_n", np.array([60.0, 75.0, 88.0])),
        ("pole_s", np.array([-60.0, -75.0, -88.0])),
    ):
        chart = grid.chart(chart_id)
        lons = np.array([-135.0, 45.0, 170.0])
        r, c = chart.latlon_to_cell(test_lats, lons)
        lat2, lon2 = chart.cell_to_latlon(r, c)
        np.testing.assert_allclose(lat2, test_lats, atol=1e-6)
        np.testing.assert_allclose(lon2, lons, atol=1e-6)


def test_select_chart_and_variance_preserving_boundary_weights() -> None:
    grid = make_global_grid(6371.0)
    assert grid.select_chart(0.0) == "eq"
    assert grid.select_chart(40.0) == "mid_n"
    assert grid.select_chart(-40.0) == "mid_s"
    assert grid.select_chart(70.0) == "pole_n"
    assert grid.select_chart(-70.0) == "pole_s"

    lats = np.linspace(-89.0, 89.0, 357)
    weights = grid.boundary_weights(lats, band_km=20.0)
    assert set(weights.keys()) == {"eq", "mid_n", "mid_s", "pole_n", "pole_s"}
    # Variance-preserving: sum of squared weights == 1 everywhere
    l2_sq = sum(w.astype(np.float64) ** 2 for w in weights.values())
    np.testing.assert_allclose(l2_sq, 1.0, atol=1e-5)
    # Away from boundaries, primary chart weight is 1.0
    assert weights["eq"][np.argmin(np.abs(lats - 0.0))] == pytest.approx(1.0)
    assert weights["mid_n"][np.argmin(np.abs(lats - 40.0))] == pytest.approx(1.0)
    assert weights["pole_n"][np.argmin(np.abs(lats - 75.0))] == pytest.approx(1.0)


def test_build_save_load_global_conditioning_and_checksum_guard(tmp_path: Path) -> None:
    planet_dir = tmp_path / "planet_test"
    (planet_dir / "terrain").mkdir(parents=True)
    (planet_dir / "climate").mkdir(parents=True)
    (planet_dir / "mesh").mkdir(parents=True)

    # Synthetic 128x64 truth raster
    raw = np.linspace(10000, 50000, 64 * 128, dtype=np.uint16).reshape(64, 128)
    Image.fromarray(raw, mode="I;16").save(planet_dir / "terrain/truth.tif")
    truth_meta = {
        "version": 1,
        "radius_km": 1500.0,
        "encoding": {"dtype": "uint16", "offset_m": -2000.0, "scale_m": 0.1},
        "sha256": hashlib.sha256(raw.tobytes()).hexdigest(),
    }
    (planet_dir / "terrain/truth.json").write_text(json.dumps(truth_meta), encoding="utf-8")

    # Small CVT mesh + monthly climate
    mesh = generate_cvt_mesh(TerrainPipelineConfig(num_nodes=200, lloyd_iterations=1, seed=7))
    save_cvt_mesh(planet_dir / "mesh" / MESH_FILENAME, mesh)
    t_mon = np.full((200, 12), 15.0, dtype=np.float32)
    p_mon = np.full((200, 12), 80.0, dtype=np.float32)
    np.savez(
        planet_dir / "climate/climate_monthly.npz",
        t_monthly_c=t_mon,
        p_monthly_mm=p_mon,
        source_monthly_sha256="abc123",
    )

    out_dir = planet_dir / "refinement/conditioning"
    grid, fields, manifest = build_global_conditioning(planet_dir, output_dir=out_dir)
    assert manifest["schema"] == SCHEMA_VERSION
    assert manifest["truth_sha256"] == truth_meta["sha256"]
    climate_bytes = t_mon.astype("<f8").tobytes() + p_mon.astype("<f8").tobytes()
    assert manifest["climate_sha256"] == hashlib.sha256(climate_bytes).hexdigest()
    assert set(fields.keys()) == {"eq", "mid_n", "mid_s", "pole_n", "pole_s"}
    for spec in grid.charts:
        for ch in CHANNEL_NAMES:
            assert fields[spec.chart_id][ch].shape == (spec.height, spec.width)
            assert fields[spec.chart_id][ch].dtype == np.float32

    # Round-trip load & checksum verification
    grid2, fields2, manifest2 = load_global_conditioning(out_dir)
    assert grid2 == grid
    assert manifest2 == manifest
    for cid in fields:
        for ch in CHANNEL_NAMES:
            np.testing.assert_array_equal(fields2[cid][ch], fields[cid][ch])

    # Corrupting a channel triggers checksum failure
    bad = dict(fields["eq"])
    bad["elevation_m"] = bad["elevation_m"] + 1.0
    np.savez_compressed(out_dir / "eq.npz", **bad)
    with pytest.raises(ValueError, match="Checksum mismatch"):
        load_global_conditioning(out_dir)


def test_prepare_conditioning_blocks_materializes_only_requested_tiles(tmp_path: Path) -> None:
    from dreamulator.map.refinement_grid import (
        conditioning_block_path,
        conditioning_halo_cells,
        load_blocks_manifest,
        prepare_conditioning_blocks,
    )

    planet_dir = tmp_path / "planet_blocks"
    (planet_dir / "terrain").mkdir(parents=True)
    (planet_dir / "climate").mkdir(parents=True)
    (planet_dir / "mesh").mkdir(parents=True)
    raw = np.linspace(10000, 50000, 64 * 128, dtype=np.uint16).reshape(64, 128)
    Image.fromarray(raw, mode="I;16").save(planet_dir / "terrain/truth.tif")
    (planet_dir / "terrain/truth.json").write_text(
        json.dumps(
            {
                "version": 1,
                "radius_km": 1500.0,
                "encoding": {"dtype": "uint16", "offset_m": -2000.0, "scale_m": 0.1},
                "sha256": hashlib.sha256(raw.tobytes()).hexdigest(),
            }
        ),
        encoding="utf-8",
    )
    mesh = generate_cvt_mesh(TerrainPipelineConfig(num_nodes=200, lloyd_iterations=1, seed=7))
    save_cvt_mesh(planet_dir / "mesh" / MESH_FILENAME, mesh)
    np.savez(
        planet_dir / "climate/climate_monthly.npz",
        t_monthly_c=np.full((200, 12), 15.0, dtype=np.float32),
        p_monthly_mm=np.full((200, 12), 80.0, dtype=np.float32),
        source_monthly_sha256="abc123",
    )

    out_dir = planet_dir / "refinement/conditioning/90m"
    manifest = prepare_conditioning_blocks(
        planet_dir,
        blocks={"eq": [(2, 3)]},
        output_dir=out_dir,
        coarse_km=23.0,
        output_m=89.84,
        pixels_per_cell=256,
        tile_cells=4,
    )
    assert manifest["blocks"] == {"eq": [[2, 3]]}
    halo = conditioning_halo_cells(89.84, 256)
    with np.load(conditioning_block_path(out_dir, "eq", 2, 3)) as data:
        assert data["elevation_m"].shape == (4 + 2 * halo, 4 + 2 * halo)
    assert not conditioning_block_path(out_dir, "eq", 2, 4).is_file()

    # Preparing the same block again is a no-op; a new block extends the manifest.
    again = prepare_conditioning_blocks(
        planet_dir,
        blocks={"eq": [(2, 3), (2, 4)]},
        output_dir=out_dir,
        coarse_km=23.0,
        output_m=89.84,
        pixels_per_cell=256,
        tile_cells=4,
    )
    assert again["blocks"] == {"eq": [[2, 3], [2, 4]]}
    assert load_blocks_manifest(out_dir) == again
    missing = conditioning_block_path(out_dir, "eq", 2, 3)
    missing.unlink()
    prepare_conditioning_blocks(
        planet_dir,
        blocks={"eq": [(2, 3)]},
        output_dir=out_dir,
        coarse_km=23.0,
        output_m=89.84,
        pixels_per_cell=256,
        tile_cells=4,
    )
    assert missing.is_file()


def test_resolve_conditioning_dir_reuses_matching_truth_field(tmp_path: Path) -> None:
    import json

    from dreamulator.map.refinement_grid import resolve_conditioning_dir
    from dreamulator.map.refinement_tiers import get_tier

    planet_dir = tmp_path / "planet_x"
    truth_dir = planet_dir / "refinement" / "conditioning" / "truth"
    truth_dir.mkdir(parents=True)
    coarse = get_tier("90m").coarse_km
    (truth_dir / "conditioning.json").write_text(
        json.dumps({"schema": "global-conditioning-v1", "coarse_km": coarse}), encoding="utf-8"
    )
    # No 90m field of its own: the matching-coarse truth field is reused.
    assert resolve_conditioning_dir(planet_dir, "90m") == truth_dir
    # A tier with different coarse spacing must not borrow the truth field.
    other = next(s for s in (get_tier("30m"), get_tier("truth")) if s.coarse_km != coarse)
    assert resolve_conditioning_dir(planet_dir, other.tier_id) == (
        planet_dir / "refinement" / "conditioning" / other.tier_id
    )
    # A tier-local field wins over the truth fallback.
    tier_dir = planet_dir / "refinement" / "conditioning" / "90m"
    tier_dir.mkdir(parents=True)
    (tier_dir / "conditioning.json").write_text("{}", encoding="utf-8")
    assert resolve_conditioning_dir(planet_dir, "90m") == tier_dir
