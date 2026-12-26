"""Review mixed-resolution lake shores against the registered global drainage."""

from __future__ import annotations

from dataclasses import asdict, dataclass, replace
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy import ndimage

from dreamulator.utils.resources import worker_budget

from .coastal_review import (
    CoastalBuild,
    _inlets,
    _inset_contact,
    _reaches_shore,
    _shore_segment,
    coastal_surfaces,
)
from .inland_review import (
    TIERS,
    Box,
    InlandFields,
    UnsupportedFootprintError,
    _compare,
    _digest,
    _Frame,
    _join_radius,
    _mean_error,
    _monthly_trace,
    _pack,
    _seasonal_changes,
    _shore_tiles,
    _source_limits,
)
from .native_adoption import adjustment, relief_scale
from .native_repair import balance_roundoff, fit_shore_contacts, fit_shore_exits
from .native_water import (
    LakeRoutingError,
    NativeGrid,
    NestedDrainage,
    first_contact,
    inland_contacts,
    nested_drainage,
    review_exterior_spill,
)
from .native_water_audit import (
    WaterTrace,
    _project,
    confluences,
    trace_water,
)
from .prog_erosion import priority_flood
from .water_regions import water_components, wet_spans
from .world_hydrology import CHANNEL_Q_M3S, MONTH_SECONDS, OCEAN, LakeReplay, monthly_discharge_m3s
from .world_runoff import ClimateRunoff

if TYPE_CHECKING:
    from .terrain_pyramid import TerrainPyramid

LAKE_REVIEW = "lake-water-review-v2"


def verify_lake_piece(mask: np.ndarray, box: Box, piece: Box, record: dict[str, Any]) -> None:
    """Require the same submerged cells and actual shared wet intervals after a join."""
    north, west, south, east = (
        (value - offset) * record["factor"]
        for value, offset in zip(piece, box[:2] * 2, strict=True)
    )
    local = mask[north:south, west:east]
    if _digest(local) != record["lake_mask"]:
        raise LakeRoutingError("Lake coverage changed inside a verified rectangle")
    contacts = {}
    if north:
        contacts["north"] = local[0] & mask[north - 1, west:east]
    if south < len(mask):
        contacts["south"] = local[-1] & mask[south, west:east]
    if west:
        contacts["west"] = local[:, 0] & mask[north:south, west - 1]
    if east < mask.shape[1]:
        contacts["east"] = local[:, -1] & mask[north:south, east]
    for side, pixels in contacts.items():
        registered = tuple(map(tuple, record["wet_edges"][side]))
        if wet_spans(pixels) != registered:
            raise LakeRoutingError("Shared lake contact changed on a verified edge")


@dataclass(frozen=True)
class _Shore:
    interior: np.ndarray
    exterior: np.ndarray

    def constraints(self, factor: int) -> tuple[np.ndarray, np.ndarray]:
        fixed = np.zeros(np.multiply(self.interior.shape, factor), bool)
        fixed[0] = self.exterior[0, 1:-1].repeat(factor)
        fixed[-1] = self.exterior[-1, 1:-1].repeat(factor)
        fixed[:, 0] |= self.exterior[1:-1, 0].repeat(factor)
        fixed[:, -1] |= self.exterior[1:-1, -1].repeat(factor)
        original = self.interior.repeat(factor, 0).repeat(factor, 1)
        wet = fixed & original
        fixed[[0, -1], :] = True
        fixed[:, [0, -1]] = True
        return wet, fixed & ~original

    def check(self, mask: np.ndarray, factor: int) -> dict[str, Any]:
        wet, dry = self.constraints(factor)
        if not mask[wet].all() or mask[dry].any():
            raise LakeRoutingError("Lake contact changed on a frozen exterior edge")
        return {
            "north": wet_spans(mask[0] & self.exterior[0, 1:-1].repeat(factor)),
            "south": wet_spans(mask[-1] & self.exterior[-1, 1:-1].repeat(factor)),
            "west": wet_spans(mask[:, 0] & self.exterior[1:-1, 0].repeat(factor)),
            "east": wet_spans(mask[:, -1] & self.exterior[1:-1, -1].repeat(factor)),
        }


