"""Tectonic plate generation on the spherical CVT mesh.

Algorithm (Cortial et al. 2019, "Procedural Tectonic Planets")
--------------------------------------------------------------
    1. Poisson-disc seed selection on the sphere
    2. Synchronous multi-source BFS → spherical Voronoi partition
    3. Boundary noise perturbation → organic edges
    4. Assign crust types via 5-octave fBm (continental / oceanic)
       — fractal coastlines with detail at all resolvable scales
    5. Assign Euler poles (rotation axis + angular velocity)

Step 3 follows Cortial et al. §3 "noise-warped geodetic distance":
a fraction of boundary cells are randomly reassigned to adjacent
plates, turning straight Voronoi edges into natural, irregular
boundaries.

References
----------
* Cortial, Y., Peytavie, A., Galin, E., & Guérin, E. (2019). Procedural
  Tectonic Planets. Computer Graphics Forum (Eurographics), 38(2), 1–11.
  https://doi.org/10.1111/cgf.13614
* Mandelbrot, B.B. (1967). "How Long Is the Coast of Britain? Statistical
  Self-Similarity and Fractional Dimension." *Science*, 156(3775), 636–638.
  — coastlines are fractal; fBm noise produces statistically self-similar
  crust boundaries (step 4, ``assign_crust_types``).
* weigert/SimpleTectonics — Poisson disc + GPU Voronoi.
  https://github.com/weigert/SimpleTectonics
"""

from __future__ import annotations

import heapq
import logging
import math
from collections import Counter, deque
from dataclasses import dataclass
from itertools import chain
from typing import TYPE_CHECKING, Any

import numpy as np

from .grid_columns import GridColumns
from .models import (
    EulerPole,
    PlateType,
    SurfaceGrid,
    TectonicPlate,
)
from .pipeline_types import lonlat_to_xyz
from .terrain_source_export import capture_source_field

if TYPE_CHECKING:
    from .pipeline_types import TerrainPipelineConfig
    from .tectonic_initialization import InitialTectonics

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Seed selection — Poisson-disc on sphere
# ---------------------------------------------------------------------------


def select_plate_seeds(
    mesh: SurfaceGrid,
    num_plates: int,
    rng: np.random.Generator,
    size_factor_min: float = -0.8,
    size_factor_max: float = 0.8,
) -> list[int]:
    """Select seed cells for tectonic plates (variable-density Poisson-disc).

    Picks *num_plates* random cells, rejecting candidates too close to
    already-selected seeds.  Each seed draws a random "size factor" that scales
    its minimum spacing, so seeds land at NON-uniform density and the resulting
    Voronoi plates have a skewed size distribution (a few large plates + several
    small ones), closer to Earth's power-law plate-size distribution than the
    near-equal sizes a uniform Poisson-disc sampling gives.

    Args:
        mesh: The CVT mesh.
        num_plates: Number of plates to create.
        rng: Random number generator.

    Returns:
        List of cell IDs to use as plate seeds.
    """
    n = mesh.num_cells
    if num_plates >= n:
        return list(range(n))

    candidates = list(range(n))
    rng.shuffle(candidates)

    seeds: list[int] = []
    seed_sep: list[float] = []
    # Base minimum angular separation: ~30% of the average spacing for N points
    # on a unit sphere (√(4π/N)).  Each seed scales this by a log-uniform size
    # factor — a large factor keeps neighbours far away (big plate), a small one
    # allows close packing (small plate).
    base_sep = np.sqrt(4 * np.pi / num_plates) * 0.3

    for cid in candidates:
        if len(seeds) >= num_plates:
            break

        cell = mesh.cells[cid]
        xyz = np.array([cell.x, cell.y, cell.z])
        size_factor = float(np.exp(rng.uniform(size_factor_min, size_factor_max)))
        sep = base_sep * size_factor

        too_close = False
        for sid in seeds:
            seed_xyz = np.array(
                [
                    mesh.cells[sid].x,
                    mesh.cells[sid].y,
                    mesh.cells[sid].z,
                ]
            )
            dot = np.clip(np.dot(xyz, seed_xyz), -1, 1)
            # Use the candidate's own spacing: small-spacing seeds can nestle
            # close to existing seeds (small plates), large-spacing seeds keep
            # clear (large plates) → skewed size distribution.
            if np.arccos(dot) < sep:
                too_close = True
                break

        if not too_close:
            seeds.append(cid)
            seed_sep.append(sep)

    # Fallback: if rejection sampling didn't find enough, take remaining
    if len(seeds) < num_plates:
        for cid in candidates:
            if cid not in seeds:
                seeds.append(cid)
            if len(seeds) >= num_plates:
                break

    return seeds


def _merge_single_neighbour_plates(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
) -> tuple[dict[int, str], set[str]]:
    """Absorb plates bordered by fewer than two neighbours.

    A one-neighbour plate is fully enclosed by that neighbour — a hole, not a
    plate.  The recursive roster keeps every region convex so this should not
    happen, but degenerate meshes can still produce it; merging keeps the
    roster valid before the tectonic stages.
    """
    new_map = dict(cell_map)
    removed: set[str] = set()
    for _ in range(8):
        by_plate: dict[str, list[int]] = {}
        for cid, pid in new_map.items():
            by_plate.setdefault(pid, []).append(cid)
        neighbours: dict[str, set[str]] = {}
        votes: dict[str, Counter[str]] = {}
        for pid, cids in by_plate.items():
            nb_set: set[str] = set()
            vote: Counter[str] = Counter()
            for cid in cids:
                for nb in mesh.cells[cid].neighbors:
                    other = new_map.get(nb)
                    if other is not None and other != pid:
                        nb_set.add(other)
                        vote[other] += 1
            neighbours[pid] = nb_set
            votes[pid] = vote
        enclaves = [pid for pid, nbs in neighbours.items() if len(nbs) < 2]
        if not enclaves:
            break
        for pid in sorted(enclaves):
            if pid not in by_plate or not votes[pid]:
                continue
            target = votes[pid].most_common(1)[0][0]
            for cid in by_plate[pid]:
                new_map[cid] = target
            removed.add(pid)
            del by_plate[pid]
    return new_map, removed


def _merge_disconnected_components(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
) -> tuple[dict[int, str], int]:
    """Keep each plate's largest connected component and merge the rest.

    Sub-seed expansion can leave a plate with exclaves: a neighbour's wavefront
    cuts through between two of its sub-seeds.  Every non-largest component is
    reassigned to its majority neighbouring plate, restoring plate connectivity
    without moving the main partition.  Iterates until stable.
    """
    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import connected_components

    new_map = dict(cell_map)
    merged = 0
    n = len(mesh.cells)
    offsets, neighbors = mesh_adjacency_csr(mesh)
    origins = np.repeat(np.arange(n, dtype=np.intp), np.diff(offsets).astype(np.intp))
    valid = (neighbors >= 0) & (neighbors < n)
    origins, neighbors = origins[valid], neighbors[valid]
    # A merge can give another plate a new exclave, so keep iterating until a
    # pass makes no change.  Four passes were enough for the legacy Poisson
    # path but not for a heavily warped roster cut.
    for _ in range(20):
        by_plate: dict[str, list[int]] = {}
        for cid, pid in new_map.items():
            by_plate.setdefault(pid, []).append(cid)
        labels = np.full(n, -1, dtype=np.int32)
        for label, cids in enumerate(by_plate.values()):
            labels[cids] = label
        same_plate = (labels[origins] >= 0) & (labels[origins] == labels[neighbors])
        graph = csr_matrix(
            (
                np.ones(int(same_plate.sum()), dtype=np.uint8),
                (origins[same_plate], neighbors[same_plate]),
            ),
            shape=(n, n),
        )
        _, components = connected_components(graph, directed=True, connection="strong")
        sizes = np.bincount(components)
        # Strong components are also the original DFS components whenever
        # their induced subgraphs have no one-way edges between them.
        separate = not np.any(same_plate & (components[origins] != components[neighbors]))
        changed = 0
        for pid, cids in by_plate.items():
            if len(cids) < 2 or sizes[components[cids[0]]] == len(cids):
                continue
            if separate:
                ids = np.asarray(cids, dtype=np.intp)
                groups = components[ids]
                largest = groups[np.argmax(sizes[groups])]
                cids = ids[groups != largest].tolist()
            # Use the original ordered traversal for fragments so tied
            # component sizes and neighbour votes keep their resolution.
            cellset = set(cids)
            seen: set[int] = set()
            comps: list[list[int]] = []
            for start in cids:
                if start in seen:
                    continue
                comp: list[int] = []
                stack = [start]
                seen.add(start)
                while stack:
                    u = stack.pop()
                    comp.append(u)
                    for nb in mesh.cells[u].neighbors:
                        if nb in cellset and nb not in seen:
                            seen.add(nb)
                            stack.append(nb)
                comps.append(comp)
            comps.sort(key=len, reverse=True)
            for comp in comps if separate else comps[1:]:
                votes: Counter[str] = Counter()
                for u in comp:
                    for nb in mesh.cells[u].neighbors:
                        other = new_map.get(nb)
                        if other is not None and other != pid:
                            votes[other] += 1
                if not votes:
                    continue
                target = votes.most_common(1)[0][0]
                for u in comp:
                    new_map[u] = target
                merged += 1
                changed += 1
        if not changed:
            break
    return new_map, merged


def _pair_boundary_segments(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
) -> list[tuple[tuple[str, str], list[int]]]:
    """Connected boundary-cell segments between each pair of plates.

    Returns ``[(pair, cells), ...]`` sorted longest first; each ``cells`` list
    holds boundary cells on both sides of that segment.  Used to place sliver
    carvings along existing boundaries.
    """
    n = mesh.num_cells
    pairs: dict[tuple[str, str], set[int]] = {}
    for cid, cell in enumerate(mesh.cells):
        pid = cell_map[cid]
        for nb in cell.neighbors:
            if 0 <= nb < n:
                other = cell_map.get(nb)
                if other is not None and other != pid:
                    key = (pid, other) if pid < other else (other, pid)
                    pairs.setdefault(key, set()).add(cid)
    segments: list[tuple[tuple[str, str], list[int]]] = []
    for key in sorted(pairs):
        remaining = pairs[key]
        while remaining:
            start = next(iter(remaining))
            remaining.discard(start)
            comp = [start]
            stack = [start]
            while stack:
                u = stack.pop()
                for nb in mesh.cells[u].neighbors:
                    if nb in remaining:
                        remaining.discard(nb)
                        comp.append(nb)
                        stack.append(nb)
            if len(comp) >= 6:
                segments.append((key, comp))
    segments.sort(key=lambda item: (-len(item[1]), item[0]))
    return segments


class _PlateCarving:
    """Ownership and the reusable mesh graph for a sequence of band cuts."""

    def __init__(self, mesh: SurfaceGrid, cell_map: dict[int, str]) -> None:
        from scipy.sparse import csr_matrix

        self.cell_map = cell_map
        self.members: dict[str, set[int]] = {}
        for cid, plate in cell_map.items():
            self.members.setdefault(plate, set()).add(cid)
        offsets, neighbors = mesh_adjacency_csr(mesh)
        n = mesh.num_cells
        self.graph = csr_matrix(
            (np.ones(len(neighbors), dtype=np.uint8), neighbors, offsets), shape=(n, n)
        )

    def size(self, plate: str) -> int:
        members = self.members.get(plate)
        return len(members) if members is not None else 0

    def move(self, cells: set[int] | list[int], origin: str, destination: str) -> None:
        self.members[origin].difference_update(cells)
        self.members.setdefault(destination, set()).update(cells)
        self.cell_map.update(dict.fromkeys(cells, destination))

    def keeps_donor_connected(self, donor: str, cut: set[int]) -> bool:
        from scipy.sparse.csgraph import breadth_first_order

        # Start at the lowest remaining cell, as in the ownership traversal.
        # Reachability uses outgoing mesh edges, including on hand-built grids.
        remaining = np.fromiter(self.members[donor].difference(cut), dtype=np.intp)
        if remaining.size < 2:
            return True
        graph = self.graph[remaining][:, remaining]
        visited = breadth_first_order(
            graph, int(remaining.argmin()), directed=True, return_predecessors=False
        )
        return len(visited) == remaining.size


def _carve_band_at(
    mesh: SurfaceGrid,
    carving: _PlateCarving,
    plate_id: str,
    target_cells: int,
    key: tuple[str, str],
    cells: list[int],
    path: list[int] | None,
    seed: int,
    *,
    max_aspect: float = 4.0,
    donor_hint: str | None = None,
    noise: np.ndarray | None = None,
) -> bool:
    """Carve an edge band of ``target_cells`` from a donor at a given seed.

    Grows a connected region from *seed* with a depth penalty, so the region
    hugs the boundary and elongates along it.  The band is restricted to a
    contiguous run of the chosen boundary segment around the seed; without
    that restriction the growth follows branches and produces filaments
    thousands of km across.  ``donor_hint`` forces the major plate as the
    donor when the microplate is being placed on its margin.  ``noise``
    modulates the depth cost so the outer edge varies in width, and a
    quadratic along-run penalty tapers both ends, so the result is a lobed
    sliver rather than a rectangular strip.  Rejects the attempt if the donor
    would be split. A successful carve updates both the ownership map and
    its plate membership index.
    """
    cell_map = carving.cell_map
    n = mesh.num_cells
    xyz = mesh.cell_xyz
    a, b = key
    if donor_hint is not None and donor_hint in (a, b):
        donor = donor_hint
    elif carving.size(a) >= carving.size(b):
        donor = a
    else:
        donor = b
    donor_size = carving.size(donor)
    if donor_size < max(3 * target_cells, int(0.02 * n)):
        return False
    if cell_map.get(seed) != donor:
        seed_candidates = [c for c in cells if cell_map.get(c) == donor]
        if not seed_candidates:
            return False
        seed_xyz = xyz[seed]
        seed = max(seed_candidates, key=lambda c: float(np.dot(xyz[c], seed_xyz)))
    # Restrict the band to a CONTIGUOUS RUN of THIS boundary segment around
    # the seed.  Allowing the whole segment lets the carve follow branches
    # and other segments of the same plate pair, producing branched
    # filaments thousands of km across.
    aspect = max(1.0, float(max_aspect))
    width_cells = max(2, int(round(math.sqrt(target_cells / aspect))))
    max_hops = max(3, int(round(target_cells / width_cells)))
    if path is None:
        path = _segment_path(mesh, cells)
    donor_path = [c for c in path if cell_map.get(c) == donor]
    if not donor_path:
        return False
    seed_xyz = xyz[seed]
    run_half = max(2, max_hops // 2)
    idx = max(
        range(len(donor_path)),
        key=lambda i: float(np.dot(xyz[donor_path[i]], seed_xyz)),
    )
    run = donor_path[max(0, idx - run_half) : idx + run_half + 1]
    seg_boundary = set(run)
    # Position along the run in [-1, 1]; the ends are made expensive so the
    # band tapers instead of ending in a square cut.
    run_pos = {
        c: (i - idx) / max(1, run_half)
        for i, c in enumerate(donor_path)
        if idx - run_half <= i <= idx + run_half
    }

    # Hop distance from the seed inside the donor, used to cap the band
    # length (otherwise boundary-following growth yields long thin ribbons).
    hop_dist: dict[int, int] = {seed: 0}
    hop_queue: deque[int] = deque([seed])
    while hop_queue:
        u = hop_queue.popleft()
        if hop_dist[u] >= max_hops + width_cells:
            continue
        for nb in mesh.cells[u].neighbors:
            if cell_map.get(nb) == donor and nb not in hop_dist:
                hop_dist[nb] = hop_dist[u] + 1
                hop_queue.append(nb)

    # Depth from THIS run's boundary cells, local to the band.  A
    # whole-donor 200k-cell BFS per attempt made the plates stage take
    # minutes; the carve only needs depth up to its target width.
    depth: dict[int, int] = {c: 0 for c in run}
    depth_queue: deque[int] = deque(run)
    depth_limit = width_cells + 2
    while depth_queue:
        u = depth_queue.popleft()
        if depth[u] >= depth_limit:
            continue
        for nb in mesh.cells[u].neighbors:
            if cell_map.get(nb) == donor and nb not in depth:
                depth[nb] = depth[u] + 1
                depth_queue.append(nb)

    dist: dict[int, float] = {seed: 1.0}
    heap: list[tuple[float, int]] = [(1.0, seed)]
    chosen: list[int] = []
    while heap and len(chosen) < target_cells:
        d, u = heapq.heappop(heap)
        if d > dist.get(u, 1e18):
            continue
        chosen.append(u)
        for nb in mesh.cells[u].neighbors:
            if cell_map.get(nb) != donor:
                continue
            if hop_dist.get(nb, 10**9) > max_hops + width_cells:
                continue
            on_boundary = any(cell_map.get(x) != donor for x in mesh.cells[nb].neighbors)
            if on_boundary:
                if nb not in seg_boundary:
                    continue  # stay on the chosen segment
                pos = run_pos.get(nb, 1.0)
                nd = d + 1.0 + 0.9 * pos * pos
            else:
                nz = float(noise[nb]) if noise is not None else 0.0
                depth_cost = max(0.03, 0.15 + 0.30 * nz)
                # Radial distance from the seat turns the boundary-parallel
                # strip into a lobed half-ellipse: the band cannot run away
                # along the margin and end in a long rectangular arm.
                radial = min(hop_dist.get(nb, 0), max_hops + width_cells) / max(1, max_hops)
                nd = (
                    d
                    + 1.0
                    + depth_cost * min(depth.get(nb, width_cells * 2), width_cells * 2)
                    + 0.7 * radial * radial
                )
            if nd < dist.get(nb, 1e18):
                dist[nb] = nd
                heapq.heappush(heap, (nd, nb))
    if len(chosen) < max(6, int(0.5 * target_cells)):
        return False

    cut = set(chosen)
    if not carving.keeps_donor_connected(donor, cut):
        return False
    carving.move(cut, donor, plate_id)
    return True


def _carve_one_sliver(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    plate_id: str,
    target_cells: int,
    segments: list[tuple[tuple[str, str], list[int], list[int] | None]],
    used: set[tuple[str, str]],
    max_aspect: float = 4.0,
) -> bool:
    """Carve an elongated edge sliver of ``target_cells`` from a large donor.

    Iterates boundary segments longest-first, takes the larger plate as donor,
    and grows a connected region from one boundary cell with a depth penalty,
    so the region hugs the boundary and elongates along it.  Returns True when
    the sliver was carved.
    """
    carving = _PlateCarving(mesh, cell_map)
    xyz = mesh.cell_xyz
    for si, (key, cells, path) in enumerate(segments[:8]):
        if key in used:
            continue
        a, b = key
        donor = a if carving.size(a) >= carving.size(b) else b
        seed_candidates = [c for c in cells if cell_map.get(c) == donor]
        if len(seed_candidates) < 3:
            continue
        # Single seed keeps the carved region connected by construction.
        ctr = np.asarray([xyz[c] for c in cells], dtype=np.float64).mean(axis=0)
        ctr /= np.linalg.norm(ctr) or 1.0
        seed = max(seed_candidates, key=lambda c: float(np.dot(xyz[c], ctr)))
        if path is None:
            path = _segment_path(mesh, cells)
            segments[si] = (key, cells, path)
        if _carve_band_at(
            mesh,
            carving,
            plate_id,
            target_cells,
            key,
            cells,
            path,
            seed,
            max_aspect=max_aspect,
        ):
            used.add(key)
            return True
    return False


def _major_boundary_seats(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    major_ids: set[str],
    count: int,
    spacing_km: float,
    radius_km: float,
) -> list[tuple[tuple[str, str], list[int], list[int], int, str]]:
    """Select boundary seats from regularly sampled major-plate margins.

    After the first sorted candidate, each pick maximizes the minimum dot
    product with the selected seats. Ties go to the first remaining candidate
    in sorted order. Each result is (pair, segment cells, path, seed cell,
    major plate).
    """
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)
    n = mesh.num_cells
    hop_km = float(np.sqrt(4.0 * np.pi * float(radius_km) ** 2 / n))
    step = max(2, int(round(max(1.0, spacing_km) / 2.0 / hop_km)))
    candidates: list[tuple[tuple[str, str], list[int], list[int], int, str]] = []
    for key, cells in _pair_boundary_segments(mesh, cell_map):
        a, b = key
        if a in major_ids and b in major_ids:
            major = (
                a
                if sum(1 for c in cells if cell_map.get(c) == a)
                >= sum(1 for c in cells if cell_map.get(c) == b)
                else b
            )
        elif a in major_ids:
            major = a
        elif b in major_ids:
            major = b
        else:
            continue
        path = _segment_path(mesh, cells)
        if len(path) < 3:
            continue
        for i in range(0, len(path), step):
            seed = path[i]
            if cell_map.get(seed) != major:
                continue
            candidates.append((key, cells, path, seed, major))
    if not candidates:
        return []
    candidates.sort(key=lambda item: (item[0], item[3]))
    selected: list[tuple[tuple[str, str], list[int], list[int], int, str]] = [candidates.pop(0)]
    scores: list[float] = []
    while candidates and len(selected) < count:
        latest_xyz = xyz[selected[-1][3]]
        # Each candidate already has the minimum over the earlier seats.
        # Add the newest dot product without changing the sorted tie-break.
        latest_scores = [float(np.dot(xyz[item[3]], latest_xyz)) for item in candidates]
        scores = (
            [min(previous, latest) for previous, latest in zip(scores, latest_scores, strict=True)]
            if scores
            else latest_scores
        )
        best_index = 0
        best_score = -2.0
        for i, score in enumerate(scores):
            if score > best_score:
                best_score = score
                best_index = i
        selected.append(candidates.pop(best_index))
        scores.pop(best_index)
    return selected


def _carve_small_plate_slivers(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    target_by_id: dict[str, float],
    max_area: float,
    max_aspect: float = 4.0,
    max_slivers: int = 32,
    *,
    spacing_km: float = 1500.0,
    radius_km: float = 6371.0,
    noise: np.ndarray | None = None,
) -> dict[int, str]:
    """Recut small plates as edge bands spread along major-plate margins.

    The BSP roster generates small plates as convex leaves, and depending on
    how the recursive split groups them they can end up clustered in one
    region.  On Earth microplates sit on the margins of the large plates
    (Nazca, Cocos and Juan de Fuca along the Pacific; Anatolian and Aegean
    along Eurasia).  Here every target below ``max_area`` that is large enough
    to carve is dissolved into its neighbour and re-carved on a major margin.
    Seats are sampled along all major boundaries and chosen farthest-first,
    so the microplates are distributed around the large plates instead of
    forming a cluster.  A failed carve restores the original leaf, keeping
    the plate count and area distribution intact.
    """
    n = mesh.num_cells
    counts = Counter(cell_map.values())
    # A band needs enough cells to be connected at all.  At 200k cells,
    # 0.01% of the surface is ~20 cells; smaller targets are left as convex
    # leaves instead of being dissolved and re-carved unsuccessfully.
    min_cells = max(6, int(round(0.0001 * n)))
    small = [pid for pid, count in counts.items() if count / n < max_area and count >= min_cells]
    if not small:
        return cell_map
    small = sorted(small, key=lambda pid: target_by_id.get(pid, 0.0))
    if max_slivers > 0:
        small = small[:max_slivers]

    groups: dict[str, list[int]] = {}
    for cid, pid in cell_map.items():
        groups.setdefault(pid, []).append(cid)
    major_count = min(7, len(target_by_id))
    major_ids = {pid for pid in sorted(target_by_id, key=lambda p: -target_by_id[p])[:major_count]}
    major_ids &= set(counts)
    seats = _major_boundary_seats(
        mesh, cell_map, major_ids, max(1, 2 * len(small)), spacing_km, radius_km
    )
    carving = _PlateCarving(mesh, cell_map)
    seat_index = 0
    carved = 0
    carved_ids: set[str] = set()
    for pid in sorted(small, key=lambda p: -target_by_id.get(p, 0.0)):
        cids = [c for c in groups.get(pid, []) if cell_map.get(c) == pid]
        if not cids:
            continue
        votes: Counter[str] = Counter()
        for cid in cids:
            for nb in mesh.cells[cid].neighbors:
                other = cell_map.get(nb)
                if other is not None and other != pid:
                    votes[other] += 1
        if not votes:
            continue
        target = votes.most_common(1)[0][0]
        carving.move(cids, pid, target)
        target_cells = max(6, int(round(target_by_id.get(pid, 0.0) * n)))
        success = False
        while seat_index < len(seats) and not success:
            key, cells, path, seed, major = seats[seat_index]
            seat_index += 1
            success = _carve_band_at(
                mesh,
                carving,
                pid,
                target_cells,
                key,
                cells,
                path,
                seed,
                max_aspect=float(max_aspect),
                donor_hint=major,
                noise=noise,
            )
        if success:
            carved += 1
            carved_ids.add(pid)
            groups[target] = [c for c in groups.get(target, []) if cell_map.get(c) == target]
            groups[target].extend(cids)
            groups[pid] = []
        else:
            # Restore the convex leaf: dissolving it without a successful
            # carve would silently hand its area to the majority neighbour.
            carving.move(cids, target, pid)

    if carved_ids and noise is not None:
        _roughen_microplates(mesh, cell_map, carved_ids, noise)
    cell_map, merged = _merge_disconnected_components(mesh, cell_map)
    logger.info(
        "  Plate roster: %d/%d small plates spread along major margins, merged %d fragments",
        carved,
        len(small),
        merged,
    )
    return cell_map


