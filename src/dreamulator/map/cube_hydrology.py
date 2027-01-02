"""Route one globally connected drainage graph on an equiangular cube."""

from __future__ import annotations

import heapq
import sys
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from dreamulator.utils.resources import cpu_quota, worker_budget

from ._kernel_runtime import njit
from .cube_grid import face_areas_km2 as face_areas_km2
from .cube_grid import from_engine_xyz, pixel_directions
from .cube_topology import components as components
from .cube_topology import geometry as geometry
from .cube_topology import halo as halo
from .prog_erosion import LAKE_MIN_FILL_M
from .world_hydrology import (
    RunoffSeries,
    add_lake_volumes,
    classify_lakes,
    lake_levels,
    route_world_water,
)

if TYPE_CHECKING:
    from collections.abc import Iterator

    from .world_hydrology import LakeBudget, WorldWater
    from .world_runoff import ClimateRunoff


@njit(cache=True)
def _stencil(table: np.ndarray, cell: int, sparse: bool) -> np.ndarray:
    if sparse:
        return np.asarray(table[cell])
    size = table.shape[1] - 2
    face, local = divmod(cell, size**2)
    row, col = divmod(local, size)
    return table[face, row : row + 3, col : col + 3]


@njit(cache=True)
def flood(
    height: np.ndarray,
    ocean: np.ndarray,
    padded: np.ndarray,
    vectors: np.ndarray | None,
    sea_level_m: float = 0.0,
    sparse: bool = False,
    return_index: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Flood from a shared ocean or local outlets with individually prescribed elevations."""
    receiver = np.full(len(height), -1, np.int32)
    filled = height.astype(np.float64)
    order = np.empty(len(height) - np.count_nonzero(ocean), np.int32)
    seen = ocean.copy()
    heads = np.full(len(height) if return_index is not None else 0, -1, np.int64)
    siblings = heads.copy()
    queue = [(0.0, 0)]
    heapq.heappop(queue)
    for cell in range(len(height)):
        if sparse:
            if ocean[cell]:
                if return_index is not None and return_index[cell] >= 0:
                    target = return_index[cell]
                    if target >= len(height):
                        raise ValueError("Invalid return pixel")
                    siblings[cell] = heads[target]
                    heads[target] = cell
                    filled[cell] = np.inf
                else:
                    heapq.heappush(queue, (float(filled[cell]), cell))
            continue
        if ocean[cell]:
            filled[cell] = sea_level_m
            continue
        for other in _stencil(padded, cell, sparse).flat:
            if other >= 0 and ocean[other]:
                receiver[cell] = other
                filled[cell] = max(sea_level_m, height[cell])
                seen[cell] = True
                heapq.heappush(queue, (float(filled[cell]), cell))
                break
    cursor = 0
    while queue:
        level, cell = heapq.heappop(queue)
        if return_index is not None:
            upstream = heads[cell]
            while upstream >= 0:
                filled[upstream] = max(level, height[upstream])
                heapq.heappush(queue, (float(filled[upstream]), int(upstream)))
                upstream = siblings[upstream]
        if not ocean[cell]:
            order[cursor] = cell
            cursor += 1
        best = 0.0
        for other in _stencil(padded, cell, sparse).flat:
            if other < 0 or other == cell:
                continue
            if not seen[other]:
                receiver[other] = cell
                filled[other] = max(level, height[other])
                seen[other] = True
                heapq.heappush(queue, (float(filled[other]), int(np.int64(other))))
            if vectors is not None and not ocean[cell] and filled[other] < level:
                slope = float(_slope(vectors, cell, other, level - filled[other]))
                if slope > best:
                    receiver[cell] = other
                    best = slope
    if cursor != len(order) or (return_index is not None and not np.isfinite(filled).all()):
        raise ValueError("Incomplete cube drainage graph")
    if vectors is not None:
        _check_order(ocean, order, receiver)
    return filled, order, receiver


@njit(cache=True)
def _check_order(ocean: np.ndarray, order: np.ndarray, receiver: np.ndarray) -> None:
    visited = ocean.copy()
    for source in order:
        if receiver[source] < 0 or visited[source] or not visited[receiver[source]]:
            raise ValueError("Invalid downstream order on cube")
        visited[source] = True


@njit(cache=True, inline="always")
def _slope(
    vectors: np.ndarray, cell: int | np.ndarray, other: int | np.ndarray, drop: float | np.ndarray
) -> float | np.ndarray:
    chord_sq = (vectors[cell, 0] - vectors[other, 0]) ** 2
    for axis in range(1, 3):
        chord_sq += (vectors[cell, axis] - vectors[other, axis]) ** 2
    slope: float | np.ndarray = drop / (2 * np.arcsin(np.sqrt(chord_sq) / 2))
    return slope


@njit(cache=True, nogil=True)
def _steepest(
    pixels: np.ndarray, vectors: np.ndarray, filled: np.ndarray, receiver: np.ndarray
) -> None:
    stride = pixels.shape[1]
    for row in range(1, len(pixels) - 1):
        for col in range(1, stride - 1):
            cell = pixels[row, col]
            if receiver[cell] < 0:
                continue
            best = 0.0
            for down in range(row - 1, row + 2):
                for across in range(col - 1, col + 2):
                    other = pixels[down, across]
                    if other < 0 or filled[other] >= filled[cell]:
                        continue
                    here = row * stride + col
                    there = down * stride + across
                    slope = float(_slope(vectors, here, there, filled[cell] - filled[other]))
                    if slope > best:
                        receiver[cell] = other
                        best = slope


def _steepest_batched(
    pixels: np.ndarray, vectors: np.ndarray, filled: np.ndarray, receiver: np.ndarray
) -> None:
    """Visit neighbours in stencil order; equal slopes retain the first receiver."""
    stride = pixels.shape[1]
    row, col = np.nonzero(receiver[pixels[1:-1, 1:-1]] >= 0)
    slots = (row + 1) * stride + col + 1
    flat = pixels.ravel()
    cells = flat[slots]
    levels = filled[cells]
    best = np.zeros(len(cells))
    for down in (-stride, 0, stride):
        for across in (-1, 0, 1):
            other = flat[slots + down + across]
            lower = np.flatnonzero((other >= 0) & (filled[other] < levels))
            here = slots[lower]
            drop = levels[lower] - filled[other[lower]]
            slopes = np.asarray(_slope(vectors, here, here + down + across, drop))
            steeper = slopes > best[lower]
            chosen = lower[steeper]
            best[chosen] = slopes[steeper]
            receiver[cells[chosen]] = other[chosen]


def _root_flood(
    height: np.ndarray, ocean: np.ndarray, size: int, sea_level_m: float, *, workers: int = 8
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Keep flood parents on flats and select strictly lower neighbours in bounded strips."""
    table = halo(size)
    filled, order, receiver = flood(height, ocean, table, None, sea_level_m)
    rows = max(1, 131072 // size)
    select = _steepest_batched if sys.platform == "emscripten" else _steepest

    def resolve(strip: np.ndarray) -> None:
        vectors = pixel_directions(np.maximum(strip.ravel(), 0), size)
        select(strip, vectors, filled, receiver)

    strips = (face[start : start + rows + 2] for face in table for start in range(0, size, rows))
    if size < 256 or workers <= 1 or sys.platform == "emscripten":
        for strip in strips:
            resolve(strip)
    else:
        with ThreadPoolExecutor(max_workers=worker_budget(8 * 2**20, cap=workers)) as pool:
            list(pool.map(resolve, strips))
    _check_order(ocean, order, receiver)
    return filled, order, receiver


class _Coverage:
    """One face's EAC overlap stencil. Only pixels split by climate edges need weights."""

    def __init__(self, n: int, size: int) -> None:
        from .truth_sampling import _cube_overlaps

        if not 2 <= size <= n:
            raise ValueError("Climate faces must fit the hydrology root")
        self.n = n
        self.size = size
        self.axis = np.arange(n, dtype=np.int32) * size // n
        ends = ((np.arange(n) + 1) * size - 1) // n
        split = self.axis != ends
        self.lookup: np.ndarray | None = None
        if not split.any():
            return
        # A root pixel intersects at most two climate cells on each axis.
        # Use the same quadrilateral areas as the forward terrain aggregation.
        cut = split[:, None] | split
        lookup = np.full((n, n), -1, np.int32)
        count = int(cut.sum())
        lookup[cut] = np.arange(count, dtype=np.int32)
        self.lookup = lookup.ravel()
        self.cells = np.zeros((count, 4), np.int32)
        self.weights = np.zeros((count, 4))
        for strip in _cube_overlaps(n, size):
            y, x = strip.pixels
            cy = np.searchsorted(strip.offsets_y, np.arange(len(y)), side="right") - 1
            cy += strip.rows.start
            cx = np.searchsorted(strip.offsets_x, np.arange(x.size), side="right") - 1
            row, col = np.nonzero(cut[y, x])
            py, px = y[row, 0], x[0, col]
            slot = 2 * (cy[row] - self.axis[py]) + (cx[col] - self.axis[px])
            ix = lookup[py, px]
            self.cells[ix, slot] = cy[row] * size + cx[col]
            self.weights[ix, slot] = strip.weight[row, col]
        self.weights /= self.weights.sum(axis=1, keepdims=True)

    def addresses(self, pixels: np.ndarray) -> np.ndarray:
        face, local = np.divmod(pixels, self.n**2)
        y, x = np.divmod(local, self.n)
        result = (face * self.size + self.axis[y]) * self.size + self.axis[x]
        if self.lookup is not None:
            slots = self.lookup[local]
            cut = slots >= 0
            # Negative addresses reference fractional cells, nonnegative ones are direct.
            result[cut] = ~(face[cut] * len(self.cells) + slots[cut])
        return np.asarray(result, dtype=np.int32)

    def blend(self, addresses: np.ndarray, depths: np.ndarray, scale: np.ndarray) -> np.ndarray:
        """Multiply either one month or a bounded batch of months by pixel area."""
        result = depths[np.maximum(addresses, 0)] * (scale if depths.ndim == 1 else scale[:, None])
        if self.lookup is not None:
            cut = np.flatnonzero(addresses < 0)
            face, slot = np.divmod(~addresses[cut], len(self.cells))
            ids = self.cells[slot] + (face * self.size**2)[:, None]
            mixed = np.einsum("ij,ij...->i...", self.weights[slot], depths[ids], dtype=np.float64)
            result[cut] = mixed * (scale[cut] if depths.ndim == 1 else scale[cut, None])
        return np.asarray(result)


# Lake replay and regional continuation revisit the same pair of face sizes.
_coverage = lru_cache(maxsize=1)(_Coverage)


class CubeClimate:
    """Sample only requested pixels and reuse their climate addresses across months."""

    def __init__(self, climate: ClimateRunoff, areas: np.ndarray) -> None:
        self.coverage = (
            _coverage(len(areas), climate.face_size) if climate.face_size is not None else None
        )
        self.tree = cKDTree(from_engine_xyz(climate.positions)) if self.coverage is None else None
        self.workers = min(cpu_quota(), 4)
        self.areas = areas
        self.runoff_mm = climate.runoff_mm.astype(np.float32)
        self.demand_mm = climate.lake_demand_mm.astype(np.float32)

    def _batches(self, cells: np.ndarray) -> Iterator[tuple[slice, np.ndarray, np.ndarray]]:
        block = 131072
        for start in range(0, len(cells), block):
            batch = slice(start, start + block)
            part = cells[batch]
            if self.coverage is not None:
                indices = self.coverage.addresses(part)
            else:
                assert self.tree is not None
                sample_xyz = pixel_directions(part, len(self.areas))
                indices = self.tree.query(
                    sample_xyz, workers=self.workers if len(part) >= 32768 else 1
                )[1]
            yield batch, indices, self.areas.ravel()[part % self.areas.size] * 1000

    def _volumes(self, indices: np.ndarray, depths: np.ndarray, scale: np.ndarray) -> np.ndarray:
        if self.coverage is not None:
            return self.coverage.blend(indices, depths, scale)
        return np.asarray(depths[indices] * (scale if depths.ndim == 1 else scale[:, None]))

    def volumes(self, cells: np.ndarray, lake: bool) -> np.ndarray:
        depths = self.demand_mm if lake else self.runoff_mm
        result = np.empty((len(cells), 12))
        for batch, nearest, weights in self._batches(cells):
            result[batch] = self._volumes(nearest, depths, weights)
            if not np.isfinite(result[batch]).all() or (not lake and np.any(result[batch] < 0)):
                raise ValueError("Invalid monthly climate water volume")
        return result

    def runoff(self, cells: np.ndarray, ids: np.ndarray, inflow: np.ndarray) -> RunoffSeries:
        indices = np.empty(len(cells), np.int32)
        scale = np.empty(len(cells))
        for batch, nearest, weights in self._batches(cells):
            indices[batch] = nearest
            scale[batch] = weights
            add_lake_volumes(inflow, ids[batch], self._volumes(nearest, self.runoff_mm, weights))

        def annual(start: int, stop: int) -> float:
            """Follow NumPy's pairwise split at multiples of eight flattened values."""
            if stop - start > 131072 * 12:
                middle = start + (stop - start) // 16 * 8
                return annual(start, middle) + annual(middle, stop)
            part = slice(start // 12, (stop + 11) // 12)
            block = self._volumes(indices[part], self.runoff_mm, scale[part])
            values = block.ravel()[start % 12 : stop - part.start * 12]
            if not np.isfinite(values).all() or np.any(values < 0):
                raise ValueError("Invalid monthly climate water volume")
            return float(values.sum())

        total = annual(0, len(cells) * 12)

        def monthly(month: int) -> np.ndarray:
            if self.coverage is None or self.coverage.lookup is None:
                return np.asarray(self.runoff_mm[indices, month] * scale)
            result = np.empty(len(cells))
            for start in range(0, len(cells), 131072):
                part = slice(start, start + 131072)
                result[part] = self._volumes(indices[part], self.runoff_mm[:, month], scale[part])
            return result

        return RunoffSeries(total, monthly)


def solve_cube_water(
    ground: np.ndarray, radius: float, climate: ClimateRunoff, sea_level_m: float = 0.0
) -> tuple[WorldWater, np.ndarray, list[dict[str, float]]]:
    """Return the joint graph, one face's cell areas and twelve routing balances."""
    if ground.ndim != 3 or ground.shape != (6, ground.shape[1], ground.shape[1]):
        raise ValueError("Expected six square elevation faces")
    if not np.isfinite(ground).all() or not np.isfinite(sea_level_m) or not radius > 0:
        raise ValueError("Expected finite terrain, sea level and positive radius")
    if ground.size >= 2**31 or not ground.size:
        raise ValueError("Cube drainage requires nonempty signed 32-bit pixel addresses")
    ground = np.ascontiguousarray(ground, dtype=np.float32 if ground.dtype == np.float32 else float)
    size = ground.shape[1]
    areas = face_areas_km2(size, radius)
    coast, extents = components(ground <= np.float64(sea_level_m), areas, False)
    if extents.max() <= 0:
        raise ValueError("There is no ocean outlet; closed-world drainage is not supported")
    ocean = coast == extents.argmax()
    del coast, extents
    filled, order, receiver = _root_flood(ground.ravel(), ocean.ravel(), size, sea_level_m)
    flooded = filled.reshape(ground.shape)
    labels, sizes = components((flooded > ground) & ~ocean, areas, True)
    deep = np.empty(ocean.shape, bool)
    for face, levels_m in enumerate(flooded):
        deep[face] = (levels_m - ground[face] > LAKE_MIN_FILL_M) & ~ocean[face]
    lakes = classify_lakes(sizes, labels[deep])[labels]
    del labels, deep, sizes, flooded, levels_m
    levels = lake_levels(lakes, filled)
    del filled
    worker_budget(52 * ocean.size + 640 * len(levels) + 2**28, cap=1)
    monthly: list[dict[str, float]] = []
    submerged = np.flatnonzero(lakes)
    lake_ids = lakes.ravel()[submerged] - 1
    closed = np.empty(0, dtype=np.int64)
    arrivals = np.empty((0, 12))

    def observe(month: int, flow: np.ndarray, runoff: np.ndarray, budget: LakeBudget) -> None:
        nonlocal closed, arrivals
        if month == 0:
            closed = submerged[(budget.spill_m3.sum(axis=1) == 0)[lake_ids]]
            worker_budget(64 * ocean.size + 800 * len(closed) + 2**28, cap=1)
            arrivals = np.empty((len(closed), 12))
        arrivals[:, month] = flow[closed]
        received = np.bincount(lake_ids, flow[submerged], minlength=len(levels))
        supply = runoff.sum() + budget.spill_m3[:, month].sum()
        marine = flow[ocean.ravel()].sum()
        relative = abs(marine + received.sum() - supply) / max(1, supply)
        lake_error = np.max(abs(received - budget.supply_m3[:, month]), initial=0) / max(1, supply)
        if not (relative < 1e-10 and lake_error < 1e-10):
            raise ValueError("Monthly cube routing did not close")
        monthly.append(
            {
                "month": month + 1,
                "ocean_m3": float(marine),
                "relative": float(relative),
                "lake_relative": float(lake_error),
            }
        )

    samples = CubeClimate(climate, areas)
    water = route_world_water(
        ocean,
        order,
        receiver,
        lakes,
        levels,
        samples.volumes,
        cell_areas_km2=areas,
        runoff_series=samples.runoff,
        observe_month=observe,
    )
    from .cube_lakes import resolve

    beds = ground.ravel()[closed].astype(float, copy=False)
    del ground, lakes
    return resolve(water, samples, closed, beds, arrivals, order), areas, monthly
