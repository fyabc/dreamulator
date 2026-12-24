"""Exact latitude/longitude pixel spans on directed minor great-circle arcs."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .raster_overlap import _colatitude, _cuts


@dataclass(frozen=True)
class RasterSpans:
    """Ordered intervals measured from each arc's first endpoint, with row-major pixels."""

    arc: np.ndarray
    pixel: np.ndarray
    start_km: np.ndarray
    stop_km: np.ndarray


def great_circle_spans(
    first: np.ndarray,
    last: np.ndarray,
    *,
    shape: tuple[int, int],
    radius_km: float,
) -> RasterSpans:
    """Split a batch of finite arcs in the engine's Y-north frame, including pole crossings.

    A longitudinal boundary belongs to its eastern pixel, a latitude boundary to its
    southern one. Coincident and antipodal endpoints do not define a directed plane.
    """
    height, width = shape
    if any(not isinstance(size, (int, np.integer)) or size < 1 for size in shape):
        raise ValueError("Expected a positive raster shape")
    if not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("Expected a finite positive radius")
    first, last = np.asarray(first, dtype=float), np.asarray(last, dtype=float)
    if first.ndim != 2 or first.shape[1] != 3 or last.shape != first.shape:
        raise ValueError("Expected matching (count, 3) arc endpoints")
    for points in (first, last):
        if not np.allclose(np.linalg.norm(points, axis=1), 1, rtol=0, atol=1e-12):
            raise ValueError("Expected unit endpoints")
    cross = np.cross(first, last)
    size = np.linalg.norm(cross, axis=1)
    if np.any(size < 1e-14):
        raise ValueError("Endpoints do not determine a unique minor arc")
    reverse = cross[:, 1] > 0
    start = np.where(reverse[:, None], last, first)
    finish = np.where(reverse[:, None], first, last)
    angle = np.arctan2(size, (first * last).sum(axis=1))
    tangent = np.cross(np.cross(start, finish) / size[:, None], start)
    lon = np.arctan2(start[:, 2], start[:, 0])
    horizontal_dot = first[:, 0] * last[:, 0] + first[:, 2] * last[:, 2]
    span = np.arctan2(abs(cross[:, 1]), horizontal_dot)
    polar = (np.pi - span) < 1e-13
    pole_end = (np.hypot(first[:, 0], first[:, 2]) < 1e-15) | (
        np.hypot(last[:, 0], last[:, 2]) < 1e-15
    )
    meridian = polar | pole_end | (span < 1e-13)
    span[meridian] = 0
    owner, cuts = _cuts(start, tangent, angle, lon, span, width, height)
    through = np.flatnonzero(polar & ~pole_end)
    if through.size:
        apex = np.arctan2(tangent[through, 1], start[through, 1]) % np.pi
        owner = np.concatenate((owner, through))
        cuts = np.concatenate((cuts, apex))
    cuts = np.where(reverse[owner], angle[owner] - cuts, cuts)
    order = np.lexsort((cuts, owner))
    owner, cuts = owner[order], cuts[order]
    keep = np.flatnonzero((owner[:-1] == owner[1:]) & (cuts[1:] > cuts[:-1]))
    arcs = owner[keep]
    low, high = cuts[keep], cuts[keep + 1]
    middle = (low + high) / 2
    forward = np.cross(cross / size[:, None], first)
    points = first[arcs] * np.cos(middle[:, None]) + forward[arcs] * np.sin(middle[:, None])
    rows = _colatitude(points) * (height / np.pi)
    columns = (np.arctan2(points[:, 2], points[:, 0]) + np.pi) * (width / (2 * np.pi))
    on_meridian = meridian[arcs] & (abs(columns - columns.round()) < 1e-13 * width)
    columns[on_meridian] = columns[on_meridian].round()
    equatorial = (first[arcs, 1] == 0) & (last[arcs, 1] == 0)
    rows[equatorial] = height / 2
    row = np.minimum(height - 1, np.floor(rows).astype(int))
    pixel = row * width + np.floor(columns).astype(int) % width
    return RasterSpans(arcs, pixel, low * radius_km, high * radius_km)
