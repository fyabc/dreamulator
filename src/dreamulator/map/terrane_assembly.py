"""Synthetic terrane contacts with independent spherical area budgets."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .plate_transport import _unit
from .terrane import MaterialEnvelope, MaterialMesh, triangle_area_sr


@dataclass(frozen=True)
class TerraneSeeds:
    """Proposed attachments, not evidence of past collisions or a crustal age field."""

    centres: np.ndarray
    axes: np.ndarray
    aspect: np.ndarray
    shares: np.ndarray
    parents: np.ndarray

    def costs(self, points: np.ndarray) -> np.ndarray:
        """Squared elliptical radius in a Lambert equal-area chart, in globe fractions."""
        return _costs(points, self.centres, self.axes, self.aspect)


def _costs(
    points: np.ndarray, centres: np.ndarray, axes: np.ndarray, aspects: np.ndarray
) -> np.ndarray:
    radial = np.clip(points @ centres.T, -1.0, 1.0)
    major = (points @ axes.T) ** 2
    minor = (points @ np.cross(centres, axes).T) ** 2
    square = major + minor
    stretch = np.divide(
        major / aspects + minor * aspects,
        square,
        out=np.broadcast_to(aspects, square.shape).copy(),
        where=square > np.finfo(float).eps ** 2,
    )
    return np.asarray((1 - radial) * stretch / 2)


def _attachment(
    centres: np.ndarray,
    axes: np.ndarray,
    aspects: np.ndarray,
    shares: np.ndarray,
    position: float,
    samples: int,
) -> tuple[int, np.ndarray, np.ndarray]:
    phase = np.arange(samples) * (2 * np.pi / samples)
    major = np.sqrt(shares * aspects)[:, None] * np.cos(phase)
    minor = np.sqrt(shares / aspects)[:, None] * np.sin(phase)
    chord = major**2 + minor**2
    tangent = major[..., None] * axes[:, None] + minor[..., None] * np.cross(centres, axes)[:, None]
    outline = (1 - 2 * chord[..., None]) * centres[:, None] + 2 * np.sqrt(
        1 - chord[..., None]
    ) * tangent
    start = outline.reshape(-1, 3)
    end = np.roll(outline, -1, axis=1).reshape(-1, 3)
    midpoint = _unit(start + end)
    covered = _costs(midpoint, centres, axes, aspects) < shares
    owner = np.repeat(np.arange(len(centres)), samples)
    covered[np.arange(len(start)), owner] = False
    lengths = 2 * np.arcsin(np.linalg.norm(end - start, axis=1) / 2)
    lengths[covered.any(axis=1)] = 0
    cumulative = np.cumsum(lengths)
    if not cumulative[-1] > 0:
        raise ValueError("No exposed boundary for the proposed attachment")
    index = int(np.searchsorted(cumulative, position * cumulative[-1], side="right"))
    return int(owner[index]), midpoint[index], _unit(end[index] - start[index])


def _satellite_axis(
    origin: np.ndarray, axis: np.ndarray, aspect: float, centre: np.ndarray, tangent: np.ndarray
) -> np.ndarray:
    """Continue the parent's parallel-transported strike only on its two axial tips."""
    along = float(centre @ axis)
    across = float(centre @ np.cross(origin, axis)) * aspect
    if abs(along) <= abs(across):
        return tangent
    weight = along**2 / (along**2 + across**2)
    inherited = axis - along / (1 + origin @ centre) * (origin + centre)
    if inherited @ tangent < 0:
        inherited = -inherited
    return _unit(tangent * (1 - weight) + inherited * weight)


