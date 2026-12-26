"""Diagnose disputed drainage on the newest grid without prescribing receivers."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from itertools import pairwise
from typing import TYPE_CHECKING

import numpy as np
from scipy import ndimage, optimize, sparse

from dreamulator.utils.resources import worker_budget

from ._erosion_kernels import _angular_steps
from .native_adoption import NORMAL_PEAK
from .native_spline import PARENT_MEAN_TOLERANCE_M, parent_means
from .native_water import LakeRoutingError, first_contact
from .native_water_audit import (
    SOURCE_LIMIT,
    WaterSection,
    WaterTrace,
    _project,
    _shore_owners,
    missed_inlets,
    section_sources,
    tile_seams,
)
from .river_routing import KNIGHT_OFFSETS, accumulate
from .world_hydrology import CHANNEL_Q_M3S

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from .inland_review import _Frame
    from .native_water import NativeGrid, NestedDrainage

_NEAR = [(dy, dx) for dy in (-1, 0, 1) for dx in (-1, 0, 1) if dy or dx]
_STENCIL = _NEAR + KNIGHT_OFFSETS.tolist()


@dataclass(frozen=True)
class Passage:
    """A slope proposal may change visits, never the reference source ledger."""

    expected: np.ndarray
    actual: np.ndarray
    outside: np.ndarray
    failed: int
    approaches: dict[int, int]

    @classmethod
    def capture(
        cls,
        trace: WaterTrace,
        prior: WaterTrace,
        mapping: np.ndarray,
        links: np.ndarray,
        inlets: np.ndarray,
        targets: np.ndarray,
        failed: int,
        missed: list[int],
        levels: np.ndarray,
        native: tuple[int, int],
    ) -> Passage:
        grid = trace.grids[-1]
        start = len(links) - len(mapping)
        expected = prior.routes[mapping]
        approaches: dict[int, int] = {}
        if len(prior.grids) == 1:
            root = prior.grids[0]
            missing = set(missed)
            if trace.split is None and failed:
                diverted = (prior.routes[inlets] ^ trace.routes[inlets]) & failed
                missing.update(
                    index
                    for index in missed_inlets(links, trace.grids, inlets, targets)
                    if diverted[index]
                )
            steps = _angular_steps(grid.shape[0], *native) if missing else None
            for index, (inlet, target) in enumerate(zip(inlets, targets, strict=True)):
                pixel = int(links[inlet]) - start
                if pixel < 0 or mapping[pixel] == target:
                    continue
                if index not in missing and not ((prior.routes[inlet] ^ expected[pixel]) & failed):
                    continue
                goal = np.array(divmod(int(target), root.shape[1])) + (
                    root.top - grid.top,
                    root.left - grid.left,
                )
                entry = np.array(divmod(pixel, grid.shape[1]))
                if index in missing and steps is not None:
                    path = _inlet_approach(
                        pixel, goal, grid.factor, levels.reshape(grid.shape), steps
                    )
                    approaches.update(path)
                    expected[list(path)] = prior.routes[inlet]
                    continue
                edge = np.clip(entry, goal * grid.factor, (goal + 1) * grid.factor - 1)
                distance = abs(entry - edge)
                corner = np.where(distance == distance.min(), edge, entry)
                for offset in range(int(distance.min())):
                    point = entry + offset * np.sign(edge - entry)
                    next_point = point + np.sign(edge - entry)
                    origin = int(point[0] * grid.shape[1] + point[1])
                    approaches[origin] = int(next_point[0] * grid.shape[1] + next_point[1])
                    top, left = np.minimum(point, corner)
                    bottom, right = np.maximum(point, corner) + 1
                    expected.reshape(grid.shape)[top:bottom, left:right] = prior.routes[inlet]
        return cls(expected, trace.routes[start:], ~trace.local[start:], failed, approaches)

    def disputes(self, links: np.ndarray) -> np.ndarray:
        """Find the edge where a still-required visit first becomes impossible."""
        targets = links.ravel()
        valid = np.flatnonzero(targets >= 0)
        result = np.zeros_like(self.expected)
        result[valid] = (
            (self.expected[valid] ^ self.expected[targets[valid]])
            & (self.expected[valid] ^ self.actual[valid])
            & self.outside[valid]
            & self.failed
        )
        return result

    def missing(self) -> np.ndarray:
        return np.asarray((self.expected ^ self.actual) & self.failed & self.outside)


@dataclass(frozen=True)
class CrossingPlan:
    """Plan slopes against the active tile visits and directed river sections only."""

    grid: NativeGrid
    sections: tuple[WaterSection, ...]
    expected: np.ndarray
    local: np.ndarray
    exits: np.ndarray
    focus: dict[int, int]
    reverse: np.ndarray
    wrong_steps: np.ndarray
    downhill: np.ndarray
    branches: dict[int, np.ndarray]

    @classmethod
    def capture(
        cls,
        trace: WaterTrace,
        root: WaterTrace,
        links: np.ndarray,
        mapping: np.ndarray,
        count: int,
        *,
        planned_visits: int = 0,
        rim_contacts: tuple[np.ndarray, np.ndarray] | None = None,
    ) -> CrossingPlan:
        grid = trace.grids[-1]
        start = len(links) - len(mapping)
        mask = ((1 << (count + len(trace.sections))) - 1) | planned_visits
        expected = root.routes[mapping] & mask
        valid = (trace.routes[start:] & mask) == expected
        exits = np.flatnonzero((links[start:] < start) & valid)
        local = trace.local[start:] & mask
        downhill = np.empty(0, dtype=np.int64)
        if rim_contacts is not None and trace.grids[:-1] == root.grids:
            pixels, rim = rim_contacts
            same_side = (trace.local[rim] & mask & ~local[pixels]) == 0
            current = (trace.routes[rim] & mask | local[pixels]) == expected[pixels]
            prior = (root.routes[rim] & mask | local[pixels]) == expected[pixels]
            downhill = np.setdiff1d(pixels[same_side & current & prior], exits)
        focus = {
            index: int(reference.centre * grid.factor)
            for index, reference in enumerate(root.gauges)
            if len(root.grids) == 1
            and reference.centre is not None
            and 0 < trace.gauges[index].main_m3s < CHANNEL_Q_M3S
        }
        reverse = np.zeros(len(mapping), bool)
        branches = {}
        for index, (forward, sources, _) in enumerate(
            section_sources(links, trace.grids, trace.split, trace.sections)
        ):
            if not root.gauges[index].reverse_m3s:
                reverse[sources[sources >= start] - start] = True
            if root.gauges[index].rivers == 1 and trace.gauges[index].rivers == 0:
                inside = forward[forward >= start]
                ranked = inside[np.argsort(-trace.flow[inside], kind="stable")]
                total = np.cumsum(trace.flow[ranked])
                if total.size and total[-1] >= CHANNEL_Q_M3S:
                    branches[index] = ranked[: np.searchsorted(total, CHANNEL_Q_M3S) + 1] - start
        wrong_steps = np.empty(0, dtype=np.int64)
        if len(root.grids) > 1:
            _, wrong = trace.crossing_errors(links, root, count)
            wrong_steps = np.flatnonzero(wrong[start:])
        return cls(
            grid,
            trace.sections,
            expected,
            local,
            exits,
            focus,
            reverse,
            wrong_steps,
            downhill,
            branches,
        )

    def gather(self, state: DrainageConflict, ground: np.ndarray) -> dict[int, int]:
        """Reconnect only enough of a dispersed crossing to recover the registered trunk."""
        guides: dict[int, int] = {}
        height, width = ground.shape
        rows, cols = np.ogrid[:height, :width]
        steps = _angular_steps(height, *state.native)
        for index, chosen in self.branches.items():
            section = self.sections[index]
            if section.seam is None:
                continue
            across, along = (rows, cols) if section.horizontal else (cols, rows)
            top, left = (self.grid.top, self.grid.left)
            if not section.horizontal:
                top, left = left, top
            cut = (section.seam - top) * self.grid.factor
            upstream = across - cut if section.decreasing else cut - 1 - across
            origins = np.flatnonzero(
                (upstream >= 0)
                & (upstream < state.weights.shape[1])
                & (along >= (section.start - left) * self.grid.factor)
                & (along < (section.stop - left) * self.grid.factor)
            )
            routes = _upstream_routes(state.filled_m, steps, origins, self.permits, chosen[:1])
            branch = _gather_branches(state, ground, origins, chosen, routes)
            if not branch.keys() & guides.keys():
                guides.update(branch)
        return guides

    def permits(self, origins: np.ndarray, targets: np.ndarray) -> np.ndarray:
        rows, cols = np.divmod(origins, self.grid.shape[1])
        south, east = np.divmod(targets, self.grid.shape[1])
        visits = self.expected[targets] | self.local[origins]
        allowed = np.ones(origins.size, bool)
        scale = self.grid.factor
        for index, section in enumerate(self.sections):
            if section.seam is None:
                raise ValueError("Expected a registered tile seam")
            start, stop, along, end = (
                (rows, south, cols, east) if section.horizontal else (cols, east, rows, south)
            )
            across, offset = (
                (self.grid.top, self.grid.left)
                if section.horizontal
                else (self.grid.left, self.grid.top)
            )
            cut = (section.seam - across) * scale
            along = along + offset * scale
            end = end + offset * scale
            edges = np.flatnonzero((start < cut) != (stop < cut))
            fraction = (cut - start[edges] - 0.5) / (stop[edges] - start[edges])
            position = (along[edges] + 0.5 + (end[edges] - along[edges]) * fraction) / scale
            forward, reverse = section.select(position, start[edges] > stop[edges])
            visits[edges[forward]] |= 1 << index
            allowed[edges[reverse]] = False
            if index in self.focus:
                centre = self.focus[index]
                incoming = start - cut if section.decreasing else cut - 1 - start
                backwards = stop > start if section.decreasing else stop < start
                banks = (along >= section.start * scale) & (along < section.stop * scale)
                allowed[banks & (incoming >= 0) & (incoming < scale) & backwards] = False
                crossing = edges[forward]
                allowed[crossing] &= (along[crossing] == centre) & (end[crossing] == centre)
        return np.asarray(allowed & (self.expected[origins] == visits))

    def routes(self, raw: np.ndarray, native: tuple[int, int]) -> np.ndarray:
        steps = _angular_steps(len(raw), *native)
        origins = np.arange(raw.size)
        routes = _upstream_routes(raw, steps, origins, self.permits, self.exits)
        extra = self.downhill[routes[self.downhill] < 0]
        if extra.size:
            routes = _upstream_routes(
                raw, steps, origins, self.permits, np.union1d(self.exits, extra)
            )
        return routes

    def extend(self, links: np.ndarray, routes: np.ndarray, guides: dict[int, int]) -> bool:
        actual = links.ravel()
        internal = np.flatnonzero(actual >= 0)
        disputed = internal[~self.permits(internal, actual[internal])]
        unresolved = np.array([pixel for pixel in disputed if pixel in guides], dtype=int)
        feeders = np.flatnonzero(np.isin(actual, unresolved))
        count = len(guides)
        for pixel in np.union1d(disputed, feeders).tolist():
            if routes[pixel] >= 0:
                guides[pixel] = int(routes[pixel])
        return len(guides) > count

    def fit_banks(
        self,
        state: DrainageConflict,
        raw: np.ndarray,
        routes: np.ndarray,
        guides: dict[int, int],
        *,
        reverse_only: bool = False,
    ) -> np.ndarray | None:
        """Offer a downhill alternative to wrong turns, leaving valid tributaries free."""
        actual = state.links.ravel()
        if reverse_only:
            disputed = self.reverse
        else:
            internal = np.flatnonzero(actual >= 0)
            disputed = actual < 0
            if state.crossing is not None:
                disputed[state.crossing.exits] = False
            disputed[internal] = ~self.permits(internal, actual[internal])
        if not disputed.any():
            return None
        radius = state.weights.shape[1]
        band = ndimage.maximum_filter(disputed.reshape(raw.shape), size=2 * radius + 1)
        origins = np.flatnonzero((routes >= 0) & band.ravel())
        steps = _angular_steps(len(raw), *state.native)
        active = np.zeros(raw.size, bool)
        active[list(guides)] = True
        active |= disputed & (routes >= 0)
        for source, dest, _, _ in _slope_edges(raw.shape, steps, origins):
            active[source[~self.permits(source, dest)]] = True
        pixels = np.flatnonzero(active)
        if pixels.size == len(guides):
            return None
        guides.update(zip(pixels.tolist(), routes[pixels].tolist(), strict=True))
        return self._fit_bank_heights(state, raw, routes, pixels, steps)

    def drain_banks(
        self,
        state: DrainageConflict,
        ground: np.ndarray,
        raw: np.ndarray,
        routes: np.ndarray,
        guides: dict[int, int],
    ) -> np.ndarray | None:
        """Extend disputed slopes across a filled depression to the first natural descent."""
        if state.crossing is None:
            return None
        levels = state.filled_m.ravel()
        visited: set[int] = set()
        count = len(guides)
        for pixel in state.crossing.wrong_steps.tolist():
            while routes[pixel] >= 0 and pixel not in visited:
                visited.add(pixel)
                dest = int(routes[pixel])
                guides[pixel] = dest
                if levels[dest] < levels[pixel] and levels[dest] == ground.flat[dest]:
                    break
                pixel = dest
        if len(guides) == count:
            return None
        return self._fit_bank_heights(
            replace(state, filled_m=raw),
            raw,
            routes,
            np.asarray(sorted(guides)),
            _angular_steps(len(raw), *state.native),
        )

    def _fit_bank_heights(
        self,
        state: DrainageConflict,
        raw: np.ndarray,
        routes: np.ndarray,
        pixels: np.ndarray,
        steps: np.ndarray,
    ) -> np.ndarray:
        worker_budget(4096 * pixels.size + 96 * raw.size, cap=1, memory_fraction=0.5)
        width = raw.shape[1]
        south, east = np.divmod(routes[pixels], width)
        north, west = np.divmod(pixels, width)
        grade = np.zeros(raw.size)
        grade[pixels] = 1 / steps[north, south - north + 2, abs(east - west)]
        rivals = [(pixels, pixels, np.zeros(len(pixels)))]
        for source, dest, inverse, _ in _slope_edges(raw.shape, steps, pixels):
            wrong = ~self.permits(source, dest)
            rivals.append((source[wrong], dest[wrong], inverse[wrong]))
        starts, ends, slopes = (np.concatenate(parts) for parts in zip(*rivals, strict=True))
        cells = np.column_stack((starts, routes[starts], ends))
        data = np.column_stack((grade[starts] - slopes, -grade[starts], slopes))
        fixed = np.zeros(len(cells))
        outer = [
            (pixel, level, inverse)
            for pixel in pixels.tolist()
            for level, inverse in state.exterior.get(pixel, ())
        ]
        if outer:
            indices, heights, lengths = map(np.asarray, zip(*outer, strict=True))
            grades = grade[indices]
            cells = np.vstack((cells, np.column_stack((indices, routes[indices], indices))))
            data = np.vstack((data, np.column_stack((grades - lengths, -grades, grades * 0))))
            fixed = np.r_[fixed, heights * lengths]
        movable = _bank_blocks(raw, cells, state.weights.shape[1])
        worker_budget(
            512 * (int(movable.sum()) + len(cells)) + 96 * raw.size, cap=1, memory_fraction=0.5
        )
        return _fit_grades(state, raw, cells, data, raw, movable, fixed, direct=True)


@dataclass(frozen=True)
class RingSlopes:
    """Exclude a new inlet or lead a premature outflow to a compatible fixed contact."""

    floors: dict[int, float]
    approach: dict[int, int]
    outlet: dict[int, tuple[float, float]]

    @classmethod
    def capture(
        cls,
        trace: WaterTrace,
        parent: WaterTrace,
        links: np.ndarray,
        contacts: tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray],
        count: int,
        failed: int,
        base: np.ndarray,
    ) -> RingSlopes | None:
        if trace.grids[:-1] != parent.grids:
            return None
        grid = trace.grids[-1]
        height, width = grid.shape
        start = len(links) - height * width
        inside, rim, levels, inverse = contacts
        entering = links[rim] >= start
        extra = trace.local[links[rim]] & ~parent.routes[rim] & failed
        floors: dict[int, float] = {}
        for index in np.flatnonzero(entering & (extra != 0)):
            pixel = int(inside[index])
            floors[pixel] = max(floors.get(pixel, -np.inf), float(levels[index]))
        if floors:
            return cls(floors, {}, {})
        mismatch, wrong = trace.crossing_errors(links, parent, count)
        outlets = np.flatnonzero((wrong[start:] & failed != 0) & (links[start:] < start))
        if not outlets.size:
            return None
        source = int(outlets[np.argmax(trace.flow[start + outlets])])
        row, col = divmod(source, width)
        ratio = height // len(base)
        mask = (1 << (len(trace.gauges) + count)) - 1
        expected = (trace.routes[start + source] ^ mismatch[start + source]) & mask
        local = trace.local[start + source] & mask
        good = ((parent.routes[rim] & mask | local) == expected) & (
            (trace.routes[rim] & mask | local) == expected
        )
        good &= (trace.local[start + inside] & mask) == local
        rows, cols = np.divmod(inside, width)
        horizontal = row in (0, height - 1)
        edge = rows == row if horizontal else cols == col
        below = levels < base[row // ratio, col // ratio]
        slots = np.flatnonzero(edge & good & ~np.isin(inside, inside[~good]) & below)
        if not slots.size:
            return None
        end = slots[np.argmin(abs(inside[slots] - source))]
        dest = int(inside[end])
        stride = int(np.sign(dest - source)) * (1 if horizontal else width)
        if not stride or abs((dest - source) // stride) > grid.factor:
            return None
        approach = {item: item + stride for item in range(source, dest, stride)}
        return cls({}, approach, {dest: (float(levels[end]), float(inverse[end]))})

    def fit(
        self, state: DrainageConflict, ground: np.ndarray, floors: dict[int, float]
    ) -> np.ndarray:
        if self.floors:
            for pixel, level in self.floors.items():
                floors[pixel] = max(floors.get(pixel, -np.inf), level)
            pixels = sorted(floors)
            cells = np.repeat(np.asarray(pixels)[:, None], 3, axis=1)
            movable = _bank_blocks(ground, cells, state.weights.shape[1])
            return _fit_grades(
                state,
                ground,
                cells,
                np.tile([1.0, 0.0, 0.0], (len(pixels), 1)),
                movable=movable,
                fixed=-np.array([floors[item] for item in pixels]),
                direct=True,
            )
        assert state.passage is not None
        return _fit_passages(
            replace(state, filled_m=ground),
            replace(state.passage, approaches=self.approach),
            ground,
            ground,
            np.zeros(ground.size, np.int64),
            direct=True,
            outlet=self.outlet,
        )


@dataclass(frozen=True)
class DrainageConflict:
    current: np.ndarray
    parent: np.ndarray
    agreement: np.ndarray
    filled_m: np.ndarray
    links: np.ndarray
    flow: np.ndarray
    runoff: np.ndarray
    native: tuple[int, int]
    weights: np.ndarray
    seams: tuple[tuple[int, bool], ...]
    factor: int
    paths: dict[int, np.ndarray]
    expected: set[tuple[int, ...]]
    actual: set[tuple[int, ...]]
    passage: Passage | None = None
    exterior: dict[int, list[tuple[float, float]]] = field(default_factory=dict)
    crossing: CrossingPlan | None = None
    ring: RingSlopes | None = None

    def protect_seams(self, mask: np.ndarray, border: int) -> None:
        for position, horizontal in self.seams:
            view = mask if horizontal else mask.T
            view[max(0, position - border) : max(0, position + border)] = False

    @classmethod
    def capture(
        cls,
        trace: WaterTrace,
        ancestors: tuple[WaterTrace, ...],
        links: np.ndarray,
        inlets: np.ndarray,
        levels: np.ndarray,
        expected: set[tuple[int, ...]],
        actual: set[tuple[int, ...]],
        native: tuple[int, int],
        weights: np.ndarray,
        targets: np.ndarray,
        failed_visits: tuple[int, ...],
        missed: list[int],
        exterior: dict[int, list[tuple[float, float]]] | None = None,
        crossing_tiles: int | None = None,
        ring: RingSlopes | None = None,
        planned_visits: int = 0,
        rim_contacts: tuple[np.ndarray, np.ndarray] | None = None,
    ) -> DrainageConflict:
        grid = trace.grids[-1]
        shape = grid.shape
        start = len(links) - levels.size
        mask = (1 << len(trace.gauges)) - 1

        def identities(water: WaterTrace, indices: slice | np.ndarray) -> np.ndarray:
            if mask:
                return np.asarray(water.routes[indices] & mask).reshape(shape)
            if water.outlets is None:
                raise ValueError("Missing downstream identity for ungauged repair")
            return np.asarray(water.outlets[indices]).reshape(shape)

        labels = [identities(trace, slice(start, None))]
        passage = None
        crossing = None
        disputed = 0
        goals = np.zeros(levels.size, dtype=trace.routes.dtype)
        for ancestor, failed in zip(ancestors, failed_visits, strict=True):
            mapping = _project(trace.grids, ancestor.grids)[start:]
            if np.any(mapping < 0):
                raise ValueError("Missing source projection for native repair")
            labels.append(identities(ancestor, mapping))
            if crossing_tiles is not None and ancestor is ancestors[-1]:
                crossing = CrossingPlan.capture(
                    trace,
                    ancestor,
                    links,
                    mapping,
                    crossing_tiles,
                    planned_visits=planned_visits,
                    rim_contacts=rim_contacts,
                )
            if failed:
                goals = (goals & ~failed) | (ancestor.routes[mapping] & failed)
                disputed |= failed
            if (disputed or missed) and ancestor is ancestors[-1]:
                passage = Passage.capture(
                    trace,
                    ancestor,
                    mapping,
                    links,
                    inlets,
                    targets,
                    disputed,
                    missed,
                    levels,
                    native,
                )
                if len(ancestors) > 1:
                    passage.expected[:] = (passage.expected & ~disputed) | goals
        parent = labels[-1]
        agreement = np.logical_and.reduce([label == parent for label in labels[1:]])
        paths = {}
        for index in {member for group in expected ^ actual for member in group}:
            pixel = inlets[index]
            route = []
            while pixel >= 0:
                if pixel >= start:
                    route.append(pixel - start)
                pixel = links[pixel]
            paths[index] = np.asarray(route, dtype=np.int64)
        return cls(
            labels[0],
            parent,
            agreement,
            levels.reshape(shape),
            (links[start:] - start).reshape(shape),
            trace.flow[start:].reshape(shape),
            trace.runoff[start:].reshape(shape),
            native,
            weights,
            tuple(
                ((position - (grid.top if horizontal else grid.left)) * grid.factor, horizontal)
                for position, horizontal in tile_seams(trace.tiles, trace.split)
            ),
            grid.factor,
            paths,
            expected,
            actual,
            passage,
            exterior or {},
            crossing,
            ring,
        )


def _gather_branches(
    state: DrainageConflict,
    ground: np.ndarray,
    origins: np.ndarray,
    chosen: np.ndarray,
    routes: np.ndarray,
) -> dict[int, int]:
    """Follow the strongest feeders and continue through the spill, including two-ring hops."""
    links = state.links.ravel()
    valid = origins[links[origins] >= 0]
    ranked = valid[np.argsort(-state.flow.ravel()[valid], kind="stable")]
    destinations, first = np.unique(links[ranked], return_index=True)
    donor = np.full(ground.size, -1)
    donor[destinations] = ranked[first]
    guides: dict[int, int] = {}
    for start in chosen:
        pixel = int(start)
        while donor[pixel] >= 0 and routes[donor[pixel]] >= 0:
            pixel = int(donor[pixel])
        while routes[pixel] >= 0 and pixel not in guides:
            guides[pixel] = int(routes[pixel])
            pixel = guides[pixel]
        if pixel != chosen[0] and pixel not in guides:
            return {}
    if not guides:
        return {}
    width = ground.shape[1]
    bottom = min(ground.flat[item] for item in guides)
    levels = state.filled_m.ravel()
    pixel = int(chosen[0])
    while links[pixel] >= 0:
        dest = int(links[pixel])
        if levels[dest] < min(levels[pixel], bottom):
            break
        origin = np.array(divmod(pixel, width))
        target = np.array(divmod(dest, width))
        if abs(target - origin).max() > 1:
            direction = np.sign(target - origin)
            options = (origin + direction, target - direction)
            middle = min(
                (int(row * width + col) for row, col in options), key=lambda item: ground.flat[item]
            )
            if middle in guides or middle == links[dest]:
                return {}
            guides[pixel] = middle
            pixel = middle
        if dest in guides:
            return {}
        guides[pixel] = dest
        pixel = dest
    return guides


def _tolerance(ground: np.ndarray) -> float:
    return 32 * float(np.spacing(np.float32(abs(ground).max())))


def balance_roundoff(
    proposal: np.ndarray, raw: np.ndarray, parent: np.ndarray, weights: np.ndarray
) -> np.ndarray:
    """Distribute float32 drift by at most one step per edit, reducing large edits first."""
    ratio = weights.shape[1]
    error = parent_means(proposal, weights) - parent
    for row, col in np.argwhere(abs(error) > PARENT_MEAN_TOLERANCE_M):
        area = np.s_[row * ratio : (row + 1) * ratio, col * ratio : (col + 1) * ratio]
        block = proposal[area]
        delta = block.astype(float) - raw[area]
        drift = error[row, col]
        direction = np.float32(-np.copysign(np.inf, drift))
        order = np.argsort(-np.sign(drift) * delta.ravel(), kind="stable")
        for pixel in order:
            if delta.flat[pixel] == 0:
                continue
            rounded = np.nextafter(block.flat[pixel], direction)
            correction = float(rounded - block.flat[pixel]) * weights[row, pixel // ratio] / ratio
            if abs(drift + correction) >= abs(drift):
                continue
            block.flat[pixel] = rounded
            drift += correction
            if abs(drift) <= PARENT_MEAN_TOLERANCE_M:
                break
    return proposal


def fit_shore_contacts(
    raw: np.ndarray,
    parent: np.ndarray,
    weights: np.ndarray,
    level_m: float,
    *,
    wet: np.ndarray,
    dry: np.ndarray,
) -> np.ndarray:
    """Minimize area-weighted squared edits under frozen wet and dry contacts.

    Within a parent the unconstrained correction is a common shift. Clip it
    at the required contacts and solve for the shift that restores the mean.
    Only contact violations trigger edits. Drainage must be replayed afterwards.
    """
    if (
        raw.dtype != np.float32
        or not np.isfinite(level_m)
        or not np.isfinite(raw).all()
        or not np.isfinite(parent).all()
        or wet.dtype != np.bool_
        or dry.dtype != np.bool_
        or wet.shape != raw.shape
        or dry.shape != raw.shape
        or (wet & dry).any()
        or parent_means(raw, weights).shape != parent.shape
    ):
        raise ValueError("Invalid shore contact constraints")
    ratio = weights.shape[1]
    floor = np.nextafter(np.float32(level_m), np.float32(np.inf))
    ceiling = np.nextafter(np.float32(level_m), np.float32(-np.inf))
    disputed = (wet & (raw > ceiling)) | (dry & (raw < floor))
    result = raw.copy()
    for row, col in np.unique(np.argwhere(disputed) // ratio, axis=0):
        area = np.s_[row * ratio : (row + 1) * ratio, col * ratio : (col + 1) * ratio]
        block = raw[area].astype(float)
        lower = np.where(dry[area], float(floor), -np.inf)
        upper = np.where(wet[area], float(ceiling), np.inf)
        target = parent[row, col]
        if (lower > target).all() or (upper < target).all():
            raise LakeRoutingError("Shore contacts incompatible with parent mean")
        smallest = weights[row].min() / ratio
        span = max(1.0, abs(level_m - target), float(abs(block - target).max())) / smallest
        left, right = -span, span
        for _ in range(64):
            shift = (left + right) / 2
            values = np.clip(block + shift, lower, upper)
            error = np.dot(weights[row], values.mean(axis=1)) - target
            if abs(error) < 1e-10:
                break
            if error < 0:
                left = shift
            else:
                right = shift
        result[area] = values
    balance_roundoff(result, raw, parent, weights)
    if (
        (result[wet] > ceiling).any()
        or (result[dry] < floor).any()
        or abs(parent_means(result, weights) - parent).max() > PARENT_MEAN_TOLERANCE_M
    ):
        raise LakeRoutingError("Cannot preserve shore contacts and parent means after rounding")
    return result


@dataclass(frozen=True)
class _GradeGrid:
    weights: np.ndarray
    filled_m: np.ndarray


def fit_shore_exits(
    ground: np.ndarray,
    raw: np.ndarray,
    weights: np.ndarray,
    level_m: float,
    *,
    prior: WaterTrace,
    trace: WaterTrace,
    wet: np.ndarray,
    drainage: NestedDrainage,
    support: NativeGrid,
    origin: tuple[int, int],
    height: int,
) -> np.ndarray:
    """Prefer downhill paths with the parent's land crossings, never a specific mouth."""
    if prior.land_exits is None or trace.terrain_exits is None or len(trace.grids) != 2:
        raise ValueError("Expected a mixed shore trace with registered land exits")
    frame, child = trace.grids
    start = len(trace.flow) - ground.size
    expected = prior.land_exits[_project(trace.grids, prior.grids)]
    changed = (expected[start:] != trace.terrain_exits[start:]).reshape(ground.shape)
    if not changed.any():
        return ground
    owners = _shore_owners(trace.grids, trace.tiles, origin)
    active = ndimage.maximum_filter(changed, 5) & ~wet[start:].reshape(ground.shape)
    factor = child.factor
    steps = _angular_steps(len(ground), origin[0] * factor, height * factor)
    levels = drainage.filled_m[-ground.size :]
    guides = None
    pools = (levels > ground.ravel()) & ~wet[start:]
    if np.any(pools & active.ravel()):
        groups, _ = ndimage.label(pools.reshape(ground.shape), np.ones((3, 3)))
        disputed = np.unique(groups[active & (groups > 0)])
        affected = np.isin(groups, disputed)
        active |= ndimage.maximum_filter(affected, 5) & ~wet[start:].reshape(ground.shape)
        levels = np.where(wet[start:], levels, ground.ravel())
        passage = Passage(
            expected[start:], trace.terrain_exits[start:], ~trace.local[start:], 0, {}
        )
        required = np.where(affected.ravel(), (1 << len(trace.tiles)) - 1, 0)
        guides = _shared_routes(passage, levels.reshape(ground.shape), steps, required=required)
    worker_budget(
        1024 * (len(_STENCIL) + 4) * int(active.sum()) + 128 * ground.size,
        cap=1,
        memory_fraction=0.5,
    )
    coarse, fine, distance = drainage.last_contacts
    rows, cols = np.divmod(coarse, support.shape[1])
    targets = (rows + support.top - origin[0] - frame.top) * frame.shape[1]
    targets += cols + support.left - origin[1] - frame.left
    exterior: dict[int, list[tuple[int, float, float, bool]]] = {}
    for pixel, target, fixed_level, length in zip(
        fine - drainage.receiver.size + ground.size,
        targets,
        drainage.filled_m[coarse],
        distance * factor,
        strict=True,
    ):
        exterior.setdefault(int(pixel), []).append((int(target), 1 / length, fixed_level, False))
    cells: list[tuple[int, int, int]] = []
    slopes: list[tuple[float, float, float]] = []
    fixed: list[float] = []
    for pixel in np.flatnonzero(active).tolist():
        guide = -1 if guides is None else guides[pixel]
        options = [
            (start + other, inverse, levels[other], extended)
            for other, inverse, extended in _neighbours(ground.shape, steps, pixel)
        ]
        options.extend(exterior.get(pixel, ()))
        choices, rivals = [], []
        for target, inverse, altitude, extended in options:
            exits = (
                0 if wet[target] else expected[target] | (owners[start + pixel] & ~owners[target])
            )
            if exits != expected[start + pixel]:
                rivals.append((target, inverse, altitude))
            elif not extended and (guide < 0 or target == start + guide):
                choices.append(((levels[pixel] - altitude) * inverse, target, inverse, altitude))
        if not choices or (not rivals and guide < 0):
            continue
        _, chosen, grade, destination = max(choices)
        for rival, scale, rival_height in [*rivals, (start + pixel, 0.0, 0.0)]:
            cells.append(
                (
                    pixel,
                    chosen - start if chosen >= start else pixel,
                    rival - start if rival >= start else pixel,
                )
            )
            slopes.append(
                (
                    grade - scale,
                    -grade if chosen >= start else 0.0,
                    scale if rival >= start else 0.0,
                )
            )
            fixed.append(
                (0.0 if chosen >= start else -grade * destination)
                + (0.0 if rival >= start else scale * rival_height)
            )
    if not cells:
        return ground
    state = _GradeGrid(weights, levels.reshape(ground.shape))
    return _fit_bank(state, ground, raw, cells, slopes, fixed, level_m)


