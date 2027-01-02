"""Whole-planet S2 drainage on the authoritative pixel-centred elevation raster."""

from __future__ import annotations

import math
import sys
from dataclasses import dataclass
from graphlib import TopologicalSorter
from typing import TYPE_CHECKING

import numpy as np
from scipy import ndimage

from ._erosion_kernels import _accumulate_into
from ._kernel_runtime import njit
from .channel_thresholds import CHANNEL_Q_M3S as CHANNEL_Q_M3S
from .channel_thresholds import MONTH_SECONDS as MONTH_SECONDS
from .prog_erosion import (
    LAKE_MIN_FILL_M,
    LAKE_MMU_KM2,
    REGIME_ACTIVE_DISCHARGE_M3S,
    RUNOFF_REFERENCE_MM,
    monthly_outflow_cascade,
    priority_flood,
)
from .river_routing import two_ring_receivers

if TYPE_CHECKING:
    from collections.abc import Callable

    from .world_runoff import ClimateRunoff

OCEAN = np.iinfo(np.int32).min
SHORE_DTYPE = np.dtype([("pixel", "<i4"), ("pool", "<i4"), ("fraction", "<f8"), ("sink", "?")])
RIVER_Q_M3S = {"truth": 50.0, "720m": CHANNEL_Q_M3S, "90m": 0.1, "30m": 0.01}
RIVER_AREA_KM2 = {
    tier: minimum * 12 * MONTH_SECONDS / (RUNOFF_REFERENCE_MM * 1000)
    for tier, minimum in RIVER_Q_M3S.items()
}


def river_mask(tier: str, discharge_m3s: np.ndarray, catchment_km2: np.ndarray) -> np.ndarray:
    """Apply both cartographic limits at the same pixel, never to pooled tributaries."""
    if discharge_m3s.shape != catchment_km2.shape:
        raise ValueError("Mismatched river discharge and contributing area")
    return np.asarray(
        (discharge_m3s >= RIVER_Q_M3S[tier]) & (catchment_km2 >= RIVER_AREA_KM2[tier])
    )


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
    catchment_km2: np.ndarray | None = None
    lake_basins: np.ndarray | None = None
    lake_shores: np.ndarray | None = None

    def dry_ends(self) -> np.ndarray:
        if self.lake_shores is None:
            return np.empty(0, dtype=SHORE_DTYPE)
        return np.asarray(self.lake_shores[self.lake_shores["sink"]])

    def dry_share(self, cells: np.ndarray) -> np.ndarray:
        shares = np.ones(len(cells))
        if self.lake_shores is not None and len(self.lake_shores):
            shore = self.lake_shores
            indices = np.searchsorted(shore["pixel"], cells).clip(max=len(shore) - 1)
            matched = shore["pixel"][indices] == cells
            shares[matched] -= shore["fraction"][indices[matched]]
        return shares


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
    return np.asarray(classify_lakes(sizes, labels[depth > LAKE_MIN_FILL_M])[labels])


def classify_lakes(sizes: np.ndarray, deep_labels: np.ndarray) -> np.ndarray:
    """Map connected fill regions to lake identifiers after area and depth filtering."""
    keep = np.zeros(len(sizes), dtype=bool)
    keep[deep_labels] = True
    keep &= sizes >= LAKE_MMU_KM2
    keep[0] = False
    return np.asarray(np.cumsum(keep, dtype=np.int32) * keep)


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
    channels: np.ndarray,
    active: np.ndarray,
) -> None:
    """Name a reach by its global downstream pixel; split at confluences or regime changes."""
    donors = np.zeros(len(receiver), dtype=np.uint8)
    for cell in order:
        if bodies[cell] == 0 and channels[cell]:
            donors[receiver[cell]] += 1
    for cell in order:
        if bodies[cell] != 0 or not channels[cell]:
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


@njit(cache=True)
def _first_station(
    receiver: np.ndarray, bodies: np.ndarray, stations: np.ndarray, sinks: np.ndarray
) -> np.ndarray:
    """Resolve each land source to its first lake, requested station or unobserved sea."""
    first = np.full(len(receiver), -2, np.int32)
    for index, body in enumerate(bodies):
        if body == OCEAN:
            first[index] = -1
        elif body < 0:
            first[index] = len(stations) - body - 1
    for sink in sinks:
        first[sink["pixel"]] = len(stations) + sink["pool"]
    for index, pixel in enumerate(stations):
        first[pixel] = index
    for start in range(len(receiver)):
        pixel = start
        while first[pixel] == -2:
            first[pixel] = -3
            pixel = receiver[pixel]
            if pixel < 0 or pixel >= len(receiver):
                raise ValueError("Broken dry receiver")
        node = first[pixel]
        if node == -3:
            raise ValueError("Cycle in dry receivers")
        pixel = start
        while first[pixel] == -3:
            first[pixel] = node
            pixel = receiver[pixel]
    return first


