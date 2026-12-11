"""L1 display raster: render the simulation mesh as a global viewing raster.

The engine's exchange raster is a 4096x2048 nearest-cell sampling of the CVT
mesh: every cell becomes a flat patch of about 42 pixels.  That is correct for
data exchange but it is not what the map should look like.  This module builds
a separate, purely derived viewing product at 16384x8192: C1-interpolated base
fields, physically-modulated detail in the 25-150 km band, latitude-aware
hillshade and per-pixel colour.  The engine never reads it back, and the 4K
``elevation.png`` plus ``map.yaml`` width/height stay the exchange contract.

The raster is generated in 2048x2048 blocks so memory stays bounded and the
block boundaries never show: every field is evaluated from global unit-sphere
coordinates, the detail normaliser comes from one global pre-pass, and the
shading halo reads real neighbouring pixels.  Blocks also carry the full
resolution tile of a JPEG pyramid (levels 0-2) and the 16-bit DEM.
"""

from __future__ import annotations

import hashlib
import json
import math
import multiprocessing
from concurrent.futures import ProcessPoolExecutor, as_completed
from concurrent.futures.process import BrokenProcessPool
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy.ndimage import gaussian_filter

import dreamulator.map.noise_kernels as noise_kernels
import dreamulator.map.palettes as palettes
import dreamulator.map.spherical_terrain as spherical_terrain
from dreamulator.map.cartography import shade_from_gradients
from dreamulator.map.noise_kernels import fbm_on_points
from dreamulator.map.palettes import build_adaptive_terrain_lut, whittaker_colors
from dreamulator.map.spherical_terrain import SphericalC1Field
from dreamulator.utils.resources import MEMORY_FRACTION, available_memory_bytes, cpu_quota

if TYPE_CHECKING:
    from collections.abc import Sequence

    from dreamulator.map.models import CVTMesh

VERSION = 1
GENERATOR = "dreamulator.map.display_raster"
DISPLAY_DIR = "display"
COLOUR_FILENAME = "colour.jpg"
DEM_FILENAME = "dem16.tif"
META_FILENAME = "meta.json"
CACHE_RECORD = ".display-raster.json"

DEFAULT_WIDTH = 16_384
DEFAULT_HEIGHT = 8_192
BLOCK_PX = 2_048
HALO_PX = 2
STRIP_PX = 128
COARSE_WIDTH = 1_024
COARSE_HEIGHT = 512
#: Conservative peak for one block worker after the 128-row strip change.
WORKER_BYTES = 1_100 * 2**20

CHANNEL_ORDER = (
    "elevation_m",
    "relief_std_m",
    "ice_thickness_m",
    "continental",
    "lake_fraction",
    "biome_r",
    "biome_g",
    "biome_b",
    "coast_km",
    "land_fraction",
)


@dataclass(frozen=True)
class DisplayConfig:
    """Style and geometry knobs of the display raster (fingerprinted)."""

    width: int = DEFAULT_WIDTH
    height: int = DEFAULT_HEIGHT
    block_px: int = BLOCK_PX
    coarse_width: int = COARSE_WIDTH
    coarse_height: int = COARSE_HEIGHT
    seed: int = 0
    style: str = "satellite"
    palette: str = "adaptive_terrain"
    detail_strength: float = 1.0
    detail_wavelength_km: tuple[float, float] = (25.0, 150.0)
    detail_octaves: int = 3
    ridge_share: float = 0.55
    coast_taper_km: float = 40.0
    hillshade_azimuth_deg: float = 315.0
    hillshade_altitude_deg: float = 45.0
    hillshade_strength: float = 0.0
    hillshade_z_factor: float = 12.0
    ocean_shade_strength: float = 0.0
    biome_tint: float = 0.22
    ice_blend: float = 0.90
    jpeg_quality: int = 90

    def validate(self) -> None:
        if self.width != 2 * self.height:
            raise ValueError("display width must be twice the height (equirectangular 2:1)")
        if self.block_px <= 0 or self.width % self.block_px or self.height % self.block_px:
            raise ValueError("block_px must divide both display dimensions")
        if self.width < self.block_px or self.height < self.block_px:
            raise ValueError("display dimensions must be at least one block")
        if self.coarse_width < 8 or self.coarse_height < 4:
            raise ValueError("coarse grid must be at least 8x4")
        low, high = self.detail_wavelength_km
        if not 0 < low < high:
            raise ValueError("detail wavelengths must be positive and ordered")
        if self.detail_octaves < 1:
            raise ValueError("detail_octaves must be at least one")
        if not 1.0 <= self.hillshade_z_factor <= 50.0:
            raise ValueError("hillshade_z_factor must lie in [1, 50]")
        for name, value in (
            ("detail_strength", self.detail_strength),
            ("ridge_share", self.ridge_share),
            ("hillshade_strength", self.hillshade_strength),
            ("ocean_shade_strength", self.ocean_shade_strength),
            ("biome_tint", self.biome_tint),
            ("ice_blend", self.ice_blend),
        ):
            if not 0.0 <= value <= 1.0:
                raise ValueError(f"{name} must lie in [0, 1]")

    @property
    def full_level(self) -> int:
        return int(round(math.log2(self.width / self.block_px)))

    def level_size(self, level: int) -> tuple[int, int]:
        if not 0 <= level <= self.full_level:
            raise ValueError(f"level {level} is outside 0..{self.full_level}")
        return (
            self.width // 2 ** (self.full_level - level),
            self.height // 2 ** (self.full_level - level),
        )

    def level_tiles(self, level: int) -> tuple[int, int]:
        width, height = self.level_size(level)
        return math.ceil(width / self.block_px), math.ceil(height / self.block_px)


@dataclass
class DisplayFields:
    """Everything the block workers need, computed once from global inputs."""

    c1: SphericalC1Field
    face_min: np.ndarray
    face_max: np.ndarray
    config: DisplayConfig
    sea_level_m: float
    radius_km: float
    has_climate: bool
    coarse_strike_cos2: np.ndarray
    coarse_strike_sin2: np.ndarray
    coarse_coherence: np.ndarray
    detail_normalizer: float
    ridge_offset: float
    elevation_min_m: float
    elevation_max_m: float
    lut: np.ndarray
    seed: int
    mesh_fingerprint: str
    # Names of the channel columns carried by ``c1`` / ``face_min`` /
    # ``face_max``.  The display path uses all of ``CHANNEL_ORDER``; the truth
    # path requests only the four channels elevation needs, which cuts the C1
    # evaluation roughly in half.
    channel_names: tuple[str, ...] = CHANNEL_ORDER


def _hex_rgb(value: str) -> tuple[float, float, float]:
    text = value.lstrip("#")
    return tuple(int(text[i : i + 2], 16) / 255.0 for i in (0, 2, 4))  # type: ignore[return-value]


