"""Recompute inland drainage from native ground. A passed audit is not a publication."""

from __future__ import annotations

import hashlib
from dataclasses import asdict, dataclass, replace
from functools import cached_property
from itertools import pairwise
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.utils.resources import worker_budget

from .native_spline import (
    PARENT_MEAN_TOLERANCE_M,
    ParentMeanError,
    globe_support,
    parent_means,
    row_weights,
)
from .native_water import (
    NativeGrid,
    Patch,
    inherit_runoff,
    inland_contacts,
    nested_drainage,
    seam_crossings,
    split_runoff,
)
from .native_water_audit import (
    SOURCE_LIMIT,
    TRACE_BITS,
    WaterTrace,
    _project,
    _propagate,
    confluences,
    discharge_allowance_m3s,
    missed_contacts,
    missed_inlets,
    register_sections,
    section_sources,
    tile_seams,
    trace_water,
)
from .prog_erosion import REGIME_ACTIVE_DISCHARGE_M3S, priority_flood
from .river_routing import accumulate, two_ring_receivers
from .td_core import native_subdivision_plan
from .world_hydrology import CHANNEL_Q_M3S, OCEAN, monthly_discharge_m3s
from .world_runoff import ClimateRunoff

if TYPE_CHECKING:
    from .native_repair import DrainageConflict
    from .native_water_audit import MouthGauges
    from .terrain_pyramid import TerrainPyramid

Box = tuple[int, int, int, int]
TIERS = ("truth", "720m", "90m", "30m")
CHANNEL_FAILURES = frozenset(
    {"channel_count", "section_discharge", "reverse_flow", "active_months", "seasonal_discharge"}
)


def _source_limits(tier: str) -> dict[str, float]:
    """Allow one budget per refinement step, regardless of tile count or grid ratio."""
    depth = TIERS.index(tier)
    return {name: SOURCE_LIMIT * (depth - index) for index, name in enumerate(TIERS[:depth])}


class UnsupportedFootprintError(ValueError):
    """A valid terrain candidate cannot be audited in this drainage frame."""


class _ReturningSourceError(UnsupportedFootprintError):
    """A path exits the reference frame and re-enters it downstream."""


def _check_meridian(east: int, width: int) -> None:
    from .terrain_pyramid import TILE_PX

    if east > width and width % TILE_PX:
        raise UnsupportedFootprintError("A partial root tile straddles the longitude seam")


def _shore_tiles(box: Box) -> tuple[Box, ...]:
    from .terrain_pyramid import TILE_PX

    north, west, south, east = box

    def cuts(start: int, stop: int) -> list[int]:
        return [0, *range(TILE_PX - start % TILE_PX, stop - start, TILE_PX), stop - start]

    tiles = tuple(
        (top, left, bottom, right)
        for top, bottom in pairwise(cuts(north, south))
        for left, right in pairwise(cuts(west, east))
    )
    if len(tiles) > TRACE_BITS:
        raise UnsupportedFootprintError("Too many tiles for a single source audit")
    return tiles


def _interior_tiles(box: Box, split: int | None, crop: Box) -> tuple[Box, ...]:
    """Account for each nonempty parent intersection without extending the crop."""
    north, west, south, east = box
    top, left, bottom, right = crop
    if not (north < top < bottom < south and west < left < right < east):
        raise ValueError("The fine crop must be strictly inside the parent coverage")
    if split is None:
        offset_row, offset_col = top - north, left - west
        return tuple(
            (row + offset_row, col + offset_col, end_row + offset_row, end_col + offset_col)
            for row, col, end_row, end_col in _shore_tiles(crop)
        )
    return tuple(
        (top - north, begin - west, bottom - north, end - west)
        for begin, end in ((left, min(right, split)), (max(left, split), right))
        if begin < end
    )


def _digest(field: np.ndarray) -> str:
    return hashlib.sha256(np.ascontiguousarray(field).tobytes()).hexdigest()


def _crossings(
    links: np.ndarray,
    grids: tuple[NativeGrid, ...],
    split: int,
    length: int,
    flow: np.ndarray,
    *,
    horizontal: bool = False,
) -> tuple[np.ndarray, ...]:
    sources, positions, decreasing = seam_crossings(links, grids, split, horizontal=horizontal)
    inside = (positions >= 0) & (positions < length)
    return sources[inside], positions[inside], decreasing[inside], flow[sources[inside]]


@dataclass(frozen=True)
class _Frame:
    grid: NativeGrid
    links: np.ndarray
    outside: np.ndarray
    flow: np.ndarray
    source: np.ndarray
    inlets: np.ndarray
    terminals: np.ndarray
    destinations: dict[str, dict[str, Any]]
    returns: tuple[int, ...] = ()
    fixed: np.ndarray | None = None


