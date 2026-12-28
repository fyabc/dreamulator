"""Trace registered crossings and compare source budgets on aligned native grids."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

import numpy as np

from .native_water import NativeGrid, first_contact, seam_crossings
from .river_routing import accumulate
from .world_hydrology import CHANNEL_Q_M3S, OCEAN

if TYPE_CHECKING:
    from collections.abc import Iterator

SOURCE_LIMIT = 0.005
SMALL_RIVER_LIMIT = 0.10
TRACE_BITS = np.iinfo(np.int64).bits - 1
MouthGauges = Mapping[int, int | tuple[int, ...]]


def discharge_allowance_m3s(reference_m3s: float, limit: float = SOURCE_LIMIT) -> float:
    """Allow a bounded absolute difference for small rivers, never for source budgets."""
    per_step = SMALL_RIVER_LIMIT * min(reference_m3s, CHANNEL_Q_M3S)
    return max(limit * reference_m3s, per_step * (limit / SOURCE_LIMIT))


@dataclass(frozen=True)
class WaterSection:
    start: float
    stop: float
    decreasing: bool
    seam: int | None = None
    horizontal: bool = False

    def select(
        self, positions: np.ndarray, decreasing: np.ndarray
    ) -> tuple[np.ndarray, np.ndarray]:
        inside = (positions >= self.start) & (positions < self.stop)
        forward = inside & (decreasing == self.decreasing)
        return forward, inside & ~forward


def tile_seams(
    tiles: tuple[tuple[int, int, int, int], ...], split: int | None
) -> tuple[tuple[int, bool], ...]:
    """Full grid lines start on the outer rim; nested crops are strictly interior."""
    if split is not None:
        return ((split, False),)
    return tuple(
        (left if top == 0 else top, left == 0)
        for top, left, _, _ in tiles
        if (top == 0) != (left == 0)
    )


def section_sources(
    receiver: np.ndarray,
    grids: tuple[NativeGrid, ...],
    split: int | None,
    sections: tuple[WaterSection, ...],
) -> Iterator[tuple[np.ndarray, np.ndarray, np.ndarray]]:
    """Select annual and monthly gauges from the same directed grid crossings."""
    previous = None
    for section in sections:
        if not np.isfinite([section.start, section.stop]).all() or section.stop <= section.start:
            raise ValueError("Invalid section")
        seam = section.seam if section.seam is not None else split
        if seam is None:
            raise ValueError("Missing section seam")
        if previous != (seam, section.horizontal):
            sources, positions, decreasing = seam_crossings(
                receiver, grids, seam, horizontal=section.horizontal
            )
            previous = (seam, section.horizontal)
        forward, reverse = section.select(positions, decreasing)
        yield sources[forward], sources[reverse], positions[forward]


def register_sections(
    sources: np.ndarray, positions: np.ndarray, decreasing: np.ndarray, flow: np.ndarray
) -> Iterator[tuple[int, WaterSection]]:
    """Keep each channel in its root face, separated from adjacent diffuse crossings."""
    for index in np.flatnonzero(flow >= CHANNEL_Q_M3S):
        centre = positions[index]
        if np.count_nonzero(positions == centre) != 1:
            raise ValueError("Ambiguous root crossing")
        north = max(
            np.floor(centre), (positions[positions < centre].max(initial=-np.inf) + centre) / 2
        )
        south = min(
            np.floor(centre) + 1, (positions[positions > centre].min(initial=np.inf) + centre) / 2
        )
        yield int(sources[index]), WaterSection(float(north), float(south), bool(decreasing[index]))


def confluences(
    receiver: np.ndarray,
    inlets: np.ndarray,
    incoming: np.ndarray,
    *,
    ocean: np.ndarray | None = None,
) -> set[tuple[int, ...]]:
    """Record major inlet groups on an acyclic graph, before any marine terminus."""
    return set(_first_joins(receiver, inlets, incoming, ocean))


def _first_joins(
    receiver: np.ndarray, inlets: np.ndarray, incoming: np.ndarray, ocean: np.ndarray | None
) -> dict[tuple[int, ...], int]:
    donors: dict[int, set[int]] = {}
    for index in np.flatnonzero(incoming >= CHANNEL_Q_M3S):
        pixel = inlets[index]
        while pixel >= 0 and (ocean is None or not ocean[pixel]):
            group = donors.setdefault(int(pixel), set())
            if index in group:
                raise ValueError("Cycle in river confluences")
            group.add(int(index))
            pixel = receiver[pixel]
    first: dict[tuple[int, ...], int] = {}
    for node, group in donors.items():
        if len(group) > 1:
            first.setdefault(tuple(sorted(group)), int(node))
    return first


def resolved_confluences(
    parent: np.ndarray,
    receiver: np.ndarray,
    parent_grids: tuple[NativeGrid, ...],
    grids: tuple[NativeGrid, ...],
    inlets: np.ndarray,
    incoming: np.ndarray,
    *,
    parent_ocean: np.ndarray,
    ocean: np.ndarray,
) -> set[tuple[int, ...]]:
    """Identify extra joins wholly inside the parent cell of a simultaneous confluence."""
    before = _first_joins(parent, inlets, incoming, parent_ocean)
    after = _first_joins(receiver, inlets, incoming, ocean)
    extra = after.keys() - before.keys()
    if not extra:
        return set()
    projected = _project(grids, parent_grids)
    resolved = set()
    for group in extra:
        supersets = (other for other in before if set(group) < set(other))
        family = min(supersets, key=len, default=None)
        if family is None or family not in after:
            continue
        node = after[group]
        while node >= 0 and projected[node] == before[family]:
            if node == after[family]:
                resolved.add(group)
                break
            node = receiver[node]
    return resolved


@dataclass(frozen=True)
class SectionFlow:
    forward_m3s: float
    reverse_m3s: float
    main_m3s: float
    centre: float | None
    rivers: int


@dataclass(frozen=True)
class TileFlow:
    """Gross boundary exchanges include every entry, even on a river that returns."""

    runoff_m3s: float
    incoming_m3s: float
    outgoing_m3s: float
    terminal_m3s: float
    residual_m3s: float


@dataclass(frozen=True)
class SourceBudget:
    original_m3s: float
    changed_m3s: float
    lost_m3s: float
    gained_m3s: float

    @property
    def within_limit(self) -> bool:
        return self.changed_m3s <= SOURCE_LIMIT * self.original_m3s


def _propagate(receiver: np.ndarray, flags: np.ndarray) -> np.ndarray:
    targets = receiver.copy()
    ends = targets < 0
    targets[ends] = np.flatnonzero(ends)
    for _ in range(len(targets).bit_length() + 1):
        flags |= flags[targets]
        if ends[targets].all():
            return flags
        targets = targets[targets]
    raise ValueError("Cycle in drainage graph")


def _grid_bounds(grid: NativeGrid) -> tuple[int, int, int, int]:
    rows, cols = grid.shape
    if min(rows, cols, grid.factor) <= 0 or rows % grid.factor or cols % grid.factor:
        raise ValueError("Expected whole root cells")
    return grid.top, grid.left, grid.top + rows // grid.factor, grid.left + cols // grid.factor


def _region(grid: NativeGrid, box: tuple[int, int, int, int]) -> tuple[slice, slice]:
    north, west, south, east = box
    return (
        slice(max(0, north - grid.top) * grid.factor, max(0, south - grid.top) * grid.factor),
        slice(max(0, west - grid.left) * grid.factor, max(0, east - grid.left) * grid.factor),
    )


def _project(grids: tuple[NativeGrid, ...], ancestor: tuple[NativeGrid, ...]) -> np.ndarray:
    if not grids or not ancestor or grids[0] != ancestor[0]:
        raise ValueError("Different root footprints")
    result = []
    for grid in grids:
        projected = np.full(grid.shape, -1, np.int64)
        offset = 0
        for prior in ancestor:
            north, west, south, east = _grid_bounds(prior)
            rect = _region(grid, (north, west, south, east))
            if not projected[rect].size:
                offset += prior.shape[0] * prior.shape[1]
                continue
            if grid.factor < prior.factor:
                projected[rect] = -1
            else:
                ratio, extra = divmod(grid.factor, prior.factor)
                if extra:
                    raise ValueError("Incommensurate grids")
                row = np.arange(grid.shape[0])[rect[0]] // ratio + (grid.top - north) * prior.factor
                col = np.arange(grid.shape[1])[rect[1]] // ratio + (grid.left - west) * prior.factor
                projected[rect] = offset + row[:, None] * prior.shape[1] + col
            offset += prior.shape[0] * prior.shape[1]
        result.append(projected.ravel())
    return np.concatenate(result)


def missed_contacts(
    receiver: np.ndarray, grids: tuple[NativeGrid, ...], inlets: np.ndarray, targets: np.ndarray
) -> list[int]:
    """Check the first shared face, not a later coarse centre inside the replacement."""
    root, child = grids[:2]
    offset = (root.top - child.top, root.left - child.left)
    start = np.column_stack(np.divmod(inlets, root.shape[1])) + offset
    dest = np.column_stack(np.divmod(targets, root.shape[1])) + offset
    shape = (child.shape[0] // child.factor, child.shape[1] // child.factor)
    entry = first_contact(start, dest, shape, child.factor)
    return np.flatnonzero(receiver[inlets] != root.shape[0] * root.shape[1] + entry).tolist()


def missed_inlets(
    receiver: np.ndarray, grids: tuple[NativeGrid, ...], inlets: np.ndarray, targets: np.ndarray
) -> list[int]:
    """Check the original target during the first passage through the refined footprint."""
    projected = _project(grids, grids[:1])
    root_size = grids[0].shape[0] * grids[0].shape[1]
    missed = []
    for index, (source, target) in enumerate(zip(inlets, targets, strict=True)):
        pixel = source
        entered = False
        for _ in range(len(receiver)):
            if pixel < 0 or (entered and pixel < root_size):
                missed.append(index)
                break
            if pixel >= root_size:
                entered = True
                if projected[pixel] == target:
                    break
            pixel = receiver[pixel]
        else:
            raise ValueError("Cycle while tracing an inlet")
    return missed


def _through_edges(
    receiver: np.ndarray, grids: tuple[NativeGrid, ...], box: tuple[int, int, int, int]
) -> np.ndarray:
    """Find links traversing a tile interior with both centres outside, excluding tangencies."""
    outside = np.zeros(len(receiver), np.uint8)
    offset = 0
    for grid in grids:
        end = offset + grid.shape[0] * grid.shape[1]
        side = outside[offset:end].reshape(grid.shape)
        rows, cols = _region(grid, box)
        side[: rows.start] |= 1
        side[rows.stop :] |= 2
        side[:, : cols.start] |= 4
        side[:, cols.stop :] |= 8
        offset = end
    target = outside[receiver]
    links = np.flatnonzero(
        (receiver >= 0) & (outside != 0) & (target != 0) & ((outside & target) == 0)
    )
    if not links.size:
        return links
    endpoints = np.stack((links, receiver[links]))
    points = np.empty((*endpoints.shape, 2), np.int64)
    unit = 2 * grids[-1].factor
    offset = 0
    for grid in grids:
        end = offset + grid.shape[0] * grid.shape[1]
        match = (endpoints >= offset) & (endpoints < end)
        coord = np.column_stack(np.divmod(endpoints[match] - offset, grid.shape[1]))
        points[match] = np.array([grid.top, grid.left]) * unit + (2 * coord + 1) * (
            unit // (2 * grid.factor)
        )
        offset = end
    delta = points[1] - points[0]
    rect = np.array(box).reshape(2, 1, 2) * unit
    times = np.divide(rect - points[0], delta, where=delta != 0, out=np.zeros_like(points, float))
    start = np.where(delta == 0, 0, times.min(axis=0)).max(axis=1)
    stop = np.where(delta == 0, 1, times.max(axis=0)).min(axis=1)
    return np.asarray(links[np.maximum(0, start) < np.minimum(1, stop)])


@dataclass(frozen=True)
class WaterTrace:
    grids: tuple[NativeGrid, ...]
    split: int | None
    sections: tuple[WaterSection, ...]
    tiles: tuple[tuple[int, int, int, int], ...]
    runoff: np.ndarray
    flow: np.ndarray
    gauges: tuple[SectionFlow, ...]
    exchanges: tuple[TileFlow, ...]
    routes: np.ndarray
    local: np.ndarray
    outlets: np.ndarray | None
    mouth_ids: tuple[int, ...] = ()
    land_exits: np.ndarray | None = None
    terrain_exits: np.ndarray | None = None
    crossing_flags: np.ndarray | None = None

    def crossing_errors(
        self, receiver: np.ndarray, parent: WaterTrace, count: int
    ) -> tuple[np.ndarray, np.ndarray]:
        """Separate an inherited mismatch from the step that actually changes the route."""
        if self.crossing_flags is None or not 0 <= count <= len(self.tiles):
            raise ValueError("Expected an inland crossing trace and active tile count")
        mapping = _project(self.grids, parent.grids)
        expected = parent.routes[mapping]
        mismatch = (expected ^ self.routes) & ((1 << (len(self.gauges) + count)) - 1)
        mismatch[mapping < 0] = 0
        downstream = np.where(receiver >= 0, expected[receiver], 0)
        step = self.local | self.crossing_flags | downstream
        return mismatch, (expected ^ step) & mismatch

    def visits(self, index: int) -> np.ndarray:
        if not 0 <= index < len(self.gauges):
            raise IndexError("Unregistered section")
        return np.asarray((self.routes & (1 << index)) != 0)

    def boundary(self, internal: set[int]) -> WaterTrace:
        """Keep seam, tile and exterior flags, leaving local mouth gauges in the raw report."""
        selected = [index for index, key in enumerate(self.mouth_ids) if key not in internal]
        if len(selected) == len(self.mouth_ids):
            return self
        count = len(self.sections)
        routes = (self.routes >> len(self.gauges)) << (count + len(selected))
        routes |= self.routes & ((1 << count) - 1)
        for index, original in enumerate(selected, count):
            routes |= ((self.routes >> (original + count)) & 1) << index
        return replace(
            self,
            routes=routes,
            local=self.local >> (len(self.mouth_ids) - len(selected)),
            mouth_ids=tuple(self.mouth_ids[index] for index in selected),
            gauges=self.gauges[:count] + tuple(self.gauges[index + count] for index in selected),
        )

    def same_interfaces(self, prior: WaterTrace, starts: np.ndarray) -> bool:
        """Check the fixed upstream controls independently of aggregate source tolerances."""
        for current, original in (
            (self.routes, prior.routes),
            (self.land_exits, prior.land_exits),
            (self.outlets, prior.outlets),
        ):
            if current is None or original is None:
                if current is not original:
                    raise ValueError("Different route registrations")
            elif not np.array_equal(current[starts], original[starts]):
                return False
        return True

    def budgets(
        self, ancestor: WaterTrace, *, flexible_visits: int = 0
    ) -> list[dict[str, SourceBudget]]:
        """Count changed sources once per tile, even if they crossed several sections."""
        if (self.split, self.sections, self.tiles, self.mouth_ids) != (
            ancestor.split,
            ancestor.sections,
            ancestor.tiles,
            ancestor.mouth_ids,
        ):
            raise ValueError("Different registrations")
        mapping = _project(self.grids, ancestor.grids)
        if np.any((mapping < 0) & (self.runoff > 0)):
            raise ValueError("Coarser than reference")
        mapping = np.maximum(mapping, 0)
        recovered = np.bincount(mapping, weights=self.runoff, minlength=len(ancestor.runoff))
        if not np.allclose(recovered, ancestor.runoff, rtol=1e-10, atol=1e-12):
            raise ValueError("Changed source runoff")
        before = ancestor.routes[mapping]
        gate_bits = (1 << len(self.gauges)) - 1
        lost = (before & ~self.routes & gate_bits) != 0
        gained = (self.routes & ~before & gate_bits) != 0
        if (self.outlets is None) != (ancestor.outlets is None):
            raise ValueError("Missing downstream reference")
        if self.outlets is not None and ancestor.outlets is not None:
            diverted = self.outlets != ancestor.outlets[mapping]
            lost |= diverted
            gained |= diverted
        if (self.land_exits is None) != (ancestor.land_exits is None):
            raise ValueError("Different shore boundary registrations")
        result = []
        for index in range(len(self.tiles)):
            bit = 1 << (index + len(self.gauges))
            inside = (self.local & bit) != 0
            expected = ~inside & ((before & bit) != 0)
            actual = ~inside & ((self.routes & bit) != 0)
            if index < flexible_visits:
                expected = actual = expected | actual
            leave = arrive = False
            if self.land_exits is not None and ancestor.land_exits is not None:
                old = (ancestor.land_exits[mapping] & (1 << index)) != 0
                new = (self.land_exits & (1 << index)) != 0
                leave, arrive = old & ~new, new & ~old
            result.append(
                {
                    "local": _budget(self.runoff, inside, inside, lost | leave, gained | arrive),
                    "inherited": _budget(
                        self.runoff, expected, actual, lost | leave, gained | arrive
                    ),
                }
            )
        return result


def _budget(
    runoff: np.ndarray,
    expected: np.ndarray,
    actual: np.ndarray,
    lost: np.ndarray,
    gained: np.ndarray,
) -> SourceBudget:
    missed = expected & (~actual | lost)
    extra = actual & (~expected | gained)
    return SourceBudget(
        float(runoff[expected].sum()),
        float(runoff[missed | extra].sum()),
        float(runoff[missed].sum()),
        float(runoff[extra].sum()),
    )


def _lake_approach_tail(
    receiver: np.ndarray,
    projected: np.ndarray,
    wet: np.ndarray,
    registration: tuple[np.ndarray, np.ndarray],
) -> tuple[np.ndarray, np.ndarray] | None:
    """Ignore only the terminal run within the original lake cell after the same dry approach."""
    original, lake = registration
    inside = (receiver >= 0) & (projected == projected[receiver])
    tail = _propagate(np.where(inside, receiver, -1), wet.copy())
    exposed = tail & ~wet & lake[projected]
    if not exposed.any():
        return None
    crossing = ~tail & (receiver >= 0) & exposed[receiver]
    entrance = projected[receiver[crossing]]
    land = projected[crossing]
    labels = np.zeros(len(receiver), np.int64)
    labels[crossing] = np.where(original[land] == entrance, land + 1, 0)
    expected = _propagate(
        original, np.where((original >= 0) & lake[original], np.arange(len(original)) + 1, 0)
    )
    actual = _propagate(receiver, labels)
    equivalent = (actual > 0) & (actual == expected[projected])
    return (equivalent, exposed) if equivalent.any() else None


def _shore_owners(
    grids: tuple[NativeGrid, ...],
    tiles: tuple[tuple[int, int, int, int], ...],
    origin: tuple[int, int],
) -> np.ndarray:
    """Include the support ring in its geographic tile, not a fictitious adjacent tile."""
    from .terrain_pyramid import TILE_PX

    owners = np.zeros(grids[0].shape, np.int64)
    for index, (north, west, south, east) in enumerate(tiles):
        top = (north + origin[0]) // TILE_PX * TILE_PX - origin[0]
        left = (west + origin[1]) // TILE_PX * TILE_PX - origin[1]
        if south > top + TILE_PX or east > left + TILE_PX:
            raise ValueError("Shore audit must split at native tile seams")
        region = _region(grids[0], (top, left, top + TILE_PX, left + TILE_PX))
        if owners[region].any():
            raise ValueError("Duplicate geographic shore tile")
        owners[region] = 1 << index
    return np.asarray(owners.ravel()[_project(grids, grids[:1])])


def trace_water(
    receiver: np.ndarray,
    grids: tuple[NativeGrid, ...],
    runoff: np.ndarray,
    split: int | None,
    sections: tuple[WaterSection, ...],
    tiles: tuple[tuple[int, int, int, int], ...],
    *,
    terminals: np.ndarray | None = None,
    mouths: MouthGauges | None = None,
    ocean: np.ndarray | None = None,
    shared_sink: int | None = None,
    lake_registration: tuple[np.ndarray, np.ndarray] | None = None,
    shore_origin: tuple[int, int] | None = None,
) -> WaterTrace:
    """Recompute fluxes from native sources and trace every registered seam and tile."""
    if runoff.shape != receiver.shape or not np.isfinite(runoff).all() or (runoff < 0).any():
        raise ValueError("Expected nonnegative packed runoff")
    mouth_ids = tuple(sorted(mouths or {}))
    gates = len(sections) + len(mouth_ids)
    if not gates and terminals is None:
        raise ValueError("An ungauged seam requires downstream identities")
    if not tiles or gates + len(tiles) > TRACE_BITS:
        raise ValueError(f"Expected one to {TRACE_BITS} trace flags including sections and tiles")
    top, left, bottom, right = _grid_bounds(grids[0])
    if any(
        not (top <= north < south <= bottom and left <= west < east <= right)
        for north, west, south, east in tiles
    ):
        raise ValueError("Tile outside drainage footprint")
    flow = accumulate(receiver, runoff.astype(float))
    flags = np.zeros(len(receiver), np.int64)
    gauges = []
    for index, (forward, reverse, positions) in enumerate(
        section_sources(receiver, grids, split, sections)
    ):
        flux = flow[forward]
        flags[forward] |= 1 << index
        gauges.append(
            SectionFlow(
                float(flux.sum()),
                float(flow[reverse].sum()),
                float(flux.max(initial=0)),
                float(positions[flux.argmax()]) if flux.size else None,
                int((flux >= CHANNEL_Q_M3S).sum()),
            )
        )
    if mouths:
        if ocean is None or ocean.shape != receiver.shape or ocean.dtype != np.bool_:
            raise ValueError("Expected a native ocean mask for mouth gauges")
        occupied: set[int] = set()
        for key in mouth_ids:
            last = np.atleast_1d(mouths[key])
            if (
                not last.size
                or last.dtype.kind not in "iu"
                or np.any((last < 0) | (last >= receiver.size))
            ):
                raise ValueError("Invalid last dry cell")
            if np.any(ocean[last] | (receiver[last] < 0)):
                raise ValueError("Invalid last dry cell")
            if not ocean[receiver[last]].all() or np.any(receiver[receiver[last]] >= 0):
                raise ValueError("Mouth does not reach a marine terminal")
            if len(set(last.tolist()) - occupied) != len(last):
                raise ValueError("Overlapping river mouths")
            occupied.update(last.tolist())
            flags[last] |= 1 << len(gauges)
            flux = flow[last]
            gauges.append(
                SectionFlow(
                    float(flux.sum()), 0.0, float(flux[0]), None, int((flux >= CHANNEL_Q_M3S).sum())
                )
            )
    local = np.zeros_like(flags)
    covered = np.zeros_like(flags, bool)
    offset = 0
    for level, grid in enumerate(grids):
        _grid_bounds(grid)
        end = offset + grid.shape[0] * grid.shape[1]
        field = local[offset:end].reshape(grid.shape)
        for index, box in enumerate(tiles):
            field[_region(grid, box)] |= 1 << (gates + index)
        for child in grids[level + 1 :]:
            if child.factor <= grid.factor or child.factor != grids[level + 1].factor:
                break
            area = _region(grid, _grid_bounds(child))
            ratio, extra = divmod(child.factor, grid.factor)
            if extra or ratio <= 1 or tuple(np.multiply(field[area].shape, ratio)) != child.shape:
                raise ValueError("Expected nested grids")
            if covered[offset:end].reshape(grid.shape)[area].any():
                raise ValueError("Overlapping native cores")
            covered[offset:end].reshape(grid.shape)[area] = True
        offset = end
    if (
        runoff[covered].any()
        or (receiver[covered] >= 0).any()
        or covered[receiver[receiver >= 0]].any()
    ):
        raise ValueError("Covered sources must be inactive")
    exchanges = []
    for index, box in enumerate(tiles):
        bit = 1 << (gates + index)
        through = _through_edges(receiver, grids, box)
        flags[through] |= bit
        inside = (local & bit) != 0
        target = inside[receiver]
        crossing = float(flow[through].sum())
        incoming = crossing + float(flow[~inside & target & (receiver >= 0)].sum())
        outgoing = crossing + float(flow[inside & ~target & (receiver >= 0)].sum())
        produced = float(runoff[inside].sum(dtype=np.float64))
        terminal = float(flow[inside & (receiver < 0)].sum())
        residual = produced + incoming - outgoing - terminal
        if not np.isfinite(residual) or abs(residual) > 1e-10 * max(1.0, produced + incoming):
            raise ValueError("Tile fluxes do not balance")
        exchanges.append(TileFlow(produced, incoming, outgoing, terminal, residual))
    visits = flags | local
    if shared_sink is not None:
        if (
            terminals is None
            or not OCEAN < shared_sink < 0
            or terminals.shape != receiver.shape
            or not np.any(terminals == shared_sink)
        ):
            raise ValueError("Expected a registered shared lake terminal")
        visits[terminals == shared_sink] = 0
    tail = None
    if lake_registration is not None:
        original, lake = lake_registration
        if (
            shared_sink is None
            or terminals is None
            or lake.dtype != np.bool_
            or original.shape != lake.shape
            or original.shape != (int(np.prod(grids[0].shape)),)
            or np.any(original[lake] >= 0)
        ):
            raise ValueError("Expected a root lake drainage registration")
        tail = _lake_approach_tail(
            receiver,
            _project(grids, grids[:1]),
            terminals == shared_sink,
            lake_registration,
        )
    routes = _propagate(receiver, visits if tail is None else visits.copy())
    if tail is not None:
        equivalent, exposed = tail
        visits[exposed] &= ~local[exposed]
        routes[equivalent] = _propagate(receiver, visits)[equivalent]
    wet = terminals == shared_sink if shared_sink is not None and terminals is not None else ocean
    land_exits = None
    terrain_exits = None
    if wet is not None:
        crosses = (receiver >= 0) & ~wet[receiver]
        owners = (
            local >> gates if shore_origin is None else _shore_owners(grids, tiles, shore_origin)
        )
        leaving = np.where(crosses, owners & ~owners[receiver], 0)
        terrain_exits = _propagate(receiver, leaving if tail is None else leaving.copy())
        land_exits = terrain_exits
        if tail is not None:
            equivalent, exposed = tail
            entering = crosses & exposed[receiver] & (leaving != 0)
            if entering.any():
                leaving[entering] = 0
                land_exits = terrain_exits.copy()
                land_exits[equivalent] = _propagate(receiver, leaving)[equivalent]
    outlets = None
    if terminals is not None:
        if (
            terminals.shape != receiver.shape
            or terminals.dtype.kind != "i"
            or not np.array_equal(terminals != 0, (receiver < 0) & ~covered)
        ):
            raise ValueError("Each active exit needs a downstream identity")
        outlets = _propagate(receiver, terminals.copy())
    return WaterTrace(
        grids,
        split,
        sections,
        tiles,
        runoff,
        flow,
        tuple(gauges),
        tuple(exchanges),
        routes,
        local,
        outlets,
        mouth_ids,
        land_exits,
        terrain_exits,
        flags if split is None and wet is None else None,
    )
