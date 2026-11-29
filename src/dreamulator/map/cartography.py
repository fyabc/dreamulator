"""Shared cartographic shading for display rasters and media renders.

The slope/aspect-to-shade formula is the same for every cartographic product:
the display raster supplies latitude-corrected gradients per pixel, while the
region and canvas renders work on a square grid with a constant ground scale.
Keeping the formula here means a change to the light model reaches both.
"""

from __future__ import annotations

import numpy as np


def shade_from_gradients(
    gx: np.ndarray,
    gy: np.ndarray,
    azimuth_deg: float = 315.0,
    altitude_deg: float = 45.0,
) -> np.ndarray:
    """Hillshade (0..1) from east and north height gradients (m per m)."""
    slope = np.pi / 2.0 - np.arctan(np.hypot(gx, gy))
    aspect = np.arctan2(-gx, gy)
    azimuth = np.radians(azimuth_deg)
    altitude = np.radians(altitude_deg)
    shade = np.sin(altitude) * np.sin(slope) + np.cos(altitude) * np.cos(slope) * np.cos(
        azimuth - aspect
    )
    return np.asarray(np.clip(shade, 0.0, 1.0))


def hillshade(
    height_m: np.ndarray,
    km_per_px: float,
    azimuth_deg: float = 315.0,
    altitude_deg: float = 45.0,
) -> np.ndarray:
    """Classic hillshade for a square grid with a constant ground scale."""
    step_m = km_per_px * 1000.0
    gy, gx = np.gradient(height_m, step_m)
    return shade_from_gradients(gx, gy, azimuth_deg, altitude_deg)
