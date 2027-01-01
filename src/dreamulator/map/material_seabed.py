"""Directional deep-ocean relief using plate motion as a spreading-history proxy."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from . import cube_grid, island_catalog
from ._material_blocks import relief_blocks
from ._material_relief import Packets, blur, expand, smoothstep
from .material_landscape import sample_fields
from .noise_kernels import noise_on_points
from .ridge_surface import _positions, _window

if TYPE_CHECKING:
    from .models import CubeWorkGrid
    from .ridge_surface import RidgeSurface


def abyssal_cones(
    height: np.ndarray,
    centres_xyz: np.ndarray,
    radius: float,
    seed: int,
    density_factor: float = 1.0,
) -> tuple[np.ndarray, int]:
    """Thin the catalogue density on the sphere; keep only entirely submerged cones."""
    rng = np.random.default_rng([seed, 0x534D])
    density = island_catalog._SEAMOUNTS_PER_EARTH_OCEAN / island_catalog._EARTH_OCEAN_AREA_KM2
    count = rng.poisson(4 * np.pi * radius**2 * density * density_factor)
    points = rng.standard_normal((count, 3))
    points /= np.linalg.norm(points, axis=1, keepdims=True)
    relief = island_catalog._SEAMOUNT_MIN_M + rng.exponential(
        island_catalog._SEAMOUNT_SCALE_M, count
    )
    faces, coords = cube_grid.inverse(points)
    col, row = np.minimum((coords * height.shape[1]).astype(int), height.shape[1] - 1).T
    depth = -height[faces, row, col]
    centres = cube_grid.to_engine_xyz(points)
    clearance = cKDTree(centres_xyz).query(centres)[0] * radius
    base = relief / 1000 / np.tan(np.radians(island_catalog._FLANK_DEG))
    valid = (depth >= island_catalog._SEAMOUNT_MIN_FLOOR_DEPTH_M + relief) & (clearance > 2 * base)
    change = np.zeros(height.size, dtype=np.float32)
    for centre, peak, reach in zip(centres[valid], relief[valid], base[valid], strict=True):
        pixel = _window(centre, reach / radius, height.shape)
        chord = np.linalg.norm(_positions(pixel, height.shape) - centre, axis=1)
        distance = 2 * radius * np.arcsin(np.minimum(1, chord / 2))
        change[pixel] = np.maximum(change[pixel], peak * np.maximum(0, 1 - distance / reach))
    return change, int(valid.sum())


def seabed_delta(
    surface: RidgeSurface, mesh: CubeWorkGrid, height: np.ndarray, workers: int = 1
) -> tuple[np.ndarray, int]:
    """Fit residual hill relief to available depth, with correlation across plate motion."""
    config = surface.config
    radius = config.radius_km
    seed = config.seed
    poles = cube_grid.from_engine_xyz(surface.state.omega_rad_yr[surface.state.codes])
    pole_scale = np.median(np.linalg.norm(poles, axis=1))
    if not config.ocean_age_depth_enabled or pole_scale <= 0:
        return np.zeros(height.size, dtype=np.float32), 0
    change, count = abyssal_cones(
        height, surface.contacts.centres, radius, seed, config.advanced.seamount_density
    )
    add_spreading_relief(
        change,
        height,
        poles,
        mesh.face_size,
        radius,
        seed,
        workers=workers,
        strength=config.advanced.abyssal_relief_strength,
    )
    return change, count


def _faults(poles: np.ndarray, size: int, frequency: float, seed: int) -> Packets:
    """Use longer offsets along motion and shorter faults across it, with local scatter."""
    generator = np.random.PCG64([seed, 0x41425953])
    rng = np.random.Generator(generator)
    count = round(1.6 * 4 * np.pi * frequency**2)
    centres = rng.normal(size=(count, 3))
    centres /= np.linalg.norm(centres, axis=1, keepdims=True)
    motion = np.cross(sample_fields(poles, centres, size), centres)
    normals = motion / np.maximum(np.linalg.norm(motion, axis=1, keepdims=True), 1e-15)
    generator.advance(count)
    aspect = np.exp2(rng.uniform(-0.5, 2, count))
    long = aspect < 1.5
    normals[long] = np.cross(centres[long], normals[long])
    normals += np.cross(centres, normals) * rng.normal(size=(count, 1)) / 3
    normals *= rng.choice([-1, 1], size=(count, 1))
    normals *= (6 * np.where(long, aspect, aspect * 1.25))[:, None]
    return Packets.build(centres, normals, frequency)


def _exposure(height: np.ndarray, frequency: float, relief: float) -> np.ndarray:
    """Use pre-existing relief as a proxy for exposure above sediment cover."""
    size = height.shape[1]
    if size % 4:
        return np.full(height.size, 1 / 3, np.float32)
    block = size // 4
    floor = np.minimum(0, height).reshape(6, block, 4, block, 4).mean((2, 4))
    sigma = block / (frequency * np.sqrt(4 * np.pi / 6))
    broad = blur(floor, sigma)
    rough = np.sqrt(np.maximum(0, blur((floor - broad) ** 2, sigma)))
    exposed = rough / np.hypot(rough, relief / 4)
    return expand(expand((1 + exposed) / 3)).ravel()


def add_spreading_relief(
    change: np.ndarray,
    height: np.ndarray,
    poles: np.ndarray,
    face_size: int,
    radius: float,
    seed: int,
    *,
    workers: int = 1,
    strength: float = 1.0,
) -> None:
    """A single paired displacement per fault avoids periodic ridges in quiet basins."""
    minimum = island_catalog._SEAMOUNT_MIN_FLOOR_DEPTH_M
    deep = np.flatnonzero(height.ravel() < -minimum)
    relief = island_catalog._SEAMOUNT_MIN_M
    scale = relief / (1000 * np.tan(np.radians(island_catalog._FLANK_DEG)))
    frequency = min(radius / (8 * scale), height.shape[1] / 2)
    packets = _faults(poles, face_size, frequency, seed)
    cover = _exposure(height, frequency, relief)
    change *= np.sqrt(cover)

    def evaluate(block: slice) -> None:
        pixel = deep[block]
        points = cube_grid.pixel_directions(pixel, height.shape[1])
        first, east, north = (points * (radius / (2 * scale))).T
        warp = noise_on_points(first, east, north, seed + 17)
        displacement = packets.evaluate(points, warp).real
        roughness = noise_on_points(2 * first, 2 * east, 2 * north, seed + 41)
        field = displacement / np.sqrt(2) + (warp + roughness) * (abs(displacement) + 0.25)
        change[pixel] += relief * strength * (field.astype(np.float32) * cover[pixel])

    relief_blocks(len(deep), workers, evaluate)
    for ground, layer in zip(height, change.reshape(height.shape), strict=True):
        layer *= smoothstep(-ground / minimum - 1).astype(np.float32)
        np.clip(layer, -minimum, np.maximum(0, -ground - minimum), out=layer)
