"""Move shared triple junctions while retaining plate adjacency and solid angles."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

from .plate_bending import BentContacts, _bend_at, _resistance_fields, _sample_counts
from .plate_transport import _unit
from .terrane import triangle_area_sr

if TYPE_CHECKING:
    from collections.abc import Callable

    from .plate_fan import PlateFan


@dataclass(frozen=True)
class JunctionStep:
    """The contact mesh starts with one shared vertex per original triple junction."""

    contacts: BentContacts
    halvings: np.ndarray


def _arcs(points: np.ndarray, endpoints: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    first, last = points[endpoints].transpose(1, 0, 2)
    cross = np.cross(first, last - first)
    angle = np.arctan2(np.linalg.norm(cross, axis=1), np.sum(first * last, axis=1))
    return _unit(cross), angle


def _objective(
    points: np.ndarray,
    endpoints: np.ndarray,
    counts: np.ndarray,
    resistance: Callable[[np.ndarray], tuple[np.ndarray, np.ndarray]],
) -> tuple[float, np.ndarray, np.ndarray]:
    """Differentiate equal-arclength midpoint quadrature at fixed sample counts.

    The along-arc contribution of an endpoint varies linearly with fraction.
    The transverse Jacobi field on a unit sphere varies as sin(distance) divided
    by sin(length). Each endpoint also changes the quadrature interval itself.
    """
    normal, length = _arcs(points, endpoints)
    parent = np.repeat(np.arange(len(counts)), counts)
    starts = np.cumsum(counts) - counts
    fraction = (np.arange(len(parent)) + 0.5 - starts[parent]) / counts[parent]
    angle = length[parent]
    weights = np.sin(np.column_stack((1 - fraction, fraction)) * angle[:, None])
    weights /= np.sin(angle)[:, None]
    samples = np.einsum("ij,ijk->ik", weights, points[endpoints[parent]])
    cost, slope = _resistance_fields(resistance, samples)
    tangent = np.cross(normal[parent], samples)
    along = np.sum(tangent * slope, axis=1) * angle
    across = np.sum(normal[parent] * slope, axis=1) * angle
    mean = np.bincount(parent, weights=cost) / counts
    gradient = np.zeros_like(points)
    stiffness = np.zeros(len(points))
    for side, selection in enumerate((1 - fraction, -fraction)):
        nodes = endpoints[:, side]
        towards = np.cross(normal, points[nodes]) * (1 - 2 * side)
        longitudinal = np.bincount(parent, weights=along * selection) / counts - mean
        transverse = np.bincount(parent, weights=across * weights[:, side]) / counts
        force = longitudinal[:, None] * towards + transverse[:, None] * normal
        np.add.at(gradient, nodes, force)
        np.add.at(stiffness, nodes, mean / length)
    return float(mean @ length), gradient, stiffness


def _area_system(
    fan: PlateFan, points: np.ndarray, sign: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """The first variation of each side's area is a signed normal strip.

    Integrating the endpoint Jacobi field gives tan(length/2) at either end.
    The first plate fixes the constant pressure gauge.
    """
    normal, length = _arcs(points, fan.endpoints)
    strip = normal * (sign * np.tan(length / 2))[:, None]
    jacobian = np.zeros((len(fan.area_sr), len(points), 3))
    for nodes in fan.endpoints.T:
        np.add.at(jacobian, (fan.owners[:, 0], nodes), -strip)
        np.add.at(jacobian, (fan.owners[:, 1], nodes), strip)
    triangles = np.concatenate(
        (np.repeat(points[fan.endpoints], 2, axis=0), fan.interiors[fan.owners.ravel(), None]),
        axis=1,
    )
    areas = np.bincount(fan.owners.ravel(), weights=triangle_area_sr(triangles))
    return areas, jacobian[1:].reshape(len(areas) - 1, -1)


def _correction(jacobian: np.ndarray, mobility: np.ndarray, residual: np.ndarray) -> np.ndarray:
    response = jacobian * np.repeat(mobility, 3)
    pressure = np.linalg.solve(response @ jacobian.T, residual)
    return np.asarray((pressure @ response).reshape(-1, 3))


def _project(
    fan: PlateFan, points: np.ndarray, mobility: np.ndarray, sign: np.ndarray
) -> tuple[np.ndarray | None, np.ndarray]:
    centres = fan.interiors[fan.owners]
    for _ in range(16):
        first, last = points[fan.endpoints].transpose(1, 0, 2)
        polar = np.cross(first, last - first) * sign[:, None]
        sides = np.einsum("ij,ikj->ik", polar, centres)
        folded = (sides[:, 0] <= 0) | (sides[:, 1] >= 0)
        if folded.any():
            return None, np.unique(fan.endpoints[folded])
        areas, jacobian = _area_system(fan, points, sign)
        residual = areas - fan.area_sr
        if np.sum(abs(residual)) < 1e-13:
            return points, np.empty(0, dtype=np.intp)
        points = _unit(points - _correction(jacobian, mobility, residual[1:]))
    return None, np.arange(len(points))


def relax_plate_contacts(
    fan: PlateFan,
    resistance: Callable[[np.ndarray], tuple[np.ndarray, np.ndarray]],
    *,
    max_spacing_rad: float,
) -> JunctionStep:
    """Take one constrained junction step, then bend arcs between the updated ends.

    The local inverse stiffness is a numerical descent metric, not a physical
    mobility. With uniform resistance only an equilibrated junction is stationary.
    """
    original = fan.junctions
    normal, angle = _arcs(original, fan.endpoints)
    sign = np.sign(np.sum(normal * fan.interiors[fan.owners[:, 0]], axis=1))
    counts = _sample_counts(angle, max_spacing_rad)
    cost, gradient, stiffness = _objective(original, fan.endpoints, counts, resistance)
    _, jacobian = _area_system(fan, original, sign)
    halvings = np.zeros(len(original), dtype=np.int64)
    for _ in range(40):
        mobility = np.exp2(-halvings) / stiffness
        free = -mobility[:, None] * gradient
        change = free - _correction(jacobian, mobility, jacobian @ free.ravel())
        if np.max(abs(change)) < 1e-14:
            return JunctionStep(_bend_at(fan, original, resistance, max_spacing_rad), halvings)
        points, limited = _project(fan, _unit(original + change), mobility, sign)
        if points is None:
            halvings[limited] += 1
            continue
        if _objective(points, fan.endpoints, counts, resistance)[0] <= cost:
            return JunctionStep(_bend_at(fan, points, resistance, max_spacing_rad), halvings)
        halvings += 1
    raise ArithmeticError("Unable to move the junctions without folding or increasing line cost")
