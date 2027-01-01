"""Monthly routing for sparse inland cube tiles, with compressed exterior flow paths."""

from __future__ import annotations

import heapq
from dataclasses import dataclass
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any

import numpy as np
from numba import njit

from dreamulator.utils.resources import worker_budget

from .cube_grid import Tile, pixel_directions, pixel_stencils
from .cube_hydrology import flood
from .cube_refinement import adoption_tiles, tile_areas
from .cube_snapshot import TIERS
from .cube_topology import sparse_indices
from .cube_valleys import ValleyFloor
from .cube_water_audit import FlowGraph, _tiles, compare_flows
from .models import Terrain720m, WaterMode
from .region_inputs import file_sha256
from .river_routing import accumulate
from .terrain_pyramid import _encode, _sources
from .world_hydrology import MONTH_SECONDS, OCEAN, LakeReplay, monthly_discharge_m3s, river_mask
from .world_runoff import ClimateRunoff

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable
    from pathlib import Path

    from .cube_grid import CubeGrid
    from .cube_pair import CubePair
    from .cube_refinement import CubeTerrain


_indices = sparse_indices
MAX_ROUTE_PIXELS = 2**20


def water_coverage(
    grid: CubeGrid, tiles: Iterable[Tile], *, retained: Iterable[Tile] = ()
) -> dict[int, tuple[Tile, ...]]:
    """Plan core tiles. Each level routes its own additional one-tile adoption band."""
    selected = set(tiles)
    if not selected or len({tile.depth for tile in selected}) != 1:
        raise ValueError("Select cube tiles at one depth")
    depth = next(iter(selected)).depth
    if not 2 <= depth <= 4:
        raise ValueError("Only the 720m, 90m and 30m tiers can be refined")
    requested = selected.union(retained)
    if any(not 2 <= tile.depth <= 4 for tile in requested):
        raise ValueError("Invalid retained tile depth")
    depth = max(tile.depth for tile in requested)
    selected = set()
    result = {}
    while depth >= 2:
        selected.update(tile for tile in requested if tile.depth == depth)
        result[depth] = tuple(sorted(selected))
        selected = {
            parent for tile in adoption_tiles(grid, selected) if (parent := grid.parent(tile))
        }
        depth -= 1
    return dict(sorted(result.items()))


