"""Shape continuous downhill trunks after erosion, before blending fixed domains."""

from __future__ import annotations

import numpy as np
from scipy.ndimage import binary_dilation

from . import prog_erosion, river_routing
from .native_spline import inherit_detail, parent_means
from .native_valleys import principal_donors


def descending(
    surface: np.ndarray, factor: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    filled, _, receivers = prog_erosion.priority_flood(surface, np.ones_like(surface, bool), eps=0)
    links = receivers.ravel()
    pond = filled.reshape(surface.shape) > surface
    protected = binary_dilation(pond | (surface <= 0), np.ones((3, 3), bool))
    protected[[0, -1], :] = True
    protected[:, [0, -1]] = True
    height = surface.ravel()
    blocked = protected.ravel()
    valid = (links >= 0) & ~blocked & ~blocked[links] & (height > height[links])
    edges = np.where(valid, links, -1)
    cells = river_routing.accumulate(edges, (~blocked).astype(float)).ravel()
    trunk = np.where(cells >= factor**2, edges, -1)
    return edges, cells, trunk, protected


def grade(
    surface: np.ndarray, cells: np.ndarray, trunk: np.ndarray, factor: int, exponent: float
) -> tuple[np.ndarray, np.ndarray]:
    """Interpolate between fixed endpoints in distance weighted by drainage area."""
    height = surface.ravel()
    donors = principal_donors(trunk, cells, height)
    nodes = np.flatnonzero(trunk >= 0)
    ends = nodes[(trunk[trunk[nodes]] < 0) | (donors[trunk[nodes]] != nodes)]
    points = np.indices(surface.shape).reshape(2, -1).T
    cut = np.zeros_like(height)
    channel = np.zeros_like(trunk, bool)
    for end in ends:
        chain = [trunk[end], end]
        while donors[chain[-1]] >= 0:
            chain.append(donors[chain[-1]])
        path = np.asarray(chain[::-1])
        length = np.linalg.norm(np.diff(points[path], axis=0), axis=1)
        if length.sum() < factor:
            continue
        distance = np.r_[0, np.cumsum(length / cells[path[:-1]] ** exponent)]
        profile = np.interp(distance, [0, distance[-1]], height[path[[0, -1]]])
        core = path[1:-1]
        channel[core] = True
        cut[core] = np.maximum(0, height[core] - profile[1:-1])
    return cut, channel


def banks(
    surface: np.ndarray,
    edges: np.ndarray,
    cells: np.ndarray,
    channel: np.ndarray,
    cut: np.ndarray,
    factor: int,
) -> np.ndarray:
    """Retreat only slopes draining directly to the selected reach, not across divides."""
    height = surface.ravel()
    root = np.arange(height.size)
    distance = np.zeros_like(height)
    points = np.indices(surface.shape).reshape(2, -1).T
    waiting = (edges >= 0) & (cells < factor**2)
    reached = channel.copy()
    result = cut.copy()
    for _ in range(factor):
        nodes = np.flatnonzero(waiting & reached[edges])
        if not len(nodes):
            break
        targets = edges[nodes]
        centers = root[targets]
        root[nodes] = centers
        step = np.linalg.norm(points[nodes] - points[targets], axis=1)
        distance[nodes] = distance[targets] + step
        radius = np.minimum(factor, np.sqrt(3) * np.cbrt(cells[centers] / 9))
        share = np.maximum(0, 1 - distance[nodes] / radius) ** 2
        result[nodes] = share * (height[nodes] - height[centers] + cut[centers])
        reached[nodes] = True
        waiting[nodes] = False
    return result


def restore_means(delta: np.ndarray, weights: np.ndarray, protected: np.ndarray) -> np.ndarray:
    target = np.zeros_like(parent_means(delta, weights))
    change = inherit_detail(target, delta, weights)
    change[protected] = 0
    free = parent_means(~protected, weights)
    error = parent_means(change, weights)
    correction = np.divide(error, free, out=np.zeros_like(error), where=free > 0)
    factor = weights.shape[1]
    change -= np.where(protected, 0, correction.repeat(factor, 0).repeat(factor, 1))
    return change


def shape_trunks(surface: np.ndarray, weights: np.ndarray, exponent: float) -> np.ndarray:
    factor = weights.shape[1]
    edges, cells, trunk, protected = descending(surface, factor)
    cut, channel = grade(surface, cells, trunk, factor, exponent)
    if not channel.any():
        return surface
    lowered = banks(surface, edges, cells, channel, cut, factor)
    return np.asarray(surface + restore_means(-lowered.reshape(surface.shape), weights, protected))