@dataclass(frozen=True)
class LakeBudget:
    """Monthly volumes by root lake, including upstream spills exactly once."""

    supply_m3: np.ndarray
    demand_m3: np.ndarray
    spill_m3: np.ndarray
    annual_loss_m3: np.ndarray

    def storage_change_m3(self, lake: int) -> np.ndarray | None:
        """A terminal basin has no resolved water level or monthly actual evaporation."""
        if not self.spill_m3[lake].any():
            return None
        return np.asarray(self.supply_m3[lake] - self.demand_m3[lake] - self.spill_m3[lake])


def _lake_budget(
    order: np.ndarray, downstream: np.ndarray, local: np.ndarray, demand: np.ndarray
) -> LakeBudget:
    """Sum contributors before the annual merge; bound cancellation at the supply scale."""
    spill, _ = monthly_outflow_cascade(order, downstream, len(order), local, demand)
    supply = local.copy()
    linked = downstream >= 0
    np.add.at(supply, downstream[linked], spill[linked])
    annual_supply = local.sum(axis=1)
    annual_spill = spill.sum(axis=1)
    np.add.at(annual_supply, downstream[linked], annual_spill[linked])
    expected = np.maximum(0, annual_supply - demand.sum(axis=1))
    roundoff_m3 = local.shape[1] * np.spacing(annual_supply)
    if not np.allclose(annual_spill, expected, atol=np.maximum(1e-5, roundoff_m3)):
        raise ValueError("Lake outflow does not close against annual supply")
    return LakeBudget(supply, demand, spill, annual_supply - annual_spill)


@dataclass(frozen=True)
class _MonthlyBasins:
    first: np.ndarray
    order: np.ndarray
    downstream: np.ndarray
    local_m3: np.ndarray
    demand_m3: np.ndarray


def _monthly_basins(
    water: WorldWater, stations: np.ndarray, volumes_m3: Callable[[np.ndarray, bool], np.ndarray]
) -> _MonthlyBasins:
    """Without station cuts, collect the complete catchment of every lake."""
    bodies = water.bodies.ravel()
    receiver = water.receiver.ravel()
    sinks = water.dry_ends()
    first = _first_station(receiver, bodies, stations, sinks)
    targets = np.r_[receiver[stations], water.lake_outlets]
    downstream = np.full(len(targets), -1, np.int32)
    valid = targets >= 0
    downstream[valid] = first[targets[valid]]
    if len(sinks):
        slots = first[sinks["pixel"]]
        gauged = slots < len(stations)
        downstream[slots[gauged]] = len(stations) + sinks["pool"][gauged]
    graph: TopologicalSorter[int] = TopologicalSorter()
    for node, target in enumerate(downstream):
        graph.add(node)
        if target >= 0:
            graph.add(int(target), node)
    order = np.array(list(graph.static_order()), dtype=np.int32)
    if len(stations):
        needed = np.arange(len(order)) < len(stations)
        for node in reversed(order):
            target = downstream[node]
            if target >= 0:
                needed[node] |= needed[target]
        selected = np.flatnonzero((first >= 0) & needed[first])
    else:
        selected = np.flatnonzero(first >= 0)
    volume = np.zeros((len(order), 12))
    demand = np.zeros_like(volume)
    for cells, table, lake in (
        (selected[bodies[selected] >= 0], volume, False),
        (selected[(bodies[selected] < 0) & (bodies[selected] != OCEAN)], demand, True),
    ):
        for start in range(0, len(cells), 262_144):
            chunk = cells[start : start + 262_144]
            monthly = volumes_m3(chunk, lake)
            if not lake and water.lake_shores is not None:
                monthly *= water.dry_share(chunk)[:, None]
            np.add.at(table, first[chunk], monthly)
    if water.lake_shores is not None:
        shore = water.lake_shores
        if len(stations):
            shore = shore[needed[len(stations) + shore["pool"]]]
        loss = volumes_m3(shore["pixel"], True) * shore["fraction"][:, None]
        np.add.at(demand, len(stations) + shore["pool"], loss)
    return _MonthlyBasins(first, order, downstream, volume, demand)


