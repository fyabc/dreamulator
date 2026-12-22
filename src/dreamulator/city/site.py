"""City anchor refinement inside a 30 m refinement tile."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

if TYPE_CHECKING:
    from .city_hydrology import CityHydrology
    from .frame import SmoothElevation, TileFrame
    from .styles import PlannedGridStyle


@dataclass(frozen=True)
class CityAnchor:
    """Refined city anchor in tile pixel, local metre and geographic coordinates."""

    px_col: float
    px_row: float
    x_m: float
    y_m: float
    lon: float
    lat: float
    moved_m: float
    distance_to_water_m: float
    water_kind: str
    elevation_m: float
    slope_deg: float
    above_water_m: float


def refine_anchor(
    frame: TileFrame,
    surface: SmoothElevation,
    chyd: CityHydrology,
    site_px: tuple[float, float],
    *,
    functions: list[str] | tuple[str, ...] = (),
    style: PlannedGridStyle,
    min_water_distance_m: float = 100.0,
    max_water_distance_m: float = 1000.0,
    min_above_water_m: float = 3.0,
    step_px: int = 4,
) -> CityAnchor:
    """Pick a buildable low-slope anchor close to the fixture site.

    Inland cities prefer a river-bank point 100–1000 m from a channel and at
    least 3 m above it, ranked by relocation distance plus 1.25 times channel
    distance so the core sits on the river-side terrace instead of the outer
    edge of the allowed band.  Port cities prefer ocean/lake shore candidates
    when available (ranking travel from the site plus distance to the shore),
    and fall back to river-bank candidates otherwise.
    """
    elev = frame.elevation_m
    land = elev > 0
    lakes = chyd.region.lakes.astype(bool)
    dry_land = land & ~lakes
    site_col, site_row = site_px
    site_x, site_y = frame.px_to_local(site_col, site_row)
    site_x_f = float(np.asarray(site_x).item())
    site_y_f = float(np.asarray(site_y).item())
    rows = np.arange(step_px // 2, frame.height, step_px)
    cols = np.arange(step_px // 2, frame.width, step_px)
    grid_col, grid_row = np.meshgrid(cols, rows)
    col_flat = grid_col.ravel().astype(np.float64)
    row_flat = grid_row.ravel().astype(np.float64)
    col_i = np.clip(np.rint(col_flat).astype(np.int64), 0, frame.width - 1)
    row_i = np.clip(np.rint(row_flat).astype(np.int64), 0, frame.height - 1)
    base_mask = dry_land[row_i, col_i]
    xs, ys = frame.px_to_local(col_flat, row_flat)
    xs_arr = np.asarray(xs, dtype=np.float64)
    ys_arr = np.asarray(ys, dtype=np.float64)
    moved = np.hypot(xs_arr - site_x_f, ys_arr - site_y_f)

    river_d = chyd.channel_distance_m[row_i, col_i]
    river_ok = (
        base_mask
        & (river_d >= min_water_distance_m)
        & (river_d <= max_water_distance_m)
        & (chyd.channel_clearance_m[row_i, col_i] >= 0.0)
        & (chyd.nearest_channel_discharge_m3s[row_i, col_i] >= style.min_channel_discharge_m3s)
    )
    shore_ok = np.zeros_like(base_mask)
    if "port" in functions:
        shore_d = chyd.shore_distance_m[row_i, col_i]
        shore_ok = base_mask & (shore_d >= min_water_distance_m) & (shore_d <= max_water_distance_m)
    prefilter = river_ok | shore_ok
    if not prefilter.any():
        raise ValueError(
            "No valid city anchor candidate on this tile: need dry land with slope under "
            f"{style.site_max_slope_deg:g} deg within {min_water_distance_m:g}–"
            f"{max_water_distance_m:g} m of a channel (Q >= "
            f"{style.min_channel_discharge_m3s:g} m3/s) or shore."
        )
    cand_idx = np.flatnonzero(prefilter)
    cand_x = xs_arr[cand_idx]
    cand_y = ys_arr[cand_idx]
    cand_slope = np.asarray(surface.slope_deg(cand_x, cand_y), dtype=np.float64)
    cand_elev = np.asarray(surface.elevation(cand_x, cand_y), dtype=np.float64)
    cand_rows = row_i[cand_idx]
    cand_cols = col_i[cand_idx]
    cand_moved = moved[cand_idx]
    is_river = river_ok[cand_idx]
    above_river = cand_elev - chyd.nearest_channel_elevation_m[cand_rows, cand_cols]
    above_shore = cand_elev - chyd.shore_water_level_m[cand_rows, cand_cols]
    above = np.where(is_river, above_river, above_shore)
    valid = (
        (cand_slope <= style.site_max_slope_deg) & np.isfinite(above) & (above >= min_above_water_m)
    )
    if not valid.any():
        raise ValueError(
            "No valid city anchor after slope/height filtering: all water-side candidates "
            f"exceed {style.site_max_slope_deg:g} deg or sit under {min_above_water_m:g} m "
            "above the water surface."
        )
    vi = np.flatnonzero(valid)
    pick = -1
    if "port" in functions:
        cand_shore = chyd.shore_distance_m[cand_rows, cand_cols]
        shore_vi = vi[~is_river[vi]]
        if shore_vi.size:
            metric = cand_moved[shore_vi] + cand_shore[shore_vi]
            order = np.lexsort((cand_shore[shore_vi], metric))
            pick = int(shore_vi[int(order[0])])
    if pick < 0:
        cand_channel = chyd.channel_distance_m[cand_rows, cand_cols]
        inland_metric = cand_moved + 1.25 * cand_channel
        order = np.lexsort((cand_slope[vi], inland_metric[vi]))
        pick = int(vi[order[0]])
    pick_idx = int(cand_idx[pick])
    px_col = float(col_flat[pick_idx])
    px_row = float(row_flat[pick_idx])
    lat, lon = frame.px_to_latlon(px_col, px_row)
    water_kind: str
    if is_river[pick]:
        water_kind = "channel"
        water_d = float(chyd.channel_distance_m[cand_rows[pick], cand_cols[pick]])
    else:
        water_kind = (
            "lake" if bool(chyd.shore_is_lake[cand_rows[pick], cand_cols[pick]]) else "ocean"
        )
        water_d = float(chyd.shore_distance_m[cand_rows[pick], cand_cols[pick]])
    return CityAnchor(
        px_col=px_col,
        px_row=px_row,
        x_m=float(cand_x[pick]),
        y_m=float(cand_y[pick]),
        lon=float(lon),
        lat=float(lat),
        moved_m=float(cand_moved[pick]),
        distance_to_water_m=water_d,
        water_kind=water_kind,
        elevation_m=float(cand_elev[pick]),
        slope_deg=float(cand_slope[pick]),
        above_water_m=float(above[pick]),
    )