def _neighbours(
    shape: tuple[int, int], steps: np.ndarray, pixel: int
) -> Iterator[tuple[int, float, bool]]:
    height, width = shape
    row, col = divmod(pixel, width)
    for dy, dx in _STENCIL:
        south, east = row + dy, col + dx
        extended = abs(dy) + abs(dx) == 3
        border = int(extended)
        if not (border <= south < height - border and border <= east < width - border):
            continue
        if extended and min(row, col, height - row - 1, width - col - 1) == 0:
            continue
        yield south * width + east, 1 / steps[row, dy + 2, abs(dx)], extended


def _inlet_approach(
    pixel: int, goal: np.ndarray, factor: int, levels: np.ndarray, steps: np.ndarray
) -> dict[int, int]:
    """Prefer natural descent among shortest D8 approaches to any part of the parent."""
    lower = goal * factor
    upper = lower + factor - 1
    if (lower < 0).any() or (upper >= levels.shape).any():
        return {}

    def distance(point: int) -> int:
        position = np.array(divmod(point, levels.shape[1]))
        return int(abs(position - np.clip(position, lower, upper)).max())

    path = {}
    while remaining := distance(pixel):
        _, chosen = max(
            ((levels.flat[pixel] - levels.flat[other]) * inverse, other)
            for other, inverse, extended in _neighbours(levels.shape, steps, pixel)
            if not extended and distance(other) < remaining
        )
        path[pixel] = chosen
        pixel = chosen
    return path


