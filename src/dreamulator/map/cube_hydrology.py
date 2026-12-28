"""Route one globally connected drainage graph on an equiangular cube."""

from __future__ import annotations

import heapq
from typing import TYPE_CHECKING

import numpy as np
from numba import njit
from scipy import ndimage
from scipy.spatial import cKDTree

from .cube_grid import Edge, direction, edge_indices, from_engine_xyz, pixel_directions, solid_angle
from .prog_erosion import LAKE_MIN_FILL_M
from .world_hydrology import classify_lakes, lake_levels, route_world_water

if TYPE_CHECKING:
    from collections.abc import Callable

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


def face_areas_km2(size: int, radius: float) -> np.ndarray:
    areas = np.empty((size, size))
    for start in range(0, size, 64):
        rows = np.arange(start, min(size, start + 64))[:, None]
        areas[start : start + 64] = solid_angle(np.arange(size), rows, size) * radius**2
    if not abs(areas.sum() * 6 / (4 * np.pi * radius**2) - 1) < 1e-12:
        raise ValueError("Invalid cube surface area")
    return areas


def geometry(size: int, radius: float) -> tuple[np.ndarray, np.ndarray]:
    cols = np.arange(size)
    areas = face_areas_km2(size, radius)
    vectors = np.empty((6, size, size, 3))
    for start in range(0, size, 64):
        rows = np.arange(start, min(size, start + 64))[:, None]
        for face in range(6):
            vectors[face, start : start + 64] = direction(
                face, (cols + 0.5) / size, (rows + 0.5) / size
            )
    return areas, vectors.reshape(-1, 3)


def climate_input(
    climate: ClimateRunoff, areas: np.ndarray, vectors: np.ndarray | None = None
) -> Callable[[np.ndarray, bool], np.ndarray]:
    tree = cKDTree(from_engine_xyz(climate.positions))

    def sample(cells: np.ndarray, lake: bool) -> np.ndarray:
        depths = climate.lake_demand_mm if lake else climate.runoff_mm
        result = np.empty((len(cells), 12))
        for start in range(0, len(cells), 131072):
            batch = slice(start, start + 131072)
            part = cells[batch]
            sample_xyz = pixel_directions(part, len(areas)) if vectors is None else vectors[part]
            nearest = tree.query(sample_xyz)[1]
            result[batch] = (
                depths[nearest].astype(np.float32)
                * (areas.ravel()[part % areas.size] * 1000)[:, None]
            )
        if not np.isfinite(result).all() or (not lake and np.any(result < 0)):
            raise ValueError("Invalid monthly climate water volume")
        return result

    return sample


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
    del coast
    filled, order, receiver = flood(ground.ravel(), ocean.ravel(), halo(size), vectors, sea_level_m)
    depth = filled.reshape(ground.shape) - ground
    depth[ocean] = 0
    labels, sizes = components(depth > 0, areas, True)
    lakes = classify_lakes(sizes, labels[depth > LAKE_MIN_FILL_M])[labels]
    del labels, depth
    levels = lake_levels(lakes, filled)
    del filled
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

    water = route_world_water(
        ocean,
        order,
        receiver,
        lakes,
        levels,
        climate_input(climate, areas, vectors),
        cell_areas_km2=areas,
        observe_month=observe,
    )
    return water, areas, monthly
