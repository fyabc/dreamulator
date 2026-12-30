"""Density-seeded watershed, RAG merging, and topology cleanup."""

from __future__ import annotations

import heapq as hq
from collections import Counter, defaultdict

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components, dijkstra

from .._partition_kernels import warped_voronoi
from .mesh import boundary_mask
from .types import MergeHistory, PlateMesh, SegmentationParams, SegmentationResult


def _neighbors(mesh: PlateMesh, i: int) -> np.ndarray:
    return mesh.neighbors[mesh.offsets[i] : mesh.offsets[i + 1]]


def _plate_groups(labels: np.ndarray) -> dict[int, list[int]]:
    groups: dict[int, list[int]] = defaultdict(list)
    for i, p in enumerate(labels.tolist()):
        groups[int(p)].append(i)
    return groups


def _components_within(mesh: PlateMesh, ids: list[int]) -> list[list[int]]:
    allowed = set(ids)
    seen: set[int] = set()
    comps: list[list[int]] = []
    for start in ids:
        if start in seen:
            continue
        stack = [start]
        seen.add(start)
        comp: list[int] = []
        while stack:
            u = stack.pop()
            comp.append(u)
            for nb in _neighbors(mesh, u):
                v = int(nb)
                if v in allowed and v not in seen:
                    seen.add(v)
                    stack.append(v)
        comps.append(comp)
    return comps


