"""Area-weighted plate kinematics and signed fluxes on material footprints."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from .boundary_motion import contact_velocity_cm_yr
from .paleo_kinematics import fit_rotation
from .plate_transport import _unit

if TYPE_CHECKING:
    from collections.abc import Callable

    from .terrane import TerranePartition


@dataclass(frozen=True)
class PlateDrift:
    """Rigid poles normalized by the area-weighted mean point speed on the sphere."""

    omega_rad_yr: np.ndarray
    continental_fraction: np.ndarray
    mean_speed_cm_yr: np.ndarray


def _rotation_samples(
    corners: np.ndarray,
    area_sr: np.ndarray,
    velocity_cm_yr: Callable[[np.ndarray], np.ndarray],
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    points = _unit((3 * corners + corners.sum(axis=1, keepdims=True)).reshape(-1, 3))
    weights = np.repeat(area_sr / 3, 3)
    velocity = np.asarray(velocity_cm_yr(points), dtype=float)
    if velocity.shape != points.shape or not np.isfinite(velocity).all():
        raise ValueError("Expected one finite velocity vector per integration point")
    return points, weights, velocity


def _fit_poles(
    points: np.ndarray, weights: np.ndarray, velocity: np.ndarray, owners: np.ndarray
) -> np.ndarray:
    order = np.argsort(owners, kind="stable")
    offsets = np.r_[0, np.cumsum(np.bincount(owners))]
    poles = np.empty((len(offsets) - 1, 3))
    for index, (start, stop) in enumerate(zip(offsets[:-1], offsets[1:], strict=True)):
        selected = order[start:stop]
        poles[index] = fit_rotation(points[selected], velocity[selected], weights[selected])
    return poles


def fit_plate_drift(
    body: TerranePartition,
    velocity_cm_yr: Callable[[np.ndarray], np.ndarray],
    *,
    radius_km: float,
    mean_speed_cm_yr: float,
    continental_factor: float,
) -> PlateDrift:
    """Fit one pole per plate by a symmetric three-point rule on each radial triangle."""
    if not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("Expected a finite positive radius")
    if (
        not np.isfinite(mean_speed_cm_yr)
        or mean_speed_cm_yr < 0
        or not 0 <= continental_factor <= 1
    ):
        raise ValueError("Invalid mean plate speed or continental slowdown")
    plate = body.mesh.plate
    area = body.geometry.area_sr
    totals = np.bincount(plate, weights=area)
    if np.any(totals <= 0):
        raise ValueError("Expected a positive footprint for each plate")
    fraction = np.bincount(plate, weights=area * body.continental) / totals
    corners = body.mesh.vertices[body.mesh.triangles]
    points, weights, velocity = _rotation_samples(corners, area, velocity_cm_yr)
    owners = np.repeat(plate, 3)
    poles = _fit_poles(points, weights, velocity, owners)
    poles *= (1 - (1 - continental_factor) * fraction)[:, None]
    speeds = np.linalg.norm(np.cross(poles[owners], points), axis=1)
    average = np.average(speeds, weights=weights)
    if average == 0 and mean_speed_cm_yr > 0:
        raise ValueError("Stationary flow cannot supply a nonzero mean speed")
    scale = mean_speed_cm_yr / average if mean_speed_cm_yr > 0 else 0.0
    means = np.bincount(owners, weights=speeds * weights) * scale / totals
    return PlateDrift(poles * (scale / (radius_km * 1e5)), fraction, means)


@dataclass(frozen=True)
class ContactFlux:
    """Instantaneous projected area rates, not resolved shortening or crust production."""

    closing_km2_myr: np.ndarray
    opening_km2_myr: np.ndarray
    sliding_cm_yr: np.ndarray


@dataclass(frozen=True)
class MotionSections:
    """Ordered subarcs with one sign of normal motion and their original edge indices."""

    endpoints_xyz: np.ndarray
    parent_edge: np.ndarray
    net_closing_km2_myr: np.ndarray
    sliding_cm_yr: np.ndarray


def contact_flux(
    endpoints_xyz: np.ndarray,
    toward_second_xyz: np.ndarray,
    relative_omega_rad_yr: np.ndarray,
    *,
    radius_km: float,
) -> ContactFlux:
    """Integrate the two signs separately, splitting at the exact zero of normal speed."""
    return _resolve_flux(endpoints_xyz, toward_second_xyz, relative_omega_rad_yr, radius_km)[0]


def contact_motion_sections(
    endpoints_xyz: np.ndarray,
    toward_second_xyz: np.ndarray,
    relative_omega_rad_yr: np.ndarray,
    *,
    radius_km: float,
) -> MotionSections:
    """Expose the same split as contact_flux, without reclassifying near-zero speeds."""
    flux, mixed, roots, rates = _resolve_flux(
        endpoints_xyz, toward_second_xyz, relative_omega_rad_yr, radius_km
    )
    parent = np.repeat(np.arange(len(mixed)), 1 + mixed)
    edges = _unit(np.asarray(endpoints_xyz, dtype=float))[parent]
    net = (flux.closing_km2_myr - flux.opening_km2_myr)[parent]
    first = np.flatnonzero(mixed) + np.arange(len(roots))
    edges[first, 1] = roots
    edges[first + 1, 0] = roots
    net[first], net[first + 1] = rates.T
    return MotionSections(edges, parent, net, flux.sliding_cm_yr[parent])


def _resolve_flux(
    endpoints_xyz: np.ndarray,
    toward_second_xyz: np.ndarray,
    relative_omega_rad_yr: np.ndarray,
    radius_km: float,
) -> tuple[ContactFlux, np.ndarray, np.ndarray, np.ndarray]:
    velocity = contact_velocity_cm_yr(
        endpoints_xyz, toward_second_xyz, relative_omega_rad_yr, radius_km=radius_km
    )
    first, last = _unit(np.asarray(endpoints_xyz, dtype=float)).transpose(1, 0, 2)
    normal = _unit(np.cross(first, last - first))
    normal *= np.sign(np.sum(normal * toward_second_xyz, axis=1))[:, None]
    direction = np.cross(normal, relative_omega_rad_yr)
    start = np.sum(first * direction, axis=1)
    end = np.sum(last * direction, axis=1)
    angle = 2 * np.arctan2(
        np.linalg.norm(last - first, axis=1), np.linalg.norm(last + first, axis=1)
    )
    net = velocity[:, 0] * angle * radius_km * 10
    closing = np.maximum(net, 0)
    opening = np.maximum(-net, 0)
    mixed = (start * end) < 0
    root = np.empty((0, 3))
    rates = np.empty((0, 2))
    if mixed.any():
        root = _unit(first[mixed] * abs(end[mixed, None]) + last[mixed] * abs(start[mixed, None]))
        left = np.linalg.norm(root - first[mixed], axis=1) / np.linalg.norm(
            root + first[mixed], axis=1
        )
        right = np.linalg.norm(root - last[mixed], axis=1) / np.linalg.norm(
            root + last[mixed], axis=1
        )
        rates = np.column_stack((start[mixed] * left, end[mixed] * right)) * (radius_km**2 * 1e6)
        closing[mixed] = rates.max(axis=1)
        opening[mixed] = -rates.min(axis=1)
    return ContactFlux(closing, opening, velocity[:, 1]), mixed, root, rates


@dataclass(frozen=True)
class PairedMargins:
    """Common pre-motion chord intervals, with one visible fragment index per bank."""

    edge: np.ndarray
    fragment: np.ndarray
    chord_fraction: np.ndarray
    reference_xyz: np.ndarray


@dataclass(frozen=True)
class ExposedMargins:
    """Uncovered land boundary fragments, including both banks of any opened rift."""

    endpoints_xyz: np.ndarray
    edge: np.ndarray
    face: np.ndarray
    inherited: np.ndarray
    chord_fraction: np.ndarray

    def paired(self, body: TerranePartition) -> PairedMargins:
        """Intersect the visible intervals of the two faces on each original source edge."""
        if body.source is None:
            raise ValueError("Pairing requires explicit material sources")
        neighbours = body.geometry.neighbours[self.edge]
        sources = body.source[neighbours]
        eligible = np.flatnonzero(
            ~self.inherited & (sources[:, 0] >= 0) & (sources[:, 0] == sources[:, 1])
        )
        side = self.face == neighbours[:, 1]
        ordered = eligible[np.lexsort((self.chord_fraction[eligible, 0], self.edge[eligible]))]
        latest = [-1, -1]
        pairs = []
        intervals = []
        for current in ordered:
            bank = int(side[current])
            other = latest[1 - bank]
            latest[bank] = current
            if other < 0 or self.edge[other] != self.edge[current]:
                continue
            start = self.chord_fraction[current, 0]
            end = min(self.chord_fraction[current, 1], self.chord_fraction[other, 1])
            if end > start:
                pairs.append(tuple(latest))
                intervals.append((start, end))
        fragment = np.asarray(pairs, dtype=np.intp).reshape(-1, 2)
        edge = self.edge[fragment[:, 0]]
        bounds = np.asarray(intervals, dtype=float).reshape(-1, 2)
        original = body.geometry.vertices[body.geometry.endpoints[edge]]
        fraction = bounds[:, :, None]
        points = _unit(original[:, :1] * (1 - fraction) + original[:, 1:] * fraction)
        return PairedMargins(edge, fragment, bounds, points)


def _uncovered_intervals(
    arc: np.ndarray, start: np.ndarray, end: np.ndarray, count: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Subtract a union of covered chord intervals from each of count source arcs."""
    order = np.lexsort((start, arc))
    arc, start, end = arc[order], start[order], end[order]
    offsets = np.r_[0, np.cumsum(np.bincount(arc, minlength=count))]
    ids, low, high = [], [], []
    for index, (first, last) in enumerate(zip(offsets[:-1], offsets[1:], strict=True)):
        cursor = 0.0
        for pos in range(first, last):
            if start[pos] > cursor:
                ids.append(index)
                low.append(cursor)
                high.append(start[pos])
            cursor = max(cursor, end[pos])
        if cursor < 1:
            ids.append(index)
            low.append(cursor)
            high.append(1.0)
    return np.asarray(ids, dtype=np.int64), np.asarray(low), np.asarray(high)


