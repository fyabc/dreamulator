"""Water-evidence fallback for G4 phase 1A settlement allocation.

The long-term hydrology source is the server-side unified refinement and
hydrology model described by ``docs/design/proposals/civilization/city-generation.md``.
Until that product is available, this module carries only the deterministic mesh fallback: a land
cell is water-accessible when it borders the ocean or a lake, or — under the
default ``auto`` policy and when the local water balance is humid — when it can
rely on the declared rain-fed proxy.  No hydrology routing is implemented here.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

import numpy as np

from dreamulator.engine.climate_physics import (
    annual_runoff_turc_pike,
    potential_evapotranspiration_hamon,
)
from dreamulator.engine.habitability import P_MIN_MM
from dreamulator.map.query import mesh_adjacency
from dreamulator.map.water_bodies import resolve_land_mask
from dreamulator.models.settlement import (
    SettlementConfig,
    SettlementWaterBasis,
    SettlementWaterKind,
)

if TYPE_CHECKING:
    from dreamulator.map.models import SurfaceGrid


@dataclass(frozen=True)
class WaterEvidence:
    """Water-access record for one land cell."""

    kind: SettlementWaterKind
    basis: SettlementWaterBasis
    water_cell_id: int | None = None
    distance_km: float | None = None
    evidence: dict[str, float | int | str | None] = field(default_factory=dict)


def _nearest_water_neighbor(
    mesh: SurfaceGrid,
    index: int,
    adjacency: list[list[int]],
    is_land: np.ndarray,
    is_lake: np.ndarray,
) -> tuple[SettlementWaterKind, int] | None:
    """Ocean first, then lake; ties resolve to the smallest neighbouring cell id."""
    ocean: tuple[int, int] | None = None
    lake: tuple[int, int] | None = None
    for neighbor_index in adjacency[index]:
        if is_lake[neighbor_index]:
            candidate = (mesh.cells[neighbor_index].id, neighbor_index)
            if lake is None or candidate[0] < lake[0]:
                lake = candidate
        elif not is_land[neighbor_index]:
            candidate = (mesh.cells[neighbor_index].id, neighbor_index)
            if ocean is None or candidate[0] < ocean[0]:
                ocean = candidate
    if ocean is not None:
        return SettlementWaterKind.OCEAN, ocean[0]
    if lake is not None:
        return SettlementWaterKind.LAKE, lake[0]
    return None


def mesh_water_evidence(
    mesh: SurfaceGrid,
    config: SettlementConfig,
    *,
    adjacency: list[list[int]] | None = None,
) -> list[WaterEvidence | None]:
    """Return one water-access record per cell index (None when unavailable).

    The function is deterministic and has no IO.  Shore/lake adjacency is read
    directly from the authoritative land mask; the rain-fed proxy uses the
    existing Turc-Pike / Hamon water-balance functions with the same annual
    temperature repeat approximation as the regional hydrology channel.
    """
    n = mesh.num_cells
    if n == 0:
        return []
    cells = mesh.cells
    adj = adjacency if adjacency is not None else mesh_adjacency(mesh)[0]
    is_land = resolve_land_mask(cells)
    is_lake = np.asarray([bool(cell.is_lake) for cell in cells], dtype=bool)
    records: list[WaterEvidence | None] = [None] * n

    proxy_indices: list[int] = []
    for index, _cell in enumerate(cells):
        if not is_land[index] or is_lake[index]:
            continue
        shore = _nearest_water_neighbor(mesh, index, adj, is_land, is_lake)
        if shore is not None:
            kind, water_cell_id = shore
            records[index] = WaterEvidence(
                kind=kind,
                basis=SettlementWaterBasis.MESH_SHORE,
                water_cell_id=water_cell_id,
                evidence={"water_cell_id": water_cell_id},
            )
        else:
            proxy_indices.append(index)

    if config.water.policy == "surface_only" or not proxy_indices:
        return records

    # Evaluate the rain-fed proxy only on non-shore land cells.  Missing
    # climate values are never promoted to a proxy.
    p_values: list[float] = []
    t_values: list[float] = []
    valid: list[int] = []
    for index in proxy_indices:
        cell = cells[index]
        precip = cell.precipitation_mm
        temp = cell.temperature_C
        if precip is None or temp is None:
            continue
        if not (math.isfinite(precip) and math.isfinite(temp)):
            continue
        valid.append(index)
        p_values.append(float(precip))
        t_values.append(float(temp))
    if not valid:
        return records

    p_array = np.asarray(p_values, dtype=np.float64)
    t_array = np.asarray(t_values, dtype=np.float64)
    monthly = np.repeat(t_array[:, None], 12, axis=1)
    pet = np.asarray(potential_evapotranspiration_hamon(monthly, 365.25 / 12.0), dtype=np.float64)
    runoff = np.asarray(annual_runoff_turc_pike(p_array, pet), dtype=np.float64)

    for position, index in enumerate(valid):
        precip_mm = float(p_array[position])
        pet_mm = float(pet[position])
        runoff_mm = float(runoff[position])
        # Humid rain-fed proxy: the existing settlement water floor (P_MIN_MM)
        # and an annual water balance that is not evaporatively deficient.
        if precip_mm < P_MIN_MM or precip_mm < pet_mm:
            continue
        records[index] = WaterEvidence(
            kind=SettlementWaterKind.HUMID_RAINFED,
            basis=SettlementWaterBasis.MESH_WATER_BALANCE_PROXY,
            evidence={
                "precipitation_mm": round(precip_mm, 3),
                "pet_mm": round(pet_mm, 3),
                "runoff_mm": round(max(runoff_mm, 0.0), 3),
            },
        )

    return records