def _boundary_components(mesh: PlateMesh, labels: np.ndarray) -> np.ndarray:
    """Follow actual edges, including across seams and staircase diagonals.

    Boundary *cells* on a square grid may only touch at a corner, even when
    their boundary segments form a single loop. Key each endpoint by plate
    so that interfaces meeting at a triple junction stay distinct.
    """
    from ..material_grid import edge_vertices

    assert mesh.regions is not None
    cells, sides = np.nonzero(labels[:, None] != labels[mesh.neighbors.reshape(-1, 4)])
    count = int(labels.max()) + 1
    if not cells.size:
        return np.zeros(count, dtype=np.int64)
    first, second = edge_vertices(mesh.regions, cells, sides)
    stride = mesh.num_cells + 2
    keys = labels[cells].astype(np.int64) * stride + np.stack((first, second))
    nodes, inverse = np.unique(keys, return_inverse=True)
    edges = inverse.reshape(2, -1)
    graph = csr_matrix(
        (np.ones(len(cells), bool), (edges[0], edges[1])), shape=(len(nodes), len(nodes))
    )
    _, component = connected_components(graph, directed=False)
    _, starts = np.unique(component, return_index=True)
    return np.bincount(nodes[starts] // stride, minlength=count)


def _component_counts(
    mesh: PlateMesh, labels: np.ndarray, boundary: np.ndarray | None = None
) -> np.ndarray:
    """Count connected components per plate on the full or boundary-only subgraph."""
    if boundary is not None and mesh.regions is not None:
        return _boundary_components(mesh, labels)
    keep = labels[mesh.sources] == labels[mesh.neighbors]
    if boundary is not None:
        keep &= boundary[mesh.sources] & boundary[mesh.neighbors]
    graph = csr_matrix(
        (keep, mesh.neighbors, mesh.offsets), shape=(mesh.num_cells, mesh.num_cells), copy=True
    )
    graph.eliminate_zeros()
    _, component = connected_components(graph, directed=False)
    indices = np.arange(mesh.num_cells, dtype=np.int32)
    if boundary is not None:
        indices = indices[boundary]
    # Each component contains cells of exactly one plate.
    _, first = np.unique(component[indices], return_index=True)
    return np.bincount(labels[indices[first]], minlength=int(labels.max()) + 1)


def _contacts(mesh: PlateMesh, labels: np.ndarray) -> dict[int, Counter[int]]:
    # Preserve cell and neighbour order for ties in Counter.most_common().
    a, b = labels[mesh.sources], labels[mesh.neighbors]
    different = a != b
    neighbours: dict[int, Counter[int]] = defaultdict(Counter)
    for left, right in zip(a[different].tolist(), b[different].tolist(), strict=True):
        neighbours[left][right] += 1
    return neighbours


def _merge_single_neighbour(mesh: PlateMesh, labels: np.ndarray, area: np.ndarray) -> np.ndarray:
    labels = labels.astype(np.int32, copy=True)
    total_area = float(area.sum())
    while True:
        neigh = _contacts(mesh, labels)
        changes: dict[int, int] = {}
        for p, cnt in neigh.items():
            ids = np.flatnonzero(labels == p)
            if ids.size == 0:
                continue
            if len(cnt) == 1 or float(area[ids].sum()) / total_area < 0.0005:
                changes[p] = int(cnt.most_common(1)[0][0])
        if not changes:
            return labels
        for p, target in changes.items():
            labels[labels == p] = target


def _topology_cleanup(mesh: PlateMesh, labels: np.ndarray, area: np.ndarray) -> np.ndarray:
    labels = labels.astype(np.int32, copy=True)
    for _ in range(30):
        unique, first = np.unique(labels, return_index=True)
        order = unique[np.argsort(first)].tolist()
        components = _component_counts(mesh, labels)
        split = next((p for p in order if components[p] > 1), None)
        if split is not None:
            # Only split plates need the original DFS order for contact ties.
            comps = _components_within(mesh, np.flatnonzero(labels == split).tolist())
            comps.sort(key=lambda m: -float(area[m].sum()))
            for comp in comps[1:]:
                counts = Counter(
                    int(labels[nb])
                    for c in comp
                    for nb in _neighbors(mesh, c)
                    if labels[nb] != split
                )
                if counts:
                    labels[comp] = counts.most_common(1)[0][0]
            continue

        contacts = _contacts(mesh, labels)
        single = next((p for p in order if len(contacts[p]) == 1), None)
        if single is not None:
            labels[labels == single] = next(iter(contacts[single]))
            continue

        loops = _component_counts(mesh, labels, boundary_mask(mesh, labels))
        ring = next((p for p in order if loops[p] > 1 and contacts[p]), None)
        if ring is None:
            break
        smallest = min(contacts[ring], key=lambda q: float(area[labels == q].sum()))
        labels[labels == smallest] = ring
    return labels


def _smooth_labels(mesh: PlateMesh, labels: np.ndarray, passes: int) -> np.ndarray:
    labels = labels.astype(np.int32, copy=True)
    for _ in range(passes):
        boundary = set(np.flatnonzero(boundary_mask(mesh, labels)).tolist())
        changed = 0
        for c in boundary:
            old = int(labels[c])
            nbs = _neighbors(mesh, c)
            counts: Counter[int] = Counter(int(labels[nb]) for nb in nbs)
            lengths = mesh.distances_km[mesh.offsets[c] : mesh.offsets[c + 1]]
            by_plate: dict[int, float] = defaultdict(float)
            for nb, length in zip(nbs, lengths, strict=True):
                by_plate[int(labels[nb])] += float(length)
            for new, _ in counts.most_common():
                if new == old:
                    continue
                if by_plate[new] > by_plate[old] + 1e-6:
                    labels[c] = new
                    changed += 1
                    break
        if not changed:
            break
    return labels


def _lineament_distance(mesh: PlateMesh, field: np.ndarray) -> np.ndarray:
    positive = field[field > 0]
    if positive.size == 0:
        return np.full(mesh.num_cells, np.inf)
    high = field >= np.percentile(positive, 80)
    graph = csr_matrix(
        (mesh.distances_km, mesh.neighbors, mesh.offsets),
        shape=(mesh.num_cells, mesh.num_cells),
    )
    return np.asarray(dijkstra(graph, indices=np.flatnonzero(high), min_only=True))


def _basin_seeds(mesh: PlateMesh, field: np.ndarray, params: SegmentationParams) -> list[int]:
    count = min(int(params.init_regions), mesh.num_cells)
    dist = _lineament_distance(mesh, field)
    local_max = np.logical_and.reduceat(
        dist[mesh.neighbors] <= dist[mesh.sources], mesh.offsets[:-1]
    )
    cutoff = np.percentile(dist, 40)
    candidates = np.flatnonzero(local_max & (dist > cutoff))
    # Symmetric cube faces give exact ties. Break them by cell ID on both
    # native NumPy and WebAssembly, not by the platform sorting kernel.
    candidates = candidates[np.argsort(-dist[candidates], kind="stable")]

    local = (field + np.add.reduceat(field[mesh.neighbors], mesh.offsets[:-1])) / (
        np.diff(mesh.offsets) + 1
    )
    lo, hi = np.percentile(local, 5), np.percentile(local, 95)
    complexity = np.clip((local - lo) / max(hi - lo, 1e-9), 0.0, 1.0)
    radius = params.seed_min_km + params.seed_span_km * (1.0 - complexity)

    seeds: list[int] = []
    seed_arr = np.empty(0, dtype=np.int64)
    for c in candidates:
        if seed_arr.size == 0:
            ok = True
        else:
            rr = np.maximum(radius[c], radius[seed_arr])
            sep = np.cos(rr / mesh.radius_km)
            ok = bool(np.all(mesh.xyz[c] @ mesh.xyz[seed_arr].T < sep))
        if ok:
            seeds.append(int(c))
            seed_arr = np.append(seed_arr, c)
            if len(seeds) >= count:
                break
    if len(seeds) < count:
        min_dot = np.full(mesh.num_cells, -1.0)
        for s in seeds:
            min_dot = np.maximum(min_dot, mesh.xyz @ mesh.xyz[s])
        while len(seeds) < count:
            # Dot products of symmetric sites differ by a few ulps with BLAS.
            nxt = int(np.argmax(min_dot <= min_dot.min() + 8 * np.finfo(float).eps))
            seeds.append(nxt)
            min_dot = np.maximum(min_dot, mesh.xyz @ mesh.xyz[nxt])
    return seeds


def _encode_dense(labels: np.ndarray) -> np.ndarray:
    unique, inverse = np.unique(labels, return_inverse=True)
    remap = np.zeros(int(unique.max()) + 1, dtype=np.int32)
    remap[unique.astype(np.int64)] = np.arange(len(unique), dtype=np.int32)
    return remap[labels.astype(np.int64)]


def segment_plates(
    field: np.ndarray,
    mesh: PlateMesh,
    params: SegmentationParams | None = None,
    *,
    keep_history: bool = False,
) -> SegmentationResult:
    if params is None:
        params = SegmentationParams()
    field = np.asarray(field, dtype=np.float64)
    if field.shape != (mesh.num_cells,):
        raise ValueError("field must have one value per mesh cell")
    area = mesh.area_km2
    total_area = float(area.sum())

    seeds = _basin_seeds(mesh, field, params)
    seed_count = len(seeds)
    cost = np.where(field >= params.barrier_threshold, 1.0e6, 1.0)
    owner = np.full(mesh.num_cells, -1, dtype=np.int64)
    owner = warped_voronoi(
        np.asarray(seeds, dtype=np.int64),
        np.ascontiguousarray(cost, dtype=np.float64),
        np.ones(seed_count, dtype=np.float64),
        np.zeros(mesh.num_cells, dtype=np.bool_),
        owner,
        mesh.offsets.astype(np.int64, copy=False),
        mesh.neighbors.astype(np.int64, copy=False),
    )
    initial = owner.astype(np.int32)

    area_sum = np.bincount(initial, weights=area, minlength=seed_count).astype(float)
    perim = np.zeros(seed_count, dtype=float)
    pairs: dict[tuple[int, int], list[float]] = defaultdict(lambda: [0.0, 0.0, 0.0])
    for i in range(mesh.num_cells):
        for offset, nb in enumerate(_neighbors(mesh, i), start=int(mesh.offsets[i])):
            j = int(nb)
            if i >= j:
                continue
            a, b = int(initial[i]), int(initial[j])
            if a == b:
                continue
            length = mesh.distances_km[offset]
            perim[a] += length
            perim[b] += length
            strength = 0.5 * (field[i] + field[j])
            key = (a, b) if a < b else (b, a)
            pairs[key][0] += length
            pairs[key][1] += length * strength
            if max(field[i], field[j]) >= params.high_confidence:
                pairs[key][2] += length

    def pair_score(ra: int, rb: int, conf: float, shared: float) -> float:
        combined = area_sum[ra] + area_sum[rb]
        new_perim = perim[ra] + perim[rb] - 2.0 * shared
        compact = float(new_perim / (2.0 * np.sqrt(np.pi * max(combined, 1e-9))))
        return float(
            conf + params.area_weight * combined / total_area + params.compact_weight * compact
        )

    adj: dict[int, dict[int, tuple[float, float, float]]] = defaultdict(dict)
    heap: list[tuple[float, float, int, int]] = []
    for (a, b), (length, wsum, hsum) in pairs.items():
        conf = wsum / max(length, 1e-9)
        adj[a][b] = (length, wsum, hsum)
        adj[b][a] = (length, wsum, hsum)
        hq.heappush(heap, (pair_score(a, b, conf, length), conf, a, b))

    parent = list(range(seed_count))
    size = [1] * seed_count

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    joins: list[tuple[int, int]] = []
    region_count = seed_count
    automatic: int | None = None
    merge_confidences: list[float] = []
    while region_count > 1 and heap:
        score, conf, a, b = hq.heappop(heap)
        ra, rb = find(a), find(b)
        if ra == rb or rb not in adj[ra]:
            continue
        combined_share = (area_sum[ra] + area_sum[rb]) / total_area
        if combined_share > params.max_plate_share:
            continue
        length, wsum, hsum = adj[ra][rb]
        conf_now = wsum / max(length, 1e-9)
        score_now = pair_score(ra, rb, conf_now, length)
        if abs(score - score_now) > 1e-9:
            hq.heappush(heap, (score_now, conf_now, ra, rb))
            continue
        if combined_share > 0.10 and hsum / max(length, 1e-9) >= params.high_confidence_fraction:
            continue
        if automatic is None and conf_now >= params.stop_confidence:
            automatic = region_count
            if not keep_history:
                break
        if size[ra] < size[rb]:
            ra, rb = rb, ra
        del adj[ra][rb]
        del adj[rb][ra]
        for nb, (l2, w2, h2) in list(adj[rb].items()):
            if nb == ra:
                continue
            if nb in adj[ra]:
                l0, w0, h0 = adj[ra][nb]
                adj[ra][nb] = (l0 + l2, w0 + w2, h0 + h2)
                adj[nb][ra] = (l0 + l2, w0 + w2, h0 + h2)
            else:
                adj[ra][nb] = (l2, w2, h2)
                adj[nb][ra] = (l2, w2, h2)
            del adj[nb][rb]
        adj[rb].clear()
        joins.append((rb, ra))
        parent[rb] = ra
        size[ra] += size[rb]
        perim[ra] = perim[ra] + perim[rb] - 2.0 * length
        perim[rb] = 0.0
        area_sum[ra] += area_sum[rb]
        area_sum[rb] = 0.0
        region_count -= 1
        merge_confidences.append(conf_now)
        for nb, (l3, w3, _h3) in adj[ra].items():
            c3 = w3 / max(l3, 1e-9)
            hq.heappush(heap, (pair_score(ra, nb, c3, l3), c3, ra, nb))

    history = MergeHistory(
        initial,
        seed_count,
        automatic or region_count,
        tuple(joins),
        np.asarray(merge_confidences, dtype=np.float64),
    )
    result = replay_segmentation(mesh, params, history, history.automatic)
    if not keep_history:
        result.history = None
    return result


def replay_segmentation(
    mesh: PlateMesh, params: SegmentationParams, history: MergeHistory, stop_k: int
) -> SegmentationResult:
    """Reapply the same cleanup as a fresh run stopped at this merge."""
    area = mesh.area_km2
    total_area = float(area.sum())
    roots = history.preview(stop_k)
    # Keep the original first-cell order for tie breaks during cleanup.
    _, first, inverse = np.unique(roots, return_index=True, return_inverse=True)
    stop_labels = np.argsort(np.argsort(first))[inverse].astype(np.int32)
    labels = _merge_single_neighbour(mesh, stop_labels, area)
    labels = _topology_cleanup(mesh, labels, area)
    labels = _smooth_labels(mesh, labels, params.smooth_passes)
    labels = _topology_cleanup(mesh, labels, area)
    labels = _encode_dense(labels)
    boundary = boundary_mask(mesh, labels)

    groups = _plate_groups(labels)
    compactness: list[float] = []
    multi_component = int(np.count_nonzero(_component_counts(mesh, labels) > 1))
    multi_loop = int(np.count_nonzero(_component_counts(mesh, labels, boundary) > 1))
    across = labels[mesh.sources] != labels[mesh.neighbors]
    lengths = np.bincount(
        labels[mesh.sources[across]], weights=mesh.distances_km[across], minlength=len(groups)
    )
    for pid, ids in groups.items():
        perimeter = lengths[pid]
        area_km2 = float(area[ids].sum())
        if area_km2 > 0:
            compactness.append(perimeter / (2.0 * np.sqrt(np.pi * area_km2)))

    shares = sorted(
        (float(area[labels == p].sum()) / total_area for p in np.unique(labels)), reverse=True
    )
    stats: dict[str, object] = {
        "plate_count": len(groups),
        "multi_component": multi_component,
        "multi_loop": multi_loop,
        "compactness_median": float(np.median(compactness)) if compactness else 0.0,
        "compactness_max": float(np.max(compactness)) if compactness else 0.0,
        "area_top5": [round(100.0 * s, 1) for s in shares[:5]],
    }
    return SegmentationResult(
        labels=labels,
        boundary=boundary,
        stop_k=stop_k,
        merge_confidences=history.confidences[: history.seed_count - stop_k],
        history=history,
        stats=stats,
    )
