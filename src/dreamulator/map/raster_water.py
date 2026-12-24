"""Spherical coverage of a centre-sampled, periodic bilinear elevation raster."""

from __future__ import annotations

import math
from dataclasses import dataclass
from enum import IntEnum

import numpy as np

from ._kernel_runtime import njit


class SurfaceClass(IntEnum):
    EXPOSED = 0
    OCEAN = 1
    ENCLOSED_LOW = 2
    AT_LEVEL = 3


@dataclass(frozen=True)
class RasterCoverage:
    """Each row-major override replaces the one-hot class of its centre."""

    centre: np.ndarray
    pixel: np.ndarray
    fractions: np.ndarray

    def fraction(self, kind: SurfaceClass) -> np.ndarray:
        result = np.asarray(self.centre == kind, dtype=np.float64)
        result.flat[self.pixel] = self.fractions[:, kind]
        return result


_NODES, _WEIGHTS = np.polynomial.legendre.leggauss(14)
_LAND = int(SurfaceClass.EXPOSED)
_LEVEL = int(SurfaceClass.AT_LEVEL)


@njit(cache=True)
def _root(first: float, last: float) -> float:
    if (first < 0) != (last < 0):
        return first / (first - last)
    return 1.0


@njit(cache=True)
def _crossing(
    left: float,
    right: float,
    near: float,
    near_delta: float,
    far: float,
    far_delta: float,
    polar: float,
    step: float,
    near_wet: bool,
    water: int,
    area: np.ndarray,
) -> None:
    """Integrate the cut width, a ratio of linear functions, times the parallel radius.

    Bisect towards the smaller denominator until its variation is bounded by a
    factor of three. The other half already has a factor of at most two.
    """
    while right > left:
        start, stop = left, right
        slope = far_delta - near_delta
        first = abs(far - near + slope * left)
        last = abs(far - near + slope * right)
        middle = (left + right) * 0.5
        if right - left > 1e-14 and last > 3 * first:
            start = right = middle
        elif right - left > 1e-14 and first > 3 * last:
            stop = left = middle
        else:
            left = right
        radius = (stop - start) * 0.5
        for index in range(len(_NODES)):
            position = start + radius * (1 + _NODES[index])
            weight = radius * _WEIGHTS[index] * math.sin(polar + step * position)
            inner = abs(near + near_delta * position)
            outer = abs(far + far_delta * position)
            width = inner / (inner + outer) if inner + outer else 0.5
            area[water] += weight * (width if near_wet else 1 - width)
            area[_LAND] += weight * (1 - width if near_wet else width)


@njit(cache=True)
def _quarter(
    levels: np.ndarray,
    labels: np.ndarray,
    row: int,
    column: int,
    vertical: int,
    horizontal: int,
    polar: float,
    step: float,
    area: np.ndarray,
) -> None:
    """Slice from a centre to its half-row boundary; never cross a saddle unsplit."""
    other = min(max(row + vertical, 0), levels.shape[0] - 1)
    side = (column + horizontal) % levels.shape[1]
    near = levels[row, column]
    far = (near + levels[row, side]) * 0.5
    end_near = (near + levels[other, column]) * 0.5
    end_far = (far + (levels[other, column] + levels[other, side]) * 0.5) * 0.5
    low = _root(near, end_near)
    high = _root(far, end_far)
    start = 0.0
    for stop in (min(low, high), max(low, high), 1.0):
        if stop <= start:
            continue
        middle = 0.5 * (start + stop)
        inner = near * (1 - middle) + end_near * middle
        outer = far * (1 - middle) + end_far * middle
        if inner >= 0 and outer >= 0:
            kind = _LEVEL if inner == outer == 0 else _LAND
        else:
            anchor = column if inner < 0 else side
            source = row if levels[row, anchor] < 0 else other
            kind = int(labels[source, anchor])
        if (inner < 0) != (outer < 0):
            _crossing(
                start,
                stop,
                near,
                end_near - near,
                far,
                end_far - far,
                polar,
                step,
                inner < 0,
                kind,
                area,
            )
        else:
            area[kind] += (
                2 * math.sin(polar + step * middle) * math.sin(step * (stop - start) / 2) / step
            )
        start = stop


@njit(cache=True)
def _integrate(levels: np.ndarray, labels: np.ndarray, pixels: np.ndarray) -> np.ndarray:
    height, width = levels.shape
    half = math.pi / (2 * height)
    fractions = np.zeros((len(pixels), 4))
    for index, pixel in enumerate(pixels):
        row, column = divmod(pixel, width)
        polar = (2 * min(row, height - 1 - row) + 1) * half
        for vertical in (-1, 1):
            step = half * vertical if row * 2 < height else -half * vertical
            for horizontal in (-1, 1):
                _quarter(
                    levels, labels, row, column, vertical, horizontal, polar, step, fractions[index]
                )
        fractions[index] *= half / (4 * math.sin(polar) * math.sin(half))
    return fractions


def bilinear_water_coverage(
    elevation_m: np.ndarray,
    ocean: np.ndarray,
    *,
    sea_level_m: float,
    block_rows: int = 64,
) -> RasterCoverage:
    """Measure area on the same clamped polar rows as ``display_raster._bilinear``.

    The caller supplies whole-globe ocean membership for strictly submerged
    centres, including any connections through bilinear saddles. An enclosed
    depression is not evidence of standing water. A finite area exactly at
    sea level is distinct from both exposure and submergence.
    """
    values = np.asarray(elevation_m, dtype=np.float64)
    wet = np.asarray(ocean)
    if values.ndim != 2 or not values.size or wet.shape != values.shape or wet.dtype != bool:
        raise ValueError("Expected a nonempty elevation raster and matching boolean ocean mask")
    if not isinstance(block_rows, (int, np.integer)) or block_rows < 1:
        raise ValueError("Expected a positive block height")
    levels = values - sea_level_m if sea_level_m else values
    if not np.isfinite(levels).all() or np.any(wet & (levels >= 0)):
        raise ValueError("Expected finite heights and strictly submerged ocean centres")
    labels = np.full(values.shape, SurfaceClass.EXPOSED, dtype=np.uint8)
    labels[levels < 0] = SurfaceClass.ENCLOSED_LOW
    labels[wet] = SurfaceClass.OCEAN
    labels[levels == 0] = SurfaceClass.AT_LEVEL
    height, width = levels.shape
    indices = []
    parts = []
    for first in range(0, height, block_rows):
        stop = min(first + block_rows, height)
        centre = labels[first:stop]
        boundary = np.zeros(centre.shape, dtype=bool)
        for shift in (-1, 0, 1):
            rows = np.clip(np.arange(first, stop) + shift, 0, height - 1)
            adjacent = labels[rows]
            boundary |= (centre != adjacent) | (centre != np.roll(adjacent, 1, axis=1))
            boundary |= centre != np.roll(adjacent, -1, axis=1)
        pixels = first * width + np.flatnonzero(boundary)
        indices.append(pixels)
        parts.append(_integrate(levels, labels, pixels))
    return RasterCoverage(labels, np.concatenate(indices), np.concatenate(parts))
