"""High-resolution terrain truth: encoding, downsampling and mesh resampling."""

from __future__ import annotations

import json
import os
from concurrent.futures import ThreadPoolExecutor
from typing import TYPE_CHECKING

import numpy as np
import pytest
import tifffile
import yaml
from PIL import Image

from dreamulator.map.layout import PlanetLayout
from dreamulator.map.terrain_pipeline import run_terrain_pipeline
from dreamulator.map.terrain_truth import (
    TruthRaster,
    downsample_area_mean,
    ensure_truth_png,
    exchange_metres,
    materialize_truth,
    project_codes,
    read_cube_codes,
    read_truth,
    truth_pixel_sha256,
)
from dreamulator.map.truth_sampling import apply_truth_stats, sample_truth_to_mesh
from tests.legacy_cvt import LegacyGridConfig as TerrainPipelineConfig
from tests.legacy_cvt import generate_cvt_mesh

if TYPE_CHECKING:
    from pathlib import Path


@pytest.fixture(scope="module")
def mesh():
    cfg = TerrainPipelineConfig(num_nodes=400, seed=7)
    generated = generate_cvt_mesh(cfg)
    for cell in generated.cells:
        land = cell.y >= 0.0
        cell.elevation = 800.0 if land else -1200.0
        cell.water_class = "land" if land else "ocean"
        if land:
            cell.relief_std_m = 200.0
            cell.crust_type = "continental"
    return generated


def _config() -> TerrainPipelineConfig:
    cfg = TerrainPipelineConfig(
        num_nodes=400,
        num_plates=6,
        lloyd_iterations=1,
        tectonic_duration_my=10,
        seed=7,
        export_width=64,
        export_height=32,
    )
    cfg.truth_min_nodes = 0
    cfg.truth_width = 128
    cfg.truth_height = 64
    cfg.truth_block_px = 32
    return cfg


def test_coast_paths_use_all_ocean_cells_and_ignore_isolated_land() -> None:
    from types import SimpleNamespace

    from dreamulator.map.coast_distance import coast_distance_km

    angles = np.array([0.0, 0.1, 0.4, 0.6, 1.4])
    points = np.column_stack((np.cos(angles), np.sin(angles), np.zeros(len(angles))))
    cells = [
        SimpleNamespace(
            neighbors=neighbours,
            water_class="ocean" if index in (0, 3) else "land",
            elevation=-1 if index == 0 else 1,
            area_km2=4 * np.pi / len(angles),
        )
        for index, neighbours in enumerate(([1], [0, 2], [1, 3], [2], []))
    ]
    mesh = SimpleNamespace(cells=cells, num_cells=len(cells), cell_xyz=points)
    np.testing.assert_allclose(coast_distance_km(mesh), [0, 0.1, 0.2, 0, np.inf])
    for cell in cells:
        cell.water_class = "land"
    np.testing.assert_allclose(coast_distance_km(mesh), [0, 0.1, 0.4, 0.6, np.inf])


def test_materialize_is_deterministic_and_single_band(tmp_path: Path, mesh) -> None:
    coordinates = mesh.cell_xyz.copy()
    first = materialize_truth(
        mesh,
        tmp_path / "terrain",
        planet_id="p",
        sea_level_m=0.0,
        radius_km=6371.0,
        seed=7,
        width=128,
        height=64,
        block_px=32,
        workers=1,
    )
    second = materialize_truth(
        mesh,
        tmp_path / "terrain2",
        planet_id="p",
        sea_level_m=0.0,
        radius_km=6371.0,
        seed=7,
        width=128,
        height=64,
        block_px=32,
        workers=1,
    )
    assert first["sha256"] == second["sha256"]
    np.testing.assert_array_equal(mesh.cell_xyz, coordinates)
    assert first["provisional"]["mesh_fingerprint"] == second["provisional"]["mesh_fingerprint"]
    assert first["encoding"]["dtype"] == "uint16"
    assert first["provisional"]["detail_strength"] == 0.45
    assert first["provisional"]["ridge_share"] == 0.0
    with tifffile.TiffFile(tmp_path / "terrain" / "truth.tif") as tif:
        assert len(tif.pages) == 1
        assert tif.pages[0].shape == (64, 128)
        assert tif.pages[0].dtype == np.uint16
    truth = read_truth(tmp_path)
    assert truth is not None and truth.width == 128 and truth.height == 64
    assert np.isfinite(truth.metres()).all()


