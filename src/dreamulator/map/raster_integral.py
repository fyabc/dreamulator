"""Area averages of a terrain source on a global latitude/longitude raster."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np

from .terrain_source import TerrainAverages

if TYPE_CHECKING:
    from .terrain_source import TerrainSource


def average_raster_pixels(
    source: TerrainSource,
    rows: np.ndarray,
    columns: np.ndarray,
    *,
    shape: tuple[int, int],
    radius_km: float,
    quadrature: int,
) -> TerrainAverages:
    """Integrate selected pixels, indexed from the northwest at the antimeridian.

    Longitude and sine of latitude give a constant area Jacobian. The two
    indices broadcast; each source query is batched over whole footprints.
    Compare successive orders to check convergence, especially across coasts.
    """
    height, width = shape
    if any(not isinstance(size, (int, np.integer)) or size < 1 for size in shape):
        raise ValueError("Global raster dimensions must be positive integers")
    if not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("Sphere radius must be finite and positive")
    if not isinstance(quadrature, (int, np.integer)) or quadrature < 2:
        raise ValueError("Quadrature order must be an integer of at least two")
    row, col = np.broadcast_arrays(rows, columns)
    for index, length in ((row, height), (col, width)):
        if index.dtype.kind not in "iu" or np.any((index < 0) | (index >= length)):
            raise ValueError("Expected integer indices inside the global raster")
    nodes, weights = np.polynomial.legendre.leggauss(quadrature)
    product = np.outer(weights, weights)
    total = product.sum()
    step = np.pi / height
    polar = (row.ravel() + 0.5) * step
    half_band = np.sin(polar) * np.sin(0.5 * step)
    middle = np.cos(polar) * np.cos(0.5 * step)
    area = 2 * half_band * (2 * np.pi / width) * radius_km**2
    longitude = (col.ravel() + 0.5) * (360 / width) - 180
    heights, lands = np.empty(row.size), np.empty(row.size)
    batch = max(1, 16384 // product.size)
    for start in range(0, row.size, batch):
        part = slice(start, start + batch)
        sine = middle[part, None] - half_band[part, None] * nodes
        latitude = np.degrees(np.arcsin(np.clip(sine, -1, 1)))
        east = longitude[part, None] + (180 / width) * nodes
        lat, lon = np.broadcast_arrays(latitude[:, :, None], east[:, None, :])
        elevation, land = source.evaluate(lat, lon)
        if elevation.shape != lat.shape or land.shape != lat.shape:
            raise ValueError("Source output shape must match the query coordinates")
        if not np.isfinite(elevation).all() or not np.isfinite(land).all():
            raise ValueError("Source coverage is incomplete for the requested pixels")
        if np.any((land < 0) | (land > 1)):
            raise ValueError("Source land indicator must lie in [0, 1]")
        heights[part] = (elevation * product).sum(axis=(1, 2)) / total
        lands[part] = (land * product).sum(axis=(1, 2)) / total
    return TerrainAverages(*(values.reshape(row.shape) for values in (heights, lands, area)))