def _shore_groups(
    frame: _Frame, external: dict[str, np.ndarray], width: int
) -> tuple[_Frame, dict[str, np.ndarray]]:
    """Join adjacent land contacts only when their marine faces also touch."""
    from .terrain_pyramid import TILE_PX

    remaining = {int(key) - 1 for key in external}
    terminals = frame.terminals.copy()
    destinations = {key: item for key, item in frame.destinations.items() if int(key) < 0}
    grouped = {}
    while remaining:
        first = min(remaining)
        remaining.remove(first)
        members = [first]
        for pixel in members:
            row, col = divmod(pixel, width)
            sea = frame.destinations[str(pixel + 1)]["sea"]
            for other in (pixel - width, pixel + width, pixel - 1, pixel + 1):
                if other not in remaining:
                    continue
                south, east = divmod(other, width)
                if row // TILE_PX != south // TILE_PX or col // TILE_PX != east // TILE_PX:
                    continue
                contact = frame.destinations[str(other + 1)]["sea"]
                across = abs(contact % width - sea % width)
                if abs(contact // width - sea // width) + min(across, width - across) <= 1:
                    remaining.remove(other)
                    members.append(other)
        key = str(first + 1)
        destinations[key] = {**frame.destinations[key], "land_pixels": members}
        grouped[key] = np.sum([external[str(pixel + 1)] for pixel in members], axis=0)
        terminals[np.isin(frame.terminals, np.asarray(members) + 1)] = first + 1
    return replace(frame, terminals=terminals, destinations=destinations), grouped


@dataclass(frozen=True)
class _Crossing:
    pixel: int
    position: float
    edge: tuple[int, bool, int, bool, int]
    monthly: np.ndarray


def _river_crossings(
    trace: WaterTrace,
    links: np.ndarray,
    seams: tuple[tuple[int, bool], ...],
    box: Box,
    minimum: float,
) -> list[_Crossing]:
    from .terrain_pyramid import TILE_PX

    north, west, south, east = box
    rivers = []
    if trace.outlets is None:
        raise ValueError("Missing downstream registration")
    for seam, horizontal in seams:
        start, stop = (west, east) if horizontal else (north, south)
        pixels, positions, reverse, flow = _crossings(
            links, trace.grids, seam, stop - start, trace.flow, horizontal=horizontal
        )
        for index in np.flatnonzero(flow >= minimum):
            pixel = int(pixels[index])
            position = float(positions[index])
            tile = int((start + position) // TILE_PX)
            edge = seam, horizontal, tile, bool(reverse[index]), int(trace.outlets[pixel])
            rivers.append(_Crossing(pixel, position, edge, np.zeros(12)))
    return rivers


def _match_crossings(
    parent: WaterTrace,
    parent_links: np.ndarray,
    previous: list[_Crossing],
    trace: WaterTrace,
    links: np.ndarray,
    current: list[_Crossing],
    minimum: float,
    failures: set[str],
    *,
    floor: float = 0.0,
) -> list[dict[str, Any]]:
    """Audit the full directed tile edge once for each protected destination."""
    protected = {item.edge for item in previous if parent.flow[item.pixel] >= minimum}
    if not protected:
        return []
    mapping = _project(trace.grids, parent.grids)
    matches = []
    for edge in sorted(protected):
        before = [item for item in previous if item.edge == edge]
        after = [item for item in current if item.edge == edge]
        origins = [item.pixel for item in before]
        targets = [item.pixel for item in after]
        expected = float(parent.flow[origins].sum())
        allowed = max(floor, discharge_allowance_m3s(expected, SOURCE_LIMIT))
        record: dict[str, Any] = {
            "edge": edge,
            "before": max(before, key=lambda item: parent.flow[item.pixel]).position,
            "reference_m3s": expected,
            "allowance_m3s": allowed,
        }
        matches.append(record)
        if not after:
            failures.add("channel_count")
            continue
        upstream = np.zeros(len(parent_links), bool)
        upstream[origins] = True
        inherited = (mapping >= 0) & _propagate(parent_links, upstream)[mapping]
        crossed = np.zeros(len(links), bool)
        crossed[targets] = True
        contributors = _propagate(links, crossed)
        actual = float(trace.flow[targets].sum())
        common = float(trace.runoff[inherited & contributors].sum())
        lost = float(trace.runoff[inherited & ~contributors].sum())
        gained = float(trace.runoff[contributors & ~inherited].sum())
        monthly = np.sum([item.monthly for item in after], axis=0) - np.sum(
            [item.monthly for item in before], axis=0
        )
        monthly_error = float(np.mean(abs(monthly)))
        record.update(
            after=max(after, key=lambda item: trace.flow[item.pixel]).position,
            candidate_m3s=actual,
            shared_m3s=common,
            lost_m3s=lost,
            gained_m3s=gained,
            monthly_mae_m3s=monthly_error,
        )
        if max(abs(actual - expected), lost, gained) > allowed + 1e-10:
            failures.add("section_discharge")
        if monthly_error > allowed + 1e-10:
            failures.add("seasonal_discharge")
    return matches


def _missed_tile_inlets(
    frame: _Frame, parent: WaterTrace, trace: WaterTrace, minimum: float, count: int
) -> list[int]:
    """A protected donor must still reach its receiving tile and registered outlet."""
    if parent.outlets is None or trace.outlets is None:
        raise ValueError("Missing inlet destinations")
    donors = frame.inlets
    receiving = parent.local[frame.links[donors]] & ((1 << count) - 1)
    missing = (trace.routes[donors] & receiving) == 0
    diverted = trace.outlets[donors] != parent.outlets[donors]
    return np.flatnonzero((parent.flow[donors] >= minimum) & (missing | diverted)).tolist()


@dataclass(frozen=True)
class InlandFields:
    """One elevation plane and its drainage on the packed mixed-resolution grids."""

    elevation_m: np.ndarray
    receiver: np.ndarray
    discharge_m3s: np.ndarray
    active_months: np.ndarray


def _clear_marine_roundoff(
    source: np.ndarray, ocean: np.ndarray, margin: int, tolerance: float
) -> None:
    """Only the interior has every upstream donor inside the accounting frame."""
    interior = np.zeros_like(ocean)
    area = np.s_[margin:-margin, margin:-margin]
    interior[area] = ocean[area]
    if np.any(source[interior.ravel()] > tolerance):
        raise ValueError("Interior ocean cells cannot generate local runoff")
    source[interior.ravel()] = 0


def _same_outer_face(start: int, end: int, shape: tuple[int, int]) -> bool:
    """The accounting shortcut must stay outside every tile and registered section."""
    rows, cols = shape
    first, west = divmod(start, cols)
    last, east = divmod(end, cols)
    return (
        max(first, last) < 2
        or min(first, last) >= rows - 2
        or max(west, east) < 2
        or min(west, east) >= cols - 2
    )


def _reference(
    store: TerrainPyramid,
    box: Box,
    margin: int,
    *,
    coastal: bool = False,
    fold_returns: bool = False,
) -> _Frame:
    north, west, south, east = box
    top, left, bottom = north - margin, west - margin, south + margin
    water = store.water
    width = store.truth.width
    if top < 0 or bottom > len(water.receiver) or east - west + 2 * margin > width:
        raise UnsupportedFootprintError("The audit frame crosses a pole or repeats longitude")
    view = globe_support(water.receiver, box, margin)
    bodies = globe_support(water.bodies, box, margin)
    ocean = bodies == OCEAN
    if coastal and (np.any((bodies < 0) & ~ocean) or not np.array_equal(view < 0, ocean)):
        raise UnsupportedFootprintError(
            "Coastal replay requires a lake-free frame with marine terminals"
        )
    wet = bodies < 0
    if not coastal and wet[margin:-margin, margin:-margin].any():
        raise UnsupportedFootprintError("The inland replacement intersects a lake or ocean")
    if not coastal and not np.array_equal(view < 0, wet):
        raise ValueError("Unregistered terminal or downstream link in fixed water")
    if not coastal and wet.any():
        spill_rows, spill_cols = np.divmod(water.lake_outlets, width)
        if np.any(
            (spill_rows >= north)
            & (spill_rows < south)
            & ((spill_cols - west) % width < east - west)
        ):
            raise UnsupportedFootprintError("A lake control lies inside the replacement")
    fixed = wet.ravel() if not coastal and wet.any() else None
    rows, cols = np.divmod(view.ravel(), width)
    local = (cols - left) % width
    inside = (rows >= top) & (rows < bottom) & (local < view.shape[1])
    if fixed is not None:
        inside &= ~fixed & (water.bodies.ravel()[view.ravel()] >= 0)
    links = np.where(inside, (rows - top) * view.shape[1] + local, -1)
    nearest = np.where((local >= view.shape[1]) & (local >= width - 2), local - width, local)
    boundary = ~inside if fixed is None else ~inside & ~fixed
    outside = np.column_stack((rows[boundary] - top, nearest[boundary]))
    flow = globe_support(water.discharge_m3s, box, margin).ravel()
    if fixed is not None:
        flow = np.where(fixed, 0.0, flow)
    source = flow - np.bincount(links[inside], weights=flow[inside], minlength=len(flow))
    if source.min() < -1e-10:
        raise ValueError("Reference has negative local runoff")
    covered = np.zeros(view.shape, bool)
    covered[margin:-margin, margin:-margin] = True
    if coastal:
        _clear_marine_roundoff(source, ocean, margin, 1e-10)
    inlets = np.flatnonzero(inside & ~covered.ravel() & covered.ravel()[links])
    terminals = np.zeros(len(links), np.int64)
    destinations: dict[str, dict[str, Any]] = {}
    returns = []
    if fixed is None:
        terminals[ocean.ravel()] = 1
    else:
        terminals[fixed] = bodies.ravel()[fixed]
    for last in np.flatnonzero(~inside & ~wet.ravel()):
        pixel = int(view.flat[last])
        previous = (top + last // view.shape[1]) * width + (left + last % view.shape[1]) % width
        while water.bodies.flat[pixel] >= 0:
            row, col = divmod(pixel, store.truth.width)
            if top <= row < bottom and (col - left) % width < view.shape[1]:
                target = (row - top) * view.shape[1] + (col - left) % width
                if (
                    coastal
                    or not fold_returns
                    or not _same_outer_face(int(last), target, view.shape)
                ):
                    raise _ReturningSourceError("An exterior source returns to the audit frame")
                links[last] = target
                source[target] -= flow[last]
                returns.append(int(last))
                break
            if water.receiver.flat[pixel] < 0:
                raise ValueError("Downstream land without a registered outlet")
            previous, pixel = pixel, int(water.receiver.flat[pixel])
        if links[last] >= 0:
            continue
        body = int(water.bodies.flat[pixel])
        if body == OCEAN and coastal:
            terminals[last] = 1
        elif body == OCEAN:
            terminals[last] = previous + 1
            destinations[str(previous + 1)] = {
                "kind": "mouth",
                "last_land": int(previous),
                "sea": pixel,
            }
        else:
            terminals[last] = body
            destinations[str(body)] = {
                "kind": "lake",
                "level_m": float(water.lake_levels_m[-body - 1]),
            }
    if source.min() < -1e-10:
        raise ValueError("Returning water exceeds the registered external supply")
    return _Frame(
        NativeGrid(-margin, -margin, view.shape, 1),
        links,
        outside,
        flow,
        np.maximum(0, source),
        inlets,
        terminals,
        destinations,
        tuple(returns),
        fixed,
    )


def _monthly_supply(
    store: TerrainPyramid, frame: _Frame, box: Box
) -> tuple[np.ndarray, dict[str, np.ndarray]]:
    rows, cols = np.indices(frame.grid.shape)
    width = store.truth.width
    cells = (rows + box[0] + frame.grid.top) * width + (cols + box[1] + frame.grid.left) % width
    mouths = [key for key in frame.destinations if int(key) > 0]
    stations = np.array([int(key) - 1 for key in mouths], dtype=np.int64)
    dry = ~frame.fixed if frame.fixed is not None else np.ones(cells.size, bool)
    series = monthly_discharge_m3s(
        store.water,
        ClimateRunoff.read(store.planet),
        store.meta["radius_km"],
        np.r_[cells.ravel()[dry], stations],
    )
    count = int(dry.sum())
    flow = np.zeros((cells.size, 12))
    flow[dry] = series[:count]
    supply = flow.copy()
    inside = frame.links >= 0
    np.subtract.at(supply, frame.links[inside], flow[inside])
    external = {
        key: series[count + index] - flow[frame.terminals == int(key)].sum(axis=0)
        for index, key in enumerate(mouths)
    }
    if supply.min() < -1e-9 or any(values.min() < -1e-9 for values in external.values()):
        raise ValueError("Negative monthly source or repeated downstream outflow")
    ocean = store.water.bodies.ravel()[cells] == OCEAN
    if ocean.any():
        _clear_marine_roundoff(supply, ocean, -frame.grid.top, 1e-9)
    return np.maximum(0, supply), external


@dataclass(frozen=True)
class _RootSupply:
    """Reuse only immutable root inputs within one candidate's repair loop."""

    store: TerrainPyramid
    box: Box
    margin: int = 5
    padding: int = 7

    @cached_property
    def frame(self) -> _Frame:
        margin = self.margin
        while True:
            try:
                return _reference(
                    self.store,
                    self.box,
                    margin,
                    fold_returns=margin == self.margin + self.padding - 4,
                )
            except _ReturningSourceError:
                if self.margin + self.padding - margin <= 4:
                    raise
                margin += 1

    @cached_property
    def monthly(self) -> tuple[np.ndarray, dict[str, np.ndarray]]:
        return _monthly_supply(self.store, self.frame, self.box)


def _pack(
    source: np.ndarray,
    grids: tuple[NativeGrid, ...],
    north: int,
    height: int,
    masks: list[np.ndarray] | None = None,
) -> np.ndarray:
    if len(grids) == 1:
        return source
    root, child, *patch = grids
    outer = source.reshape(root.shape).copy()
    region = outer[-root.top : root.top, -root.left : root.left]
    scale = child.factor
    local = (
        inherit_runoff(region, north, height, masks)
        if masks
        else split_runoff(region, north, height, scale)
    )
    region[:] = 0
    pieces = [local]
    parent_index = 0
    for detail in patch:
        if detail.factor > grids[len(pieces)].factor:
            parent_index = len(pieces) - 1
        parent = grids[parent_index + 1]
        scale = parent.factor
        start, begin = (detail.top - parent.top) * scale, (detail.left - parent.left) * scale
        ratio = detail.factor // scale
        crop = pieces[parent_index][
            start : start + detail.shape[0] // ratio, begin : begin + detail.shape[1] // ratio
        ]
        small = split_runoff(crop, (north + detail.top) * scale, height * scale, ratio)
        crop[:] = 0
        pieces.append(small)
    return np.concatenate([outer.ravel(), *(array.ravel() for array in pieces)])


def _monthly_trace(
    frame: _Frame,
    trace: WaterTrace,
    links: np.ndarray,
    supply: np.ndarray,
    external: dict[str, np.ndarray],
    north: int,
    height: int,
    *,
    masks: list[np.ndarray] | None = None,
    mouths: MouthGauges | None = None,
    crossings: tuple[_Crossing, ...] = (),
) -> tuple[dict[str, Any], np.ndarray]:
    gauges = {f"mouth/{key}": np.atleast_1d(node) for key, node in (mouths or {}).items()}
    inherited = {}
    if trace.land_exits is not None:
        for index in range(len(trace.tiles)):
            bit = 1 << (index + len(trace.gauges))
            inherited[f"enter/{index}"] = np.flatnonzero(trace.routes & ~trace.local & bit)
    for index, (along, against, _) in enumerate(
        section_sources(links, trace.grids, trace.split, trace.sections)
    ):
        gauges[f"forward/{index}"] = along
        gauges[f"reverse/{index}"] = against
    exits = np.flatnonzero(links < 0) if mouths is not None else np.flatnonzero(frame.terminals)
    for key in frame.destinations:
        gauges[f"outlet/{key}"] = np.flatnonzero(frame.terminals == int(key))
    monthly = {key: np.zeros(12) for key in (*gauges, *inherited)}
    active = np.zeros(len(links), np.uint8)
    total = np.zeros(len(links))
    peak = 0.0
    for month, source in enumerate(supply.T):
        packed = _pack(source, trace.grids, north, height, masks)
        flow = accumulate(links, packed)
        for crossing in crossings:
            crossing.monthly[month] = flow[crossing.pixel]
        residual = float(abs(flow[exits].sum() - source.sum()))
        if residual > 1e-9 * max(1, source.sum()):
            raise ValueError("Monthly drainage did not close")
        peak = max(peak, residual)
        active += flow >= REGIME_ACTIVE_DISCHARGE_M3S
        total += flow
        for key, pixels in gauges.items():
            monthly[key][month] = flow[pixels].sum()
        for key, pixels in inherited.items():
            monthly[key][month] = packed[pixels].sum()
    if not np.allclose(total / 12, trace.flow, atol=1e-10, rtol=1e-9):
        raise ValueError("Monthly flows do not reproduce the annual solution")
    for key, values in external.items():
        monthly[f"mouth/{key}"] = monthly[f"outlet/{key}"] + values
    return {
        "monthly_m3s": {name: values.tolist() for name, values in monthly.items()},
        "max_residual_m3s": peak,
        "active_months_sha256": _digest(active),
    }, active


def _seasonal_changes(
    actual: dict[str, Any],
    reference: dict[str, Any],
    failures: set[str],
    limit: float = SOURCE_LIMIT,
    *,
    floor: float = 0.0,
    aggregate_lakes: bool = False,
) -> dict[str, Any]:
    changes: dict[str, Any] = {}
    for name, values in reference["monthly_m3s"].items():
        before = np.asarray(values)
        after = np.asarray(actual["monthly_m3s"][name])
        delta = float(abs(after - before).sum())
        changed = np.flatnonzero(
            (before >= REGIME_ACTIVE_DISCHARGE_M3S) != (after >= REGIME_ACTIVE_DISCHARGE_M3S)
        )
        if changed.size and (not floor or np.max(abs(after - before)[changed]) > floor):
            failures.add("active_months")
            if name.startswith("reverse/"):
                failures.add("reverse_flow")
        if (
            not aggregate_lakes
            and name.startswith("outlet/-")
            and not np.allclose(after, before, atol=floor + 1e-10, rtol=1e-10)
        ):
            failures.add("lake_monthly_inflow")
        changes[name] = {"absolute_sum_m3s": delta, "changed_months": (changed + 1).tolist()}
    for name, values in reference["monthly_m3s"].items():
        if name.startswith("reverse/"):
            continue
        difference = changes[name]["absolute_sum_m3s"]
        if name.startswith("forward/"):
            reverse = name.replace("forward/", "reverse/")
            difference += changes[reverse]["absolute_sum_m3s"]
        reference_m3s = float(np.mean(values))
        allowed = (
            limit * reference_m3s
            if name.startswith("outlet/-")
            else discharge_allowance_m3s(reference_m3s, limit)
        )
        if difference > len(values) * max(allowed, floor) + 1e-10:
            failures.add("seasonal_discharge")
            if aggregate_lakes and name.startswith("outlet/-"):
                failures.add("lake_monthly_inflow")
    return changes


def _ring_distances(shape: tuple[int, int], margin: int) -> np.ndarray:
    rows, cols = np.indices(shape)
    distance = np.minimum.reduce((rows, cols, shape[0] - rows - 1, shape[1] - cols - 1))
    radius: np.ndarray = margin - distance.ravel()
    return radius


def _join_radius(
    changed: np.ndarray, shape: tuple[int, int], margin: int
) -> tuple[int, np.ndarray]:
    radius = _ring_distances(shape, margin)
    for ring in range(2, margin):
        if not changed[(radius == ring) | (radius == ring - 1)].any():
            return ring, radius
    raise UnsupportedFootprintError("No two stable drainage rings; expand the frame")


def _join_local_control(
    frame: _Frame, root: np.ndarray, fine: np.ndarray, altered: np.ndarray, shifted: np.ndarray
) -> tuple[np.ndarray, int]:
    """Keep the global exterior wherever the same-frame control proves it unaffected."""
    margin = -frame.grid.top
    radius = _ring_distances(frame.grid.shape, margin)
    last = int(radius[altered].max(initial=2 if fine.size else 0))
    for ring in range(last + 2, margin + 1):
        retain = radius < ring - 1
        if shifted[retain].any():
            break
        joined = np.concatenate((np.where(retain, root, frame.links), fine))
        joined[list(frame.returns)] = frame.links[list(frame.returns)]
        try:
            _propagate(joined, np.zeros(joined.size, bool))
        except ValueError:
            continue
        return joined, ring
    raise UnsupportedFootprintError("No safe join beyond local drainage changes; expand the frame")


def _reconnect(
    frame: _Frame,
    receiver: np.ndarray,
    shape: tuple[int, int],
    padding: int,
    margin: int,
    *,
    terrain: np.ndarray | None = None,
    native: tuple[int, int] | None = None,
    levels: np.ndarray | None = None,
    contacts: dict[str, int] | None = None,
    fixed_water: np.ndarray | None = None,
    local_control: bool = False,
) -> np.ndarray:
    size = frame.links.size
    offset = shape[0] * shape[1]
    keep = np.arange(offset).reshape(shape)[padding:-padding, padding:-padding].ravel()
    mapping = np.full(receiver.size + 1, -1, np.int32)
    mapping[keep] = np.arange(size)
    mapping[offset:-1] = size + np.arange(receiver.size - offset)
    if frame.fixed is not None:
        mapping[keep[frame.fixed]] = -1
        fine_targets = receiver[offset:]
        if (mapping[fine_targets[fine_targets >= 0]] < 0).any():
            raise UnsupportedFootprintError("Fine drainage enters water without a dry control")
    targets = receiver[keep]
    root = mapping[targets]
    exterior = np.ones(frame.grid.shape, bool)
    exterior[margin:-margin, margin:-margin] = False
    rim = np.ones(frame.grid.shape, bool)
    rim[2:-2, 2:-2] = False
    physical = frame.links.copy()
    physical[list(frame.returns)] = -1
    dry = ~frame.fixed if frame.fixed is not None else np.ones(size, bool)
    exits = (physical < 0) & dry
    coords = np.column_stack(np.divmod(targets[exits], shape[1])) - padding
    shifted = np.zeros(size, bool)
    shifted[exits] = (coords != frame.outside).any(axis=1)
    shifted |= (root < 0) & exterior.ravel() & dry & ~exits
    if shifted.any() or not np.array_equal(root[rim.ravel()], physical[rim.ravel()]):
        if terrain is None or native is None or levels is None:
            raise UnsupportedFootprintError(
                "Drainage differs at the two-ring perimeter; expand the frame"
            )
        changed = (root != physical) | (levels[keep] != terrain.ravel()[keep]) | shifted
        land = np.ones(shape, bool) if fixed_water is None else ~fixed_water
        filled, order, base = priority_flood(terrain, land, eps=0, native_rows=native)
        control, _ = two_ring_receivers(
            filled, land, base, native_rows=native, flood_order=order[order >= 0]
        )
        altered = (receiver[keep] != control[keep]) | (levels[keep] != filled.ravel()[keep])
        try:
            ring, radius = _join_radius(changed, frame.grid.shape, margin)
            outside = radius > ring
        except UnsupportedFootprintError:
            if not local_control:
                raise
            joined, ring = _join_local_control(
                frame, root, mapping[receiver[offset:]], altered, shifted
            )
            if contacts is not None:
                contacts["local_control"] = 1
                contacts["join_ring"] = ring
            return joined
        if shifted[~outside].any() or altered[radius >= ring - 1].any():
            raise UnsupportedFootprintError("Refinement changes drainage beyond the stable rings")
        root[outside] = frame.links[outside]
        if contacts is not None:
            contacts["join_ring"] = ring
    root[list(frame.returns)] = frame.links[list(frame.returns)]
    return np.concatenate((root, mapping[receiver[offset:]]))


def _compare(
    trace: WaterTrace,
    prior: WaterTrace,
    failures: set[str],
    limit: float,
    *,
    active_count: int | None = None,
    floor: float = 0.0,
) -> list[dict[str, Any]]:
    result = []
    for index, tile in enumerate(
        trace.budgets(prior, flexible_visits=active_count if floor and active_count else 0)
    ):
        if active_count is None or index < active_count:
            for name, account in tile.items():
                if account.changed_m3s > max(floor, limit * account.original_m3s):
                    failures.add(f"{name}_runoff")
        result.append({name: asdict(account) for name, account in tile.items()})
    for index, (actual, expected) in enumerate(zip(trace.gauges, prior.gauges, strict=True)):
        if index < len(trace.sections) and actual.rivers != expected.rivers:
            failures.add("channel_count")
        if index >= len(trace.sections) and actual.main_m3s < CHANNEL_Q_M3S <= expected.main_m3s:
            failures.add("channel_count")
        if (actual.reverse_m3s >= REGIME_ACTIVE_DISCHARGE_M3S) != (
            expected.reverse_m3s >= REGIME_ACTIVE_DISCHARGE_M3S
        ):
            failures.add("reverse_flow")
        difference = abs(actual.forward_m3s - expected.forward_m3s) + abs(
            actual.reverse_m3s - expected.reverse_m3s
        )
        if difference > discharge_allowance_m3s(expected.forward_m3s, limit):
            failures.add("section_discharge")
    return result


def _mean_error(candidate: np.ndarray, base: np.ndarray, weights: np.ndarray) -> float:
    ratio = weights.shape[1]
    if (
        candidate.shape != (len(base) * ratio, base.shape[1] * ratio)
        or not np.isfinite(candidate).all()
        or candidate.dtype != np.dtype("<f4")
    ):
        raise ValueError("Invalid native float32 terrain")
    error = float(abs(parent_means(candidate, weights) - base).max())
    if error > PARENT_MEAN_TOLERANCE_M:
        raise ParentMeanError("Candidate does not reproduce its parent means")
    return error


def review_inland(
    store: TerrainPyramid,
    box: Box,
    split: int | None,
    intermediate: np.ndarray,
    surface: np.ndarray | None = None,
    *,
    surface_box: Box | None = None,
    fine: tuple[Box, np.ndarray] | None = None,
    peers: tuple[Patch, ...] = (),
    audit_box: Box | None = None,
    audit_core: Box | None = None,
    planned_core: Box | None = None,
    reserved: tuple[Box, ...] = (),
    target_720m: Box | None = None,
    protected_boxes: tuple[Box, ...] = (),
    margin: int = 5,
    padding: int = 7,
    products: dict[str, InlandFields] | None = None,
    conflicts: list[DrainageConflict] | None = None,
    _prepare: tuple[Box, ...] = (),
    _supply: _RootSupply | None = None,
) -> dict[str, Any]:
    """Audit native tile intersections or an explicitly pinned pair in global root pixels."""
    north, west, south, east = box
    border = margin + padding
    height = store.truth.height
    if min(margin, padding) < 4 or not (
        0 <= north < south <= height
        and 0 <= west < store.truth.width
        and 0 < east - west <= store.truth.width
        and (split is None or west < split < east)
    ):
        raise ValueError("Expected adjacent inland blocks with exterior support")
    width = store.truth.width
    if min(north, height - south) < border or east - west + 2 * border > width:
        raise UnsupportedFootprintError("The inland audit crosses a pole or repeats longitude")
    _check_meridian(east, width)
    bodies = globe_support(store.water.bodies, box, border)
    fixed_water = None
    terrain = store.truth.metres(globe_support(store.truth.values, box, border))
    if (bodies < 0).any():
        fixed_water = bodies < 0
        if fixed_water[border:-border, border:-border].any():
            raise UnsupportedFootprintError("The inland replacement intersects a lake or ocean")
        terrain = terrain.copy()
        terrain[bodies == OCEAN] = store.meta["sea_level_m"]
        lakes = fixed_water & (bodies != OCEAN)
        terrain[lakes] = store.water.lake_levels_m[-bodies[lakes] - 1]
    parent = terrain[border:-border, border:-border]
    rows, cols = parent.shape
    plan = native_subdivision_plan(store.meta["radius_km"], height)["subdivisions_per_native_pixel"]
    factors = (1, plan["intermediate"], plan["90m"], plan["30m"])
    seam = None if split is None else split - west
    tiles = list(_shore_tiles(box)) if seam is None else [(0, 0, rows, seam), (0, seam, rows, cols)]
    seams = tile_seams(tuple(tiles), seam)
    boundary_count = len(tiles)
    thresholds = store.meta.get("river_q_m3s", {})
    graded = split is None and bool(thresholds)

    def register(crop: Box) -> None:
        for tile in _interior_tiles(box, split, crop):
            if tile not in tiles:
                tiles.append(tile)

    if target_720m is not None:
        register(target_720m)
    active_counts = {"720m": len(tiles)}
    candidates = [intermediate]
    surface_area = surface_box or box
    transition: tuple[Patch, ...] = ()
    if surface_box is not None:
        if surface is None:
            raise ValueError("A transition requires a 90m surface")
        register(surface_box)
        top, left, bottom, right = surface_box
        transition = (
            (
                (
                    (top - north) * factors[1],
                    (left - west) * factors[1],
                    (bottom - north) * factors[1],
                    (right - west) * factors[1],
                ),
                surface,
            ),
        )
    active_counts["90m"] = len(tiles)
    if surface is not None:
        candidates.append(surface)
    patches: list[Patch] = []
    if peers and (fine is None or conflicts is not None):
        raise ValueError("Separated cores must already have individual terrain candidates")
    if audit_box is not None and (fine is not None or products is not None):
        raise ValueError("A crop preflight only reviews parents and cannot publish products")
    if audit_core is not None and (audit_box is None or surface is not None):
        raise ValueError("A two-stage preflight requires a 720m parent and a planned 90m crop")
    footprint = fine[0] if fine is not None else audit_box
    if footprint is not None:
        if surface_box is not None:
            _interior_tiles(surface_area, split, footprint)
        register(footprint)
    if audit_core is not None and audit_box is not None:
        _interior_tiles(audit_box, split, audit_core)
        register(audit_core)
    if planned_core is not None:
        if surface is None or footprint is not None:
            raise ValueError("A pending core requires only a 90m surface")
        _interior_tiles(surface_area, split, planned_core)
        register(planned_core)
    areas = (() if fine is None else (fine,)) + peers
    if fine is not None:
        if surface is None:
            raise ValueError("A 30m trial requires its 90m parent")
        for bounds, field in areas:
            top, left, bottom, right = bounds
            if bounds != footprint:
                if surface_box is not None:
                    _interior_tiles(surface_area, split, bounds)
                register(bounds)
            scale = factors[2]
            patches.append(
                (
                    (
                        (top - surface_area[0]) * scale,
                        (left - surface_area[1]) * scale,
                        (bottom - surface_area[0]) * scale,
                        (right - surface_area[1]) * scale,
                    ),
                    field,
                )
            )
        candidates.append(fine[1])
    for protected in protected_boxes:
        if not any(
            bounds[0] <= protected[0] < protected[2] <= bounds[2]
            and bounds[1] <= protected[1] < protected[3] <= bounds[3]
            for bounds, _ in areas
        ):
            raise ValueError("Protected cores must lie inside fine coverage")
        register(protected)
    active_counts["30m"] = len(tiles)
    enclosing = box
    for planned in reserved:
        _interior_tiles(enclosing, split, planned)
        register(planned)
        enclosing = planned
    samples = sum(grid.size for grid in candidates) + sum(grid.size for _, grid in peers)
    if samples + terrain.size >= 2**31:
        raise ValueError("Packed drainage exceeds signed pixel identifiers")
    stacks = [terrain, *candidates, *(grid for _, grid in peers)]
    packed_rows = sum(len(grid) for grid in stacks) + len(stacks) - 1
    packed_cells = packed_rows * max(grid.shape[1] for grid in stacks)
    padding_cells = packed_cells - sum(grid.size for grid in stacks)
    estimate = 64 * store.truth.values.size + 512 * samples + 128 * padding_cells + 2**29
    worker_budget(estimate, cap=1, memory_fraction=0.5)
    supply = _RootSupply(store, box, margin, padding)
    if _supply is not None:
        if _supply != supply:
            raise ValueError("Different root supply for inland replay")
        supply = _supply
    frame = supply.frame
    monthly, external = supply.monthly
    if graded:
        frame, external = _shore_groups(frame, external, width)
    margin = -frame.grid.top
    padding = border - margin
    registered = []
    channel_counts = {}
    for position, horizontal in () if graded else seams:
        edges = _crossings(
            frame.links,
            (frame.grid,),
            position,
            cols if horizontal else rows,
            frame.flow,
            horizontal=horizontal,
        )
        channel_counts[position, horizontal] = int((edges[3] >= CHANNEL_Q_M3S).sum())
        for pixel, section in register_sections(*edges):
            if seam is None:
                section = replace(section, seam=position, horizontal=horizontal)
            registered.append((pixel, section))
    sections = tuple(section for _, section in registered)
    if len(tiles) + len(sections) > TRACE_BITS:
        raise UnsupportedFootprintError("Too many tiles and sections for a single source audit")
    root = trace_water(
        frame.links,
        (frame.grid,),
        frame.source,
        seam,
        sections,
        tuple(tiles),
        terminals=frame.terminals,
    )
    if not np.allclose(root.flow, frame.flow, atol=1e-10, rtol=1e-10):
        raise ValueError("Cannot reconstruct dry source runoff")
    trace_by_tier = {"truth": root}
    prior_crossings = _river_crossings(root, frame.links, seams, box, 0.0) if graded else []
    prior_links = frame.links
    reference, _ = _monthly_trace(
        frame, root, frame.links, monthly, external, north, height, crossings=tuple(prior_crossings)
    )
    seasons = {"truth": reference}
    reference_tree = confluences(frame.links, frame.inlets, frame.flow[frame.inlets])
    records: dict[str, Any] = {}
    native = (north - border, height)
    cover = (border, border, border + rows, border + cols)
    for index, candidate in enumerate(candidates, 1):
        tier = TIERS[index]
        parent_name = TIERS[index - 1]
        floor = float(thresholds[tier]) if graded else 0.0
        limits = _source_limits(tier)
        factor = factors[index]
        ratio = factor // factors[index - 1]
        base = parent
        first = (surface_area[0] if index == 3 else north) * factors[index - 1]
        chain = transition if index >= 2 else ()
        if index == 3:
            chain = (*chain, patches[0])
        others = tuple(patches[1:]) if index == 3 else ()
        if chain:
            (start, begin, stop, end), _ = chain[-1]
            base = parent[start:stop, begin:end]
            first += start
        weights = row_weights(first, len(base), height * factors[index - 1], ratio)
        error = _mean_error(candidate, base, weights)
        for (top, left, bottom, right), field in others:
            extra_weights = row_weights(
                surface_area[0] * factors[2] + top, bottom - top, height * factors[2], ratio
            )
            error = max(error, _mean_error(field, parent[top:bottom, left:right], extra_weights))
        parent = candidate
        outer_index = index - len(chain)
        grid = candidates[outer_index - 1]
        scale = factors[outer_index]
        solution = nested_drainage(
            terrain,
            grid,
            cover,
            native_rows=native,
            radius_km=store.meta["radius_km"],
            refinements=chain,
            peers=others,
            fixed_water=fixed_water,
        )
        contacts = inland_contacts(
            solution,
            terrain,
            grid,
            cover,
            native,
            chain[0] if chain else None,
            inner=chain[1:],
            peers=others,
            fixed_water=fixed_water,
        )
        links = _reconnect(
            frame,
            solution.receiver,
            terrain.shape,
            padding,
            margin,
            terrain=terrain,
            native=native,
            levels=solution.filled_m,
            contacts=contacts,
            fixed_water=fixed_water,
            local_control=graded,
        )
        grids: tuple[NativeGrid, ...] = (frame.grid, NativeGrid(0, 0, grid.shape, scale))
        if transition and index >= 2:
            grids += (
                NativeGrid(
                    surface_area[0] - north, surface_area[1] - west, candidates[1].shape, factors[2]
                ),
            )
        if index == 3:
            grids += tuple(
                NativeGrid(bounds[0] - north, bounds[1] - west, field.shape, factor)
                for bounds, field in areas
            )
        if others:
            candidate = np.concatenate([field.ravel() for _, field in patches])
        trace = trace_water(
            links,
            grids,
            _pack(frame.source, grids, north, height),
            seam,
            sections,
            tuple(tiles),
            terminals=np.pad(frame.terminals, (0, len(links) - len(frame.links))),
        )
        failures: set[str] = set()
        if any(record["failures"] for record in records.values()):
            failures.add("ancestor_rejected")
        if solution.lakes.any():
            failures.add("new_lake")
        if graded:
            missed = _missed_tile_inlets(frame, root, trace, thresholds["truth"], boundary_count)
        else:
            check_inlets = missed_contacts if split is None else missed_inlets
            missed = check_inlets(links, grids, frame.inlets, frame.links[frame.inlets])
        if missed:
            failures.add("missed_inlet")
        matched = []
        if not solution.lakes.any() and len(seasons) == index:
            crossings = []
            if graded:
                crossings = _river_crossings(trace, links, seams, box, 0.0)
            season, active = _monthly_trace(
                frame, trace, links, monthly, external, north, height, crossings=tuple(crossings)
            )
            if graded:
                matched = _match_crossings(
                    trace_by_tier[parent_name],
                    prior_links,
                    prior_crossings,
                    trace,
                    links,
                    crossings,
                    thresholds[parent_name],
                    failures,
                    floor=floor,
                )
                prior_links, prior_crossings = links, crossings
            season["comparisons"] = {
                name: _seasonal_changes(
                    season,
                    prior,
                    failures if not graded or name == parent_name else set(),
                    limits[name],
                    floor=floor,
                    aggregate_lakes=graded,
                )
                for name, prior in seasons.items()
            }
            seasons[tier] = season
        else:
            failures.add("unverified_monthly_storage")
        discharge = {}
        for key in frame.destinations:
            exits = np.flatnonzero(frame.terminals == int(key))
            total = float(trace.flow[exits].sum())
            expected = float(root.flow[exits].sum())
            discharge[key] = {"reference_m3s": expected, "candidate_m3s": total}
            if (
                not graded
                and int(key) < 0
                and not np.isclose(total, expected, atol=1e-10, rtol=1e-10)
            ):
                failures.add("lake_inflow_changed")
            for name, prior in trace_by_tier.items():
                if graded and name != parent_name:
                    continue
                reference_flow = float(prior.flow[exits].sum())
                allowed = (
                    limits[name] * reference_flow
                    if int(key) < 0
                    else discharge_allowance_m3s(reference_flow, limits[name])
                )
                if abs(total - reference_flow) > max(allowed, floor):
                    failures.add("outlet_discharge")
                    if graded and int(key) < 0:
                        failures.add("lake_inflow_changed")
        if contacts["blocked_entries"] and not graded:
            failures.add("blocked_entry")
        tree = confluences(links, frame.inlets, frame.flow[frame.inlets])
        for (position, horizontal), count in channel_counts.items():
            channels = _crossings(
                links,
                grids,
                position,
                cols if horizontal else rows,
                trace.flow,
                horizontal=horizontal,
            )[3]
            if int((channels >= CHANNEL_Q_M3S).sum()) != count:
                failures.add("channel_count")
        active_count = active_counts[tier]
        checked_count = boundary_count if graded else active_count
        comparisons = {
            name: _compare(
                trace,
                prior,
                failures if not graded or name == parent_name else set(),
                limits[name],
                active_count=checked_count,
                floor=floor,
            )
            for name, prior in trace_by_tier.items()
        }
        budgets = {name: group[:active_count] for name, group in comparisons.items()}
        planning = _prepare if not graded and split is None and (index == 1 or not sections) else ()
        reserve_banks = bool(planning and not sections)
        failed_visits = tuple(
            sum(
                1 << (len(trace.gauges) + tile)
                for tile, item in enumerate(group)
                if not graded or name == parent_name
                if tile < checked_count
                or (not graded and (not planning or reserve_banks) and tiles[tile] in _prepare)
                if item["inherited"]["changed_m3s"]
                > max(
                    floor,
                    limits[name] * item["inherited"]["original_m3s"],
                )
            )
            for name, group in comparisons.items()
        )
        repairable = {"local_runoff", "inherited_runoff", "confluence_order", "missed_inlet"}
        if sections and (index == 1 or split is None):
            repairable.update(CHANNEL_FAILURES)
        if (
            conflicts is not None
            and (failures or any(failed_visits))
            and index == len(candidates)
            and failures <= repairable
        ):
            from .native_repair import DrainageConflict, RingSlopes

            ring = None
            downhill = None
            if chain and split is None and not others:
                ring_contacts = solution.ring_contacts(candidate.size, len(links), factor)
                pixels, rim, levels, _ = ring_contacts
                falls = candidate.ravel()[pixels] > levels
                downhill = pixels[falls], rim[falls]
                if failed_visits[-1] and "local_runoff" not in failures:
                    ring = RingSlopes.capture(
                        trace,
                        trace_by_tier[TIERS[index - 1]],
                        links,
                        ring_contacts,
                        active_count,
                        failed_visits[-1],
                        base,
                    )

            conflicts.append(
                DrainageConflict.capture(
                    trace,
                    tuple(trace_by_tier.values()),
                    links,
                    frame.inlets,
                    solution.filled_m[-candidate.size :],
                    reference_tree,
                    tree,
                    (first * ratio, height * factor),
                    weights,
                    frame.links[frame.inlets],
                    failed_visits,
                    missed,
                    solution.exterior_slopes(candidate.size, factor),
                    crossing_tiles=(
                        active_count
                        if reserve_banks
                        or (
                            split is None
                            and sections
                            and (index > 1 or failures & CHANNEL_FAILURES)
                        )
                        else None
                    ),
                    planned_visits=sum(
                        1 << (len(trace.gauges) + slot)
                        for slot, tile in enumerate(tiles)
                        if tile in planning
                    ),
                    rim_contacts=downhill,
                    ring=ring,
                )
            )
        records[tier] = {
            "ground": _digest(candidate),
            "missed_inlets": missed,
            "season": seasons.get(tier),
            "outlets": discharge,
            "receiver": _digest(links),
            "discharge_m3s": _digest(trace.flow),
            "grids": [asdict(item) for item in grids],
            "factor": factor,
            "parent_error_m": error,
            "contacts": contacts,
            "confluences": sorted(tree),
            "sections": [asdict(item) for item in trace.gauges],
            **({"matched_crossings": matched, "checked_tiles": checked_count} if graded else {}),
            "exchanges": [asdict(item) for item in trace.exchanges[:active_count]],
            "budgets": budgets,
            "failures": sorted(failures),
        }
        if active_count < len(tiles):
            records[tier]["projection"] = {
                "tiles": tiles[active_count:],
                "exchanges": [asdict(item) for item in trace.exchanges[active_count:]],
                "budgets": {name: group[active_count:] for name, group in comparisons.items()},
            }
        if products is not None and not failures and tier in seasons:
            products[tier] = InlandFields(candidate, links, trace.flow, active)
        trace_by_tier[tier] = trace
    return {
        "schema": "inland-water-review-v1",
        "root": store.revision,
        "box": box,
        **({"target_720m": target_720m} if target_720m is not None else {}),
        **({"reserved": reserved} if reserved else {}),
        **({"planned_core": planned_core} if planned_core is not None else {}),
        **({"surface_box": surface_box} if surface_box is not None else {}),
        "split": split,
        "fine_box": fine[0] if fine and not peers else None,
        **({"fine_boxes": [bounds for bounds, _ in areas]} if peers else {}),
        "margin": margin,
        "padding": padding,
        "destinations": frame.destinations,
        **({"exterior_returns": frame.returns} if frame.returns else {}),
        **({"fixed_water_pixels": int(fixed_water.sum())} if fixed_water is not None else {}),
        "root_season": seasons["truth"],
        "inlet_count": len(frame.inlets),
        "source_limit": SOURCE_LIMIT,
        "source_limits": {name: _source_limits(name) for name in records},
        "tiles": tiles,
        "sections": [
            {
                "start": item.start,
                "stop": item.stop,
                "decreasing": item.decreasing,
                **({"seam": item.seam, "horizontal": item.horizontal} if seam is None else {}),
                "source_pixel": (north - margin + pixel // frame.grid.shape[1]) * width
                + (west - margin + pixel % frame.grid.shape[1]) % width,
            }
            for pixel, item in registered
        ],
        "tiers": records,
    }
