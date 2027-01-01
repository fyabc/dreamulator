"""Rule-based city plan generation: regional roads, accessibility growth, blocks, parcels."""

from __future__ import annotations

import hashlib
import json
import math
from collections import defaultdict
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np
import shapely  # type: ignore[import-untyped]
from scipy.ndimage import distance_transform_edt, gaussian_filter
from shapely.geometry import (  # type: ignore[import-untyped]
    LineString,
    Point,
    Polygon,
    box,
)
from shapely.ops import split as shapely_split  # type: ignore[import-untyped]
from shapely.ops import (
    substring,
    unary_union,
)

from dreamulator.city.city_hydrology import (
    DEFAULT_CITY_RIVER_MIN_Q_M3S,
    CityHydrology,
    compute_city_hydrology,
    lake_summary,
    river_segments,
    smooth_river_centerline,
    vectorize_lakes,
    vectorize_ocean,
    vectorize_rivers,
)
from dreamulator.city.frame import (
    SmoothElevation,
    TileFrame,
    WindowRef,
    sample_tile_climate,
    tile_ref_for_site,
)
from dreamulator.city.growth import (
    ROAD_MAX_SLOPE_DEG,
    WATER_DISCHARGE_REFERENCE_M3S,
    RegionalRoad,
    grow_city_roads,
    growth_radius_m,
    plan_regional_roads,
    road_distance_raster,
)
from dreamulator.city.site import CityAnchor, anchor_candidates
from dreamulator.city.styles import PlannedGridStyle, get_style
from dreamulator.city.water_policy import accepts_city_water
from dreamulator.entity_ids import settlement_display_name

if TYPE_CHECKING:
    from pathlib import Path

CITY_PLAN_SCHEMA = "city-plan-v1"
GENERATOR_VERSION = "city-blocks-m1"
ALLOWED_TIERS = frozenset({"town", "city", "metropolis"})


def _round_num(value: float, digits: int) -> float:
    return float(round(float(value), digits))


def _round_ring(ring: list[tuple[float, float]] | np.ndarray, digits: int = 1) -> list[list[float]]:
    return [[_round_num(float(x), digits), _round_num(float(y), digits)] for x, y in ring]


def _polys(geom: Any) -> list[Polygon]:
    if geom is None or geom.is_empty:
        return []
    if geom.geom_type == "Polygon":
        return [geom]
    if geom.geom_type in ("MultiPolygon", "GeometryCollection"):
        out: list[Polygon] = []
        for item in geom.geoms:
            out.extend(_polys(item))
        return out
    return []


def _lines(geom: Any) -> list[LineString]:
    if geom is None or geom.is_empty:
        return []
    if geom.geom_type == "LineString":
        return [geom]
    if geom.geom_type in ("MultiLineString", "GeometryCollection"):
        out: list[LineString] = []
        for item in geom.geoms:
            out.extend(_lines(item))
        return out
    return []


@dataclass(frozen=True)
class PortFacility:
    """One harbor facility polygon in city-local coordinates."""

    id: str
    type: str
    polygon: Polygon


@dataclass(frozen=True)
class PortLayout:
    """Coastal harbor district: quay platform, piers and shoreline reference line."""

    facilities: list[PortFacility]
    shoreline: list[tuple[float, float]]
    shoreline_length_m: float


@dataclass(frozen=True)
class SurroundingsLayout:
    """Non-urban land around the city: farmland and natural green patches."""

    farmland: list[tuple[int, Polygon]]
    green: list[Polygon]
    cell_m: float
    extent_m: float


def _context_polygon_record(poly: Polygon, tone: int | None = None) -> dict[str, Any]:
    """Serialize one surrounding-land polygon including interior rings."""
    holes = [
        _round_ring([(float(x), float(y)) for x, y in list(interior.coords)[:-1]])
        for interior in poly.interiors
    ]
    record: dict[str, Any] = {
        "exterior": _round_ring(_polygon_ring(poly)),
        "holes": holes,
    }
    if tone is not None:
        record["tone"] = tone
    return record


def _plan_surroundings(
    frame: TileFrame,
    surface: SmoothElevation,
    chyd: CityHydrology,
    anchor: Any,
    envelope: Polygon,
    *,
    radius_m: float,
    seed: int,
    rural_transition: float = 0.85,
) -> SurroundingsLayout:
    """Classify land around the urban envelope into farmland and natural green.

    Gentle, city-proximate lowland with patch noise becomes farmland; steep,
    highland (40 m above the anchor), riparian or distant land stays as natural
    green.  The mask is sampled on a deterministic 60 m grid, unioned into soft
    land-use patches and clipped to the frame bounds.  Natural green also
    underlies the city envelope, and farmland may enter a 140 m fringe band
    inside the envelope so removed fringe blocks expose a gradual urban-rural
    transition.
    """
    cell = 60.0
    tile_half_x = (frame.width - 1) / 2.0 * frame.dx_m
    tile_half_y = (frame.height - 1) / 2.0 * frame.dx_m
    avail_x = min(anchor.x_m + tile_half_x, tile_half_x - anchor.x_m)
    avail_y = min(anchor.y_m + tile_half_y, tile_half_y - anchor.y_m)
    extent = min(max(radius_m * 2.4, 1700.0), 4800.0, max(avail_x, 0.0), max(avail_y, 0.0))
    n = max(8, int(math.floor(2.0 * extent / cell)))
    half = n * cell / 2.0
    centered = (np.arange(n, dtype=np.float64) + 0.5) * cell - half
    gx, gy = np.meshgrid(centered, centered)
    tx = gx + float(anchor.x_m)
    ty = gy + float(anchor.y_m)
    col, row = frame.local_to_px(tx, ty)
    ci = np.clip(np.rint(col).astype(np.int64), 0, frame.width - 1)
    ri = np.clip(np.rint(row).astype(np.int64), 0, frame.height - 1)
    in_bounds = frame.contains_px(col, row, margin=0)
    ocean = chyd.ocean_mask(frame)
    land = in_bounds & ~ocean[ri, ci] & ~chyd.region.lakes[ri, ci].astype(bool)
    if not land.any():
        return SurroundingsLayout(farmland=[], green=[], cell_m=cell, extent_m=half)

    city_mask = shapely.contains_xy(envelope, gx, gy)
    city_dist = distance_transform_edt(~city_mask) * cell
    city_inner_dist = distance_transform_edt(city_mask) * cell
    envelope_dist = np.where(city_mask, city_inner_dist, city_dist)
    fringe_band = envelope_dist <= (radius_m * 0.13 * rural_transition)
    channel_dist = chyd.channel_distance_m[ri, ci]
    slope = np.zeros_like(gx)
    elevation = np.zeros_like(gx)
    if land.any():
        slope[land] = np.asarray(surface.slope_deg(tx[land], ty[land]), dtype=np.float64)
        elevation[land] = np.asarray(surface.elevation(tx[land], ty[land]), dtype=np.float64)
    context_rng = np.random.default_rng(seed + 104729)
    raw = context_rng.random((n, n))
    smooth = gaussian_filter(raw, sigma=2.2, mode="nearest")
    lo, hi = np.percentile(smooth, [2.0, 98.0])
    noise = np.clip((smooth - lo) / max(hi - lo, 1e-9), 0.0, 1.0)
    gentle = slope <= 6.5
    highland = (elevation - float(anchor.elevation_m)) >= 40.0
    near = city_dist <= radius_m * 1.1
    riparian = channel_dist <= max(35.0, 0.065 * radius_m)
    sea_dist = np.where(
        chyd.shore_is_lake[ri, ci],
        np.inf,
        np.asarray(chyd.shore_distance_m[ri, ci], dtype=np.float64),
    )
    coastal_buffer = min(420.0, max(90.0, 0.28 * radius_m))
    coast_ramp = np.clip((sea_dist - coastal_buffer) / max(coastal_buffer, 1.0), 0.0, 1.0)
    farmland_noise_threshold = 0.38 + 0.34 * (1.0 - coast_ramp)
    farmland_ok = (near & (noise > farmland_noise_threshold)) | (
        (noise > 0.72) & (sea_dist > coastal_buffer)
    )
    farmland_mask = (
        land & gentle & ~highland & ~riparian & ((~city_mask) | fringe_band) & farmland_ok
    )

    def _run_boxes(mask: np.ndarray) -> list[Polygon]:
        """Merge horizontal runs of mask cells into rectangles."""
        boxes: list[Polygon] = []
        for r in range(n):
            row = mask[r]
            if not row.any():
                continue
            padded = np.concatenate(([False], row, [False]))
            changes = np.flatnonzero(padded[1:] != padded[:-1])
            y0 = centered[r] - cell / 2.0
            y1 = centered[r] + cell / 2.0
            for start, end in zip(changes[0::2].tolist(), changes[1::2].tolist(), strict=True):
                boxes.append(
                    box(
                        centered[start] - cell / 2.0,
                        y0,
                        centered[end - 1] + cell / 2.0,
                        y1,
                    )
                )
        return boxes

    def _smooth(geom: Any, radius: float, simplify_m: float) -> Any:
        if geom.is_empty:
            return geom
        geom = geom.buffer(-radius, join_style=1).buffer(radius, join_style=1)
        geom = geom.buffer(radius, join_style=1).buffer(-radius, join_style=1)
        if geom.is_empty:
            return geom
        return geom.simplify(simplify_m, preserve_topology=True)

    extent_box = box(-half, -half, half, half)
    green_region = _smooth(unary_union(_run_boxes(land)), cell * 0.6, cell * 0.3)
    green_region = green_region.intersection(extent_box)
    green_polys = _polys(green_region)
    farmland_polys: list[tuple[int, Polygon]] = []
    if farmland_mask.any():
        crop_raw = context_rng.random((n, n))
        crop_smooth = gaussian_filter(crop_raw, sigma=2.6, mode="nearest")
        q_mid = float(np.percentile(crop_smooth, 50.0))
        tone_grid = (crop_smooth >= q_mid).astype(np.int64)
        covered: Any = None
        for tone in range(2):
            zone_mask = farmland_mask & (tone_grid == tone)
            if not zone_mask.any():
                continue
            farm_geom = _smooth(unary_union(_run_boxes(zone_mask)), cell * 0.4, cell * 0.18)
            farm_geom = farm_geom.intersection(extent_box)
            if covered is not None:
                farm_geom = farm_geom.difference(covered)
            for poly in _polys(farm_geom):
                farmland_polys.append((tone, poly))
            if not farm_geom.is_empty:
                covered = farm_geom if covered is None else unary_union([covered, farm_geom])
    return SurroundingsLayout(
        farmland=farmland_polys,
        green=green_polys,
        cell_m=cell,
        extent_m=half,
    )


@dataclass(frozen=True)
class VillageCluster:
    """One small rural village of low-rise blocks amid farmland."""

    id: str
    center: tuple[float, float]
    blocks: list[dict[str, Any]]
    parcels: list[dict[str, Any]]
    buildings: list[dict[str, Any]]
    center_lane: list[tuple[float, float]]
    area_m2: float


def _line_tangent_angle(line: LineString, point: Point) -> float:
    """Direction of a polyline near the projected point."""
    t = float(line.project(point))
    length = float(line.length)
    a = line.interpolate(max(0.0, t - 15.0))
    b = line.interpolate(min(length, t + 15.0))
    if abs(b.x - a.x) < 1e-9 and abs(b.y - a.y) < 1e-9:
        return 0.0
    return math.atan2(b.y - a.y, b.x - a.x)


