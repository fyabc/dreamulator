"""Official city plan map export (PNG/SVG) built from a city-plan-v1 document.

Supports several cartographic styles via ``style``: Chinese city-plan sheets
(``zh_plan`` and terrain-preset ``zh_topo``), a Chinese street-map-app light
style (``zh_street``) and the OpenStreetMap Carto palette (``osm``); 30 m
terrain hillshade is an opt-in ``hillshade`` option (default off).  Labels
are Chinese by default.  The Chinese planning palette follows CJJ/T 97-2003
land-use colours (residential yellow, public facilities red, industrial brown,
municipal ochre, green green, road/plaza white, water blue) and stays
compatible with media/carto_render.py paper/inks.
"""

from __future__ import annotations

import json
import math
import textwrap
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from dreamulator.city.city_hydrology import smooth_river_centerline
from dreamulator.entity_ids import settlement_display_name

CJK_FONT_STACK = ["Microsoft YaHei", "SimHei", "Noto Sans CJK SC", "DejaVu Sans"]


ROAD_LEVELS: tuple[str, ...] = ("street", "collector", "main")


def road_classes_for_level(road_level: str) -> tuple[str, ...]:
    """Return the selected road level and every higher level."""
    level = str(road_level).strip().lower()
    if level not in ROAD_LEVELS:
        raise ValueError(f"未知道路等级: {road_level!r}；可选 street, collector, main")
    index = ROAD_LEVELS.index(level)
    return ROAD_LEVELS[index:]


@dataclass(frozen=True)
class MapStyle:
    """Palette, relief and furniture options of one city-map rendering style."""

    name: str
    label: str
    paper: str
    title: str
    frame: str
    grid: str
    text: str
    residential_fill: str
    residential_edge: str
    public_fill: str
    public_edge: str
    commercial_fill: str
    commercial_edge: str
    industrial_fill: str
    industrial_edge: str
    warehouse_fill: str
    warehouse_edge: str
    municipal_fill: str
    municipal_edge: str
    green_fill: str
    green_edge: str
    plaza_fill: str
    plaza_edge: str
    port_fill: str
    port_edge: str
    nature_fill: str
    nature_edge: str
    farmland_fill: str
    farmland_edge: str
    river_fill: str
    river_edge: str | None
    street_fill: str
    street_casing: str
    main_street_fill: str
    main_street_casing: str
    bridge_fill: str
    bridge_edge: str
    block_edge: str


MAP_STYLES: dict[str, MapStyle] = {
    "zh_plan": MapStyle(
        name="zh_plan",
        label="中国城市规划图",
        paper="#f8f4e9",
        title="#4a3620",
        frame="#5a4632",
        grid="#8c7355",
        text="#222222",
        residential_fill="#f2c84b",
        residential_edge="#8a6a30",
        public_fill="#d9483b",
        public_edge="#8f2f25",
        commercial_fill="#e46a55",
        commercial_edge="#9e3a2d",
        industrial_fill="#9a6a4a",
        industrial_edge="#5f3f2c",
        warehouse_fill="#9a75b8",
        warehouse_edge="#5f3f7a",
        municipal_fill="#c08a4e",
        municipal_edge="#7d552c",
        green_fill="#a6d27e",
        green_edge="#5f8a3c",
        plaza_fill="#f4d58f",
        plaza_edge="#a58b47",
        port_fill="#c7c1b0",
        port_edge="#6b6558",
        nature_fill="#ceddb8",
        nature_edge="#9fb389",
        farmland_fill="#e1e0a4",
        farmland_edge="#b0ab6a",
        river_fill="#2c5c82",
        river_edge=None,
        street_fill="#ffffff",
        street_casing="#9a9384",
        main_street_fill="#fff7dd",
        main_street_casing="#7b7363",
        bridge_fill="#ffffff",
        bridge_edge="#333333",
        block_edge="#6f6655",
    ),
    "zh_topo": MapStyle(
        name="zh_topo",
        label="中国城市规划图（地形预设）",
        paper="#f8f4e9",
        title="#4a3620",
        frame="#5a4632",
        grid="#8c7355",
        text="#222222",
        residential_fill="#f2c84b",
        residential_edge="#8a6a30",
        public_fill="#d9483b",
        public_edge="#8f2f25",
        commercial_fill="#e46a55",
        commercial_edge="#9e3a2d",
        industrial_fill="#9a6a4a",
        industrial_edge="#5f3f2c",
        warehouse_fill="#9a75b8",
        warehouse_edge="#5f3f7a",
        municipal_fill="#c08a4e",
        municipal_edge="#7d552c",
        green_fill="#a6d27e",
        green_edge="#5f8a3c",
        plaza_fill="#f4d58f",
        plaza_edge="#a58b47",
        port_fill="#c7c1b0",
        port_edge="#6b6558",
        nature_fill="#ceddb8",
        nature_edge="#9fb389",
        farmland_fill="#e1e0a4",
        farmland_edge="#b0ab6a",
        river_fill="#2c5c82",
        river_edge=None,
        street_fill="#ffffff",
        street_casing="#9a9384",
        main_street_fill="#fff7dd",
        main_street_casing="#7b7363",
        bridge_fill="#ffffff",
        bridge_edge="#333333",
        block_edge="#6f6655",
    ),
    "zh_street": MapStyle(
        name="zh_street",
        label="中国电子地图浅色",
        paper="#f6f4ee",
        title="#1f2a33",
        frame="#6b6b6b",
        grid="#a2a8ad",
        text="#222222",
        residential_fill="#e6d9c6",
        residential_edge="#b3a48f",
        public_fill="#e8b3aa",
        public_edge="#b57d75",
        commercial_fill="#efc0b2",
        commercial_edge="#bf8a7c",
        industrial_fill="#cbb9a7",
        industrial_edge="#9c8975",
        warehouse_fill="#cfc0dd",
        warehouse_edge="#8f7aa3",
        municipal_fill="#dcc58f",
        municipal_edge="#a8946a",
        green_fill="#cde8b5",
        green_edge="#8fbf7f",
        plaza_fill="#f5ecd2",
        plaza_edge="#c5ad6f",
        port_fill="#d8d5ce",
        port_edge="#8e8a82",
        nature_fill="#dbe8d0",
        nature_edge="#a8bfa0",
        farmland_fill="#e9e8be",
        farmland_edge="#bfbc8d",
        river_fill="#6ab3e0",
        river_edge="#4f95c4",
        street_fill="#ffffff",
        street_casing="#b8b8b8",
        main_street_fill="#fff1c2",
        main_street_casing="#d4b46a",
        bridge_fill="#ffffff",
        bridge_edge="#777777",
        block_edge="#b0aa9c",
    ),
    "osm": MapStyle(
        name="osm",
        label="OpenStreetMap Carto",
        paper="#f2efe9",
        title="#333333",
        frame="#444444",
        grid="#9a9a9a",
        text="#222222",
        residential_fill="#d9d0c9",
        residential_edge="#9c8a80",
        public_fill="#d6c7c7",
        public_edge="#8e7e7e",
        commercial_fill="#e2c5c1",
        commercial_edge="#a08a86",
        industrial_fill="#d4c7bd",
        industrial_edge="#95867a",
        warehouse_fill="#d9cfe2",
        warehouse_edge="#9a8aa8",
        municipal_fill="#ddd0bf",
        municipal_edge="#9b8d7c",
        green_fill="#cdebb0",
        green_edge="#a6c98a",
        plaza_fill="#e6e2dd",
        plaza_edge="#b0aaa0",
        port_fill="#d6d0c8",
        port_edge="#8c867d",
        nature_fill="#d3e3bd",
        nature_edge="#9eb889",
        farmland_fill="#e8e8bd",
        farmland_edge="#b9ba8c",
        river_fill="#aad3df",
        river_edge="#7eadbb",
        street_fill="#ffffff",
        street_casing="#bbbbbb",
        main_street_fill="#ffffff",
        main_street_casing="#8f8f8f",
        bridge_fill="#ffffff",
        bridge_edge="#555555",
        block_edge="#9c958c",
    ),
}


