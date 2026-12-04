"""Density-seeded watershed, RAG merging, and topology cleanup."""

from __future__ import annotations

import heapq as hq
from collections import Counter, defaultdict

import numpy as np

from .._partition_kernels import warped_voronoi
from .mesh import boundary_mask
from .types import PlateMesh, SegmentationParams, SegmentationResult


def _edge_length(mesh: PlateMesh, i: int, j: int) -> float:
    dot = float(np.dot(mesh.xyz[i], mesh.xyz[j]))
    return 6371.0 * float(np.arccos(np.clip(dot, -1.0, 1.0)))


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


def _boundary_loops(mesh: PlateMesh, labels: np.ndarray, pid: int, ids: list[int]) -> int:
    bset: set[int] = set()
    for c in ids:
        for nb in _neighbors(mesh, c):
            if int(labels[nb]) != pid:
                bset.add(c)
                break
    if not bset:
        return 0
    seen: set[int] = set()
    loops = 0
    for start in bset:
        if start in seen:
            continue
        loops += 1
        seen.add(start)
        stack = [start]
        while stack:
            u = stack.pop()
            for nb in _neighbors(mesh, u):
                v = int(nb)
                if v in bset and v not in seen:
                    seen.add(v)
                    stack.append(v)
    return loops


def _merge_single_neighbour(mesh: PlateMesh, labels: np.ndarray, area: np.ndarray) -> np.ndarray:
    labels = labels.astype(np.int32, copy=True)
    total_area = float(area.sum())
    while True:
        neigh: dict[int, Counter[int]] = {}
        for i in range(mesh.num_cells):
            li = int(labels[i])
            for nb in _neighbors(mesh, i):
                lj = int(labels[nb])
                if lj != li:
                    neigh.setdefault(li, Counter())[lj] += 1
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
        changed = False
        groups = _plate_groups(labels)
        for pid, ids in list(groups.items()):
            comps = _components_within(mesh, ids)
            if len(comps) > 1:
                comps.sort(key=lambda m: -float(area[m].sum()))
                for comp in comps[1:]:
                    cnt: Counter[int] = Counter()
                    for c in comp:
                        for nb in _neighbors(mesh, c):
                            v = int(labels[nb])
                            if v != pid:
                                cnt[v] += 1
                    if cnt:
                        labels[np.asarray(comp, dtype=np.int64)] = cnt.most_common(1)[0][0]
                        changed = True
                break
        if changed:
            continue

        groups = _plate_groups(labels)
        for pid, ids in list(groups.items()):
            cnt = Counter()
            for c in ids:
                for nb in _neighbors(mesh, c):
                    v = int(labels[nb])
                    if v != pid:
                        cnt[v] += 1
            if len(cnt) == 1:
                labels[np.asarray(ids, dtype=np.int64)] = cnt.most_common(1)[0][0]
                changed = True
                break
        if changed:
            continue

        groups = _plate_groups(labels)
        for pid, ids in groups.items():
            if _boundary_loops(mesh, labels, pid, ids) > 1:
                cnt = Counter()
                for c in ids:
                    for nb in _neighbors(mesh, c):
                        v = int(labels[nb])
                        if v != pid:
                            cnt[v] += 1
                if cnt:
                    cand = min(cnt, key=lambda q: float(area[labels == q].sum()))
                    labels[labels == cand] = pid
                    changed = True
                    break
        if not changed:
            return labels
    return labels


