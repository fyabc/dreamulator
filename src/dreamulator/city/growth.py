"""Road-network-first regional routing and accessibility-driven city growth."""

from __future__ import annotations

import heapq
import itertools
import math
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy.ndimage import (
    binary_dilation,
    binary_fill_holes,
    distance_transform_edt,
    label,
    maximum_filter,
)
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra
from shapely.geometry import (  # type: ignore[import-untyped]
    LineString,
    Point,
    Polygon,
    box,
)
from shapely.ops import polygonize, unary_union  # type: ignore[import-untyped]
from shapely.ops import split as shapely_split

from dreamulator.city.city_hydrology import smooth_river_centerline, vectorize_rivers

if TYPE_CHECKING:
    from dreamulator.city.city_hydrology import CityHydrology
    from dreamulator.city.frame import SmoothElevation, TileFrame

COARSE_STEP_PX = 2
#: Seconds of flat-ground travel charged for one bridge crossing (~2 km at 5 m/s).
RIVER_CROSSING_COST = 400.0
RIVER_SMOOTH_ITERATIONS = 3
#: Extra per-metre cost on coarse nodes already used by an earlier regional road
#: outside the shared core approach, so arterials to different gates diverge
#: instead of sharing one exit corridor.
REGIONAL_USED_NODE_PENALTY = 60.0
#: Keep arterial paths inside their target exit-bearing sector near the city.
EXIT_WEDGE_PENALTY = 60.0
EXIT_WEDGE_HALF_ANGLE_DEG = 35.0
EXIT_WEDGE_RADIUS_FACTOR = 2.2
#: Bridge spacing scales as BRIDGE_SPACING_FACTOR * sqrt(city_radius * river_width):
#: wider rivers need costlier spans and wider spacing, while larger cities have
#: proportionally longer urban river reaches and more crossings (sublinear growth).
BRIDGE_SPACING_FACTOR = 4.0
MIN_GATE_COUNT = 4
ROAD_MAX_SLOPE_DEG = 15.0
WATER_DISCHARGE_REFERENCE_M3S = 2.0


@dataclass(frozen=True)
class RegionalRoad:
    """One regional arterial connecting the city core to a tile-boundary gate."""

    points: list[tuple[float, float]]
    gate_bearing_deg: float
    length_m: float
    source: str
    destination_id: str | None = None


def _coarse_node_pixel(frame: TileFrame, row: int, col: int) -> tuple[float, float]:
    px = min(frame.width - 1.0, col * COARSE_STEP_PX + (COARSE_STEP_PX - 1) / 2.0)
    py = min(frame.height - 1.0, row * COARSE_STEP_PX + (COARSE_STEP_PX - 1) / 2.0)
    return px, py


def _coarse_output_point(
    frame: TileFrame, anchor_x: float, anchor_y: float, row: int, col: int
) -> tuple[float, float]:
    px, py = _coarse_node_pixel(frame, row, col)
    x, y = frame.px_to_local(px, py)
    return float(np.asarray(x).item()) - anchor_x, float(np.asarray(y).item()) - anchor_y


def _chaikin_smooth(
    points: list[tuple[float, float]], iterations: int = 2
) -> list[tuple[float, float]]:
    """Corner-cutting subdivision that turns coarse grid paths into smooth curves."""
    pts = list(points)
    for _ in range(iterations):
        if len(pts) < 3:
            break
        smoothed: list[tuple[float, float]] = [pts[0]]
        for p0, p1 in zip(pts[:-1], pts[1:], strict=True):
            smoothed.append((0.75 * p0[0] + 0.25 * p1[0], 0.75 * p0[1] + 0.25 * p1[1]))
            smoothed.append((0.25 * p0[0] + 0.75 * p1[0], 0.25 * p0[1] + 0.75 * p1[1]))
        smoothed.append(pts[-1])
        pts = smoothed
    return pts


def _road_land_slope(
    frame: TileFrame,
    chyd: CityHydrology,
    points: list[tuple[float, float]],
    anchor: Any,
    slope_px: np.ndarray | None = None,
) -> tuple[bool, float]:
    """Return whether sampled road pixels stay on dry land and their peak slope."""
    height, width = frame.height, frame.width
    lakes = chyd.region.lakes
    anchor_x, anchor_y = float(anchor.x_m), float(anchor.y_m)
    max_slope = 0.0
    for i in range(len(points) - 1):
        x0, y0 = points[i]
        x1, y1 = points[i + 1]
        c0, r0 = frame.local_to_px(x0 + anchor_x, y0 + anchor_y)
        c1, r1 = frame.local_to_px(x1 + anchor_x, y1 + anchor_y)
        col0, row0 = float(np.asarray(c0).item()), float(np.asarray(r0).item())
        col1, row1 = float(np.asarray(c1).item()), float(np.asarray(r1).item())
        steps = max(1, int(math.ceil(max(abs(col1 - col0), abs(row1 - row0)))))
        for k in range(steps + 1):
            f = k / steps
            ci = int(round(col0 + (col1 - col0) * f))
            ri = int(round(row0 + (row1 - row0) * f))
            if ci < 0 or ci >= width or ri < 0 or ri >= height:
                return False, max_slope
            if frame.elevation_m[ri, ci] <= 0.0 or bool(lakes[ri, ci]):
                return False, max_slope
            if slope_px is not None:
                max_slope = max(max_slope, float(slope_px[ri, ci]))
    return True, max_slope


def _channel_band_crossings(
    frame: TileFrame,
    chyd: CityHydrology,
    anchor: Any,
    points: list[tuple[float, float]],
) -> int:
    """Count contiguous river-channel bands crossed along a polyline."""
    height, width = frame.height, frame.width
    bands = binary_dilation(chyd.region.channels.astype(bool), np.ones((3, 3), dtype=bool))
    anchor_x, anchor_y = float(anchor.x_m), float(anchor.y_m)
    hits: list[bool] = []
    for i in range(len(points) - 1):
        x0, y0 = points[i]
        x1, y1 = points[i + 1]
        c0, r0 = frame.local_to_px(x0 + anchor_x, y0 + anchor_y)
        c1, r1 = frame.local_to_px(x1 + anchor_x, y1 + anchor_y)
        col0, row0 = float(np.asarray(c0).item()), float(np.asarray(r0).item())
        col1, row1 = float(np.asarray(c1).item()), float(np.asarray(r1).item())
        steps = max(1, int(math.ceil(max(abs(col1 - col0), abs(row1 - row0)))))
        for k in range(steps + 1):
            f = k / steps
            ci = int(round(col0 + (col1 - col0) * f))
            ri = int(round(row0 + (row1 - row0) * f))
            if 0 <= ci < width and 0 <= ri < height:
                hits.append(bool(bands[ri, ci]))
    crossings = 0
    in_band = False
    for hit in hits:
        if hit and not in_band:
            crossings += 1
        in_band = hit
    return crossings


