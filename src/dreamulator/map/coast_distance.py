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

from .grid_columns import cell_column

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
    water = np.asarray([cell.water_class == "ocean" for cell in mesh.cells], dtype=bool)
    if not water.any():
        water = np.asarray([cell.elevation <= sea_level_m for cell in mesh.cells], dtype=bool)
    dist = np.full(n, np.inf, dtype=np.float64)
    heap: list[tuple[float, int]] = []
    for index in np.flatnonzero(water):
        dist[index] = 0.0
        heap.append((0.0, int(index)))
    heapq.heapify(heap)
    radius_km = mesh_radius_km(mesh)
    while heap:
        d, i = heapq.heappop(heap)
        if d > dist[i]:
            continue
        for j in mesh.cells[i].neighbors:
            if not 0 <= j < n:
                continue
            dot = float(np.clip(np.dot(xyz[i], xyz[j]), -1.0, 1.0))
            step = math.acos(dot) * radius_km
            nd = d + step
            if nd < dist[j]:
                dist[j] = nd
                heapq.heappush(heap, (nd, j))
    return dist


def mesh_radius_km(mesh: SurfaceGrid) -> float:
    """Estimate the sphere radius from cell areas (fallback 6371 km)."""
    areas = cell_column(mesh.cells, "area_km2")
    total = float(np.nansum(areas))
    if total <= 0:
        return 6371.0
    return math.sqrt(total / (4.0 * math.pi))
