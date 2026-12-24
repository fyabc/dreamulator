"""First variation of a fixed-pole velocity fit on continuous spherical contacts."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np

from .plate_bending import BentContacts, _Chains, _deform, _responses, _sample

if TYPE_CHECKING:
    from collections.abc import Callable

    from .plate_fan import PlateFan


def _gain(
    points: np.ndarray,
    pairs: np.ndarray,
    velocity_cm_yr: Callable[[np.ndarray], np.ndarray],
) -> np.ndarray:
    """Squared error saved per steradian transferred from the first plate to the second."""
    velocity = np.asarray(velocity_cm_yr(points), dtype=float)
    if velocity.shape != points.shape or not np.isfinite(velocity).all():
        raise ValueError("Expected one finite velocity vector per contact sample")
    residual = np.cross(pairs, points[:, None, :]) - velocity[:, None, :]
    first, second = residual.transpose(1, 0, 2)
    return np.asarray(np.sum((first - second) * (first + second), axis=1))


def _swept_gain(
    grid: _Chains,
    offset: np.ndarray,
    pairs: np.ndarray,
    velocity_cm_yr: Callable[[np.ndarray], np.ndarray],
) -> float:
    """Integrate along reference longitude and sine latitude, the unit sphere area form.

    On a displaced great-circle chord the tangent of latitude interpolates
    with spherical sine weights. The upper limit retains its sign, so a bend
    crossing its original chord transfers area in both directions.
    """
    nodes, weights = np.polynomial.legendre.leggauss(4)
    nodes = (nodes + 1) / 2
    weights /= 2
    spacing = grid.spacing[grid.parent]
    normal = grid.normal[grid.parent]
    original = grid.vertices[grid.edges]
    heights = np.tan(offset[grid.edges])
    total = 0.0
    for position, weight in zip(nodes, weights, strict=True):
        shape = np.sin(spacing[:, None] * np.array([1 - position, position]))
        shape /= np.sin(spacing)[:, None]
        base = np.einsum("ij,ijk->ik", shape, original)
        tangent = np.sum(shape * heights, axis=1)
        limit = tangent / np.hypot(1, tangent)
        sine = limit[:, None] * nodes
        samples = np.sqrt(1 - sine**2)[:, :, None] * base[:, None, :]
        samples += sine[:, :, None] * normal[:, None, :]
        values = _gain(samples.reshape(-1, 3), np.repeat(pairs, len(nodes), axis=0), velocity_cm_yr)
        total += weight * np.sum(spacing * limit * (values.reshape(len(spacing), -1) @ weights))
    return float(total)


def fit_velocity_contacts(
    fan: PlateFan,
    velocity_cm_yr: Callable[[np.ndarray], np.ndarray],
    poles_cm_yr: np.ndarray,
    *,
    max_spacing_rad: float,
    anchored: bool = True,
) -> BentContacts:
    """Move shared arcs once while preserving each solid angle and the incident plates.

    Poles have units of surface speed: cross(pole, unit position) is in cm/yr.
    The slope metric uses a unit interval per parent arc. The global RMS jump
    removes the velocity scale; neither the metric nor the step is elapsed time.
    Without anchors the mesh uses boundary vertices alone and tests whole rings.
    """
    poles = np.asarray(poles_cm_yr, dtype=float)
    if poles.shape != fan.sites.shape or not np.isfinite(poles).all():
        raise ValueError("Expected one finite velocity pole per plate")
    grid = _sample(fan, max_spacing_rad, fan.junctions, anchored=anchored)
    pairs = poles[fan.owners]
    points = grid.vertices[grid.interior_start :]
    gain = _gain(points, pairs[grid.inner], velocity_cm_yr)
    spacing = grid.spacing[grid.inner]
    counts = np.bincount(grid.parent)
    endpoints = fan.junctions[fan.endpoints].reshape(-1, 3)
    end_gain = _gain(endpoints, np.repeat(pairs, 2, axis=0), velocity_cm_yr)
    integral = spacing @ (gain**2) + np.repeat(grid.spacing / 2, 2) @ (end_gain**2)
    scale = np.sqrt(integral / (grid.spacing @ counts))
    resolution = np.finfo(float).eps * np.max(np.sum(poles**2, axis=1))
    force = np.zeros_like(gain) if scale <= resolution else 2 * np.tan(spacing / 2) * (gain / scale)
    free, response = _responses(grid, counts[grid.parent], force)

    def accept(offset: np.ndarray) -> bool:
        return not offset.any() or _swept_gain(grid, offset, pairs[grid.parent], velocity_cm_yr) > 0

    return _deform(fan, grid, free, response, accept)
