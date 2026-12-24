"""Common refinement of spherical Voronoi cells and raster pixels along finite arcs."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.spatial import cKDTree

from .raster_transects import great_circle_spans


@dataclass(frozen=True)
class JointSpans:
    """Positive-length intervals ordered first by arc, then by distance from its start."""

    arc: np.ndarray
    pixel: np.ndarray
    cell: np.ndarray
    start_km: np.ndarray
    stop_km: np.ndarray


class VoronoiTransects:
    """Use the nearest generator on the sphere, not an interpolated plate label."""

    def __init__(self, centres_xyz: np.ndarray) -> None:
        points = np.asarray(centres_xyz, dtype=np.float64)
        if points.ndim != 2 or points.shape[1] != 3 or not len(points):
            raise ValueError("Expected an array of spherical generators")
        norm = np.linalg.norm(points, axis=1)
        if not np.allclose(norm, 1, atol=1e-12, rtol=0):
            raise ValueError("Expected finite unit generators")
        self._points = points / norm[:, None]
        self._tree = cKDTree(self._points)

    def _crossings(
        self, first: np.ndarray, last: np.ndarray, radius_km: float
    ) -> tuple[np.ndarray, np.ndarray]:
        """Find cell changes by splitting at the endpoint owners' bisector.

        The unnormalised chord sweeps the same directions as the short arc. Each
        generator's score along it is affine. Equal endpoint owners therefore
        imply one cell throughout. For different owners, a third winner at their
        crossing must be visited; otherwise the two affine pieces are complete.
        """
        left = self._tree.query(first)[1]
        right = self._tree.query(last)[1]
        index = np.flatnonzero(left != right)
        left, right = left[index], right[index]
        arcs, fractions = [np.empty(0, dtype=int)], [np.empty(0)]
        while index.size:
            plane = self._points[left] - self._points[right]
            start = np.sum(plane * first[index], axis=1)
            end = np.sum(plane * last[index], axis=1)
            slope = start - end
            fraction = np.divide(start, slope, out=np.zeros_like(start), where=slope > 0)
            fraction = fraction.clip(0, 1)
            chord = first[index] * (1 - fraction[:, None]) + last[index] * fraction[:, None]
            middle = self._tree.query(chord / np.linalg.norm(chord, axis=1)[:, None])[1]
            gain = np.sum((self._points[middle] - self._points[left]) * chord, axis=1)
            split = (middle != left) & (middle != right) & (gain > 16 * np.finfo(float).eps)
            if np.any(split & (slope <= 0)):
                raise ArithmeticError("Inconsistent generator order along the arc")
            keep = ~split & (fraction > 0) & (fraction < 1)
            arcs.append(index[keep])
            fractions.append(fraction[keep])
            index = np.tile(index[split], 2)
            left, right = (
                np.concatenate((left[split], middle[split])),
                np.concatenate((middle[split], right[split])),
            )
        owners = np.concatenate(arcs)
        weights = np.concatenate(fractions)
        start_points, stop_points = first[owners], last[owners]
        sine = np.linalg.norm(np.cross(start_points, stop_points), axis=1)
        cosine = (start_points * stop_points).sum(axis=1)
        angles = np.arctan2(weights * sine, 1 - weights + weights * cosine)
        return owners, radius_km * angles

    def split(
        self,
        first: np.ndarray,
        last: np.ndarray,
        *,
        radius_km: float,
        shape: tuple[int, int],
    ) -> JointSpans:
        """Return joint intervals for a batch of directed minor great-circle arcs."""
        first, last = np.asarray(first, dtype=float), np.asarray(last, dtype=float)
        raster = great_circle_spans(first, last, radius_km=radius_km, shape=shape)
        owner, distance = self._crossings(first, last, radius_km)
        terminal = np.flatnonzero(np.diff(raster.arc, append=-1))
        arcs = np.concatenate((raster.arc, owner, raster.arc[terminal]))
        cuts = np.concatenate((raster.start_km, distance, raster.stop_km[terminal]))
        order = np.lexsort((cuts, arcs))
        arcs, cuts = arcs[order], cuts[order]
        pixel_index = np.cumsum(order < len(raster.arc)) - 1
        keep = np.flatnonzero((arcs[1:] == arcs[:-1]) & (cuts[1:] > cuts[:-1]))
        index = arcs[keep]
        low, high = cuts[keep], cuts[keep + 1]
        phase = (low + high) / (2 * radius_km)
        axis = np.cross(first, last)
        tangent = np.cross(axis / np.linalg.norm(axis, axis=1)[:, None], first)
        positions = first[index] * np.cos(phase[:, None]) + tangent[index] * np.sin(phase[:, None])
        cells = self._tree.query(positions)[1]
        return JointSpans(index, raster.pixel[pixel_index[keep]], cells, low, high)
