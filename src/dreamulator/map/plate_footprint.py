"""Directed contacts and conservative transfer between two independent spherical tilings."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.spatial import cKDTree

from .plate_transport import SphericalPartition, _intersection


@dataclass(frozen=True)
class PlateContacts:
    """Arcs keyed by persistent endpoint names; the positive half-space is the left side."""

    nodes: np.ndarray
    endpoints_xyz: np.ndarray
    plates: np.ndarray
    faces: np.ndarray


def plate_contacts(
    material: SphericalPartition, node_ids: np.ndarray, plate_ids: np.ndarray
) -> PlateContacts:
    """Emit each source boundary once, without the internal seams of material pieces."""
    nodes, plates = np.asarray(node_ids), np.asarray(plate_ids)
    for labels, count in ((nodes, len(material.vertices)), (plates, len(material.centres))):
        if labels.dtype.kind != "U" or labels.shape != (count,) or np.any(labels == ""):
            raise ValueError("Expected nonempty string labels for all vertices and faces")
    if len(np.unique(nodes)) != len(nodes):
        raise ValueError("Node identifiers must be unique")
    sides = plates[material.neighbours]
    active = sides[:, 0] != sides[:, 1]
    ends = material.endpoints[active]
    faces = material.neighbours[active]
    reverse = nodes[ends[:, 0]] > nodes[ends[:, 1]]
    ends[reverse] = ends[reverse, ::-1]
    faces[reverse] = faces[reverse, ::-1]
    order = np.lexsort((nodes[ends[:, 1]], nodes[ends[:, 0]]))
    ends, faces = ends[order], faces[order]
    return PlateContacts(nodes[ends], material.vertices[ends], plates[faces], faces)


@dataclass(frozen=True)
class FootprintCoverage:
    """A sparse exchange grid, retaining the origin of each fragment in a solver cell."""

    face: np.ndarray
    cell: np.ndarray
    area_km2: np.ndarray

    def distribute(self, total: np.ndarray, face_area_km2: np.ndarray) -> np.ndarray:
        """Split a per-face extensive quantity without merging distinct cell constituents."""
        values, areas = np.asarray(total), np.asarray(face_area_km2)
        if values.shape != areas.shape or areas.shape != (int(self.face.max()) + 1,):
            raise ValueError("Expected one total and one area per material face")
        if np.any(areas <= 0) or not np.isfinite(areas).all() or not np.isfinite(values).all():
            raise ValueError("Expected finite totals and positive finite areas")
        return np.asarray((values / areas)[self.face] * self.area_km2)

    def collect(self, fragments: np.ndarray) -> np.ndarray:
        """Return updated extensive quantities to their original material faces."""
        if np.shape(fragments) != self.face.shape or not np.isfinite(fragments).all():
            raise ValueError("Expected one finite total per fragment")
        return np.bincount(self.face, weights=fragments)


def footprint_coverage(
    material: SphericalPartition,
    solver: SphericalPartition,
    *,
    radius_km: float,
    batch_size: int = 8192,
) -> FootprintCoverage:
    """Clip solver cells to source faces. The two partitions may have unrelated resolutions."""
    if not np.isfinite(radius_km) or radius_km <= 0 or batch_size < 1:
        raise ValueError("Expected a positive finite radius and batch size")
    face_sizes = np.diff(material.offsets)
    tree = cKDTree(solver.centres)
    tolerance = 64 * np.finfo(float).eps
    reach = material.cap + solver.cap.max() + tolerance
    cells, faces, areas = [], [], []
    for start in range(0, len(material.centres), 128):
        stop = min(start + 128, len(material.centres))
        groups = tree.query_ball_point(
            material.centres[start:stop], reach[start:stop], return_sorted=True
        )
        candidates = np.concatenate(groups).astype(np.int64)
        sources = np.repeat(np.arange(start, stop), [len(group) for group in groups])
        for offset in range(0, len(sources), batch_size):
            face = sources[offset : offset + batch_size]
            cell = candidates[offset : offset + batch_size]
            sizes = face_sizes[face]
            margin = np.full(len(face), np.inf)
            for step in range(int(sizes.max())):
                plane = material.normals[material.offsets[face] + np.minimum(step, sizes - 1)]
                distance = np.einsum("ij,ij->i", plane, solver.centres[cell])
                np.minimum(margin, distance, out=margin)
            bound = solver.cap[cell] + tolerance
            area = np.where(margin > bound, solver.area_sr[cell], 0.0)
            partial = abs(margin) <= bound
            if np.any(partial):
                pairs = np.column_stack((cell[partial], face[partial]))
                area[partial] = _intersection(
                    pairs, solver.offsets, solver.points, material.normals, material.offsets
                )
            keep = area > 0
            cells.append(cell[keep])
            faces.append(face[keep])
            areas.append(area[keep])
    face, cell, area = np.concatenate(faces), np.concatenate(cells), np.concatenate(areas)
    for ids, source in ((face, material), (cell, solver)):
        observed = np.bincount(ids, weights=area, minlength=len(source.area_sr))
        if np.any(observed == 0) or not np.allclose(
            observed, source.area_sr, atol=2e-14, rtol=1e-12
        ):
            raise ArithmeticError("Incomplete or overlapping footprint coverage")
    return FootprintCoverage(face, cell, area * radius_km**2)