def _make_village_cluster(
    vid: str,
    cx: float,
    cy: float,
    angle: float,
    rng: np.random.Generator,
    *,
    street_width_m: float,
    size_bias: float = 0.0,
) -> VillageCluster:
    """Build a variable-size village strip along a short lane.

    Village size follows a clipped lognormal draw (2–14 parcels): small
    hamlets may have a single row of 2–3 parcels, while larger settlements
    form longer two-row ribbons; roadside villages are slightly larger on
    average than interior farmland hamlets.
    """
    cos_a = math.cos(angle)
    sin_a = math.sin(angle)

    def world(u: float, v: float) -> tuple[float, float]:
        return (cx + cos_a * u - sin_a * v, cy + sin_a * u + cos_a * v)

    row_gap = street_width_m
    size_draw = float(np.clip(rng.lognormal(mean=size_bias, sigma=0.62), 0.28, 3.8))
    target_parcels = int(np.clip(round(6.0 * size_draw), 2, 14))
    single_row = target_parcels <= 3 and float(rng.random()) < 0.7
    if single_row:
        row_specs = [(1.0 if float(rng.random()) < 0.5 else -1.0, target_parcels)]
    else:
        left = int(np.clip(round(target_parcels * float(rng.uniform(0.35, 0.65))), 1, 7))
        right = int(np.clip(target_parcels - left, 1, 7))
        row_specs = [(-1.0, left), (1.0, right)]
    green_pick: tuple[int, int] | None = None
    if target_parcels >= 4 and float(rng.random()) < 0.45:
        green_pick = (int(rng.integers(0, len(row_specs))), len(row_specs) - 1)
        green_pick = (green_pick[0], row_specs[green_pick[0]][1] - 1)
    blocks: list[dict[str, Any]] = []
    parcels: list[dict[str, Any]] = []
    buildings: list[dict[str, Any]] = []
    parcel_idx = 0
    building_idx = 0
    max_u = 0.0
    for row_idx, (side, count) in enumerate(row_specs):
        widths = np.asarray(rng.uniform(14.0, 22.0, size=count), dtype=np.float64)
        depth = float(rng.uniform(17.0, 26.0))
        total = float(widths.sum())
        offset = float(rng.uniform(-9.0, 9.0))
        start_u = -total / 2.0 + offset
        end_u = start_u + total
        v0 = row_gap / 2.0 if side > 0 else -(row_gap / 2.0 + depth)
        v1 = v0 + depth
        block_ring = [world(start_u, v0), world(end_u, v0), world(end_u, v1), world(start_u, v1)]
        block_id = f"{vid}_block_{row_idx}"
        blocks.append(
            {
                "id": block_id,
                "polygon": _round_ring(block_ring),
                "area_m2": _round_num(total * depth, 2),
                "village_id": vid,
            }
        )
        max_u = max(max_u, abs(start_u), abs(end_u))
        cursor = start_u
        for j, width in enumerate(widths.tolist()):
            u0 = cursor
            u1 = cursor + width
            cursor = u1
            use = "green" if green_pick == (row_idx, j) else "residential"
            parcel_ring = [world(u0, v0), world(u1, v0), world(u1, v1), world(u0, v1)]
            parcel_poly = Polygon(parcel_ring)
            parcel_id = f"{vid}_parcel_{parcel_idx:02d}"
            parcel_idx += 1
            parcels.append(
                {
                    "id": parcel_id,
                    "block_id": block_id,
                    "polygon": _round_ring(parcel_ring),
                    "area_m2": _round_num(parcel_poly.area, 2),
                    "frontage_m": _round_num(_frontage_m(parcel_poly), 1),
                    "use": use,
                    "village_id": vid,
                }
            )
            if use == "green":
                continue
            inset = 2.2
            if width <= 2.0 * inset + 2.0 or depth <= 2.0 * inset + 2.0:
                continue
            footprint = [
                world(u0 + inset, v0 + inset),
                world(u1 - inset, v0 + inset),
                world(u1 - inset, v1 - inset),
                world(u0 + inset, v1 - inset),
            ]
            building_id = f"{vid}_building_{building_idx:02d}"
            building_idx += 1
            buildings.append(
                {
                    "id": building_id,
                    "parcel_id": parcel_id,
                    "footprint": _round_ring(footprint),
                    "stories": 1,
                    "height_m": 3.2,
                    "use": "residential",
                    "village_id": vid,
                }
            )
    center_lane = [world(-max_u - 6.0, 0.0), world(max_u + 6.0, 0.0)]
    return VillageCluster(
        id=vid,
        center=(cx, cy),
        blocks=blocks,
        parcels=parcels,
        buildings=buildings,
        center_lane=center_lane,
        area_m2=sum(float(block["area_m2"]) for block in blocks),
    )


def _plan_villages(
    surroundings: SurroundingsLayout,
    envelope: Polygon,
    roads: list[Any],
    *,
    radius_m: float,
    street_width_m: float,
    seed: int,
    rural_transition: float = 0.85,
) -> list[VillageCluster]:
    """Place small villages along radial roads and in farmland (peri-urban ribbon).

    Peri-urban research describes ribbon development along radial transport
    axes plus scattered farming villages.  Each radial arterial gets at most
    one village offset to one side inside farmland. Route access lanes only
    once all village and city footprints are available.
    """
    farm_polys = [poly for _, poly in surroundings.farmland]
    if not farm_polys:
        return []
    farm_union = unary_union(farm_polys)
    inset = farm_union.buffer(-32.0)
    if inset.is_empty:
        inset = farm_union.buffer(-12.0)
    if inset.is_empty:
        return []
    road_lines = [
        LineString(road.points) for road in roads if len(getattr(road, "points", [])) >= 2
    ]
    rng = np.random.default_rng(seed + 24821)
    half = float(surroundings.extent_m)
    min_env = max(55.0, radius_m * 0.08)
    max_env = min(half * 0.65, max(radius_m * 1.15, 350.0))
    max_coord = min(half * 0.78, max(radius_m * 1.35, 500.0))
    min_sep = max(90.0, radius_m * 0.18)
    offset_m = max(58.0, street_width_m * 5.5)
    chosen: list[tuple[float, float]] = []
    clusters: list[VillageCluster] = []
    target = max(
        0,
        min(
            10,
            int(round(0.065 * rural_transition * radius_m / max(street_width_m, 1.0))),
        ),
    )
    for line in road_lines:
        if len(clusters) >= target:
            break
        length = float(line.length)
        if length < 20.0:
            continue
        step = 60.0
        positions = np.arange(step * 0.5, length, step)
        candidates: list[tuple[float, float, float]] = []
        for position in positions.tolist():
            road_pt = line.interpolate(position)
            env_d = float(envelope.distance(road_pt))
            if env_d < min_env or env_d > max_env:
                continue
            tangent = _line_tangent_angle(line, road_pt)
            nx, ny = -math.sin(tangent), math.cos(tangent)
            for side in (-1.0, 1.0):
                cx = float(road_pt.x) + nx * offset_m * side
                cy = float(road_pt.y) + ny * offset_m * side
                point = Point(cx, cy)
                if not bool(shapely.contains_xy(inset, np.asarray([cx]), np.asarray([cy]))[0]):
                    continue
                if envelope.distance(point) < min_env:
                    continue
                if abs(cx) > max_coord or abs(cy) > max_coord:
                    continue
                if any(math.hypot(cx - px, cy - py) < min_sep for px, py in chosen):
                    continue
                candidates.append((cx, cy, tangent))
        if not candidates:
            continue
        pick = candidates[int(rng.integers(0, len(candidates)))]
        cx, cy, angle = pick
        vid = f"village_{len(clusters):02d}"
        cluster = _make_village_cluster(
            vid, cx, cy, angle, rng, street_width_m=street_width_m, size_bias=0.12
        )
        chosen.append((cx, cy))
        clusters.append(cluster)
    # Fill the remainder with interior farmland hamlets not tied to an arterial.
    if len(clusters) < target:
        sample_count = 220
        xs = rng.uniform(-max_coord, max_coord, sample_count)
        ys = rng.uniform(-max_coord, max_coord, sample_count)
        ranks = rng.random(sample_count)
        inside = shapely.contains_xy(inset, xs, ys)
        for idx in np.argsort(ranks).tolist():
            if len(clusters) >= target:
                break
            if not bool(inside[idx]):
                continue
            cx = float(xs[idx])
            cy = float(ys[idx])
            if any(math.hypot(cx - px, cy - py) < min_sep for px, py in chosen):
                continue
            point = Point(cx, cy)
            env_d = float(envelope.distance(point))
            if env_d < min_env or env_d > max_env:
                continue
            angle = float(rng.uniform(0.0, math.pi))
            vid = f"village_{len(clusters):02d}"
            cluster = _make_village_cluster(
                vid, cx, cy, angle, rng, street_width_m=street_width_m, size_bias=-0.12
            )
            chosen.append((cx, cy))
            clusters.append(cluster)
    return clusters


def _connect_villages(
    streets: list[dict[str, Any]], footprints: shapely.STRtree, width_m: float
) -> None:
    """Connect lane ends to the nearest clear street within the rural access radius."""
    roads = [LineString(s["points"]) for s in streets if not s.get("village")]
    arterials = [LineString(s["points"]) for s in streets if s["class"] == "main"]
    if not arterials:
        return
    access_radius_m = 360.0
    network = shapely.STRtree(roads)
    lanes = [s for s in streets if s.get("village_id")]
    for lane in lanes:
        centerline = LineString(lane["points"])
        center = centerline.interpolate(0.5, normalized=True)
        if all(road.distance(center) > access_radius_m for road in arterials):
            continue
        if network.query(centerline, predicate="intersects").size:
            continue
        candidates = []
        for xy in lane["points"][0], lane["points"][-1]:
            start = Point(xy)
            for index in network.query(start, predicate="dwithin", distance=access_radius_m):
                road = roads[index]
                end = road.interpolate(road.project(start))
                points = _round_ring([tuple(xy), (end.x, end.y)])
                candidates.append((start.distance(end), points))
        for _, points in sorted(candidates):
            if footprints.query(LineString(points), predicate="dwithin", distance=width_m / 2).size:
                continue
            streets.append(
                {
                    "class": "street",
                    "width_m": width_m,
                    "points": points,
                    "village": True,
                    "rural_connector": True,
                }
            )
            break


def _street_conflicts(
    footprints: shapely.STRtree, streets: list[dict[str, Any]]
) -> dict[int, list[tuple[LineString, float]]]:
    """Test complete footprints against the round ends and joins of exported streets."""
    conflicts: dict[int, list[tuple[LineString, float]]] = defaultdict(list)
    for street in streets:
        line = LineString(street["points"])
        radius = float(street["width_m"]) / 2
        # Boundary contact alone is allowed. The tolerance is in metres.
        for index in footprints.query(line, predicate="dwithin", distance=radius - 1e-8):
            conflicts[int(index)].append((line, radius))
    return conflicts


def _protect_banks(
    buildings: list[dict[str, Any]],
    rivers: list[dict[str, Any]],
    margin: float,
    shores: list[dict[str, Any]],
    port: PortLayout | None,
) -> None:
    """Check entire footprints, including villages and edges between raster samples."""
    if not buildings:
        return
    footprints = shapely.STRtree([Polygon(b["footprint"]) for b in buildings])
    skipped: set[int] = set()
    lines, widths = river_segments(rivers)
    if len(lines):
        _, hits = footprints.query(
            shapely.linestrings(lines), predicate="dwithin", distance=widths / 2 + margin
        )
        skipped.update(hits.tolist())
    for body in shores:
        water = shapely.make_valid(Polygon(body["exterior"], body["holes"]))
        skipped.update(footprints.query(water, predicate="intersects").tolist())
    if port:
        for facility in port.facilities:
            skipped.update(footprints.query(facility.polygon, predicate="intersects").tolist())
    buildings[:] = [b for i, b in enumerate(buildings) if i not in skipped]


def _clear_streets(
    buildings: list[dict[str, Any]], streets: list[dict[str, Any]], width_m: float
) -> None:
    """Route optional links first, then reserve the fixed roadbeds before sampling heights."""
    footprints = shapely.STRtree([Polygon(b["footprint"]) for b in buildings])
    _connect_villages(streets, footprints, width_m)
    conflicts = _street_conflicts(footprints, streets)
    skipped = set()
    for index, hits in conflicts.items():
        # Compensate for the inward chord error of a polygonal buffer and
        # the maximum displacement when rounding vertices to the 0.1 m grid.
        quad_segs = 16
        clearance = math.sqrt(2) * 0.05
        corridors = [
            line.buffer(
                (radius + clearance) / math.cos(math.pi / (4 * quad_segs)), quad_segs=quad_segs
            )
            for line, radius in hits
        ]
        remaining = shapely.make_valid(footprints.geometries[index]).difference(
            unary_union(corridors)
        )
        parts = _polys(shapely.set_precision(remaining, 0.1))
        # The city format stores one exterior per building and cannot encode a hole.
        viable = [p for p in parts if p.area > 1.0 and not p.interiors]
        if viable:
            largest = max(viable, key=lambda p: p.area)
            buildings[index]["footprint"] = _round_ring(_polygon_ring(largest))
        else:
            skipped.add(index)
    if skipped:
        buildings[:] = [b for i, b in enumerate(buildings) if i not in skipped]