def _smooth_road(
    frame: TileFrame,
    chyd: CityHydrology,
    anchor: Any,
    points: list[tuple[float, float]],
    slope_px: np.ndarray | None = None,
    max_slope_deg: float = ROAD_MAX_SLOPE_DEG,
) -> list[tuple[float, float]]:
    """Smooth a coarse path without adding water climbs or river crossings.

    Valley roads may already traverse terrain steeper than the nominal 15°
    limit because the coarse route is terrain-cost constrained; corner cutting
    is therefore allowed up to the higher of 15° and the input path peak plus
    a small 2° tolerance, provided it stays on land and does not add river
    crossings.
    """
    base_crossings = _channel_band_crossings(frame, chyd, anchor, points)
    _base_ok, base_max = _road_land_slope(frame, chyd, points, anchor, slope_px)
    slope_limit = max(max_slope_deg, base_max + 2.0)
    for iterations in (2, 1):
        candidate = _chaikin_smooth(points, iterations)
        on_land, candidate_max = _road_land_slope(frame, chyd, candidate, anchor, slope_px)
        if (
            on_land
            and candidate_max <= slope_limit + 1e-9
            and _channel_band_crossings(frame, chyd, anchor, candidate) <= base_crossings
        ):
            return candidate
    return points


def plan_regional_roads(
    frame: TileFrame,
    chyd: CityHydrology,
    anchor: Any,
    *,
    neighbors: list[dict[str, Any]] | None,
    main_street_width_m: float,
    corridor_half_m: float | None = None,
    city_radius_m: float | None = None,
) -> tuple[list[RegionalRoad], np.ndarray]:
    """Least-cost regional roads from the core seed to boundary gates.

    Terrain cost uses Tobler's walking speed from the tile slope; sea/lake are
    impassable and river crossing carries a bridge penalty. Gates aim at the
    nearest neighbouring settlements and are completed to four well-spread
    boundary points. Earlier road corridors are penalized outside the shared
    core so arterials to different gates diverge instead of sharing one exit.
    """
    dx = frame.dx_m
    step_m = dx * COARSE_STEP_PX
    height, width = frame.height, frame.width
    hc = max(2, int(math.ceil(height / COARSE_STEP_PX)))
    wc = max(2, int(math.ceil(width / COARSE_STEP_PX)))
    gy, gx = np.gradient(frame.elevation_m, dx)
    slope_px = np.degrees(np.arctan(np.hypot(gx, gy)))
    half_step = (COARSE_STEP_PX - 1) / 2.0
    coarse_row = np.minimum(np.arange(hc) * COARSE_STEP_PX + half_step, height - 1.0)
    coarse_col = np.minimum(np.arange(wc) * COARSE_STEP_PX + half_step, width - 1.0)
    row_i = np.clip(np.rint(coarse_row).astype(np.int64), 0, height - 1)
    col_i = np.clip(np.rint(coarse_col).astype(np.int64), 0, width - 1)
    rr, cc = np.meshgrid(row_i, col_i, indexing="ij")
    slope_field = maximum_filter(slope_px, size=COARSE_STEP_PX * 2 + 1, mode="nearest")
    slope_c = slope_field[rr, cc]
    elev_c = frame.elevation_m[rr, cc]
    lakes_c = chyd.region.lakes[rr, cc].astype(bool)
    passable = (elev_c > 0.0) & ~lakes_c
    grade = np.tan(np.radians(np.clip(slope_c, 0.0, 60.0)))
    speed = np.clip(6.0 * np.exp(-3.5 * np.abs(grade + 0.05)), 0.12, 6.0)
    steep_penalty = 1.0 + 0.6 * np.maximum(0.0, (slope_c - 10.0) / 5.0) ** 2
    node_cost = (1.0 / speed) * steep_penalty
    node_cost = np.where(passable, node_cost, np.inf)

    ids = np.arange(hc * wc, dtype=np.int64).reshape(hc, wc)
    edge_u_parts: list[np.ndarray] = []
    edge_v_parts: list[np.ndarray] = []
    edge_factor_parts: list[np.ndarray] = []

    def collect_edges(u: np.ndarray, v: np.ndarray, factor: float) -> None:
        edge_u_parts.append(u.ravel())
        edge_v_parts.append(v.ravel())
        edge_factor_parts.append(np.full(u.size, factor, dtype=np.float64))

    collect_edges(ids[:, :-1], ids[:, 1:], 1.0)
    collect_edges(ids[:-1, :], ids[1:, :], 1.0)
    root2 = math.sqrt(2.0)
    collect_edges(ids[:-1, :-1], ids[1:, 1:], root2)
    collect_edges(ids[:-1, 1:], ids[1:, :-1], root2)
    edge_u = np.concatenate(edge_u_parts)
    edge_v = np.concatenate(edge_v_parts)
    edge_factor = np.concatenate(edge_factor_parts)
    col_px_grid = np.minimum(
        np.arange(wc, dtype=np.float64) * COARSE_STEP_PX + half_step, width - 1.0
    )
    row_px_grid = np.minimum(
        np.arange(hc, dtype=np.float64) * COARSE_STEP_PX + half_step, height - 1.0
    )
    channels_px = binary_dilation(chyd.region.channels.astype(bool), np.ones((3, 3), dtype=bool))
    u_rows = edge_u // wc
    u_cols = edge_u % wc
    v_rows = edge_v // wc
    v_cols = edge_v % wc
    u_r_px = row_px_grid[u_rows]
    u_c_px = col_px_grid[u_cols]
    v_r_px = row_px_grid[v_rows]
    v_c_px = col_px_grid[v_cols]
    edge_crosses_channel = np.zeros(edge_u.shape, dtype=bool)
    edge_over_water = np.zeros(edge_u.shape, dtype=bool)
    lakes_px = chyd.region.lakes.astype(bool)
    sample_ts = tuple(i / 8.0 for i in range(9))
    for sample_t in sample_ts:
        sample_r = np.rint(u_r_px + (v_r_px - u_r_px) * sample_t).astype(np.int64)
        sample_c = np.rint(u_c_px + (v_c_px - u_c_px) * sample_t).astype(np.int64)
        sample_r = np.clip(sample_r, 0, height - 1)
        sample_c = np.clip(sample_c, 0, width - 1)
        edge_crosses_channel |= channels_px[sample_r, sample_c]
        edge_over_water |= (frame.elevation_m[sample_r, sample_c] <= 0.0) | lakes_px[
            sample_r, sample_c
        ]
    crossing_cost = edge_crosses_channel.astype(np.float64) * RIVER_CROSSING_COST
    del lakes_px
    del u_rows, u_cols, v_rows, v_cols, u_r_px, u_c_px, v_r_px, v_c_px

    def build_graph(cost_field: np.ndarray) -> Any:
        flat = cost_field.ravel()
        weights = step_m * edge_factor * 0.5 * (flat[edge_u] + flat[edge_v]) + crossing_cost
        weights = np.where(edge_over_water, np.inf, weights)
        valid = np.isfinite(weights) & (weights < 1e8)
        return coo_matrix(
            (weights[valid], (edge_u[valid], edge_v[valid])),
            shape=(hc * wc, hc * wc),
        ).tocsr()

    graph = build_graph(node_cost)
    node_col_px, node_row_px = np.meshgrid(col_px_grid, row_px_grid)
    node_x_full, node_y_full = frame.px_to_local(node_col_px, node_row_px)
    node_x = np.asarray(node_x_full, dtype=np.float64) - float(anchor.x_m)
    node_y = np.asarray(node_y_full, dtype=np.float64) - float(anchor.y_m)
    start_r = int(np.clip(round(float(anchor.px_row) / COARSE_STEP_PX), 0, hc - 1))
    start_c = int(np.clip(round(float(anchor.px_col) / COARSE_STEP_PX), 0, wc - 1))
    if not passable[start_r, start_c] or not np.isfinite(node_cost[start_r, start_c]):
        found = None
        for radius in range(1, max(hc, wc)):
            for dr in range(-radius, radius + 1):
                for dc in range(-radius, radius + 1):
                    r, c = start_r + dr, start_c + dc
                    if 0 <= r < hc and 0 <= c < wc and passable[r, c]:
                        found = (r, c)
                        break
                if found is not None:
                    break
            if found is not None:
                break
        if found is None:
            return [], np.full((height, width), np.inf)
        start_r, start_c = found
    start_idx = int(start_r * wc + start_c)
    dist, pred = dijkstra(
        graph,
        directed=False,
        indices=start_idx,
        return_predecessors=True,
    )

    boundary: list[int] = []
    for r in range(hc):
        for c in (0, wc - 1):
            boundary.append(int(r * wc + c))
    for c in range(1, wc - 1):
        for r in (0, hc - 1):
            boundary.append(int(r * wc + c))
    boundary = sorted(set(boundary))
    candidates: list[tuple[int, float, float, float]] = []
    for idx in boundary:
        if not np.isfinite(dist[idx]):
            continue
        r, c = divmod(idx, wc)
        x, y = _coarse_output_point(frame, anchor.x_m, anchor.y_m, r, c)
        d = math.hypot(x, y)
        candidates.append((idx, d, x, y))
    if not candidates:
        return [], np.full((height, width), np.inf)
    # bearings of nearby settlements
    neighbour_dirs: list[tuple[float, float, dict[str, Any]]] = []
    if neighbors:
        for rec in neighbors:
            site_rec = rec.get("site") or {}
            lat = float(site_rec.get("lat", 0.0))
            lon = float(site_rec.get("lon", 0.0))
            nx, ny = frame.latlon_to_px(lat, lon)
            lx, ly = frame.px_to_local(nx, ny)
            dx_m = float(np.asarray(lx).item()) - anchor.x_m
            dy_m = float(np.asarray(ly).item()) - anchor.y_m
            d_n = math.hypot(dx_m, dy_m)
            if d_n > 1.0:
                neighbour_dirs.append((math.atan2(dy_m, dx_m), d_n, rec))
        neighbour_dirs.sort(key=lambda item: item[1])

    def angle_diff(a: float, b: float) -> float:
        d = abs(a - b) % (2.0 * math.pi)
        return min(d, 2.0 * math.pi - d)

    selected: list[tuple[int, str, str | None]] = []
    target_bearings: dict[int, float] = {}
    if neighbour_dirs:
        for bearing, _, rec in neighbour_dirs[:3]:
            best = min(
                candidates,
                key=lambda item: (
                    angle_diff(math.atan2(item[3], item[2]), bearing)
                    if angle_diff(math.atan2(item[3], item[2]), bearing) <= math.radians(35)
                    else 10.0 + angle_diff(math.atan2(item[3], item[2]), bearing),
                    item[1],
                ),
            )
            destination_id = str(rec.get("id", "")) or None
            if all(best[0] != chosen for chosen, _, _ in selected):
                selected.append((best[0], "neighbor", destination_id))
                target_bearings[best[0]] = bearing
    chosen_angles = [math.atan2(c[3], c[2]) for c in candidates if c[0] in {s[0] for s in selected}]
    for idx, _d, x, y in sorted(candidates, key=lambda item: item[1]):
        if len(selected) >= MIN_GATE_COUNT:
            break
        if any(idx == chosen for chosen, _, _ in selected):
            continue
        ang = math.atan2(y, x)
        if chosen_angles and all(angle_diff(ang, a) >= math.radians(55.0) for a in chosen_angles):
            selected.append((idx, "terrain", None))
            target_bearings[idx] = ang
            chosen_angles.append(ang)
    if len(selected) < 2:
        for idx, _c, x, y in sorted(candidates, key=lambda item: item[1]):
            if len(selected) >= 2:
                break
            if all(idx != chosen for chosen, _, _ in selected):
                selected.append((idx, "terrain", None))
                target_bearings[idx] = math.atan2(y, x)

    ref_radius = city_radius_m
    if (ref_radius is None or ref_radius <= 0.0) and corridor_half_m and corridor_half_m > 0.0:
        ref_radius = corridor_half_m / 0.55
    if ref_radius is not None and ref_radius > 0.0:
        node_radius = np.hypot(node_x, node_y)
        node_bearing = np.arctan2(node_y, node_x)
        overlap_ramp = np.clip((node_radius - 0.15 * ref_radius) / (0.35 * ref_radius), 0.0, 1.0)
        near_exit_zone = node_radius <= EXIT_WEDGE_RADIUS_FACTOR * ref_radius
    else:
        node_radius = np.zeros((hc, wc), dtype=np.float64)
        node_bearing = np.zeros((hc, wc), dtype=np.float64)
        overlap_ramp = np.zeros((hc, wc), dtype=np.float64)
        near_exit_zone = np.zeros((hc, wc), dtype=bool)
    used_nodes = np.zeros((hc, wc), dtype=np.float64)
    roads: list[RegionalRoad] = []
    for gate_idx, source, destination_id in selected:
        gate_x, gate_y = _coarse_output_point(frame, anchor.x_m, anchor.y_m, *divmod(gate_idx, wc))
        gate_dist = math.hypot(gate_x, gate_y)
        gate_pred = pred
        biased_cost = node_cost
        needs_biased = False
        if corridor_half_m is not None and corridor_half_m > 0.0 and gate_dist > 1.0:
            bx = gate_x / gate_dist
            by = gate_y / gate_dist
            lateral = np.abs(-node_x * by + node_y * bx)
            beyond = np.maximum(0.0, lateral - corridor_half_m) / corridor_half_m
            biased_cost = biased_cost * (1.0 + 40.0 * beyond * beyond)
            needs_biased = True
        if np.any(used_nodes > 0.0):
            used_spread = maximum_filter(used_nodes, size=3, mode="constant")
            biased_cost = biased_cost + REGIONAL_USED_NODE_PENALTY * used_spread * overlap_ramp
            needs_biased = True
        if ref_radius is not None and ref_radius > 0.0:
            target_bearing = target_bearings.get(gate_idx, math.atan2(gate_y, gate_x))
            bearing_gap = np.abs(
                (node_bearing - target_bearing + math.pi) % (2.0 * math.pi) - math.pi
            )
            outside_wedge = near_exit_zone & (bearing_gap > math.radians(EXIT_WEDGE_HALF_ANGLE_DEG))
            if np.any(outside_wedge):
                biased_cost = biased_cost + np.where(outside_wedge, EXIT_WEDGE_PENALTY, 0.0)
                needs_biased = True
        if needs_biased:
            biased_graph = build_graph(biased_cost)
            biased_dist, biased_pred = dijkstra(
                biased_graph,
                directed=False,
                indices=start_idx,
                return_predecessors=True,
            )
            if np.isfinite(biased_dist[gate_idx]):
                gate_pred = biased_pred
        chain: list[int] = []
        cur = gate_idx
        guard = 0
        while cur != start_idx and cur >= 0 and guard <= hc * wc:
            chain.append(cur)
            cur = int(gate_pred[cur])
            guard += 1
        if cur != start_idx:
            continue
        chain.append(start_idx)
        chain.reverse()
        for idx in chain:
            r, c = divmod(idx, wc)
            used_nodes[r, c] += 1.0
        pts: list[tuple[float, float]] = [(0.0, 0.0)]
        for idx in chain[1:]:
            r, c = divmod(idx, wc)
            pts.append(_coarse_output_point(frame, anchor.x_m, anchor.y_m, r, c))
        if len(pts) < 2:
            continue
        raw_line = LineString(pts)
        line = raw_line.simplify(0.35 * step_m, preserve_topology=False)
        simplified_points = [(float(x), float(y)) for x, y in line.coords]
        raw_points = [(float(x), float(y)) for x, y in raw_line.coords]
        if _channel_band_crossings(
            frame, chyd, anchor, simplified_points
        ) > _channel_band_crossings(frame, chyd, anchor, raw_points):
            simplified_points = raw_points
        simplified = _smooth_road(
            frame,
            chyd,
            anchor,
            simplified_points,
            slope_px,
            ROAD_MAX_SLOPE_DEG,
        )
        length = float(LineString(simplified).length)
        roads.append(
            RegionalRoad(
                points=simplified,
                gate_bearing_deg=math.degrees(math.atan2(gate_y, gate_x)),
                length_m=length,
                source=source,
                destination_id=destination_id,
            )
        )
    return roads, road_distance_raster(frame, anchor, [r.points for r in roads])


