"""Aggregate native EAC terrain by exact cell overlap and legacy CVT terrain by pixel centres."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.utils.resources import cpu_quota

from .grid_columns import cell_column, set_cell_column
from .pipeline_types import raster_axes

if TYPE_CHECKING:
    from collections.abc import Iterator

    from .models import SurfaceGrid
    from .terrain_truth import TruthRaster

RESAMPLER_VERSION = "voronoi-area-weight-v1"

try:  # numba is optional in lightweight installs
    from numba import njit

    @njit(cache=True)
    def _accumulate_kernel(  # pragma: no cover - numba
        ids: np.ndarray,
        z: np.ndarray,
        weights: np.ndarray,
        sea_level: float,
        sum_w: np.ndarray,
        sum_z: np.ndarray,
        sum_z2: np.ndarray,
        sum_below: np.ndarray,
        max_z: np.ndarray,
    ) -> None:
        for i in range(ids.shape[0]):
            cell = ids[i]
            w = weights[i]
            value = z[i]
            sum_w[cell] += w
            sum_z[cell] += w * value
            sum_z2[cell] += w * value * value
            if value <= sea_level:
                sum_below[cell] += w
            if value > max_z[cell]:
                max_z[cell] = value

except ImportError:  # pragma: no cover - numba is in the main dependency set
    _accumulate_kernel = None  # type: ignore[assignment]


@dataclass
class TruthMeshStats:
    elevation: np.ndarray
    relief_std: np.ndarray
    peak: np.ndarray
    water_fraction: np.ndarray
    weight: np.ndarray


@dataclass
class CoastReport:
    flipped_cells: int
    flipped_fraction: float
    previous_land: int
    truth_land: int

    def as_dict(self) -> dict[str, float | int]:
        return {
            "flipped_cells": self.flipped_cells,
            "flipped_fraction": self.flipped_fraction,
            "previous_land_cells": self.previous_land,
            "truth_land_cells": self.truth_land,
        }


def _cell_xyz(mesh: SurfaceGrid) -> np.ndarray:
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    return np.asarray(xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12))


@dataclass(frozen=True)
class _OverlapStrip:
    rows: slice
    pixels: tuple[np.ndarray, np.ndarray]
    offsets_x: np.ndarray
    offsets_y: np.ndarray
    weight: np.ndarray

    def reduce(self, data: np.ndarray, op: np.ufunc = np.add) -> np.ndarray:
        strip = op.reduceat(data, self.offsets_x, axis=1)
        return np.asarray(op.reduceat(strip, self.offsets_y, axis=0))


def _cube_overlaps(n: int, size: int) -> Iterator[_OverlapStrip]:
    """Split the sphere at both sets of cell edges, reusing each strip across all six faces."""
    from . import cube_grid

    if not 2 <= size <= n:
        raise ValueError("The target grid must be no finer than the source")
    edges = np.union1d(np.arange(n + 1) * size, np.arange(size + 1) * n)
    starts = np.searchsorted(edges, np.arange(size + 1) * n)
    source = edges[:-1] // size
    coords = edges / (size * n)
    step = max(1, min(8, 128 * size // n))
    for row in range(0, size, step):
        end = min(size, row + step)
        a, b = starts[row], starts[end]
        nodes = cube_grid.direction(0, coords, coords[a : b + 1, None])
        w = cube_grid._quadrilateral(nodes[:-1, :-1], nodes[:-1, 1:], nodes[1:, :-1], nodes[1:, 1:])

        yield _OverlapStrip(
            slice(row, end),
            (source[a:b, None], source[None, :]),
            starts[:-1],
            starts[row:end] - a,
            w,
        )


def cube_area_mean(values: np.ndarray, size: int) -> np.ndarray:
    """Conserve the integral of a piecewise constant field across EAC resolution changes."""
    if values.ndim != 3 or values.shape[0] != 6 or values.shape[1] != values.shape[2]:
        raise ValueError("Expected six square faces")
    out = np.empty((6, size, size))
    for strip in _cube_overlaps(values.shape[1], size):
        area = strip.reduce(strip.weight)
        for face in range(6):
            out[face, strip.rows] = strip.reduce(values[face][strip.pixels] * strip.weight) / area
    return out


def sample_cube_to_grid(codes: np.ndarray, meta: dict[str, Any], size: int) -> TruthMeshStats:
    """Aggregate the native cube without an intermediate geographic raster."""
    from . import terrain_truth
    from .cube_grid import area_fraction

    if codes.ndim != 3 or codes.shape[0] != 6 or codes.shape[1] != codes.shape[2]:
        raise ValueError("Expected six square faces")
    out = np.empty((5, 6, size, size))
    for strip in _cube_overlaps(codes.shape[1], size):
        w = strip.weight
        area = strip.reduce(w)
        for face in range(6):
            z = terrain_truth.decode_metres(codes[face][strip.pixels], meta)
            mean = strip.reduce(z * w) / area
            dest = out[:, face, strip.rows]
            dest[0] = mean
            dest[1] = np.sqrt(np.maximum(0, strip.reduce(z * z * w) / area - mean**2))
            dest[2] = strip.reduce(z, np.maximum)
            dest[3] = area_fraction(strip.reduce((z <= meta["sea_level_m"]) * w), area)
            dest[4] = area
    return TruthMeshStats(*out.reshape(5, -1))


def sample_truth_to_mesh(
    mesh: SurfaceGrid,
    truth: TruthRaster,
    *,
    sea_level_m: float,
    chunk_rows: int = 256,
) -> TruthMeshStats:
    """Accumulate weighted elevation moments per cell from the truth raster."""
    from scipy.spatial import cKDTree

    n = mesh.num_cells
    width, height = truth.width, truth.height
    from .cube_grid import cell_index, from_engine_xyz
    from .models import CubeSurfaceGrid

    tree = None if isinstance(mesh, CubeSurfaceGrid) else cKDTree(_cell_xyz(mesh))
    sum_w = np.zeros(n, dtype=np.float64)
    sum_z = np.zeros(n, dtype=np.float64)
    sum_z2 = np.zeros(n, dtype=np.float64)
    sum_below = np.zeros(n, dtype=np.float64)
    max_z = np.full(n, -np.inf, dtype=np.float64)
    chunk_rows = max(1, min(chunk_rows, height))
    first, east, scale, north = raster_axes(height, width)
    workers = cpu_quota()
    points = np.empty((chunk_rows, width, 3))
    for y0 in range(0, height, chunk_rows):
        y1 = min(height, y0 + chunk_rows)
        cos_lat = scale[y0:y1, None]
        block = points[: y1 - y0]
        np.multiply(cos_lat, first, out=block[..., 0])
        block[..., 1] = north[y0:y1, None]
        np.multiply(cos_lat, east, out=block[..., 2])
        if isinstance(mesh, CubeSurfaceGrid):
            ids = cell_index(from_engine_xyz(block.reshape(-1, 3)), mesh.face_size)
        else:
            assert tree is not None
            ids = tree.query(block.reshape(-1, 3), workers=workers)[1]
        z = truth.metres(truth.values[y0:y1])
        weights = np.broadcast_to(cos_lat, z.shape).reshape(-1)
        ids = np.asarray(ids, dtype=np.int64).reshape(-1)
        z_flat = z.reshape(-1)
        if _accumulate_kernel is None:
            sum_w += np.bincount(ids, weights=weights, minlength=n)
            sum_z += np.bincount(ids, weights=weights * z_flat, minlength=n)
            sum_z2 += np.bincount(ids, weights=weights * z_flat * z_flat, minlength=n)
            sum_below += np.bincount(ids, weights=weights * (z_flat <= sea_level_m), minlength=n)
            np.maximum.at(max_z, ids, z_flat)
        else:
            _accumulate_kernel(
                ids, z_flat, weights, sea_level_m, sum_w, sum_z, sum_z2, sum_below, max_z
            )
    mean = np.divide(sum_z, sum_w, out=np.zeros_like(sum_z), where=sum_w > 0)
    var = np.divide(sum_z2, sum_w, out=np.zeros_like(sum_z2), where=sum_w > 0) - mean**2
    return TruthMeshStats(
        elevation=mean,
        relief_std=np.sqrt(np.maximum(var, 0.0)),
        peak=np.where(np.isfinite(max_z), max_z, mean),
        water_fraction=np.divide(sum_below, sum_w, out=np.ones_like(sum_below), where=sum_w > 0),
        weight=sum_w,
    )


def truth_mesh_sha256(mesh: SurfaceGrid, *, source: str = "") -> str:
    """Hash the elevation/relief/peak columns the truth derivation changed."""
    from .models import CubeSurfaceGrid

    digest = hashlib.sha256()
    if isinstance(mesh, CubeSurfaceGrid):
        from .cube_grid import GEOMETRY_DIGEST

        digest.update(f"{mesh.grid_id}:{mesh.radius_km.hex()}:{mesh.seed}:{source}".encode())
        digest.update(GEOMETRY_DIGEST.encode("ascii"))
    for name in ("elevation", "relief_std_m", "peak_elevation_m"):
        values = cell_column(mesh.cells, name)
        digest.update(np.where(np.isfinite(values), values, np.nan).tobytes())
    return digest.hexdigest()


def apply_truth_stats(
    mesh: SurfaceGrid,
    stats: TruthMeshStats,
    *,
    sea_level_m: float = 0.0,
    preserve_island_peaks: bool = True,
) -> None:
    """Write truth-derived elevation, relief and peak back onto the mesh.

    The land/ocean split keeps the connectivity rule: closed below-sea-level
    basins are land, even though their pixels are below the datum.  Truth's
    per-pixel majority is used only for the coast-consistency report.
    """
    from .water_bodies import compute_land_mask

    set_cell_column(mesh.cells, "elevation", stats.elevation)
    land = compute_land_mask(mesh.cells, sea_level_m)
    set_cell_column(
        mesh.cells, "water_class", np.take(np.array(["ocean", "land"], dtype=object), land)
    )
    set_cell_column(mesh.cells, "relief_std_m", np.where(land, stats.relief_std, np.nan))
    peak = stats.peak
    if preserve_island_peaks:
        islands = cell_column(mesh.cells, "island_peak_m")
        peak = np.where(islands > peak, islands, peak)
    set_cell_column(mesh.cells, "peak_elevation_m", np.where(land, peak, np.nan))


def coast_report(
    mesh: SurfaceGrid,
    stats: TruthMeshStats,
    *,
    previous_land: np.ndarray,
) -> CoastReport:
    truth_land = stats.water_fraction < 0.5
    flipped = int(np.count_nonzero(truth_land != previous_land))
    return CoastReport(
        flipped_cells=flipped,
        flipped_fraction=flipped / max(1, mesh.num_cells),
        previous_land=int(np.count_nonzero(previous_land)),
        truth_land=int(np.count_nonzero(truth_land)),
    )
