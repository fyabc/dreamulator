"""Finite rigid transport of spherical material cells, before collision resolution."""

from __future__ import annotations

from dataclasses import dataclass
from itertools import combinations
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

if TYPE_CHECKING:
    from collections.abc import Sequence


@dataclass(frozen=True)
class MaterialOverlap:
    """Disjoint strata indexed by the full set of original cells at a location."""

    cells: np.ndarray
    area_km2: np.ndarray


@dataclass(frozen=True)
class PlateTransport:
    """Material areas on a closed sphere. Overlap is not a subduction decision."""

    cell_area_km2: np.ndarray
    exclusive_km2: np.ndarray
    overlaps: tuple[MaterialOverlap, ...]

    @property
    def gap_km2(self) -> float:
        """Rigid motions preserve total area, so excess coverage equals missing area."""
        return float(sum((part.cells.shape[1] - 1) * part.area_km2.sum() for part in self.overlaps))


def _unit(points: np.ndarray) -> np.ndarray:
    return np.asarray(points / np.linalg.norm(points, axis=-1, keepdims=True))


def _previous(rows: np.ndarray) -> np.ndarray:
    start = np.flatnonzero(np.r_[True, rows[1:] != rows[:-1]])
    previous = np.arange(len(rows)) - 1
    previous[start] = np.r_[start[1:], len(rows)] - 1
    return previous


def _areas(points: np.ndarray, rows: np.ndarray, count: int) -> np.ndarray:
    if not len(rows):
        return np.zeros(count)
    previous = _previous(rows)
    starts = np.flatnonzero(np.r_[True, rows[1:] != rows[:-1]])
    first = np.repeat(points[starts], np.diff(np.r_[starts, len(rows)]), axis=0)
    last = points[previous]
    cross = np.cross(last - first, points - first)
    numerator = np.einsum("ij,ij->i", first, cross)
    denominator = np.einsum("ij,ij->i", first + last, first + points)
    triangles = 2 * np.arctan2(numerator, denominator)
    return np.abs(np.bincount(rows, weights=triangles, minlength=count))


