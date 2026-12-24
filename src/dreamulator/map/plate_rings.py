"""Triangulate shared minor-arc rings without requiring a star-shaped plate."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import ConvexHull, QhullError

from .plate_transport import _unit
from .terrane import MaterialMesh

if TYPE_CHECKING:
    from collections.abc import Iterator, Sequence

_EPSILON = 128 * np.finfo(float).eps


def contact_rings(endpoints: np.ndarray, owners: np.ndarray) -> list[np.ndarray]:
    """Order unordered shared segments into one simple cycle per local plate index."""
    edges = np.asarray(endpoints)
    pairs = np.asarray(owners)
    if edges.ndim != 2 or edges.shape[1:] != (2,) or edges.shape != pairs.shape or not len(edges):
        raise ValueError("Expected one plate pair per contact edge")
    for indices in (edges, pairs):
        if (
            indices.dtype.kind not in "iu"
            or indices.min() < 0
            or np.any(indices[:, 0] == indices[:, 1])
        ):
            raise ValueError("Expected distinct nonnegative indices")
    labels = np.unique(pairs)
    if not np.array_equal(labels, np.arange(len(labels))):
        raise ValueError("Expected contiguous local plate indices")
    links: list[dict[int, list[int]]] = [{} for _ in labels]
    for (first, last), pair in zip(edges.tolist(), pairs.tolist(), strict=True):
        for owner in pair:
            links[owner].setdefault(first, []).append(last)
            links[owner].setdefault(last, []).append(first)
    rings = []
    for graph in links:
        if any(len(pair) != 2 or pair[0] == pair[1] for pair in graph.values()):
            raise ValueError("Each plate boundary vertex must have exactly two neighbours")
        start = min(graph)
        ring = [start, min(graph[start])]
        while len(ring) < len(graph):
            first, second = graph[ring[-1]]
            following = second if first == ring[-2] else first
            if following == start:
                raise ValueError("Expected a single connected ring per plate")
            ring.append(following)
        rings.append(np.asarray(ring, dtype=np.intp))
    return rings


def _projection(points: np.ndarray) -> np.ndarray:
    """Use a gnomonic chart, where minor great-circle arcs are line segments."""
    pole = points.mean(axis=0)
    if np.min(points @ pole) <= _EPSILON:
        try:
            hull = ConvexHull(points)
        except QhullError as error:
            raise ValueError("No stable open hemisphere for this ring") from error
        best = hull.equations[np.argmax(hull.equations[:, -1])]
        pole = -best[:3]
    depths = points @ pole
    if np.min(depths) <= _EPSILON:
        raise ValueError("Split a ring spanning more than an open hemisphere")
    pole = _unit(pole)
    east = _unit(np.cross(pole, np.eye(3)[np.argmin(abs(pole))]))
    basis = np.stack((east, np.cross(pole, east)))
    chart = (points @ basis.T) / depths[:, None]
    scale = np.max(np.linalg.norm(chart, axis=1))
    if scale <= _EPSILON:
        raise ValueError("Coincident ring vertices")
    return np.asarray(chart / scale)


def _cross(first: np.ndarray, last: np.ndarray) -> np.ndarray:
    return np.asarray(first[..., 0] * last[..., 1] - first[..., 1] * last[..., 0])


def _crossing_edges(points: np.ndarray) -> Iterator[tuple[int, int]]:
    ends = np.roll(points, -1, axis=0)
    lower = np.minimum(points, ends)
    upper = np.maximum(points, ends)
    if np.any(np.linalg.norm(ends - points, axis=1) <= _EPSILON):
        raise ValueError("Coincident ring vertices")
    outgoing = ends - points
    incoming = np.roll(outgoing, 1, axis=0)
    if np.any(
        (abs(_cross(incoming, outgoing)) <= _EPSILON) & (np.sum(incoming * outgoing, axis=1) < 0)
    ):
        raise ValueError("Ring edges backtrack")
    order = np.argsort(lower[:, 0], kind="stable")
    cutoffs = np.searchsorted(lower[order, 0], upper[order, 0] + _EPSILON, side="right")
    for position, index in enumerate(order):
        others = order[position + 1 : cutoffs[position]]
        delta = abs(others - index)
        mask = (delta > 1) & (delta < len(points) - 1)
        mask &= (upper[others, 1] + _EPSILON >= lower[index, 1]) & (
            lower[others, 1] <= upper[index, 1] + _EPSILON
        )
        if not mask.any():
            continue
        others = others[mask]
        first = ends[index] - points[index]
        second = ends[others] - points[others]
        side = _cross(first, points[others] - points[index])
        far = _cross(first, ends[others] - points[index])
        near = _cross(second, points[index] - points[others])
        last = _cross(second, ends[index] - points[others])
        touches = (np.minimum(side, far) <= _EPSILON) & (np.maximum(side, far) >= -_EPSILON)
        touches &= (np.minimum(near, last) <= _EPSILON) & (np.maximum(near, last) >= -_EPSILON)
        for other in others[touches]:
            yield int(index), int(other)


def _check_simple(points: np.ndarray) -> None:
    if next(_crossing_edges(points), None) is not None:
        raise ValueError("Ring edges cross or touch")


def _ears(points: np.ndarray) -> np.ndarray:
    before = np.roll(points, 1, axis=0)
    after = np.roll(points, -1, axis=0)
    convex = _cross(points - before, after - points) > _EPSILON
    candidates = np.flatnonzero(convex)
    obstacles = np.flatnonzero(~convex)
    if not len(obstacles):
        return candidates
    blocked = np.zeros(len(candidates), dtype=bool)
    for start in range(0, len(candidates), 128):
        group = candidates[start : start + 128]
        first, tip, last = before[group, None], points[group, None], after[group, None]
        probe = points[obstacles]
        inside = _cross(tip - first, probe - first) >= -_EPSILON
        inside &= _cross(last - tip, probe - tip) >= -_EPSILON
        inside &= _cross(first - last, probe - last) >= -_EPSILON
        distance = abs(group[:, None] - obstacles)
        inside &= (distance > 1) & (distance < len(points) - 1)
        blocked[start : start + len(group)] = inside.any(axis=1)
    return candidates[~blocked]


def _triangulate(vertices: np.ndarray, ring: np.ndarray) -> np.ndarray:
    if ring.ndim != 1 or len(ring) < 3 or ring.dtype.kind not in "iu":
        raise ValueError("Expected at least three vertex indices per ring")
    if np.min(ring) < 0 or np.max(ring) >= len(vertices) or len(np.unique(ring)) != len(ring):
        raise ValueError("A ring must reference distinct existing vertices")
    ring = np.roll(ring.astype(np.intp), -int(ring.argmin()))
    points = _projection(vertices[ring])
    _check_simple(points)
    if _cross(points, np.roll(points, -1, axis=0)).sum() < 0:
        ring = np.roll(ring[::-1], 1)
        points = np.roll(points[::-1], 1, axis=0)
    triangles = []
    while len(ring) > 3:
        chosen = np.zeros(len(ring), dtype=bool)
        for index in _ears(points):
            if not chosen[index - 1] and not chosen[(index + 1) % len(ring)]:
                chosen[index] = True
        if not chosen.any():
            raise ValueError("Ring has no nondegenerate ear")
        if len(ring) == 4 and chosen.sum() == 2:
            chosen[np.flatnonzero(chosen)[-1]] = False
        corners = np.column_stack((np.roll(ring, 1), ring, np.roll(ring, -1)))
        triangles.append(corners[chosen])
        points, ring = points[~chosen], ring[~chosen]
    if _cross(points[1] - points[0], points[2] - points[0]) <= _EPSILON:
        raise ValueError("Degenerate final triangle")
    triangles.append(ring[None])
    return np.vstack(triangles)


def plate_ring_mesh(vertices_xyz: np.ndarray, rings: Sequence[np.ndarray]) -> MaterialMesh:
    """Build a closed material cover from single simple rings with shared vertex indices.

    Rings omit the duplicate closing vertex. Their order gives local plate indices.
    Either winding is accepted. Each plate must fit inside an open hemisphere.
    """
    vertices = np.asarray(vertices_xyz, dtype=float)
    if vertices.ndim != 2 or vertices.shape[1:] != (3,) or not len(rings):
        raise ValueError("Expected spherical vertices and nonempty plate rings")
    if not np.all(abs(np.linalg.norm(vertices, axis=1) - 1) <= _EPSILON):
        raise ValueError("Plate vertices must be unit vectors")
    boundaries = [np.asarray(ring) for ring in rings]
    meshes = [_triangulate(vertices, ring) for ring in boundaries]
    edges = np.vstack([np.column_stack((ring, np.roll(ring, -1))) for ring in boundaries])
    _, counts = np.unique(np.sort(edges, axis=1), axis=0, return_counts=True)
    if np.any(counts != 2):
        raise ValueError("Every boundary edge must be shared by two plates")
    owners = np.repeat(np.arange(len(meshes)), [len(faces) for faces in meshes])
    mesh = MaterialMesh(vertices, np.vstack(meshes), owners)
    mesh.partition()
    return mesh
