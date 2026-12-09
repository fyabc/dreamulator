"""Display raster (L1): geometry, determinism, seams, coastline and cache."""

from __future__ import annotations

import json
import math
from typing import TYPE_CHECKING

import numpy as np
import pytest
import tifffile

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.display_raster import (
    CACHE_RECORD,
    CHANNEL_ORDER,
    COLOUR_FILENAME,
    DEM_FILENAME,
    META_FILENAME,
    DisplayConfig,
    bounded_c1,
    build_display_fields,
    collect_channels,
    generate_display_raster,
)
from dreamulator.map.pipeline_types import TerrainPipelineConfig

if TYPE_CHECKING:
    from pathlib import Path


@pytest.fixture(scope="module")
def mesh():
    config = TerrainPipelineConfig(num_nodes=400, seed=7)
    generated = generate_cvt_mesh(config)
    for cell in generated.cells:
        lat = math.asin(max(-1.0, min(1.0, cell.z)))
        cell.elevation = 1500.0 * math.sin(3.0 * lat) + 300.0 * math.cos(
            4.0 * math.radians(cell.lon)
        )
        if cell.elevation > 0:
            cell.relief_std_m = 250.0
            cell.crust_type = "continental"
    return generated


def _config(block_px: int = 32, seed: int = 7) -> DisplayConfig:
    return DisplayConfig(
        width=128,
        height=64,
        block_px=block_px,
        coarse_width=32,
        coarse_height=16,
        seed=seed,
        jpeg_quality=85,
    )


def test_products_geometry_and_cache(mesh, tmp_path: Path) -> None:
    config = _config()
    meta = generate_display_raster(
        mesh,
        config,
        tmp_path / "display",
        levels=(0, 1),
        workers=1,
        sea_level_m=0.0,
        radius_km=6371.0,
    )
    assert meta["width"] == 128 and meta["height"] == 64
    assert meta["levels"]["1"] == {"width": 64, "height": 32, "cols": 2, "rows": 1}
    assert meta["levels"]["0"] == {"width": 32, "height": 16, "cols": 1, "rows": 1}
    assert (tmp_path / "display" / COLOUR_FILENAME).is_file()
    assert (tmp_path / "display" / DEM_FILENAME).is_file()
    assert (tmp_path / "display" / META_FILENAME).is_file()
    assert (tmp_path / "display" / "tiles" / "z1" / "0_0.jpg").is_file()
    assert (tmp_path / "display" / "tiles" / "z1" / "0_1.jpg").is_file()
    assert (tmp_path / "display" / "tiles" / "z0" / "0_0.jpg").is_file()
    assert (tmp_path / CACHE_RECORD).is_file()

    # Each overview must keep the 2:1 world geometry; a swapped width/height
    # in the box filter silently empties the right-hand tile at level 1.
    from PIL import Image

    with Image.open(tmp_path / "display" / "tiles" / "z1" / "0_1.jpg") as image:
        assert image.size == (32, 32)
    with Image.open(tmp_path / "display" / "tiles" / "z0" / "0_0.jpg") as image:
        assert image.size == (32, 16)

    dem = tifffile.imread(tmp_path / "display" / DEM_FILENAME)
    assert dem.shape == (64, 128) and dem.dtype == np.uint16
    record = json.loads((tmp_path / CACHE_RECORD).read_text(encoding="utf-8"))
    assert set(record["files"]) >= {
        f"display/{COLOUR_FILENAME}",
        f"display/{DEM_FILENAME}",
        "display/tiles/z1/0_0.jpg",
    }

    cached = generate_display_raster(
        mesh,
        config,
        tmp_path / "display",
        levels=(0, 1),
        workers=1,
        sea_level_m=0.0,
        radius_km=6371.0,
    )
    assert cached["fingerprint"] == meta["fingerprint"]


def test_blocking_does_not_move_the_dem(mesh, tmp_path: Path) -> None:
    """Detail, strike and the normaliser are global: block size must not show."""
    coarse = generate_display_raster(
        mesh,
        _config(block_px=64),
        tmp_path / "a" / "display",
        levels=(0, 1),
        workers=1,
        sea_level_m=0.0,
    )
    fine = generate_display_raster(
        mesh,
        _config(block_px=32),
        tmp_path / "b" / "display",
        levels=(0, 1),
        workers=1,
        sea_level_m=0.0,
    )
    assert coarse["elevation_min_m"] == fine["elevation_min_m"]
    assert coarse["elevation_max_m"] == fine["elevation_max_m"]
    assert np.array_equal(
        tifffile.imread(tmp_path / "a" / "display" / DEM_FILENAME),
        tifffile.imread(tmp_path / "b" / "display" / DEM_FILENAME),
    )


