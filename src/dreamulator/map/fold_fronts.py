"""Resolve finite shortening fronts within a local equal-area belt frame."""

from __future__ import annotations

import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from itertools import batched, chain
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree
from scipy.special import ndtr

from ._kernel_runtime import njit

if TYPE_CHECKING:
    from collections.abc import Callable

_BLOCK = 32


def _bounds(points: np.ndarray) -> np.ndarray:
    """Combine consecutive points or bounding boxes into lower and upper coordinate pairs."""
    starts = np.arange(0, len(points), _BLOCK)
    return np.column_stack(
        (np.minimum.reduceat(points[:, :2], starts), np.maximum.reduceat(points[:, -2:], starts))
    )


@njit(cache=True, nogil=True)
def _outside(box: np.ndarray, centre: np.ndarray, radius: float) -> bool:
    return bool(
        box[0] - centre[0] > radius
        or box[1] - centre[1] > radius
        or centre[0] - box[2] > radius
        or centre[1] - box[3] > radius
    )


@njit(cache=True, nogil=True)
def _disk(
    points: np.ndarray,
    order: np.ndarray,
    blocks: np.ndarray,
    groups: np.ndarray,
    centre: np.ndarray,
    radius: float,
) -> np.ndarray:
    """Visit contiguous spans in the tree's unsorted query order, without boxing pixel IDs."""
    candidates = np.empty(len(blocks), dtype=np.intp)
    count = 0
    for group in range(len(groups)):
        if _outside(groups[group], centre, radius):
            continue
        for block in range(group * _BLOCK, min((group + 1) * _BLOCK, len(blocks))):
            if not _outside(blocks[block], centre, radius):
                candidates[count] = block
                count += 1
    slots = np.empty(count * _BLOCK, dtype=np.intp)
    used = 0
    for block in candidates[:count]:
        for index in range(block * _BLOCK, min((block + 1) * _BLOCK, len(points))):
            horizontal = points[index, 0] - centre[0]
            vertical = points[index, 1] - centre[1]
            if horizontal**2 + vertical**2 <= radius**2:
                slots[used] = order[index]
                used += 1
    return slots[:used]


def _profile_neighbours(tree: cKDTree) -> Callable[[np.ndarray, float], np.ndarray]:
    if sys.platform == "emscripten" or tree.n <= _BLOCK:
        return lambda centre, radius: np.asarray(
            tree.query_ball_point(centre, radius), dtype=np.intp
        )
    order = tree.indices
    points = tree.data[order]
    blocks = _bounds(points)
    groups = _bounds(blocks)
    return lambda centre, radius: _disk(points, order, blocks, groups, centre, radius)


def rank_exchange(volume: np.ndarray, score: np.ndarray) -> np.ndarray:
    """Exchange a bounded share of each load with stronger or weaker peers, ignoring ties."""
    total = volume.sum()
    if total == 0 or len(score) < 2 or score.min() == score.max():
        return np.zeros_like(volume)
    order = np.argsort(score, kind="stable")
    starts = np.r_[0, np.flatnonzero(np.diff(score[order])) + 1]
    mass = np.add.reduceat(volume[order], starts)
    weaker = np.r_[0, np.cumsum(mass[:-1])]
    stronger = np.r_[np.cumsum(mass[:0:-1])[::-1], 0]
    fractions = (weaker - stronger) / (2 * total)
    result = np.empty_like(volume)
    result[order] = volume[order] * np.repeat(fractions, np.diff(np.r_[starts, len(order)]))
    return result


def fold_exchange(
    volume: np.ndarray, available: np.ndarray, factor: np.ndarray, contrast: np.ndarray
) -> np.ndarray:
    """Move only the available shortening of one source, with no net new uplift."""
    movable = volume * available
    concentrated = movable + 2 * rank_exchange(movable, contrast)
    return rank_exchange(concentrated, factor)


