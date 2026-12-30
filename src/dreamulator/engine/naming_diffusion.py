"""Two-stage harmonic competition on a sparse land and harbour graph."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components, dijkstra, laplacian
from scipy.sparse.linalg import splu

from dreamulator.engine.habitability import P_MIN_MM
from dreamulator.engine.naming_centers import find_centers, nearby_pairs
from dreamulator.map.coast_distance import mesh_radius_km

if TYPE_CHECKING:
    from dreamulator.engine.naming_regions import LandGraph
    from dreamulator.map.models import SurfaceGrid
    from dreamulator.models.settlement import SettlementRecord

# Creative scenarios, not measurements. The range matches the long crossing
# scenario in the migration lab. A route ends at the first port it visits.
_SEA_LIMIT_KM = 800.0
_SPECIALIST_PENALTY = 0.25


@dataclass
class Passage:
    a: np.ndarray
    b: np.ndarray
    km: np.ndarray


@dataclass
class Terrain:
    land: Passage
    base: np.ndarray
    mountain: np.ndarray
    supply: np.ndarray
    exposure: np.ndarray


@dataclass
class Influence:
    origin: np.ndarray
    local: np.ndarray
    major: np.ndarray
    minor: np.ndarray
    mass: np.ndarray
    ports: np.ndarray
    # Land-only partitions for distributing word palettes.
    boundaries: tuple[np.ndarray, ...]


def _terrain(
    mesh: SurfaceGrid,
    graph: LandGraph,
    cells: list[int],
    sites: dict[int, SettlementRecord],
) -> Terrain:
    adj, lengths = graph
    rows = [mesh.cells[i] for i in cells]
    n = len(rows)
    pos = np.full(len(adj), -1, np.int32)
    pos[cells] = np.arange(n)
    a = np.repeat(np.arange(n, dtype=np.int32), [len(adj[i]) for i in cells])
    b = pos[np.fromiter((j for i in cells for j in adj[i]), np.int32)]
    km = np.fromiter((w for i in cells for w in lengths[i]), float)
    keep = a < b
    a, b, km = a[keep], b[keep], np.maximum(km[keep], 1e-6)
    z = np.array([c.elevation for c in rows], float)
    sd = np.array([c.relief_std_m or 0 for c in rows], float)
    delta = np.abs(z[a] - z[b])
    rugged = np.sqrt(delta**2 + sd[a] ** 2 + sd[b] ** 2)
    # A 90th-percentile segment adds one flat segment of resistance.
    scale = float(np.quantile(rugged, 0.9)) if len(km) else 0.0
    slope = rugged / (scale or float(rugged.max(initial=0)) or 1.0)
    dry = np.clip(
        1
        - np.array(
            [c.precipitation_mm if c.precipitation_mm is not None else P_MIN_MM for c in rows]
        )
        / P_MIN_MM,
        0,
        1,
    )
    lakes = {c.id for c in mesh.cells if c.is_lake}
    if lakes:
        for i, c in enumerate(rows):
            if dry[i] and any(v in lakes for v in c.neighbors):
                dry[i] = 0
    maritime = np.zeros(n)
    for i, record in sites.items():
        water = record.water_source
        if water.kind in ("lake", "perennial_river") and water.basis in (
            "mesh_shore",
            "unified_hydrology",
        ):
            dry[i] = 0
        maritime[i] = "port" in record.functions and water.kind == "ocean"
    mount = np.bincount(np.r_[a, b], weights=np.tile(slope, 2), minlength=n) / np.maximum(
        1, np.bincount(np.r_[a, b], minlength=n)
    )
    exposure = np.stack([mount / (1 + mount), dry, maritime])
    return Terrain(
        Passage(a, b, km), km + delta / 200, km * slope, km * (dry[a] + dry[b]), exposure
    )


def _routes(
    mesh: SurfaceGrid, cells: list[int], sites: dict[int, SettlementRecord], index: dict[int, int]
) -> Passage:
    ports = np.array(
        sorted(
            i
            for i, s in sites.items()
            if "port" in s.functions
            and s.water_source.kind == "ocean"
            and s.water_source.basis == "mesh_shore"
        ),
        np.int32,
    )
    count = len(ports)
    if count < 2:
        return Passage(ports[:0], ports[:0], np.empty(0))
    # Ports have separate departure and arrival nodes. No land shortcut,
    # inland lake or relay can shorten a single voyage.
    selected = [cells[i] for i in ports]
    selected.extend(
        i for i, c in enumerate(mesh.cells) if c.water_class == "ocean" and not c.is_lake
    )
    n = len(selected)
    pos = np.full(len(mesh.cells), -1, np.int32)
    pos[selected] = np.arange(n)
    rows = [mesh.cells[i] for i in selected]
    u = np.repeat(np.arange(n, dtype=np.int32), [len(c.neighbors) for c in rows])
    v = pos[np.fromiter((index[j] for c in rows for j in c.neighbors), np.int32)]
    valid = (u < v) & (v >= count)
    u, v = u[valid], v[valid]
    lat = np.deg2rad([c.lat for c in rows])
    lon = np.deg2rad([c.lon for c in rows])
    h = (
        np.sin((lat[u] - lat[v]) / 2) ** 2
        + np.cos(lat[u]) * np.cos(lat[v]) * np.sin((lon[u] - lon[v]) / 2) ** 2
    )
    km = 2 * mesh_radius_km(mesh) * np.arcsin(np.sqrt(np.minimum(1, h)))
    km[u < count] *= 0.5
    reverse = np.where(u < count, u + n, u)
    ocean = csr_matrix(
        (np.tile(km, 2), (np.r_[u, v], np.r_[v, reverse])), shape=(n + count, n + count)
    )
    del rows, selected, u, v, km, valid, reverse, h, pos
    starts = np.arange(count)
    keys, lengths = [], []
    for a, b, d in nearby_pairs(
        ocean, starts, starts + n, _SEA_LIMIT_KM, max_neighbors=max(16, 500_000 // count)
    ):
        ok = a != b
        keys.append(np.minimum(a, b)[ok].astype(np.int64) * count + np.maximum(a, b)[ok])
        lengths.append(d[ok])
    pair, first = np.unique(np.concatenate(keys), return_index=True)
    return Passage(
        ports[pair // count], ports[pair % count], np.round(np.concatenate(lengths)[first], 3)
    )


def _symmetric(edges: Passage, values: np.ndarray, n: int) -> csr_matrix:
    a, b = edges.a, edges.b
    return csr_matrix((np.tile(values, 2), (np.r_[a, b], np.r_[b, a])), shape=(n, n))


def _traits(
    owner: np.ndarray, sites: np.ndarray, weights: np.ndarray, exposure: np.ndarray
) -> np.ndarray:
    """Compare local supply-weighted experience to the world mean per site."""
    ref = exposure[:, sites].mean(axis=1)
    relative = exposure[:, sites] / np.where(ref > 0, ref, 1.0)[:, None]
    totals = np.bincount(owner[sites], weights=weights, minlength=len(owner))
    score = [np.bincount(owner[sites], weights=weights * x, minlength=len(owner)) for x in relative]
    return np.asarray(np.argmax([totals, *score], axis=0))


def _scores(
    net: csr_matrix,
    inner: np.ndarray,
    anchors: np.ndarray,
    cols: np.ndarray,
    power: np.ndarray,
    best: np.ndarray,
    winner: np.ndarray,
) -> None:
    # All anchors absorb. Solve only the columns using this trait, with
    # one sparse factorization per connected block, bounding dense RHS memory.
    order = np.r_[anchors, inner]
    lap = laplacian(net[order][:, order]).tocsc()
    k = len(anchors)
    # Removing absorbing centers leaves a positive definite, diagonally
    # dominant grounded Laplacian. Keep the symmetric elimination order:
    # unrestricted pivoting creates large fill-in on nearly flat terrain.
    factor = splu(
        lap[k:, k:],
        permc_spec="MMD_AT_PLUS_A",
        diag_pivot_thresh=0.0,
        options={"SymmetricMode": True},
    )
    rhs = lap[k:, :k]
    width = max(1, min(16, (4 << 20) // (8 * len(inner))))
    rows = np.arange(len(inner))
    for offset in range(0, len(cols), width):
        selected = cols[offset : offset + width]
        h = factor.solve(-rhs[:, selected].toarray(order="F"))
        if not np.isfinite(h).all() or h.min() < -1e-6 or h.max() > 1.000001:
            raise ArithmeticError("Invalid naming diffusion solution")
        h *= power[anchors[selected]]
        column = h.argmax(axis=1)
        score = h[rows, column]
        take = score > best
        best[take] = score[take]
        winner[inner[take]] = anchors[selected[column[take]]]


def _restrict(net: csr_matrix, owner: np.ndarray) -> csr_matrix:
    edges = net.tocoo()
    keep = owner[edges.row] == owner[edges.col]
    return csr_matrix((edges.data[keep], (edges.row[keep], edges.col[keep])), shape=net.shape)


def _compete(
    networks: dict[int, csr_matrix],
    seeds: np.ndarray,
    traits: np.ndarray,
    power: np.ndarray,
    borrowed: dict[int, int],
    parent: np.ndarray | None = None,
) -> np.ndarray:
    network = networks[0]
    if parent is not None:
        network = _restrict(network, parent)
    _, parts = connected_components(network, directed=False)
    winner = np.full(len(parts), -1, np.int32)
    winner[seeds] = seeds
    # Sort once so many small islands do not each scan the world.
    order = np.argsort(parts, kind="stable")
    for block in np.split(order, np.cumsum(np.bincount(parts))[:-1]):
        anchors = block[winner[block] >= 0]
        if not len(anchors):
            continue
        if len(anchors) == 1:
            winner[block] = anchors[0]
            continue
        inner = block[winner[block] < 0]
        if not len(inner):
            continue
        best = np.full(len(inner), -1.0)
        for kind in np.unique(traits[anchors]):
            _scores(
                networks[kind],
                inner,
                anchors,
                np.flatnonzero(traits[anchors] == kind),
                power,
                best,
                winner,
            )

    # Resolve disconnected residues from the nearest seeded territory,
    # preserving parent boundaries. A portless island may retain a short
    # coastal contact when no independent source is reachable by sea.
    _, segments = connected_components(_restrict(network, winner), directed=False)
    fixed = np.isin(segments, segments[seeds])
    missing = (winner >= 0) & ~fixed
    if missing.any():
        cost = network.copy()
        cost.data = 1 / np.sqrt(cost.data)
        nearest = dijkstra(
            cost, indices=np.flatnonzero(fixed), min_only=True, return_predecessors=True
        )[2]
        winner[missing] = winner[nearest[missing]]
    for u, v in borrowed.items():
        if winner[u] < 0:
            winner[parts == parts[u]] = winner[v]
    if np.any(winner < 0) or (parent is not None and np.any(parent[winner] != parent)):
        raise ValueError("Unanchored naming region")
    return winner


def _networks(t: Terrain, routes: Passage, degree: np.ndarray) -> dict[int, csr_matrix]:
    n = len(degree)
    access = float(np.median(t.land.km)) if len(t.land.km) else 1.0
    share = np.maximum(
        1, np.maximum(degree[routes.a], degree[routes.b]) / max(1, 2 * len(t.land.a) / n)
    )
    networks = {}
    for kind in range(4):
        cost = (
            t.base
            + t.mountain * (_SPECIALIST_PENALTY if kind == 1 else 1)
            + t.supply * (_SPECIALIST_PENALTY if kind == 2 else 1)
        )
        sea = access + routes.km / (4 if kind == 3 else 2)
        networks[kind] = _symmetric(t.land, 1 / cost**2, n) + _symmetric(
            routes, 1 / (sea**2 * share), n
        )
    return networks


def _inherit(owner: np.ndarray, borrowed: dict[int, int]) -> np.ndarray:
    lookup = np.arange(len(owner))
    for u, v in borrowed.items():
        lookup[u] = owner[v]
    return np.asarray(lookup[owner])


def diffuse(
    mesh: SurfaceGrid,
    graph: LandGraph,
    cells: list[int],
    sites: dict[int, SettlementRecord],
    index: dict[int, int],
    borrowed: dict[int, int],
    radius: float,
    seed: int,
) -> Influence:
    n = len(cells)
    ids = np.array(sorted(sites))
    t = _terrain(mesh, graph, cells, sites)
    support = np.zeros(n)
    support[ids] = [max(1, sites[i].population, sites[i].supported_population) for i in ids]
    geo = t.base + t.mountain + t.supply
    travel = _symmetric(t.land, geo, n)
    roots, locals_ = find_centers(travel, ids, support, radius, seed, borrowed)
    # Fixed reference catchments prevent positive feedback from expansion.
    neutral = np.zeros(n, dtype=int)
    ones = np.ones(n)
    land = {0: _symmetric(t.land, 1 / geo**2, n)}
    baseline = _compete(land, roots, neutral, ones, {})
    branch = _compete(land, locals_, neutral, ones, {}, baseline)
    baseline = _inherit(baseline, borrowed)
    weights = np.array([max(1, sites[i].supported_population or sites[i].population) for i in ids])
    major = _traits(baseline, ids, weights, t.exposure)
    minor = _traits(branch, ids, weights, t.exposure)
    mass = np.bincount(baseline[ids], weights=[sites[i].population for i in ids], minlength=n)
    # Compare the two travel metrics with diffusion to avoid assigning
    # identical word forms to neighbouring basins on either side of a pass.
    boundaries = tuple(
        _inherit(dijkstra(net, indices=roots, min_only=True, return_predecessors=True)[2], borrowed)
        for net in (_symmetric(t.land, t.base, n), travel)
    ) + (baseline,)
    del land, travel
    routes = _routes(mesh, cells, sites, index)
    degree = np.bincount(np.r_[routes.a, routes.b], minlength=n)
    networks = _networks(t, routes, degree)
    origin = _compete(networks, np.unique(baseline), major, np.sqrt(np.maximum(1, mass)), borrowed)
    local = _compete(networks, locals_, minor, ones, {}, origin)
    return Influence(origin, local, major, minor, mass, degree, boundaries)