def road_distance_raster(
    frame: TileFrame,
    anchor: Any,
    polylines: list[list[tuple[float, float]]],
) -> np.ndarray:
    """Euclidean distance (metres) from every tile pixel to the nearest main road."""
    height, width = frame.height, frame.width
    mask = np.zeros((height, width), dtype=bool)
    anchor_x, anchor_y = float(anchor.x_m), float(anchor.y_m)
    for line in polylines:
        for i in range(len(line) - 1):
            x0, y0 = line[i]
            x1, y1 = line[i + 1]
            tx0, ty0 = x0 + anchor_x, y0 + anchor_y
            tx1, ty1 = x1 + anchor_x, y1 + anchor_y
            px0, py0 = frame.local_to_px(tx0, ty0)
            px1, py1 = frame.local_to_px(tx1, ty1)
            c0, r0 = float(np.asarray(px0).item()), float(np.asarray(py0).item())
            c1, r1 = float(np.asarray(px1).item()), float(np.asarray(py1).item())
            steps = max(1, int(math.ceil(max(abs(c1 - c0), abs(r1 - r0)))))
            for k in range(steps + 1):
                f = k / steps
                ci = int(round(c0 + (c1 - c0) * f))
                ri = int(round(r0 + (r1 - r0) * f))
                if 0 <= ci < width and 0 <= ri < height:
                    mask[ri, ci] = True
    if not mask.any():
        return np.full((height, width), np.inf, dtype=np.float64)
    return np.asarray(distance_transform_edt(~mask) * frame.dx_m, dtype=np.float64)