def _select(
    edges: np.ndarray, centres: np.ndarray, scores: np.ndarray, spacing_km: float
) -> np.ndarray:
    keep = scores > 0
    first, last = cKDTree(centres).query_pairs(spacing_km, output_type="ndarray").T
    separate = (edges[first, :, None] != edges[last, None, :]).all(axis=(1, 2))
    losers = np.where(scores[first] >= scores[last], last, first)
    keep[losers[separate]] = False
    return keep


def _extend(
    edges: np.ndarray, tangent: np.ndarray, scores: np.ndarray, keep: np.ndarray
) -> np.ndarray:
    degree = np.bincount(edges[keep].ravel(), minlength=int(edges.max()) + 1)
    forward = np.zeros((len(degree), 2))
    forward[edges[keep, 0]] = -tangent[keep]
    forward[edges[keep, 1]] = tangent[keep]
    alignment = np.sum(forward[edges] * tangent[:, None], axis=2) * [1, -1]
    ends = degree[edges] == 1
    eligible = (scores > 0) & ~keep & ends.any(axis=1)
    eligible &= ((degree[edges] == 0) | (ends & (alignment > np.sqrt(0.5)))).all(axis=1)
    proposals, side = np.nonzero(eligible[:, None] & ends)
    pressure = scores[proposals] * alignment[proposals, side] ** 2
    vertices = edges[proposals, side]
    order = np.lexsort((proposals, -pressure, vertices))
    first = np.unique(vertices[order], return_index=True)[1]
    votes = np.bincount(proposals[order[first]], minlength=len(edges))
    return np.asarray(keep | (eligible & (votes == ends.sum(axis=1))))


def joined_ends(
    edges: np.ndarray,
    tangent: np.ndarray,
    keep: np.ndarray,
    scores: np.ndarray,
    resistance: np.ndarray,
) -> np.ndarray:
    """Join only mutually preferred continuations overcoming the same nodal resistance."""
    ends = np.zeros(edges.shape, dtype=bool)
    index, side = np.nonzero(np.broadcast_to(keep[:, None], edges.shape))
    if not len(index):
        return ends
    nodes = edges[index, side]
    order = np.argsort(nodes, kind="stable")
    for group in np.split(order, np.flatnonzero(np.diff(nodes[order])) + 1):
        if len(group) < 2:
            continue
        active = index[group]
        tip = side[group]
        directions = tangent[active] * (1 - 2 * tip[:, None])
        pressure = scores[active]
        ratio = np.minimum.outer(pressure, pressure) / np.maximum.outer(pressure, pressure)
        compatibility = np.clip(-(directions @ directions.T), 0, 1) ** 2 * ratio
        matches = compatibility == compatibility.max(axis=1, keepdims=True)
        matches &= matches.sum(axis=1, keepdims=True) == 1
        mutual = matches & matches.T & (compatibility > resistance[nodes[group[0]]])
        ends[active, tip] = mutual.any(axis=1)
    return ends


def _profiles(
    lengths: np.ndarray, joined: np.ndarray, pitch_km: float
) -> tuple[list[np.ndarray], list[np.ndarray]]:
    """Evaluate equal-size front profiles together, retaining each line's own endpoints."""
    counts = np.ceil(lengths / pitch_km).astype(np.intp)
    boundaries = [np.empty(0)] * len(counts)
    tapers = [np.empty(0)] * len(counts)
    for count in np.unique(counts):
        indices = np.flatnonzero(counts == count)
        half = lengths[indices] / 2
        samples = np.ascontiguousarray(np.linspace(-half, half, count + 1, axis=1))
        weights = _taper(samples, joined[indices])
        for index, row, weight in zip(indices, samples, weights, strict=True):
            boundaries[index] = row
            tapers[index] = weight
    return boundaries, tapers


