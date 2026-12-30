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


@njit(cache=True)
def endpoints(links: np.ndarray) -> np.ndarray:
    result = np.arange(len(links))
    for cell in range(len(links)):
        if links[cell] >= 0:
            result[cell] = links[cell]
    for _ in range(32):
        changed = False
        for cell in range(len(links)):
            target = result[cell]
            if result[target] != target:
                result[cell] = result[target]
                changed = True
        if not changed:
            break
    if np.any(links[result] >= 0):
        raise ValueError("Cyclic drainage")
    return result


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
) -> tuple[np.ndarray, list[dict[str, Any]], np.ndarray, dict[str, int]]:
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
        return pools, [], locked, counts
    anchors = (data.submerged() & ~isolated) | (
        (data.outside_parent >= 0) & (data.return_index < 0)
    )
    if not anchors.any():
        counts["unresolved"] = counts["isolated"]
        return pools, [], locked, counts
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
    return pools, records, locked, counts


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
    for lake in lakes[np.argsort(-water.lake_outflow_m3s[lakes])]:
        port = starts[lake]
        cells = np.flatnonzero(parents == port)
        desired = port
        while body[desired] >= 0:
            desired = water.receiver.flat[desired]
        wanted = body[desired]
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
    _low_paths(surface, filled, graph, adjusted, np.full_like(receiver, -1))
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
    pools, records, locked, coastal = coast(
        data, graph, vectors, areas, receiver, root, level, parent
    )
    codes = data.receiving_body.copy()
    reclassified = data.submerged() & (receiver >= 0)
    codes[reclassified] = 0
    local_lakes = dict(parent.audit.get("local_lakes", {})) if parent else {}
    first_code = -len(root.water.lake_outlets) - len(local_lakes) - 1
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
        paths, caps = [], np.full(len(codes), np.inf)
    levels = data.filled_m.copy()
    for pool in records:
        levels[pool["cells"]] = pool["sill"]
    if records:
        locked |= ((graph >= 0) & (pools[graph] >= 0)).any(axis=1)
    ground = data.ground_m
    for iteration in range(2):
        monthly, ledger, flow, area, visible = accounting(
            receiver, bridges, sources, area_sources, pools, records, wet, TIERS[data.depth - 1]
        )
        channels = visible | (np.isfinite(caps) & ~wet)
        ground = condition(
            ground, graph, channels, receiver, wet, levels, caps, locked | pinned, level.ratio
        )
        if iteration == 0:
            receiver = tributaries(
                ground, graph, vectors, channels, receiver, bridges, wet, levels, locked
            )
    links = np.maximum(receiver, bridges)
    ends = endpoints(links)
    for item in paths:
        start = item["start"]
        item["actual"] = int(codes[ends[start]]) if start >= 0 else -item["lake"]
        item["visible"] = bool(start >= 0 and visible[start])
        item["rise"] = (
            float(ground[start] - root.water.lake_levels_m[item["lake"] - 1])
            if start >= 0
            else None
        )
    if not np.isfinite(ground).all():
        raise ValueError("Invalid repaired cube terrain")
    outgoing = monthly[(links < 0) & (pools < 0)].sum(axis=0)
    for row in ledger:
        outgoing += np.add(row["storage_m3s"], row["net_loss_m3s"])
    if not np.allclose(outgoing, initial, atol=1e-7, rtol=1e-10):
        raise ValueError("Unbalanced monthly simple drainage")
    for index, entry in enumerate(ledger):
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
        wet | (data.outside_parent >= 0),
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
