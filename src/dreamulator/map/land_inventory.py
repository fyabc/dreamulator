"""Area-ranked land components for continent / subcontinent inventory.

The classification is deliberately simple: at the current sea level, connected
land is split into components and ranked by area.  It is a map-scale inventory,
not a tectonic classification: a 3M km² island and a 3M km² peninsula are both
reported as subcontinent-scale land.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

if TYPE_CHECKING:
    from .models import CVTMesh


@dataclass
class LandRegion:
    """One connected land component."""

    region_id: int
    kind: str
    area_km2: float
    lon: float
    lat: float
    cell_count: int
    lon_min: float
    lon_max: float
    lat_min: float
    lat_max: float
    cell_ids: list[int]


#: Area classes in km².  The middle class is the subcontinent band; the small
#: classes use the same 0.5/0.1/0.01 M km² breaks as the Nacrea inventory.
_CONTINENT_KM2 = 5.0e6
_SUBCONTINENT_KM2 = 1.0e6
_LARGE_ISLAND_KM2 = 5.0e5
_MEDIUM_ISLAND_KM2 = 1.0e5
_SMALL_ISLAND_KM2 = 1.0e4


def _kind(area_km2: float) -> str:
    if area_km2 >= _CONTINENT_KM2:
        return "continent"
    if area_km2 >= _SUBCONTINENT_KM2:
        return "subcontinent"
    if area_km2 >= _LARGE_ISLAND_KM2:
        return "large_island"
    if area_km2 >= _MEDIUM_ISLAND_KM2:
        return "medium_island"
    if area_km2 >= _SMALL_ISLAND_KM2:
        return "small_island"
    return "islet"


def inventory_land(
    mesh: CVTMesh,
    sea_level_m: float = 0.0,
    *,
    min_area_km2: float = _SMALL_ISLAND_KM2,
) -> list[LandRegion]:
    """Connected land components at least *min_area_km2*, ranked largest first."""
    n = mesh.num_cells
    lon = np.array([c.lon for c in mesh.cells], dtype=np.float64)
    lat = np.array([c.lat for c in mesh.cells], dtype=np.float64)
    xyz = mesh.cell_xyz / np.maximum(
        np.linalg.norm(mesh.cell_xyz, axis=1, keepdims=True), 1e-12
    )
    area = np.array([c.area_km2 for c in mesh.cells], dtype=np.float64)
    thickness = np.array(
        [float(c.crust_thickness_km or 0.0) for c in mesh.cells], dtype=np.float64
    )
    land = np.array([c.elevation >= sea_level_m for c in mesh.cells], dtype=np.bool_)
    seen = np.zeros(n, dtype=np.bool_)
    regions: list[LandRegion] = []
    for start in np.flatnonzero(land):
        if seen[start]:
            continue
        seen[start] = True
        stack = [int(start)]
        ids: list[int] = []
        while stack:
            cid = stack.pop()
            ids.append(cid)
            for nb in mesh.cells[cid].neighbors:
                if land[nb] and not seen[nb]:
                    seen[nb] = True
                    stack.append(nb)
        region_area = float(area[ids].sum())
        if region_area < min_area_km2:
            continue
        w = area[ids]
        centre = np.average(xyz[ids], axis=0, weights=w)
        centre /= max(float(np.linalg.norm(centre)), 1e-12)
        # A concave/dateline-crossing continent can have its centroid in an
        # ocean.  Report the thickest interior cell as the representative
        # point, so the map marker sits on the continent rather than in water.
        representative = ids[int(np.argmax(thickness[ids]))]
        centre_lon = float(lon[representative])
        centre_lat = float(lat[representative])
        regions.append(
            LandRegion(
                region_id=-1,
                kind=_kind(region_area),
                area_km2=region_area,
                lon=centre_lon,
                lat=centre_lat,
                cell_count=len(ids),
                lon_min=float(np.min(lon[ids])),
                lon_max=float(np.max(lon[ids])),
                lat_min=float(np.min(lat[ids])),
                lat_max=float(np.max(lat[ids])),
                cell_ids=ids,
            )
        )
    regions.sort(key=lambda r: r.area_km2, reverse=True)
    for index, region in enumerate(regions):
        region.region_id = index
    return regions


def inventory_counts(regions: list[LandRegion]) -> dict[str, int]:
    """Count regions in each class, including zero-count classes."""
    kinds = (
        "continent",
        "subcontinent",
        "large_island",
        "medium_island",
        "small_island",
        "islet",
    )
    counts = {kind: 0 for kind in kinds}
    for region in regions:
        counts[region.kind] += 1
    return counts
