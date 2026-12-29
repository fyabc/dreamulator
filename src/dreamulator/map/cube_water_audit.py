"""Compare direct-parent river crossings without pinning the position within an edge."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np

from .cube_grid import Edge, Tile
from .cube_snapshot import TIERS
from .native_water_audit import SMALL_RIVER_LIMIT, SOURCE_LIMIT, _propagate
from .river_routing import accumulate
from .world_hydrology import CHANNEL_Q_M3S, RIVER_Q_M3S, river_mask

if TYPE_CHECKING:
    from .cube_grid import CubeGrid


FLOW_LIMIT = {"720m": 0.03, "90m": 0.01, "30m": 0.005}


def flow_allowance_m3s(tier: str, reference_m3s: float, *, crossing: bool = False) -> float:
    """Apply the child tier's discharge tolerance independently of source budgets."""
    floor = 5.0 if tier == "720m" else RIVER_Q_M3S[tier]
    small_river = CHANNEL_Q_M3S if crossing else min(reference_m3s, CHANNEL_Q_M3S)
    return max(floor, FLOW_LIMIT[tier] * reference_m3s, SMALL_RIVER_LIMIT * small_river)


def _tiles(grid: CubeGrid, depth: int, parent_pixels: np.ndarray, scale: int) -> np.ndarray:
    level = grid.level(depth)
    face_size = level.size // scale
    faces, offsets = np.divmod(parent_pixels, face_size**2)
    rows, cols = np.divmod(offsets, face_size)
    edges = np.asarray(level.edges)
    horizontal = faces * level.count + np.searchsorted(edges, cols * scale, side="right") - 1
    vertical = np.searchsorted(edges, rows * scale, side="right") - 1
    return np.asarray(horizontal * level.count + vertical)


@dataclass(frozen=True)
class FlowGraph:
    links: np.ndarray
    virtual: np.ndarray
    monthly: np.ndarray
    destination: np.ndarray

    @classmethod
    def connect(
        cls,
        receiver: np.ndarray,
        monthly: np.ndarray,
        virtual: np.ndarray,
        terminal: np.ndarray,
    ) -> FlowGraph:
        bodies = np.zeros(len(receiver), dtype=np.int32)
        bodies[receiver < 0] = terminal
        destination = _propagate(receiver, bodies)
        if np.any(destination >= 0):
            raise ValueError("A local river has no receiving water body")
        return cls(receiver, virtual, monthly, destination)

    def sources(self) -> np.ndarray:
        sources = self.monthly.mean(axis=1)
        valid = self.links >= 0
        np.add.at(sources, self.links[valid], -sources[valid])
        if np.any(sources < -1e-9):
            raise ValueError("Negative water source on the expanded drainage graph")
        return np.asarray(np.maximum(sources, 0))

    def refine(
        self,
        covered: np.ndarray,
        groups: np.ndarray,
        receiver: np.ndarray,
        monthly: np.ndarray,
        inlets: np.ndarray,
        outlets: np.ndarray,
    ) -> tuple[FlowGraph, np.ndarray, np.ndarray]:
        """Reattach the original exterior reaches and propagate only the monthly change."""
        exterior = np.flatnonzero(~covered)
        mapping = np.r_[np.flatnonzero(covered)[groups], exterior]
        outside = np.full(len(covered), -1, np.int64)
        outside[exterior] = np.arange(len(exterior))
        targets = np.where(self.links >= 0, outside[self.links], -1)
        exits = np.flatnonzero(covered & ((self.links < 0) | (targets >= 0)))
        entering = (self.links[exterior] >= 0) & (targets[exterior] < 0)
        delta = np.zeros((len(exterior), 12))
        dry = targets[exits] >= 0
        np.add.at(delta, targets[exits[dry]], monthly[outlets[dry]] - self.monthly[exits[dry]])
        for month in range(12):
            delta[:, month] = accumulate(targets[exterior], delta[:, month])
        flow = self.monthly[exterior] + delta
        if (flow < -1e-9).any():
            raise ValueError("Negative flow on a downstream reach")
        links = np.where(targets >= 0, targets + len(receiver), -1)
        updated = np.r_[receiver, links[exterior]]
        updated[outlets] = links[exits]
        updated[len(receiver) + np.flatnonzero(entering)] = inlets
        candidate = FlowGraph.connect(
            updated,
            np.vstack((monthly, np.maximum(flow, 0))),
            self.virtual[mapping],
            self.destination[mapping[updated < 0]],
        )
        return candidate, mapping, delta