def get_map_style(name: str) -> MapStyle:
    try:
        return MAP_STYLES[name]
    except KeyError as exc:
        valid = ", ".join(sorted(MAP_STYLES))
        raise ValueError(f"未知城市图样式 '{name}'；可选样式：{valid}") from exc


def _hex_to_rgb(color: str) -> tuple[float, float, float]:
    raw = color.lstrip("#")
    return (int(raw[0:2], 16) / 255.0, int(raw[2:4], 16) / 255.0, int(raw[4:6], 16) / 255.0)


def _rgb_to_hex(rgb: tuple[float, float, float]) -> str:
    r, g, b = (int(round(min(max(v, 0.0), 1.0) * 255.0)) for v in rgb)
    return f"#{r:02x}{g:02x}{b:02x}"


def _mix(color_a: str, color_b: str, t: float) -> str:
    ra, ga, ba = _hex_to_rgb(color_a)
    rb, gb, bb = _hex_to_rgb(color_b)
    return _rgb_to_hex(
        (
            ra + (rb - ra) * t,
            ga + (gb - ga) * t,
            ba + (bb - ba) * t,
        )
    )


def _use_palette(map_style: MapStyle) -> dict[str, tuple[str, str]]:
    """(fill, edge) for each parcel/building land-use category."""
    return {
        "residential": (map_style.residential_fill, map_style.residential_edge),
        "public": (map_style.public_fill, map_style.public_edge),
        "commercial": (map_style.commercial_fill, map_style.commercial_edge),
        "industrial": (map_style.industrial_fill, map_style.industrial_edge),
        "warehouse": (map_style.warehouse_fill, map_style.warehouse_edge),
        "port": (map_style.port_fill, map_style.port_edge),
        "municipal": (map_style.municipal_fill, map_style.municipal_edge),
        "green": (map_style.green_fill, map_style.green_edge),
        "ecological": (
            _mix(map_style.green_fill, map_style.green_edge, 0.45),
            map_style.green_edge,
        ),
        "plaza": (map_style.plaza_fill, map_style.plaza_edge),
    }


def _nice_scale_length(span_m: float) -> float:
    target = span_m / 4.0
    exponent = math.floor(math.log10(max(target, 1e-9)))
    base = 10.0**exponent
    for mult in (1.0, 2.0, 2.5, 5.0, 10.0):
        if mult * base >= target * 0.75:
            return mult * base
    return 10.0 * base


def _river_segments(plan: dict[str, Any]) -> tuple[np.ndarray, list[float]]:
    """All river segments in the plan, smoothed and each with its hydraulic width."""
    segment_parts: list[np.ndarray] = []
    widths: list[float] = []
    for river in plan.get("hydrology", {}).get("rivers", []):
        raw_pts = np.asarray(river.get("points_m", []), dtype=np.float64)
        if len(raw_pts) < 2:
            continue
        raw_widths = np.asarray(river.get("width_m", []), dtype=np.float64)
        pts, w = smooth_river_centerline(raw_pts, raw_widths, iterations=3)
        if len(pts) < 2:
            continue
        starts = pts[:-1]
        ends = pts[1:]
        segment_parts.append(np.stack([starts, ends], axis=1))
        avg_w = (w[:-1] + w[1:]) / 2.0
        widths.extend(float(max(value, 1.0)) for value in avg_w)
    if not segment_parts:
        return np.zeros((0, 2, 2), dtype=np.float64), []
    return np.concatenate(segment_parts, axis=0), widths


def _fmt_km(value_m: float) -> str:
    if value_m >= 1000.0:
        return f"{value_m / 1000:.1f} 千米"
    return f"{value_m:.0f} 米"


def _context_path(exterior: list[list[float]], holes: list[list[list[float]]]) -> Any:
    """Compound matplotlib path for one surrounding-land polygon with holes."""
    from matplotlib.path import Path as MplPath

    vertices: list[tuple[float, float]] = []
    codes: list[Any] = []
    for ring in [exterior, *holes]:
        if not isinstance(ring, list) or len(ring) < 3:
            continue
        points = [(float(point[0]), float(point[1])) for point in ring]
        vertices.extend(points)
        vertices.append(points[0])
        codes.extend([MplPath.MOVETO, *([MplPath.LINETO] * (len(points) - 1)), MplPath.CLOSEPOLY])
    return MplPath(vertices, codes)


def _draw_surroundings(
    ax: Any,
    records: list[Any],
    *,
    fills: list[str],
    edge: str,
    zorder: float,
) -> None:
    """Draw surrounding farmland or natural green polygons below the city."""
    from matplotlib.patches import PathPatch

    for item in records:
        if not isinstance(item, dict):
            continue
        exterior = item.get("exterior")
        if not isinstance(exterior, list) or len(exterior) < 3:
            continue
        holes = item.get("holes", [])
        if not isinstance(holes, list):
            holes = []
        tone = item.get("tone", 0)
        tone_idx = tone if isinstance(tone, int) else 0
        path = _context_path(exterior, holes)
        ax.add_patch(
            PathPatch(
                path,
                facecolor=fills[tone_idx % len(fills)],
                edgecolor=edge,
                linewidth=0.3,
                zorder=zorder,
            )
        )


def _frame_exit_point(
    points: list[tuple[float, float]],
    x0: float,
    x1: float,
    y0: float,
    y1: float,
) -> tuple[float, float, str] | None:
    """Return the first crossing of a polyline from inside to outside the frame."""
    if not points:
        return None
    px, py = points[0]
    if not (x0 <= px <= x1 and y0 <= py <= y1):
        return None
    for nx, ny in points[1:]:
        if x0 <= nx <= x1 and y0 <= ny <= y1:
            px, py = nx, ny
            continue
        dx = nx - px
        dy = ny - py
        candidates: list[tuple[float, float, float, str]] = []
        if abs(dx) > 1e-12:
            for bound, side in ((x0, "left"), (x1, "right")):
                t = (bound - px) / dx
                if 0.0 <= t <= 1.0:
                    y_at = py + t * dy
                    if y0 - 1e-6 <= y_at <= y1 + 1e-6:
                        candidates.append((t, bound, y_at, side))
        if abs(dy) > 1e-12:
            for bound, side in ((y0, "bottom"), (y1, "top")):
                t = (bound - py) / dy
                if 0.0 <= t <= 1.0:
                    x_at = px + t * dx
                    if x0 - 1e-6 <= x_at <= x1 + 1e-6:
                        candidates.append((t, x_at, bound, side))
        if not candidates:
            px, py = nx, ny
            continue
        _t, ex, ey, side = min(candidates, key=lambda item: item[0])
        return ex, ey, side
    return None


