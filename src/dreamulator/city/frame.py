"""30 m refinement tile frames: local coordinates, smooth surface and climate sampling."""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy.interpolate import RectBivariateSpline

from dreamulator.map.refinement_grid import (
    conditioning_dir_for,
    make_global_grid_for,
    store_dir_for,
)
from dreamulator.map.refinement_store import DEFAULT_PIXELS_PER_CELL, DEFAULT_TILE_CELLS
from dreamulator.map.refinement_tiers import get_tier

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.refinement_grid import RefinementChartSpec
    from dreamulator.map.region_window import RegionWindow


@dataclass(frozen=True)
class TileRef:
    """Identity and on-disk paths of one refinement repository tile."""

    planet_dir: Path
    tier_id: str
    chart_id: str
    tile_row: int
    tile_col: int
    r0: int
    c0: int
    pixels_per_cell: int
    tile_cells: int
    dx_m: float
    chart: RefinementChartSpec
    tile_npz: Path
    tile_meta: Path


def tile_ref_for_site(
    planet_dir: Path,
    lat: float,
    lon: float,
    *,
    tier_id: str = "30m",
    profile_id: str = "default",
) -> TileRef:
    """Resolve the fixed-grid tile containing one geographic site."""
    tier = get_tier(tier_id)
    grid = make_global_grid_for(planet_dir, tier.coarse_km)
    chart_id = grid.select_chart(lat)
    chart = grid.chart(chart_id)
    row, col = chart.latlon_to_cell(np.array([lat]), np.array([lon]))
    row_f = float(np.asarray(row).item())
    col_f = float(np.asarray(col).item())
    tile_cells = DEFAULT_TILE_CELLS
    tile_row = int(math.floor(row_f / tile_cells))
    tile_col = int(math.floor(col_f / tile_cells))
    r0 = tile_row * tile_cells
    c0 = tile_col * tile_cells
    repo_dir = store_dir_for(planet_dir, tier_id, tier.coarse_km)
    base = repo_dir / "tiles" / tier_id / profile_id / chart_id / f"r{tile_row:04d}_c{tile_col:04d}"
    return TileRef(
        planet_dir=planet_dir,
        tier_id=tier_id,
        chart_id=chart_id,
        tile_row=tile_row,
        tile_col=tile_col,
        r0=r0,
        c0=c0,
        pixels_per_cell=DEFAULT_PIXELS_PER_CELL,
        tile_cells=tile_cells,
        dx_m=tier.output_m,
        chart=chart,
        tile_npz=base.with_suffix(".npz"),
        tile_meta=base.with_suffix(".json"),
    )


@dataclass(frozen=True)
class WindowRef:
    """A registered square joint window on the current native cube."""

    planet_dir: Path
    dx_m: float
    geometry: RegionWindow
    parent: str
    pair: str
    state: str
    water_mode: str
    tier_id: str = "30m"


class TileFrame:
    """A loaded tile elevation raster with pixel <-> local metre <-> lat/lon helpers.

    Local coordinates use the tile centre as origin: x grows east, y grows north,
    and the unit is the tier's output pixel size (``dx_m``).
    """

    def __init__(
        self,
        ref: TileRef | WindowRef,
        elevation_m: np.ndarray,
        *,
        tile_sha256: str | None = None,
    ) -> None:
        self.ref = ref
        self.elevation_m = np.asarray(elevation_m, dtype=np.float64)
        self.tile_sha256 = tile_sha256
        self.height, self.width = self.elevation_m.shape
        self._cx = (self.width - 1) / 2.0
        self._cy = (self.height - 1) / 2.0

    @classmethod
    def load(cls, ref: TileRef) -> TileFrame:
        if not ref.tile_npz.is_file():
            raise FileNotFoundError(
                f"Refined {ref.tier_id} tile not found: {ref.tile_npz}. "
                "Refine this tile with `dreamulator region refine` first."
            )
        with np.load(ref.tile_npz) as data:
            elev = data["elevation_m"]
        sha: str | None = None
        if ref.tile_meta.is_file():
            meta = json.loads(ref.tile_meta.read_text(encoding="utf-8"))
            sha = meta.get("sha256")
        return cls(ref, elev, tile_sha256=sha)

    @property
    def dx_m(self) -> float:
        return self.ref.dx_m

    def px_to_latlon(
        self, px_col: float | np.ndarray, px_row: float | np.ndarray
    ) -> tuple[Any, Any]:
        """Convert pixel coordinates (col, row; pixel centres at (+0.5)) to lat/lon."""
        if isinstance(self.ref, WindowRef):
            x, y = self.px_to_local(px_col, px_row)
            return self.ref.geometry.xy_to_latlon(np.asarray(x) / 1000, np.asarray(y) / 1000)
        col = np.asarray(px_col, dtype=np.float64)
        row = np.asarray(px_row, dtype=np.float64)
        r0, c0 = self.ref.r0, self.ref.c0
        ppc = self.ref.pixels_per_cell
        row_cont = r0 - 0.5 + (row + 0.5) / ppc
        col_cont = c0 - 0.5 + (col + 0.5) / ppc
        lat, lon = self.ref.chart.cell_to_latlon(row_cont, col_cont)
        if col.ndim == 0 and row.ndim == 0:
            return float(np.asarray(lat).item()), float(np.asarray(lon).item())
        return lat, lon

    def latlon_to_px(self, lat: float, lon: float) -> tuple[float, float]:
        """Convert geographic ``(lat, lon)`` to tile pixel coordinates (col, row)."""
        if isinstance(self.ref, WindowRef):
            x, y = self.ref.geometry.latlon_to_xy(np.asarray(lat), np.asarray(lon))
            return self.local_to_px(float(x) * 1000, float(y) * 1000)
        row_cont, col_cont = self.ref.chart.latlon_to_cell(
            np.array([lat], dtype=np.float64), np.array([lon], dtype=np.float64)
        )
        ppc = self.ref.pixels_per_cell
        row = (float(np.asarray(row_cont).item()) - (self.ref.r0 - 0.5)) * ppc - 0.5
        col = (float(np.asarray(col_cont).item()) - (self.ref.c0 - 0.5)) * ppc - 0.5
        return col, row

    def px_to_local(
        self, px_col: float | np.ndarray, px_row: float | np.ndarray
    ) -> tuple[Any, Any]:
        """Convert tile pixel coordinates to local tile-centre metres (x east, y north)."""
        col = np.asarray(px_col, dtype=np.float64)
        row = np.asarray(px_row, dtype=np.float64)
        x = (col - self._cx) * self.dx_m
        y = (self._cy - row) * self.dx_m
        if col.ndim == 0 and row.ndim == 0:
            return float(np.asarray(x).item()), float(np.asarray(y).item())
        return x, y

    def local_to_px(self, x_m: float | np.ndarray, y_m: float | np.ndarray) -> tuple[Any, Any]:
        """Convert local tile-centre metres to tile pixel coordinates (col, row)."""
        x = np.asarray(x_m, dtype=np.float64)
        y = np.asarray(y_m, dtype=np.float64)
        col = x / self.dx_m + self._cx
        row = self._cy - y / self.dx_m
        if x.ndim == 0 and y.ndim == 0:
            return float(np.asarray(col).item()), float(np.asarray(row).item())
        return col, row

    def contains_px(self, px_col: np.ndarray, px_row: np.ndarray, margin: int = 0) -> np.ndarray:
        """Boolean mask of pixel coordinates falling inside the tile."""
        mask = (
            (px_col >= margin)
            & (px_col <= self.width - 1 - margin)
            & (px_row >= margin)
            & (px_row <= self.height - 1 - margin)
        )
        return np.asarray(mask, dtype=bool)


