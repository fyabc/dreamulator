"""Independent material transects through a finite opening, not a global remesh."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation

from .plate_drift import _rotations
from .plate_transport import _unit

if TYPE_CHECKING:
    from .terrane import TerranePartition


@dataclass(frozen=True)
class RiftSections:
    """Small-circle coordinates about the finite relative pole, in the moved frame."""

    axis_xyz: np.ndarray
    middle_xyz: np.ndarray
    circle_radius_km: np.ndarray
    span_km: np.ndarray
    opening: np.ndarray
    occupied: np.ndarray
    missing_km: np.ndarray
    foreign_km: np.ndarray

    @property
    def supported(self) -> np.ndarray:
        return np.asarray(
            self.opening[:, None] & (self.missing_km <= 1e-6) & (self.foreign_km <= 1e-6)
        )

    @property
    def usable(self) -> np.ndarray:
        return np.asarray(self.opening & ~self.occupied & self.supported.all(axis=1))

    def material_points(self, extended_km: np.ndarray, fractions: np.ndarray) -> np.ndarray:
        """Map material fractions from the joint to each rigid shoulder on usable rows."""
        selected = self.usable
        stations = np.asarray(fractions, dtype=float)
        widths = np.asarray(extended_km, dtype=float)
        if stations.ndim != 1 or not np.all((stations >= 0) & (stations <= 1)):
            raise ValueError("Expected material fractions in [0, 1]")
        if widths.shape != (selected.sum(), 2) or not np.all(np.isfinite(widths) & (widths > 0)):
            raise ValueError("Expected two extended widths per usable section")
        axis = self.axis_xyz[selected, None, None]
        middle = self.middle_xyz[selected, None, None]
        angles = widths * [-1, 1] / self.circle_radius_km[selected, None]
        phase = angles[:, :, None, None] * stations[None, None, :, None]
        tangent = np.cross(axis, middle)
        return np.asarray(
            middle + np.sin(phase) * tangent + 2 * np.sin(phase / 2) ** 2 * np.cross(axis, tangent)
        )


def _circle_intervals(
    planes: np.ndarray, basis: np.ndarray, low: np.ndarray, high: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Split at all half-space roots on a local parallel, including double crossings."""
    cosine, sine, offset = (planes @ basis.swapaxes(1, 2)).transpose(2, 0, 1)
    amplitude = np.hypot(cosine, sine)
    phase = np.arctan2(sine, cosine)
    ratio = np.divide(-offset, amplitude, out=np.zeros_like(offset), where=amplitude > 0)
    angle = np.arccos(np.clip(ratio, -1, 1))
    roots = np.column_stack((phase - angle, phase + angle))
    roots = (roots + np.pi) % (2 * np.pi) - np.pi
    cuts = np.column_stack((low, np.clip(roots, low[:, None], high[:, None]), high))
    cuts.sort(axis=1)
    row, slot = np.nonzero(np.diff(cuts, axis=1) > 0)
    start, end = cuts[row, slot], cuts[row, slot + 1]
    middle = (start + end)[:, None] / 2
    distance = cosine[row] * np.cos(middle) + sine[row] * np.sin(middle) + offset[row]
    inside = (distance >= 0).all(axis=1)
    return row[inside], start[inside], end[inside]