@dataclass(frozen=True)
class RoadSegment:
    """One city road segment generated by internal face subdivision."""

    points: list[tuple[float, float]]
    cls: str
    length_m: float


@dataclass(frozen=True)
class RoadGrowthResult:
    """Road graph growth result with blocks emerging from faces."""

    roads: list[RoadSegment]
    blocks: list[Polygon]
    envelope_area_m2: float
    target_area_m2: float
    target_cells: int
    selected_cells: int
    max_face_area_m2: float
    face_count: int
    split_count: int
    city_road_length_m: float
    collector_street_width_m: float
    complete: bool
    envelope: Polygon
    center_decay_m: float
    road_decay_m: float
    water_decay_m: float
    max_radius_m: float
    min_score: float
    score_weights: tuple[float, float, float, float]
    water_influence: float = 1.8


def _chaikin_closed(
    points: list[tuple[float, float]], iterations: int = 2
) -> list[tuple[float, float]]:
    """Corner-cutting subdivision for a closed ring."""
    pts = list(points)
    for _ in range(iterations):
        if len(pts) < 3:
            break
        smoothed: list[tuple[float, float]] = []
        count = len(pts)
        for i in range(count):
            p0 = pts[i]
            p1 = pts[(i + 1) % count]
            smoothed.append((0.75 * p0[0] + 0.25 * p1[0], 0.75 * p0[1] + 0.25 * p1[1]))
            smoothed.append((0.25 * p0[0] + 0.75 * p1[0], 0.25 * p0[1] + 0.75 * p1[1]))
        pts = smoothed
    return pts


def _face_obb_axes(poly: Polygon) -> tuple[np.ndarray, np.ndarray, float, float]:
    rect = poly.minimum_rotated_rectangle
    coords = list(rect.exterior.coords)[:4]
    v0 = np.array(coords[1], dtype=np.float64) - np.array(coords[0], dtype=np.float64)
    v1 = np.array(coords[2], dtype=np.float64) - np.array(coords[1], dtype=np.float64)
    l0 = float(np.hypot(v0[0], v0[1]))
    l1 = float(np.hypot(v1[0], v1[1]))
    if l0 >= l1:
        return v0 / max(l0, 1e-9), v1 / max(l1, 1e-9), l0, l1
    return v1 / max(l1, 1e-9), v0 / max(l0, 1e-9), l1, l0