def _draw_exit_labels(
    ax: Any,
    street_records: list[dict[str, Any]],
    map_style: MapStyle,
    *,
    x0: float,
    x1: float,
    y0: float,
    y1: float,
) -> None:
    """Annotate main roads leaving the map frame with 通向<destination>."""
    from matplotlib import patheffects

    width = x1 - x0
    height = y1 - y0
    pad_x = 0.014 * width
    pad_y = 0.014 * height
    entries: list[dict[str, Any]] = []
    for record in street_records:
        if record.get("class", "street") != "main":
            continue
        destination = record.get("destination")
        if not isinstance(destination, str) or not destination.strip():
            continue
        raw_points = record.get("points", [])
        points = [
            (float(point[0]), float(point[1]))
            for point in raw_points
            if isinstance(point, (list, tuple)) and len(point) >= 2
        ]
        exit_point = _frame_exit_point(points, x0, x1, y0, y1)
        if exit_point is None:
            continue
        ex, ey, side = exit_point
        label = f"通向{destination.strip()}"
        if side == "left":
            tx = x0 + pad_x
            ty = min(max(ey, y0 + 2.0 * pad_y), y1 - 2.0 * pad_y)
            ha, va = "left", "center"
        elif side == "right":
            tx = x1 - pad_x
            ty = min(max(ey, y0 + 2.0 * pad_y), y1 - 2.0 * pad_y)
            ha, va = "right", "center"
        elif side == "top":
            tx = min(max(ex, x0 + 2.0 * pad_x), x1 - 2.0 * pad_x)
            ty = y1 - 2.0 * pad_y
            if ex < x0 + 0.24 * width:
                tx, ha = x0 + pad_x, "left"
            elif ex > x1 - 0.24 * width:
                tx, ha = x1 - pad_x, "right"
            else:
                ha = "center"
            va = "top"
        else:
            tx = min(max(ex, x0 + 2.0 * pad_x), x1 - 2.0 * pad_x)
            ty = y0 + 2.0 * pad_y
            if ex < x0 + 0.24 * width:
                tx, ha = x0 + pad_x, "left"
            elif ex > x1 - 0.24 * width:
                tx, ha = x1 - pad_x, "right"
            else:
                ha = "center"
            va = "bottom"
        entries.append(
            {
                "label": label,
                "side": side,
                "tx": tx,
                "ty": ty,
                "ha": ha,
                "va": va,
            }
        )

    def label_width(text: str) -> float:
        units = sum(0.019 if ord(ch) > 127 else 0.011 for ch in text)
        return max(units * width, 0.04 * width)

    horizontal = [entry for entry in entries if entry["side"] in ("top", "bottom")]
    if horizontal:
        min_x = x0 + 2.0 * pad_x
        max_x = x1 - 2.0 * pad_x
        gap = 0.012 * width
        boxes: list[tuple[float, float, dict[str, Any]]] = []
        for entry in horizontal:
            box_w = label_width(entry["label"])
            if entry["ha"] == "center":
                left = entry["tx"] - 0.5 * box_w
            elif entry["ha"] == "left":
                left = entry["tx"]
            else:
                left = entry["tx"] - box_w
            left = min(max(left, min_x), max(min_x, max_x - box_w))
            boxes.append((left, box_w, entry))
        boxes.sort(key=lambda item: item[0])
        cursor = min_x
        placed: list[tuple[float, float, dict[str, Any]]] = []
        for left, box_w, entry in boxes:
            left = max(left, cursor)
            placed.append((left, box_w, entry))
            cursor = left + box_w + gap
        for index in range(len(placed) - 1, -1, -1):
            left, box_w, _entry = placed[index]
            right_limit = max_x if index == len(placed) - 1 else placed[index + 1][0] - gap
            left = max(min_x, min(left, right_limit - box_w))
            placed[index] = (left, box_w, placed[index][2])
        for left, box_w, entry in placed:
            if entry["ha"] == "center":
                entry["tx"] = left + 0.5 * box_w
            elif entry["ha"] == "left":
                entry["tx"] = left
            else:
                entry["tx"] = left + box_w

    vertical = [entry for entry in entries if entry["side"] in ("left", "right")]
    if vertical:
        min_y = y0 + 2.0 * pad_y
        max_y = y1 - 2.0 * pad_y
        gap_y = 0.015 * height
        box_h = 0.05 * height
        yboxes: list[tuple[float, dict[str, Any]]] = []
        for entry in vertical:
            bottom = min(max(entry["ty"] - 0.5 * box_h, min_y), max(min_y, max_y - box_h))
            yboxes.append((bottom, entry))
        yboxes.sort(key=lambda item: item[0])
        cursor = min_y
        yplaced: list[tuple[float, dict[str, Any]]] = []
        for bottom, entry in yboxes:
            bottom = max(bottom, cursor)
            yplaced.append((bottom, entry))
            cursor = bottom + box_h + gap_y
        for index in range(len(yplaced) - 1, -1, -1):
            bottom, entry = yplaced[index]
            top_limit = max_y if index == len(yplaced) - 1 else yplaced[index + 1][0] - gap_y
            bottom = max(min_y, min(bottom, top_limit - box_h))
            yplaced[index] = (bottom, entry)
        for bottom, entry in yplaced:
            entry["ty"] = bottom + 0.5 * box_h

    for entry in entries:
        ax.text(
            entry["tx"],
            entry["ty"],
            entry["label"],
            fontsize=8.8,
            fontweight="bold",
            color=map_style.text,
            ha=entry["ha"],
            va=entry["va"],
            zorder=5.8,
            clip_on=True,
            path_effects=[patheffects.withStroke(linewidth=2.6, foreground=map_style.paper)],
        )


