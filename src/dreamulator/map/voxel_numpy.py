"""Parity-pinned numpy dual of the shared voxel core (`frontend/src/voxel-core/`).

The TS core is canonical; this module reproduces it bit-for-bit for the Minecraft
exporter and parity tests (16M columns cannot cross a JSON bridge). Constants come
from `voxelRecipe.json` via `voxel_core.recipe_constants()`; the counter-based hash
RNG matches the TS `Math.imul` mix using uint32 arithmetic.
`test_voxel_core_parity.py` pins the agreement.
"""

from __future__ import annotations

import math
from typing import Any, cast

import numpy as np

from .voxel_core import recipe_constants

_R = recipe_constants()
SEA = int(_R["seaLevelY"])
MIN_Y = int(_R["minY"])
SIDE = int(_R["format"]["chunkSide"])
BLK = {name.split(":")[1].upper(): i for i, name in enumerate(_R["palette"])}
# Normalize a few keys used below to the TS BLK names.
_BLK_AIR = 0
_BLK_BEDROCK = 1
_BLK_DEEPSLATE = 2
_BLK_STONE = 3
_BLK_DIRT = 4
_BLK_GRASS = 5
_BLK_SAND = 6
_BLK_WATER = 7
_BLK_SNOW = 8
_BLK_GRAVEL = 9
_BLK_PODZOL = 15
_BLK_ANDESITE = 16
_BLK_COBBLESTONE = 17
_BLK_MOSS = 18
_BLK_COARSE_DIRT = 19
_BLK_COAL_ORE = 25
_BLK_IRON_ORE = 26
_BLK_DIAMOND_ORE = 27
_BLK_RED_SAND = 32


def hash_draw(seed: int, salt: int, x: Any, z: Any, i: int = 0) -> Any:
    """Counter-based hash in [0,1), bit-exact with the TS Math.imul mix (uint32)."""
    r = _R["hashRng"]
    with np.errstate(over="ignore"):
        h = (
            np.uint32(seed) * np.uint32(r["seedMult"])
            ^ np.uint32(salt) * np.uint32(r["saltMult"])
            ^ np.uint32(x) * np.uint32(r["xMult"])
            ^ np.uint32(z) * np.uint32(r["zMult"])
            ^ np.uint32(i) * np.uint32(r["iMult"])
        )
        h = np.uint32(h)
        h = np.uint32((h ^ (h >> np.uint32(16))) * np.uint32(r["mix1"]))
        h = np.uint32((h ^ (h >> np.uint32(13))) * np.uint32(r["mix2"]))
        h = np.uint32(h ^ (h >> np.uint32(16)))
    return (
        h.astype(np.float64) / 4294967296.0
        if isinstance(h, np.ndarray)
        else float(h) / 4294967296.0
    )


def _u32(v: Any) -> Any:
    """Two's-complement uint32 (matches Math.imul for negative inputs)."""
    if isinstance(v, np.ndarray):
        return (v.astype(np.int64) & 0xFFFFFFFF).astype(np.uint32)
    return np.uint32(int(v) & 0xFFFFFFFF)


def ore_hash(gx: int, y: int, gz: int, seed: int) -> int:
    """Ore hash value for a global block coordinate (bit-exact with TS oreHash)."""
    o = _R["oreHash"]
    with np.errstate(over="ignore"):
        seed_mix = np.uint32(_u32(seed) * _u32(o["seedMult"]))
        h = (
            _u32(gx) * _u32(o["gxMult"])
            ^ _u32(y) * _u32(o["ysMult"])
            ^ _u32(gz) * _u32(o["gzMult"])
            ^ seed_mix
        )
        return int(h & _u32(o["mask"]))


def _smoothstep(t: np.ndarray) -> np.ndarray:
    return cast("np.ndarray", t * t * (3.0 - 2.0 * t))