def _try_cut_face(
    face: Polygon,
    center: np.ndarray,
    direction: np.ndarray,
    half_len: float,
) -> tuple[list[LineString], list[Polygon]] | None:
    dx, dy = float(direction[0]), float(direction[1])
    line = LineString(
        [
            (float(center[0]) - dx * half_len, float(center[1]) - dy * half_len),
            (float(center[0]) + dx * half_len, float(center[1]) + dy * half_len),
        ]
    )
    pieces = [piece for piece in _polys_raw(shapely_split(face, line)) if piece.area > 1.0]
    if len(pieces) < 2:
        return None
    inter = line.intersection(face)
    chords = [seg for seg in _lines_raw(inter) if seg.length > 1.0]
    if not chords:
        return None
    return chords, pieces


def _split_face(
    face: Polygon,
    rng: np.random.Generator,
    *,
    block_shape: str,
    grid_angle_deg: float,
) -> tuple[list[LineString], list[Polygon]] | None:
    """Cut a face across its long axis with a slightly jittered local street chord."""
    centroid = np.array(face.centroid.coords[0], dtype=np.float64)
    xmin, ymin, xmax, ymax = face.bounds
    half_len = math.hypot(xmax - xmin, ymax - ymin) * 1.5 + 10.0
    long_ax, short_ax, long_len, short_len = _face_obb_axes(face)
    if block_shape == "grid":
        angle = math.radians(grid_angle_deg)
        axis_u = np.array([math.cos(angle), math.sin(angle)], dtype=np.float64)
        axis_v = np.array([-math.sin(angle), math.cos(angle)], dtype=np.float64)
        coords = np.asarray(face.exterior.coords, dtype=np.float64)
        extent_u = float(np.ptp(coords[:, 0] * axis_u[0] + coords[:, 1] * axis_u[1]))
        extent_v = float(np.ptp(coords[:, 0] * axis_v[0] + coords[:, 1] * axis_v[1]))
        if extent_u >= extent_v:
            long_ax, short_ax, long_len = axis_u, axis_v, extent_u
        else:
            long_ax, short_ax, long_len = axis_v, axis_u, extent_v
        jitter = float(rng.uniform(-0.05, 0.05)) * long_len
        cut_dir = short_ax
    else:
        rotation = float(rng.uniform(-0.17, 0.17))
        cos_r, sin_r = math.cos(rotation), math.sin(rotation)
        cut_dir = np.array(
            [
                short_ax[0] * cos_r - short_ax[1] * sin_r,
                short_ax[0] * sin_r + short_ax[1] * cos_r,
            ],
            dtype=np.float64,
        )
        jitter = float(rng.uniform(-0.07, 0.07)) * long_len
    base_center = centroid + long_ax * jitter
    candidates: list[tuple[np.ndarray, np.ndarray]] = [
        (base_center, cut_dir),
        (centroid, cut_dir),
        (centroid, long_ax),
        (centroid, short_ax),
    ]
    for center, direction in candidates:
        result = _try_cut_face(face, center, direction, half_len)
        if result is not None:
            return result
    return None


def _anchored_river_lines(
    frame: TileFrame,
    chyd: CityHydrology,
    anchor: Any,
) -> list[tuple[LineString, np.ndarray]]:
    """Smoothed river centerlines in anchor-local metres with aligned widths."""
    anchor_x = float(anchor.x_m)
    anchor_y = float(anchor.y_m)
    rivers: list[tuple[LineString, np.ndarray]] = []
    for river in vectorize_rivers(frame, chyd):
        pts = np.asarray(river.get("points_m", []), dtype=np.float64)
        if len(pts) < 2:
            continue
        widths = np.asarray(river.get("width_m", []), dtype=np.float64)
        smooth_pts, smooth_w = smooth_river_centerline(
            pts, widths, iterations=RIVER_SMOOTH_ITERATIONS
        )
        rel = smooth_pts - np.array([anchor_x, anchor_y], dtype=np.float64)
        rivers.append((LineString(rel), smooth_w))
    return rivers


def _clip_lines_to_polygon(line: LineString, poly: Polygon) -> list[LineString]:
    clipped = line.intersection(poly)
    return [seg for seg in _lines_raw(clipped) if seg.length > 1.0]


def _point_crossings(geom: Any) -> int:
    if geom.is_empty:
        return 0
    if geom.geom_type == "Point":
        return 1
    if geom.geom_type in ("MultiPoint", "GeometryCollection"):
        return sum(_point_crossings(part) for part in geom.geoms)
    if geom.geom_type == "LineString":
        return 2
    if geom.geom_type == "MultiLineString":
        return 2 * len(geom.geoms)
    return 0


def _sample_reach_sites(
    parts: list[LineString],
    count: int,
) -> list[tuple[Point, tuple[float, float]]]:
    """Evenly spaced sample points and tangents along a clipped river reach."""
    segments = [LineString(part.coords) for part in parts if part.length > 0.0]
    total = sum(seg.length for seg in segments)
    if not segments or total <= 0.0 or count <= 0:
        return []
    sites: list[tuple[Point, tuple[float, float]]] = []
    for i in range(count):
        target = (i + 0.5) / count * total
        acc = 0.0
        for index, seg in enumerate(segments):
            if target <= acc + seg.length or index == len(segments) - 1:
                s = min(max(target - acc, 0.0), seg.length)
                point = seg.interpolate(s)
                p0 = seg.interpolate(max(0.0, s - 1.0))
                p1 = seg.interpolate(min(seg.length, s + 1.0))
                tx, ty = p1.x - p0.x, p1.y - p0.y
                norm = math.hypot(tx, ty)
                if norm <= 1e-9:
                    tx, ty, norm = 1.0, 0.0, 1.0
                sites.append((point, (tx / norm, ty / norm)))
                break
            acc += seg.length
    return sites


def _pick_bridge_chord(
    boundary_poly: Polygon,
    site: Point,
    tangent: tuple[float, float],
    river_union: Any,
    diag: float,
) -> LineString | None:
    """Choose the shortest single-crossing chord through a river bridge site."""
    nx, ny = -tangent[1], tangent[0]
    best: tuple[tuple[int, int, float, float], LineString] | None = None
    for offset_deg in (0.0, 15.0, -15.0, 30.0, -30.0, 45.0, -45.0):
        angle = math.radians(offset_deg)
        cos_a, sin_a = math.cos(angle), math.sin(angle)
        dx = nx * cos_a - ny * sin_a
        dy = nx * sin_a + ny * cos_a
        ray = LineString(
            [
                (site.x - dx * diag, site.y - dy * diag),
                (site.x + dx * diag, site.y + dy * diag),
            ]
        )
        chunks = _clip_lines_to_polygon(ray, boundary_poly)
        if not chunks:
            continue
        chord = min(chunks, key=lambda seg: seg.distance(site))
        if chord.distance(site) > 2.0:
            continue
        crossings = _point_crossings(chord.intersection(river_union))
        if crossings == 0:
            continue
        key = (0 if crossings == 1 else 1, crossings, abs(offset_deg), chord.length)
        if best is None or key < best[0]:
            best = (key, chord)
    return best[1] if best is not None and best[0][1] == 1 else None


