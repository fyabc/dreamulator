"""City-scale hydrology wrapper over the regional channel plus river vectorization."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy.ndimage import distance_transform_edt, label

from dreamulator.map.prog_erosion import RUNOFF_REFERENCE_MM
from dreamulator.map.region_hydrology import RegionHydrology, compute_region_hydrology

if TYPE_CHECKING:
    from .frame import TileFrame

#: Interim channel-onset discharge used by the city layer until the unified
#: hydrology step lands (see private plan city-blocks §3.3).
DEFAULT_CITY_RIVER_MIN_Q_M3S = 0.5
#: Width at 1 m³/s from the Leopold–Maddock width law W = a·Q^0.5 fitted to the
#: 33 calibration sections of the USGS mean-discharge table in scripts/geology/data/
#: (fit via scripts/geology/channel_geometry.py).
WIDTH_AT_1_M3S_M = 9.303920653210266
SECONDS_PER_EARTH_YEAR = 365.25 * 86400.0
RIVER_CLEARANCE_MARGIN_M = 20.0


def hydraulic_width_m(discharge_m3s: np.ndarray) -> np.ndarray:
    """Mean-flow river width in metres from the calibrated square-root law."""
    q = np.clip(np.asarray(discharge_m3s, dtype=np.float64), 0.0, None)
    return WIDTH_AT_1_M3S_M * np.sqrt(q)


@dataclass
class CityHydrology:
    """Regional hydrology products plus city-layer discharge/clearance fields."""

    region: RegionHydrology
    discharge_m3s: np.ndarray
    width_m: np.ndarray
    channel_distance_m: np.ndarray
    channel_clearance_m: np.ndarray
    nearest_channel_elevation_m: np.ndarray
    nearest_channel_discharge_m3s: np.ndarray
    shore_distance_m: np.ndarray
    shore_water_level_m: np.ndarray
    shore_is_lake: np.ndarray
    km_per_px: float


def ocean_water_mask(elevation_m: np.ndarray) -> np.ndarray:
    """Below-sea-level water connected to the tile boundary (exclude isolated pits)."""
    water = np.asarray(elevation_m) <= 0.0
    if not water.any():
        return water
    labels, count = label(water)
    if count <= 1:
        return water
    border_labels = set(labels[0, :].tolist())
    border_labels.update(labels[-1, :].tolist())
    border_labels.update(labels[:, 0].tolist())
    border_labels.update(labels[:, -1].tolist())
    border_labels.discard(0)
    if border_labels:
        mask = np.zeros_like(water)
        for value in sorted(border_labels):
            mask |= labels == value
        return mask
    sizes = np.bincount(labels.ravel())
    sizes[0] = 0
    return np.asarray(labels == int(np.argmax(sizes)), dtype=bool)


def compute_city_hydrology(
    frame: TileFrame,
    *,
    temp_c: float | None = None,
    precip_mm: float | None = None,
    river_min_q_m3s: float | None = DEFAULT_CITY_RIVER_MIN_Q_M3S,
    clearance_margin_m: float = RIVER_CLEARANCE_MARGIN_M,
) -> CityHydrology:
    """Run the regional hydrology channel on a tile and derive city water fields."""
    elev = frame.elevation_m
    temp_arr = np.full_like(elev, temp_c) if temp_c is not None else None
    precip_arr = np.full_like(elev, precip_mm) if precip_mm is not None else None
    region = compute_region_hydrology(
        elev,
        km_per_px=frame.dx_m / 1000.0,
        temp_c=temp_arr,
        precip_mm=precip_arr,
        river_min_q_m3s=river_min_q_m3s,
    )
    r0_m = RUNOFF_REFERENCE_MM / 1000.0
    discharge = region.accumulation * r0_m * frame.dx_m**2 / SECONDS_PER_EARTH_YEAR
    width = hydraulic_width_m(discharge)
    channels = region.channels.astype(bool)
    lakes = region.lakes.astype(bool)
    if channels.any():
        dist_px, (nr, nc) = distance_transform_edt(~channels, return_indices=True)
        channel_distance = dist_px * frame.dx_m
        nearest_w = width[nr, nc]
        clearance = channel_distance - (nearest_w / 2.0 + clearance_margin_m)
        nearest_ch_elev = elev[nr, nc]
        nearest_ch_q = discharge[nr, nc]
    else:
        channel_distance = np.full_like(elev, np.inf)
        clearance = np.full_like(elev, np.inf)
        nearest_ch_elev = np.full_like(elev, np.nan)
        nearest_ch_q = np.full_like(elev, np.nan)
    ocean = ocean_water_mask(elev)
    shore_mask = ocean | lakes
    if shore_mask.any():
        shore_px, (sr, sc) = distance_transform_edt(~shore_mask, return_indices=True)
        shore_distance = shore_px * frame.dx_m
        shore_is_lake = lakes[sr, sc]
        shore_level = np.where(shore_is_lake, region.lake_level_m[sr, sc], 0.0)
        del sr, sc
    else:
        shore_distance = np.full_like(elev, np.inf)
        shore_is_lake = np.zeros_like(lakes)
        shore_level = np.zeros_like(elev)
    return CityHydrology(
        region=region,
        discharge_m3s=discharge,
        width_m=width,
        channel_distance_m=channel_distance,
        channel_clearance_m=clearance,
        nearest_channel_elevation_m=nearest_ch_elev,
        nearest_channel_discharge_m3s=nearest_ch_q,
        shore_distance_m=shore_distance,
        shore_water_level_m=shore_level,
        shore_is_lake=shore_is_lake,
        km_per_px=frame.dx_m / 1000.0,
    )


def vectorize_rivers(frame: TileFrame, chyd: CityHydrology) -> list[dict[str, Any]]:
    """Trace the channel mask along the drainage receivers into non-overlapping polylines."""
    region = chyd.region
    channels = region.channels.astype(bool)
    if not channels.any():
        return []
    height, width = channels.shape
    ch_flat = channels.ravel()
    recv_flat = np.asarray(region.receiver, dtype=np.int64).ravel()
    discharge_flat = chyd.discharge_m3s.ravel()
    width_flat = chyd.width_m.ravel()
    perennial_flat = region.perennial.ravel()
    channel_cells = [int(i) for i in np.flatnonzero(ch_flat)]
    nexts: dict[int, int] = {}
    indeg: dict[int, int] = {}
    for idx in channel_cells:
        nxt = int(recv_flat[idx])
        if nxt >= 0 and ch_flat[nxt]:
            nexts[idx] = nxt
            indeg[nxt] = indeg.get(nxt, 0) + 1
        else:
            nexts[idx] = -1
    unvisited = set(channel_cells)
    heads = sorted(idx for idx in channel_cells if indeg.get(idx, 0) == 0)

    def take_chain(start: int) -> list[int]:
        chain: list[int] = []
        cur = start
        while cur in unvisited:
            chain.append(cur)
            unvisited.remove(cur)
            nxt = nexts.get(cur, -1)
            if nxt not in unvisited:
                break
            cur = nxt
        return chain

    chains: list[list[int]] = []
    for head in heads:
        if head in unvisited:
            chains.append(take_chain(head))
    while unvisited:
        chains.append(take_chain(min(unvisited)))

    rivers: list[dict[str, Any]] = []
    for chain in chains:
        if not chain:
            continue
        rows = np.array([idx // width for idx in chain], dtype=np.float64)
        cols = np.array([idx % width for idx in chain], dtype=np.float64)
        xs, ys = frame.px_to_local(cols, rows)
        xs_arr = np.asarray(xs, dtype=np.float64)
        ys_arr = np.asarray(ys, dtype=np.float64)
        qs = discharge_flat[chain]
        widths = width_flat[chain]
        rivers.append(
            {
                "points_m": [[float(x), float(y)] for x, y in zip(xs_arr, ys_arr, strict=True)],
                "discharge_m3s": [float(q) for q in qs],
                "width_m": [float(w) for w in widths],
                "perennial": bool(all(bool(perennial_flat[i]) for i in chain)),
            }
        )
    return rivers


def smooth_river_centerline(
    points_m: np.ndarray | list[list[float]] | list[tuple[float, float]],
    widths_m: np.ndarray | list[float],
    *,
    iterations: int = 3,
) -> tuple[np.ndarray, np.ndarray]:
    """Smooth a river polyline with open Chaikin corner cutting, keeping widths aligned.

    Each iteration replaces every segment by two points at 1/4 and 3/4, so the
    result stays inside the original channel corridor (no cubic overshoot) while
    removing the D8 cell-step zig-zag.  Widths undergo the same linear blending.
    """
    pts = np.asarray(points_m, dtype=np.float64)
    if pts.ndim != 2 or pts.shape[0] < 2:
        return pts.reshape((-1, 2)), np.asarray(widths_m, dtype=np.float64).reshape(-1)
    w = np.asarray(widths_m, dtype=np.float64).reshape(-1)
    if w.size == 0:
        w = np.full(pts.shape[0], 10.0, dtype=np.float64)
    elif w.size != pts.shape[0]:
        src = np.linspace(0.0, 1.0, w.size)
        dst = np.linspace(0.0, 1.0, pts.shape[0])
        w = np.interp(dst, src, w)
    for _ in range(max(0, int(iterations))):
        if pts.shape[0] < 3:
            break
        q = 0.75 * pts[:-1] + 0.25 * pts[1:]
        r = 0.25 * pts[:-1] + 0.75 * pts[1:]
        qw = 0.75 * w[:-1] + 0.25 * w[1:]
        rw = 0.25 * w[:-1] + 0.75 * w[1:]
        count = pts.shape[0]
        new_pts = np.empty((2 * count, 2), dtype=np.float64)
        new_w = np.empty(2 * count, dtype=np.float64)
        new_pts[0] = pts[0]
        new_w[0] = w[0]
        new_pts[1:-1:2] = q
        new_pts[2:-1:2] = r
        new_w[1:-1:2] = qw
        new_w[2:-1:2] = rw
        new_pts[-1] = pts[-1]
        new_w[-1] = w[-1]
        pts, w = new_pts, new_w
    return pts, w


def lake_summary(chyd: CityHydrology, dx_m: float) -> dict[str, Any]:
    """Compact summary of lake coverage in the tile (polygons come later)."""
    lakes = chyd.region.lakes.astype(bool)
    cells = int(lakes.sum())
    area_km2 = cells * (dx_m / 1000.0) ** 2
    return {"cells": cells, "area_km2": round(area_km2, 4)}
