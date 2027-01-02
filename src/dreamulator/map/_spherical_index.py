"""Conservative Cartesian buckets for repeated queries on spherical triangles."""

from __future__ import annotations

import sys
from typing import TYPE_CHECKING

import numpy as np
from scipy.sparse import csr_matrix

from ._kernel_runtime import njit

if TYPE_CHECKING:
    from collections.abc import Iterator


def bucket_pairs(first: np.ndarray, stop: np.ndarray) -> Iterator[tuple[np.ndarray, np.ndarray]]:
    """Yield query and candidate IDs in row order, even across a very dense bucket."""
    ends = np.cumsum(stop - first, dtype=np.int64)
    if not len(ends):
        return
    base = stop - ends
    for start in range(0, int(ends[-1]), 65536):
        slots = np.arange(start, min(start + 65536, int(ends[-1])), dtype=np.int64)
        rows = np.searchsorted(ends, slots, side="right")
        yield rows, slots + base[rows]


@njit(cache=True, nogil=True)
def _find(
    points: np.ndarray,
    size: int,
    offsets: np.ndarray,
    faces: np.ndarray,
    normals: np.ndarray,
    tolerance: float,
) -> np.ndarray:
    result = np.full(len(points), -1, np.int32)
    for index, point in enumerate(points):
        key = 0
        for axis in range(3):
            coord = int((point[axis] + 1) * (size / 2))
            key = key * size + min(size - 1, max(0, coord))
        for slot in range(offsets[key + 1] - 1, offsets[key] - 1, -1):
            face = faces[slot]
            for edge in normals[face]:
                if point[0] * edge[0] + point[1] * edge[1] + point[2] * edge[2] < tolerance:
                    break
            else:
                result[index] = face
                break
    return result


class TriangleIndex:
    def __init__(self, vertices: np.ndarray, centres: np.ndarray, normals: np.ndarray) -> None:
        """A normalized convex combination moves at most 1 - min(dot(vertex, centre))."""
        self.normals = normals
        size = min(128, max(4, int(np.sqrt(len(vertices) / 8))))
        slack = 1 - np.einsum("ijk,ik->ij", vertices, centres).min(axis=1, keepdims=True) + 1e-12
        lower = vertices.min(axis=1) - slack
        upper = vertices.max(axis=1) + slack
        while True:
            first = np.clip(((lower + 1) * (size / 2)).astype(int), 0, size - 1)
            last = np.clip(((upper + 1) * (size / 2)).astype(int), 0, size - 1)
            lengths = last - first + 1
            counts = np.prod(lengths, axis=1)
            if counts.sum() <= 16 * len(vertices):
                break
            size //= 2
        rows = np.repeat(np.arange(len(vertices)), counts)
        local = np.arange(len(rows)) - np.repeat(counts.cumsum() - counts, counts)
        key = np.zeros(len(rows), dtype=np.int64)
        for axis in range(3):
            local, digit = np.divmod(local, lengths[rows, axis])
            key = key * size + first[rows, axis] + digit
        matrix = csr_matrix((np.ones(len(rows), bool), (key, rows)), shape=(size**3, len(vertices)))
        matrix.sort_indices()
        self.size = size
        self.offsets = matrix.indptr
        self.faces = matrix.indices

    def find(self, points: np.ndarray, tolerance: float) -> np.ndarray:
        """Prefer the largest face ID on a shared edge, as in the cap-based locator."""
        if sys.platform == "emscripten":
            return self._find_batched(points, tolerance)
        return np.asarray(
            _find(points, self.size, self.offsets, self.faces, self.normals, tolerance)
        )

    def _find_batched(self, points: np.ndarray, tolerance: float) -> np.ndarray:
        """Bound temporary arrays by candidate count, even for a single dense bucket."""
        coords = np.clip(((points + 1) * (self.size / 2)).astype(np.int32), 0, self.size - 1)
        keys = (coords[:, 0] * self.size + coords[:, 1]) * self.size + coords[:, 2]
        result = np.full(len(points), -1, np.int32)
        for rows, slots in bucket_pairs(self.offsets[keys], self.offsets[keys + 1]):
            faces = self.faces[slots]
            dots = np.einsum("ijk,ik->ij", self.normals[faces], points[rows])
            inside = (dots >= tolerance).all(axis=1)
            np.maximum.at(result, rows[inside], faces[inside])
        return result
