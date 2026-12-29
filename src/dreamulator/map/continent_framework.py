"""Continent entities and margin classification derived from a finished mesh.

Coastlines are not plate boundaries: Earth's coasts are mostly passive margins,
and continental crust is long-lived material embedded in plates.  This module
therefore treats continents as connected blocks of continental crust and keeps
their margins independent of the current plate partition.  It records what the
terrain and history layers need without moving crust:

* connected continental blocks with stable ids (major blocks only);
* craton cores (inherited material if supplied, otherwise a distance proxy);
* passive vs active margins (active = a coast cell within a few hundred km of a
  convergent/transform plate boundary).

The result is derived data; it does not change the mesh or the current land
mask.  A later history layer can annotate the same entities with rift ages and
sutures.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

from .grid_columns import cell_column

if TYPE_CHECKING:
    from .models import SurfaceGrid

# Margin codes shared by consumers.
MARGIN_NONE = 0
MARGIN_PASSIVE = 1
MARGIN_ACTIVE = 2


@dataclass(frozen=True)
class Continent:
    """One connected continental block."""

    id: int
    name: str
    cell_ids: tuple[int, ...]
    area_km2: float
    craton_cells: int
    passive_margin_cells: int
    active_margin_cells: int


@dataclass
class ContinentFramework:
    """Derived continent ids, margin codes and block summaries."""

    continent_id: np.ndarray  # per cell; -1 = not a major continent
    margin_code: np.ndarray  # per cell; MARGIN_* (NONE off the coast)
    craton_code: np.ndarray  # per cell; 1 = craton core
    continents: list[Continent]


def _bfs_distance(
    mesh: SurfaceGrid,
    sources: np.ndarray,
    allowed: np.ndarray,
    step_km: float,
    limit_km: float,
) -> np.ndarray:
    """Graph distance within the classification limit, with infinity beyond it."""
    from collections import deque

    dist = [float("inf")] * mesh.num_cells
    allowed_cells = allowed.tolist()
    q: deque[int] = deque()
    for cid in np.flatnonzero(sources).tolist():
        dist[cid] = 0.0
        q.append(cid)
    while q:
        cid = q.popleft()
        nd = dist[cid] + step_km
        if nd > limit_km:
            continue
        for nb in mesh.cells[cid].neighbors:
            if allowed_cells[nb] and nd < dist[nb]:
                dist[nb] = nd
                q.append(nb)
    return np.asarray(dist)


def _components(mesh: SurfaceGrid, mask: np.ndarray) -> list[list[int]]:
    """Connected components of *mask* (4-neighbour on the cell graph)."""
    from collections import deque

    seen = np.zeros(mesh.num_cells, dtype=bool)
    comps: list[list[int]] = []
    for start in np.flatnonzero(mask).tolist():
        if seen[start]:
            continue
        comp = [start]
        seen[start] = True
        q = deque([start])
        while q:
            cid = q.popleft()
            for nb in mesh.cells[cid].neighbors:
                if mask[nb] and not seen[nb]:
                    seen[nb] = True
                    comp.append(nb)
                    q.append(nb)
        comps.append(comp)
    return comps


def build_continent_framework(
    mesh: SurfaceGrid,
    *,
    radius_km: float,
    active_margin_km: float = 300.0,
    craton_core_km: float = 300.0,
    min_area_km2: float = 1.0e6,
    land_mask: np.ndarray | None = None,
    craton_mask: np.ndarray | None = None,
) -> ContinentFramework:
    """Build continent blocks, cratons and margin classes for *mesh*.

    The mesh must already carry ``crust_type``, ``plate_id`` and
    ``boundary_type`` (the geological boundary stage).  Margin classification
    only distinguishes passive coasts from active ones (convergent/transform
    boundary nearby); ages and rift provenance belong to the history layer.
    An explicit boolean craton mask describes continental material, not land
    above sea level. It replaces the distance proxy even for submerged cores.
    """
    n = mesh.num_cells
    continental = cell_column(mesh.cells, "crust_type", object) == "continental"
    if land_mask is None:
        land = continental
    else:
        land = np.asarray(land_mask, dtype=bool)
        if land.shape != (n,):
            raise ValueError("land_mask must have one entry per mesh cell")
    step_km = float(np.sqrt(4.0 * np.pi * radius_km**2 / n))

    # Coast = land cell with a non-land neighbour (islands and lake shores included).
    coast = np.zeros(n, dtype=bool)
    for cid, cell in enumerate(mesh.cells):
        if land[cid] and any(not land[nb] for nb in cell.neighbors):
            coast[cid] = True

    boundary = cell_column(mesh.cells, "boundary_type", object)
    active_boundary = (boundary == "convergent") | (boundary == "transform")
    active_dist = _bfs_distance(
        mesh, active_boundary, np.ones(n, dtype=bool), step_km, active_margin_km
    )
    if craton_mask is None:
        craton_dist = _bfs_distance(mesh, coast, continental, step_km, craton_core_km)
        core = continental & (craton_dist > craton_core_km)
    else:
        core = np.asarray(craton_mask)
        if core.shape != (n,) or core.dtype != np.bool_:
            raise ValueError("craton_mask must have one boolean per mesh cell")
        if np.any(core & ~continental):
            raise ValueError("craton_mask must be confined to continental crust")

    margin = np.full(n, MARGIN_NONE, dtype=np.int8)
    margin[coast & (active_dist <= active_margin_km)] = MARGIN_ACTIVE
    margin[coast & (active_dist > active_margin_km)] = MARGIN_PASSIVE

    continent_id = np.full(n, -1, dtype=np.int32)
    craton_code = core.astype(np.int8)
    continents: list[Continent] = []
    next_id = 0
    for comp in _components(mesh, land):
        area = float(sum(mesh.cells[cid].area_km2 for cid in comp))
        if area < min_area_km2:
            continue
        arr = np.asarray(comp, dtype=np.int64)
        continent_id[arr] = next_id
        continents.append(
            Continent(
                id=next_id,
                name=f"continent_{next_id:02d}",
                cell_ids=tuple(sorted(comp)),
                area_km2=area,
                craton_cells=int(craton_code[arr].sum()),
                passive_margin_cells=int((margin[arr] == MARGIN_PASSIVE).sum()),
                active_margin_cells=int((margin[arr] == MARGIN_ACTIVE).sum()),
            )
        )
        next_id += 1

    return ContinentFramework(
        continent_id=continent_id,
        margin_code=margin,
        craton_code=craton_code,
        continents=continents,
    )


def framework_to_json(framework: ContinentFramework) -> dict[str, object]:
    """Serialise the framework for a derived ``geology/continents.json``."""
    return {
        "version": 1,
        "continents": [
            {
                "id": c.id,
                "name": c.name,
                "area_km2": c.area_km2,
                "craton_cells": c.craton_cells,
                "passive_margin_cells": c.passive_margin_cells,
                "active_margin_cells": c.active_margin_cells,
            }
            for c in framework.continents
        ],
        "cells": {
            "continent_id": framework.continent_id.tolist(),
            "margin_code": framework.margin_code.tolist(),
            "craton_code": framework.craton_code.tolist(),
        },
    }
