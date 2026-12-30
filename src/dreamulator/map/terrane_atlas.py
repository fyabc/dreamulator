"""Place a deformable material atlas against independent spherical plate contacts."""

from __future__ import annotations

import sys
from dataclasses import dataclass
from functools import cached_property
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from dreamulator.map.sphere_points import fibonacci_sphere

from ._kernel_runtime import njit
from .paleo_kinematics import rotation_matrices
from .pipeline_types import lonlat_to_xyz
from .plate_transport import _unit
from .spherical_terrain import SphericalCoastGeometry
from .terrane_placement import _transport, atlas_crossings

if TYPE_CHECKING:
    from ._spherical_index import TriangleIndex
    from .plate_transport import SphericalPartition
    from .tectonic_initialization import CrustSources
    from .terrane import MaterialEnvelope, MaterialMesh, TerranePartition
    from .terrane_assembly import TerraneSeeds


def locate_faces(geometry: SphericalPartition, points: np.ndarray) -> np.ndarray:
    """Locate unit vectors in a closed spherical triangulation, in bounded batches."""
    tree = cKDTree(points)
    normals = geometry.normals.reshape(-1, 3, 3)
    result = np.full(len(points), -1, dtype=np.int32)
    for start in range(0, len(geometry.centres), 4096):
        block = slice(start, start + 4096)
        groups = tree.query_ball_point(geometry.centres[block], geometry.cap[block] + 1e-12)
        face = np.repeat(np.arange(start, start + len(groups)), list(map(len, groups)))
        index = np.concatenate(groups).astype(np.intp)
        inside = (np.einsum("ijk,ik->ij", normals[face], points[index]) >= -1e-13).all(axis=1)
        np.maximum.at(result, index[inside], face[inside])
    if np.any(result < 0):
        raise ArithmeticError("Material triangles do not cover the sample directions")
    return result


@njit(cache=True, nogil=True)
def _compiled_inside_cap(points: np.ndarray, pole: np.ndarray, bound: float) -> np.ndarray:
    selected = np.empty(len(points), dtype=np.int64)
    count = 0
    for index, point in enumerate(points):
        if point[0] * pole[0] + point[1] * pole[1] + point[2] * pole[2] > bound:
            selected[count] = index
            count += 1
    return selected[:count]


def _inside_cap(points: np.ndarray, pole: np.ndarray, bound: float) -> np.ndarray:
    if sys.platform != "emscripten":
        return _compiled_inside_cap(points, pole, bound)
    # Pyodide has no LLVM JIT. Preserve the scalar operation order and strict
    # comparison while evaluating a complete column in native NumPy code.
    dot = points[:, 0] * pole[0] + points[:, 1] * pole[1] + points[:, 2] * pole[2]
    return np.flatnonzero(dot > bound)


@dataclass(frozen=True)
class LocalRotations:
    """Each compact rotation preserves area by shifting longitude at fixed polar height."""

    poles: np.ndarray
    sizes: np.ndarray
    angles: np.ndarray

    def apply(self, points: np.ndarray, *, inverse: bool = False) -> np.ndarray:
        result = points.copy()
        for index in range(len(self.poles))[:: -1 if inverse else 1]:
            pole = self.poles[index]
            local = _inside_cap(result, pole, 1 - self.sizes[index] ** 2 / 2)
            height = result[local] @ pole
            distance = 2 * (1 - height) / self.sizes[index] ** 2
            phase = self.angles[index] * (1 - distance[:, None]) ** 2
            if inverse:
                phase = -phase
            radial = result[local] - height[:, None] * pole
            result[local] += (
                np.sin(phase) * np.cross(pole, radial) - 2 * np.sin(phase / 2) ** 2 * radial
            )
        return result


def _joints(
    vertices: np.ndarray, endpoints: np.ndarray, neighbours: np.ndarray, seeds: TerraneSeeds
) -> LocalRotations:
    counts = np.bincount(endpoints.ravel(), minlength=len(vertices))
    junctions = np.flatnonzero((counts > 0) & (counts != 2))
    touches = np.repeat(np.sort(neighbours, axis=1), 2, axis=0)
    poles = vertices[junctions]
    sizes, angles = np.empty(len(poles)), np.empty(len(poles))
    for slot, index in enumerate(junctions):
        sources = np.unique(touches[endpoints.ravel() == index])
        aspect = np.sqrt(seeds.aspect[sources])
        sizes[slot] = np.mean(2 * np.sqrt(seeds.shares[sources]) * aspect)
        first, second = seeds.centres[sources[:2]]
        sense = np.sign(vertices[index] @ np.cross(first, second))
        angles[slot] = sense * np.mean(aspect - 1 / aspect)
    separation = 2 * np.maximum(0, 1 - poles @ poles.T) / sizes**2
    overlap = np.maximum(0, 1 - separation) ** 2
    return LocalRotations(poles, sizes, angles / np.sqrt(np.sum(overlap**2, axis=1)))