def _groups(
    graph: FlowGraph,
    tiles: np.ndarray,
    grid: CubeGrid,
    depth: int,
) -> dict[tuple[int, int, int], np.ndarray]:
    starts = tiles
    ends = tiles[graph.links]
    active = np.flatnonzero((starts != ends) & (graph.links >= 0) & ~graph.virtual)
    key = np.column_stack((starts[active], ends[active], graph.destination[active]))
    unique, inverse = np.unique(key, axis=0, return_inverse=True)
    count = grid.level(depth).count
    result = {}
    for index, (first, last, body) in enumerate(unique):
        origin = Tile(depth, *divmod(int(first), count))
        target = Tile(depth, *divmod(int(last), count))
        if any(grid.neighbour(origin, edge)[0] == target for edge in Edge):
            result[int(first), int(last), int(body)] = active[inverse == index]
    return result


def _short_returns(
    graph: FlowGraph,
    tiles: np.ndarray,
    crossings: np.ndarray,
    order: np.ndarray,
    parent_pixels: np.ndarray,
    parent_size: int,
    limit: int,
) -> np.ndarray:
    """Pair the same monthly water upstream first, bounding its footprint, not path length."""
    paired: dict[int, np.ndarray] = {}
    total = np.zeros(12)
    for first in crossings[np.argsort(order[crossings], kind="stable")]:
        node = graph.links[first]
        north = south = parent_pixels[node] // parent_size
        west = east = parent_pixels[node] % parent_size
        while node >= 0 and not graph.virtual[node]:
            target = graph.links[node]
            row, col = divmod(parent_pixels[node], parent_size)
            north, south = min(north, row), max(south, row)
            west, east = min(west, col), max(east, col)
            if target < 0 or max(south - north, east - west) >= limit:
                break
            if tiles[node] == tiles[target]:
                node = target
                continue
            if tiles[target] == tiles[first]:
                amount = np.maximum(graph.monthly[first] - paired.get(first, 0), 0)
                paired[node] = paired.get(node, 0) + amount
                total += amount
            break
    return total


def _compare(reference: np.ndarray, candidate: np.ndarray, allowed: float) -> dict[str, Any]:
    before = float(reference.mean())
    after = float(candidate.mean())
    error = float(abs(reference - candidate).mean())
    return {
        "reference_m3s": before,
        "candidate_m3s": after,
        "monthly_mae_m3s": error,
        "allowance_m3s": allowed,
        "passed": error <= allowed + 1e-10,
    }


