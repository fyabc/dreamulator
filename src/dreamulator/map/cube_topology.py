"""Shared six-face geometry and connectivity, including browser simulations."""

from __future__ import annotations

import numpy as np
from scipy import ndimage

from .cube_grid import Edge, edge_indices, face_areas_km2, pixel_directions


def sparse_indices(sorted_ids: np.ndarray, query: np.ndarray) -> np.ndarray:
    slots = np.searchsorted(sorted_ids, query).clip(max=len(sorted_ids) - 1)
    return np.where(sorted_ids[slots] == query, slots, -1)


def halo(size: int) -> np.ndarray:
    table = np.full((6, size + 2, size + 2), -1, np.int32)
    plane = np.arange(size**2, dtype=np.int32).reshape(size, size)
    for face, padded in enumerate(table):
        np.add(plane, face * size**2, out=padded[1:-1, 1:-1])
    across = edge_indices(size)
    table[:, 1:-1, 0] = across[:, Edge.WEST]
    table[:, 1:-1, -1] = across[:, Edge.EAST]
    table[:, 0, 1:-1] = across[:, Edge.NORTH]
    table[:, -1, 1:-1] = across[:, Edge.SOUTH]
    return table


def components(
    mask: np.ndarray, areas: np.ndarray, diagonal: bool
) -> tuple[np.ndarray, np.ndarray]:
    size = mask.shape[1]
    labels = np.empty(mask.shape, np.int32)
    count = 0
    structure = ndimage.generate_binary_structure(2, 2 if diagonal else 1)
    for face, region in enumerate(mask):
        part = labels[face]
        found = ndimage.label(region, structure, output=part)
        if count:
            np.add(part, count, out=part, where=part != 0)
        count += found
    parent = np.arange(count + 1, dtype=np.int32)

    def root(node: int) -> int:
        while parent[node] != node:
            parent[node] = parent[parent[node]]
            node = parent[node]
        return node

    across = edge_indices(size)
    borders = (labels[:, :, 0], labels[:, :, -1], labels[:, 0, :], labels[:, -1, :])
    for edge, border in enumerate(borders):
        opposite = labels.ravel()[across[:, edge]]
        for offset in (-1, 0, 1) if diagonal else (0,):
            first = border[:, max(0, offset) : size + min(0, offset)]
            second = opposite[:, max(0, -offset) : size + min(0, -offset)]
            for left, right in zip(first.ravel(), second.ravel(), strict=True):
                if left and right:
                    parent[root(int(left))] = root(int(right))
    while not np.array_equal(parent, parent[parent]):
        parent = parent[parent]
    totals = np.zeros(count + 1)
    for face in range(6):
        labels[face] = parent[labels[face]]
        totals += np.bincount(labels[face].ravel(), weights=areas.ravel(), minlength=count + 1)
    totals[0] = 0
    return labels, totals


def geometry(size: int, radius: float) -> tuple[np.ndarray, np.ndarray]:
    areas = face_areas_km2(size, radius)
    vectors = np.empty((6 * size**2, 3))
    for start in range(0, len(vectors), 131072):
        stop = min(start + 131072, len(vectors))
        vectors[start:stop] = pixel_directions(np.arange(start, stop), size)
    return areas, vectors
