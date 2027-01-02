"""Seam-aware filters and bounded spherical relief kernels for the native cube."""

from __future__ import annotations

import sys
from dataclasses import dataclass

import numpy as np
from scipy.ndimage import gaussian_filter

from . import cube_grid
from ._kernel_runtime import njit
from ._material_blocks import relief_blocks
from ._spherical_index import bucket_pairs
from .material_landscape import _apply_delta

_RADIUS_SQUARED = 4.0
_PHASE_LIMIT = 4.0


def blur(values: np.ndarray, sigma: float, *, workers: int = 1) -> np.ndarray:
    sigma = min(sigma, (values.shape[1] - 1) / 3)
    pad = min(values.shape[1], int(np.ceil(sigma * 3)) + 1)
    result = np.empty(values.shape, dtype=np.float32)

    def filter_face(batch: slice) -> None:
        face = batch.start
        source = cube_grid.padded_face(values, face, pad).astype(np.float32, copy=False)
        gaussian_filter(source, sigma, truncate=3, output=source)
        result[face] = source[pad:-pad, pad:-pad]

    relief_blocks(6, min(workers, 3), filter_face, size=1)
    return result


def expand(values: np.ndarray) -> np.ndarray:
    result = np.zeros((6, values.shape[1] * 2, values.shape[1] * 2), dtype=np.float32)
    _apply_delta(result, values.ravel())
    return result


def smoothstep(values: np.ndarray) -> np.ndarray:
    ramp = np.clip(values, 0, 1)
    return np.asarray(ramp**2 * (3 - 2 * ramp))


@njit(cache=True, inline="always")
def _displacement(square: float | np.ndarray, phase: float | np.ndarray) -> float | np.ndarray:
    displacement: float | np.ndarray = phase * np.exp(-2 * square - 0.5 * phase**2)
    return displacement


@njit(cache=True, nogil=True)
def _evaluate(
    query: np.ndarray,
    points: np.ndarray,
    normal: np.ndarray,
    width: int,
    bounds: np.ndarray,
    frequency: float,
    scale: float,
    warp: np.ndarray | None,
) -> np.ndarray:
    result = np.zeros(len(query), np.complex64)
    for index, position in enumerate(query):
        east = int((position[0] + 1) * scale) + 1
        north = int((position[1] + 1) * scale) + 1
        up = int((position[2] + 1) * scale) + 1
        total = 0j
        for column in range(east - 1, east + 2):
            for row in range(north - 1, north + 2):
                slot = (column * width + row) * width + up
                for centre in range(bounds[slot - 1], bounds[slot + 2]):
                    square = 0.0
                    phase = 0.0 if warp is None else warp[index]
                    for axis in range(3):
                        delta = (position[axis] - points[centre, axis]) * frequency
                        square += delta * delta
                        phase += delta * normal[centre, axis]
                    if square > _RADIUS_SQUARED:
                        continue
                    if warp is None:
                        total += np.exp(-2 * square + 2j * np.pi * phase)
                    elif abs(phase) < _PHASE_LIMIT:
                        total += float(_displacement(square, phase))
        result[index] = total
    return result


@dataclass(frozen=True)
class Packets:
    """A Cartesian bucket covers at least one full kernel radius, including face corners."""

    points: np.ndarray
    normal: np.ndarray
    width: int
    bounds: np.ndarray
    frequency: float
    scale: float

    @classmethod
    def build(cls, points: np.ndarray, normal: np.ndarray, frequency: float) -> Packets:
        scale = min(128.0, frequency / 2)
        width = int(2 * scale) + 4
        coords = ((points + 1) * scale).astype(np.int32) + 1
        flat = (coords[:, 0] * width + coords[:, 1]) * width + coords[:, 2]
        order = np.argsort(flat, kind="stable")
        bounds = np.zeros(width**3 + 1, np.int32)
        np.cumsum(np.bincount(flat, minlength=width**3), out=bounds[1:])
        return cls(points[order], normal[order], width, bounds, frequency, scale)

    def evaluate(self, points: np.ndarray, warp: np.ndarray | None = None) -> np.ndarray:
        if sys.platform == "emscripten" and warp is not None:
            return self._warped_batches(points, warp)
        return _evaluate(
            points,
            self.points,
            self.normal,
            self.width,
            self.bounds,
            self.frequency,
            self.scale,
            warp,
        )

    def _warped_batches(self, query: np.ndarray, warp: np.ndarray) -> np.ndarray:
        """Accumulate real fault displacements in the scalar kernel's bucket and centre order."""
        coords = ((query + 1) * self.scale).astype(np.int32) + 1
        keys = (coords[:, 0] * self.width + coords[:, 1]) * self.width + coords[:, 2]
        total = np.zeros(len(query), dtype=np.float64)
        for column in (-1, 0, 1):
            for row in (-1, 0, 1):
                slot = keys + (column * self.width + row) * self.width
                for index, centre in bucket_pairs(self.bounds[slot - 1], self.bounds[slot + 2]):
                    delta = (query[index] - self.points[centre]) * self.frequency
                    square = np.zeros(len(index))
                    phase = warp[index].astype(np.float64, copy=False)
                    for axis in range(3):
                        square += delta[:, axis] * delta[:, axis]
                        phase += delta[:, axis] * self.normal[centre, axis]
                    keep = (square <= _RADIUS_SQUARED) & (np.abs(phase) < _PHASE_LIMIT)
                    np.add.at(total, index[keep], _displacement(square[keep], phase[keep]))
        return total.astype(np.complex64)
