"""Group adjacent spherical regions by the cost of fitting one rigid rotation."""

from __future__ import annotations

import heapq
from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.optimize import linear_sum_assignment

from .plate_drift import _rotation_samples

if TYPE_CHECKING:
    from collections.abc import Callable

    from .plate_fan import PlateFan


@dataclass(frozen=True)
class RotationRegions:
    """A free partition, before assigning plate identities, area targets or slowdown."""

    labels: np.ndarray
    poles_cm_yr: np.ndarray
    area_sr: np.ndarray
    children: np.ndarray
    cost_increments: np.ndarray
    initial_error: float


def _moments(
    fan: PlateFan, velocity_cm_yr: Callable[[np.ndarray], np.ndarray]
) -> tuple[np.ndarray, np.ndarray, np.ndarray, float]:
    mesh = fan.material_mesh()
    points, weights, velocity = _rotation_samples(
        mesh.vertices[mesh.triangles], mesh.partition().area_sr, velocity_cm_yr
    )
    owner = np.repeat(mesh.plate, 3)
    inertia, torque = _normal_equations(points, weights, velocity, owner, len(fan.sites))
    poles = np.linalg.solve(inertia, torque[..., None])[..., 0]
    residual = np.cross(poles[owner], points) - velocity
    return inertia, torque, poles, float(weights @ np.sum(residual**2, axis=1))


def _normal_equations(
    points: np.ndarray, weights: np.ndarray, velocity: np.ndarray, owner: np.ndarray, count: int
) -> tuple[np.ndarray, np.ndarray]:
    inertia = np.zeros((count, 3, 3))
    torque = np.zeros((count, 3))
    cross = np.cross(points, velocity)
    projector = np.eye(3) - points[:, :, None] * points[:, None, :]
    np.add.at(inertia, owner, weights[:, None, None] * projector)
    np.add.at(torque, owner, weights[:, None] * cross)
    return inertia, torque


def _disjoint_bids(
    profit: np.ndarray, best: np.ndarray, left: np.ndarray, right: np.ndarray
) -> np.ndarray:
    """Bound small overlapping participant sets by the relaxed assignment profit."""
    chosen = np.empty(0, dtype=np.intp)
    maximum = 0.0
    pending = [profit]
    while pending:
        table = pending.pop()
        rows, columns = linear_sum_assignment(table, maximize=True)
        value = float(table[rows, columns].sum())
        if value <= maximum:
            continue
        valid = table[rows, columns] > 0
        rows, columns = rows[valid], columns[valid]
        conflicts = np.intersect1d(left[rows], right[columns])
        if not len(conflicts):
            maximum = value
            chosen = best[rows, columns]
            continue
        pending.append(np.where((left == conflicts[0])[:, None], 0, table))
        pending.append(np.where(right == conflicts[0], 0, table))
    return chosen


def select_rotation_exchanges(
    points: np.ndarray,
    area_sr: np.ndarray,
    velocity_cm_yr: np.ndarray,
    owners: np.ndarray,
    pairs: np.ndarray,
    transfers: list[np.ndarray],
) -> tuple[np.ndarray, np.ndarray]:
    """Choose disjoint feasible exchanges maximizing the joint rigid-fit improvement.

    Each trial swaps the owners of the listed quadrature samples within one pair.
    A plate may bid on either side but can win only once. Branching is exponential
    in the number of plates bidding on both sides; use small sets of initiators.
    The caller checks geometry and exact areas, not inferred from these samples.
    Returns trial indices and all gains in sr (cm/yr)². Keeping a plate costs zero.
    """
    size = len(points)
    if (
        points.shape != (size, 3)
        or velocity_cm_yr.shape != points.shape
        or not np.isfinite(velocity_cm_yr).all()
        or not np.allclose(np.linalg.norm(points, axis=1), 1.0, atol=1e-12, rtol=0)
        or area_sr.shape != (size,)
        or not np.all(np.isfinite(area_sr) & (area_sr > 0))
    ):
        raise ValueError("Expected finite unit positions, velocities and positive areas")
    if owners.shape != (size,) or owners.dtype.kind not in "iu" or size == 0:
        raise ValueError("Expected one plate index per sample")
    if pairs.shape != (len(transfers), 2) or pairs.dtype.kind not in "iu":
        raise ValueError("Expected one plate pair per transfer")
    if not len(pairs):
        return np.empty(0, dtype=np.intp), np.empty(0)
    if owners.min() < 0 or not np.isin(pairs, owners).all() or np.any(pairs[:, 0] == pairs[:, 1]):
        raise ValueError("Expected distinct source and partner plates with samples")
    labels, local = np.unique(pairs, return_inverse=True)
    local = local.reshape(pairs.shape)
    count = len(labels)
    active = np.isin(owners, labels)
    matrices, vectors = _normal_equations(
        points[active],
        area_sr[active],
        velocity_cm_yr[active],
        np.searchsorted(labels, owners[active]),
        count,
    )
    resolution = np.finfo(float).eps * area_sr.sum()
    if np.any(np.linalg.eigvalsh(matrices)[:, 0] <= resolution):
        raise ValueError("Insufficient rotation samples before exchange")
    poles = np.linalg.solve(matrices, vectors[..., None])[..., 0]
    explained = np.sum(poles * vectors, axis=1)
    gains = np.zeros(len(pairs))
    left, rows = np.unique(local[:, 0], return_inverse=True)
    right, columns = np.unique(local[:, 1], return_inverse=True)
    best = np.full((len(left), len(right)), -1, dtype=np.intp)
    profit = np.zeros(best.shape)
    for slot, (pair, sample) in enumerate(zip(local, transfers, strict=True)):
        if (
            sample.ndim != 1
            or sample.dtype.kind not in "iu"
            or len(np.unique(sample)) != len(sample)
        ):
            raise ValueError("Expected distinct sample indices")
        if not len(sample):
            continue
        if (
            sample.min() < 0
            or sample.max() >= size
            or not np.isin(owners[sample], pairs[slot]).all()
        ):
            raise ValueError("Transferred samples must belong to the nominated pair")
        side = (owners[sample] == pairs[slot, 1]).astype(np.intp)
        moved, torque = _normal_equations(
            points[sample], area_sr[sample], velocity_cm_yr[sample], side, 2
        )
        updated = matrices[pair] - moved + moved[::-1]
        target = vectors[pair] - torque + torque[::-1]
        if np.any(np.linalg.eigvalsh(updated)[:, 0] <= resolution):
            raise ValueError("Insufficient rotation samples after exchange")
        fitted = np.linalg.solve(updated, target[..., None])[..., 0]
        gains[slot] = np.sum(fitted * target) - explained[pair].sum()
        index = rows[slot], columns[slot]
        if gains[slot] > max(profit[index], 64 * np.finfo(float).eps * explained[pair].sum()):
            profit[index] = gains[slot]
            best[index] = slot
    return _disjoint_bids(profit, best, left, right), gains