def _coverage(
    body: TerranePartition,
    rotations: np.ndarray,
    faces: np.ndarray,
    basis: np.ndarray,
    radius: np.ndarray,
    half: np.ndarray,
    widths: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Require empty space and unique same-source shoulders, including old ocean plates."""
    geometry, mesh = body.geometry, body.mesh
    assert body.source is not None
    centres = np.einsum("nij,nj->ni", rotations[mesh.plate], geometry.centres)
    extent = half[:, None] + widths
    bound = 2 * np.linalg.norm(basis[:, 0], axis=1) * np.sin(extent.max(axis=1) / 2)
    middle = basis[:, 0] + basis[:, 2]
    groups = cKDTree(centres).query_ball_point(middle, bound + geometry.cap.max() + 1e-12)
    section = np.repeat(np.arange(len(groups)), [len(group) for group in groups])
    candidate = np.concatenate(groups).astype(np.intp)
    planes = geometry.normals.reshape(-1, 3, 3)[candidate]
    local = basis[section] @ rotations[mesh.plate[candidate]]
    row, start, end = _circle_intervals(planes, local, -extent[section, 0], extent[section, 1])
    index, face = section[row], candidate[row]
    same = (
        (mesh.plate[face, None] == mesh.plate[faces[index]])
        & (body.source[face, None] == body.source[faces[index]])
        & body.continental[face, None]
    )
    gap = np.maximum(0, np.minimum(end, half[index]) - np.maximum(start, -half[index]))
    occupied = np.bincount(index, weights=gap, minlength=len(half)) * radius > 1e-6
    lengths = np.maximum(
        0,
        np.column_stack(
            (np.minimum(end, -half[index]) - start, end - np.maximum(start, half[index]))
        ),
    )
    residual = widths.copy()
    foreign = np.zeros_like(widths)
    np.add.at(residual, index, -lengths * same)
    np.add.at(foreign, index, lengths * ~same)
    return occupied, abs(residual) * radius[:, None], foreign * radius[:, None]


def rift_sections(
    body: TerranePartition,
    rotations: np.ndarray,
    edge: np.ndarray,
    intervals_xyz: np.ndarray,
    shoulder_km: np.ndarray,
    *,
    radius_km: float,
) -> RiftSections:
    """Test the midpoint of each original same-source edge interval independently.

    The first and second neighbouring faces define the order of the two widths.
    A rigid inverse maps every unique shoulder back to its original material.
    No support or clearance is inferred between adjacent transects.
    """
    matrices = _rotations(body, rotations)
    bounds = np.asarray(intervals_xyz, dtype=float)
    widths = np.asarray(shoulder_km, dtype=float)
    if not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("Expected positive finite radius")
    if widths.shape != (len(edge), 2) or not np.all(np.isfinite(widths) & (widths > 0)):
        raise ValueError("Expected two positive finite shoulder widths per section")
    if bounds.shape != (len(edge), 2, 3) or not np.allclose(
        np.linalg.norm(bounds, axis=2), 1, atol=1e-12, rtol=0
    ):
        raise ValueError("Expected two unit endpoints per section")
    geometry = body.geometry
    if np.any(edge < 0) or np.any(edge >= len(geometry.neighbours)):
        raise ValueError("Unknown material edge")
    if not len(edge):
        empty = np.empty(0)
        flags = np.empty(0, dtype=bool)
        return RiftSections(bounds[:, 0], bounds[:, 1], empty, empty, flags, flags, widths, widths)
    faces = geometry.neighbours[edge]
    plates = body.mesh.plate[faces]
    if (
        body.source is None
        or not body.continental[faces].all()
        or np.any(body.source[faces[:, 0]] != body.source[faces[:, 1]])
        or np.any(plates[:, 0] == plates[:, 1])
    ):
        raise ValueError("Expected a common continental source on two plates")
    ends = geometry.vertices[geometry.endpoints[edge]]
    normal = _unit(np.cross(ends[:, 0], ends[:, 1] - ends[:, 0]))
    along = np.cross(normal, ends[:, 0])
    angle = np.arctan2(
        np.sum(bounds * along[:, None], axis=2), np.sum(bounds * ends[:, :1], axis=2)
    )
    length = 2 * np.arcsin(np.linalg.norm(ends[:, 0] - ends[:, 1], axis=1) / 2)
    if (
        np.any(abs(np.sum(bounds * normal[:, None], axis=2)) > 1e-10)
        or np.any(angle < -1e-10)
        or np.any(angle > length[:, None] + 1e-10)
        or np.any(angle[:, 0] == angle[:, 1])
    ):
        raise ValueError("Expected nonempty intervals on the supplied edges")
    normal *= np.sign(np.sum(normal * geometry.centres[faces[:, 1]], axis=1))[:, None]
    first, last = matrices[plates].transpose(1, 0, 2, 3)
    relative = Rotation.from_matrix(last @ first.swapaxes(1, 2)).as_rotvec()
    half = np.linalg.norm(relative, axis=1) / 2
    axis = np.divide(
        relative, 2 * half[:, None], out=np.zeros_like(relative), where=half[:, None] > 0
    )
    pole = np.einsum("nji,nj->ni", first, axis)
    outward = np.sum(np.cross(pole[:, None], bounds) * normal[:, None], axis=2)
    point = np.einsum("nij,nj->ni", first, _unit(bounds.sum(axis=1)))
    middle = Rotation.from_rotvec(relative / 2).apply(point)
    tangent = np.cross(axis, middle)
    radial = np.cross(tangent, axis)
    basis = np.stack((radial, tangent, middle - radial), axis=1)
    radius = radius_km * np.linalg.norm(tangent, axis=1)
    width = np.divide(
        widths, radius[:, None], out=np.full_like(widths, np.inf), where=radius[:, None] > 0
    )
    span = 2 * half * radius
    opening = (outward > 1e-12).all(axis=1) & (span > 1e-6) & (2 * half + width.sum(axis=1) < np.pi)
    occupied = np.zeros(len(edge), dtype=bool)
    missing = np.zeros_like(widths)
    foreign = np.zeros_like(widths)
    if opening.any():
        occupied[opening], missing[opening], foreign[opening] = _coverage(
            body,
            matrices,
            faces[opening],
            basis[opening],
            radius[opening],
            half[opening],
            width[opening],
        )
    return RiftSections(axis, middle, radius, span, opening, occupied, missing, foreign)


def stretch_columns(
    shoulder_km: np.ndarray, thickness_km: np.ndarray, span_km: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Uniform finite extension to the bisector at fixed column volume and density.

    Widths follow the relative small circle. The unchanged latitude factor in
    the spherical area element cancels in the ratio, even for oblique opening.
    """
    widths = np.asarray(shoulder_km, dtype=float)
    thickness = np.asarray(thickness_km, dtype=float)
    span = np.asarray(span_km, dtype=float)
    if span.ndim != 1 or not np.all(np.isfinite(span) & (span >= 0)):
        raise ValueError("Expected nonnegative finite opening lengths")
    for field in (widths, thickness):
        if field.shape != (len(span), 2) or not np.all(np.isfinite(field) & (field > 0)):
            raise ValueError("Expected positive finite widths and thicknesses for both shoulders")
    extended = widths + span[:, None] / 2
    return extended, thickness * (widths / extended)