def _river_barriers_and_bridges(
    boundary_poly: Polygon,
    rivers: list[tuple[LineString, np.ndarray]],
    radius_scale: float,
    pitch: float,
) -> tuple[list[LineString], list[LineString]]:
    """River cut lines that split local streets plus deliberate bridge collectors."""
    barrier_lines: list[LineString] = []
    for line, _widths in rivers:
        barrier_lines.extend(_clip_lines_to_polygon(line, boundary_poly))
    if not barrier_lines:
        return [], []
    river_union = unary_union(barrier_lines)
    bridge_zone = boundary_poly.intersection(Point(0.0, 0.0).buffer(1.1 * radius_scale))
    if bridge_zone.is_empty:
        return barrier_lines, []
    diag = (
        math.hypot(
            boundary_poly.bounds[2] - boundary_poly.bounds[0],
            boundary_poly.bounds[3] - boundary_poly.bounds[1],
        )
        * 1.2
        + 10.0
    )
    connectors: list[LineString] = []
    for line, widths in rivers:
        clipped = _clip_lines_to_polygon(line, boundary_poly)
        if not clipped:
            continue
        pieces = _polys_raw(shapely_split(boundary_poly, line))
        if len(pieces) < 2:
            continue
        sorted_areas = sorted((piece.area for piece in pieces), reverse=True)
        if sorted_areas[1] < 0.02 * boundary_poly.area:
            continue
        reach_parts = _clip_lines_to_polygon(line, bridge_zone)
        total_len = sum(part.length for part in reach_parts)
        if total_len < max(pitch, 1.0):
            continue
        mean_width = float(np.median(widths)) if widths.size else 10.0
        spacing = BRIDGE_SPACING_FACTOR * math.sqrt(max(radius_scale * mean_width, 1.0))
        count = max(1, int(round(total_len / max(spacing, 1.0))))
        for site, tangent in _sample_reach_sites(reach_parts, count):
            chord = _pick_bridge_chord(boundary_poly, site, tangent, river_union, diag)
            if chord is not None:
                connectors.append(chord)
    return barrier_lines, connectors


