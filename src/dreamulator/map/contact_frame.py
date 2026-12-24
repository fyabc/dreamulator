"""Finite contact coordinates for terrain consumers, independent of solver cells."""

from __future__ import annotations

from dataclasses import dataclass
from enum import IntEnum
from typing import TYPE_CHECKING

import numpy as np

from .spherical_terrain import SphericalCoastGeometry

if TYPE_CHECKING:
    from .plate_footprint import PlateContacts

_TOLERANCE_RAD = 2e-12


class FootKind(IntEnum):
    OUTSIDE = 0
    INTERIOR = 1
    JOIN = 2
    GAP = 3
    TERMINAL = 4
    JUNCTION = 5
    TRANSITION = 6
    AMBIGUOUS = 7


@dataclass(frozen=True)
class ContactFoot:
    """A unique interior foot repeats its arc. A join retains both incident arcs.

    Distance is geometric, including at unsupported locations. Only assigned feet
    carry a source and a local plate side. Empty side also denotes a point on the line.
    """

    distance_km: np.ndarray
    kind: np.ndarray
    arcs: np.ndarray
    fraction: np.ndarray
    node: np.ndarray
    source: np.ndarray
    plate: np.ndarray

    @property
    def assigned(self) -> np.ndarray:
        return np.asarray(self.source != "")


class ContactFrame:
    """Index the entire graph before testing which arcs can support a given process."""

    def __init__(self, contacts: PlateContacts, source: np.ndarray, *, radius_km: float):
        self.geometry = SphericalCoastGeometry(contacts.endpoints_xyz, radius_km)
        points = self.geometry.geometry.segments
        count = len(points)
        self.source = np.array(source, copy=True)
        self.plates = np.array(contacts.plates, copy=True)
        nodes = np.asarray(contacts.nodes)
        if self.source.shape != (count,) or self.source.dtype.kind != "U":
            raise ValueError("Expected a source identifier or an empty string per arc")
        for labels in (nodes, self.plates):
            if labels.shape != (count, 2) or labels.dtype.kind != "U" or np.any(labels == ""):
                raise ValueError("Expected two named nodes and plates per arc")
            if np.any(labels[:, 0] == labels[:, 1]):
                raise ValueError("Node and plate pairs must have distinct members")
        self.nodes, first, inverse, self.degree = np.unique(
            nodes.ravel(), return_index=True, return_inverse=True, return_counts=True
        )
        self.node_of = inverse.reshape(-1, 2)
        self.vertices = points.reshape(-1, 3)[first]
        if np.any(np.linalg.norm(points - self.vertices[self.node_of], axis=2) > _TOLERANCE_RAD):
            raise ValueError("Inconsistent location for a shared contact node")
        if len(np.unique(np.sort(self.node_of, axis=1), axis=0)) != count:
            raise ValueError("Duplicate contact arc")
        self._ends = np.argsort(inverse, kind="stable")
        self._offset = np.cumsum(self.degree) - self.degree
        poles = np.cross(points[:, 0], points[:, 1] - points[:, 0])
        self._poles = poles / np.linalg.norm(poles, axis=1, keepdims=True)

    def _joins(
        self, result: ContactFoot, rows: np.ndarray, nodes: np.ndarray, points: np.ndarray
    ) -> None:
        ends = self._ends[self._offset[nodes, None] + np.arange(2)]
        arcs = ends // 2
        result.arcs[rows] = arcs
        result.fraction[rows] = ends % 2
        incoming, outgoing = arcs.T
        first, second = ends[:, 0] % 2, ends[:, 1] % 2
        left = self.plates[incoming, 1 - first]
        right = self.plates[incoming, first]
        compatible = (
            (left == self.plates[outgoing, second])
            & (right == self.plates[outgoing, 1 - second])
            & (self.source[incoming] == self.source[outgoing])
        )
        gap = np.any(self.source[arcs] == "", axis=1)
        bisector = self._poles[incoming] * (2 * first[:, None] - 1) + self._poles[outgoing] * (
            1 - 2 * second[:, None]
        )
        valid = compatible & ~gap & (np.linalg.norm(bisector, axis=1) > _TOLERANCE_RAD)
        result.kind[rows[~compatible]] = FootKind.TRANSITION
        result.kind[rows[gap]] = FootKind.GAP
        use = rows[valid]
        result.kind[use] = FootKind.JOIN
        result.source[use] = self.source[incoming[valid]]
        side = np.einsum("ij,ij->i", points[use], bisector[valid])
        result.plate[use] = np.where(side > 0, left[valid], right[valid])

    def measure(self, xyz: np.ndarray, *, maximum_km: float | None = None) -> ContactFoot:
        """Project a batch of unit vectors; never resolve separate equal minima by order."""
        points = np.asarray(xyz, dtype=float)
        if points.ndim != 2 or points.shape[1] != 3:
            raise ValueError("Expected a batch of 3D queries")
        count = len(points)
        result = ContactFoot(
            np.full(count, np.inf),
            np.full(count, FootKind.OUTSIDE, dtype=np.int8),
            np.full((count, 2), -1, dtype=np.int64),
            np.full((count, 2), np.nan),
            np.full(count, -1, dtype=np.int64),
            np.full(count, "", dtype=self.source.dtype),
            np.full(count, "", dtype=self.plates.dtype),
        )
        rows, feet = self.geometry.nearest_feet(
            points, tolerance_rad=_TOLERANCE_RAD, maximum_km=maximum_km
        )
        if not len(rows):
            return result
        result.kind[rows] = FootKind.AMBIGUOUS
        np.minimum.at(result.distance_km, rows, feet.distance_rad * self.geometry.radius_km)
        fraction, index = feet.fraction, feet.segment_index
        sides = feet.side
        endpoint = (fraction == 0) | (fraction == 1)
        vertex = np.full(len(rows), -1, dtype=np.int64)
        vertex[endpoint] = self.node_of[index[endpoint], fraction[endpoint].astype(int)]
        multiple = np.bincount(rows, minlength=count)[rows] > 1
        inside = multiple & (fraction > 0) & (fraction < 1)
        if inside.any():
            extent = len(self.nodes)
            excluded = rows[inside, None] * extent + self.node_of[index[inside]]
            keep = ~endpoint | ~np.isin(rows * extent + vertex, excluded)
            rows, index, fraction = rows[keep], index[keep], fraction[keep]
            vertex, sides = vertex[keep], sides[keep]
        single = np.bincount(rows, minlength=count)[rows] == 1
        interior = single & (fraction > 0) & (fraction < 1)
        where = rows[interior]
        arc = index[interior]
        result.arcs[where] = arc[:, None]
        result.fraction[where] = fraction[interior, None]
        supported = self.source[arc] != ""
        result.kind[where] = np.where(supported, FootKind.INTERIOR, FootKind.GAP)
        result.source[where] = self.source[arc]
        side = (sides[interior][supported] < 0).astype(int)
        result.plate[where[supported]] = self.plates[arc[supported], side]
        start = np.flatnonzero(np.r_[True, rows[1:] != rows[:-1]])
        smallest = np.minimum.reduceat(vertex, start)
        same = (smallest >= 0) & (smallest == np.maximum.reduceat(vertex, start))
        where, nodes = rows[start[same]], smallest[same]
        result.node[where] = nodes
        degree = self.degree[nodes]
        result.kind[where[degree == 1]] = FootKind.TERMINAL
        result.kind[where[degree > 2]] = FootKind.JUNCTION
        join = degree == 2
        self._joins(result, where[join], nodes[join], points)
        result.plate[result.distance_km <= _TOLERANCE_RAD * self.geometry.radius_km] = ""
        return result