def _shared_routes(
    passage: Passage, levels: np.ndarray, steps: np.ndarray, *, required: np.ndarray | None = None
) -> np.ndarray:
    """Search upstream from feasible exits using the squared extra drop per step."""
    missing = passage.missing() if required is None else required
    origins = np.flatnonzero(missing)
    pinned = np.full(levels.size, -1, np.int64)
    for origin, dest in passage.approaches.items():
        pinned[origin] = dest

    def permits(source: np.ndarray, dest: np.ndarray) -> np.ndarray:
        allowed = (pinned[source] < 0) | (pinned[source] == dest)
        allowed &= ((passage.expected[source] ^ passage.expected[dest]) & missing[source]) == 0
        if required is None:
            allowed &= (missing[dest] != 0) | (
                ((passage.expected[source] ^ passage.actual[dest]) & missing[source]) == 0
            )
        return np.asarray(allowed)

    return _upstream_routes(levels, steps, origins, permits)


def _slope_edges(
    shape: tuple[int, int], steps: np.ndarray, origins: np.ndarray
) -> Iterator[tuple[np.ndarray, np.ndarray, np.ndarray, bool]]:
    height, width = shape
    rows, cols = np.divmod(origins, width)
    for dy, dx in _STENCIL:
        south, east = rows + dy, cols + dx
        extended = abs(dy) + abs(dx) == 3
        border = int(extended)
        valid = (
            (south >= border)
            & (south < height - border)
            & (east >= border)
            & (east < width - border)
        )
        if extended:
            valid &= (rows > 0) & (rows < height - 1) & (cols > 0) & (cols < width - 1)
        source = origins[valid]
        dest = source + dy * width + dx
        inverse = 1 / steps[rows[valid], dy + 2, abs(dx)]
        yield source, dest, inverse, extended