def _pixel_is_water(
    frame: TileFrame,
    water: np.ndarray,
    anchor: Any,
    x: float,
    y: float,
) -> bool:
    col, row = frame.local_to_px(x + anchor.x_m, y + anchor.y_m)
    ci = int(round(float(np.asarray(col).item())))
    ri = int(round(float(np.asarray(row).item())))
    if ci < 0 or ci >= frame.width or ri < 0 or ri >= frame.height:
        return False
    return bool(water[ri, ci])


def _plan_port_layout(
    frame: TileFrame,
    chyd: CityHydrology,
    anchor: CityAnchor,
    *,
    radius_m: float,
    street_width_m: float,
) -> PortLayout | None:
    """Build a modern_mixed harbor frontage along the real local shoreline.

    The quay frontage follows the actual sea/land boundary near the nearest
    coast to the core (sampled along the shore tangent), and jetties are rooted
    on that shoreline and extend into verified water.
    """
    dx = frame.dx_m
    water = (
        chyd.ocean_mask(frame) if anchor.water_kind == "ocean" else chyd.region.lakes.astype(bool)
    )
    # Search only the known shore radius. Never recompute a full distance
    # transform for every site rejected because of a headland or steep access.
    ac, ar = int(anchor.px_col), int(anchor.px_row)
    reach = math.ceil(anchor.distance_to_water_m / dx)
    top, left = max(0, ar - reach), max(0, ac - reach)
    rows, cols = np.nonzero(water[top : ar + reach + 1, left : ac + reach + 1])
    if not rows.size:
        return None
    rows += top
    cols += left
    nearest = np.argmin((rows - ar) ** 2 + (cols - ac) ** 2)
    water_row, water_col = rows[nearest], cols[nearest]
    wx, wy = frame.px_to_local(float(water_col), float(water_row))
    sea_x = float(np.asarray(wx).item()) - float(anchor.x_m)
    sea_y = float(np.asarray(wy).item()) - float(anchor.y_m)
    sea_len = math.hypot(sea_x, sea_y)
    if sea_len <= 1e-6:
        return None
    seaward = (sea_x / sea_len, sea_y / sea_len)
    tangent = (-seaward[1], seaward[0])
    shore_dist = max(0.0, sea_len - 0.5 * dx)
    shore_x = seaward[0] * shore_dist
    shore_y = seaward[1] * shore_dist
    wharf_len = max(220.0, min(520.0, radius_m * 0.95))
    half_wharf = wharf_len / 2.0
    shore_offset = max(7.0, min(14.0, street_width_m * 0.9))
    root_back = max(12.0, shore_offset + 6.0)
    probe_offsets = np.arange(-240.0, 241.0, 4.0)

    def _shoreline_crossing(base_x: float, base_y: float) -> tuple[float, float] | None:
        cols, rows = frame.local_to_px(
            anchor.x_m + base_x + seaward[0] * probe_offsets,
            anchor.y_m + base_y + seaward[1] * probe_offsets,
        )
        wet = np.zeros(len(probe_offsets), dtype=bool)
        inside = frame.contains_px(cols, rows)
        wet[inside] = water[np.rint(rows[inside]).astype(int), np.rint(cols[inside]).astype(int)]
        crossings = np.flatnonzero(inside[:-1] & (~wet[:-1]) & wet[1:])
        valid_crossings: list[int] = []
        for crossing in crossings.tolist():
            first_wet = float(probe_offsets[crossing + 1])
            if all(
                _pixel_is_water(
                    frame,
                    water,
                    anchor,
                    base_x + seaward[0] * (first_wet + ahead),
                    base_y + seaward[1] * (first_wet + ahead),
                )
                for ahead in (8.0, 16.0, 24.0)
            ):
                valid_crossings.append(crossing)
        if not valid_crossings:
            return None
        best = min(valid_crossings, key=lambda i: abs(float(probe_offsets[i])))
        crossing_offset = float(probe_offsets[best + 1])
        return (
            base_x + seaward[0] * crossing_offset,
            base_y + seaward[1] * crossing_offset,
        )

    sample_count = max(11, int(round(wharf_len / 30.0)) + 1)
    u_values = np.linspace(-half_wharf, half_wharf, sample_count)
    sampled: list[tuple[float, tuple[float, float]] | None] = []
    for u in u_values.tolist():
        base_x = shore_x + tangent[0] * float(u)
        base_y = shore_y + tangent[1] * float(u)
        crossing = _shoreline_crossing(base_x, base_y)
        sampled.append(None if crossing is None else (float(u), crossing))
    runs: list[list[tuple[float, tuple[float, float]]]] = []
    current: list[tuple[float, tuple[float, float]]] = []
    for item in sampled:
        if item is None:
            if current:
                runs.append(current)
                current = []
        else:
            current.append(item)
    if current:
        runs.append(current)
    if not runs:
        return None
    center_u = 0.0
    run = max(
        runs,
        key=lambda items: (
            len(items) >= 3,
            -min(abs(u - center_u) for u, _ in items),
            len(items),
        ),
    )
    if len(run) < 3:
        return None
    shore_points = [point for _, point in run]
    shore_line = LineString(shore_points).simplify(3.0, preserve_topology=False)
    if shore_line.length < 80.0:
        return None

    facilities: list[PortFacility] = []
    apron_width = max(18.0, min(34.0, street_width_m * 2.5))
    # Samples run along (-seaward.y, seaward.x). Their left side is inland.
    # One connected apron also fills the gaps between successive angled quads.
    apron = shore_line.buffer(apron_width, single_sided=True, join_style="bevel")
    if apron.geom_type != "Polygon" or apron.is_empty:
        return None
    facilities.append(PortFacility(id="port_quay_00", type="quay", polygon=apron))
    pier_count = 4 if shore_line.length >= 380.0 else 3
    pier_len_max = max(32.0, min(85.0, radius_m * 0.12))
    pier_half_w = max(4.0, min(6.5, street_width_m * 0.55))
    shore_len = float(shore_line.length)
    for idx in range(pier_count):
        frac = 0.16 + 0.68 * idx / max(1, pier_count - 1)
        along = shore_len * frac
        base_point = shore_line.interpolate(along)
        probe_t = 12.0
        tangent_pts = [
            shore_line.interpolate(max(0.0, along - probe_t)),
            shore_line.interpolate(min(shore_len, along + probe_t)),
        ]
        tdx = float(tangent_pts[1].x - tangent_pts[0].x)
        tdy = float(tangent_pts[1].y - tangent_pts[0].y)
        tlen = math.hypot(tdx, tdy)
        local_tangent = tangent if tlen <= 1e-6 else (tdx / tlen, tdy / tlen)
        normal_a = (-local_tangent[1], local_tangent[0])
        if _pixel_is_water(
            frame,
            water,
            anchor,
            float(base_point.x) + normal_a[0] * 12.0,
            float(base_point.y) + normal_a[1] * 12.0,
        ):
            local_seaward = normal_a
        elif _pixel_is_water(
            frame,
            water,
            anchor,
            float(base_point.x) - normal_a[0] * 12.0,
            float(base_point.y) - normal_a[1] * 12.0,
        ):
            local_seaward = (-normal_a[0], -normal_a[1])
        else:
            local_seaward = seaward
        chosen_len: float | None = None
        for ratio in (1.0, 0.75, 0.5, 0.35):
            candidate_len = pier_len_max * ratio
            if all(
                _pixel_is_water(
                    frame,
                    water,
                    anchor,
                    float(base_point.x) + local_seaward[0] * candidate_len * step,
                    float(base_point.y) + local_seaward[1] * candidate_len * step,
                )
                for step in (0.25, 0.5, 0.75, 1.0)
            ):
                chosen_len = candidate_len
                break
        if chosen_len is None:
            continue
        corners: list[tuple[float, float]] = []
        for side in (-1.0, 1.0):
            for depth in (-root_back, chosen_len):
                corners.append(
                    (
                        float(base_point.x)
                        + local_seaward[0] * depth
                        + local_tangent[0] * pier_half_w * side,
                        float(base_point.y)
                        + local_seaward[1] * depth
                        + local_tangent[1] * pier_half_w * side,
                    )
                )
        ring = [corners[0], corners[1], corners[3], corners[2]]
        pier = Polygon(ring)
        if not pier.is_valid or pier.area <= 1.0 or not pier.intersects(apron):
            continue
        facilities.append(PortFacility(id=f"port_pier_{idx:02d}", type="pier", polygon=pier))
    if len(facilities) == 1:
        return None
    shoreline = [(float(x), float(y)) for x, y in shore_line.coords]
    return PortLayout(
        facilities=facilities,
        shoreline=shoreline,
        shoreline_length_m=shore_len,
    )


def _port_access(
    frame: TileFrame,
    surface: SmoothElevation,
    chyd: CityHydrology,
    anchor: CityAnchor,
    layout: PortLayout,
    width: float,
) -> RegionalRoad | None:
    """Try direct streets to the landward apron before accepting a harbor."""
    origin = Point(0, 0)
    quays = [f.polygon for f in layout.facilities if f.type == "quay"]
    for quay in sorted(quays, key=origin.distance):
        # End inside the platform so rounding does not reopen a gap.
        inner = quay.buffer(-width / 2)
        if inner.is_empty:
            continue
        end = shapely.shortest_line(origin, inner).coords[-1]
        length = math.hypot(*end)
        if length <= width:
            continue
        along = np.linspace(0, length, max(2, math.ceil(length / (frame.dx_m / 4)) + 1))
        across = np.array([-width / 2, 0, width / 2])[:, None]
        x = anchor.x_m + (along * end[0] - across * end[1]) / length
        y = anchor.y_m + (along * end[1] + across * end[0]) / length
        cols, rows = frame.local_to_px(x, y)
        if not frame.contains_px(cols, rows).all():
            continue
        cells = (np.rint(rows).astype(int), np.rint(cols).astype(int))
        if not chyd.land_mask(frame, cells).all() or (chyd.channel_clearance_m[cells] < 0).any():
            continue
        z = np.asarray(surface.elevation(x.ravel(), y.ravel())).reshape(x.shape)
        if np.max(np.abs(np.diff(z, axis=1)) / np.diff(along)) > math.tan(
            math.radians(ROAD_MAX_SLOPE_DEG)
        ):
            continue
        return RegionalRoad(
            [(0.0, 0.0), end], math.degrees(math.atan2(end[1], end[0])), length, "port"
        )
    return None


def _polygon_ring(poly: Polygon) -> list[tuple[float, float]]:
    return [(float(x), float(y)) for x, y in list(poly.exterior.coords)[:-1]]


def _obb_axes(poly: Polygon) -> tuple[np.ndarray, np.ndarray, float, float]:
    rect = poly.minimum_rotated_rectangle
    coords = list(rect.exterior.coords)[:4]
    v0 = np.array(coords[1]) - np.array(coords[0])
    v1 = np.array(coords[2]) - np.array(coords[1])
    l0 = float(np.hypot(v0[0], v0[1]))
    l1 = float(np.hypot(v1[0], v1[1]))
    if l0 >= l1:
        return v0 / max(l0, 1e-9), v1 / max(l1, 1e-9), l0, l1
    return v1 / max(l1, 1e-9), v0 / max(l0, 1e-9), l1, l0


def _split_polygon(
    poly: Polygon,
    rng: np.random.Generator,
    *,
    max_area: float,
    min_area: float,
    min_span: float,
) -> list[Polygon]:
    """Recursive OBB-aligned bisection of an arbitrary polygon into parcels."""
    out: list[Polygon] = []
    stack = [poly]
    while stack:
        current = stack.pop()
        if current.is_empty or current.area < 1e-6:
            continue
        if current.area <= max_area:
            out.append(current)
            continue
        long_ax, short_ax, long_len, short_len = _obb_axes(current)
        if short_len < min_span:
            out.append(current)
            continue
        centroid = np.array(current.centroid.coords[0])
        frac = float(rng.uniform(0.40, 0.60))
        cut_pt = centroid + long_ax * ((frac - 0.5) * long_len)
        half = max(long_len, short_len) + 10.0
        line = LineString(
            [
                cut_pt - short_ax * half,
                cut_pt + short_ax * half,
            ]
        )
        try:
            pieces = _polys(shapely_split(current, line))
        except Exception:
            pieces = []
        if len(pieces) != 2 or min(piece.area for piece in pieces) < min_area:
            out.append(current)
            continue
        stack.extend(pieces)
    return out