def _build_envelope(
    frame: TileFrame,
    soft_mask: np.ndarray,
    score: np.ndarray,
    anchor: Any,
    *,
    anchor_x_m: float,
    anchor_y_m: float,
    target_area_m2: float,
    min_score: float,
    dx: float,
) -> tuple[Polygon, int, int, bool]:
    """Pick the highest-score contiguous land envelope around the core."""
    height, width = soft_mask.shape
    envelope_target = target_area_m2 * 1.10
    target_cells = max(4, int(round(envelope_target / (dx * dx))))
    eligible = soft_mask & (score >= min_score)
    anchor_col = int(round(float(anchor.px_col)))
    anchor_row = int(round(float(anchor.px_row)))
    anchor_col = min(max(anchor_col, 0), width - 1)
    anchor_row = min(max(anchor_row, 0), height - 1)
    eligible[anchor_row, anchor_col] = bool(soft_mask[anchor_row, anchor_col])
    eligible_idx = np.flatnonzero(eligible.ravel())
    if eligible_idx.size == 0:
        raise ValueError("No buildable land around the city core for road growth.")
    flat_score = score.ravel()
    order = np.lexsort((eligible_idx, -flat_score[eligible_idx]))
    chosen = eligible_idx[order[: min(target_cells, eligible_idx.size)]]
    selected = np.zeros_like(soft_mask, dtype=bool)
    selected.ravel()[chosen] = True
    selected[anchor_row, anchor_col] = True
    selected = binary_fill_holes(selected)
    labels, component_count = label(selected)
    if component_count > 1:
        anchor_label = int(labels[anchor_row, anchor_col])
        if anchor_label <= 0:
            sizes = np.bincount(labels.ravel())
            sizes[0] = 0
            anchor_label = int(np.argmax(sizes))
        selected = labels == anchor_label
    selected_cells = int(selected.sum())
    complete = eligible_idx.size >= target_cells and selected_cells >= target_cells

    cell = 4
    height, width = selected.shape
    rows_c = int(math.ceil(height / cell))
    cols_c = int(math.ceil(width / cell))
    padded = np.zeros((rows_c * cell, cols_c * cell), dtype=bool)
    padded[:height, :width] = selected
    coarse = padded.reshape(rows_c, cell, cols_c, cell).mean(axis=(1, 3)) >= 0.5
    anchor_cr = min(anchor_row // cell, rows_c - 1)
    anchor_cc = min(anchor_col // cell, cols_c - 1)
    coarse[anchor_cr, anchor_cc] = True
    boxes: list[Polygon] = []
    for cr in range(rows_c):
        for cc in range(cols_c):
            if not coarse[cr, cc]:
                continue
            col0 = cc * cell
            col1 = min(col0 + cell, width)
            row0 = cr * cell
            row1 = min(row0 + cell, height)
            x0 = (col0 - width / 2.0) * dx - anchor_x_m
            x1 = (col1 - width / 2.0) * dx - anchor_x_m
            y0 = (height / 2.0 - row1) * dx - anchor_y_m
            y1 = (height / 2.0 - row0) * dx - anchor_y_m
            boxes.append(box(x0, y0, x1, y1))
    union = unary_union(boxes)
    polys = _polys_raw(union)
    if not polys:
        raise ValueError("Failed to build city envelope from selected land.")
    poly = max(polys, key=lambda item: item.area)
    ring = [(float(x), float(y)) for x, y in list(poly.exterior.coords)[:-1]]
    smoothed = Polygon(_chaikin_closed(ring, 2))
    if not smoothed.is_valid or smoothed.is_empty or smoothed.area <= 0.0:
        smoothed = poly
    origin = Point(0.0, 0.0)
    if not smoothed.contains(origin):
        smoothed = poly
    simplified = smoothed.simplify(dx * 2.0, preserve_topology=True)
    if isinstance(simplified, Polygon) and simplified.is_valid and simplified.contains(origin):
        smoothed = simplified
    return smoothed, target_cells, selected_cells, complete


def _trim_line_to_land(
    frame: TileFrame,
    anchor: Any,
    land_px: np.ndarray,
    points: list[tuple[float, float]],
) -> list[list[tuple[float, float]]]:
    """Split a chord into dry-land runs, dropping samples over sea or lakes."""
    if len(points) < 2:
        return []
    height, width = land_px.shape
    anchor_x, anchor_y = float(anchor.x_m), float(anchor.y_m)

    def sample_is_land(x: float, y: float) -> bool:
        c, r = frame.local_to_px(x + anchor_x, y + anchor_y)
        ci = int(round(float(np.asarray(c).item())))
        ri = int(round(float(np.asarray(r).item())))
        if ci < 0 or ci >= width or ri < 0 or ri >= height:
            return False
        return bool(land_px[ri, ci])

    all_land = True
    for i in range(len(points) - 1):
        x0, y0 = points[i]
        x1, y1 = points[i + 1]
        c0, r0 = frame.local_to_px(x0 + anchor_x, y0 + anchor_y)
        c1, r1 = frame.local_to_px(x1 + anchor_x, y1 + anchor_y)
        col0, row0 = float(np.asarray(c0).item()), float(np.asarray(r0).item())
        col1, row1 = float(np.asarray(c1).item()), float(np.asarray(r1).item())
        steps = max(1, int(math.ceil(max(abs(col1 - col0), abs(row1 - row0)))))
        for k in range(steps + 1):
            f = k / steps
            x = x0 + (x1 - x0) * f
            y = y0 + (y1 - y0) * f
            if not sample_is_land(x, y):
                all_land = False
                break
        if not all_land:
            break
    if all_land:
        return [list(points)]
    runs: list[list[tuple[float, float]]] = []
    current: list[tuple[float, float]] = []
    for i in range(len(points) - 1):
        x0, y0 = points[i]
        x1, y1 = points[i + 1]
        c0, r0 = frame.local_to_px(x0 + anchor_x, y0 + anchor_y)
        c1, r1 = frame.local_to_px(x1 + anchor_x, y1 + anchor_y)
        col0, row0 = float(np.asarray(c0).item()), float(np.asarray(r0).item())
        col1, row1 = float(np.asarray(c1).item()), float(np.asarray(r1).item())
        steps = max(1, int(math.ceil(max(abs(col1 - col0), abs(row1 - row0)))))
        for k in range(steps + 1):
            if i > 0 and k == 0:
                continue
            f = k / steps
            x = x0 + (x1 - x0) * f
            y = y0 + (y1 - y0) * f
            if sample_is_land(x, y):
                current.append((x, y))
            else:
                if len(current) >= 2:
                    runs.append(current)
                current = []
    if len(current) >= 2:
        runs.append(current)
    return [run for run in runs if LineString(run).length >= 2.0]


def _extend_segment(segment: LineString, pad: float) -> LineString:
    """Extend a clipped line past its endpoints so polygonize nodes it with the ring."""
    coords = list(segment.coords)
    if len(coords) < 2 or pad <= 0.0:
        return segment
    x0, y0 = coords[0][0], coords[0][1]
    x1, y1 = coords[1][0], coords[1][1]
    d0 = math.hypot(x0 - x1, y0 - y1)
    start = (x0 + (x0 - x1) / d0 * pad, y0 + (y0 - y1) / d0 * pad) if d0 > 1e-9 else (x0, y0)
    xn, yn = coords[-1][0], coords[-1][1]
    xp, yp = coords[-2][0], coords[-2][1]
    d1 = math.hypot(xn - xp, yn - yp)
    end = (xn + (xn - xp) / d1 * pad, yn + (yn - yp) / d1 * pad) if d1 > 1e-9 else (xn, yn)
    return LineString([start, *coords[1:-1], end])


def _split_initial_faces(
    boundary_poly: Polygon,
    regional_roads: list[RegionalRoad],
    dx: float,
    extra_lines: list[LineString] | None = None,
) -> list[Polygon]:
    """Faces bounded by the envelope, clipped arterials and river barriers."""
    ring_line = LineString(list(boundary_poly.exterior.coords))
    lines: list[LineString] = [ring_line]
    for road in regional_roads:
        if len(road.points) < 2:
            continue
        clipped = LineString(road.points).intersection(boundary_poly)
        lines.extend(seg for seg in _lines_raw(clipped) if seg.length > dx)
    pad = max(dx * 0.25, 2.0)
    for extra in extra_lines or []:
        clipped_extra = extra.intersection(boundary_poly)
        lines.extend(
            _extend_segment(seg, pad) for seg in _lines_raw(clipped_extra) if seg.length > 1.0
        )
    merged = unary_union(lines)
    raw_faces: list[Polygon] = []
    boundary_guard = boundary_poly.buffer(1.0)
    for poly in polygonize(merged):
        if poly.area <= 10.0:
            continue
        if not boundary_guard.contains(poly.representative_point()):
            continue
        # Near-overlapping arterials can leave tiny sliver rings; fill them
        # and keep only maximal non-overlapping faces so the envelope still
        # partitions cleanly for subdivision.
        filled = Polygon(poly.exterior)
        if not filled.is_valid:
            filled = filled.buffer(0)
        if isinstance(filled, Polygon) and not filled.is_empty:
            raw_faces.append(filled)
    raw_faces.sort(key=lambda item: item.area, reverse=True)
    faces: list[Polygon] = []
    for face in raw_faces:
        probe = face.representative_point()
        if any(existing.contains(probe) for existing in faces):
            continue
        faces.append(face)
    if not faces:
        return [boundary_poly]
    if sum(poly.area for poly in faces) < boundary_poly.area * 0.80:
        return [boundary_poly]
    return faces


def grow_city_roads(
    frame: TileFrame,
    surface: SmoothElevation,
    chyd: CityHydrology,
    anchor: Any,
    road_distance_m: np.ndarray,
    regional_roads: list[RegionalRoad],
    *,
    target_area_m2: float,
    pitch: float,
    street_width_m: float,
    main_street_width_m: float,
    max_slope_deg: float,
    block_shape: str,
    grid_angle_deg: float,
    rng: np.random.Generator,
    water_influence: float = 1.8,
) -> RoadGrowthResult:
    """Grow a hierarchical city road network and derive blocks from its faces."""
    dx = frame.dx_m
    radius_scale = math.sqrt(target_area_m2 / math.pi)
    center_decay = 0.45 * radius_scale
    road_decay = 0.28 * radius_scale
    water_weight = 0.20 * water_influence
    water_decay = 0.25 * radius_scale * water_influence
    max_radius = 2.0 * radius_scale
    min_score = 0.22
    weights = (0.35, 0.30, water_weight, 0.15)

    height, width = frame.height, frame.width
    ys = ((height - 1) / 2.0 - np.arange(height)) * dx
    xs = (np.arange(width) - (width - 1) / 2.0) * dx
    yy, xx = np.meshgrid(ys, xs, indexing="ij")
    anchor_x_m = float(anchor.x_m)
    anchor_y_m = float(anchor.y_m)
    d_core = np.hypot(xx - anchor_x_m, yy - anchor_y_m)
    elevation = frame.elevation_m
    lakes = chyd.region.lakes.astype(bool)
    land = (elevation > 0.0) & ~lakes
    slope_deg = np.asarray(surface.slope_deg(xx.ravel(), yy.ravel()), dtype=np.float64).reshape(
        height, width
    )
    soft_mask = land & (slope_deg <= max_slope_deg) & (d_core <= max_radius)
    nearest_q = np.nan_to_num(
        np.asarray(chyd.nearest_channel_discharge_m3s, dtype=np.float64), nan=0.0
    )
    river_factor = np.clip(
        np.sqrt(np.maximum(nearest_q, 0.0) / WATER_DISCHARGE_REFERENCE_M3S), 0.25, 2.0
    )
    water_decay_safe = max(water_decay, 1e-6)
    channel_attraction = (
        weights[2]
        * river_factor
        * np.exp(-np.asarray(chyd.channel_distance_m, dtype=np.float64) / water_decay_safe)
    )
    shore_attraction = weights[2] * np.exp(
        -np.asarray(chyd.shore_distance_m, dtype=np.float64) / water_decay_safe
    )
    water_attraction = np.maximum(channel_attraction, shore_attraction)
    score = (
        weights[0] * np.exp(-d_core / max(center_decay, 1e-6))
        + weights[1] * np.exp(-road_distance_m / max(road_decay, 1e-6))
        + water_attraction
        + weights[3] * np.maximum(0.0, 1.0 - slope_deg / max(max_slope_deg, 1e-6))
    )
    score = np.where(np.isfinite(score), score, 0.0)

    boundary_poly, target_cells, selected_cells, complete = _build_envelope(
        frame,
        soft_mask,
        score,
        anchor,
        anchor_x_m=anchor_x_m,
        anchor_y_m=anchor_y_m,
        target_area_m2=target_area_m2,
        min_score=min_score,
        dx=dx,
    )
    rivers = _anchored_river_lines(frame, chyd, anchor)
    barrier_lines, bridge_connectors = _river_barriers_and_bridges(
        boundary_poly, rivers, radius_scale, pitch
    )
    initial_faces = _split_initial_faces(
        boundary_poly,
        regional_roads,
        dx,
        extra_lines=[*barrier_lines, *bridge_connectors],
    )

    collector_width = round(float(street_width_m) * 1.25, 1)
    max_face_area = 1.35 * pitch * pitch
    collector_threshold = max_face_area * 4.0
    collector_half = collector_width / 2.0

    land_px = np.asarray((elevation > 0.0) & ~lakes, dtype=bool)
    roads: list[RoadSegment] = []
    collector_chords: list[LineString] = []
    street_chords: list[LineString] = []
    for connector in bridge_connectors:
        connector_pts = [(float(x), float(y)) for x, y in connector.coords]
        for run in _trim_line_to_land(frame, anchor, land_px, connector_pts):
            roads.append(
                RoadSegment(
                    points=run,
                    cls="collector",
                    length_m=float(LineString(run).length),
                )
            )
        collector_chords.append(connector)

    heap: list[tuple[float, int, Polygon]] = []
    counter = itertools.count()
    for face in initial_faces:
        heapq.heappush(heap, (-float(face.area), next(counter), face))
    leaves: list[Polygon] = []
    split_count = 0
    max_splits = 4000
    while heap:
        neg_area, _, face = heapq.heappop(heap)
        if -neg_area <= max_face_area or split_count >= max_splits:
            leaves.append(face)
            leaves.extend(item[2] for item in heap)
            break
        result = _split_face(
            face,
            rng,
            block_shape=block_shape,
            grid_angle_deg=grid_angle_deg,
        )
        if result is None:
            leaves.append(face)
            continue
        chords, pieces = result
        if len(pieces) < 2 or not chords:
            leaves.append(face)
            continue
        split_count += 1
        cls = "collector" if face.area > collector_threshold else "street"
        for chord in chords:
            pts = [(float(x), float(y)) for x, y in chord.coords]
            for run in _trim_line_to_land(frame, anchor, land_px, pts):
                roads.append(
                    RoadSegment(
                        points=run,
                        cls=cls,
                        length_m=float(LineString(run).length),
                    )
                )
            if cls == "collector":
                collector_chords.append(chord)
            else:
                street_chords.append(chord)
        for piece in pieces:
            heapq.heappush(heap, (-float(piece.area), next(counter), piece))

    # Subtract all road corridors from the final faces to obtain blocks; the
    # envelope boundary itself is not a perimeter ring road, so outer blocks
    # end directly at the built-up edge.
    corridor_parts: list[Polygon] = []
    for road in regional_roads:
        if len(road.points) >= 2:
            clipped = LineString(road.points).intersection(boundary_poly)
            for seg in _lines_raw(clipped):
                corridor_parts.append(
                    seg.buffer(main_street_width_m / 2.0, cap_style=2, join_style=2)
                )
    for chord in collector_chords:
        corridor_parts.append(chord.buffer(collector_half, cap_style=2, join_style=2))
    for chord in street_chords:
        corridor_parts.append(chord.buffer(street_width_m / 2.0, cap_style=2, join_style=2))
    corridor = unary_union(corridor_parts)
    blocks: list[Polygon] = []
    for face in leaves:
        inset = face.difference(corridor)
        for block in _polys_raw(inset):
            if block.area >= 150.0:
                blocks.append(block)

    city_road_length = sum(seg.length_m for seg in roads)
    return RoadGrowthResult(
        roads=roads,
        blocks=blocks,
        envelope_area_m2=float(boundary_poly.area),
        target_area_m2=target_area_m2,
        target_cells=target_cells,
        selected_cells=selected_cells,
        max_face_area_m2=max_face_area,
        face_count=len(leaves),
        split_count=split_count,
        city_road_length_m=city_road_length,
        collector_street_width_m=collector_width,
        complete=complete,
        envelope=boundary_poly,
        center_decay_m=center_decay,
        road_decay_m=road_decay,
        water_decay_m=water_decay,
        max_radius_m=max_radius,
        min_score=min_score,
        score_weights=weights,
        water_influence=water_influence,
    )


def _polys_raw(geom: Any) -> list[Polygon]:
    if geom is None or geom.is_empty:
        return []
    if geom.geom_type == "Polygon":
        return [geom]
    if geom.geom_type in ("MultiPolygon", "GeometryCollection"):
        out: list[Polygon] = []
        for item in geom.geoms:
            out.extend(_polys_raw(item))
        return out
    return []


def _lines_raw(geom: Any) -> list[LineString]:
    if geom is None or geom.is_empty:
        return []
    if geom.geom_type == "LineString":
        return [geom]
    if geom.geom_type == "LinearRing":
        return [LineString(geom.coords)]
    if geom.geom_type in ("MultiLineString", "GeometryCollection"):
        out: list[LineString] = []
        for item in geom.geoms:
            out.extend(_lines_raw(item))
        return out
    return []