def _smooth_labels(mesh: PlateMesh, labels: np.ndarray, passes: int) -> np.ndarray:
    labels = labels.astype(np.int32, copy=True)
    for _ in range(passes):
        boundary: set[int] = set()
        for i in range(mesh.num_cells):
            for nb in _neighbors(mesh, i):
                if int(labels[nb]) != int(labels[i]):
                    boundary.add(i)
                    break
        changed = 0
        for c in boundary:
            old = int(labels[c])
            nbs = _neighbors(mesh, c)
            counts: Counter[int] = Counter(int(labels[nb]) for nb in nbs)
            old_len = sum(_edge_length(mesh, c, int(nb)) for nb in nbs if int(labels[nb]) != old)
            for new, _ in counts.most_common():
                if new == old:
                    continue
                new_len = sum(
                    _edge_length(mesh, c, int(nb)) for nb in nbs if int(labels[nb]) != new
                )
                if new_len + 1e-6 < old_len:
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
    dist = np.full(mesh.num_cells, np.inf)
    heap: list[tuple[float, int]] = []
    for i in np.flatnonzero(high):
        dist[i] = 0.0
        heap.append((0.0, int(i)))
    hq.heapify(heap)
    while heap:
        d, u = hq.heappop(heap)
        if d > dist[u]:
            continue
        for nb in _neighbors(mesh, u):
            v = int(nb)
            nd = d + _edge_length(mesh, u, v)
            if nd < dist[v]:
                dist[v] = nd
                hq.heappush(heap, (nd, v))
    return dist


def _basin_seeds(mesh: PlateMesh, field: np.ndarray, params: SegmentationParams) -> list[int]:
    count = min(int(params.init_regions), mesh.num_cells)
    dist = _lineament_distance(mesh, field)
    local_max = np.ones(mesh.num_cells, dtype=bool)
    for i in range(mesh.num_cells):
        for nb in _neighbors(mesh, i):
            if dist[int(nb)] > dist[i]:
                local_max[i] = False
                break
    cutoff = np.percentile(dist, 40)
    candidates = np.flatnonzero(local_max & (dist > cutoff))
    candidates = candidates[np.argsort(dist[candidates])[::-1]]

    local = np.empty(mesh.num_cells, dtype=float)
    for i in range(mesh.num_cells):
        vals = [field[i]]
        vals.extend(float(field[nb]) for nb in _neighbors(mesh, i))
        local[i] = float(np.mean(vals))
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
            sep = np.cos(np.deg2rad(rr / 6371.0 * 180.0 / np.pi))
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
            nxt = int(np.argmin(min_dot))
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
        for nb in _neighbors(mesh, i):
            j = int(nb)
            if i >= j:
                continue
            a, b = int(initial[i]), int(initial[j])
            if a == b:
                continue
            length = _edge_length(mesh, i, j)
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

    def current_labels() -> np.ndarray:
        roots = [find(i) for i in range(seed_count)]
        compact: dict[int, int] = {}
        labels = np.zeros(mesh.num_cells, dtype=np.int32)
        for cid in range(mesh.num_cells):
            root = roots[initial[cid]]
            if root not in compact:
                compact[root] = len(compact)
            labels[cid] = compact[root]
        return labels

    region_count = seed_count
    stop_labels: np.ndarray | None = None
    stop_k = region_count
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
        if conf_now >= params.stop_confidence:
            stop_labels = current_labels()
            stop_k = region_count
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

    if stop_labels is None:
        stop_labels = current_labels()
        stop_k = region_count

    labels = _merge_single_neighbour(mesh, stop_labels, area)
    labels = _topology_cleanup(mesh, labels, area)
    labels = _smooth_labels(mesh, labels, params.smooth_passes)
    labels = _topology_cleanup(mesh, labels, area)
    labels = _encode_dense(labels)
    boundary = boundary_mask(mesh, labels)

    groups = _plate_groups(labels)
    compactness: list[float] = []
    multi_component = 0
    multi_loop = 0
    for pid, ids in groups.items():
        comps = _components_within(mesh, ids)
        loops = _boundary_loops(mesh, labels, pid, ids)
        if len(comps) > 1:
            multi_component += 1
        if loops > 1:
            multi_loop += 1
        perimeter = 0.0
        id_set = set(ids)
        for c in ids:
            for nb in _neighbors(mesh, c):
                if int(nb) not in id_set:
                    perimeter += _edge_length(mesh, c, int(nb))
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
        merge_confidences=np.asarray(merge_confidences, dtype=np.float64),
        stats=stats,
    )
