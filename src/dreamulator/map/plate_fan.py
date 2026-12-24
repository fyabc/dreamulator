"""A grid-independent spherical plate partition with prescribed solid angles."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import ConvexHull, QhullError

from .terrane import MaterialMesh

if TYPE_CHECKING:
    from .pipeline_types import TerrainPipelineConfig
    from .plate_transport import SphericalPartition


def _unit(points: np.ndarray) -> np.ndarray:
    return np.asarray(points / np.linalg.norm(points, axis=-1, keepdims=True))


@dataclass(frozen=True)
class PlateFan:
    """Each plate maximizes the dot product with one weighted direction on the sphere."""

    sites: np.ndarray
    junctions: np.ndarray
    incident: np.ndarray
    endpoints: np.ndarray
    owners: np.ndarray
    interiors: np.ndarray
    area_sr: np.ndarray

    def material_mesh(self) -> MaterialMesh:
        """Split convex plates into material faces without introducing new plate contacts."""
        vertices = np.vstack((self.junctions, self.interiors))
        plate = self.owners.ravel()
        regions = np.column_stack(
            (np.repeat(self.endpoints, 2, axis=0), plate + len(self.junctions))
        )
        return MaterialMesh(vertices, regions, plate)

    def triangles(self) -> tuple[SphericalPartition, np.ndarray]:
        mesh = self.material_mesh()
        return mesh.partition(), mesh.plate

    def interior_directions(self) -> np.ndarray:
        """Replace exterior sites by their area-centroid directions for one new solve.

        The first moment of a spherical polygon is half the sum of edge lengths
        times inward unit conormals. The shared bisector of two weighted sites
        has inward normal proportional to their difference. No cell quadrature
        or preferred geographic axis is needed.
        """
        first, last = self.junctions[self.endpoints].transpose(1, 0, 2)
        length = 2 * np.arctan2(
            np.linalg.norm(last - first, axis=1), np.linalg.norm(last + first, axis=1)
        )
        left, right = self.owners.T
        inward = _unit(self.sites[left] - self.sites[right])
        contribution = 0.5 * length[:, None] * inward
        moments = np.zeros_like(self.sites)
        np.add.at(moments, left, contribution)
        np.add.at(moments, right, -contribution)
        directions = _unit(self.sites)
        exterior = np.zeros(len(directions), dtype=bool)
        exterior[left[np.einsum("ij,ij->i", directions[left], inward) < 0]] = True
        exterior[right[np.einsum("ij,ij->i", directions[right], inward) > 0]] = True
        directions[exterior] = _unit(moments[exterior])
        return directions

    def area_jacobian(self) -> np.ndarray:
        """Derivative of solid angle with respect to log site radius.

        On an edge shared by i and j, a unit log increment at i sweeps a strip
        of width (site_i dot x) / |site_i - site_j|. The integral of x along
        the edge equals its unit midpoint times twice the sine of its half angle.
        """
        first, last = self.junctions[self.endpoints].transpose(1, 0, 2)
        left, right = self.sites[self.owners].transpose(1, 0, 2)
        integral = _unit(first + last) * np.linalg.norm(first - last, axis=1, keepdims=True)
        weight = np.einsum("ij,ij->i", integral, left) / np.linalg.norm(left - right, axis=1)
        matrix = np.zeros((len(self.sites), len(self.sites)))
        matrix[tuple(self.owners.T)] = -weight
        matrix += matrix.T
        np.fill_diagonal(matrix, -matrix.sum(axis=1))
        return matrix


def _fan(sites: np.ndarray) -> PlateFan:
    try:
        hull = ConvexHull(sites)
    except QhullError as exc:
        raise ValueError("Plate directions must span three dimensions") from exc
    if len(hull.vertices) != len(sites) or np.any(hull.equations[:, 3] >= 0):
        raise ValueError("Weighted directions must surround the origin and retain every plate")
    incident = np.sort(hull.simplices, axis=1)
    order = np.lexsort(incident.T[::-1])
    incident = incident[order]
    junctions = _unit(hull.equations[order, :3])
    count = len(junctions)
    owner = np.repeat(np.arange(count), 3)
    pairs = incident[:, [[0, 1], [0, 2], [1, 2]]].reshape(-1, 2)
    order = np.lexsort(pairs.T[::-1])
    endpoints = owner[order].reshape(-1, 2)
    owners = pairs[order[::2]]
    first, last = junctions[endpoints].transpose(1, 0, 2)
    if np.any(np.linalg.norm(first - last, axis=1) <= 1e-10):
        raise ValueError("Degenerate junctions need an explicit multiway topology")
    middle = np.zeros_like(sites)
    np.add.at(middle, incident.ravel(), np.repeat(junctions, 3, axis=0))
    interiors = _unit(middle)
    centres = interiors[owners]
    cross = np.cross(first, last - first)
    numerator = abs(np.einsum("ijk,ik->ij", centres, cross))
    denominator = ((centres + first[:, None]) * (centres + last[:, None])).sum(axis=2)
    triangles = 2 * np.arctan2(numerator, denominator)
    area = np.bincount(owners.ravel(), weights=triangles.ravel(), minlength=len(sites))
    if np.any(area <= 0) or abs(area.sum() - 4 * np.pi) > 1e-10:
        raise ValueError("Plate areas do not close on the sphere")
    return PlateFan(sites, junctions, incident, endpoints, owners, interiors, area)


def solve_plate_fan(directions_xyz: np.ndarray, shares: np.ndarray | None = None) -> PlateFan:
    """Solve in the zero-mean log-radius gauge. No target means ordinary nearest direction."""
    directions = np.asarray(directions_xyz, dtype=float)
    if directions.ndim != 2 or directions.shape[1] != 3 or len(directions) < 4:
        raise ValueError("Expected at least four 3D directions")
    if not np.allclose(np.linalg.norm(directions, axis=1), 1, rtol=0, atol=1e-10):
        raise ValueError("Expected finite unit directions")
    directions = _unit(directions)
    fan = _fan(directions)
    if shares is None:
        return fan
    fractions = np.asarray(shares, dtype=float)
    if (
        fractions.shape != (len(directions),)
        or not np.isfinite(fractions).all()
        or np.any(fractions <= 0)
        or np.any(fractions >= 0.5)
        or abs(fractions.sum() - 1) > 1e-12
    ):
        raise ValueError("Expected positive normalized plate shares below a hemisphere")
    target = 4 * np.pi * fractions
    weights = np.zeros(len(directions))
    for _ in range(80):
        residual = target - fan.area_sr
        if np.max(abs(residual)) < 1e-12:
            return fan
        delta = np.linalg.solve(fan.area_jacobian() + 1.0 / len(directions), residual)
        for step in range(40):
            trial = weights + delta / 2**step
            trial -= trial.mean()
            if np.max(abs(trial)) > 30:
                continue
            try:
                updated = _fan(directions * np.exp(trial[:, None]))
            except ValueError:
                continue
            if np.linalg.norm(target - updated.area_sr) < np.linalg.norm(residual):
                weights, fan = trial, updated
                break
        else:
            break
    raise ArithmeticError("Solid-angle solve failed; no plate may be removed to fit the targets")


def independent_directions(count: int, rng: np.random.Generator) -> np.ndarray:
    """Sample isotropic sites without a size-dependent exclusion radius.

    Condition only on surrounding the origin, required by the positive radial
    weights of the area solve. Four sites have the lowest acceptance (1/8);
    256 attempts bound the numerical failure probability below 2e-15.
    """
    if count < 4:
        raise ValueError("At least four directions must surround the origin")
    for _ in range(256):
        sites = _unit(rng.standard_normal((count, 3)))
        if np.all(ConvexHull(sites).equations[:, 3] < 0):
            return sites
    raise ArithmeticError("Failed to sample directions surrounding the origin")


def spread_directions(shares: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Place large plates first, maximizing clearance from their equivalent spherical caps.

    Random probes are numerical starting directions, not a discretization of the
    final boundary. A spherical cap with fraction f has angular radius acos(1-2f).
    """
    fractions = np.asarray(shares, dtype=float)
    if (
        fractions.ndim != 1
        or len(fractions) < 4
        or np.any(fractions <= 0)
        or not np.isclose(fractions.sum(), 1, atol=1e-12, rtol=0)
    ):
        raise ValueError("Expected at least four positive normalized area fractions")
    size = len(fractions)
    probes = _unit(rng.standard_normal((size**2, 3)))
    clearance = np.full(len(probes), np.inf)
    directions = np.empty((size, 3))
    for index in np.argsort(-fractions, kind="stable"):
        choice = int(np.argmax(clearance))
        directions[index] = probes[choice]
        radius = np.arccos(1 - 2 * fractions[index])
        angles = np.arccos(np.clip(probes @ directions[index], -1, 1))
        np.minimum(clearance, angles - radius, out=clearance)
        clearance[choice] = -np.inf
    return directions