def _roughen_microplates(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    plate_ids: set[str],
    noise: np.ndarray,
    *,
    passes: int = 2,
    threshold: float = 0.15,
) -> None:
    """Break the straight edges of freshly carved microplates.

    A carved band inherits the donor's boundary on its inner side and a
    constant-width offset on its outer side, so it reads as a rectangular
    strip.  Adjacent-cell swaps across the microplate's boundary, driven by
    the same medium-scale noise field used for the carve, crenulate both
    sides without changing the plate's area or breaking its contact with the
    donor.  Only the microplate's own cells move; the rest of the partition
    is untouched.
    """
    n = mesh.num_cells
    groups: dict[str, set[int]] = {pid: set() for pid in sorted(plate_ids)}
    for cid, pid in cell_map.items():
        if pid in groups:
            groups[pid].add(cid)
    for pid, cells in groups.items():
        for _ in range(passes):
            visited: set[int] = set()
            for cid in list(cells):
                if cid in visited or cell_map.get(cid) != pid:
                    continue
                for nb in mesh.cells[cid].neighbors:
                    if not (0 <= nb < n) or nb in visited:
                        continue
                    other = cell_map.get(nb)
                    if other is None or other == pid:
                        continue
                    if float(noise[cid]) - float(noise[nb]) <= threshold:
                        continue
                    cell_map[cid] = other
                    cell_map[nb] = pid
                    cells.discard(cid)
                    cells.add(nb)
                    visited.add(cid)
                    visited.add(nb)
                    break


def _segment_path(mesh: SurfaceGrid, cells: list[int]) -> list[int]:
    """Order a boundary segment's cells along its graph diameter.

    Returns cells from one end of the segment to the other, so a contiguous
    slice is a contiguous stretch of the boundary (used to place wedges).
    """
    cellset = set(cells)
    if not cellset:
        return []
    start = min(cellset)

    def farthest(src: int) -> tuple[int, dict[int, int]]:
        parent = {src: -1}
        order = [src]
        head = 0
        while head < len(order):
            u = order[head]
            head += 1
            for nb in mesh.cells[u].neighbors:
                if nb in cellset and nb not in parent:
                    parent[nb] = u
                    order.append(nb)
        return order[-1], parent

    end_a, _ = farthest(start)
    end_b, parent = farthest(end_a)
    path: list[int] = []
    cur = end_b
    while cur != -1:
        path.append(cur)
        cur = parent.get(cur, -1)
    path.reverse()
    return path


def _plate_is_connected(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    plate_id: str,
    exclude: set[int],
) -> bool:
    cells = [c for c, p in cell_map.items() if p == plate_id and c not in exclude]
    if not cells:
        return True
    seen = {cells[0]}
    stack = [cells[0]]
    while stack:
        u = stack.pop()
        for nb in mesh.cells[u].neighbors:
            if cell_map.get(nb) == plate_id and nb not in exclude and nb not in seen:
                seen.add(nb)
                stack.append(nb)
    return len(seen) == len(cells)


def _carve_boundary_wedges(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    *,
    radius_km: float,
    max_segment_km: float,
    wedge_length_km: float,
    wedge_width_km: float,
    max_wedges: int,
    first_index: int = 200,
) -> dict[int, str]:
    """Split over-long inter-plate contacts with small cross-boundary plates.

    For each boundary segment longer than ``max_segment_km``, a band
    ``wedge_length_km`` long and ``wedge_width_km`` deep on each side is cut
    from the two adjacent plates at the segment midpoint.  The new plate
    straddles the contact, so that contact becomes two shorter contacts; both
    donors must stay connected or the wedge is rejected.  Wedges are small
    (tens of cells) but break the long arcs that make plate maps read as
    Voronoi circles.
    """
    n = mesh.num_cells
    hop_km = math.sqrt(4.0 * math.pi * radius_km**2 / n)
    half = max(1, int(round(float(wedge_length_km) / hop_km / 2.0)))
    depth = max(1, int(round(float(wedge_width_km) / hop_km)))
    created = 0
    for key, cells in _pair_boundary_segments(mesh, cell_map):
        if created >= max_wedges:
            break
        a, b = key
        valid = [c for c in cells if cell_map.get(c) in (a, b)]
        if len(valid) < 6:
            continue
        if (len(valid) / 2.0) * hop_km < max_segment_km:
            continue
        path = _segment_path(mesh, valid)
        if len(path) < 5:
            continue
        mid = len(path) // 2
        run = path[max(0, mid - half) : mid + half + 1]
        band = set(run)
        frontier = list(run)
        for _ in range(depth):
            nxt: list[int] = []
            for u in frontier:
                for nb in mesh.cells[u].neighbors:
                    if cell_map.get(nb) in (a, b) and nb not in band:
                        band.add(nb)
                        nxt.append(nb)
            frontier = nxt
        owners = {cell_map.get(c) for c in band}
        if a not in owners or b not in owners:
            continue
        if not (
            _plate_is_connected(mesh, cell_map, a, band)
            and _plate_is_connected(mesh, cell_map, b, band)
        ):
            continue
        pid = f"plate_{first_index + created:03d}"
        for c in band:
            cell_map[c] = pid
        created += 1
    if created:
        logger.info("  Plate roster: %d cross-boundary wedges", created)
    return cell_map


def _merge_small_plates(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    min_area_fraction: float,
) -> tuple[dict[int, str], int]:
    """Merge plates below ``min_area_fraction`` into their majority neighbour.

    The rank-size roster can produce a long tail of sub-0.2% fragments that
    add map clutter without contributing tectonic structure.  Each is absorbed
    by the neighbour sharing most of its boundary (area stays conserved and the
    neighbour remains connected).  Repeats until no plate is below the
    threshold or nothing changes.
    """
    cell_area = np.array([c.area_km2 for c in mesh.cells], dtype=np.float64)
    total_area = float(cell_area.sum())
    merged = 0
    for _ in range(8):
        by_plate: dict[str, list[int]] = {}
        for cid, pid in cell_map.items():
            by_plate.setdefault(pid, []).append(cid)
        small = sorted(
            (
                pid
                for pid, cids in by_plate.items()
                if float(cell_area[np.asarray(cids, dtype=np.int64)].sum()) / total_area
                < min_area_fraction
            ),
            key=lambda pid: len(by_plate[pid]),
        )
        if not small:
            break
        # Current area of every plate, used to spread absorbed fragments
        # across neighbours instead of growing the largest one.
        area = {
            pid: float(cell_area[np.asarray(cids, dtype=np.int64)].sum())
            for pid, cids in by_plate.items()
        }
        changed = 0
        for pid in small:
            if pid not in by_plate:
                continue
            votes: Counter[str] = Counter()
            for cid in by_plate[pid]:
                for nb in mesh.cells[cid].neighbors:
                    other = cell_map.get(nb)
                    if other is not None and other != pid:
                        votes[other] += 1
            if not votes:
                continue
            # Prefer the SMALLEST neighbour with a non-negligible shared
            # boundary, so one large plate does not accumulate every fragment
            # and turn into a long composite ribbon.
            top_votes = max(votes.values())
            candidates = [q for q, v in votes.items() if v >= max(1, 0.1 * top_votes)]
            target = min(candidates, key=lambda q: area.get(q, 0.0))
            for cid in by_plate[pid]:
                cell_map[cid] = target
            area[target] = area.get(target, 0.0) + area.get(pid, 0.0)
            by_plate.setdefault(target, []).extend(by_plate[pid])
            del by_plate[pid]
            merged += 1
            changed += 1
        if not changed:
            break
    return cell_map, merged


def _resample_area_targets(shares: list[float], count: int) -> np.ndarray:
    """Resample an empirical plate-area distribution to *count* ranks.

    The table is sorted largest first.  Its empirical quantile function is
    interpolated in log-share space at the quantiles of the requested ranks,
    which preserves the shape of Earth's distribution when the counts match
    and degrades gracefully when they do not.  Quantiles outside the table
    clamp to its end points; in particular ranks beyond the table's length
    all receive the smallest observed share (a real minimum plate size rather
    than an extrapolated sub-cell sliver).
    """
    values = np.asarray([v for v in shares if v > 0.0], dtype=np.float64)
    if values.size == 0:
        raise ValueError("plate_area_target_shares contains no positive values")
    values.sort()
    values = values[::-1]
    m = values.size
    if count == m:
        return values
    q_src = (np.arange(m) + 0.5) / m
    q_dst = (np.arange(count) + 0.5) / count
    targets = np.exp(np.interp(q_dst, q_src, np.log(values)))
    return targets


def _restore_ocean_microplates(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    target_count: int,
    *,
    target_fraction: float,
    spacing_km: float,
    radius_km: float,
    seed: int,
    target_aspect: float = 3.0,
) -> tuple[dict[int, str], int]:
    """Carve new microplates along oceanic margins after continental welding.

    Continental protection can remove every plate that lived wholly inside a
    continent, leaving a roster that is too sparse in the ocean.  This pass
    samples boundary seats on the largest remaining plates, rejects contacts
    dominated by continental crust, and carves a small connected band from the
    donor.  New ids are created here; ``assign_euler_poles`` later fits their
    motion from the global velocity field.
    """
    from .noise_kernels import fbm_on_points

    n = mesh.num_cells
    if target_fraction <= 0.0:
        return cell_map, 0
    counts = Counter(cell_map.values())
    current = len(counts)
    if target_count <= current:
        return cell_map, 0
    major_ids = {pid for pid, _ in counts.most_common(min(10, len(counts)))}
    seats = _major_boundary_seats(
        mesh,
        cell_map,
        major_ids,
        max(8, 24 * (target_count - current)),
        spacing_km,
        radius_km,
    )
    if not seats:
        return cell_map, 0
    noise = fbm_on_points(
        mesh.cell_xyz[:, 0],
        mesh.cell_xyz[:, 1],
        mesh.cell_xyz[:, 2],
        seed + 17200,
        octaves=3,
        lacunarity=2.0,
        persistence=0.5,
        base_freq=2.0 * math.pi * float(radius_km) / 260.0,
    )
    target_cells = max(24, int(round(target_fraction * n)))
    next_index = 1 + max(
        (
            int(pid.split("_")[1])
            for pid in counts
            if pid.startswith("plate_") and pid.split("_")[1].isdigit()
        ),
        default=-1,
    )
    added = 0
    carving = _PlateCarving(mesh, cell_map)
    for key, cells, path, seat, major in seats:
        if current + added >= target_count:
            break
        if not cells:
            continue
        ocean = sum(
            1 for cid in cells if getattr(mesh.cells[cid], "crust_type", "") != "continental"
        )
        if ocean / len(cells) < 0.75:
            continue
        pid = f"plate_{next_index + added:03d}"
        if _carve_band_at(
            mesh,
            carving,
            pid,
            target_cells,
            key,
            cells,
            path,
            seat,
            max_aspect=max(1.0, float(target_aspect)),
            donor_hint=major,
            noise=noise,
        ):
            added += 1
    if added:
        cell_map, stranded = _merge_disconnected_components(mesh, cell_map)
        logger.info(
            "  Ocean microplates: added %d plates (target %d, stranded %d)",
            added,
            target_count,
            stranded,
        )
    return cell_map, added


def plate_area_targets(
    config: TerrainPipelineConfig, count: int, rng: np.random.Generator
) -> np.ndarray:
    """Return ranked area fractions before discretization or microplate carving."""
    empirical = config.plate_area_target_shares
    if empirical:
        weights = _resample_area_targets(list(empirical), count)
    else:
        ranks = np.arange(1, count + 1, dtype=np.float64)
        weights = ranks ** (-max(0.0, float(config.plate_area_power_law)))
    scatter = max(0.0, float(config.plate_area_scatter))
    if scatter > 0.0 and not empirical:
        # The empirical table already carries the observed scatter; perturbing
        # it would defeat matching the reference distribution.
        weights = weights * rng.lognormal(0.0, scatter, size=count)
    targets = weights / weights.sum()
    order = np.argsort(-targets)
    return np.asarray(targets[order])


def generate_plate_roster(
    mesh: SurfaceGrid,
    config: TerrainPipelineConfig,
    rng: np.random.Generator,
) -> dict[int, str]:
    """Generate the whole plate roster at once from a target area distribution.

    Plate areas follow either an empirical target distribution
    (``plate_area_target_shares``, Earth's PB2002 areas by default) or a
    normalized rank-size power law ``area_i ∝ i^-exponent``, with optional
    log-normal scatter.  The mesh is split recursively by great-circle cuts:

    1. split the target list into two groups with balanced area sums;
    2. cut the current convex region by a random great circle through its
       centroid, placing the cut so each side gets its group's share of cells
       (CVT cells are equal-area, so count fraction = area fraction);
    3. recurse until every group is a single plate.

    Without the optional cut warp every region is an intersection of
    half-spaces, hence a convex spherical polygon.  ``plate_cut_warp`` turns
    each cut into a medium-wavelength fBm surface, so plate margins acquire
    bays and headlands instead of staying straight convex arcs.  Areas still
    match the target distribution exactly (the cut is a quantile of the
    perturbed projection); a connectivity cleanup then removes any piece a
    wavy cut strands.  The recursive split is O(n log N) — one pass, no
    calibration loop.
    """
    from .noise_kernels import fbm_on_points

    n = mesh.num_cells
    count = max(1, min(int(config.num_plates), n))
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)

    targets = plate_area_targets(config, count, rng)

    owner = np.full(n, -1, dtype=np.int64)

    def split(
        cells: np.ndarray, plate_idx: list[int], group_targets: list[float], level: int = 0
    ) -> None:
        if len(plate_idx) == 1:
            owner[cells] = plate_idx[0]
            return
        if len(cells) == 1:
            # Degenerate: fewer cells than plates; give the cell to the largest
            # remaining target and let the one-neighbour merge clean up.
            owner[cells] = plate_idx[0]
            return
        # Balance the target list into two groups (greedy, largest first).
        order_t = np.argsort(-np.asarray(group_targets))
        group_a: list[int] = []
        group_b: list[int] = []
        sum_a = sum_b = 0.0
        for oi in order_t:
            if sum_a <= sum_b:
                group_a.append(int(oi))
                sum_a += group_targets[oi]
            else:
                group_b.append(int(oi))
                sum_b += group_targets[oi]
        ratio = sum_a / (sum_a + sum_b)

        ctr = xyz[cells].mean(axis=0)
        ctr /= np.linalg.norm(ctr) or 1.0
        # Cut across the region's LONG axis: the piece boundaries become
        # approximately perpendicular to its elongation, so repeated balanced
        # splits converge to compact leaves instead of thin slabs.  Isotropic
        # regions (the root sphere, round mid-level nodes) fall back to a
        # random great circle, which is the only sensible direction there.
        e1 = np.cross(ctr, np.array([0.0, 0.0, 1.0]))
        if np.linalg.norm(e1) < 1e-6:
            e1 = np.cross(ctr, np.array([0.0, 1.0, 0.0]))
        e1 /= np.linalg.norm(e1) or 1.0
        e2 = np.cross(ctr, e1)
        uv = np.stack([xyz[cells] @ e1, xyz[cells] @ e2], axis=1)
        uv -= uv.mean(axis=0)
        evals, evecs = np.linalg.eigh(uv.T @ uv / max(len(cells), 1))
        if evals[0] > 0.0 and evals[1] / evals[0] > 1.2:
            normal = e1 * float(evecs[0, 1]) + e2 * float(evecs[1, 1])
        else:
            tangent = rng.standard_normal(3)
            tangent -= ctr * float(np.dot(ctr, tangent))
            norm = float(np.linalg.norm(tangent))
            tangent = tangent / norm if norm > 1e-12 else np.array([0.0, 0.0, 1.0])
            normal = np.cross(ctr, tangent)
            normal /= np.linalg.norm(normal) or 1.0

        projection = xyz[cells] @ normal
        if config.plate_cut_warp > 0.0:
            # The warp amplitude shrinks with the region's angular size, so a
            # big plate gets broad bays while a 0.1% leaf keeps a nearly
            # straight cut.  The wavelength is physical (km), not tied to the
            # region, so every boundary carries the same 1,500 km-scale
            # meander.
            amp = float(config.plate_cut_warp) * math.sqrt(len(cells) / n)
            noise = fbm_on_points(
                xyz[cells, 0],
                xyz[cells, 1],
                xyz[cells, 2],
                config.seed + 8300 + level * 137,
                octaves=2,
                lacunarity=2.0,
                persistence=0.5,
                base_freq=2.0
                * math.pi
                * float(config.radius_km)
                / max(1.0, float(config.plate_cut_warp_scale_km)),
            )
            projection = projection + amp * noise
        k = int(round(len(cells) * ratio))
        k = max(1, min(len(cells) - 1, k))
        cell_order = np.argsort(projection)
        split(
            cells[cell_order[:k]],
            [plate_idx[i] for i in group_a],
            [group_targets[i] for i in group_a],
            level + 1,
        )
        split(
            cells[cell_order[k:]],
            [plate_idx[i] for i in group_b],
            [group_targets[i] for i in group_b],
            level + 1,
        )

    split(np.arange(n, dtype=np.int64), list(range(count)), targets.tolist())

    cell_map = {cid: f"plate_{int(owner[cid]):03d}" for cid in range(n)}
    target_by_id = {f"plate_{i:03d}": targets[i] for i in range(count)}
    if config.plate_cut_warp > 0.0:
        cell_map, stranded = _merge_disconnected_components(mesh, cell_map)
        if stranded:
            logger.info("  Plate roster: merged %d fragments from warped cuts", stranded)
    if config.plate_sliver_max_area > 0.0:
        carve_noise = fbm_on_points(
            xyz[:, 0],
            xyz[:, 1],
            xyz[:, 2],
            config.seed + 13100,
            octaves=3,
            lacunarity=2.0,
            persistence=0.5,
            base_freq=2.0 * math.pi * float(config.radius_km) / 220.0,
        )
        cell_map = _carve_small_plate_slivers(
            mesh,
            cell_map,
            target_by_id,
            float(config.plate_sliver_max_area),
            float(config.plate_sliver_max_aspect),
            int(config.plate_max_slivers),
            spacing_km=float(config.plate_micro_spacing_km),
            radius_km=float(config.radius_km),
            noise=carve_noise,
        )
    if config.plate_wedge_max_segment_km > 0.0:
        cell_map = _carve_boundary_wedges(
            mesh,
            cell_map,
            radius_km=config.radius_km,
            max_segment_km=float(config.plate_wedge_max_segment_km),
            wedge_length_km=float(config.plate_wedge_length_km),
            wedge_width_km=float(config.plate_wedge_width_km),
            max_wedges=int(config.plate_max_wedges),
        )

    if config.plate_min_area > 0.0:
        cell_map, merged_small = _merge_small_plates(mesh, cell_map, float(config.plate_min_area))
        if merged_small:
            logger.info("  Plate roster: merged %d plates below the area floor", merged_small)
    cell_map, removed = _merge_single_neighbour_plates(mesh, cell_map)
    if removed:
        logger.info("  Plate roster: merged %d one-neighbour plates", len(removed))
    present = sorted(set(cell_map.values()))
    actual = np.array([sum(1 for v in cell_map.values() if v == pid) / n for pid in present])
    rel_err = max(
        (
            abs(actual[i] / max(target_by_id[pid], 1e-9) - 1.0)
            for i, pid in enumerate(present)
            if pid in target_by_id
        ),
        default=0.0,
    )
    logger.info(
        "  Plate roster: %d plates, power law %.2f, max area error %.1f%%",
        len(present),
        config.plate_area_power_law,
        100.0 * rel_err,
    )
    return cell_map


def _connected_components(mesh: SurfaceGrid, labels: np.ndarray) -> list[list[int]]:
    """Connected components of the cells where ``labels[i]`` is True.

    Deterministic: cells are swept in index order and components are returned
    in first-touch order (ties broken by cell index).
    """
    n = mesh.num_cells
    comps: list[list[int]] = []
    seen = np.zeros(n, dtype=np.bool_)
    for start in range(n):
        if not labels[start] or seen[start]:
            continue
        comp: list[int] = []
        stack = [start]
        seen[start] = True
        while stack:
            cid = stack.pop()
            comp.append(cid)
            for nb in mesh.cells[cid].neighbors:
                if labels[nb] and not seen[nb]:
                    seen[nb] = True
                    stack.append(nb)
        comps.append(comp)
    return comps


def _largest_component_share(mesh: SurfaceGrid, mask: np.ndarray) -> float:
    """Area share of the largest connected component of *mask* (0 if empty)."""
    total = float(sum(cell.area_km2 for cell, keep in zip(mesh.cells, mask, strict=True) if keep))
    if total <= 0.0:
        return 0.0
    largest = 0.0
    for comp in _connected_components(mesh, mask):
        area = float(sum(mesh.cells[cid].area_km2 for cid in comp))
        largest = max(largest, area)
    return largest / total


def select_geography_seeds(
    mesh: SurfaceGrid,
    mask: np.ndarray,
    field: np.ndarray,
    num_plates: int,
) -> list[int]:
    """Select plate seeds aligned to authored geography (§5 方案 2).

    Continents are plates and oceans are plates: each connected continental or
    oceanic region of at least ``0.5%`` of the surface gets one seed at its
    interior (the cell with the largest ``|field|`` — deepest land or deepest
    ocean).  Remaining seeds are placed by farthest-point sampling over non-coast
    cells, spreading plates evenly while keeping every seed off a coastline.  The
    resulting Voronoi partition has boundaries near continental margins instead of
    through continent interiors / ocean basins.

    Fully deterministic (no RNG): component order follows cell index, and the
    interior/farthest picks use ``max``/``argmax`` with stable tie-breaking.
    """
    n = mesh.num_cells
    xyz = mesh.cell_xyz

    # Non-coast cells: every neighbour has the same crust type.
    interior = np.ones(n, dtype=np.bool_)
    for i in range(n):
        for nb in mesh.cells[i].neighbors:
            if mask[nb] != mask[i]:
                interior[i] = False
                break

    comps = _connected_components(mesh, mask) + _connected_components(mesh, ~mask)
    return geography_seed_indices(xyz, field, interior, comps, num_plates)


