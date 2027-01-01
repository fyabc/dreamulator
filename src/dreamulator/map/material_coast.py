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

    def restrict(power: int) -> np.ndarray:
        result = np.empty((6, size, size))
        for face, plane in enumerate(initial):
            values = plane > 0 if power == 0 else np.maximum(plane, 0)
            if power == 2:
                np.square(values, out=values)
            total = (values * area).reshape(size, 10, size, 10).sum((1, 3))
            result[face] = total / coarse_area
        return result.ravel()

    dry = restrict(0)
    labels, totals = cube_hydrology.components(
        (dry < 0.5).reshape(6, size, size), coarse_area, False
    )
    ocean = labels.ravel() == totals.argmax()
    moments = np.column_stack([ocean, dry, restrict(1), restrict(2)])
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
    edge = np.zeros_like(dry)
    for face in range(6):
        padded = cube_grid.padded_face(dry, face, 1)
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
    reuse_level: bool = False,
) -> np.ndarray:
    """Balance exposed and nearshore contributions separately, sharing the same phase."""
    radius = config.radius_km
    depth = config.shelf_break_depth_m
    size = initial.shape[1]
    strength = config.advanced.coastal_relief_strength
    if not strength or depth <= 0 or not np.any(level > 0) or not np.any(initial <= 0):
        return np.zeros_like(initial, order="C")
    area = cube_hydrology.face_areas_km2(size, radius)
    envelope = _rock_amplitude(initial, area, radius, depth, workers)
    if not envelope.any():
        return np.zeros_like(initial, order="C")
    coast = _shelf_weight(level, radius, depth)
    active = np.flatnonzero(coast > 0)
    shelf = coast.ravel()[active]
    del coast
    amplitude = np.zeros(len(active), dtype=initial.dtype)
    addition = np.zeros_like(amplitude)
    signal = np.zeros_like(amplitude)

    def evaluate(block: slice, shelf_weights: np.ndarray = shelf) -> None:
        pixel = active[block]
        points = cube_grid.pixel_directions(pixel, size)
        strength = sample_fields(envelope[:, None], points, size // 10).ravel()
        used = strength > 0
        if not used.any():
            return
        pixel, points, strength = pixel[used], points[used], strength[used]
        axes = sample_fields(fabric, points, work_size)
        exposed = np.tanh(np.maximum(level.flat[pixel], 0) / depth)
        amplitude[block][used] = strength * exposed
        rock = strength**2 / (strength**2 + depth**2)
        addition[block][used] = strength * (1 - exposed) * rock * shelf_weights[block][used]
        signal[block][used] = _signal(points, axes, radius, config.seed)

    relief_blocks(len(active), workers, evaluate, size=65536)
    del evaluate, shelf
    if reuse_level:
        field = level
        field.fill(0)
    else:
        field = np.zeros_like(initial, order="C")
    weights = field.ravel().astype(area.dtype, copy=False)

    def weigh(block: slice, values: np.ndarray = amplitude) -> None:
        pixel = active[block]
        weights[pixel] = values[block] * area.ravel()[pixel % area.size]

    relief_blocks(len(active), workers, weigh)
    mass = weights.sum()
    if not mass:
        return field

    def phase(block: slice) -> None:
        weights[active[block]] *= signal[block]

    relief_blocks(len(active), workers, phase)
    signal -= weights.sum() / mass

    def variance(block: slice) -> None:
        weigh(block)
        weights[active[block]] *= signal[block] ** 2

    relief_blocks(len(active), workers, variance)
    rms = np.sqrt(weights.sum() / mass)
    if rms <= np.finfo(float).eps:
        field.fill(0)
        return field
    relief_blocks(len(active), workers, lambda block: weigh(block, addition))
    mass = weights.sum()
    relief_blocks(len(active), workers, phase)
    offset = weights.sum() / mass if mass else 0.0

    def combine(block: slice) -> None:
        phase = signal[block]
        field.ravel()[active[block]] = phase * (amplitude[block] / rms) + (phase - offset) * (
            addition[block] / rms
        )

    relief_blocks(len(active), workers, combine)
    if strength != 1:
        field *= strength
    return field