def test_cube_blocks_share_fields_and_retry(tmp_path: Path, mesh, monkeypatch) -> None:
    from dreamulator.map import display_raster
    from dreamulator.map.pipeline_types import ValleySettings

    def build(workers: int) -> str:
        result = materialize_truth(
            mesh,
            tmp_path / str(workers),
            planet_id="p",
            sea_level_m=0.0,
            radius_km=6371.0,
            seed=7,
            width=128,
            height=64,
            block_px=32,
            cube_size=64,
            workers=workers,
            valleys_720m=ValleySettings(erosion_my=workers),
        )
        if workers == 4:
            assert "valleys_720m" not in result
        else:
            assert result["valleys_720m"]["erosion_my"] == workers
            assert result["valleys_720m"]["retreat_my"] == 4
        return result["cube"]["sha256"]

    reference = build(1)
    original = display_raster.elevation_block
    seen = []

    def render(fields, *args, **kwargs):
        seen.append(id(fields))
        if len(seen) == 1:
            raise MemoryError
        return original(fields, *args, **kwargs)

    monkeypatch.setattr(display_raster, "elevation_block", render)
    monkeypatch.setattr(display_raster, "_plan_pool", lambda *_: 4)
    assert build(4) == reference
    assert len(seen) > 24 and len(set(seen)) == 1


def test_default_detail_is_linear_across_noise_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    from dreamulator.map import display_raster

    noise = np.array([-0.5, 0.0, 0.5, 0.5, 0.5])
    monkeypatch.setattr(display_raster, "fbm_on_points", lambda *args, **kwargs: noise)
    degrees = np.zeros_like(noise)
    direction = np.zeros((4, 8))
    detail = display_raster._detail(
        xyz=display_raster._lonlat_to_xyz(degrees, degrees),
        relief=np.full_like(noise, 200),
        continental=np.ones_like(noise),
        coast_km=np.array([100.0, 100.0, 100.0, 0.0, 100.0]),
        base_m=np.array([800.0, 800.0, 800.0, 800.0, -100.0]),
        sea_level_m=0,
        radius_km=6371,
        config=display_raster.DisplayConfig(),
        seed=7,
        normalizer=1.0,
        ridge_offset=0.0,
        strike_cos2=direction,
        strike_sin2=direction,
        coherence=direction,
        lon_deg=degrees,
        lat_deg=degrees,
    )
    np.testing.assert_allclose(detail, [-45.0, 0.0, 45.0, 0.0, 0.0])


def test_encoding_covers_extrema_missed_by_coarse_grid(mesh) -> None:
    from dreamulator.map import display_raster

    xyz, values, climate = display_raster.collect_channels(mesh)
    _, _, coarse = display_raster._coarse_grid(8, 4)
    farthest = (xyz @ coarse.T).max(axis=1).argsort()[:2]
    values[farthest, 0] = [-9900.0, 8200.0]
    values[farthest[1], 1] = 500.0
    fields = display_raster.build_display_fields(
        mesh,
        sea_level_m=0.0,
        radius_km=6371.0,
        config=display_raster.DisplayConfig(coarse_width=8, coarse_height=4),
        channels=(xyz, values, climate),
    )
    assert fields.elevation_min_m < -9900.0
    assert fields.elevation_max_m > 8200.0
    extrema = display_raster._encode_dem(values[farthest, 0], fields)
    assert 0 < extrema[0] < extrema[1] < 65535


