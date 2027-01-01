"""Single-receiver routing for root relief only, not the final water balance."""

from __future__ import annotations

import heapq
import sys

import numpy as np

from ._kernel_runtime import njit
from .cube_hydrology import _stencil, flood, halo


@njit(cache=True)
def _accumulate(target: np.ndarray, indices: np.ndarray, amounts: np.ndarray) -> None:
    """Accumulate in input order even when opposite faces share a destination."""
    for index in range(len(indices)):
        target[indices[index]] += amounts[index]


_add_at = np.add.at if sys.platform == "emscripten" else _accumulate


def disperse_outflow(terminal: np.ndarray, ocean: np.ndarray, size: int) -> np.ndarray:
    """Diffuse terminal load only across submerged shared edges, with a two-cell sigma."""
    table = halo(size)
    load = terminal.copy()
    for _ in range(16):
        cells = np.flatnonzero(load > 0)
        if not len(cells):
            break
        face, local = divmod(cells, size**2)
        row, col = divmod(local, size)
        share = load[cells] / 8
        for down, across in ((0, 1), (1, 0), (2, 1), (1, 2)):
            other = table[face, row + down, col + across]
            sent = np.where(ocean[other], share, 0)
            _add_at(load, other, sent)
            load[cells] -= sent
    return load


def spread_deposit(
    deposit: np.ndarray,
    space: np.ndarray,
    weights: np.ndarray,
    active: np.ndarray,
    size: int,
) -> np.ndarray:
    """Exchange trapped volume across wet edges; 16 steps give a two-cell flat-bed sigma."""
    eligible = active & (space > 0)
    cells = np.flatnonzero(eligible)
    if not np.any(deposit[cells]):
        return deposit
    table = halo(size)
    face, local = divmod(cells, size**2)
    row, col = divmod(local, size)
    pairs = []
    for vertical, across in ((0, 1), (1, 0), (2, 1), (1, 2)):
        other = table[face, row + vertical, col + across]
        valid = (cells < other) & eligible[other]
        pairs.append((cells[valid], other[valid]))
    left, right = (
        np.searchsorted(cells, np.concatenate(group)) for group in zip(*pairs, strict=True)
    )
    area = weights[cells]
    volume = deposit[cells] * area
    capacity = space[cells] * area
    scale = 1 / (1 / area[left] + 1 / area[right])
    for _ in range(16):
        room = capacity - volume
        drop = room[right] / area[right] - room[left] / area[left]
        transfer = (
            np.clip(
                drop * scale,
                -np.minimum(volume[right], room[left]),
                np.minimum(volume[left], room[right]),
            )
            / 4
        )
        _add_at(volume, left, -transfer)
        _add_at(volume, right, transfer)
    result = deposit.copy()
    result[cells] = volume / area
    return result


@njit(cache=True)
def remaining_space(
    order: np.ndarray,
    receiver: np.ndarray,
    bed: np.ndarray,
    cut: np.ndarray,
    depth: np.ndarray,
) -> np.ndarray:
    """Propagate lowered passes back along the same drainage paths before trapping solids."""
    space = np.zeros_like(depth)
    for cell in order:
        if depth[cell] > 0:
            lower = receiver[cell]
            spill = bed[lower] - cut[lower] + space[lower]
            space[cell] = min(depth[cell], max(0.0, spill - bed[cell] + cut[cell]))
    return space


@njit(cache=True)
def transport(
    order: np.ndarray,
    receiver: np.ndarray,
    area_km2: np.ndarray,
    cut_m: np.ndarray,
    space_m: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """Route solid volume, retaining only what fits below the original spill surface."""
    load = cut_m * area_km2
    deposit = np.zeros_like(cut_m)
    for cell in order[::-1]:
        capacity = space_m[cell] * area_km2[cell]
        if capacity > 0 and load[cell] > 0:
            trapped = capacity * (load[cell] / (capacity + load[cell]))
            deposit[cell] = trapped / area_km2[cell]
            load[cell] -= trapped
        load[receiver[cell]] += load[cell]
        load[cell] = 0
    return deposit, load


@njit(cache=True)
def _chord_sq(points: np.ndarray, first: int, second: int) -> float:
    length = 0.0
    for axis in range(3):
        length += (points[first, axis] - points[second, axis]) ** 2
    return length


@njit(cache=True)
def outlet_cost(
    level: np.ndarray,
    order: np.ndarray,
    target: np.ndarray,
    table: np.ndarray,
    points: np.ndarray,
    depth: np.ndarray,
) -> np.ndarray:
    """Measure distance to an exit on each flat, favouring pre-existing low ground."""
    distance = np.full(level.size, np.inf)
    queue = [(0.0, 0)]
    queue.pop()
    for cell in order:
        if level[target[cell]] >= level[cell]:
            continue
        distance[cell] = 0.0
        for other in _stencil(table, cell, False).flat:
            if other >= 0 and other != cell and level[other] == level[cell]:
                heapq.heappush(queue, (0.0, int(np.int64(cell))))
                break
    while queue:
        cost, cell = heapq.heappop(queue)
        if cost > distance[cell]:
            continue
        for other in _stencil(table, cell, False).flat:
            if other < 0 or level[other] != level[cell] or distance[other] <= cost:
                continue
            support = max(1e-9, depth[cell] + depth[other])
            candidate = cost + np.sqrt(_chord_sq(points, cell, other) / support)
            if candidate < distance[other]:
                distance[other] = candidate
                target[other] = cell
                heapq.heappush(queue, (candidate, int(np.int64(other))))
    return distance


@njit(cache=True)
def choose_downstream(
    level: np.ndarray,
    order: np.ndarray,
    target: np.ndarray,
    table: np.ndarray,
    points: np.ndarray,
    samples: np.ndarray,
    power: int,
    distance: np.ndarray | None = None,
) -> None:
    """Sample a single descending edge; a flat may only move closer to its own outlet."""
    weights = np.empty(9)
    for cell in order:
        if (level[target[cell]] == level[cell]) != (distance is not None):
            continue
        total = 0.0
        neighbours = _stencil(table, cell, False)
        for index, other in enumerate(neighbours.flat):
            drop = 0.0
            if other >= 0:
                if distance is None:
                    drop = level[cell] - level[other]
                elif level[cell] == level[other]:
                    drop = distance[cell] - distance[other]
            if drop > 0:
                slope_sq = drop**2 / _chord_sq(points, cell, other)
                total += slope_sq**power
            weights[index] = total
        for index, other in enumerate(neighbours.flat):
            if weights[index] > samples[cell] * total:
                target[cell] = other
                break


def incision_graph(
    base: np.ndarray, ocean: np.ndarray, table: np.ndarray, points: np.ndarray, seed: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    level, order, target = flood(base, ocean, table, points)
    distance = outlet_cost(level, order, target, table, points, level - base)
    if not np.isfinite(distance[order]).all():
        raise ValueError("A flat in the erosion graph has no downhill exit")
    samples = np.random.default_rng(seed).random(len(base))
    choose_downstream(level, order, target, table, points, samples, 2, distance)
    choose_downstream(level, order, target, table, points, samples, 2)
    order = order[np.lexsort((distance[order], level[order]))]
    return level, order, target
