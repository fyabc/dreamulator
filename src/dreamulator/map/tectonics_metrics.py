"""Tectonic, crust and terrain metrics for random-world acceptance.

The random-world design uses three kinds of measurements:

- plate geometry and topology (area shares, aspect ratio, boundary pairs,
  connected components, single-neighbour plates);
- crust geometry (continental area, continent components, coastline complexity,
  thickness distribution);
- terrain distribution (land fraction, elevation quantiles, ocean depth).

The functions here are read-only and deliberately independent of the terrain
pipeline caches.  They accept any ``SurfaceGrid``; a plate list is optional because
the same metrics apply to an imported Earth mesh with ``plate_id`` only.
"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field
from typing import TYPE_CHECKING, Any

import numpy as np

if TYPE_CHECKING:
    from .models import SurfaceGrid, TectonicPlate


@dataclass(frozen=True)
class PlateMetrics:
    """Area, shape and topology of a plate mosaic."""

    count: int = 0
    top1_share: float = 0.0
    top3_share: float = 0.0
    top5_share: float = 0.0
    top10_share: float = 0.0
    area_cv: float = 0.0
    area_gini: float = 0.0
    aspect_median: float = 0.0
    aspect_p90: float = 0.0
    boundary_pair_count: int = 0
    boundary_segment_count: int = 0
    boundary_segment_length_median_km: float = 0.0
    boundary_segment_length_p90_km: float = 0.0
    disconnected_plates: int = 0
    single_neighbour_plates: int = 0
    unassigned_area_share: float = 0.0


@dataclass(frozen=True)
class CrustMetrics:
    """Continental crust geometry and thickness."""

    continental_area_fraction: float = 0.0
    component_count: int = 0
    large_component_count: int = 0
    largest_component_share: float = 0.0
    top5_component_share: float = 0.0
    coastline_complexity: float = 0.0
    thickness_min_km: float | None = None
    thickness_median_km: float | None = None
    thickness_max_km: float | None = None
    oceanic_thickness_median_km: float | None = None


@dataclass(frozen=True)
class AreaLedger:
    """Area budget for the crust layer."""

    total_area_km2: float = 0.0
    continental_area_km2: float = 0.0
    oceanic_area_km2: float = 0.0
    continental_fraction: float = 0.0
    target_continental_fraction: float | None = None
    residual_fraction: float | None = None


@dataclass(frozen=True)
class TerrainMetrics:
    """Area-weighted elevation distribution."""

    land_fraction: float = 0.0
    land_elevation_median_m: float = 0.0
    land_elevation_p90_m: float = 0.0
    land_above_1km_fraction: float = 0.0
    land_above_2km_fraction: float = 0.0
    land_max_m: float = 0.0
    land_component_count: int = 0
    large_land_component_count: int = 0
    largest_land_component_share: float = 0.0
    ocean_mean_depth_m: float = 0.0
    ocean_shallow_fraction: float = 0.0
    coastline_complexity: float = 0.0


@dataclass(frozen=True)
class TectonicMetrics:
    """Complete acceptance snapshot for one mesh."""

    plates: PlateMetrics = field(default_factory=PlateMetrics)
    crust: CrustMetrics = field(default_factory=CrustMetrics)
    terrain: TerrainMetrics = field(default_factory=TerrainMetrics)
    area: AreaLedger = field(default_factory=AreaLedger)

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _area(mesh: SurfaceGrid) -> np.ndarray:
    return np.asarray([max(0.0, float(c.area_km2)) for c in mesh.cells], dtype=np.float64)


def _xyz(mesh: SurfaceGrid) -> np.ndarray:
    return np.asarray([(c.x, c.y, c.z) for c in mesh.cells], dtype=np.float64)


def _components(mask: np.ndarray, mesh: SurfaceGrid) -> list[np.ndarray]:
    """Connected components of *mask* on the cell adjacency graph."""
    n = len(mesh.cells)
    seen = np.zeros(n, dtype=np.bool_)
    components: list[np.ndarray] = []
    for start in range(n):
        if not mask[start] or seen[start]:
            continue
        stack = [start]
        seen[start] = True
        comp: list[int] = []
        while stack:
            u = stack.pop()
            comp.append(u)
            for v in mesh.cells[u].neighbors:
                if 0 <= v < n and mask[v] and not seen[v]:
                    seen[v] = True
                    stack.append(v)
        components.append(np.asarray(comp, dtype=np.int64))
    return components


def _weighted_quantile(values: np.ndarray, weights: np.ndarray, q: float) -> float:
    """Weighted quantile in [0, 1]; returns 0 for an empty sample."""
    if values.size == 0 or float(weights.sum()) <= 0.0:
        return 0.0
    order = np.argsort(values)
    sorted_values = values[order]
    cumulative = np.cumsum(weights[order])
    target = float(np.clip(q, 0.0, 1.0)) * float(cumulative[-1])
    idx = int(np.searchsorted(cumulative, target, side="left"))
    return float(sorted_values[min(idx, len(sorted_values) - 1)])


def _gini(values: np.ndarray, weights: np.ndarray) -> float:
    if values.size == 0 or float(weights.sum()) <= 0.0:
        return 0.0
    order = np.argsort(values)
    v = values[order]
    w = weights[order]
    total = float((v * w).sum())
    if total <= 0.0:
        return 0.0
    cumulative_w = np.cumsum(w)
    # Weighted Gini for grouped data.
    weighted_sum = float(np.sum(w * (2.0 * cumulative_w - w) * v))
    return float(weighted_sum / (total * float(w.sum())) - 1.0)


def _plate_aspect(plate_cells: np.ndarray, xyz: np.ndarray) -> float:
    """Aspect ratio of a plate from the eigenvalues of its tangent covariance."""
    if len(plate_cells) < 4:
        return 1.0
    points = xyz[plate_cells]
    centre = points.mean(axis=0)
    norm = float(np.linalg.norm(centre))
    if norm < 1e-9:
        return 1.0
    centre /= norm
    # Tangent basis around the plate centroid.
    helper = np.array([0.0, 1.0, 0.0]) if abs(centre[1]) < 0.9 else np.array([1.0, 0.0, 0.0])
    axis_u = np.cross(centre, helper)
    axis_u /= max(float(np.linalg.norm(axis_u)), 1e-12)
    axis_v = np.cross(centre, axis_u)
    projected = np.column_stack((points @ axis_u, points @ axis_v))
    covariance = np.cov(projected, rowvar=False)
    eigenvalues = np.linalg.eigvalsh(covariance)
    smallest = max(float(eigenvalues[0]), 1e-12)
    return float(math.sqrt(max(float(eigenvalues[-1]), smallest) / smallest))


def _coastline_complexity(land: np.ndarray, mesh: SurfaceGrid) -> float:
    """Boundary edges divided by sqrt(number of land cells)."""
    land_count = int(land.sum())
    if land_count == 0:
        return 0.0
    edges = 0
    for u, cell in enumerate(mesh.cells):
        if not land[u]:
            continue
        for v in cell.neighbors:
            if 0 <= v < len(land) and not land[v]:
                edges += 1
    return float(edges / math.sqrt(land_count))


# ---------------------------------------------------------------------------
# public measurements
# ---------------------------------------------------------------------------


def measure_plates(
    mesh: SurfaceGrid,
    plates: list[TectonicPlate] | None = None,
    *,
    radius_km: float | None = None,
) -> PlateMetrics:
    """Measure plate area distribution, aspect ratio and topology."""
    area = _area(mesh)
    total_area = float(area.sum())
    if total_area <= 0.0:
        return PlateMetrics()
    ids = [c.plate_id for c in mesh.cells]
    if plates is not None:
        known = {p.id for p in plates}
        assigned = np.asarray([pid in known for pid in ids], dtype=np.bool_)
    else:
        assigned = np.asarray([pid is not None and pid != "" for pid in ids], dtype=np.bool_)
    if not bool(assigned.any()):
        return PlateMetrics(unassigned_area_share=1.0)

    labels = sorted({str(pid) for pid in np.asarray(ids, dtype=object)[assigned]})
    shares: list[float] = []
    aspects: list[float] = []
    xyz = _xyz(mesh)
    disconnected = 0
    single_neighbour = 0
    for pid in labels:
        mask = np.asarray([str(v) == pid for v in ids], dtype=np.bool_)
        plate_area = float(area[mask].sum())
        shares.append(plate_area / total_area)
        comps = _components(mask, mesh)
        if len(comps) > 1:
            disconnected += 1
        aspects.append(_plate_aspect(np.flatnonzero(mask), xyz))

        neighbour_ids: set[str] = set()
        for cid in np.flatnonzero(mask):
            for nb in mesh.cells[int(cid)].neighbors:
                if 0 <= nb < len(ids):
                    other = ids[nb]
                    if other is not None and str(other) != pid:
                        neighbour_ids.add(str(other))
        if len(neighbour_ids) < 2:
            single_neighbour += 1

    shares_arr = np.asarray(shares, dtype=np.float64)
    shares_sorted = np.sort(shares_arr)[::-1]
    weights = np.ones_like(shares_arr)
    mean_share = float(shares_arr.mean())
    cv = float(shares_arr.std() / mean_share) if mean_share > 0.0 else 0.0

    # Boundary segments: connected boundary-cell runs per plate pair, broken
    # at junctions where a cell touches a third plate.  The cell count is on
    # both sides of the contact, so the length uses half a cell hop per cell.
    if radius_km is None:
        radius_km = math.sqrt(total_area / (4.0 * math.pi))
    hop_km = math.sqrt(4.0 * math.pi * float(radius_km) ** 2 / len(mesh.cells))
    pair_cells: dict[tuple[str, str], set[int]] = {}
    for u, cell in enumerate(mesh.cells):
        pu = ids[u]
        if pu is None:
            continue
        for v in cell.neighbors:
            if v <= u or v >= len(ids):
                continue
            pv = ids[v]
            if pv is None or pv == pu:
                continue
            key = (str(pu), str(pv)) if str(pu) < str(pv) else (str(pv), str(pu))
            pair_cells.setdefault(key, set()).add(u)
    segment_lengths: list[float] = []
    for cells in pair_cells.values():
        remaining = set(cells)
        while remaining:
            start = next(iter(remaining))
            remaining.discard(start)
            stack = [start]
            size = 0
            while stack:
                u = stack.pop()
                size += 1
                for v in mesh.cells[u].neighbors:
                    if v in remaining:
                        remaining.discard(v)
                        stack.append(v)
            segment_lengths.append(size * hop_km / 2.0)
    pair_values = np.asarray(segment_lengths, dtype=np.float64)

    aspect_arr = np.asarray(aspects, dtype=np.float64)
    return PlateMetrics(
        count=len(labels),
        top1_share=float(shares_sorted[0]) if len(shares_sorted) else 0.0,
        top3_share=float(shares_sorted[:3].sum()),
        top5_share=float(shares_sorted[:5].sum()),
        top10_share=float(shares_sorted[:10].sum()),
        area_cv=cv,
        area_gini=_gini(shares_arr, weights),
        aspect_median=float(np.median(aspect_arr)) if len(aspect_arr) else 0.0,
        aspect_p90=float(np.percentile(aspect_arr, 90)) if len(aspect_arr) else 0.0,
        boundary_pair_count=len(pair_cells),
        boundary_segment_count=len(segment_lengths),
        boundary_segment_length_median_km=float(np.median(pair_values))
        if len(pair_values)
        else 0.0,
        boundary_segment_length_p90_km=float(np.percentile(pair_values, 90))
        if len(pair_values)
        else 0.0,
        disconnected_plates=disconnected,
        single_neighbour_plates=single_neighbour,
        unassigned_area_share=float(area[~assigned].sum() / total_area),
    )


def measure_area_ledger(
    mesh: SurfaceGrid, *, target_continental_fraction: float | None = None
) -> AreaLedger:
    """Measure the continental/oceanic area split and its residual against a target."""
    area = _area(mesh)
    total = float(area.sum())
    if total <= 0.0:
        return AreaLedger()
    continental = np.asarray([c.crust_type == "continental" for c in mesh.cells], dtype=np.bool_)
    continental_area = float(area[continental].sum())
    fraction = continental_area / total
    residual = (
        None
        if target_continental_fraction is None
        else fraction - float(target_continental_fraction)
    )
    return AreaLedger(
        total_area_km2=total,
        continental_area_km2=continental_area,
        oceanic_area_km2=total - continental_area,
        continental_fraction=fraction,
        target_continental_fraction=target_continental_fraction,
        residual_fraction=residual,
    )


def measure_crust(mesh: SurfaceGrid) -> CrustMetrics:
    """Measure continental area, components, coastline and thickness."""
    area = _area(mesh)
    total_area = float(area.sum())
    if total_area <= 0.0:
        return CrustMetrics()
    continental = np.asarray([c.crust_type == "continental" for c in mesh.cells], dtype=np.bool_)
    cont_area = float(area[continental].sum())
    comps = _components(continental, mesh)
    comp_areas = sorted((float(area[c].sum()) for c in comps), reverse=True)
    large = sum(1 for value in comp_areas if value >= 1_000_000.0)
    largest_share = comp_areas[0] / cont_area if cont_area > 0.0 and comp_areas else 0.0
    top5_share = sum(comp_areas[:5]) / cont_area if cont_area > 0.0 else 0.0

    thickness = np.asarray(
        [c.crust_thickness_km if c.crust_thickness_km is not None else np.nan for c in mesh.cells],
        dtype=np.float64,
    )
    cont_thickness = thickness[continental & np.isfinite(thickness)]
    ocean_thickness = thickness[~continental & np.isfinite(thickness)]
    return CrustMetrics(
        continental_area_fraction=cont_area / total_area,
        component_count=len(comps),
        large_component_count=large,
        largest_component_share=largest_share,
        top5_component_share=top5_share,
        coastline_complexity=_coastline_complexity(continental, mesh),
        thickness_min_km=float(np.min(cont_thickness)) if cont_thickness.size else None,
        thickness_median_km=float(np.median(cont_thickness)) if cont_thickness.size else None,
        thickness_max_km=float(np.max(cont_thickness)) if cont_thickness.size else None,
        oceanic_thickness_median_km=float(np.median(ocean_thickness))
        if ocean_thickness.size
        else None,
    )


def measure_terrain(mesh: SurfaceGrid, *, sea_level_m: float = 0.0) -> TerrainMetrics:
    """Measure land fraction, elevation quantiles and ocean depth."""
    area = _area(mesh)
    total_area = float(area.sum())
    if total_area <= 0.0:
        return TerrainMetrics()
    elevation = np.asarray([float(c.elevation) for c in mesh.cells], dtype=np.float64)
    land = elevation > sea_level_m
    ocean = ~land
    land_area = float(area[land].sum())
    ocean_area = float(area[ocean].sum())
    land_elev = elevation[land]
    land_weights = area[land]
    ocean_depth = -elevation[ocean]
    components = _components(land, mesh)
    component_areas = sorted((float(area[c].sum()) for c in components), reverse=True)
    largest_component_share = (
        component_areas[0] / land_area if land_area > 0.0 and component_areas else 0.0
    )
    return TerrainMetrics(
        land_fraction=land_area / total_area,
        land_elevation_median_m=_weighted_quantile(land_elev, land_weights, 0.5),
        land_elevation_p90_m=_weighted_quantile(land_elev, land_weights, 0.9),
        land_above_1km_fraction=float(area[land & (elevation > 1000.0)].sum() / land_area)
        if land_area > 0.0
        else 0.0,
        land_above_2km_fraction=float(area[land & (elevation > 2000.0)].sum() / land_area)
        if land_area > 0.0
        else 0.0,
        land_max_m=float(np.max(elevation[land])) if land_elev.size else 0.0,
        land_component_count=len(components),
        large_land_component_count=sum(1 for value in component_areas if value >= 1_000_000.0),
        largest_land_component_share=largest_component_share,
        ocean_mean_depth_m=float((ocean_depth * area[ocean]).sum() / ocean_area)
        if ocean_area > 0.0
        else 0.0,
        ocean_shallow_fraction=float(area[ocean & (elevation >= -500.0)].sum() / ocean_area)
        if ocean_area > 0.0
        else 0.0,
        coastline_complexity=_coastline_complexity(land, mesh),
    )


def measure_tectonics(
    mesh: SurfaceGrid,
    plates: list[TectonicPlate] | None = None,
    *,
    sea_level_m: float = 0.0,
    radius_km: float | None = None,
) -> TectonicMetrics:
    """Measure plates, crust and terrain in one pass."""
    return TectonicMetrics(
        plates=measure_plates(mesh, plates, radius_km=radius_km),
        crust=measure_crust(mesh),
        terrain=measure_terrain(mesh, sea_level_m=sea_level_m),
        area=measure_area_ledger(mesh),
    )