def authored_directions(
    config: TerrainPipelineConfig, probes_xyz: np.ndarray, *, raster_bias: np.ndarray | None = None
) -> np.ndarray:
    """Select nuclei from geography probes; only the directions survive into the partition."""
    from .geography import plate_geography_at_xyz
    from .plate_generator import geography_seed_indices

    if config.geography is None:
        raise ValueError("Expected an authored geography")
    probes = np.asarray(probes_xyz, dtype=float)
    field, score = plate_geography_at_xyz(probes, config, raster_bias=raster_bias)
    target = config.geography.land_fraction_target or config.target_land_fraction
    land = np.zeros(len(probes), bool)
    land[np.argsort(score)[::-1][: round(target * len(land))]] = True
    faces = ConvexHull(probes).simplices
    pairs = faces[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2)
    same = land[pairs[:, 0]] == land[pairs[:, 1]]
    interior = np.ones(len(probes), bool)
    interior[pairs[~same]] = False
    graph = csr_matrix(
        (np.ones(same.sum()), tuple(pairs[same].T)), shape=(len(probes), len(probes))
    )
    _, labels = connected_components(graph, directed=False)
    groups: dict[int, list[int]] = {}
    for index, label in enumerate(labels):
        groups.setdefault(int(label), []).append(index)
    indices = geography_seed_indices(
        probes, field, interior, list(groups.values()), config.num_plates
    )
    if len(indices) != config.num_plates:
        raise ValueError("Not enough interior probes for all requested plates")
    return np.asarray(probes[indices])
