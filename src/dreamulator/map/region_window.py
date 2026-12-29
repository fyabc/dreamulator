"""Shared region geometry with only NumPy and canvas geometry as dependencies."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

from .td_canvas import CanvasGeometry


class RegionWindowError(ValueError):
    """Region rejected by the window guards."""


@dataclass(frozen=True)
class RegionWindow:
    """Accepted square region: an azimuthal-equidistant plane on the planet.

    The window is ``|x| <= span/2`` and ``|y| <= span/2`` in the AEQ plane
    (x east, y north, km) centred on ``(center_lat, center_lon)``.  Plane ↔
    geographic conversions go through
    :class:`dreamulator.map.td_canvas.CanvasGeometry` — the canvas chain's
    single source — so region exports and canvas crops agree by construction.
    """

    center_lat: float
    center_lon: float
    span_km: float
    radius_km: float

    @property
    def half_km(self) -> float:
        return self.span_km / 2.0

    def _geometry(self) -> CanvasGeometry:
        # ``ncell`` only feeds the canvas pixel-grid properties, unused here;
        # the projection itself depends solely on (centre, radius).
        return CanvasGeometry(self.center_lat, self.center_lon, self.radius_km, 1)

    def xy_to_latlon(self, x: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Plane (km, y north) → (lat, lon) in degrees."""
        return self._geometry().xy_to_latlon(x, y)

    def latlon_to_xy(self, lat: np.ndarray, lon: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """(lat, lon) in degrees → plane (km, y north)."""
        return self._geometry().latlon_to_xy(lat, lon)

    def out_xy(self, out_res: int) -> tuple[np.ndarray, np.ndarray]:
        """Pixel-centre (x, y) meshgrid of the square output raster.

        Row 0 is the north edge (y = +half), matching the PNG/npy row order.
        """
        fr = (np.arange(out_res) + 0.5) / out_res - 0.5
        s = fr * self.span_km
        x_grid, y_grid = np.meshgrid(s, s[::-1])
        return x_grid, y_grid

    def out_latlon(self, out_res: int) -> tuple[np.ndarray, np.ndarray]:
        """Pixel-centre (lon, lat) meshgrid of the square output raster."""
        x_grid, y_grid = self.out_xy(out_res)
        lat_grid, lon_grid = self.xy_to_latlon(x_grid, y_grid)
        return lon_grid, lat_grid


def region_window(
    center_lat: float,
    center_lon: float,
    span_km: float,
    radius_km: float,
) -> RegionWindow:
    """Validate a centre + square span and return the azimuthal-equidistant window.

    The window is square in real kilometres at every latitude: the AEQ plane
    preserves distance from the centre, so edge midpoints sit exactly
    ``span/2`` km away along every direction and the corners at most
    ``span/√2`` km.  Polar and antimeridian-centred windows are valid; only
    spans reaching the antipode are refused (the projection degenerates
    there, with the whole far side collapsing onto one circle).

    Raises:
        RegionWindowError: span not positive or not below the antipode limit,
            or the centre outside the lat/lon bounds.
    """
    if span_km <= 0:
        raise RegionWindowError(f"span_km must be positive, got {span_km}")
    if not -90.0 <= center_lat <= 90.0 or not -180.0 <= center_lon <= 180.0:
        raise RegionWindowError(f"centre ({center_lat}, {center_lon}) outside lat/lon bounds")
    antipode_km = math.pi * radius_km
    if span_km >= antipode_km:
        raise RegionWindowError(
            f"span_km {span_km:g} reaches the antipode (limit {antipode_km:.0f} km) — "
            "the azimuthal-equidistant projection degenerates there"
        )
    return RegionWindow(center_lat, center_lon, span_km, radius_km)