def _parent_ids(ids: np.ndarray, size: int, factor: int) -> np.ndarray:
    rows, cols = np.divmod(ids, size)
    return np.where(ids < 0, -1, (rows // factor) * (size // factor) + cols // factor)


@dataclass(frozen=True)
class CubeDrainage:
    """Receivers are drawn locally. A return index is used for budgeting only."""

    root: str
    generator: str
    depth: int
    pixels: np.ndarray
    ground_m: np.ndarray
    filled_m: np.ndarray
    receiver: np.ndarray
    outside_parent: np.ndarray
    return_index: np.ndarray
    receiving_body: np.ndarray
    runoff_m3s: np.ndarray
    imports_m3s: np.ndarray
    discharge_m3s: np.ndarray
    catchment_km2: np.ndarray
    monthly_m3s: np.ndarray
    exterior_pixels: np.ndarray
    exterior_delta_m3s: np.ndarray
    audit: dict[str, Any]
    dry_budget_km2: np.ndarray | None = None

    def dry_mask(self) -> np.ndarray:
        if self.dry_budget_km2 is None:
            return np.zeros(len(self.pixels), bool)
        return np.asarray(self.dry_budget_km2 >= 0)

    def submerged(self) -> np.ndarray:
        return np.asarray((self.receiving_body < 0) & (self.outside_parent < 0) & ~self.dry_mask())

    def registered(self) -> np.ndarray:
        return np.asarray(
            river_mask(TIERS[self.depth - 1], self.discharge_m3s, self.catchment_km2)
            & ~self.submerged()
            & ~self.dry_mask()
        )

    def ledger(self) -> dict[str, float]:
        runoff = float(self.runoff_m3s.sum())
        incoming = float(self.imports_m3s.sum())
        exported = float(self.discharge_m3s[self.receiving_body < 0].sum())
        for pool in self.audit.get("repair", {}).get("pools", []):
            exported -= float(np.mean(pool["out_m3s"]))
        return {
            "runoff_m3s": runoff,
            "imports_m3s": incoming,
            "exports_m3s": exported,
            "residual_m3s": runoff + incoming - exported,
        }


def _influence(
    covered: np.ndarray,
    ring: np.ndarray,
    receiver: np.ndarray,
    bodies: np.ndarray | None,
    dry: frozenset[int] = frozenset(),
) -> np.ndarray:
    """Follow affected dry reaches until re-entry or first lake/sea, not a fixed buffer."""
    donors = ring[_indices(covered, receiver[ring]) >= 0]
    if bodies is not None:
        donors = donors[bodies[donors] >= 0]
    visited = set(covered.tolist())
    for target in np.setdiff1d(receiver[covered], covered):
        cursor = int(target)
        if cursor == -1 and bodies is None:
            continue
        while cursor not in visited:
            if not 0 <= cursor < receiver.size:
                raise ValueError("Missing downstream water body")
            if bodies is not None and (bodies[cursor] < 0 or cursor in dry):
                break
            visited.add(cursor)
            if len(visited) > 2**20:
                raise ValueError("Downstream influence exceeds the local routing budget")
            cursor = int(receiver[cursor])
            if cursor == -1 and bodies is None:
                break
    return np.union1d(np.fromiter(visited, dtype=np.int64), donors)


def _complete_edges(
    grid: CubeGrid,
    depth: int,
    frame: np.ndarray,
    receiver: np.ndarray,
    bodies: np.ndarray | None,
    parent: CubeDrainage | None = None,
    dry: frozenset[int] = frozenset(),
) -> np.ndarray:
    """Include parallel streams on the full parent edges, not just the affected reach."""

    def pixels(slots: np.ndarray) -> np.ndarray:
        return slots if parent is None else parent.pixels[slots]

    level = grid.level(depth)
    physical = receiver if parent is None else parent.receiver
    linked = frame[physical[frame] >= 0]
    starts = _tiles(grid, depth, pixels(linked), 1)
    ends = _tiles(grid, depth, pixels(physical[linked]), 1)
    edges = np.unique(np.stack((starts[starts != ends], ends[starts != ends]), axis=1), axis=0)
    extra = []
    for origin in np.unique(edges[:, 0]):
        tile = Tile(depth, *divmod(int(origin), level.count))
        face, left, top, right, bottom = grid.bounds(tile)
        horizontal = np.arange(left, right)
        vertical = np.arange(top + 1, bottom - 1) * level.size
        rim = (
            np.concatenate(
                (
                    top * level.size + horizontal,
                    (bottom - 1) * level.size + horizontal,
                    vertical + left,
                    vertical + right - 1,
                )
            )
            + face * level.size**2
        )
        if parent is not None:
            rim = _indices(parent.pixels, rim)
            rim = rim[rim >= 0]
        rim = rim[physical[rim] >= 0]
        targets = physical[rim]
        other = _tiles(grid, depth, pixels(targets), 1)
        selected = np.isin(other, edges[edges[:, 0] == origin, 1])
        if bodies is not None:
            selected &= (bodies[rim] >= 0) & (bodies[targets] >= 0)
        extra.append(rim[selected])
    if not extra:
        return frame
    all_starts = np.union1d(frame, np.concatenate(extra))
    return _influence(all_starts, np.empty(0, np.int64), receiver, bodies, dry)


def _display_frame(
    terrain: CubeTerrain,
    depth: int,
    frame: np.ndarray,
    parent: CubeDrainage | None,
    spills: np.ndarray | None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Treat inherited lakes as reservoirs with prescribed spill, not submerged gauges."""
    if parent is None:
        if depth != 2:
            raise ValueError("Missing display drainage parent")
        water = terrain.store.water
        bodies = np.minimum(water.bodies.ravel()[frame], 0)
        targets = water.receiver.ravel()[frame].copy()
        flow = np.zeros((len(frame), 12))
        land = bodies == 0
        climate = ClimateRunoff.read(terrain.store.planet)
        if spills is not None:
            flow[land] = monthly_discharge_m3s(
                water, climate, terrain.grid.radius_km, frame[land], upstream_spills_m3s=spills
            )
        else:
            flow[land] = monthly_discharge_m3s(water, climate, terrain.grid.radius_km, frame[land])
        assert water.catchment_km2 is not None
        area = water.catchment_km2.ravel()[frame]
    else:
        slots = _indices(parent.pixels, frame)
        if (
            parent.root != terrain.store.revision
            or parent.depth != depth - 1
            or parent.generator != terrain.method
            or np.any(slots < 0)
            or parent.audit.get("strict_verified") is not False
            or ("repair" in parent.audit) != (terrain.water_mode == WaterMode.SIMPLE)
        ):
            raise ValueError("Missing or incompatible display parent coverage")
        bodies = np.where(parent.submerged()[slots], parent.receiving_body[slots], 0)
        links = parent.receiver[slots]
        targets = np.where(links >= 0, parent.pixels[links], -1)
        flow = parent.monthly_m3s[slots].copy()
        area = parent.catchment_km2[slots]
    targets[bodies < 0] = -1
    flow[bodies < 0] = 0
    return targets, flow, bodies, area


def _frame(
    terrain: CubeTerrain,
    depth: int,
    covered: np.ndarray,
    parent: CubeDrainage | None,
    spills: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Read direct donors and the sparse downstream influence on the previous level."""
    size = terrain.grid.level(depth - 1).size
    frame = np.unique(pixel_stencils(covered, size))
    frame = frame[frame >= 0]
    if terrain.water_mode != WaterMode.STRICT:
        return frame, *_display_frame(terrain, depth, frame, parent, spills)
    if parent is None:
        if depth != 2:
            raise ValueError("Provide the direct coarser drainage trial")
        water = terrain.store.water
        dry = frozenset(water.dry_ends()["pixel"].tolist())
        if np.any(water.bodies.ravel()[covered] < 0) or not dry.isdisjoint(covered):
            raise ValueError("This trial requires inland tiles without registered water bodies")
        outlets = water.lake_outlets[water.lake_outflow_m3s > 0]
        if np.intersect1d(covered, outlets).size:
            raise ValueError("Lake spill enters the requested domain")
        bodies = water.bodies.ravel()
        frame = _influence(covered, frame, water.receiver.ravel(), bodies, dry)
        frame = _complete_edges(
            terrain.grid, depth - 1, frame, water.receiver.ravel(), bodies, dry=dry
        )
        targets = water.receiver.ravel()[frame]
        flow = monthly_discharge_m3s(
            water, ClimateRunoff.read(terrain.store.planet), terrain.grid.radius_km, frame
        )
        assert water.catchment_km2 is not None
        return (
            frame,
            targets,
            flow,
            np.zeros(len(frame), dtype=bool),
            water.catchment_km2.ravel()[frame],
        )
    if (
        parent.root != terrain.store.revision
        or parent.depth != depth - 1
        or parent.generator != terrain.method
    ):
        raise ValueError("Mismatched cube drainage parent")
    slots = _indices(parent.pixels, frame)
    if np.any(slots < 0):
        raise ValueError("Parent water coverage must include the surrounding pixel ring")
    interior = _indices(parent.pixels, covered)
    if np.any(parent.imports_m3s[interior] > 0) or np.any(parent.receiver[interior] < 0):
        raise ValueError("Child request overlaps the parent's external boundary")
    links = np.where(parent.receiver >= 0, parent.receiver, parent.return_index)
    slots = _influence(interior, slots, links, None)
    slots = _complete_edges(terrain.grid, depth - 1, slots, links, None, parent)
    targets = np.where(links[slots] >= 0, parent.pixels[links[slots]], -1)
    return (
        parent.pixels[slots],
        targets,
        parent.monthly_m3s[slots],
        parent.receiver[slots] < 0,
        parent.catchment_km2[slots],
    )


def exterior_paths(
    exits: np.ndarray,
    donors: np.ndarray,
    receiver: np.ndarray,
    bodies: np.ndarray,
    sinks: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Stop at the first returning donor or receiving body, sharing merged downstream paths."""
    resolved = {int(pixel): (index, 0) for index, pixel in enumerate(donors)}
    if sinks is not None:
        for sink in sinks:
            resolved.setdefault(int(sink["pixel"]), (-1, -int(sink["pool"]) - 1))
    returning = np.full(len(exits), -1, dtype=np.int64)
    terminal = np.zeros(len(exits), dtype=np.int32)
    for index, start in enumerate(exits):
        cursor = int(start)
        path: set[int] = set()
        while cursor not in resolved:
            if not 0 <= cursor < receiver.size or cursor in path:
                raise ValueError("Broken or cyclic exterior drainage")
            if bodies[cursor] < 0:
                resolved[cursor] = (-1, int(bodies[cursor]))
                break
            path.add(cursor)
            cursor = int(receiver[cursor])
        result = resolved[cursor]
        for visited in path:
            resolved[visited] = result
        returning[index], terminal[index] = result
    return returning, terminal


def _expand_sinks(
    terrain: CubeTerrain,
    parent: CubeDrainage | None,
    covered: np.ndarray,
    groups: np.ndarray,
    graph: np.ndarray,
    ground: np.ndarray,
    areas: np.ndarray,
    wet: np.ndarray,
    levels: np.ndarray,
    terminal: np.ndarray,
) -> np.ndarray:
    """Spend an unresolved footprint on connected children, or retain a dry low point."""
    budget = np.full(len(ground), -1.0)
    if parent is None:
        sinks = terrain.store.water.dry_ends()
        indices = _indices(covered, sinks["pixel"])
        matched = indices >= 0
        selected = indices[matched]
        amounts = np.bincount(groups, areas)[selected] * sinks["fraction"][matched]
        codes = -sinks["pool"][matched] - 1
    elif parent.dry_budget_km2 is not None:
        slots = _indices(parent.pixels, covered)
        selected = np.flatnonzero(parent.dry_mask()[slots])
        amounts = parent.dry_budget_km2[slots[selected]]
        codes = parent.receiving_body[slots[selected]]
    else:
        return budget
    if not len(selected):
        return budget
    order = np.argsort(groups, kind="stable")
    bounds = np.r_[0, np.bincount(groups).cumsum()]
    for group, amount, code in zip(selected, amounts, codes, strict=True):
        cells = order[bounds[group] : bounds[group + 1]]
        seed = cells[ground[cells].argmin()]
        if wet[seed]:
            continue
        pending = [(ground[seed], seed)]
        allowed = set(cells)
        allowed.remove(seed)
        chosen = []
        while pending:
            _, cell = heapq.heappop(pending)
            if areas[cell] > amount:
                break
            chosen.append(cell)
            amount -= areas[cell]
            for near in graph[cell]:
                if near in allowed:
                    allowed.remove(near)
                    heapq.heappush(pending, (ground[near], near))
        if chosen:
            wet[chosen] = True
            terminal[chosen] = code
            levels[chosen] = ground[chosen].max()
        else:
            budget[seed] = amount
            terminal[seed] = code
    return budget


def _external_share(inflow: np.ndarray, outflow: np.ndarray, returning: np.ndarray) -> np.ndarray:
    """Remove the upstream share that leaves and re-enters the selected terrain."""
    external = inflow.copy()
    back = returning >= 0
    np.add.at(external, returning[back], -outflow[back])
    if np.any(external < -1e-10 * np.maximum(inflow, 1)):
        raise ValueError("Returning contribution exceeds the parent's boundary import")
    return np.asarray(np.maximum(external, 0))


def _monthly_route(
    receiver: np.ndarray,
    runoff: np.ndarray,
    inlets: np.ndarray,
    inflow: np.ndarray,
    outlets: np.ndarray,
    outflow: np.ndarray,
    returning: np.ndarray,
    bridges: np.ndarray,
    sinks: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray, dict[str, Any]]:
    """Replace the returning share of each import with the new upstream hydrograph."""
    external = _external_share(inflow, outflow, returning)
    back = returning >= 0
    imports = np.zeros(len(receiver))
    np.add.at(imports, inlets, external.mean(axis=1))
    graph = np.where(bridges >= 0, bridges, receiver)
    monthly = np.empty_like(runoff)
    for month in range(12):
        sources = runoff[:, month].copy()
        np.add.at(sources, inlets, external[:, month])
        monthly[:, month] = accumulate(graph, sources)
    expected = outflow[~back].sum(axis=0)
    actual = monthly[outlets[~back]].sum(axis=0)
    if sinks is not None:
        actual += monthly[sinks].sum(axis=0)
        expected = runoff.sum(axis=0) + external.sum(axis=0)
    if not np.allclose(actual, expected, rtol=1e-10, atol=1e-9):
        raise ValueError("Unbalanced monthly cube drainage boundary")
    audit = {
        "return_paths": int(back.sum()),
        "return_reference_m3s": float(outflow[back].sum(axis=0).mean()),
        "return_candidate_m3s": float(monthly[outlets[back]].sum(axis=0).mean()),
        "monthly_residual_m3s": (actual - expected).tolist(),
    }
    return monthly, imports, audit


def _flat_costs(
    ground: np.ndarray,
    start: np.ndarray,
    end: np.ndarray,
    geometry: tuple[np.ndarray, int] | None,
) -> np.ndarray:
    """Use local relief for simple routing at the valley-setting 90 m tier."""
    rise = ground[end] - ground[start]
    if geometry is None:
        uphill: np.ndarray = np.maximum(rise, 0) + 0.01
        return uphill
    vectors, size = geometry
    pitch = np.sqrt(2 * np.pi / 3) / size
    step = np.linalg.norm(vectors[start] - vectors[end], axis=1) / pitch
    grade = np.abs(rise) / step
    slope = np.zeros(len(ground))
    np.maximum.at(slope, start, grade)
    np.maximum.at(slope, end, grade)
    relief = step * (slope[start] + slope[end]) / 2
    costs: np.ndarray = (relief + rise) / 2 + step * 0.01
    return costs


def _low_paths(
    ground: np.ndarray,
    filled: np.ndarray,
    graph: np.ndarray,
    receiver: np.ndarray,
    bridges: np.ndarray,
    geometry: tuple[np.ndarray, int] | None = None,
) -> None:
    """Break flood ties on local edges, keeping exterior returns at their original cost."""
    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import dijkstra

    flat = (receiver >= 0) & (filled == filled[receiver])
    if not flat.any():
        return
    cells = np.flatnonzero(flat)
    targets = graph[cells]
    row, col = np.nonzero((targets >= 0) & (filled[targets] == filled[cells, None]))
    start, end = cells[row], targets[row, col]
    keep = start != end
    start, end = start[keep], end[keep]
    costs = _flat_costs(ground, start, end, geometry)
    returns = np.flatnonzero((bridges >= 0) & (filled == filled[bridges]))
    if len(returns):
        costs = np.r_[costs, _flat_costs(ground, returns, bridges[returns], None)]
        start = np.r_[start, returns]
        end = np.r_[end, bridges[returns]]
    reverse = csr_matrix((costs, (end, start)), shape=(len(ground), len(ground)))
    sources = ~flat
    sources[returns] = False
    _, previous, _ = dijkstra(
        reverse, indices=np.flatnonzero(sources), min_only=True, return_predecessors=True
    )
    if np.any(previous[flat] < 0):
        raise ValueError("Unreachable display spill")
    receiver[flat] = previous[flat]


@njit(cache=True)
def _connected_sea(graph: np.ndarray, low: np.ndarray, inherited: np.ndarray) -> np.ndarray:
    """Expand registered ocean across shared edges only, leaving inland depressions dry."""
    sea: np.ndarray = low & (inherited == OCEAN)
    queue = np.empty(len(sea), np.int64)
    seeds = np.flatnonzero(sea)
    tail = len(seeds)
    queue[:tail] = seeds
    head = 0
    while head < tail:
        cell = queue[head]
        head += 1
        for slot in (1, 3, 5, 7):
            other = graph[cell, slot]
            if other >= 0 and low[other] and not sea[other] and inherited[other] == 0:
                sea[other] = True
                queue[tail] = other
                tail += 1
    return sea


def _water_surface(terrain: CubeTerrain, codes: np.ndarray) -> np.ndarray:
    levels = np.full(len(codes), -np.inf)
    levels[codes == OCEAN] = terrain.store.meta["sea_level_m"]
    lakes = (codes < 0) & (codes != OCEAN)
    levels[lakes] = terrain.store.water.lake_levels_m[-codes[lakes] - 1]
    return levels


def _crossings(
    cells: np.ndarray, neighbors: np.ndarray, ground: np.ndarray, size: int, factor: int
) -> dict[tuple[int, int], int]:
    """Choose one low contact per directed exterior pair. Internal seams are unconstrained."""
    border, slot = np.nonzero(neighbors >= 0)
    outer = _parent_ids(neighbors[border, slot], size, factor)
    contacts: dict[tuple[int, int], int] = {}
    for index in np.argsort(ground[border], kind="stable"):
        pixel = int(border[index])
        contacts.setdefault((int(cells[pixel]), int(outer[index])), pixel)
    return contacts


def route_tiles(
    terrain: CubeTerrain, tiles: Iterable[Tile], parent: CubeDrainage | None = None
) -> CubeDrainage:
    """Replace complete parent cells once, then rediscover all internal paths on child ground."""
    selection = sorted(set(tiles))
    if not selection or len({tile.depth for tile in selection}) != 1:
        raise ValueError("Select cube tiles at one depth")
    depth = selection[0].depth
    if not 2 <= depth <= 4:
        raise ValueError("Only the 720m, 90m and 30m tiers can be refined")
    selection = list(terrain.cover(selection))
    level = terrain.grid.level(depth)
    size, factor = level.size, level.ratio
    boxes = [terrain.grid.bounds(tile) for tile in selection]
    count = sum((right - left) * (bottom - top) for _, left, top, right, bottom in boxes)
    if count > MAX_ROUTE_PIXELS:
        raise ValueError("Local cube drainage is limited to 1048576 child pixels")
    worker_budget(2048 * count + 2**28, cap=1, memory_fraction=0.5)
    if depth == 3 and depth in terrain.fields:
        from .parent_flow import ParentField

        field = terrain.fields[depth]
        if isinstance(field, ParentField):
            field.prepare(terrain, [tile for tile in selection if tile not in terrain.pinned])
    addresses = [
        ((face * size + np.arange(top, bottom)[:, None]) * size + np.arange(left, right)).ravel()
        for face, left, top, right, bottom in boxes
    ]
    ids = np.concatenate(addresses)
    order = np.argsort(ids)
    ids = ids[order]

    def pinned_pixels() -> np.ndarray:
        mask = np.zeros(len(ids), bool)
        for tile, pixels in zip(selection, addresses, strict=True):
            if tile in terrain.pinned:
                mask[np.searchsorted(ids, pixels)] = True
        return mask

    def store_ground(patch: CubeDrainage) -> None:
        for tile, pixels in zip(selection, addresses, strict=True):
            if tile not in terrain.pinned:
                adjusted = patch.ground_m[np.searchsorted(ids, pixels)].reshape(
                    terrain.cache[tile].shape
                )
                adjusted.flags.writeable = False
                terrain.cache[tile] = adjusted

    cells = _parent_ids(ids, size, factor)
    covered, groups = np.unique(cells, return_inverse=True)
    simple = terrain.water_mode == WaterMode.SIMPLE
    if simple:
        spills = np.zeros((len(terrain.store.water.lake_outlets) if parent is None else 0, 12))
        frame, targets, flow, virtual, parent_area = _frame(terrain, depth, covered, parent, spills)
    else:
        frame, targets, flow, virtual, parent_area = _frame(terrain, depth, covered, parent)
    display = terrain.water_mode != WaterMode.STRICT
    inside = _indices(covered, frame)
    source = inside >= 0
    downstream = _indices(covered, targets)
    enters = downstream >= 0
    local = flow[source].copy()
    np.add.at(local, downstream[enters], -flow[enters])
    if display:
        local[virtual[source] < 0] = 0
    if np.any(local < -1e-10 * np.maximum(1, flow[source])):
        raise ValueError("Unbalanced parent discharge")
    ground = np.concatenate([terrain.build(tile).ravel() for tile in selection])[order]
    areas = np.concatenate([tile_areas(terrain.grid, tile).ravel() for tile in selection])[order]
    shares = areas / np.bincount(groups, areas)[groups]
    runoff = np.maximum(local, 0)[groups] * shares[:, None]
    stencil = pixel_stencils(ids, size).reshape(len(ids), 9)
    graph = _indices(ids, stencil)
    contacts = _crossings(cells, np.where(graph < 0, stencil, -1), ground, size, factor)
    outside = np.full(len(ids), -1, dtype=np.int64)
    outgoing = source & ~enters & (targets >= 0)
    incoming = ~source & enters
    outlets = np.array(
        [contacts[int(frame[index]), int(targets[index])] for index in np.flatnonzero(outgoing)],
        dtype=np.int64,
    )
    inlets = np.array(
        [contacts[int(targets[index]), int(frame[index])] for index in np.flatnonzero(incoming)],
        dtype=np.int64,
    )
    outside[outlets] = targets[outgoing]
    if parent is None:
        water = terrain.store.water
        returning, bodies = exterior_paths(
            targets[outgoing],
            frame[incoming],
            water.receiver.ravel(),
            water.bodies.ravel(),
            water.dry_ends(),
        )
    else:
        links = np.where(parent.receiver >= 0, parent.receiver, parent.return_index)
        returning, bodies = exterior_paths(
            _indices(parent.pixels, targets[outgoing]),
            _indices(parent.pixels, frame[incoming]),
            links,
            parent.receiving_body,
        )
    terminal = np.zeros(len(ids), dtype=np.int32)
    terminal[outlets] = bodies
    wet = np.zeros(len(ids), dtype=bool)
    if display:
        inherited = virtual[source][groups]
        if np.any(inherited == OCEAN):
            low = (ground <= terrain.store.meta["sea_level_m"]) & (outside < 0)
            inherited[_connected_sea(graph, low, inherited)] = OCEAN
        if parent is not None:
            levels = np.full(len(ids), -np.inf)
            lake = (inherited < 0) & (inherited != OCEAN)
            levels[lake] = parent.filled_m[_indices(parent.pixels, cells[lake])]
            levels[inherited == OCEAN] = terrain.store.meta["sea_level_m"]
        else:
            levels = _water_surface(terrain, inherited)
        wet = ground <= levels
        terminal[wet] = inherited[wet]
        budgets = _expand_sinks(
            terrain, parent, covered, groups, graph, ground, areas, wet, levels, terminal
        )
        dry = budgets >= 0
        sinks = wet | dry
    bridges = np.full(len(ids), -1, dtype=np.int64)
    back = returning >= 0
    bridges[outlets[back]] = inlets[returning[back]]
    vectors = pixel_directions(ids, size)
    external_area = _external_share(parent_area[incoming], parent_area[outgoing], returning)
    contributions = areas.copy()
    if display:
        contributions[inherited < 0] = 0
    np.add.at(contributions, inlets, external_area)
    if display:
        filled, _, receiver = flood(
            np.where(wet, levels, ground),
            (outside >= 0) | sinks,
            graph.reshape(-1, 3, 3),
            vectors,
            sparse=True,
            return_index=bridges,
        )
        geometry = (vectors, size) if simple and depth == 3 else None
        _low_paths(ground, filled, graph, receiver, bridges, geometry)
        monthly, imports, audit = _monthly_route(
            receiver,
            runoff,
            inlets,
            flow[incoming],
            outlets,
            flow[outgoing],
            returning,
            bridges,
            sinks,
        )
        catchment = accumulate(np.where(bridges >= 0, bridges, receiver), contributions)
        delta = monthly[outlets] - flow[outgoing]
        uphill = (receiver >= 0) & (ground[receiver] > ground + 0.01)
        discharge = monthly.mean(axis=1)
        visible = river_mask(TIERS[depth - 1], discharge, catchment) & ~sinks
        local_lakes = dict(parent.audit.get("local_lakes", {})) if parent else {}
        for code in np.unique(terminal[wet & (inherited == 0)]):
            height = float(levels[wet & (terminal == code)].max())
            local_lakes[str(code)] = dict(terrain.store._body(int(code)), level_m=height)
        audit.update(
            passed=True,
            strict_verified=False,
            submerged_pixels=int(wet.sum()),
            local_lakes=local_lakes,
            outlet_max_delta_m3s=float(np.max(abs(delta), initial=0)),
            uphill_river_pixels=int((uphill & visible).sum()),
            river_pixels=int(visible.sum()),
        )
        patch = CubeDrainage(
            terrain.store.revision,
            terrain.method.value,
            depth,
            ids,
            ground,
            filled,
            receiver,
            outside,
            bridges,
            terminal,
            runoff.mean(axis=1),
            imports,
            discharge,
            catchment,
            monthly,
            targets[outgoing],
            delta,
            audit,
            dry_budget_km2=budgets if dry.any() else None,
        )
        if not simple:
            return patch
        from .cube_simple import repair

        fitted = repair(
            terrain.store, patch, parent, graph, vectors, areas, pinned_pixels(), spills
        )
        delta[:] = fitted.monthly_m3s[outlets] - flow[outgoing]
        fitted.audit.update(
            outlet_max_delta_m3s=float(np.max(abs(delta), initial=0)),
            return_candidate_m3s=float(fitted.monthly_m3s[outlets[back]].sum(axis=0).mean()),
        )
        store_ground(fitted)
        return fitted
    expected_area = parent_area[outgoing][~back].sum()
    original = _indices(frame, targets)
    if parent is None:
        ends = targets[original < 0]
        terminal_codes = terrain.store.water.bodies.ravel()[ends]
        dry_ends = terrain.store.water.dry_ends()
        if len(dry_ends):
            slots = _indices(dry_ends["pixel"], ends)
            terminal_codes[slots >= 0] = -dry_ends["pool"][slots[slots >= 0]] - 1
    else:
        terminal_codes = parent.receiving_body[_indices(parent.pixels, frame[original < 0])]
    reference = FlowGraph.connect(original, flow, virtual, terminal_codes)
    local_mean = runoff.mean(axis=1)

    def route(surface: np.ndarray) -> CubeDrainage:
        filled, _, receiver = flood(
            surface,
            outside >= 0,
            graph.reshape(-1, 3, 3),
            vectors,
            sparse=True,
            return_index=bridges,
        )
        monthly, imports, audit = _monthly_route(
            receiver, runoff, inlets, flow[incoming], outlets, flow[outgoing], returning, bridges
        )
        catchment = accumulate(np.where(bridges >= 0, bridges, receiver), contributions)
        exported_area = catchment[outlets[~back]].sum()
        if not np.isclose(exported_area, expected_area, rtol=1e-9, atol=1e-7):
            raise ValueError("Unbalanced contributing area at cube boundary")
        audit.update(
            external_area_km2=float(external_area.sum()),
            area_residual_km2=float(exported_area - expected_area),
        )
        candidate, mapping, delta = reference.refine(
            source, groups, receiver, monthly, inlets, outlets
        )
        audit.update(
            compare_flows(
                terrain.grid,
                depth,
                frame,
                mapping,
                reference,
                candidate,
                local_mean,
                imports,
                np.flatnonzero(outgoing)[~back],
                outlets[~back],
                parent_area,
            )
        )
        return CubeDrainage(
            terrain.store.revision,
            terrain.method.value,
            depth,
            ids,
            surface,
            filled,
            receiver,
            outside,
            bridges,
            terminal,
            local_mean,
            imports,
            monthly.mean(axis=1),
            catchment,
            monthly,
            frame[~source],
            delta,
            audit,
        )

    initial = route(ground)
    if initial.audit["passed"] or depth != 2 or terrain.method != Terrain720m.VALLEYS:
        return initial
    fixed = (graph < 0).any(axis=1) | pinned_pixels()
    floor = ValleyFloor(
        graph,
        groups,
        areas,
        fixed,
        reference.destination[source][groups],
        _tiles(terrain.grid, depth - 1, cells, 1),
        factor,
    )
    fitted = floor.fit(initial, route)
    if fitted is not initial:
        store_ground(fitted)
    return fitted


def _lake_changes(
    terrain: CubeTerrain, levels: list[dict[str, Any]], covered: np.ndarray
) -> list[dict[str, Any]]:
    """Replay first-body transfers once, rejecting changed spills that feed the patch."""
    water = terrain.store.water
    transfers = np.zeros((len(water.lake_outlets), 12))
    for level in levels:
        for entry in level["audit"]["bodies"]:
            if entry["body"] != OCEAN:
                transfers[-entry["body"] - 1] += entry["monthly_delta_m3s"]
    if not np.any(abs(transfers) > 1e-9):
        return []
    replay = LakeReplay(water, ClimateRunoff.read(terrain.store.planet), terrain.grid.radius_km)
    updated = replay.reroute_inflows(transfers)
    supply = (updated.supply_m3 - replay.root.supply_m3) / MONTH_SECONDS
    spill = (updated.spill_m3 - replay.root.spill_m3) / MONTH_SECONDS
    region = set(covered.tolist())
    changes = []
    for lake in np.flatnonzero(np.maximum(abs(spill), abs(supply)).max(axis=1) > 1e-9):
        feedback = False
        if np.any(abs(spill[lake]) > 1e-9):
            cursor = int(water.lake_outlets[lake])
            while cursor >= 0 and water.bodies.flat[cursor] >= 0:
                if cursor in region:
                    feedback = True
                    break
                cursor = int(water.receiver.flat[cursor])
            if cursor < 0:
                feedback = True
        changes.append(
            {
                "body": -int(lake) - 1,
                "supply_delta_m3s": supply[lake].tolist(),
                "spill_delta_m3s": spill[lake].tolist(),
                "passed": not feedback,
            }
        )
    return changes


def export_trial(
    terrain: CubeTerrain,
    tiles: Iterable[Tile],
    output: Path,
    *,
    base: CubePair | None = None,
    progress: Callable[[int], None] | None = None,
) -> dict[str, Any]:
    """Write trial arrays outside the accepted pair namespace, only after all stages succeed."""
    from pathlib import Path

    if output.exists():
        raise ValueError("Choose a new output directory for the cube trial")
    terrain.pinned.clear()
    retained = base.cores() if base is not None else ()
    plan = water_coverage(terrain.grid, tiles, retained=retained)
    if base is not None:
        base.restore(terrain, plan)
    if not terrain.fields.keys() <= plan.keys():
        raise ValueError("TD selection exceeds the requested tier")
    output.parent.mkdir(parents=True, exist_ok=True)
    store = terrain.store
    report: dict[str, Any] = {
        "schema": "cube-inland-trial-v4",
        "state": "trial",
        "root": store.revision,
        "grid_id": terrain.grid.grid_id,
        "terrain_720m": terrain.method.value,
        "levels": [],
    }
    if terrain.valley_recipe is not None:
        report["valley_recipe"] = terrain.valley_recipe.value
    display = terrain.water_mode != WaterMode.STRICT
    if display:
        mode = terrain.water_mode.value
        report.update(schema=f"cube-{mode}-trial-v1", water_mode=mode, strict_verified=False)
    with TemporaryDirectory(dir=output.parent) as temporary:
        staging = Path(temporary) / "trial"
        staging.mkdir()
        parent = None
        covered = np.empty(0, np.int64)
        for depth, cores in plan.items():
            if progress:
                progress(depth)
            if (
                base is not None
                and terrain.water_mode == WaterMode.SIMPLE
                and set(adoption_tiles(terrain.grid, cores)) <= terrain.pinned
            ):
                terrain.cover(cores)
                patch = base.read(depth)
            else:
                patch = route_tiles(terrain, cores, parent)
            selection = sorted(tile for tile in terrain.adoption if tile.depth == depth)
            if depth == 2:
                level = terrain.grid.level(depth)
                covered = np.unique(_parent_ids(patch.pixels, level.size, level.ratio))
            path = staging / f"depth-{depth}.npz"
            arrays = {
                name: value for name, value in vars(patch).items() if isinstance(value, np.ndarray)
            }
            np.savez(path, allow_pickle=False, **arrays)
            report["levels"].append(
                {
                    "depth": depth,
                    "cores": cores,
                    "tiles": selection,
                    "pixels": len(patch.pixels),
                    "ledger": patch.ledger(),
                    "audit": patch.audit,
                    "maximum_fill_m": float(np.max(patch.filled_m - patch.ground_m)),
                    "file": path.name,
                    "sha256": file_sha256(path),
                }
            )
            if depth in terrain.fields:
                report["levels"][-1]["td"] = [terrain.records[tile] for tile in selection]
            parent = patch
        report["lakes"] = [] if display else _lake_changes(terrain, report["levels"], covered)
        report["passed"] = all(item["audit"]["passed"] for item in report["levels"]) and all(
            item["passed"] for item in report["lakes"]
        )
        inputs = store.meta["inputs"]
        if _sources(store.planet, inputs, cube_target=True) != inputs:
            raise ValueError("Stale terrain or climate during cube refinement")
        (staging / "trial.json").write_bytes(_encode(report))
        staging.rename(output)
    return report