def _rotations(body: TerranePartition, rotations: np.ndarray) -> np.ndarray:
    matrices = np.asarray(rotations, dtype=float)
    if (
        matrices.shape != (int(body.mesh.plate.max()) + 1, 3, 3)
        or not np.allclose(matrices @ matrices.transpose(0, 2, 1), np.eye(3), rtol=0, atol=1e-12)
        or np.any(np.linalg.det(matrices) < 0)
    ):
        raise ValueError("Expected one proper rotation per plate")
    return matrices


@dataclass(frozen=True)
class LandCrossings:
    """Per-face chord intervals, including overlaps between different plates."""

    arc: np.ndarray
    face: np.ndarray
    start: np.ndarray
    end: np.ndarray


def land_crossings(
    body: TerranePartition,
    rotations: np.ndarray,
    endpoints_xyz: np.ndarray,
    *,
    exclude_plate: np.ndarray | None = None,
) -> LandCrossings:
    """Clip finite arcs in the moved frame against the transported continental material."""
    mesh, geometry = body.mesh, body.geometry
    matrices = _rotations(body, rotations)
    arcs = np.asarray(endpoints_xyz, dtype=float)
    if (
        arcs.ndim != 3
        or arcs.shape[1:] != (2, 3)
        or not np.allclose(np.linalg.norm(arcs, axis=2), 1, rtol=0, atol=1e-12)
        or np.any(np.linalg.norm(arcs.sum(axis=1), axis=1) < 1e-12)
    ):
        raise ValueError("Expected minor arcs with non-antipodal unit endpoints")
    if exclude_plate is not None and np.shape(exclude_plate) != (len(arcs),):
        raise ValueError("Expected one excluded plate per arc")
    middle = _unit(arcs.sum(axis=1))
    cap = np.linalg.norm(middle - arcs[:, 0], axis=1)
    eligible = np.flatnonzero(body.continental)
    if not len(eligible) or not len(arcs):
        return LandCrossings(eligible[:0], eligible[:0], cap[:0], cap[:0])
    moved = np.einsum("nij,nj->ni", matrices[mesh.plate[eligible]], geometry.centres[eligible])
    tolerance = 64 * np.finfo(float).eps
    groups = cKDTree(moved).query_ball_point(middle, cap + geometry.cap[eligible].max() + tolerance)
    source = np.repeat(np.arange(len(arcs)), [len(group) for group in groups])
    candidates = eligible[np.concatenate(groups).astype(np.int64)]
    if exclude_plate is not None:
        other = mesh.plate[candidates] != np.asarray(exclude_plate)[source]
        source, candidates = source[other], candidates[other]
    planes = geometry.normals.reshape(-1, 3, 3)[candidates]
    local = arcs[source] @ matrices[mesh.plate[candidates]]
    distance = local @ planes.transpose(0, 2, 1)
    distance[abs(distance) < tolerance] = 0
    first, last = distance[:, 0], distance[:, 1]
    entering = (first < 0) & (last >= 0)
    leaving = (first >= 0) & (last < 0)
    root = np.divide(first, first - last, out=np.zeros_like(first), where=entering | leaving)
    start = np.where(entering, root, 0).max(axis=1)
    end = np.where(leaving, root, 1).min(axis=1)
    keep = ((first >= 0) | (last >= 0)).all(axis=1) & (start < end)
    return LandCrossings(source[keep], candidates[keep], start[keep], end[keep])


