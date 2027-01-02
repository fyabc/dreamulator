"""Authoritative high-resolution elevation raster ("terrain truth").

Standard generated worlds sample the geological field on six equiangular cube faces.
The equirectangular TIFF is a conservative projection for raster consumers. Imported
and custom-size equirectangular worlds can use the TIFF directly.

Encoding is uint16 with a linear scale/offset recorded in ``truth.json``.  The
content hashes are over raw little-endian uint16 pixels, independent of compression.
"""

from __future__ import annotations

import gc
import hashlib
import json
import math
import os
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import asdict, dataclass
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import RLock
from typing import TYPE_CHECKING, Any, cast

import numpy as np

from .cube_grid import shared_face_areas
from .layout import PlanetLayout
from .pipeline_types import DEFAULT_ADVANCED, ValleySettings

if TYPE_CHECKING:
    from .display_raster import DisplayFields
    from .models import SurfaceGrid
    from .mountain_collision import Plateau
    from .ridge_surface import RidgeSurface

TRUTH_VERSION = 1
GENERATOR = "dreamulator.map.terrain_truth"
DEFAULT_TRUTH_WIDTH = 8_192
DEFAULT_TRUTH_HEIGHT = 4_096
#: Channels the elevation/detail path actually reads.  Building a C1 field for
#: only these (instead of all surface channels) roughly halves the truth cost;
#: colour, ice, lake and biome channels are not needed for elevation.
TRUTH_CHANNELS = ("elevation_m", "relief_std_m", "continental", "coast_km")


def native_face_pixels(width: int, height: int, requested: int | None = None) -> int | None:
    """Use the product cube for standard generated worlds, not custom test rasters."""
    from .cube_grid import DEFAULT_FACE_PIXELS

    if requested is not None:
        from dreamulator.world_creation import TERRAIN_FACES

        if type(requested) is not int or requested not in TERRAIN_FACES:
            raise ValueError(f"Expected a native terrain face size in {TERRAIN_FACES}")
        return requested

    return (
        DEFAULT_FACE_PIXELS
        if (width, height) == (DEFAULT_TRUTH_WIDTH, DEFAULT_TRUTH_HEIGHT)
        else None
    )


@dataclass(frozen=True)
class TruthRaster:
    """Read-only view of a truth raster and its manifest."""

    values: np.ndarray
    meta: dict[str, Any]

    @property
    def width(self) -> int:
        return int(self.meta["width"])

    @property
    def height(self) -> int:
        return int(self.meta["height"])

    @property
    def encoding(self) -> dict[str, float]:
        return cast("dict[str, float]", self.meta["encoding"])

    def metres(self, values: np.ndarray | None = None) -> np.ndarray:
        return decode_metres(self.values if values is None else values, self.meta)

    def sample(self, lon_deg: np.ndarray, lat_deg: np.ndarray) -> np.ndarray:
        """Bilinear sample in metres at pixel centres of the raster grid."""
        width, height = self.width, self.height
        gx = (np.asarray(lon_deg) + 180.0) / 360.0 * width - 0.5
        gy = (90.0 - np.asarray(lat_deg)) / 180.0 * height - 0.5
        x0 = np.floor(gx).astype(np.int64)
        y0 = np.floor(gy).astype(np.int64)
        fx = gx - x0
        fy = gy - y0
        xa, xb = x0 % width, (x0 + 1) % width
        ya = np.clip(y0, 0, height - 1)
        yb = np.clip(y0 + 1, 0, height - 1)
        values = (
            self.values[ya, xa] * (1 - fx) * (1 - fy)
            + self.values[ya, xb] * fx * (1 - fy)
            + self.values[yb, xa] * (1 - fx) * fy
            + self.values[yb, xb] * fx * fy
        )
        return np.asarray(self.metres(values))


def decode_metres(values: np.ndarray, meta: dict[str, Any]) -> np.ndarray:
    encoding = meta["encoding"]
    return np.asarray(encoding["offset_m"] + values.astype(np.float64) * encoding["scale_m"])


def truth_pixel_sha256(values: np.ndarray) -> str:
    return hashlib.sha256(np.ascontiguousarray(values, dtype="<u2").tobytes()).hexdigest()


