"""Recover a fixed-end, equal-area plate contact inside its two adjacent rings."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.optimize import brentq

from .plate_rings import _check_simple, _crossing_edges, _projection
from .plate_transport import _unit


class ContactObstructionError(ArithmeticError):
    """The proposed bend could not fit between the two existing return paths."""


@dataclass(frozen=True)
class ContactRepair:
    points: np.ndarray
    conflicts: np.ndarray
    retained: np.ndarray
    iterations: int


def _strip_area(points: np.ndarray) -> float:
    """Signed solid angle enclosed by the polyline and its closing minor arc."""
    anchor = points[0]
    first, last = points[1:-1], points[2:]
    above = np.cross(first - anchor, last - anchor) @ anchor
    below = np.einsum("ij,ij->i", first + anchor, last + anchor)
    return float(2 * np.arctan2(above, below).sum())


def _intersections(path: np.ndarray, sides: tuple[np.ndarray, np.ndarray]) -> np.ndarray:
    conflict = np.zeros(len(path), dtype=bool)
    for side in sides:
        ring = np.vstack((path, side[1:-1]))
        for pair in _crossing_edges(_projection(ring)):
            for edge in pair:
                if edge < len(path) - 1:
                    conflict[edge : edge + 2] = True
    conflict[[0, -1]] = False
    return conflict


def _retract(original: np.ndarray, base: np.ndarray, fraction: np.ndarray) -> np.ndarray:
    points = original.copy()
    changed = fraction < 1
    points[changed] = _unit(
        base[changed] + fraction[changed, None] * (original[changed] - base[changed])
    )
    return points


def _taper(fraction: np.ndarray, limits: np.ndarray) -> np.ndarray:
    """Largest minorant with bounded differences, in both directions along the path."""
    result = fraction.copy()
    for values, steps in ((result, limits), (result[::-1], limits[::-1])):
        for index, step in enumerate(steps):
            values[index + 1] = min(values[index + 1], values[index] + step)
    result[[0, -1]] = 1
    return result


def _compensate(
    original: np.ndarray,
    base: np.ndarray,
    fraction: np.ndarray,
    blocked: np.ndarray,
    distance: np.ndarray,
    limits: np.ndarray,
) -> np.ndarray:
    """Remove surplus on the opposite flank using the nearest available offsets first."""
    remainder = _strip_area(_retract(original, base, fraction))
    if abs(remainder) < 1e-14:
        return fraction
    normal = _unit(np.cross(original[0], original[-1]))
    surplus = (original @ normal) * np.sign(remainder) < -128 * np.finfo(float).eps
    surplus[[0, -1]] = False
    stops = distance[blocked]
    index = np.searchsorted(stops, distance)
    nearest = np.minimum(
        abs(distance - stops[np.maximum(0, index - 1)]),
        abs(distance - stops[np.minimum(len(stops) - 1, index)]),
    )
    available = np.flatnonzero(surplus & (fraction > 0))
    order = available[np.argsort(nearest[available])]
    for count in range(len(order).bit_length()):
        limit = nearest[order[min(2 ** (count + 1), len(order)) - 1]]
        group = surplus & (nearest <= limit + 1e-13)
        reduced = fraction.copy()
        reduced[group] = 0
        reduced = _taper(reduced, limits)

        def residual(amount: float, low: np.ndarray = reduced) -> float:
            weights = low + amount * (fraction - low)
            return _strip_area(_retract(original, base, weights))

        if residual(0) * remainder <= 0:
            scale = brentq(residual, 0, 1, xtol=1e-14)
            return np.asarray(reduced + scale * (fraction - reduced))
    raise ArithmeticError("Could not balance the signed area of this contact")


def repair_contact(
    proposal: np.ndarray, first_return: np.ndarray, second_return: np.ndarray
) -> ContactRepair:
    """Resolve local conflicts without changing the rest of either plate boundary.

    Both return polylines run from the final junction back to the first. Their
    rings with the straight chord must already be simple. Input and output enclose
    zero signed area against that chord. Retained fractions refer to normalized
    chord interpolation from the equal-arclength baseline to each proposed point.
    The peak angular derivative of normalized chord interpolation over angle d
    is 2 tan(d/2). Limit the extra displacement from a change of fraction alone
    to one input edge length. Convex mixing of tapered profiles keeps the bound.
    This operation is not for a kinematically constrained ridge-transform chain.
    """
    sides = (first_return, second_return)
    for path in (proposal, *sides):
        if path.ndim != 2 or path.shape[1] != 3 or len(path) < 2:
            raise ValueError("Expected polylines of unit directions")
        if not np.allclose(np.linalg.norm(path, axis=1), 1, rtol=0, atol=1e-12):
            raise ValueError("Expected polylines of unit directions")
    for side in sides:
        if len(side) < 3 or not np.array_equal(side[[0, -1]], proposal[[-1, 0]]):
            raise ValueError("Expected two return paths with the same junctions")
        _check_simple(_projection(side))
    if abs(_strip_area(proposal)) > 1e-12:
        raise ValueError("Expected a proposal with zero signed area")
    lengths = np.linalg.norm(np.diff(proposal, axis=0), axis=1)
    if np.any((lengths <= 1e-13) | (lengths >= 2)):
        raise ValueError("Expected nondegenerate minor arcs")
    distance = np.r_[0.0, np.cumsum(2 * np.arcsin(lengths / 2))]
    start, end = proposal[[0, -1]]
    normal = np.cross(start, end)
    span = np.arctan2(np.linalg.norm(normal), start @ end)
    if np.linalg.norm(normal) <= 1e-13:
        raise ValueError("Expected distinct non-antipodal junctions")
    angle = span * distance[:, None] / distance[-1]
    base = np.cos(angle) * start + np.sin(angle) * np.cross(_unit(normal), start)
    base[[0, -1]] = proposal[[0, -1]]
    diameter = np.linalg.norm(proposal + base, axis=1)
    if np.any(diameter <= 1e-13):
        raise ValueError("Cannot retract an antipodal offset")
    rate = 2 * np.linalg.norm(proposal - base, axis=1) / diameter
    slope = np.maximum(rate[:-1], rate[1:])
    limits = np.diff(distance) / np.maximum(slope, np.diff(distance))
    limits[[0, -1]] = 1
    fraction = np.ones(len(proposal))
    conflicts = np.zeros(len(proposal), dtype=bool)
    points = proposal.copy()
    for iteration in range(53):
        blocked = _intersections(points, sides)
        if not blocked.any():
            if abs(_strip_area(points)) > 1e-12:
                raise ArithmeticError("Repaired contact changed plate area")
            return ContactRepair(points, conflicts, fraction, iteration)
        conflicts |= blocked
        fraction[blocked] *= 0.5
        fraction = _taper(fraction, limits)
        fraction = _compensate(proposal, base, fraction, blocked, distance, limits)
        points = _retract(proposal, base, fraction)
    raise ContactObstructionError("Local contact repair did not reach a simple ring")