def _load_tile_overlay(
    plan: dict[str, Any],
    x0: float,
    x1: float,
    y0: float,
    y1: float,
    *,
    world: str | None,
    planet: str | None,
    branch: str | None,
    data_dir: Path | None,
    resolution: int = 512,
) -> tuple[np.ndarray | None, np.ndarray | None, list[tuple[float, float, float]]]:
    """Hillshade, ocean mask and prominent peaks of the 30 m tile over the map extent."""
    world_name = world or plan.get("world")
    if not world_name:
        return None, None, []
    from dreamulator.map.refinement_grid import store_dir_for
    from dreamulator.map.refinement_tiers import get_tier
    from dreamulator.world_manager import WorldManager

    try:
        world_dir = WorldManager(data_dir).world_dir(str(world_name))
    except FileNotFoundError:
        return None, None, []
    maps_dir = world_dir / "branches" / branch / "maps" if branch else world_dir / "maps"
    planet_id = planet or str(plan.get("planet") or "")
    planet_dir = maps_dir / planet_id
    if not planet_dir.is_dir():
        return None, None, []
    tile = plan.get("tile", {})
    if tile.get("window"):
        from .joint import project_city_window

        frame, fields, _ = project_city_window(planet_dir, tile["window"], local_preview=True)
        dx_m = frame.dx_m
        elev = frame.elevation_m
        ocean_tile = fields["ocean"].astype(np.float64)
    else:
        from .city_hydrology import ocean_water_mask

        tier_id = str(tile.get("tier_id", "30m"))
        chart_id = str(tile.get("chart_id", ""))
        tile_row = int(tile.get("tile_row", -1))
        tile_col = int(tile.get("tile_col", -1))
        dx_m = float(tile.get("dx_m", 30.71))
        try:
            tier = get_tier(tier_id)
        except ValueError:
            return None, None, []
        repo_dir = store_dir_for(planet_dir, tier_id, tier.coarse_km)
        tile_npz = (
            repo_dir
            / "tiles"
            / tier_id
            / "default"
            / chart_id
            / f"r{tile_row:04d}_c{tile_col:04d}.npz"
        )
        if not tile_npz.is_file():
            return None, None, []
        with np.load(tile_npz) as data:
            elev = np.asarray(data["elevation_m"], dtype=np.float64)
        ocean_tile = ocean_water_mask(elev).astype(np.float64)
    from scipy.ndimage import map_coordinates

    anchor = plan.get("anchor", {})
    pixel = anchor.get("pixel", [0.0, 0.0])
    anchor_col = float(pixel[0])
    anchor_row = float(pixel[1])
    xs = np.linspace(x0, x1, resolution)
    ys = np.linspace(y1, y0, resolution)
    grid_x, grid_y = np.meshgrid(xs, ys)
    px_col = anchor_col + grid_x / dx_m
    px_row = anchor_row - grid_y / dx_m
    height, width = elev.shape
    valid = (px_col >= 0.0) & (px_col <= width - 1.0) & (px_row >= 0.0) & (px_row <= height - 1.0)
    z = map_coordinates(elev, [px_row, px_col], order=3, mode="nearest")
    ocean_sampled = map_coordinates(ocean_tile, [px_row, px_col], order=1, mode="nearest")
    water_mask = np.asarray(ocean_sampled >= 0.5, dtype=bool)
    step_x = (x1 - x0) / (resolution - 1)
    step_y = (y1 - y0) / (resolution - 1)
    dz_dx = np.gradient(z, axis=1) / max(step_x, 1e-9)
    dz_dy = -np.gradient(z, axis=0) / max(step_y, 1e-9)
    slope = np.arctan(np.hypot(dz_dx, dz_dy))
    aspect = np.arctan2(-dz_dx, dz_dy)
    az = math.radians(315.0)
    alt = math.radians(45.0)
    shade = math.sin(alt) * np.cos(slope) + math.cos(alt) * np.sin(slope) * np.cos(az - aspect)
    shade = np.clip(shade, 0.0, 1.0)
    if valid.any():
        values = shade[valid]
        lo, hi = np.percentile(values, [3.0, 97.0])
        if hi - lo > 1e-6:
            shade = np.clip((shade - lo) / (hi - lo), 0.0, 1.0)
        else:
            shade = np.ones_like(shade)
    shade[~valid] = np.nan
    peaks: list[tuple[float, float, float]] = []
    if valid.any():
        from scipy.ndimage import maximum_filter

        zmax = maximum_filter(z, size=9, mode="nearest")
        is_peak = (z == zmax) & valid & np.isfinite(z) & (z > 0.0)
        margin = 5
        if is_peak.shape[0] > 2 * margin and is_peak.shape[1] > 2 * margin:
            is_peak[:margin, :] = False
            is_peak[-margin:, :] = False
            is_peak[:, :margin] = False
            is_peak[:, -margin:] = False
        rows_p, cols_p = np.nonzero(is_peak)
        candidates = sorted(
            (
                (float(z[r, c]), int(r), int(c))
                for r, c in zip(rows_p.tolist(), cols_p.tolist(), strict=True)
            ),
            key=lambda item: (-item[0], item[1], item[2]),
        )
        span = max(x1 - x0, y1 - y0)
        min_sep = max(220.0, 0.085 * span)
        chosen: list[tuple[float, int, int]] = []
        for elev_value, r, c in candidates:
            gx = float(grid_x[r, c])
            gy = float(grid_y[r, c])
            if any(math.hypot(gx - px, gy - py) < min_sep for px, py, _ in peaks):
                continue
            peaks.append((gx, gy, elev_value))
            chosen.append((elev_value, r, c))
            if len(peaks) >= 4:
                break
        del chosen
    return np.asarray(shade, dtype=np.float64), water_mask, peaks