def _margin(
    seeds: TerraneSeeds,
    owner: np.ndarray,
    radial: np.ndarray,
    poles: np.ndarray,
    boundary: np.ndarray,
) -> LocalRotations:
    axes = seeds.axes[owner]
    along = (axes * radial).sum(axis=1)
    across = (np.cross(seeds.centres[owner], axes) * radial).sum(axis=1)
    aspect = seeds.aspect[owner]
    moment = along**2 + across**2
    angle = np.divide(
        (aspect - 1 / aspect) * 2 * along * across,
        moment,
        out=np.zeros_like(moment),
        where=moment > 0,
    )
    room = 2 * np.sin(SphericalCoastGeometry(boundary, 1.0).distance_km(poles) / 2)
    sizes = np.minimum(2 * np.sqrt(seeds.shares[owner] * aspect), room)
    potential = abs(angle) * sizes
    group = 4 * owner + 2 * (along < 0) + (across < 0)
    order = np.argsort(-potential, kind="stable")
    first = np.unique(group[order], return_index=True)[1]
    selected: list[int] = []
    for index in order[np.sort(first)]:
        if potential[index] == 0:
            continue
        separation = np.linalg.norm(poles[selected] - poles[index], axis=1)
        if np.all(separation >= np.maximum(sizes[index], sizes[selected])):
            selected.append(int(index))
    return LocalRotations(poles[selected], sizes[selected], angle[selected])


def _reworked(
    edges: np.ndarray,
    sources: np.ndarray,
    seeds: TerraneSeeds,
    original: np.ndarray,
    owner: np.ndarray,
) -> np.ndarray:
    normal = _unit(np.cross(edges[:, 0], edges[:, 1] - edges[:, 0]))
    short = np.cross(seeds.centres, seeds.axes)
    scale = 2 * np.sqrt(seeds.shares) * (1 - 1 / np.sqrt(seeds.aspect))
    contraction = scale[sources] * np.sum(short[sources] * normal[:, None], axis=2) ** 2
    mismatch = abs(contraction[:, :1] - contraction[:, 1:])
    total = contraction.sum(axis=1, keepdims=True)
    widths = np.divide(
        contraction * mismatch, total, out=np.zeros_like(contraction), where=total > 0
    )
    reworked = np.zeros(len(owner), dtype=bool)
    for source in np.unique(sources):
        rows, side = np.nonzero(sources == source)
        points = np.flatnonzero(owner == source + 1)
        if not len(points):
            continue
        samples = original[points]
        middle = _unit(edges[rows].sum(axis=1))
        bound = np.linalg.norm(middle - edges[rows, 0], axis=1) + widths[rows, side]
        hits = cKDTree(samples).query_ball_point(middle, bound)
        face = np.repeat(np.arange(len(rows)), list(map(len, hits)))
        index = np.concatenate(hits).astype(np.intp)
        first, last = edges[rows[face]].transpose(1, 0, 2)
        axis = normal[rows[face]]
        sample = samples[index]
        interior = (np.sum(np.cross(first, sample) * axis, axis=1) >= 0) & (
            np.sum(np.cross(sample, last) * axis, axis=1) >= 0
        )
        distance = np.minimum(
            np.linalg.norm(sample - first, axis=1), np.linalg.norm(sample - last, axis=1)
        )
        sine = abs(np.sum(sample[interior] * axis[interior], axis=1))
        distance[interior] = 2 * np.sin(np.arcsin(np.clip(sine, 0, 1)) / 2)
        reworked[points[index[distance <= widths[rows[face], side[face]]]]] = True
    return reworked


