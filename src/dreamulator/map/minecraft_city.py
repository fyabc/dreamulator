"""Rasterize registered street plans and explorer poses at one metre per block."""

from __future__ import annotations

import json
import math
import re
import struct
from collections import defaultdict
from typing import TYPE_CHECKING, Any

import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import binary_dilation, binary_erosion, map_coordinates

from . import minecraft_export as mc
from .minecraft_browser import pack_save

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator
    from pathlib import Path

Plan = dict[str, Any]
# Keep overlays packed until encoding each chunk. A large city can contain
# millions of facade blocks, too many to retain as Python tuples in WebAssembly.
_BLOCK = struct.Struct("<BhBB")  # local X, signed Y, local Z, palette index
Blocks = dict[tuple[int, int], bytearray]

_SOLIDS = tuple(
    "minecraft:" + n
    for n in [
        "smooth_stone",
        "stone_bricks",
        "smooth_sandstone",
        "white_terracotta",
        "light_gray_terracotta",
        "bricks",
        "terracotta",
        "gray_concrete",
        "cyan_terracotta",
        "blue_stained_glass",
        "dark_oak_planks",
        "oxidized_copper",
        "gold_block",
        "black_concrete",
        "birch_planks",
        "quartz_block",
        "red_terracotta",
        "dark_prismarine",
        "sea_lantern",
        "cut_sandstone",
        "polished_deepslate",
        "stripped_spruce_log",
        "smooth_quartz",
        "chiseled_stone_bricks",
        "spruce_planks",
        "polished_andesite",
    ]
)
_IDS = {v.split(":")[1]: i for i, v in enumerate(mc._PALETTE + _SOLIDS)}
bid = _IDS.__getitem__


