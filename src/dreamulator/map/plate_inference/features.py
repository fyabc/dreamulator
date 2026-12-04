"""Training-compatible boundary features for arbitrary global heightmaps."""

from __future__ import annotations

import numpy as np
from scipy.ndimage import (
    distance_transform_edt,
    gaussian_filter,
    maximum_filter,
    minimum_filter,
    sobel,
)

from .backfill import backfill_seafloor
from .mesh import sample_raster_at_cells
from .types import CellFeatures, PlateMesh

FEATURE_RESOLUTION = (4096, 2048)
FEATURE_NAMES = (
    "elev",
    "anom_s",
    "anom_m",
    "relief",
    "relief_200",
    "slope",
    "coh",
    "rough",
    "log_dist_coast",
    "log_dist_deep",
    "log_dist_trench",
)


def _log1p_positive(values: np.ndarray) -> np.ndarray:
    return np.asarray(np.log1p(np.maximum(values, 0.0)), dtype=np.float64)


def extract_cell_features(
    metres: np.ndarray,
    land: np.ndarray,
    mesh: PlateMesh,
    *,
    grid_index: np.ndarray,
    backfill: bool = False,
) -> CellFeatures:
    """Extract features for every mesh cell.

    The imported raster is first sampled at mesh cells and rasterized back to
    the feature grid. This is the same cell-rasterized domain the GBT models
    were trained on; feeding the raw 4096 DEM directly would shift their input
    distribution.
    """

    if metres.shape != land.shape:
        raise ValueError("metres and land must share a shape")
    if grid_index.ndim != 2:
        raise ValueError("grid_index must be 2-D")
    height, width = grid_index.shape
    px_km = 111.32 * 360.0 / width

    cell_elev = sample_raster_at_cells(mesh, metres)
    cell_land = sample_raster_at_cells(mesh, land.astype(np.float64)) >= 0.5
    elev_g = np.asarray(cell_elev[grid_index], dtype=np.float64)
    land_g = np.asarray(cell_land[grid_index], dtype=bool)
    if backfill:
        elev_g = backfill_seafloor(elev_g, land_g, px_km=px_km)

    lat = np.linspace(np.pi / 2, -np.pi / 2, height)
    cos_lat = np.cos(lat)[:, None]

    def sample(field: np.ndarray) -> np.ndarray:
        return np.asarray(sample_raster_at_cells(mesh, field), dtype=np.float32)

    elev = sample(elev_g)
    anom_s = sample(elev_g - gaussian_filter(elev_g, 8))
    anom_m = sample(elev_g - gaussian_filter(elev_g, 28))

    relief_g = maximum_filter(elev_g, 35) - minimum_filter(elev_g, 35)
    relief = sample(relief_g)
    relief_200 = sample(maximum_filter(relief_g, 35))
    del relief_g

    dx = sobel(elev_g, axis=1) * cos_lat
    dy = sobel(elev_g, axis=0)
    slope = sample(np.hypot(dx, dy))

    sig = 10.0
    jxx = gaussian_filter(dx * dx, sig)
    jyy = gaussian_filter(dy * dy, sig)
    jxy = gaussian_filter(dx * dy, sig)
    coh = sample(np.sqrt((jxx - jyy) ** 2 + 4.0 * jxy**2) / (jxx + jyy + 1e-9))
    del dx, dy, jxx, jyy, jxy

    rough = sample(
        gaussian_filter(
            np.hypot(
                sobel(land_g.astype(float), axis=1),
                sobel(land_g.astype(float), axis=0),
            ),
            6,
        )
    )

    ocean_g = ~land_g
    dist_ocean_px = distance_transform_edt(land_g)
    dist_land_px = distance_transform_edt(ocean_g)
    deep_mask = elev_g <= -200.0
    deep_dist_px = distance_transform_edt(~deep_mask)
    trench_mask = elev_g <= -7000.0
    trench_dist_px = distance_transform_edt(~trench_mask)

    dist_coast = sample(dist_ocean_px)
    dist_land = sample(dist_land_px)
    dist_deep = sample(deep_dist_px)
    dist_trench = sample(trench_dist_px)

    base = [elev, anom_s, anom_m, relief, relief_200, slope, coh, rough]
    matrix_land = np.column_stack(
        [
            *base,
            _log1p_positive(dist_coast),
            _log1p_positive(dist_deep),
            _log1p_positive(dist_trench),
        ]
    ).astype(np.float32)
    matrix_ocean = np.column_stack(
        [
            *base,
            _log1p_positive(dist_land),
            _log1p_positive(dist_deep),
            _log1p_positive(dist_trench),
        ]
    ).astype(np.float32)

    matrix_land = np.nan_to_num(matrix_land, nan=0.0, posinf=0.0, neginf=0.0)
    matrix_ocean = np.nan_to_num(matrix_ocean, nan=0.0, posinf=0.0, neginf=0.0)

    coastal = cell_land & ((dist_coast * px_km) < 300.0)
    inland = cell_land & ~coastal
    ocean = ~cell_land
    return CellFeatures(
        matrix_land=matrix_land,
        matrix_ocean=matrix_ocean,
        land=cell_land,
        coastal=coastal,
        inland=inland,
        ocean=ocean,
        backfilled=backfill,
    )
