"""Strike-aligned rock relief spanning the exposed coast and its submerged continuation."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from . import cube_grid, cube_hydrology
from ._material_blocks import relief_blocks
from .material_landscape import _regional_mean, sample_fields
from .noise_kernels import fbm_on_points
from .orogen_profile import _PRO_SLOPE_DEG, _REFERENCE_CRUST_KM

if TYPE_CHECKING:
    from .pipeline_types import TerrainPipelineConfig


def _rock_amplitude(
    initial: np.ndarray, area: np.ndarray, radius_km: float, depth_m: float, workers: int = 1
) -> np.ndarray:
    """Estimate coastal variability from land-only moments, capped by the orogenic slope."""
    size = len(area) // 10
    coarse_area, centres = cube_hydrology.geometry(size, radius_km)

    def restrict(values: np.ndarray) -> np.ndarray:
        result = np.empty((6, size, size))
        for face, plane in enumerate(values):
            total = (plane * area).reshape(size, 10, size, 10).sum((1, 3))
            result[face] = total / coarse_area
        return result.ravel()

    dry = restrict(initial > 0)
    labels, totals = cube_hydrology.components(
        (dry < 0.5).reshape(6, size, size), coarse_area, False
    )
    ocean = labels.ravel() == totals.argmax()
    rock = np.maximum(initial, 0)
    mean = restrict(rock)
    np.square(rock, out=rock)
    moments = np.column_stack([ocean, dry, mean, restrict(rock)])
    del rock
    wet, mass, first, second = _regional_mean(
        centres, np.tile(coarse_area.ravel(), 6), moments, radius_km, workers
    ).T
    mass = np.maximum(mass, 1e-12)
    deviation = np.sqrt(np.maximum(0, second / mass - (first / mass) ** 2))
    scale = np.sqrt(_REFERENCE_CRUST_KM / (2 * np.sqrt(coarse_area.mean())))
    limit = 1000 * _REFERENCE_CRUST_KM * np.tan(np.radians(_PRO_SLOPE_DEG))
    amplitude = limit * np.tanh(deviation * scale / limit)
    amplitude *= deviation / np.hypot(deviation, depth_m)
    return np.asarray(amplitude * 4 * wet * (1 - wet)).clip(min=0)


def _signal(points: np.ndarray, axes: np.ndarray, radius_km: float, seed: int) -> np.ndarray:
    tangent = axes - points * np.sum(axes * points, axis=1, keepdims=True)
    scaled = points * (radius_km / _REFERENCE_CRUST_KM)
    result = np.zeros(len(points))
    for offset, weight in ((-0.5, 0.25), (0, 0.5), (0.5, 0.25)):
        first, east, north = (scaled + offset * tangent).T
        result += weight * fbm_on_points(first, east, north, seed, 2, persistence=np.sqrt(0.5))
    return result


def _shelf_weight(level: np.ndarray, radius_km: float, depth_m: float) -> np.ndarray:
    """Taper submerged relief by both depth and spherical distance to exposed rock."""
    size = level.shape[1]
    dry = level > 0
    halo = cube_hydrology.halo(size)
    edge = np.zeros_like(dry)
    for face, near in enumerate(halo):
        padded = (near >= 0) & dry.ravel()[near]
        edge[face] = dry[face] & ~(
            padded[1:-1, :-2] & padded[1:-1, 2:] & padded[:-2, 1:-1] & padded[2:, 1:-1]
        )
    weight = dry.astype(float)
    if not edge.any():
        return weight
    tree = cKDTree(cube_grid.pixel_directions(np.flatnonzero(edge), size))
    reach = _REFERENCE_CRUST_KM / radius_km
    wet = np.flatnonzero(~dry & (level > -depth_m))
    for start in range(0, len(wet), 150000):
        pixel = wet[start : start + 150000]
        points = cube_grid.pixel_directions(pixel, size)
        chord = tree.query(points, distance_upper_bound=reach)[0]
        distance = np.minimum(1, chord / reach)
        weight.flat[pixel] = (1 - distance**2) ** 2 * (1 - (level.flat[pixel] / depth_m) ** 2) ** 2
    return weight


def coastal_relief(
    initial: np.ndarray,
    level: np.ndarray,
    fabric: np.ndarray,
    work_size: int,
    config: TerrainPipelineConfig,
    *,
    workers: int = 1,
) -> np.ndarray:
    """Balance exposed and nearshore contributions separately, sharing the same phase."""
    radius = config.radius_km
    depth = config.shelf_break_depth_m
    size = initial.shape[1]
    field = np.zeros_like(initial)
    if depth <= 0 or not np.any(level > 0) or not np.any(initial <= 0):
        return field
    area = cube_hydrology.face_areas_km2(size, radius)
    envelope = _rock_amplitude(initial, area, radius, depth, workers)
    if not envelope.any():
        return field
    coast = _shelf_weight(level, radius, depth)
    active = np.flatnonzero(coast > 0)
    amplitude = np.zeros_like(initial)
    addition = np.zeros_like(initial)

    def evaluate(block: slice) -> None:
        pixel = active[block]
        points = cube_grid.pixel_directions(pixel, size)
        strength = sample_fields(envelope[:, None], points, size // 10).ravel()
        used = strength > 0
        if not used.any():
            return
        pixel, points, strength = pixel[used], points[used], strength[used]
        axes = sample_fields(fabric, points, work_size)
        exposed = np.tanh(np.maximum(level.flat[pixel], 0) / depth)
        amplitude.flat[pixel] = strength * exposed
        rock = strength**2 / (strength**2 + depth**2)
        addition.flat[pixel] = strength * (1 - exposed) * rock * coast.flat[pixel]
        field.flat[pixel] = _signal(points, axes, radius, config.seed)

    relief_blocks(len(active), workers, evaluate)
    weights = np.multiply(amplitude, area, out=coast)
    mass = weights.sum()
    if not mass:
        return np.zeros_like(initial)
    field -= (field * weights).sum() / mass
    for face, layer in enumerate(field):
        weights[face] *= layer**2
    rms = np.sqrt(weights.sum() / mass)
    if rms <= np.finfo(float).eps:
        return np.zeros_like(initial)
    np.multiply(addition, area, out=weights)
    mass = weights.sum()
    offset = (field * weights).sum() / mass if mass else 0.0
    for face, layer in enumerate(field):
        layer[:] = layer * (amplitude[face] / rms) + (layer - offset) * (addition[face] / rms)
    return field
