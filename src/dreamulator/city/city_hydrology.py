"""City-scale hydrology wrapper over the regional channel plus river vectorization."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy.ndimage import distance_transform_edt, label

from dreamulator.map.channel_width import hydraulic_width_m as hydraulic_width_m
from dreamulator.map.prog_erosion import RUNOFF_REFERENCE_MM
from dreamulator.map.region_hydrology import RegionHydrology, compute_region_hydrology

if TYPE_CHECKING:
    from .frame import TileFrame

#: Interim channel-onset discharge used by the city layer until the unified
#: hydrology step lands (see private plan city-blocks §3.3).
DEFAULT_CITY_RIVER_MIN_Q_M3S = 0.5
SECONDS_PER_EARTH_YEAR = 365.25 * 86400.0
RIVER_CLEARANCE_MARGIN_M = 20.0


@dataclass
class WindowWater:
    """Native water classes sampled on the city grid, with directed river geometry."""

    ocean: np.ndarray
    lakes: np.ndarray
    lake_level_m: np.ndarray
    channels: np.ndarray
    sea_level_m: float
    rivers: list[dict[str, Any]]


@dataclass
class CityHydrology:
    """Regional hydrology products plus city-layer discharge/clearance fields."""

    region: RegionHydrology | WindowWater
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

    def land_mask(
        self, frame: TileFrame, at: tuple[np.ndarray, np.ndarray] | slice = slice(None)
    ) -> np.ndarray:
        region = self.region
        land = ~region.ocean[at] if isinstance(region, WindowWater) else frame.elevation_m[at] > 0
        return np.asarray(land & ~region.lakes[at].astype(bool), dtype=bool)

    def ocean_mask(self, frame: TileFrame) -> np.ndarray:
        if isinstance(self.region, WindowWater):
            return self.region.ocean
        return ocean_water_mask(frame.elevation_m)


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
    return city_water_fields(frame, region, discharge, clearance_margin_m)


def river_segments(rivers: list[dict[str, Any]]) -> tuple[np.ndarray, np.ndarray]:
    """Directed reaches carry their upstream discharge and width."""
    lines = []
    widths = []
    for river in rivers:
        xy = np.asarray(river["points_m"], dtype=float)
        if len(xy) < 2:
            continue
        lines.append(np.stack((xy[:-1], xy[1:]), axis=1))
        widths.append(np.asarray(river["width_m"], dtype=float)[:-1])
    if not lines:
        return np.empty((0, 2, 2)), np.empty(0)
    return np.concatenate(lines), np.concatenate(widths)


def _reserve_river_banks(
    frame: TileFrame, rivers: list[dict[str, Any]], margin: float, clearance: np.ndarray
) -> None:
    """A nearer tributary must not hide a wider reach. Update only local bank strips."""
    lines, widths = river_segments(rivers)
    cols, rows = frame.local_to_px(lines[:, :, 0], lines[:, :, 1])
    for (x0, x1), (y0, y1), width in zip(cols, rows, widths, strict=True):
        radius = width / 2 + margin
        pad = radius / frame.dx_m + 1
        left = max(0, int(min(x0, x1) - pad))
        right = min(frame.width, int(max(x0, x1) + pad) + 1)
        top = max(0, int(min(y0, y1) - pad))
        bottom = min(frame.height, int(max(y0, y1) + pad) + 1)
        if left >= right or top >= bottom:
            continue
        x = np.arange(left, right) - x0
        y = np.arange(top, bottom)[:, None] - y0
        dx, dy = x1 - x0, y1 - y0
        t = np.clip((x * dx + y * dy) / max(dx * dx + dy * dy, 1e-12), 0, 1)
        distance = np.hypot(x - t * dx, y - t * dy) * frame.dx_m
        local = clearance[top:bottom, left:right]
        np.minimum(local, distance - radius, out=local)


def city_water_fields(
    frame: TileFrame,
    region: RegionHydrology | WindowWater,
    discharge: np.ndarray,
    clearance_margin_m: float,
) -> CityHydrology:
    """Compute shared bank and channel setbacks without changing drainage."""
    elev = frame.elevation_m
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
    if isinstance(region, WindowWater):
        _reserve_river_banks(frame, region.rivers, clearance_margin_m, clearance)
    ocean = region.ocean if isinstance(region, WindowWater) else ocean_water_mask(elev)
    sea = region.sea_level_m if isinstance(region, WindowWater) else 0.0
    shore_mask = ocean | lakes
    if shore_mask.any():
        shore_px, (sr, sc) = distance_transform_edt(~shore_mask, return_indices=True)
        shore_distance = shore_px * frame.dx_m
        shore_is_lake = lakes[sr, sc]
        shore_level = np.where(shore_is_lake, region.lake_level_m[sr, sc], sea)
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
    if isinstance(region, WindowWater):
        return region.rivers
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


def _chaikin_closed(points: Any, frame: TileFrame, iterations: int = 2) -> Any:
    """Closed Chaikin corner cutting for polygon rings (removes grid stair-steps)."""
    pts = np.asarray(points, dtype=np.float64)
    if len(pts) > 1 and np.allclose(pts[0], pts[-1]):
        pts = pts[:-1]
    for _ in range(iterations):
        if len(pts) < 3:
            break
        nxt = np.empty((len(pts) * 2, 2), dtype=np.float64)
        rolled = np.roll(pts, -1, axis=0)
        nxt[0::2] = pts * 0.75 + rolled * 0.25
        nxt[1::2] = pts * 0.25 + rolled * 0.75
        # Window edges are cuts, not coastline. Pin their endpoints and corners.
        limit = np.array([frame.width, frame.height]) * (frame.dx_m / 2)
        fixed = (np.abs(pts) >= limit - 1e-6).any(axis=1)
        nxt[0::2][fixed] = pts[fixed]
        nxt[1::2][fixed] = pts[fixed]
        pts = nxt[np.any(nxt != np.roll(nxt, 1, axis=0), axis=1)]
    return pts


def vectorize_lakes(
    frame: TileFrame,
    chyd: CityHydrology,
    *,
    simplify_tolerance_m: float | None = None,
) -> list[dict[str, Any]]:
    """Vectorize each connected lake component into smoothed local-metre polygons.

    Cell squares are unioned per connected component (so holes and multi-part
    lakes survive), simplified in pixel space and converted to the tile-centre
    metre frame used by the rest of the city plan.  Coordinates are returned in
    tile-local metres; callers subtract the city anchor for plan-relative rings.
    """
    lakes = chyd.region.lakes.astype(bool)
    if not lakes.any():
        return []
    from shapely.geometry import Polygon, box  # type: ignore[import-untyped]
    from shapely.ops import unary_union  # type: ignore[import-untyped]

    labels, count = label(lakes)
    tolerance_m = (
        frame.dx_m * 0.75 if simplify_tolerance_m is None else max(simplify_tolerance_m, 0.0)
    )
    tolerance_px = tolerance_m / frame.dx_m
    records: list[dict[str, Any]] = []
    for component in range(1, count + 1):
        rows, cols = np.nonzero(labels == component)
        if rows.size == 0:
            continue
        cells = [
            box(float(col) - 0.5, float(row) - 0.5, float(col) + 0.5, float(row) + 0.5)
            for row, col in zip(rows.tolist(), cols.tolist(), strict=True)
        ]
        geometry = unary_union(cells)
        if tolerance_px > 0.0:
            geometry = geometry.simplify(tolerance_px, preserve_topology=True)
        polygons = [geometry] if geometry.geom_type == "Polygon" else list(geometry.geoms)
        for polygon in polygons:
            if not isinstance(polygon, Polygon) or polygon.is_empty or polygon.area <= 0.0:
                continue

            def ring_m(coords: Any) -> list[list[float]]:
                arr = np.asarray(coords, dtype=np.float64)
                xs, ys = frame.px_to_local(arr[:, 0], arr[:, 1])
                x_arr = np.asarray(xs, dtype=np.float64)
                y_arr = np.asarray(ys, dtype=np.float64)
                raw = [
                    [float(x), float(y)]
                    for x, y in zip(x_arr.tolist(), y_arr.tolist(), strict=True)
                ]
                smoothed = _chaikin_closed(raw, frame)
                return [[float(x), float(y)] for x, y in smoothed.tolist()]

            exterior = ring_m(polygon.exterior.coords)
            if len(exterior) < 3:
                continue
            holes = []
            for interior in polygon.interiors:
                ring = ring_m(interior.coords)
                if len(ring) >= 3:
                    holes.append(ring)
            area_m2 = float(polygon.area) * frame.dx_m * frame.dx_m
            records.append(
                {
                    "area_m2": area_m2,
                    "exterior": exterior,
                    "holes": holes,
                }
            )
    records.sort(key=lambda item: float(item["area_m2"]), reverse=True)
    out: list[dict[str, Any]] = []
    for index, record in enumerate(records):
        out.append(
            {
                "id": f"lake_{index:02d}",
                "area_m2": round(float(record["area_m2"]), 1),
                "exterior": record["exterior"],
                "holes": record["holes"],
            }
        )
    return out


def vectorize_ocean(
    frame: TileFrame,
    chyd: CityHydrology,
    *,
    simplify_tolerance_m: float | None = None,
) -> list[dict[str, Any]]:
    """Vectorize the connected ocean mask into simplified local-metre polygons.

    Runs of ocean cells are merged per row before unioning, so a coastal tile
    (hundreds of thousands of sea cells) stays fast. Use the full input extent.
    """
    ocean = chyd.ocean_mask(frame)
    if not ocean.any():
        return []
    from shapely.geometry import Polygon, box
    from shapely.ops import unary_union

    runs: list[Any] = []
    for row in range(frame.height):
        row_mask = ocean[row]
        if not row_mask.any():
            continue
        padded = np.concatenate(([False], row_mask, [False]))
        changes = np.flatnonzero(padded[1:] != padded[:-1])
        for start, stop in zip(changes[0::2].tolist(), changes[1::2].tolist(), strict=True):
            runs.append(
                box(float(start) - 0.5, float(row) - 0.5, float(stop) - 0.5, float(row) + 0.5)
            )
    if not runs:
        return []
    geometry = unary_union(runs)
    tolerance_m = (
        frame.dx_m * 0.75 if simplify_tolerance_m is None else max(simplify_tolerance_m, 0.0)
    )
    tolerance_px = tolerance_m / frame.dx_m
    if tolerance_px > 0.0 and not geometry.is_empty:
        geometry = geometry.simplify(tolerance_px, preserve_topology=True)
    polygons = (
        [geometry] if geometry.geom_type == "Polygon" else list(getattr(geometry, "geoms", []))
    )
    records: list[tuple[float, list[list[float]], list[list[list[float]]]]] = []
    for polygon in polygons:
        if not isinstance(polygon, Polygon) or polygon.is_empty or polygon.area <= 0.0:
            continue

        def ring_m(coords: Any) -> list[list[float]]:
            arr = np.asarray(coords, dtype=np.float64)
            xs, ys = frame.px_to_local(arr[:, 0], arr[:, 1])
            x_arr = np.asarray(xs, dtype=np.float64)
            y_arr = np.asarray(ys, dtype=np.float64)
            raw = [
                [float(x), float(y)] for x, y in zip(x_arr.tolist(), y_arr.tolist(), strict=True)
            ]
            smoothed = _chaikin_closed(raw, frame)
            return [[float(x), float(y)] for x, y in smoothed.tolist()]

        exterior = ring_m(polygon.exterior.coords)
        if len(exterior) < 3:
            continue
        holes = []
        for interior in polygon.interiors:
            ring = ring_m(interior.coords)
            if len(ring) >= 3:
                holes.append(ring)
        records.append((float(polygon.area) * frame.dx_m * frame.dx_m, exterior, holes))
    records.sort(key=lambda item: item[0], reverse=True)
    return [
        {
            "id": f"ocean_{index:02d}",
            "area_m2": round(area_m2, 1),
            "exterior": exterior,
            "holes": holes,
        }
        for index, (area_m2, exterior, holes) in enumerate(records)
    ]


def lake_summary(chyd: CityHydrology, dx_m: float) -> dict[str, Any]:
    """Compact summary of lake coverage in the tile (polygons merged separately)."""
    lakes = chyd.region.lakes.astype(bool)
    cells = int(lakes.sum())
    area_km2 = cells * (dx_m / 1000.0) ** 2
    return {"cells": cells, "area_km2": round(area_km2, 4)}
