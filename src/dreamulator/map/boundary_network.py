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
    from collections.abc import Mapping

    from .models import SurfaceGrid


@dataclass(frozen=True)
class BoundaryPath:
    """Ordered Voronoi edges; cell pairs follow plate ID order, not traversal direction."""

    plates: tuple[str, str]
    vertices: tuple[int, ...]
    cells: tuple[tuple[int, int], ...]
    lengths_km: tuple[float, ...]


def trace_boundary_paths(
    mesh: SurfaceGrid, cell_map: Mapping[int, str], *, radius_km: float
) -> list[BoundaryPath]:
    """Trace actual contacts without crossing junctions or joining nearby parallel arms."""
    if not math.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("radius_km must be finite and positive")
    if cell_map and (len(mesh.regions) != mesh.num_cells or not len(mesh.vertices)):
        raise ValueError("Boundary paths require Voronoi regions and vertices")
    contacts: dict[tuple[int, int], tuple[int, int]] = {}
    links: dict[int, list[int]] = {}
    for cid, plate in cell_map.items():
        for neighbor in mesh.cells[cid].neighbors:
            if neighbor <= cid or neighbor not in cell_map or cell_map[neighbor] == plate:
                continue
            shared = set(mesh.regions[cid]).intersection(mesh.regions[neighbor])
            if len(shared) != 2:
                raise ValueError(f"Cells {cid} and {neighbor} do not share a unique edge")
            start, end = sorted(map(int, shared))
            if start < 0 or end >= len(mesh.vertices):
                raise ValueError(f"Missing contact vertices {start}, {end}")
            if (start, end) in contacts:
                raise ValueError(f"Duplicate contact on edge {start}, {end}")
            contacts[start, end] = (
                (cid, neighbor) if plate < cell_map[neighbor] else (neighbor, cid)
            )
            links.setdefault(start, []).append(end)
            links.setdefault(end, []).append(start)

    def edge(first: int, second: int) -> tuple[int, int]:
        return (first, second) if first < second else (second, first)

    def pair(first: int, second: int) -> tuple[str, str]:
        left, right = contacts[edge(first, second)]
        return cell_map[left], cell_map[right]

    stops = {
        vertex
        for vertex, others in links.items()
        if len(others) != 2 or pair(vertex, others[0]) != pair(vertex, others[1])
    }
    paths = []
    used: set[tuple[int, int]] = set()
    for start in sorted(links, key=lambda vertex: (vertex not in stops, vertex)):
        for following in sorted(links[start]):
            if edge(start, following) in used:
                continue
            vertices = [start]
            cells = []
            previous, current = start, following
            while edge(previous, current) not in used:
                key = edge(previous, current)
                used.add(key)
                cells.append(contacts[key])
                vertices.append(current)
                if current in stops:
                    break
                first, second = links[current]
                previous, current = current, second if previous == first else first
            points = np.array([mesh.vertices[vertex] for vertex in vertices], dtype=np.float64)
            norms = np.linalg.norm(points, axis=1, keepdims=True)
            if not np.isfinite(norms).all() or np.any(norms == 0):
                raise ValueError("Invalid contact vertex coordinates")
            points /= norms
            chord = np.linalg.norm(np.diff(points, axis=0), axis=1)
            lengths = 2 * radius_km * np.arcsin(np.minimum(chord / 2, 1))
            paths.append(
                BoundaryPath(
                    pair(start, following), tuple(vertices), tuple(cells), tuple(lengths.tolist())
                )
            )
    return paths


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


def extract_boundary_network(mesh: SurfaceGrid, cell_map: dict[int, str]) -> BoundaryNetwork:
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
                1 for u in component for nb in mesh.cells[u].neighbors if nb in junction_cells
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