def merge_rotation_regions(
    fan: PlateFan, velocity_cm_yr: Callable[[np.ndarray], np.ndarray], count: int
) -> RotationRegions:
    """Minimize each local increase in integrated squared velocity error, in sr (cm/yr)².

    The normal equations add under union. Evaluating the two displacements from
    their respective optima avoids subtracting nearly equal residual sums. Only
    edges with two common neighbours can contract in a simple spherical dual.
    Child identifiers are immutable: newly formed regions follow the input sites.
    """
    size = len(fan.sites)
    if not isinstance(count, (int, np.integer)) or not 4 <= count <= size:
        raise ValueError("Expected at least four plates and at most one per region")
    matrices, vectors, initial, error = _moments(fan, velocity_cm_yr)
    steps = size - int(count)
    capacity = size + steps
    inertia = np.empty((capacity, 3, 3))
    torque = np.empty((capacity, 3))
    poles = np.empty((capacity, 3))
    inertia[:size], torque[:size], poles[:size] = matrices, vectors, initial
    children = np.empty((steps, 2), dtype=np.intp)
    costs = np.empty(steps)
    adjacent = [set[int]() for _ in range(capacity)]
    for first, second in fan.owners.tolist():
        adjacent[first].add(second)
        adjacent[second].add(first)
    queue: list[tuple[float, int, int]] = []

    def offer(first: np.ndarray, second: np.ndarray) -> None:
        joint = inertia[first] + inertia[second]
        rhs = torque[first] + torque[second]
        common = np.linalg.solve(joint, rhs[..., None])[..., 0]
        increase = np.zeros(len(common))
        for nodes in (first, second):
            shift = common - poles[nodes]
            increase += np.einsum("ni,nij,nj->n", shift, inertia[nodes], shift)
        for item in zip(increase.tolist(), first.tolist(), second.tolist(), strict=True):
            heapq.heappush(queue, item)

    offer(*fan.owners.T)
    for step in range(steps):
        merged = size + step
        deferred = []
        while queue:
            cost, left, right = heapq.heappop(queue)
            if not adjacent[left] or not adjacent[right]:
                continue
            if len(adjacent[left] & adjacent[right]) == 2:
                break
            deferred.append((cost, left, right))
        else:
            raise ValueError("No contraction preserves the spherical dual")
        for item in deferred:
            heapq.heappush(queue, item)
        children[step] = left, right
        costs[step] = cost
        inertia[merged] = inertia[left] + inertia[right]
        torque[merged] = torque[left] + torque[right]
        poles[merged] = np.linalg.solve(inertia[merged], torque[merged])
        neighbours = (adjacent[left] | adjacent[right]) - {left, right}
        adjacent[merged] = neighbours
        for index in neighbours:
            adjacent[index].difference_update((left, right))
            adjacent[index].add(merged)
        adjacent[left].clear()
        adjacent[right].clear()
        offer(np.array(sorted(neighbours)), np.full(len(neighbours), merged))

    roots = [index for index, neighbours in enumerate(adjacent) if neighbours]
    labels = np.empty(capacity, dtype=np.intp)
    labels[roots] = np.arange(count)
    for step in reversed(range(steps)):
        labels[children[step]] = labels[size + step]
    areas = np.bincount(labels[:size], weights=fan.area_sr)
    return RotationRegions(labels[:size], poles[roots], areas, children, costs, error)