def test_truth_rebuilds_once_across_detail_revision(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dreamulator.map import terrain_cache

    config = _config()
    folder = tmp_path / "maps" / "p"
    blocks: list[int] = []

    def build() -> np.ndarray:
        blocks.clear()
        run_terrain_pipeline(
            config,
            folder,
            stages=["mesh", "plates", "boundaries", "terrain", "ice", "export"],
            cache=terrain_cache.CacheConfig(),
            on_truth_block=lambda done, total: blocks.append(done),
        )
        truth = read_truth(folder)
        assert truth is not None
        return truth.values

    with monkeypatch.context() as legacy:
        legacy.setitem(terrain_cache._STAGE_SCHEMA_VERSIONS, "truth", 2)
        build()
        assert blocks
    fresh = build()
    assert blocks
    np.testing.assert_array_equal(build(), fresh)
    assert not blocks


def test_materialize_reports_block_progress(tmp_path: Path, mesh) -> None:
    calls: list[tuple[int, int]] = []
    materialize_truth(
        mesh,
        tmp_path / "terrain",
        planet_id="p",
        sea_level_m=0.0,
        radius_km=6371.0,
        seed=7,
        width=128,
        height=64,
        block_px=32,
        workers=1,
        on_progress=lambda done, total: calls.append((done, total)),
    )
    assert calls and calls[-1] == (8, 8)


def test_pixel_vectors_use_the_engine_north_y_convention() -> None:
    """Sampling pixel centres must use the same frame as ``mesh.cell_xyz``."""
    from dreamulator.map.display_raster import _lonlat_to_xyz
    from dreamulator.map.pipeline_types import lonlat_to_xyz

    lon = np.array([0.0, 90.0, -120.0])
    lat = np.array([10.0, -45.0, 60.0])
    expected = np.stack(lonlat_to_xyz(lon, lat), axis=-1).reshape(-1, 3)
    assert np.allclose(_lonlat_to_xyz(lon, lat), expected)


@pytest.mark.parametrize("cube_size", [None, 40])
def test_materialized_truth_follows_geographic_latitude(
    tmp_path: Path, cube_size: int | None
) -> None:
    """A latitude ramp must stay north-up; a z-north frame would rotate it away."""
    cfg = TerrainPipelineConfig(num_nodes=400, seed=7)
    ramp = generate_cvt_mesh(cfg)
    for cell in ramp.cells:
        cell.elevation = 2000.0 * cell.y
        cell.water_class = "land" if cell.y >= 0.0 else "ocean"
    materialize_truth(
        ramp,
        tmp_path / "terrain",
        cube_size=cube_size,
        planet_id="p",
        sea_level_m=0.0,
        radius_km=6371.0,
        seed=7,
        width=128,
        height=64,
        block_px=32,
        workers=1,
    )
    truth = read_truth(tmp_path)
    assert truth is not None
    metres = truth.metres()
    assert metres[:8].mean() > 800.0
    assert metres[-8:].mean() < -800.0
    if cube_size:
        from dreamulator.map.cube_remap import back_project

        codes = read_cube_codes(tmp_path, truth.meta)
        assert codes.shape == (6, cube_size, cube_size) and not codes.flags.writeable
        assert truth.metres(codes[4]).mean() > 800
        assert truth.metres(codes[5]).mean() < -800
        np.testing.assert_array_equal(truth.values, np.rint(back_project(codes, truth.height)))


def test_area_mean_downsample_preserves_a_constant_field() -> None:
    values = np.full((64, 128), 1234, dtype=np.uint16)
    assert np.allclose(downsample_area_mean(values, 32, 16), 1234.0)
    # Fractional ratios (8192-wide truth → 1536-wide exchange) stay exact on
    # a constant field instead of rejecting the target size.
    assert np.allclose(downsample_area_mean(values, 30, 15), 1234.0)


def test_area_mean_downsample_fractional_ratio_matches_explicit_weights() -> None:
    """The fractional path equals a brute-force area-weighted mean."""
    rng = np.random.default_rng(11)
    values = rng.uniform(-8000.0, 6000.0, size=(16, 24))
    target_w, target_h = 9, 6  # 24/9 and 16/6 are both non-integer
    got = downsample_area_mean(values, target_w, target_h)
    sx, sy = 24 / target_w, 16 / target_h
    expected = np.empty((target_h, target_w))
    for j in range(target_h):
        for i in range(target_w):
            total = 0.0
            for r in range(16):
                wy = max(0.0, min((j + 1) * sy, r + 1) - max(j * sy, r))
                for c in range(24):
                    wx = max(0.0, min((i + 1) * sx, c + 1) - max(i * sx, c))
                    total += wy * wx * values[r, c]
            expected[j, i] = total / (sx * sy)
    assert np.allclose(got, expected, atol=1e-9)


def test_mesh_stats_follow_a_constant_truth(mesh) -> None:
    values = np.full((32, 64), 100, dtype=np.uint16)
    truth = TruthRaster(
        values=values,
        meta={
            "width": 64,
            "height": 32,
            "encoding": {"offset_m": 0.0, "scale_m": 1.0},
        },
    )
    stats = sample_truth_to_mesh(mesh, truth, sea_level_m=0.0, chunk_rows=8)
    assert np.allclose(stats.elevation, 100.0)
    assert np.allclose(stats.relief_std, 0.0, atol=1e-4)
    assert np.allclose(stats.peak, 100.0)
    assert np.allclose(stats.water_fraction, 0.0)


def test_pipeline_writes_truth_and_resamples_the_mesh(tmp_path: Path) -> None:
    cfg = _config()
    stages = ["mesh", "plates", "boundaries", "terrain", "ice", "export"]
    result = run_terrain_pipeline(cfg, tmp_path / "maps" / "p", stages=stages)
    layout = PlanetLayout.for_planet(tmp_path / "maps" / "p")
    assert layout.path("truth_tif").is_file()
    assert layout.path("truth_json").is_file()
    assert "truth" in result.stages_completed
    meta = yaml.safe_load((tmp_path / "maps" / "p" / "map.yaml").read_text(encoding="utf-8"))
    assert meta["truth"]["path"] == "terrain/truth.tif"
    assert meta["truth"]["hash"]
    truth = read_truth(tmp_path / "maps" / "p")
    assert truth is not None
    np.testing.assert_array_equal(result.elevation_grid, exchange_metres(truth, 64, 32))
    # The exported mesh elevation now comes from the truth's cell means.
    from dreamulator.map.export import find_mesh_file, load_surface_grid

    mesh_file = find_mesh_file(tmp_path / "maps" / "p")
    assert mesh_file is not None
    saved = load_surface_grid(mesh_file)
    assert saved.grid_id == meta["simulation_grid"]["id"]
    assert max(cell.elevation for cell in saved.cells) <= truth.metres().max() + 1.0
    apply_truth_stats(
        saved,
        sample_truth_to_mesh(saved, truth, sea_level_m=0.0),
    )


def _write_truth(planet: Path, values: np.ndarray, encoding: dict[str, object]) -> Path:
    terrain = planet / "terrain"
    terrain.mkdir(parents=True)
    tiff = terrain / "truth.tif"
    tifffile.imwrite(tiff, values)
    (terrain / "truth.json").write_text(json.dumps({"encoding": encoding}), encoding="utf-8")
    return tiff


def test_missing_exchange_is_restored_only_from_a_verified_native_source(tmp_path: Path) -> None:
    terrain = tmp_path / "terrain"
    terrain.mkdir()
    faces = np.arange(6 * 16**2, dtype=np.uint16).reshape(6, 16, 16)
    expected = project_codes(faces, 32)
    meta = {
        "width": 64,
        "height": 32,
        "encoding": {"dtype": "uint16"},
        "source": "generated",
        "sha256": truth_pixel_sha256(expected),
        "cube": {"projection": "eac-v1", "face_pixels": 16, "sha256": truth_pixel_sha256(faces)},
    }
    manifest = terrain / "truth.json"
    manifest.write_text(json.dumps(meta), encoding="utf-8")
    cube = terrain / "truth.cube.npy"
    exchange = terrain / "truth.tif"
    with pytest.raises(ValueError, match="Missing native cube"):
        read_truth(tmp_path)
    np.save(cube, faces + 1)
    with pytest.raises(ValueError, match="Corrupt native cube"):
        read_truth(tmp_path)
    np.save(cube, faces)
    manifest.write_text(json.dumps(dict(meta, sha256="invalid")), encoding="utf-8")
    with pytest.raises(ValueError, match="projection disagrees"):
        read_truth(tmp_path)
    assert not exchange.exists()
    manifest.write_text(json.dumps(meta), encoding="utf-8")
    with ThreadPoolExecutor(2) as workers:
        paths = list(workers.map(ensure_truth_png, [tmp_path, tmp_path]))
    assert paths[0] == paths[1] == terrain / "truth.png"
    np.testing.assert_array_equal(tifffile.imread(exchange), expected)
    np.testing.assert_array_equal(np.asarray(Image.open(paths[0])), expected)
    assert len(list(terrain.iterdir())) == 4


def test_ensure_truth_png_keeps_the_codes_and_follows_the_tiff(tmp_path: Path) -> None:
    planet = tmp_path / "planet_a"
    planet.mkdir()
    values = (np.arange(32, dtype=np.uint32).reshape(4, 8) * 1959).astype(np.uint16)
    tiff = _write_truth(planet, values, {"dtype": "uint16", "offset_m": -7590.0, "scale_m": 0.2})

    png = ensure_truth_png(planet)

    assert png == planet / "terrain" / "truth.png"
    assert np.array_equal(np.asarray(Image.open(png)), values)
    # Unchanged TIFF: the existing rendition is reused, not re-encoded.
    stamp = png.stat().st_mtime_ns
    assert ensure_truth_png(planet) == png
    assert png.stat().st_mtime_ns == stamp
    # A newer TIFF replaces the rendition.
    rebuilt = (values // 2 + 7).astype(np.uint16)
    tifffile.imwrite(tiff, rebuilt)
    newer = png.stat().st_mtime_ns + 2_000_000_000
    os.utime(tiff, ns=(newer, newer))
    assert ensure_truth_png(planet) == png
    assert np.array_equal(np.asarray(Image.open(png)), rebuilt)


def test_ensure_truth_png_skips_worlds_without_a_uint16_truth(tmp_path: Path) -> None:
    empty = tmp_path / "empty"
    empty.mkdir()
    assert ensure_truth_png(empty) is None

    # An import records the retained source image, not a uint16 raster.
    imported = tmp_path / "imported"
    imported.mkdir()
    terrain = imported / "terrain"
    terrain.mkdir()
    (terrain / "truth.tif").touch()
    (terrain / "truth.json").write_text(
        json.dumps({"encoding": {"kind": "retained_source"}}), encoding="utf-8"
    )
    assert ensure_truth_png(imported) is None
    assert not (terrain / "truth.png").exists()