def _frontage_m(poly: Polygon) -> float:
    _, _, _, short_len = _obb_axes(poly)
    return short_len


def _sample_buildable(
    frame: TileFrame,
    surface: SmoothElevation,
    chyd: CityHydrology,
    pts_x: np.ndarray,
    pts_y: np.ndarray,
    max_slope_deg: float,
    *,
    road_distance_m: np.ndarray | None = None,
    road_clearance_m: float = 0.0,
) -> np.ndarray:
    """Evaluate land/water-clearance/road-clearance/slope at tile-local points (batch)."""
    px_col, px_row = frame.local_to_px(pts_x, pts_y)
    col = np.asarray(px_col, dtype=np.float64)
    row = np.asarray(px_row, dtype=np.float64)
    in_bounds = frame.contains_px(col, row, margin=0)
    ci = np.clip(np.rint(col).astype(np.int64), 0, frame.width - 1)
    ri = np.clip(np.rint(row).astype(np.int64), 0, frame.height - 1)
    land = chyd.land_mask(frame, (ri, ci))
    clearance = chyd.channel_clearance_m[ri, ci] >= 0.0
    pre_mask = in_bounds & land & clearance
    if road_distance_m is not None:
        pre_mask &= road_distance_m[ri, ci] >= road_clearance_m
    out = np.zeros(pts_x.shape, dtype=bool)
    if pre_mask.any():
        slope = np.asarray(surface.slope_deg(pts_x[pre_mask], pts_y[pre_mask]), dtype=np.float64)
        out[pre_mask] = slope <= max_slope_deg
    return out


def _parcel_sample_points(poly: Polygon) -> list[tuple[float, float]]:
    pts: list[tuple[float, float]] = []
    rp = poly.representative_point()
    pts.append((float(rp.x), float(rp.y)))
    exterior = poly.exterior
    for i in range(4):
        point = exterior.interpolate((i + 0.5) / 4.0, normalized=True)
        pts.append((float(point.x), float(point.y)))
    return pts


def _canonical_json(data: dict[str, Any]) -> str:
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _content_sha256(plan: dict[str, Any]) -> str:
    body = {k: v for k, v in plan.items() if k != "content_sha256"}
    return hashlib.sha256(_canonical_json(body).encode("utf-8")).hexdigest()


def _plan_invariant_counts(
    frame: TileFrame,
    chyd: CityHydrology,
    surface: SmoothElevation,
    style: PlannedGridStyle,
    anchor: Any,
    parcels: list[dict[str, Any]],
    buildings: list[dict[str, Any]],
    streets: list[dict[str, Any]],
    bridges: list[dict[str, Any]],
    rivers: list[dict[str, Any]],
) -> dict[str, int]:
    """Check the core geometric invariants of a finished city plan."""
    counts = {
        "parcel_on_unbuildable_land": 0,
        "parcel_over_steep_slope": 0,
        "building_outside_parcel": 0,
        "building_on_unbuildable_land": 0,
        "bridge_off_river": 0,
        "bridge_off_street": 0,
        "main_road_not_from_core": 0,
    }
    anchor_x = float(anchor.x_m)
    anchor_y = float(anchor.y_m)
    parcel_polys: dict[str, Polygon] = {}
    for parcel in parcels:
        try:
            parcel_polys[str(parcel["id"])] = Polygon(parcel["polygon"])
        except Exception:
            parcel_polys[str(parcel["id"])] = Polygon()
    parcel_reps: list[tuple[dict[str, Any], float, float]] = []
    for parcel in parcels:
        poly = parcel_polys[str(parcel["id"])]
        if poly.is_empty or poly.area <= 0.0:
            counts["parcel_on_unbuildable_land"] += 1
            continue
        rp = poly.representative_point()
        parcel_reps.append((parcel, float(rp.x), float(rp.y)))
    building_reps: list[tuple[dict[str, Any], float, float]] = []
    footprints: list[Polygon] = []
    for building in buildings:
        parcel_poly = parcel_polys.get(str(building.get("parcel_id")))
        try:
            foot = Polygon(building.get("footprint", []))
        except Exception:
            foot = Polygon()
        if parcel_poly is None or foot.is_empty:
            counts["building_outside_parcel"] += 1
            continue
        footprints.append(foot)
        rp = foot.representative_point()
        if not parcel_poly.covers(rp) or foot.area > parcel_poly.area + 1.0:
            counts["building_outside_parcel"] += 1
        building_reps.append((building, float(rp.x), float(rp.y)))

    counts["building_on_street"] = len(_street_conflicts(shapely.STRtree(footprints), streets))
    if parcel_reps:
        px = np.asarray([x + anchor_x for _, x, _ in parcel_reps], dtype=np.float64)
        py = np.asarray([y + anchor_y for _, _, y in parcel_reps], dtype=np.float64)
        land_ok = _sample_buildable(frame, surface, chyd, px, py, 90.0)
        slopes = np.asarray(surface.slope_deg(px, py), dtype=np.float64)
        for idx, (parcel, _x, _y) in enumerate(parcel_reps):
            if not bool(land_ok[idx]):
                counts["parcel_on_unbuildable_land"] += 1
            is_village = bool(parcel.get("village_id"))
            if (
                not is_village
                and str(parcel.get("use", "")) != "ecological"
                and float(slopes[idx]) > style.max_build_slope_deg
            ):
                counts["parcel_over_steep_slope"] += 1
    if building_reps:
        bx = np.asarray([x + anchor_x for _, x, _ in building_reps], dtype=np.float64)
        by = np.asarray([y + anchor_y for _, _, y in building_reps], dtype=np.float64)
        land_ok = _sample_buildable(frame, surface, chyd, bx, by, 90.0)
        slopes = np.asarray(surface.slope_deg(bx, by), dtype=np.float64)
        for idx, (building, _x, _y) in enumerate(building_reps):
            if not bool(land_ok[idx]):
                counts["building_on_unbuildable_land"] += 1
            if not building.get("village_id") and float(slopes[idx]) > style.max_build_slope_deg:
                counts["building_on_unbuildable_land"] += 1

    river_lines: list[LineString] = []
    for river in rivers:
        raw_pts = np.asarray(river.get("points_m", []), dtype=np.float64)
        if len(raw_pts) < 2:
            continue
        raw_widths = np.asarray(river.get("width_m", []), dtype=np.float64)
        smooth_pts, _smooth_w = smooth_river_centerline(raw_pts, raw_widths, iterations=3)
        if len(smooth_pts) >= 2:
            river_lines.append(LineString(smooth_pts))
    street_lines: list[LineString] = []
    for street in streets:
        pts = street.get("points", [])
        if len(pts) >= 2:
            street_lines.append(LineString(pts))
        if street.get("class") == "main" and (
            not pts or math.hypot(float(pts[0][0]), float(pts[0][1])) > 2.0
        ):
            counts["main_road_not_from_core"] += 1
    river_union = unary_union(river_lines) if river_lines else None
    street_union = unary_union(street_lines) if street_lines else None
    for bridge in bridges:
        start, end = _bridge_ends(bridge)
        if river_union is None or not LineString([start, end]).intersects(river_union):
            counts["bridge_off_river"] += 1
        if street_union is None or any(street_union.distance(p) > 1.5 for p in (start, end)):
            counts["bridge_off_street"] += 1
    return counts


def _stories_for(style: PlannedGridStyle, distance_m: float, radius_m: float, *, use: str) -> int:
    ratio = distance_m / max(radius_m, 1.0)
    stories = style.default_stories
    if use == "public":
        return style.default_stories + 1
    if use == "commercial":
        return stories + 1 if ratio < 0.5 else stories
    if use in ("industrial", "warehouse", "port"):
        return max(1, stories - 1)
    if ratio < 0.35:
        stories += 1
    elif ratio > 0.8:
        stories -= 1
    return max(1, stories)


def _side_of_polyline(pts: np.ndarray, point: Point) -> float:
    """Signed side of a point relative to the local tangent of a dense polyline."""
    idx = int(np.argmin(np.hypot(pts[:, 0] - point.x, pts[:, 1] - point.y)))
    i0 = max(0, idx - 1)
    i1 = min(len(pts) - 1, idx + 1)
    px, py = float(pts[idx, 0]), float(pts[idx, 1])
    tx, ty = float(pts[i1, 0] - pts[i0, 0]), float(pts[i1, 1] - pts[i0, 1])
    return float(tx * (point.y - py) - ty * (point.x - px))


def _street_crosses_river_at(sline: LineString, r_pts: np.ndarray, point: Point) -> bool:
    """True only when a street passes from one river bank to the other at point."""
    projection = float(sline.project(point))
    eps = 1.0
    if projection <= eps or projection >= sline.length - eps:
        return False
    before = sline.interpolate(projection - eps)
    after = sline.interpolate(projection + eps)
    return _side_of_polyline(r_pts, before) * _side_of_polyline(r_pts, after) < 0.0


def _bridge_ends(bridge: dict[str, Any]) -> tuple[Point, Point]:
    x, y = bridge["center"]
    angle = math.radians(bridge["angle_deg"])
    half = bridge["length_m"] / 2
    dx, dy = half * math.cos(angle), half * math.sin(angle)
    return Point(x - dx, y - dy), Point(x + dx, y + dy)


def _bridge_span(
    road: LineString, crossing: Point, river: LineString, widths: np.ndarray, road_width: float
) -> tuple[float, float] | None:
    """Find road stations clear of both banks, including the full deck width."""
    stations = np.r_[0.0, np.cumsum(np.linalg.norm(np.diff(river.coords, axis=0), axis=1))]
    origin = float(road.project(crossing))
    # Retain the 9 m bank overlap and 24 m minimum span of the city style.
    margin = max(9.0, road_width / 2 + 0.2)

    def clearance(distance: float) -> float:
        point = road.interpolate(distance)
        width = np.interp(river.project(point), stations, widths)
        return float(river.distance(point) - max(2.0, width) / 2)

    ends = []
    for direction, available in ((-1, origin), (1, road.length - origin)):
        # Walk outwards to the first dry approach, then refine to the plan's 0.1 m grid.
        lo = 0.0
        while lo < available:
            hi = min(available, lo + margin)
            if clearance(origin + direction * hi) >= margin:
                while hi - lo > 0.05:
                    mid = (lo + hi) / 2
                    if clearance(origin + direction * mid) < margin:
                        lo = mid
                    else:
                        hi = mid
                ends.append(origin + direction * min(available, max(12.0, hi)))
                break
            lo = hi
        else:
            return None
    start, end = ends
    deck = LineString([road.interpolate(start), road.interpolate(end)])
    if not deck.crosses(river) or deck.intersection(river).geom_type != "Point":
        return None
    return start, end