class _DetachedWaterError(LakeRoutingError):
    def __init__(self, mask: np.ndarray, detached: np.ndarray) -> None:
        super().__init__("Lake lost a face connection")
        self.mask = mask
        self.detached = detached

    def bridge(self, field: np.ndarray, dry: np.ndarray) -> np.ndarray:
        """Find the lowest one-pixel saddle to anchored water for each detached patch."""
        attached = self.mask & ~self.detached
        coast = ndimage.binary_dilation(attached) & ~self.mask & ~dry
        labels, _ = ndimage.label(self.detached)
        wet = self.mask.copy()
        for index, region in enumerate(ndimage.find_objects(labels), 1):
            area = tuple(slice(max(0, part.start - 1), part.stop + 1) for part in region)
            candidates = coast[area] & ndimage.binary_dilation(labels[area] == index)
            if not candidates.any():
                raise LakeRoutingError("No free saddle to the registered lake")
            saddle = np.argmin(np.where(candidates, field[area], np.inf))
            wet[area].flat[saddle] = True
        return wet


@dataclass(frozen=True)
class _Domain:
    grid: NativeGrid
    terrain: np.ndarray
    levels: np.ndarray
    original: np.ndarray
    extent: Box
    lake: int
    anchor: int
    shore: _Shore

    def verify(self, store: TerrainPyramid, result: NestedDrainage, factor: int) -> np.ndarray:
        review_exterior_spill(store.water, self.grid, result, self.lake, self.anchor)
        size = self.terrain.size
        group = result.lakes[self.anchor]
        child = result.lakes[size:]
        if ((child != 0) & (child != group)).any() or not child.any():
            raise LakeRoutingError("Unregistered or missing lake on refined ground")
        mask = (child == group).reshape(np.multiply(self.shore.interior.shape, factor))
        outer = self.original & result.active[:size].reshape(self.grid.shape)
        coarse, fine, _ = result.last_contacts
        rows, cols = np.divmod(coarse, self.grid.shape[1])
        inner_y, inner_x = np.divmod(fine - size, mask.shape[1])
        north, west = self.extent[:2]
        face = abs(rows - north - inner_y // factor) + abs(cols - west - inner_x // factor) == 1
        left, right = water_components([outer, mask], coarse[face], fine[face])
        before = ndimage.label(self.original)[0]
        pairs = np.unique(np.stack((before[outer], left[outer])), axis=1)
        if (
            len(np.unique(pairs[0])) != pairs.shape[1]
            or len(np.unique(pairs[1])) != pairs.shape[1]
            or before.max() != pairs.shape[1]
        ):
            raise LakeRoutingError("Lake lost a face connection or joined a separate bay")
        detached = mask & ~np.isin(right, pairs[1])
        if detached.any():
            raise _DetachedWaterError(mask, detached)
        return np.asarray(mask)


def _domain(store: TerrainPyramid, box: Box) -> _Domain:
    north, west, south, east = box
    water = store.water
    bodies = water.bodies
    if east > bodies.shape[1]:
        raise UnsupportedFootprintError("Lake support crosses a global chart boundary")
    codes = np.unique(bodies[north:south, west:east])
    codes = codes[codes < 0]
    if len(codes) != 1 or codes[0] == OCEAN:
        raise UnsupportedFootprintError("Expected one registered lake without ocean")
    lake = -int(codes[0]) - 1
    if not water.lake_outflow_m3s[lake] > 0:
        raise UnsupportedFootprintError("A terminal basin has no verified water surface")
    rows, cols = np.where(bodies == codes[0])
    top, left = min(north, int(rows.min())) - 12, min(west, int(cols.min())) - 12
    bottom = max(south, int(rows.max()) + 1) + 12
    right = max(east, int(cols.max()) + 1) + 12
    if top < 0 or left < 0 or bottom > len(bodies) or right > bodies.shape[1]:
        raise UnsupportedFootprintError("Lake support crosses a global chart boundary")
    area = np.s_[top:bottom, left:right]
    grid = NativeGrid(top, left, bodies[area].shape, 1)
    original = bodies[area] == codes[0]
    extent = north - top, west - left, south - top, east - left
    exterior = original.copy()
    exterior[extent[0] : extent[2], extent[1] : extent[3]] = False
    anchors = np.flatnonzero(exterior)
    if not anchors.size:
        raise UnsupportedFootprintError("Lake has no exterior anchor")
    shore = _Shore(
        bodies[north:south, west:east] == codes[0],
        bodies[north - 1 : south + 1, west - 1 : east + 1] == codes[0],
    )
    ocean = bodies == OCEAN
    ground = store.truth.metres()
    ground[ocean] = store.meta["sea_level_m"]
    levels = priority_flood(ground, ~ocean, eps=0, globe=True)[0][area].copy()
    terrain = ground[area].copy()
    terrain[[0, -1]] = levels[[0, -1]]
    terrain[:, [0, -1]] = levels[:, [0, -1]]
    return _Domain(grid, terrain, levels, original, extent, lake, int(anchors[0]), shore)


def _last_land(links: np.ndarray, wet: np.ndarray, start: int) -> int:
    node = start
    for _ in range(len(links)):
        target = int(links[node])
        if target < 0:
            return -1
        if wet[target]:
            return node
        node = target
    raise ValueError("Cycle on a registered lake tributary")


@dataclass(frozen=True)
class _Tributary:
    start: int
    mouth: int
    contact: int
    segment: list[int]

    def accepts(
        self,
        links: np.ndarray,
        projected: np.ndarray,
        last: int,
        grids: tuple[NativeGrid, ...],
        wet: np.ndarray,
    ) -> bool:
        if last < 0:
            return False
        width = grids[0].shape[1]
        target = int(links[last])
        segment = np.asarray(self.segment)
        if projected[target] != self.mouth:
            return _reaches_shore(links, self.start, last, projected, self.mouth, segment, width)
        size = grids[0].shape[0] * width
        return bool(
            target >= size
            and projected[last] == self.mouth
            and _inset_contact(
                wet[size:].reshape(grids[-1].shape),
                target - size,
                grids[-1].factor,
                self.mouth,
                segment,
                width,
            )
        )


def _tributaries(
    frame: _Frame, incoming: np.ndarray, code: int, minimum: float
) -> tuple[_Tributary, ...]:
    wet = frame.terminals == code
    margin = -frame.grid.top
    covered = np.zeros(frame.grid.shape, bool)
    covered[margin:-margin, margin:-margin] = True
    crosses = (frame.links >= 0) & ~covered.ravel() & covered.ravel()[frame.links]
    starts = np.union1d(
        frame.inlets[incoming >= minimum],
        np.flatnonzero(crosses & (frame.flow >= minimum)),
    )
    result = []
    for start in starts.tolist():
        mouth = _last_land(frame.links, wet, start)
        if mouth < 0:
            continue
        contact = int(frame.links[mouth])
        segment = _shore_segment(wet.reshape(frame.grid.shape), mouth, contact)
        result.append(_Tributary(start, mouth, contact, segment.tolist()))
    return tuple(result)


def _check_tributaries(
    rivers: tuple[_Tributary, ...],
    trace: WaterTrace,
    links: np.ndarray,
    wet: np.ndarray,
) -> tuple[list[dict[str, Any]], set[str]]:
    if not rivers:
        return [], set()
    projected = _project(trace.grids, trace.grids[:1])
    contacts = []
    failures: set[str] = set()
    for river in rivers:
        last = _last_land(links, wet, river.start)
        valid = river.accepts(links, projected, last, trace.grids, wet)
        if last < 0:
            failures.add("lake_tributary_diverted")
        if trace.flow[river.start] < CHANNEL_Q_M3S:
            failures.add("lake_tributary_lost")
        contacts.append(
            {
                "start": river.start,
                "last_land": last,
                "projected_last_land": int(projected[last]) if last >= 0 else None,
                "projected_contact": int(projected[links[last]]) if last >= 0 else None,
                "on_segment": valid,
            }
        )
    return contacts, failures


@dataclass(frozen=True)
class _Audit:
    frame: _Frame
    supply: np.ndarray
    entry: np.ndarray
    incoming: np.ndarray
    tiles: tuple[Box, ...]
    code: int
    box: Box
    rivers: tuple[_Tributary, ...]
    minimum: float

    def splice(
        self, domain: _Domain, result: NestedDrainage, mask: np.ndarray
    ) -> tuple[np.ndarray, np.ndarray, int]:
        top, left, bottom, right = domain.extent
        margin = -self.frame.grid.top
        crop = np.s_[top - margin : bottom + margin, left - margin : right + margin]
        keep = np.arange(domain.terrain.size).reshape(domain.grid.shape)[crop].ravel()
        selected = np.r_[keep, np.arange(domain.terrain.size, result.receiver.size)]
        mapping = np.full(result.receiver.size + 1, -1, np.int32)
        mapping[selected] = np.arange(selected.size)
        links = mapping[result.receiver[selected]]
        size = keep.size
        wet = np.r_[domain.original[crop].ravel() & result.active[keep], mask.ravel()]
        links[wet] = -1
        changed = (links[:size] != self.frame.links) | (
            result.filled_m[keep] != domain.levels[crop].ravel()
        )
        ring, radius = _join_radius(changed, self.frame.grid.shape, margin)
        outside = np.flatnonzero(radius > ring)
        if np.any(links[outside] >= size) or np.any((links[size:] < 0) != mask.ravel()):
            raise LakeRoutingError("Unverified lake perimeter or new dry terminal")
        if np.any((result.lakes[keep] > 0) != wet[:size]):
            raise LakeRoutingError("Another lake entered the audit frame")
        links[outside] = self.frame.links[outside]
        terminals = np.pad(self.frame.terminals, (0, mask.size))
        terminals[:size][~result.active[keep]] = 0
        terminals[wet] = self.code
        return links, terminals, ring


def _audit(store: TerrainPyramid, box: Box, lake: int, climate: ClimateRunoff) -> _Audit:
    north, west, south, east = box
    width = store.truth.width
    water = store.water
    code = -lake - 1
    for margin in range(8, 3, -1):
        top, left = north - margin, west - margin
        bottom, right = south + margin, east + margin
        bodies = water.bodies[top:bottom, left:right].ravel()
        if not np.any((bodies < 0) & (bodies != code)):
            break
    else:
        raise UnsupportedFootprintError("Multiple lake or marine interfaces in the audit frame")
    pixels = np.arange(top, bottom)[:, None] * width + np.arange(left, right)
    grid = NativeGrid(-margin, -margin, pixels.shape, 1)
    spill_y, spill_x = np.divmod(water.lake_outlets, width)
    if np.any((spill_y >= north) & (spill_y < south) & (spill_x >= west) & (spill_x < east)):
        raise UnsupportedFootprintError("A lake control lies inside the replacement")
    dry = bodies >= 0
    rows, cols = np.divmod(water.receiver.ravel()[pixels.ravel()], width)
    inside = (rows >= top) & (rows < bottom) & (cols >= left) & (cols < right)
    links = np.where(inside, (rows - top) * grid.shape[1] + cols - left, -1).astype(np.int32)
    terminals = np.where(dry, np.where(inside, 0, pixels.ravel() + 1), code)
    flow = np.zeros((pixels.size, 12))
    flow[dry] = monthly_discharge_m3s(water, climate, store.meta["radius_km"], pixels.ravel()[dry])
    supply = flow.copy()
    local = inside & dry[links]
    np.subtract.at(supply, links[local], flow[local])
    if supply.min() < -1e-9:
        raise ValueError("Negative lake frame supply")
    supply = np.maximum(supply, 0)
    entry, incoming = _inlets(store, (top, left, bottom, right))
    frame = _Frame(
        grid,
        links,
        np.empty((0, 2), int),
        flow.mean(axis=1),
        supply.mean(axis=1),
        entry,
        terminals,
        {str(key): {} for key in np.unique(terminals) if key},
    )
    return _Audit(
        frame,
        supply,
        entry,
        incoming,
        _shore_tiles(box),
        code,
        box,
        _tributaries(frame, incoming, code, store.meta["channel_q_m3s"]),
        store.meta["channel_q_m3s"],
    )


@dataclass(frozen=True)
class _Trial:
    trace: WaterTrace
    links: np.ndarray
    wet: np.ndarray
    season: dict[str, Any]
    joins: set[tuple[int, ...]]
    active: np.ndarray


def _trial(
    audit: _Audit, links: np.ndarray, terminals: np.ndarray, masks: list[np.ndarray], height: int
) -> _Trial:
    frame = replace(audit.frame, terminals=terminals)
    grids: tuple[NativeGrid, ...] = (frame.grid,)
    if masks:
        factor = len(masks[-1]) // (audit.box[2] - audit.box[0])
        grids = (*grids, NativeGrid(0, 0, masks[-1].shape, factor))
    wet = terminals == audit.code
    source = _pack(frame.source, grids, audit.box[0], height, masks)
    trace = trace_water(
        links,
        grids,
        source,
        0,
        (),
        audit.tiles,
        terminals=terminals,
        shared_sink=audit.code,
        shore_origin=audit.box[:2],
        lake_registration=(audit.frame.links, audit.frame.terminals == audit.code)
        if masks
        else None,
    )
    season, active = _monthly_trace(
        frame,
        trace,
        links,
        audit.supply,
        {},
        audit.box[0],
        height,
        masks=masks,
        mouths={river.start: river.start for river in audit.rivers},
    )
    joins = confluences(links, audit.entry, audit.incoming, ocean=wet)
    return _Trial(trace, links, wet, season, joins, active)


def _compare_trial(
    audit: _Audit, trial: _Trial, prior: _Trial, limit: float, failures: set[str]
) -> list[dict[str, Any]]:
    major = audit.entry[audit.incoming >= audit.minimum]
    if not trial.trace.same_interfaces(prior.trace, major):
        failures.add("inlet_route")
    _seasonal_changes(trial.season, prior.season, failures, limit)
    for key, values in prior.season["monthly_m3s"].items():
        if key.startswith("outlet/") and not np.allclose(
            trial.season["monthly_m3s"][key], values, rtol=1e-10, atol=1e-10
        ):
            failures.add("lake_frame_flux")
    return _compare(trial.trace, prior.trace, failures, limit)


def _wet_approaches(root: _Trial, trial: _Trial, mask: np.ndarray, wet: np.ndarray) -> np.ndarray:
    """Reconnect a displaced exterior lake entry to water within its original rim cell."""
    grid, child = trial.trace.grids
    links = root.links
    entry = (links >= 0) & root.wet[links] & (root.trace.local == 0)
    displaced = trial.trace.routes[: len(links)] & root.trace.local[links]
    sources = np.flatnonzero(entry & (displaced != 0) & (root.trace.flow > 0))
    if not sources.size:
        return wet
    start = np.column_stack(np.divmod(sources, grid.shape[1])) + (grid.top, grid.left)
    end = np.column_stack(np.divmod(links[sources], grid.shape[1])) + (grid.top, grid.left)
    factor = child.factor
    shape = mask.shape[0] // factor, mask.shape[1] // factor
    contacts = first_contact(start, end, shape, factor)
    desired = wet.copy()
    for cell in contacts:
        row, col = divmod(int(cell), mask.shape[1])
        if row in (0, len(mask) - 1):
            section, output, index = mask[row], desired[row], col
        else:
            section, output, index = mask[:, col], desired[:, col], row
        begin = index // factor * factor
        options = np.flatnonzero(section[begin : begin + factor]) + begin
        if options.size:
            target = options[np.argmin(abs(options - index))]
            output[min(index, target) : max(index, target) + 1] = True
    return desired


def review_lake(
    store: TerrainPyramid,
    box: Box,
    candidates: tuple[np.ndarray, ...],
    products: dict[str, InlandFields],
    build: CoastalBuild,
) -> dict[str, Any]:
    """Audit the whole lake and replace only the requested native rectangle."""
    height, width = store.water.receiver.shape
    samples = sum(field.size for field in candidates)
    worker_budget(64 * height * width + 512 * samples + 2**29, cap=1, memory_fraction=0.5)
    domain = _domain(store, box)
    lake = domain.lake
    climate = ClimateRunoff.read(store.planet)
    audit = _audit(store, box, lake, climate)
    replay = LakeReplay(store.water, climate, store.meta["radius_km"])
    budget = replay.root
    root = _trial(audit, audit.frame.links, audit.frame.terminals, [], height)
    ancestors = {"truth": root}
    storage = budget.storage_change_m3(lake)
    if storage is None:
        raise UnsupportedFootprintError("Unresolved lake storage")
    key = f"outlet/{audit.code}"
    root_local = np.asarray(root.season["monthly_m3s"][key]) * MONTH_SECONDS
    unchanged = budget.supply_m3[lake] - root_local
    if np.any(unchanged < -1e-10 * np.maximum(1.0, budget.supply_m3[lake])):
        raise ValueError("Audited inflows exceed registered lake supply")
    unchanged = np.maximum(unchanged, 0)
    level = float(store.water.lake_levels_m[lake])
    records: dict[str, Any] = {}
    report = {
        "schema": LAKE_REVIEW,
        "root": store.revision,
        "box": box,
        "fine_box": box if len(candidates) == 3 else None,
        "lake": {
            "code": audit.code,
            "identity": f"lake/{lake + 1}",
            "level_m": level,
            "outlet": int(store.water.lake_outlets[lake]),
            "tributaries": [asdict(river) for river in audit.rivers],
            "supply_m3": budget.supply_m3[lake].tolist(),
            "unchanged_supply_m3": unchanged.tolist(),
            "demand_m3": budget.demand_m3[lake].tolist(),
            "spill_m3": budget.spill_m3[lake].tolist(),
            "storage_change_m3": storage.tolist(),
        },
        "tiles": audit.tiles,
        "root_season": root.season,
        "tiers": records,
    }
    masks: list[np.ndarray] = []
    pitch = np.pi * store.meta["radius_km"] * 1000 / height
    spacing = pitch * np.array([1, np.sin(np.pi * (box[0] + box[2]) / (2 * height))])
    previous = 1
    surfaces = coastal_surfaces(store, box, len(candidates), intermediate_m=build.intermediate_m)
    for index, (raw, parent, weights, factor) in enumerate(surfaces):
        tier = TIERS[index + 1]
        wet, dry = domain.shore.constraints(factor)
        field = candidates[index]
        if tier not in build.pinned:
            path = build.directory / f"{tier}-trial.npy"
            fitted = fit_shore_contacts(raw, parent, weights, level, wet=wet, dry=dry)
            np.save(path, fitted, allow_pickle=False)
            field = np.load(path, allow_pickle=False)
        scale = relief_scale(parent, spacing / previous, factor // previous)
        limits = _source_limits(tier)
        exits_fitted = False
        for step in range(3):
            error = _mean_error(field, parent, weights)
            cost = adjustment(raw, field, scale)
            result = nested_drainage(
                domain.terrain,
                field,
                domain.extent,
                native_rows=(domain.grid.top, height),
                radius_km=store.meta["radius_km"],
            )
            try:
                mask = domain.verify(store, result, factor)
            except _DetachedWaterError as error:
                if step or tier in build.pinned:
                    raise
                wet = error.bridge(field, dry) | wet
                proposal = fit_shore_contacts(field, parent, weights, level, wet=wet, dry=dry)
                np.save(path, proposal, allow_pickle=False)
                field = np.load(path, allow_pickle=False)
                continue
            edges = domain.shore.check(mask, factor)
            attempts = []
            for contacts in (False, True):
                if contacts:
                    inland_contacts(
                        result,
                        domain.terrain,
                        field,
                        domain.extent,
                        (domain.grid.top, height),
                        exterior_lake=int(result.lakes[domain.anchor]),
                    )
                links, terminals, ring = audit.splice(domain, result, mask)
                trial = _trial(audit, links, terminals, [*masks, mask], height)
                observed, failures = _check_tributaries(audit.rivers, trial.trace, links, trial.wet)
                budgets = {
                    name: _compare_trial(audit, trial, prior, limits[name], failures)
                    for name, prior in ancestors.items()
                }
                attempts.append(
                    {
                        "receiving_faces": contacts,
                        "failures": sorted(failures),
                        "tributaries": observed,
                    }
                )
                if not failures:
                    break
            if (
                exits_fitted
                or tier in build.pinned
                or not failures.intersection({"local_runoff", "inherited_runoff"})
            ):
                break
            desired = _wet_approaches(root, trial, mask, wet) if not step else wet
            if np.any(desired & ~wet):
                proposal = fit_shore_contacts(raw, parent, weights, level, wet=desired, dry=dry)
            else:
                exits_fitted = True
                proposal = fit_shore_exits(
                    field,
                    raw,
                    weights,
                    level,
                    prior=ancestors[TIERS[index]].trace,
                    trace=trial.trace,
                    wet=trial.wet,
                    drainage=result,
                    support=domain.grid,
                    origin=box[:2],
                    height=height,
                )
            if np.array_equal(proposal, field):
                break
            np.save(path, balance_roundoff(proposal, raw, parent, weights), allow_pickle=False)
            field = np.load(path, allow_pickle=False)
        masks.append(mask)
        if cost["tier"] != "normal":
            failures.add("terrain_adjustment")
        local = np.asarray(trial.season["monthly_m3s"][key]) * MONTH_SECONDS
        total = unchanged + local
        expected = storage + budget.demand_m3[lake] + budget.spill_m3[lake]
        if not np.allclose(total, expected, rtol=1e-10, atol=1e-5):
            failures.add("lake_monthly_balance")
        records[tier] = {
            "factor": factor,
            "grids": [asdict(grid) for grid in trial.trace.grids],
            "ground": _digest(field),
            "parent_error_m": error,
            "terrain_cost": cost,
            "receiver": _digest(links),
            "discharge_m3s": _digest(trial.trace.flow),
            "season": trial.season,
            "confluences": sorted(trial.joins),
            "attempts": attempts,
            "lake_supply_m3": total.tolist(),
            "audited_supply_m3": local.tolist(),
            "wet_edges": edges,
            "lake_mask": _digest(mask),
            "verified_rings": [ring - 1, ring],
            "exchanges": [asdict(item) for item in trial.trace.exchanges],
            "budgets": budgets,
            "failures": sorted(failures),
        }
        if failures:
            break
        products[tier] = InlandFields(field, links, trial.trace.flow, trial.active)
        ancestors[tier] = trial
        previous = factor
        raw[:] = field
    return report
