"""Rigid initial placements of compound crust bodies against fixed shared contacts.

The squared positive score is a geometric preference, not energy or crust thickness.
Orientations and probe locations are discrete numerical search inputs. No rotation
represents elapsed geological time or changes the underlying contact geometry.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import ConvexHull

from .paleo_kinematics import rotation_matrices

if TYPE_CHECKING:
    from collections.abc import Callable

    from .spherical_terrain import SphericalCoastGeometry


@dataclass(frozen=True)
class TerranePlacement:
    """Rotations map source columns to the selected sites, in original body order."""

    site: np.ndarray
    transport: np.ndarray
    rotation: np.ndarray
    turn: np.ndarray
    marine_cost: np.ndarray
    total_cost: np.ndarray


@dataclass(frozen=True)
class AtlasCrossings:
    """Contact lengths inside the nucleus mask and the full crust, per trial rotation."""

    nucleus_km: np.ndarray
    continental_km: np.ndarray

    def select(self) -> int:
        """Prefer intact nuclei without increasing total land penetration over trial zero."""
        available = np.flatnonzero(self.continental_km <= self.continental_km[0])
        rank = np.lexsort((self.continental_km[available], self.nucleus_km[available]))
        return int(available[rank[0]])


def atlas_crossings(
    rotations: np.ndarray,
    samples_xyz: np.ndarray,
    length_km: np.ndarray,
    classify: Callable[[np.ndarray], tuple[np.ndarray, np.ndarray]],
) -> AtlasCrossings:
    """Rotate a complete material atlas relative to fixed weighted boundary samples.

    The classifier returns boolean nucleus and continental masks at source points.
    Trial matrices map source columns to the candidate world, preserving all
    original material adjacencies, including contacts between different groups.
    """
    trials = np.asarray(rotations, dtype=float)
    samples = _directions(samples_xyz)
    weights = np.asarray(length_km, dtype=float)
    if (
        trials.ndim != 3
        or trials.shape[1:] != (3, 3)
        or not len(trials)
        or not np.allclose(trials @ trials.swapaxes(1, 2), np.eye(3), atol=1e-12, rtol=0)
        or np.any(np.linalg.det(trials) < 0)
    ):
        raise ValueError("Expected proper trial rotations")
    if weights.shape != (len(samples),) or not np.all(np.isfinite(weights) & (weights > 0)):
        raise ValueError("Expected a positive finite length per boundary sample")
    lengths = np.empty((2, len(trials)))
    batch = max(1, 131072 // len(samples))
    for start in range(0, len(trials), batch):
        rows = slice(start, start + batch)
        local = (samples @ trials[rows]).reshape(-1, 3)
        nucleus, land = classify(local)
        for mask in (nucleus, land):
            if mask.shape != (len(local),) or mask.dtype != bool:
                raise ValueError("Expected boolean masks per material point")
        if np.any(nucleus & ~land):
            raise ValueError("A nucleus must be continental material")
        for index, mask in enumerate((nucleus, land)):
            lengths[index, rows] = np.sum(mask.reshape(-1, len(samples)) * weights, axis=1)
    return AtlasCrossings(*lengths)


def _directions(points: np.ndarray) -> np.ndarray:
    values = np.asarray(points, dtype=float)
    if values.ndim != 2 or values.shape[1:] != (3,) or not len(values):
        raise ValueError("Expected a nonempty array of unit vectors")
    if not np.all(abs(np.linalg.norm(values, axis=1) - 1) < 1e-10):
        raise ValueError("Expected finite unit vectors")
    return values


def interior_sites(contacts: SphericalCoastGeometry, probes_xyz: np.ndarray) -> np.ndarray:
    """Find discrete local clearance maxima over the spherical probe triangulation."""
    probes = _directions(probes_xyz)
    hull = ConvexHull(probes)
    if np.any(hull.equations[:, -1] >= 0):
        raise ValueError("Probes must enclose the centre of the sphere")
    distance = contacts.distance_km(probes)
    nearby = distance.copy()
    np.maximum.at(nearby, hull.simplices, distance[hull.simplices].max(axis=1)[:, None])
    return np.flatnonzero((distance == nearby) & (distance > 0))


def _transport(source: np.ndarray, target: np.ndarray) -> np.ndarray:
    axis = np.cross(source, target)
    sine = float(np.linalg.norm(axis))
    cosine = float(source @ target)
    if sine < 1e-14:
        if cosine > 0:
            return np.eye(3)
        axis = np.cross(source, np.eye(3)[np.argmin(abs(source))])
    axis /= np.linalg.norm(axis)
    return np.asarray(rotation_matrices(axis[None], np.arctan2(sine, cosine))[0])


def place_terranes(
    cores_xyz: np.ndarray,
    areas: np.ndarray,
    sites_xyz: np.ndarray,
    samples_xyz: np.ndarray,
    length_km: np.ndarray,
    marine: np.ndarray,
    score: Callable[[int, np.ndarray], np.ndarray],
    *,
    spacing: tuple[float, float, int],
    orientations: int,
) -> TerranePlacement:
    """Place largest bodies first, preferring clear marine axes, then low penetration.

    Lengths are quadrature weights at fixed contact samples. The source field
    must be positive inside each body. Costs use the original zero contour;
    the final union and its area-adjusted contour need an independent check.
    """
    cores, sites, points = map(_directions, (cores_xyz, sites_xyz, samples_xyz))
    weights = np.asarray(length_km, dtype=float)
    sizes = np.asarray(areas, dtype=float)
    ocean = np.asarray(marine)
    if weights.shape != (len(points),) or ocean.shape != weights.shape or ocean.dtype != bool:
        raise ValueError("Expected one length and marine flag per contact sample")
    if sizes.shape != (len(cores),) or not np.all(np.isfinite(sizes) & (sizes > 0)):
        raise ValueError("Expected one positive area per body")
    if not np.all(np.isfinite(weights) & (weights > 0)) or orientations < 1:
        raise ValueError("Invalid contact lengths or orientation count")
    separation, radius, limit = spacing
    if not 0 <= separation <= 180 or not 0 <= radius <= 180 or limit < 1:
        raise ValueError("Invalid nucleus spacing")
    chosen = np.full(len(cores), -1, dtype=np.intp)
    turns = np.empty_like(chosen)
    transports = np.empty((len(cores), 3, 3))
    rotations = np.empty_like(transports)
    costs = np.empty((len(cores), 2))
    phases = np.arange(orientations) * (2 * np.pi / orientations)
    measures = np.column_stack((weights * ocean, weights))
    for index in np.argsort(-sizes, kind="stable"):
        previous = chosen[chosen >= 0]
        dots = sites @ sites[previous].T
        available = (dots <= np.cos(np.deg2rad(separation))).all(axis=1)
        available[previous] = False
        if radius > 0:
            available &= (dots >= np.cos(np.deg2rad(radius))).sum(axis=1) < limit
        if not available.any():
            raise ValueError("No interior site satisfies the nucleus spacing policy")
        spin = rotation_matrices(phases[:, None] * cores[index], 1.0)
        best = (np.inf, np.inf, np.inf)
        for site in np.flatnonzero(available):
            movement = _transport(cores[index], sites[site])
            trial = movement @ spin
            total = np.zeros((orientations, 2))
            for start in range(0, len(points), 2048):
                block = slice(start, start + 2048)
                local = (points[block] @ trial).reshape(-1, 3)
                values = np.asarray(score(int(index), local), dtype=float)
                if values.shape != (len(local),) or not np.isfinite(values).all():
                    raise ValueError("Expected a finite score per query point")
                total += np.maximum(0, values.reshape(orientations, -1)) ** 2 @ measures[block]
            turn = np.lexsort((total[:, 1], total[:, 0]))[0]
            key = (total[turn, 0], total[turn, 1], -float(cores[index] @ sites[site]))
            if key < best:
                best = key
                chosen[index], turns[index] = site, turn
                costs[index] = total[turn]
                transports[index], rotations[index] = movement, trial[turn]
    return TerranePlacement(chosen, transports, rotations, turns, costs[:, 0], costs[:, 1])
