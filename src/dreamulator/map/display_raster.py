"""Elevation truth and satellite surface-colour core.

The engine's exchange raster is a 4096x2048 nearest-cell sampling of the CVT
mesh: every cell becomes a flat patch of about 42 pixels.  That is correct for
data exchange but it is not the terrain authority.  This module builds the
continuous channel field (C1-interpolated base channels plus physically
modulated detail in the 25-150 km band) and evaluates it in bounded blocks.
``terrain_truth.materialize_truth`` consumes that machinery to write the 8K
16-bit elevation truth; the 4K ``elevation.png`` plus ``map.yaml`` width/height
stay the exchange contract.

``satellite_surface_colour`` is the per-pixel satellite reflectance formula
shared with the TypeScript surface composer
(``frontend/src/viewers/map/surfaceComposer.ts``); the browser composes the
viewing picture from the truth and this formula, pinned by
``tests/test_map/test_surface_composer_parity.py``.  Fields are evaluated from
global unit-sphere coordinates in row strips so block boundaries never show and
memory stays bounded.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy.ndimage import gaussian_filter

from dreamulator.map.grid_columns import cell_column
from dreamulator.map.noise_kernels import PERLIN_ABS_BOUND, fbm_on_points
from dreamulator.map.palettes import (
    build_adaptive_terrain_lut,
    satellite_reflectance,
    whittaker_colors,
)
from dreamulator.map.spherical_terrain import SphericalC1Field
from dreamulator.utils.resources import MEMORY_FRACTION, available_memory_bytes, cpu_quota

if TYPE_CHECKING:
    from collections.abc import Sequence

    from dreamulator.map.models import SurfaceGrid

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
    """Geometry, detail and colour knobs of the surface core (fingerprinted)."""

    width: int = DEFAULT_WIDTH
    height: int = DEFAULT_HEIGHT
    block_px: int = BLOCK_PX
    coarse_width: int = COARSE_WIDTH
    coarse_height: int = COARSE_HEIGHT
    seed: int = 0
    style: str = "satellite"
    palette: str = "adaptive_terrain"
    detail_strength: float = 0.45
    detail_wavelength_km: tuple[float, float] = (25.0, 150.0)
    detail_octaves: int = 3
    ridge_share: float = 0.0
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
    material_surface: bool = False


def _hex_rgb(value: str) -> tuple[float, float, float]:
    text = value.lstrip("#")
    return tuple(int(text[i : i + 2], 16) / 255.0 for i in (0, 2, 4))  # type: ignore[return-value]


def _channel(cells: Sequence[Any], name: str, default: float = 0.0) -> np.ndarray:
    values = cell_column(cells, name)
    return np.where(np.isnan(values), default, values)


def _coast_distance(cells: Sequence[Any]) -> np.ndarray:
    return _channel(cells, "distance_to_coast_km", 1.0e6)


#: Natural low-saturation surface reflectance colours (NASA Blue Marble style)
#: for the satellite imagery display raster.  Single source: palettes.json
#: ``categorical.satellite_reflectance``, shared with the TS surface composer.
# Read per call so settings saves take effect without a server restart.


def _biome_rgb(cells: Sequence[Any]) -> np.ndarray:
    reflectance = satellite_reflectance()
    whittaker = {key: _hex_rgb(value) for key, value in whittaker_colors().items()}
    fallback = (0.44, 0.40, 0.32)
    values = np.zeros((len(cells), 3), dtype=np.float64)
    for index, cell in enumerate(cells):
        name = cell.biome or ""
        if name in reflectance:
            values[index] = reflectance[name]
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
    mesh: SurfaceGrid, *, coast_km: np.ndarray | None = None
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
    xyz = np.array(mesh.cell_xyz, dtype=np.float64, copy=True)
    xyz /= np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)
    elevation = cell_column(cells, "elevation")
    relief = np.clip(_channel(cells, "relief_std_m"), 0.0, None)
    ice = np.clip(_channel(cells, "ice_thickness_m"), 0.0, None)
    crust = cell_column(cells, "crust_type", object)
    continental = np.where(crust == "continental", 1.0, np.where(crust == "transitional", 0.5, 0.1))
    lake = cell_column(cells, "is_lake")
    # Authoritative land/ocean split.  The elevation sign is only a fallback for
    # meshes without water_class.  Closed below-sea basins on land carry
    # water_class "land"; they must keep the lake colour instead of the ocean
    # colour even though their bed is below the datum.
    land = cell_column(cells, "water_class", object) == "land"
    land_fraction = (land if land.any() else elevation > 0.0).astype(float)
    has_climate = bool(np.any(~np.isnan(cell_column(cells, "temperature_C"))))
    biome = _biome_rgb(cells) if has_climate else np.zeros((len(cells), 3))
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


def _detail_amplitude(
    relief: np.ndarray, continental: np.ndarray, coast_km: np.ndarray, config: DisplayConfig
) -> np.ndarray:
    return np.asarray(
        config.detail_strength
        * np.clip(relief, 0.0, 500.0)
        * np.clip(continental, 0.0, 1.0)
        * _smoothstep(coast_km / config.coast_taper_km)
    )


def build_display_fields(
    mesh: SurfaceGrid,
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
    from .models import CubeWorkGrid

    material_surface = isinstance(mesh, CubeWorkGrid)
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
    _, _, coarse_xyz = _coarse_grid(config.coarse_width, config.coarse_height)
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
    ridge_offset = 0.0
    if config.ridge_share:
        ridge_offset = float(np.mean((1.0 - np.abs(sample / normalizer)) ** 2))

    if truth is not None:
        elevation_min = float(truth.meta["elevation_min_m"])
        elevation_max = float(truth.meta["elevation_max_m"])
    else:
        upper = face_max[:, col["elevation_m"]].astype(np.float64)
        amplitude = _detail_amplitude(
            face_max[:, col["relief_std_m"]].astype(np.float64),
            face_max[:, col["continental"]].astype(np.float64),
            face_max[:, col["coast_km"]].astype(np.float64),
            config,
        )
        noise_bound = PERLIN_ABS_BOUND / normalizer
        if config.ridge_share:
            ridge_bound = max(1.0, (1.0 - noise_bound) ** 2) - ridge_offset
            noise_bound += config.ridge_share * (ridge_bound - noise_bound)
        lower = min(float(face_min[:, col["elevation_m"]].min()), sea_level_m)
        if material_surface:
            minimum = np.maximum(face_min[:, col["elevation_m"]], sea_level_m)
            trough = np.where(upper > sea_level_m, minimum - amplitude * noise_bound, minimum)
            lower = min(lower, float(trough.min()))
        upper = np.where(
            upper > sea_level_m, np.maximum(upper + amplitude * noise_bound, sea_level_m + 1), upper
        )
        elevation_min = float(np.floor((lower - 50.0) / 10.0) * 10.0)
        elevation_max = float(np.ceil((upper.max() + 50.0) / 10.0) * 10.0)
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
        material_surface=material_surface,
    )


def axial_displacement_xyz(
    xyz: np.ndarray,
    vectors: np.ndarray,
    cos2: np.ndarray,
    sin2: np.ndarray,
) -> np.ndarray:
    """Project vectors onto unoriented raster strikes on the Y-north unit sphere.

    The double angle is measured from increasing column to increasing row
    (east to south). Its magnitude attenuates the projection when interpolated
    axes cancel. The pole itself has no raster east and receives no displacement.
    """
    east = np.cross(xyz, [0.0, 1.0, 0.0])
    length = np.linalg.norm(east, axis=1, keepdims=True)
    np.divide(east, length, out=east, where=length > 0)
    south = np.cross(xyz, east)
    right = np.sum(vectors * east, axis=1)
    down = np.sum(vectors * south, axis=1)
    strength = np.hypot(cos2, sin2)
    along_east = (strength + cos2) * right + sin2 * down
    along_south = sin2 * right + (strength - cos2) * down
    return np.asarray(0.5 * (along_east[:, None] * east + along_south[:, None] * south))


def _detail_warp(
    xyz: np.ndarray,
    cos2: np.ndarray,
    sin2: np.ndarray,
    coh: np.ndarray,
    radius_km: float,
    seed: int,
) -> np.ndarray:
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
    return np.asarray(warped)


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
    """Relief-modulated terrain detail; zero on water and at the shoreline."""
    amplitude = _detail_amplitude(relief, continental, coast_km, config)
    lon_flat = np.ravel(lon_deg)
    lat_flat = np.ravel(lat_deg)
    cos2 = _bilinear(strike_cos2, lon_flat, lat_flat)
    sin2 = _bilinear(strike_sin2, lon_flat, lat_flat)
    coh = _bilinear(coherence, lon_flat, lat_flat)
    warped = _detail_warp(xyz, cos2, sin2, coh, radius_km, seed)
    raw = fbm_on_points(
        warped[:, 0],
        warped[:, 1],
        warped[:, 2],
        seed,
        config.detail_octaves,
        base_freq=radius_km / config.detail_wavelength_km[1],
    )
    n = raw / normalizer
    if config.ridge_share:
        ridge = (1.0 - np.abs(n)) ** 2 - ridge_offset
        n = config.ridge_share * ridge + (1.0 - config.ridge_share) * n
    detail = amplitude * n
    shape = np.shape(base_m)
    land = np.ravel(base_m) > sea_level_m
    detail = np.where(land, detail, 0.0)
    return np.asarray(detail).reshape(shape)


def satellite_surface_colour(
    base_m: np.ndarray,
    final_m: np.ndarray,
    land_mask: np.ndarray,
    lake: np.ndarray,
    ice_thickness_m: np.ndarray,
    biome_rgb: np.ndarray | None,
    sea_level_m: float,
    ice_blend: float,
) -> np.ndarray:
    """Satellite-style surface reflectance colour, float RGB in [0, 1].

    Pure per-pixel formula shared with the TypeScript surface composer
    (``frontend/src/viewers/map/surfaceComposer.ts``); parity is pinned by
    ``tests/test_map/test_surface_composer_parity.py``.  Hillshade is applied by
    the caller afterwards, exactly as the block renderer does.  ``biome_rgb``
    is the per-pixel biome reflectance (None when the world has no climate).
    """
    land = base_m > sea_level_m
    # Natural ocean depth ramp: deep abyssal navy -> mid-ocean blue -> coastal teal.
    depth_m = np.maximum(sea_level_m - base_m, 0.0)
    shallow = _smoothstep(1.0 - depth_m / 250.0)
    mid = _smoothstep(1.0 - depth_m / 2500.0)
    deep_rgb = np.asarray([0.035, 0.095, 0.21], dtype=np.float32)
    mid_rgb = np.asarray([0.06, 0.17, 0.34], dtype=np.float32)
    shelf_rgb = np.asarray([0.14, 0.39, 0.48], dtype=np.float32)
    ocean_colour = deep_rgb + (mid_rgb - deep_rgb) * mid[..., None]
    ocean_colour = ocean_colour + (shelf_rgb - ocean_colour) * shallow[..., None]

    # Natural land surface: biome reflectance + alpine bare rock + high-elevation snow.
    elev_above = np.maximum(final_m - sea_level_m, 0.0)
    if biome_rgb is not None:
        land_colour = biome_rgb.astype(np.float32)
    else:
        bare_low = np.asarray([0.42, 0.38, 0.30], dtype=np.float32)
        bare_high = np.asarray([0.52, 0.48, 0.42], dtype=np.float32)
        land_colour = (
            bare_low + (bare_high - bare_low) * _smoothstep(elev_above / 3000.0)[..., None]
        )
    rock_rgb = np.asarray([0.46, 0.43, 0.39], dtype=np.float32)
    rock_mix = (0.55 * _smoothstep((elev_above - 2200.0) / 2000.0)).astype(np.float32)[..., None]
    land_colour = land_colour * (1.0 - rock_mix) + rock_rgb * rock_mix
    snow_rgb = np.asarray([0.89, 0.92, 0.95], dtype=np.float32)
    snow_mix = (0.88 * _smoothstep((elev_above - 4200.0) / 1400.0)).astype(np.float32)[..., None]
    land_colour = land_colour * (1.0 - snow_mix) + snow_rgb * snow_mix
    colour = np.where(land[..., None], land_colour, ocean_colour)

    # Lakes paint last so neither the biome tint nor the ocean LUT dilutes their
    # colour; land-class lakes below the datum are still lakes.
    lake_rgb = np.asarray([28.0, 68.0, 108.0], dtype=np.float32) / 255.0
    colour = np.where((lake & land_mask)[..., None], colour * 0.2 + lake_rgb * 0.8, colour)
    ice = _smoothstep(ice_thickness_m / 50.0)
    ice_rgb = np.asarray([0.90, 0.94, 0.97], dtype=np.float32)
    ice_mix = (ice * ice_blend * land)[..., None]
    return np.asarray(colour * (1.0 - ice_mix) + ice_rgb * ice_mix, dtype=np.float32)


def _encode_dem(values: np.ndarray, fields: DisplayFields) -> np.ndarray:
    span = max(fields.elevation_max_m - fields.elevation_min_m, 1.0)
    scaled = np.clip((values - fields.elevation_min_m) / span * 65_535.0, 0.0, 65_535.0).round()
    return scaled.astype(np.uint16)


def elevation_block(
    fields: DisplayFields,
    row: int,
    col: int,
    block_px: int,
    *,
    face: int = 0,
    cube_size: int | None = None,
) -> np.ndarray:
    """Quantized elevation of one truth block, without colour or shading.

    The terrain truth materializer and the surface composer sample one identical
    C1 channel field, strike frame and deterministic detail, so the truth and the
    composed picture cannot drift apart.  Called in worker processes.
    """
    config = fields.config
    width, height = (cube_size, cube_size) if cube_size else (config.width, config.height)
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
        if cube_size:
            from .cube_grid import direction, to_engine_xyz

            vectors = direction(
                face, (xs[None, :] + 0.5) / cube_size, (ys[:, None] + 0.5) / cube_size
            )
            xyz = to_engine_xyz(vectors).reshape(-1, 3)
            lon_grid = np.degrees(np.arctan2(vectors[..., 1], vectors[..., 0]))
            lat_grid = np.degrees(np.arcsin(vectors[..., 2]))
        else:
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
            final = base + detail
            if not fields.material_surface:
                land = base > fields.sea_level_m
                final = np.where(land, np.maximum(final, fields.sea_level_m + 1.0), base)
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
        "material_surface": fields.material_surface,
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
        material_surface=bool(payload.get("material_surface", False)),
    )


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