def geography_seed_indices(
    xyz: np.ndarray,
    field: np.ndarray,
    interior: np.ndarray,
    comps: list[list[int]],
    num_plates: int,
) -> list[int]:
    """Choose interior anchors from connected regions on equal-area probes."""
    n = len(xyz)
    min_size = max(1, int(n * 0.005))
    comps = [c for c in comps if len(c) >= min_size]
    comps.sort(key=len, reverse=True)

    seeds: list[int] = []
    used: set[int] = set()
    for comp in comps:
        if len(seeds) >= num_plates:
            break
        cands = [i for i in comp if interior[i]] or comp
        best = max(cands, key=lambda i: abs(field[i]))
        if best in used:
            continue
        seeds.append(best)
        used.add(best)

    # Farthest-point sampling over the remaining non-coast cells to reach
    # ``num_plates``.  This splits the largest regions further while keeping a
    # near-uniform spread (and the power-law size skew is inherited from the
    # component sizes, not the seed spacing).
    cand_idx = np.array([i for i in range(n) if interior[i] and i not in used], dtype=np.int64)
    if not seeds and len(cand_idx) > 0:
        # No component reached min_size (tiny authored geography): start from
        # the deepest-interior cell.
        best = int(cand_idx[int(np.argmax(np.abs(field[cand_idx])))])
        seeds.append(best)
        used.add(best)
        cand_idx = cand_idx[cand_idx != best]

    if seeds:
        seed_xyz = xyz[np.asarray(seeds, dtype=np.int64)]
        while len(seeds) < num_plates and len(cand_idx) > 0:
            dots = np.clip(xyz[cand_idx] @ seed_xyz.T, -1.0, 1.0)
            nearest = np.arccos(dots).min(axis=1)
            j = int(np.argmax(nearest))
            new_cell = int(cand_idx[j])
            seeds.append(new_cell)
            seed_xyz = np.vstack([seed_xyz, xyz[new_cell]])
            cand_idx = np.delete(cand_idx, j)

    return seeds


# ---------------------------------------------------------------------------
# Spherical Voronoi partition — synchronous multi-source BFS
# ---------------------------------------------------------------------------
#
# Cortial et al. (2019) §3: each surface point is assigned to the nearest
# seed centroid, producing a spherical Voronoi diagram.  On the CVT graph
# we compute this via synchronous BFS — all seeds expand one layer per
# round, so every cell joins the plate whose wavefront reaches it first.
# Voronoi cells are convex in graph space → plates never enclose each other.


def _voronoi_partition(
    mesh: SurfaceGrid,
    seeds: list[int],
    *,
    locked: dict[int, str] | None = None,
    plate_ids: list[str] | None = None,
) -> dict[int, str]:
    """Synchronous BFS Voronoi.  Cells in *locked* keep their current plate.

    *locked* maps cell_id → plate_id.  These cells are never reassigned —
    useful for protecting newborn plates during their growth phase.

    *plate_ids* (optional) gives the plate id for ``seeds[i]``.  When omitted,
    plates are named ``plate_{i:03d}`` by seed index.  During tectonic
    re-partitioning the caller MUST pass the actual plate ids — naming by index
    mismatches rifted plates (e.g. ``plate_011_a``) and silently orphans their
    cells, which is what collapsed the plate count.
    """
    num_plates = len(seeds)
    ids = plate_ids if plate_ids is not None else [f"plate_{i:03d}" for i in range(num_plates)]
    cell_plate_map: dict[int, str] = {}

    # Pre-assign locked cells
    locked_count = 0
    if locked:
        for cid, pid in locked.items():
            cell_plate_map[cid] = pid
            locked_count += 1

    # One FIFO queue per plate, initialised with the seed cell
    queues: list[deque[int]] = [deque([s]) for s in seeds]
    for i, seed_id in enumerate(seeds):
        pid = ids[i]
        if seed_id not in cell_plate_map:
            cell_plate_map[seed_id] = pid

    total_assigned = len(cell_plate_map)
    round_num = 0

    prev_assigned = 0
    while total_assigned < mesh.num_cells:
        round_num += 1

        for plate_idx in range(num_plates):
            q = queues[plate_idx]
            if not q:
                continue

            plate_id = ids[plate_idx]
            for _ in range(len(q)):
                cell_id = q.popleft()
                for neighbor_id in mesh.cells[cell_id].neighbors:
                    if neighbor_id not in cell_plate_map and neighbor_id not in (locked or {}):
                        cell_plate_map[neighbor_id] = plate_id
                        q.append(neighbor_id)
                        total_assigned += 1

        # Safety: if no progress was made this round, the mesh is disconnected
        if total_assigned == prev_assigned:
            logger.warning(
                "Voronoi BFS stalled at %d/%d cells (mesh may be disconnected)",
                total_assigned,
                mesh.num_cells,
            )
            break
        prev_assigned = total_assigned

    logger.info(
        "  Voronoi BFS: %d rounds, %d cells assigned",
        round_num,
        total_assigned,
    )
    return cell_plate_map


# ---------------------------------------------------------------------------
# Noise-warped Voronoi (Cortial 2019 §3 "geodetic distance + noise warp")
# ---------------------------------------------------------------------------
# The synchronous BFS above produces geodesic (great-circle) plate boundaries
# — long and unnaturally straight.  The paper warps the distance metric with
# noise so boundaries weave into irregular, arc-like shapes.  We implement that
# as a multi-source Dijkstra where the cost of entering each cell is perturbed
# by deterministic per-cell noise: wavefronts advance unevenly, so the
# resulting plate boundaries curve and segment instead of running straight.
#
# The noise is LOW-FREQUENCY fBm (wavelength comparable to a plate) so boundaries
# bend into smooth, island-arc-like curves rather than fine-grained jaggies.


def build_cell_cost(
    mesh: SurfaceGrid,
    rng_seed: int,
    amplitude: float,
    base_freq: float = 2.0,
    *,
    detail_amplitude: float = 0.0,
    detail_freq_ratio: float = 6.0,
) -> np.ndarray:
    """Per-cell traversal cost for the noise-warped partition.

    Returns ``1 + amplitude · (noise + detail_amplitude · detail)`` (clamped to
    stay positive), where noise and detail ∈ [-1, 1] are deterministic fBm
    samples at each cell's 3D position.  Low-cost cells attract boundaries,
    high-cost cells repel them, warping the edges.  ``base_freq`` ~2 gives
    wavelengths of a few thousand km (about a plate), so boundaries bend into
    visible arcs/segments instead of running straight; the optional detail term
    runs ``detail_freq_ratio`` times faster and adds the ~500 km direction
    changes that break one long arc into several segments.
    """
    from .noise_kernels import fbm_on_points

    n = mesh.num_cells
    x = np.fromiter((c.x for c in mesh.cells), dtype=np.float64, count=n)
    y = np.fromiter((c.y for c in mesh.cells), dtype=np.float64, count=n)
    z = np.fromiter((c.z for c in mesh.cells), dtype=np.float64, count=n)
    noise = fbm_on_points(
        x,
        y,
        z,
        int(rng_seed),
        octaves=1,
        lacunarity=2.0,
        persistence=0.5,
        base_freq=base_freq,
    )
    if detail_amplitude > 0.0:
        detail = fbm_on_points(
            x,
            y,
            z,
            int(rng_seed) + 1,
            octaves=1,
            lacunarity=2.0,
            persistence=0.5,
            base_freq=base_freq * max(1.0, float(detail_freq_ratio)),
        )
        noise = noise + float(detail_amplitude) * detail
    cost = 1.0 + float(amplitude) * noise
    return np.maximum(cost, 0.05)


def mesh_adjacency_csr(mesh: SurfaceGrid) -> tuple[np.ndarray, np.ndarray]:
    """Neighbour lists as CSR arrays: ``nbrs[offsets[i]:offsets[i + 1]]`` are cell i's."""
    if isinstance(mesh.cells, GridColumns):
        neighbors = mesh.cells.neighbors
        return np.arange(len(neighbors) + 1, dtype=np.int64) * neighbors.shape[1], neighbors.ravel()
    rows = [cell.neighbors for cell in mesh.cells]
    counts = np.fromiter(map(len, rows), dtype=np.int64, count=len(rows))
    offsets = np.zeros(len(counts) + 1, dtype=np.int64)
    np.cumsum(counts, out=offsets[1:])
    nbrs = np.fromiter(chain.from_iterable(rows), dtype=np.int64, count=int(offsets[-1]))
    return offsets, nbrs


def voronoi_partition_warped(
    mesh: SurfaceGrid,
    seeds: list[int],
    plate_ids: list[str],
    cell_cost: np.ndarray,
    *,
    plate_speed: np.ndarray | None = None,
    locked: dict[int, str] | None = None,
    adj_offsets: np.ndarray | None = None,
    adj_nbrs: np.ndarray | None = None,
) -> dict[int, str]:
    """Noise-warped spherical Voronoi — multi-source Dijkstra.

    ``seeds[i]`` is the seed cell for plate ``plate_ids[i]``.  The cost of
    entering cell ``v`` is ``cell_cost[v]``; each cell joins the plate whose
    wavefront reaches it with the smallest accumulated cost.  Produces
    irregular, jagged boundaries (vs. the straight geodesic edges of the
    uniform BFS above).

    ``plate_speed`` (optional): per-plate expansion multiplier — a
    MULTIPLICATIVELY WEIGHTED Voronoi diagram (graph analogue of the
    Apollonius diagram).  Wavefront ``i`` pays ``cell_cost[v] / speed[i]``
    to enter cell ``v``, so a plate with speed 2 expands twice as fast and
    claims roughly twice the area.  This is what lets a re-partition PRESERVE
    a skewed size distribution: plain (unit-speed) Voronoi of moving
    centroids is Lloyd iteration, whose attractor is a centroidal Voronoi
    tessellation with near-EQUAL cell areas; prescribed speeds move the
    attractor to a *weighted* CVT whose area ratios match the speeds.

    ``locked`` (optional): cell_id → plate_id assignments that are never
    reassigned (newborn-plate protection during tectonic resamples).  Locked
    cells keep their owner and are opaque to the wavefronts — matching the
    uniform-BFS locked semantics.
    """
    from ._partition_kernels import warped_voronoi

    n = mesh.num_cells
    owner = np.full(n, -1, dtype=np.int64)
    is_locked = np.zeros(n, dtype=np.bool_)
    if locked:
        pid_idx = {pid: i for i, pid in enumerate(plate_ids)}
        for cid, pid in locked.items():
            idx = pid_idx.get(pid)
            if idx is not None:
                owner[cid] = idx
                is_locked[cid] = True

    if plate_speed is None:
        inv_speed = np.ones(len(seeds), dtype=np.float64)
    else:
        # Clamp away from zero — a zero/negative speed would strand the seed.
        inv_speed = 1.0 / np.maximum(np.asarray(plate_speed, dtype=np.float64), 1e-6)

    if adj_offsets is None or adj_nbrs is None:
        adj_offsets, adj_nbrs = mesh_adjacency_csr(mesh)
    # Heap entries carry the PROPAGATING plate index explicitly: when a seed
    # falls on a locked cell the lock keeps the cell, but the wavefront still
    # emanates from it (matches the uniform BFS, where every seed starts a
    # queue regardless of pre-assignment).  Locked cells are opaque.
    owner = warped_voronoi(
        np.asarray(seeds, dtype=np.int64),
        np.ascontiguousarray(cell_cost, dtype=np.float64),
        inv_speed,
        is_locked,
        owner,
        adj_offsets,
        adj_nbrs,
    )

    cell_plate_map: dict[int, str] = {}
    for c in range(n):
        o = owner[c]
        cell_plate_map[c] = plate_ids[o] if o >= 0 else plate_ids[0]
    return cell_plate_map


def _relax_boundaries(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    strength: float,
    rng: np.random.Generator,
) -> None:
    """Laplacian boundary smoothing — arc-like edges via majority voting.

    Real plate boundaries (Japan, Andes, Aleutians) are *arcs*, not jagged
    cell-edge staircases.  We approximate this with iterative Laplacian
    relaxation: each boundary cell looks at its neighbours and adopts the
    plate that would make the local boundary smoother.

    *strength* = 0.0 keeps the raw Voronoi boundaries (straight cell edges).
    Values around 0.05–0.15 produce natural, arc-like boundaries.  Internally
    the strength controls the number of smoothing passes (1–5).

    Modifies *cell_plate_map* in-place.
    """
    if strength <= 0.0:
        return

    # Strength → number of smoothing passes
    passes = max(1, min(5, round(strength * 30)))

    for p in range(passes):
        # Find current boundary cells
        boundary: list[int] = []
        for cid, pid in cell_plate_map.items():
            for nid in mesh.cells[cid].neighbors:
                if cell_plate_map.get(nid, "") != pid:
                    boundary.append(cid)
                    break

        rng.shuffle(boundary)  # avoid systematic bias per pass

        flipped = 0
        for cid in boundary:
            pid = cell_plate_map[cid]

            # Tally neighbour-plate votes
            votes: dict[str, int] = {}
            for nid in mesh.cells[cid].neighbors:
                npid = cell_plate_map.get(nid, "")
                if npid:
                    votes[npid] = votes.get(npid, 0) + 1

            own = votes.get(pid, 0)
            # Best alternative plate (exclude own)
            best = max(
                ((v, p) for p, v in votes.items() if p != pid),
                default=(0, pid),
            )

            # Require a clear majority (≥2 more votes) to flip.
            # This prevents oscillation and ensures only "obvious" flips.
            if best[0] >= own + 2:
                cell_plate_map[cid] = best[1]
                flipped += 1

        if flipped > 0:
            logger.debug(
                "  Smoothing pass %d/%d: %d cells flipped",
                p + 1,
                passes,
                flipped,
            )
        else:
            break  # converged — no more obvious flips

    logger.info(
        "  Boundary smoothing: %d passes (strength=%.2f)",
        p + 1,
        strength,
    )


def _harmonic_floor(
    amplitudes: np.ndarray,
    floor: float,
    rng: np.random.Generator,
) -> None:
    """Force a minimum magnitude on Fourier orders 3–5 (indices 2–4)."""
    if floor <= 0.0:
        return
    for idx in range(2, min(5, len(amplitudes))):
        if abs(float(amplitudes[idx])) < floor:
            amplitudes[idx] = floor if rng.random() < 0.5 else -floor


def _local_nucleus_warp(
    radius_km: float,
    xyz: np.ndarray,
    radius0: float,
    rng: np.random.Generator,
    amplitude: float,
    scale_factor: float,
) -> np.ndarray:
    """Multi-scale field perturbation at a wavelength relative to the nucleus."""
    if amplitude <= 0.0:
        return np.zeros(len(xyz), dtype=np.float64)
    from .noise_kernels import fbm_on_points

    scale_km = max(80.0, float(scale_factor) * float(radius0) * radius_km)
    warp = fbm_on_points(
        xyz[:, 0],
        xyz[:, 1],
        xyz[:, 2],
        int(rng.integers(0, 1 << 20)),
        octaves=3,
        lacunarity=2.1,
        persistence=0.6,
        base_freq=2.0 * math.pi * radius_km / scale_km,
    )
    return float(amplitude) * (warp - float(warp.mean()))


def _fourier_log_radius(
    angle: np.ndarray, amplitudes: np.ndarray, phases: np.ndarray
) -> np.ndarray:
    """Evaluate positive harmonics of the log-radius with Horner's method."""
    basis = np.cos(angle) + 1j * np.sin(angle)
    coeff = amplitudes * (np.cos(phases) + 1j * np.sin(phases))
    result: np.ndarray = (basis * np.polynomial.polynomial.polyval(basis, coeff)).real
    return result


def _star_nucleus_field(
    xyz: np.ndarray,
    center: np.ndarray,
    radius0: float,
    aspect: float,
    axis_u: np.ndarray,
    axis_v: np.ndarray,
    amplitudes: np.ndarray,
    phases: np.ndarray,
    radius_cap: float,
    clipped: np.ndarray | None = None,
) -> np.ndarray:
    """One hemisphere-local Fourier-star field for a compound nucleus."""
    active = xyz @ center > 1e-9
    rel = xyz[active] - center
    dx = (rel @ axis_u) / max(aspect, 1e-9)
    dy = rel @ axis_v
    radius = np.hypot(dx, dy)
    angle = np.arctan2(dy, dx)
    log_radius = _fourier_log_radius(angle, amplitudes, phases)
    raw = radius0 * np.exp(np.clip(log_radius, -0.9, 0.9))
    group = np.minimum(raw, radius_cap)
    if clipped is not None:
        clipped[active] = raw > radius_cap
    field = np.full(len(xyz), -np.inf)
    field[active] = 1.0 - radius / np.maximum(group, 1e-9)
    return field


def _select_continent_seeds(
    mesh: SurfaceGrid,
    rng: np.random.Generator,
    count: int,
    *,
    strategy: str,
    farthest_jitter: float,
    sampling: dict[str, object] | None,
) -> list[int]:
    """Select continent nuclei according to the configured sampling policy."""
    return continent_seed_indices(
        mesh.cell_xyz,
        rng,
        count,
        strategy=strategy,
        farthest_jitter=farthest_jitter,
        sampling=sampling,
    )


def continent_seed_spacing(sampling: dict[str, object] | None) -> tuple[float, float, int]:
    """Return angular separation and cluster limits for the random nucleus policy."""
    options = (sampling or {}).get("random")
    config = options if isinstance(options, dict) else {}
    return (
        max(0.0, float(config.get("min_separation_deg", 50.0))),
        max(0.0, float(config.get("cluster_radius_deg", 60.0))),
        max(1, int(config.get("max_cluster_seeds", 2))),
    )


