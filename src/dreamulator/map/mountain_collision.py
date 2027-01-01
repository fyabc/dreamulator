"""Conservative collision splays and relief exchange on connected high ground."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.ndimage import gaussian_filter1d
from scipy.sparse import csr_matrix
from scipy.spatial import cKDTree

from . import cube_grid
from ._material_relief import blur, smoothstep
from .orogen_profile import _ALONG_STRIKE_KM, _PRO_SLOPE_DEG, _REFERENCE_CRUST_KM

if TYPE_CHECKING:
    from collections.abc import Iterator

    from .orogen_surface import MountainSources

SPACING_KM = 60.0
LIMIT_M = 1000 * np.tan(np.radians(_PRO_SLOPE_DEG)) * _REFERENCE_CRUST_KM


@dataclass(frozen=True)
class Splay:
    centre: np.ndarray
    normal: np.ndarray
    reach: float
    offset: float


@dataclass(frozen=True)
class Plateau:
    points: np.ndarray
    area: np.ndarray
    mobility: np.ndarray


def _anchors(sources: MountainSources, rows: np.ndarray, radius: float) -> Iterator[Splay]:
    centres = sources.centre[rows]
    width = sources.extent_km[rows] - sources.toe_km[rows]
    spacing = SPACING_KM
    retained = sources.retained_km[rows]
    offset = np.minimum(retained, sources.plateau_km[rows] + sources.rear_km[rows] / 2)
    score = retained * (1 - sources.angular_spread[rows])
    tree = cKDTree(centres)
    for local in np.flatnonzero(offset > 2 * spacing):
        reach = width[local] / 2
        neighbours = np.array(tree.query_ball_point(centres[local], reach / radius))
        if local != neighbours[score[neighbours].argmax()]:
            continue
        centre = centres[local]
        weights = sources.length_km[rows[neighbours]] * retained[neighbours]
        normal = weights @ sources.normal[rows[neighbours]]
        normal -= centre * (normal @ centre)
        if normal @ sources.normal[rows[local]] <= 0:
            continue
        yield Splay(centre, normal / np.linalg.norm(normal), reach, offset[local])


def _allowance(
    points: np.ndarray,
    height: np.ndarray,
    area: np.ndarray,
    radius: float,
    anchors: list[Splay],
    tree: cKDTree,
) -> np.ndarray:
    sigma = _REFERENCE_CRUST_KM
    allowance = np.ones(len(points))
    for anchor in anchors:
        centre, normal = anchor.centre, anchor.normal
        reach, offset = anchor.reach, anchor.offset
        tangent = np.cross(normal, centre)
        along = np.linspace(-reach, reach, 1 + int(np.ceil(2 * reach / sigma)))
        across = np.arange(-2 * sigma, offset + 3 * sigma, sigma / 2)
        profile = centre * np.cos(along[:, None] / radius) + tangent * np.sin(
            along[:, None] / radius
        )
        angles = across[None, :, None] / radius
        queries = profile[:, None, :] * np.cos(angles) + normal * np.sin(angles)
        pairs = cKDTree(queries.reshape(-1, 3)).sparse_distance_matrix(
            tree, 3 * sigma / radius, output_type="ndarray"
        )
        weights = area[pairs["j"]] * np.exp(-0.5 * (pairs["v"] * radius / sigma) ** 2)
        count = len(along) * len(across)
        density = np.bincount(pairs["i"], weights, minlength=count)
        mass = np.bincount(pairs["i"], weights * height[pairs["j"]], minlength=count)
        curves = (mass / np.maximum(density, np.pi * sigma**2)).reshape(len(along), -1)
        left = np.maximum.accumulate(curves, axis=1)
        right = np.maximum.accumulate(curves[:, ::-1], axis=1)[:, ::-1]
        depth = (np.minimum(left, right) - curves).max(axis=1)
        filled = smoothstep(depth / LIMIT_M)
        coverage = gaussian_filter1d(filled, SPACING_KM / np.diff(along)[0])
        near = np.asarray(tree.query_ball_point(centre, (reach + 1.5 * offset) / radius), dtype=int)
        distance = radius * np.arctan2(points[near] @ tangent, points[near] @ centre)
        inland = radius * np.arcsin(np.clip(points[near] @ normal, -1, 1))
        taper = smoothstep((reach - abs(distance)) / SPACING_KM)
        taper *= smoothstep((offset - abs(inland - offset / 2)) / (offset / 2))
        allowance[near] = np.minimum(
            allowance[near], 1 - taper * np.interp(distance, along, coverage)
        )
    return allowance


def splay_field(
    sources: MountainSources,
    rows: np.ndarray,
    points: np.ndarray,
    radius: float,
    height: np.ndarray,
    area: np.ndarray,
) -> np.ndarray | None:
    anchors = list(_anchors(sources, rows, radius))
    if not anchors:
        return None
    tree = cKDTree(points)
    field = np.zeros(len(points))
    for anchor in anchors:
        centre, normal = anchor.centre, anchor.normal
        reach, offset = anchor.reach, anchor.offset
        near = np.array(tree.query_ball_point(centre, (reach + 1.5 * offset) / radius), dtype=int)
        if not len(near):
            continue
        sites = points[near]
        along = radius * np.arctan2(sites @ np.cross(normal, centre), sites @ centre)
        across = radius * np.arcsin(np.clip(sites @ normal, -1, 1))
        taper = np.maximum(0, 1 - (along / reach) ** 2)
        axis = offset * np.sqrt(taper)
        sigma = offset / 4
        crest = np.exp(-0.5 * ((across - axis) / sigma) ** 2)
        trough = np.exp(-0.5 * ((across - axis / 2) / sigma) ** 2)
        field[near] += taper * (crest - trough)
    return np.asarray(
        np.clip(field, -1, 1) * _allowance(points, height, area, radius, anchors, tree)
    )


def transfer(
    group: np.ndarray,
    index: np.ndarray,
    area: np.ndarray,
    load: np.ndarray,
    room: np.ndarray,
    change: np.ndarray,
    signal: np.ndarray,
) -> np.ndarray:
    """Match the volume removed and received independently for each contiguous section."""
    starts = np.r_[0, np.flatnonzero(np.diff(group)) + 1]
    counts = np.diff(np.r_[starts, len(group)])
    available = room[index]
    capacity = load * available / np.maximum(1 - available, 1e-12) - np.maximum(change, 0)
    credit = np.clip(capacity, 0, load) * np.maximum(signal[index], 0)
    debit = np.maximum(load + change, 0) * np.maximum(-signal[index], 0)
    weights = area[index]
    intake = np.add.reduceat(credit * weights, starts)
    supply = np.add.reduceat(debit * weights, starts)
    moved = np.minimum(intake, supply)
    credit *= np.repeat(moved / np.maximum(intake, 1e-30), counts)
    debit *= np.repeat(moved / np.maximum(supply, 1e-30), counts)
    return np.asarray(credit - debit)


def footprint(
    sources: MountainSources,
    group: np.ndarray,
    index: np.ndarray,
    points: np.ndarray,
    load: np.ndarray,
    radius: float,
) -> np.ndarray:
    reach = _ALONG_STRIKE_KM
    widths = smoothstep(sources.plateau_km / reach)
    selected = np.flatnonzero(widths[group] > 0)
    rows = group[selected]
    sites = index[selected]
    across = radius * np.arcsin(
        np.clip(np.einsum("ij,ij->i", points[sites], sources.normal[rows]), -1, 1)
    )
    rise = (across - sources.toe_km[rows]) / sources.front_km[rows]
    fall = (sources.extent_km[rows] - across) / sources.rear_km[rows]
    support = widths[rows] * smoothstep(3 * (np.minimum(rise, fall) - 0.5))
    numerator = np.bincount(sites, weights=load[selected] * support, minlength=len(points))
    return np.asarray(numerator / np.maximum(np.bincount(index, weights=load), 1e-12))


def _reservoirs(points: np.ndarray, radius: float) -> csr_matrix:
    reach = _ALONG_STRIKE_KM
    size = max(1, round(np.pi * radius / reach))
    anchors = cube_grid.pixel_directions(np.arange(6 * size**2), size)
    pairs = cKDTree(points).sparse_distance_matrix(
        cKDTree(anchors), reach / radius, output_type="ndarray"
    )
    weight = (1 - (pairs["v"] * radius / reach) ** 2) ** 2
    weight /= np.bincount(pairs["i"], weights=weight)[pairs["i"]]
    return csr_matrix((weight, (pairs["i"], pairs["j"])), shape=(len(points), len(anchors)))


def settle(
    codes: np.ndarray,
    domains: list[Plateau],
    radius: float,
    offset: float,
    step: float,
    strength: float,
    workers: int,
) -> float:
    """Balance only long wavelengths, excluding the low foot of each plateau."""
    if not domains:
        return 0.0
    pitch = radius * np.sqrt(2 * np.pi / 3) / codes.shape[1]
    positive = codes * step + offset
    np.maximum(positive, 0, out=positive)
    pressure = blur(positive, SPACING_KM / 3 / pitch, workers=workers)
    del positive
    moved = 0.0
    for domain in domains:
        points, area = domain.points, domain.area
        ids = cube_grid.cell_index(points, codes.shape[1])
        original = codes.flat[ids].astype(float) * step + offset
        mobility = domain.mobility * smoothstep(original / LIMIT_M)
        shares = _reservoirs(points, radius)
        level = pressure.flat[ids].astype(float)
        target = _target(shares, area * mobility, level)
        mobility *= smoothstep(2 * (level / np.maximum(target, LIMIT_M)) - 1)
        target = _target(shares, area * mobility, level)
        change = np.clip(
            strength * mobility * (target - level),
            -np.maximum(0, original - step),
            (65535 - codes.flat[ids]) * step,
        )
        credit = np.maximum(change, 0) @ area
        debit = np.maximum(-change, 0) @ area
        change[change > 0] *= min(credit, debit) / max(credit, 1e-20)
        change[change < 0] *= min(credit, debit) / max(debit, 1e-20)
        codes.flat[ids] = codes.flat[ids] + np.rint(change / step)
        moved += min(credit, debit) / 1000
    return float(moved)


def _target(shares: csr_matrix, weights: np.ndarray, level: np.ndarray) -> np.ndarray:
    coverage = shares.T @ weights
    mean = (shares.T @ (weights * level)) / np.maximum(coverage, 1e-20)
    return np.asarray(shares @ mean)