def fbm_value_noise_2d(
    h: int, w: int, seed: int, origin_x: int = 0, origin_z: int = 0
) -> np.ndarray:
    """Multi-octave value noise with global-coordinate hash lattices (chunk-local)."""
    n = _R["noise"]
    out = np.zeros((h, w), dtype=np.float32)
    total_amp = 0.0
    zs = np.arange(h) + origin_z
    xs = np.arange(w) + origin_x
    for octave, cell in enumerate(n["octaveCells"]):
        amp = n["amp0"] * n["ampDecay"] ** octave
        total_amp += amp
        ys = zs / cell
        xs2 = xs / cell
        y0 = np.floor(ys).astype(np.int64)
        x0 = np.floor(xs2).astype(np.int64)
        fy = _smoothstep(ys - y0)
        fx = _smoothstep(xs2 - x0)

        def lat(gy: np.ndarray, gx: np.ndarray, octave: int = octave) -> np.ndarray:
            return cast("np.ndarray", 2.0 * hash_draw(seed, octave, gx, gy, 0) - 1.0)

        v00 = lat(y0[:, None], x0[None, :])
        v10 = lat(y0[:, None], (x0 + 1)[None, :])
        v01 = lat((y0 + 1)[:, None], x0[None, :])
        v11 = lat((y0 + 1)[:, None], (x0 + 1)[None, :])
        top = v00 + (v10 - v00) * fx[None, :]
        bot = v01 + (v11 - v01) * fx[None, :]
        out += (amp * (top + (bot - top) * fy[:, None])).astype(np.float32)
    return out / max(total_amp, 1e-6)


def window_scalars(
    elev: np.ndarray,
    blocks_z: int,
    blocks_x: int,
    *,
    span_km: float,
    v_scale: float | None = None,
    max_exaggeration: float | None = None,
    tall: bool = False,
    real_scale: bool = False,
    snowline_y: int | None = None,
    temp: np.ndarray | None = None,
) -> dict[str, Any]:
    """Whole-window scalars (mirror of TS computeWindowScalars)."""
    v = _R["vScale"]
    sn = _R["snowline"]
    max_exaggeration = v["maxExaggeration"] if max_exaggeration is None else max_exaggeration
    elev = np.asarray(elev, dtype=np.float32)
    max_elev = float(max(float(elev.max()), v["maxElevFloor"]))
    if real_scale:
        vs = 1.0
    elif v_scale is not None and v_scale > 0:
        vs = float(v_scale)
    else:
        target_span = v["tallTargetSpan"] if tall else v["targetSpan"]
        vs = max(v["min"], max_elev / target_span)
        if span_km > 0 and max_exaggeration > 0:
            vs = max(vs, (span_km * 1000.0 / blocks_x) / max_exaggeration)
    max_y = _R["tallMaxY"] if tall else _R["defaultMaxY"]
    surf_y = np.rint(SEA + elev / vs).astype(np.int32)
    surf_y = np.clip(surf_y, MIN_Y + 6, max_y - 12)
    surf_y = np.where(elev < 0, np.minimum(surf_y, SEA - 1), surf_y)
    peak_y = int(surf_y.max())
    land_ys = surf_y[surf_y > SEA]
    base_land_y = int(np.percentile(land_ys, sn["landPercentile"])) if land_ys.size else SEA
    land_relief = max(1, peak_y - base_land_y)
    eff_snowline = (
        snowline_y
        if snowline_y is not None
        else max(SEA + sn["minOffset"], int(base_land_y + sn["reliefShare"] * land_relief))
    )
    conifer_y = int(base_land_y + sn["coniferShare"] * max(1, eff_snowline - base_land_y))
    climate_snowline = None
    if temp is not None:
        cold = elev[np.asarray(temp) <= 0.0]
        if cold.size:
            climate_snowline = max(SEA + sn["climateMinOffset"], int(SEA + float(cold.min()) / vs))
    h_m = span_km * 1000.0 / blocks_x if span_km > 0 else _R["beach"]["defaultHM"]
    beach_band = max(_R["beach"]["minBand"], round(_R["beach"]["bandMeters"] / h_m))
    return {
        "vScale": vs,
        "maxY": max_y,
        "baseLandY": base_land_y,
        "effSnowline": eff_snowline,
        "coniferY": conifer_y,
        "climateSnowline": climate_snowline,
        "blocksX": blocks_x,
        "blocksZ": blocks_z,
        "hM": h_m,
        "beachBand": beach_band,
    }


