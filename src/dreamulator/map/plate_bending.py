"""A fixed-junction, area-constrained descent step for shared spherical contacts."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.linalg import solve_banded

from .plate_rings import contact_rings, plate_ring_mesh
from .plate_transport import _unit
from .terrane import MaterialMesh, triangle_area_sr

if TYPE_CHECKING:
    from collections.abc import Callable

    from .plate_fan import PlateFan


@dataclass(frozen=True)
class BentContacts:
    """Child segments reference the parent contact, not a computational cell boundary."""

    mesh: MaterialMesh
    endpoints: np.ndarray
    parent_arc: np.ndarray
    offset_rad: np.ndarray
    halvings: np.ndarray


@dataclass(frozen=True)
class _Chains:
    edges: np.ndarray
    parent: np.ndarray
    inner: np.ndarray
    spacing: np.ndarray
    normal: np.ndarray
    vertices: np.ndarray
    interior_start: int
    anchored: bool


def _sample_counts(angle: np.ndarray, step: float) -> np.ndarray:
    if not 0 < step <= np.pi:
        raise ValueError("Expected a positive angular interval no greater than pi")
    with np.errstate(over="ignore"):
        required = np.maximum(2, np.ceil(angle / step))
        if 2 * required.sum() >= np.iinfo(np.intp).max:
            raise ValueError("Angular interval requires more triangles than can be indexed")
    return np.asarray(required, dtype=np.intp)


def _sample(fan: PlateFan, step: float, junctions: np.ndarray, *, anchored: bool = True) -> _Chains:
    first, last = junctions[fan.endpoints].transpose(1, 0, 2)
    cross = np.cross(first, last - first)
    angle = np.arctan2(np.linalg.norm(cross, axis=1), np.sum(first * last, axis=1))
    normal = _unit(cross)
    side = np.sum(normal * fan.interiors[fan.owners[:, 0]], axis=1)
    normal *= np.sign(side)[:, None]
    counts = _sample_counts(angle, step)
    starts = np.cumsum(counts) - counts
    parent = np.repeat(np.arange(len(counts)), counts)
    local = np.arange(len(parent)) - starts[parent]
    inner = parent[local > 0]
    fraction = local[local > 0] / counts[inner]
    along = angle[inner] * fraction
    knots = _unit(
        np.sin(angle[inner] - along)[:, None] * first[inner] + np.sin(along)[:, None] * last[inner]
    )
    vertices = np.vstack((junctions, fan.interiors, knots) if anchored else (junctions, knots))
    origin = len(vertices) - len(knots)
    source = origin + np.arange(len(parent)) - parent - 1
    edges = np.column_stack((source, source + 1))
    edges[starts, 0] = fan.endpoints[:, 0]
    edges[starts + counts - 1, 1] = fan.endpoints[:, 1]
    return _Chains(edges, parent, inner, angle / counts, normal, vertices, origin, anchored)


def _responses(
    grid: _Chains, stiffness: np.ndarray, force: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Invert the pinned string stiffness for a normal force and unit area pressure."""
    outgoing = np.flatnonzero(grid.edges[:, 0] >= grid.interior_start)
    diagonal = stiffness[outgoing - 1] + stiffness[outgoing]
    off = np.where(np.diff(grid.inner) == 0, -stiffness[outgoing[:-1]], 0.0)
    bands = np.vstack((np.r_[0.0, off], diagonal, np.r_[off, 0.0]))
    spacing = grid.spacing[grid.inner]
    load = np.column_stack((force, 2 * np.tan(spacing / 2)))
    free, pressure = solve_banded((1, 1), bands, load).T
    return free, pressure


def _balance(
    grid: _Chains,
    incidence: np.ndarray,
    free: np.ndarray,
    pressure: np.ndarray,
) -> np.ndarray | None:
    """Project onto exact plate areas with the zero-offset area Jacobian.

    The signed strip between a great-circle subarc and the reference equator
    is the longitude wedge minus its polar triangle. Its derivative at zero
    is tan(half the longitude step) at each end. One plate fixes the gauge.
    """
    tangent = np.tan(grid.spacing / 2)
    weights = np.bincount(grid.inner, weights=pressure) * 2 * tangent
    laplacian = (incidence * weights) @ incidence.T
    delta = np.zeros(len(grid.vertices))
    offset = delta[grid.interior_start :]
    offset[:] = free
    for _ in range(16):
        if np.max(abs(offset)) >= np.pi / 2:
            return None
        start, end = delta[grid.edges].T
        strip = 2 * np.arctan2(
            tangent[grid.parent] * np.sin((start + end) / 2), np.cos((start - end) / 2)
        )
        residual = incidence @ np.bincount(grid.parent, weights=strip)
        if np.sum(abs(residual)) < 1e-13:
            return delta
        correction = np.linalg.solve(laplacian, residual) @ incidence
        offset -= pressure * correction[grid.inner]
    return None


