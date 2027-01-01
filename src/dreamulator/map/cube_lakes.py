"""Annual equilibrium and spill connections on the exposed beds of closed cube basins."""

from __future__ import annotations

from collections import deque
from dataclasses import replace
from graphlib import TopologicalSorter
from typing import TYPE_CHECKING

import numpy as np

from .cube_grid import pixel_stencils
from .cube_topology import sparse_indices
from .prog_erosion import REGIME_ACTIVE_DISCHARGE_M3S
from .river_routing import accumulate, endpoints
from .world_hydrology import (
    MONTH_SECONDS,
    SHORE_DTYPE,
    WorldWater,
    _lake_budget,
    _river_ids,
    add_lake_volumes,
    river_mask,
)

if TYPE_CHECKING:
    from .cube_hydrology import CubeClimate


def shoreline(
    ground: np.ndarray, costs: np.ndarray, available: float
) -> tuple[np.ndarray, float | None]:
    order = np.argsort(ground, kind="stable")
    heights = ground[order]
    ends = np.r_[np.flatnonzero(np.diff(heights)) + 1, len(heights)]
    total = np.cumsum(costs[order])[ends - 1]
    if available >= total[-1]:
        if not np.isclose(available, total[-1], rtol=1e-10, atol=1e-4):
            raise ValueError("Excess supply in a closed basin")
        return np.ones(len(ground)), None
    affordable = np.flatnonzero(total <= available)
    index = int(affordable[-1] + 1) if affordable.size else 0
    prior = total[index - 1] if index else 0.0
    portion = (available - prior) / (total[index] - prior)
    level = heights[ends[index] - 1]
    return np.where(ground == level, portion, ground < level), float(level)


def low_points(ground: np.ndarray, graph: np.ndarray) -> np.ndarray:
    """Drain flats from all downhill edges first, then seed each remaining closed flat once."""
    height = np.where(graph >= 0, ground[graph], np.inf)
    rows = np.arange(len(ground))
    receiver = graph[rows, height.argmin(axis=1)]
    receiver[ground[receiver] >= ground] = -1
    tied = (height == ground[:, None]) & (graph != rows[:, None])
    flat = np.where(tied, graph, -1)
    visited = receiver >= 0
    queue = deque(np.flatnonzero(visited & tied.any(axis=1)))
    for seed in [None, *np.flatnonzero(~visited & tied.any(axis=1))]:
        if seed is not None:
            if visited[seed]:
                continue
            visited[seed] = True
            queue.append(seed)
        while queue:
            cell = queue.popleft()
            for near in flat[cell]:
                if near >= 0 and not visited[near]:
                    visited[near] = True
                    receiver[near] = cell
                    queue.append(near)
    return np.asarray(receiver)


def passes(
    ground: np.ndarray, graph: np.ndarray, leaf: np.ndarray
) -> tuple[np.ndarray, dict[int, tuple[int, int, int, int, float]], np.ndarray]:
    """Join adjacent catchments at their lowest contact and rank leaves in subtree order."""
    count = int(leaf.max()) + 1
    parent = list(range(count))
    branches: dict[int, tuple[int, int, int, int, float]] = {}

    def root(node: int) -> int:
        while parent[node] != node:
            parent[node] = parent[parent[node]]
            node = parent[node]
        return node

    rows, columns = np.nonzero((graph >= 0) & (leaf[graph] != leaf[:, None]))
    targets = graph[rows, columns]
    heights = np.maximum(ground[rows], ground[targets])
    for index in np.argsort(heights, kind="stable"):
        start, end = rows[index], targets[index]
        left, right = root(leaf[start]), root(leaf[end])
        if left == right:
            continue
        node = len(parent)
        branches[node] = (left, right, start, end, heights[index])
        parent[left] = parent[right] = node
        parent.append(node)
    roots = [node for node, value in enumerate(parent) if value == node]
    stack = roots.copy()
    order = []
    while stack:
        node = stack.pop()
        if node < count:
            order.append(node)
        else:
            stack.extend(reversed(branches[node][:2]))
    lower = np.empty(len(parent), dtype=int)
    lower[order] = np.arange(count)
    for node, branch in branches.items():
        lower[node] = lower[branch[0]]
    return np.asarray(roots), branches, lower


