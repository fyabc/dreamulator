"""Integrate moving footprints, keeping gaps and multiple coverage separate inside pixels."""

from __future__ import annotations

from dataclasses import dataclass
from itertools import combinations
from typing import TYPE_CHECKING

import numpy as np

from .plate_transport import _intersection_polygons, _unit
from .raster_overlap import raster_overlaps

if TYPE_CHECKING:
    from collections.abc import Iterator, Sequence

    from .plate_transport import MaterialOverlap
    from .terrane import TerranePartition


@dataclass(frozen=True)
class MaterialRaster:
    """Areas in square kilometres; a multiply covered pixel may also contain land and gaps."""

    gap_km2: np.ndarray
    multiple_km2: np.ndarray
    continental_km2: np.ndarray
    pixel_km2: np.ndarray


def _subsets(overlaps: Sequence[MaterialOverlap]) -> Iterator[np.ndarray]:
    """An exact multiplicity stratum can occupy all of a lower-order intersection."""
    sizes = [layer.cells.shape[1] for layer in overlaps]
    for count in range(2, max(sizes, default=1) + 1):
        pieces = [
            layer.cells[:, subset]
            for layer in overlaps
            for subset in combinations(range(layer.cells.shape[1]), count)
        ]
        yield np.unique(np.sort(np.concatenate(pieces), axis=1), axis=0)


def material_raster(
    body: TerranePartition,
    rotations: np.ndarray,
    overlaps: Sequence[MaterialOverlap],
    *,
    shape: tuple[int, int],
    radius_km: float,
    batch_cells: int = 128,
) -> MaterialRaster:
    """Use the disjoint overlap groups from the same rigid transport to recover pixel unions."""
    height, width = shape
    if min(height, width, batch_cells) < 1 or not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("Expected positive dimensions, batch size and finite radius")
    geometry = body.geometry
    matrices = np.asarray(rotations, dtype=float)[body.mesh.plate]
    moved = matrices[geometry.rows]
    points = np.einsum("nij,nj->ni", moved, geometry.points)
    normals = np.einsum("nij,nj->ni", moved, geometry.normals)
    centres = np.einsum("nij,nj->ni", matrices, geometry.centres)
    step = np.pi / height
    band = 2 * np.sin((np.arange(height) + 0.5) * step) * np.sin(step / 2)
    pixel = band[:, None] * (2 * np.pi / width) * radius_km**2
    gap = np.broadcast_to(pixel, shape).copy().ravel()
    multiple = np.zeros_like(gap)
    continental = np.zeros_like(gap)

    def accumulate(
        centres_xyz: np.ndarray,
        vertices: np.ndarray,
        regions: Sequence[Sequence[int]],
        all_land: np.ndarray,
        order: int,
    ) -> None:
        sign = 1 if order % 2 else -1
        for part in raster_overlaps(
            centres_xyz,
            vertices,
            regions,
            shape=shape,
            radius_km=radius_km,
            batch_cells=batch_cells,
        ):
            area = sign * part.area_km2
            np.add.at(gap, part.pixel, -area)
            if order > 1:
                np.add.at(multiple, part.pixel, (1 - order) * area)
            select = all_land[part.cell]
            np.add.at(continental, part.pixel[select], area[select])

    triangles = np.arange(len(points)).reshape(-1, 3).tolist()
    accumulate(centres, points, triangles, body.continental, 1)
    for groups in _subsets(overlaps):
        for start in range(0, len(groups), 4096):
            cells = groups[start : start + 4096]
            polygon, rows = _intersection_polygons(cells, geometry.offsets, points, normals)
            counts = np.bincount(rows, minlength=len(cells))
            if np.any(counts < 3):
                raise ValueError("Overlap groups do not match transported polygons")
            offsets = np.r_[0, counts.cumsum()]
            inside = _unit(np.add.reduceat(polygon, offsets[:-1], axis=0))
            regions = [
                range(int(offsets[index]), int(offsets[index + 1])) for index in range(len(cells))
            ]
            accumulate(
                inside, polygon, regions, body.continental[cells].all(axis=1), cells.shape[1]
            )
    return MaterialRaster(
        gap.reshape(shape), multiple.reshape(shape), continental.reshape(shape), pixel
    )