def column_stack(
    surf_y: int, surf_block: int, water_top: int, gx: int, gz: int, seed: int, max_y: int
) -> np.ndarray:
    """Per-column block stack indexed by (y - minY) (mirror of TS columnStack)."""
    o = _R["oreHash"]
    sub_depth = _R["column"]["subDepth"]
    is_soil = surf_block in (_BLK_GRASS, _BLK_SAND, _BLK_PODZOL, _BLK_MOSS, _BLK_COARSE_DIRT)
    sub_block = _BLK_DIRT if is_soil else _BLK_STONE
    out = np.zeros(max_y - MIN_Y + 1, dtype=np.uint8)
    for y in range(MIN_Y, max_y + 1):
        blk = _BLK_AIR
        if surf_y < y <= water_top:
            blk = _BLK_WATER
        if y == surf_y:
            blk = surf_block
        if surf_y - sub_depth <= y < surf_y:
            blk = sub_block
        if 0 <= y < surf_y - sub_depth:
            blk = _BLK_STONE
            h = ore_hash(gx, y, gz, seed)
            if h < o["coalMax"]:
                blk = _BLK_COAL_ORE
            elif y < o["ironYMax"] and o["ironMin"] <= h < o["ironMax"]:
                blk = _BLK_IRON_ORE
        if y < 0 and y < surf_y - sub_depth:
            blk = _BLK_DEEPSLATE
            h = ore_hash(gx, y, gz, seed)
            if y < o["diamondYMax"] and h < o["diamondMax"]:
                blk = _BLK_DIAMOND_ORE
        if y <= MIN_Y + _R["column"]["bedrockOffset"]:
            blk = _BLK_BEDROCK
        out[y - MIN_Y] = blk
    return out


