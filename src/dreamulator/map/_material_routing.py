"""Single-receiver routing for root relief only, not the final water balance."""

from __future__ import annotations

import heapq

import numpy as np
from numba import njit

from .cube_hydrology import _stencil, flood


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
