"""Conserve the spherical integral when registering a 2:1 raster on cube faces."""

from __future__ import annotations

import math
import sys
from typing import TYPE_CHECKING

import numpy as np
from scipy.sparse import csr_matrix

from .cube_grid import FRAMES, solid_angle

if TYPE_CHECKING:
    from .terrain_truth import TruthRaster


def ordinate(kind: int, tangent: float, angle: float) -> float:
    axis = math.sin(angle) if kind == 2 else math.cos(angle)
    if kind == 0:
        value = tangent * axis
        return value / math.sqrt(1 + value**2)
    if tangent == 0:
        return 1.0
    return axis / math.sqrt(tangent**2 + axis**2)


def clipped_integral(
    kind: int, tangent: float, left: float, right: float, bottom: float, top: float
) -> float:
    first = ordinate(kind, tangent, left)
    last = ordinate(kind, tangent, right)
    if max(first, last) <= bottom:
        return 0.0
    if min(first, last) >= top:
        return (right - left) * (top - bottom)
    low, high = left, right
    full = 0.0
    for cutoff in (bottom, top):
        if min(first, last) < cutoff < max(first, last):
            slope = cutoff / math.sqrt(1 - cutoff**2)
            component = min(1.0, slope / tangent if kind == 0 else slope * tangent)
            split = math.asin(component) if kind == 2 else math.acos(component)
            if (cutoff == bottom) == (first < last):
                low = split
            else:
                high = split
            if cutoff == top:
                full = (right - split if first < last else split - left) * (top - bottom)
    if tangent == 0:
        return full + (high - low) * (first - bottom)
    scale = tangent if kind == 0 else 1.0
    denominator = math.sqrt(1 + tangent**2)
    if kind == 2:
        angle = (high + low) / 2
        diff = 2 * math.sin(angle) * math.sin((high - low) / 2)
        start, end = -math.cos(low), -math.cos(high)
    else:
        diff = 2 * math.cos((high + low) / 2) * math.sin((high - low) / 2)
        start, end = math.sin(low), math.sin(high)
    norm1 = math.sqrt(max(0.0, denominator**2 - (start * scale) ** 2))
    norm2 = math.sqrt(max(0.0, denominator**2 - (end * scale) ** 2))
    integral = 2 * math.atan2(diff * scale, norm1 + norm2)
    return full + integral - (high - low) * bottom