def continent_seed_indices(
    points_xyz: np.ndarray,
    rng: np.random.Generator,
    count: int,
    *,
    strategy: str,
    farthest_jitter: float,
    sampling: dict[str, object] | None,
) -> list[int]:
    """Select nuclei from either solver centres or independent spherical probes."""
    xyz = np.asarray(points_xyz, dtype=np.float64)
    if xyz.ndim != 2 or xyz.shape[1] != 3 or not 1 <= count <= len(xyz):
        raise ValueError("Expected enough three-dimensional candidates for the nuclei")
    if not np.all(np.isfinite(xyz)) or np.any(np.linalg.norm(xyz, axis=1) < 1e-12):
        raise ValueError("Expected finite nonzero directions")
    n = len(xyz)
    xyz = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)
    policy = sampling or {}
    if strategy == "random":
        # Constrained by default: the unconstrained draw lets several nuclei
        # share one hemisphere and produces a supercontinent.  An explicit
        # zero disables either guard.
        min_sep_deg, cluster_radius_deg, max_cluster_seeds = continent_seed_spacing(policy)
        min_dot = math.cos(math.radians(min_sep_deg))
        cluster_dot = math.cos(math.radians(cluster_radius_deg))
        max_attempts = max(1000, count * 1000)
        chosen: list[int] = []
        for _ in range(max_attempts):
            if len(chosen) >= count:
                break
            cid = int(rng.integers(0, n))
            if cid in chosen:
                continue
            dots = xyz[cid] @ xyz[chosen].T if chosen else np.empty(0)
            if chosen and float(dots.max()) > min_dot:
                continue
            clustered = int(np.count_nonzero(dots >= cluster_dot))
            if cluster_radius_deg > 0.0 and clustered >= max_cluster_seeds:
                continue
            chosen.append(cid)
        if len(chosen) < count:
            # Relax the separation only after the constrained draw fails.
            remaining = [i for i in range(n) if i not in set(chosen)]
            extra = rng.choice(remaining, size=count - len(chosen), replace=False)
            chosen.extend(int(i) for i in extra)
        return chosen
    if strategy == "clustered":
        cfg = policy.get("clustered")
        cfg = cfg if isinstance(cfg, dict) else {}
        group_count = max(1, min(count, int(cfg.get("group_count", max(2, count // 3)))))
        spread_deg = max(1.0, float(cfg.get("group_spread_deg", 25.0)))
        spread_dot = math.cos(math.radians(spread_deg))
        group_centers = [int(i) for i in rng.choice(n, size=group_count, replace=False)]
        seeds: list[int] = []
        used: set[int] = set()
        for idx in range(count):
            center = xyz[group_centers[idx % group_count]]
            for _ in range(80):
                cid = int(rng.integers(0, n))
                if cid in used:
                    continue
                if float(xyz[cid] @ center) >= spread_dot:
                    seeds.append(cid)
                    used.add(cid)
                    break
            else:
                cid = int(rng.integers(0, n))
                while cid in used:
                    cid = int(rng.integers(0, n))
                seeds.append(cid)
                used.add(cid)
        return seeds
    # Farthest-point sampling with the historical jitter option.
    first = int(rng.integers(0, n))
    seeds = [first]
    min_dot = xyz @ xyz[first]
    for _ in range(count - 1):
        nxt = int(np.argmin(min_dot))
        if farthest_jitter > 0.0:
            farthest_angle = math.acos(max(-1.0, min(1.0, float(min_dot[nxt]))))
            limit = math.cos(max(0.0, (1.0 - farthest_jitter)) * farthest_angle)
            candidates = np.flatnonzero(min_dot <= limit)
            if candidates.size:
                nxt = int(candidates[int(rng.integers(0, candidates.size))])
        seeds.append(nxt)
        min_dot = np.maximum(min_dot, xyz @ xyz[nxt])
    return seeds


def _nucleus_frame(
    centre: np.ndarray, rng: np.random.Generator, aspect_min: float, aspect_max: float
) -> tuple[np.ndarray, np.ndarray, float]:
    helper = np.array([0.0, 1.0, 0.0]) if abs(centre[1]) < 0.9 else np.array([1.0, 0.0, 0.0])
    axis_u = np.cross(centre, helper)
    axis_u /= max(float(np.linalg.norm(axis_u)), 1e-12)
    axis_v = np.cross(centre, axis_u)
    rot = float(rng.uniform(0.0, 2.0 * math.pi))
    cos_r, sin_r = math.cos(rot), math.sin(rot)
    axis_u, axis_v = (
        axis_u * cos_r + axis_v * sin_r,
        -axis_u * sin_r + axis_v * cos_r,
    )
    aspect = math.exp(
        rng.uniform(
            math.log(max(1.0, float(aspect_min))),
            math.log(max(1.0, float(aspect_max))),
        )
    )
    return axis_u, axis_v, aspect


def _compound_nucleus_field(
    radius_km: float,
    xyz: np.ndarray,
    rng: np.random.Generator,
    centre: np.ndarray,
    radius0: float,
    *,
    other_centers: np.ndarray,
    harmonics: int,
    mid_gain: float,
    harmonic_floor: float,
    clip_bay_strength: float,
    local_warp_amplitude: float,
    local_warp_scale_factor: float,
    aspect_min: float,
    aspect_max: float,
    elongation: float,
    warp_angle: float,
    warp_radial: float,
    lobe_count: int,
    lobe_radius_min: float,
    lobe_radius_max: float,
    lobe_offset_min: float,
    lobe_offset_max: float,
    lobe_strength_min: float,
    lobe_strength_max: float,
    subcore_count: int,
    subcore_radius: float,
    fields: dict[str, np.ndarray] | None = None,
    name: str = "",
) -> tuple[np.ndarray, list[tuple[np.ndarray, float]]]:
    """Build one compound land nucleus (primary star + outer lobes + subcores).

    The same builder is used by main continents, microcontinents and detached
    satellite nuclei.  ``other_centers`` excludes the current primary and is
    used for both the primary cap and each lobe's own cap.
    """
    from .noise_kernels import fbm_on_points

    axis_u, axis_v, aspect = _nucleus_frame(centre, rng, aspect_min, aspect_max)
    amplitudes = np.empty(harmonics, dtype=np.float64)
    amplitudes[0] = rng.normal(0.0, 0.08 + 0.08 * elongation)
    if harmonics > 1:
        amplitudes[1] = rng.normal(0.0, 0.14 + 0.18 * elongation)
    for k in range(2, harmonics):
        base = 0.16 / (1.0 + 0.12 * k)
        gain_k = mid_gain if 3 <= k <= 8 else 1.0
        amplitudes[k] = gain_k * rng.normal(0.0, base)
    _harmonic_floor(amplitudes, harmonic_floor, rng)
    phases = rng.uniform(0.0, 2.0 * math.pi, size=harmonics)

    other_dots = np.clip(other_centers @ centre, -1.0, 1.0) if len(other_centers) else np.empty(0)
    nearest = float(np.arccos(other_dots).min()) if other_dots.size else math.pi
    radius_cap = 0.45 * nearest / aspect
    rel = xyz - centre[None, :]
    dx = (rel @ axis_u) / aspect
    dy = rel @ axis_v
    radius = np.hypot(dx, dy)
    angle = np.arctan2(dy, dx)
    if warp_angle > 0.0:
        warp = fbm_on_points(
            xyz[:, 0],
            xyz[:, 1],
            xyz[:, 2],
            int(rng.integers(0, 1 << 20)),
            octaves=3,
            lacunarity=2.1,
            persistence=0.55,
            base_freq=2.0 * math.pi * radius_km / 1800.0,
        )
        angle = angle + warp_angle * (warp - float(warp.mean()))
    if warp_radial > 0.0:
        warp_r = fbm_on_points(
            xyz[:, 0],
            xyz[:, 1],
            xyz[:, 2],
            int(rng.integers(0, 1 << 20)),
            octaves=3,
            lacunarity=2.1,
            persistence=0.55,
            base_freq=2.0 * math.pi * radius_km / 900.0,
        )
        radius = radius * np.exp(warp_radial * (warp_r - float(warp_r.mean())))
    log_radius = _fourier_log_radius(angle, amplitudes, phases)
    raw_radius = radius0 * np.exp(np.clip(log_radius, -0.9, 0.9))
    max_raw = float(np.max(raw_radius))
    clip_ratio = max(0.0, max_raw / max(radius_cap, 1e-9) - 1.0)
    group_radius = np.minimum(raw_radius, radius_cap)
    out = 1.0 - radius / np.maximum(group_radius, 1e-9)
    out = np.where(xyz @ centre > 1e-9, out, -np.inf)
    if clip_bay_strength > 0.0 and clip_ratio > 0.05:
        phase_a = float(rng.uniform(0.0, 2.0 * math.pi))
        bay = clip_bay_strength * min(1.0, clip_ratio) * (0.5 + 0.5 * np.cos(2.0 * angle + phase_a))
        out = out - bay
    out = out + _local_nucleus_warp(
        radius_km, xyz, radius0, rng, local_warp_amplitude, local_warp_scale_factor
    )
    if fields is not None:
        capture_source_field(fields, f"{name}_score", out)
        capture_source_field(
            fields, f"{name}_clip_mask", (raw_radius > radius_cap) & np.isfinite(out)
        )

    subs: list[tuple[np.ndarray, float]] = []
    for _ in range(max(0, subcore_count)):
        theta = float(rng.uniform(0.0, 2.0 * math.pi))
        offset = float(rng.uniform(0.15, 0.60)) * radius0
        sub_center = centre + (axis_u * math.cos(theta) + axis_v * math.sin(theta)) * offset
        sub_center /= max(float(np.linalg.norm(sub_center)), 1e-12)
        subs.append((sub_center, max(0.02, subcore_radius * radius0)))

    for lobe_index in range(max(0, lobe_count)):
        theta = float(rng.uniform(0.0, 2.0 * math.pi))
        offset = radius0 * float(rng.uniform(lobe_offset_min, lobe_offset_max))
        lobe_center = centre + (axis_u * math.cos(theta) + axis_v * math.sin(theta)) * offset
        lobe_center /= max(float(np.linalg.norm(lobe_center)), 1e-12)
        lobe_helper = (
            np.array([0.0, 1.0, 0.0]) if abs(lobe_center[1]) < 0.9 else np.array([1.0, 0.0, 0.0])
        )
        lobe_u = np.cross(lobe_center, lobe_helper)
        lobe_u /= max(float(np.linalg.norm(lobe_u)), 1e-12)
        lobe_v = np.cross(lobe_center, lobe_u)
        lobe_rot = float(rng.uniform(0.0, 2.0 * math.pi))
        c, sn = math.cos(lobe_rot), math.sin(lobe_rot)
        lobe_u, lobe_v = lobe_u * c + lobe_v * sn, -lobe_u * sn + lobe_v * c
        lobe_aspect = math.exp(
            rng.uniform(
                math.log(max(1.0, aspect_min)),
                math.log(max(1.0, aspect_max)),
            )
        )
        lobe_radius0 = radius0 * float(rng.uniform(lobe_radius_min, lobe_radius_max))
        lobe_n = min(16, harmonics)
        lobe_amps = rng.normal(0.0, 0.16 / (1.0 + 0.08 * np.arange(lobe_n)))
        _harmonic_floor(lobe_amps, max(0.16, harmonic_floor), rng)
        lobe_phases = rng.uniform(0.0, 2.0 * math.pi, size=lobe_n)
        lobe_dots = (
            np.clip(other_centers @ lobe_center, -1.0, 1.0) if len(other_centers) else np.empty(0)
        )
        lobe_nearest = float(np.arccos(lobe_dots).min()) if lobe_dots.size else math.pi
        lobe_cap = 0.45 * lobe_nearest / lobe_aspect
        clipped = np.zeros(len(xyz), dtype=bool) if fields is not None else None
        lobe_field = _star_nucleus_field(
            xyz,
            lobe_center,
            lobe_radius0,
            lobe_aspect,
            lobe_u,
            lobe_v,
            lobe_amps,
            lobe_phases,
            lobe_cap,
            clipped,
        )
        strength = float(rng.uniform(lobe_strength_min, lobe_strength_max))
        lobe_field = strength * lobe_field + _local_nucleus_warp(
            radius_km,
            xyz,
            lobe_radius0,
            rng,
            local_warp_amplitude * 1.5,
            local_warp_scale_factor,
        )
        if clipped is not None:
            capture_source_field(fields, f"{name}.lobe_{lobe_index}_score", lobe_field)
            capture_source_field(fields, f"{name}.lobe_{lobe_index}_clip_mask", clipped)
        out = np.maximum(out, lobe_field)
    return out, subs


def _assign_nucleus_thickness_crust(
    mesh: SurfaceGrid,
    rng: np.random.Generator,
    target_fraction: float,
    *,
    continent_count: int,
    continent_sampling: dict[str, object] | None = None,
    microcontinent_sampling: dict[str, object] | None = None,
    boundary_types: dict[int, str] | None = None,
    boundary_divergent_avoid: float = 0.0,
    boundary_convergent_bonus: float = 0.0,
    boundary_influence_km: float = 600.0,
    continent_size_variety: float,
    continent_seed_jitter: float,
    continent_coast_warp: float,
    continent_coast_warp_freq: float,
    crust_noise_freq_scale: float,
    coast_detail_amplitude: float,
    coast_detail_scale_km: float,
    peak_thickness_km: float,
    min_thickness_km: float,
    nucleus_harmonics: int = 12,
    nucleus_mid_harmonic_gain: float = 1.0,
    nucleus_clip_bay_strength: float = 0.0,
    nucleus_local_warp_amplitude: float = 0.0,
    nucleus_local_warp_scale_factor: float = 0.6,
    nucleus_harmonic_floor: float = 0.0,
    nucleus_subcore_count: int = 0,
    nucleus_subcore_strength: float = 0.3,
    nucleus_subcore_radius: float = 0.35,
    nucleus_satellite_count: int = 0,
    nucleus_satellite_min: int = 1,
    nucleus_satellite_max: int = 3,
    nucleus_satellite_strength_min: float = 0.55,
    nucleus_satellite_strength_max: float = 1.0,
    nucleus_satellite_radius: float = 0.45,
    nucleus_satellite_offset: float = 0.65,
    microcontinent_min: int = 0,
    microcontinent_max: int = 3,
    microcontinent_area_min: float = 0.001,
    microcontinent_area_max: float = 0.008,
    nucleus_elongation: float = 0.35,
    nucleus_radius_factor: float = 0.30,
    nucleus_aspect_min: float = 1.25,
    nucleus_aspect_max: float = 2.2,
    nucleus_warp_angle: float = 0.4,
    nucleus_warp_radial: float = 0.0,
    profile_power: float,
    edge_warp: float,
    edge_warp_scale_km: float,
    coast_meander: float = 0.0,
    coast_meander_scale_km: float = 1500.0,
    fields: dict[str, np.ndarray] | None = None,
) -> None:
    """Assign crust from one continuous, nucleated thickness field.

    Continental crust is not drawn per plate.  Farthest-point sampling places
    ``continent_count`` nuclei; each nucleus has a star-shaped Fourier boundary
    ``R(phi)`` and a thickness profile that increases inward.  The union is
    the maximum over nuclei, with each nucleus capped by the distance to its
    nearest neighbour so two nuclei cannot grow into one supercontinent.  A
    low-frequency warp and a 300 km detail term roughen the contour.  The
    continental area is the area above the thickness contour chosen to hit
    ``target_fraction``; the same contour is the continent-ocean boundary.
    Every cell receives ``crust_thickness_km`` and ``crust_density_kg_m3`` so
    later stages can use the thickness directly.
    """
    from .noise_kernels import fbm_on_points

    n = mesh.num_cells
    xyz = np.empty((n, 3), dtype=np.float64)
    area = np.empty(n, dtype=np.float64)
    for i, cell in enumerate(mesh.cells):
        xyz[i] = (cell.x, cell.y, cell.z)
        area[i] = float(cell.area_km2)
    total_area = float(area.sum())
    target_area = float(np.clip(target_fraction, 0.0, 1.0)) * total_area
    # Use the same area summation as the mesh-radius calculation for all noise scales.
    radius_km = _mesh_radius_km(mesh)

    count = max(1, min(int(continent_count), n))
    sampling_strategy = str(
        (continent_sampling or {}).get("strategy", "random")
        if isinstance(continent_sampling, dict)
        else "random"
    )
    seeds = _select_continent_seeds(
        mesh,
        rng,
        count,
        strategy=sampling_strategy,
        farthest_jitter=float(continent_seed_jitter),
        sampling=continent_sampling if isinstance(continent_sampling, dict) else None,
    )

    logger.warning(
        "  CONTINENT SEEDS (%s): %s",
        sampling_strategy,
        ", ".join(f"({mesh.cells[seed].lon:.0f},{mesh.cells[seed].lat:.0f})" for seed in seeds),
    )
    sizes = np.exp(
        rng.uniform(-max(0.0, continent_size_variety), max(0.0, continent_size_variety), size=count)
    )
    mean_spacing = math.sqrt(4.0 * math.pi / count)
    harmonics = max(4, int(nucleus_harmonics))
    stretch = max(0.0, float(nucleus_elongation))
    centers_for_seeds = xyz[np.asarray(seeds)]
    field = np.full(n, -np.inf, dtype=np.float64)
    subcore_centers: list[tuple[np.ndarray, float]] = []
    for ci, seed in enumerate(seeds):
        centre = xyz[seed]
        radius0 = float(nucleus_radius_factor) * mean_spacing * float(sizes[ci])
        other_centers = np.delete(centers_for_seeds, ci, axis=0)
        sat_min = max(1, int(nucleus_satellite_min))
        sat_max = max(sat_min, int(nucleus_satellite_max))
        n_sat = int(rng.integers(sat_min, sat_max + 1))
        sat_radius = float(nucleus_satellite_radius)
        sat_offset = float(nucleus_satellite_offset)
        nucleus_field, subs = _compound_nucleus_field(
            radius_km,
            xyz,
            rng,
            centre,
            radius0,
            other_centers=other_centers,
            harmonics=harmonics,
            mid_gain=max(0.0, float(nucleus_mid_harmonic_gain)),
            harmonic_floor=float(nucleus_harmonic_floor),
            clip_bay_strength=float(nucleus_clip_bay_strength),
            local_warp_amplitude=float(nucleus_local_warp_amplitude),
            local_warp_scale_factor=float(nucleus_local_warp_scale_factor),
            aspect_min=float(nucleus_aspect_min),
            aspect_max=float(nucleus_aspect_max),
            elongation=max(0.0, float(stretch)),
            warp_angle=float(nucleus_warp_angle),
            warp_radial=float(nucleus_warp_radial),
            lobe_count=n_sat,
            lobe_radius_min=sat_radius * 0.85,
            lobe_radius_max=sat_radius * 1.15,
            lobe_offset_min=sat_offset * 0.85,
            lobe_offset_max=sat_offset * 1.25,
            lobe_strength_min=float(nucleus_satellite_strength_min),
            lobe_strength_max=float(nucleus_satellite_strength_max),
            subcore_count=max(0, int(nucleus_subcore_count)),
            subcore_radius=float(nucleus_subcore_radius),
            fields=fields,
            name=f"plates.nucleus_{ci}",
        )
        subcore_centers.extend(subs)
        field = np.maximum(field, nucleus_field)

    # Independent microcontinents (Zealandia / Madagascar scale).  They are
    # separate small Fourier nuclei placed away from the main seeds, so they
    # form their own continental fragments instead of thickening a parent.
    micro_cfg = microcontinent_sampling if isinstance(microcontinent_sampling, dict) else {}
    micro_count_cfg = micro_cfg.get("count")
    micro_area_cfg = micro_cfg.get("area")
    if isinstance(micro_count_cfg, dict):
        microcontinent_min = int(micro_count_cfg.get("min", microcontinent_min))
        microcontinent_max = int(micro_count_cfg.get("max", microcontinent_max))
    if isinstance(micro_area_cfg, dict):
        microcontinent_area_min = float(micro_area_cfg.get("min", microcontinent_area_min))
        microcontinent_area_max = float(micro_area_cfg.get("max", microcontinent_area_max))
    micro_min = max(0, int(microcontinent_min))
    micro_max = max(micro_min, int(microcontinent_max))
    micro_count = int(rng.integers(micro_min, micro_max + 1)) if micro_max > 0 else 0
    micro_centers: list[np.ndarray] = []
    for micro_index in range(micro_count):
        area_fraction = float(
            rng.uniform(
                max(1e-5, float(microcontinent_area_min)),
                max(1e-5, float(microcontinent_area_max)),
            )
        )
        micro_radius0 = 2.0 * math.sqrt(area_fraction)
        micro_center = None
        for _attempt in range(80):
            candidate = xyz[int(rng.integers(0, n))]
            too_close = False
            for other in list(centers_for_seeds) + micro_centers:
                angle = math.acos(max(-1.0, min(1.0, float(candidate @ other))))
                if angle < max(0.18, 2.0 * micro_radius0):
                    too_close = True
                    break
            if not too_close:
                micro_center = candidate
                break
        if micro_center is None:
            continue
        other_centers = np.asarray(list(centers_for_seeds) + micro_centers)
        sat_min = max(1, int(nucleus_satellite_min))
        sat_max = max(sat_min, int(nucleus_satellite_max))
        n_micro_sat = int(rng.integers(sat_min, sat_max + 1))
        sat_radius = float(nucleus_satellite_radius)
        sat_offset = float(nucleus_satellite_offset)
        micro_field, subs = _compound_nucleus_field(
            radius_km,
            xyz,
            rng,
            micro_center,
            micro_radius0,
            other_centers=other_centers,
            harmonics=harmonics,
            mid_gain=max(0.0, float(nucleus_mid_harmonic_gain)),
            harmonic_floor=max(0.16, float(nucleus_harmonic_floor)),
            clip_bay_strength=float(nucleus_clip_bay_strength),
            local_warp_amplitude=float(nucleus_local_warp_amplitude) * 1.5,
            local_warp_scale_factor=float(nucleus_local_warp_scale_factor),
            aspect_min=float(nucleus_aspect_min),
            aspect_max=float(nucleus_aspect_max),
            elongation=max(0.0, float(stretch)),
            warp_angle=float(nucleus_warp_angle),
            warp_radial=float(nucleus_warp_radial),
            lobe_count=n_micro_sat,
            lobe_radius_min=sat_radius * 0.85,
            lobe_radius_max=sat_radius * 1.15,
            lobe_offset_min=sat_offset * 0.85,
            lobe_offset_max=sat_offset * 1.25,
            lobe_strength_min=float(nucleus_satellite_strength_min),
            lobe_strength_max=float(nucleus_satellite_strength_max),
            subcore_count=max(0, int(nucleus_subcore_count)),
            subcore_radius=float(nucleus_subcore_radius),
            fields=fields,
            name=f"plates.micro_{micro_index}",
        )
        subcore_centers.extend(subs)
        field = np.maximum(field, micro_field)
        micro_centers.append(micro_center)

    capture_source_field(fields, "plates.union_score", field)
    # Low-frequency warp and 300 km detail roughen the union contour.
    if edge_warp > 0.0:
        warp = fbm_on_points(
            xyz[:, 0],
            xyz[:, 1],
            xyz[:, 2],
            int(rng.integers(0, 1 << 20)),
            octaves=4,
            lacunarity=2.2,
            persistence=0.55,
            base_freq=2.0 * math.pi * radius_km / max(50.0, edge_warp_scale_km),
        )
        field = field + edge_warp * (warp - float(warp.mean()))
    if coast_meander > 0.0:
        meander = fbm_on_points(
            xyz[:, 0],
            xyz[:, 1],
            xyz[:, 2],
            int(rng.integers(0, 1 << 20)),
            octaves=3,
            lacunarity=2.1,
            persistence=0.55,
            base_freq=2.0 * math.pi * radius_km / max(200.0, coast_meander_scale_km),
        )
        field = field + coast_meander * (meander - float(meander.mean()))
    if continent_coast_warp > 0.0:
        base_freq = 2.0 / n**0.15 * crust_noise_freq_scale
        coast = fbm_on_points(
            xyz[:, 0],
            xyz[:, 1],
            xyz[:, 2],
            int(rng.integers(0, 1 << 20)),
            octaves=5,
            lacunarity=2.5,
            persistence=0.5,
            base_freq=base_freq * max(1.0, float(continent_coast_warp_freq)),
        )
        field = field + continent_coast_warp * (coast - float(coast.mean()))
    if coast_detail_amplitude > 0.0:
        detail = fbm_on_points(
            xyz[:, 0],
            xyz[:, 1],
            xyz[:, 2],
            int(rng.integers(0, 1 << 20)),
            octaves=3,
            lacunarity=2.0,
            persistence=0.6,
            base_freq=2.0 * math.pi * radius_km / max(30.0, coast_detail_scale_km),
        )
        field = field + coast_detail_amplitude * (detail - float(detail.mean()))

    if boundary_types:
        field = field + _provisional_boundary_affinity(
            mesh,
            boundary_types,
            divergent_avoid=float(boundary_divergent_avoid),
            convergent_bonus=float(boundary_convergent_bonus),
            influence_km=float(boundary_influence_km),
        )

    # Area-weighted quantile of the field gives the continent-ocean boundary.
    order = np.argsort(field)[::-1]
    cumulative = np.cumsum(area[order])
    cut_index = int(np.searchsorted(cumulative, target_area, side="left"))
    cut_index = min(max(cut_index, 0), n - 1)
    threshold = float(field[order[cut_index]])
    continental = field >= threshold
    if not bool(continental.any()):
        continental[order[0]] = True
    capture_source_field(fields, "plates.threshold_mask", continental)
    if fields is not None:
        capture_source_field(fields, "plates.threshold_margin_score", field - threshold)

    high = float(field[continental].max())
    span = max(high - threshold, 1e-9)
    h_min = max(2.0, float(min_thickness_km))
    h_max = max(h_min + 1.0, float(peak_thickness_km))
    norm = np.clip((field - threshold) / span, 0.0, 1.0)
    if subcore_centers and nucleus_subcore_strength > 0.0:
        subcore = np.zeros(n, dtype=np.float64)
        for sub_center, sigma in subcore_centers:
            angle = np.arccos(np.clip(xyz @ sub_center, -1.0, 1.0))
            subcore = np.maximum(
                subcore,
                np.exp(-0.5 * (angle / max(sigma, 1e-9)) ** 2),
            )
        norm = np.clip(
            norm + float(nucleus_subcore_strength) * subcore * (1.0 - norm),
            0.0,
            1.0,
        )
    thickness = h_min + (h_max - h_min) * norm ** max(0.1, float(profile_power))
    density = 2700.0 + 100.0 * norm
    for i, cell in enumerate(mesh.cells):
        if continental[i]:
            cell.crust_type = "continental"
            cell.crust_thickness_km = float(thickness[i])
            cell.crust_density_kg_m3 = float(density[i])
        else:
            cell.crust_type = "oceanic"
            cell.crust_thickness_km = 7.0
            cell.crust_density_kg_m3 = 2900.0

    logger.warning(
        "  CONTINENTS: nucleated thickness field (%d nuclei), continental=%.1f%% of area, "
        "threshold=%.3f, thickness %.1f–%.1f km",
        count,
        100.0 * float(area[continental].sum()) / max(total_area, 1e-9),
        threshold,
        h_min,
        h_max,
    )


def _mesh_radius_km(mesh: SurfaceGrid) -> float:
    """Planet radius implied by the mesh area (km)."""
    total_area = float(sum(c.area_km2 for c in mesh.cells))
    return math.sqrt(max(total_area, 1.0) / (4.0 * math.pi))


def _assign_global_continent_crust(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    rng: np.random.Generator,
    continental_fraction_min: float,
    continental_fraction_max: float,
    lat_bias: float,
    crust_noise_freq_scale: float,
    continent_count: int,
    continent_size_variety: float,
    continent_seed_weight: float,
    continent_coast_warp: float,
    continent_coast_warp_freq: float,
    *,
    kinematics: CrustKinematics | None = None,
    plate_quota: bool = False,
    connected_per_plate: bool = False,
    coast_detail_amplitude: float = 0.0,
    coast_detail_scale_km: float = 150.0,
) -> None:
    """Assign continental crust from one continuous field over the whole mesh.

    The field combines the angular distance to the nearest of N farthest-point
    continent seeds, a global fBm texture, and a latitude term.  Seeds carry a
    log-uniform size factor, so continents get Earth-like size contrast, and
    the continental cells form a few contiguous nuclei that can cross plate
    boundaries.  ``continent_coast_warp`` adds a high-frequency term to the
    seed-distance score so the smooth seed contour gains fractal coast detail.
    The top fraction drawn from
    ``[continental_fraction_min, continental_fraction_max]`` becomes
    continental crust.
    """
    from .noise_kernels import fbm_on_points

    n = mesh.num_cells
    xyz = np.empty((n, 3), dtype=np.float64)
    lat = np.empty(n, dtype=np.float64)
    for i, cell in enumerate(mesh.cells):
        xyz[i] = (cell.x, cell.y, cell.z)
        lat[i] = cell.lat

    count = max(0, min(int(continent_count), n))
    seed_weight = float(np.clip(continent_seed_weight, 0.0, 1.0))
    if count > 0:
        # Continents nucleate on plates that inference marks continental:
        # seeds skip strongly oceanic plates, and a seed's size follows the
        # hosting plate's inferred fraction.  Seed spacing stays farthest-point,
        # so the configured continent count remains distinct.
        candidate_mask = np.ones(n, dtype=np.bool_)
        seed_frac = np.ones(n, dtype=np.float64)
        if kinematics is not None:
            fractions = kinematics.plate_fractions
            for cid, pid in cell_plate_map.items():
                seed_frac[cid] = fractions.get(pid, 0.0)
            candidate_mask = seed_frac > 0.12
            if not candidate_mask.any():
                candidate_mask = np.ones(n, dtype=np.bool_)
        candidates = np.flatnonzero(candidate_mask)
        first = int(candidates[rng.integers(0, len(candidates))])
        seeds = [first]
        min_dot = xyz @ xyz[first]
        for _ in range(count - 1):
            masked = np.where(candidate_mask, min_dot, np.inf)
            nxt = int(np.argmin(masked))
            seeds.append(nxt)
            min_dot = np.maximum(min_dot, xyz @ xyz[nxt])
        sizes = np.exp(rng.uniform(-continent_size_variety, continent_size_variety, size=count))
        if kinematics is not None:
            sizes = sizes * (0.5 + seed_frac[np.asarray(seeds)])
        dots = np.clip(xyz @ xyz[np.asarray(seeds)].T, -1.0, 1.0)
        dist = np.arccos(dots) / sizes[None, :]
        nearest = dist.min(axis=1)
        dmax = float(nearest.max())
        seed_term = 1.0 - nearest / (dmax if dmax > 0.0 else 1.0)
    else:
        seed_term = np.zeros(n, dtype=np.float64)
        seed_weight = 0.0

    # Draw both noise seeds unconditionally so turning the coast warp on does
    # not shift the later continental-fraction draw (same-seed experiments).
    noise_seed = int(rng.integers(0, 1 << 20))
    warp_seed = int(rng.integers(0, 1 << 20))
    base_freq = 2.0 / n**0.15 * crust_noise_freq_scale
    coast_warp = max(0.0, float(continent_coast_warp))
    if coast_warp > 0.0 and count > 0:
        warp_noise = fbm_on_points(
            xyz[:, 0],
            xyz[:, 1],
            xyz[:, 2],
            warp_seed,
            octaves=5,
            lacunarity=2.5,
            persistence=0.5,
            base_freq=base_freq * max(1.0, float(continent_coast_warp_freq)),
        )
        seed_term = seed_term + coast_warp * warp_noise
    noise = fbm_on_points(
        xyz[:, 0],
        xyz[:, 1],
        xyz[:, 2],
        noise_seed,
        octaves=5,
        lacunarity=2.5,
        persistence=0.5,
        base_freq=base_freq,
    )
    lat_score = 1.0 - np.abs(lat) / 90.0
    rest = 1.0 - seed_weight
    lat_weight = float(np.clip(lat_bias, 0.0, 1.0))
    score = seed_weight * seed_term + rest * (lat_weight * lat_score + (1.0 - lat_weight) * noise)

    # Coast-detail perturbation: a zero-mean fBm at 50-300 km wavelengths is
    # added only to the growth priority (not to the quota), so the craton edge
    # cannot settle on a smooth score isocline.  The seed still uses the base
    # score, and the quota and connectivity are unchanged.
    coast_detail = np.zeros(n, dtype=np.float64)
    if coast_detail_amplitude > 0.0:
        total_area = float(sum(c.area_km2 for c in mesh.cells))
        radius_km = math.sqrt(max(total_area, 1.0) / (4.0 * math.pi))
        detail = fbm_on_points(
            xyz[:, 0],
            xyz[:, 1],
            xyz[:, 2],
            int(noise_seed) + 990001,
            octaves=3,
            lacunarity=2.0,
            persistence=0.6,
            base_freq=2.0 * math.pi * radius_km / max(30.0, coast_detail_scale_km),
        )
        coast_detail = (detail - float(detail.mean())) * coast_detail_amplitude

    fraction = (
        kinematics.target_fraction
        if kinematics is not None
        else float(rng.uniform(continental_fraction_min, continental_fraction_max))
    )
    if connected_per_plate and kinematics is not None:
        # One connected craton body per plate: grow each plate's inferred
        # continental quota inward from its highest-scoring cell.  This keeps
        # the craton attached to its plate (a plate may still assemble several
        # cratons into one landmass), but forbids two separate large landmasses
        # on opposite margins of the same plate, which the unconstrained global
        # field can produce.
        connected_by_plate: dict[str, list[int]] = {}
        for cid, pid in cell_plate_map.items():
            connected_by_plate.setdefault(pid, []).append(cid)
        continental = np.zeros(n, dtype=np.bool_)
        for pid, cids in connected_by_plate.items():
            fraction_here = float(np.clip(kinematics.plate_fractions.get(pid, 0.0), 0.0, 1.0))
            target = int(round(fraction_here * len(cids)))
            if target <= 0:
                continue
            if target >= len(cids):
                continental[np.asarray(cids, dtype=np.int64)] = True
                continue
            plate_set = {int(c) for c in cids}
            seed = max(cids, key=lambda c: float(score[c]))
            selected: set[int] = {int(seed)}
            frontier: list[tuple[float, int]] = []
            in_frontier: set[int] = {int(seed)}

            for v in mesh.cells[int(seed)].neighbors:
                if v in plate_set and v not in in_frontier:
                    heapq.heappush(frontier, (-float(score[v] + coast_detail[v]), int(v)))
                    in_frontier.add(int(v))
            while len(selected) < target and frontier:
                _, v = heapq.heappop(frontier)
                in_frontier.discard(v)
                if v in selected:
                    continue
                selected.add(v)
                for w in mesh.cells[v].neighbors:
                    if w in plate_set and w not in selected and w not in in_frontier:
                        heapq.heappush(frontier, (-float(score[w] + coast_detail[w]), int(w)))
                        in_frontier.add(int(w))
            continental[np.asarray(sorted(selected), dtype=np.int64)] = True
        for i, cell in enumerate(mesh.cells):
            cell.crust_type = "continental" if continental[i] else "oceanic"
        n_cont = int(continental.sum())
        logger.warning(
            "  CONTINENTS: connected per plate (%d plates), continental=%d/%d",
            len(connected_by_plate),
            n_cont,
            n,
        )
        return

    if plate_quota and kinematics is not None:
        # Per-plate quotas on the shared global field: each plate contributes
        # its inferred continental fraction, choosing its highest-scoring
        # cells.  Adjacent plates sample the same field, so their crust stays
        # continuous across the boundary instead of forming independent blobs.
        quota_by_plate: dict[str, list[int]] = {}
        for cid, pid in cell_plate_map.items():
            quota_by_plate.setdefault(pid, []).append(cid)
        continental = np.zeros(n, dtype=np.bool_)
        for pid, cids in quota_by_plate.items():
            k = int(round(kinematics.plate_fractions.get(pid, 0.0) * len(cids)))
            if k <= 0:
                continue
            arr = np.asarray(cids, dtype=np.int64)
            order = np.argsort(score[arr])[::-1]
            continental[arr[order[:k]]] = True
        for i, cell in enumerate(mesh.cells):
            cell.crust_type = "continental" if continental[i] else "oceanic"
        n_cont = int(continental.sum())
    else:
        n_cont = max(1, int(len(mesh.cells) * fraction))
        cut = float(np.partition(score, n - n_cont)[n - n_cont])
        for i, cell in enumerate(mesh.cells):
            cell.crust_type = "continental" if score[i] >= cut else "oceanic"

    logger.warning(
        "  CONTINENTS: seeds=%d fraction=%.3f weight=%.2f variety=%.2f warp=%.2f continental=%d/%d",
        count,
        fraction,
        seed_weight,
        continent_size_variety,
        coast_warp,
        n_cont,
        n,
    )


@dataclass
class CrustKinematics:
    """Crust inference from the preliminary plate-motion field.

    ``plate_fractions`` is the inferred continental fraction per plate and
    ``target_fraction`` is the area-weighted continental fraction the fractions
    were normalised to.  ``omega_fit`` is the preliminary rigid rotation of each
    plate (cm/yr units) so the final Euler poles can reuse the same field.
    """

    plate_fractions: dict[str, float]
    target_fraction: float
    omega_fit: dict[str, np.ndarray]


def _preliminary_omega_fit(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    config: TerrainPipelineConfig,
    rng: np.random.Generator,
) -> dict[str, np.ndarray]:
    """Rigid rotation (cm/yr units) of each plate in the unslowed flow field.

    This is the same coherent poloidal + toroidal field the final Euler poles
    fit (``_assign_coherent_euler_poles``), minus the continental slowdown.
    Speeds from this fit are the plate's forcing; after the slowdown a
    continental plate moves slower, so the inferred ordering (fast = oceanic)
    stays self-consistent.
    """
    plate_cells: dict[str, list[int]] = {}
    for cid, pid in cell_plate_map.items():
        plate_cells.setdefault(pid, []).append(cid)

    poloidal_axis = coherent_poloidal_axis(config)
    poloidal_amp = 2.0 * config.plate_speed_mean_cm_yr
    toroidal_amp = semi_derived_convection_amp(mesh, cell_plate_map, config)
    extra_fields = _convection_harmonics(
        rng,
        poloidal_amp,
        config.convection_harmonics,
        toroidal_amp,
    )

    omega_fit: dict[str, np.ndarray] = {}
    for plate_id in sorted(plate_cells):
        cell_ids = plate_cells[plate_id]
        pts = np.array([[mesh.cells[c].x, mesh.cells[c].y, mesh.cells[c].z] for c in cell_ids])
        pts /= np.linalg.norm(pts, axis=1, keepdims=True)
        vel = coherent_velocity_field(pts, poloidal_axis, poloidal_amp, extra_fields)
        omega_fit[plate_id] = _fit_rotation_vector(pts, vel)
    return omega_fit


def _plate_boundary_mix(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    omega_fit: dict[str, np.ndarray],
) -> tuple[list[str], np.ndarray]:
    """Per-plate cross-boundary edge counts by type.

    Relative motion at each cross edge is classified with the same thresholds
    as boundary detection, so a plate's perimeter composition reflects both its
    shape and its Euler pole.  Returns ``(plate_ids, counts)`` where columns
    are convergent / divergent / transform edge counts.
    """
    from .boundary_detector import _CONVERGENT_THRESHOLD, _TRANSFORM_TANGENTIAL_FRACTION

    plate_ids = sorted(omega_fit)
    index = {pid: i for i, pid in enumerate(plate_ids)}
    n = mesh.num_cells
    owner = np.full(n, -1, dtype=np.int64)
    for cid, pid in cell_plate_map.items():
        owner[cid] = index[pid]
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)

    edge_i: list[int] = []
    edge_j: list[int] = []
    for i, cell in enumerate(mesh.cells):
        oi = owner[i]
        for nb in cell.neighbors:
            if 0 <= nb < n and i < nb and owner[nb] != oi:
                edge_i.append(i)
                edge_j.append(nb)
    counts = np.zeros((len(plate_ids), 3), dtype=np.float64)
    if not edge_i:
        return plate_ids, counts

    i_arr = np.asarray(edge_i, dtype=np.int64)
    j_arr = np.asarray(edge_j, dtype=np.int64)
    mid = xyz[i_arr] + xyz[j_arr]
    mid /= np.maximum(np.linalg.norm(mid, axis=1, keepdims=True), 1e-12)
    normal = xyz[j_arr] - xyz[i_arr] * np.einsum("ij,ij->i", xyz[i_arr], xyz[j_arr])[:, None]
    normal /= np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-12)

    omega = np.array([omega_fit[pid] for pid in plate_ids])
    oi = owner[i_arr]
    oj = owner[j_arr]
    v_rel = np.cross(omega[oi], mid) - np.cross(omega[oj], mid)
    v_n = np.einsum("ij,ij->i", v_rel, normal)
    v_t_vec = v_rel - v_n[:, None] * normal
    v_t = np.linalg.norm(v_t_vec, axis=1)
    v_total = np.linalg.norm(v_rel, axis=1)
    tangential = v_t / np.maximum(v_total, 1e-12)
    kind = np.where(
        tangential >= _TRANSFORM_TANGENTIAL_FRACTION,
        2,
        np.where(v_n > _CONVERGENT_THRESHOLD, 0, np.where(v_n < -_CONVERGENT_THRESHOLD, 1, 2)),
    )
    for k in range(3):
        np.add.at(counts[:, k], oi, (kind == k).astype(np.float64))
        np.add.at(counts[:, k], oj, (kind == k).astype(np.float64))
    return plate_ids, counts


def provisional_boundary_types(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    omega_fit: dict[str, np.ndarray],
) -> dict[int, str]:
    """Classify cross-plate edges with the preliminary Euler poles.

    This is the pre-crust analogue of the final boundary detector.  It is
    intentionally not written to ``cell.boundary_type``: it is only an input
    to continental-nucleus growth and is replaced by the final classification
    after the plate roster and Euler poles are final.
    """
    from .boundary_detector import _CONVERGENT_THRESHOLD, _TRANSFORM_TANGENTIAL_FRACTION

    plate_ids = sorted(omega_fit)
    index = {pid: i for i, pid in enumerate(plate_ids)}
    n = mesh.num_cells
    owner = np.full(n, -1, dtype=np.int64)
    for cid, pid in cell_plate_map.items():
        owner[cid] = index.get(pid, -1)
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)
    out: dict[int, str] = {}
    for i, cell in enumerate(mesh.cells):
        if owner[i] < 0:
            continue
        for nb in cell.neighbors:
            if not (0 <= nb < n) or i >= nb or owner[nb] < 0 or owner[nb] == owner[i]:
                continue
            mid = xyz[i] + xyz[nb]
            norm_mid = float(np.linalg.norm(mid))
            if norm_mid < 1e-12:
                continue
            mid /= norm_mid
            normal = xyz[nb] - xyz[i] * float(np.dot(xyz[i], xyz[nb]))
            norm_n = float(np.linalg.norm(normal))
            if norm_n < 1e-12:
                continue
            normal /= norm_n
            v_rel = np.cross(omega_fit[plate_ids[owner[i]]], mid) - np.cross(
                omega_fit[plate_ids[owner[nb]]], mid
            )
            v_n = float(np.dot(v_rel, normal))
            v_t = float(np.linalg.norm(v_rel - v_n * normal))
            v_total = float(np.linalg.norm(v_rel))
            tangential = v_t / max(v_total, 1e-12)
            if tangential >= _TRANSFORM_TANGENTIAL_FRACTION:
                kind = "transform"
            elif v_n > _CONVERGENT_THRESHOLD:
                kind = "convergent"
            elif v_n < -_CONVERGENT_THRESHOLD:
                kind = "divergent"
            else:
                kind = "transform"
            out[i] = kind
            out[nb] = kind
    return out


def _provisional_boundary_affinity(
    mesh: SurfaceGrid,
    boundary_types: dict[int, str],
    *,
    divergent_avoid: float,
    convergent_bonus: float,
    influence_km: float,
) -> np.ndarray:
    """Soft field bonus/penalty around provisional boundary types."""
    n = mesh.num_cells
    affinity = np.zeros(n, dtype=np.float64)
    if not boundary_types or (divergent_avoid <= 0.0 and convergent_bonus <= 0.0):
        return affinity
    total_area = float(sum(c.area_km2 for c in mesh.cells))
    radius_km = math.sqrt(max(total_area, 1.0) / (4.0 * math.pi))
    hop_km = math.sqrt(4.0 * math.pi * radius_km**2 / max(n, 1))
    max_hops = max(1, int(round(float(influence_km) / max(hop_km, 1e-9))))
    sigma_km = max(50.0, float(influence_km) * 0.5)

    def distances(kind: str) -> np.ndarray:
        dist = np.full(n, np.inf, dtype=np.float64)
        queue: deque[int] = deque()
        for cid, value in boundary_types.items():
            if value == kind:
                dist[cid] = 0.0
                queue.append(cid)
        while queue:
            u = queue.popleft()
            if dist[u] >= max_hops:
                continue
            for nb in mesh.cells[u].neighbors:
                if 0 <= nb < n and not np.isfinite(dist[nb]):
                    dist[nb] = dist[u] + 1.0
                    queue.append(nb)
        return dist * hop_km

    if divergent_avoid > 0.0:
        d_div = distances("divergent")
        valid = np.isfinite(d_div)
        affinity[valid] -= divergent_avoid * np.exp(-0.5 * (d_div[valid] / sigma_km) ** 2)
    if convergent_bonus > 0.0:
        d_conv = distances("convergent")
        valid = np.isfinite(d_conv)
        affinity[valid] += convergent_bonus * np.exp(-0.5 * (d_conv[valid] / sigma_km) ** 2)
    return affinity


def infer_crust_kinematics(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    config: TerrainPipelineConfig,
    rng: np.random.Generator,
) -> CrustKinematics:
    """Infer per-plate continental fractions from plate motion and shape.

    The closure combines three present-day correlations:

    - **Speed**: continental lithosphere is buoyant and thick, so continental
      plates move slower; fast motion requires oceanic slab pull.  The term is
      ``log(v / v̄)`` and enters with a positive weight for more oceanic.
    - **Boundary mix** (plate shape + Euler pole): a perimeter dominated by
      divergent margins is a spreading plate creating young oceanic crust;
      a convergent-dominated perimeter on a slow plate is a collision zone
      carrying continental crust.  The term is ``f_div − f_conv``.
    - **Scatter**: per-plate Gaussian noise keeps variety (real plates are not
      a deterministic function of speed).

    Fractions are normalised so their area-weighted mean equals the world's
    drawn target fraction.  This is an observation-fit closure, not a
    first-principles law (literature gives no unique mapping).
    """
    omega_fit = _preliminary_omega_fit(mesh, cell_plate_map, config, rng)
    plate_ids, counts = _plate_boundary_mix(mesh, cell_plate_map, omega_fit)

    cell_counts = Counter(cell_plate_map.values())
    cells = np.array([float(cell_counts.get(pid, 0)) for pid in plate_ids], dtype=np.float64)
    cells = np.maximum(cells, 1.0)
    speed = np.array([float(np.linalg.norm(omega_fit[pid])) for pid in plate_ids])
    mean_speed = float(np.sum(speed * cells) / np.sum(cells))
    speed_ratio = speed / mean_speed if mean_speed > 0.0 else np.ones_like(speed)

    totals = counts.sum(axis=1)
    safe = np.maximum(totals, 1.0)
    f_conv = counts[:, 0] / safe
    f_div = counts[:, 1] / safe

    noise = rng.normal(0.0, 0.35, size=len(plate_ids))
    q = 0.6 * np.log(np.maximum(speed_ratio, 1e-3)) + 0.8 * (f_div - f_conv) + noise
    mean_q = float(np.sum(q * cells) / np.sum(cells))
    std_q = float(np.sqrt(np.sum((q - mean_q) ** 2 * cells) / np.sum(cells)))
    z = (q - mean_q) / std_q if std_q > 1e-12 else np.zeros_like(q)

    target = float(rng.uniform(config.continental_fraction_min, config.continental_fraction_max))
    exponent = max(0.0, float(config.crust_kinematic_exponent))
    fractions = np.clip(target * np.exp(-exponent * z), 0.02, 0.95)
    for _ in range(3):
        weighted = float(np.sum(fractions * cells) / np.sum(cells))
        if weighted <= 1e-12:
            break
        fractions = np.clip(fractions * target / weighted, 0.02, 0.95)

    for i, pid in enumerate(plate_ids):
        logger.info(
            "  CRUST %s: speed=%.2f× v̄, perimeter conv/div/trans=%.0f/%.0f/%.0f, "
            "q=%+.2f, continental=%.2f",
            pid,
            speed_ratio[i],
            counts[i, 0],
            counts[i, 1],
            counts[i, 2],
            z[i],
            fractions[i],
        )
    logger.info(
        "  Crust inference: target fraction %.3f, weighted mean %.3f",
        target,
        float(np.sum(fractions * cells) / np.sum(cells)),
    )
    return CrustKinematics(
        plate_fractions={pid: float(fractions[i]) for i, pid in enumerate(plate_ids)},
        target_fraction=target,
        omega_fit=omega_fit,
    )


def _cleanup_small_continental_fragments(
    mesh: SurfaceGrid,
    min_area_fraction: float,
) -> int:
    """Convert tiny continental crust components to oceanic.

    Earth's small islands are mostly oceanic arcs/hotspots; continental crust
    fragments below ``min_area_fraction`` of the surface are rare.  Removing them
    cuts crust-component and coastline clutter without touching the large
    continents.  Returns the number of components removed.
    """
    n = mesh.num_cells
    cell_area = np.array([c.area_km2 for c in mesh.cells], dtype=np.float64)
    total = float(cell_area.sum())
    continental = np.array([c.crust_type == "continental" for c in mesh.cells])
    seen = np.zeros(n, dtype=np.bool_)
    removed = 0
    for start in range(n):
        if not continental[start] or seen[start]:
            continue
        stack = [start]
        seen[start] = True
        comp = [start]
        while stack:
            u = stack.pop()
            for nb in mesh.cells[u].neighbors:
                if 0 <= nb < n and continental[nb] and not seen[nb]:
                    seen[nb] = True
                    stack.append(nb)
                    comp.append(nb)
        area = float(cell_area[np.asarray(comp, dtype=np.int64)].sum()) / total
        if area < min_area_fraction:
            for cid in comp:
                mesh.cells[cid].crust_type = "oceanic"
                mesh.cells[cid].crust_thickness_km = 7.0
                mesh.cells[cid].crust_density_kg_m3 = 2900.0
            removed += 1
    return removed


def _create_passive_margin_buffers(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    boundary_types: dict[int, str],
    width_km: float,
    radius_km: float,
) -> tuple[dict[int, str], int]:
    """Push active divergent boundaries away from continental edges.

    A mature passive margin is not an active plate boundary.  Where the
    provisional kinematics put a divergent edge directly on a continental
    margin, transfer a narrow band of the adjacent oceanic plate to the
    continental plate, moving the boundary seaward.  This leaves the
    continent-ocean transition inside the continental plate instead of
    labelling every shelf edge as a young rift.
    """
    if width_km <= 0.0 or not boundary_types:
        return cell_plate_map, 0
    n = mesh.num_cells
    hop_km = math.sqrt(4.0 * math.pi * radius_km**2 / max(n, 1))
    max_hops = max(1, int(round(float(width_km) / max(hop_km, 1e-9))))
    moves = 0
    seen_target: set[int] = set()
    for cid, kind in boundary_types.items():
        if kind != "divergent" or not (0 <= cid < n):
            continue
        cell = mesh.cells[cid]
        cell_pid = cell_plate_map.get(cid)
        for nb in cell.neighbors:
            if not (0 <= nb < n):
                continue
            other = mesh.cells[nb]
            other_pid = cell_plate_map.get(nb)
            if not cell_pid or not other_pid or other_pid == cell_pid:
                continue
            if cell.crust_type == "continental" and other.crust_type == "oceanic":
                target, donor, start = cell_pid, other_pid, nb
            elif other.crust_type == "continental" and cell.crust_type == "oceanic":
                target, donor, start = other_pid, cell_pid, cid
            else:
                continue
            if not target or not donor:
                continue
            key = id(target)
            queue: deque[int] = deque([start])
            dist = {start: 0}
            while queue:
                u = queue.popleft()
                if cell_plate_map.get(u) != donor:
                    continue
                if mesh.cells[u].crust_type == "oceanic" and cell_plate_map.get(u) == donor:
                    cell_plate_map[u] = target
                    moves += 1
                if dist[u] >= max_hops:
                    continue
                for nid in mesh.cells[u].neighbors:
                    if nid in dist or not (0 <= nid < n):
                        continue
                    if cell_plate_map.get(nid) == donor:
                        dist[nid] = dist[u] + 1
                        queue.append(nid)
            seen_target.add(key)
    if moves:
        cell_plate_map, stranded = _merge_disconnected_components(mesh, cell_plate_map)
        logger.info(
            "  Passive margins: moved %d oceanic cells offshore (%d groups, stranded %d)",
            moves,
            len(seen_target),
            stranded,
        )
    return cell_plate_map, moves


def _merge_round_microplates(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    min_aspect: float,
    max_area_fraction: float = 0.008,
) -> tuple[dict[int, str], int]:
    """Merge small, nearly circular plates into their majority neighbour."""
    if min_aspect <= 1.0:
        return cell_map, 0
    total_area = float(sum(c.area_km2 for c in mesh.cells))
    groups: dict[str, list[int]] = {}
    for cid, pid in cell_map.items():
        groups.setdefault(pid, []).append(cid)
    removed = 0
    for pid, ids in sorted(groups.items(), key=lambda item: len(item[1])):
        if len(ids) < 12 or cell_map.get(ids[0]) != pid:
            continue
        area = float(sum(mesh.cells[c].area_km2 for c in ids))
        if area > max_area_fraction * total_area:
            continue
        xyz = np.array([[mesh.cells[c].x, mesh.cells[c].y, mesh.cells[c].z] for c in ids])
        ctr = xyz.mean(axis=0)
        ctr /= max(float(np.linalg.norm(ctr)), 1e-12)
        rel = xyz - ctr
        helper = np.array([0.0, 1.0, 0.0]) if abs(ctr[1]) < 0.9 else np.array([1.0, 0.0, 0.0])
        u = np.cross(ctr, helper)
        u /= max(float(np.linalg.norm(u)), 1e-12)
        v = np.cross(ctr, u)
        xy = np.stack([rel @ u, rel @ v], axis=1)
        eig = np.linalg.eigvalsh(xy.T @ xy / max(len(ids), 1))
        aspect = math.sqrt(max(eig[1], 1e-12) / max(eig[0], 1e-12))
        if aspect >= min_aspect:
            continue
        votes: Counter[str] = Counter()
        for cid in ids:
            for nb in mesh.cells[cid].neighbors:
                other = cell_map.get(nb)
                if other is not None and other != pid:
                    votes[other] += 1
        if not votes:
            continue
        target = votes.most_common(1)[0][0]
        for cid in ids:
            cell_map[cid] = target
        removed += 1
    if removed:
        cell_map, stranded = _merge_disconnected_components(mesh, cell_map)
        logger.info("  Microplates: merged %d round plates (stranded %d)", removed, stranded)
    return cell_map, removed


def _protect_thick_crust_cores(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    min_thickness_km: float,
) -> tuple[dict[int, str], int, int]:
    """Keep plate boundaries out of thick continental cores.

    Plate labels are generated before the crust field.  A random boundary can
    therefore cut a craton even though the continent is later welded as a
    whole.  This pass finds connected components with crust at least
    *min_thickness_km* thick and assigns every core cell to the plate that
    already owns the largest share of that core.  Thin shelves, margins and
    oceanic crust are untouched, so a continent can still span several plates
    at its edges while its craton remains one kinematic body.

    Returns the updated map, the number of protected core components, and the
    number of reassigned cells.
    """
    n = mesh.num_cells
    if n == 0 or min_thickness_km <= 0.0:
        return dict(cell_plate_map), 0, 0
    core = np.asarray(
        [
            float(getattr(cell, "crust_thickness_km", 0.0) or 0.0) >= min_thickness_km
            for cell in mesh.cells
        ],
        dtype=np.bool_,
    )
    if not core.any():
        return dict(cell_plate_map), 0, 0

    seen = np.zeros(n, dtype=np.bool_)
    groups = 0
    changed = 0
    for start in range(n):
        if not core[start] or seen[start]:
            continue
        stack = [start]
        seen[start] = True
        comp: list[int] = []
        while stack:
            u = stack.pop()
            comp.append(u)
            for nb in mesh.cells[u].neighbors:
                if 0 <= nb < n and core[nb] and not seen[nb]:
                    seen[nb] = True
                    stack.append(nb)
        by_plate: dict[str, float] = {}
        for cid in comp:
            pid = cell_plate_map.get(cid)
            if pid is not None:
                by_plate[pid] = by_plate.get(pid, 0.0) + float(mesh.cells[cid].area_km2)
        if not by_plate:
            continue
        dominant = max(by_plate, key=lambda pid: by_plate[pid])
        groups += 1
        for cid in comp:
            if cell_plate_map.get(cid) != dominant:
                cell_plate_map[cid] = dominant
                changed += 1
    return cell_plate_map, groups, changed


def _cohere_plates_to_continents(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    min_area_fraction: float,
    *,
    max_plates_per_group: int = 1,
    min_plate_share_fraction: float = 0.10,
    max_rift_thickness_km: float = 0.0,
) -> tuple[dict[int, str], int, int]:
    """Repair plate labels inside large continental components.

    Plate labels are generated before the crust field, so a random plate
    boundary can run through a craton.  This pass groups every connected
    continental component above *min_area_fraction* of the surface and keeps
    either its dominant plate (``max_plates_per_group=1``) or up to
    ``max_plates_per_group`` plates whose area share reaches
    ``min_plate_share_fraction``.  Cells on the remaining plates are merged
    into the nearest retained plate inside the same component.

    Keeping two or three plates preserves intracontinental collision and rift
    boundaries instead of erasing them.  The thick-core protection pass runs
    before this one, so a retained boundary cannot cut a craton core.
    """
    n = mesh.num_cells
    total_area = float(sum(c.area_km2 for c in mesh.cells))
    if total_area <= 0.0:
        return dict(cell_plate_map), 0, 0
    continental = np.asarray([c.crust_type == "continental" for c in mesh.cells], dtype=np.bool_)
    seen = np.zeros(n, dtype=np.bool_)
    changed = 0
    groups = 0
    for start in range(n):
        if not continental[start] or seen[start]:
            continue
        stack = [start]
        seen[start] = True
        comp: list[int] = []
        while stack:
            u = stack.pop()
            comp.append(u)
            for nb in mesh.cells[u].neighbors:
                if 0 <= nb < n and continental[nb] and not seen[nb]:
                    seen[nb] = True
                    stack.append(nb)
        comp_area = float(sum(mesh.cells[c].area_km2 for c in comp))
        if comp_area < min_area_fraction * total_area:
            continue
        groups += 1
        by_plate: dict[str, float] = {}
        for cid in comp:
            pid = cell_plate_map.get(cid)
            if pid is not None:
                by_plate[pid] = by_plate.get(pid, 0.0) + float(mesh.cells[cid].area_km2)
        if not by_plate:
            continue
        comp_area = float(sum(mesh.cells[cid].area_km2 for cid in comp))
        ranked = sorted(by_plate, key=lambda pid: (-by_plate[pid], pid))
        limit = max(1, int(max_plates_per_group))
        comp_set = set(comp)

        def boundary_thickness(
            pid: str,
            kept_ids: set[str],
            *,
            comp: list[int] = comp,
            comp_set: set[int] = comp_set,
        ) -> float | None:
            """Mean thickness of the contact between *pid* and kept plates."""
            values: list[float] = []
            for cid in comp:
                if cell_plate_map.get(cid) != pid:
                    continue
                for nb in mesh.cells[cid].neighbors:
                    if nb not in comp_set:
                        continue
                    other = cell_plate_map.get(nb)
                    if other in kept_ids:
                        values.append(
                            0.5
                            * (
                                float(getattr(mesh.cells[cid], "crust_thickness_km", 0.0) or 0.0)
                                + float(getattr(mesh.cells[nb], "crust_thickness_km", 0.0) or 0.0)
                            )
                        )
            return float(np.mean(values)) if values else None

        kept = [ranked[0]]
        for pid in ranked[1:]:
            if len(kept) >= limit:
                break
            if by_plate[pid] < min_plate_share_fraction * comp_area:
                continue
            if max_rift_thickness_km > 0.0:
                mean_h = boundary_thickness(pid, set(kept))
                if mean_h is None or mean_h > max_rift_thickness_km:
                    continue
            kept.append(pid)
        kept_set = set(kept)
        if len(kept_set) >= len(by_plate):
            continue
        # Multi-source BFS from the retained plates, restricted to this
        # component.  Every dropped cell joins the nearest retained plate, so
        # the result stays connected within the component and no plate is
        # left as an isolated tag.
        owner: dict[int, str] = {}
        queue: deque[int] = deque()
        for cid in comp:
            pid = cell_plate_map.get(cid)
            if pid in kept_set:
                owner[cid] = pid
                queue.append(cid)
        while queue:
            u = queue.popleft()
            for nb in mesh.cells[u].neighbors:
                if nb in comp_set and nb not in owner:
                    owner[nb] = owner[u]
                    queue.append(nb)
        for cid in comp:
            pid = owner.get(cid, kept[0])
            if cell_plate_map.get(cid) != pid:
                cell_plate_map[cid] = pid
                changed += 1
    return cell_plate_map, groups, changed


def assign_crust_types(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    rng: np.random.Generator,
    continental_fraction_min: float = 0.25,
    continental_fraction_max: float = 0.65,
    lat_bias: float = 0.7,
    crust_noise_freq_scale: float = 1.0,
    continent_seeding_enabled: bool = False,
    continent_count: int = 6,
    continent_sampling: dict[str, object] | None = None,
    microcontinent_sampling: dict[str, object] | None = None,
    continent_size_variety: float = 0.4,
    continent_seed_jitter: float = 0.0,
    continent_seed_weight: float = 0.6,
    continent_coast_warp: float = 0.0,
    continent_coast_warp_freq: float = 4.0,
    *,
    kinematics: CrustKinematics | None = None,
    plate_quota: bool = False,
    connected_per_plate: bool = False,
    coast_detail_amplitude: float = 0.0,
    coast_detail_scale_km: float = 150.0,
    thickness_field: bool = False,
    shelf_budget_fraction: float = 0.0,
    provisional_boundary_types: dict[int, str] | None = None,
    provisional_divergent_avoid: float = 0.0,
    provisional_convergent_bonus: float = 0.0,
    provisional_influence_km: float = 600.0,
    nucleus_peak_thickness_km: float = 38.0,
    nucleus_min_thickness_km: float = 15.0,
    nucleus_harmonics: int = 12,
    nucleus_mid_harmonic_gain: float = 1.0,
    nucleus_clip_bay_strength: float = 0.0,
    nucleus_local_warp_amplitude: float = 0.0,
    nucleus_local_warp_scale_factor: float = 0.6,
    nucleus_harmonic_floor: float = 0.0,
    nucleus_subcore_count: int = 0,
    nucleus_subcore_strength: float = 0.3,
    nucleus_subcore_radius: float = 0.35,
    nucleus_satellite_count: int = 0,
    nucleus_satellite_min: int = 1,
    nucleus_satellite_max: int = 3,
    nucleus_satellite_strength_min: float = 0.55,
    nucleus_satellite_strength_max: float = 1.0,
    nucleus_satellite_radius: float = 0.45,
    nucleus_satellite_offset: float = 0.65,
    microcontinent_min: int = 0,
    microcontinent_max: int = 3,
    microcontinent_area_min: float = 0.001,
    microcontinent_area_max: float = 0.008,
    nucleus_elongation: float = 0.35,
    nucleus_radius_factor: float = 0.30,
    nucleus_aspect_min: float = 1.25,
    nucleus_aspect_max: float = 2.2,
    nucleus_warp_angle: float = 0.4,
    nucleus_warp_radial: float = 0.0,
    nucleus_profile_power: float = 0.6,
    nucleus_edge_warp: float = 0.08,
    nucleus_edge_warp_scale_km: float = 600.0,
    nucleus_coast_meander: float = 0.0,
    nucleus_coast_meander_scale_km: float = 1500.0,
    fields: dict[str, np.ndarray] | None = None,
) -> None:
    """Assign crust types to cells based on their plate.

    Each plate gets a random continental fraction uniformly in
    ``[continental_fraction_min, continental_fraction_max]`` unless
    ``kinematics`` is given: then the fractions come from
    :func:`infer_crust_kinematics` instead of a uniform draw.
    Fractal Brownian Motion (fBm) — 5 octaves of 3D simplex noise with
    gentle amplitude scaling (persistence=0.45, lacunarity=2.0).  This
    keeps the fractal coastline character while suppressing the single-cell
    checkerboard artefacts that higher-octave noise introduces.

    Latitude bias: lower latitudes are weighted toward continental
    (Earth-like continent distribution).

    References
    ----------
    * Mandelbrot, B.B. (1967). "How Long Is the Coast of Britain?
      Statistical Self-Similarity and Fractional Dimension." *Science*,
      156(3775), 636–638. — coastlines are fractal; their measured
      length grows as the measurement scale shrinks.
    * Musgrave, F.K., Kolb, C.E., & Mace, R.S. (1989). "The synthesis
      and rendering of eroded fractal terrains." *SIGGRAPH '89*.
      — fBm as the standard model for natural terrain; 1/f noise
      produces fractal surfaces whose roughness is scale-invariant.
    * Perlin, K. (2001). "Noise Hardware." In *Real-Time Shading*
      (SIGGRAPH Course Notes). — original simplex noise algorithm.
    * Spencer, K. (2014). OpenSimplex — patent-free simplex noise
      implementation. https://github.com/KdotJPG/OpenSimplex2

    With ``continent_seeding_enabled`` the per-plate loop is replaced by one
    continuous global field (see ``_assign_global_continent_crust``).  With
    ``thickness_field`` the global field is instead built from nucleated
    Fourier boundaries and every cell also receives ``crust_thickness_km`` and
    ``crust_density_kg_m3`` (see ``_assign_nucleus_thickness_crust``).

    Modifies ``mesh.cells[*].crust_type`` (and thickness/density on the
    nucleated path) in-place.
    """
    if thickness_field:
        fraction = (
            kinematics.target_fraction
            if kinematics is not None
            else float(rng.uniform(continental_fraction_min, continental_fraction_max))
        )
        fraction = min(
            0.75,
            fraction + max(0.0, float(shelf_budget_fraction)),
        )
        nucleus_kwargs: dict[str, Any] = {
            "continent_count": continent_count,
            "continent_sampling": continent_sampling,
            "microcontinent_sampling": microcontinent_sampling,
            "boundary_types": provisional_boundary_types,
            "boundary_divergent_avoid": provisional_divergent_avoid,
            "boundary_convergent_bonus": provisional_convergent_bonus,
            "boundary_influence_km": provisional_influence_km,
            "continent_size_variety": continent_size_variety,
            "continent_seed_jitter": continent_seed_jitter,
            "continent_coast_warp": continent_coast_warp,
            "continent_coast_warp_freq": continent_coast_warp_freq,
            "crust_noise_freq_scale": crust_noise_freq_scale,
            "coast_detail_amplitude": coast_detail_amplitude,
            "coast_detail_scale_km": coast_detail_scale_km,
            "peak_thickness_km": nucleus_peak_thickness_km,
            "min_thickness_km": nucleus_min_thickness_km,
            "nucleus_harmonics": nucleus_harmonics,
            "nucleus_mid_harmonic_gain": nucleus_mid_harmonic_gain,
            "nucleus_clip_bay_strength": nucleus_clip_bay_strength,
            "nucleus_local_warp_amplitude": nucleus_local_warp_amplitude,
            "nucleus_local_warp_scale_factor": nucleus_local_warp_scale_factor,
            "nucleus_harmonic_floor": nucleus_harmonic_floor,
            "nucleus_subcore_count": nucleus_subcore_count,
            "nucleus_subcore_strength": nucleus_subcore_strength,
            "nucleus_subcore_radius": nucleus_subcore_radius,
            "nucleus_satellite_count": nucleus_satellite_count,
            "nucleus_satellite_min": nucleus_satellite_min,
            "nucleus_satellite_max": nucleus_satellite_max,
            "nucleus_satellite_strength_min": nucleus_satellite_strength_min,
            "nucleus_satellite_strength_max": nucleus_satellite_strength_max,
            "nucleus_satellite_radius": nucleus_satellite_radius,
            "nucleus_satellite_offset": nucleus_satellite_offset,
            "microcontinent_min": microcontinent_min,
            "microcontinent_max": microcontinent_max,
            "microcontinent_area_min": microcontinent_area_min,
            "microcontinent_area_max": microcontinent_area_max,
            "nucleus_elongation": nucleus_elongation,
            "nucleus_radius_factor": nucleus_radius_factor,
            "nucleus_aspect_min": nucleus_aspect_min,
            "nucleus_aspect_max": nucleus_aspect_max,
            "nucleus_warp_angle": nucleus_warp_angle,
            "nucleus_warp_radial": nucleus_warp_radial,
            "profile_power": nucleus_profile_power,
            "edge_warp": nucleus_edge_warp,
            "edge_warp_scale_km": nucleus_edge_warp_scale_km,
        }
        sampling_cfg = continent_sampling if isinstance(continent_sampling, dict) else {}
        random_cfg = sampling_cfg.get("random")
        random_cfg = random_cfg if isinstance(random_cfg, dict) else {}
        sampling_strategy = str(sampling_cfg.get("strategy", "random"))
        default_share = 0.45 if sampling_strategy == "random" else 0.0
        max_largest_share = float(random_cfg.get("max_largest_continent_share", default_share))
        if sampling_strategy != "random":
            max_largest_share = 0.0
        resample_attempts = (
            max(1, int(random_cfg.get("resample_attempts", 6))) if max_largest_share > 0.0 else 1
        )
        for attempt in range(resample_attempts):
            attempt_fields: dict[str, np.ndarray] | None = {} if fields is not None else None
            _assign_nucleus_thickness_crust(
                mesh, rng, fraction, fields=attempt_fields, **nucleus_kwargs
            )
            if max_largest_share <= 0.0:
                break
            continental_mask = np.array(
                [cell.crust_type == "continental" for cell in mesh.cells], dtype=np.bool_
            )
            largest_share = _largest_component_share(mesh, continental_mask)
            if largest_share <= max_largest_share:
                if attempt > 0:
                    logger.warning(
                        "  CONTINENT RESAMPLE: accepted attempt %d (largest %.1f%%)",
                        attempt + 1,
                        100.0 * largest_share,
                    )
                break
            logger.warning(
                "  CONTINENT RESAMPLE: attempt %d largest %.1f%% > %.1f%%, drawing again",
                attempt + 1,
                100.0 * largest_share,
                100.0 * max_largest_share,
            )
        if fields is not None and attempt_fields is not None:
            fields.update(attempt_fields)
        return

    if continent_seeding_enabled:
        _assign_global_continent_crust(
            mesh,
            cell_plate_map,
            rng,
            continental_fraction_min,
            continental_fraction_max,
            lat_bias,
            crust_noise_freq_scale,
            continent_count,
            continent_size_variety,
            continent_seed_weight,
            continent_coast_warp,
            continent_coast_warp_freq,
            kinematics=kinematics,
            plate_quota=plate_quota,
            connected_per_plate=connected_per_plate,
            coast_detail_amplitude=coast_detail_amplitude,
            coast_detail_scale_km=coast_detail_scale_km,
        )
        return

    plate_cells: dict[str, list[int]] = {}
    for cid, pid in cell_plate_map.items():
        plate_cells.setdefault(pid, []).append(cid)

    # Latitude-primary, fBm-texture crust assignment.
    #
    # Latitude score (weight 0.7) is the *primary* signal — equatorial
    # cells are systematically favoured for continental crust.  fBm noise
    # (weight 0.3) is a *texture perturbation* that adds fractal boundary
    # detail without creating single-cell checkerboard artefacts.
    from .noise_kernels import noise_on_points

    for plate_id, cell_ids in plate_cells.items():
        n_cells = len(cell_ids)
        if kinematics is not None:
            continental_fraction = kinematics.plate_fractions.get(plate_id, 0.0)
        else:
            continental_fraction = rng.uniform(continental_fraction_min, continental_fraction_max)
        n_cont = max(1, int(n_cells * continental_fraction))

        noise_seed = rng.integers(0, 1 << 20)
        base_freq = (2.0 / max(n_cells, 1) ** 0.15) * crust_noise_freq_scale
        octaves = 5
        lacunarity = 2.5
        persistence = 0.5
        _lat_weight = lat_bias

        # fBm noise, normalised to [-1, 1] (Stage 1.1: Numba kernel;
        # per-plate rng draw order unchanged → deterministic).
        px = np.fromiter((mesh.cells[c].x for c in cell_ids), dtype=np.float64, count=n_cells)
        py = np.fromiter((mesh.cells[c].y for c in cell_ids), dtype=np.float64, count=n_cells)
        pz = np.fromiter((mesh.cells[c].z for c in cell_ids), dtype=np.float64, count=n_cells)
        noise_vals = np.zeros(n_cells, dtype=np.float64)
        amplitude = 1.0
        frequency = base_freq
        for octave in range(octaves):
            octave_seed = int(noise_seed) + octave * 1000
            noise_vals += amplitude * noise_on_points(
                px * frequency, py * frequency, pz * frequency, octave_seed
            )
            amplitude *= persistence
            frequency *= lacunarity
        noise_vals /= (1.0 - persistence**octaves) / (1.0 - persistence)

        # Latitude score: 1.0 at equator, 0.0 at poles
        lat_score = np.array([1.0 - abs(mesh.cells[c].lat) / 90.0 for c in cell_ids])

        # Combined: latitude dominates, fBm adds fractal texture
        score = _lat_weight * lat_score + (1.0 - _lat_weight) * noise_vals

        # Top N by score → continental (threshold varies per plate)
        sorted_idx = np.argsort(score)[::-1]
        actual = 0
        for rank, idx in enumerate(sorted_idx):
            cid = cell_ids[idx]
            if rank < n_cont:
                mesh.cells[cid].crust_type = "continental"
                actual += 1
            else:
                mesh.cells[cid].crust_type = "oceanic"
        logger.warning(
            "  ASSIGNED: %s n_cont=%d actual=%d cells=%d lat_bias=%.2f score_range=[%.3f,%.3f]",
            plate_id,
            n_cont,
            actual,
            n_cells,
            _lat_weight,
            float(np.min(score)),
            float(np.max(score)),
        )


# ---------------------------------------------------------------------------
# Euler pole assignment
# ---------------------------------------------------------------------------


def _cross_matrix(v: np.ndarray) -> np.ndarray:
    """Skew-symmetric cross-product matrix ``[v]_×`` (3×3)."""
    x, y, z = v
    return np.array([[0.0, -z, y], [z, 0.0, -x], [-y, x, 0.0]])


def continental_slowdown(
    mesh: SurfaceGrid,
    cell_ids: list[int],
    config: TerrainPipelineConfig,
    *,
    continental: np.ndarray | None = None,
) -> float:
    """Rotation-rate factor of a plate from its current continental-cell fraction.

    Thick, buoyant continental lithosphere resists motion: Earth's continental
    plates move ~0.2–0.3× as fast as oceanic ones (Africa ~2 vs Pacific
    ~10 cm/yr).  Linear in the continental fraction (§5.5).
    """
    if not cell_ids:
        return 1.0
    if continental is not None:
        n_cont = int(np.count_nonzero(continental[np.asarray(cell_ids, dtype=np.int64)]))
    else:
        n_cont = sum(1 for c in cell_ids if mesh.cells[c].crust_type == "continental")
    return 1.0 - (1.0 - config.continental_plate_speed_factor) * n_cont / len(cell_ids)


def mean_surface_speed_cm_yr(
    mesh: SurfaceGrid,
    plates: list[TectonicPlate],
    radius_km: float,
    *,
    unit_xyz: np.ndarray | None = None,
) -> float:
    """Area-weighted mean surface speed |ω × r| over all cells (cm/yr)."""
    xyz = mesh.cell_xyz if unit_xyz is None else unit_xyz
    area = np.array([c.area_km2 for c in mesh.cells], dtype=np.float64)
    if area.sum() <= 0.0:
        area = np.ones(len(mesh.cells), dtype=np.float64)
    total = 0.0
    for p in plates:
        if not p.cell_ids:
            continue
        idx = np.asarray(p.cell_ids, dtype=np.int64)
        axis = np.array([p.euler_pole.x, p.euler_pole.y, p.euler_pole.z], dtype=np.float64)
        axis /= max(float(np.linalg.norm(axis)), 1e-12)
        r = xyz[idx]
        if unit_xyz is None:
            r = r / np.linalg.norm(r, axis=1, keepdims=True)
        sin_theta = np.linalg.norm(np.cross(axis, r), axis=1)
        total += p.euler_pole.omega_rad_yr * float((sin_theta * area[idx]).sum())
    return total * radius_km * 1e5 / float(area.sum())


def normalise_plate_speeds(
    mesh: SurfaceGrid,
    plates: list[TectonicPlate],
    config: TerrainPipelineConfig,
    *,
    unit_xyz: np.ndarray | None = None,
) -> None:
    """Scale every rotation rate so the mean surface speed is the world's input.

    Only ratios between plates come from the velocity field, the continental
    slowdown and rift perturbations; the absolute rate is the authored
    ``plate_speed_mean_cm_yr``.
    """
    v = mean_surface_speed_cm_yr(mesh, plates, config.radius_km, unit_xyz=unit_xyz)
    if v <= 1e-12:
        return
    scale = config.plate_speed_mean_cm_yr / v
    for p in plates:
        p.euler_pole.omega_rad_yr *= scale


# Earth calibration for the semi-derived toroidal amplitude.  Boundary edge
# fraction is measured on the 200k-cell CVT mesh (0.017), internal heating
# fraction 0.37 (radiogenic ~0.032 of 0.087 W/m^2 total).
_EARTH_BOUNDARY_EDGE_FRACTION = 0.017
_EARTH_INTERNAL_HEATING_FRACTION = 0.37
_EARTH_TOROIDAL_AMP = 0.3


def semi_derived_convection_amp(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    config: TerrainPipelineConfig,
) -> float:
    """Closure for the toroidal convection amplitude.

    ``amp = 0.3 · G · sqrt(f_int / 0.37)``, clamped to 0.2–0.6, where ``G`` is
    the plate-boundary edge fraction relative to Earth and ``f_int`` is the
    internal-heating fraction.  Literature gives no first-principles TPR law;
    this is an observation-fit closure with plate geometry as the primary term
    and internal heating as a gate/modulator (tp research note 2026-12-02).
    """
    if not config.convection_harmonic_amp_auto:
        return float(config.convection_harmonic_amp)
    total = 0
    cross = 0
    for cid, cell in enumerate(mesh.cells):
        for nb in cell.neighbors:
            if cid < nb:
                total += 1
                if cell_plate_map.get(nb) != cell_plate_map.get(cid):
                    cross += 1
    density = cross / max(1, total)
    geometry = density / _EARTH_BOUNDARY_EDGE_FRACTION
    heating = max(1e-6, float(config.internal_heating_fraction))
    amp = _EARTH_TOROIDAL_AMP * geometry * math.sqrt(heating / _EARTH_INTERNAL_HEATING_FRACTION)
    return float(np.clip(amp, 0.2, 0.6))


def coherent_poloidal_axis(config: TerrainPipelineConfig) -> np.ndarray:
    """Symmetry axis of the coherent poloidal flow.

    Tidally-locked bodies anchor the flow to the sub-planet (tidal) axis;
    otherwise the rotation axis (y = north).
    """
    if config.tidally_locked:
        ax = lonlat_to_xyz(config.sub_planet_longitude_deg, config.sub_planet_latitude_deg)
        return np.asarray(ax, dtype=np.float64)
    return np.array([0.0, 1.0, 0.0], dtype=np.float64)


def coherent_velocity_field(
    points: np.ndarray,
    poloidal_axis: np.ndarray,
    poloidal_amp_cm_yr: float,
    extra_fields: list[tuple[np.ndarray, float]] | None = None,
) -> np.ndarray:
    """Coherent poloidal + toroidal surface velocity field (cm/yr).

    The dominant degree-2 tidal POLOIDAL cell (upwelling at ``P = ±â``,
    downwelling on the ring ``P·â = 0``, peak speed ``A/2`` at ``c = ±1/√2``)
    plus optional ``extra_fields`` — degree-2 TOROIDAL cells (``c·(âₖ × P)``,
    divergence-free differential rotation about random axes).  A purely
    poloidal field is a gradient, so its rigid-rotation fit is forced ⊥ the
    tidal axis for every plate (transform-dominated boundaries); the toroidal
    cells add the divergent-rotation component that diversifies the fitted
    Euler poles, representing internal-heating convection's vorticity.

    .. math::

        v(P) = A \\, c\\,(c\\,P - \\hat a), \\qquad c = P\\cdot\\hat a
    """
    c = points @ poloidal_axis
    v = poloidal_amp_cm_yr * c[:, None] * (c[:, None] * points - poloidal_axis[None, :])
    if extra_fields:
        for axis, amp in extra_fields:
            cc = points @ axis
            v = v + amp * cc[:, None] * np.cross(axis, points)
    return v  # type: ignore[no-any-return]


def _convection_harmonics(
    rng: np.random.Generator,
    base_amp: float,
    num: int,
    rel_amp: float,
) -> list[tuple[np.ndarray, float]]:
    """Random degree-2 toroidal convection cells (internal-heating diversity).

    Each cell is a degree-2 TOROIDAL field ``c·(âₖ × P)`` about a random axis
    ``âₖ`` with amplitude ``rel_amp · base_amp · U(0.5, 1)``.  Physically these
    are the ~15% internal heating (radiogenic + secular cooling) whose
    multi-cell convection carries vorticity (differential rotation) not tied to
    the tidal axis; a poloidal gradient alone would force every plate's Euler
    pole ⊥ the tidal axis, and the toroidal cells break that symmetry.
    """
    fields: list[tuple[np.ndarray, float]] = []
    for _ in range(num):
        axis = rng.standard_normal(3)
        axis = axis / np.linalg.norm(axis)
        amp = base_amp * rel_amp * float(rng.uniform(0.5, 1.0))
        fields.append((np.asarray(axis), amp))
    return fields


def _fit_rotation_vector(points: np.ndarray, velocities: np.ndarray) -> np.ndarray:
    """Least-squares rigid rotation ``ω`` (cm/yr) fitting ``ω × P_i ≈ v_i``.

    Solved via normal equations ``H ω = b`` (3×3).  ``ω × P = −[P]_× ω``, so
    ``H = Σ AᵀA`` and ``b = Σ Aᵀv`` with ``A = −[P]_×``.  The solve uses
    ``np.linalg.solve`` (LU) rather than ``lstsq`` (SVD) because SVD is
    non-deterministic under multithreaded BLAS, which would break pipeline
    reproducibility.  A tiny ridge regularises the (never-hit in practice)
    degenerate case of a plate whose cells all lie on one great circle.
    """
    h = np.zeros((3, 3))
    b = np.zeros(3)
    for i in range(len(points)):
        a = -_cross_matrix(points[i])
        h += a.T @ a
        b += a.T @ velocities[i]
    omega = np.linalg.solve(h + np.eye(3) * 1e-12, b)
    return np.asarray(omega, dtype=np.float64)


def _plate_type_from_cells(mesh: SurfaceGrid, cell_ids: list[int]) -> PlateType:
    """Plate type from majority crust (continental / oceanic / mixed)."""
    if isinstance(mesh.cells, GridColumns):
        n_cont = int(np.count_nonzero(mesh.cells.column("crust_type")[cell_ids] == "continental"))
    else:
        n_cont = sum(1 for c in cell_ids if mesh.cells[c].crust_type == "continental")
    n_ocean = len(cell_ids) - n_cont
    if n_cont > 2 * n_ocean:
        return PlateType.CONTINENTAL
    if n_ocean > 2 * n_cont:
        return PlateType.OCEANIC
    return PlateType.MIXED


def _assign_coherent_euler_poles(
    mesh: SurfaceGrid,
    plate_cells: dict[str, list[int]],
    config: TerrainPipelineConfig,
    radius_cm: float,
    rng: np.random.Generator,
    *,
    toroidal_amp: float | None = None,
    omega_fit: dict[str, np.ndarray] | None = None,
) -> list[TectonicPlate]:
    """Euler poles fit (least squares) to a coherent poloidal velocity field.

    The field is the dominant degree-2 tidal cell anchored to the tidal axis
    plus random higher-harmonic convection cells (see
    :func:`coherent_velocity_field`); each plate's rigid rotation is the best
    fit to that field over its cells, so plate-motion directions are coherent
    but diverse (not all ⊥ the tidal axis).

    ``omega_fit`` reuses the preliminary fit computed by crust inference, so the
    crust and the final poles respond to the same velocity field instead of two
    independently drawn harmonic sets.
    """
    if omega_fit is not None:
        omega_fit = dict(omega_fit)
    if omega_fit is None:
        poloidal_axis = coherent_poloidal_axis(config)
        # Only speed ratios matter here: the rates are renormalised to the
        # world's mean plate speed at the end (``normalise_plate_speeds``).
        poloidal_amp = 2.0 * config.plate_speed_mean_cm_yr

        # Internal-heating convection diversity (§ 方向 3): random extra cells
        # generated ONCE so every plate sees the same global field.
        extra_fields = _convection_harmonics(
            rng,
            poloidal_amp,
            config.convection_harmonics,
            config.convection_harmonic_amp if toroidal_amp is None else toroidal_amp,
        )

        omega_fit = {}
        for plate_id, cell_ids in sorted(plate_cells.items()):
            pts = np.array([[mesh.cells[c].x, mesh.cells[c].y, mesh.cells[c].z] for c in cell_ids])
            pts /= np.linalg.norm(pts, axis=1, keepdims=True)
            vel = coherent_velocity_field(pts, poloidal_axis, poloidal_amp, extra_fields)
            omega_fit[plate_id] = _fit_rotation_vector(pts, vel)

    # Ocean microplates are carved after the preliminary crust-inference fit.
    # Give each one the rotation of the plate it borders most, so a restored
    # sliver moves with its local neighbourhood instead of inheriting a
    # globally averaged pole.
    cell_to_plate = {cid: pid for pid, cell_ids in plate_cells.items() for cid in cell_ids}
    mean_omega = np.mean(np.stack(list(omega_fit.values())), axis=0)
    for plate_id, cell_ids in sorted(plate_cells.items()):
        if plate_id in omega_fit:
            continue
        votes: Counter[str] = Counter()
        for cid in cell_ids:
            for nb in mesh.cells[cid].neighbors:
                other = cell_to_plate.get(nb)
                if other is not None and other in omega_fit:
                    votes[other] += 1
        donor = votes.most_common(1)[0][0] if votes else None
        omega_fit[plate_id] = (
            np.array(omega_fit[donor], dtype=np.float64, copy=True)
            if donor is not None
            else np.array(mean_omega, dtype=np.float64, copy=True)
        )

    plates: list[TectonicPlate] = []
    for plate_id, cell_ids in sorted(plate_cells.items()):
        plate_idx = int(plate_id.split("_")[1])
        # Continental slowdown (§5.5): continental rifts don't open as fast as
        # mid-ocean ridges (Africa ~2 vs Pacific ~10 cm/yr ≈ 0.2–0.3).
        omega_cm_yr = omega_fit[plate_id] * continental_slowdown(mesh, cell_ids, config)
        mag = float(np.linalg.norm(omega_cm_yr))
        if mag < 1e-15:
            axis = np.array([0.0, 0.0, 1.0])
            omega_rad_yr = 0.0
        else:
            axis = omega_cm_yr / mag
            omega_rad_yr = mag / radius_cm
        plates.append(
            TectonicPlate(
                id=plate_id,
                name=f"Plate {plate_idx + 1}",
                type=_plate_type_from_cells(mesh, cell_ids),
                cell_ids=sorted(cell_ids),
                euler_pole=EulerPole(
                    x=float(axis[0]),
                    y=float(axis[1]),
                    z=float(axis[2]),
                    omega_rad_yr=omega_rad_yr,
                ),
                growth_speed_multiplier=1.0,
            )
        )
        for cid in cell_ids:
            mesh.cells[cid].plate_id = plate_id

    normalise_plate_speeds(mesh, plates, config)
    return plates


def assign_euler_poles(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    config: TerrainPipelineConfig,
    rng: np.random.Generator,
    *,
    toroidal_amp: float | None = None,
    omega_fit: dict[str, np.ndarray] | None = None,
) -> list[TectonicPlate]:
    """Create TectonicPlate objects with Euler poles.

    With ``config.coherent_motion`` (default) the poles are fit (least squares)
    to a coherent poloidal velocity field derived from tidal-heating geometry,
    so plate-motion directions are coherent rather than random — see
    ``docs/design/proposals/geology/geology-layer-improvement.md``.  With it off, the
    original Cortial 2019 random-direction poles are used.
    """
    plate_cells: dict[str, list[int]] = {}
    for cid, pid in cell_plate_map.items():
        plate_cells.setdefault(pid, []).append(cid)

    radius_cm = config.radius_km * 1e5  # for cm/yr → rad/yr conversion

    if config.coherent_motion:
        return _assign_coherent_euler_poles(
            mesh,
            plate_cells,
            config,
            radius_cm,
            rng,
            toroidal_amp=toroidal_amp,
            omega_fit=omega_fit,
        )

    plates: list[TectonicPlate] = []

    for plate_id, cell_ids in sorted(plate_cells.items()):
        plate_idx = int(plate_id.split("_")[1])

        # Random relative speed; continental slowdown and the renormalisation to
        # the mean plate speed below set the absolute rates.
        speed_cm_yr = rng.uniform(0.2, 2.0) * config.plate_speed_mean_cm_yr
        omega_rad_yr = speed_cm_yr * continental_slowdown(mesh, cell_ids, config) / radius_cm

        # Plate centroid (unit vector)
        centroid = np.array(
            [
                np.mean([mesh.cells[c].x for c in cell_ids]),
                np.mean([mesh.cells[c].y for c in cell_ids]),
                np.mean([mesh.cells[c].z for c in cell_ids]),
            ]
        )
        centroid /= np.linalg.norm(centroid)

        # Random motion direction (perpendicular to centroid)
        random_dir = rng.standard_normal(3)
        random_dir -= np.dot(random_dir, centroid) * centroid
        norm = np.linalg.norm(random_dir)
        if norm < 1e-12:
            random_dir = np.array([1.0, 0.0, 0.0])
            random_dir -= np.dot(random_dir, centroid) * centroid
            norm = np.linalg.norm(random_dir)
        motion_dir = random_dir / norm

        # Euler pole axis ← centroid × motion_dir
        euler_axis = np.cross(centroid, motion_dir)
        euler_axis /= np.linalg.norm(euler_axis)

        plate_type = _plate_type_from_cells(mesh, cell_ids)

        plates.append(
            TectonicPlate(
                id=plate_id,
                name=f"Plate {plate_idx + 1}",
                type=plate_type,
                cell_ids=sorted(cell_ids),
                euler_pole=EulerPole(
                    x=float(euler_axis[0]),
                    y=float(euler_axis[1]),
                    z=float(euler_axis[2]),
                    omega_rad_yr=omega_rad_yr,
                ),
                growth_speed_multiplier=1.0,
            )
        )

        # Update mesh cells with plate_id
        for cid in cell_ids:
            mesh.cells[cid].plate_id = plate_id

    normalise_plate_speeds(mesh, plates, config)
    return plates


# ---------------------------------------------------------------------------
# Main entry point
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Strategy registry
# ---------------------------------------------------------------------------
#
# Each plate algorithm is a callable (mesh, config) → (plates, cell_map).
# Add new algorithms here and reference them by name in ``plate_algorithm``.


_PLATE_ALGORITHMS: dict[str, str] = {
    "cortial2019": "cortial2019",
    "material": "material",
}


def uses_material_plates(config: TerrainPipelineConfig) -> bool:
    """Quick worlds can use a continuous crust with or without geographic anchors."""
    return (
        config.plate_algorithm == "material"
        and config.tectonic_mode == "quick"
        and config.num_plates >= 4
    )


def _generate_cortial2019(
    mesh: SurfaceGrid,
    config: TerrainPipelineConfig,
    *,
    raster_bias: np.ndarray | None = None,
    fields: dict[str, np.ndarray] | None = None,
) -> tuple[list[TectonicPlate], dict[int, str]]:
    """Cortial et al. (2019) §3 — Poisson-disc + spherical Voronoi."""
    return _generate_plates_impl(mesh, config, raster_bias=raster_bias, fields=fields)


def generate_plates(
    mesh: SurfaceGrid,
    config: TerrainPipelineConfig,
    *,
    raster_bias: np.ndarray | None = None,
    fields: dict[str, np.ndarray] | None = None,
) -> tuple[list[TectonicPlate], dict[int, str]]:
    """Generate tectonic plates on the spherical CVT mesh.

    Dispatches to the algorithm named in ``config.plate_algorithm``.
    Currently supported:

    ``"cortial2019"`` (default)
        Poisson-disc seed selection → synchronous Voronoi BFS → boundary
        smoothing → crust types → Euler poles.  Follows Cortial et al.
        (2019) *Procedural Tectonic Planets* §3.

    Args:
        mesh: CVT mesh (modified in-place).
        config: Pipeline configuration.

    Returns:
        Tuple of (list of TectonicPlate, cell_id → plate_id mapping).
    """
    plates, mapping, _ = generate_plate_state(mesh, config, raster_bias=raster_bias, fields=fields)
    return plates, mapping


def generate_plate_state(
    mesh: SurfaceGrid,
    config: TerrainPipelineConfig,
    *,
    raster_bias: np.ndarray | None = None,
    geography_raster: np.ndarray | None = None,
    fields: dict[str, np.ndarray] | None = None,
) -> tuple[list[TectonicPlate], dict[int, str], InitialTectonics | None]:
    """Preserve the surface model alongside its solver-grid projection when available."""
    algo = config.plate_algorithm
    if algo not in _PLATE_ALGORITHMS:
        raise ValueError(
            f"Unknown plate algorithm '{algo}'. Available: {sorted(_PLATE_ALGORITHMS.keys())}"
        )
    if uses_material_plates(config):
        from .tectonic_initialization import initialize_tectonics

        state = initialize_tectonics(config, mesh.cell_xyz, geography_raster=geography_raster)
        plates, mapping = state.assign(mesh)
        return plates, mapping, state
    plates, mapping = _generate_cortial2019(mesh, config, raster_bias=raster_bias, fields=fields)
    return plates, mapping, None


def _expand_plate_seeds(
    mesh: SurfaceGrid,
    seeds: list[int],
    subseeds: int,
    *,
    counts: list[int] | None = None,
) -> tuple[list[int], list[str]]:
    """Split each plate seed into several nearby Voronoi seeds.

    One seed per plate gives a convex Voronoi region; two or three nearby
    sub-seeds give a plate that is a union of cells, so its outline can be
    concave and segmented while the fixed CVT mesh is unchanged.
    """
    import math

    fallback = max(1, int(subseeds))
    if (counts is None and fallback <= 1) or not seeds:
        return list(seeds), [f"plate_{i:03d}" for i in range(len(seeds))]
    if counts is None:
        counts = [fallback] * len(seeds)
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    cap = math.sqrt(4.0 * math.pi / max(len(seeds), 1)) * 1.25
    cos_cap = math.cos(cap)
    used: set[int] = set()
    out_seeds: list[int] = []
    out_ids: list[str] = []
    for i, seed in enumerate(seeds):
        pid = f"plate_{i:03d}"
        chosen = [seed]
        used.add(seed)
        min_dot = xyz @ xyz[seed]
        for _ in range(max(1, int(counts[i])) - 1):
            dist = min_dot.copy()
            dist[chosen] = 2.0
            # Keep sub-seeds local to the primary's cap; far points would just
            # recreate a second convex plate.
            dist[min_dot < cos_cap] = 2.0
            nxt = int(np.argmin(dist))
            if min_dot[nxt] <= cos_cap or nxt in used:
                break
            chosen.append(nxt)
            used.add(nxt)
            min_dot = np.maximum(min_dot, xyz @ xyz[nxt])
        for cid in chosen:
            out_seeds.append(cid)
            out_ids.append(pid)
    return out_seeds, out_ids


def _euler_velocity_cm_yr(plate: TectonicPlate, pos: np.ndarray, radius_km: float) -> np.ndarray:
    """Surface velocity (cm/yr) of a plate at a unit-sphere position."""
    ep = plate.euler_pole
    axis = np.array([ep.x, ep.y, ep.z], dtype=np.float64)
    return np.cross(axis, pos) * float(ep.omega_rad_yr) * float(radius_km) * 1e5


def _carve_rift_margins(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    plates: list[TectonicPlate],
    config: TerrainPipelineConfig,
) -> int:
    """Make divergent continental margins conjugate by stretching the margin.

    A passive margin pair (South America/Africa) is the two halves of one
    rift: the continent-ocean boundaries on either side of the widening ocean
    share the same along-strike position.  For every divergent boundary
    between two continental plates this pass measures the current coast
    distance on each side, takes the more seaward coast as the shared
    pre-rift line, and stretches the less advanced side back to it.  The
    continent-ocean boundary is the ``h = h_c`` isocontour of a stretching
    profile ``h = h0 / beta``; only existing continental crust is thinned, so
    the pass can never paint a strip of new land or cut an inland sea between
    the coast and the boundary.  Closing the ocean therefore fits the two
    margins together.  The craton interior outside the stretched band is left
    alone.

    Returns the number of cells whose crust type changed.
    """
    if not config.crust_rift_margins:
        return 0
    from scipy.spatial import cKDTree

    from .noise_kernels import fbm_on_points

    n = mesh.num_cells
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)
    hop_km = float(np.sqrt(4.0 * np.pi * float(config.radius_km) ** 2 / n))
    max_km = max(200.0, float(config.crust_rift_max_km))
    h0_km = max(10.0, float(config.crust_rift_thickness_km))
    h_c_km = min(max(2.0, float(config.crust_rift_cob_thickness_km)), h0_km - 1.0)
    beta_c = h0_km / h_c_km
    taper_km = max(50.0, float(config.crust_rift_taper_km))
    max_coast_km = max(50.0, float(config.crust_rift_max_coast_km))
    max_asymmetry_km = max(0.0, float(config.crust_rift_max_asymmetry_km))
    max_beta = max(beta_c + 0.1, float(config.crust_rift_max_beta))
    amplitude_km = max(0.0, float(config.crust_rift_noise_km))
    scale_km = max(50.0, float(config.crust_rift_noise_scale_km))
    if amplitude_km > 0.0:
        noise = fbm_on_points(
            xyz[:, 0],
            xyz[:, 1],
            xyz[:, 2],
            config.seed + 13200,
            octaves=3,
            lacunarity=2.0,
            persistence=0.5,
            base_freq=2.0 * math.pi * float(config.radius_km) / scale_km,
        )
    else:
        noise = np.zeros(n, dtype=np.float64)
    continental = np.array([c.crust_type == "continental" for c in mesh.cells])
    cell_area = np.array([float(c.area_km2) for c in mesh.cells], dtype=np.float64)
    by_plate: dict[str, list[int]] = {}
    for cid, pid in cell_plate_map.items():
        by_plate.setdefault(pid, []).append(cid)
    sums: dict[str, np.ndarray] = {}
    for pid, cids in by_plate.items():
        sums[pid] = xyz[np.asarray(cids, dtype=np.int64)].sum(axis=0)
    centroids = {pid: sums[pid] / (float(np.linalg.norm(sums[pid])) or 1.0) for pid in sums}
    plate_dict = {p.id: p for p in plates}
    max_hops = max(1, int(round(max_km / hop_km)))
    changed = 0
    margins = 0
    skipped_far = 0
    skipped_asym = 0
    skipped_cap = 0
    capped_pairs = 0
    total_lost_km2 = 0.0
    processed: set[tuple[str, str]] = set()
    for key, cells in _pair_boundary_segments(mesh, cell_plate_map):
        if key in processed:
            continue
        processed.add(key)
        if len(cells) * hop_km / 2.0 < 1500.0:
            continue
        pa_id, pb_id = key
        pa = plate_dict.get(pa_id)
        pb = plate_dict.get(pb_id)
        if pa is None or pb is None or not cells:
            continue
        mid = xyz[np.asarray(cells, dtype=np.int64)].mean(axis=0)
        mid /= float(np.linalg.norm(mid)) or 1.0
        tangent = centroids[pb_id] - centroids[pa_id]
        tangent -= mid * float(np.dot(mid, tangent))
        norm_t = float(np.linalg.norm(tangent))
        if norm_t < 1e-9:
            continue
        tangent /= norm_t
        normal = np.cross(mid, tangent)
        normal /= float(np.linalg.norm(normal)) or 1.0
        if float(np.dot(normal, centroids[pb_id] - centroids[pa_id])) < 0.0:
            normal = -normal
        va = _euler_velocity_cm_yr(pa, mid, config.radius_km)
        vb = _euler_velocity_cm_yr(pb, mid, config.radius_km)
        v_n = float(np.dot(va - vb, normal))
        if v_n >= -0.3:
            continue
        frac_a = float(continental[np.asarray(by_plate[pa_id], dtype=np.int64)].mean())
        frac_b = float(continental[np.asarray(by_plate[pb_id], dtype=np.int64)].mean())
        if min(frac_a, frac_b) < 0.1:
            continue
        path = _segment_path(mesh, cells)
        if len(path) < 3:
            continue
        tree = cKDTree(xyz[np.asarray(path, dtype=np.int64)])
        sides: dict[str, tuple[dict[int, int], np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}
        for pid in (pa_id, pb_id):
            side_boundary = [c for c in cells if cell_plate_map.get(c) == pid]
            if not side_boundary:
                continue
            dist: dict[int, int] = {int(c): 0 for c in side_boundary}
            queue: deque[int] = deque(int(c) for c in side_boundary)
            while queue:
                u = queue.popleft()
                if dist[u] >= max_hops:
                    continue
                for nb in mesh.cells[u].neighbors:
                    if cell_plate_map.get(nb) == pid and nb not in dist:
                        dist[nb] = dist[u] + 1
                        queue.append(nb)
            profile: dict[int, list[float]] = {}
            for cid, hops in dist.items():
                if not continental[cid]:
                    continue
                if any(not continental[nb] for nb in mesh.cells[cid].neighbors if 0 <= nb < n):
                    idx = int(tree.query(xyz[cid])[1])
                    profile.setdefault(idx, []).append(hops * hop_km)
            if not profile:
                continue
            path_idx = np.arange(len(path), dtype=np.float64)
            profile_values = np.full(len(path), np.nan, dtype=np.float64)
            for idx, values in profile.items():
                profile_values[idx] = float(np.median(values))
            valid = np.isfinite(profile_values)
            if not bool(valid.any()):
                continue
            profile_values = np.interp(path_idx, path_idx[valid], profile_values[valid])
            window = 5
            padded = np.pad(profile_values, (window // 2, window // 2), mode="edge")
            profile_values = np.convolve(padded, np.ones(window) / window, mode="valid")
            all_ids = np.asarray(list(dist.keys()), dtype=np.int64)
            distances_km = np.asarray([dist[int(c)] for c in all_ids], dtype=np.float64) * hop_km
            _, nearest = tree.query(xyz[all_ids])
            sides[pid] = (dist, all_ids, distances_km, nearest, profile_values)
        if len(sides) < 2:
            continue
        # One shared pre-rift margin line: the more seaward of the two
        # current coasts.  The less advanced side is stretched back to it; the
        # more advanced side stays.  Taking the maximum, rather than the
        # average, means the pass only ever removes continental crust.  An
        # average would sit inland of one side and require new land to reach,
        # which is what painted the long uniform strips.
        prof_a = sides[pa_id][4]
        prof_b = sides[pb_id][4]
        shared_profile = np.maximum(prof_a, prof_b)
        window = 5
        padded = np.pad(shared_profile, (window // 2, window // 2), mode="edge")
        shared_profile = np.convolve(padded, np.ones(window) / window, mode="valid")
        asymmetry_km = float(np.median(np.abs(prof_a - prof_b)))
        if asymmetry_km > max_asymmetry_km:
            # The two "coasts" are at very different distances: one profile
            # is picking up a distant continental edge, not the other half of
            # a rift.  Forcing them onto one line would remove a huge band.
            skipped_asym += 1
            continue
        if float(np.median(shared_profile)) > max_coast_km:
            # The boundary is not a rifted margin: its "coast" is the far edge
            # of a continent interior.  Thinning a margin that wide would
            # remove a whole continent rather than shape a passive margin.
            skipped_far += 1
            continue
        noise_path = noise[np.asarray(path, dtype=np.int64)]
        pair_cids = np.asarray(by_plate[pa_id] + by_plate[pb_id], dtype=np.int64)
        pair_cont_area = float(cell_area[pair_cids][continental[pair_cids]].sum())
        pair_cap = max(0.0, float(config.crust_rift_max_loss_fraction)) * pair_cont_area
        surface_cap = max(0.0, float(config.crust_rift_max_loss_surface_fraction)) * (
            4.0 * math.pi * float(config.radius_km) ** 2
        )
        if surface_cap > 0.0:
            pair_cap = min(pair_cap, surface_cap) if pair_cap > 0.0 else surface_cap
        if pair_cap <= 0.0:
            skipped_cap += 1
            continue
        pair_lost = 0.0
        capped = False
        for pid in (pa_id, pb_id):
            _, all_ids, distances_km, nearest, old_profile = sides[pid]
            # Target COB: the shared line plus along-strike stretching noise,
            # never landward of this side's current coast (no land creation)
            # and never beyond the widest rifted margin.
            target = np.maximum(shared_profile + amplitude_km * noise_path, old_profile)
            target = np.minimum(target, max_coast_km)
            target = np.maximum(target, old_profile)
            target = np.maximum(target, 1.0)
            # Stretching profile beta(d) = 1 + (beta_edge - 1)(1 - d/W)^2
            # with crust thickness h(d) = h0 / beta(d).  beta_edge is solved
            # so that h = h_c at the target COB; inland of it the margin keeps
            # thinning for taper_km.
            width = target + taper_km
            ratio = np.clip(target / width, 0.0, 0.999)
            beta_edge = 1.0 + (beta_c - 1.0) / np.maximum((1.0 - ratio) ** 2, 1e-4)
            beta_edge = np.clip(beta_edge, 1.0, max_beta)
            local_target = target[nearest]
            local_width = width[nearest]
            local_beta = beta_edge[nearest]
            selected = distances_km < local_target
            if not bool(selected.any()):
                continue
            candidates: list[tuple[float, int, float]] = []
            for cid, distance_km, width_km, beta_km in zip(
                all_ids[selected],
                distances_km[selected],
                local_width[selected],
                local_beta[selected],
                strict=True,
            ):
                if not continental[cid]:
                    continue
                ratio_d = min(float(distance_km) / float(width_km), 1.0)
                beta = 1.0 + (float(beta_km) - 1.0) * (1.0 - ratio_d) ** 2
                thickness_km = h0_km / beta
                if thickness_km < h_c_km:
                    candidates.append((float(distance_km), int(cid), float(cell_area[cid])))
                else:
                    # Keep the stretched but still continental part of the
                    # margin consistent with the same beta profile; this is
                    # the shelf/slope substrate the terrain stage reads.
                    current = mesh.cells[cid].crust_thickness_km
                    if current is None or thickness_km < current:
                        mesh.cells[cid].crust_thickness_km = float(thickness_km)
                        _norm = float(
                            np.clip((thickness_km - h_c_km) / max(h0_km - h_c_km, 1e-9), 0.0, 1.0)
                        )
                        mesh.cells[cid].crust_density_kg_m3 = 2700.0 + 100.0 * _norm
            # Nearest-to-boundary first: if the per-pair cap binds, the margin
            # retreats only part way instead of a single pair carving a whole
            # sea out of the continent.
            candidates.sort(key=lambda item: (item[0], item[1]))
            for _, cid, area_km2 in candidates:
                if pair_lost + area_km2 > pair_cap + 1e-9:
                    capped = True
                    break
                continental[cid] = False
                mesh.cells[cid].crust_type = "oceanic"
                mesh.cells[cid].crust_thickness_km = 7.0
                mesh.cells[cid].crust_density_kg_m3 = 2900.0
                pair_lost += area_km2
                changed += 1
        if pair_lost > 0.0:
            margins += 1
            total_lost_km2 += pair_lost
        if capped:
            capped_pairs += 1
    if skipped_cap:
        logger.info(
            "  Rift margins: skipped %d pairs with a zero per-pair loss cap",
            skipped_cap,
        )
    if skipped_asym:
        logger.info(
            "  Rift margins: skipped %d pairs with coast asymmetry beyond %.0f km",
            skipped_asym,
            max_asymmetry_km,
        )
    if skipped_far:
        logger.info(
            "  Rift margins: skipped %d pairs whose shared coast is beyond %.0f km",
            skipped_far,
            max_coast_km,
        )
    if capped_pairs:
        logger.info("  Rift margins: %d pairs hit the per-pair loss cap", capped_pairs)
    if changed:
        logger.info(
            "  Rift margins: %d conjugate margins, %d crust cells changed, "
            "%.0f km² continental crust removed",
            margins,
            changed,
            total_lost_km2,
        )
    return changed


def _capture_crust(
    mesh: SurfaceGrid, mapping: dict[int, str], fields: dict[str, np.ndarray], stage: str
) -> None:
    prefix = f"plates.{stage}"
    capture_source_field(
        fields,
        f"{prefix}_mask",
        np.array([cell.crust_type == "continental" for cell in mesh.cells]),
    )
    capture_source_field(
        fields, f"{prefix}_plate_id", np.array([mapping.get(cell.id, "") for cell in mesh.cells])
    )
    capture_source_field(
        fields,
        f"{prefix}_thickness_km",
        np.array([cell.crust_thickness_km for cell in mesh.cells], dtype=float),
    )


def _generate_plates_impl(
    mesh: SurfaceGrid,
    config: TerrainPipelineConfig,
    *,
    raster_bias: np.ndarray | None = None,
    fields: dict[str, np.ndarray] | None = None,
) -> tuple[list[TectonicPlate], dict[int, str]]:
    """Internal implementation — Cortial 2019 Voronoi partition."""
    rng = np.random.default_rng(config.seed + 1)

    logger.info("Generating %d tectonic plates", config.num_plates)

    from .geography import apply_geography_crust, build_geography_coast_cost

    # Geography-aligned partition (§5 方案 2): with authored geography, a
    # coastline is a plate boundary (continent ↔ ocean).  Seed each major
    # continent/ocean basin and weight the partition so plate boundaries settle
    # on continental margins instead of running through interiors.
    coast = build_geography_coast_cost(mesh, config, raster_bias=raster_bias)

    if coast is not None:
        coast_cost, field, mask = coast
        logger.info("  Step 1/5: Geography-aligned seed selection")
        seeds = select_geography_seeds(mesh, mask, field, config.num_plates)
        logger.info("  Step 2/5: Weighted Voronoi partition (coast-attracted)")
        cell_plate_map = voronoi_partition_warped(
            mesh,
            seeds,
            [f"plate_{i:03d}" for i in range(len(seeds))],
            coast_cost,
        )
    else:
        if config.plate_area_target_shares or config.plate_area_power_law > 0.0:
            # One-shot roster: recursive great-circle cuts calibrated to a
            # target area distribution (major and minor plates generated
            # together).
            logger.info(
                "  Step 1-2/5: Weighted plate roster (%d plates, %s)",
                config.num_plates,
                "empirical shares"
                if config.plate_area_target_shares
                else f"power law {config.plate_area_power_law:.2f}",
            )
            cell_plate_map = generate_plate_roster(mesh, config, rng)
        else:
            # 1. Seed selection
            logger.info("  Step 1/5: Selecting plate seeds")
            seeds = select_plate_seeds(
                mesh,
                config.num_plates,
                rng,
                config.plate_size_factor_min,
                config.plate_size_factor_max,
            )

            # 2. Spherical Voronoi partition (Cortial 2019 §3).  Multiple nearby
            #    sub-seeds let a plate be a union of Voronoi cells (concave outline).
            sub_seeds, sub_ids = _expand_plate_seeds(mesh, seeds, config.plate_subseeds)
            logger.info(
                "  Step 2/5: Spherical Voronoi partition (%d plates, %d seeds)",
                len(seeds),
                len(sub_seeds),
            )
            cell_plate_map = _voronoi_partition(mesh, sub_seeds, plate_ids=sub_ids)

    # 3. Boundary smoothing (Cortial 2019 "noise-warped geodetic distance")
    logger.info("  Step 3/5: Boundary smoothing (strength=%.2f)", config.boundary_noise)
    _relax_boundaries(mesh, cell_plate_map, config.boundary_noise, rng)

    # Log plate size distribution
    plate_sizes = sorted(Counter(cell_plate_map.values()).values(), reverse=True)
    logger.info(
        "  Plate sizes (cells): %s",
        ", ".join(f"{s:4d}" for s in plate_sizes),
    )

    # 4. Crust types
    kinematics: CrustKinematics | None = None
    if coast is not None:
        # Authored geography: assign crust from the land-bias field via a
        # global threshold (realizes named continents/oceans).  The plate
        # partition above is already aligned to the coast; only crust is set.
        logger.info("  Step 4/5: Assigning crust types (authored geography)")
        apply_geography_crust(mesh, config, raster_bias=raster_bias)
    else:
        if config.crust_kinematic_inference:
            logger.info("  Step 4/5: Inferring crust types from plate kinematics")
            kinematics = infer_crust_kinematics(
                mesh,
                cell_plate_map,
                config,
                np.random.default_rng(config.seed + 5100),
            )
        else:
            logger.info("  Step 4/5: Assigning crust types")
        provisional_types: dict[int, str] = {}
        if kinematics is not None and kinematics.omega_fit:
            provisional_types = provisional_boundary_types(
                mesh, cell_plate_map, kinematics.omega_fit
            )
        assign_crust_types(
            mesh,
            cell_plate_map,
            rng,
            config.continental_fraction_min,
            config.continental_fraction_max,
            config.lat_bias,
            config.crust_noise_freq_scale,
            config.continent_seeding_enabled,
            config.continent_count,
            config.continent_sampling,
            config.crust_microcontinent_sampling,
            config.continent_size_variety,
            config.continent_seed_jitter,
            config.continent_seed_weight,
            config.continent_coast_warp,
            config.continent_coast_warp_freq,
            kinematics=kinematics,
            plate_quota=config.crust_plate_quota,
            connected_per_plate=bool(config.crust_connected_per_plate),
            coast_detail_amplitude=config.continent_coast_detail_amplitude,
            coast_detail_scale_km=config.continent_coast_detail_scale_km,
            thickness_field=bool(config.crust_thickness_field_enabled),
            shelf_budget_fraction=config.crust_shelf_budget_fraction,
            provisional_boundary_types=provisional_types,
            provisional_divergent_avoid=config.crust_boundary_divergent_avoid,
            provisional_convergent_bonus=config.crust_boundary_convergent_bonus,
            provisional_influence_km=config.crust_boundary_influence_km,
            nucleus_peak_thickness_km=config.crust_nucleus_peak_thickness_km,
            nucleus_min_thickness_km=config.crust_nucleus_min_thickness_km,
            nucleus_harmonics=config.crust_nucleus_harmonics,
            nucleus_mid_harmonic_gain=config.crust_nucleus_mid_harmonic_gain,
            nucleus_clip_bay_strength=config.crust_nucleus_clip_bay_strength,
            nucleus_local_warp_amplitude=config.crust_nucleus_local_warp_amplitude,
            nucleus_local_warp_scale_factor=config.crust_nucleus_local_warp_scale_factor,
            nucleus_harmonic_floor=config.crust_nucleus_harmonic_floor,
            nucleus_subcore_count=config.crust_nucleus_subcore_count,
            nucleus_subcore_strength=config.crust_nucleus_subcore_strength,
            nucleus_subcore_radius=config.crust_nucleus_subcore_radius,
            nucleus_satellite_count=config.crust_nucleus_satellite_count,
            nucleus_satellite_min=config.crust_nucleus_satellite_min,
            nucleus_satellite_max=config.crust_nucleus_satellite_max,
            nucleus_satellite_strength_min=config.crust_nucleus_satellite_strength_min,
            nucleus_satellite_strength_max=config.crust_nucleus_satellite_strength_max,
            nucleus_satellite_radius=config.crust_nucleus_satellite_radius,
            nucleus_satellite_offset=config.crust_nucleus_satellite_offset,
            microcontinent_min=config.crust_microcontinent_min,
            microcontinent_max=config.crust_microcontinent_max,
            microcontinent_area_min=config.crust_microcontinent_area_min,
            microcontinent_area_max=config.crust_microcontinent_area_max,
            nucleus_elongation=config.crust_nucleus_elongation,
            nucleus_radius_factor=config.crust_nucleus_radius_factor,
            nucleus_aspect_min=config.crust_nucleus_aspect_min,
            nucleus_aspect_max=config.crust_nucleus_aspect_max,
            nucleus_warp_angle=config.crust_nucleus_warp_angle,
            nucleus_warp_radial=config.crust_nucleus_warp_radial,
            nucleus_profile_power=config.crust_nucleus_profile_power,
            nucleus_edge_warp=config.crust_nucleus_edge_warp,
            nucleus_edge_warp_scale_km=config.crust_nucleus_edge_warp_scale_km,
            nucleus_coast_meander=config.crust_nucleus_coast_meander,
            nucleus_coast_meander_scale_km=config.crust_nucleus_coast_meander_scale_km,
            fields=fields,
        )
        if fields is not None:
            _capture_crust(mesh, cell_plate_map, fields, "assigned")
        if config.plate_passive_margin_width_km > 0.0:
            cell_plate_map, _mar = _create_passive_margin_buffers(
                mesh,
                cell_plate_map,
                provisional_types,
                float(config.plate_passive_margin_width_km),
                float(config.radius_km),
            )
        if config.plate_core_protection_thickness_km > 0.0:
            cell_plate_map, cores, protected = _protect_thick_crust_cores(
                mesh,
                cell_plate_map,
                float(config.plate_core_protection_thickness_km),
            )
            if protected:
                logger.info(
                    "  Plate cores: protected %d thick components, %d cells reassigned",
                    cores,
                    protected,
                )
        if config.continent_plate_coherence:
            cell_plate_map, groups, changed = _cohere_plates_to_continents(
                mesh,
                cell_plate_map,
                float(config.continent_plate_group_min_area_fraction),
                max_plates_per_group=int(config.continent_plate_max_per_group),
                min_plate_share_fraction=float(config.continent_plate_min_share_fraction),
                max_rift_thickness_km=float(config.continent_rift_max_thickness_km),
            )
            if changed:
                logger.info(
                    "  Continent coherence: %d groups, %d cells welded to their dominant plate",
                    groups,
                    changed,
                )
            # The multi-plate coherence pass may reassign core cells while it
            # routes dropped plates to the nearest retained one.  Protect the
            # cores once more after that routing so no retained boundary can
            # end up cutting a craton.
            if config.plate_core_protection_thickness_km > 0.0:
                cell_plate_map, cores, protected = _protect_thick_crust_cores(
                    mesh,
                    cell_plate_map,
                    float(config.plate_core_protection_thickness_km),
                )
                if protected:
                    logger.info(
                        "  Plate cores: re-protected %d components, %d cells reassigned",
                        cores,
                        protected,
                    )
            cell_plate_map, stranded = _merge_disconnected_components(mesh, cell_plate_map)
            if stranded:
                logger.info("  Continent coherence: merged %d stranded fragments", stranded)

    if config.plate_micro_restore and coast is None:
        cell_plate_map, _restored = _restore_ocean_microplates(
            mesh,
            cell_plate_map,
            int(config.num_plates),
            target_fraction=float(config.plate_micro_restore_fraction),
            spacing_km=float(config.plate_micro_restore_spacing_km),
            radius_km=float(config.radius_km),
            seed=int(config.seed),
            target_aspect=float(config.plate_micro_restore_aspect),
        )
    if coast is None and config.plate_micro_min_aspect > 1.0:
        cell_plate_map, _round_removed = _merge_round_microplates(
            mesh,
            cell_plate_map,
            float(config.plate_micro_min_aspect),
        )
    if fields is not None:
        _capture_crust(mesh, cell_plate_map, fields, "before_cleanup")
    if coast is None and config.continent_min_area_fraction > 0.0:
        removed_fragments = _cleanup_small_continental_fragments(
            mesh, float(config.continent_min_area_fraction)
        )
        if removed_fragments:
            logger.info(
                "  Continent cleanup: removed %d fragments below %.2f%%",
                removed_fragments,
                100.0 * config.continent_min_area_fraction,
            )

    # 5. Euler poles
    logger.info("  Step 5/5: Assigning Euler poles")
    toroidal_amp = semi_derived_convection_amp(mesh, cell_plate_map, config)
    logger.info(
        "  Toroidal amplitude: %.3f (boundary density and internal heating)",
        toroidal_amp,
    )
    plates = assign_euler_poles(
        mesh,
        cell_plate_map,
        config,
        rng,
        toroidal_amp=toroidal_amp,
        omega_fit=kinematics.omega_fit if kinematics is not None else None,
    )
    if fields is not None:
        _capture_crust(mesh, cell_plate_map, fields, "before_rift")
    if config.crust_rift_margins:
        _carve_rift_margins(mesh, cell_plate_map, plates, config)
    if fields is not None:
        _capture_crust(mesh, cell_plate_map, fields, "after_rift")

    for plate in plates:
        n_cont = sum(1 for c in plate.cell_ids if mesh.cells[c].crust_type == "continental")
        logger.info(
            "  %s: %d cells (%d continental, %d oceanic), type=%s, speed=%.1f cm/yr",
            plate.id,
            len(plate.cell_ids),
            n_cont,
            len(plate.cell_ids) - n_cont,
            plate.type.value,
            plate.euler_pole.omega_rad_yr * config.radius_km * 1e5,
        )
    from .boundary_network import extract_boundary_network

    network = extract_boundary_network(mesh, cell_plate_map)
    logger.info(
        "  Boundary network: %d pairs, %d segments, %d junctions, "
        "median %.0f km, longest %.0f km, >1500 km %d",
        network.pair_count,
        len(network.segments),
        network.junction_cells,
        network.median_segment_km,
        network.longest_segment_km,
        network.segments_over_1500_km,
    )

    return plates, cell_plate_map
