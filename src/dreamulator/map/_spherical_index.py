"""Conservative Cartesian buckets for repeated queries on spherical triangles."""

from __future__ import annotations

import numpy as np
from numba import njit
from scipy.sparse import csr_matrix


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
        return np.asarray(
            _find(points, self.size, self.offsets, self.faces, self.normals, tolerance)
        )