def chunk_fields(
    elev_patch: np.ndarray,
    scalars: dict[str, Any],
    cx: int,
    cz: int,
    seed: int,
    halo: int,
    river_onset: float,
    *,
    temp_patch: np.ndarray | None = None,
    precip_patch: np.ndarray | None = None,
    hydrology_patch: dict[str, np.ndarray] | None = None,
    trees: bool = False,
) -> dict[str, Any]:
    """Chunk fields from a halo patch (mirror of TS chunkFields)."""
    from scipy.ndimage import distance_transform_edt

    cls = _R["classification"]
    ps = SIDE + 2 * halo
    ox = cx * SIDE - halo
    oz = cz * SIDE - halo
    elev_patch = np.asarray(elev_patch, dtype=np.float32)
    vs = scalars["vScale"]
    max_y = scalars["maxY"]
    surf_y = np.rint(SEA + elev_patch / vs).astype(np.int32)
    surf_y = np.clip(surf_y, MIN_Y + 6, max_y - 12)
    surf_y = np.where(elev_patch < 0, np.minimum(surf_y, SEA - 1), surf_y)
    gy, gx = np.gradient(surf_y.astype(np.float32), edge_order=1)
    slope = np.hypot(gx, gy)
    band = fbm_value_noise_2d(ps, ps, seed + _R["noise"]["seedOffsets"]["band"], ox, oz)
    splat = fbm_value_noise_2d(ps, ps, seed + _R["noise"]["seedOffsets"]["splat"], ox, oz)
    forest = fbm_value_noise_2d(ps, ps, seed + _R["noise"]["seedOffsets"]["forest"], ox, oz)
    feathered = surf_y.astype(np.float32) + band * _R["noise"]["feather"]

    surf_block = np.full((ps, ps), _BLK_GRASS, dtype=np.uint8)
    surf_block[(surf_block == _BLK_GRASS) & (splat > cls["mossSplat"])] = _BLK_MOSS
    surf_block[
        (surf_block == _BLK_GRASS) & (splat < cls["coarseSplat"]) & (slope > cls["coarseSlope"])
    ] = _BLK_COARSE_DIRT
    surf_block[feathered >= scalars["coniferY"]] = _BLK_PODZOL
    steep = slope > cls["steepSlope"]
    surf_block[steep] = _BLK_STONE
    surf_block[steep & (splat > cls["andesiteSplat"])] = _BLK_ANDESITE
    surf_block[steep & (splat < cls["cobbleSplat"])] = _BLK_COBBLESTONE
    surf_block[feathered >= scalars["effSnowline"]] = _BLK_SNOW

    water_top = np.full((ps, ps), SEA, dtype=np.int32)
    if hydrology_patch is not None:
        h = hydrology_patch
        hyd = _R["hydrology"]
        lakes = h["lakes"].astype(bool)
        lake_y = np.rint(SEA + h["lakeLevelM"] / vs).astype(np.int32)
        water_top[lakes] = np.maximum(water_top[lakes], lake_y[lakes])
        ratio = np.clip(h["accumulation"] / river_onset, hyd["ratioClip"][0], hyd["ratioClip"][1])
        carve = np.rint(
            np.clip(1.0 + hyd["carveLog2Coef"] * np.log2(ratio), hyd["carveMin"], hyd["carveMax"])
        ).astype(np.int32)
        wet_seasonal = h["channels"].astype(bool) & ~h["perennial"].astype(bool)
        if precip_patch is not None:
            wet_seasonal = wet_seasonal & (np.asarray(precip_patch) >= hyd["seasonalPrecipMin"])
        carrying = h["perennial"].astype(bool) | wet_seasonal
        surf_y = np.where(carrying, np.maximum(surf_y - carve, MIN_Y + 6), surf_y)
        water_top[carrying] = surf_y[carrying] + 1
        surf_block[h["channels"].astype(bool)] = _BLK_GRAVEL
        surf_block[carrying] = _BLK_GRAVEL

    water_present = water_top > surf_y
    band_n = scalars["beachBand"]
    near_water = water_present | (distance_transform_edt(~water_present) <= band_n)
    surf_block[(surf_y <= SEA + cls["beachSandY"]) & near_water] = _BLK_SAND
    surf_block[
        (surf_y <= SEA + cls["beachGravelY"]) & (slope > cls["beachGravelSlope"]) & near_water
    ] = _BLK_GRAVEL

    sl = (slice(halo + 2, halo + 16, 4), slice(halo + 2, halo + 16, 4))
    sy4 = surf_y[sl]
    fy4 = feathered[sl]
    sl4 = slope[sl]
    fn4 = forest[sl]
    nw4 = near_water[sl]
    biome_map = np.full(sy4.shape, 3, dtype=np.uint8)
    biome_map[fn4 > cls["forestNoise"]] = 4
    biome_map[fy4 >= scalars["coniferY"]] = 5
    biome_map[sl4 > cls["steepSlope"]] = 6
    biome_map[fy4 >= scalars["effSnowline"]] = 7
    biome_map[(sy4 <= SEA + cls["beachSandY"]) & nw4] = 2
    biome_map[sy4 < SEA] = 0
    biome_map[sy4 < SEA - cls["deepOceanOffset"]] = 1
    if temp_patch is not None and precip_patch is not None:
        from .mc_world_channels import climate_biome_ids

        t4 = np.asarray(temp_patch, dtype=np.float64)[sl]
        p4 = np.asarray(precip_patch, dtype=np.float64)[sl]
        e4 = elev_patch[sl]
        biome_map = climate_biome_ids(t4, p4, e4, sl4, base_biomes=biome_map)
        if scalars["climateSnowline"] is not None:
            surf_block[feathered >= scalars["climateSnowline"]] = _BLK_SNOW
        full_biome = np.repeat(np.repeat(biome_map, 4, axis=0), 4, axis=1)
        fb_patch = np.zeros((ps, ps), dtype=np.uint8)
        fb_patch[halo : halo + 16, halo : halo + 16] = full_biome[:16, :16]
        land = (elev_patch > 0) & (fb_patch != 6) & (fb_patch != 7)
        surf_block[land & (fb_patch == 8)] = _BLK_SAND
        surf_block[land & (fb_patch == 11)] = _BLK_RED_SAND
        surf_block[land & (fb_patch == 9) & (splat < cls["savannaSplat"])] = _BLK_COARSE_DIRT
        surf_block[land & (fb_patch == 10)] = _BLK_MOSS

    interior = (slice(halo, halo + SIDE), slice(halo, halo + SIDE))
    corners_z = [halo - 1, halo - 1, halo + SIDE, halo + SIDE]
    corners_x = [halo - 1, halo + SIDE, halo - 1, halo + SIDE]
    border = np.concatenate(
        [
            surf_y[halo - 1, halo : halo + SIDE],
            surf_y[halo + SIDE, halo : halo + SIDE],
            surf_y[halo : halo + SIDE, halo - 1],
            surf_y[halo : halo + SIDE, halo + SIDE],
            surf_y[corners_z, corners_x],
        ]
    ).astype(np.int16)
    border_water = np.concatenate(
        [
            water_top[halo - 1, halo : halo + SIDE],
            water_top[halo + SIDE, halo : halo + SIDE],
            water_top[halo : halo + SIDE, halo - 1],
            water_top[halo : halo + SIDE, halo + SIDE],
            water_top[corners_z, corners_x],
        ]
    ).astype(np.int16)
    overlays = (
        vegetation_overlays(
            surf_y,
            np.where(water_present, _BLK_WATER, surf_block),
            slope,
            forest,
            biome_map,
            scalars,
            cx,
            cz,
            seed,
            halo,
            ps,
            precip_patch,
        )
        if trees
        else []
    )
    return {
        "surfY": surf_y[interior].astype(np.int16),
        "surfBlock": surf_block[interior].astype(np.uint8),
        "waterTop": water_top[interior].astype(np.int16),
        "biome4": biome_map.astype(np.uint8).ravel(),
        "border": border,
        "borderWater": border_water,
        "overlays": overlays,
    }