def _upstream_routes(
    levels: np.ndarray,
    steps: np.ndarray,
    origins: np.ndarray,
    permits: Callable[[np.ndarray, np.ndarray], np.ndarray],
    exits: np.ndarray | None = None,
) -> np.ndarray:
    worker_budget(1024 * origins.size + 64 * levels.size, cap=1, memory_fraction=0.5)
    ground = levels.ravel()
    best = np.zeros(ground.size)
    edges = []
    for source, dest, inverse, extended in _slope_edges(levels.shape, steps, origins):
        best[source] = np.maximum(best[source], (ground[source] - ground[dest]) * inverse)
        if extended:
            continue
        allowed = permits(source, dest)
        edges.append((source[allowed], dest[allowed], inverse[allowed]))
    sources, targets, grades = (np.concatenate(parts) for parts in zip(*edges, strict=True))
    extra = np.maximum(0, best[sources] / grades - (ground[sources] - ground[targets]))
    graph = sparse.csr_matrix((extra**2, (targets, sources)), shape=(ground.size, ground.size))
    if exits is None:
        outside = np.ones(ground.size, bool)
        outside[origins] = False
        exits = np.unique(targets[outside[targets]])
    if not exits.size:
        return np.full(ground.size, -1, np.int64)
    _, parents, _ = sparse.csgraph.dijkstra(
        graph, indices=exits, min_only=True, return_predecessors=True
    )
    return np.asarray(parents)