def compare_flows(
    grid: CubeGrid,
    depth: int,
    covered: np.ndarray,
    groups: np.ndarray,
    reference: FlowGraph,
    candidate: FlowGraph,
    runoff: np.ndarray,
    imports: np.ndarray,
    original_exits: np.ndarray,
    candidate_exits: np.ndarray,
    parent_area_km2: np.ndarray,
) -> dict[str, Any]:
    """Protect actual parent edges, including downstream reaches beyond the refined tiles."""
    ratio = grid.level(depth).ratio
    previous = _tiles(grid, depth - 1, covered, 1)
    current = _tiles(grid, depth, covered, ratio)
    before = _groups(reference, previous, grid, depth - 1)
    refined = previous[groups]
    after = _groups(candidate, refined, grid, depth - 1)
    registered = river_mask(TIERS[depth - 2], reference.monthly.mean(axis=1), parent_area_km2)
    tier = TIERS[depth - 1]
    sections: dict[tuple[int, int, int], dict[str, Any]] = {}
    sources = candidate.sources()
    for key, original in before.items():
        if not registered[original].any():
            continue
        start, end, body = key
        count = grid.level(depth - 1).count
        actual = after.get(key, np.empty(0, dtype=np.int64))
        expected = reference.monthly[original].sum(axis=0)
        allowed = flow_allowance_m3s(tier, float(expected.mean()), crossing=True)
        item = _compare(expected, candidate.monthly[actual].sum(axis=0), allowed)
        upstream = np.zeros(len(covered), dtype=bool)
        upstream[original] = True
        inherited = _propagate(reference.links, upstream)[groups]
        selected = np.zeros(len(groups), dtype=bool)
        selected[actual] = True
        changed = _propagate(candidate.links, selected)
        lost = float(sources[inherited & ~changed].sum())
        gained = float(sources[changed & ~inherited].sum())
        item.update(
            depth=depth - 1,
            origin=divmod(start, count),
            target=divmod(end, count),
            body=body,
            lost_m3s=lost,
            gained_m3s=gained,
            passed=bool(item["passed"] and item["candidate_m3s"] > 0),
        )
        sections[key] = item
    failed = {
        (min(start, end), max(start, end), body)
        for (start, end, body), item in sections.items()
        if not item["passed"]
    }
    if failed:
        limit = int(np.min(np.diff(grid.level(depth).edges))) // ratio
        parent_size = grid.level(depth - 1).size
        refined_pixels = covered[groups]
        orders = [
            accumulate(graph.links, np.ones(len(graph.links), np.int64))
            for graph in (reference, candidate)
        ]
        empty = np.empty(0, np.int64)
        for start, end, body in failed:
            directions = ((start, end, body), (end, start, body))
            returns = []
            for graph, tiles, edges, order, pixels in (
                (reference, previous, before, orders[0], covered),
                (candidate, refined, after, orders[1], refined_pixels),
            ):
                indices = np.concatenate([edges.get(key, empty) for key in directions])
                returns.append(
                    _short_returns(graph, tiles, indices, order, pixels, parent_size, limit)
                )
            if not any(amount.any() for amount in returns):
                continue
            for key in directions:
                if key not in sections:
                    continue
                expected = np.maximum(reference.monthly[before[key]].sum(axis=0) - returns[0], 0)
                actual_flow = np.maximum(
                    candidate.monthly[after.get(key, empty)].sum(axis=0) - returns[1], 0
                )
                allowed = flow_allowance_m3s(tier, float(expected.mean()), crossing=True)
                through = _compare(expected, actual_flow, allowed)
                through["passed"] = bool(
                    through["passed"] and (actual_flow.mean() > 1e-10 or expected.mean() <= 1e-10)
                )
                item = sections[key]
                item.update(raw_passed=item["passed"], through=through, passed=through["passed"])
    bodies = []
    for body in np.unique(reference.destination[original_exits]):
        old = original_exits[reference.destination[original_exits] == body]
        new = candidate_exits[candidate.destination[candidate_exits] == body]
        expected = reference.monthly[old].sum(axis=0)
        allowance = flow_allowance_m3s(tier, float(expected.mean()))
        actual_flow = candidate.monthly[new].sum(axis=0)
        item = _compare(expected, actual_flow, allowance)
        item["monthly_delta_m3s"] = (actual_flow - expected).tolist()
        bodies.append({"body": int(body), **item})
    interior = groups[: len(runoff)]
    moved = reference.destination[interior] != candidate.destination[: len(runoff)]
    tiles, indices = np.unique(current[interior], return_inverse=True)
    budgets = []
    for name, amount in (("local", runoff), ("external", imports)):
        totals = np.bincount(indices, amount)
        redirected = np.bincount(indices, amount * moved)
        for index in np.flatnonzero(redirected > 0):
            allowed = max(RIVER_Q_M3S[tier], SOURCE_LIMIT * float(totals[index]))
            budgets.append(
                {
                    "tile": divmod(int(tiles[index]), grid.level(depth).count),
                    "source": name,
                    "moved_m3s": float(redirected[index]),
                    "allowance_m3s": allowed,
                    "diagnostic_only": name == "local",
                    "passed": name == "local" or bool(redirected[index] <= allowed + 1e-10),
                }
            )
    return {
        "crossings": list(sections.values()),
        "bodies": bodies,
        "redirected": budgets,
        "passed": all(item["passed"] for item in (*sections.values(), *bodies, *budgets)),
    }