def _channel(values: list[float | None], *, default: float = 0.0) -> np.ndarray:
    return np.asarray([default if v is None else v for v in values], dtype=np.float64)


def _coast_distance(cells: list[Any]) -> np.ndarray:
    values = [cell.distance_to_coast_km for cell in cells]
    if any(value is not None for value in values):
        return _channel(values, default=1.0e6)
    # No climate-derived coast distance: taper only at real coastlines, which
    # the detail amplitude already handles through the land mask.
    return np.full(len(cells), 1.0e6, dtype=np.float64)


#: Natural low-saturation surface reflectance colours (NASA Blue Marble style)
#: for the satellite imagery display raster.
_SATELLITE_BIOME_RGB: dict[str, tuple[float, float, float]] = {
    "tropical_rainforest": (0.11, 0.24, 0.09),
    "tropical_seasonal_forest": (0.17, 0.30, 0.12),
    "tropical_savanna": (0.42, 0.44, 0.22),
    "tropical_desert": (0.74, 0.64, 0.46),
    "temperate_rainforest": (0.12, 0.26, 0.13),
    "temperate_forest": (0.20, 0.32, 0.15),
    "temperate_grassland": (0.46, 0.47, 0.27),
    "temperate_desert": (0.66, 0.59, 0.45),
    "boreal_forest": (0.15, 0.24, 0.15),
    "taiga": (0.15, 0.24, 0.15),
    "tundra": (0.44, 0.43, 0.36),
    "polar_ice": (0.88, 0.91, 0.94),
    "ice": (0.88, 0.91, 0.94),
    "alpine": (0.48, 0.46, 0.43),
}


def _biome_rgb(cells: list[Any]) -> np.ndarray:
    whittaker = {key: _hex_rgb(value) for key, value in whittaker_colors().items()}
    fallback = (0.44, 0.40, 0.32)
    values = np.zeros((len(cells), 3), dtype=np.float64)
    for index, cell in enumerate(cells):
        name = cell.biome or ""
        if name in _SATELLITE_BIOME_RGB:
            values[index] = _SATELLITE_BIOME_RGB[name]
        elif name in whittaker:
            values[index] = whittaker[name]
        else:
            values[index] = fallback
    return values