def exposed_margins(body: TerranePartition, rotations: np.ndarray) -> ExposedMargins:
    """Clip moving land edges against every other plate's continental triangles."""
    mesh, geometry = body.mesh, body.geometry
    matrices = _rotations(body, rotations)
    owners = mesh.plate[geometry.neighbours]
    land = body.continental[geometry.neighbours]
    edge, side = np.nonzero(land & ((owners[:, :1] != owners[:, 1:]) | ~land[:, ::-1]))
    face = geometry.neighbours[edge, side]
    original = geometry.vertices[geometry.endpoints[edge]]
    arcs = original @ matrices[mesh.plate[face]].transpose(0, 2, 1)
    hits = land_crossings(body, matrices, arcs, exclude_plate=mesh.plate[face])
    selected, low, high = _uncovered_intervals(hits.arc, hits.start, hits.end, len(arcs))
    fraction = np.column_stack((low, high))[:, :, None]
    result = _unit(arcs[selected, :1] * (1 - fraction) + arcs[selected, 1:] * fraction)
    visible = np.linalg.norm(result[:, 1] - result[:, 0], axis=1) > 64 * np.finfo(float).eps
    index = selected[visible]
    return ExposedMargins(
        result[visible],
        edge[index],
        face[index],
        ~land[edge[index], 1 - side[index]],
        fraction[visible, :, 0],
    )
