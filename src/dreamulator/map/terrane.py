"""Conforming spherical cuts for material footprints crossing rigid plate boundaries."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.optimize import brentq
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components

from .plate_transport import SphericalPartition, _unit, spherical_partition


def triangle_area_sr(points: np.ndarray) -> np.ndarray:
    """Unsigned solid angles of convex minor triangles with unit-vector vertices."""
    first, second, third = np.moveaxis(points, -2, 0)
    cross = np.cross(second - first, third - first)
    numerator = np.sum(first * cross, axis=-1)
    denominator = np.sum((first + second) * (first + third), axis=-1)
    return np.asarray(2 * np.arctan2(abs(numerator), denominator))


def _split(
    vertices: np.ndarray, triangles: np.ndarray, cuts: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Retriangulate each face using the shared cut on each outgoing edge, or -1."""
    counts = np.sum(cuts >= 0, axis=1)
    parent = np.repeat(np.arange(len(triangles)), counts + 1)
    start = np.cumsum(counts + 1) - counts - 1
    result = np.empty((len(parent), 3), dtype=np.int64)
    result[start[counts == 0]] = triangles[counts == 0]
    for number in (1, 2, 3):
        rows = np.flatnonzero(counts == number)
        if not len(rows):
            continue
        if number == 2:
            origin = (np.argmin(cuts[rows], axis=1) + 1) % 3
        else:
            origin = np.argmax(cuts[rows] >= 0, axis=1)
        order = (origin[:, None] + np.arange(3)) % 3
        first, second, third = triangles[rows[:, None], order].T
        low, middle, high = cuts[rows[:, None], order].T
        offset = start[rows]
        if number == 1:
            result[offset] = np.column_stack((first, low, third))
            result[offset + 1] = np.column_stack((low, second, third))
        elif number == 2:
            result[offset] = np.column_stack((low, second, middle))
            shorter = np.sum(vertices[first] * vertices[middle], axis=1) >= np.sum(
                vertices[third] * vertices[low], axis=1
            )
            result[offset + 1] = np.column_stack((first, low, np.where(shorter, middle, third)))
            result[offset + 2] = np.column_stack((np.where(shorter, first, low), middle, third))
        else:
            result[offset] = np.column_stack((first, low, high))
            result[offset + 1] = np.column_stack((low, second, middle))
            result[offset + 2] = np.column_stack((high, middle, third))
            result[offset + 3] = np.column_stack((low, middle, high))
    return result, parent


