"""Fit registered cube channels and retain disconnected coastal water behind its sill."""

from __future__ import annotations

import heapq
from dataclasses import replace
from graphlib import TopologicalSorter
from typing import TYPE_CHECKING, Any

import numpy as np
from numba import njit
from scipy.spatial import cKDTree

from .cube_drainage import _indices, _low_paths, _parent_ids
from .cube_grid import cell_index, from_engine_xyz, pixel_stencils
from .cube_hydrology import flood
from .cube_snapshot import TIERS
from .cube_valleys import GRADE_M
from .river_routing import accumulate
from .river_routing import endpoints as endpoints
from .world_hydrology import MONTH_SECONDS, OCEAN, river_mask
from .world_runoff import ClimateRunoff

if TYPE_CHECKING:
    from .cube_drainage import CubeDrainage
    from .cube_grid import CubeLevel
    from .terrain_pyramid import TerrainPyramid


@njit(cache=True)
def clusters(active: np.ndarray, adjacent: np.ndarray) -> np.ndarray:
    owner = np.full(len(active), -1, np.int32)
    queue = np.empty(len(active), np.int32)
    count = 0
    for cell in np.flatnonzero(active):
        if owner[cell] >= 0:
            continue
        owner[cell] = count
        queue[0] = cell
        first, end = 0, 1
        while first < end:
            for near in adjacent[queue[first]]:
                if near >= 0 and active[near] and owner[near] < 0:
                    owner[near] = count
                    queue[end] = near
                    end += 1
            first += 1
        count += 1
    return owner


def local_sources(links: np.ndarray, totals: np.ndarray) -> np.ndarray:
    local = totals.copy()
    inside = links >= 0
    np.add.at(local, links[inside], -totals[inside])
    if local.min() < -1e-7:
        raise ValueError("Negative source in cube drainage")
    return local.clip(min=0)


def coast(
    data: CubeDrainage,
    graph: np.ndarray,
    vectors: np.ndarray,
    areas: np.ndarray,
    receiver: np.ndarray,
    root: TerrainPyramid,
    level: CubeLevel,
    parent: CubeDrainage | None,
) -> tuple[np.ndarray, list[dict[str, Any]], np.ndarray, np.ndarray, dict[str, int]]:
    """Keep the coastal divide intact. Flood isolated depressions to their first sill."""
    sea = root.meta["sea_level_m"]
    sides = graph[:, [1, 3, 5, 7]]
    ocean = data.submerged() & (data.receiving_body == OCEAN)
    labels = clusters(ocean, sides)
    rim = (sides < 0).any(axis=1)
    unresolved = np.zeros(len(ocean), bool)
    open_sea = np.zeros(len(ocean), bool)
    if ocean.any():
        edge = np.flatnonzero(ocean & rim)
        adjacent = pixel_stencils(data.pixels[edge], level.size).reshape(-1, 9)[:, [1, 3, 5, 7]]
        outside = _parent_ids(adjacent, level.size, level.ratio)
        if parent is None:
            sea_contact = root.water.bodies.ravel()[outside] == OCEAN
        else:
            slots = _indices(parent.pixels, outside)
            sea_contact = (
                (slots >= 0) & parent.submerged()[slots] & (parent.receiving_body[slots] == OCEAN)
            )
        proof = (sides[edge] < 0) & (adjacent >= 0) & sea_contact
        open_sea = np.isin(labels, labels[edge[proof.any(axis=1)]])
        unresolved = np.isin(labels, labels[edge]) & ~open_sea
    isolated = ocean & ~(open_sea | unresolved)
    locked = np.zeros(len(ocean), bool)
    pools = np.full(len(ocean), -1, np.int32)
    counts = {
        "isolated": len(np.unique(labels[isolated])),
        "uncertain_edge": len(np.unique(labels[unresolved])),
    }
    if not isolated.any():
        return pools, [], locked, open_sea, counts
    anchors = (
        data.dry_mask()
        | (data.submerged() & ~isolated)
        | ((data.outside_parent >= 0) & (data.return_index < 0))
    )
    if not anchors.any():
        counts["unresolved"] = counts["isolated"]
        return pools, [], locked, open_sea, counts
    table = graph.copy()
    table[:, [0, 2, 6, 8]] = -1
    base = np.where(data.submerged() & ~isolated, data.filled_m, data.ground_m)
    filled, order, links = flood(base, anchors, table.reshape(-1, 3, 3), vectors, sparse=True)
    basins = clusters((filled > base) & ~anchors, sides)
    connected = isolated.copy()
    for cell in order[::-1]:
        if connected[cell] and links[cell] >= 0:
            connected[links[cell]] = True
    chosen = np.unique(basins[connected & (base <= sea)])
    chosen = chosen[chosen >= 0]
    selected = np.isin(basins, chosen)
    pools[selected] = np.searchsorted(chosen, basins[selected])
    first = order[pools[order] >= 0]
    _, positions = np.unique(pools[first], return_index=True)
    exits = links[first[positions]]
    if np.any(pools[exits] >= 0):
        raise ValueError("Invalid coastal sill")
    receiver[selected] = -1
    receiver[isolated & ~selected] = links[isolated & ~selected]
    heads = np.r_[exits, np.flatnonzero(isolated & ~selected)]
    for start in heads:
        cell = start
        while not (anchors[cell] or selected[cell] or locked[cell]):
            locked[cell] = True
            receiver[cell] = links[cell]
            cell = links[cell]
    counts["uncertain_rim_pools"] = len(np.unique(pools[selected & rim]))
    counts["isolated_pixels"] = int(isolated.sum())
    counts["drained_pixels"] = int((isolated & ~selected).sum())
    climate = ClimateRunoff.read(root.planet)
    climate_tree = (
        cKDTree(from_engine_xyz(climate.positions)) if climate.face_size is None else None
    )
    records = []
    for index, outlet in enumerate(exits):
        cells = np.flatnonzero(pools == index)
        sill = filled[cells[0]]
        if np.ptp(filled[cells]) >= 1e-8:
            raise ValueError("Inconsistent coastal sill")
        weight = areas[cells] * 1e6
        ground = base[cells]
        if climate.face_size is not None:
            climate_ids = cell_index(vectors[cells], climate.face_size)
        else:
            assert climate_tree is not None
            climate_ids = climate_tree.query(vectors[cells])[1]
        demand = climate.lake_demand_mm[climate_ids]
        records.append(
            {
                "cells": cells,
                "sill": float(sill),
                "outlet": int(outlet),
                "bed": ground,
                "area": weight,
                "demand": demand,
                "capacity": float((sill - ground) @ weight),
                "initial": float(np.maximum(sea - ground, 0) @ weight),
            }
        )
    return pools, records, locked, open_sea, counts