def _resistance_fields(
    resistance: Callable[[np.ndarray], tuple[np.ndarray, np.ndarray]], vertices: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    cost, gradient = (np.asarray(field, dtype=float) for field in resistance(vertices))
    if cost.shape != (len(vertices),) or not np.all(np.isfinite(cost) & (cost > 0)):
        raise ValueError("Expected a finite positive line cost per vertex")
    if gradient.shape != vertices.shape or not np.all(np.isfinite(gradient)):
        raise ValueError("Expected a finite xyz cost gradient per vertex")
    return cost, gradient


def bend_plate_contacts(
    fan: PlateFan,
    resistance: Callable[[np.ndarray], tuple[np.ndarray, np.ndarray]],
    *,
    max_spacing_rad: float,
) -> BentContacts:
    """Bend a fan once using a positive line cost and its Cartesian gradient on unit xyz.

    Each plate retains its solid angle, not necessarily the area under each
    individual arc. The metric penalizes slope weighted by line cost. Local
    backtracking preserves the orientation of both incident triangle fans.
    This is an initialization step, not a constitutive model of crustal flow.
    """
    return _bend_at(fan, fan.junctions, resistance, max_spacing_rad)


def _bend_at(
    fan: PlateFan,
    junctions: np.ndarray,
    resistance: Callable[[np.ndarray], tuple[np.ndarray, np.ndarray]],
    max_spacing_rad: float,
) -> BentContacts:
    grid = _sample(fan, max_spacing_rad, junctions)
    cost, gradient = _resistance_fields(resistance, grid.vertices)
    stiffness = cost[grid.edges].mean(axis=1) / grid.spacing[grid.parent]
    slope = np.sum(gradient[grid.interior_start :] * grid.normal[grid.inner], axis=1)
    free, response = _responses(grid, stiffness, -grid.spacing[grid.inner] * slope)
    return _deform(fan, grid, free, response)


def _deform(
    fan: PlateFan,
    grid: _Chains,
    free: np.ndarray,
    response: np.ndarray,
    accept: Callable[[np.ndarray], bool] | None = None,
) -> BentContacts:
    incidence = np.zeros((len(fan.sites), len(fan.owners)))
    incidence[fan.owners.T, np.arange(len(fan.owners))] = np.array([[1.0], [-1.0]])
    sides = fan.owners[grid.parent].astype(np.intp, copy=False)
    rings = None if grid.anchored else contact_rings(grid.edges, sides)
    if rings is None:
        centres = fan.interiors[sides]
        original = grid.vertices[grid.edges]
        polar = np.cross(original[:, 0], original[:, 1] - original[:, 0])
        reference = np.sign(np.einsum("ij,ikj->ik", polar, centres))
    halvings = np.zeros(len(fan.owners), dtype=np.int64)
    for _ in range(40):
        step = np.exp2(-halvings[grid.inner])
        delta = _balance(grid, incidence[:-1], free * step, response * step)
        if delta is None:
            halvings += 1
            continue
        vertices = grid.vertices.copy()
        offset = delta[grid.interior_start :, None]
        vertices[grid.interior_start :] = vertices[grid.interior_start :] * np.cos(
            offset
        ) + grid.normal[grid.inner] * np.sin(offset)
        if rings is None:
            first, last = vertices[grid.edges].transpose(1, 0, 2)
            polar = np.cross(first, last - first)
            signed = np.einsum("ij,ikj->ik", polar, centres) * reference
            invalid = np.any(signed <= 0, axis=1)
            if invalid.any():
                halvings[np.unique(grid.parent[invalid])] += 1
                continue
            plate = sides.ravel()
            triangles = np.column_stack(
                (np.repeat(grid.edges, 2, axis=0), plate + len(fan.junctions))
            )
            mesh = MaterialMesh(vertices, triangles, plate)
        else:
            try:
                mesh = plate_ring_mesh(vertices, rings)
            except ValueError:
                halvings += 1
                continue
        if accept is not None and not accept(delta):
            halvings += 1
            continue
        area = np.bincount(mesh.plate, weights=triangle_area_sr(vertices[mesh.triangles]))
        if not np.allclose(area, fan.area_sr, atol=1e-12, rtol=0):
            raise ArithmeticError("Curved contact areas do not match the input fan")
        return BentContacts(mesh, grid.edges, grid.parent, delta, halvings)
    raise ArithmeticError("Unable to balance and accept curved contacts without folding a plate")