def _edges(triangles: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    keys, stride = triangle_edge_keys(triangles)
    unique, inverse = np.unique(keys, return_inverse=True)
    edges = np.column_stack(np.divmod(unique, stride)).astype(triangles.dtype, copy=False)
    return edges, inverse.reshape(-1, 3)


def triangle_edge_keys(triangles: np.ndarray) -> tuple[np.ndarray, int]:
    """Encode undirected vertex pairs in lexicographic order for one-dimensional sorting."""
    stride = int(triangles.max(initial=0)) + 1
    ends = np.sort(triangles[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2), axis=1)
    return ends[:, 0].astype(np.int64) * stride + ends[:, 1], stride


def _sides(delta: np.ndarray, triangles: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Return face signs and a mask of faces requiring a contour cut."""
    first, second, third = delta[triangles].T
    below = (first < 0) | (second < 0) | (third < 0)
    above = (first > 0) | (second > 0) | (third > 0)
    return above.astype(np.int8) - below, above & below


@dataclass(frozen=True)
class MaterialMesh:
    """A triangular cover with one kinematic owner per face, not one crust type per plate."""

    vertices: np.ndarray
    triangles: np.ndarray
    plate: np.ndarray

    def partition(self) -> SphericalPartition:
        centres = _unit(self.vertices[self.triangles].sum(axis=1))
        return spherical_partition(centres, self.vertices, self.triangles.tolist())

    def refine_interfaces(self, labels: np.ndarray) -> MaterialMesh:
        """Bisect the edges of mixed-label triangles once, sharing cuts with neighbours."""
        labels = np.asarray(labels)
        if labels.shape != (len(self.vertices),):
            raise ValueError("Expected one origin label per vertex")
        corners = labels[self.triangles]
        mixed = np.any(corners != corners[:, :1], axis=1)
        if not mixed.any():
            return self
        edges, inverse = _edges(self.triangles)
        split = np.zeros(len(edges), dtype=bool)
        split[inverse[mixed]] = True
        return self._bisect(edges, inverse, split)

    def _bisect(self, edges: np.ndarray, inverse: np.ndarray, split: np.ndarray) -> MaterialMesh:
        cuts = np.full(len(edges), -1, dtype=np.int64)
        cuts[split] = len(self.vertices) + np.arange(split.sum())
        midpoint = _unit(self.vertices[edges[split]].sum(axis=1))
        vertices = np.vstack((self.vertices, midpoint))
        triangles, parent = _split(vertices, self.triangles, cuts[inverse])
        return MaterialMesh(vertices, triangles, self.plate[parent])

    def refine(self, maximum_rad: float) -> MaterialMesh:
        """Bisect long arcs simultaneously on both sides, preserving all original contacts."""
        if not 0 < maximum_rad <= np.pi:
            raise ValueError("Expected a positive angular edge bound no greater than pi")
        mesh = self
        limit = 2 * np.sin(maximum_rad / 2)
        while True:
            edges, inverse = _edges(mesh.triangles)
            first, last = mesh.vertices[edges].transpose(1, 0, 2)
            split = np.linalg.norm(first - last, axis=1) > limit
            if not split.any():
                return mesh
            mesh = mesh._bisect(edges, inverse, split)

    def _scores(self, values: np.ndarray) -> np.ndarray:
        scores = np.asarray(values, dtype=float)
        if scores.shape != (len(self.vertices),) or not np.all(np.isfinite(scores)):
            raise ValueError("Expected one finite score per vertex")
        return scores

    def envelope(self, values: np.ndarray) -> MaterialEnvelope:
        """Interpolate each source on its original chord faces before taking the maximum.

        A new unit vertex is a positive linear combination of two old directions.
        Apply those same coefficients to both the score numerators and the common
        denominator so radial projection never changes a source's level sets.
        """
        scores = np.asarray(values, dtype=float)
        if (
            scores.ndim != 2
            or scores.shape[0] != len(self.vertices)
            or not scores.shape[1]
            or not np.isfinite(scores).all()
        ):
            raise ValueError("Expected finite scores per vertex for at least one source")
        mesh = self
        parent = np.arange(len(self.triangles))
        owner = np.zeros(len(parent), dtype=np.intp)
        weights = np.ones(len(self.vertices))
        best = scores[:, 0]
        for index in range(1, scores.shape[1]):
            delta = scores[: len(best), index] - best
            mesh, faces, signed, edges, coefficients = mesh._divide(delta)
            owner = np.where(signed > 0, index, owner[faces])
            parent = parent[faces]
            if not len(edges):
                best = np.maximum(best, scores[: len(best), index])
                continue
            added = np.einsum("ij,ijk->ik", coefficients, scores[edges])
            weights = np.r_[weights, np.sum(coefficients * weights[edges], axis=1)]
            if len(weights) > len(scores):
                capacity = max(len(weights), 2 * len(scores))
                expanded = np.empty((capacity, scores.shape[1]))
                expanded[: len(best)] = scores[: len(best)]
                scores = expanded
            scores[len(best) : len(weights)] = added
            best = np.r_[np.maximum(best, scores[: len(best), index]), added[:, index]]
        return MaterialEnvelope(mesh, best / weights, weights, parent, owner)

    def threshold(self, values: np.ndarray, fraction: float) -> float:
        """Solve by exact clipped solid angle for a piecewise linear field on radial faces."""
        return self._threshold(self._scores(values), fraction, None)

    def _threshold(self, scores: np.ndarray, fraction: float, weights: np.ndarray | None) -> float:
        if not 0 < fraction < 1:
            raise ValueError("Expected an interior area fraction")
        ordered = np.take_along_axis(self.triangles, np.argsort(scores[self.triangles]), axis=1)
        heights = scores[ordered]
        points = self.vertices[ordered]
        areas = triangle_area_sr(points)
        target = fraction * areas.sum()

        def residual(level: float) -> float:
            mixed = (heights[:, 0] < level) & (heights[:, 2] > level)
            total = areas[heights[:, 0] >= level].sum()
            if not mixed.any():
                return float(total - target)
            above = heights[mixed, 1] <= level
            order = np.where(above[:, None], [2, 1, 0], [0, 1, 2])
            rows = np.flatnonzero(mixed)[:, None]
            corners = points[rows, order]
            delta = abs(heights[rows, order] - level)
            if weights is not None:
                delta *= weights[ordered[rows, order]]
            crossings = _unit(
                corners[:, :1] * delta[:, 1:, None] + corners[:, 1:] * delta[:, :1, None]
            )
            small = triangle_area_sr(np.concatenate((corners[:, :1], crossings), axis=1))
            return float(total + np.where(above, small, areas[mixed] - small).sum() - target)

        low, high = float(scores.min()), float(scores.max())
        if low == high or residual(high) > 0:
            raise ValueError("A flat score plateau prevents the requested area split")
        result = float(brentq(residual, low, high, xtol=(high - low) * np.finfo(float).eps))
        if abs(residual(result)) > 1e-10:
            raise ValueError("A flat score plateau prevents the requested area split")
        return result

    def _divide(
        self, delta: np.ndarray
    ) -> tuple[MaterialMesh, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        delta[abs(delta) <= 16 * np.finfo(float).eps * abs(delta).max()] = 0
        signed, mixed = _sides(delta, self.triangles)
        if not mixed.any():
            empty = np.empty((0, 2), dtype=np.intp)
            return self, np.arange(len(signed)), signed, empty, empty.astype(float)
        crossing_faces = self.triangles[mixed]
        edges, inverse = _edges(crossing_faces)
        lower, upper = delta[edges].T
        split = ((lower < 0) & (upper > 0)) | ((lower > 0) & (upper < 0))
        first, last = self.vertices[edges[split]].transpose(1, 0, 2)
        raw = first * abs(upper[split, None]) + last * abs(lower[split, None])
        crossing = _unit(raw)
        coefficients = abs(delta[edges[split, ::-1]]) / np.linalg.norm(raw, axis=1, keepdims=True)
        cuts = np.full(len(edges), -1, dtype=np.int64)
        cuts[split] = len(self.vertices) + np.arange(len(crossing))
        vertices = np.vstack((self.vertices, crossing))
        children, local_parent = _split(vertices, crossing_faces, cuts[inverse])
        child_signs, unresolved = _sides(np.r_[delta, np.zeros(len(crossing))], children)
        if unresolved.any():
            raise ArithmeticError("A material triangle straddles an unresolved contour")
        counts = np.ones(len(signed), dtype=np.intp)
        counts[mixed] = np.bincount(local_parent)
        parent = np.repeat(np.arange(len(signed)), counts)
        changed = mixed[parent]
        triangles = self.triangles[parent]
        triangles[changed] = children
        signed = signed[parent]
        signed[changed] = child_signs
        material = MaterialMesh(vertices, triangles, self.plate[parent])
        return material, parent, signed, edges[split], coefficients

    def cut(self, values: np.ndarray, level: float) -> TerranePartition:
        """Cut at a common score without snapping the contour to the material triangulation."""
        if not np.isfinite(level):
            raise ValueError("Expected a finite contour level")
        material, parent, signed, _, _ = self._divide(self._scores(values) - level)
        land = signed >= 0
        partition = material.partition()
        neighbours = partition.neighbours
        same = land[neighbours[:, 0]] == land[neighbours[:, 1]]
        adjacency = csr_matrix(
            (np.ones(same.sum()), tuple(neighbours[same].T)), shape=(len(land), len(land))
        )
        _, component = connected_components(adjacency, directed=False)
        return TerranePartition(material, partition, parent, land, component)


@dataclass(frozen=True)
class MaterialEnvelope:
    """A conforming maximum of source fields, with original face and source indices."""

    mesh: MaterialMesh
    scores: np.ndarray
    weights: np.ndarray
    parent_face: np.ndarray
    source: np.ndarray

    def threshold(self, fraction: float) -> float:
        return self.mesh._threshold(self.scores, fraction, self.weights)

    def cut(self, level: float) -> TerranePartition:
        if not np.isfinite(level):
            raise ValueError("Expected a finite contour level")
        result = self.mesh.cut((self.scores - level) * self.weights, 0.0)
        return TerranePartition(
            result.mesh,
            result.geometry,
            self.parent_face[result.parent_face],
            result.continental,
            result.component,
            self.source[result.parent_face],
        )


@dataclass(frozen=True)
class TerranePartition:
    """Connected pre-motion domains. Component indices are local, not persistent world IDs."""

    mesh: MaterialMesh
    geometry: SphericalPartition
    parent_face: np.ndarray
    continental: np.ndarray
    component: np.ndarray
    source: np.ndarray | None = None

    def split_contacts(self) -> np.ndarray:
        """Return edge indices whose two sides transport a single continental parent."""
        first, last = self.geometry.neighbours.T
        return np.flatnonzero(
            self.continental[first]
            & (self.component[first] == self.component[last])
            & (self.mesh.plate[first] != self.mesh.plate[last])
        )

    def mass_kg(
        self, thickness_km: np.ndarray, density_kg_m3: np.ndarray, *, radius_km: float
    ) -> np.ndarray:
        """Integrate a thin column per material face, keeping thickness and density independent."""
        if not np.isfinite(radius_km) or radius_km <= 0:
            raise ValueError("Expected a positive finite radius")
        for field in (thickness_km, density_kg_m3):
            if np.shape(field) != self.component.shape or not np.all(
                np.isfinite(field) & (field > 0)
            ):
                raise ValueError("Expected a positive finite thickness and density per face")
        return np.asarray(self.geometry.area_sr * radius_km**2 * thickness_km * density_kg_m3 * 1e9)