def attach_terranes(
    cores_xyz: np.ndarray,
    axes_xyz: np.ndarray,
    groups: np.ndarray,
    shares: np.ndarray,
    aspects: np.ndarray,
    positions: np.ndarray,
    *,
    samples: int,
    primary: np.ndarray | None = None,
) -> TerraneSeeds:
    """Keep primary contacts tangential; peripheral accretion may continue axial tips."""
    cores, axes, shares, aspects, positions = (
        np.asarray(value, dtype=float)
        for value in (cores_xyz, axes_xyz, shares, aspects, positions)
    )
    groups = np.asarray(groups)
    if cores.ndim != 2 or cores.shape[1] != 3 or not len(cores) or axes.shape != cores.shape:
        raise ValueError("Expected one tangent axis per core")
    if (
        not np.isfinite([cores, axes]).all()
        or not np.allclose(np.linalg.norm([cores, axes], axis=-1), 1, atol=1e-12, rtol=0)
        or np.any(abs((cores * axes).sum(axis=1)) > 1e-12)
    ):
        raise ValueError("Core frames must be orthonormal")
    if (
        groups.ndim != 1
        or groups.dtype.kind not in "iu"
        or not np.array_equal(np.unique(groups), np.arange(len(cores)))
    ):
        raise ValueError("Expected a source group for every core")
    for array in (shares, aspects, positions):
        if array.shape != groups.shape or not np.isfinite(array).all():
            raise ValueError("Expected one finite parameter per source")
    if not np.all((shares > 0) & (aspects >= 1) & (shares * aspects < 1)) or shares.sum() >= 1:
        raise ValueError("Terranes must fit the equal-area chart and leave some ocean")
    if samples < 4 or np.any((positions < 0) | (positions >= 1)):
        raise ValueError("Invalid perimeter sampling or position")
    if primary is not None and primary.shape != groups.shape:
        raise ValueError("Expected one primary flag per source")
    centres = np.empty((len(groups), 3))
    tangents = np.empty_like(centres)
    parents = np.full(len(groups), -1, dtype=np.int64)
    for group, core in enumerate(cores):
        members = np.flatnonzero(groups == group)
        centres[members[0]], tangents[members[0]] = core, axes[group]
        for offset, index in enumerate(members[1:], start=1):
            prior = members[:offset]
            parent, centre, axis = _attachment(
                centres[prior],
                tangents[prior],
                aspects[prior],
                shares[prior],
                positions[index],
                samples,
            )
            host = prior[parent]
            if primary is not None and not primary[index]:
                axis = _satellite_axis(centres[host], tangents[host], aspects[host], centre, axis)
            centres[index], tangents[index], parents[index] = centre, axis, host
    return TerraneSeeds(centres, tangents, aspects, shares, parents)


@dataclass(frozen=True)
class TerraneAssembly:
    """Source zero is ocean; positive face labels index the supplied sources plus one."""

    envelope: MaterialEnvelope
    levels: np.ndarray
    iterations: int


def _coverage(mesh: MaterialMesh, scores: np.ndarray, areas: np.ndarray) -> np.ndarray:
    """Only mixed faces require clipping when measuring a trial set of levels."""
    owners = scores.argmax(axis=1)[mesh.triangles]
    mixed = np.any(owners != owners[:, :1], axis=1)
    total = np.bincount(owners[~mixed, 0], weights=areas[~mixed], minlength=scores.shape[1])
    if mixed.any():
        keep, inverse = np.unique(mesh.triangles[mixed], return_inverse=True)
        local = MaterialMesh(mesh.vertices[keep], inverse.reshape(-1, 3), mesh.plate[mixed])
        split = local.envelope(scores[keep])
        pieces = triangle_area_sr(split.mesh.vertices[split.mesh.triangles])
        total += np.bincount(split.source, weights=pieces, minlength=len(total))
    return np.asarray(total[1:] / (4 * np.pi))


def assemble_terranes(
    mesh: MaterialMesh, seeds: TerraneSeeds, *, preference: np.ndarray | None = None
) -> TerraneAssembly:
    """Balance exclusive areas by a damped inverse secant iteration with fixed ocean level."""
    costs = seeds.costs(mesh.vertices)
    if preference is not None:
        if preference.shape != costs.shape or not np.isfinite(preference).all():
            raise ValueError("Expected one finite preference per vertex and terrane")
        costs -= preference
    areas = triangle_area_sr(mesh.vertices[mesh.triangles])
    if not np.isclose(areas.sum(), 4 * np.pi, atol=1e-10, rtol=0):
        raise ValueError("Expected a full sphere for global terrane budgets")
    target = seeds.shares
    levels = target.copy()
    inverse = np.eye(len(target))
    scores = np.zeros((len(costs), len(target) + 1))
    scores[:, 1:] = levels - costs
    residual = _coverage(mesh, scores, areas) - target
    for iteration in range(64):
        if np.linalg.norm(residual, ord=1) < 1e-10:
            envelope = mesh.envelope(scores)
            pieces = triangle_area_sr(envelope.mesh.vertices[envelope.mesh.triangles])
            actual = np.bincount(envelope.source, weights=pieces, minlength=len(target) + 1)
            if np.linalg.norm(actual[1:] / (4 * np.pi) - target, ord=1) > 1e-9:
                raise ArithmeticError("Reassembled material differs from the fitted budgets")
            return TerraneAssembly(envelope, levels, iteration)
        step = -inverse @ residual
        for _ in range(16):
            scores[:, 1:] = levels + step - costs
            trial = _coverage(mesh, scores, areas) - target
            if np.linalg.norm(trial) < np.linalg.norm(residual):
                break
            step /= 2
        else:
            raise ArithmeticError("Could not decrease the terrane area residual")
        change = trial - residual
        inverse += np.outer(step - inverse @ change, change) / (change @ change)
        levels += step
        residual = trial
    raise ArithmeticError("Terrane area budgets did not converge")