def _extend_corridors(
    leaks: np.ndarray, required: np.ndarray, routes: np.ndarray, masks: np.ndarray
) -> None:
    """Keep a grade to the receiving area, counting shared downhill segments only once."""
    visited = np.zeros(len(routes), bool)
    for origin in np.flatnonzero((leaks != 0) & (required != 0)):
        pixel = int(origin)
        while pixel >= 0 and required[pixel] and not visited[pixel]:
            visited[pixel] = True
            masks[pixel] |= required[pixel]
            pixel = int(routes[pixel])


def channel_grades(frame: _Frame, shape: tuple[int, int], factor: int) -> dict[int, int]:
    """Sample the root channel tree, clipping entering reaches at the first fine pixel."""
    coords = np.column_stack(np.divmod(np.arange(len(frame.links)), frame.grid.shape[1]))
    coords += (frame.grid.top, frame.grid.left)
    return _sample_channels(coords, frame.links, frame.flow, shape, factor)


def coastal_grades(
    frame: _Frame, prior: WaterTrace, links: np.ndarray, shape: tuple[int, int], factor: int
) -> dict[int, int]:
    """Use the last accepted river geometry, excluding contacts with the exterior grid."""
    if len(prior.grids) == 1:
        return channel_grades(frame, shape, factor)
    grid = prior.grids[-1]
    start = frame.links.size
    local = links[start:] - start
    coords = np.column_stack(np.divmod(np.arange(len(local)), grid.shape[1]))
    return _sample_channels(coords, local, prior.flow[start:], shape, factor // grid.factor)


def _sample_channels(
    coords: np.ndarray, links: np.ndarray, flow: np.ndarray, shape: tuple[int, int], factor: int
) -> dict[int, int]:
    size = np.asarray(shape) // factor
    inside = np.asarray(((coords >= 0) & (coords < size)).all(axis=1))
    channel = (flow >= CHANNEL_Q_M3S) & (links >= 0)
    sources = np.flatnonzero(channel & (inside | inside[links.clip(min=0)]))
    worker_budget(512 * len(sources) * factor, cap=1, memory_fraction=0.5)
    guides: dict[int, int] = {}
    for origin in sources:
        dest = links[origin]
        start, end = coords[[origin, dest]] * factor + factor // 2
        if not inside[origin]:
            contact = first_contact(coords[[origin]], coords[[dest]], tuple(size), factor)
            start = np.array(divmod(int(contact[0]), shape[1]))
        path = np.rint(np.linspace(start, end, int(abs(end - start).max()) + 1)).astype(int)
        path = path[((path >= 0) & (path < shape)).all(axis=1)]
        for pixel, target in pairwise(path[:, 0] * shape[1] + path[:, 1]):
            if guides.setdefault(int(pixel), int(target)) != target:
                return {}
    return guides


def repair_channels(
    state: DrainageConflict,
    ground: np.ndarray,
    frame: _Frame,
    *,
    ocean: np.ndarray | None = None,
    guides: dict[int, int] | None = None,
    sea_level_m: float | None = None,
    direct: bool = False,
) -> np.ndarray:
    """Fit the entire branching tree together, including reaches beyond the gauges."""
    if guides is None:
        guides = channel_grades(frame, ground.shape, state.factor)
    if ocean is not None:
        guides = {
            pixel: dest
            for pixel, dest in guides.items()
            if not ocean.flat[pixel] and not ocean.flat[dest]
        }
    if not guides:
        return ground
    masks = np.zeros(ground.size, np.int64)
    expected = state.parent.ravel()
    if ocean is not None:
        expected = np.where(ocean.ravel(), -1, expected)
    passage = Passage(expected, state.current.ravel(), masks, 0, guides)
    return _fit_passages(
        state, passage, ground, ground, masks, sea_level_m=sea_level_m, direct=direct
    )


def _major_spills(
    state: DrainageConflict, labels: np.ndarray, failed: np.ndarray, excess_m3s: float
) -> np.ndarray:
    """Charge each disputed source once, at the first departure from repairable land."""
    links = state.links.ravel()
    dest = links.clip(min=0)
    leak = failed & ((links < 0) | ~failed[dest] | (labels != labels[dest]))
    quantity = accumulate(np.where(failed & ~leak, links, -1), state.runoff.ravel() * failed)
    major = leak & (quantity > state.runoff.sum() * SOURCE_LIMIT)
    if not major.any():
        origins = np.flatnonzero(leak & (quantity > 0))
        ranked = origins[np.argsort(-quantity[origins], kind="stable")]
        count = np.searchsorted(np.cumsum(quantity[ranked]), excess_m3s) + 1
        major[ranked[:count]] = True
    return np.asarray(major)


def _shore_approaches(
    frame: _Frame,
    entries: np.ndarray,
    basins: np.ndarray,
    labels: np.ndarray,
    levels: np.ndarray,
    steps: np.ndarray,
    factor: int,
) -> None:
    """Join oblique inlet faces to their receiving basin without leaving isolated slivers."""
    field = labels.reshape(levels.shape)
    for donor in np.flatnonzero((entries >= 0) & (frame.links >= 0)):
        pixel = int(entries[donor])
        if labels[pixel] == basins[donor]:
            continue
        goal = np.array(divmod(frame.links[donor], frame.grid.shape[1]))
        goal += (frame.grid.top, frame.grid.left)
        lower = goal * factor
        for point in _inlet_approach(pixel, goal, factor, levels, steps):
            row, col = divmod(point, levels.shape[1])
            south, east = np.clip([row, col], lower, lower + factor - 1)
            field[min(row, south) : max(row, south) + 1, min(col, east) : max(col, east) + 1] = (
                basins[donor]
            )


def limit_bank_cost(
    proposal: np.ndarray, raw: np.ndarray, scale: np.ndarray, ratio: int
) -> np.ndarray:
    """Shorten over-budget parent blocks towards their own baseline without moving means."""
    limit = np.maximum(0, NORMAL_PEAK * scale - _tolerance(raw))
    delta = proposal.astype(float) - raw
    excess = abs(delta) > limit
    if not excess.any():
        return proposal
    result = proposal.copy()
    blocks = excess.reshape(len(raw) // ratio, ratio, -1, ratio).any((1, 3))
    for row, col in np.argwhere(blocks):
        area = np.s_[row * ratio : (row + 1) * ratio, col * ratio : (col + 1) * ratio]
        active = excess[area]
        fraction = np.min(limit[area][active] / abs(delta[area][active]))
        result[area] = raw[area] + fraction * delta[area]
    return result


def _shore_outlets(
    drainage: NestedDrainage,
    padding: int,
    basins: np.ndarray,
    labels: np.ndarray,
    levels: np.ndarray,
    steps: np.ndarray,
    factor: int,
) -> dict[int, tuple[float, float]]:
    """Find the least additional drop to each registered exterior catchment."""
    coarse, fine, length = drainage.last_contacts
    rows, cols = np.divmod(coarse, basins.shape[1] + 2 * padding)
    targets = basins[rows - padding, cols - padding]
    selected: dict[int, tuple[float, int, float, float]] = {}
    for pixel, basin, level, inverse in zip(
        fine - drainage.receiver.size + levels.size,
        targets,
        drainage.filled_m[coarse],
        1 / (length * factor),
        strict=True,
    ):
        if not basin or labels[pixel] != basin:
            continue
        best = max(
            (levels.flat[pixel] - levels.flat[target]) * slope
            for target, slope, _ in _neighbours(levels.shape, steps, pixel)
        )
        score = levels.flat[pixel] - level - max(best, 0) / inverse
        if basin not in selected or score > selected[basin][0]:
            selected[basin] = (score, int(pixel), level, inverse)
    return {pixel: (level, inverse) for _, pixel, level, inverse in selected.values()}


def fit_coastal_basins(
    state: DrainageConflict,
    ground: np.ndarray,
    raw: np.ndarray,
    frame: _Frame,
    boundary: WaterTrace,
    mapping: np.ndarray,
    entries: np.ndarray,
    drainage: NestedDrainage,
    padding: int,
    sea_level_m: float,
) -> np.ndarray:
    """Separate incoming rivers by exterior gauge, allowing shared local sea contacts."""
    basins = boundary.routes & ((1 << len(boundary.gauges)) - 1)
    labels = basins[mapping]
    wet = ~state.agreement.ravel()
    levels = np.where(state.agreement, ground, np.float64(sea_level_m))
    steps = _angular_steps(len(ground), *state.native)
    nested = len(boundary.grids) > 1
    if not nested:
        _shore_approaches(frame, entries, basins, labels, levels, steps, state.factor)
    labels[wet] = 0
    outside = boundary.routes[: frame.links.size]
    downstream = np.where(outside >> len(boundary.gauges), 0, outside)
    outlets = _shore_outlets(
        drainage,
        padding,
        downstream.reshape(frame.grid.shape),
        labels,
        levels,
        steps,
        state.factor,
    )
    if not outlets:
        return ground
    zones = labels.reshape(ground.shape)
    rim = np.zeros_like(wet)
    if nested:
        rim = (ndimage.maximum_filter(zones, 3) != ndimage.minimum_filter(zones, 3)).ravel()
        rim[wet] = False
        rim[list(outlets)] = False
        rim &= ndimage.maximum_filter(~rim.reshape(ground.shape), 3).ravel()
    routes = _upstream_routes(
        levels,
        steps,
        np.flatnonzero(~wet),
        lambda start, end: (labels[start] == labels[end]) & ~rim[end],
        exits=np.r_[np.flatnonzero(wet), np.array(list(outlets), np.int64)],
    )
    masks = np.where((routes >= 0) & ~wet, -1, 0)
    if nested:
        edge = ndimage.maximum_filter(zones, 5) != ndimage.minimum_filter(zones, 5)
        edge.ravel()[list(state.exterior)] = True
        required = masks
        masks = np.zeros_like(required)
        _extend_corridors(edge.ravel(), required, routes, masks)
    return _fit_passages(
        replace(state, filled_m=levels),
        Passage(labels, state.current.ravel(), masks, -1, {}),
        ground,
        ground if nested else raw,
        masks,
        corridors=routes,
        sea_level_m=sea_level_m,
        direct=True,
        outlet=outlets,
    )


@dataclass
class CoastalSlopes:
    """Keep only diagnosed departures and the approaches feeding verified marine outlets."""

    guides: dict[int, int] = field(default_factory=dict)
    channels: dict[int, int] = field(default_factory=dict)
    goals: np.ndarray | None = None
    excess_m3s: float = 0.0

    def propose(
        self,
        state: DrainageConflict,
        raw: np.ndarray,
        ground: np.ndarray,
        channels: dict[int, int],
        wet: np.ndarray,
        mouths: np.ndarray,
        sea_level_m: float,
    ) -> np.ndarray:
        actual = state.current.ravel()
        dry = state.agreement.ravel()
        if self.goals is None:
            goals = state.parent.ravel().copy()
            goals[wet] = actual[wet]
            for pixel, dest in channels.items():
                if dry[pixel] and dry[dest] and actual[pixel] and actual[pixel] == actual[dest]:
                    self.channels[pixel] = dest
                    goals[pixel] = goals[dest] = actual[pixel]
            self.goals = goals
        labels = np.where(dry, self.goals, -1)
        failed = (labels != actual) & dry
        if not failed.any():
            return ground
        required = (failed | (labels > 0)) & dry
        required[mouths] = False
        steps = _angular_steps(len(ground), *state.native)
        passage = Passage(labels, actual, np.full(ground.size, -1, np.int64), -1, {})
        nested = state.factor > state.weights.shape[1]
        search = passage
        if nested:
            shore = ndimage.maximum_filter(~state.agreement, 3).ravel() & (labels > 0) & required
            required[shore] = False
            search = replace(passage, expected=np.where(shore, -1, labels))
        route = _shared_routes(search, state.filled_m, steps, required=np.where(required, -1, 0))
        links = state.links.ravel()
        leaks = failed & ((links < 0) | (labels[links.clip(min=0)] != labels))
        retry = bool(self.guides)
        for origin in np.flatnonzero(leaks & (route >= 0)):
            self.guides[int(origin)] = int(route[origin])
        if not self.guides:
            return ground
        masks = np.zeros(ground.size, np.int64)
        if nested:
            failed &= route >= 0
            levels = np.where(state.agreement, ground, np.float64(sea_level_m))
            state = replace(state, filled_m=levels)
            major = _major_spills(state, labels, failed, self.excess_m3s) if retry else None
            if major is not None and major.any():
                _extend_corridors(major, np.where(failed, -1, 0), route, masks)
                approaches = {int(node): int(route[node]) for node in np.flatnonzero(masks)}
                return _fit_passages(
                    state,
                    replace(passage, approaches=approaches),
                    ground,
                    ground,
                    np.zeros_like(masks),
                    sea_level_m=sea_level_m,
                )
            starts = np.zeros_like(failed)
            starts[list(self.guides)] = True
            _extend_corridors(starts, np.where(failed, -1, 0), route, masks)
            return _fit_passages(
                state, passage, ground, ground, masks, corridors=route, sea_level_m=sea_level_m
            )
        preferred = np.full(ground.size, -1, np.int64)
        for start, dest in self.guides.items():
            masks[start] = -1
            preferred[start] = dest
        return _fit_passages(
            state,
            replace(passage, approaches=self.channels),
            ground,
            raw,
            masks,
            corridors=preferred,
            sea_level_m=sea_level_m,
        )


def repair_passages(
    state: DrainageConflict,
    ground: np.ndarray,
    raw: np.ndarray,
    masks: np.ndarray,
    retained: dict[int, int] | None = None,
    *,
    reference: Passage | None = None,
) -> np.ndarray:
    """Fit downhill alternatives at observed leaks; retain earlier active inequalities."""
    passage = state.passage
    if passage is None:
        return ground
    if reference is not None:
        passage = replace(
            passage, expected=reference.expected, failed=reference.failed | passage.failed
        )
    leaks = passage.disputes(state.links)
    if state.exterior:
        outside = state.links.ravel() < 0
        leaks[outside] = passage.missing()[outside]
    new_approach = passage.approaches.items() - (retained or {}).items()
    if not (leaks & ~masks).any() and not new_approach and reference is None:
        return ground
    if retained is not None:
        retained.update(passage.approaches)
        passage = replace(passage, approaches=retained)
    masks |= leaks
    shared = None
    if reference is not None:
        required = passage.expected & passage.outside & passage.failed
        steps = _angular_steps(len(raw), *state.native)
        shared = _shared_routes(passage, raw, steps, required=required)
        _extend_corridors(leaks, required, shared, masks)
        exterior = {
            pixel: slopes
            for pixel, slopes in state.exterior.items()
            if required[pixel] or pixel in passage.approaches
        }
        state = replace(state, exterior=exterior)
    return _fit_passages(state, passage, ground, raw, masks, corridors=shared)


def _fit_passages(
    state: DrainageConflict,
    passage: Passage,
    ground: np.ndarray,
    raw: np.ndarray,
    masks: np.ndarray,
    *,
    corridors: np.ndarray | None = None,
    sea_level_m: float | None = None,
    direct: bool = False,
    outlet: dict[int, tuple[float, float]] | None = None,
) -> np.ndarray:
    expected = passage.expected
    constraints = (len(_STENCIL) + 1) * (int(np.count_nonzero(masks)) + len(passage.approaches))
    worker_budget(1024 * constraints + 128 * ground.size, cap=1, memory_fraction=0.5)
    steps = _angular_steps(len(ground), *state.native)
    levels = state.filled_m.ravel()
    shared = corridors
    if shared is None and state.exterior and masks.any():
        shared = _shared_routes(passage, state.filled_m, steps)
    cells = []
    slopes = []
    fixed = []
    outlet = outlet or {}
    for pixel in sorted(
        set(np.flatnonzero(masks).tolist()) | passage.approaches.keys() | outlet.keys()
    ):
        options = list(_neighbours(ground.shape, steps, pixel))
        approach = passage.approaches.get(pixel)
        preferred = approach
        if preferred is None and shared is not None and shared[pixel] >= 0:
            preferred = int(shared[pixel])
        choices = [
            ((levels[pixel] - levels[target]) * slope, target, slope)
            for target, slope, extended in options
            if not extended
            and (
                target == preferred
                if preferred is not None
                else not ((expected[target] ^ expected[pixel]) & masks[pixel])
            )
        ]
        if pixel in outlet:
            height, grade = outlet[pixel]
            chosen, coefficient, constant = pixel, 0.0, -height * grade
        elif choices:
            _, chosen, grade = max(choices)
            coefficient, constant = -grade, 0.0
        else:
            continue
        cells.append((pixel, chosen, pixel))
        slopes.append((grade, coefficient, 0.0))
        fixed.append(constant)
        for rival, inverse, extended in options:
            if sea_level_m is not None and extended and expected[rival] < 0:
                continue
            wrong = (expected[rival] ^ expected[pixel]) & masks[pixel]
            if rival != chosen and (approach is not None or wrong or pixel in outlet):
                cells.append((pixel, chosen, rival))
                slopes.append((grade - inverse, coefficient, inverse))
                fixed.append(constant)
        for height, inverse in state.exterior.get(pixel, ()):
            if (height, inverse) == outlet.get(pixel):
                continue
            cells.append((pixel, chosen, pixel))
            slopes.append((grade - inverse, coefficient, 0.0))
            fixed.append(constant + height * inverse)
    if not cells:
        return ground
    return _fit_bank(
        state, ground, raw, cells, slopes, fixed, sea_level_m, expected, corridors, direct=direct
    )


def _bank_blocks(ground: np.ndarray, cells: np.ndarray, ratio: int) -> np.ndarray:
    active = np.zeros_like(ground, bool)
    active.ravel()[cells.ravel()] = True
    blocks = active.reshape(len(ground) // ratio, ratio, -1, ratio).any((1, 3))
    return np.asarray(blocks.repeat(ratio, 0).repeat(ratio, 1))


def _fit_bank(
    state: DrainageConflict | _GradeGrid,
    ground: np.ndarray,
    raw: np.ndarray,
    cells: list[tuple[int, int, int]],
    slopes: list[tuple[float, float, float]],
    fixed: list[float],
    sea_level_m: float | None,
    expected: np.ndarray | None = None,
    corridors: np.ndarray | None = None,
    *,
    direct: bool = False,
) -> np.ndarray:
    ratio = state.weights.shape[1]
    movable = _bank_blocks(ground, np.asarray(cells), ratio) & (ground == state.filled_m)
    if sea_level_m is not None:
        movable &= ground > sea_level_m
        if expected is not None:
            movable &= expected.reshape(ground.shape) >= 0
        worker_budget(
            1024 * (len(cells) + int(movable.sum())) + 128 * ground.size,
            cap=1,
            memory_fraction=0.5,
        )
        for dry_pixel in np.flatnonzero(movable).tolist():
            cells.append((dry_pixel, dry_pixel, dry_pixel))
            slopes.append((1.0, 0.0, 0.0))
            fixed.append(-sea_level_m)
    proposal = _fit_grades(
        state,
        ground,
        np.asarray(cells),
        np.asarray(slopes),
        raw,
        movable,
        np.asarray(fixed),
        anchor_raw=corridors is not None and sea_level_m is None,
        direct=direct,
    )
    if sea_level_m is not None:
        _limit_coastal_cut(ground, proposal, ratio, sea_level_m)
    return proposal


def _limit_coastal_cut(
    ground: np.ndarray, proposal: np.ndarray, ratio: int, sea_level_m: float
) -> None:
    """Shorten the whole mean-preserving step where a soft slope fit would drown land."""
    crossed = (ground > sea_level_m) & (proposal <= sea_level_m)
    if not crossed.any():
        return
    blocks = crossed.reshape(len(ground) // ratio, ratio, -1, ratio).any((1, 3))
    margin = _tolerance(ground)
    for row, col in np.argwhere(blocks):
        area = np.s_[row * ratio : (row + 1) * ratio, col * ratio : (col + 1) * ratio]
        start = ground[area].astype(float)
        delta = proposal[area] - start
        cuts = (start > sea_level_m) & (delta < 0)
        fraction = np.min((start[cuts] - sea_level_m - margin) / -delta[cuts])
        proposal[area] = start + max(0.0, fraction) * delta


def repair_divides(state: DrainageConflict, ground: np.ndarray, relief: np.ndarray) -> np.ndarray:
    """Raise shared divides only where the two-ring stencil can spill across them."""
    labels = state.parent
    bank = ndimage.maximum_filter(labels, 3) != ndimage.minimum_filter(labels, 3)
    bank &= ndimage.minimum_filter(state.agreement, 3)
    state.protect_seams(bank, 1)
    if not bank.any():
        return ground
    levels = state.filled_m
    margin = _tolerance(ground)
    low = ndimage.minimum_filter(np.where(bank, np.inf, levels), 3)
    shared = ndimage.maximum_filter(np.where(bank, low, -np.inf), 3)
    rows, cols = np.nonzero(bank)
    steps = _angular_steps(len(labels), *state.native)
    best = np.full(len(rows), np.inf)
    height, width = labels.shape
    for dy, dx in _NEAR:
        south, east = rows + dy, cols + dx
        index = np.flatnonzero((south >= 0) & (south < height) & (east >= 0) & (east < width))
        dest = south[index], east[index]
        index = index[~bank[dest] & (labels[dest] == labels[rows[index], cols[index]])]
        if not index.size:
            continue
        start = rows[index], cols[index]
        distance = steps[start[0], dy + 2, abs(dx)]
        lower = levels[south[index], east[index]]
        demand = lower + margin
        for vertical, horizontal in KNIGHT_OFFSETS:
            rival_y, rival_x = start[0] + vertical, start[1] + horizontal
            valid = (rival_y >= 0) & (rival_y < height) & (rival_x >= 0) & (rival_x < width)
            rival = rival_y.clip(0, height - 1), rival_x.clip(0, width - 1)
            valid &= ~bank[rival] & (labels[rival] != labels[start])
            extra = steps[start[0], vertical + 2, abs(horizontal)] / distance - 1
            needed = np.divide(
                lower - levels[rival] + margin,
                extra,
                out=np.full_like(demand, np.inf),
                where=extra > 0,
            )
            demand = np.where(valid, np.maximum(demand, lower + needed), demand)
        best[index] = np.minimum(best[index], demand)
    valid = np.isfinite(best)
    cells = rows[valid], cols[valid]
    shared[cells] = np.maximum(shared[cells], best[valid])
    limit = np.maximum(0, relief * NORMAL_PEAK - margin)
    rise = np.where(bank, np.clip(shared + margin - ground, 0, limit), 0)
    room = np.where(bank, 0, limit)
    need = parent_means(rise, state.weights)
    capacity = parent_means(room, state.weights)
    ratio = state.weights.shape[1]

    def share(amount: np.ndarray, available: np.ndarray) -> np.ndarray:
        fraction = np.divide(amount, available, out=np.zeros_like(amount), where=available > 0)
        return np.asarray(fraction.clip(0, 1).repeat(ratio, 0).repeat(ratio, 1))

    return np.asarray(
        ground + rise * share(capacity, need) - room * share(need, capacity), dtype="<f4"
    )


def repair_headwaters(
    state: DrainageConflict, ground: np.ndarray, raw: np.ndarray, relief: np.ndarray
) -> np.ndarray:
    """Fit downhill slopes only for dry, unbranched sources contested by every ancestor."""
    ratio = state.weights.shape[1]
    contested = state.agreement & (state.current != state.parent)
    contested &= (state.flow == state.runoff) & (state.filled_m == ground) & (state.runoff > 0)
    border = max(2 * ratio, 4)
    contested[:border] = contested[-border:] = False
    contested[:, :border] = contested[:, -border:] = False
    state.protect_seams(contested, border)
    blocks = contested.reshape(len(state.weights), ratio, -1, ratio).any((1, 3))
    labels, _ = ndimage.label(ndimage.maximum_filter(blocks, 3), np.ones((3, 3)))
    result = ground.copy()
    steps = _angular_steps(len(ground), *state.native)
    for group, (rows, cols) in enumerate(ndimage.find_objects(labels), 1):
        active = np.argwhere(blocks[rows, cols] & (labels[rows, cols] == group))
        if not len(active) or len(active) * ratio**2 > 2048:
            continue
        active += (rows.start, cols.start)
        _fit_sources(state, ground, raw, relief, contested, steps, active, result)
    return result


def _fit_sources(
    state: DrainageConflict,
    ground: np.ndarray,
    raw: np.ndarray,
    relief: np.ndarray,
    contested: np.ndarray,
    steps: np.ndarray,
    active: np.ndarray,
    result: np.ndarray,
) -> None:
    ratio = state.weights.shape[1]
    width = ground.shape[1]
    top = (active[:, 0] * width + active[:, 1]) * ratio
    offsets = np.arange(ratio)
    pixels = (top[:, None, None] + offsets[None, :, None] * width + offsets).ravel()
    count = len(pixels)
    index = {int(pixel): pos for pos, pixel in enumerate(pixels)}
    area = state.weights.ravel()[pixels // width]
    levels = state.filled_m.ravel()
    shift = ground.ravel()[pixels].astype(float) - raw.ravel()[pixels]
    margin = _tolerance(ground.ravel()[pixels])
    limit = np.maximum(abs(shift), NORMAL_PEAK * relief.ravel()[pixels] - margin)
    lower, upper = -limit - shift, limit - shift
    lower[levels[pixels] > ground.ravel()[pixels]] = 0
    upper[levels[pixels] > ground.ravel()[pixels]] = 0
    constraints: list[dict[int, float]] = []
    bounds: list[float] = []
    supply: list[float] = []
    for source in pixels[contested.ravel()[pixels]]:
        row = source // width
        targets = [
            (source + dy * width + dx, 1 / steps[row, dy + 2, abs(dx)]) for dy, dx in _STENCIL
        ]
        desired = state.parent.flat[source]
        picks = {}
        for target, slope in targets[: len(_NEAR)]:
            if state.current.flat[target] != desired:
                continue
            flag = count * 2 + len(supply)
            supply.append(state.runoff.flat[source])
            picks[flag] = 1.0
            for other, rival in [(source, 0.0), *targets]:
                if other != source and state.current.flat[other] == desired:
                    continue
                terms = [(source, rival - slope), (target, slope), (other, -rival)]
                bound = -margin - sum(value * levels[pixel] for pixel, value in terms)
                linear = {index[pixel]: value for pixel, value in terms if pixel in index and value}
                ceiling = sum(
                    max(value * lower[key], value * upper[key]) for key, value in linear.items()
                )
                linear[flag] = max(0.0, ceiling - bound)
                constraints.append(linear)
                bounds.append(bound + linear[flag])
        if picks:
            constraints.append(picks)
            bounds.append(1.0)
    if not supply:
        return
    size = 2 * count + len(supply)
    row_ids, columns, data = zip(
        *(
            (row, col, value)
            for row, terms in enumerate(constraints)
            for col, value in terms.items()
        ),
        strict=True,
    )
    slopes = sparse.csr_matrix((data, (row_ids, columns)), shape=(len(bounds), size))
    balance = sparse.csr_matrix(
        (area, (np.arange(count) // ratio**2, np.arange(count))), shape=(len(active), size)
    )
    identity = sparse.eye(count)
    slack = sparse.csr_matrix((count, len(supply)))
    absolute = sparse.bmat([[identity, -identity, slack], [-identity, -identity, slack]])
    rules = [
        optimize.LinearConstraint(slopes, -np.inf, bounds),
        optimize.LinearConstraint(balance, 0, 0),
        optimize.LinearConstraint(absolute, -np.inf, 0),
    ]
    limits = optimize.Bounds(
        np.r_[lower, np.zeros(size - count)],
        np.r_[upper, np.full(count, np.inf), np.ones(len(supply))],
    )
    integer = np.arange(size) >= 2 * count
    mass = np.r_[np.zeros(2 * count), np.asarray(supply) / max(supply)]
    node_limit = 2048
    best = optimize.milp(
        -mass,
        integrality=integer,
        bounds=limits,
        constraints=rules,
        options={"node_limit": node_limit},
    )
    if not best.success or best.fun >= 0:
        return
    rules.append(optimize.LinearConstraint(mass, -best.fun - 1e-7, np.inf))
    cost = np.r_[np.zeros(count), area, np.zeros(len(supply))]
    minimum = optimize.milp(
        cost,
        integrality=integer,
        bounds=limits,
        constraints=rules,
        options={"node_limit": node_limit},
    )
    if minimum.success:
        result.ravel()[pixels] = ground.ravel()[pixels] + minimum.x[:count]


def _connector(
    first: np.ndarray,
    second: np.ndarray,
    foreign: np.ndarray,
    ground: np.ndarray,
    levels: np.ndarray,
    scale: int,
) -> np.ndarray | None:
    """Find a short descending approach before the first unintended junction."""
    width = ground.shape[1]
    overlap = np.flatnonzero(np.isin(first, foreign))
    if not overlap.size:
        return None
    limit = int(overlap[0])
    targets = second[~np.isin(second, foreign)]
    coords = np.column_stack(np.divmod(targets, width))
    best = np.inf
    route = None
    for index in range(max(0, limit - scale), limit - 2):
        start = first[index]
        origin = np.array(divmod(start, width))
        distance = np.linalg.norm(coords - origin, axis=1)
        eligible = (distance <= 2 * scale) & (levels[targets] < ground.flat[start])
        for target in np.flatnonzero(eligible):
            size = 1 + abs(coords[target] - origin).max()
            if size < 3:
                continue
            points = np.rint(np.linspace(origin, coords[target], size)).astype(int)
            channel = points[:, 0] * width + points[:, 1]
            if np.isin(channel, foreign).any():
                continue
            grade = np.linspace(ground.flat[start], levels[channel[-1]], size)
            cost = float(np.sum(np.maximum(ground.ravel()[channel] - grade, 0) ** 2))
            if cost < best:
                finish = np.flatnonzero(second == channel[-1])[0] + 1
                route = np.r_[
                    first[max(0, index - scale // 2) : index],
                    channel,
                    second[finish : finish + scale // 2],
                ]
                best = cost
    return route


def _guides(state: DrainageConflict, ground: np.ndarray) -> Iterator[np.ndarray]:
    for pair in sorted(state.expected - state.actual):
        if len(pair) != 2:
            continue
        supersets = [group for group in state.expected if set(pair) < set(group)]
        if not supersets:
            continue
        parent = min(supersets, key=len)
        for group in sorted(state.actual - state.expected):
            common = set(pair).intersection(group)
            if not set(group) < set(parent) or len(common) != 1:
                continue
            moving = common.pop()
            other = next(member for member in pair if member != moving)
            foreign = np.unique(
                np.concatenate([state.paths[key] for key in group if key != moving])
            )
            route = _connector(
                state.paths[moving],
                state.paths[other],
                foreign,
                ground,
                state.filled_m.ravel(),
                state.factor,
            )
            if route is not None:
                yield route


def repair_junctions(state: DrainageConflict, ground: np.ndarray) -> np.ndarray:
    """Minimize displacement subject to local downhill slopes and exact parent balance."""
    height, width = ground.shape
    corridor = np.zeros(ground.size, np.int32)
    guide = np.full(ground.size, -1, np.int64)
    for number, route in enumerate(_guides(state, ground), 1):
        rows, cols = np.divmod(route, width)
        if (
            min(rows.min(), cols.min(), height - 1 - rows.max(), width - 1 - cols.max()) < 2
            or abs(np.diff(rows)).max() > 2
            or abs(np.diff(cols)).max() > 2
        ):
            continue
        corridor[route] = number
        guide[route[:-1]] = route[1:]
    source = np.flatnonzero(guide >= 0)
    if not source.size:
        return ground
    target = guide[source]
    steps = _angular_steps(height, *state.native)
    north, east = np.divmod(source, width)
    dest_y, dest_x = np.divmod(target, width)
    slope = 1 / steps[north, dest_y - north + 2, abs(dest_x - east)]
    cells = [np.column_stack((source, target, source))]
    values = [np.column_stack((slope, -slope, np.zeros_like(slope)))]
    for dy, dx in _STENCIL:
        rival = source + dy * width + dx
        active = corridor[source] != corridor[rival]
        inverse = 1 / steps[north[active], dy + 2, abs(dx)]
        chosen = slope[active]
        cells.append(np.column_stack((source[active], target[active], rival[active])))
        values.append(np.column_stack((chosen - inverse, -chosen, inverse)))
    return _fit_grades(state, ground, np.concatenate(cells), np.concatenate(values))


def _fit_grades(
    state: DrainageConflict | _GradeGrid,
    ground: np.ndarray,
    columns: np.ndarray,
    data: np.ndarray,
    raw: np.ndarray | None = None,
    movable: np.ndarray | None = None,
    fixed: np.ndarray | None = None,
    *,
    anchor_raw: bool = False,
    direct: bool = False,
) -> np.ndarray:
    """Anchor fixed corridors to raw means; moving guides conserve the current surface."""
    width = ground.shape[1]
    matrix = sparse.csr_matrix(
        (data.ravel(), columns.ravel(), np.arange(0, data.size + 1, 3)),
        shape=(len(data), ground.size),
    )
    matrix.sum_duplicates()
    levels = ground if raw is None else state.filled_m
    demand = _tolerance(ground) - matrix @ levels.ravel()
    if fixed is not None:
        demand -= fixed
    matrix.eliminate_zeros()
    selected = np.unique(matrix.indices) if movable is None else np.flatnonzero(movable)
    if not selected.size:
        return ground
    matrix = matrix[:, selected]
    ratio = state.weights.shape[1]
    rows, cols = np.divmod(selected, width)
    blocks = (rows // ratio) * (width // ratio) + cols // ratio
    area = state.weights.ravel()[rows]
    unit = area / np.sqrt(np.bincount(blocks, area**2)[blocks])

    def project(vector: np.ndarray) -> np.ndarray:
        return np.asarray(vector - unit * np.bincount(blocks, unit * vector)[blocks])

    shift = np.zeros(len(selected))
    if raw is not None:
        prior = ground.ravel()[selected].astype(float) - raw.ravel()[selected]
        shift = project(prior)
        if anchor_raw:
            complete = np.bincount(blocks)[blocks] == ratio**2
            shift[complete] = prior[complete]
        demand += matrix @ shift
    if movable is not None:
        norms = np.sqrt(np.asarray(matrix.multiply(matrix).sum(axis=1)).ravel())
        scale = np.divide(1, norms, out=np.zeros_like(norms), where=norms > 0)
        matrix = sparse.diags(scale) @ matrix
        demand *= scale
    change = (
        _solve_heights(matrix, demand, project)
        if direct
        else _solve_grades(matrix, demand, project, raw is None)
    )
    if change is None:
        return ground
    result = ground.copy()
    result.ravel()[selected] = ground.ravel()[selected] + change - shift
    return result


def _solve_heights(
    matrix: sparse.csr_matrix, demand: np.ndarray, project: Callable[[np.ndarray], np.ndarray]
) -> np.ndarray | None:
    """Minimize the same soft grade penalties directly on mean-neutral bank heights."""
    transpose = matrix.T.tocsr()
    damping = 1e-6

    def objective(changes: np.ndarray) -> tuple[float, np.ndarray]:
        residual = np.minimum(0, matrix @ changes - demand)
        loss = 0.5 * (np.sum(residual**2) + damping * np.sum(changes**2))
        return float(loss), project(transpose @ residual) + damping * changes

    fit = optimize.minimize(
        objective,
        np.zeros(matrix.shape[1]),
        method="L-BFGS-B",
        jac=True,
        options={"gtol": 1e-9, "ftol": 1e-16, "maxiter": 1000},
    )
    return project(fit.x) if np.isfinite(fit.x).all() else None


def _solve_grades(
    matrix: sparse.csr_matrix,
    demand: np.ndarray,
    project: Callable[[np.ndarray], np.ndarray],
    junction: bool,
) -> np.ndarray | None:
    damping = 1e-5 if junction else 1e-6

    def objective(multipliers: np.ndarray) -> tuple[float, np.ndarray]:
        predicted = matrix @ project(matrix.T @ multipliers) + damping * multipliers
        return float((0.5 * predicted - demand) @ multipliers), predicted - demand

    fit = optimize.minimize(
        objective,
        np.zeros(len(demand)),
        jac=True,
        method="L-BFGS-B",
        bounds=optimize.Bounds(0, np.inf),
        options={"ftol": 1e-13, "gtol": 1e-8, "maxiter": 8000 if junction else 1000},
    )
    return project(matrix.T @ fit.x) if np.isfinite(fit.x).all() else None
