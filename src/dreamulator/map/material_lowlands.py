"""Vary mountain-front retreat by drainage, shelf exposure and regional relief."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from . import cube_grid, cube_hydrology, mountain_relief
from ._material_relief import blur, expand, smoothstep
from .noise_kernels import fbm_on_points
from .orogen_profile import _REFERENCE_CRUST_KM
from .prog_erosion import flow_accumulation

if TYPE_CHECKING:
    from .pipeline_types import TerrainPipelineConfig


def shoreline(
    ocean: np.ndarray, wet: np.ndarray, radius: float, width: float, workers: int
) -> tuple[np.ndarray, np.ndarray]:
    size = wet.shape[1]
    rim = np.zeros_like(wet)
    for face in range(6):
        padded = cube_grid.padded_face(wet, face, 1)
        rim[face] = ocean[face] & ~(
            padded[1:-1, :-2] & padded[1:-1, 2:] & padded[:-2, 1:-1] & padded[2:, 1:-1]
        )
    tree = cKDTree(cube_grid.pixel_directions(np.flatnonzero(rim), size))
    dry = np.flatnonzero(~wet)
    distance = np.empty(len(dry))
    for start in range(0, len(dry), 200000):
        block = slice(start, start + 200000)
        points = cube_grid.pixel_directions(dry[block], size)
        chord = tree.query(points, distance_upper_bound=2 * width / radius, workers=workers)[0]
        distance[block] = 2 * radius * np.arcsin(np.minimum(1, chord / 2))
    keep = distance < 2 * width
    return dry[keep], distance[keep]


def segments(
    level: np.ndarray,
    ocean: np.ndarray,
    shelf: np.ndarray,
    radius: float,
    width: float,
    low: float,
    seed: int,
) -> np.ndarray:
    size = level.shape[1]
    areas, centres = cube_hydrology.geometry(size, radius)
    dry = level > 0
    if not dry.any() or dry.all():
        return np.zeros_like(level)
    pitch = np.sqrt(areas.mean())
    sigma = mountain_relief.SPACING_KM / pitch
    _, order, receiver = cube_hydrology.flood(
        level.ravel(), ~dry.ravel(), cube_hydrology.halo(size), centres
    )
    flux = flow_accumulation(order, receiver, (dry * areas).ravel()).reshape(level.shape)
    channels = dry & (flux >= (mountain_relief.SPACING_KM / 2) ** 2)
    valleys = blur(channels, sigma) / np.maximum(blur(dry, sigma), 1e-6)
    shallow = blur(shelf, sigma) / np.maximum(blur(ocean, sigma), 1e-6)
    coords = (centres * (radius / (4 * width))).T
    noise = fbm_on_points(coords[0], coords[1], coords[2], seed, 2).reshape(level.shape)
    chance = smoothstep(0.5 + 2.5 * noise + (valleys + shallow - 0.5) / 2)
    highland = blur(np.maximum(level - low, 0), sigma)
    support = smoothstep(highland / mountain_relief.LIMIT_M)
    support *= smoothstep(2 * blur(dry, sigma))
    return np.asarray(chance * support)


def temper(depth: np.ndarray, low: float) -> np.ndarray:
    excess = np.maximum(depth - low, 0)
    return np.asarray(np.minimum(depth, low) + excess / np.hypot(1, excess / low))


def lowlands(
    codes: np.ndarray, config: TerrainPipelineConfig, datum: float, step: float, workers: int
) -> float:
    width = config.coastal_plain_width_km
    low = config.coastal_plain_max_elevation_m
    radius = config.radius_km
    if codes.shape[1] % 4:
        return 0.0
    area = cube_grid.face_areas_km2(codes.shape[1], radius)
    wet = codes <= -datum / step
    if width <= 0 or low <= 0 or wet.all() or not wet.any():
        return 0.0
    labels, totals = cube_hydrology.components(wet, area, False)
    ocean = labels == totals.argmax()
    del labels
    shelf = ocean & (codes > (-datum - config.shelf_break_depth_m) / step)
    mean = mountain_relief.reduce_cube(codes, 4) * (step / 16) + datum
    favour = segments(
        mean,
        mountain_relief.reduce_cube(ocean, 4) / 16,
        mountain_relief.reduce_cube(shelf, 4) / 16,
        radius,
        width,
        low,
        config.seed,
    )
    ids, distance = shoreline(ocean, wet, radius, width / 2, workers)
    amount = expand(expand(favour)).flat[ids]
    reach = min(width, _REFERENCE_CRUST_KM) + max(0, width - _REFERENCE_CRUST_KM) * amount
    level = codes.flat[ids] * float(step) + datum
    taper = 1 - smoothstep((level - 2 * low) / (3 * low))
    ramp = smoothstep(distance / reach)
    shelter = amount * (1 - ramp**2) * taper
    grade = low * distance / width
    depth = np.maximum(level - grade, 0) * shelter
    cut = np.rint(temper(depth, low) / step)
    cut = np.minimum(cut, codes.flat[ids] - (np.floor(-datum / step) + 1))
    codes.flat[ids] = codes.flat[ids] - cut
    weights = area.ravel()[ids % area.size]
    return float(cut @ weights * step / 1000)