def sample_tile_climate(planet_dir: Path, ref: TileRef) -> tuple[float | None, float | None]:
    """Mean conditioning temperature/precipitation over the tile's coarse cells.

    Returns ``(None, None)`` when no matching tier conditioning chart is on disk.
    """
    cond_path = conditioning_dir_for(planet_dir, ref.tier_id) / f"{ref.chart_id}.npz"
    if not cond_path.is_file():
        return None, None
    with np.load(cond_path) as data:
        temp = np.asarray(data["temperature_sea_level_c"], dtype=np.float64)
        precip = np.asarray(data["precipitation_mm"], dtype=np.float64)
    rows = np.arange(ref.r0, ref.r0 + ref.tile_cells) % temp.shape[0]
    cols = np.arange(ref.c0, ref.c0 + ref.tile_cells) % temp.shape[1]
    return float(temp[np.ix_(rows, cols)].mean()), float(precip[np.ix_(rows, cols)].mean())


class SmoothElevation:
    """Cubic B-spline continuous surface over a tile elevation raster."""

    def __init__(self, frame: TileFrame) -> None:
        self._frame = frame
        rows = np.arange(frame.height, dtype=np.float64)
        cols = np.arange(frame.width, dtype=np.float64)
        self._spline = RectBivariateSpline(rows, cols, frame.elevation_m, kx=3, ky=3, s=0)

    def _px(self, x_m: float | np.ndarray, y_m: float | np.ndarray) -> tuple[Any, Any]:
        col, row = self._frame.local_to_px(x_m, y_m)
        col_a = np.asarray(col, dtype=np.float64)
        row_a = np.asarray(row, dtype=np.float64)
        return col_a, row_a

    def elevation(self, x_m: float | np.ndarray, y_m: float | np.ndarray) -> Any:
        px, py = self._px(x_m, y_m)
        out = self._spline.ev(py, px)
        if np.asarray(x_m).ndim == 0:
            return float(np.asarray(out).item())
        return out

    def slope_aspect(self, x_m: float | np.ndarray, y_m: float | np.ndarray) -> tuple[Any, Any]:
        """Return ``(slope_deg, aspect_deg)`` from spline derivatives."""
        px, py = self._px(x_m, y_m)
        dz_drow = self._spline.ev(py, px, dx=1, dy=0)
        dz_dcol = self._spline.ev(py, px, dx=0, dy=1)
        dz_dx = dz_dcol / self._frame.dx_m
        dz_dy = -dz_drow / self._frame.dx_m
        slope = np.degrees(np.arctan(np.hypot(dz_dx, dz_dy)))
        aspect = np.degrees(np.arctan2(-dz_dx, dz_dy))
        if np.asarray(x_m).ndim == 0:
            return float(np.asarray(slope).item()), float(np.asarray(aspect).item())
        return slope, aspect

    def slope_deg(self, x_m: float | np.ndarray, y_m: float | np.ndarray) -> Any:
        return self.slope_aspect(x_m, y_m)[0]