def month_account(pool: dict[str, Any], supply: np.ndarray) -> dict[str, Any]:
    """Start at inherited sea level and retain water until the actual sill is reached."""
    bed, area = pool["bed"], pool["area"]
    order = np.argsort(bed)
    elevations = np.r_[bed[order], pool["sill"]]
    volumes = np.r_[0, np.cumsum(np.diff(elevations) * np.cumsum(area[order]))]
    volume = min(pool["capacity"], pool["initial"])
    initial = volume
    levels, losses, spills, changes = [], [], [], []
    for month, incoming in enumerate(supply * MONTH_SECONDS):
        level_m = np.interp(volume, volumes, elevations)
        demand = np.sum(pool["demand"][:, month] * area * (bed < level_m)) * 0.001
        loss = min(volume + incoming, demand)
        available = volume + incoming - loss
        spill = max(0.0, available - pool["capacity"])
        updated = min(available, pool["capacity"])
        changes.append((updated - volume) / MONTH_SECONDS)
        spills.append(spill / MONTH_SECONDS)
        losses.append(loss / MONTH_SECONDS)
        volume = updated
        levels.append(float(np.interp(volume, volumes, elevations)))
    if not np.allclose(supply, np.add(spills, losses) + changes, atol=1e-8, rtol=1e-10):
        raise ValueError("Unbalanced coastal storage")
    return {
        "sill_m": pool["sill"],
        "start_m3": initial,
        "capacity_m3": pool["capacity"],
        "levels_m": levels,
        "area_km2": float(area.sum() / 1e6),
        "outlet": pool["outlet"],
        "in_m3s": supply.tolist(),
        "out_m3s": spills,
        "net_loss_m3s": losses,
        "storage_m3s": changes,
        "end_m3": volume,
    }


def route(
    links: np.ndarray, sources: np.ndarray, pools: np.ndarray, records: list[dict[str, Any]]
) -> tuple[np.ndarray, list[dict[str, Any]]]:
    monthly = np.column_stack([accumulate(links, column) for column in sources.T])
    if not records:
        return monthly, []
    ends = endpoints(links)
    outlets = np.array([item["outlet"] for item in records])
    following = pools[ends[outlets]]
    schedule: TopologicalSorter[int] = TopologicalSorter()
    for key, target in enumerate(following):
        schedule.add(key)
        if target >= 0:
            schedule.add(int(target), key)
    supplies = np.array([monthly[pool["cells"]].sum(axis=0) for pool in records])
    ledger: list[dict[str, Any]] = [{} for _ in records]
    for key in schedule.static_order():
        record = month_account(records[key], supplies[key])
        ledger[key] = record
        if following[key] >= 0:
            supplies[following[key]] += record["out_m3s"]
    extra = sources.copy()
    np.add.at(extra, outlets, [record["out_m3s"] for record in ledger])
    for month in range(12):
        monthly[:, month] = accumulate(links, extra[:, month])
    return monthly, ledger