def solve(
    ground: np.ndarray, graph: np.ndarray, credit: np.ndarray, cost: np.ndarray
) -> dict[str, np.ndarray]:
    """Spend each catchment’s annual supply below its sill before transferring any excess."""
    receiver = low_points(ground, graph)
    _, leaf = np.unique(endpoints(receiver), return_inverse=True)
    roots, branches, lower = passes(ground, graph, leaf)
    rank = lower[leaf]
    order = np.argsort(rank, kind="stable")
    roots = roots[np.argsort(lower[roots])]
    groups = np.split(order, np.searchsorted(rank[order], lower[roots][1:]))
    pending = list(zip(roots, groups, strict=True))
    fraction = np.zeros(len(ground))
    pool = np.full(len(ground), -1, dtype=int)
    stage: list[float] = []
    landing: list[int] = []
    available = credit.astype(float, copy=True)

    def assign(cells: np.ndarray, level: float, end: int = -1) -> None:
        pool[cells] = len(stage)
        stage.append(level)
        landing.append(end)

    while pending:
        node, cells = pending.pop()
        if node in branches:
            left, right, start, end, sill = branches[node]
            first = rank[cells] < lower[right]
            below = ground[cells] < sill
            budget = available[cells] - cost[cells] * below
            balances = budget[first].sum(), budget[~first].sum()
            if sum(balances) < 0:
                for child, selected, target, remaining in (
                    (left, first, end, balances[0]),
                    (right, ~first, start, balances[1]),
                ):
                    if remaining <= 0:
                        pending.append((child, cells[selected]))
                        continue
                    fraction[cells[selected & below]] = 1
                    assign(cells[selected], sill, target)
                    available[target] += remaining
                continue
        shares, level = shoreline(ground[cells], cost[cells], available[cells].sum())
        fraction[cells] = shares
        assign(cells, ground[cells].max() if level is None else level)
    assert (pool >= 0).all() and np.all((fraction >= 0) & (fraction <= 1))
    receiver[fraction == 1] = -1
    if not np.array_equal(pool[endpoints(receiver)], pool):
        raise ValueError("A dry channel crossed a basin divide")
    return {
        "receiver": receiver,
        "fraction": fraction,
        "stage": np.array(stage),
        "pool": pool,
        "landing": np.array(landing),
    }


def _pool_ids(owners: np.ndarray, pool: np.ndarray, count: int) -> tuple[np.ndarray, np.ndarray]:
    """Retain one original ID per basin and append additional pools without renaming open lakes."""
    original = owners[np.unique(pool, return_index=True)[1]]
    basins, first = np.unique(original, return_index=True)
    rest = np.ones(len(original), bool)
    rest[first] = False
    ids = np.empty(len(original), np.int32)
    ids[first] = basins
    ids[rest] = np.arange(count, count + rest.sum())
    mapping = np.full(count + rest.sum(), -1, np.int32)
    mapping[ids] = original
    return ids, mapping


