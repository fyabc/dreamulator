"""Whole-planet S2 drainage on the authoritative pixel-centred elevation raster."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from numba import njit
from scipy import ndimage

from dreamulator.result_contract import REFERENCE_MONTH_DAYS

from ._erosion_kernels import _accumulate_into
from .prog_erosion import (
    LAKE_MIN_FILL_M,
    LAKE_MMU_KM2,
    REGIME_ACTIVE_DISCHARGE_M3S,
    RIVER_THRESHOLD_CELLS,
    RIVER_THRESHOLD_PACK_KM_PER_PX,
    RUNOFF_REFERENCE_MM,
    monthly_outflow_cascade,
    priority_flood,
)
from .river_routing import two_ring_receivers

if TYPE_CHECKING:
    from .world_runoff import ClimateRunoff

MONTH_SECONDS = REFERENCE_MONTH_DAYS * 86400
CHANNEL_Q_M3S = (
    RIVER_THRESHOLD_CELLS
    * RIVER_THRESHOLD_PACK_KM_PER_PX**2
    * RUNOFF_REFERENCE_MM
    * 1000
    / (12 * MONTH_SECONDS)
)
OCEAN = np.iinfo(np.int32).min


@dataclass(frozen=True)
class WorldWater:
    receiver: np.ndarray
    bodies: np.ndarray
    discharge_m3s: np.ndarray
    active_months: np.ndarray
    lake_levels_m: np.ndarray
    lake_outlets: np.ndarray
    lake_outflow_m3s: np.ndarray
    budget: dict[str, float]


def pixel_areas_km2(height: int, radius_km: float) -> np.ndarray:
    """Area per cell of each latitude row, integrated between its parallels."""
    step = math.pi / height
    return np.asarray(-(radius_km**2) * step * np.diff(np.cos(np.arange(height + 1) * step)))


def _components(mask: np.ndarray, *, diagonal: bool) -> np.ndarray:
    labels, count = ndimage.label(mask, ndimage.generate_binary_structure(2, 2 if diagonal else 1))
    parents = np.arange(count + 1, dtype=np.int32)

    def root(index: int) -> int:
        while parents[index] != index:
            index = int(parents[index])
        return index

    def join(first: np.ndarray, second: np.ndarray) -> None:
        for left, right in zip(first, second, strict=True):
            if left and right and left != right:
                parents[root(left)] = root(right)

    join(labels[:, 0], labels[:, -1])
    if diagonal:
        join(labels[1:, 0], labels[:-1, -1])
        join(labels[:-1, 0], labels[1:, -1])
    for edge in (labels[0], labels[-1]):
        for offset in (-1, 0, 1) if diagonal else (0,):
            join(edge, np.roll(edge, len(edge) // 2 + offset))
    while not np.array_equal(parents, parents[parents]):
        parents = parents[parents]
    return np.asarray(parents[labels])


def _areas(labels: np.ndarray, areas: np.ndarray) -> np.ndarray:
    result = np.zeros(int(labels.max()) + 1)
    for start in range(0, len(labels), 64):
        band = labels[start : start + 64]
        weights = np.broadcast_to(areas[start : start + 64, None], band.shape)
        result += np.bincount(band.ravel(), weights.ravel(), minlength=len(result))
    return result


def ocean_mask(dem: np.ndarray, sea_level_m: float, areas: np.ndarray) -> np.ndarray:
    labels = _components(dem <= sea_level_m, diagonal=False)
    sizes = _areas(labels, areas)
    if len(sizes) < 2:
        raise ValueError("There is no ocean outlet; closed-world drainage is not supported")
    return np.asarray(labels == 1 + np.argmax(sizes[1:]))


def _lake_labels(depth: np.ndarray, areas: np.ndarray) -> np.ndarray:
    labels = _components(depth > 0, diagonal=True)
    sizes = _areas(labels, areas)
    keep = np.zeros(len(sizes), dtype=bool)
    keep[labels[depth > LAKE_MIN_FILL_M]] = True
    keep &= sizes >= LAKE_MMU_KM2
    keep[0] = False
    return np.asarray((np.cumsum(keep, dtype=np.int32) * keep)[labels])


@njit(cache=True)
def _drainage(
    order: np.ndarray, receiver: np.ndarray, lakes: np.ndarray, count: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Find each pixel's first lake and each lake's first discovered spill."""
    first = np.full(len(receiver), -1, dtype=np.int32)
    exits = np.full(count, -1, dtype=np.int32)
    topo = np.empty(count, dtype=np.int32)
    cursor = count
    for cell in order:
        target = receiver[cell]
        if target < 0:
            raise ValueError("Land pixel has no global receiver")
        lake = lakes[cell] - 1
        if lake < 0:
            first[cell] = first[target]
        else:
            first[cell] = lake
            if exits[lake] < 0:
                cursor -= 1
                topo[cursor] = lake
                exits[lake] = target
    if cursor != 0:
        raise ValueError("Unrouted lake")
    return first, exits, topo