def _detect_bridges(
    streets: list[dict[str, Any]],
    rivers_rel: list[dict[str, Any]],
    radius_m: float,
) -> list[dict[str, Any]]:
    river_lines: list[tuple[LineString, np.ndarray, np.ndarray]] = []
    for river in rivers_rel:
        raw_pts = np.asarray(river.get("points_m", []), dtype=np.float64)
        if len(raw_pts) < 2:
            continue
        raw_widths = np.asarray(river.get("width_m", []), dtype=np.float64)
        pts, widths = smooth_river_centerline(raw_pts, raw_widths, iterations=3)
        if len(pts) < 2:
            continue
        river_lines.append((LineString(pts), pts, widths))
    bridges: list[dict[str, Any]] = []
    limit = radius_m * 1.15
    for street in streets:
        coords = street["points"]
        if len(coords) < 2:
            continue
        sline = LineString(coords)
        spans: list[tuple[float, float]] = []
        for rline, r_pts, r_widths in river_lines:
            inter = sline.intersection(rline)
            if inter.is_empty:
                continue
            if inter.geom_type == "Point":
                points = [inter]
            elif inter.geom_type == "MultiPoint":
                points = list(inter.geoms)
            else:
                points = [geom for geom in getattr(inter, "geoms", []) if geom.geom_type == "Point"]
            for point in points:
                if math.hypot(point.x, point.y) > limit:
                    continue
                if not _street_crosses_river_at(sline, r_pts, point):
                    continue
                if any(
                    math.hypot(point.x - b["center"][0], point.y - b["center"][1]) < 80.0
                    for b in bridges
                ):
                    continue
                span = _bridge_span(sline, point, rline, r_widths, street["width_m"])
                if span is None or any(span[0] < end and span[1] > start for start, end in spans):
                    continue
                spans.append(span)
                a, b = (sline.interpolate(distance) for distance in span)
                angle_deg = math.degrees(math.atan2(b.y - a.y, b.x - a.x))
                bridges.append(
                    {
                        "id": f"bridge_{len(bridges):02d}",
                        "center": [_round_num((a.x + b.x) / 2, 1), _round_num((a.y + b.y) / 2, 1)],
                        "angle_deg": _round_num(angle_deg, 1),
                        "length_m": _round_num(a.distance(b), 1),
                        "width_m": street["width_m"],
                        "street_class": street["class"],
                    }
                )
        if spans:
            # Replace submerged turns by the straight deck in the exported road too.
            approach = 0.0
            aligned = []
            for start, end in sorted(spans):
                aligned.extend(substring(sline, approach, start).coords)
                approach = end
            aligned.extend(substring(sline, approach, sline.length).coords)
            street["points"] = _round_ring(aligned)
    return sorted(bridges, key=lambda b: (b["center"][1], b["center"][0]))


_COMPASS_DESTINATIONS = (
    "东部",
    "东北部",
    "北部",
    "西北部",
    "西部",
    "西南部",
    "南部",
    "东南部",
)


