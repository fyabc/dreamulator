"""Condition inland terrain against parent divides and low spill saddles."""

from __future__ import annotations

import heapq
from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

from .native_water_audit import _propagate
from .world_hydrology import CHANNEL_Q_M3S

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from .cube_drainage import CubeDrainage


GRADE_M = 0.01
MAX_TRIALS = 8


@dataclass(frozen=True)
class ValleyFloor:
    neighbours: np.ndarray
    groups: np.ndarray
    areas: np.ndarray
    fixed: np.ndarray
    destinations: np.ndarray
    tiles: np.ndarray
    ratio: int

    def _passage(
        self,
        patch: CubeDrainage,
        start: int,
        domain: np.ndarray,
        finish: np.ndarray,
        length: int,
    ) -> tuple[float, np.ndarray] | None:
        """Prefer a short cut through a low saddle to a deep artificial trench."""
        crest = patch.filled_m[start]
        costs = {start: 0.0}
        queue: list[tuple[float, tuple[int, ...]]] = [(0.0, (start,))]
        while queue:
            cost, path = heapq.heappop(queue)
            pixel = path[-1]
            if cost > costs[pixel]:
                continue
            if finish[pixel] and patch.filled_m[pixel] < crest:
                return cost / patch.discharge_m3s[start], np.asarray(path)
            if len(path) >= length:
                continue
            for target in self.neighbours[pixel]:
                if target < 0 or domain[target] != domain[start] or self.fixed[target]:
                    continue
                cut = max(0.0, patch.ground_m[target] - crest)
                proposal = cost + cut**2 + GRADE_M**2
                if proposal < costs.get(target, np.inf):
                    costs[target] = proposal
                    heapq.heappush(queue, (proposal, (*path, int(target))))
        return None

    def _options(self, patch: CubeDrainage) -> Iterator[tuple[float, np.ndarray]]:
        links = patch.receiver
        graph = np.where(links >= 0, links, patch.return_index)
        actual = _propagate(graph, patch.receiving_body.copy())
        eligible = (links >= 0) & ~self.fixed & (patch.discharge_m3s >= CHANNEL_Q_M3S)
        leaks = (actual != self.destinations) & (self.destinations != self.destinations[links])
        crossings = self.tiles != self.tiles[links]
        starts = np.flatnonzero(eligible & (leaks | crossings))
        highest = starts[np.argsort(-patch.discharge_m3s[starts], kind="stable")[:MAX_TRIALS]]
        for start in highest:
            if leaks[start]:
                finish = actual == self.destinations[start]
                option = self._passage(patch, start, self.destinations, finish, 3 * self.ratio)
            else:
                option = self._shortcut(patch, start)
            if option is not None:
                yield option

    def _shortcut(self, patch: CubeDrainage, start: int) -> tuple[float, np.ndarray] | None:
        """Try a shorter course on the original side of a rapid out-and-back bend."""
        node = patch.receiver[start]
        for _ in range(2 * self.ratio):
            if node < 0:
                return None
            if self.tiles[node] == self.tiles[start]:
                break
            node = patch.receiver[node]
        else:
            return None
        finish = np.zeros(len(self.tiles), dtype=bool)
        for _ in range(self.ratio):
            if node < 0 or self.tiles[node] != self.tiles[start]:
                break
            finish[node] = True
            node = patch.receiver[node]
        return self._passage(patch, start, self.tiles, finish, 2 * self.ratio)

    def _relief(self, ground: np.ndarray) -> np.ndarray:
        area = np.bincount(self.groups, self.areas)
        mean = np.bincount(self.groups, ground * self.areas) / area
        variance = np.bincount(self.groups, self.areas * (ground - mean[self.groups]) ** 2) / area
        return np.sqrt(variance)

    def _divide(self, ground: np.ndarray) -> np.ndarray | None:
        """Build a soft divide from parent receiving bodies, independent of child routing."""
        neighbours = self.neighbours
        valid = neighbours >= 0
        opposite = valid & (self.destinations[:, None] != self.destinations[neighbours])
        if not opposite.any():
            return None
        pressure = opposite.any(axis=1).astype(float)
        count = valid.sum(axis=1).clip(min=1)
        for _ in range(self.ratio // 2):
            pressure = (pressure[neighbours] * valid).sum(axis=1) / count
        free = self.areas * ~self.fixed
        area = np.bincount(self.groups, free)
        moment = np.bincount(self.groups, free * pressure)
        mean = np.divide(moment, area, out=np.zeros_like(moment), where=area > 0)
        delta = np.where(self.fixed, 0, pressure - mean[self.groups])
        peak = np.zeros_like(mean)
        np.maximum.at(peak, self.groups, abs(delta))
        scale = np.divide(
            self._relief(ground), peak, out=np.zeros_like(peak), where=peak > np.finfo(float).eps
        )
        return ground + delta * scale[self.groups] if scale.any() else None

    def _shape(self, patch: CubeDrainage, path: np.ndarray) -> np.ndarray | None:
        """Return cut volume to high banks; bound every edit by local parent-cell relief."""
        crest = patch.filled_m[path[0]]
        ground = patch.ground_m
        candidate = ground.copy()
        candidate[path] = np.minimum(ground[path], crest - GRADE_M * np.arange(1, len(path) + 1))
        deficit = np.bincount(self.groups, (ground - candidate) * self.areas)
        if not deficit.any():
            return None
        banks = (ground > crest) & ~self.fixed
        banks[path] = False
        capacity = np.bincount(self.groups, self.areas * banks)
        if np.any((capacity == 0) & (deficit > 0)):
            return None
        offset = np.divide(deficit, capacity, out=np.zeros_like(deficit), where=capacity > 0)
        candidate[banks] += offset[self.groups[banks]]
        if np.any(abs(candidate - ground) > self._relief(ground)[self.groups]):
            return None
        return candidate

    def fit(
        self, original: CubeDrainage, route: Callable[[np.ndarray], CubeDrainage]
    ) -> CubeDrainage:
        """Accept only a new terrain whose independent routing passes all direct-parent checks."""
        surface = self._divide(original.ground_m)
        if surface is not None:
            candidate = route(surface)
            if candidate.audit["passed"]:
                return candidate
        for _, path in sorted(self._options(original), key=lambda item: item[0]):
            surface = self._shape(original, path)
            if surface is None:
                continue
            candidate = route(surface)
            if candidate.audit["passed"]:
                return candidate
        return original