def _building(
    p: Plan,
    west: int,
    north: int,
    datum: int,
    floor: np.ndarray,
    surface: np.ndarray,
    blocked: np.ndarray,
    occupied: np.ndarray,
    put: Callable[[int, int, int, int], None],
) -> int:
    """Invert the explorer's bilinear corner patch at each block centre."""
    size = len(floor)
    upper = p.get("above")
    coords = np.array(p["corners"])
    x0 = max(0, int(coords[:, 0].min() - west) - 1)
    z0 = max(0, int(north - coords[:, 1].max()) - 1)
    x1 = min(size, int(coords[:, 0].max() - west) + 2)
    z1 = min(size, int(north - coords[:, 1].min()) + 2)
    if x1 <= x0 or z1 <= z0:
        return 0
    zz, xx = np.mgrid[z0:z1, x0:x1]
    edge_u, edge_v = coords[[1, 3]] - coords[0]
    warp = coords[2] - coords[0] - edge_u - edge_v
    u = np.full(xx.shape, 0.5)
    v = u.copy()
    for _ in range(8):
        du = edge_u[:, None, None] + warp[:, None, None] * v
        dv = edge_v[:, None, None] + warp[:, None, None] * u
        det = du[0] * dv[1] - du[1] * dv[0]
        det = np.where(abs(det) > 1e-7, det, np.nan)
        ex = xx + west + 0.5 - coords[0, 0] - edge_u[0] * u - edge_v[0] * v - warp[0] * u * v
        ey = north - zz - 0.5 - coords[0, 1] - edge_u[1] * u - edge_v[1] * v - warp[1] * u * v
        u += (ex * dv[1] - ey * dv[0]) / det
        v += (ey * du[0] - ex * du[1]) / det
    inside = (u >= 0) & (v >= 0) & (u < 1) & (v < 1) & ~blocked[zz, xx]
    if not inside.any() and upper and p["width"] < 1:
        inside[np.unravel_index(np.argmin((u - 0.5) ** 2 + (v - 0.5) ** 2), u.shape)] = True
    if not inside.any():
        return 0
    inside &= ~blocked[zz, xx]
    occupied[zz[inside], xx[inside]] = True
    boundary = inside & ~binary_erosion(inside)
    clock = p.get("landmark") == "clock"
    variant = int(p["layout"][3]) // 4096 if upper else 0
    base = p["baseElevation"] - datum + (upper["offset"] if upper else 0)
    y0 = round(base)
    y1 = max(y0 + 1, round(base + p["height"]))
    wall = bid(
        "smooth_sandstone"
        if clock
        else [
            "white_terracotta",
            "light_gray_terracotta",
            "birch_planks",
            "terracotta",
            "quartz_block",
        ][int(p["layout"][3]) // 16 % 5]
    )
    roof = bid(
        ("red_terracotta" if p["roof"] == "gable" else "terracotta")
        if not clock
        else "oxidized_copper"
    )
    office = p.get("landmark") == "office"
    if not clock:
        r, g, b = p["roofColor"]
        if office:
            roof = bid("cyan_terracotta")
        elif r - b < 40:
            roof = bid(
                "gray_concrete" if r < 104 else "polished_andesite" if r < 151 else "smooth_stone"
            )
        elif r < 150:
            roof = bid("bricks")
        elif g > 100:
            roof = bid("terracotta")
    warm = roof in (bid("terracotta"), bid("red_terracotta"), bid("bricks"))
    coping = bid("bricks" if warm else "polished_deepslate")
    # Match the actual style identity, not the footprint's position in a list.
    timber = wall in (bid("birch_planks"), bid("white_terracotta"))
    trim = bid("stripped_spruce_log" if timber else "cut_sandstone")
    glass = bid("blue_stained_glass")
    if not upper and not clock and not office and warm and (int(p["layout"][3]) // 16) % 3 == 0:
        roof = bid("bricks")
        coping = bid("red_terracotta")
    for j, i in zip(*np.where(inside), strict=True):
        bx, bz = int(xx[j, i]), int(zz[j, i])
        local_u, local_v = float(u[j, i]), float(v[j, i])
        if not upper:
            floor[bz, bx] = y0 - 1
            surface[bz, bx] = bid("spruce_planks")
        outside = boundary[j, i]
        side = int(np.argmin([local_v, 1 - local_u, 1 - local_v, local_u]))
        t = [local_u, local_v, 1 - local_u, 1 - local_v][side]
        fac = int(p["layout"][3]) // 4 % 4
        span = p["width"] if side % 2 else p["length"]
        if p["roof"] == "spire":
            peak = y0 + round(p["height"] * (1 - max(abs(2 * local_u - 1), abs(2 * local_v - 1))))
            for by in range(y0, max(y0 + 1, peak)):
                put(bx, by, bz, roof)
            continue
        for by in range(y0, y1):
            row = by - y0
            if upper and p["width"] < 1:
                block = bid("gold_block")
            elif variant == 2:
                s = (t - 0.5) * 2
                w = 2 * (row + 0.5) / (y1 - y0) - 1
                edge = math.hypot(s, w)
                hand = (abs(w + 0.65 * s) < 0.16 and -0.64 < s < 0.1) or (
                    abs(w - 1.55 * s) < 0.21 and -0.1 < s < 0.48
                )
                block = bid(
                    "black_concrete"
                    if 0.80 < edge < 1.08 or hand
                    else "smooth_sandstone"
                    if edge <= 0.8
                    else "oxidized_copper"
                )
            elif y1 - y0 <= 2:
                block = bid("gold_block" if p["height"] < 0.7 else "dark_prismarine")
            elif y1 - 1 == by:
                block = coping if outside and not clock and not upper else roof
            elif not outside:
                if row % 4 != 3:
                    continue
                block = bid("spruce_planks")
            elif side == fac and abs((t - 0.5) * span) < 1 and row < 2 and not upper:
                continue
            elif office:
                block = bid(
                    "cyan_terracotta"
                    if row % 5 == 0 or t < 0.07 or t > 0.93
                    else "blue_stained_glass"
                )
            elif min(t, 1 - t) * span < 1.05:
                block = bid("cut_sandstone") if clock else trim
            elif row == 0 and not upper:
                block = bid("stone_bricks")
            elif row % 4 == 3:
                block = bid("dark_oak_planks" if timber and not clock else "smooth_quartz")
            elif row % 4 in [1, 2] and 0.10 < t < 0.90 and (t * max(1, round(span / 3))) % 1 > 0.35:
                block = glass
            else:
                block = wall
            put(bx, by, bz, block)
        if p["roof"] in ["gable", "shed"]:
            extra = round(
                p["height"]
                * (0.32 * (1 - abs(2 * local_v - 1)) if p["roof"] == "gable" else 0.16 * local_v)
            )
            for by in range(y1, y1 + extra):
                ridge_cap = p["roof"] == "gable" and abs(local_v - 0.5) * p["width"] < 0.65
                put(bx, by, bz, coping if ridge_cap and y1 + extra - 1 == by else roof)
    return int(not upper)


def _ground(
    plan: Plan, size: int, west: int, north: int, height: np.ndarray, sea: float, levels: np.ndarray
) -> tuple[np.ndarray, ...]:
    def points(seq: list[list[float]]) -> list[tuple[int, int]]:
        return [(round(i - west - 0.5), round(north - j - 0.5)) for i, j in seq]

    def polygons(items: list[Plan]) -> np.ndarray:
        image = Image.new("L", (size, size))
        draw = ImageDraw.Draw(image)
        for item in items:
            draw.polygon(points(item["exterior"]), 1)
            for hole in item.get("holes", []):
                draw.polygon(points(hole), 0)
        return np.asarray(image) > 0

    hydro = plan["hydrology"]
    ocean = polygons(hydro.get("ocean", {}).get("polygons", []))
    lakes = polygons(hydro.get("lakes", {}).get("polygons", [])) & ~ocean
    channels = Image.new("L", (size, size))
    draw = ImageDraw.Draw(channels)
    for line in hydro["rivers"]:
        pts = points(line["points_m"])
        for i, (p, q) in enumerate(zip(pts, pts[1:], strict=False)):
            draw.line([p, q], 1, width=max(1, round(line["width_m"][i])))
    water = (np.asarray(channels) > 0) | ocean | lakes
    roadmap = Image.new("L", (size, size))
    draw = ImageDraw.Draw(roadmap)
    for road in plan["streets"]["lines"]:
        draw.line(points(road["points"]), 1, width=max(1, round(road["width_m"])), joint="curve")
    roads = np.asarray(roadmap) > 0
    edges = binary_dilation(roads) & ~roads
    zones = Image.new("L", (size, size), bid("grass_block"))
    draw = ImageDraw.Draw(zones)
    for field in plan["surroundings"]["farmland"]:
        draw.polygon(
            points(field["exterior"]),
            [bid("sand"), bid("coarse_dirt"), bid("moss_block")][field["tone"] % 3],
        )
        for hole in field.get("holes", []):
            draw.polygon(points(hole), bid("grass_block"))
    for parcel in plan["parcels"]:
        use = parcel["use"]
        if use not in ("green", "ecological"):
            draw.polygon(
                points(parcel["polygon"]), bid("smooth_sandstone" if use == "plaza" else "gravel")
            )
    surface = np.array(zones)
    portmap = Image.new("L", (size, size))
    draw = ImageDraw.Draw(portmap)
    for facility in (plan.get("port") or {}).get("facilities", []):
        draw.polygon(points(facility["polygon"]), 1)
    port = np.asarray(portmap) > 0
    surface[port] = bid("stone_bricks")
    z, x = np.ogrid[:size, :size]
    surface[edges] = bid("stone_bricks")
    surface[roads] = bid("smooth_stone")
    # Slabs of stone break up broad streets. Keep both curbs continuous.
    surface[roads & ((x % 6 == 0) | (z % 6 == 0))] = bid("polished_andesite")
    surface[edges & ((x + 3 * z) % 11 == 0)] = bid("chiseled_stone_bricks")

    # Water and bridge heights are still in the source vertical datum.
    floor = np.rint(height).astype(np.int32) - 1
    deck = floor.copy()
    line = floor - 2
    line[ocean] = round(sea) - 1
    known = lakes & np.isfinite(levels)
    line[known] = np.rint(levels[known]).astype(np.int32) - 1
    line[lakes & ~known] = floor[lakes & ~known]
    floor[water] = np.minimum(floor[water], line[water] - 2)
    deck[ocean | lakes] = line[ocean | lakes] + 1
    bank = binary_dilation(ocean) & ~water
    floor[bank] = np.maximum(floor[bank], round(sea))
    surface[water] = bid("gravel")
    return floor, surface, water, line, roads, edges, port, deck


def _chunks(
    rx: int,
    rz: int,
    floor: np.ndarray,
    surface: np.ndarray,
    top: np.ndarray,
    ov: Blocks,
    on_rows: Callable[[int, int], None] | None,
) -> Iterator[tuple[tuple[int, int], bytes]]:
    count = floor.shape[0] // 16
    rows = min(32, count)
    regions = (count + 31) // 32
    biomes = np.full((4, 4), mc._BIOME_PLAINS, dtype=np.uint8)
    for row in range(rows):
        cz = rz * 32 + row
        for col in range(rows):
            cx = rx * 32 + col
            s = np.s_[cz * 16 : cz * 16 + 16, cx * 16 : cx * 16 + 16]
            yield (
                (col, row),
                mc._encode_chunk_nbt(
                    cx,
                    cz,
                    floor[s],
                    surface[s],
                    biomes,
                    max_section_y=mc.DEFAULT_MAX_Y >> 4,
                    overlay_blocks=_BLOCK.iter_unpack(ov.pop((cx, cz), b"")),
                    seal=mc._water_seal(floor, top, cx, cz),
                    water_top_y=top[s],
                    extra_solids=_SOLIDS,
                ),
            )
        if on_rows:
            on_rows((rz * regions + rx) * rows + row + 1, rows * regions**2)


def export_browser_city(
    root: Path, job: Plan, on_rows: Callable[[int, int], None] | None = None
) -> None:
    """Consume only the selected plan geometry and the matching joint sheet."""
    size = int(job["size"])
    if size not in (256, 512, 1024):
        raise ValueError("Invalid city size")
    if not re.fullmatch(r"[0-9a-f]{64}", job["source"]):
        raise ValueError("Invalid city fingerprint")
    west, north = int(job["east"]) - size // 2, int(job["north"]) + size // 2
    plan = json.loads((root / "geometry").read_text(encoding="utf-8"))
    shape = job["height"], job["width"]
    raster = np.fromfile(root / "height", dtype="<f4").reshape(shape)
    a, b = plan["anchor"]["pixel"]
    z, x = np.ogrid[:size, :size]
    u = a + (x + west + 0.5) / job["dx"]
    v = b + (z - north + 0.5) / job["dy"]
    if (
        min(u.min(), v.min()) < 0
        or u.max() > shape[1] - 1
        or v.max() > shape[0] - 1
        or not np.isfinite(raster).all()
    ):
        raise ValueError("Unregistered city extent")
    coords = np.broadcast_arrays(v, u)
    height = map_coordinates(raster, coords, order=3)
    levels = np.fromfile(root / "levels", dtype="<f4").reshape(shape)
    floor, surface, water, line, roads, edges, port, deck = _ground(
        plan, size, west, north, height, job["sea"], map_coordinates(levels, coords, order=0)
    )
    # Shift the entire cut together, including towers. Never scale or truncate buildings.
    poses = plan["poses"]
    low = min([int(floor.min()), *(math.floor(p["baseElevation"]) - 1 for p in poses)])
    high = max(
        [
            int(floor.max()) + 10,
            int(deck.max()) + 4,
            *(
                math.ceil(
                    p["baseElevation"]
                    + p.get("above", {}).get("offset", 0)
                    + p["height"] * (1.32 if p["roof"] == "gable" else 1.16)
                )
                for p in poses
            ),
        ]
    )
    datum = min(low - mc.MIN_Y - 4, max(high - mc.DEFAULT_MAX_Y, low - 48))
    if high - datum > mc.DEFAULT_MAX_Y:
        raise ValueError("CITY_HEIGHT")
    floor -= datum
    top = np.where(water, line - datum, mc.MIN_Y)
    ov: Blocks = defaultdict(bytearray)

    def put(x: int, y: int, z: int, blk: int) -> None:
        if 0 <= x < size and 0 <= z < size and y > floor[z, x]:
            if y > mc.DEFAULT_MAX_Y:
                raise ValueError("CITY_HEIGHT")
            ov[x >> 4, z >> 4].extend(_BLOCK.pack(x & 15, y, z & 15, blk))

    for j, i in zip(*np.where((roads | edges | port) & water), strict=True):
        y = int(deck[j, i]) - datum
        put(
            int(i),
            y,
            int(j),
            bid("spruce_planks" if port[j, i] and not roads[j, i] else "stone_bricks"),
        )
        if edges[j, i] and not port[j, i]:
            put(int(i), y + 1, int(j), bid("smooth_sandstone"))
            if (i + j) % 9 == 0:
                put(int(i), y + 2, int(j), bid("chiseled_stone_bricks"))
                put(int(i), y + 3, int(j), bid("sea_lantern"))
    occupied = np.zeros_like(roads)
    blocked = roads | water | port
    buildings = sum(
        _building(p, west, north, datum, floor, surface, blocked, occupied, put) for p in poses
    )
    if not buildings:
        raise ValueError("CITY_EMPTY")
    if job["trees"]:
        rng = np.random.default_rng(42)
        no_tree = binary_dilation(occupied | blocked | edges, iterations=4)
        for j in range(5, size - 5, 9):
            for i in range(5, size - 5, 9):
                bx, bz = i + int(rng.integers(-3, 4)), j + int(rng.integers(-3, 4))
                if no_tree[bz, bx] or surface[bz, bx] != bid("grass_block") or rng.random() > 0.35:
                    continue
                by = int(floor[bz, bx])
                trunk = int(rng.integers(4, 8))
                for n in range(1, trunk + 1):
                    put(bx, by + n, bz, bid("oak_log"))
                for di in range(-2, 3):
                    for dj in range(-2, 3):
                        for dh in range(-2, 3):
                            if di * di + dj * dj + dh * dh <= 6:
                                put(bx + di, by + trunk + dh, bz + dj, bid("oak_leaves"))
    valid = roads & ~binary_dilation(water | occupied, iterations=2)
    valid[:3] = valid[-3:] = False
    valid[:, :3] = valid[:, -3:] = False
    street_z, street_x = np.where(valid)
    if not street_x.size:
        raise ValueError("CITY_EMPTY")
    nearest = np.argmin((street_x - size // 2) ** 2 + (street_z - size // 2) ** 2)
    sx, sz = int(street_x[nearest]), int(street_z[nearest])
    spawn = (sx, int(floor[sz, sx]) + 1, sz)
    save = root / "save"
    save.mkdir()
    regions = (size + 511) // 512
    for rz in range(regions):
        for rx in range(regions):
            mc._write_region_file(
                save / f"region/r.{rx}.{rz}.mca",
                _chunks(rx, rz, floor, surface, top, ov, on_rows),
            )
    mc._write_level_dat(save / "level.dat", "Dreamulator " + job["name"], spawn, exact_spawn=True)
    preview = np.full((size, size, 3), [99, 138, 92], dtype=np.uint8)
    preview[roads | edges] = [185, 177, 166]
    preview[water] = [46, 98, 144]
    preview[(roads | port) & water] = [195, 164, 127]
    preview[occupied] = [164, 86, 61]
    Image.fromarray(preview).save(save / "preview.png")
    passport = dict(
        world=job["world"],
        planet=job["planet"],
        branch=job["branch"],
        city=job["city"],
        source=job["source"],
        window=job["window"],
        source_spacing_m=job["spacing"],
        west_m=west,
        north_m=north,
        datum_m=datum,
        buildings=buildings,
        spawn_xyz=spawn,
        blocks_x=size,
        blocks_z=size,
        vertical_scale_m_per_block=1,
        horizontal_m_per_block=1,
        mc_version="1.20.4",
        outside="void",
    )
    (save / "dreamulator_mc.json").write_text(json.dumps(passport, indent=2), encoding="utf-8")
    pack_save(root, f"Dreamulator_City_{str(job['source'])[:12]}_{west}_{north}_{size}")
