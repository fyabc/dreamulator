"""Area intersections of convex great-circle cells and latitude/longitude pixels."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

if TYPE_CHECKING:
    from collections.abc import Iterator, Sequence


@dataclass(frozen=True)
class RasterOverlap:
    """Sparse intersections. Pixel indices are row-major from the north-west corner."""

    cell: np.ndarray
    pixel: np.ndarray
    area_km2: np.ndarray


def _ranges(first: np.ndarray, stop: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    counts = np.maximum(stop - first, 0)
    owners = np.repeat(np.arange(len(counts)), counts)
    offsets = np.cumsum(counts) - counts
    return owners, first[owners] + np.arange(len(owners)) - offsets[owners]


def _colatitude(points: np.ndarray) -> np.ndarray:
    return np.asarray(np.arctan2(np.hypot(points[:, 0], points[:, 2]), points[:, 1]))


def _cuts(
    start: np.ndarray,
    tangent: np.ndarray,
    length: np.ndarray,
    lon: np.ndarray,
    span: np.ndarray,
    width: int,
    height: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Split arcs at all meridians and at both possible crossings of each parallel."""
    step = 2 * np.pi / width
    column = (lon + np.pi) / step
    index, boundary = _ranges(
        np.floor(column).astype(int) + 1, np.ceil(column + span / step).astype(int)
    )
    angle = boundary * step - np.pi
    sine, cosine = np.sin(angle), np.cos(angle)
    along = start[index, 0] * sine - start[index, 2] * cosine
    across = tangent[index, 2] * cosine - tangent[index, 0] * sine
    crossing = np.arctan2(along, across)

    row_step = np.pi / height
    polar = _colatitude(start)
    edge, row = _ranges(
        np.maximum(1, np.floor((polar - length) / row_step).astype(int) + 1),
        np.minimum(height, np.ceil((polar + length) / row_step).astype(int)),
    )
    target = np.cos(row * row_step)
    phase = np.arctan2(tangent[edge, 1], start[edge, 1])
    amplitude = np.hypot(start[edge, 1], tangent[edge, 1])
    valid = (abs(target) <= amplitude) & (amplitude > 0)
    angle = np.arccos(np.clip(target[valid] / amplitude[valid], -1, 1))
    edge, phase = edge[valid], phase[valid]
    records = np.concatenate((index, edge, edge))
    positions = np.concatenate(
        (crossing, (phase + angle) % (2 * np.pi), (phase - angle) % (2 * np.pi))
    )
    inside = (positions > 0) & (positions < length[records])
    ids = np.arange(len(length))
    records = np.concatenate((ids, records[inside], ids))
    positions = np.concatenate((np.zeros_like(length), positions[inside], length))
    order = np.lexsort((positions, records))
    return records[order], positions[order]


