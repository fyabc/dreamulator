"""Re-derive CVT cell statistics from the high-resolution elevation truth.

Each CVT cell is the spherical Voronoi region of its centre, so assigning every
truth pixel to the nearest centre is exact cell membership.  Pixel rows carry a
constant ``cos(lat)`` solid-angle weight; accumulating weighted first and second
moments gives the true spherical area mean and standard deviation.
"""

from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

from .models import sanitize_nonfinite

if TYPE_CHECKING:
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
    tree = cKDTree(_cell_xyz(mesh))
    sum_w = np.zeros(n, dtype=np.float64)
    sum_z = np.zeros(n, dtype=np.float64)
    sum_z2 = np.zeros(n, dtype=np.float64)
    sum_below = np.zeros(n, dtype=np.float64)
    max_z = np.full(n, -np.inf, dtype=np.float64)
    chunk_rows = max(1, min(chunk_rows, height))
    for y0 in range(0, height, chunk_rows):
        y1 = min(height, y0 + chunk_rows)
        lat = 90.0 - (np.arange(y0, y1) + 0.5) * (180.0 / height)
        lon = -180.0 + (np.arange(width) + 0.5) * (360.0 / width)
        lon_grid, lat_grid = np.meshgrid(lon, lat)
        cos_lat = np.cos(np.radians(lat))[:, None]
        # Pixel centres in the engine convention (y north, x-z equator plane),
        # the same frame as ``mesh.cell_xyz``.
        from .pipeline_types import lonlat_to_xyz

        x, y, z = lonlat_to_xyz(lon_grid, lat_grid)
        xyz = np.stack([x, y, z], axis=-1).reshape(-1, 3)
        ids = tree.query(xyz, workers=-1)[1]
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


def truth_mesh_sha256(mesh: SurfaceGrid) -> str:
    """Hash the elevation/relief/peak columns the truth derivation changed."""
    digest = hashlib.sha256()
    for values in (
        [cell.elevation for cell in mesh.cells],
        [cell.relief_std_m if cell.relief_std_m is not None else math.nan for cell in mesh.cells],
        [
            cell.peak_elevation_m if cell.peak_elevation_m is not None else math.nan
            for cell in mesh.cells
        ],
    ):
        digest.update(np.asarray(sanitize_nonfinite(values), dtype=np.float64).tobytes())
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

    for cell, value in zip(mesh.cells, stats.elevation, strict=True):
        cell.elevation = float(value)
    land = np.asarray(compute_land_mask(mesh.cells, sea_level_m), dtype=bool)
    for i, cell in enumerate(mesh.cells):
        cell.water_class = "land" if land[i] else "ocean"
        if land[i]:
            cell.relief_std_m = float(stats.relief_std[i])
            peak = float(stats.peak[i])
            if preserve_island_peaks and cell.island_peak_m is not None:
                peak = max(peak, float(cell.island_peak_m))
            cell.peak_elevation_m = peak
        else:
            cell.relief_std_m = None
            cell.peak_elevation_m = None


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