def resolve(
    water: WorldWater,
    samples: CubeClimate,
    pixels: np.ndarray,
    ground: np.ndarray,
    incoming: np.ndarray,
    order: np.ndarray,
) -> WorldWater:
    """Replace only closed basins, using the monthly arrivals from the global routing pass."""
    count = len(water.lake_levels_m)
    if not len(pixels):
        return replace(
            water, lake_basins=np.full(count, -1, np.int32), lake_shores=np.empty(0, SHORE_DTYPE)
        )
    codes = water.bodies.ravel()
    owners = -codes[pixels] - 1
    graph = sparse_indices(pixels, pixel_stencils(pixels, len(samples.areas)).reshape(-1, 9))
    graph[owners[graph] != owners[:, None]] = -1
    runoff = samples.volumes(pixels, False)
    demand = samples.volumes(pixels, True)
    result = solve(ground, graph, (incoming + runoff).sum(axis=1), (demand + runoff).sum(axis=1))
    pool, fraction, receiver = result["pool"], result["fraction"], result["receiver"]
    ids, mapping = _pool_ids(owners, pool, count)
    landing = result["landing"]
    linked = landing >= 0
    downstream = np.where(linked, pool[landing], -1)
    topology: TopologicalSorter[int] = TopologicalSorter()
    for node, target in enumerate(downstream):
        topology.add(node)
        if target >= 0:
            topology.add(int(target), node)
    topo = np.array(list(topology.static_order()), np.int32)
    local = np.zeros((len(ids), 12))
    losses = np.zeros_like(local)
    runoff *= 1 - fraction[:, None]
    incoming += runoff
    add_lake_volumes(local, pool, incoming)
    add_lake_volumes(losses, pool, demand * fraction[:, None])
    budget = _lake_budget(topo, downstream, local, losses)
    transfer = budget.spill_m3
    transfer[~linked] = 0
    residual = (budget.supply_m3 - losses - transfer).sum(axis=1)
    if np.any(abs(residual) > 1e-4 + 1e-10 * np.abs(losses).sum(axis=1)):
        raise ValueError("Independent lake budgets did not close")
    np.add.at(incoming, landing[linked], transfer[linked])
    assert water.catchment_km2 is not None
    area = water.catchment_km2.ravel()[pixels]
    basin_area = accumulate(downstream, np.bincount(pool, area))
    np.add.at(area, landing[linked], basin_area[linked])
    water.catchment_km2.ravel()[pixels] = accumulate(receiver, area)
    stops = receiver < 0
    for month in range(12):
        flow = accumulate(receiver, incoming[:, month])
        received = np.bincount(pool[stops], flow[stops], minlength=len(ids))
        if not np.allclose(received, budget.supply_m3[:, month], atol=1e-4, rtol=1e-10):
            raise ValueError("Monthly inflow did not reach its assigned lake")
        incoming[:, month] = flow
    water.discharge_m3s.ravel()[pixels] = incoming.mean(axis=1) / MONTH_SECONDS
    water.active_months.ravel()[pixels] = (
        incoming >= REGIME_ACTIVE_DISCHARGE_M3S * MONTH_SECONDS
    ).sum(axis=1)
    water.receiver.ravel()[pixels] = np.where(stops, -1, pixels[receiver])
    wet = fraction == 1
    codes[codes > 0] = 0
    codes[pixels] = np.where(wet, -ids[pool] - 1, 0)
    channels = river_mask("truth", water.discharge_m3s.ravel(), water.catchment_km2.ravel())
    channels[pixels[stops]] = False
    distances = np.where(stops, 0, 1)
    tail = np.where(stops, np.arange(len(receiver)), receiver)
    while distances[tail].any():
        distances += distances[tail]
        tail = tail[tail]
    dry = pixels[np.argsort(distances, kind="stable")]
    outside = order[~np.isin(order, pixels)]
    _river_ids(
        np.concatenate((dry, outside)),
        water.receiver.ravel(),
        codes,
        channels,
        water.active_months.ravel(),
    )
    partial = ~wet & ((fraction > 0) | stops)
    shores = np.empty(partial.sum(), SHORE_DTYPE)
    shores["pixel"] = pixels[partial]
    shores["pool"] = ids[pool[partial]]
    shores["fraction"] = fraction[partial]
    shores["sink"] = stops[partial]
    levels = np.resize(water.lake_levels_m, len(mapping))
    exits = np.resize(water.lake_outlets, len(mapping))
    spill = np.resize(water.lake_outflow_m3s, len(mapping))
    levels[ids] = result["stage"]
    exits[ids] = np.where(linked, pixels[landing], -1)
    spill[ids] = transfer.mean(axis=1) / MONTH_SECONDS
    totals = water.budget.copy()
    extra = float(runoff.sum() / (12 * MONTH_SECONDS))
    totals["land_runoff_m3s"] += extra
    totals["net_lake_loss_m3s"] += extra - float(residual.sum() / (12 * MONTH_SECONDS))
    totals["residual_m3s"] = (
        totals["land_runoff_m3s"] - totals["net_lake_loss_m3s"] - totals["ocean_inflow_m3s"]
    )
    totals["terminal_basins"] = int((spill == 0).sum())
    totals["overflow_lakes"] = int((spill > 0).sum())
    return replace(
        water,
        lake_levels_m=levels,
        lake_outlets=exits,
        lake_outflow_m3s=spill,
        lake_basins=mapping,
        lake_shores=shores,
        budget=totals,
    )