def passage(
    starts: np.ndarray,
    wanted: int,
    destination: np.ndarray,
    surface: np.ndarray,
    graph: np.ndarray,
    fixed: np.ndarray,
    level_m: float,
    radius: int,
) -> np.ndarray | None:
    """Join a natural downstream reach without crossing another lake or a pinned path."""
    costs: dict[int, float] = {}
    heap: list[tuple[float, tuple[int, ...]]] = []
    for start in starts:
        cost = max(0.0, surface[start] - level_m) ** 2
        costs[start] = cost
        heapq.heappush(heap, (cost, (int(start),)))
    while heap:
        cost, path = heapq.heappop(heap)
        cell = path[-1]
        if cost > costs[cell]:
            continue
        if destination[cell] == wanted:
            return np.asarray(path)
        if fixed[cell] or len(path) >= radius:
            continue
        for near in graph[cell]:
            if near < 0 or (fixed[near] and destination[near] != wanted):
                continue
            penalty = max(0.0, surface[near] - level_m) ** 2 + GRADE_M**2
            trial = cost + penalty
            if trial < costs.get(near, np.inf):
                costs[near] = trial
                heapq.heappush(heap, (trial, (*path, int(near))))
    return None


def direct_spills(
    data: CubeDrainage,
    graph: np.ndarray,
    parents: np.ndarray,
    receiver: np.ndarray,
    bridges: np.ndarray,
    codes: np.ndarray,
    sources: np.ndarray,
    areas: np.ndarray,
    area_sources: np.ndarray,
    locked: np.ndarray,
    root: TerrainPyramid,
    level: CubeLevel,
    spills: np.ndarray,
) -> tuple[list[dict[str, Any]], np.ndarray]:
    water = root.water
    starts = water.lake_outlets
    lakes = np.flatnonzero(
        np.isin(starts, np.unique(parents))
        & (water.lake_outflow_m3s > 0)
        & (water.bodies.ravel()[starts] >= 0)
    )
    caps = np.full(len(parents), np.inf)
    paths: list[dict[str, Any]] = []
    if not len(lakes):
        return paths, caps
    mask = (water.bodies < 0) & (water.bodies != OCEAN)
    assert water.catchment_km2 is not None
    lake_areas = np.bincount(
        -water.bodies[mask] - 1, water.catchment_km2[mask], minlength=len(starts)
    )
    fixed = locked | (receiver < 0)
    links = np.maximum(receiver, bridges)
    destination = codes[endpoints(links)]
    body = water.bodies.ravel()
    dry = {int(row["pixel"]): -int(row["pool"]) - 1 for row in water.dry_ends()}
    for lake in lakes[np.argsort(-water.lake_outflow_m3s[lakes])]:
        port = starts[lake]
        cells = np.flatnonzero(parents == port)
        desired = port
        while body[desired] >= 0 and desired not in dry:
            desired = water.receiver.flat[desired]
            if desired < 0:
                raise ValueError("Unregistered dry lake outlet")
        wanted = dry.get(int(desired), int(body[desired]))
        lake_id = -(lake + 1)
        level_m = water.lake_levels_m[lake]
        touches = (
            (codes[graph[cells]] == lake_id) & (graph[cells] >= 0) & data.submerged()[graph[cells]]
        )
        bank = cells[touches.any(axis=1)]
        surface = data.ground_m
        path = None
        for candidates in (bank, cells):
            if not candidates.size:
                continue
            path = passage(
                candidates, wanted, destination, surface, graph, fixed, level_m, level.ratio * 4
            )
            if path is not None:
                break
        if path is None:
            valid = cells[destination[cells] != lake_id]
            if len(valid):
                path = np.array([valid[surface[valid].argmin()]])
            else:
                path = passage(
                    cells,
                    True,
                    destination != lake_id,
                    surface,
                    graph,
                    fixed,
                    level_m,
                    level.ratio * 8,
                )
        if path is not None:
            start = path[0]
            if len(path) > 1:
                receiver[path[:-1]] = path[1:]
                links = np.maximum(receiver, bridges)
                destination = codes[endpoints(links)]
            portion = areas[cells] / areas[cells].sum()
            sources[cells] -= portion[:, None] * spills[lake]
            sources[start] += spills[lake]
            area_sources[start] += lake_areas[lake]
            caps[start] = min(caps[start], level_m)
            fixed[path] = True
        else:
            start = -1
        paths.append(
            {
                "lake": int(lake + 1),
                "start": int(start),
                "wanted": int(wanted),
                "touches": bool(start in bank),
                "flow": float(water.lake_outflow_m3s[lake]),
                "area_km2": float(lake_areas[lake]),
            }
        )
    if sources.min() < -1e-6:
        raise ValueError("Lake spill exceeds local source")
    sources.clip(min=0, out=sources)
    return paths, caps