def weights(
    half: int, rows: int, subdivisions: int = 1
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    width = rows // 2 * subdivisions
    step = math.pi / (2 * rows)
    lon_step = step / subdivisions
    grid = np.tan(np.arange(half + 1) * math.pi / (4 * half))
    parallels = np.sin(np.arange(rows + 1) * step)
    count = half * half + half * (half + 1) // 2
    pointers = np.empty(count + 1, np.int32)
    columns = np.empty(12 * (count + rows * width), np.int32)
    areas = np.empty(len(columns))
    filled = 0
    current = 0
    for major in range(half):
        near, far = grid[major], grid[major + 1]
        for minor in range(half + major + 1):
            pointers[current] = filled
            current += 1
            polar = minor >= half
            small, large = grid[minor % half], grid[minor % half + 1]
            if polar:
                west = math.atan2(small, far)
                east = min(math.pi / 4, math.atan2(large, near))
                change1 = math.atan2(small, near)
                change2 = math.atan2(large, far)
            else:
                west, east = major * math.pi / (4 * half), (major + 1) * math.pi / (4 * half)
                change1 = change2 = west
            left = west
            while left < east:
                col = min(width - 1, int(left / lon_step + 1e-10))
                right = min(east, (col + 1) * lon_step)
                if left < change1 < right:
                    right = change1
                if left < change2 < right:
                    right = change2
                if right - left < 1e-15:
                    left = right
                    continue
                if polar:
                    lower = (1, far) if left < change2 else (2, large)
                    upper = (2, small) if left < change1 else (1, near)
                else:
                    lower, upper = (0, small), (0, large)
                low = min(ordinate(*lower, left), ordinate(*lower, right))
                high = max(ordinate(*upper, left), ordinate(*upper, right))
                start = max(0, int(math.asin(low) / step))
                stop = min(rows, int(math.asin(high) / step) + 1)
                for row in range(start, stop):
                    floor, ceil = parallels[row], parallels[row + 1]
                    value = clipped_integral(*upper, left, right, floor, ceil) - clipped_integral(
                        *lower, left, right, floor, ceil
                    )
                    if value > 0:
                        if filled >= len(areas):
                            raise ValueError("Overlap buffer exhausted")
                        columns[filled], areas[filled] = row * width + col, value
                        filled += 1
                left = right
    pointers[count] = filled
    return areas[:filled].copy(), columns[:filled].copy(), pointers


# Pyodide runs the same small symmetry sector without a native JIT.
if sys.platform != "emscripten":
    from numba import njit

    ordinate = njit(cache=True)(ordinate)
    clipped_integral = njit(cache=True)(clipped_integral)
    weights = njit(cache=True)(weights)


def wedge(half: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    major = np.repeat(np.arange(half), half + np.arange(half) + 1)
    minor = np.arange(len(major)) - major * half - major * (major + 1) // 2
    polar = minor >= half
    minor %= half
    return major, minor, polar


def destination(
    half: int,
    major: np.ndarray,
    minor: np.ndarray,
    polar: np.ndarray,
    face: int,
    side: int,
    north: bool,
) -> np.ndarray:
    size = half * 2
    cols = half + (major if side > 0 else -major - 1)
    rows = half + (-minor - 1 if north else minor)
    targets = (face * size + rows) * size + cols
    cap = 4 if north else 5
    basis = FRAMES[cap, 1:] @ FRAMES[face, :2].T
    offsets = basis @ np.stack((2 * major[polar] + 1, side * (2 * minor[polar] + 1)))
    targets[polar] = (cap * size + half + offsets[1] // 2) * size + half + offsets[0] // 2
    return np.asarray(targets)


def geographic_overlaps(size: int, height: int) -> csr_matrix:
    """Reuse the native remapper's analytical wedge integrals for a sparse global operator."""
    width = 2 * height
    half, rows = size // 2, height // 2
    if size < 2 or size % 2 or height < 4 or height % 4:
        raise ValueError("Overlaps require even faces and a raster height divisible by four")
    areas, indices, indptr = weights(half, rows)
    sector = wedge(half)
    source_row, source_col = divmod(indices, width // 8)
    targets, sources = [], []
    for face in range(4):
        for side in (-1, 1):
            col = (
                width // 2 + face * width // 4 + (source_col if side > 0 else -source_col - 1)
            ) % width
            for north in (True, False):
                ids = destination(half, *sector, face, side, north)
                row = rows - 1 - source_row if north else rows + source_row
                sources.append(row * width + col)
                targets.append(np.repeat(ids, np.diff(indptr)))
    result = csr_matrix(
        (np.tile(areas, len(targets)), (np.concatenate(targets), np.concatenate(sources))),
        shape=(6 * size**2, width * height),
    )
    if result.nnz == 0 or not (result.sum(axis=0).min() > 0 and result.sum(axis=1).min() > 0):
        raise ValueError("Incomplete climate coverage")
    return result


def transfer(
    truth: TruthRaster, size: int, *, half_shift: bool = False
) -> tuple[np.ndarray, np.ndarray, np.ndarray, float, float, list[float]]:
    half = size // 2
    if truth.height < 1 or truth.width != 2 * truth.height or size < 2 or size % 2:
        raise ValueError("Invalid source or destination grid")
    # Split source pixels only where necessary to put wedge boundaries on
    # pixel edges. Index the original raster instead of allocating a larger one.
    split = 8 // math.gcd(truth.width, 8)
    rows = truth.height * split // 2
    width = truth.width * split // 8
    subdivisions = 2 if half_shift else 1
    width *= subdivisions
    raw = weights(half, rows, subdivisions)
    operator = csr_matrix(raw, shape=(len(raw[2]) - 1, rows * width))
    major, minor, polar = wedge(half)
    target_area = solid_angle(major + half, minor + half, size)
    target_area[polar & (major == minor)] *= 0.5
    row_area = np.asarray(operator.sum(axis=1)).ravel()
    step = np.pi / (2 * rows)
    source_area = np.diff(np.sin(np.arange(rows + 1) * step)) * step / subdivisions
    area_errors = [
        float(np.max(abs(operator.sum(axis=0).A1.reshape(rows, width) / source_area[:, None] - 1))),
        float(np.max(abs(row_area / target_area - 1))),
    ]
    if not max(area_errors) < 1e-5:
        raise ValueError("Unbalanced spherical overlap matrix")
    covered = np.zeros(6 * size**2)
    values = np.zeros_like(covered)
    dry = np.zeros_like(covered)
    source_moment = 0.0
    source_total = 0.0
    for face in range(4):
        for side in (-1, 1):
            cols = (
                (
                    truth.width // 2 * subdivisions * split
                    + int(half_shift) * split
                    + face * 2 * width
                    + (np.arange(width) if side > 0 else -np.arange(width) - 1)
                )
                // (subdivisions * split)
                % truth.width
            )
            for north in (True, False):
                y = rows - 1 - np.arange(rows) if north else rows + np.arange(rows)
                ground = truth.metres(truth.values[np.ix_(y // split, cols)]).ravel()
                source_total += np.dot(source_area, ground.reshape(rows, width).sum(axis=1))
                source_moment += np.dot(source_area, (ground**2).reshape(rows, width).sum(axis=1))
                index = destination(half, major, minor, polar, face, side, north)
                values[index] += operator @ ground
                dry[index] += operator @ (ground > 0)
                covered[index] += row_area
    if not covered.min() > 0:
        raise ValueError("Uncovered cube pixels")
    surface = values / covered
    return surface, covered, dry, source_total, source_moment, area_errors


def back_project(surface: np.ndarray, height: int) -> np.ndarray:
    """Average the native cube onto the geographic exchange grid by exact overlap."""
    if (
        surface.ndim != 3
        or surface.shape[0] != 6
        or surface.shape[1] != surface.shape[2]
        or surface.shape[1] % 2
        or height <= 0
        or height % 4
    ):
        raise ValueError("Expected six even square faces and a compatible exchange raster")
    size = surface.shape[1]
    half = size // 2
    rows, width = height // 2, height // 4
    raw = weights(half, rows, 1)
    operator = csr_matrix(raw, shape=(len(raw[2]) - 1, rows * width))
    source_area = operator.sum(axis=0).A1
    major, minor, polar = wedge(half)
    result = np.empty((height, 2 * height))
    for face in range(4):
        for side in (-1, 1):
            cols = (
                height
                + 2 * face * width
                + (np.arange(width) if side > 0 else -np.arange(width) - 1)
            ) % (2 * height)
            for north in (True, False):
                targets = destination(half, major, minor, polar, face, side, north)
                values = (operator.T @ surface.ravel()[targets]) / source_area
                sector = result[rows - 1 :: -1] if north else result[rows:]
                sector[:, cols] = values.reshape(rows, width)
    return result


def remap_truth(truth: TruthRaster, size: int) -> np.ndarray:
    """Return area-averaged elevations in metres, in face, row, column order."""
    surface = transfer(truth, size)[0]
    return surface.reshape(6, size, size).astype("<f4")
