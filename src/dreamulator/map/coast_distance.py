"""Graph distance from land cells to the nearest ocean.

The terrain truth is materialized before the climate engine runs, so the
climate-provided ``distance_to_coast_km`` field does not exist yet.  The truth
detail uses the same quantity to taper ridges at the shore; this module
computes it directly from the mesh and its water classification.
"""

from __future__ import annotations

import heapq
import math
from typing import TYPE_CHECKING

import numpy as np

from .grid_columns import cell_column, neighbor_reader

if TYPE_CHECKING:
    from .models import SurfaceGrid


def coast_distance_km(mesh: SurfaceGrid, sea_level_m: float = 0.0) -> np.ndarray:
    """Shortest graph-path distance to an ocean cell, in kilometres.

    Ocean cells are ``water_class == "ocean"`` (or, for meshes without the
    classification, cells at or below sea level).  Landlocked cells that cannot
    reach the ocean keep infinity.
    """
    n = mesh.num_cells
    if n == 0:
        return np.empty(0, dtype=np.float64)
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)
    water = cell_column(mesh.cells, "water_class", object) == "ocean"
    if not water.any():
        water = cell_column(mesh.cells, "elevation") <= sea_level_m
    dist = np.full(n, np.inf, dtype=np.float64)
    dist[water] = 0.0
    neighbors = neighbor_reader(mesh.cells)
    heap: list[tuple[float, int]] = []
    radius_km = mesh_radius_km(mesh)

    def relax(index: int, distance: float) -> None:
        for other in neighbors(index):
            if not 0 <= other < n or dist[other] <= distance:
                continue
            dot = float(np.dot(xyz[index], xyz[other]))
            candidate = distance + math.acos(max(-1.0, min(1.0, dot))) * radius_km
            if candidate < dist[other]:
                dist[other] = candidate
                heapq.heappush(heap, (candidate, other))

    for origin in np.flatnonzero(water):
        relax(int(origin), 0.0)
    while heap:
        distance, index = heapq.heappop(heap)
        if distance <= dist[index]:
            relax(index, distance)
    return dist


def mesh_radius_km(mesh: SurfaceGrid) -> float:
    """Estimate the sphere radius from cell areas (fallback 6371 km)."""
    areas = cell_column(mesh.cells, "area_km2")
    total = float(np.nansum(areas))
    if total <= 0:
        return 6371.0
    return math.sqrt(total / (4.0 * math.pi))