def _volume_sampler(
    water: WorldWater, climate: ClimateRunoff, radius_km: float
) -> tuple[np.ndarray, Callable[[np.ndarray, bool], np.ndarray]]:
    if water.receiver.ndim == 3:
        from .cube_hydrology import CubeClimate, face_areas_km2

        areas = face_areas_km2(water.receiver.shape[1], radius_km)
        return areas, CubeClimate(climate, areas).volumes
    height, width = water.receiver.shape
    areas = pixel_areas_km2(height, radius_km)
    return areas, lambda cells, lake: _monthly_volumes(climate, cells, width, areas, lake=lake)


class LakeReplay:
    """Keep the root climate and lake area fixed while rerouting dry sources."""

    def __init__(self, water: WorldWater, climate: ClimateRunoff, radius_km: float) -> None:
        if not 0 < radius_km < math.inf:
            raise ValueError("Invalid lake replay radius")
        self.water = water
        self.climate = climate
        self.areas, self._sample = _volume_sampler(water, climate, radius_km)
        table = _monthly_basins(water, np.empty(0, np.int32), self._sample)
        self.basins = table
        self.root = _lake_budget(table.order, table.downstream, table.local_m3, table.demand_m3)
        if not np.allclose(
            self.root.spill_m3.mean(axis=1) / MONTH_SECONDS,
            water.lake_outflow_m3s,
            rtol=1e-9,
            atol=1e-10,
        ):
            raise ValueError("Monthly replay does not match the registered lake outflow")

    def replace_sources(
        self, pixels: np.ndarray, destinations: np.ndarray, shares: np.ndarray
    ) -> LakeBudget:
        """Replace complete root source partitions, never the throughflow of a tile.

        Each share names the first receiving root body (negative lake code or OCEAN).
        Submit the union of active patches on every trial, not incremental edits.
        """
        table = self.basins
        if (
            pixels.ndim != 1
            or pixels.shape != destinations.shape
            or pixels.shape != shares.shape
            or pixels.dtype.kind not in "iu"
            or destinations.dtype.kind != "i"
            or shares.dtype.kind not in "iuf"
            or np.any((pixels < 0) | (pixels >= table.first.size))
            or np.any(self.water.bodies.ravel()[pixels] < 0)
            or np.any(
                (destinations != OCEAN) & ((destinations >= 0) | (destinations < -len(table.order)))
            )
            or not np.isfinite(shares).all()
            or (shares <= 0).any()
        ):
            raise ValueError("Invalid lake source replacement")
        order = np.lexsort((shares, destinations, pixels))
        cells, inverse = np.unique(pixels[order], return_inverse=True)
        weights = shares[order].astype(np.float64)
        totals = np.bincount(inverse, weights)
        if not np.allclose(totals, 1, atol=1e-12, rtol=0):
            raise ValueError("Overlapping or incomplete lake source partitions")
        old = table.first[cells][inverse]
        codes = destinations[order].astype(np.int64)
        new = np.where(codes == OCEAN, -1, -codes - 1)
        changed = np.flatnonzero(old != new)
        if not changed.size:
            return self.root
        local = table.local_m3.copy()
        for start in range(0, len(changed), 262_144):
            chunk = changed[start : start + 262_144]
            sources = cells[inverse[chunk]]
            monthly = self._sample(sources, False)
            monthly *= self.water.dry_share(sources)[:, None]
            moved = monthly * weights[chunk, None]
            for targets, sign in ((old[chunk], -1), (new[chunk], 1)):
                send = targets >= 0
                np.add.at(local, targets[send], sign * moved[send])
        return self._replay(local)

    def reroute_inflows(self, delta_m3s: np.ndarray) -> LakeBudget:
        """Apply net dry-catchment transfers before running the monthly spill cascade."""
        if delta_m3s.shape != self.basins.local_m3.shape or not np.isfinite(delta_m3s).all():
            raise ValueError("Expected a finite monthly inflow change for every lake")
        return self._replay(self.basins.local_m3 + delta_m3s * MONTH_SECONDS)

    def _replay(self, local: np.ndarray) -> LakeBudget:
        table = self.basins
        if np.any(local < -1e-10 * np.maximum(1, table.local_m3)):
            raise ValueError("Lake replacement overdraws its catchment")
        return _lake_budget(table.order, table.downstream, np.maximum(local, 0), table.demand_m3)


