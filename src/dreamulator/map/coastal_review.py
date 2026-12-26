"""Verify a native coastal replacement against the pinned global drainage graph."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from dataclasses import field as default_field
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy import ndimage

from dreamulator.utils.resources import worker_budget

from .inland_review import (
    TIERS,
    Box,
    InlandFields,
    UnsupportedFootprintError,
    _check_meridian,
    _compare,
    _digest,
    _Frame,
    _join_radius,
    _monthly_supply,
    _monthly_trace,
    _pack,
    _reference,
    _seasonal_changes,
    _shore_tiles,
    _source_limits,
)
from .native_adoption import adjustment, relief_scale
from .native_repair import (
    CoastalSlopes,
    DrainageConflict,
    balance_roundoff,
    coastal_grades,
    fit_coastal_basins,
    limit_bank_cost,
    repair_channels,
)
from .native_spline import (
    PARENT_MEAN_TOLERANCE_M,
    NativeSpline,
    ParentMeanError,
    globe_support,
    parent_means,
    row_weights,
    support_weights,
)
from .native_water import (
    MarineRoutingError,
    NativeGrid,
    NestedDrainage,
    inland_contacts,
    nested_drainage,
)
from .native_water_audit import (
    SOURCE_LIMIT,
    WaterTrace,
    _project,
    _propagate,
    confluences,
    trace_water,
)
from .prog_erosion import priority_flood
from .river_routing import accumulate
from .td_core import native_subdivision_plan
from .world_hydrology import CHANNEL_Q_M3S, OCEAN

if TYPE_CHECKING:
    from collections.abc import Iterator
    from pathlib import Path

    from .terrain_pyramid import TerrainPyramid


def _inlets(store: TerrainPyramid, area: Box) -> tuple[np.ndarray, np.ndarray]:
    top, left, bottom, right = area
    rows, cols = np.mgrid[top - 2 : bottom + 2, left - 2 : right + 2]
    exterior = (rows < top) | (rows >= bottom) | (cols < left) | (cols >= right)
    width = store.truth.width
    rows, cols = rows[exterior], cols[exterior] % width
    dest_y, dest_x = np.divmod(store.water.receiver[rows, cols], width)
    local = (dest_x - left) % width
    enters = (top <= dest_y) & (dest_y < bottom) & (local < right - left)
    entry = (dest_y - top) * (right - left) + local
    return entry[enters], store.water.discharge_m3s[rows, cols][enters]


def _splice(
    solution: NestedDrainage,
    shape: tuple[int, int],
    old: np.ndarray,
    levels: np.ndarray,
    margin: int,
    padding: int,
) -> tuple[np.ndarray, np.ndarray, int]:
    size = old.size
    offset = shape[0] * shape[1]
    keep = np.arange(offset).reshape(shape)[padding:-padding, padding:-padding].ravel()
    selected = np.r_[keep, np.arange(offset, len(solution.receiver))]
    mapping = np.full(len(solution.receiver) + 1, -1, np.int32)
    mapping[selected] = np.arange(len(selected))
    links = mapping[solution.receiver[selected]]
    wet = solution.ocean[selected]
    changed = (links[:size] != old) | (solution.filled_m[keep] != levels.ravel())
    changed |= (solution.lakes[keep] != 0) | (old < 0) & ~wet[:size]
    ring, radius = _join_radius(changed, levels.shape, margin)
    outside = np.flatnonzero(radius > ring)
    if (links[outside] >= size).any() or solution.lakes[offset:].any():
        raise UnsupportedFootprintError("Unverified marine contact or lake storage")
    if solution.lakes[keep[radius <= ring]].any() or not np.array_equal(
        links[size:] < 0, wet[size:]
    ):
        raise MarineRoutingError("Coastal drainage has an unregistered terminal")
    links[outside] = old[outside]
    return links, wet, ring


def _channels(links: np.ndarray, wet: np.ndarray, flow: np.ndarray, minimum: float) -> np.ndarray:
    return np.flatnonzero((links >= 0) & wet[links] & (flow >= minimum))


def _shore_segment(
    ocean: np.ndarray, mouth: int, sea: int, *, periodic: bool = False
) -> np.ndarray:
    height, width = ocean.shape
    row, col = divmod(mouth, width)
    rows = np.arange(max(0, row - 1), min(height, row + 2))
    cols = np.arange(col - 1, col + 2)
    cols = cols % width if periodic else cols[(cols >= 0) & (cols < width)]
    cells = rows[:, None] * width + cols
    if ocean.flat[mouth] or sea not in cells or not ocean.flat[sea]:
        raise ValueError("Expected one adjacent registered shore contact")
    labels, _ = ndimage.label(ocean.ravel()[cells])
    return np.asarray(cells[labels == labels[cells == sea].item()])


def _inset_contact(
    ocean: np.ndarray, contact: int, factor: int, mouth: int, segment: np.ndarray, width: int
) -> bool:
    """Trace an inset marine contact through the mouth cell to its registered shore face."""
    row, col = divmod(contact, ocean.shape[1])
    top, left = row - row % factor, col - col % factor
    bottom, right = top + factor, left + factor
    labels, _ = ndimage.label(ocean[top:bottom, left:right])
    group = labels[row - top, col - left]
    if not group:
        return False
    west = mouth - 1 if mouth % width else mouth + width - 1
    east = mouth + 1 if (mouth + 1) % width else mouth - width + 1
    for neighbor, edge, adjacent in (
        (mouth - width, labels[0], np.s_[top - 1, left:right] if top else None),
        (mouth + width, labels[-1], np.s_[bottom, left:right] if bottom < len(ocean) else None),
        (west, labels[:, 0], np.s_[top:bottom, left - 1] if left else None),
        (east, labels[:, -1], np.s_[top:bottom, right] if right < ocean.shape[1] else None),
    ):
        if neighbor in segment and np.any((edge == group) & (adjacent is None or ocean[adjacent])):
            return True
    return False


def _shore_box(mouth: int, contact: int, width: int) -> set[int]:
    north, west = divmod(mouth, width)
    south, east = divmod(contact, width)
    return {row * width + col for row in (north, south) for col in (west, east)}


def _reaches_shore(
    links: np.ndarray,
    start: int,
    last: int,
    projected: np.ndarray,
    mouth: int,
    segment: np.ndarray,
    width: int,
) -> bool:
    if links[last] < 0 or projected[links[last]] not in segment:
        return False
    corridor = _shore_box(mouth, int(projected[links[last]]), width)
    node = start
    on_shore = False
    for _ in range(len(links)):
        if node < 0:
            return False
        cell = projected[node]
        on_shore = cell == mouth or (on_shore and cell in corridor)
        if node == last:
            return bool(on_shore)
        node = links[node]
    raise ValueError("Cycle along the river mouth")


def _shore_extensions(
    links: np.ndarray,
    sea: np.ndarray,
    projected: np.ndarray,
    segments: dict[int, np.ndarray],
    width: int,
    flow: np.ndarray,
    runoff: np.ndarray,
) -> dict[int, int]:
    """Trace all donors across newly exposed parts of registered marine cells."""
    if not segments:
        return {}
    exposed = ~sea & np.isin(projected, np.concatenate(list(segments.values())))
    active = (links >= 0) & (flow > 0)
    ends = np.flatnonzero(exposed & active & sea[links])
    if not ends.size:
        return {}
    donors: dict[int, list[int]] = {}
    for node in np.flatnonzero(active & exposed[links]).tolist():
        donors.setdefault(int(links[node]), []).append(node)
    contacts = {}
    for last in ends.tolist():
        origins: set[int] = set()
        crossed: set[int] = set()
        stack = [last]
        while stack:
            node = stack.pop()
            if not exposed[node] or runoff[node] > 0:
                origins.add(int(projected[node]))
                continue
            crossed.add(int(projected[node]))
            stack.extend(donors.get(node, ()))
        if len(origins) != 1:
            continue
        mouth = origins.pop()
        contact = int(projected[links[last]])
        if mouth not in segments or contact not in segments[mouth]:
            continue
        if crossed.issubset(segments[mouth]) and crossed <= _shore_box(mouth, contact, width):
            contacts[last] = mouth
    return contacts


def _access_contacts(
    links: np.ndarray,
    sea: np.ndarray,
    projected: np.ndarray,
    grid: NativeGrid,
    segments: dict[int, np.ndarray],
    width: int,
) -> dict[int, int]:
    """Assign direct land-to-sea links inside pre-registered root mouth cells only."""
    size = links.size - grid.shape[0] * grid.shape[1]
    water = sea[size:].reshape(grid.shape)
    dest = links[size:]
    landing = size + np.flatnonzero((dest >= 0) & sea[dest])
    contacts = {}
    for last in landing.tolist():
        mouth = int(projected[last])
        if mouth not in segments:
            continue
        contact = int(links[last])
        if projected[contact] in segments[mouth] or (
            contact >= size
            and projected[contact] == mouth
            and _inset_contact(water, contact - size, grid.factor, mouth, segments[mouth], width)
        ):
            contacts[last] = mouth
    return contacts


def _match_mouths(
    links: np.ndarray,
    starts: dict[int, int],
    inner: np.ndarray,
    access: dict[int, int] | None = None,
    diagnostic: bool = False,
) -> dict[int, int]:
    """Identify each last land cell by its upstream river, not by the receiving sea cell."""
    remaining = set(inner.tolist())
    matched = {}
    for mouth, start in starts.items():
        node = start
        for _ in range(len(links)):
            if node < 0 or node in remaining:
                break
            node = int(links[node])
        if node not in remaining:
            if diagnostic:
                continue
            raise MarineRoutingError("A registered river lost or shared its marine outlet")
        remaining.remove(node)
        matched[mouth] = node
    if not diagnostic and remaining.difference(access or {}):
        raise MarineRoutingError("Unregistered river mouth in the coastal replacement")
    return matched


def _group_contacts(matched: dict[int, int], access: dict[int, int]) -> dict[int, tuple[int, ...]]:
    """The first contact is always the independently traced protected river."""
    groups = {mouth: [node] for mouth, node in matched.items()}
    primary = set(matched.values())
    for node, mouth in access.items():
        if node not in primary and mouth in groups:
            groups[mouth].append(node)
    return {mouth: tuple(nodes) for mouth, nodes in groups.items()}


@dataclass
class CoastalBuild:
    directory: Path
    pinned: dict[str, Any]
    attempts: dict[str, list[dict[str, Any]]] = default_field(default_factory=dict)
    intermediate_m: np.ndarray | None = None


@dataclass
class _Drainage:
    ground: np.ndarray
    links: np.ndarray
    sea: np.ndarray
    ring: int
    grids: tuple[NativeGrid, NativeGrid]
    source: np.ndarray
    matched: dict[int, int]
    groups: dict[int, tuple[int, ...]]
    failures: set[str] = default_field(default_factory=set)
    excess_m3s: float = 0.0


@dataclass
class _Coast:
    frame: _Frame
    terrain: np.ndarray
    ocean: np.ndarray
    levels: np.ndarray
    north: int
    height: int
    radius: float
    sea_level: float
    margin: int
    padding: int
    mouths: dict[int, int]
    starts: dict[int, int]
    segments: dict[int, np.ndarray]
    width: int
    minimum: float

    def trials(
        self,
        tier: str,
        raw: np.ndarray,
        parent: np.ndarray,
        weights: np.ndarray,
        factor: int,
        masks: list[np.ndarray],
        build: CoastalBuild | None,
        scale: np.ndarray,
        prior: WaterTrace,
        receivers: np.ndarray,
        prior_sea: np.ndarray,
        projected: np.ndarray,
    ) -> Iterator[_Drainage]:
        border = self.margin + self.padding
        extent = (border, border, len(self.terrain) - border, self.terrain.shape[1] - border)
        native = self.north - border, self.height
        size = self.frame.links.size
        grids = self.frame.grid, NativeGrid(0, 0, raw.shape, factor)
        outer = {node for mouth, node in self.mouths.items() if mouth not in self.segments}
        pinned = build.pinned.get(tier) if build else None
        search = build is not None and pinned is None
        contacts = bool(pinned and pinned.get("receiving_faces"))
        attempts = build.attempts.setdefault(tier, []) if search and build else []
        stage = "baseline"
        slopes = CoastalSlopes()
        guides = None
        candidate = raw
        limit = 6 if search else 1
        for step in range(limit):
            if search and build:
                path = build.directory / f"{tier}-trial.npy"
                np.save(path, candidate, allow_pickle=False)
                candidate = np.load(path, allow_pickle=False)
            solution = nested_drainage(
                self.terrain,
                candidate,
                extent,
                native_rows=native,
                radius_km=self.radius,
                parent_ocean=self.ocean,
                sea_level_m=self.sea_level,
            )
            attempt: dict[str, Any] = {
                "stage": stage,
                "tier": tier,
                "ground": _digest(candidate),
                "adjustment": adjustment(raw, candidate, scale),
                "changed_pixels": int(np.count_nonzero(candidate != raw)),
            }
            if contacts:
                attempt["contacts"] = inland_contacts(
                    solution,
                    self.terrain,
                    candidate,
                    extent,
                    native,
                    parent_ocean=self.ocean,
                    sea_level_m=self.sea_level,
                )
            attempts.append(attempt)
            links, sea, ring = _splice(
                solution,
                self.terrain.shape,
                self.frame.links,
                self.levels,
                self.margin,
                self.padding,
            )
            source = _pack(
                self.frame.source,
                grids,
                self.north,
                self.height,
                [*masks, sea[size:].reshape(raw.shape)],
            )
            flow = accumulate(links, source)
            channels = _channels(links, sea, flow, self.minimum)
            matched = {}
            direct: dict[int, int] = {}
            try:
                if set(channels[channels < size]) != outer:
                    raise MarineRoutingError(f"{tier} changed an exterior river mouth")
                direct = _access_contacts(
                    links, sea, projected, grids[-1], self.segments, self.width
                )
                access = direct | _shore_extensions(
                    links, sea, projected, self.segments, self.width, flow, source
                )
                matched = _match_mouths(
                    links, self.starts, channels[channels >= size], access, True
                )
                groups = _group_contacts(matched, access)
            except MarineRoutingError as error:
                attempt.update(failures=["coastal_replay"], reason=str(error))
                if not search or stage not in ("baseline", "faces", "basins"):
                    raise
            else:
                trial = _Drainage(candidate, links, sea, ring, grids, source, matched, groups)
                yield trial
                attempt["failures"] = sorted(trial.failures)
                slopes.excess_m3s = trial.excess_m3s
                if not trial.failures or not search or "terrain_adjustment" in trial.failures:
                    return
            if not contacts:
                contacts = True
                stage = "faces"
                continue
            if step + 1 == limit or not self.starts:
                if not matched and attempt.get("reason"):
                    raise MarineRoutingError(attempt["reason"])
                return
            basins = stage == "basins" or (
                stage == "faces" and set(channels[channels < size]) != outer
            )
            if guides is None and not basins:
                guides = coastal_grades(self.frame, prior, receivers, raw.shape, factor)
            mapping = _project(grids, prior.grids)[size:]
            guides_by_mouth = _group_contacts(matched, direct) if matched else {}
            state = self.conflict(
                solution, grids, links, source, flow, sea, guides_by_mouth, weights, prior, mapping
            )
            structural = {"confluence_order", "inlet_route", "shore_segment", "inherited_runoff"}
            if basins:
                proposed = fit_coastal_basins(
                    state,
                    candidate,
                    raw,
                    self.frame,
                    prior.boundary(set(self.segments)),
                    mapping,
                    links[:size] - size,
                    solution,
                    self.padding,
                    self.sea_level,
                )
                proposed = limit_bank_cost(proposed, raw, scale, weights.shape[1])
                stage = "basins"
            elif stage == "faces" and (not matched or structural.intersection(attempt["failures"])):
                proposed = repair_channels(
                    state,
                    candidate,
                    self.frame,
                    ocean=sea[size:],
                    guides=guides,
                    sea_level_m=self.sea_level,
                )
                stage = "channels"
            else:
                protected = guides or {}
                if len(prior.grids) > 1:
                    main = (flow[size:] >= CHANNEL_Q_M3S) & (links[size:] >= size)
                    protected = {
                        node: int(links[size + node] - size)
                        for node in np.flatnonzero(main).tolist()
                        if state.current.flat[node] == state.parent.flat[node]
                    }
                proposed = slopes.propose(
                    state,
                    raw,
                    candidate,
                    protected,
                    prior_sea[mapping],
                    np.asarray(list(matched.values())) - size,
                    self.sea_level,
                )
                stage = "catchments"
            if np.array_equal(candidate, proposed):
                if attempt.get("reason"):
                    raise MarineRoutingError(attempt["reason"])
                return
            candidate = balance_roundoff(proposed, raw, parent, weights)
            if np.any((candidate > self.sea_level) != (raw > self.sea_level)):
                raise MarineRoutingError("Coastal repair would move the shoreline")

    def conflict(
        self,
        solution: NestedDrainage,
        grids: tuple[NativeGrid, NativeGrid],
        links: np.ndarray,
        source: np.ndarray,
        flow: np.ndarray,
        sea: np.ndarray,
        groups: dict[int, tuple[int, ...]],
        weights: np.ndarray,
        prior: WaterTrace,
        mapping: np.ndarray,
    ) -> DrainageConflict:
        """Guide repairs to stable contacts, not incidental outlets on exposed seabed."""
        size = self.frame.links.size
        shape = grids[-1].shape
        factor = grids[-1].factor
        labels = np.zeros(len(prior.flow), np.int64)
        current = np.zeros(len(links), np.int64)
        for label, (key, station) in enumerate(self.mouths.items(), 1):
            if key in prior.mouth_ids:
                labels[prior.visits(prior.mouth_ids.index(key))] = label
            if key not in self.segments:
                current[station] = label
            elif key in groups:
                current[list(groups[key])] = label
        return DrainageConflict(
            _propagate(links, current)[size:].reshape(shape),
            labels[mapping].reshape(shape),
            ~sea[size:].reshape(shape),
            solution.filled_m[-mapping.size :].reshape(shape),
            links[size:].reshape(shape) - size,
            flow[size:].reshape(shape),
            source[size:].reshape(shape),
            (self.north * factor, self.height * factor),
            weights,
            ((0, False),),
            factor,
            {},
            set(),
            set(),
            exterior=solution.exterior_slopes(mapping.size, factor),
        )


def coastal_surfaces(
    store: TerrainPyramid,
    box: Box,
    count: int,
    supplied: tuple[np.ndarray, ...] = (),
    *,
    intermediate_m: np.ndarray | None = None,
) -> Iterator[tuple[np.ndarray, np.ndarray, np.ndarray, int]]:
    """Generate each baseline with the preceding candidate inside the spline support."""
    north, west, south, east = box
    height = store.truth.height
    halo = 8
    if not 1 <= count <= 3 or len(supplied) > count:
        raise ValueError("Expected one to three consecutive coastal tiers")
    plan = native_subdivision_plan(store.meta["radius_km"], height)["subdivisions_per_native_pixel"]
    samples = (south - north + 2 * halo) * (east - west + 2 * halo)
    worker_budget(32 * samples + 2**29, cap=1, memory_fraction=0.5)
    support = store.truth.metres(globe_support(store.truth.values, box, halo))
    previous = 1
    for index, level in enumerate(("intermediate", "90m", "30m")[:count]):
        factor = plan[level]
        ratio = factor // previous
        border = halo * previous
        parent = support[border:-border, border:-border]
        weights = row_weights(north * previous, len(parent), height * previous, ratio)
        worker_budget(128 * support.size * ratio**2 + 2**29, cap=1, memory_fraction=0.5)
        spline = NativeSpline.fit(
            support,
            support_weights((north - halo) * previous, len(support), height * previous, ratio),
        )
        next_halo = int(level != "30m")
        trim = (halo - next_halo) * previous
        support = spline.render(trim, trim, len(support) - trim, support.shape[1] - trim)
        base = support[factor:-factor, factor:-factor] if next_halo else support
        if index == 0 and intermediate_m is not None:
            base[:] = intermediate_m
        yield base, parent, weights, factor
        if index < len(supplied):
            base[:] = supplied[index]
        previous, halo = factor, next_halo


def review_coast(
    store: TerrainPyramid,
    box: Box,
    candidates: tuple[np.ndarray, ...],
    *,
    margin: int,
    padding: int,
    products: dict[str, InlandFields] | None = None,
    build: CoastalBuild | None = None,
) -> dict[str, Any]:
    """Replay consecutive ground levels with independently identified river mouths."""
    north, west, south, east = box
    border = margin + padding
    height, width = store.truth.height, store.truth.width
    if min(margin, padding) < 4 or not (
        border <= north < south <= height - border
        and 0 <= west < width
        and 0 < east - west <= width - 2 * border
    ):
        raise UnsupportedFootprintError("Insufficient coastal support")
    _check_meridian(east, width)
    radius = store.meta["radius_km"]
    plan = native_subdivision_plan(radius, height)["subdivisions_per_native_pixel"]
    factors = (plan["intermediate"], plan["90m"], plan["30m"])
    rows, cols = south - north, east - west
    if not 1 <= len(candidates) <= len(factors):
        raise ValueError("Expected one to three consecutive coastal tiers")
    for field, factor in zip(candidates, factors[: len(candidates)], strict=True):
        if field.shape != (rows * factor, cols * factor) or field.dtype != np.dtype("<f4"):
            raise ValueError("Expected aligned native float32 elevations")
    samples = sum(field.size for field in candidates)
    if samples + height * width >= 2**31:
        raise ValueError("Coastal graph exceeds signed pixel identifiers")
    worker_budget(64 * height * width + 512 * samples + 2**29, cap=1, memory_fraction=0.5)
    frame = _reference(store, box, margin, coastal=True)
    top, left, bottom, right = north - margin, west - margin, south + margin, east + margin
    entry, incoming = _inlets(store, (top, left, bottom, right))
    pixels = np.arange(top, bottom)[:, None] * width + np.arange(left, right) % width
    core = np.s_[margin:-margin, margin:-margin]
    covered = np.zeros(frame.grid.shape, bool)
    covered[core] = True
    ocean = store.water.bodies == OCEAN
    sea_level = store.meta["sea_level_m"]
    wet = ocean.ravel()[pixels].ravel()
    minimum = store.meta["channel_q_m3s"]
    stations = _channels(frame.links, wet, frame.flow, minimum)
    internal = stations[covered.ravel()[stations]]
    mouths = {int(pixels.flat[node]): int(node) for node in stations}
    tiles = _shore_tiles(box)
    root = trace_water(
        frame.links,
        (frame.grid,),
        frame.source,
        0,
        (),
        tiles,
        terminals=frame.terminals,
        mouths=mouths,
        ocean=wet,
        shore_origin=(north, west),
    )
    major = entry[incoming >= minimum]
    starts = {}
    segments = {}
    for original in internal:
        mouth = int(pixels.flat[original])
        segments[mouth] = _shore_segment(
            ocean, mouth, int(store.water.receiver.flat[mouth]), periodic=True
        )
        feeds = root.visits(root.mouth_ids.index(mouth))
        donors = frame.inlets[feeds[frame.inlets]]
        if np.any(feeds[entry] & (incoming >= minimum)):
            starts[mouth] = int(entry[np.argmax(np.where(feeds[entry], incoming, -1))])
        elif donors.size and frame.flow[donors].max() >= minimum:
            starts[mouth] = int(donors[frame.flow[donors].argmax()])
    internal_ids = set(segments)
    exterior = {key: node for key, node in mouths.items() if key not in internal_ids}
    root_boundary = root.boundary(internal_ids)
    supply, external = _monthly_supply(store, frame, box)
    season, _ = _monthly_trace(
        frame, root, frame.links, supply, external, north, height, mouths=mouths
    )
    ancestors = {"truth": (root_boundary, season)}
    direct, direct_links, direct_sea = root, frame.links, wet
    terrain = store.truth.metres(globe_support(store.truth.values, box, border))
    ground = store.truth.metres()
    ground[ocean] = sea_level
    levels = globe_support(priority_flood(ground, ~ocean, eps=0, globe=True)[0], box, margin).copy()
    del ground
    previous = 1
    pitch = (
        np.pi
        * radius
        * 1000
        / height
        * np.array([1, np.sin(np.pi * (north + south) / (2 * height))])
    )
    masks: list[np.ndarray] = []
    records: dict[str, Any] = {}
    coast = _Coast(
        frame,
        terrain,
        globe_support(ocean, box, border),
        levels,
        north,
        height,
        radius,
        sea_level,
        margin,
        padding,
        mouths,
        starts,
        segments,
        width,
        minimum,
    )
    surfaces = coastal_surfaces(
        store, box, len(candidates), intermediate_m=build.intermediate_m if build else None
    )
    for tier, supplied, (base, parent, weights, factor) in zip(
        TIERS[1 : len(candidates) + 1], candidates, surfaces, strict=True
    ):
        ratio = factor // previous
        scale = relief_scale(parent, pitch / previous, ratio)
        limits = _source_limits(tier)
        previous = factor
        raw = base.copy() if build and tier not in build.pinned else supplied
        projected = np.r_[pixels.ravel(), pixels[core].repeat(factor, 0).repeat(factor, 1).ravel()]
        for trial in coast.trials(
            tier,
            raw,
            parent,
            weights,
            factor,
            masks,
            build,
            scale,
            direct,
            direct_links,
            direct_sea,
            projected,
        ):
            field, links, sea, ring = trial.ground, trial.links, trial.sea, trial.ring
            grids, source, matched = trial.grids, trial.source, trial.matched
            failures = trial.failures
            if any(record["failures"] for record in records.values()):
                failures.add("ancestor_rejected")
            error = float(abs(parent_means(field, weights) - parent).max())
            if not np.isfinite(error) or error > PARENT_MEAN_TOLERANCE_M:
                raise ParentMeanError("Coastal candidate does not reproduce its parent means")
            cost = adjustment(base, field, scale)
            if cost["tier"] != "normal":
                failures.add("terrain_adjustment")
            size = frame.links.size
            trial_masks = [*masks, sea[size:].reshape(field.shape)]
            moved = []
            for mouth, last in matched.items():
                contact = links[last]
                if (
                    contact >= size
                    and projected[last] == projected[contact] == mouth
                    and _inset_contact(
                        trial_masks[-1], contact - size, factor, mouth, segments[mouth], width
                    )
                ):
                    continue
                if not _reaches_shore(
                    links, starts[mouth], last, projected, mouth, segments[mouth], width
                ):
                    moved.append(mouth)
            terminals = np.pad(frame.terminals, (0, field.size))
            terminals[:size][covered.ravel()] = 0
            terminals[sea] = 1
            gauges: dict[int, int | tuple[int, ...]] = {**exterior, **trial.groups}
            trace = trace_water(
                links,
                grids,
                source,
                0,
                (),
                tiles,
                terminals=terminals,
                mouths=gauges,
                ocean=sea,
                shore_origin=(north, west),
            )
            boundary = trace.boundary(internal_ids)
            if not boundary.same_interfaces(root_boundary, major):
                failures.add("inlet_route")
            current_tree = confluences(links, entry, incoming, ocean=sea)
            monthly, active = _monthly_trace(
                frame,
                trace,
                links,
                supply,
                external,
                north,
                height,
                masks=trial_masks,
                mouths=gauges,
            )
            monthly["comparisons"] = {}
            budgets = {}
            for name, (prior, reference) in ancestors.items():
                budgets[name] = _compare(boundary, prior, failures, limits[name])
                for tile in budgets[name]:
                    account = tile["local"]
                    trial.excess_m3s = max(
                        trial.excess_m3s,
                        account["changed_m3s"] - limits[name] * account["original_m3s"],
                    )
                protected = {
                    key: values
                    for key, values in reference["monthly_m3s"].items()
                    if not key.startswith("mouth/") or int(key.split("/")[1]) not in internal_ids
                }
                monthly["comparisons"][name] = _seasonal_changes(
                    monthly, {"monthly_m3s": protected}, failures, limits[name]
                )
        masks = trial_masks
        base[:] = field
        records[tier] = {
            "ground": _digest(field),
            "terrain_cost": cost,
            "parent_error_m": error,
            "receiver": _digest(links),
            "discharge_m3s": _digest(trace.flow),
            "grids": [asdict(grid) for grid in grids],
            "factor": factor,
            "verified_rings": [ring - 1, ring],
            "moved_mouths": sorted(moved),
            "unmatched_mouths": sorted(internal_ids - matched.keys()),
            "mouth_cells_yx": {
                str(key): list(divmod(node - size, field.shape[1])) for key, node in matched.items()
            },
            "secondary_contacts_yx": {
                str(key): [list(divmod(node - size, field.shape[1])) for node in nodes[1:]]
                for key, nodes in trial.groups.items()
                if len(nodes) > 1
            },
            "gauges": {
                str(key): asdict(value)
                for key, value in zip(trace.mouth_ids, trace.gauges, strict=True)
            },
            "season": monthly,
            "confluences": sorted(current_tree),
            "exchanges": [asdict(item) for item in trace.exchanges],
            "budgets": budgets,
            "failures": sorted(failures),
        }
        if len(matched) == 1:
            records[tier]["last_land_yx"] = next(iter(records[tier]["mouth_cells_yx"].values()))
        if build:
            history = build.attempts.get(tier) or build.pinned[tier].get("attempts", [])
            if len(history) > 1:
                records[tier]["receiving_faces"] = True
                records[tier]["attempts"] = history
        ancestors[tier] = boundary, monthly
        direct, direct_links, direct_sea = trace, links, sea
        if products is not None:
            if failures:
                break
            products[tier] = InlandFields(field, links, trace.flow, active)
    return {
        "schema": "coastal-water-review-v1",
        "root": store.revision,
        "box": box,
        "fine_box": box if len(candidates) == 3 else None,
        "margin": margin,
        "padding": padding,
        "mouths": {str(key): segment.tolist() for key, segment in segments.items()},
        "marine_access": {
            "body": "ocean",
            "level_m": sea_level,
            "upstream_pixels": {str(key): int(pixels.flat[node]) for key, node in starts.items()},
            "domain": "tile_boundary",
        },
        **(
            {"mouth": next(iter(segments)), "segment": next(iter(segments.values())).tolist()}
            if len(segments) == 1
            else {}
        ),
        "destinations": frame.destinations,
        "root_season": season,
        "inlet_count": len(entry),
        "source_limit": SOURCE_LIMIT,
        "source_limits": {name: _source_limits(name) for name in records},
        "tiles": tiles,
        "tiers": records,
    }