@njit(cache=True)
def _river_ids(
    order: np.ndarray,
    receiver: np.ndarray,
    bodies: np.ndarray,
    flow: np.ndarray,
    active: np.ndarray,
) -> None:
    """Name a reach by its global downstream pixel; split at confluences or regime changes."""
    donors = np.zeros(len(receiver), dtype=np.uint8)
    for cell in order:
        if bodies[cell] == 0 and flow[cell] >= CHANNEL_Q_M3S:
            donors[receiver[cell]] += 1
    for cell in order:
        if bodies[cell] != 0 or flow[cell] < CHANNEL_Q_M3S:
            continue
        target = receiver[cell]
        same_regime = (active[cell] == 12) == (active[target] == 12)
        if bodies[target] > 0 and donors[target] == 1 and same_regime:
            bodies[cell] = bodies[target]
        else:
            bodies[cell] = cell + 1


def _monthly_volumes(
    climate: ClimateRunoff, cells: np.ndarray, width: int, areas: np.ndarray, *, lake: bool
) -> np.ndarray:
    values = climate.sample(cells, width, lake=lake)
    return np.asarray(values * (1000 * areas[cells // width])[:, None])


def solve_world_water(
    dem: np.ndarray, radius_km: float, sea_level_m: float, climate: ClimateRunoff
) -> WorldWater:
    """Route monthly cubic metres before converting to mean discharge in m³/s."""
    height, width = dem.shape
    if width != 2 * height or not 0 < radius_km < math.inf or dem.size >= 2**31:
        raise ValueError("Expected a 2:1 spherical raster with a positive radius")
    if not np.isfinite(dem).all() or not math.isfinite(sea_level_m):
        raise ValueError("Invalid terrain or sea level")
    areas = pixel_areas_km2(height, radius_km)
    ocean = ocean_mask(dem, sea_level_m, areas)
    ground = np.where(ocean, sea_level_m, dem)
    filled, order, receiver = priority_flood(ground, ~ocean, eps=0.0, globe=True)
    order = order[: np.count_nonzero(~ocean)].astype(np.int32)
    receiver = receiver.astype(np.int32)
    lakes = _lake_labels(filled - ground, areas)
    receiver, _ = two_ring_receivers(
        filled, ~ocean, receiver, lakes > 0, globe=True, flood_order=order
    )
    lakes = lakes.ravel()
    del ground
    count = int(lakes.max())
    first, exits, topo = _drainage(order, receiver, lakes, count)
    submerged = np.flatnonzero(lakes)
    lake_ids = lakes[submerged] - 1
    levels = np.zeros(count)
    levels[lake_ids] = filled.ravel()[submerged]
    del filled
    demand = np.zeros((count, 12))
    net = _monthly_volumes(climate, submerged, width, areas, lake=True)
    for month in range(12):
        demand[:, month] = np.bincount(lake_ids, net[:, month], minlength=count)
    del net
    land = np.flatnonzero(~ocean.ravel() & (lakes == 0))
    volumes = _monthly_volumes(climate, land, width, areas, lake=False)
    inflow = np.zeros_like(demand)
    destination = first[land] + 1
    for month in range(12):
        inflow[:, month] = np.bincount(destination, volumes[:, month], minlength=count + 1)[1:]
    downstream = first[exits]
    del first, destination
    outflow, _ = monthly_outflow_cascade(topo, downstream, count, inflow, demand)
    available = inflow.sum(axis=1)
    spill = outflow.sum(axis=1)
    linked = downstream >= 0
    np.add.at(available, downstream[linked], spill[linked])
    lake_loss = available - spill
    if not np.allclose(spill, np.maximum(0, available - demand.sum(axis=1)), atol=1e-5):
        raise ValueError("Lake outflow does not close against annual supply")
    receiver[submerged] = -1
    flow = np.zeros(dem.size)
    active = np.zeros(dem.size, dtype=np.uint8)
    monthly = np.empty_like(flow)
    for month in range(12):
        monthly.fill(0)
        monthly[land] = volumes[:, month]
        np.add.at(monthly, exits, outflow[:, month])
        _accumulate_into(order, receiver, monthly)
        flow += monthly
        active += monthly >= REGIME_ACTIVE_DISCHARGE_M3S * MONTH_SECONDS
    source = float(volumes.sum())
    sea = float(flow[ocean.ravel()].sum())
    loss = float(lake_loss.sum())
    residual = source - loss - sea
    if abs(residual) > 1e-9 * max(1, source, sea):
        raise ValueError("Global water budget did not close")
    seconds = 12 * MONTH_SECONDS
    flow /= seconds
    bodies = -lakes
    bodies[ocean.ravel()] = OCEAN
    _river_ids(order, receiver, bodies, flow, active)
    budget = {
        "land_runoff_m3s": source / seconds,
        "net_lake_loss_m3s": loss / seconds,
        "ocean_inflow_m3s": sea / seconds,
        "residual_m3s": residual / seconds,
        "terminal_basins": int(np.count_nonzero(spill == 0)),
        "overflow_lakes": int(np.count_nonzero(spill > 0)),
    }
    return WorldWater(
        receiver.reshape(dem.shape),
        bodies.reshape(dem.shape),
        flow.reshape(dem.shape),
        active.reshape(dem.shape),
        levels,
        exits,
        spill / seconds,
        budget,
    )
