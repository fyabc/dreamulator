"""Directional deep-ocean relief using plate motion as a spreading-history proxy."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from . import cube_grid, island_catalog
from .material_landscape import sample_fields
from .noise_kernels import noise_on_points
from .ridge_surface import _positions, _window

if TYPE_CHECKING:
    from .models import CubeWorkGrid
    from .ridge_surface import RidgeSurface


def abyssal_cones(
    height: np.ndarray, centres_xyz: np.ndarray, radius: float, seed: int
) -> tuple[np.ndarray, int]:
    """Thin the catalogue density on the sphere; keep only entirely submerged cones."""
    rng = np.random.default_rng([seed, 0x534D])
    density = island_catalog._SEAMOUNTS_PER_EARTH_OCEAN / island_catalog._EARTH_OCEAN_AREA_KM2
    count = rng.poisson(4 * np.pi * radius**2 * density)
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
        distance = radius * np.arccos(np.clip(_positions(pixel, height.shape) @ centre, -1, 1))
        change[pixel] = np.maximum(change[pixel], peak * np.maximum(0, 1 - distance / reach))
    return change, int(valid.sum())


def seabed_delta(
    surface: RidgeSurface, mesh: CubeWorkGrid, height: np.ndarray
) -> tuple[np.ndarray, int]:
    """Fit residual hill relief to available depth, with correlation across plate motion."""
    config = surface.config
    radius = config.radius_km
    seed = config.seed
    poles = cube_grid.from_engine_xyz(surface.state.omega_rad_yr[surface.state.codes])
    pole_scale = np.median(np.linalg.norm(poles, axis=1))
    if not config.ocean_age_depth_enabled or pole_scale <= 0:
        return np.zeros(height.size, dtype=np.float32), 0
    change, count = abyssal_cones(height, surface.contacts.centres, radius, seed)
    add_spreading_relief(change, height, poles, mesh.face_size, radius, seed, pole_scale)
    return change, count


def add_spreading_relief(
    change: np.ndarray,
    height: np.ndarray,
    poles: np.ndarray,
    face_size: int,
    radius: float,
    seed: int,
    pole_scale: float,
) -> None:
    """Blend a subdued cone field with hills aligned across the local motion."""
    minimum = island_catalog._SEAMOUNT_MIN_FLOOR_DEPTH_M
    deep = np.flatnonzero(height.ravel() < -minimum)
    exposure = np.clip(-height.ravel() / minimum - 1, 0, 1)
    change *= exposure**2 * (3 - 2 * exposure) / 3
    scale = island_catalog._SEAMOUNT_MIN_M / (1000 * np.tan(np.radians(island_catalog._FLANK_DEG)))
    for start in range(0, len(deep), 150000):
        pixel = deep[start : start + 150000]
        points = cube_grid.pixel_directions(pixel, height.shape[1])
        motion = np.cross(sample_fields(poles, points, face_size), points)
        speed = np.linalg.norm(motion, axis=1)
        across = np.cross(points, motion) / np.maximum(1e-15, speed[:, None])
        waves = np.zeros(len(pixel))
        for shift in (-1, 0, 1):
            shifted = points * (radius / (2 * scale)) + shift * across * 0.5
            waves += noise_on_points(shifted[:, 0], shifted[:, 1], shifted[:, 2], seed + 17) / 3
        first, east, north = (points * (radius / (20 * scale))).T
        cover = noise_on_points(first, east, north, seed + 41)
        ratio = speed / pole_scale
        activity = np.sqrt(ratio) / (1 + ratio)
        change[pixel] += (
            waves * island_catalog._SEAMOUNT_MIN_M * (1 + cover) * exposure[pixel] * activity
        )
