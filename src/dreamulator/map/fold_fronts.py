"""Resolve finite shortening fronts within a local equal-area belt frame."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from itertools import batched, chain

import numpy as np
from scipy.spatial import cKDTree
from scipy.special import ndtr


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


def _taper(boundaries: np.ndarray, ends: np.ndarray) -> np.ndarray:
    phase = (boundaries - boundaries[0]) / (boundaries[-1] - boundaries[0])
    integral = phase - np.sin(2 * np.pi * phase) / (2 * np.pi)
    left, right = ends.astype(float)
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

    def project(index: int) -> tuple[np.ndarray, np.ndarray]:
        centre = centres[index]
        length = lengths[index]
        slots = np.asarray(tree.query_ball_point(centre, length / 2 + 8 * sigma), dtype=np.intp)
        relative = query[slots] - centre
        along = relative @ tangent[index]
        across = relative @ normals[index]
        width = sigma * (1 - np.sign(across) * polarity[index] / 3)
        count = int(np.ceil(length / pitch_km))
        boundaries = np.linspace(-length / 2, length / 2, count + 1)
        ends = boundaries[:, None] - along
        ends /= sigma
        ndtr(ends, out=ends)
        profile = _taper(boundaries, joined[index]) @ np.diff(ends, axis=0)
        return slots, profile * np.exp(-0.5 * (across / width) ** 2)

    selected = np.flatnonzero(keep).tolist()
    if workers <= 1 or len(selected) < 32:
        for slots, values in map(project, selected):
            signal[slots] += values
    else:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for batch in batched(selected, 4 * workers):
                for slots, values in pool.map(project, batch):
                    signal[slots] += values
    return FoldFronts(keep, scores, polarity, -0.5 * np.expm1(-signal))