def test_hillshade_exaggeration_changes_colour_not_dem(mesh, tmp_path: Path) -> None:
    """Vertical exaggeration is a viewing convention: the DEM must not move."""
    from dataclasses import replace

    from PIL import Image

    plain = generate_display_raster(
        mesh,
        replace(_config(block_px=32), hillshade_strength=0.62),
        tmp_path / "plain" / "display",
        levels=(0,),
        workers=1,
        sea_level_m=0.0,
    )
    strong = generate_display_raster(
        mesh,
        replace(_config(block_px=32), hillshade_strength=0.62, hillshade_z_factor=24.0),
        tmp_path / "strong" / "display",
        levels=(0,),
        workers=1,
        sea_level_m=0.0,
    )
    assert plain["fingerprint"] != strong["fingerprint"]
    assert np.array_equal(
        tifffile.imread(tmp_path / "plain" / "display" / DEM_FILENAME),
        tifffile.imread(tmp_path / "strong" / "display" / DEM_FILENAME),
    )
    with Image.open(tmp_path / "plain" / "display" / COLOUR_FILENAME) as image:
        plain_rgb = np.asarray(image.convert("RGB"))
    with Image.open(tmp_path / "strong" / "display" / COLOUR_FILENAME) as image:
        strong_rgb = np.asarray(image.convert("RGB"))
    assert not np.array_equal(plain_rgb, strong_rgb)


def test_land_fraction_uses_water_class_not_the_datum() -> None:
    """A below-sea land-class lake stays land; an ocean-like basin stays ocean."""
    generated = generate_cvt_mesh(TerrainPipelineConfig(num_nodes=400, seed=11))
    for cell in generated.cells:
        cell.water_class = "ocean"
        cell.elevation = -100.0
    land_lake, ocean_lake = generated.cells[0], generated.cells[1]
    land_lake.elevation = -50.0
    land_lake.water_class = "land"
    land_lake.is_lake = True
    ocean_lake.elevation = -50.0
    ocean_lake.is_lake = True

    _xyz, values, _has_climate = collect_channels(generated)
    index = CHANNEL_ORDER.index("land_fraction")
    assert values[land_lake.id, index] == 1.0
    assert values[ocean_lake.id, index] == 0.0


def test_coastline_and_water_are_preserved(mesh) -> None:
    config = _config()
    fields = build_display_fields(mesh, sea_level_m=0.0, radius_km=6371.0, config=config)
    from dreamulator.map.display_raster import HALO_PX, _block_pixels

    channels, base, final, _lon, _lat = _block_pixels(fields, 0, 0, 32)
    land = base > 0
    interior = (slice(HALO_PX, HALO_PX + 32), slice(HALO_PX, HALO_PX + 32))
    if land[interior].any():
        assert final[interior][land[interior]].min() >= 1.0
    assert np.array_equal(final[interior][~land[interior]], base[interior][~land[interior]])


def test_bounded_c1_stays_inside_face_ranges(mesh) -> None:
    rng = np.random.default_rng(3)
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    values = rng.normal(size=(len(xyz), 3))
    from dreamulator.map.spherical_terrain import SphericalC1Field

    field = SphericalC1Field(xyz, values)
    face_min = values[field.linear.faces].min(axis=1)
    face_max = values[field.linear.faces].max(axis=1)
    query = xyz[:200]
    clipped = bounded_c1(field, query, face_min, face_max)
    ids, _ = field.linear.locate(query)
    assert np.all(clipped <= face_max[ids] + 1e-12)
    assert np.all(clipped >= face_min[ids] - 1e-12)


def test_fingerprint_tracks_seed_and_force(mesh, tmp_path: Path) -> None:
    first = generate_display_raster(
        mesh, _config(seed=7), tmp_path / "display", levels=(0,), workers=1
    )
    second = generate_display_raster(
        mesh, _config(seed=8), tmp_path / "display", levels=(0,), workers=1
    )
    assert first["fingerprint"] != second["fingerprint"]
    assert (tmp_path / "display" / META_FILENAME).is_file()

    forced = generate_display_raster(
        mesh, _config(seed=8), tmp_path / "display", levels=(0,), workers=1, force=True
    )
    assert forced["fingerprint"] == second["fingerprint"]


def test_memory_plan_clamps_to_one_worker(mesh, tmp_path: Path, monkeypatch) -> None:
    import dreamulator.map.display_raster as display_raster

    monkeypatch.setattr(display_raster, "available_memory_bytes", lambda: 1)
    meta = generate_display_raster(mesh, _config(), tmp_path / "display", levels=(0,), workers=2)
    assert meta["workers"] == 1