_SALT = {
    "jitterX": 1001,
    "jitterZ": 1002,
    "prob": 1003,
    "trunk": 1004,
    "birch": 1005,
    "ground": 1006,
    "fern": 1007,
}


def vegetation_overlays(
    surf_y: np.ndarray,
    surf_block: np.ndarray,
    slope: np.ndarray,
    forest: np.ndarray,
    biome4: np.ndarray,
    scalars: dict[str, Any],
    cx: int,
    cz: int,
    seed: int,
    halo: int,
    ps: int,
    precip_patch: np.ndarray | None,
) -> list[tuple[int, int, int, int]]:
    """Chunk-local vegetation (mirror of TS vegetationOverlays)."""
    v = _R["vegetation"]
    max_y = scalars["maxY"]
    ox = cx * SIDE - halo
    oz = cz * SIDE - halo
    out: list[tuple[int, int, int, int]] = []

    def put(gx: int, y: int, gz: int, blk: int) -> None:
        lx = gx - cx * SIDE
        lz = gz - cz * SIDE
        if 0 <= lx < SIDE and 0 <= lz < SIDE and MIN_Y < y <= max_y:
            out.append((lx, y, lz, blk))

    def biome_at(gz: int, gx: int) -> int:
        bx = min(3, max(0, (gx - cx * SIDE - 2) // 4))
        bz = min(3, max(0, (gz - cz * SIDE - 2) // 4))
        return int(biome4[bz, bx])

    def int_draw(salt: int, gx: int, gz: int, lo: int, hi: int) -> int:
        return lo + int(hash_draw(seed, salt, gx, gz, 0) * (hi - lo))

    start_z = 3 + math.ceil((oz + v["gridMargin"] - 3) / v["step"]) * v["step"]
    start_x = 3 + math.ceil((ox + v["gridMargin"] - 3) / v["step"]) * v["step"]
    for gz in range(start_z, oz + ps - v["gridMargin"], v["step"]):
        for gx in range(start_x, ox + ps - v["gridMargin"], v["step"]):
            tx = gx + int_draw(_SALT["jitterX"], gx, gz, v["jitter"][0], v["jitter"][1] + 1)
            tz = gz + int_draw(_SALT["jitterZ"], gx, gz, v["jitter"][0], v["jitter"][1] + 1)
            if not (ox <= tx < ox + ps and oz <= tz < oz + ps):
                continue
            pz, px = tz - oz, tx - ox
            sb = int(surf_block[pz, px])
            if sb not in (_BLK_GRASS, _BLK_PODZOL, _BLK_MOSS):
                continue
            if slope[pz, px] > v["slopeMax"]:
                continue
            ty = int(surf_y[pz, px])
            if ty <= SEA + v["tyMinOffset"] or ty >= max_y - v["tyMaxOffset"]:
                continue
            nval = float(forest[pz, px])
            base_prob = v["baseProbPodzol"] if sb == _BLK_PODZOL else v["baseProbOther"]
            prob = max(
                v["probClip"][0], min(v["probClip"][1], base_prob + v["probNoiseCoef"] * nval)
            )
            if precip_patch is not None:
                prob *= min(
                    max(float(precip_patch[pz, px]) / v["precipDiv"], v["precipClip"][0]),
                    v["precipClip"][1],
                )
            if hash_draw(seed, _SALT["prob"], gx, gz, 0) > prob:
                continue
            biome = biome_at(tz, tx)
            if biome == 8:
                h = int_draw(
                    _SALT["trunk"], gx, gz, v["trunk"]["cactus"][0], v["trunk"]["cactus"][1]
                )
                for dy in range(1, h):
                    put(tx, ty + dy, tz, 33)
            elif biome == 9:
                th = int_draw(
                    _SALT["trunk"], gx, gz, v["trunk"]["acacia"][0], v["trunk"]["acacia"][1]
                )
                for dy in range(1, th + 1):
                    put(tx, ty + dy, tz, 30)
                for dz in range(-2, 3):
                    for dx in range(-2, 3):
                        if abs(dx) + abs(dz) <= 3:
                            put(tx + dx, ty + th + 1, tz + dz, 31)
            elif biome == 10:
                th = int_draw(
                    _SALT["trunk"], gx, gz, v["trunk"]["jungle"][0], v["trunk"]["jungle"][1]
                )
                for dy in range(1, th + 1):
                    put(tx, ty + dy, tz, 28)
                for dy in (th - 1, th, th + 1):
                    radius = 2 if dy < th + 1 else 1
                    for dz in range(-radius, radius + 1):
                        for dx in range(-radius, radius + 1):
                            if abs(dx) + abs(dz) <= radius + 1 and not (dx == 0 and dz == 0):
                                put(tx + dx, ty + dy, tz + dz, 29)
            elif sb == _BLK_PODZOL:
                th = int_draw(
                    _SALT["trunk"], gx, gz, v["trunk"]["spruce"][0], v["trunk"]["spruce"][1]
                )
                for dy in range(1, th + 1):
                    put(tx, ty + dy, tz, 12)
                put(tx, ty + th + 1, tz, 13)
                for dy in range(2, th + 1):
                    radius = 2 if dy <= th - 2 else 1
                    for dz in range(-radius, radius + 1):
                        for dx in range(-radius, radius + 1):
                            if dx == 0 and dz == 0:
                                continue
                            if abs(dx) + abs(dz) <= radius + 1:
                                put(tx + dx, ty + dy, tz + dz, 13)
            else:
                is_birch = hash_draw(seed, _SALT["birch"], gx, gz, 0) < v["birchProb"]
                log_blk = 20 if is_birch else 10
                leaf_blk = 21 if is_birch else 11
                rng = v["trunk"]["birch"] if is_birch else v["trunk"]["oak"]
                th = int_draw(_SALT["trunk"], gx, gz, rng[0], rng[1])
                for dy in range(1, th + 1):
                    put(tx, ty + dy, tz, log_blk)
                for dy in (th - 1, th):
                    for dz in range(-2, 3):
                        for dx in range(-2, 3):
                            if dx == 0 and dz == 0:
                                continue
                            if abs(dx) == 2 and abs(dz) == 2:
                                continue
                            put(tx + dx, ty + dy, tz + dz, leaf_blk)
                for dz in range(-1, 2):
                    for dx in range(-1, 2):
                        if abs(dx) + abs(dz) <= 1 or (dx == 0 and dz == 0):
                            put(tx + dx, ty + th + 1, tz + dz, leaf_blk)
    for lz in range(SIDE):
        for lx in range(SIDE):
            gx = cx * SIDE + lx
            gz = cz * SIDE + lz
            pz, px = gz - oz, gx - ox
            sb = int(surf_block[pz, px])
            sy = int(surf_y[pz, px])
            if (
                sb in (_BLK_GRASS, _BLK_MOSS)
                and slope[pz, px] < v["groundSlopeMax"]
                and sy > SEA + v["tyMinOffset"]
            ):
                rv = hash_draw(seed, _SALT["ground"], gx, gz, 0)
                if rv < v["groundCoverPick"]:
                    blk = 22 if rv < v["poppyMax"] else 23 if rv < v["dandelionMax"] else 14
                    put(gx, sy + 1, gz, blk)
            if (
                sb == _BLK_PODZOL
                and slope[pz, px] < v["groundSlopeMax"]
                and sy > SEA + v["tyMinOffset"]
                and hash_draw(seed, _SALT["fern"], gx, gz, 0) < v["fernPick"]
            ):
                put(gx, sy + 1, gz, 24)
    return out


def decode_vxc1(raw: bytes) -> dict[str, Any]:
    """Decode a VXC1 chunk written by ``encode_vxc1`` (numpy reader, format parity)."""
    import struct

    magic, version, lod, flags, cx, cz, count, _reserved = struct.unpack("<IHBBiiHH", raw[:20])
    if magic != 0x31435856:
        raise ValueError("Invalid VXC1 magic")
    if version != _R["format"]["version"]:
        raise ValueError(f"Unsupported VXC1 version {version}")
    cells = SIDE * SIDE
    p = 20
    surf_y = np.frombuffer(raw, dtype="<i2", count=cells, offset=p).copy()
    p += cells * 2
    water_top = np.frombuffer(raw, dtype="<i2", count=cells, offset=p).copy()
    p += cells * 2
    surf_block = np.frombuffer(raw, dtype=np.uint8, count=cells, offset=p).copy()
    p += cells
    biome4 = np.frombuffer(raw, dtype=np.uint8, count=16, offset=p).copy()
    p += 16
    border = np.frombuffer(raw, dtype="<i2", count=68, offset=p).copy()
    p += 68 * 2
    border_water = np.frombuffer(raw, dtype="<i2", count=68, offset=p).copy()
    p += 68 * 2
    # Wire order is (lx, lz, y, blk); internal tuples are (lx, y, lz, blk).
    overlays = []
    for i in range(count):
        lx, lz, y, blk = struct.unpack("<BBhB", raw[p + i * 5 : p + i * 5 + 5])
        overlays.append((lx, y, lz, blk))
    return {
        "surfY": surf_y.reshape(SIDE, SIDE),
        "surfBlock": surf_block.reshape(SIDE, SIDE),
        "waterTop": water_top.reshape(SIDE, SIDE),
        "biome4": biome4,
        "border": border,
        "borderWater": border_water,
        "overlays": overlays,
        "cx": cx,
        "cz": cz,
        "lod": lod,
        "flags": flags,
    }


def encode_overview(chunks: list[bytes]) -> bytes:
    """Overview bundle: count u32 + offset table u32[count] + chunks (mirror of TS)."""
    import struct

    table_bytes = 4 + len(chunks) * 4
    parts = [struct.pack("<I", len(chunks))]
    offset = table_bytes
    for chunk in chunks:
        parts.append(struct.pack("<I", offset))
        offset += len(chunk)
    parts.extend(chunks)
    return b"".join(parts)


def encode_vxc1(fields: dict[str, Any], cx: int, cz: int, lod: int, flags: int) -> bytes:
    """Encode a VXC1 chunk (mirror of TS encodeChunk), little-endian."""
    import struct

    surf_y = np.asarray(fields["surfY"], dtype=np.int16).ravel()
    water_top = np.asarray(fields["waterTop"], dtype=np.int16).ravel()
    surf_block = np.asarray(fields["surfBlock"], dtype=np.uint8).ravel()
    biome4 = np.asarray(fields["biome4"], dtype=np.uint8).ravel()
    border = np.asarray(fields["border"], dtype=np.int16).ravel()
    border_water = np.asarray(fields["borderWater"], dtype=np.int16).ravel()
    overlays = fields["overlays"]
    header = struct.pack(
        "<IHBBiiHH", 0x31435856, _R["format"]["version"], lod, flags, cx, cz, len(overlays), 0
    )
    body = (
        surf_y.tobytes()
        + water_top.tobytes()
        + surf_block.tobytes()
        + biome4.tobytes()
        + border.tobytes()
        + border_water.tobytes()
    )
    ov = b"".join(struct.pack("<BBhB", lx, lz, y, blk) for lx, y, lz, blk in overlays)
    return header + body + ov


def _halo_patch(arr: np.ndarray, cz: int, cx: int, halo: int, stride: int = 1) -> np.ndarray:
    """Sample a (16+2*halo)² patch around chunk (cz,cx), edge-clamped at the window
    border. ``stride`` subsamples the window for LOD levels (chunk-local coordinates
    stay 16-wide; the renderer draws each column ``stride`` blocks wide)."""
    side = SIDE
    ps = side + 2 * halo
    oz = cz * side - halo
    ox = cx * side - halo
    h, w = arr.shape
    rows = np.clip((oz + np.arange(ps)) * stride, 0, h - 1)
    cols = np.clip((ox + np.arange(ps)) * stride, 0, w - 1)
    return arr[rows[:, None], cols[None, :]]


def encode_chunk(
    elev: np.ndarray,
    scalars: dict[str, Any],
    cx: int,
    cz: int,
    *,
    lod: int,
    stride: int,
    halo: int,
    seed: int,
    river_onset: float,
    flags: int,
    trees: bool,
    temp: np.ndarray | None = None,
    precip: np.ndarray | None = None,
    hydrology: dict[str, np.ndarray] | None = None,
) -> bytes:
    """Voxelise and encode one VXC1 chunk from window rasters (server hot path)."""
    elev_patch = _halo_patch(elev, cz, cx, halo, stride)
    temp_patch = _halo_patch(temp, cz, cx, halo, stride) if temp is not None else None
    precip_patch = _halo_patch(precip, cz, cx, halo, stride) if precip is not None else None
    hyd_patch = (
        {k: _halo_patch(v, cz, cx, halo, stride) for k, v in hydrology.items()}
        if hydrology is not None
        else None
    )
    fields = chunk_fields(
        elev_patch,
        scalars,
        cx,
        cz,
        seed,
        halo,
        river_onset,
        temp_patch=temp_patch,
        precip_patch=precip_patch,
        hydrology_patch=hyd_patch,
        trees=trees,
    )
    return encode_vxc1(fields, cx, cz, lod, flags)


def build_lod_overview(
    elev: np.ndarray,
    scalars: dict[str, Any],
    *,
    lod: int,
    chunks_z: int,
    chunks_x: int,
    halo: int,
    seed: int,
    river_onset: float,
    flags: int,
    trees: bool,
    temp: np.ndarray | None = None,
    precip: np.ndarray | None = None,
    hydrology: dict[str, np.ndarray] | None = None,
) -> bytes:
    """Encode every chunk of one LOD level into a single overview bundle (row-major)."""
    stride = 2**lod
    chunks = [
        encode_chunk(
            elev,
            scalars,
            cx,
            cz,
            lod=lod,
            stride=stride,
            halo=halo,
            seed=seed,
            river_onset=river_onset,
            flags=flags,
            trees=trees,
            temp=temp,
            precip=precip,
            hydrology=hydrology,
        )
        for cz in range(chunks_z)
        for cx in range(chunks_x)
    ]
    return encode_overview(chunks)
