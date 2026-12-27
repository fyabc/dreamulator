"""Find regional and local hubs in the inhabited settlement contact network.

Only undirected weighted modularity is needed here. Keep the graph in sparse
arrays and process one landmass at a time, including in the browser worker.
"""

from __future__ import annotations

import math
from random import Random
from typing import TYPE_CHECKING

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components, dijkstra

if TYPE_CHECKING:
    from collections.abc import Iterator

# Limit transient dense distance slabs. Never allocate a sites-by-world table.
_SLAB_BYTES = 8 << 20


def nearby_pairs(
    graph: csr_matrix, starts: np.ndarray, ends: np.ndarray, limit: float, *, max_neighbors: int
) -> Iterator[tuple[np.ndarray, np.ndarray, np.ndarray]]:
    """Shortest contacts in slabs. Ends may be separate terminal copies of starts."""
    size = max(1, _SLAB_BYTES // (8 * graph.shape[0]))
    for off in range(0, len(starts), size):
        rows = starts[off : off + size]
        distances = dijkstra(graph, indices=rows, limit=limit)[:, ends]
        if max_neighbors < len(ends):
            # Only extreme densities reach this guard. Break ties in stable ID order.
            for row in np.flatnonzero(np.isfinite(distances).sum(axis=1) > max_neighbors):
                line = distances[row]
                line[np.argsort(line, kind="stable")[max_neighbors:]] = np.inf
        i, j = np.nonzero(np.isfinite(distances))
        yield i + off, j, distances[i, j]


def _network(
    graph: csr_matrix, sites: np.ndarray, support: np.ndarray, radius: float
) -> csr_matrix:
    # Neighbouring catchments keep even the sparsest inhabited land connected.
    dist, _, owner = dijkstra(graph, indices=sites, min_only=True, return_predecessors=True)
    edges = graph.tocoo()
    u, v = edges.row, edges.col
    keep = (u < v) & (owner[u] != owner[v])
    a, b = u[keep], v[keep]
    n = graph.shape[0]
    pairs = [owner[a].astype(np.int64) * n + owner[b]]
    costs = [dist[a] + dist[b] + edges.data[keep]]
    # Budget the number of stored contacts, not the service radius. Sparse
    # worlds and ordinary CVT meshes retain every pair within the two ranges.
    for left, right, w in nearby_pairs(
        graph, sites, sites, 2 * radius, max_neighbors=max(16, 1_000_000 // len(sites))
    ):
        ok = left != right
        pairs.append(sites[left[ok]].astype(np.int64) * n + sites[right[ok]])
        costs.append(w[ok])
    p = np.concatenate(pairs)
    x, y = np.divmod(p, n)
    key = np.minimum(x, y) * n + np.maximum(x, y)
    ids, inv = np.unique(key, return_inverse=True)
    d = np.full(len(ids), np.inf)
    np.minimum.at(d, inv, np.concatenate(costs))
    a, b = np.divmod(ids, n)
    w = np.sqrt(2 * support[a] * support[b] / (support[a] + support[b])) / (1 + d / radius) ** 2
    return csr_matrix((np.tile(w, 2), (np.r_[a, b], np.r_[b, a])), shape=(n, n))


def _move(
    rows: list[dict[int, float]], degrees: list[float], resolution: float, rng: Random
) -> list[int]:
    """Local Louvain moves. Degrees include internal edges after contraction."""
    order = list(range(len(rows)))
    rng.shuffle(order)
    labels = list(range(len(rows)))
    volume = degrees.copy()
    factor = resolution / sum(volume)
    changed = True
    while changed:
        changed = False
        for u in order:
            old = labels[u]
            volume[old] -= degrees[u]
            affinity: dict[int, float] = {}
            for v, w in rows[u].items():
                c = labels[v]
                affinity[c] = affinity.get(c, 0.0) + w
            scale = factor * degrees[u]
            best = affinity.get(old, 0.0) - scale * volume[old]
            target = old
            for c, w in affinity.items():
                score = w - scale * volume[c]
                if score > best:
                    best, target = score, c
            volume[target] += degrees[u]
            if old != target:
                labels[u] = target
                changed = True
    return labels


def _communities(
    net: csr_matrix, members: np.ndarray, seed: int, resolution: float
) -> list[np.ndarray]:
    if len(members) < 2:
        return [members]
    # The shuffled sweep starts from the integer land-index set of the
    # induced subgraph. It never depends on input settlement record order.
    ids = np.array(list(set(members.tolist())))
    matrix = net[ids][:, ids]
    degrees = matrix.sum(axis=1).A1.tolist()
    rows = [
        dict(zip(matrix.indices[i:j].tolist(), matrix.data[i:j].tolist(), strict=True))
        for i, j in zip(matrix.indptr[:-1], matrix.indptr[1:], strict=True)
    ]
    owners = np.arange(len(ids))
    rng = Random(seed)
    while len(rows) > 1:
        labels = _move(rows, degrees, resolution, rng)
        active, mapping = np.unique(labels, return_inverse=True)
        if len(active) == len(rows):
            break
        owners = mapping[owners]
        grouped: list[dict[int, float]] = [{} for _ in active]
        weights = [0.0] * len(active)
        dest = mapping.tolist()
        for u, links in enumerate(rows):
            a = dest[u]
            weights[a] += degrees[u]
            for v, w in links.items():
                b = dest[v]
                if v > u and a != b:
                    grouped[a][b] = grouped[b][a] = grouped[a].get(b, 0.0) + w
        rows, degrees = grouped, weights
    return [np.sort(ids[owners == k]) for k in range(len(rows))]


def find_centers(
    graph: csr_matrix,
    sites: np.ndarray,
    support: np.ndarray,
    radius: float,
    seed: int,
    borrowed: dict[int, int],
) -> tuple[np.ndarray, np.ndarray]:
    """Select a hub per community, then subcommunities within it."""
    net = _network(graph, sites, support, radius)
    volume = net.sum(axis=1).A1
    total = volume.sum()
    _, labels = connected_components(net[sites][:, sites], directed=False)
    roots: list[int] = []
    local: list[int] = []

    def hub(group: np.ndarray) -> int:
        if len(group) == 1:
            return int(group[0])
        degree = net[group][:, group].sum(axis=1).A1
        return int(group[np.lexsort((group, -support[group], -degree))[0]])

    for part in np.unique(labels):
        members = sites[labels == part]
        # Geometric mean of component and world volumes in the null model.
        resolution = math.sqrt(volume[members].sum() / total) if total else 1.0
        for group in _communities(net, members, seed, resolution):
            anchors = sorted(borrowed.keys() & set(group.tolist()))
            if anchors:
                roots.extend(anchors)
                local.extend(anchors)
                continue
            root = hub(group)
            roots.append(root)
            local.append(root)
            for sub in _communities(net, group, seed, 1.0):
                if root not in sub:
                    local.append(hub(sub))
    return np.array(sorted(roots)), np.array(sorted(local))