def _write_exchange(target: Path, values: np.ndarray) -> None:
    import tifffile

    with NamedTemporaryFile(dir=target.parent, delete=False) as stream:
        temporary = Path(stream.name)
    try:
        tifffile.imwrite(
            temporary,
            values,
            bigtiff=True,
            tile=(512, 512),
            compression="deflate",
            photometric="minisblack",
        )
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)


def project_codes(codes: np.ndarray, height: int) -> np.ndarray:
    from .cube_remap import back_project

    return np.asarray(np.rint(back_project(codes, height)), dtype=np.uint16)


# Concurrent requests can both miss the same cache and try to replace an open
# file on Windows. Bound lock storage even when worlds are opened transiently.
_EXCHANGE_LOCKS = tuple(RLock() for _ in range(32))


def _exchange_lock(planet_dir: Path) -> RLock:
    return _EXCHANGE_LOCKS[hash(planet_dir.absolute()) % len(_EXCHANGE_LOCKS)]


def read_truth(planet_dir: Path) -> TruthRaster | None:
    """Load the exchange grid or restore it from registered, verified native faces."""
    with _exchange_lock(planet_dir):
        return _read_truth(planet_dir)


def _read_truth(planet_dir: Path) -> TruthRaster | None:
    layout = PlanetLayout.for_planet(planet_dir)
    tiff = layout.read_path("truth_tif")
    meta_path = layout.read_path("truth_json")
    if meta_path is None:
        return None
    meta: dict[str, Any] = json.loads(meta_path.read_text(encoding="utf-8"))
    if meta.get("encoding", {}).get("kind") == "retained_source":
        return None
    if tiff is None:
        if "cube" not in meta or meta.get("source") != "generated":
            return None
        values = project_codes(read_cube_codes(planet_dir, meta), meta["height"])
        if (
            values.shape != (meta["height"], meta["width"])
            or truth_pixel_sha256(values) != meta["sha256"]
        ):
            raise ValueError("Native projection disagrees with registered pixels; rebuild geology")
        if sys.platform != "emscripten":
            _write_exchange(layout.path("truth_tif", for_write=True), values)
        return TruthRaster(values=values, meta=meta)
    import tifffile

    return TruthRaster(values=tifffile.imread(tiff), meta=meta)


def truth_grid(planet_dir: Path) -> tuple[int, int] | None:
    """Pixel size of the truth raster, read from its manifest alone; None without one."""
    manifest = PlanetLayout.for_planet(planet_dir).read_path("truth_json")
    if manifest is None:
        return None
    meta: dict[str, Any] = json.loads(manifest.read_text(encoding="utf-8"))
    return int(meta["width"]), int(meta["height"])


def raster_row_spacing_km(width: int, height: int, radius_km: float) -> float:
    """Ground distance between two neighbouring rows of an equirectangular raster."""
    return math.pi * radius_km * max(2.0 / width, 1.0 / height)


#: PNG compression of the browser rendition: level 6 lands within 2 % of the
#: best level at a third of the encoding time.
TRUTH_PNG_COMPRESS_LEVEL = 6


def ensure_truth_png(planet_dir: Path, truth: TruthRaster | None = None) -> Path | None:
    """Path to the PNG rendition of the truth, writing it when absent or stale.

    Browsers have no TIFF reader, so the truth is also kept as a 16-bit
    grayscale PNG carrying the TIFF's uint16 codes unchanged; the
    ``encoding`` in ``truth.json`` decodes both.  The PNG is a derived cache:
    it is written atomically and rebuilt whenever the TIFF is newer.  Worlds
    without a truth raster return None, and so do imports that only record
    the retained source image instead of a uint16 raster.
    """
    with _exchange_lock(planet_dir):
        return _ensure_truth_png(planet_dir, truth)