def _segments(
    start: np.ndarray,
    end: np.ndarray,
    span: np.ndarray,
    width: int,
    height: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Return each piece's edge, pixel, longitude span and area above its arc."""
    normal = np.cross(start, end)
    sizes = np.linalg.norm(normal, axis=1)
    tangent = np.cross(normal / sizes[:, None], start)
    length = np.arctan2(sizes, (start * end).sum(axis=1))
    lon = np.arctan2(start[:, 2], start[:, 0])
    ids, angles = _cuts(start, tangent, length, lon, span, width, height)
    points = start[ids] * np.cos(angles[:, None]) + tangent[ids] * np.sin(angles[:, None])
    terminal = angles == length[ids]
    points[terminal] = end[ids[terminal]]
    subset = np.flatnonzero((ids[1:] == ids[:-1]) & (angles[1:] > angles[:-1]))
    first, last = points[subset], points[subset + 1]
    middle = first + last
    column = np.floor((np.arctan2(middle[:, 2], middle[:, 0]) + np.pi) * (width / (2 * np.pi)))
    row = np.minimum(height - 1, np.floor(_colatitude(middle) * (height / np.pi)).astype(int))
    cross = np.maximum(0, first[:, 0] * last[:, 2] - first[:, 2] * last[:, 0])
    dot = first[:, 0] * last[:, 0] + first[:, 2] * last[:, 2]
    delta = np.arctan2(cross, dot)
    triangle = 2 * np.arctan2(cross, (1 + first[:, 1]) * (1 + last[:, 1]) + dot)
    area = triangle - 2 * np.sin(row * (np.pi / (2 * height))) ** 2 * delta
    return ids[subset], column.astype(int) % width, row, delta, area


def _batch(
    centres: np.ndarray,
    vertices: np.ndarray,
    regions: Sequence[Sequence[int]],
    width: int,
    height: int,
) -> RasterOverlap:
    """Sum signed pole-to-edge sectors, cancelling full rows above each cell."""
    counts = np.array([len(region) for region in regions])
    if np.any(counts < 3):
        raise ValueError("Each cell needs at least three vertices")
    cells = np.repeat(np.arange(len(centres)), counts)
    left = np.concatenate(regions)
    if left.dtype.kind not in "iu" or left.min() < 0 or left.max() >= len(vertices):
        raise ValueError("Cell references an invalid vertex")
    right = np.roll(left, -1)
    ends = np.cumsum(counts)
    right[ends - 1] = left[ends - counts]
    sign = np.where(centres[:, 1] < 0, -1.0, 1.0)
    local = centres.copy()
    local[:, 1] *= sign
    start, end = vertices[left], vertices[right]
    start[:, 1] *= sign[cells]
    end[:, 1] *= sign[cells]
    reach = 2 * np.arcsin(np.linalg.norm(start - local[cells], axis=1) / 2)
    if not np.all(reach < np.pi / 2):
        raise ValueError("Cells must lie within an open hemisphere about their centre")
    reach = np.maximum.reduceat(reach, ends - counts)
    top = np.maximum(0, np.floor((_colatitude(local) - reach) * (height / np.pi)).astype(int) - 1)
    normal = np.cross(start, end)
    norm = np.linalg.norm(normal, axis=1)
    interior = (normal * local[cells]).sum(axis=1)
    if np.any(interior == 0) or np.any((interior > 0) != (interior[ends - counts] > 0)[cells]):
        raise ValueError("Each region must enclose its centre in cyclic vertex order")
    usable = np.flatnonzero(abs(normal[:, 1]) > 8 * np.finfo(float).eps * norm)
    cells = cells[usable]
    reverse = normal[usable, 1] > 0
    first = np.where(reverse[:, None], end[usable], start[usable])
    last = np.where(reverse[:, None], start[usable], end[usable])
    direction = np.where((interior[usable] > 0) == reverse, 1.0, -1.0)
    span = np.arctan2(abs(normal[usable, 1]), first[:, 0] * last[:, 0] + first[:, 2] * last[:, 2])
    edge, col, row, delta, portion = _segments(first, last, span, width, height)
    keys, inverse = np.unique(cells[edge] * width + col, return_inverse=True)
    owners = keys // width
    offset = row - top[cells[edge]]
    stride = int(offset.max()) + 1
    index = inverse.ravel() * stride + offset
    size = len(keys) * stride
    sweep = np.bincount(index, weights=direction[edge] * delta, minlength=size).reshape(-1, stride)
    partial = np.bincount(index, weights=direction[edge] * portion, minlength=size).reshape(
        -1, stride
    )
    rows = top[owners, None] + np.arange(stride)
    step = np.pi / height
    band = 2 * np.sin((rows + 0.5) * step) * np.sin(0.5 * step)
    partial[:, :-1] += np.cumsum(sweep[:, :0:-1], axis=1)[:, ::-1] * band[:, :-1]
    tolerance = 128 * np.finfo(float).eps * (2 * np.pi / width)
    if np.any(partial < -tolerance) or np.any(
        partial > band.clip(min=0) * (2 * np.pi / width) + tolerance
    ):
        raise ValueError("Invalid area in spherical pixel sweep")
    column, line = np.nonzero(partial > tolerance)
    cell = owners[column]
    row = rows[column, line]
    pixel = np.where(sign[cell] > 0, row, height - 1 - row) * width + keys[column] % width
    return RasterOverlap(cell, pixel, partial[column, line])


def raster_overlaps(
    centres_xyz: np.ndarray,
    vertices_xyz: np.ndarray,
    regions: Sequence[Sequence[int]],
    *,
    shape: tuple[int, int],
    radius_km: float,
    batch_cells: int = 512,
) -> Iterator[RasterOverlap]:
    """Yield spherical intersections without constructing a global dense matrix.

    The Y axis points north. Each convex cell contains its centre and has ordered
    minor great-circle edges. Parallels bound the pixels, not their corner chords.
    Areas are not renormalised. Pixel values are constant over each footprint.
    """
    height, width = shape
    if min(height, width, batch_cells) < 1 or not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("Positive shape, batch size and finite radius required")
    centres, vertices = (np.asarray(values, dtype=float) for values in (centres_xyz, vertices_xyz))
    for points in (centres, vertices):
        if (
            points.ndim != 2
            or points.shape[1] != 3
            or not np.allclose(np.linalg.norm(points, axis=1), 1, rtol=0, atol=1e-7)
        ):
            raise ValueError("Expected unit vectors with three coordinates")
    if len(regions) != len(centres) or not len(centres):
        raise ValueError("Expected one region per centre")
    centres = centres / np.linalg.norm(centres, axis=1, keepdims=True)
    vertices = vertices / np.linalg.norm(vertices, axis=1, keepdims=True)
    for start in range(0, len(regions), batch_cells):
        subset = slice(start, start + batch_cells)
        result = _batch(centres[subset], vertices, regions[subset], width, height)
        yield RasterOverlap(result.cell + start, result.pixel, result.area_km2 * radius_km**2)