@njit(cache=True)
def profile(
    ground: np.ndarray,
    receiver: np.ndarray,
    channels: np.ndarray,
    anchors: np.ndarray,
    caps: np.ndarray,
    grade: float,
) -> np.ndarray:
    """Bracket a descending profile between the full cut and full fill solutions."""
    children = np.zeros(len(ground), np.int32)
    active = channels.copy()
    for start in np.flatnonzero(channels):
        target = receiver[start]
        if target >= 0:
            children[target] += 1
            active[target] = True
    order = np.empty(len(ground), np.int32)
    count = 0
    for start in np.flatnonzero(active & (children == 0)):
        order[count] = start
        count += 1
    cut, fill = ground.copy(), ground.copy()
    upper = caps.copy()
    lower = np.full(len(ground), -np.inf)
    upper[anchors] = ground[anchors]
    lower[anchors] = ground[anchors]
    cursor = 0
    while cursor < count:
        cell = order[cursor]
        cursor += 1
        target = receiver[cell]
        if target < 0 or not channels[cell]:
            continue
        cut[target] = min(cut[target], cut[cell] - grade)
        upper[target] = min(upper[target], upper[cell] - grade)
        children[target] -= 1
        if children[target] == 0:
            order[count] = target
            count += 1
    for position in range(count - 1, -1, -1):
        cell = order[position]
        target = receiver[cell]
        if target >= 0 and channels[cell]:
            fill[cell] = max(fill[cell], fill[target] + grade)
            lower[cell] = max(lower[cell], lower[target] + grade)
    fitted = np.maximum(lower, np.minimum(upper, 0.5 * (cut + fill)))
    fitted[anchors] = ground[anchors]
    return np.asarray(fitted)