def _clip(
    points: np.ndarray, rows: np.ndarray, planes: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    previous = _previous(rows)
    side = np.einsum("ij,ij->i", points, planes[rows])
    inside = side >= 0
    crosses = inside != inside[previous]
    keep = inside.astype(np.int64) + crosses
    end = np.cumsum(keep)
    result = np.empty((end[-1], 3))
    result[end[inside] - 1] = points[inside]
    before = previous[crosses]
    intersection = points[before] * abs(side[crosses, None]) + points[crosses] * abs(
        side[before, None]
    )
    result[end[crosses] - keep[crosses]] = _unit(intersection)
    return result, np.repeat(rows, keep)


def _intersection_polygons(
    cells: np.ndarray,
    offsets: np.ndarray,
    points: np.ndarray,
    normals: np.ndarray,
    clip_offsets: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    initial = cells[:, 0]
    counts = offsets[initial + 1] - offsets[initial]
    rows = np.repeat(np.arange(len(cells)), counts)
    starts = np.cumsum(counts) - counts
    polygon = points[offsets[initial[rows]] + np.arange(len(rows)) - starts[rows]]
    if clip_offsets is not None:
        offsets = clip_offsets
    for other in cells[:, 1:].T:
        sizes = offsets[other + 1] - offsets[other]
        for index in range(int(sizes.max())):
            if not len(rows):
                return polygon, rows
            planes = normals[offsets[other] + np.minimum(index, sizes - 1)]
            planes[sizes <= index] = 0
            polygon, rows = _clip(polygon, rows, planes)
    return polygon, rows


def _intersection(
    cells: np.ndarray,
    offsets: np.ndarray,
    points: np.ndarray,
    normals: np.ndarray,
    clip_offsets: np.ndarray | None = None,
) -> np.ndarray:
    polygon, rows = _intersection_polygons(cells, offsets, points, normals, clip_offsets)
    return _areas(polygon, rows, len(cells))


def _higher_order(cells: np.ndarray) -> np.ndarray:
    groups: dict[tuple[int, ...], list[int]] = {}
    for *prefix, last in cells.tolist():
        groups.setdefault(tuple(prefix), []).append(last)
    candidates = [
        (*prefix, left, right)
        for prefix, ends in groups.items()
        for left, right in combinations(ends, 2)
    ]
    return np.asarray(candidates, dtype=np.int64).reshape(-1, cells.shape[1] + 1)


def _separate(
    inclusive: list[MaterialOverlap], cell_area: np.ndarray, tolerance: float
) -> PlateTransport:
    exclusive = cell_area.copy()
    higher: dict[tuple[int, ...], float] = {}
    result = []
    for part in reversed(inclusive):
        area = part.area_km2.copy()
        if higher:
            area -= np.array([higher.get(tuple(row), 0.0) for row in part.cells.tolist()])
        if np.any(area < -tolerance):
            raise ValueError("Inconsistent multiple coverage")
        positive = area > tolerance
        cells, area = part.cells[positive], area[positive]
        np.subtract.at(exclusive, cells, area[:, None])
        if cells.shape[1] > 2:
            for group, value in zip(cells.tolist(), area.tolist(), strict=True):
                for size in range(2, len(group)):
                    for subset in combinations(group, size):
                        higher[subset] = higher.get(subset, 0.0) + value
        if len(cells):
            result.append(MaterialOverlap(cells, area))
    if np.any(exclusive < -tolerance):
        raise ValueError("A material cell lost more than its area")
    return PlateTransport(cell_area, np.maximum(exclusive, 0), tuple(reversed(result)))


@dataclass(frozen=True)
class SphericalPartition:
    """A closed sphere tiled by convex footprints, independent of plate ownership."""

    centres: np.ndarray
    vertices: np.ndarray
    offsets: np.ndarray
    rows: np.ndarray
    points: np.ndarray
    normals: np.ndarray
    cap: np.ndarray
    area_sr: np.ndarray
    neighbours: np.ndarray
    endpoints: np.ndarray


def spherical_partition(
    centres_xyz: np.ndarray,
    vertices_xyz: np.ndarray,
    regions: Sequence[Sequence[int]],
) -> SphericalPartition:
    """Validate a spherical tiling and pair half-edges, with the left face first."""
    centres = np.asarray(centres_xyz, dtype=float)
    vertices = np.asarray(vertices_xyz, dtype=float)
    count = len(regions)
    if not count:
        raise ValueError("Expected a nonempty partition")
    for vectors in (centres, vertices):
        if (
            vectors.ndim != 2
            or vectors.shape[1] != 3
            or not np.allclose(np.linalg.norm(vectors, axis=1), 1, atol=1e-7, rtol=0)
        ):
            raise ValueError("Expected unit vectors in three dimensions")
    sizes = np.array([len(region) for region in regions])
    if len(centres) != count or sizes.min() < 3:
        raise ValueError("Expected one polygon per material cell")
    indices = np.concatenate(regions)
    if indices.dtype.kind not in "iu" or indices.min() < 0 or indices.max() >= len(vertices):
        raise ValueError("Invalid polygon vertex")
    offsets = np.r_[0, np.cumsum(sizes)]
    rows = np.repeat(np.arange(count), sizes)
    points = _unit(vertices)[indices]
    centres = _unit(centres)
    cap = np.maximum.reduceat(np.linalg.norm(points - centres[rows], axis=1), offsets[:-1])
    if np.any(cap >= np.sqrt(2)):
        raise ValueError("A cell exceeds its enclosing hemisphere")
    cell_area = _areas(points, rows, count)
    if np.any(cell_area <= 0) or abs(cell_area.sum() - 4 * np.pi) > 1e-9:
        raise ValueError("Input polygons must cover the sphere")
    previous_rows = _previous(rows)
    previous_ids = indices[previous_rows]
    previous = points[previous_rows]
    normals = np.cross(previous, points - previous)
    direction = np.sign(np.einsum("ij,ij->i", centres[rows], normals))
    if np.any(direction == 0) or np.any(direction != direction[offsets[:-1]][rows]):
        raise ValueError("Expected convex cells containing their centres")
    low, high = np.minimum(previous_ids, indices), np.maximum(previous_ids, indices)
    edge = low.astype(np.int64) * len(vertices) + high
    forward = (previous_ids < indices) == (direction > 0)
    left, right = (np.flatnonzero(mask) for mask in (forward, ~forward))
    left = left[np.argsort(edge[left])]
    right = right[np.argsort(edge[right])]
    if not np.array_equal(edge[left], edge[right]) or np.any(np.diff(edge[left]) == 0):
        raise ValueError("Each cell edge must have exactly one oppositely oriented neighbour")
    normals = _unit(normals) * direction[:, None]
    for step in range(1, int(sizes.max()) - 1):
        valid = sizes[rows] > step + 1
        other = np.arange(len(rows))[valid] + step
        other -= (other >= offsets[rows[valid] + 1]) * sizes[rows[valid]]
        if np.any(np.einsum("ij,ij->i", normals[valid], points[other]) < -1e-12):
            raise ValueError("Non-convex footprints must be split before intersection")
    return SphericalPartition(
        centres,
        _unit(vertices),
        offsets,
        rows,
        points,
        normals,
        cap,
        cell_area,
        np.column_stack((rows[left], rows[right])),
        np.column_stack((low[left], high[left])),
    )


def transport_plates(
    centres_xyz: np.ndarray,
    vertices_xyz: np.ndarray,
    regions: Sequence[Sequence[int]],
    plate: np.ndarray,
    rotations: np.ndarray,
    *,
    radius_km: float,
    batch_size: int = 8192,
) -> PlateTransport:
    """Intersect the moved footprints of a closed tessellation of convex spherical cells.

    Each centre lies inside its ordered polygon, with every vertex less than a
    quarter circumference away. The input is a partition, not a point cloud.
    Rotations are cumulative from the material reference epoch, not incremental
    rotations of a rasterized snapshot. Output indices refer to the original cells.
    """
    owner = np.asarray(plate)
    matrices = np.asarray(rotations, dtype=float)
    count = len(regions)
    if not np.isfinite(radius_km) or radius_km <= 0 or batch_size < 1 or not count:
        raise ValueError("Expected a finite positive radius, batch size and cell count")
    if matrices.ndim != 3 or matrices.shape[1:] != (3, 3):
        raise ValueError("Expected a 3 by 3 rotation per plate")
    if not np.allclose(matrices @ matrices.transpose(0, 2, 1), np.eye(3), rtol=0, atol=1e-12):
        raise ValueError("Plate rotations must be orthogonal")
    if np.any(np.linalg.det(matrices) < 0):
        raise ValueError("Reflections are not plate rotations")
    if (
        owner.shape != (count,)
        or owner.dtype.kind not in "iu"
        or not np.all((owner >= 0) & (owner < len(matrices)))
    ):
        raise ValueError("Expected a valid plate index per material cell")
    partition = spherical_partition(centres_xyz, vertices_xyz, regions)
    centres, offsets, rows = partition.centres, partition.offsets, partition.rows
    points, normals = partition.points, partition.normals
    cell_area, cap = partition.area_sr, partition.cap
    moved = np.einsum("ijk,ik->ij", matrices[owner], centres)
    points = np.einsum("ijk,ik->ij", matrices[owner[rows]], points)
    normals = np.einsum("ijk,ik->ij", matrices[owner[rows]], normals)
    tree = cKDTree(moved)
    tolerance = 64 * np.finfo(float).eps
    pairs = []
    for start in range(0, count, batch_size):
        stop = min(start + batch_size, count)
        close = tree.query_ball_point(
            moved[start:stop], cap[start:stop] + cap.max() + tolerance, return_sorted=True
        )
        first = np.repeat(np.arange(start, stop), [len(group) for group in close])
        second = np.concatenate(close)
        select = (first < second) & (owner[first] != owner[second])
        first, second = first[select], second[select]
        near = np.linalg.norm(moved[first] - moved[second], axis=1) <= (
            cap[first] + cap[second] + tolerance
        )
        pairs.append(np.column_stack((first[near], second[near])))
    candidates = np.concatenate(pairs)
    inclusive = []
    while len(candidates):
        areas = np.concatenate(
            [
                _intersection(candidates[start : start + batch_size], offsets, points, normals)
                for start in range(0, len(candidates), batch_size)
            ]
        )
        keep = areas > tolerance
        cells = candidates[keep]
        if not len(cells):
            break
        inclusive.append(MaterialOverlap(cells, areas[keep] * radius_km**2))
        candidates = _higher_order(cells)
    return _separate(inclusive, cell_area * radius_km**2, tolerance * radius_km**2)