def _placement(table: np.ndarray, boundary: np.ndarray, radius_km: float) -> np.ndarray:
    height, width = table.shape

    def classify(points: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        row = np.clip(((1 - points[:, 1]) * height / 2).astype(np.intp), 0, height - 1)
        col = ((np.arctan2(points[:, 2], points[:, 0]) / (2 * np.pi) + 0.5) * width).astype(
            np.intp
        ) % width
        labels = table[row, col]
        return labels == 1, labels > 0

    north = np.array([0.0, 1.0, 0.0])
    meridians = rotation_matrices(np.deg2rad(np.arange(360))[:, None] * north, 1.0)
    poles = np.stack([_transport(north, point) for point in fibonacci_sphere(256)])
    phases = np.r_[0:32:2, 1:32:2] * (2 * np.pi / 32)
    spins = rotation_matrices(phases[:, None] * north, 1.0)
    matrices = np.vstack((meridians, (poles[None] @ spins[:, None]).reshape(-1, 3, 3)))
    points = _unit(boundary.sum(axis=1))
    lengths = 2 * radius_km * np.arcsin(np.linalg.norm(boundary[:, 0] - boundary[:, 1], axis=1) / 2)
    crossings = atlas_crossings(matrices, points, lengths, classify)
    return np.asarray(matrices[crossings.select()])


@dataclass(frozen=True)
class TerraneAtlas:
    """Material identity and deformation are separate from the kinematic plate owner."""

    mesh: MaterialMesh
    source: np.ndarray
    sources: CrustSources
    joints: LocalRotations
    rotation: np.ndarray
    margin: LocalRotations
    interfaces: np.ndarray
    neighbours: np.ndarray

    @cached_property
    def geometry(self) -> SphericalPartition:
        return self.mesh.partition()

    @cached_property
    def _index(self) -> TriangleIndex:
        from ._spherical_index import TriangleIndex

        geometry = self.geometry
        return TriangleIndex(
            geometry.points.reshape(-1, 3, 3), geometry.centres, geometry.normals.reshape(-1, 3, 3)
        )

    def _locate(self, points: np.ndarray) -> np.ndarray:
        if sys.platform == "emscripten":
            return locate_faces(self.geometry, points)
        faces = self._index.find(points, -1e-13)
        if np.any(faces < 0):
            raise ArithmeticError("Material triangles do not cover the sample directions")
        return faces

    def __getstate__(self) -> dict[str, object]:
        return {
            key: value for key, value in vars(self).items() if key not in ("geometry", "_index")
        }

    def plates_at(self, points: np.ndarray) -> np.ndarray:
        return np.take(self.mesh.plate, self._locate(points))

    def margin_samples(self, spacing_rad: float) -> np.ndarray:
        """Sample continental margins in their present-day positions."""
        land = self.source[self.geometry.neighbours] > 0
        edge = self.geometry.endpoints[land[:, 0] != land[:, 1]]
        if not len(edge):
            return np.empty((0, 3))
        first, last = self.mesh.vertices[edge].transpose(1, 0, 2)
        length = np.linalg.norm(last - first, axis=1)
        count = np.maximum(1, np.ceil(length / spacing_rad).astype(int))
        row = np.repeat(np.arange(len(edge)), count)
        part = (np.arange(len(row)) - np.repeat(count.cumsum() - count, count)) / count[row]
        samples = _unit(first[row] + (last[row] - first[row]) * part[:, None])
        return np.asarray(self.margin.apply(self.joints.apply(samples)) @ self.rotation.T)

    def sources_at(self, points: np.ndarray, *, before_margin: bool = False) -> np.ndarray:
        return np.take(self.source, self._locate(self.origin(points, before_margin=before_margin)))

    def origin(self, points: np.ndarray, *, before_margin: bool = False) -> np.ndarray:
        local = points @ self.rotation
        if not before_margin:
            local = self.margin.apply(local, inverse=True)
        return self.joints.apply(local, inverse=True)

    def sample(self, points: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        original = self.origin(points)
        owner = self.source[self._locate(original)]
        core = np.r_[False, self.sources.is_core][owner]
        changed = _reworked(self.interfaces, self.neighbours, self.sources.seeds, original, owner)
        return owner, core, changed


def anchored_crust(
    partition: TerranePartition, sources: CrustSources, owner: np.ndarray
) -> TerraneAtlas:
    """Keep the author's contour in geographic coordinates, without placement rotations."""
    geometry = partition.geometry
    pairs = owner[geometry.neighbours]
    contact = (pairs[:, 0] != pairs[:, 1]) & (pairs > 0).all(axis=1)
    interfaces = partition.mesh.vertices[geometry.endpoints[contact]]
    fixed = LocalRotations(np.empty((0, 3)), np.empty(0), np.empty(0))
    return TerraneAtlas(
        partition.mesh, owner, sources, fixed, np.eye(3), fixed, interfaces, pairs[contact] - 1
    )


def place_crust(
    envelope: MaterialEnvelope, sources: CrustSources, radius_km: float
) -> TerraneAtlas:
    """Prefer rotations preserving intact nuclei before fitting the outer margin."""
    mesh = envelope.mesh
    geometry = mesh.partition()
    pairs = envelope.source[geometry.neighbours]
    contact = (pairs[:, 0] != pairs[:, 1]) & (pairs > 0).all(axis=1)
    endpoints = geometry.endpoints[contact]
    neighbours = pairs[contact] - 1
    joints = _joints(mesh.vertices, endpoints, neighbours, sources.seeds)
    height = 512
    lon = (np.arange(2 * height) + 0.5) * 180 / height - 180
    lat = np.degrees(np.arcsin(1 - (np.arange(height) + 0.5) * 2 / height))
    probes = np.stack(lonlat_to_xyz(*np.meshgrid(lon, lat)), axis=-1).reshape(-1, 3)
    original = joints.apply(probes, inverse=True)
    owner = envelope.source[locate_faces(geometry, original)]
    table = np.r_[0, np.where(sources.is_core, 1, 3)][owner]
    interfaces = mesh.vertices[endpoints]
    table[_reworked(interfaces, neighbours, sources.seeds, original, owner)] = 2
    plates = mesh.plate[geometry.neighbours]
    boundary = mesh.vertices[geometry.endpoints[plates[:, 0] != plates[:, 1]]]
    rotation = _placement(table.reshape(height, -1), boundary, radius_km)
    coast = (pairs > 0).sum(axis=1) == 1
    radial = _unit(mesh.vertices[geometry.endpoints[coast]].sum(axis=1))
    margin = _margin(
        sources.seeds,
        pairs[coast].max(axis=1) - 1,
        radial,
        joints.apply(radial),
        boundary @ rotation,
    )
    return TerraneAtlas(
        mesh, envelope.source, sources, joints, rotation, margin, interfaces, neighbours
    )