def render_city_map(
    plan: dict[str, Any],
    output_path: Path,
    *,
    style: str = "zh_plan",
    dpi: int = 200,
    also_svg: bool = False,
    title: str | None = None,
    hillshade: bool = False,
    exit_labels: bool = True,
    block_outlines: bool = False,
    road_level: str = "collector",
    world: str | None = None,
    planet: str | None = None,
    branch: str | None = None,
    data_dir: Path | None = None,
) -> list[Path]:
    """Render one city plan to a cartographic sheet PNG (and optional SVG)."""
    map_style = get_map_style(style)
    try:
        import matplotlib

        matplotlib.use("Agg")
        matplotlib.rcParams["font.sans-serif"] = CJK_FONT_STACK
        matplotlib.rcParams["axes.unicode_minus"] = False
        import matplotlib.pyplot as plt
        from matplotlib.collections import LineCollection, PolyCollection
        from matplotlib.lines import Line2D
        from matplotlib.patches import Polygon as MplPolygon
        from matplotlib.patches import Rectangle
    except ImportError as exc:  # pragma: no cover - optional extra
        raise RuntimeError(
            "城市图渲染需要 matplotlib；请用 `uv sync --extra media` 安装。"
        ) from exc

    recipe = plan.get("recipe", {})
    anchor = plan.get("anchor", {})
    hydrology = plan.get("hydrology", {})
    radius_m = float(recipe.get("city_radius_m", 1000.0))
    settlement_meta = plan.get("settlement")
    settlement_meta = settlement_meta if isinstance(settlement_meta, dict) else {}
    settlement_id = str(settlement_meta.get("id") or plan.get("settlement_id", "unknown"))
    settlement_name = settlement_meta.get("name")
    settlement_name = str(settlement_name) if settlement_name else None
    settlement_tier = settlement_meta.get("tier")
    settlement_tier = str(settlement_tier) if settlement_tier else None
    settlement_label = settlement_display_name(settlement_id, settlement_name, settlement_tier)

    block_polys = [b.get("polygon", []) for b in plan.get("blocks", [])]
    parcel_records = plan.get("parcels", [])
    building_records = plan.get("buildings", [])
    street_records = plan.get("streets", {}).get("lines", [])
    port_section = plan.get("port") or {}
    port_facilities = port_section.get("facilities", []) if isinstance(port_section, dict) else []
    all_river_segments, all_river_widths = _river_segments(plan)

    lake_records = hydrology.get("lakes", {}).get("polygons", [])
    if not isinstance(lake_records, list):
        lake_records = []
    ocean_records = hydrology.get("ocean", {}).get("polygons", [])
    if not isinstance(ocean_records, list):
        ocean_records = []
    water_polygon_records = [*ocean_records, *lake_records]
    all_xy: list[np.ndarray] = []
    for ring in block_polys:
        if ring:
            all_xy.append(np.asarray(ring, dtype=np.float64))
    for water in water_polygon_records:
        if isinstance(water, dict) and water.get("exterior"):
            all_xy.append(np.asarray(water["exterior"], dtype=np.float64))
    for facility in port_facilities:
        ring = facility.get("polygon", []) if isinstance(facility, dict) else []
        if ring:
            all_xy.append(np.asarray(ring, dtype=np.float64))
    # Let nearby rivers widen the frame slightly, but draw every river in the map.
    limit = radius_m * 1.25
    for river in hydrology.get("rivers", []):
        pts = np.asarray(river.get("points_m", []), dtype=np.float64)
        if len(pts) < 2:
            continue
        norms = np.hypot(pts[:, 0], pts[:, 1])
        near = pts[norms <= limit]
        if len(near):
            all_xy.append(near)
    if not all_xy:
        all_xy.append(np.asarray([[-radius_m, -radius_m], [radius_m, radius_m]], dtype=np.float64))
    stacked = np.vstack(all_xy)
    xmin, ymin = stacked.min(axis=0)
    xmax, ymax = stacked.max(axis=0)
    span = max(float(xmax - xmin), float(ymax - ymin), 1.0)
    pad = 0.06 * span
    cx = (float(xmin) + float(xmax)) / 2.0
    cy = (float(ymin) + float(ymax)) / 2.0
    half = span / 2.0 + pad
    x0, x1 = cx - half, cx + half
    y0, y1 = cy - half, cy + half

    shade, water_mask, map_peaks = _load_tile_overlay(
        plan,
        x0,
        x1,
        y0,
        y1,
        world=world,
        planet=planet,
        branch=branch,
        data_dir=data_dir,
    )
    anchor_kind = str(anchor.get("water_kind", ""))
    if anchor_kind in ("ocean", "lake") and water_mask is not None:
        for _ in range(3):
            mask = water_mask
            if mask is None:
                break
            water_fraction = float(mask.mean()) if mask.size else 0.0
            if water_fraction >= 0.18:
                break
            center_x = (x0 + x1) / 2.0
            center_y = (y0 + y1) / 2.0
            half_x = (x1 - x0) / 2.0 * 1.35
            half_y = (y1 - y0) / 2.0 * 1.35
            x0, x1 = center_x - half_x, center_x + half_x
            y0, y1 = center_y - half_y, center_y + half_y
            shade, water_mask, map_peaks = _load_tile_overlay(
                plan,
                x0,
                x1,
                y0,
                y1,
                world=world,
                planet=planet,
                branch=branch,
                data_dir=data_dir,
            )

    if len(all_river_segments):
        river_keep: list[int] = []
        for idx, seg in enumerate(all_river_segments):
            ax, ay = seg[0]
            bx, by = seg[1]
            if max(ax, bx) < x0 or min(ax, bx) > x1:
                continue
            if max(ay, by) < y0 or min(ay, by) > y1:
                continue
            river_keep.append(idx)
        river_segments = all_river_segments[river_keep]
        river_widths = [all_river_widths[i] for i in river_keep]
    else:
        river_segments = all_river_segments
        river_widths = []

    fig = plt.figure(figsize=(13.0, 9.2), facecolor=map_style.paper)
    map_w_in = 13.0 * 0.655
    ax = fig.add_axes((0.03, 0.055, 0.655, 0.825))
    info = fig.add_axes((0.705, 0.055, 0.275, 0.825))
    info.set_xlim(0.0, 1.0)
    info.set_ylim(0.0, 1.0)
    info.axis("off")

    ax.set_facecolor(map_style.paper)
    ax.set_xlim(x0, x1)
    ax.set_ylim(y0, y1)
    ax.set_aspect("equal")
    ax.set_xticks([])
    ax.set_yticks([])
    ax.grid(False)
    ax.set_xlabel("")
    ax.set_ylabel("")
    for spine in ax.spines.values():
        spine.set_edgecolor(map_style.frame)
        spine.set_linewidth(1.0)

    if hillshade and shade is not None:
        cmap = matplotlib.colors.LinearSegmentedColormap.from_list(
            "paper_terrain", [map_style.paper, "#a39d87"]
        )
        ax.imshow(
            shade,
            extent=(x0, x1, y0, y1),
            origin="upper",
            cmap=cmap,
            vmin=0.0,
            vmax=1.0,
            alpha=0.58,
            interpolation="bilinear",
            zorder=0.3,
        )
    water_shown = False
    if water_mask is not None:
        red, green, blue = _hex_to_rgb(map_style.river_fill)
        overlay = np.zeros((water_mask.shape[0], water_mask.shape[1], 4), dtype=np.float64)
        overlay[..., 0] = red
        overlay[..., 1] = green
        overlay[..., 2] = blue
        overlay[..., 3] = np.where(water_mask, 1.0, 0.0)
        water_shown = bool(water_mask.any())
        if water_shown:
            ax.imshow(
                overlay,
                extent=(x0, x1, y0, y1),
                origin="upper",
                interpolation="bilinear",
                zorder=0.35,
            )

    surroundings = plan.get("surroundings")
    surroundings = surroundings if isinstance(surroundings, dict) else {}
    context_green = surroundings.get("green", [])
    context_farmland = surroundings.get("farmland", [])
    if not isinstance(context_green, list):
        context_green = []
    if not isinstance(context_farmland, list):
        context_farmland = []
    if context_green or context_farmland:
        # Natural green base under the whole frame: smooth context polygons
        # and raster coastlines do not coincide everywhere, so gaps at jagged
        # shores or small land strips would otherwise expose white paper.
        ax.add_patch(
            Rectangle(
                (x0, y0),
                x1 - x0,
                y1 - y0,
                facecolor=map_style.nature_fill,
                edgecolor="none",
                zorder=0.08,
            )
        )
    _draw_surroundings(
        ax,
        context_green,
        fills=[map_style.nature_fill],
        edge=map_style.nature_edge,
        zorder=0.22,
    )
    farmland_fills = (
        map_style.farmland_fill,
        _mix(map_style.farmland_fill, map_style.farmland_edge, 0.24),
    )
    _draw_surroundings(
        ax,
        context_farmland,
        fills=list(farmland_fills),
        edge=map_style.farmland_edge,
        zorder=0.24,
    )

    selected_road_classes = set(road_classes_for_level(road_level))

    map_width_pts = map_w_in * 72.0
    pts_per_m = map_width_pts / (x1 - x0)
    street_width_m = float(recipe.get("street_width_m", 8.0))
    main_width_m = float(recipe.get("main_street_width_m", street_width_m * 1.6))
    collector_width_m = float(recipe.get("collector_street_width_m", street_width_m * 1.25))
    road_widths = {
        "street": street_width_m,
        "collector": collector_width_m,
        "main": main_width_m,
    }
    palette = _use_palette(map_style)
    block_rings = [np.asarray(p, dtype=np.float64) for p in block_polys if p]
    hidden_road_classes = [cls for cls in ROAD_LEVELS if cls not in selected_road_classes]
    if hidden_road_classes and block_rings:
        # Hiding a road class should let its adjacent blocks read as continuous
        # urban fabric, not as paper gaps: dilate the blocks underneath by half
        # the widest hidden road corridor.
        hidden_buffer_m = max(road_widths[cls] for cls in hidden_road_classes) / 2.0 + 1.0
        fabric_fill = _mix(map_style.residential_fill, map_style.paper, 0.55)
        ax.add_collection(
            PolyCollection(
                block_rings,
                facecolors=fabric_fill,
                edgecolors=fabric_fill,
                linewidths=2.0 * hidden_buffer_m * pts_per_m,
                joinstyle="round",
                zorder=1.2,
            )
        )

    # Land-use parcels: light tints of the official category colors.
    parcel_groups: dict[str, list[np.ndarray]] = {}
    for parcel in parcel_records:
        ring = parcel.get("polygon", [])
        if not ring:
            continue
        use = str(parcel.get("use", "residential"))
        if use not in palette:
            use = "residential"
        parcel_groups.setdefault(use, []).append(np.asarray(ring, dtype=np.float64))
    for use, rings in parcel_groups.items():
        fill, edge = palette[use]
        parcel_fill = (
            fill
            if use in ("green", "ecological", "plaza", "port")
            else _mix(fill, map_style.paper, 0.55)
        )
        ax.add_collection(
            PolyCollection(
                rings,
                facecolors=parcel_fill,
                edgecolors=_mix(edge, map_style.paper, 0.35),
                linewidths=0.10,
                zorder=1.5,
            )
        )

    # Buildings: saturated official colors on top of the parcel fabric.
    building_groups: dict[str, list[np.ndarray]] = {}
    for building in building_records:
        ring = building.get("footprint", [])
        if not ring:
            continue
        use = str(building.get("use", "residential"))
        if use not in palette:
            use = "residential"
        building_groups.setdefault(use, []).append(np.asarray(ring, dtype=np.float64))
    for use, rings in building_groups.items():
        fill, edge = palette[use]
        ax.add_collection(
            PolyCollection(
                rings,
                facecolors=fill,
                edgecolors=edge,
                linewidths=0.05,
                zorder=2.5,
            )
        )

    if block_outlines and block_rings:
        ax.add_collection(
            PolyCollection(
                block_rings,
                facecolors="none",
                edgecolors=map_style.block_edge,
                linewidths=0.28,
                zorder=3.0,
            )
        )

    if port_facilities:
        port_rings = [
            np.asarray(facility["polygon"], dtype=np.float64)
            for facility in port_facilities
            if isinstance(facility, dict) and facility.get("polygon")
        ]
        if port_rings:
            ax.add_collection(
                PolyCollection(
                    port_rings,
                    facecolors=map_style.port_fill,
                    edgecolors=map_style.port_edge,
                    linewidths=0.45,
                    zorder=4.0,
                )
            )

    # Streets: local streets, collectors then main roads, all above parcels/buildings.
    for cls, z_base in (("street", 3.4), ("collector", 3.6), ("main", 3.8)):
        if cls not in selected_road_classes:
            continue
        segs = [
            record["points"]
            for record in street_records
            if record.get("class", "street") == cls and len(record.get("points", [])) >= 2
        ]
        if not segs:
            continue
        width_m = road_widths[cls]
        fill = map_style.main_street_fill if cls == "main" else map_style.street_fill
        casing = map_style.main_street_casing if cls == "main" else map_style.street_casing
        lw = max(width_m * pts_per_m, 0.4)
        if cls == "main":
            lw += 0.35
        seg_list: list[list[list[float]]] = []
        for seg in segs:
            arr = np.asarray(seg, dtype=np.float64)
            if len(arr) <= 2:
                seg_list.append(arr.tolist())
            else:
                seg_list.extend(arr[i : i + 2].tolist() for i in range(len(arr) - 1))
        if not seg_list:
            continue
        ax.add_collection(
            LineCollection(
                seg_list,
                colors=casing,
                linewidths=lw + 0.45,
                capstyle="round",
                joinstyle="round",
                zorder=z_base,
            )
        )
        ax.add_collection(
            LineCollection(
                seg_list,
                colors=fill,
                linewidths=lw,
                capstyle="round",
                joinstyle="round",
                zorder=z_base + 0.1,
            )
        )

    if water_polygon_records:
        from matplotlib.patches import PathPatch

        for lake in water_polygon_records:
            if not isinstance(lake, dict):
                continue
            exterior = lake.get("exterior")
            if not isinstance(exterior, list) or len(exterior) < 3:
                continue
            holes = lake.get("holes", [])
            if not isinstance(holes, list):
                holes = []
            path = _context_path(exterior, holes)
            ax.add_patch(
                PathPatch(
                    path,
                    facecolor=map_style.river_fill,
                    edgecolor=(
                        map_style.river_edge
                        if map_style.river_edge is not None
                        else map_style.river_fill
                    ),
                    linewidth=0.45,
                    zorder=4.2,
                )
            )

    if len(river_segments):
        river_lw = [max(w * pts_per_m, 0.35) for w in river_widths]
        if map_style.river_edge is not None:
            ax.add_collection(
                LineCollection(
                    river_segments.tolist(),
                    colors=map_style.river_edge,
                    linewidths=[lw + 0.8 for lw in river_lw],
                    capstyle="round",
                    joinstyle="round",
                    zorder=4.4,
                )
            )
        ax.add_collection(
            LineCollection(
                river_segments.tolist(),
                colors=map_style.river_fill,
                linewidths=river_lw,
                capstyle="round",
                joinstyle="round",
                zorder=4.5,
            )
        )

    bridges = plan.get("bridges", [])
    if bridges:
        bridge_polys: list[np.ndarray] = []
        for bridge in bridges:
            center = bridge.get("center", [0.0, 0.0])
            angle = math.radians(float(bridge.get("angle_deg", 0.0)))
            length = float(bridge.get("length_m", 24.0))
            width = float(bridge.get("width_m", 8.0))
            ux, uy = math.cos(angle), math.sin(angle)
            vx, vy = -uy, ux
            hl, hw = length / 2.0, width / 2.0
            ring = [
                [center[0] + ux * hl + vx * hw, center[1] + uy * hl + vy * hw],
                [center[0] + ux * hl - vx * hw, center[1] + uy * hl - vy * hw],
                [center[0] - ux * hl - vx * hw, center[1] - uy * hl - vy * hw],
                [center[0] - ux * hl + vx * hw, center[1] - uy * hl + vy * hw],
            ]
            bridge_polys.append(np.asarray(ring, dtype=np.float64))
        ax.add_collection(
            PolyCollection(
                bridge_polys,
                facecolors=map_style.bridge_fill,
                edgecolors=map_style.bridge_edge,
                linewidths=0.7,
                zorder=4.7,
            )
        )

    if exit_labels:
        _draw_exit_labels(
            ax,
            street_records,
            map_style,
            x0=x0,
            x1=x1,
            y0=y0,
            y1=y1,
        )

    # Peak markers (triangle + elevation) for the highest summits inside the frame.
    if map_peaks:
        peak_half = 0.0065 * (x1 - x0)
        peak_height = peak_half * math.sqrt(3.0)
        for peak_x, peak_y, peak_elev in map_peaks:
            ax.add_patch(
                MplPolygon(
                    [
                        (peak_x, peak_y + peak_height / 2.0),
                        (peak_x - peak_half, peak_y - peak_height / 2.0),
                        (peak_x + peak_half, peak_y - peak_height / 2.0),
                    ],
                    closed=True,
                    facecolor="#5a3a1e",
                    edgecolor=map_style.paper,
                    linewidth=0.7,
                    zorder=6.2,
                )
            )
            ax.text(
                peak_x + peak_half * 1.15,
                peak_y - peak_height * 0.35,
                f"{peak_elev:.0f} 米",
                fontsize=7.0,
                ha="left",
                va="center",
                color="#3a2a18",
                bbox={
                    "facecolor": map_style.paper,
                    "edgecolor": "none",
                    "alpha": 0.72,
                    "pad": 0.5,
                },
                zorder=6.3,
            )

    # Carto-style two-segment scale bar.
    bar_len = _nice_scale_length(span)
    bar_x = x1 - 0.06 * (x1 - x0) - bar_len
    bar_y = y0 + 0.045 * (y1 - y0)
    bar_h = 0.012 * (y1 - y0)
    ax.add_patch(
        Rectangle(
            (bar_x, bar_y),
            bar_len / 2.0,
            bar_h,
            facecolor="#1a1a1a",
            edgecolor="#1a1a1a",
            linewidth=0.7,
            zorder=6,
        )
    )
    ax.add_patch(
        Rectangle(
            (bar_x + bar_len / 2.0, bar_y),
            bar_len / 2.0,
            bar_h,
            facecolor=map_style.paper,
            edgecolor="#1a1a1a",
            linewidth=0.7,
            zorder=6,
        )
    )
    ax.text(bar_x, bar_y + 1.9 * bar_h, "0", fontsize=8, ha="center", va="bottom", zorder=6)
    ax.text(
        bar_x + bar_len,
        bar_y + 1.9 * bar_h,
        _fmt_km(bar_len),
        fontsize=8,
        ha="center",
        va="bottom",
        zorder=6,
    )

    north_cx = x1 - 0.075 * (x1 - x0)
    north_tip = y1 - 0.055 * (y1 - y0)
    north_w = 0.012 * (x1 - x0)
    north_h = 0.045 * (y1 - y0)
    ax.add_patch(
        MplPolygon(
            [
                (north_cx, north_tip),
                (north_cx - north_w, north_tip - north_h),
                (north_cx, north_tip - north_h * 0.55),
            ],
            closed=True,
            facecolor="#1a1a1a",
            edgecolor="#1a1a1a",
            lw=0.6,
            zorder=7,
        )
    )
    ax.add_patch(
        MplPolygon(
            [
                (north_cx, north_tip),
                (north_cx + north_w, north_tip - north_h),
                (north_cx, north_tip - north_h * 0.55),
            ],
            closed=True,
            facecolor=map_style.paper,
            edgecolor="#1a1a1a",
            lw=0.6,
            zorder=7,
        )
    )
    ax.text(
        north_cx,
        north_tip + 0.012 * (y1 - y0),
        "北",
        fontsize=11,
        color="#1a1a1a",
        ha="center",
        va="bottom",
        zorder=7,
    )

    plan_title = title or f"{settlement_label} 城市平面图"
    fig.text(
        0.03, 0.972, plan_title, fontsize=19, fontweight="bold", color=map_style.title, va="top"
    )
    pop = float(recipe.get("population", 0.0))
    density = float(recipe.get("density_ppha", 0.0))
    area_km2 = float(recipe.get("boundary_area_km2", recipe.get("area_km2", 0.0)))
    subtitle = (
        f"{map_style.label} · 人口 {pop:,.0f} 人 · "
        f"密度 {density:.1f} 人/公顷 · 面积 {area_km2:.2f} 平方千米"
    )
    fig.text(0.03, 0.932, subtitle, fontsize=8.6, color="#4d4d4d", va="top")
    fig.add_artist(
        Line2D(
            [0.02, 0.98],
            [0.901, 0.901],
            color=map_style.frame,
            linewidth=2.2,
            transform=fig.transFigure,
        )
    )
    fig.add_artist(
        Line2D(
            [0.02, 0.98],
            [0.894, 0.894],
            color=map_style.frame,
            linewidth=0.8,
            transform=fig.transFigure,
        )
    )
    type_box = fig.add_axes((0.80, 0.919, 0.17, 0.064))
    type_box.set_facecolor("#4a4a4a")
    type_box.set_xticks([])
    type_box.set_yticks([])
    for spine in type_box.spines.values():
        spine.set_edgecolor("#333333")
    type_box.text(
        0.5,
        0.5,
        "街区与路网图",
        ha="center",
        va="center",
        fontsize=12,
        color="#ffffff",
        fontweight="bold",
    )

    info.plot([0, 1], [1, 1], color=map_style.frame, lw=1.2)
    info.plot([0, 1], [0, 0], color=map_style.frame, lw=1.2)
    info.text(
        0.5,
        0.975,
        "图  例",
        ha="center",
        va="top",
        fontsize=11,
        color=map_style.title,
        fontweight="bold",
    )
    legend_items: list[tuple[str | tuple[str, ...], str, str, str]] = []
    use_present = set(parcel_groups) | set(building_groups)
    if "residential" in use_present:
        legend_items.append(
            (map_style.residential_fill, map_style.residential_edge, "居住用地 R", "rect")
        )
    if "public" in use_present:
        legend_items.append(
            (map_style.public_fill, map_style.public_edge, "公共设施用地 C", "rect")
        )
    if "commercial" in use_present:
        legend_items.append(
            (map_style.commercial_fill, map_style.commercial_edge, "商业服务业用地 B", "rect")
        )
    if "industrial" in use_present:
        legend_items.append(
            (map_style.industrial_fill, map_style.industrial_edge, "工业用地 M", "rect")
        )
    if "warehouse" in use_present:
        legend_items.append(
            (map_style.warehouse_fill, map_style.warehouse_edge, "仓储用地 W", "rect")
        )
    if "port" in use_present or port_facilities:
        legend_items.append((map_style.port_fill, map_style.port_edge, "港口码头 T", "rect"))
    if "municipal" in use_present:
        legend_items.append(
            (map_style.municipal_fill, map_style.municipal_edge, "市政设施用地 U", "rect")
        )
    if "green" in use_present:
        legend_items.append((map_style.green_fill, map_style.green_edge, "公园绿地 G", "rect"))
    if "ecological" in use_present:
        legend_items.append(
            (
                _mix(map_style.green_fill, map_style.green_edge, 0.45),
                map_style.green_edge,
                "生态防护绿地",
                "rect",
            )
        )
    if context_green:
        legend_items.append((map_style.nature_fill, map_style.nature_edge, "周边自然绿地", "rect"))
    if context_farmland:
        legend_items.append((farmland_fills, map_style.farmland_edge, "周边农田", "multi"))
    if "plaza" in use_present:
        legend_items.append((map_style.plaza_fill, map_style.plaza_edge, "广场用地 S", "rect"))
    if len(river_segments) or hydrology.get("rivers") or water_shown:
        legend_items.append(
            (
                map_style.river_fill,
                map_style.river_edge or map_style.river_fill,
                "水域 E",
                "rect",
            )
        )
    if street_records:
        legend_items.append((map_style.street_fill, map_style.street_casing, "道路", "road"))
    if map_peaks:
        legend_items.append(("#5a3a1e", "#5a3a1e", "山峰（米）", "peak"))

    columns = 2 if len(legend_items) > 5 else 1
    rows_per_col = int(math.ceil(len(legend_items) / columns))
    swatch_w = 0.13 if columns == 2 else 0.20
    swatch_h = 0.022
    col_xs = [0.03, 0.52] if columns == 2 else [0.08]
    row_step = 0.050 if columns == 2 else 0.045
    start_y = 0.93
    for idx, (fill_spec, edge, label, kind) in enumerate(legend_items):
        col = idx // rows_per_col
        row = idx % rows_per_col
        x = col_xs[col]
        y = start_y - row * row_step
        if kind == "peak":
            tri_w = swatch_w * 0.26
            info_w_in = 13.0 * 0.275
            info_h_in = 9.2 * 0.825
            tri_h = tri_w * math.sqrt(3.0) * (info_w_in / info_h_in)
            cx = x + swatch_w / 2.0
            info.add_patch(
                MplPolygon(
                    [
                        (cx, y + tri_h / 2.0),
                        (cx - tri_w, y - tri_h / 2.0),
                        (cx + tri_w, y - tri_h / 2.0),
                    ],
                    closed=True,
                    facecolor=fill_spec,
                    edgecolor=edge,
                    linewidth=0.6,
                    transform=info.transAxes,
                )
            )
        elif kind == "multi":
            colors = fill_spec if isinstance(fill_spec, tuple) else (fill_spec,)
            sub_w = swatch_w / len(colors)
            for idx_color, color in enumerate(colors):
                info.add_patch(
                    Rectangle(
                        (x + idx_color * sub_w, y - swatch_h / 2.0),
                        sub_w,
                        swatch_h,
                        facecolor=color,
                        edgecolor=edge,
                        linewidth=0.6,
                        transform=info.transAxes,
                    )
                )
        elif kind == "road":
            info.plot(
                [x, x + swatch_w],
                [y, y],
                color=edge,
                linewidth=4.0,
                solid_capstyle="round",
            )
            info.plot(
                [x, x + swatch_w],
                [y, y],
                color=fill_spec if isinstance(fill_spec, str) else "#ffffff",
                linewidth=2.2,
                solid_capstyle="round",
            )
        else:
            info.add_patch(
                Rectangle(
                    (x, y - swatch_h / 2.0),
                    swatch_w,
                    swatch_h,
                    facecolor=fill_spec,
                    edgecolor=edge,
                    linewidth=0.7,
                    transform=info.transAxes,
                )
            )
        info.text(x + swatch_w + 0.04, y, label, fontsize=7.0, va="center", color="#222222")

    legend_bottom = start_y - (rows_per_col - 1) * row_step - 0.055
    info.plot([0, 1], [legend_bottom - 0.02, legend_bottom - 0.02], color=map_style.frame, lw=0.8)
    header_y = legend_bottom - 0.04
    info.text(
        0.5,
        header_y,
        "图幅信息",
        ha="center",
        va="top",
        fontsize=10.5,
        color=map_style.title,
        fontweight="bold",
    )
    max_q = max(
        (max(r.get("discharge_m3s", [0.0])) for r in hydrology.get("rivers", [])),
        default=0.0,
    )
    tile = plan.get("tile", {})
    map_span_m = x1 - x0
    scale_denom = map_span_m * 100.0 / (map_w_in * 2.54)
    info_lines = [
        f"聚落：{settlement_label}",
        f"锚点：{anchor.get('lat', 0):.5f}°N  {anchor.get('lon', 0):.5f}°E",
        (
            f"水源：{anchor.get('water_kind', '?')} · "
            f"距水 {anchor.get('distance_to_water_m', 0):.0f} 米"
        ),
        f"海拔：{anchor.get('elevation_m', 0):.0f} 米 · 坡度 {anchor.get('slope_deg', 0):.1f}°",
        (
            f"底图：{tile['tier_id']} 联合窗口 {tile['window'][:10]}"
            if tile.get("window")
            else f"底图：{tile.get('tier_id')} {tile.get('chart_id')} "
            f"r{tile.get('tile_row')} c{tile.get('tile_col')}"
        ),
        f"面积：{area_km2:.2f} 平方千米",
        f"河流：{len(hydrology.get('rivers', []))} 条 · 最大流量 {max_q:.1f} m³/s",
        (
            f"主干路 {main_width_m:.1f} 米 · 次干路 {collector_width_m:.1f} 米 · "
            f"街道 {street_width_m:.1f} 米"
        ),
        f"比例尺：约 1:{scale_denom:,.0f}（{dpi} dpi）",
    ]
    if port_facilities and isinstance(port_section, dict):
        pier_count = sum(
            1
            for facility in port_facilities
            if isinstance(facility, dict) and facility.get("type") == "pier"
        )
        info_lines.append(
            f"港口：岸线 {float(port_section.get('shoreline_length_m', 0.0)):.0f} 米 · "
            f"突堤 {pier_count} 座"
        )
    wrapped = "\n".join(textwrap.fill(line, width=34) for line in info_lines)
    info.text(
        0.0,
        header_y - 0.045,
        wrapped,
        fontsize=6.9,
        va="top",
        linespacing=1.45,
        color="#222222",
    )

    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    suffix = output_path.suffix.lower()
    targets = [output_path] if suffix in (".png", ".svg") else [output_path.with_suffix(".png")]
    if also_svg and not any(t.suffix.lower() == ".svg" for t in targets):
        targets.append(output_path.with_suffix(".svg"))
    for target in targets:
        if target.suffix.lower() == ".svg":
            fig.savefig(target, format="svg", metadata={"Date": None}, facecolor=map_style.paper)
        else:
            fig.savefig(target, format="png", dpi=dpi, facecolor=map_style.paper)
        written.append(target)
    plt.close(fig)
    return written


def load_plan(path: Path) -> dict[str, Any]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("schema") != "city-plan-v1":
        raise ValueError(f"Not a city-plan-v1 document: {path}")
    return data
