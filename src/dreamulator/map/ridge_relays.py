"""Resolve synthetic spreading axes and transforms without changing plate area or flux."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from .circle_contact import circle_contact, sample_circle
from .opening_strip import _integral
from .plate_transport import _unit
from .ridge_lengths import MAX_TRANSFORM_KM, PROFILE_STEP_KM, RIDGE_LENGTHS_KM
from .tectonic_contacts import ContactKind

if TYPE_CHECKING:
    from collections.abc import Iterator

    from .tectonic_contacts import ContactRegister
    from .tectonic_initialization import InitialTectonics


@dataclass(frozen=True)
class RidgeRelays:
    """Each selected group replaces its parent edges by ridge, transform, ridge in order."""

    edge_chain: np.ndarray
    edge_relay: np.ndarray
    sides: np.ndarray
    arcs_xyz: np.ndarray
    axes_xyz: np.ndarray
    length_km: np.ndarray
    opening_km2_myr: np.ndarray
    sliding_cm_yr: np.ndarray


def _chains(
    state: InitialTectonics, contacts: ContactRegister
) -> Iterator[tuple[np.ndarray, np.ndarray, np.ndarray]]:
    """Orient complete marine opening edges by relative polar latitude, stopping at junctions."""
    stable = (contacts.crust_pair(0) == 0) & (contacts.crust_pair(1) == 0)
    eligible = stable & (contacts.closing_cm_yr < 0)
    ends = contacts.edge_vertices.copy()
    complete = np.bincount(contacts.parent_edge, weights=~eligible, minlength=len(ends)) == 0
    degree = np.bincount(ends.ravel())
    points = state.outlines.vertices
    pairs = np.sort(contacts.edge_plates, axis=1)
    relative = state.omega_rad_yr[pairs[:, 0]] - state.omega_rad_yr[pairs[:, 1]]
    reverse = np.sum((points[ends[:, 1]] - points[ends[:, 0]]) * relative, axis=1) < 0
    ends[reverse] = ends[reverse, ::-1]
    active = np.flatnonzero(complete)
    forward = {ends[idx, 0]: idx for idx in active if degree[ends[idx, 0]] == 2}
    inward = {ends[idx, 1] for idx in active if degree[ends[idx, 1]] == 2}
    visited = np.zeros(len(ends), dtype=bool)
    for start in active:
        if ends[start, 0] in inward:
            continue
        path = [start]
        while ends[path[-1], 1] in forward:
            path.append(forward[ends[path[-1], 1]])
        ids = np.array(path)
        if visited[ids].any() or not (pairs[ids] == pairs[start]).all():
            raise ArithmeticError("Inconsistent spreading chain topology")
        visited[ids] = True
        yield ids, points[np.r_[ends[ids, 0], ends[ids[-1], 1]]], relative[start]
    if not np.array_equal(visited, complete):
        raise ArithmeticError("Spreading chain must have a strictly monotone polar coordinate")


def _groups(
    ids: np.ndarray, points: np.ndarray, omega: np.ndarray, radius_km: float, draw: np.ndarray
) -> Iterator[tuple[np.ndarray, np.ndarray]]:
    station = radius_km * np.arcsin(np.clip(points @ _unit(omega), -1, 1))
    start = 0
    while start < len(ids):
        rate = np.linalg.norm(np.cross(omega, points[start])) * radius_km * 1e5
        prior = RIDGE_LENGTHS_KM[int(rate > 5) + int(rate >= 9)]
        target = station[start] + prior[int(draw[ids[start]] * len(prior))]
        stop = start + 1 + int(np.argmin(abs(station[start + 1 :] - target)))
        yield ids[start:stop], points[start : stop + 1]
        start = stop


def _relay(
    points: np.ndarray, pole: np.ndarray, radius_km: float, resolution_km: float
) -> tuple[np.ndarray, np.ndarray] | None:
    """Match the longitude integral in equal-area coordinates to find the transform latitude."""
    levels = points @ pole
    if np.any(abs(levels) >= 1) or np.any(np.diff(levels) <= 0):
        return None
    horizontal = _unit(points - levels[:, None] * pole)
    longitude = np.arctan2(horizontal @ np.cross(pole, horizontal[0]), horizontal @ horizontal[0])
    span = longitude[-1] - longitude[0]
    if abs(span) * radius_km < resolution_km or np.ptp(longitude) >= np.pi:
        return None
    angles = np.column_stack((longitude[:-1], longitude[1:]))
    integral = _integral(levels[:-1], levels[1:], angles).sum()
    level = levels[-1] - (integral - longitude[0] * np.ptp(levels)) / span
    if not levels[0] < level < levels[-1]:
        return None
    reach = radius_km * np.diff(np.arcsin([levels[0], level, levels[-1]]))
    offset = abs(span) * radius_km * np.sqrt(1 - level**2)
    if reach.min() < resolution_km or not resolution_km <= offset <= MAX_TRANSFORM_KM:
        return None
    joints = np.sqrt(1 - level**2) * horizontal[[0, -1]] + level * pole
    corners = np.vstack((points[0], joints, points[-1]))
    arcs = np.stack((corners[:-1], corners[1:]), axis=1)
    axes = _unit(np.cross(arcs[:, 0], arcs[:, 1]))
    axes[1] = pole * np.sign(span)
    return arcs, axes


def _stations(
    arcs: np.ndarray, axes: np.ndarray, length: np.ndarray, spacing_km: float
) -> tuple[np.ndarray, np.ndarray]:
    counts = np.maximum(1, np.ceil(length / spacing_km).astype(int))
    samples, parents = [], []
    for count in np.unique(counts):
        ids = np.flatnonzero(counts == count)
        fractions = (np.arange(count) + 0.5) / count
        samples.append(sample_circle(arcs[ids], axes[ids], fractions).reshape(-1, 3))
        parents.append(np.repeat(ids, count))
    return np.vstack(samples), np.concatenate(parents)


def _clearance(
    state: InitialTectonics,
    contacts: ContactRegister,
    radius_km: float,
    owner: np.ndarray,
    points: np.ndarray,
    slot: np.ndarray,
    count: int,
) -> np.ndarray:
    ends = contacts.edge_vertices
    original = state.outlines.vertices[ends]
    axes = _unit(np.cross(original[:, 0], original[:, 1]))
    length = 2 * radius_km * np.arcsin(np.linalg.norm(original[:, 0] - original[:, 1], axis=1) / 2)
    spacing = contacts.probe_km[0]
    samples, edge = _stations(original, axes, length, spacing)
    allowed = np.zeros((count, len(state.outlines.vertices)), bool)
    selected = owner >= 0
    allowed[owner[selected, None], ends[selected]] = True
    tree = cKDTree(points)
    reach = 1.01 * spacing / radius_km
    hits = tree.sparse_distance_matrix(cKDTree(samples), reach, output_type="coo_matrix")
    rows, other = slot[hits.row], edge[hits.col]
    conflict = ~allowed[rows[:, None], ends[other]].any(axis=1)
    blocked = np.bincount(rows[conflict], minlength=count) > 0
    left, right = slot[tree.query_pairs(reach, output_type="ndarray")].T
    pairs = np.unique(np.column_stack((left[left != right], right[left != right])), axis=0)
    common = (allowed[pairs[:, 0]] & allowed[pairs[:, 1]]).any(axis=1)
    blocked[pairs[~common]] = True
    return blocked


def _screen(
    state: InitialTectonics,
    contacts: ContactRegister,
    radius_km: float,
    owner: np.ndarray,
    pairs: np.ndarray,
    arcs: np.ndarray,
    axes: np.ndarray,
    length: np.ndarray,
) -> np.ndarray:
    """Require marine crust on both flanks and clearance from foreign contacts."""
    direction = axes.reshape(-1, 3)
    points, index = _stations(
        arcs.reshape(-1, 2, 3), direction, length.ravel(), contacts.probe_km[0]
    )
    slot = index // 3
    blocked = _clearance(state, contacts, radius_km, owner, points, slot, len(pairs))
    normals = _unit(direction[index] - (direction[index] * points).sum(axis=1)[:, None] * points)
    offsets = contacts.probe_km[[0, 1, 3]]
    phase = np.r_[-offsets[::-1], offsets][None, :, None] / radius_km
    probes = points[:, None] * np.cos(phase) + normals[:, None] * np.sin(phase)
    samples = probes.reshape(-1, 3)
    hosts = state.atlas.plates_at(samples).reshape(len(points), -1)
    foreign = ~(hosts[:, :, None] == pairs[slot, None]).any(axis=2)
    land = state.atlas.sources_at(samples).reshape(len(points), -1) > 0
    np.logical_or.at(blocked, slot, (foreign | land).any(axis=1))
    return ~blocked


def ridge_relays(
    state: InitialTectonics, contacts: ContactRegister, *, seed: int, radius_km: float
) -> RidgeRelays:
    """Build synthetic present-day relays, not a time-integrated plate reconstruction."""
    count = len(contacts.edge_vertices)
    draw = np.random.default_rng([seed, 0x52494447]).random(count)
    resolution = max(contacts.probe_km[1] * 2, PROFILE_STEP_KM)
    chain = np.full(count, -1, dtype=np.int32)
    owner = np.full(count, -1, dtype=np.int32)
    non_ridge = np.bincount(
        contacts.parent_edge, weights=contacts.kind != ContactKind.RIDGE, minlength=count
    )
    candidates: list[tuple[np.ndarray, np.ndarray]] = []
    parents = []
    for number, (ids, points, omega) in enumerate(_chains(state, contacts)):
        chain[ids] = number
        for edges, path in _groups(ids, points, omega, radius_km, draw):
            if non_ridge[edges].any():
                continue
            candidate = _relay(path, _unit(omega), radius_km, resolution)
            if candidate is not None:
                owner[edges] = len(candidates)
                candidates.append(candidate)
                parents.append(edges[0])
    if not candidates:
        empty = np.empty((0, 3))
        return RidgeRelays(
            chain,
            owner,
            np.empty((0, 2), int),
            np.empty((0, 3, 2, 3)),
            np.empty((0, 3, 3)),
            empty,
            empty,
            empty,
        )
    arcs, axes = map(np.asarray, zip(*candidates, strict=True))
    pairs = np.sort(contacts.edge_plates[parents], axis=1)
    omega = state.omega_rad_yr[pairs[:, 0]] - state.omega_rad_yr[pairs[:, 1]]
    motion = circle_contact(
        arcs.reshape(-1, 2, 3),
        axes.reshape(-1, 3),
        np.repeat(omega, 3, axis=0),
        radius_km=radius_km,
    )
    length = motion.length_km.reshape(-1, 3)
    opening = motion.flux.opening_km2_myr.reshape(-1, 3)
    sliding = motion.flux.sliding_cm_yr.reshape(-1, 3)
    rows = owner[contacts.parent_edge]
    original = np.bincount(rows + 1, weights=-contacts.closing_cm_yr * contacts.length_km * 10)[1:]
    if not np.allclose(original, opening.sum(axis=1), rtol=2e-10, atol=1e-6):
        raise ArithmeticError("A ridge relay changed the opening budget")
    if np.any(opening[:, 1] > 1e-6) or np.any(motion.flux.closing_km2_myr > 1e-6):
        raise ArithmeticError("Expected a conservative transform between opening ridges")
    keep = _screen(state, contacts, radius_km, owner, pairs, arcs, axes, length)
    mapping = np.full(len(keep) + 1, -1, dtype=np.int32)
    mapping[np.flatnonzero(keep)] = np.arange(keep.sum())
    return RidgeRelays(
        chain,
        mapping[owner],
        pairs[keep],
        arcs[keep],
        axes[keep],
        length[keep],
        opening[keep],
        sliding[keep],
    )