def _bearing_destination_name(bearing_deg: float) -> str:
    """Return an eight-point Chinese compass region for a terrain gate."""
    idx = int(((float(bearing_deg) % 360.0) + 22.5) // 45.0) % 8
    return _COMPASS_DESTINATIONS[idx]


def _road_destination(
    room_id: str | None,
    bearing_deg: float,
    nearby_by_id: dict[str, dict[str, Any]],
) -> tuple[str | None, str]:
    """Resolve a regional road's destination label (neighbor name or direction)."""
    rec = nearby_by_id.get(room_id or "")
    if room_id and rec is not None:
        raw_name = rec.get("name")
        name = str(raw_name) if raw_name else None
        raw_tier = rec.get("tier")
        tier = str(raw_tier) if raw_tier else None
        return room_id, settlement_display_name(room_id, name, tier)
    return None, _bearing_destination_name(bearing_deg)


def _select_nearby_settlements(
    frame: TileFrame,
    anchor: CityAnchor,
    settlement_id: str,
    settlements: list[dict[str, Any]] | None,
    limit: int = 3,
) -> list[dict[str, Any]]:
    """Pick the nearest other settlements for regional road gate bearings."""
    if not settlements:
        return []
    ranked: list[tuple[float, dict[str, Any]]] = []
    for rec in settlements:
        if not isinstance(rec, dict) or str(rec.get("id", "")) == settlement_id:
            continue
        site = rec.get("site") or {}
        if "lat" not in site or "lon" not in site:
            continue
        px, py = frame.latlon_to_px(float(site["lat"]), float(site["lon"]))
        lx, ly = frame.px_to_local(px, py)
        dx = float(np.asarray(lx).item()) - anchor.x_m
        dy = float(np.asarray(ly).item()) - anchor.y_m
        ranked.append((math.hypot(dx, dy), rec))
    ranked.sort(key=lambda item: (round(item[0], 3), str(item[1].get("id", ""))))
    return [rec for _, rec in ranked[:limit]]


def generate_city_plan(
    frame: TileFrame,
    chyd: CityHydrology,
    surface: SmoothElevation,
    settlement: dict[str, Any],
    *,
    style: PlannedGridStyle,
    seed: int = 42,
    local_preview: bool = False,
    temp_c: float | None = None,
    precip_mm: float | None = None,
    planet_id: str | None = None,
    world: str | None = None,
    river_min_q_m3s: float | None = DEFAULT_CITY_RIVER_MIN_Q_M3S,
    settlements: list[dict[str, Any]] | None = None,
    rural_transition: float = 0.85,
    water_influence: float = 1.8,
    commercial_share: float = 0.09,
    public_share: float = 0.07,
    industrial_share: float = 0.18,
    port_industrial_share: float = 0.25,
    park_share: float = 0.08,
    plaza_share: float = 0.012,
    municipal_share: float = 0.02,
) -> dict[str, Any]:
    """Build a complete city-plan-v1 document from loaded tile/hydrology inputs."""
    transition = float(rural_transition)
    water_knob = float(water_influence)
    if not 0.0 <= water_knob <= 3.0:
        raise ValueError("water_influence must be between 0 and 3.")
    if not 0.0 <= transition <= 1.0:
        raise ValueError("rural_transition must be between 0 and 1.")
    share_values = {
        "commercial_share": commercial_share,
        "public_share": public_share,
        "industrial_share": industrial_share,
        "port_industrial_share": port_industrial_share,
        "park_share": park_share,
        "plaza_share": plaza_share,
        "municipal_share": municipal_share,
    }
    for share_name, share_value in share_values.items():
        if not 0.0 <= float(share_value) <= 1.0:
            raise ValueError(f"{share_name} must be between 0 and 1.")
    common_shares = (
        float(commercial_share)
        + float(public_share)
        + float(park_share)
        + float(plaza_share)
        + float(municipal_share)
    )
    if common_shares + float(industrial_share) > 0.90:
        raise ValueError(
            "land-use shares leave too little residential land; "
            "the sum of non-residential shares must not exceed 0.90"
        )
    if common_shares + float(port_industrial_share) > 0.90:
        raise ValueError(
            "land-use shares leave too little residential land; "
            "the sum of non-residential shares must not exceed 0.90"
        )
    tier = str(settlement.get("tier", ""))
    if tier not in ALLOWED_TIERS:
        raise ValueError(
            f"Settlement tier '{tier}' is not supported for city plans; "
            f"expected one of {sorted(ALLOWED_TIERS)}."
        )
    settlement_id = str(settlement["id"])
    site = settlement.get("site") or {}
    site_lat = float(site["lat"])
    site_lon = float(site["lon"])
    functions = list(settlement.get("functions", []))
    population = float(settlement["population"])
    site_px = frame.latlon_to_px(site_lat, site_lon)
    if isinstance(frame.ref, WindowRef):
        if not local_preview and not accepts_city_water(frame.ref.state, frame.ref.water_mode):
            raise ValueError("Display water requires --local-preview")
        if not frame.contains_px(np.asarray(site_px[0]), np.asarray(site_px[1])):
            raise ValueError("Settlement site lies outside the registered city window")
    rng = np.random.default_rng(seed)
    density_ppha = round(float(rng.uniform(*style.density_ppha_range)), 1)
    block_size_m = round(float(rng.uniform(*style.block_size_m_range)), 1)
    street_width_m = round(float(rng.uniform(*style.street_width_m_range)), 1)
    main_street_width_m = round(street_width_m * style.main_street_width_ratio, 1)
    pitch = block_size_m + street_width_m if style.block_shape == "grid" else block_size_m
    area_m2 = population * 10000.0 / density_ppha
    radius_m = math.sqrt(area_m2 / math.pi)
    if radius_m <= 20.0:
        raise ValueError("City footprint radius is too small.")
    half_tile_x = (frame.width - 1) / 2.0 * frame.dx_m
    half_tile_y = (frame.height - 1) / 2.0 * frame.dx_m
    port_layout: PortLayout | None = None
    access: RegionalRoad | None = None
    candidates = anchor_candidates(
        frame,
        surface,
        chyd,
        site_px,
        functions=functions,
        style=style,
        source=(settlement.get("water_source") or {}).get("kind"),
        radius_m=radius_m,
    )
    for anchor in candidates:
        available_x = half_tile_x - abs(anchor.x_m)
        available_y = half_tile_y - abs(anchor.y_m)
        if isinstance(frame.ref, WindowRef) and min(available_x, available_y) < growth_radius_m(
            radius_m
        ):
            continue
        if anchor.water_kind == "channel" or style.urban_style != "modern_mixed":
            break
        port_layout = _plan_port_layout(
            frame, chyd, anchor, radius_m=radius_m, street_width_m=street_width_m
        )
        if port_layout is not None:
            access = _port_access(frame, surface, chyd, anchor, port_layout, street_width_m)
            if access is not None:
                break
        port_layout = None
    else:
        raise ValueError(
            "No reachable city site with room for growth and required port access. "
            "Register a larger window."
        )
    nearby = _select_nearby_settlements(frame, anchor, settlement_id, settlements)
    roads, road_distance_m = plan_regional_roads(
        frame,
        chyd,
        anchor,
        neighbors=nearby,
        main_street_width_m=main_street_width_m,
        corridor_half_m=max(0.55 * radius_m, 300.0),
        city_radius_m=radius_m,
    )
    growth_roads = roads
    if access is not None:
        growth_roads = [*roads, access]
        road_distance_m = road_distance_raster(frame, anchor, [r.points for r in growth_roads])
    growth = grow_city_roads(
        frame,
        surface,
        chyd,
        anchor,
        road_distance_m,
        growth_roads,
        target_area_m2=area_m2,
        pitch=pitch,
        street_width_m=street_width_m,
        main_street_width_m=main_street_width_m,
        max_slope_deg=style.max_build_slope_deg,
        block_shape=style.block_shape,
        grid_angle_deg=style.grid_angle_deg,
        rng=rng,
        water_influence=water_knob,
    )
    collector_street_width_m = growth.collector_street_width_m
    candidate_polys = growth.blocks
    port_line: LineString | None = None
    if port_layout is not None:
        port_line = LineString(port_layout.shoreline)
    surroundings = _plan_surroundings(
        frame,
        surface,
        chyd,
        anchor,
        growth.envelope,
        radius_m=radius_m,
        seed=seed,
        rural_transition=transition,
    )
    nearby_by_id = {str(rec.get("id", "")): rec for rec in nearby}
    road_destinations = [
        _road_destination(road.destination_id, road.gate_bearing_deg, nearby_by_id)
        for road in roads
    ]
    street_pairs: list[tuple[LineString, str, dict[str, Any]]] = []
    for road, (dest_id, dest_label) in zip(roads, road_destinations, strict=True):
        if len(road.points) >= 2:
            street_pairs.append(
                (
                    LineString(road.points),
                    "main",
                    {
                        "regional_source": road.source,
                        "gate_bearing_deg": _round_num(road.gate_bearing_deg, 1),
                        "destination": dest_label,
                        "destination_id": dest_id,
                    },
                )
            )
    if access is not None:
        street_pairs.append((LineString(access.points), "street", {}))
    for segment in growth.roads:
        if len(segment.points) >= 2:
            street_pairs.append((LineString(segment.points), segment.cls, {}))

    parcels_by_block: list[list[Polygon]] = []
    for block_poly in candidate_polys:
        parcels = _split_polygon(
            block_poly,
            rng,
            max_area=style.max_parcel_area_m2,
            min_area=style.min_parcel_area_m2,
            min_span=style.min_parcel_span_m,
        )
        parcels.sort(
            key=lambda p: (
                round(float(p.centroid.y), 3),
                round(float(p.centroid.x), 3),
                round(float(p.area), 3),
            )
        )
        parcels_by_block.append(parcels)

    # Batch-filter parcels against the buildable mask, then classify land use.
    parcel_records: list[tuple[int, Polygon, Any, list[tuple[float, float]]]] = []
    for bi, parcels in enumerate(parcels_by_block):
        for parcel in parcels:
            pts = _parcel_sample_points(parcel)
            parcel_records.append((bi, parcel, parcel.representative_point(), pts))
    if parcel_records:
        xs: list[float] = []
        ys: list[float] = []
        for _, _, _, pts in parcel_records:
            for x, y in pts:
                xs.append(x + anchor.x_m)
                ys.append(y + anchor.y_m)
        xs_arr = np.asarray(xs, dtype=np.float64)
        ys_arr = np.asarray(ys, dtype=np.float64)
        land_flags = _sample_buildable(
            frame,
            surface,
            chyd,
            xs_arr,
            ys_arr,
            90.0,
        )
        slope_values = np.asarray(surface.slope_deg(xs_arr, ys_arr), dtype=np.float64)
        slope_flags = slope_values <= style.max_build_slope_deg
    else:
        land_flags = np.zeros(0, dtype=bool)
        slope_flags = np.zeros(0, dtype=bool)
    kept_by_block: dict[int, list[dict[str, Any]]] = defaultdict(list)
    cursor = 0
    for bi, parcel, rep, pts in parcel_records:
        count = len(pts)
        on_land = bool(land_flags[cursor : cursor + count].all())
        buildable_slope = bool(slope_flags[cursor : cursor + count].all())
        cursor += count
        if not on_land:
            continue
        tile_x = float(rep.x) + anchor.x_m
        tile_y = float(rep.y) + anchor.y_m
        pcol, prow = frame.local_to_px(tile_x, tile_y)
        ci = min(max(int(round(float(np.asarray(pcol).item()))), 0), frame.width - 1)
        ri = min(max(int(round(float(np.asarray(prow).item()))), 0), frame.height - 1)
        clearance = float(chyd.channel_clearance_m[ri, ci])
        if not buildable_slope or clearance < style.river_green_belt_m:
            use = "ecological"
        else:
            use = "residential"
        kept_by_block[bi].append(
            {
                "poly": parcel,
                "rep": rep,
                "use": use,
                "area": float(parcel.area),
                "distance": float(math.hypot(float(rep.x), float(rep.y))),
                "road_distance": float(road_distance_m[ri, ci]),
                "shore_distance": float(chyd.shore_distance_m[ri, ci]),
                "shore_is_lake": bool(chyd.shore_is_lake[ri, ci]),
                "port_distance": float(port_line.distance(Point(float(rep.x), float(rep.y))))
                if port_line is not None
                else math.inf,
                "is_landmark": False,
                "is_plaza_landmark": False,
            }
        )

    # Land-use allocation follows urban structure theory with target area
    # budgets: commercial frontage and cores, distributed public facilities,
    # clustered industrial/port districts, neighborhood parks and plazas, and
    # residential filling the remainder.  Non-buildable slopes and protective
    # riparian/waterfront buffers stay as ecological land, separate from parks.
    is_port = "port" in functions and anchor.water_kind in ("ocean", "lake")
    industrial_axis = 0.0
    if roads:
        terrain_roads = [road for road in roads if road.source == "terrain"]
        industrial_axis = math.radians(
            (terrain_roads[0] if terrain_roads else roads[0]).gate_bearing_deg
        )
    block_centroids: dict[int, tuple[float, float]] = {}
    for bi, items in kept_by_block.items():
        if not items:
            continue
        mean_x = sum(float(item["rep"].x) for item in items) / len(items)
        mean_y = sum(float(item["rep"].y) for item in items) / len(items)
        block_centroids[bi] = (mean_x, mean_y)

    block_remaining: dict[int, list[int]] = {}
    block_stats: dict[int, dict[str, float]] = {}
    for bi, items in kept_by_block.items():
        idxs = [idx for idx, item in enumerate(items) if item["use"] != "ecological"]
        if not idxs:
            continue
        area = sum(float(items[idx]["area"]) for idx in idxs)
        if area <= 0.0:
            continue
        cx = sum(float(items[idx]["rep"].x) * float(items[idx]["area"]) for idx in idxs) / area
        cy = sum(float(items[idx]["rep"].y) * float(items[idx]["area"]) for idx in idxs) / area
        road_d = (
            sum(float(items[idx]["road_distance"]) * float(items[idx]["area"]) for idx in idxs)
            / area
        )
        water_vals: list[float] = []
        for idx in idxs:
            item = items[idx]
            if port_line is not None and math.isfinite(float(item["port_distance"])):
                water_vals.append(float(item["port_distance"]))
            elif not item["shore_is_lake"] and math.isfinite(float(item["shore_distance"])):
                water_vals.append(float(item["shore_distance"]))
        water_d = sum(water_vals) / len(water_vals) if water_vals else math.inf
        block_remaining[bi] = idxs
        block_stats[bi] = {
            "area": area,
            "cx": cx,
            "cy": cy,
            "dist": math.hypot(cx, cy),
            "angle": math.atan2(cy, cx),
            "road_d": road_d,
            "water_d": water_d,
        }
    pool_area = sum(st["area"] for st in block_stats.values())
    if pool_area <= 0.0:
        pool_area = 1.0
    available = set(block_remaining)

    def assign_block(use: str, bi: int) -> float:
        area = float(block_stats[bi]["area"])
        for idx in block_remaining.pop(bi, []):
            kept_by_block[bi][idx]["use"] = use
        available.discard(bi)
        return area

    def take_best_blocks(
        use: str,
        budget_m2: float,
        score_func: Any,
        *,
        allowed: Any = None,
    ) -> list[int]:
        selected: list[int] = []
        used = 0.0
        while used < budget_m2:
            pool = [bi for bi in available if allowed is None or allowed(bi)]
            if not pool:
                break
            bi = min(pool, key=lambda b: (-round(float(score_func(b)), 9), b))
            used += assign_block(use, bi)
            selected.append(bi)
        return selected

    def take_coverage_blocks(
        use: str,
        budget_m2: float,
        *,
        allowed: Any = None,
        seed_score: Any = None,
    ) -> list[int]:
        selected: list[int] = []
        centroids: list[tuple[float, float]] = []
        used = 0.0
        while used < budget_m2:
            pool = [bi for bi in available if allowed is None or allowed(bi)]
            if not pool:
                break
            if not centroids:
                if seed_score is not None:
                    bi = min(pool, key=lambda b: (-round(float(seed_score(b)), 9), b))
                else:
                    bi = min(
                        pool,
                        key=lambda b: (
                            -round(block_stats[b]["dist"] + 0.15 * block_stats[b]["road_d"], 9),
                            b,
                        ),
                    )
            else:

                def coverage_score(b: int) -> float:
                    st = block_stats[b]
                    cov = min(math.hypot(st["cx"] - px, st["cy"] - py) for px, py in centroids)
                    return cov - 0.10 * min(st["road_d"], 200.0) + 0.05 * math.sqrt(st["area"])

                bi = min(pool, key=lambda b: (-round(coverage_score(b), 9), b))
            st = block_stats[bi]
            used += assign_block(use, bi)
            selected.append(bi)
            centroids.append((st["cx"], st["cy"]))
        return selected

    def industrial_score(bi: int) -> float:
        st = block_stats[bi]
        outer = min(1.0, max(0.0, (st["dist"] / max(radius_m, 1.0) - 0.30) / 0.70))
        gap = abs((st["angle"] - industrial_axis + math.pi) % (2.0 * math.pi) - math.pi)
        axis_bonus = max(0.0, 1.0 - gap / math.radians(75.0))
        road_bonus = max(0.0, 1.0 - st["road_d"] / 160.0)
        score = 0.45 * outer + 0.30 * axis_bonus + 0.25 * road_bonus
        if is_port and math.isfinite(st["water_d"]):
            port_reach = max(300.0, 0.6 * radius_m)
            score += 0.25 * max(0.0, 1.0 - st["water_d"] / port_reach)
        return score

    # Port cities split the harbor/industrial budget into port, warehouse, and
    # port industry districts; other cities allocate an industrial share only.
    if is_port:
        port_industry_budget = port_industrial_share * pool_area
        take_best_blocks("port", 0.20 * port_industry_budget, lambda b: -block_stats[b]["water_d"])
        take_best_blocks(
            "warehouse", 0.30 * port_industry_budget, lambda b: -block_stats[b]["water_d"]
        )
        take_best_blocks("industrial", 0.50 * port_industry_budget, industrial_score)
    else:
        take_best_blocks("industrial", industrial_share * pool_area, industrial_score)

    public_blocks = take_coverage_blocks("public", public_share * pool_area)
    if public_blocks:
        public_bi = min(
            public_blocks,
            key=lambda b: (round(block_stats[b]["dist"] + 0.15 * block_stats[b]["road_d"], 6), b),
        )
        public_candidates = [
            idx for idx, item in enumerate(kept_by_block[public_bi]) if item["use"] == "public"
        ]
        if public_candidates:
            landmark_idx = max(
                public_candidates, key=lambda idx: (kept_by_block[public_bi][idx]["area"], -idx)
            )
            kept_by_block[public_bi][landmark_idx]["is_landmark"] = True

    municipal_budget = municipal_share * pool_area

    def outer_only(b: int) -> bool:
        return block_stats[b]["dist"] >= 0.35 * radius_m

    municipal_blocks = take_coverage_blocks(
        "municipal",
        municipal_budget,
        allowed=outer_only,
        seed_score=lambda b: (
            -(abs(block_stats[b]["dist"] - 0.55 * radius_m) + 0.20 * block_stats[b]["road_d"])
        ),
    )
    if not municipal_blocks and municipal_budget > 0.0:
        municipal_blocks = take_coverage_blocks("municipal", municipal_budget)

    plaza_budget = plaza_share * pool_area
    central_plazas: list[int] = []
    if plaza_budget > 0.0:
        central_target = min(1.0e4, 0.45 * plaza_budget)
        used = 0.0
        plaza_points: list[tuple[float, float]] = []
        while used < central_target and available:
            if not plaza_points:
                bi = min(
                    available,
                    key=lambda b: (
                        round(block_stats[b]["dist"] + 0.15 * block_stats[b]["road_d"], 6),
                        b,
                    ),
                )
            else:
                bi = min(
                    available,
                    key=lambda b: (
                        round(
                            min(
                                math.hypot(block_stats[b]["cx"] - px, block_stats[b]["cy"] - py)
                                for px, py in plaza_points
                            ),
                            6,
                        ),
                        b,
                    ),
                )
            st = block_stats[bi]
            used += assign_block("plaza", bi)
            central_plazas.append(bi)
            plaza_points.append((st["cx"], st["cy"]))
        while used < plaza_budget and available:
            pool = list(available)

            def plaza_score(b: int) -> float:
                st = block_stats[b]
                cov = min(math.hypot(st["cx"] - px, st["cy"] - py) for px, py in plaza_points)
                return cov - 0.08 * min(st["road_d"], 200.0) + 0.05 * math.sqrt(st["area"])

            bi = min(pool, key=lambda b: (-round(plaza_score(b), 9), b))
            st = block_stats[bi]
            used += assign_block("plaza", bi)
            plaza_points.append((st["cx"], st["cy"]))
    if central_plazas:
        central_bi = min(central_plazas, key=lambda b: (block_stats[b]["dist"], b))
        plaza_idxs = [
            idx for idx, item in enumerate(kept_by_block[central_bi]) if item["use"] == "plaza"
        ]
        if plaza_idxs:
            landmark_idx = max(
                plaza_idxs, key=lambda idx: (kept_by_block[central_bi][idx]["area"], -idx)
            )
            kept_by_block[central_bi][landmark_idx]["is_plaza_landmark"] = True

    take_coverage_blocks(
        "green",
        park_share * pool_area,
        seed_score=lambda b: (
            -(abs(block_stats[b]["dist"] - 0.25 * radius_m) + 0.10 * block_stats[b]["road_d"])
        ),
    )

    commercial_budget = commercial_share * pool_area
    commercial_candidates: list[tuple[float, int, int]] = []
    frontage_scale = max(45.0, 0.06 * radius_m)
    for bi in sorted(available):
        st = block_stats[bi]
        for idx in block_remaining[bi]:
            item = kept_by_block[bi][idx]
            if item["use"] != "residential":
                continue
            road_d = float(item["road_distance"])
            central = max(0.0, 1.0 - float(item["distance"]) / max(0.75 * radius_m, 1.0))
            frontage = max(0.0, 1.0 - road_d / frontage_scale)
            block_bonus = max(0.0, 1.0 - st["dist"] / max(radius_m, 1.0))
            score = 0.55 * frontage + 0.35 * central + 0.10 * block_bonus
            commercial_candidates.append((score, bi, idx))
    commercial_candidates.sort(key=lambda entry: (-round(entry[0], 9), entry[1], entry[2]))
    commercial_used = 0.0
    for _score, bi, idx in commercial_candidates:
        if commercial_used >= commercial_budget:
            break
        item = kept_by_block[bi][idx]
        item["use"] = "commercial"
        commercial_used += float(item["area"])

    blocks_out: list[dict[str, Any]] = []
    parcels_out: list[dict[str, Any]] = []
    buildings_out: list[dict[str, Any]] = []
    landmarks: list[dict[str, Any]] = []
    parcel_counter = 0
    building_counter = 0
    plaza_parcel_id: str | None = None
    public_parcel_id: str | None = None
    envelope_boundary = growth.envelope.boundary
    fringe_rng = np.random.default_rng(seed + 31337)
    fringe_phases = fringe_rng.uniform(0.0, 2.0 * math.pi, 3)
    boundary_block_ids: set[int] = set()
    boundary_waves: dict[int, float] = {}
    for bi, poly in enumerate(candidate_polys):
        centroid = poly.centroid
        edge_dist = float(poly.distance(envelope_boundary))
        if edge_dist <= 2.0:
            boundary_block_ids.add(bi)
            angle = math.atan2(float(centroid.y), float(centroid.x))
            boundary_waves[bi] = 0.5 + 0.5 * (
                0.5 * math.sin(3.0 * angle + fringe_phases[0])
                + 0.3 * math.sin(5.0 * angle + fringe_phases[1])
                + 0.2 * math.sin(7.0 * angle + fringe_phases[2])
            )
    # Drop a fixed share of all blocks (not of the boundary ring) in the
    # highest-wave boundary arcs, so the amount of urban fabric removed stays
    # scale-independent between small towns and metropolises.
    target_drop = int(round(0.06 * transition * len(candidate_polys)))
    fringe_drop: set[int] = set()
    if target_drop > 0 and boundary_waves:
        ranked_drop = sorted(boundary_waves.items(), key=lambda item: (-item[1], item[0]))
        fringe_drop = {bi for bi, _ in ranked_drop[:target_drop]}
    # Thin the remaining fringe in a band whose width is a fraction of the
    # city radius: edge residences fade to protective yards/orchards recorded
    # as ecological land instead of inflating planned park green.
    outer_thin = 0.30 * transition
    band_frac = 0.10 * transition
    if outer_thin > 0.0 and band_frac > 0.0:
        for bi, poly in enumerate(candidate_polys):
            if bi in boundary_block_ids:
                d_norm = 0.0
            else:
                d_norm = float(envelope_boundary.distance(poly.centroid)) / max(radius_m, 1.0)
                if d_norm >= band_frac:
                    continue
            fraction = outer_thin * (1.0 - d_norm / band_frac)
            items = kept_by_block.get(bi) or []
            for idx, item in enumerate(items):
                roll = ((bi * 2654435761 + idx * 40503) & 0xFFFF) / 65535.0
                if item["use"] == "residential" and roll < fraction:
                    item["use"] = "ecological"
    for bi, _block_poly in enumerate(candidate_polys):
        items = kept_by_block.get(bi) or []
        if not items or bi in fringe_drop:
            continue
        union = unary_union([item["poly"] for item in items])
        block_parts = _polys(union)
        if not block_parts:
            continue
        block_shape = max(block_parts, key=lambda p: p.area)
        block_id = f"block_{len(blocks_out):04d}"
        blocks_out.append(
            {
                "id": block_id,
                "polygon": _round_ring(_polygon_ring(block_shape)),
                "area_m2": _round_num(block_shape.area, 2),
            }
        )
        for item in items:
            parcel_poly = item["poly"]
            use = item["use"]
            parcel_id = f"parcel_{parcel_counter:06d}"
            parcel_counter += 1
            parcels_out.append(
                {
                    "id": parcel_id,
                    "block_id": block_id,
                    "polygon": _round_ring(_polygon_ring(parcel_poly)),
                    "area_m2": _round_num(parcel_poly.area, 2),
                    "frontage_m": _round_num(_frontage_m(parcel_poly), 1),
                    "use": use,
                }
            )
            if use == "plaza":
                if item.get("is_plaza_landmark"):
                    plaza_parcel_id = parcel_id
                    landmarks.append(
                        {
                            "id": "landmark_plaza",
                            "type": "plaza",
                            "name": "中心广场",
                            "parcel_id": parcel_id,
                            "polygon": _round_ring(_polygon_ring(parcel_poly)),
                        }
                    )
                continue
            if use in ("green", "ecological"):
                continue
            setback = style.building_setback_m + float(rng.uniform(-0.3, 0.5))
            setback = min(max(setback, 1.0), 4.0)
            footprint = parcel_poly.buffer(-setback, join_style="mitre")
            footprints = _polys(footprint)
            if not footprints:
                continue
            building_poly = max(footprints, key=lambda p: p.area)
            if building_poly.area <= 1.0:
                continue
            stories = _stories_for(style, item["distance"], radius_m, use=use)
            building_id = f"building_{building_counter:06d}"
            building_counter += 1
            buildings_out.append(
                {
                    "id": building_id,
                    "parcel_id": parcel_id,
                    "footprint": _round_ring(_polygon_ring(building_poly)),
                    "stories": stories,
                    "height_m": _round_num(stories * 3.2, 2),
                    "use": use,
                }
            )
            if use == "public" and item.get("is_landmark"):
                public_parcel_id = parcel_id
                landmarks.append(
                    {
                        "id": "landmark_public",
                        "type": "public_building",
                        "name": "公共建筑",
                        "parcel_id": parcel_id,
                        "polygon": _round_ring(_polygon_ring(building_poly)),
                    }
                )

    village_clusters = _plan_villages(
        surroundings,
        growth.envelope,
        roads,
        radius_m=radius_m,
        street_width_m=street_width_m,
        seed=seed,
        rural_transition=transition,
    )
    villages_out: list[dict[str, Any]] = []
    for cluster in village_clusters:
        blocks_out.extend(cluster.blocks)
        parcels_out.extend(cluster.parcels)
        buildings_out.extend(cluster.buildings)
        street_pairs.append(
            (
                LineString(cluster.center_lane),
                "street",
                {"village": True, "village_id": cluster.id},
            )
        )
        villages_out.append(
            {
                "id": cluster.id,
                "center": [
                    _round_num(cluster.center[0], 1),
                    _round_num(cluster.center[1], 1),
                ],
                "block_count": len(cluster.blocks),
                "parcel_count": len(cluster.parcels),
                "building_count": len(cluster.buildings),
                "area_m2": _round_num(cluster.area_m2, 1),
            }
        )
    class_widths = {
        "main": _round_num(main_street_width_m, 1),
        "collector": _round_num(collector_street_width_m, 1),
        "street": _round_num(street_width_m, 1),
    }
    streets_out: list[dict[str, Any]] = []
    for line, cls, meta in street_pairs:
        street_pts = [[_round_num(x, 1), _round_num(y, 1)] for x, y in line.coords]
        if len(street_pts) >= 2:
            entry: dict[str, Any] = {
                "class": cls,
                "width_m": class_widths[cls],
                "points": street_pts,
            }
            entry.update(meta)
            streets_out.append(entry)

    rivers_raw = vectorize_rivers(frame, chyd)
    rivers_out: list[dict[str, Any]] = []
    for river in rivers_raw:
        pts_m = np.asarray(river["points_m"], dtype=np.float64)
        rel = pts_m - np.array([anchor.x_m, anchor.y_m])
        rivers_out.append(
            {
                "points_m": _round_ring([(x, y) for x, y in rel], 1),
                "discharge_m3s": [_round_num(q, 2) for q in river["discharge_m3s"]],
                "width_m": [_round_num(w, 2) for w in river["width_m"]],
                "perennial": bool(river["perennial"]),
            }
        )
    bridges = _detect_bridges(streets_out, rivers_out, radius_m)

    lakes_out: list[dict[str, Any]] = []
    for lake in vectorize_lakes(frame, chyd):
        exterior = [[x - float(anchor.x_m), y - float(anchor.y_m)] for x, y in lake["exterior"]]
        holes = [
            [[x - float(anchor.x_m), y - float(anchor.y_m)] for x, y in ring]
            for ring in lake["holes"]
        ]
        lakes_out.append(
            {
                "id": lake["id"],
                "area_m2": lake["area_m2"],
                "area_km2": _round_num(float(lake["area_m2"]) / 1e6, 4),
                "exterior": _round_ring(np.asarray(exterior, dtype=np.float64)),
                "holes": [_round_ring(np.asarray(ring, dtype=np.float64)) for ring in holes],
            }
        )
    lake_info = lake_summary(chyd, frame.dx_m)
    lake_info["polygon_count"] = len(lakes_out)
    lake_info["polygons"] = lakes_out
    ocean_out: list[dict[str, Any]] = []
    # Water coverage follows the source window, independent of the city's farmland radius.
    for ocean in vectorize_ocean(frame, chyd):
        exterior = [[x - float(anchor.x_m), y - float(anchor.y_m)] for x, y in ocean["exterior"]]
        holes = [
            [[x - float(anchor.x_m), y - float(anchor.y_m)] for x, y in ring]
            for ring in ocean["holes"]
        ]
        ocean_out.append(
            {
                "id": ocean["id"],
                "area_m2": ocean["area_m2"],
                "area_km2": _round_num(float(ocean["area_m2"]) / 1e6, 4),
                "exterior": _round_ring(np.asarray(exterior, dtype=np.float64)),
                "holes": [_round_ring(np.asarray(ring, dtype=np.float64)) for ring in holes],
            }
        )
    _protect_banks(
        buildings_out,
        rivers_out,
        style.river_clearance_margin_m,
        lakes_out + ocean_out,
        port_layout,
    )
    _clear_streets(buildings_out, streets_out, class_widths["street"])
    # A clipped building keeps its ID and parcel. Sync dependent records
    # even when no viable footprint remains.
    village_counts: dict[str, int] = defaultdict(int)
    for building in buildings_out:
        if "village_id" in building:
            village_counts[building["village_id"]] += 1
    for village in villages_out:
        village["building_count"] = village_counts[village["id"]]
    if public_parcel_id is not None:
        public = next((b for b in buildings_out if b["parcel_id"] == public_parcel_id), None)
        if public is None:
            landmarks = [lm for lm in landmarks if lm["parcel_id"] != public_parcel_id]
            public_parcel_id = None
        else:
            for landmark in landmarks:
                if landmark["parcel_id"] == public_parcel_id:
                    landmark["polygon"] = public["footprint"]

    if buildings_out:
        bx = np.asarray(
            [sum(float(x) for x, _ in b["footprint"]) / len(b["footprint"]) for b in buildings_out],
            dtype=np.float64,
        )
        by = np.asarray(
            [sum(float(y) for _, y in b["footprint"]) / len(b["footprint"]) for b in buildings_out],
            dtype=np.float64,
        )
        base_elevations = np.asarray(
            surface.elevation(bx + float(anchor.x_m), by + float(anchor.y_m)),
            dtype=np.float64,
        )
        for building, elevation in zip(buildings_out, base_elevations.tolist(), strict=True):
            building["base_elevation_m"] = _round_num(float(elevation), 2)

    anchor_section = {
        "lon": _round_num(anchor.lon, 6),
        "lat": _round_num(anchor.lat, 6),
        "local_x_m": 0.0,
        "local_y_m": 0.0,
        "tile_x_m": _round_num(anchor.x_m, 1),
        "tile_y_m": _round_num(anchor.y_m, 1),
        "pixel": [_round_num(anchor.px_col, 2), _round_num(anchor.px_row, 2)],
        "original_pixel": [_round_num(site_px[0], 2), _round_num(site_px[1], 2)],
        "moved_m": _round_num(anchor.moved_m, 1),
        "distance_to_water_m": _round_num(anchor.distance_to_water_m, 1),
        "water_kind": anchor.water_kind,
        "elevation_m": _round_num(anchor.elevation_m, 2),
        "slope_deg": _round_num(anchor.slope_deg, 2),
        "above_water_m": _round_num(anchor.above_water_m, 2),
    }
    ref = frame.ref
    tile_section: dict[str, Any] = {
        "tier_id": ref.tier_id,
        "sha256": frame.tile_sha256,
        "dx_m": _round_num(frame.dx_m, 4),
        "shape": [frame.height, frame.width],
    }
    if isinstance(ref, WindowRef):
        tile_section.update(
            parent=ref.parent,
            pair=ref.pair,
            window=frame.tile_sha256,
            view={
                "lat": ref.geometry.center_lat,
                "lon": ref.geometry.center_lon,
                "span_km": ref.geometry.span_km,
                "radius_km": ref.geometry.radius_km,
            },
        )
    else:
        tile_section.update(chart_id=ref.chart_id, tile_row=ref.tile_row, tile_col=ref.tile_col)
    hydrology_section: dict[str, Any] = {
        "river_min_q_m3s": river_min_q_m3s,
        "climate": {
            "temperature_c": None if temp_c is None else _round_num(temp_c, 2),
            "precipitation_mm": None if precip_mm is None else _round_num(precip_mm, 2),
        },
        "channels_px": int(chyd.region.channels.sum()),
        "lakes": lake_info,
        "ocean": {"polygon_count": len(ocean_out), "polygons": ocean_out},
        "rivers": rivers_out,
    }
    if isinstance(ref, WindowRef):
        hydrology_section.update(
            source="joint-window",
            water_mode=ref.water_mode,
            strict_verified=ref.state == "accepted",
            river_min_q_m3s=None,
        )
    if local_preview:
        hydrology_section["source"] = "local-preview"
    land_use_area: dict[str, float] = defaultdict(float)
    for parcel in parcels_out:
        land_use_area[str(parcel["use"])] += float(parcel["area_m2"])
    land_use_total = sum(land_use_area.values()) or 1.0
    land_use_targets = {
        "commercial": _round_num(float(commercial_share), 4),
        "public": _round_num(float(public_share), 4),
        "industrial": _round_num(float(industrial_share), 4),
        "port_industrial": _round_num(float(port_industrial_share), 4),
        "park": _round_num(float(park_share), 4),
        "plaza": _round_num(float(plaza_share), 4),
        "municipal": _round_num(float(municipal_share), 4),
    }
    land_use_summary = {
        "targets": land_use_targets,
        "buildable_pool_area_m2": _round_num(pool_area, 1),
        "area_m2": {use: _round_num(area, 1) for use, area in sorted(land_use_area.items())},
        "share": {
            use: _round_num(area / land_use_total, 4) for use, area in sorted(land_use_area.items())
        },
    }
    recipe_section = {
        "generator_version": GENERATOR_VERSION,
        "style": style.name,
        "land_use": land_use_summary,
        "block_shape": style.block_shape,
        "seed": seed,
        "rural_transition": _round_num(transition, 3),
        "style_parameters": {
            "urban_style": style.urban_style,
            "density_ppha_range": list(style.density_ppha_range),
            "block_size_m_range": list(style.block_size_m_range),
            "street_width_m_range": list(style.street_width_m_range),
            "main_street_width_ratio": style.main_street_width_ratio,
            "max_parcel_area_m2": style.max_parcel_area_m2,
            "min_parcel_area_m2": style.min_parcel_area_m2,
            "min_parcel_span_m": style.min_parcel_span_m,
            "building_setback_m": style.building_setback_m,
            "max_build_slope_deg": style.max_build_slope_deg,
            "site_max_slope_deg": style.site_max_slope_deg,
            "river_clearance_margin_m": style.river_clearance_margin_m,
            "min_channel_discharge_m3s": style.min_channel_discharge_m3s,
            "river_green_belt_m": style.river_green_belt_m,
            "default_stories": style.default_stories,
            "grid_angle_deg": style.grid_angle_deg,
        },
        "density_ppha": density_ppha,
        "block_size_m": block_size_m,
        "street_width_m": street_width_m,
        "collector_street_width_m": collector_street_width_m,
        "main_street_width_m": main_street_width_m,
        "block_pitch_m": _round_num(pitch, 2),
        "population": _round_num(population, 1),
        "area_km2": _round_num(area_m2 / 1e6, 4),
        "boundary_area_km2": _round_num(growth.envelope_area_m2 / 1e6, 4),
        "city_radius_m": _round_num(radius_m, 1),
        "city_radius_clamped": False,
        "tile_available_m": [
            _round_num(available_x, 1),
            _round_num(available_y, 1),
        ],
        "settlement_tier": tier,
        "settlement_functions": functions,
        "neighbors": [str(rec.get("id", "")) for rec in nearby],
        "regional_roads": [
            {
                "gate_bearing_deg": _round_num(road.gate_bearing_deg, 1),
                "length_m": _round_num(road.length_m, 1),
                "source": road.source,
                "destination": dest_label,
                "destination_id": dest_id,
            }
            for road, (dest_id, dest_label) in zip(roads, road_destinations, strict=True)
        ],
        "growth": {
            "method": "road_graph_growth_and_face_subdivision",
            "target_area_m2": _round_num(area_m2, 1),
            "target_cells": growth.target_cells,
            "selected_cells": growth.selected_cells,
            "complete": growth.complete,
            "envelope_area_m2": _round_num(growth.envelope_area_m2, 1),
            "max_face_area_m2": _round_num(growth.max_face_area_m2, 1),
            "face_count": growth.face_count,
            "split_count": growth.split_count,
            "city_road_length_m": _round_num(growth.city_road_length_m, 1),
            "center_decay_m": _round_num(growth.center_decay_m, 1),
            "road_decay_m": _round_num(growth.road_decay_m, 1),
            "water_decay_m": _round_num(growth.water_decay_m, 1),
            "water_influence": _round_num(growth.water_influence, 3),
            "water_discharge_reference_m3s": WATER_DISCHARGE_REFERENCE_M3S,
            "max_radius_m": _round_num(growth.max_radius_m, 1),
            "min_score": growth.min_score,
            "score_weights": {
                "center": growth.score_weights[0],
                "road": growth.score_weights[1],
                "water": growth.score_weights[2],
                "slope": growth.score_weights[3],
            },
        },
    }
    invariant_counts = _plan_invariant_counts(
        frame,
        chyd,
        surface,
        style,
        anchor,
        parcels_out,
        buildings_out,
        streets_out,
        bridges,
        rivers_out,
    )
    violations: list[str] = []
    if not (blocks_out and parcels_out and buildings_out):
        violations.append("empty_city")
    for invariant_name, violation_count in invariant_counts.items():
        if violation_count > 0:
            violations.append(f"{invariant_name}:{violation_count}")
    checks_section = {
        "passed": not violations,
        "violations": violations,
        "invariants": invariant_counts,
        "block_count": len(blocks_out),
        "parcel_count": len(parcels_out),
        "building_count": len(buildings_out),
        "river_count": len(rivers_out),
        "lake_polygon_count": len(lakes_out),
        "ocean_polygon_count": len(ocean_out),
        "street_count": len(streets_out),
        "landmark_count": len(landmarks),
        "bridge_count": len(bridges),
        "port_facility_count": len(port_layout.facilities) if port_layout is not None else 0,
        "regional_road_count": len(roads),
        "collector_road_count": sum(1 for line in streets_out if line.get("class") == "collector"),
        "city_road_count": len(growth.roads),
        "growth_face_count": growth.face_count,
        "growth_split_count": growth.split_count,
        "growth_complete": growth.complete,
        "green_parcel_count": sum(1 for p in parcels_out if p["use"] == "green"),
        "ecological_parcel_count": sum(1 for p in parcels_out if p["use"] == "ecological"),
        "surroundings_green_count": len(surroundings.green),
        "surroundings_farmland_count": len(surroundings.farmland),
        "village_count": len(villages_out),
        "village_building_count": sum(int(v["building_count"]) for v in villages_out),
        "plaza_parcel_id": plaza_parcel_id,
        "public_parcel_id": public_parcel_id,
    }
    plan: dict[str, Any] = {
        "schema": CITY_PLAN_SCHEMA,
        "version": 1,
        "settlement_id": settlement_id,
        "settlement": {
            "id": settlement_id,
            "name": str(settlement["name"]) if settlement.get("name") else None,
            "tier": tier,
        },
        "planet": planet_id or frame.ref.planet_dir.name,
        "world": world,
        "tile": tile_section,
        "anchor": anchor_section,
        "hydrology": hydrology_section,
        "surroundings": {
            "cell_m": _round_num(surroundings.cell_m, 1),
            "extent_m": _round_num(surroundings.extent_m, 1),
            "green": [_context_polygon_record(p) for p in surroundings.green],
            "farmland": [_context_polygon_record(p, tone) for tone, p in surroundings.farmland],
        },
        "recipe": recipe_section,
        "streets": {
            "classes": {
                "main": {"width_m": _round_num(main_street_width_m, 1)},
                "collector": {"width_m": _round_num(collector_street_width_m, 1)},
                "street": {"width_m": _round_num(street_width_m, 1)},
            },
            "lines": streets_out,
        },
        "blocks": blocks_out,
        "parcels": parcels_out,
        "buildings": buildings_out,
        "landmarks": landmarks,
        "bridges": bridges,
        "villages": villages_out,
        "port": (
            {
                "style": style.urban_style,
                "shoreline_length_m": _round_num(port_layout.shoreline_length_m, 1),
                "port_area_m2": _round_num(
                    sum(
                        float(parcel["area_m2"])
                        for parcel in parcels_out
                        if parcel["use"] in ("port", "warehouse")
                    ),
                    1,
                ),
                "facilities": [
                    {
                        "id": facility.id,
                        "type": facility.type,
                        "polygon": _round_ring(_polygon_ring(facility.polygon)),
                        "area_m2": _round_num(float(facility.polygon.area), 1),
                    }
                    for facility in port_layout.facilities
                ],
            }
            if port_layout is not None
            else None
        ),
        "checks": checks_section,
    }
    plan["content_sha256"] = _content_sha256(plan)
    return plan


def build_city_plan(
    planet_dir: Path,
    settlement: dict[str, Any],
    *,
    local_preview: bool = False,
    style_name: str = "voronoi",
    seed: int = 42,
    tier_id: str = "30m",
    window: str | None = None,
    planet_id: str | None = None,
    world: str | None = None,
    river_min_q_m3s: float | None = DEFAULT_CITY_RIVER_MIN_Q_M3S,
    settlements: list[dict[str, Any]] | None = None,
    rural_transition: float = 0.85,
    water_influence: float = 1.8,
    commercial_share: float = 0.09,
    public_share: float = 0.07,
    industrial_share: float = 0.18,
    port_industrial_share: float = 0.25,
    park_share: float = 0.08,
    plaza_share: float = 0.012,
    municipal_share: float = 0.02,
) -> dict[str, Any]:
    """A coarse parent cannot establish street-scale shoreline or bridge clearances."""
    style = get_style(style_name)
    site = settlement.get("site") or {}
    if window is not None:
        from .joint import city_window_inputs

        if tier_id != "30m" or (planet_id and planet_id != planet_dir.name):
            raise ValueError("City window must match the planet and the 30m tier")
        frame, chyd = city_window_inputs(
            planet_dir,
            window,
            local_preview=local_preview,
            clearance_margin_m=style.river_clearance_margin_m,
        )
        temp_c = precip_mm = None
    else:
        if not local_preview:
            raise ValueError(
                "City planning requires a matching 30m simple or strict water window; "
                "pass --window with its SHA-256 or use --local-preview for a legacy study."
            )
        ref = tile_ref_for_site(planet_dir, float(site["lat"]), float(site["lon"]), tier_id=tier_id)
        frame = TileFrame.load(ref)
        temp_c, precip_mm = sample_tile_climate(planet_dir, ref)
        chyd = compute_city_hydrology(
            frame,
            temp_c=temp_c,
            precip_mm=precip_mm,
            river_min_q_m3s=river_min_q_m3s,
            clearance_margin_m=style.river_clearance_margin_m,
        )
    surface = SmoothElevation(frame)
    return generate_city_plan(
        frame,
        chyd,
        surface,
        settlement,
        style=style,
        seed=seed,
        local_preview=local_preview,
        temp_c=temp_c,
        precip_mm=precip_mm,
        planet_id=planet_id,
        world=world,
        river_min_q_m3s=river_min_q_m3s,
        settlements=settlements,
        rural_transition=rural_transition,
        water_influence=water_influence,
        commercial_share=commercial_share,
        public_share=public_share,
        industrial_share=industrial_share,
        port_industrial_share=port_industrial_share,
        park_share=park_share,
        plaza_share=plaza_share,
        municipal_share=municipal_share,
    )


def write_city_plan(path: Path, plan: dict[str, Any]) -> Path:
    """Write the compact canonical city JSON deterministically."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(_canonical_json(plan) + "\n", encoding="utf-8")
    return path
