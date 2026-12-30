"""Route one globally connected drainage graph on an equiangular cube."""

from __future__ import annotations

import heapq
from functools import lru_cache
from typing import TYPE_CHECKING

import numpy as np
from numba import njit
from scipy import ndimage
from scipy.spatial import cKDTree

from dreamulator.utils.resources import cpu_quota, worker_budget

from .cube_grid import Edge, edge_indices, from_engine_xyz, pixel_directions
from .cube_grid import face_areas_km2 as face_areas_km2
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


def halo(size: int) -> np.ndarray:
    table = np.full((6, size + 2, size + 2), -1, np.int32)
    table[:, 1:-1, 1:-1] = np.arange(6 * size**2, dtype=np.int32).reshape(6, size, size)
    across = edge_indices(size)
    table[:, 1:-1, 0] = across[:, Edge.WEST]
    table[:, 1:-1, -1] = across[:, Edge.EAST]
    table[:, 0, 1:-1] = across[:, Edge.NORTH]
    table[:, -1, 1:-1] = across[:, Edge.SOUTH]
    return table


def components(
    mask: np.ndarray, areas: np.ndarray, diagonal: bool
) -> tuple[np.ndarray, np.ndarray]:
    size = mask.shape[1]
    labels = np.empty(mask.shape, np.int32)
    count = 0
    for face, region in enumerate(mask):
        part, found = ndimage.label(
            region, ndimage.generate_binary_structure(2, 2 if diagonal else 1)
        )
        labels[face] = np.where(part, part + count, 0)
        count += found
    parent = np.arange(count + 1, dtype=np.int32)

    def root(node: int) -> int:
        while parent[node] != node:
            parent[node] = parent[parent[node]]
            node = parent[node]
        return node

    across = edge_indices(size)
    borders = (labels[:, :, 0], labels[:, :, -1], labels[:, 0, :], labels[:, -1, :])
    for edge, border in enumerate(borders):
        opposite = labels.ravel()[across[:, edge]]
        for offset in (-1, 0, 1) if diagonal else (0,):
            first = border[:, max(0, offset) : size + min(0, offset)]
            second = opposite[:, max(0, -offset) : size + min(0, -offset)]
            for left, right in zip(first.ravel(), second.ravel(), strict=True):
                if left and right:
                    parent[root(int(left))] = root(int(right))
    while not np.array_equal(parent, parent[parent]):
        parent = parent[parent]
    totals = np.zeros(count + 1)
    for face in range(6):
        labels[face] = parent[labels[face]]
        totals += np.bincount(labels[face].ravel(), weights=areas.ravel(), minlength=count + 1)
    totals[0] = 0
    return labels, totals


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
    vectors: np.ndarray,
    sea_level_m: float = 0.0,
    sparse: bool = False,
    return_index: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Flood from a shared ocean or local outlets with individually prescribed elevations."""
    receiver = np.full(len(height), -1, np.int32)
    filled = height.copy()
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
            if not ocean[cell] and filled[other] < level:
                chord_sq = 0.0
                for axis in range(3):
                    chord_sq += (vectors[cell, axis] - vectors[other, axis]) ** 2
                slope = (level - filled[other]) / (2 * np.arcsin(np.sqrt(chord_sq) / 2))
                if slope > best:
                    receiver[cell] = other
                    best = slope
    if cursor != len(order) or (return_index is not None and not np.isfinite(filled).all()):
        raise ValueError("Incomplete cube drainage graph")
    visited = ocean.copy()
    for source in order:
        if receiver[source] < 0 or visited[source] or not visited[receiver[source]]:
            raise ValueError("Invalid downstream order on cube")
        visited[source] = True
    return filled, order, receiver


def geometry(size: int, radius: float) -> tuple[np.ndarray, np.ndarray]:
    areas = face_areas_km2(size, radius)
    vectors = np.empty((6 * size**2, 3))
    for start in range(0, len(vectors), 131072):
        stop = min(start + 131072, len(vectors))
        vectors[start:stop] = pixel_directions(np.arange(start, stop), size)
    return areas, vectors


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
    ground = np.ascontiguousarray(ground, dtype=np.float64)
    size = ground.shape[1]
    areas, vectors = geometry(size, radius)
    coast, extents = components(ground <= sea_level_m, areas, False)
    if extents.max() <= 0:
        raise ValueError("There is no ocean outlet; closed-world drainage is not supported")
    ocean = coast == extents.argmax()
    del coast, extents
    filled, order, receiver = flood(ground.ravel(), ocean.ravel(), halo(size), vectors, sea_level_m)
    del vectors
    depth = filled.reshape(ground.shape) - ground
    del ground
    depth[ocean] = 0
    labels, sizes = components(depth > 0, areas, True)
    lakes = classify_lakes(sizes, labels[depth > LAKE_MIN_FILL_M])[labels]
    del labels, depth, sizes
    levels = lake_levels(lakes, filled)
    del filled
    worker_budget(52 * ocean.size + 640 * len(levels) + 2**28, cap=1)
    monthly: list[dict[str, float]] = []
    submerged = np.flatnonzero(lakes)
    lake_ids = lakes.ravel()[submerged] - 1

    def observe(month: int, flow: np.ndarray, runoff: np.ndarray, budget: LakeBudget) -> None:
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
    return water, areas, monthly