def _coarse_grid(
    width: int = COARSE_WIDTH, height: int = COARSE_HEIGHT
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    lon = -180.0 + (np.arange(width) + 0.5) * (360.0 / width)
    lat = 90.0 - (np.arange(height) + 0.5) * (180.0 / height)
    lon_grid, lat_grid = np.meshgrid(lon, lat)
    return lon_grid, lat_grid, _lonlat_to_xyz(lon_grid, lat_grid)


def _lonlat_to_xyz(lon_deg: np.ndarray, lat_deg: np.ndarray) -> np.ndarray:
    """Pixel centres as unit vectors in the engine convention (y axis north).

    This must match ``mesh.cell_xyz``; using a z-north frame here would rotate
    every sampled field 90° about the x axis relative to the mesh.
    """
    from dreamulator.map.pipeline_types import lonlat_to_xyz

    x, y, z = lonlat_to_xyz(lon_deg, lat_deg)
    return np.stack([x, y, z], axis=-1).reshape(-1, 3)


def _bilinear(grid: np.ndarray, lon_deg: np.ndarray, lat_deg: np.ndarray) -> np.ndarray:
    height, width = grid.shape
    gx = (lon_deg + 180.0) / 360.0 * width - 0.5
    gy = (90.0 - lat_deg) / 180.0 * height - 0.5
    x0 = np.floor(gx).astype(np.int64)
    y0 = np.floor(gy).astype(np.int64)
    fx = gx - x0
    fy = gy - y0
    xa, xb = x0 % width, (x0 + 1) % width
    ya, yb = np.clip(y0, 0, height - 1), np.clip(y0 + 1, 0, height - 1)
    return np.asarray(
        grid[ya, xa] * (1 - fx) * (1 - fy)
        + grid[ya, xb] * fx * (1 - fy)
        + grid[yb, xa] * (1 - fx) * fy
        + grid[yb, xb] * fx * fy
    )


def _smoothstep(u: np.ndarray) -> np.ndarray:
    value = np.clip(u, 0.0, 1.0)
    return np.asarray(value * value * (3.0 - 2.0 * value))


def bounded_c1(
    field: SphericalC1Field,
    xyz: np.ndarray,
    face_min: np.ndarray,
    face_max: np.ndarray,
) -> np.ndarray:
    """C1 evaluation clipped to each face's own vertex range.

    Clough-Tocher overshoots on steep faces; without the per-face clip a
    coastal face can push a land pixel below sea level or a trench above it,
    which would move the coastline and break the 16-bit encoding range.
    """
    ids, bary = field.linear.locate(xyz)
    value = np.asarray(field.evaluate_located(ids, bary, np.shape(xyz)[:-1]), dtype=np.float64)
    ids = np.asarray(ids).reshape(-1)
    flat = value.reshape(len(ids), -1)
    clipped = np.clip(flat, face_min[ids], face_max[ids])
    return clipped.reshape(value.shape)


def _strike_from_relief(
    relief: np.ndarray, radius_km: float, *, smooth_km: float = 150.0, tensor_km: float = 300.0
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Belt strike (double-angle) and coherence from a coarse relief proxy.

    The dominant gradient direction is computed in physical kilometres with a
    cos-latitude longitude spacing; the structure tensor is then smoothed and
    decomposed.  The strike is stored as cos/sin of twice the azimuth so a
    sign flip between neighbouring cells cannot cancel during interpolation.
    """
    height, width = relief.shape
    lat = 90.0 - (np.arange(height) + 0.5) * (180.0 / height)
    dx_km = radius_km * np.radians(360.0 / width) * np.clip(np.cos(np.radians(lat)), 0.02, None)
    dy_km = radius_km * np.radians(180.0 / height)
    sigma = max(1.0, smooth_km / float(np.median(dx_km)))
    smooth = gaussian_filter(relief, sigma=sigma, mode=("nearest", "wrap"))
    gy, gx = np.gradient(smooth)
    gx = gx / dx_km[:, None]
    gy = gy / dy_km
    t_sigma = max(1.0, tensor_km / float(np.median(dx_km)))
    gxx = gaussian_filter(gx * gx, sigma=t_sigma, mode=("nearest", "wrap"))
    gyy = gaussian_filter(gy * gy, sigma=t_sigma, mode=("nearest", "wrap"))
    gxy = gaussian_filter(gx * gy, sigma=t_sigma, mode=("nearest", "wrap"))
    trace = gxx + gyy
    diff = np.hypot(gxx - gyy, 2.0 * gxy)
    coherence = np.where(trace > 1e-12, diff / np.maximum(trace, 1e-12), 0.0)
    # Principal gradient azimuth; the belt runs perpendicular to it.
    gradient_azimuth = 0.5 * np.arctan2(2.0 * gxy, gxx - gyy)
    strike = gradient_azimuth + 0.5 * np.pi
    return np.cos(2.0 * strike), np.sin(2.0 * strike), np.clip(coherence, 0.0, 1.0)


def collect_channels(
    mesh: CVTMesh, *, coast_km: np.ndarray | None = None
) -> tuple[np.ndarray, np.ndarray, bool]:
    """Cell unit vectors, the nine display channels and the climate flag.

    Cheap enough to run before the cache check: the expensive spherical C1
    build happens only when the fingerprint misses.
    """
    cells = mesh.cells
    if not cells:
        raise ValueError("cannot build a display raster from an empty mesh")
    # On-disk meshes truncate coordinates to four decimals, so re-normalise
    # before the spherical hull (which requires exact unit vectors).
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz /= np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)
    elevation = _channel([cell.elevation for cell in cells])
    relief = np.clip(_channel([cell.relief_std_m for cell in cells]), 0.0, None)
    ice = np.clip(_channel([cell.ice_thickness_m for cell in cells]), 0.0, None)
    crust = [cell.crust_type for cell in cells]
    continental = np.asarray(
        [
            1.0 if value == "continental" else 0.5 if value == "transitional" else 0.1
            for value in crust
        ],
        dtype=np.float64,
    )
    lake = np.asarray([1.0 if cell.is_lake else 0.0 for cell in cells], dtype=np.float64)
    # Authoritative land/ocean split.  The elevation sign is only a fallback for
    # meshes without water_class.  Closed below-sea basins on land carry
    # water_class "land"; they must keep the lake colour instead of the ocean
    # colour even though their bed is below the datum.
    has_land_class = any(cell.water_class == "land" for cell in cells)
    land_fraction = np.asarray(
        [
            1.0 if (cell.water_class == "land" if has_land_class else cell.elevation > 0.0) else 0.0
            for cell in cells
        ],
        dtype=np.float64,
    )
    has_climate = any(cell.temperature_C is not None for cell in cells)
    biome = _biome_rgb(cells)
    if not has_climate:
        biome = np.zeros_like(biome)
    coast = _coast_distance(cells) if coast_km is None else np.asarray(coast_km, dtype=np.float64)
    values = np.column_stack(
        [
            elevation,
            relief,
            ice,
            continental,
            lake,
            biome[:, 0],
            biome[:, 1],
            biome[:, 2],
            coast,
            land_fraction,
        ]
    )
    return xyz, values, has_climate


def mesh_fingerprint(xyz: np.ndarray, values: np.ndarray, has_climate: bool) -> str:
    """Content hash of the channel inputs, independent of the C1 build."""
    digest = hashlib.sha256()
    digest.update(np.ascontiguousarray(xyz, dtype=np.float32).tobytes())
    digest.update(np.ascontiguousarray(values, dtype=np.float32).tobytes())
    digest.update(b"climate" if has_climate else b"none")
    return digest.hexdigest()


def build_display_fields(
    mesh: CVTMesh,
    *,
    sea_level_m: float,
    radius_km: float,
    config: DisplayConfig,
    seed: int | None = None,
    channels: tuple[np.ndarray, np.ndarray, bool] | None = None,
    truth: Any | None = None,
    channel_names: tuple[str, ...] | None = None,
    mesh_fingerprint_value: str | None = None,
) -> DisplayFields:
    """Build the continuous channel field and the global detail context.

    ``channel_names`` describes the columns carried by ``channels`` (default:
    all display channels).  Truth materialization passes only the four
    elevation-related channels to avoid evaluating the colour/biome channels
    at every pixel; ``mesh_fingerprint_value`` lets it keep the fingerprint of
    the full display channels for the truth manifest.
    """
    if channels is None:
        channels = collect_channels(mesh)
    names = tuple(channel_names or CHANNEL_ORDER)
    xyz, values, has_climate = channels
    if values.shape[1] != len(names):
        raise ValueError(
            f"channel values have {values.shape[1]} columns but {len(names)} names were given"
        )
    c1 = SphericalC1Field(xyz, values)
    faces = c1.linear.faces
    face_values = values[faces]
    face_min = face_values.min(axis=1).astype(np.float32)
    face_max = face_values.max(axis=1).astype(np.float32)

    col = {name: i for i, name in enumerate(names)}
    lon_grid, lat_grid, coarse_xyz = _coarse_grid(config.coarse_width, config.coarse_height)
    coarse = bounded_c1(c1, coarse_xyz, face_min, face_max)
    coarse_relief = coarse[:, col["relief_std_m"]].reshape(
        config.coarse_height, config.coarse_width
    )
    cos2, sin2, coherence = _strike_from_relief(coarse_relief, radius_km)

    # One global normaliser and ridge offset keep every block on the same scale.
    sample = fbm_on_points(
        coarse_xyz[:, 0],
        coarse_xyz[:, 1],
        coarse_xyz[:, 2],
        int(seed if seed is not None else config.seed),
        config.detail_octaves,
        base_freq=radius_km / config.detail_wavelength_km[1],
    )
    normalizer = float(np.std(sample)) or 1.0
    ridge = (1.0 - np.abs(sample / normalizer)) ** 2
    ridge_offset = float(np.mean(ridge))

    coarse_base = coarse[:, col["elevation_m"]].reshape(config.coarse_height, config.coarse_width)
    coarse_detail = _detail(
        coarse_xyz,
        coarse[:, col["relief_std_m"]],
        coarse[:, col["continental"]],
        coarse[:, col["coast_km"]],
        coarse_base,
        sea_level_m,
        radius_km,
        config,
        seed if seed is not None else config.seed,
        normalizer,
        ridge_offset,
        cos2,
        sin2,
        coherence,
        lon_grid,
        lat_grid,
    )
    final = np.where(coarse_base > sea_level_m, coarse_base + coarse_detail, coarse_base)
    if truth is not None:
        elevation_min = float(truth.meta["elevation_min_m"])
        elevation_max = float(truth.meta["elevation_max_m"])
    else:
        elevation_min = float(np.floor((final.min() - 50.0) / 10.0) * 10.0)
        elevation_max = float(np.ceil((final.max() + 50.0) / 10.0) * 10.0)
    lut = build_adaptive_terrain_lut(elevation_min, elevation_max, sea_level_m, config.palette)

    return DisplayFields(
        c1=c1,
        face_min=face_min,
        face_max=face_max,
        config=config,
        sea_level_m=float(sea_level_m),
        radius_km=float(radius_km),
        has_climate=has_climate,
        coarse_strike_cos2=cos2,
        coarse_strike_sin2=sin2,
        coarse_coherence=coherence,
        detail_normalizer=normalizer,
        ridge_offset=ridge_offset,
        elevation_min_m=elevation_min,
        elevation_max_m=elevation_max,
        lut=lut,
        seed=int(seed if seed is not None else config.seed),
        mesh_fingerprint=mesh_fingerprint_value or mesh_fingerprint(xyz, values, has_climate),
        channel_names=names,
    )


def _detail(
    xyz: np.ndarray,
    relief: np.ndarray,
    continental: np.ndarray,
    coast_km: np.ndarray,
    base_m: np.ndarray,
    sea_level_m: float,
    radius_km: float,
    config: DisplayConfig,
    seed: int,
    normalizer: float,
    ridge_offset: float,
    strike_cos2: np.ndarray,
    strike_sin2: np.ndarray,
    coherence: np.ndarray,
    lon_deg: np.ndarray,
    lat_deg: np.ndarray,
) -> np.ndarray:
    """Physically-modulated ridge detail; zero on water and at the shoreline."""
    amplitude = (
        config.detail_strength
        * np.clip(relief, 0.0, 500.0)
        * np.clip(continental, 0.0, 1.0)
        * _smoothstep(coast_km / config.coast_taper_km)
    )
    lon_flat = np.ravel(lon_deg)
    lat_flat = np.ravel(lat_deg)
    cos2 = _bilinear(strike_cos2, lon_flat, lat_flat)
    sin2 = _bilinear(strike_sin2, lon_flat, lat_flat)
    coh = _bilinear(coherence, lon_flat, lat_flat)
    theta = 0.5 * np.arctan2(sin2, cos2)
    east = np.cross(np.array([0.0, 0.0, 1.0]), xyz)
    norm = np.linalg.norm(east, axis=1, keepdims=True)
    east = np.divide(east, norm, out=np.zeros_like(east), where=norm > 1e-9)
    north = np.cross(xyz, east)
    strike = np.cos(theta)[:, None] * east + np.sin(theta)[:, None] * north
    warp = 0.5 * fbm_on_points(
        xyz[:, 0], xyz[:, 1], xyz[:, 2], seed + 1, 1, base_freq=radius_km / 400.0
    )
    warp_km = 35.0
    warped = xyz + strike * (coh * warp * (warp_km / radius_km))[:, None]
    warped /= np.maximum(np.linalg.norm(warped, axis=1, keepdims=True), 1e-9)
    raw = fbm_on_points(
        warped[:, 0],
        warped[:, 1],
        warped[:, 2],
        seed,
        config.detail_octaves,
        base_freq=radius_km / config.detail_wavelength_km[1],
    )
    n = raw / normalizer
    ridge = (1.0 - np.abs(n)) ** 2 - ridge_offset
    detail = config.ridge_share * ridge + (1.0 - config.ridge_share) * n
    detail = amplitude * detail
    shape = np.shape(base_m)
    land = np.ravel(base_m) > sea_level_m
    detail = np.where(land, detail, 0.0)
    return np.asarray(detail).reshape(shape)


def _hillshade(
    final_m: np.ndarray,
    lat_deg: np.ndarray,
    radius_km: float,
    config: DisplayConfig,
    width: int,
    height: int,
) -> np.ndarray:
    """Latitude-aware hillshade on a halo-padded block (interior is returned)."""
    dy_m = radius_km * math.radians(180.0 / height) * 1000.0
    dx_m = (
        radius_km
        * math.radians(360.0 / width)
        * np.clip(np.cos(np.radians(lat_deg)), 0.002, None)
        * 1000.0
    )
    # The cell-mean field is smooth: a 50 km mesh cell turns a 1 km mountain
    # range into a gentle ramp, so raw slopes are about 0.1 even in mountains
    # and the shade would differ by a few percent.  Hillshade is a viewing
    # convention, and cartographic hillshade routinely exaggerates the
    # vertical scale; the factor changes contrast, not the DEM or its values.
    z_factor = config.hillshade_z_factor
    height_map = final_m
    gy = z_factor * (height_map[2:, 1:-1] - height_map[:-2, 1:-1]) / (2.0 * dy_m)
    gx = z_factor * (height_map[1:-1, 2:] - height_map[1:-1, :-2]) / (2.0 * dx_m[1:-1, None])
    shade = shade_from_gradients(
        gx, gy, config.hillshade_azimuth_deg, config.hillshade_altitude_deg
    )
    # The central difference drops one row/column per side; replicate the edge
    # so the caller keeps the block shape.
    return np.asarray(np.pad(shade, 1, mode="edge"))


def shade_and_colour(
    base_m: np.ndarray,
    final_m: np.ndarray,
    channels: np.ndarray,
    fields: DisplayFields,
    lat_rows: np.ndarray,
) -> np.ndarray:
    """Colour and shade one halo-padded block; returns the interior RGB.

    ``lat_rows`` holds one latitude per row (the hillshade spacing shrinks
    with the cosine of latitude).
    """
    config = fields.config
    width, height = config.width, config.height
    lut = fields.lut
    span = max(fields.elevation_max_m - fields.elevation_min_m, 1.0)
    sea = fields.sea_level_m

    def lut_rgb(values: np.ndarray) -> np.ndarray:
        index = np.clip(
            ((values - fields.elevation_min_m) / span * (len(lut) - 1)).astype(np.int64),
            0,
            len(lut) - 1,
        )
        return lut[index].astype(np.float32) / 255.0

    land = base_m > sea
    land_mask = channels[..., CHANNEL_ORDER.index("land_fraction")] > 0.5
    if config.style == "satellite":
        # Natural ocean depth ramp: deep abyssal navy -> mid-ocean blue -> coastal teal.
        depth_m = np.maximum(sea - base_m, 0.0)
        shallow = _smoothstep(1.0 - depth_m / 250.0)
        mid = _smoothstep(1.0 - depth_m / 2500.0)
        deep_rgb = np.asarray([0.035, 0.095, 0.21], dtype=np.float32)
        mid_rgb = np.asarray([0.06, 0.17, 0.34], dtype=np.float32)
        shelf_rgb = np.asarray([0.14, 0.39, 0.48], dtype=np.float32)
        ocean_colour = deep_rgb + (mid_rgb - deep_rgb) * mid[..., None]
        ocean_colour = ocean_colour + (shelf_rgb - ocean_colour) * shallow[..., None]

        # Natural land surface: biome reflectance + alpine bare rock + high-elevation snow.
        elev_above = np.maximum(final_m - sea, 0.0)
        if fields.has_climate:
            land_colour = channels[..., 5:8].astype(np.float32)
        else:
            bare_low = np.asarray([0.42, 0.38, 0.30], dtype=np.float32)
            bare_high = np.asarray([0.52, 0.48, 0.42], dtype=np.float32)
            land_colour = (
                bare_low + (bare_high - bare_low) * _smoothstep(elev_above / 3000.0)[..., None]
            )
        rock_rgb = np.asarray([0.46, 0.43, 0.39], dtype=np.float32)
        rock_mix = (0.55 * _smoothstep((elev_above - 2200.0) / 2000.0)).astype(np.float32)[
            ..., None
        ]
        land_colour = land_colour * (1.0 - rock_mix) + rock_rgb * rock_mix
        snow_rgb = np.asarray([0.89, 0.92, 0.95], dtype=np.float32)
        snow_mix = (0.88 * _smoothstep((elev_above - 4200.0) / 1400.0)).astype(np.float32)[
            ..., None
        ]
        land_colour = land_colour * (1.0 - snow_mix) + snow_rgb * snow_mix
        colour = np.where(land[..., None], land_colour, ocean_colour)
    else:
        colour = np.where(land[..., None], lut_rgb(final_m), lut_rgb(base_m))
        if fields.has_climate and config.biome_tint > 0:
            biome = channels[..., 5:8]
            mix = (config.biome_tint * land_mask)[..., None]
            colour = colour * (1.0 - mix) + biome * mix

    # Lakes paint last so neither the biome tint nor the ocean LUT dilutes
    # their colour; land-class lakes below the datum are still lakes.
    lake = channels[..., CHANNEL_ORDER.index("lake_fraction")] > 0.5
    lake_rgb = np.asarray([28.0, 68.0, 108.0], dtype=np.float32) / 255.0
    colour = np.where((lake & land_mask)[..., None], colour * 0.2 + lake_rgb * 0.8, colour)

    ice = _smoothstep(channels[..., CHANNEL_ORDER.index("ice_thickness_m")] / 50.0)
    ice_rgb = np.asarray([0.90, 0.94, 0.97], dtype=np.float32)
    ice_mix = (ice * config.ice_blend * land)[..., None]
    colour = colour * (1.0 - ice_mix) + ice_rgb * ice_mix

    if config.hillshade_strength > 0.0 or config.ocean_shade_strength > 0.0:
        shade = _hillshade(final_m, lat_rows, fields.radius_km, config, width, height)
        strength = np.where(land, config.hillshade_strength, config.ocean_shade_strength)
        factor = 1.0 - strength * (1.0 - shade)
        colour = np.clip(colour * factor[..., None], 0.0, 1.0)
    return np.asarray(np.clip(colour * 255.0, 0, 255).round(), dtype=np.uint8)


def _block_pixels(
    fields: DisplayFields, row: int, col: int, block_px: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Evaluate one halo-padded block: channels, base, final, lon, lat."""
    config = fields.config
    width, height = config.width, config.height
    x0, y0 = col * block_px, row * block_px
    size = block_px + 2 * HALO_PX
    xs = np.arange(x0 - HALO_PX, x0 + block_px + HALO_PX) % width
    ys = np.clip(np.arange(y0 - HALO_PX, y0 + block_px + HALO_PX), 0, height - 1)
    lon = (-180.0 + (xs + 0.5) * (360.0 / width))[None, :]
    lat = (90.0 - (ys + 0.5) * (180.0 / height))[:, None]
    lon_grid = np.broadcast_to(lon, (size, size)).copy()
    lat_grid = np.broadcast_to(lat, (size, size)).copy()
    xyz = _lonlat_to_xyz(lon_grid, lat_grid)
    # Evaluate in row strips: the C1 patch evaluation materialises per-query
    # (faces x 3 x channels) arrays, which would need ~2.5 GiB for a whole
    # 2052x2052 block.
    channels = np.empty((size, size, len(CHANNEL_ORDER)), dtype=np.float64)
    for start in range(0, size, STRIP_PX):
        stop = min(start + STRIP_PX, size)
        strip = xyz[start * size : stop * size]
        channels[start:stop] = bounded_c1(
            fields.c1, strip, fields.face_min, fields.face_max
        ).reshape(stop - start, size, len(CHANNEL_ORDER))
    base = channels[..., CHANNEL_ORDER.index("elevation_m")]
    detail = _detail(
        xyz,
        channels[..., CHANNEL_ORDER.index("relief_std_m")].reshape(-1),
        channels[..., CHANNEL_ORDER.index("continental")].reshape(-1),
        channels[..., CHANNEL_ORDER.index("coast_km")].reshape(-1),
        base.reshape(-1),
        fields.sea_level_m,
        fields.radius_km,
        config,
        fields.seed,
        fields.detail_normalizer,
        fields.ridge_offset,
        fields.coarse_strike_cos2,
        fields.coarse_strike_sin2,
        fields.coarse_coherence,
        lon_grid.reshape(-1),
        lat_grid.reshape(-1),
    ).reshape(size, size)
    land = base > fields.sea_level_m
    final = np.where(land, np.maximum(base + detail, fields.sea_level_m + 1.0), base)
    return channels, base, final, lon_grid, lat_grid


def _encode_dem(values: np.ndarray, fields: DisplayFields) -> np.ndarray:
    span = max(fields.elevation_max_m - fields.elevation_min_m, 1.0)
    scaled = np.clip((values - fields.elevation_min_m) / span * 65_535.0, 0.0, 65_535.0).round()
    return scaled.astype(np.uint16)


def _render_block(
    task: tuple[int, int, int, str],
) -> tuple[int, int, np.ndarray, np.ndarray, np.ndarray]:
    row, col, block_px, out_dir = task
    fields = _WORKER_FIELDS
    if fields is None:  # pragma: no cover - initializer always runs
        raise RuntimeError("display worker was not initialised")
    config = fields.config
    width, height = config.width, config.height
    x0 = col * block_px
    xs = np.arange(x0 - HALO_PX, x0 + block_px + HALO_PX) % width
    lon = (-180.0 + (xs + 0.5) * (360.0 / width))[None, :]
    padded_cols = block_px + 2 * HALO_PX
    # Render the whole pipeline in row strips.  A full 2052x2052 block would
    # hold ~340 MB of detail arrays per worker on top of the C1 evaluation;
    # eight such workers exhaust system memory.  Each strip carries its own
    # 2 px halo, so shading and the noise stay continuous across strips.
    rgb = np.empty((block_px, block_px, 3), dtype=np.uint8)
    dem = np.empty((block_px, block_px), dtype=np.uint16)
    for start in range(0, block_px, STRIP_PX):
        stop = min(start + STRIP_PX, block_px)
        rows = stop - start
        ys = np.clip(
            np.arange(row * block_px + start - HALO_PX, row * block_px + stop + HALO_PX),
            0,
            height - 1,
        )
        lat = (90.0 - (ys + 0.5) * (180.0 / height))[:, None]
        height_px = rows + 2 * HALO_PX
        lon_grid = np.broadcast_to(lon, (height_px, padded_cols)).copy()
        lat_grid = np.broadcast_to(lat, (height_px, padded_cols)).copy()
        xyz = _lonlat_to_xyz(lon_grid, lat_grid)
        channels = bounded_c1(fields.c1, xyz, fields.face_min, fields.face_max).reshape(
            height_px, padded_cols, len(CHANNEL_ORDER)
        )
        base = channels[..., CHANNEL_ORDER.index("elevation_m")]
        truth_values = _sample_worker_truth(lon_grid, lat_grid)
        if truth_values is not None:
            base = truth_values
            final = base
        else:
            detail = _detail(
                xyz,
                channels[..., CHANNEL_ORDER.index("relief_std_m")].reshape(-1),
                channels[..., CHANNEL_ORDER.index("continental")].reshape(-1),
                channels[..., CHANNEL_ORDER.index("coast_km")].reshape(-1),
                base.reshape(-1),
                fields.sea_level_m,
                fields.radius_km,
                config,
                fields.seed,
                fields.detail_normalizer,
                fields.ridge_offset,
                fields.coarse_strike_cos2,
                fields.coarse_strike_sin2,
                fields.coarse_coherence,
                lon_grid.reshape(-1),
                lat_grid.reshape(-1),
            ).reshape(height_px, padded_cols)
            land = base > fields.sea_level_m
            final = np.where(land, np.maximum(base + detail, fields.sea_level_m + 1.0), base)
        shaded = shade_and_colour(base, final, channels, fields, lat[:, 0])
        interior = (
            slice(HALO_PX, HALO_PX + rows),
            slice(HALO_PX, HALO_PX + block_px),
        )
        rgb[start:stop] = shaded[interior]
        dem[start:stop] = _encode_dem(final[interior], fields)
    from PIL import Image

    tile_dir = Path(out_dir) / "tiles" / f"z{fields.config.full_level}"
    tile_dir.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgb, "RGB").save(
        tile_dir / f"{row}_{col}.jpg", quality=fields.config.jpeg_quality, optimize=False
    )
    down = (
        rgb.reshape(block_px // 2, 2, block_px // 2, 2, 3)
        .mean(axis=(1, 3))
        .round()
        .astype(np.uint8)
    )
    return row, col, rgb, dem, down


def elevation_block(fields: DisplayFields, row: int, col: int, block_px: int) -> np.ndarray:
    """Quantized elevation of one display block, without colour or shading.

    The terrain truth materializer uses the same C1 channels, strike frame and
    detail as the viewing raster, so its elevation and the display DEM cannot
    drift apart.  Called in worker processes.
    """
    config = fields.config
    width, height = config.width, config.height
    channel_names = fields.channel_names
    idx = {name: i for i, name in enumerate(channel_names)}
    n_channels = len(channel_names)
    x0 = col * block_px
    xs = np.arange(x0 - HALO_PX, x0 + block_px + HALO_PX) % width
    lon = (-180.0 + (xs + 0.5) * (360.0 / width))[None, :]
    padded_cols = block_px + 2 * HALO_PX
    dem = np.empty((block_px, block_px), dtype=np.uint16)
    for start in range(0, block_px, STRIP_PX):
        stop = min(start + STRIP_PX, block_px)
        rows = stop - start
        ys = np.clip(
            np.arange(row * block_px + start - HALO_PX, row * block_px + stop + HALO_PX),
            0,
            height - 1,
        )
        lat = (90.0 - (ys + 0.5) * (180.0 / height))[:, None]
        height_px = rows + 2 * HALO_PX
        lon_grid = np.broadcast_to(lon, (height_px, padded_cols)).copy()
        lat_grid = np.broadcast_to(lat, (height_px, padded_cols)).copy()
        xyz = _lonlat_to_xyz(lon_grid, lat_grid)
        channels = bounded_c1(fields.c1, xyz, fields.face_min, fields.face_max).reshape(
            height_px, padded_cols, n_channels
        )
        base = channels[..., idx["elevation_m"]]
        truth_values = _sample_worker_truth(lon_grid, lat_grid)
        if truth_values is not None:
            base = truth_values
            final = base
        else:
            detail = _detail(
                xyz,
                channels[..., idx["relief_std_m"]].reshape(-1),
                channels[..., idx["continental"]].reshape(-1),
                channels[..., idx["coast_km"]].reshape(-1),
                base.reshape(-1),
                fields.sea_level_m,
                fields.radius_km,
                config,
                fields.seed,
                fields.detail_normalizer,
                fields.ridge_offset,
                fields.coarse_strike_cos2,
                fields.coarse_strike_sin2,
                fields.coarse_coherence,
                lon_grid.reshape(-1),
                lat_grid.reshape(-1),
            ).reshape(height_px, padded_cols)
            land = base > fields.sea_level_m
            final = np.where(land, np.maximum(base + detail, fields.sea_level_m + 1.0), base)
        interior = (
            slice(HALO_PX, HALO_PX + rows),
            slice(HALO_PX, HALO_PX + block_px),
        )
        dem[start:stop] = _encode_dem(final[interior], fields)
    return dem


_WORKER_FIELDS: DisplayFields | None = None
_WORKER_TRUTH: object | None = None


def _sample_worker_truth(lon_grid: np.ndarray, lat_grid: np.ndarray) -> np.ndarray | None:
    """Truth elevation for a strip, or None when this render is mesh-derived."""
    truth = _WORKER_TRUTH
    if truth is None:
        return None
    shape = lon_grid.shape
    values = truth.sample(lon_grid.reshape(-1), lat_grid.reshape(-1))  # type: ignore[attr-defined]
    return np.asarray(values).reshape(shape)


def _write_worker_inputs(
    fields: DisplayFields, directory: Path, *, truth_path: str | None = None
) -> tuple[Path, Path]:
    """Serialise the channel inputs instead of pickling the whole C1 field.

    Eight workers each pickling a few-hundred-MB field over the Windows spawn
    pipe exhausts memory; a shared npz lets each worker rebuild its own field
    (the arrays are page-cache shared) at a few seconds of CPU.
    """
    arrays = directory / ".display-inputs.npz"
    meta = directory / ".display-inputs.json"
    np.savez(
        arrays,
        xyz=np.asarray(fields.c1.linear.points, dtype=np.float32),
        values=np.asarray(fields.c1.linear.values, dtype=np.float32),
        strike_cos2=fields.coarse_strike_cos2,
        strike_sin2=fields.coarse_strike_sin2,
        coherence=fields.coarse_coherence,
        lut=fields.lut,
    )
    payload = {
        "config": asdict(fields.config),
        "sea_level_m": fields.sea_level_m,
        "radius_km": fields.radius_km,
        "has_climate": fields.has_climate,
        "detail_normalizer": fields.detail_normalizer,
        "ridge_offset": fields.ridge_offset,
        "elevation_min_m": fields.elevation_min_m,
        "elevation_max_m": fields.elevation_max_m,
        "seed": fields.seed,
        "mesh_fingerprint": fields.mesh_fingerprint,
        "channel_names": list(fields.channel_names),
        "truth_path": truth_path,
    }
    meta.write_text(json.dumps(payload, sort_keys=True), encoding="utf-8")
    return arrays, meta


def _init_worker(arrays_path: str, meta_path: str) -> None:
    global _WORKER_FIELDS, _WORKER_TRUTH
    payload = json.loads(Path(meta_path).read_text(encoding="utf-8"))
    truth_path = payload.pop("truth_path", None)
    _WORKER_TRUTH = None
    if truth_path is not None:
        from .terrain_truth import read_truth

        _WORKER_TRUTH = read_truth(Path(truth_path).parent.parent)
    config_payload = payload.pop("config")
    config = DisplayConfig(**config_payload)
    with np.load(arrays_path) as data:
        xyz = np.asarray(data["xyz"], dtype=np.float64)
        values = np.asarray(data["values"], dtype=np.float64)
        strike_cos2 = np.asarray(data["strike_cos2"])
        strike_sin2 = np.asarray(data["strike_sin2"])
        coherence = np.asarray(data["coherence"])
        lut = np.asarray(data["lut"])
    c1 = SphericalC1Field(xyz, values)
    faces = c1.linear.faces
    face_values = values[faces]
    _WORKER_FIELDS = DisplayFields(
        c1=c1,
        face_min=face_values.min(axis=1).astype(np.float32),
        face_max=face_values.max(axis=1).astype(np.float32),
        config=config,
        sea_level_m=float(payload["sea_level_m"]),
        radius_km=float(payload["radius_km"]),
        has_climate=bool(payload["has_climate"]),
        coarse_strike_cos2=strike_cos2,
        coarse_strike_sin2=strike_sin2,
        coarse_coherence=coherence,
        detail_normalizer=float(payload["detail_normalizer"]),
        ridge_offset=float(payload["ridge_offset"]),
        elevation_min_m=float(payload["elevation_min_m"]),
        elevation_max_m=float(payload["elevation_max_m"]),
        lut=lut,
        seed=int(payload["seed"]),
        mesh_fingerprint=str(payload["mesh_fingerprint"]),
        channel_names=tuple(payload.get("channel_names") or CHANNEL_ORDER),
    )


def _palette_version() -> str:
    path = Path(palettes.__file__).with_name("palettes.json")
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()[:16]
    except OSError:
        return "missing"


def _module_digest() -> str:
    digest = hashlib.sha256()
    for module in (spherical_terrain, noise_kernels, palettes):
        path = Path(module.__file__ or "")
        digest.update(path.read_bytes() if path.is_file() else b"")
    return digest.hexdigest()[:16]


def _config_fingerprint(config: DisplayConfig, levels: Sequence[int]) -> str:
    payload = {
        "config": asdict(config),
        "levels": list(levels),
        "palette_version": _palette_version(),
        "module_digest": _module_digest(),
        "version": VERSION,
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def _fingerprint(mesh_fingerprint: str, config_fingerprint: str) -> str:
    return hashlib.sha256(f"{mesh_fingerprint}|{config_fingerprint}".encode()).hexdigest()


def _display_meta(
    fields: DisplayFields, config_fingerprint: str, levels: Sequence[int], workers: int
) -> dict[str, Any]:
    config = fields.config
    pyramid = {
        str(level): {
            "width": config.level_size(level)[0],
            "height": config.level_size(level)[1],
            "cols": config.level_tiles(level)[0],
            "rows": config.level_tiles(level)[1],
        }
        for level in range(0, config.full_level + 1)
    }
    return {
        "version": VERSION,
        "generator": GENERATOR,
        "width": config.width,
        "height": config.height,
        "block_px": config.block_px,
        "workers": workers,
        "full_level": config.full_level,
        "levels": pyramid,
        "written_levels": sorted({*levels, config.full_level}),
        "tiles": "tiles/z{z}/{row}_{col}.jpg",
        "elevation_min_m": fields.elevation_min_m,
        "elevation_max_m": fields.elevation_max_m,
        "sea_level_m": fields.sea_level_m,
        "radius_km": fields.radius_km,
        "palette": config.palette,
        "palette_version": _palette_version(),
        "style": config.style,
        "seed": fields.seed,
        "mesh_fingerprint": fields.mesh_fingerprint,
        "climate_fingerprint": "present" if fields.has_climate else "none",
        "fingerprint": _fingerprint(fields.mesh_fingerprint, config_fingerprint),
        "colour": {"file": COLOUR_FILENAME, "media_type": "image/jpeg"},
        "dem": {"file": DEM_FILENAME, "media_type": "image/tiff", "dtype": "uint16"},
        "detail": {
            "wavelength_km": list(config.detail_wavelength_km),
            "strength": config.detail_strength,
            "ridge_share": config.ridge_share,
        },
        "hillshade": {
            "azimuth_deg": config.hillshade_azimuth_deg,
            "altitude_deg": config.hillshade_altitude_deg,
            "strength": config.hillshade_strength,
            "ocean_strength": config.ocean_shade_strength,
            "z_factor": config.hillshade_z_factor,
        },
        "biome_tint": config.biome_tint,
    }


def _cache_path(out_dir: Path) -> Path:
    return out_dir.parent / CACHE_RECORD


def _cache_hit(out_dir: Path, fingerprint: str) -> dict[str, Any] | None:
    record_path = _cache_path(out_dir)
    try:
        record = json.loads(record_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if record.get("fingerprint") != fingerprint:
        return None
    for relative in record.get("files", []):
        if not (out_dir.parent / relative).is_file():
            return None
    try:
        loaded: dict[str, Any] = json.loads((out_dir / META_FILENAME).read_text(encoding="utf-8"))
        return loaded
    except (OSError, ValueError):
        return None


def _write_cache(out_dir: Path, fingerprint: str, files: list[str]) -> None:
    record = {"fingerprint": fingerprint, "files": files}
    target = _cache_path(out_dir)
    temp = target.with_suffix(".tmp")
    temp.write_text(json.dumps(record, sort_keys=True), encoding="utf-8")
    temp.replace(target)


def _plan_pool(task_count: int, requested: int | None, config: DisplayConfig) -> int:
    """Workers that fit both the CPU budget and the memory free right now.

    A worker rebuilds its own C1 field and holds a few strip-sized arrays; the
    parent holds the colour, DEM and half-resolution buffers.  The plan uses at
    most half of the memory that is actually free, so a machine already running
    a browser or another build sheds workers instead of failing mid-render.
    """
    limit = min(task_count, requested if requested is not None else cpu_quota())
    available = available_memory_bytes()
    if available is not None:
        parent = config.width * config.height * 6 + 256 * 2**20
        budget = max(0.0, available * MEMORY_FRACTION - parent)
        limit = min(limit, max(1, int(budget // WORKER_BYTES)))
    return max(1, limit)


def generate_display_raster(
    mesh: CVTMesh,
    config: DisplayConfig,
    out_dir: Path,
    *,
    levels: Sequence[int] = (0, 1, 2),
    workers: int | None = None,
    force: bool = False,
    sea_level_m: float | None = None,
    radius_km: float | None = None,
    truth: Any | None = None,
    on_progress: Any | None = None,
    on_stage: Any | None = None,
) -> dict[str, Any]:
    """Generate the display raster, reusing a cached result when current."""

    def _stage(name: str) -> None:
        if on_stage is not None:
            on_stage(name)

    config.validate()
    block_px = config.block_px
    sea = float(sea_level_m if sea_level_m is not None else 0.0)
    radius = float(radius_km if radius_km is not None else 6371.0)
    _stage("channels")
    channels = collect_channels(mesh)
    mesh_fp = mesh_fingerprint(*channels)
    config_fp = _config_fingerprint(config, levels)
    truth_fp = None if truth is None else str(truth.meta.get("sha256", ""))
    fingerprint = _fingerprint(f"{mesh_fp}|{truth_fp or ''}", config_fp)
    out_dir = Path(out_dir)
    if not force:
        _stage("cache")
        cached = _cache_hit(out_dir, fingerprint)
        if cached is not None:
            _stage("cache-hit")
            return cached
    _stage("fields")
    fields = build_display_fields(
        mesh,
        sea_level_m=sea,
        radius_km=radius,
        config=config,
        seed=config.seed,
        channels=channels,
        truth=truth,
    )
    out_dir.mkdir(parents=True, exist_ok=True)
    if (out_dir / "tiles").exists():
        import shutil

        shutil.rmtree(out_dir / "tiles")

    cols = config.width // block_px
    rows = config.height // block_px
    tasks = [(row, col, block_px, str(out_dir)) for row in range(rows) for col in range(cols)]
    _stage("workers")
    pool_size = _plan_pool(len(tasks), workers, config)

    full_rgb = np.empty((config.height, config.width, 3), dtype=np.uint8)
    full_dem = np.empty((config.height, config.width), dtype=np.uint16)
    down_rgb = np.empty((config.height // 2, config.width // 2, 3), dtype=np.uint8)
    truth_path = None if truth is None else str(Path(out_dir).parent / "terrain" / "truth.tif")
    _stage("blocks")
    arrays_path, meta_path = _write_worker_inputs(fields, out_dir, truth_path=truth_path)
    attempt = pool_size
    try:
        while True:
            try:
                with ProcessPoolExecutor(
                    max_workers=attempt,
                    mp_context=multiprocessing.get_context("spawn"),
                    initializer=_init_worker,
                    initargs=(str(arrays_path), str(meta_path)),
                ) as pool:
                    futures = {pool.submit(_render_block, task): task for task in tasks}
                    for completed, future in enumerate(as_completed(futures), start=1):
                        row, col, rgb, dem, down = future.result()
                        if on_progress is not None:
                            on_progress(completed, len(tasks))
                        y, x = row * block_px, col * block_px
                        full_rgb[y : y + block_px, x : x + block_px] = rgb
                        full_dem[y : y + block_px, x : x + block_px] = dem
                        step = block_px // 2
                        down_rgb[y // 2 : y // 2 + step, x // 2 : x // 2 + step] = down
                break
            except (MemoryError, BrokenProcessPool):
                # Another application may take memory between planning and the
                # first blocks.  Halve the pool and rerun; tiles are overwritten
                # deterministically, so a retry costs time but not correctness.
                if attempt <= 1:
                    raise
                attempt = max(1, attempt // 2)
    finally:
        arrays_path.unlink(missing_ok=True)
        meta_path.unlink(missing_ok=True)

    _stage("assemble")
    from PIL import Image

    Image.fromarray(full_rgb, "RGB").save(
        out_dir / COLOUR_FILENAME, quality=config.jpeg_quality, optimize=False
    )
    import tifffile

    tifffile.imwrite(
        out_dir / DEM_FILENAME,
        full_dem,
        bigtiff=True,
        tile=(512, 512),
        compression="deflate",
        photometric="minisblack",
    )
    current = down_rgb
    requested = set(levels)
    for level in range(config.full_level - 1, -1, -1):
        if level in requested:
            level_dir = out_dir / "tiles" / f"z{level}"
            level_dir.mkdir(parents=True, exist_ok=True)
            for tile_row in range(config.level_tiles(level)[1]):
                for tile_col in range(config.level_tiles(level)[0]):
                    y, x = tile_row * block_px, tile_col * block_px
                    tile = current[y : y + block_px, x : x + block_px]
                    Image.fromarray(tile, "RGB").save(
                        level_dir / f"{tile_row}_{tile_col}.jpg",
                        quality=config.jpeg_quality,
                        optimize=False,
                    )
        if level:
            next_width, next_height = config.level_size(level - 1)
            current = (
                current.reshape(next_height, 2, next_width, 2, 3)
                .mean(axis=(1, 3))
                .round()
                .astype(np.uint8)
            )

    meta = _display_meta(fields, config_fp, levels, attempt)
    if truth is not None:
        meta["truth_hash"] = truth.meta.get("sha256")
        meta["terrain_source"] = "truth"
    (out_dir / META_FILENAME).write_text(json.dumps(meta, indent=2), encoding="utf-8")
    files = [
        f"{DISPLAY_DIR}/{COLOUR_FILENAME}",
        f"{DISPLAY_DIR}/{DEM_FILENAME}",
        f"{DISPLAY_DIR}/{META_FILENAME}",
    ]
    for level in sorted({*levels, config.full_level}):
        cols_l, rows_l = config.level_tiles(level)
        files.extend(
            f"{DISPLAY_DIR}/tiles/z{level}/{r}_{c}.jpg"
            for r in range(rows_l)
            for c in range(cols_l)
        )
    _write_cache(out_dir, fingerprint, files)
    return meta


def read_display_meta(planet_dir: Path) -> dict[str, Any] | None:
    """Read the display metadata of a planet map directory, if present."""
    try:
        loaded: dict[str, Any] = json.loads(
            (planet_dir / DISPLAY_DIR / META_FILENAME).read_text(encoding="utf-8")
        )
        return loaded
    except (OSError, ValueError):
        return None