def _ensure_truth_png(planet_dir: Path, truth: TruthRaster | None) -> Path | None:
    layout = PlanetLayout.for_planet(planet_dir)
    tiff = layout.read_path("truth_tif")
    if tiff is None:
        if truth is None:
            truth = read_truth(planet_dir)
        tiff = layout.read_path("truth_tif")
        if truth is None:
            return None
    png = layout.path("truth_png", for_write=True)
    try:
        if tiff is not None and png.stat().st_mtime_ns >= tiff.stat().st_mtime_ns:
            return png
    except OSError:
        pass
    manifest = layout.read_path("truth_json")
    meta = truth.meta if truth is not None else None
    if meta is None:
        if manifest is None:
            return None
        meta = json.loads(manifest.read_text(encoding="utf-8"))
    encoding = meta.get("encoding")
    if not isinstance(encoding, dict) or encoding.get("dtype") != "uint16":
        return None
    if truth is not None:
        values = np.ascontiguousarray(truth.values, dtype=np.uint16)
    else:
        import tifffile

        assert tiff is not None
        values = tifffile.imread(tiff).astype(np.uint16)
    _write_truth_png(png, values)
    return png


def _write_truth_png(png: Path, values: np.ndarray) -> None:
    from PIL import Image

    with NamedTemporaryFile(dir=png.parent, delete=False) as stream:
        partial = Path(stream.name)
    try:
        Image.fromarray(values).save(partial, format="PNG", compress_level=TRUTH_PNG_COMPRESS_LEVEL)
        os.replace(partial, png)
    finally:
        partial.unlink(missing_ok=True)


def read_cube_codes(planet_dir: Path, meta: dict[str, Any]) -> np.ndarray:
    """Open the authoritative face codes without ever reconstructing them from the TIFF."""
    path = PlanetLayout.for_planet(planet_dir).read_path("truth_cube")
    if path is None:
        raise ValueError("Missing native cube terrain; rebuild geology")
    spec = meta["cube"]
    codes = np.load(path, mmap_mode="r", allow_pickle=False)
    size = spec["face_pixels"]
    if (
        spec["projection"] != "eac-v1"
        or codes.shape != (6, size, size)
        or codes.dtype != np.dtype("<u2")
        or truth_pixel_sha256(codes) != spec["sha256"]
    ):
        raise ValueError("Corrupt native cube terrain; rebuild geology")
    return np.asarray(codes)