def monthly_discharge_m3s(
    water: WorldWater,
    climate: ClimateRunoff,
    radius_km: float,
    pixels: np.ndarray,
    *,
    upstream_spills_m3s: np.ndarray | None = None,
) -> np.ndarray:
    """Replay only the monthly basins needed by land gauges and sea contacts.

    A gauge is a zero-demand pass-through node in the existing lake cascade.
    Its local catchment excludes upstream gauges, so nested observations do not
    double count. The optional spill buffer only covers lakes upstream of these stations.
    """
    bodies = water.bodies.ravel()
    receiver = water.receiver.ravel()
    if (
        pixels.ndim != 1
        or not np.issubdtype(pixels.dtype, np.integer)
        or (pixels < 0).any()
        or (pixels >= receiver.size).any()
        or not math.isfinite(radius_km)
        or radius_km <= 0
    ):
        raise ValueError("Invalid monthly station registration")
    stations, inverse = np.unique(pixels, return_inverse=True)
    if upstream_spills_m3s is not None:
        upstream_spills_m3s.fill(0)
    if not len(stations):
        return np.empty((0, 12))
    if ((bodies[stations] < 0) & (bodies[stations] != OCEAN)).any():
        raise ValueError("Use a lake outlet, not a submerged gauge")
    _, sample = _volume_sampler(water, climate, radius_km)
    table = _monthly_basins(water, stations, sample)
    outflow, _ = monthly_outflow_cascade(
        table.order, table.downstream, len(table.order), table.local_m3, table.demand_m3
    )
    result = outflow[: len(stations)] / MONTH_SECONDS
    if upstream_spills_m3s is not None:
        upstream_spills_m3s[:] = outflow[len(stations) :] / MONTH_SECONDS
    if not np.allclose(
        result.mean(axis=1), water.discharge_m3s.ravel()[stations], rtol=1e-9, atol=1e-10
    ):
        raise ValueError("Monthly replay does not match the registered discharge")
    return np.asarray(result[inverse])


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
    del ground

    def volumes_m3(cells: np.ndarray, lake: bool) -> np.ndarray:
        return _monthly_volumes(climate, cells, width, areas, lake=lake)

    levels = lake_levels(lakes, filled)
    del filled
    return route_world_water(ocean, order, receiver, lakes, levels, volumes_m3)


def lake_levels(lakes: np.ndarray, filled: np.ndarray) -> np.ndarray:
    """Extract one elevation per positive lake label before releasing the filled globe."""
    levels = np.zeros(int(lakes.max()))
    submerged = np.flatnonzero(lakes)
    levels[lakes.ravel()[submerged] - 1] = filled.ravel()[submerged]
    return levels


@njit(cache=True)
def add_lake_volumes(target: np.ndarray, ids: np.ndarray, volumes: np.ndarray) -> None:
    """Visit each contributing pixel once, in the original per-lake summation order."""
    for index, lake in enumerate(ids):
        if lake >= 0:
            for month in range(12):
                target[lake, month] += volumes[index, month]


@dataclass(frozen=True)
class RunoffSeries:
    """Retain the original annual reduction order independently of monthly routing."""

    total_m3: float
    month_m3: Callable[[int], np.ndarray]

    @classmethod
    def dense(cls, values: np.ndarray, ids: np.ndarray, inflow: np.ndarray) -> RunoffSeries:
        add_lake_volumes(inflow, ids, values)
        return cls(float(values.sum()), lambda month: values[:, month])


_ACTIVE_VOLUME_M3 = REGIME_ACTIVE_DISCHARGE_M3S * MONTH_SECONDS


@njit(cache=True)
def _record_month(monthly: np.ndarray, flow: np.ndarray, active: np.ndarray) -> None:
    """Accumulate the observed month and clear only populated cells for the next pass."""
    for pixel, amount in enumerate(monthly):
        if amount != 0:
            flow[pixel] += amount
            active[pixel] += amount >= _ACTIVE_VOLUME_M3
            monthly[pixel] = 0.0


def _record_month_batched(monthly: np.ndarray, flow: np.ndarray, active: np.ndarray) -> None:
    populated = monthly != 0
    np.add(flow, monthly, out=flow, where=populated)
    np.add(active, monthly >= _ACTIVE_VOLUME_M3, out=active, where=populated)
    np.copyto(monthly, 0.0, where=populated)


