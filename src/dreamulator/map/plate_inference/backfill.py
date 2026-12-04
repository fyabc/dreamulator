"""Estimate an ocean seafloor for land-only heightmaps.

The estimate is deliberately simple and matches the calibration domain of the
land-only model: the medial axis of each ocean basin is a ridge candidate, age
grows with distance from that axis at 3 cm/yr, and depth follows the usual
age-depth curve, blended into an 84 km passive shelf near the coast.
"""

from __future__ import annotations

import numpy as np
from scipy.ndimage import distance_transform_edt, gaussian_filter


def backfill_seafloor(
    elev_m: np.ndarray,
    land: np.ndarray,
    *,
    px_km: float,
    ridge_sigma: float = 4.0,
    spreading_km_per_myr: float = 30.0,
    shelf_km: float = 84.0,
) -> np.ndarray:
    """Return a copy of *elev_m* with ocean cells replaced by an estimated floor."""

    if elev_m.shape != land.shape:
        raise ValueError("elevation and land mask must have the same shape")
    ocean = ~land
    out = np.array(elev_m, dtype=np.float64, copy=True)
    if not ocean.any():
        return out

    d_land = distance_transform_edt(ocean)
    lo, hi = np.percentile(d_land, 1), np.percentile(d_land, 99)
    ridge = np.clip((d_land - lo) / max(hi - lo, 1e-9), 0.0, 1.0)
    ridge = gaussian_filter(ridge, ridge_sigma) * ocean
    ridge_values = ridge[ocean]
    if ridge_values.size == 0:
        return out
    ridge_mask = ridge >= np.percentile(ridge_values, 90)
    if not ridge_mask.any():
        return out

    dist_ridge = distance_transform_edt(~ridge_mask)
    age_myr = dist_ridge * px_km / spreading_km_per_myr
    depth = -2500.0 - 350.0 * np.sqrt(np.maximum(age_myr, 0.0))
    shelf_fade = np.clip(1.0 - (d_land * px_km) / shelf_km, 0.0, 1.0)
    depth = depth * (1.0 - shelf_fade) + (-200.0) * shelf_fade
    out[ocean] = depth[ocean]
    return out
