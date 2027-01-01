"""City anchor refinement inside a 30 m refinement tile."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.ndimage import distance_transform_edt

from .city_hydrology import WindowWater

if TYPE_CHECKING:
    from collections.abc import Iterator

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
    return next(
        anchor_candidates(
            frame,
            surface,
            chyd,
            site_px,
            functions=functions,
            style=style,
            min_water_distance_m=min_water_distance_m,
            max_water_distance_m=max_water_distance_m,
            min_above_water_m=min_above_water_m,
            step_px=step_px,
        )
    )


def anchor_candidates(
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
    source: str | None = None,
    radius_m: float = 0,
) -> Iterator[CityAnchor]:
    """Rank sites by relocation and bank access, keeping the recorded port type."""
    dry_land = chyd.land_mask(frame)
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
    shore_d = chyd.shore_distance_m[row_i, col_i]
    shore_z = chyd.shore_water_level_m[row_i, col_i]
    shore_lake = chyd.shore_is_lake[row_i, col_i]
    if "port" in functions and source != "perennial_river":
        if source in ("ocean", "lake"):
            target = chyd.ocean_mask(frame) if source == "ocean" else chyd.region.lakes.astype(bool)
            if not target.any():
                raise ValueError(f"No {source} shore in this window for the recorded port")
            dist, (sr, sc) = distance_transform_edt(~target, return_indices=True)
            shore_d = dist[row_i, col_i] * frame.dx_m
            shore_lake = np.full_like(base_mask, source == "lake")
            shore_z = (
                chyd.region.lake_level_m[sr[row_i, col_i], sc[row_i, col_i]]
                if source == "lake"
                else np.full_like(
                    shore_d,
                    chyd.region.sea_level_m if isinstance(chyd.region, WindowWater) else 0.0,
                )
            )
            river_ok[:] = False
        shore_ok = (
            base_mask
            & (shore_d >= min_water_distance_m)
            & (shore_d <= max_water_distance_m)
            & (chyd.channel_clearance_m[row_i, col_i] >= 0)
        )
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
    cand_moved = moved[cand_idx]
    is_river = ~shore_ok[cand_idx]
    above_river = cand_elev - chyd.nearest_channel_elevation_m[row_i[cand_idx], col_i[cand_idx]]
    above_shore = cand_elev - shore_z[cand_idx]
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
    # A waterfront within the equivalent urban radius can be reached by normal
    # street growth. Prefer those sites before considering an outlying harbor.
    banks = vi[~is_river[vi]]
    if banks.size:
        distance = shore_d[cand_idx[banks]]
        cost = cand_moved[banks] + np.hypot(distance, above[banks])
        banks = banks[np.lexsort((cand_slope[banks], cost, distance > radius_m))]
    inland = vi[is_river[vi]]
    channel = river_d[cand_idx[inland]]
    inland = inland[np.lexsort((cand_slope[inland], cand_moved[inland] + 1.25 * channel))]
    for pick in np.concatenate((banks, inland)):
        i = cand_idx[pick]
        lat, lon = frame.px_to_latlon(float(col_flat[i]), float(row_flat[i]))
        yield CityAnchor(
            px_col=float(col_flat[i]),
            px_row=float(row_flat[i]),
            x_m=float(cand_x[pick]),
            y_m=float(cand_y[pick]),
            lon=float(lon),
            lat=float(lat),
            moved_m=float(cand_moved[pick]),
            distance_to_water_m=float(river_d[i] if is_river[pick] else shore_d[i]),
            water_kind="channel" if is_river[pick] else ("lake" if shore_lake[i] else "ocean"),
            elevation_m=float(cand_elev[pick]),
            slope_deg=float(cand_slope[pick]),
            above_water_m=float(above[pick]),
        )