def condition(
    ground: np.ndarray,
    graph: np.ndarray,
    channels: np.ndarray,
    receiver: np.ndarray,
    wet: np.ndarray,
    levels: np.ndarray,
    caps: np.ndarray,
    locked: np.ndarray,
    ratio: int,
) -> np.ndarray:
    anchors = wet | (graph < 0).any(axis=1) | locked
    original = np.where(wet, levels, ground)
    fitted = profile(original, receiver, channels, anchors, caps, GRADE_M)
    correction = fitted - original
    fixed = anchors | channels | np.isfinite(caps)
    for _ in range(ratio // 2):
        nearby = np.flatnonzero(~fixed & (correction[graph] != 0).any(axis=1))
        values = correction[graph[nearby]]
        correction[nearby] = values.sum(axis=1) / values.shape[1]
    return np.asarray(ground + correction)


@njit(cache=True)
def _bank_mean(values: np.ndarray, stencil: np.ndarray) -> float:
    """Apply the separable binomial filter to a complete cube stencil."""
    sides = values[stencil[1]] + values[stencil[3]] + values[stencil[5]] + values[stencil[7]]
    corners = values[stencil[0]] + values[stencil[2]] + values[stencil[6]] + values[stencil[8]]
    return float((4 * values[stencil[4]] + 2 * sides + corners) / 16)


@njit(cache=True)
def fit_banks(
    original: np.ndarray,
    ground: np.ndarray,
    graph: np.ndarray,
    beds: np.ndarray,
    protected: np.ndarray,
    ratio: int,
    sea: float,
) -> None:
    """Relax curvature of bed displacement, not terrain, within half a parent cell."""
    width = (ratio + 1) // 2
    delta = ground - original
    active = beds & (delta != 0) & ~protected
    if not active.any():
        return
    frontier = np.flatnonzero(active)
    for _ in range(width):
        for cell in frontier:
            for near in graph[cell]:
                if near >= 0 and not protected[near]:
                    active[near] = True
        frontier = np.flatnonzero(active)
    banks = np.flatnonzero(active & ~beds)
    curvature = np.zeros_like(delta)
    updated = np.empty(len(banks))
    for _ in range(width * width):
        for cell in frontier:
            curvature[cell] = delta[cell] - _bank_mean(delta, graph[cell])
        for index, cell in enumerate(banks):
            stencil = graph[cell]
            value = delta[cell] - curvature[cell] + _bank_mean(curvature, stencil)
            lower = upper = delta[cell]
            for near in stencil:
                lower = min(lower, delta[near])
                upper = max(upper, delta[near])
            updated[index] = min(upper, max(lower, value))
        delta[banks] = updated
    for cell in banks:
        height = original[cell] + delta[cell]
        if (height <= sea) == (ground[cell] <= sea):
            ground[cell] = height


def tributaries(
    ground: np.ndarray,
    graph: np.ndarray,
    vectors: np.ndarray,
    channels: np.ndarray,
    receiver: np.ndarray,
    bridges: np.ndarray,
    wet: np.ndarray,
    levels: np.ndarray,
    locked: np.ndarray,
    slope_size: int | None,
) -> np.ndarray:
    """Recompute hillslope drainage against the fitted channels and pinned boundary."""
    links = np.maximum(receiver, bridges)
    keep = channels | locked | wet | (receiver < 0)
    pending = np.flatnonzero(keep & (links >= 0))
    while len(pending):
        targets = links[pending]
        new = targets[~keep[targets]]
        keep[new] = True
        pending = new[links[new] >= 0]
    surface = np.where(wet, levels, ground)
    filled, _, adjusted = flood(surface, keep, graph.reshape(-1, 3, 3), vectors, sparse=True)
    geometry = (vectors, slope_size) if slope_size is not None else None
    _low_paths(surface, filled, graph, adjusted, np.full_like(receiver, -1), geometry)
    adjusted[keep] = receiver[keep]
    return adjusted


def accounting(
    receiver: np.ndarray,
    bridges: np.ndarray,
    sources: np.ndarray,
    area_sources: np.ndarray,
    pools: np.ndarray,
    records: list[dict[str, Any]],
    wet: np.ndarray,
    tier: str,
) -> tuple[np.ndarray, list[dict[str, Any]], np.ndarray, np.ndarray, np.ndarray]:
    links = np.maximum(receiver, bridges)
    monthly, ledger = route(links, sources, pools, records)
    flow = monthly.mean(axis=1)
    area = accumulate(links, area_sources)
    if records:
        ends = endpoints(links)
        outlets = np.array([pool["outlet"] for pool in records])
        following = pools[ends[outlets]]
        pending: TopologicalSorter[int] = TopologicalSorter()
        for key, target in enumerate(following):
            pending.add(key)
            if target >= 0:
                pending.add(int(target), key)
        totals = np.array([area[pool["cells"]].sum() for pool in records])
        extra = area_sources.copy()
        for key in pending.static_order():
            if any(ledger[key]["out_m3s"]):
                extra[outlets[key]] += totals[key]
                if following[key] >= 0:
                    totals[following[key]] += totals[key]
        area = accumulate(links, extra)
    visible = river_mask(tier, flow, area) & ~wet
    return monthly, ledger, flow, area, visible


def child_spills(
    parent: CubeDrainage,
    parents: np.ndarray,
    data: CubeDrainage,
    graph: np.ndarray,
    receiver: np.ndarray,
    bridges: np.ndarray,
    codes: np.ndarray,
    sources: np.ndarray,
    area_sources: np.ndarray,
    areas: np.ndarray,
    fixed: np.ndarray,
) -> tuple[list[dict[str, Any]], np.ndarray]:
    """Concentrate only the prescribed source, not rainfall or external imports."""
    caps = np.full(len(parents), np.inf)
    paths: list[dict[str, Any]] = []
    ports = parent.audit["repair"].get("ports", {})
    if not ports:
        return paths, caps
    destination = codes[endpoints(np.maximum(receiver, bridges))]
    blocked = fixed | (receiver < 0)
    for body, port in ports.items():
        cells = np.flatnonzero(parents == parent.pixels[port["start"]])
        if not cells.size:
            continue
        wanted = port["actual"]
        if wanted == int(body):
            continue
        starts = cells[~blocked[cells]]
        level = port["level_m"]
        direct = starts[destination[starts] == wanted]
        if direct.size:
            path = direct[[np.argmin(abs(data.ground_m[direct] - level))]]
        else:
            corridor = []
            cell = port["start"]
            while cell >= 0:
                corridor.append(parent.pixels[cell])
                cell = parent.receiver[cell]
            inside = np.isin(parents, corridor)
            path = passage(
                starts,
                wanted,
                destination,
                data.ground_m,
                graph,
                blocked | ~inside,
                level,
                int(inside.sum()),
            )
        if path is None:
            continue
        start = int(path[0])
        receiver[path[:-1]] = path[1:]
        if len(path) > 1:
            destination = codes[endpoints(np.maximum(receiver, bridges))]
        blocked[path] = True
        caps[start] = level
        amount = np.asarray(port["monthly_m3s"])
        portion = areas[cells] / areas[cells].sum()
        sources[cells] -= portion[:, None] * amount
        sources[start] += amount
        area_sources[start] += port["area_km2"]
        paths.append(
            {
                "lake": -int(body),
                "start": start,
                "wanted": wanted,
                "flow": float(amount.mean()),
                "area_km2": port["area_km2"],
            }
        )
    if sources.min() < -1e-6:
        raise ValueError("Child lake spill exceeds local source")
    sources.clip(min=0, out=sources)
    return paths, caps


@njit(cache=True)
def shoreline(
    seeds: np.ndarray,
    ground: np.ndarray,
    sides: np.ndarray,
    stops: np.ndarray,
    limit: float,
    seen: np.ndarray,
) -> tuple[np.ndarray, float]:
    """Grow below the first pass to a protected outlet, another body or the perimeter."""
    queue = [(0.0, 0)]
    heapq.heappop(queue)
    marker = seeds[0]
    for seed in seeds:
        seen[seed] = marker
        heapq.heappush(queue, (float(ground[seed]), int(np.int64(seed))))
    basin = [(0, 0.0)]
    basin.pop()
    while queue:
        height, cell = heapq.heappop(queue)
        if height >= limit:
            break
        if stops[cell]:
            limit = height
            break
        basin.append((cell, height))
        for near in sides[cell]:
            if near >= 0 and seen[near] != marker and ground[near] < limit:
                seen[near] = marker
                heapq.heappush(queue, (max(height, ground[near]), int(np.int64(near))))
    while basin and basin[-1][1] >= limit:
        basin.pop()
    return np.asarray([entry[0] for entry in basin], dtype=np.int64), limit


@njit(cache=True)
def _drain_banks(
    cells: np.ndarray,
    graph: np.ndarray,
    receiver: np.ndarray,
    released: np.ndarray,
    codes: np.ndarray,
) -> None:
    """Keep tributaries attached to the same lake across a newly exposed strip."""
    queue = [(0, 0)]
    queue.pop()
    for cell in cells:
        queue.append((int(np.int64(cell)), int(np.int64(codes[cell]))))
    cursor = 0
    while cursor < len(queue):
        cell, body = queue[cursor]
        cursor += 1
        for near in graph[cell]:
            if near >= 0 and released[near] and codes[near] == body:
                released[near] = False
                receiver[near] = cell
                queue.append((int(np.int64(near)), body))


def spill_paths(
    receiver: np.ndarray,
    wet: np.ndarray,
    starts: list[int],
    stages: np.ndarray | None = None,
) -> np.ndarray:
    """Mark spill reaches and optionally propagate downstream stages up their shared beds."""
    fixed = np.zeros(len(wet), bool)
    for start in starts:
        cell = start
        path = []
        while cell >= 0 and not wet[cell] and not fixed[cell]:
            fixed[cell] = True
            path.append(cell)
            cell = receiver[cell]
        if stages is None:
            continue
        for upstream in reversed(path):
            if cell >= 0:
                stages[upstream] = max(stages[upstream], stages[cell])
            cell = upstream
    return fixed


def cap_spill(
    ground: np.ndarray, receiver: np.ndarray, fixed: np.ndarray, start: int, level: float
) -> None:
    """Allow a flat crest when the numerical grade would lift the bed above the lake."""
    cell = start
    while cell >= 0 and not fixed[cell] and ground[cell] > level:
        ground[cell] = level
        cell = receiver[cell]


def fit_shores(
    ground: np.ndarray,
    graph: np.ndarray,
    vectors: np.ndarray,
    wet: np.ndarray,
    codes: np.ndarray,
    levels: np.ndarray,
    receiver: np.ndarray,
    bridges: np.ndarray,
    fixed: np.ndarray,
    inherited: np.ndarray,
    ports: list[int] | None = None,
) -> dict[str, float]:
    """Refit complete inherited lakes on the final bed without capturing a spill route."""
    seeds = np.flatnonzero(inherited)
    if not seeds.size:
        return {}
    sides = graph[:, [1, 3, 5, 7]]
    stops = fixed | (sides < 0).any(axis=1)
    surface = np.where(wet, levels, ground)
    if ports:
        stops |= spill_paths(receiver, wet, ports, surface)
    blocked = stops | wet
    seen = np.full(len(ground), -1, dtype=np.int64)
    released = np.zeros(len(wet), bool)
    overrides = {}
    seeds = seeds[np.argsort(codes[seeds], kind="stable")]
    for group in np.split(seeds, np.flatnonzero(np.diff(codes[seeds])) + 1):
        if stops[group].any():
            continue
        code = codes[group[0]]
        level = levels[group[0]]
        blocked[group] = False
        surface[group] = ground[group]
        cells, sill = shoreline(group, surface, sides, blocked, level, seen)
        blocked[group] = True
        if not cells.size:
            surface[group] = level
            continue
        if sill < level:
            overrides[str(code)] = float(sill)
            released[group] = True
            wet[group] = False
        wet[cells] = True
        blocked[cells] = True
        released[cells] = False
        codes[cells] = code
        levels[cells] = sill
        surface[cells] = sill
        receiver[cells] = -1
    if released.any():
        _drain_banks(np.flatnonzero(wet & (codes != OCEAN)), graph, receiver, released, codes)
        codes[inherited & ~wet] = 0
    if released.any():
        links = np.maximum(receiver, bridges)
        reroute = released[endpoints(links)]
        _, _, updated = flood(
            np.where(wet, levels, ground),
            ~reroute | (bridges >= 0),
            graph.reshape(-1, 3, 3),
            vectors,
            sparse=True,
            return_index=np.where(reroute, bridges, -1),
        )
        receiver[reroute] = updated[reroute]
    return overrides


def marine_contact(
    ground: np.ndarray,
    graph: np.ndarray,
    sea: float,
    open_sea: np.ndarray,
    excluded: np.ndarray,
    wet: np.ndarray,
    codes: np.ndarray,
) -> np.ndarray:
    """Find drowned lake components on the final bed, not all pixels of a lake ID."""
    low = (ground <= sea) & ~excluded
    lakes = low & wet & (codes != OCEAN)
    if not lakes.any() or not open_sea.any():
        return np.zeros(len(wet), bool)
    labels = clusters(low, graph[:, [1, 3, 5, 7]])
    shared = np.intersect1d(labels[low & open_sea], labels[lakes])
    return np.asarray(np.isin(labels, shared) & (codes != OCEAN))


def _bank_contact(
    start: int,
    body: int,
    graph: np.ndarray,
    receiver: np.ndarray,
    codes: np.ndarray,
    wet: np.ndarray,
    ground: np.ndarray,
    level: float,
) -> int:
    """Find the first bank along the fitted crest, before the channel descends."""
    cell = start
    while cell >= 0 and not wet[cell] and ground[cell] >= level - GRADE_M:
        for slot in (1, 3, 5, 7):
            near = graph[cell, slot]
            if near >= 0 and wet[near] and codes[near] == body:
                return int(cell)
        cell = int(receiver[cell])
    return start


def repair(
    root: TerrainPyramid,
    data: CubeDrainage,
    parent: CubeDrainage | None,
    graph: np.ndarray,
    vectors: np.ndarray,
    areas: np.ndarray,
    pinned: np.ndarray,
    spills: np.ndarray,
) -> CubeDrainage:
    """Repair one routed level. Preserve the perimeter and any previously published cores."""
    assert root.grid is not None
    level = root.grid.level(data.depth)
    parents = _parent_ids(data.pixels, level.size, level.ratio)
    original = np.maximum(data.receiver, data.return_index)
    sources = local_sources(original, data.monthly_m3s)
    initial = sources.sum(axis=0)
    area_sources = local_sources(original, data.catchment_km2)
    receiver = data.receiver.copy()
    pools, records, locked, open_sea, coastal = coast(
        data, graph, vectors, areas, receiver, root, level, parent
    )
    codes = data.receiving_body.copy()
    reclassified = data.submerged() & (receiver >= 0)
    codes[reclassified] = 0
    local_lakes = dict(data.audit.get("local_lakes", {}))
    dry = data.dry_mask()
    locked |= dry
    first_code = min(-len(root.water.lake_outlets), min(map(int, local_lakes), default=0)) - 1
    codes[pools >= 0] = first_code - pools[pools >= 0]
    wet = (data.submerged() & ~reclassified) | (pools >= 0)
    bridges = np.where((receiver >= 0) | wet, -1, data.return_index)
    if parent is None:
        paths, caps = direct_spills(
            data,
            graph,
            parents,
            receiver,
            bridges,
            codes,
            sources,
            areas,
            area_sources,
            locked,
            root,
            level,
            spills,
        )
    else:
        paths, caps = child_spills(
            parent,
            parents,
            data,
            graph,
            receiver,
            bridges,
            codes,
            sources,
            area_sources,
            areas,
            locked | pinned,
        )
    levels = data.filled_m.copy()
    for pool in records:
        levels[pool["cells"]] = pool["sill"]
    if records:
        locked |= ((graph >= 0) & (pools[graph] >= 0)).any(axis=1)
    ground = data.ground_m
    ports = {str(-item["lake"]): item["start"] for item in paths if item["start"] >= 0}
    spill_channels = spill_paths(receiver, wet, list(ports.values()))
    beds = spill_channels.copy()
    for iteration in range(2):
        monthly, ledger, flow, area, visible = accounting(
            receiver, bridges, sources, area_sources, pools, records, wet, TIERS[data.depth - 1]
        )
        channels = (visible | spill_channels) & ~dry
        beds |= channels
        ground = condition(
            ground, graph, channels, receiver, wet, levels, caps, locked | pinned, level.ratio
        )
        if iteration == 0:
            receiver = tributaries(
                ground,
                graph,
                vectors,
                channels,
                receiver,
                bridges,
                wet,
                levels,
                locked,
                level.size if data.depth == 3 else None,
            )
    links = np.maximum(receiver, bridges)
    ports.update({str(first_code - key): pool["outlet"] for key, pool in enumerate(records)})
    boundary = pinned | dry | (data.outside_parent >= 0) | (graph < 0).any(axis=1)
    inherited = wet & (codes != OCEAN) & (pools < 0)
    basins = root.water.lake_basins
    if basins is not None:
        known = inherited & (codes >= -len(basins))
        inherited[known] = basins[-codes[known] - 1] < 0
    overrides = fit_shores(
        ground,
        graph,
        vectors,
        wet,
        codes,
        levels,
        receiver,
        bridges,
        boundary,
        inherited,
        list(ports.values()),
    )
    for body, sill in overrides.items():
        record = local_lakes.get(body) or root._body(int(body))
        local_lakes[body] = dict(record, level_m=sill)
        if "monthly_levels_m" in record:
            local_lakes[body]["monthly_levels_m"] = np.minimum(
                record["monthly_levels_m"], sill
            ).tolist()
    protected = boundary | wet | locked
    for body, start in ports.items():
        cap_spill(ground, receiver, protected, start, overrides.get(body, caps[start]))
    sea = root.meta["sea_level_m"]
    joined = marine_contact(
        ground, graph, sea, open_sea, dry | (data.outside_parent >= 0) | (pools >= 0), wet, codes
    )
    dissolved: set[str] = set()
    if joined.any():
        drowned = np.unique(codes[joined & wet])
        coastal["marine_lake_pixels"] = int((joined & wet).sum())
        wet[joined] = True
        codes[joined] = OCEAN
        levels[joined] = sea
        receiver[joined] = -1
        bridges[joined] = -1
        for code in drowned:
            body = str(code)
            if not np.any(wet & (codes == code)):
                dissolved.add(body)
                local_lakes.pop(body, None)
                overrides.pop(body, None)
            elif body in ports and joined[ports[body]]:
                record = local_lakes.get(body) or root._body(int(body))
                record = dict(record, q_m3s=0.0, monthly_outflow_m3s=[0.0] * 12)
                if "downstream" in record:
                    record["downstream"] = None
                local_lakes[body] = record
    if inherited.any() or joined.any():
        for item in paths:
            body = str(-item["lake"])
            start = item["start"]
            if start < 0 or body not in overrides:
                continue
            bank = _bank_contact(
                start, int(body), graph, receiver, codes, wet, ground, overrides[body]
            )
            if bank != start:
                prescribed = (
                    spills[item["lake"] - 1]
                    if parent is None
                    else parent.audit["repair"]["ports"][body]["monthly_m3s"]
                )
                sources[start] -= prescribed
                sources[bank] += prescribed
                area_sources[start] -= item["area_km2"]
                area_sources[bank] += item["area_km2"]
                item.update(start=bank, touches=True)
        monthly, ledger, flow, area, visible = accounting(
            receiver, bridges, sources, area_sources, pools, records, wet, TIERS[data.depth - 1]
        )
        links = np.maximum(receiver, bridges)
    visible &= ~dry
    ends = endpoints(links)
    outlets = {}
    for item in paths:
        start = item["start"]
        body = str(-item["lake"])
        item["actual"] = int(codes[ends[start]]) if start >= 0 else -item["lake"]
        item["visible"] = bool(start >= 0 and visible[start])
        if start < 0:
            item["rise"] = None
            continue
        if parent is None:
            height = float(root.water.lake_levels_m[item["lake"] - 1])
            amount = spills[item["lake"] - 1].tolist()
        else:
            port = parent.audit["repair"]["ports"][body]
            height = port["level_m"]
            amount = port["monthly_m3s"]
        height = overrides.get(body, height)
        item["rise"] = float(ground[start] - height)
        if wet[start] or body in dissolved:
            continue
        outlets[body] = dict(
            start=start,
            actual=item["actual"],
            level_m=height,
            monthly_m3s=amount,
            area_km2=item["area_km2"],
        )
    if data.depth >= 3:
        beds |= visible | np.isfinite(caps)
        beds[receiver[beds & (receiver >= 0)]] = True
        protected = boundary | locked | wet | wet[graph].any(axis=1)
        fit_banks(data.ground_m, ground, graph, beds, protected, level.ratio, sea)
    if not np.isfinite(ground).all():
        raise ValueError("Invalid repaired cube terrain")
    outgoing = monthly[(links < 0) & (pools < 0)].sum(axis=0)
    for row in ledger:
        outgoing += np.add(row["storage_m3s"], row["net_loss_m3s"])
    if not np.allclose(outgoing, initial, atol=1e-7, rtol=1e-10):
        raise ValueError("Unbalanced monthly simple drainage")
    for index, entry in enumerate(ledger):
        start = entry["outlet"]
        if any(entry["out_m3s"]) and not wet[start]:
            outlets[str(first_code - index)] = dict(
                start=start,
                actual=int(codes[ends[start]]),
                level_m=entry["sill_m"],
                monthly_m3s=entry["out_m3s"],
                area_km2=float(area[records[index]["cells"]].sum()),
            )
        local_lakes[str(first_code - index)] = {
            "kind": "lake",
            "level_m": entry["sill_m"],
            "q_m3s": float(np.mean(entry["out_m3s"])),
            "monthly_levels_m": entry["levels_m"],
            "monthly_outflow_m3s": entry["out_m3s"],
        }
    adjustment = ground - data.ground_m
    audit = dict(data.audit)
    audit.update(
        local_lakes=local_lakes,
        repair={
            "maximum_cut_m": float(-adjustment.min(initial=0)),
            "maximum_fill_m": float(adjustment.max(initial=0)),
            "uphill_before": audit["uphill_river_pixels"],
            "coast": coastal,
            "spills": paths,
            "ports": outlets,
            "pools": ledger,
        },
        monthly_residual_m3s=(outgoing - initial).tolist(),
        submerged_pixels=int(wet.sum()),
        river_pixels=int(visible.sum()),
        uphill_river_pixels=int(
            np.count_nonzero(visible & (receiver >= 0) & (ground[receiver] > ground + GRADE_M))
        ),
    )
    filled, _, _ = flood(
        np.where(wet, levels, ground),
        wet | dry | (data.outside_parent >= 0),
        graph.reshape(-1, 3, 3),
        vectors,
        sparse=True,
        return_index=bridges,
    )
    return replace(
        data,
        ground_m=ground,
        filled_m=filled,
        receiver=receiver,
        return_index=bridges,
        receiving_body=codes,
        discharge_m3s=flow,
        catchment_km2=area,
        monthly_m3s=monthly,
        audit=audit,
    )
