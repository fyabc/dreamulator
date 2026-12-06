"""Plate-boundary segment graph and topology metrics.

The plate raster is a cell → plate map.  This module turns its cross-plate
edges into connected boundary segments for each plate pair and identifies the
cells that touch three or more plates (the CVT approximation of a triple
junction).  It is a read-only analysis layer: the generated plate labels stay
authoritative, and the segment graph is used for acceptance and downstream
boundary shaping.
"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field
from typing import TYPE_CHECKING, Any

import numpy as np

if TYPE_CHECKING:
    from .models import CVTMesh


@dataclass(frozen=True)
class BoundarySegment:
    """One connected boundary run between a pair of plates."""

    plate_a: str
    plate_b: str
    cell_count: int
    length_km: float
    junction_cells: int


@dataclass(frozen=True)
class BoundaryNetwork:
    """Boundary segments and triple-junction summary for one plate mosaic."""

    segments: list[BoundarySegment] = field(default_factory=list)
    junction_cells: int = 0
    pair_count: int = 0
    total_length_km: float = 0.0
    longest_segment_km: float = 0.0
    median_segment_km: float = 0.0
    segments_over_1500_km: int = 0

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


def extract_boundary_network(mesh: CVTMesh, cell_map: dict[int, str]) -> BoundaryNetwork:
    """Extract connected plate-pair boundary segments and triple junctions.

    Boundary cells are the cells with at least one neighbour on another plate.
    For every plate pair, connected boundary cells form one segment; a cell
    whose neighbourhood contains at least three distinct plate labels is a
    junction cell.  Segment length uses half a cell hop per boundary cell
    because each cell represents both sides of the contact.
    """
    n = mesh.num_cells
    if n == 0:
        return BoundaryNetwork()
    total_area = float(sum(c.area_km2 for c in mesh.cells))
    radius_km = math.sqrt(max(total_area, 1.0) / (4.0 * math.pi))
    hop_km = math.sqrt(4.0 * math.pi * radius_km**2 / n)

    pair_cells: dict[tuple[str, str], set[int]] = {}
    junction_cells: set[int] = set()
    for cid, cell in enumerate(mesh.cells):
        pid = cell_map.get(cid)
        if pid is None:
            continue
        nearby = {pid}
        is_boundary = False
        for nb in cell.neighbors:
            if not (0 <= nb < n):
                continue
            other = cell_map.get(nb)
            if other is None or other == pid:
                continue
            is_boundary = True
            nearby.add(other)
            key = (pid, other) if pid < other else (other, pid)
            pair_cells.setdefault(key, set()).add(cid)
        if is_boundary and len(nearby) >= 3:
            junction_cells.add(cid)

    segments: list[BoundarySegment] = []
    for (pa, pb), cells in sorted(pair_cells.items()):
        # Junction cells are the endpoints of boundary segments.  Removing them
        # before finding connected components prevents several distinct
        # contacts between the same plate pair from being concatenated across a
        # third plate.
        remaining = set(cells) - junction_cells
        if not remaining:
            remaining = set(cells)
        while remaining:
            start = next(iter(remaining))
            remaining.remove(start)
            stack = [start]
            component = [start]
            while stack:
                u = stack.pop()
                for nb in mesh.cells[u].neighbors:
                    if nb in remaining:
                        remaining.remove(nb)
                        stack.append(nb)
                        component.append(nb)
            junctions = sum(
                1
                for u in component
                for nb in mesh.cells[u].neighbors
                if nb in junction_cells
            )
            segments.append(
                BoundarySegment(
                    plate_a=pa,
                    plate_b=pb,
                    cell_count=len(component),
                    length_km=len(component) * hop_km / 2.0,
                    junction_cells=junctions,
                )
            )

    lengths = np.asarray([s.length_km for s in segments], dtype=np.float64)
    return BoundaryNetwork(
        segments=segments,
        junction_cells=len(junction_cells),
        pair_count=len(pair_cells),
        total_length_km=float(lengths.sum()) if lengths.size else 0.0,
        longest_segment_km=float(lengths.max()) if lengths.size else 0.0,
        median_segment_km=float(np.median(lengths)) if lengths.size else 0.0,
        segments_over_1500_km=int((lengths > 1500.0).sum()),
    )
