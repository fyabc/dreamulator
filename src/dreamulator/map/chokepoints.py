"""Land/water chokepoint inventory for a CVT map.

A **strait** is a narrow water gap between two large land components.  An
**isthmus** is a narrow land neck inside one large land component; it is found
by eroding a coastal band of half-width ``max_width_km / 2`` and looking for
land components that the erosion splits into two substantial pieces.

The detector is a coarse mesh diagnostic, not a hydrographic survey: widths are
cell-center distances and a neck narrower than one cell is unresolved.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from .distance import geodesic_bfs

if TYPE_CHECKING:
    from .models import SurfaceGrid


@dataclass
class Chokepoint:
    """One strait or isthmus candidate."""

    kind: str  # "strait" | "isthmus"
    cell: int
    lon: float
    lat: float
    width_km: float
    depth_m: float | None
    area_a_km2: float
    area_b_km2: float


def _components(mesh: SurfaceGrid, mask: np.ndarray) -> list[list[int]]:
    seen = np.zeros(mesh.num_cells, dtype=np.bool_)
    out: list[list[int]] = []
    for start in np.flatnonzero(mask):
        if seen[start]:
            continue
        seen[start] = True
        stack = [int(start)]
        comp: list[int] = []
        while stack:
            cid = stack.pop()
            comp.append(cid)
            for nb in mesh.cells[cid].neighbors:
                if mask[nb] and not seen[nb]:
                    seen[nb] = True
                    stack.append(nb)
        out.append(comp)
    return out


def _nearest_pair(xyz_a: np.ndarray, xyz_b: np.ndarray) -> tuple[float, np.ndarray]:
    tree = cKDTree(xyz_a)
    dist, index = tree.query(xyz_b)
    if dist.size == 0:
        return float("inf"), np.zeros(3)
    k = int(np.argmin(dist))
    return float(dist[k]), xyz_b[k]


def _lonlat(v: np.ndarray) -> tuple[float, float]:
    from .pipeline_types import xyz_to_lonlat

    v = v / max(float(np.linalg.norm(v)), 1e-12)
    lon, lat = xyz_to_lonlat(v[0], v[1], v[2])
    return float(lon), float(lat)


def detect_chokepoints(
    mesh: SurfaceGrid,
    sea_level_m: float = 0.0,
    *,
    max_width_km: float = 300.0,
    min_land_area_km2: float = 1.0e5,
    min_both_land_area_km2: float = 4.0e5,
    min_isthmus_piece_km2: float = 1.0e6,
    max_land_components: int = 25,
    max_straits: int = 20,
    max_isthmuses: int = 10,
) -> list[Chokepoint]:
    """Return straits and isthmuses on *mesh* at the current sea level.

    The mesh is expected to carry final ``elevation`` and ``area_km2`` values.
    """
    n = mesh.num_cells
    xyz = mesh.cell_xyz / np.maximum(np.linalg.norm(mesh.cell_xyz, axis=1, keepdims=True), 1e-12)
    elev = np.array([c.elevation for c in mesh.cells], dtype=np.float64)
    area = np.array([c.area_km2 for c in mesh.cells], dtype=np.float64)
    radius = float(np.sqrt(area.sum() / (4.0 * np.pi)))
    land = elev >= sea_level_m
    water = ~land

    land_comps = _components(mesh, land)
    sizes = np.array([area[c].sum() for c in land_comps])
    order = np.argsort(sizes)[::-1]
    selected = [(land_comps[i], float(sizes[i])) for i in order if sizes[i] >= min_land_area_km2][
        :max_land_components
    ]

    # A strait joins two distinct large land components across a narrow water gap.
    water_idx = np.flatnonzero(water)
    water_xyz = xyz[water_idx]
    water_tree = cKDTree(water_xyz) if water_idx.size else None
    straits: list[Chokepoint] = []
    for ia in range(len(selected)):
        ids_a, area_a = selected[ia]
        xa = xyz[np.asarray(ids_a, dtype=np.int64)]
        for ib in range(ia + 1, len(selected)):
            ids_b, area_b = selected[ib]
            if min(area_a, area_b) < min_both_land_area_km2:
                continue
            xb = xyz[np.asarray(ids_b, dtype=np.int64)]
            dist, _ = _nearest_pair(xa, xb)
            width = dist * radius
            if width <= 0.0 or width > max_width_km:
                continue
            # The closest point on the smaller component is a good midpoint.
            tree_b = cKDTree(xb)
            db, ib_b = tree_b.query(xa)
            k = int(np.argmin(db))
            va, vb = xa[k], xb[int(ib_b[k])]
            mid = va + vb
            if not np.any(mid):
                continue
            mid /= max(float(np.linalg.norm(mid)), 1e-12)
            if water_tree is None:
                continue
            _d, wi = water_tree.query(mid)
            wcell = int(water_idx[int(wi)])
            depth = float(sea_level_m - elev[wcell])
            lon, lat = _lonlat(mid)
            straits.append(
                Chokepoint(
                    kind="strait",
                    cell=wcell,
                    lon=lon,
                    lat=lat,
                    width_km=width,
                    depth_m=depth,
                    area_a_km2=area_a,
                    area_b_km2=area_b,
                )
            )
    straits.sort(key=lambda c: c.width_km)
    straits = straits[:max_straits]

    # An isthmus is a land neck: erode a coastal band, then see which large land
    # components split into two substantial interiors.
    isthmuses: list[Chokepoint] = []
    if land.any() and water.any():
        coast_dist = geodesic_bfs(
            mesh,
            np.flatnonzero(water).tolist(),
            radius,
            max_dist_km=max_width_km * 0.5 + 2.0 * float(np.sqrt(area.mean())),
            can_expand=lambda cid: bool(land[cid]),
        )
        erode_km = max_width_km * 0.5
        thinned = np.zeros(n, dtype=np.bool_)
        for cid in np.flatnonzero(land):
            if float(coast_dist.get(int(cid), float("inf"))) > erode_km:
                thinned[cid] = True
        thinned_comps = _components(mesh, thinned)
        # Assign each remaining component to its original large land component.
        for ids, original_area in selected:
            orig_set = set(ids)
            pieces = []
            for comp in thinned_comps:
                if comp and comp[0] in orig_set and all(c in orig_set for c in comp):
                    pieces.append(comp)
            min_piece = max(min_isthmus_piece_km2, 0.01 * original_area)
            big = [p for p in pieces if area[p].sum() >= min_piece]
            if len(big) < 2:
                continue
            best: tuple[float, int, int] | None = None
            for ia in range(len(big)):
                xa = xyz[np.asarray(big[ia], dtype=np.int64)]
                for ib in range(ia + 1, len(big)):
                    xb = xyz[np.asarray(big[ib], dtype=np.int64)]
                    dist, _ = _nearest_pair(xa, xb)
                    if best is None or dist < best[0]:
                        best = (dist, ia, ib)
            if best is None:
                continue
            dist, ia, ib = best
            xa = xyz[np.asarray(big[ia], dtype=np.int64)]
            xb = xyz[np.asarray(big[ib], dtype=np.int64)]
            width = dist * radius
            if width <= 0.0 or width > max_width_km:
                continue
            tree_b = cKDTree(xb)
            db, ib_b = tree_b.query(xa)
            k = int(np.argmin(db))
            mid = xa[k] + xb[int(ib_b[k])]
            mid /= max(float(np.linalg.norm(mid)), 1e-12)
            lon, lat = _lonlat(mid)
            isthmuses.append(
                Chokepoint(
                    kind="isthmus",
                    cell=int(np.argmin(np.linalg.norm(xyz - mid, axis=1))),
                    lon=lon,
                    lat=lat,
                    width_km=width,
                    depth_m=None,
                    area_a_km2=area[big[ia]].sum(),
                    area_b_km2=area[big[ib]].sum(),
                )
            )
    isthmuses.sort(key=lambda c: c.width_km)
    return straits + isthmuses[:max_isthmuses]