@shared_face_areas()
def materialize_truth(
    mesh: SurfaceGrid,
    out_dir: Path,
    *,
    planet_id: str,
    sea_level_m: float,
    radius_km: float,
    seed: int,
    width: int = DEFAULT_TRUTH_WIDTH,
    height: int = DEFAULT_TRUTH_HEIGHT,
    block_px: int = 2048,
    workers: int | None = None,
    cube_size: int | None = None,
    write_tiff: bool = True,
    on_progress: Any | None = None,
    on_stage: Any | None = None,
    ridge_surface: RidgeSurface | None = None,
    valleys_720m: ValleySettings = DEFAULT_ADVANCED.valleys_720m,
    fold_fields: dict[str, np.ndarray] | None = None,
) -> dict[str, Any]:
    """Write terrain and register the projected pixel digest even for deferred TIFFs."""
    if not write_tiff and not cube_size:
        raise ValueError("Only a native cube can defer the exchange TIFF")
    # Browser consumers read truth metadata without importing the native generator.
    from .coast_distance import coast_distance_km
    from .display_raster import (
        CHANNEL_ORDER,
        COARSE_HEIGHT,
        COARSE_WIDTH,
        DisplayConfig,
        ElevationRange,
        _plan_pool,
        block_fields,
        build_display_fields,
        collect_channels,
        elevation_block,
        mesh_fingerprint,
    )
    from .models import CubeWorkGrid

    def _stage(name: str) -> None:
        if on_stage is not None:
            on_stage(name)

    config = DisplayConfig(
        width=width,
        height=height,
        block_px=block_px,
        coarse_width=COARSE_WIDTH,
        coarse_height=COARSE_HEIGHT,
        seed=seed,
    )
    config.validate()

    _stage("coast")
    coast = coast_distance_km(mesh, sea_level_m)
    full_channels = collect_channels(mesh, coast_km=coast)
    full_fingerprint = mesh_fingerprint(*full_channels)
    xyz, values, has_climate = full_channels
    if ridge_surface is not None and ridge_surface.seafloor.subduction is not None:
        values[:, CHANNEL_ORDER.index("elevation_m")] -= ridge_surface.seafloor.subduction.edifice_m
        hotspot = ridge_surface.seafloor.subduction.hotspot_m
        if hotspot is not None:
            values[:, CHANNEL_ORDER.index("elevation_m")] -= hotspot
    channel_index = [CHANNEL_ORDER.index(name) for name in TRUTH_CHANNELS]
    channels = (xyz, values[:, channel_index], has_climate)
    _stage("fields")
    fields = build_display_fields(
        mesh,
        sea_level_m=sea_level_m,
        radius_km=radius_km,
        config=config,
        seed=seed,
        channels=channels,
        channel_names=TRUTH_CHANNELS,
        mesh_fingerprint_value=full_fingerprint,
    )
    work_depth = None
    if isinstance(mesh, CubeWorkGrid) and cube_size and ridge_surface is not None:
        work_depth = sea_level_m - values[:, CHANNEL_ORDER.index("elevation_m")]
    del channels, coast, full_channels, values, xyz
    if ridge_surface is not None and ridge_surface.seafloor.subduction is not None:
        from .trench_flexure import AXIS_DEFLECTION_M

        fields.elevation_min_m -= AXIS_DEFLECTION_M
    out_dir.mkdir(parents=True, exist_ok=True)
    if cube_size is not None:
        from .cube_grid import DEFAULT_FACE_PIXELS

        if not 2 <= cube_size <= DEFAULT_FACE_PIXELS or cube_size % 2 or height % 4:
            raise ValueError("Invalid native cube or exchange size")
        block_px = math.gcd(cube_size, block_px)
    planes = 6 if cube_size else 1
    cols = (cube_size or width) // block_px
    rows = (cube_size or height) // block_px
    tasks = [
        (face, row, col) for face in range(planes) for row in range(rows) for col in range(cols)
    ]
    pool_size = _plan_pool(
        min(len(tasks), (width // config.block_px) * (height // config.block_px)), workers, config
    )

    _stage("blocks")
    buffer = np.empty((planes, cube_size or height, cube_size or width), dtype="<u2")
    raster = block_fields(fields)

    def render(source: DisplayFields, face: int, row: int, col: int) -> None:
        target = buffer[
            face, row * block_px : (row + 1) * block_px, col * block_px : (col + 1) * block_px
        ]
        target[:] = elevation_block(source, row, col, block_px, face=face, cube_size=cube_size)

    attempt = pool_size
    while True:
        try:
            if attempt == 1:
                for completed, task in enumerate(tasks, start=1):
                    render(raster, *task)
                    if on_progress is not None:
                        on_progress(completed, len(tasks))
                break
            with ThreadPoolExecutor(max_workers=attempt) as pool:
                futures = (pool.submit(render, raster, *task) for task in tasks)
                for completed, future in enumerate(as_completed(futures), start=1):
                    future.result()
                    if on_progress is not None:
                        on_progress(completed, len(tasks))
            break
        except MemoryError:
            if attempt <= 1:
                raise
            attempt = max(1, attempt // 2)
    del raster

    full = buffer if cube_size else buffer[0]
    contact_stats = None
    fault_stats = None
    subduction_stats = None
    mountain_stats = None
    plateaus: list[Plateau] = []
    if fold_fields is None:
        fold_fields = {}
    relief_workers = min(attempt, 8)
    slope = None
    trench = None
    if ridge_surface is not None:
        if isinstance(mesh, CubeWorkGrid) and work_depth is not None:
            from .material_slope import shelf_slope

            slope = shelf_slope(mesh, ridge_surface, work_depth, full, fields, relief_workers)
        _stage("contacts")
        if cube_size:
            fields.c1.linear.index_triangles()
        if ridge_surface.config.ocean_age_depth_enabled:
            contact_stats = ridge_surface.apply(mesh, full, fields, workers=relief_workers)
        if ridge_surface.seafloor.faults is not None:
            fault_stats = ridge_surface.seafloor.faults.apply(
                ridge_surface, full, fields, workers=relief_workers
            )
        if ridge_surface.seafloor.subduction is not None:
            from .subduction_surface import subduction_bands

            bands = subduction_bands(
                ridge_surface.contacts, ridge_surface.config, shape=full.shape, cube_size=cube_size
            )
            subduction_stats = ridge_surface.seafloor.subduction.apply(
                ridge_surface, full, fields, workers=relief_workers, bands=bands
            )
            if cube_size:
                trench = bands.trench_m
            del bands
        if ridge_surface.seafloor.mountains is not None:
            from .mountain_raster import apply_mountains

            mountain_stats = apply_mountains(
                ridge_surface,
                full,
                fields,
                fold_fields,
                plateaus=plateaus if cube_size else None,
                workers=min(attempt, 8),
            )
    limits = ElevationRange(fields.elevation_min_m, fields.elevation_max_m)
    del fields
    landscape = None
    if isinstance(mesh, CubeWorkGrid) and cube_size and ridge_surface is not None:
        from . import (
            material_arcs,
            material_drainage,
            material_headlands,
            mountain_detail,
            mountain_relief,
        )
        from .material_landscape import apply_landscape

        gc.collect()
        folds = fold_fields.get("fold_xyz")
        belts = None
        strength = ridge_surface.config.orogen_relief_strength
        advanced = ridge_surface.config.advanced
        offset = limits.elevation_min_m - sea_level_m
        step = (limits.elevation_max_m - limits.elevation_min_m) / 65535
        coastal_exchange = 0.0
        headlands = 0.0
        inherited = 0.0
        if folds is not None and len(folds) and cube_size % 4 == 0 and strength > 0:
            _stage("ranges")
            belts = mountain_relief.structure(
                mesh, ridge_surface, folds, cube_size // 4, workers=relief_workers
            )
            moved = mountain_relief.organize(
                full,
                belts,
                radius_km,
                offset,
                step,
                strength,
                plateaus=plateaus,
                workers=relief_workers,
            )
            if trench is not None:
                coastal_exchange = material_headlands.wedge(
                    full, belts, radius_km, offset, step, trench
                )
                headlands = material_headlands.extend(
                    full, belts, radius_km, offset, step, trench, ridge_surface, fold_fields
                )
        if trench is not None:
            inherited = material_arcs.fragments(
                full, radius_km, offset, step, trench, ridge_surface
            )
        del trench
        plateaus.clear()
        _stage("landscape")
        landscape = apply_landscape(mesh, ridge_surface, full, limits, workers=relief_workers)
        landscape["coastal_exchange_km3"] = coastal_exchange
        landscape["headland_uplift_km3"] = headlands
        landscape["inherited_arc_km3"] = inherited
        if belts is not None:
            _stage("range_detail")
            before = full.copy()
            landscape["range_exchange_km3"] = moved
            landscape["ridge_exchange_km3"] = mountain_detail.delineate(
                full,
                belts,
                radius_km,
                offset,
                step,
                seed,
                strength * advanced.mountain_detail_strength,
                workers=relief_workers,
            )
            landscape["tributary_exchange_km3"] = material_drainage.reconnect(
                full, before, radius_km, offset, step
            )
            del before
        _stage("outlets")
        landscape["spill_export_km3"] = material_drainage.lower_outlets(
            full, radius_km, offset, step, erosion_my=advanced.spill_erosion_my
        )
        if slope is not None:
            slope.apply(full, step, -offset / step, ridge_surface.config.shelf_break_depth_m)
            del slope
    _stage("write")
    cube_meta = None
    if cube_size:
        cube_meta = {
            "projection": "eac-v1",
            "face_pixels": cube_size,
            "sha256": truth_pixel_sha256(full),
        }
        np.save(out_dir / "truth.cube.npy", full, allow_pickle=False)
        full = project_codes(full, height)
    else:
        (out_dir / "truth.cube.npy").unlink(missing_ok=True)
    truth_path = out_dir / "truth.tif"
    if write_tiff:
        _write_exchange(truth_path, full)
    else:
        truth_path.unlink(missing_ok=True)
    # MEMFS has no TIFF cache. Keep the already projected codes for region views
    # instead of repeating the spherical overlap calculation after every reload.
    if sys.platform == "emscripten" and cube_size:
        _write_truth_png(out_dir / "truth.png", full)
    else:
        (out_dir / "truth.png").unlink(missing_ok=True)
    meta: dict[str, Any] = {
        "version": TRUTH_VERSION,
        "generator": GENERATOR,
        "planet_id": planet_id,
        "projection": "equirectangular",
        "width": width,
        "height": height,
        "encoding": {
            "dtype": "uint16",
            "offset_m": float(limits.elevation_min_m),
            "scale_m": float(limits.elevation_max_m - limits.elevation_min_m) / 65535.0,
        },
        "elevation_min_m": float(limits.elevation_min_m),
        "elevation_max_m": float(limits.elevation_max_m),
        "sea_level_m": float(sea_level_m),
        "radius_km": float(radius_km),
        "source": "generated",
        "parent_hash": None,
        "sha256": truth_pixel_sha256(full),
        "provisional": {
            "mesh_fingerprint": full_fingerprint,
            "seed": int(seed),
            "detail_strength": config.detail_strength,
            "ridge_share": config.ridge_share,
            "detail_wavelength_km": list(config.detail_wavelength_km),
        },
        "derived": {},
    }
    if cube_meta is not None:
        meta["cube"] = cube_meta
        if valleys_720m != DEFAULT_ADVANCED.valleys_720m:
            meta["valleys_720m"] = asdict(valleys_720m)
    if landscape is not None:
        meta["material_landscape"] = landscape
    if contact_stats is not None:
        meta["ridge_surface"] = contact_stats
    if fault_stats is not None:
        meta["fault_surface"] = fault_stats
    if subduction_stats is not None:
        meta["subduction_surface"] = subduction_stats
    if mountain_stats is not None:
        meta["mountain_surface"] = mountain_stats
    (out_dir / "truth.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return meta


def exchange_metres(truth: TruthRaster, width: int, height: int) -> np.ndarray:
    """Exchange raster in metres, area-averaged from the truth."""
    return truth.metres(downsample_area_mean(truth.values, width, height))


def downsample_area_mean(values: np.ndarray, width: int, height: int) -> np.ndarray:
    """Area-mean downsample of a 2:1 raster to exactly (height, width).

    Integer source/target ratios use the exact block mean.  Fractional ratios
    (e.g. 8192-wide truth to a 1536-wide exchange grid) integrate the
    piecewise-constant pixel field over each target bin with linear
    interpolation of the prefix sums at fractional bin edges, so every output
    pixel is the true area-weighted mean of the truth it covers.
    """
    source_h, source_w = values.shape
    if source_h % height == 0 and source_w % width == 0:
        fy, fx = source_h // height, source_w // width
        reshaped = values.reshape(height, fy, width, fx).astype(np.float64)
        return np.asarray(reshaped.mean(axis=(1, 3)))
    work = np.asarray(values, dtype=np.float64)
    if source_w % width:
        work = _axis_area_mean(work, width, axis=1)
    if source_h % height:
        work = _axis_area_mean(work, height, axis=0)
    return work


def _axis_area_mean(values: np.ndarray, target: int, axis: int) -> np.ndarray:
    """Exact area-mean resample along one axis for a fractional ratio."""
    source = values.shape[axis]
    scale = source / target
    edges = np.arange(target + 1, dtype=np.float64) * scale
    lower = np.floor(edges).astype(np.int64)
    frac = edges - lower
    prefix = np.concatenate(
        [np.zeros_like(np.take(values, [0], axis=axis)), np.cumsum(values, axis=axis)],
        axis=axis,
    )
    # Integral of the piecewise-constant field from 0 to x:
    # prefix[floor(x)] + frac(x) * pixel[floor(x)] (the last edge has frac 0).
    pixel_idx = np.minimum(lower, source - 1)
    integral_at = np.take(prefix, lower, axis=axis) + np.take(
        values, pixel_idx, axis=axis
    ) * frac.reshape([-1 if dim == axis else 1 for dim in range(values.ndim)])
    end = [slice(None)] * values.ndim
    start = [slice(None)] * values.ndim
    end[axis] = slice(1, None)
    start[axis] = slice(None, -1)
    return np.asarray((integral_at[tuple(end)] - integral_at[tuple(start)]) / scale)