def route_world_water(
    ocean: np.ndarray,
    order: np.ndarray,
    receiver: np.ndarray,
    lakes: np.ndarray,
    levels: np.ndarray,
    volumes_m3: Callable[[np.ndarray, bool], np.ndarray],
    *,
    cell_areas_km2: np.ndarray | None = None,
    runoff_series: Callable[[np.ndarray, np.ndarray, np.ndarray], RunoffSeries] | None = None,
    observe_month: Callable[[int, np.ndarray, np.ndarray, LakeBudget], None] | None = None,
) -> WorldWater:
    """Route a downstream-first graph. Consume flat receivers and sample monthly volumes by ID."""
    lakes = lakes.ravel()
    count = len(levels)
    if receiver.shape != (ocean.size,) or lakes.size != ocean.size or count != lakes.max():
        raise ValueError("Mismatched drainage graph, lake levels or ocean mask")
    first, exits, topo = _drainage(order, receiver, lakes, count)
    submerged = np.flatnonzero(lakes)
    lake_ids = lakes[submerged] - 1
    demand = np.zeros((count, 12))
    for start in range(0, len(submerged), 131072):
        batch = slice(start, start + 131072)
        add_lake_volumes(demand, lake_ids[batch], volumes_m3(submerged[batch], True))
    land = np.flatnonzero(~ocean.ravel() & (lakes == 0)).astype(order.dtype, copy=False)
    inflow = np.zeros_like(demand)
    destination = first[land]
    downstream = first[exits]
    del first
    volumes = (
        runoff_series(land, destination, inflow)
        if runoff_series
        else RunoffSeries.dense(volumes_m3(land, False), destination, inflow)
    )
    lakes_monthly = _lake_budget(topo, downstream, inflow, demand)
    outflow = lakes_monthly.spill_m3
    spill = outflow.sum(axis=1)
    lake_loss = lakes_monthly.annual_loss_m3
    receiver[submerged] = -1
    flow = np.zeros(ocean.size)
    active = np.zeros(ocean.size, dtype=np.uint8)
    monthly = np.zeros_like(flow)
    record = _record_month_batched if sys.platform == "emscripten" else _record_month
    for month in range(12):
        runoff = volumes.month_m3(month)
        monthly[land] = runoff
        np.add.at(monthly, exits, outflow[:, month])
        _accumulate_into(order, receiver, monthly)
        if observe_month is not None:
            observe_month(month, monthly, runoff, lakes_monthly)
        del runoff
        record(monthly, flow, active)
    source = volumes.total_m3
    del volumes, monthly
    catchment = None
    if cell_areas_km2 is not None:
        catchment = np.broadcast_to(cell_areas_km2, ocean.shape).astype(float, order="C")
        catchment[ocean] = 0
        basin = np.bincount(destination + 1, catchment.ravel()[land], minlength=count + 1)[1:]
        basin += np.bincount(lake_ids, catchment.ravel()[submerged], minlength=count)
        for lake in topo:
            if spill[lake] > 0:
                catchment.flat[exits[lake]] += basin[lake]
                if downstream[lake] >= 0:
                    basin[downstream[lake]] += basin[lake]
        _accumulate_into(order, receiver, catchment)
    del destination, land
    sea = float(flow[ocean.ravel()].sum())
    loss = float(lake_loss.sum())
    residual = source - loss - sea
    if abs(residual) > 1e-9 * max(1, source, sea):
        raise ValueError("Global water budget did not close")
    seconds = 12 * MONTH_SECONDS
    flow /= seconds
    bodies = -lakes
    bodies[ocean.ravel()] = OCEAN
    channels = (
        flow >= RIVER_Q_M3S["truth"]
        if catchment is None
        else river_mask("truth", flow, catchment.ravel())
    )
    _river_ids(order, receiver, bodies, channels, active)
    budget = {
        "land_runoff_m3s": source / seconds,
        "net_lake_loss_m3s": loss / seconds,
        "ocean_inflow_m3s": sea / seconds,
        "residual_m3s": residual / seconds,
        "terminal_basins": int(np.count_nonzero(spill == 0)),
        "overflow_lakes": int(np.count_nonzero(spill > 0)),
    }
    return WorldWater(
        receiver.reshape(ocean.shape),
        bodies.reshape(ocean.shape),
        flow.reshape(ocean.shape),
        active.reshape(ocean.shape),
        levels,
        exits,
        spill / seconds,
        budget,
        catchment,
    )