def _taper(boundaries: np.ndarray, ends: np.ndarray) -> np.ndarray:
    phase = (boundaries - boundaries[:, :1]) / (boundaries[:, -1:] - boundaries[:, :1])
    integral = phase - np.sin(2 * np.pi * phase) / (2 * np.pi)
    left, right = np.split(ends.astype(float), 2, axis=1)
    mean = (left + right) / 2
    tilt = (left - right) / 2
    integral = (1 - mean) * integral + mean * phase + tilt * np.sin(np.pi * phase) / np.pi
    return np.asarray(np.diff(integral) / np.diff(phase))


@dataclass(frozen=True)
class FoldFronts:
    selected: np.ndarray
    pressure: np.ndarray
    polarity: np.ndarray
    factor: np.ndarray


def shortening_fronts(
    vertices: np.ndarray,
    edges: np.ndarray,
    resistance: np.ndarray,
    *,
    query: np.ndarray,
    amount: np.ndarray,
    moment: np.ndarray,
    facing: np.ndarray,
    spacing_km: float,
    pitch_km: float,
    workers: int = 1,
) -> FoldFronts:
    """Project the local double-angle compression moment onto candidate fold normals.

    The asymmetric widths and end tapers are synthetic sub-belt geometry. The factor
    ranks receivers only; the caller exchanges volume separately within each source.
    """
    scores = np.zeros(len(edges))
    polarity = np.zeros_like(scores)
    signal = np.zeros(len(query))
    if not len(edges) or not len(query):
        return FoldFronts(scores > 0, scores, polarity, signal)
    lines = vertices[edges]
    centres = lines.mean(axis=1)
    vectors = lines[:, 1] - lines[:, 0]
    lengths = np.linalg.norm(vectors, axis=1)
    tangent = vectors / lengths[:, None]
    normals = np.column_stack([-tangent[:, 1], tangent[:, 0]])
    tree = cKDTree(query)
    radius = spacing_km / 2
    neighborhoods = chain.from_iterable(
        tree.query_ball_point(centres[start : start + 1024], radius, return_sorted=False)
        for start in range(0, len(centres), 1024)
    )
    for index, neighbours in enumerate(neighborhoods):
        if not neighbours:
            continue
        slots = np.asarray(neighbours, dtype=np.intp)
        weight = amount[slots]
        tensor = weight @ moment[slots]
        normal = normals[index]
        axis = np.array([normal[0] ** 2 - normal[1] ** 2, 2 * normal[0] * normal[1]])
        contrast = tensor @ axis
        if contrast <= 0:
            continue
        total = weight.sum()
        scores[index] = (total + contrast) / (2 * np.pi * radius**2)
        polarity[index] = (weight @ facing[slots]) @ normal / total
    keep = _extend(edges, tangent, scores, _select(edges, centres, scores, spacing_km))
    joined = joined_ends(edges, tangent, keep, scores, resistance)
    sigma = spacing_km / 4

    selected = np.flatnonzero(keep)
    if not len(selected):
        return FoldFronts(keep, scores, polarity, signal)
    nearby = _profile_neighbours(tree)
    boundaries, tapers = _profiles(lengths[selected], joined[selected], pitch_km)

    def project(position: int) -> tuple[np.ndarray, np.ndarray]:
        index = selected[position]
        centre = centres[index]
        length = lengths[index]
        slots = nearby(centre, length / 2 + 8 * sigma)
        relative = query[slots] - centre
        along = relative @ tangent[index]
        across = relative @ normals[index]
        width = sigma * (1 - np.sign(across) * polarity[index] / 3)
        ends = boundaries[position][:, None] - along
        ends /= sigma
        ndtr(ends, out=ends)
        profile = tapers[position] @ np.diff(ends, axis=0)
        return slots, profile * np.exp(-0.5 * (across / width) ** 2)

    positions = range(len(selected))
    if workers <= 1 or len(selected) < 32:
        for slots, values in map(project, positions):
            signal[slots] += values
    else:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for batch in batched(positions, 8 * workers):
                for slots, values in pool.map(project, batch):
                    signal[slots] += values
    return FoldFronts(keep, scores, polarity, -0.5 * np.expm1(-signal))
