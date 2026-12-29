"""Pure-Python Minecraft Java Edition (Anvil 1.18+) world exporter.

Converts a 2D elevation raster (meters) into a playable Minecraft Java save
directory containing ``level.dat`` and ``region/r.<rx>.<rz>.mca`` Anvil region
files (DataVersion 3700, 1.20.4+, auto-upgraded by newer MC releases).

No external NBT or Minecraft libraries are required.
"""

from __future__ import annotations

import gzip
import io
import json
import math
import shutil
import struct
import time
import zlib
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np
from PIL import Image
from scipy.ndimage import binary_dilation, distance_transform_edt, maximum_filter1d

from .channel_thresholds import CHANNEL_Q_M3S
from .channel_width import hydraulic_width_m
from .mc_world_channels import (
    BIOME_BADLANDS,
    BIOME_DESERT,
    BIOME_JUNGLE,
    BIOME_SAVANNA,
    climate_biome_ids,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable
    from pathlib import Path

    from .region_hydrology import RegionHydrology

DATA_VERSION = 3700  # Minecraft Java 1.20.4 (cleanly upgraded by 1.21+ / 26.x DataFixer)
MC_VERSION_SPECS: dict[str, tuple[int, str, bool]] = {
    # version_key -> (data_version, version_name, uses_dimensions_layout)
    "1.20.4": (3700, "1.20.4", False),
    "26.3": (5023, "26.3", True),
}
SEA_LEVEL_Y = 62
MIN_Y = -64
DEFAULT_MAX_Y = 319
TALL_MAX_Y = 1967  # min_y=-64, height=2032 (vanilla datapack limit)
MIN_SECTION_Y = -4

# Keep shared voxel IDs stable. The final two materials are specific to Anvil saves.
_PALETTE: tuple[str, ...] = (
    "minecraft:air",  # 0
    "minecraft:bedrock",  # 1
    "minecraft:deepslate",  # 2
    "minecraft:stone",  # 3
    "minecraft:dirt",  # 4
    "minecraft:grass_block",  # 5
    "minecraft:sand",  # 6
    "minecraft:water",  # 7
    "minecraft:snow_block",  # 8
    "minecraft:gravel",  # 9
    "minecraft:oak_log",  # 10
    "minecraft:oak_leaves",  # 11
    "minecraft:spruce_log",  # 12
    "minecraft:spruce_leaves",  # 13
    "minecraft:short_grass",  # 14
    "minecraft:podzol",  # 15
    "minecraft:andesite",  # 16
    "minecraft:cobblestone",  # 17
    "minecraft:moss_block",  # 18
    "minecraft:coarse_dirt",  # 19
    "minecraft:birch_log",  # 20
    "minecraft:birch_leaves",  # 21
    "minecraft:poppy",  # 22
    "minecraft:dandelion",  # 23
    "minecraft:fern",  # 24
    "minecraft:coal_ore",  # 25
    "minecraft:iron_ore",  # 26
    "minecraft:deepslate_diamond_ore",  # 27
    "minecraft:jungle_log",  # 28
    "minecraft:jungle_leaves",  # 29
    "minecraft:acacia_log",  # 30
    "minecraft:acacia_leaves",  # 31
    "minecraft:red_sand",  # 32
    "minecraft:cactus",  # 33
    "minecraft:clay",  # 34
    "minecraft:barrier",  # 35
)

# Heightmap membership lookups over palette ids: motion-blocking excludes air,
# water and non-solid plants; the ocean floor additionally excludes leaves.
_MOTION_OK = np.ones(len(_PALETTE), dtype=bool)
_MOTION_OK[[0, 7, 14, 22, 23, 24]] = False
_LEAF = np.zeros(len(_PALETTE), dtype=bool)
_LEAF[[11, 13, 21, 29, 31]] = True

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
_BLK_OAK_LOG = 10
_BLK_OAK_LEAVES = 11
_BLK_SPRUCE_LOG = 12
_BLK_SPRUCE_LEAVES = 13
_BLK_SHORT_GRASS = 14
_BLK_PODZOL = 15
_BLK_ANDESITE = 16
_BLK_COBBLESTONE = 17
_BLK_MOSS = 18
_BLK_COARSE_DIRT = 19
_BLK_BIRCH_LOG = 20
_BLK_BIRCH_LEAVES = 21
_BLK_POPPY = 22
_BLK_DANDELION = 23
_BLK_FERN = 24
_BLK_COAL_ORE = 25
_BLK_IRON_ORE = 26
_BLK_DIAMOND_ORE = 27
_BLK_JUNGLE_LOG = 28
_BLK_JUNGLE_LEAVES = 29
_BLK_ACACIA_LOG = 30
_BLK_ACACIA_LEAVES = 31
_BLK_RED_SAND = 32
_BLK_CACTUS = 33
_BLK_CLAY = 34
_BLK_BARRIER = 35

_BIOME_PALETTE: tuple[str, ...] = (
    "minecraft:ocean",  # 0
    "minecraft:deep_ocean",  # 1
    "minecraft:beach",  # 2
    "minecraft:plains",  # 3
    "minecraft:forest",  # 4
    "minecraft:taiga",  # 5
    "minecraft:stony_peaks",  # 6
    "minecraft:snowy_slopes",  # 7
    "minecraft:desert",  # 8
    "minecraft:savanna",  # 9
    "minecraft:jungle",  # 10
    "minecraft:badlands",  # 11
    "minecraft:snowy_plains",  # 12
)

_BIOME_OCEAN = 0
_BIOME_DEEP_OCEAN = 1
_BIOME_BEACH = 2
_BIOME_PLAINS = 3
_BIOME_FOREST = 4
_BIOME_TAIGA = 5
_BIOME_STONY_PEAKS = 6
_BIOME_SNOWY_SLOPES = 7

# NBT tag IDs
_TAG_END = 0
_TAG_BYTE = 1
_TAG_SHORT = 2
_TAG_INT = 3
_TAG_LONG = 4
_TAG_FLOAT = 5
_TAG_DOUBLE = 6
_TAG_BYTE_ARRAY = 7
_TAG_STRING = 8
_TAG_LIST = 9
_TAG_COMPOUND = 10
_TAG_INT_ARRAY = 11
_TAG_LONG_ARRAY = 12


class _NbtWriter:
    """Minimal big-endian NBT binary writer."""

    def __init__(self) -> None:
        self._buf = io.BytesIO()

    def bytes(self) -> bytes:
        return self._buf.getvalue()

    def _write_str(self, s: str) -> None:
        raw = s.encode("utf-8")
        self._buf.write(struct.pack(">H", len(raw)))
        self._buf.write(raw)

    def _header(self, tag: int, name: str | None) -> None:
        if name is not None:
            self._buf.write(struct.pack(">B", tag))
            self._write_str(name)

    def byte(self, name: str | None, val: int) -> None:
        self._header(_TAG_BYTE, name)
        self._buf.write(struct.pack(">b", val))

    def int_(self, name: str | None, val: int) -> None:
        self._header(_TAG_INT, name)
        self._buf.write(struct.pack(">i", val))

    def long_(self, name: str | None, val: int) -> None:
        self._header(_TAG_LONG, name)
        self._buf.write(struct.pack(">q", val))

    def float_(self, name: str | None, val: float) -> None:
        self._header(_TAG_FLOAT, name)
        self._buf.write(struct.pack(">f", val))

    def double(self, name: str | None, val: float) -> None:
        self._header(_TAG_DOUBLE, name)
        self._buf.write(struct.pack(">d", val))

    def string(self, name: str | None, val: str) -> None:
        self._header(_TAG_STRING, name)
        self._write_str(val)

    def long_array(self, name: str | None, vals: list[int] | np.ndarray) -> None:
        self._header(_TAG_LONG_ARRAY, name)
        arr = np.asarray(vals, dtype=">i8")
        self._buf.write(struct.pack(">i", len(arr)))
        self._buf.write(arr.tobytes())

    def begin_compound(self, name: str | None) -> None:
        self._header(_TAG_COMPOUND, name)

    def end_compound(self) -> None:
        self._buf.write(struct.pack(">B", _TAG_END))

    def begin_list(self, name: str | None, elem_tag: int, length: int) -> None:
        self._header(_TAG_LIST, name)
        self._buf.write(struct.pack(">Bi", elem_tag, length))


@dataclass(frozen=True)
class PyramidWater:
    ocean: np.ndarray
    channels: np.ndarray
    perennial: np.ndarray
    lakes: np.ndarray
    lake_level_m: np.ndarray
    discharge_m3s: np.ndarray
    revision: str | None
    requested_tier: str | None
    source_spacing_m: float | None


def channel_ids(
    width: int,
    height: int,
    segments: np.ndarray,
    flow: np.ndarray,
    pitch_m: tuple[float, float],
    widths_m: np.ndarray | None = None,
) -> np.ndarray:
    """Burn metric banks and a face-connected minimum channel. Larger flows win."""
    dx, dz = pitch_m
    widths = hydraulic_width_m(flow) if widths_m is None else widths_m
    if len(widths) != len(segments) or not np.isfinite(widths).all() or np.any(widths < 0):
        raise ValueError("Invalid reach widths")
    labels = np.zeros((height, width), dtype=np.int32)
    # Endpoints are edge coordinates. A clipped point at the far edge belongs
    # to the final cell. Walk grid crossings, resolving corner ties X first.
    ends = np.clip(segments.astype(float), 0, np.nextafter([float(width), float(height)], 0))
    for i in np.argsort(flow, kind="stable"):
        (x, z), (u, v) = ends[i].tolist()
        if (u, v) < (x, z):
            x, z, u, v = u, v, x, z
        label = int(i) + 1
        col, row = int(x), int(z)
        step = 1 if v >= z else -1
        labels[row, col] = label
        while col != int(u) or row != int(v):
            to_x = (col + 1 - x) * abs(v - z)
            to_z = abs(row + (step > 0) - z) * (u - x)
            if row == int(v) or (col != int(u) and to_x <= to_z):
                col += 1
            else:
                row += step
            labels[row, col] = label

        # For wider rivers, include block centres within half the hydraulic
        # width of the finite reach. Account for rectangular block footprints.
        radius = float(widths[i]) / 2
        if 2 * radius <= min(dx, dz):
            continue
        left = max(0, math.floor(x - radius / dx))
        right = min(width, math.ceil(u + radius / dx))
        top = max(0, math.floor(min(z, v) - radius / dz))
        bottom = min(height, math.ceil(max(z, v) + radius / dz))
        rx = (np.arange(left, right) + 0.5 - x) * dx
        rz = (np.arange(top, bottom)[:, None] + 0.5 - z) * dz
        vx, vz = (u - x) * dx, (v - z) * dz
        length2 = vx * vx + vz * vz
        t = np.clip((rx * vx + rz * vz) / length2, 0, 1) if length2 else 0.0
        inside = (rx - t * vx) ** 2 + (rz - t * vz) ** 2 <= radius * radius
        labels[top:bottom, left:right][inside] = label
    return labels


def minecraft_window(
    data: dict[str, Any], width: int, height: int
) -> tuple[np.ndarray, PyramidWater]:
    """Rasterize registered river edges, not entire kilometre-wide source cells, as streams."""
    from .pyramid_view import project_view, river_segments, spacing_m

    raster = project_view(data, width, height)
    segments, flow, regimes = river_segments(data)
    view = data["view"]
    segments[:, :, 0] *= width / view["span_km"]
    segments[:, :, 1] = height * (1 - segments[:, :, 1] / view["span_km_y"])
    ids = channel_ids(
        width,
        height,
        segments,
        flow,
        (1000 * view["span_km"] / width, 1000 * view["span_km_y"] / height),
    )
    channels = (ids > 0) & ~raster["ocean"] & ~raster["lakes"]
    sea = data["sea_level_m"]
    return raster["elevation_m"] - sea, PyramidWater(
        ocean=raster["ocean"],
        channels=channels,
        perennial=channels & np.r_[False, regimes == 0][ids],
        lakes=raster["lakes"],
        lake_level_m=np.where(raster["lakes"], raster["lake_level_m"] - sea, 0),
        discharge_m3s=np.r_[0.0, flow][ids],
        revision=data["parent"],
        requested_tier=data["requested_tier"],
        source_spacing_m=spacing_m(data),
    )


@dataclass(frozen=True)
class MinecraftExportSummary:
    """Summary of an exported Minecraft Java world."""

    save_dir: str
    world_name: str
    blocks_x: int
    blocks_z: int
    chunks_x: int
    chunks_z: int
    regions_written: int
    spawn_xyz: tuple[int, int, int]
    vertical_scale_m_per_block: float
    sea_level_y: int
    max_y: int = DEFAULT_MAX_Y
    outside: str = "void"
    tall_world: bool = False
    trees_placed: int = 0
    mc_version: str = "1.20.4"
    preview_path: str | None = None
    # Machine-readable provenance: the save must be traceable back to the repo state.
    world: str | None = None
    branch: str | None = None
    lat: float | None = None
    lon: float | None = None
    span_km: float | None = None
    span_km_y: float | None = None
    tier: str | None = None
    profile: str | None = None
    conditioning_sha256: str | None = None
    seed: int = 42
    horizontal_m_per_block: float | None = None
    climate_driven_biomes: bool = False
    rivers_cells: int = 0
    lake_cells: int = 0
    terrain_water_revision: str | None = None
    requested_tier: str | None = None
    source_spacing_m: float | None = None


def _pack_palette_indices(
    indices: np.ndarray, palette_len: int, *, min_bits: int = 4
) -> np.ndarray:
    """Pack block (4096) or biome (64) palette indices into MC 1.16+ non-spanning 64-bit longs."""
    bits = max(min_bits, (palette_len - 1).bit_length())
    per_long = 64 // bits
    flat = np.asarray(indices, dtype=np.uint64).ravel()
    n_elems = len(flat)
    n_longs = math.ceil(n_elems / per_long)
    padded = np.zeros(n_longs * per_long, dtype=np.uint64)
    padded[:n_elems] = flat
    reshaped = padded.reshape(n_longs, per_long)
    shifts = np.arange(per_long, dtype=np.uint64) * np.uint64(bits)
    packed_u64 = np.bitwise_or.reduce(reshaped << shifts[None, :], axis=1)
    return np.asarray(packed_u64.view(np.int64), dtype=np.int64)


def _fbm_value_noise_2d(h: int, w: int, *, seed: int = 42) -> np.ndarray:
    """Legacy sequential noise; superseded by voxel_numpy.fbm_value_noise_2d (hash RNG)."""
    from dreamulator.map import voxel_numpy

    return voxel_numpy.fbm_value_noise_2d(h, w, seed)


def _water_seal(ground: np.ndarray, top: np.ndarray, cx: int, cz: int) -> np.ndarray | None:
    """Only the outermost block of a wet cut is sealed, up to the local waterline."""
    rows, cols = ground.shape
    x, z = cx * 16, cz * 16
    if x and z and x + 16 < cols and z + 16 < rows:
        return None
    cap = np.full((16, 16), MIN_Y, dtype=np.int32)

    def strip(land: np.ndarray, water: np.ndarray, start: int) -> np.ndarray:
        # Include neighbours on both sides of a chunk seam, including higher
        # water in the first retained column behind a lower or dry rim.
        span = slice(max(0, start - 1), start + 17)
        wet = np.where(water[:, span] > land[:, span], water[:, span], MIN_Y)
        offset = int(start > 0)
        caps: np.ndarray = maximum_filter1d(wet.max(axis=0), 3)
        return caps[offset : offset + 16]

    for edge, index in ((0, 0), (rows - 16, -1)):
        if z == edge:
            side = slice(0, 2) if index == 0 else slice(-2, None)
            cap[index] = strip(ground[side], top[side], x)
    for edge, index in ((0, 0), (cols - 16, -1)):
        if x == edge:
            side = slice(0, 2) if index == 0 else slice(-2, None)
            cap[:, index] = np.maximum(cap[:, index], strip(ground.T[side], top.T[side], z))
    return cap if np.any(cap > ground[z : z + 16, x : x + 16]) else None


def _encode_chunk_nbt(
    cx: int,
    cz: int,
    surf_y: np.ndarray,
    surface_block_id: np.ndarray,
    biome_4x4: np.ndarray,
    *,
    max_section_y: int,
    data_version: int = DATA_VERSION,
    overlay_blocks: Iterable[tuple[int, int, int, int]] | None = None,
    seed: int = 42,
    water_top_y: np.ndarray | None = None,
    seal: np.ndarray | None = None,
    extra_solids: tuple[str, ...] = (),
) -> bytes:
    """Encode a single 16x16 chunk (Y = MIN_Y..max_y) as uncompressed NBT bytes.

    ``water_top_y`` (16x16 block Y) is the per-column water surface from the
    repository hydrology channel: sea level, lake spill level, or river bed+1.
    """
    palette = _PALETTE + extra_solids
    motion_ok, leaf = _MOTION_OK, _LEAF
    if extra_solids:
        motion_ok = np.pad(motion_ok, (0, len(extra_solids)), constant_values=True)
        leaf = np.pad(leaf, (0, len(extra_solids)))
    w = _NbtWriter()
    w.begin_compound("")
    w.int_("DataVersion", data_version)
    w.int_("xPos", cx)
    w.int_("yPos", MIN_SECTION_Y)
    w.int_("zPos", cz)
    w.string("Status", "minecraft:full")
    w.long_("LastUpdate", 0)
    w.long_("InhabitedTime", 0)
    # No stored light arrays: claim light-uncorrect so vanilla's light engine
    # propagates sky/block light on load. Claiming isLightOn=1 without light
    # data renders whole chunks black (missing sky light reads as zero).
    w.byte("isLightOn", 0)

    # Group overlay blocks by section Y for fast lookup
    sec_overlays: dict[int, list[tuple[int, int, int, int]]] = {}
    max_overlay_y = SEA_LEVEL_Y
    if overlay_blocks:
        for lx, y, lz, blk in overlay_blocks:
            sec_y = y >> 4
            if MIN_SECTION_Y <= sec_y <= max_section_y:
                sec_overlays.setdefault(sec_y, []).append((lx, y & 15, lz, blk))
                if y > max_overlay_y:
                    max_overlay_y = y

    # Precompute 4x4x4 biome palette data for this chunk
    unique_biomes = np.unique(biome_4x4)
    single_biome = len(unique_biomes) == 1
    if not single_biome:
        biome_vol = np.broadcast_to(biome_4x4[None, :, :], (4, 4, 4)).copy()
        biome_packed = _pack_palette_indices(biome_vol, len(_BIOME_PALETTE), min_bits=1)

    n_sections = max_section_y - MIN_SECTION_Y + 1
    w.begin_list("sections", _TAG_COMPOUND, n_sections)
    # Heightmap columns (block Y of the topmost qualifying block, MIN_Y-1 = empty).
    hm_surface = np.full((16, 16), MIN_Y - 1, dtype=np.int32)
    hm_motion = np.full((16, 16), MIN_Y - 1, dtype=np.int32)
    hm_floor = np.full((16, 16), MIN_Y - 1, dtype=np.int32)
    sy = surf_y.astype(np.int32)  # shape (16, 16) indexed [z, x]
    sb = surface_block_id.astype(np.uint8)  # shape (16, 16) indexed [z, x]
    max_sy = int(
        max(
            int(sy.max()),
            SEA_LEVEL_Y,
            max_overlay_y,
            int(seal.max()) if seal is not None else MIN_Y,
            int(water_top_y.max()) if water_top_y is not None else SEA_LEVEL_Y,
        )
    )

    # Deterministic spatial hash coordinates for sparse underground ores
    gx = (cx * 16 + np.arange(16, dtype=np.int32))[None, None, :]
    gz = (cz * 16 + np.arange(16, dtype=np.int32))[None, :, None]

    for sec_y in range(MIN_SECTION_Y, max_section_y + 1):
        y0 = sec_y * 16
        w.byte("Y", sec_y)
        w.begin_compound("block_states")
        if y0 > max_sy:
            w.begin_list("palette", _TAG_COMPOUND, 1)
            w.string("Name", "minecraft:air")
            w.end_compound()
        else:
            ys = np.arange(y0, y0 + 16, dtype=np.int32)[:, None, None]  # (16, 1, 1)
            sy3 = sy[None, :, :]  # (1, 16, 16)
            sb3 = sb[None, :, :]

            blocks = np.zeros((16, 16, 16), dtype=np.uint8)
            # Water above submerged terrain up to the per-column water surface
            top3 = (
                water_top_y[None, :, :]
                if water_top_y is not None
                else np.full((1, 16, 16), SEA_LEVEL_Y, dtype=np.int32)
            )
            blocks[(ys > sy3) & (ys <= top3)] = _BLK_WATER
            # Surface block
            blocks = np.where(ys == sy3, sb3, blocks).astype(np.uint8)
            # Subsurface dirt (3 blocks below soil/sand) or stone
            sub = (ys < sy3) & (ys >= sy3 - 3)
            is_soil = (
                (sb3 == _BLK_GRASS)
                | (sb3 == _BLK_SAND)
                | (sb3 == _BLK_PODZOL)
                | (sb3 == _BLK_MOSS)
                | (sb3 == _BLK_COARSE_DIRT)
            )
            sub_block = np.where(is_soil, np.uint8(_BLK_DIRT), np.uint8(_BLK_STONE))
            blocks = np.where(sub, sub_block, blocks).astype(np.uint8)
            # Deep stone & deepslate
            deep_stone = (ys < sy3 - 3) & (ys >= 0)
            deep_slate = (ys < sy3 - 3) & (ys < 0)
            blocks[deep_stone] = _BLK_STONE
            blocks[deep_slate] = _BLK_DEEPSLATE

            # Sparse underground ores via fast integer hash
            if np.any(deep_stone) or np.any(deep_slate):
                seed_mix = np.int64((seed * 2654435761) & 0xFFFFFFFF)
                h_val = ((gx * 73856093) ^ (ys * 19349663) ^ (gz * 83492791) ^ seed_mix) & 0xFFFF
                blocks[deep_stone & (h_val < 380)] = _BLK_COAL_ORE
                blocks[deep_stone & (ys < 48) & (h_val >= 380) & (h_val < 620)] = _BLK_IRON_ORE
                blocks[deep_slate & (ys < -16) & (h_val < 95)] = _BLK_DIAMOND_ORE

            # Bedrock floor
            blocks[ys[:, 0, 0] <= MIN_Y + 2, :, :] = _BLK_BEDROCK

            # Apply vegetation/tree overlays in this section
            for lx, ly, lz, blk in sec_overlays.get(sec_y, ()):
                if blocks[ly, lz, lx] == _BLK_AIR:
                    blocks[ly, lz, lx] = blk

            # Keep fluids inside even after a neighbour update in an adjacent void chunk.
            if seal is not None:
                blocks[(ys > sy3) & (ys <= seal[None, :, :])] = _BLK_BARRIER

            # Track heightmap tops: surface = any non-air, motion = blocks motion
            # (no water/plants), ocean floor = motion minus leaves.
            solid = blocks != _BLK_AIR
            motion = motion_ok[blocks]
            floor = motion & ~leaf[blocks]
            for hm, mask in ((hm_surface, solid), (hm_motion, motion), (hm_floor, floor)):
                hit = mask.any(axis=0)
                top = y0 + (15 - np.argmax(mask[::-1], axis=0))
                np.maximum(hm, np.where(hit, top, hm), out=hm)

            w.begin_list("palette", _TAG_COMPOUND, len(palette))
            for pname in palette:
                w.string("Name", pname)
                w.end_compound()
            w.long_array("data", _pack_palette_indices(blocks, len(palette)))
        w.end_compound()  # block_states

        # Biomes: real 4x4x4 biome palette
        w.begin_compound("biomes")
        if single_biome:
            w.begin_list("palette", _TAG_STRING, 1)
            w.string(None, _BIOME_PALETTE[int(unique_biomes[0])])
        else:
            w.begin_list("palette", _TAG_STRING, len(_BIOME_PALETTE))
            for bname in _BIOME_PALETTE:
                w.string(None, bname)
            w.long_array("data", biome_packed)
        w.end_compound()  # biomes

        w.end_compound()  # section

    # Heightmaps: packed 9/11-bit columns (x + 16*z order), value = y - MIN_Y + 1.
    world_height = (max_section_y + 1) * 16 - MIN_Y
    bits = world_height.bit_length()
    w.begin_compound("Heightmaps")
    for tag, hm in (
        ("MOTION_BLOCKING", hm_motion),
        ("WORLD_SURFACE", hm_surface),
        ("OCEAN_FLOOR", hm_floor),
    ):
        vals = np.where(hm >= MIN_Y, hm - MIN_Y + 1, 0).astype(np.uint64)
        w.long_array(tag, _pack_palette_indices(vals, 1 << bits, min_bits=bits))
    w.end_compound()  # Heightmaps

    w.begin_list("block_entities", _TAG_COMPOUND, 0)
    w.end_compound()  # root
    return w.bytes()


def _write_region_file(
    path: Path, chunks: dict[tuple[int, int], bytes] | Iterable[tuple[tuple[int, int], bytes]]
) -> None:
    """Write a standard 4 KiB-aligned Minecraft Anvil .mca region file."""
    locations = bytearray(4096)
    timestamps = bytearray(4096)
    body = bytearray()
    sector_offset = 2  # sectors 0 and 1 are the location & timestamp headers
    now = int(time.time())

    for (local_x, local_z), nbt_bytes in chunks.items() if isinstance(chunks, dict) else chunks:
        compressed = zlib.compress(nbt_bytes, level=6)
        payload = struct.pack(">IB", len(compressed) + 1, 2) + compressed  # 2 = zlib
        sectors = math.ceil(len(payload) / 4096)
        if sectors > 255:
            # The 1-byte sector count cannot address >1 MiB chunks; truncating
            # silently would corrupt the save. Fail loudly instead (external
            # .mcc overflow chunks are a future option).
            raise ValueError(
                f"chunk ({local_x},{local_z}) needs {sectors} sectors (>255); "
                "reduce world height or split the export window"
            )
        padded = payload + bytes(sectors * 4096 - len(payload))
        body.extend(padded)

        idx = 4 * ((local_x & 31) + (local_z & 31) * 32)
        locations[idx : idx + 3] = sector_offset.to_bytes(3, "big")
        locations[idx + 3] = sectors
        struct.pack_into(">I", timestamps, idx, now)
        sector_offset += sectors

    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as f:
        f.write(locations)
        f.write(timestamps)
        f.write(body)


def _write_tall_datapack(save_dir: Path) -> None:
    """Write a vanilla datapack expanding overworld height to Y=-64..1967 (2032 blocks)."""
    pack_root = save_dir / "datapacks" / "dreamulator_tall"
    dim_dir = pack_root / "data" / "minecraft" / "dimension_type"
    dim_dir.mkdir(parents=True, exist_ok=True)

    mcmeta = {
        "pack": {
            "pack_format": 26,
            "supported_formats": {"min_inclusive": 15, "max_inclusive": 99},
            "description": "Dreamulator Tall World (Y=-64..1967, 2032 blocks)",
        }
    }
    (pack_root / "pack.mcmeta").write_text(json.dumps(mcmeta, indent=2), encoding="utf-8")

    overworld_dim = {
        "ultrawarm": False,
        "natural": True,
        "piglin_safe": False,
        "respawn_anchor_works": False,
        "bed_works": True,
        "has_raids": True,
        "has_skylight": True,
        "has_ceiling": False,
        "coordinate_scale": 1.0,
        "ambient_light": 0.0,
        "logical_height": 2032,
        "effects": "minecraft:overworld",
        "infiniburn": "#minecraft:infiniburn_overworld",
        "min_y": MIN_Y,
        "height": 2032,
        "monster_spawn_light_level": {
            "type": "minecraft:uniform",
            "value": {"min_inclusive": 0, "max_inclusive": 7},
        },
        "monster_spawn_block_light_limit": 0,
    }
    (dim_dir / "overworld.json").write_text(json.dumps(overworld_dim, indent=2), encoding="utf-8")


def _write_level_dat(
    path: Path,
    world_name: str,
    spawn_xyz: tuple[int, int, int],
    *,
    tall_world: bool = False,
    data_version: int = DATA_VERSION,
    version_name: str = "1.20.4",
    exact_spawn: bool = False,
) -> None:
    """Write gzip-compressed level.dat in Creative Peaceful mode at spawn_xyz."""
    sx, sy, sz = spawn_xyz
    w = _NbtWriter()
    w.begin_compound("")
    w.begin_compound("Data")
    w.int_("DataVersion", data_version)
    w.int_("version", 19133)
    w.string("LevelName", world_name)
    w.int_("GameType", 1)  # Creative
    w.byte("allowCommands", 1)
    w.byte("Difficulty", 0)  # Peaceful
    w.byte("initialized", 1)
    w.int_("SpawnX", sx)
    w.int_("SpawnY", sy)
    w.int_("SpawnZ", sz)
    if exact_spawn:
        # Urban street spawns must not scatter onto a nearby roof or into a canal.
        w.begin_compound("GameRules")
        w.string("spawnRadius", "0")
        w.end_compound()
    w.begin_compound("DragonFight")
    w.end_compound()
    w.long_("LastPlayed", int(time.time() * 1000))
    w.long_("Time", 6000)
    w.long_("DayTime", 6000)
    w.begin_compound("Version")
    w.int_("Id", data_version)
    w.string("Name", version_name)
    w.byte("Snapshot", 0)
    w.end_compound()

    # DataPacks (required by MC 1.19+ world loader)
    enabled_packs = ["vanilla", "file/dreamulator_tall"] if tall_world else ["vanilla"]
    w.begin_compound("DataPacks")
    w.begin_list("Enabled", _TAG_STRING, len(enabled_packs))
    for pack_id in enabled_packs:
        w.string(None, pack_id)
    w.begin_list("Disabled", _TAG_STRING, 0)
    w.end_compound()

    # No features, structures or void start platform outside the supplied chunks.
    w.begin_compound("WorldGenSettings")
    w.byte("bonus_chest", 0)
    w.byte("generate_features", 0)
    w.long_("seed", 42)
    w.begin_compound("dimensions")
    w.begin_compound("minecraft:overworld")
    w.string("type", "minecraft:overworld")
    w.begin_compound("generator")
    w.string("type", "minecraft:flat")
    w.begin_compound("settings")
    w.string("biome", "minecraft:the_void")
    w.byte("features", 0)
    w.byte("lakes", 0)
    w.begin_list("structure_overrides", _TAG_STRING, 0)
    w.begin_list("layers", _TAG_COMPOUND, 1)
    w.string("block", "minecraft:air")
    w.int_("height", 1)
    w.end_compound()
    w.end_compound()  # settings
    w.end_compound()  # generator
    w.end_compound()  # minecraft:overworld
    w.end_compound()  # dimensions
    w.end_compound()  # WorldGenSettings

    w.end_compound()  # Data
    w.end_compound()  # root

    with gzip.open(path, "wb") as gz:
        gz.write(w.bytes())


def _generate_vegetation_overlays(
    surf_y: np.ndarray,
    surf_block: np.ndarray,
    slope: np.ndarray,
    forest_noise: np.ndarray,
    *,
    max_y: int,
    seed: int = 42,
    biome_ids: np.ndarray | None = None,
    precip_mm: np.ndarray | None = None,
) -> tuple[dict[tuple[int, int], list[tuple[int, int, int, int]]], int]:
    """Generate clumped trees, wildflowers, ferns, and grass by chunk.

    Species follow the biome (jungle/acacia/cactus/spruce/oak-birch); density is
    modulated by precipitation as an NPP proxy when the engine channel is given.
    """
    blocks_z, blocks_x = surf_y.shape
    rng = np.random.default_rng(seed)
    overlays: dict[tuple[int, int], list[tuple[int, int, int, int]]] = {}
    trees_placed = 0

    def _put(x: int, y: int, z: int, blk: int) -> None:
        if 0 <= x < blocks_x and 0 <= z < blocks_z and MIN_Y < y <= max_y:
            overlays.setdefault((x >> 4, z >> 4), []).append((x & 15, y, z & 15, blk))

    # Jittered 7x7 grid with noise-modulated forest density (creates natural glades & groves)
    step = 7
    for gz in range(3, blocks_z - 3, step):
        for gx in range(3, blocks_x - 3, step):
            tx = int(gx + rng.integers(-2, 3))
            tz = int(gz + rng.integers(-2, 3))
            if not (2 <= tx < blocks_x - 2 and 2 <= tz < blocks_z - 2):
                continue
            sb = int(surf_block[tz, tx])
            if sb not in (_BLK_GRASS, _BLK_PODZOL, _BLK_MOSS):
                continue
            if float(slope[tz, tx]) > 1.6:
                continue
            ty = int(surf_y[tz, tx])
            if ty <= SEA_LEVEL_Y + 2 or ty >= max_y - 10:
                continue
            # Noise-driven forest clustering: glades where forest_noise < -0.25
            nval = float(forest_noise[tz, tx])
            base_prob = 0.65 if sb == _BLK_PODZOL else 0.50
            prob = max(0.05, min(0.88, base_prob + 0.45 * nval))
            if precip_mm is not None:
                prob *= float(np.clip(precip_mm[tz, tx] / 800.0, 0.25, 1.3))
            if float(rng.random()) > prob:
                continue

            trees_placed += 1
            biome = int(biome_ids[tz, tx]) if biome_ids is not None else -1
            if biome == BIOME_DESERT:
                # Cactus: 1-3 block column, no leaves
                for dy in range(1, int(rng.integers(2, 4))):
                    _put(tx, ty + dy, tz, _BLK_CACTUS)
            elif biome == BIOME_SAVANNA:
                # Acacia: short trunk + flat umbrella crown
                trunk_h = int(rng.integers(4, 6))
                for dy in range(1, trunk_h + 1):
                    _put(tx, ty + dy, tz, _BLK_ACACIA_LOG)
                for dz in range(-2, 3):
                    for dx in range(-2, 3):
                        if abs(dx) + abs(dz) <= 3:
                            _put(tx + dx, ty + trunk_h + 1, tz + dz, _BLK_ACACIA_LEAVES)
            elif biome == BIOME_JUNGLE:
                # Jungle: tall trunk + broad crown
                trunk_h = int(rng.integers(7, 11))
                for dy in range(1, trunk_h + 1):
                    _put(tx, ty + dy, tz, _BLK_JUNGLE_LOG)
                for dy in (trunk_h - 1, trunk_h, trunk_h + 1):
                    radius = 2 if dy < trunk_h + 1 else 1
                    for dz in range(-radius, radius + 1):
                        for dx in range(-radius, radius + 1):
                            if abs(dx) + abs(dz) <= radius + 1 and not (dx == 0 and dz == 0):
                                _put(tx + dx, ty + dy, tz + dz, _BLK_JUNGLE_LEAVES)
            elif sb == _BLK_PODZOL:
                # Spruce tree: 5-8 block trunk + conical leaves
                trunk_h = int(rng.integers(5, 9))
                for dy in range(1, trunk_h + 1):
                    _put(tx, ty + dy, tz, _BLK_SPRUCE_LOG)
                _put(tx, ty + trunk_h + 1, tz, _BLK_SPRUCE_LEAVES)
                for dy in range(2, trunk_h + 1):
                    radius = 2 if dy <= trunk_h - 2 else 1
                    for dz in range(-radius, radius + 1):
                        for dx in range(-radius, radius + 1):
                            if dx == 0 and dz == 0:
                                continue
                            if abs(dx) + abs(dz) <= radius + 1:
                                _put(tx + dx, ty + dy, tz + dz, _BLK_SPRUCE_LEAVES)
            else:
                # Mix oak (~72%) and birch (~28%) in temperate forests
                is_birch = float(rng.random()) < 0.28
                log_blk = _BLK_BIRCH_LOG if is_birch else _BLK_OAK_LOG
                leaf_blk = _BLK_BIRCH_LEAVES if is_birch else _BLK_OAK_LEAVES
                trunk_h = int(rng.integers(5, 7) if is_birch else rng.integers(4, 6))
                for dy in range(1, trunk_h + 1):
                    _put(tx, ty + dy, tz, log_blk)
                for dy in (trunk_h - 1, trunk_h):
                    for dz in range(-2, 3):
                        for dx in range(-2, 3):
                            if dx == 0 and dz == 0:
                                continue
                            if abs(dx) == 2 and abs(dz) == 2:
                                continue
                            _put(tx + dx, ty + dy, tz + dz, leaf_blk)
                for dz in range(-1, 2):
                    for dx in range(-1, 2):
                        if abs(dx) + abs(dz) <= 1 or (dx == 0 and dz == 0):
                            _put(tx + dx, ty + trunk_h + 1, tz + dz, leaf_blk)

    # Ground cover: short_grass + wildflowers on grass/moss, ferns on podzol
    grass_mask = (
        ((surf_block == _BLK_GRASS) | (surf_block == _BLK_MOSS))
        & (slope < 0.9)
        & (surf_y > SEA_LEVEL_Y + 2)
    )
    gz_idx, gx_idx = np.nonzero(grass_mask)
    if len(gx_idx) > 0:
        r = rng.random(len(gx_idx))
        pick = r < 0.10
        for x_val, z_val, rv in zip(gx_idx[pick], gz_idx[pick], r[pick], strict=False):
            x_i, z_i = int(x_val), int(z_val)
            if rv < 0.008:
                blk = _BLK_POPPY
            elif rv < 0.016:
                blk = _BLK_DANDELION
            else:
                blk = _BLK_SHORT_GRASS
            _put(x_i, int(surf_y[z_i, x_i]) + 1, z_i, blk)

    podzol_mask = (surf_block == _BLK_PODZOL) & (slope < 0.9) & (surf_y > SEA_LEVEL_Y + 2)
    pz_idx, px_idx = np.nonzero(podzol_mask)
    if len(px_idx) > 0:
        pick = rng.random(len(px_idx)) < 0.07
        for x_val, z_val in zip(px_idx[pick], pz_idx[pick], strict=False):
            x_i, z_i = int(x_val), int(z_val)
            _put(x_i, int(surf_y[z_i, x_i]) + 1, z_i, _BLK_FERN)

    return overlays, trees_placed


def _vegetation_hash(
    surf_y: np.ndarray,
    surf_block: np.ndarray,
    slope: np.ndarray,
    forest: np.ndarray,
    full_biome: np.ndarray,
    max_y: int,
    seed: int,
    precip_mm: np.ndarray | None,
) -> tuple[dict[tuple[int, int], list[tuple[int, int, int, int]]], int]:
    """Whole-window vegetation via the shared voxel core's chunk-local hash RNG.

    Replaces the legacy sequential generator: each chunk's overlays come from
    `voxel_numpy.vegetation_overlays` on a halo patch, so positions are chunk-local
    and identical to the browser. Species/density/rules are unchanged.
    """
    from dreamulator.map import voxel_numpy

    blocks_z, blocks_x = surf_y.shape
    halo = 6
    ps = 16 + 2 * halo
    sy_p = np.pad(surf_y, halo, mode="edge")
    sb_p = np.pad(surf_block, halo, mode="edge")
    sl_p = np.pad(slope, halo, mode="edge")
    fn_p = np.pad(forest, halo, mode="edge")
    pr_p = np.pad(precip_mm, halo, mode="edge") if precip_mm is not None else None
    scalars = {"maxY": max_y}
    overlays: dict[tuple[int, int], list[tuple[int, int, int, int]]] = {}
    trees_placed = 0
    for cz in range(blocks_z // 16):
        for cx in range(blocks_x // 16):
            z0, x0 = cz * 16, cx * 16
            biome4 = full_biome[z0 + 2 : z0 + 16 : 4, x0 + 2 : x0 + 16 : 4]
            pr_patch = pr_p[z0 : z0 + ps, x0 : x0 + ps] if pr_p is not None else None
            ov = voxel_numpy.vegetation_overlays(
                sy_p[z0 : z0 + ps, x0 : x0 + ps],
                sb_p[z0 : z0 + ps, x0 : x0 + ps],
                sl_p[z0 : z0 + ps, x0 : x0 + ps],
                fn_p[z0 : z0 + ps, x0 : x0 + ps],
                biome4,
                scalars,
                cx,
                cz,
                seed,
                halo,
                ps,
                pr_patch,
            )
            if ov:
                overlays[(cx, cz)] = ov
                trees_placed += sum(1 for _, _, _, blk in ov if blk in (10, 12, 20, 28, 30, 33))
    return overlays, trees_placed


def _write_preview_png(
    path: Path,
    surf_y: np.ndarray,
    surf_block: np.ndarray,
    overlays: dict[tuple[int, int], list[tuple[int, int, int, int]]],
    water_top_y: np.ndarray | None = None,
) -> None:
    """Render a top-down shaded Minecraft terrain overview as ``preview.png``."""
    h, w = surf_y.shape
    color_lut = np.array(
        [
            [0, 0, 0],  # 0 air
            [50, 50, 50],  # 1 bedrock
            [80, 80, 85],  # 2 deepslate
            [126, 126, 128],  # 3 stone
            [134, 96, 67],  # 4 dirt
            [109, 158, 72],  # 5 grass_block
            [219, 207, 163],  # 6 sand
            [45, 95, 168],  # 7 water
            [242, 246, 250],  # 8 snow_block
            [138, 134, 130],  # 9 gravel
            [102, 76, 46],  # 10 oak_log
            [62, 118, 46],  # 11 oak_leaves
            [74, 56, 36],  # 12 spruce_log
            [44, 82, 54],  # 13 spruce_leaves
            [102, 152, 66],  # 14 short_grass
            [102, 112, 68],  # 15 podzol
            [142, 142, 146],  # 16 andesite
            [114, 114, 118],  # 17 cobblestone
            [95, 136, 58],  # 18 moss_block
            [124, 94, 68],  # 19 coarse_dirt
            [212, 208, 198],  # 20 birch_log
            [110, 156, 78],  # 21 birch_leaves
            [210, 58, 52],  # 22 poppy
            [235, 208, 60],  # 23 dandelion
            [76, 122, 62],  # 24 fern
            [92, 92, 96],  # 25 coal_ore
            [140, 124, 112],  # 26 iron_ore
            [70, 170, 175],  # 27 deepslate_diamond_ore
            [86, 62, 38],  # 28 jungle_log
            [58, 122, 46],  # 29 jungle_leaves
            [108, 82, 52],  # 30 acacia_log
            [122, 142, 62],  # 31 acacia_leaves
            [168, 86, 42],  # 32 red_sand
            [62, 122, 62],  # 33 cactus
            [160, 166, 179],  # 34 clay
        ],
        dtype=np.float32,
    )

    top_block = surf_block.copy()
    top_y = surf_y.copy()
    # Water covers submerged seafloor plus repository-channel lakes/rivers
    submerged = surf_y < SEA_LEVEL_Y
    if water_top_y is not None:
        submerged = water_top_y > surf_y
        top_y[submerged] = water_top_y[submerged]
    else:
        top_y[submerged] = SEA_LEVEL_Y
    top_block[submerged] = _BLK_WATER

    # Paint highest overlay block (tree canopies) on top
    for (cx, cz), items in overlays.items():
        x0, z0 = cx * 16, cz * 16
        for lx, y, lz, blk in items:
            gx, gz = x0 + lx, z0 + lz
            if 0 <= gx < w and 0 <= gz < h and y > top_y[gz, gx]:
                top_y[gz, gx] = y
                top_block[gz, gx] = blk

    rgb = color_lut[top_block]
    # Depth tint for water
    if np.any(submerged):
        top = water_top_y[submerged] if water_top_y is not None else SEA_LEVEL_Y
        depth = np.clip((top - surf_y[submerged]).astype(np.float32) / 40.0, 0.0, 1.0)
        rgb[submerged, 0] *= 1.0 - 0.55 * depth
        rgb[submerged, 1] *= 1.0 - 0.45 * depth
        rgb[submerged, 2] *= 1.0 - 0.25 * depth

    # NW directional hillshade
    grad_y, grad_x = np.gradient(top_y.astype(np.float32))
    nx, ny, nz = -grad_x * 0.6, -grad_y * 0.6, np.ones_like(grad_x)
    inv_norm = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz)
    # Light from NW (az=315°, alt=45°)
    shade = np.clip((nx * (-0.5) + ny * (-0.5) + nz * 0.7071) * inv_norm, 0.35, 1.15)
    rgb = np.clip(rgb * shade[:, :, None], 0.0, 255.0).astype(np.uint8)
    Image.fromarray(rgb, mode="RGB").save(path)


def _shore_materials(
    elev: np.ndarray,
    ocean: np.ndarray,
    pitch_m: tuple[float, float],
    temp_c: np.ndarray | None,
    hydrology: RegionHydrology | PyramidWater | None,
) -> np.ndarray:
    """Anvil surface overrides in physical coordinates. Zero leaves the land cover intact.

    Empirical cartographic classes, not sediment transport. Heights and depths
    refer to the source sea level, never to exaggerated or rounded block Y.
    """
    dx, dz = pitch_m
    out = np.zeros_like(elev, dtype=np.uint8)
    if not ocean.any() and hydrology is None:
        return out
    gy, gx = np.gradient(elev, dz, dx)
    grade = np.hypot(gx, gy)
    inland = np.zeros_like(ocean)
    if hydrology is not None:
        inland = hydrology.lakes | hydrology.channels
        # Freshwater banks keep their vegetation on level ground. Dry channels
        # remain visible even if the surrounding climate selects jungle moss.
        out[inland] = _BLK_GRAVEL
        out[hydrology.lakes & (grade < 0.05)] = _BLK_CLAY
        bank = binary_dilation(inland) & ~ocean & ~inland
        out[bank & (grade >= 0.05)] = _BLK_GRAVEL
        out[bank & (grade >= 0.15)] = _BLK_STONE
    if not ocean.any():
        return out

    contact = binary_dilation(ocean) & ~ocean
    land = ~ocean & ~inland
    coast = contact & land
    # Do not inflate the band to several large blocks when zoomed out.
    if min(dx, dz) < 300:
        distance = distance_transform_edt(~ocean, sampling=(dz, dx))
        coast |= land & (distance <= 300) & (elev <= 10)

    deep = ocean & (elev < -20)
    rock = (grade >= 0.15) | (coast & (elev > 10))
    shingle = (grade >= 0.05) | binary_dilation(deep)
    if temp_c is not None:
        shingle |= temp_c <= 0
    out[ocean | coast] = _BLK_SAND
    out[deep | ((ocean | coast) & shingle)] = _BLK_GRAVEL
    out[(ocean | coast) & rock] = _BLK_STONE

    if isinstance(hydrology, PyramidWater):
        mouth = contact & hydrology.channels & (hydrology.discharge_m3s >= CHANNEL_Q_M3S)
        if mouth.any():
            plume = binary_dilation(mouth)
            out[plume & (coast | ocean | mouth) & ~deep & ~rock & ~shingle] = _BLK_CLAY
    return out


def export_elevation_to_minecraft(
    elevation_m: np.ndarray,
    save_dir: Path,
    *,
    world_name: str = "Dreamulator Region",
    vertical_scale_m_per_block: float | None = None,
    max_exaggeration: float = 2.0,
    real_scale: bool = False,
    tall_world: bool = False,
    trees: bool = True,
    snowline_y: int | None = None,
    seed: int = 42,
    clean: bool = True,
    mc_version: str = "1.20.4",
    write_preview: bool = True,
    temp_c: np.ndarray | None = None,
    precip_mm: np.ndarray | None = None,
    world: str | None = None,
    branch: str | None = None,
    lat: float | None = None,
    lon: float | None = None,
    span_km: float | None = None,
    span_km_y: float | None = None,
    tier: str | None = None,
    profile: str | None = None,
    conditioning_sha256: str | None = None,
    hydrology: RegionHydrology | PyramidWater | None = None,
    on_rows: Callable[[int, int], None] | None = None,
) -> MinecraftExportSummary:
    """Export a 2D elevation raster ``(H, W)`` in meters to a playable MC Java save.

    When ``temp_c``/``precip_mm`` (engine conditioning, same shape as the raster)
    are given, biomes and snowline follow the climate instead of elevation bands;
    the supplied water product controls the inland rivers and lakes.
    """
    if mc_version not in MC_VERSION_SPECS:
        supported = ", ".join(sorted(MC_VERSION_SPECS))
        raise ValueError(f"Unsupported mc_version {mc_version!r} (supported: {supported})")
    data_version, version_name, uses_dimensions_layout = MC_VERSION_SPECS[mc_version]

    elev = np.asarray(elevation_m, dtype=np.float32)
    h_raw, w_raw = elev.shape
    chunks_z = max(1, h_raw // 16)
    chunks_x = max(1, w_raw // 16)
    blocks_z = chunks_z * 16
    blocks_x = chunks_x * 16
    elev = elev[:blocks_z, :blocks_x]

    max_elev = float(max(float(elev.max()), 100.0))
    if real_scale:
        v_scale = 1.0
        use_tall = tall_world or (SEA_LEVEL_Y + max_elev > DEFAULT_MAX_Y - 12)
    else:
        use_tall = tall_world
        target_span = 1400.0 if use_tall else 220.0
        if vertical_scale_m_per_block is not None and vertical_scale_m_per_block > 0:
            v_scale = float(vertical_scale_m_per_block)
        else:
            v_scale = max(1.0, max_elev / target_span)
            if span_km is not None and max_exaggeration > 0:
                # Cap vertical exaggeration (horizontal/vertical): auto-fit alone
                # reaches ~15x on coastal windows, turning real 20° slopes into
                # near-vertical cliffs in game.
                v_scale = max(v_scale, (span_km * 1000.0 / blocks_x) / max_exaggeration)

    max_y = TALL_MAX_Y if use_tall else DEFAULT_MAX_Y
    max_section_y = max_y >> 4

    surf_y = np.rint(SEA_LEVEL_Y + elev / v_scale).astype(np.int32)
    surf_y = np.clip(surf_y, MIN_Y + 6, max_y - 12)
    # Vertical quantization must not dry out shallow sea: at coarse v_scale a
    # -20 m shelf rounds to sea level and would lose its water column, moving
    # the visible coastline to the -v_scale/2 isobath.
    joint = hydrology if isinstance(hydrology, PyramidWater) else None
    ocean = joint.ocean if joint is not None else elev < 0
    surf_y = np.where(ocean, np.minimum(surf_y, SEA_LEVEL_Y - 1), surf_y)

    # Dynamic snowline & conifer belt relative to land elevation range
    peak_y = int(surf_y.max())
    land_ys = surf_y[surf_y > SEA_LEVEL_Y]
    base_land_y = int(np.percentile(land_ys, 15)) if land_ys.size > 0 else SEA_LEVEL_Y
    land_relief = max(1, peak_y - base_land_y)
    eff_snowline = (
        snowline_y
        if snowline_y is not None
        else max(SEA_LEVEL_Y + 120, int(base_land_y + 0.75 * land_relief))
    )
    conifer_y = int(base_land_y + 0.45 * max(1, eff_snowline - base_land_y))

    # Surface block classification with 2D noise feathering & splat blending.
    # Noise uses the shared voxel core's chunk-local hash RNG (single source with
    # the browser; replaces the legacy sequential generator).
    from dreamulator.map import voxel_numpy

    gy, gx = np.gradient(surf_y.astype(np.float32))
    slope = np.hypot(gx, gy)
    band_noise = voxel_numpy.fbm_value_noise_2d(blocks_z, blocks_x, seed + 101)
    splat_noise = voxel_numpy.fbm_value_noise_2d(blocks_z, blocks_x, seed + 202)
    forest_noise = voxel_numpy.fbm_value_noise_2d(blocks_z, blocks_x, seed + 303)

    # Feather elevation bands by +/- 10 blocks so snowline & treeline look organic
    feathered_y = surf_y.astype(np.float32) + band_noise * 10.0

    surf_block = np.full((blocks_z, blocks_x), _BLK_GRASS, dtype=np.uint8)
    # Subtle moss & coarse_dirt patches on temperate grass
    surf_block[(surf_block == _BLK_GRASS) & (splat_noise > 0.35)] = _BLK_MOSS
    coarse_mask = (surf_block == _BLK_GRASS) & (splat_noise < -0.45) & (slope > 0.5)
    surf_block[coarse_mask] = _BLK_COARSE_DIRT
    # Alpine conifer belt (podzol)
    surf_block[feathered_y >= conifer_y] = _BLK_PODZOL
    # Steep cliffs: mix stone, andesite, cobblestone
    steep = slope > 1.8
    surf_block[steep] = _BLK_STONE
    surf_block[steep & (splat_noise > 0.15)] = _BLK_ANDESITE
    surf_block[steep & (splat_noise < -0.25)] = _BLK_COBBLESTONE
    # Snowline (feathered)
    surf_block[feathered_y >= eff_snowline] = _BLK_SNOW

    # Repository hydrology channel: lakes and perennial rivers carry water above
    # sea level; seasonal channels in wet climates too; arid ephemeral channels
    # stay dry beds (gravel). Bed carve scales with upstream accumulation.
    water_top = np.where(ocean, SEA_LEVEL_Y, surf_y).astype(np.int32)
    if hydrology is not None:
        lake_y = np.rint(SEA_LEVEL_Y + hydrology.lake_level_m / v_scale).astype(np.int32)
        if isinstance(hydrology, PyramidWater):
            # Preserve even shallow lake pixels at coarse block scales.
            water_top[hydrology.lakes] = np.clip(lake_y[hydrology.lakes], MIN_Y + 7, max_y - 11)
            surf_y[hydrology.lakes] = np.minimum(
                surf_y[hydrology.lakes], water_top[hydrology.lakes] - 1
            )
            ratio = np.clip(hydrology.discharge_m3s / CHANNEL_Q_M3S, 1.0, 64.0)
        else:
            from .prog_erosion import river_threshold_cells

            water_top[hydrology.lakes] = np.maximum(
                water_top[hydrology.lakes], lake_y[hydrology.lakes]
            )

            onset = float(river_threshold_cells(hydrology.km_per_px))
            ratio = np.clip(hydrology.accumulation / onset, 1.0, 64.0)
        carve = np.rint(np.clip(1.0 + 0.6 * np.log2(ratio), 1.0, 4.0)).astype(np.int32)
        wet_seasonal = hydrology.channels & ~hydrology.perennial
        if precip_mm is not None:
            wet_seasonal = wet_seasonal & (np.asarray(precip_mm) >= 250.0)
        carrying = hydrology.perennial | wet_seasonal
        surf_y = np.where(carrying, np.maximum(surf_y - carve, MIN_Y + 6), surf_y)
        water_top[carrying] = surf_y[carrying] + (carve[carrying] if joint else 1)
        surf_block[hydrology.channels] = _BLK_GRAVEL
        surf_block[carrying] = _BLK_GRAVEL

    water_present = water_top > surf_y
    dx_m = span_km * 1000.0 / blocks_x if span_km is not None else 90.0
    dz_m = span_km_y * 1000.0 / blocks_z if span_km_y is not None else dx_m
    shore = _shore_materials(elev, ocean, (dx_m, dz_m), temp_c, hydrology)

    # 4x4-block biome map for real MC biome grass/foliage/water/weather tinting
    sy_4 = surf_y[2::4, 2::4]
    fy_4 = feathered_y[2::4, 2::4]
    sl_4 = slope[2::4, 2::4]
    fn_4 = forest_noise[2::4, 2::4]
    biome_map = np.full(sy_4.shape, _BIOME_PLAINS, dtype=np.uint8)
    biome_map[fn_4 > -0.15] = _BIOME_FOREST
    biome_map[fy_4 >= conifer_y] = _BIOME_TAIGA
    biome_map[sl_4 > 1.8] = _BIOME_STONY_PEAKS
    biome_map[fy_4 >= eff_snowline] = _BIOME_SNOWY_SLOPES
    biome_map[sy_4 < SEA_LEVEL_Y] = _BIOME_OCEAN
    biome_map[sy_4 < SEA_LEVEL_Y - 18] = _BIOME_DEEP_OCEAN
    climate_driven = temp_c is not None and precip_mm is not None
    if climate_driven:
        t4 = np.asarray(temp_c, dtype=np.float64)[2::4, 2::4]
        p4 = np.asarray(precip_mm, dtype=np.float64)[2::4, 2::4]
        e4 = elev[2::4, 2::4]
        biome_map = climate_biome_ids(t4, p4, e4, sl_4, base_biomes=biome_map)
        # Climate snowline: lowest elevation where the engine temperature freezes
        cold = elev[np.asarray(temp_c) <= 0.0]
        if cold.size > 0:
            eff_snowline = max(SEA_LEVEL_Y + 40, int(SEA_LEVEL_Y + float(cold.min()) / v_scale))
            surf_block[feathered_y >= eff_snowline] = _BLK_SNOW
        # Climate surface classes on land (desert / savanna / jungle floor)
        land4 = (e4 > 0.0) & (biome_map != _BIOME_STONY_PEAKS) & (biome_map != _BIOME_SNOWY_SLOPES)
        desert4 = land4 & (biome_map == BIOME_DESERT)
        badlands4 = land4 & (biome_map == BIOME_BADLANDS)
        savanna4 = land4 & (biome_map == BIOME_SAVANNA)
        jungle4 = land4 & (biome_map == BIOME_JUNGLE)
        full_biome = np.repeat(np.repeat(biome_map, 4, axis=0), 4, axis=1)[:blocks_z, :blocks_x]
        surf_block[full_biome == BIOME_DESERT] = _BLK_SAND
        surf_block[full_biome == BIOME_BADLANDS] = _BLK_RED_SAND
        surf_block[(full_biome == BIOME_SAVANNA) & (splat_noise < -0.2)] = _BLK_COARSE_DIRT
        surf_block[full_biome == BIOME_JUNGLE] = _BLK_MOSS
        del desert4, badlands4, savanna4, jungle4
    else:
        full_biome = np.repeat(np.repeat(biome_map, 4, axis=0), 4, axis=1)[:blocks_z, :blocks_x]

    # Apply after climate so that a 4x4 forest/desert cell cannot repaint a bank.
    np.copyto(surf_block, shore, where=shore != _BLK_AIR)
    biome_map[(shore[2::4, 2::4] == _BLK_SAND) & ~ocean[2::4, 2::4]] = _BIOME_BEACH

    overlays: dict[tuple[int, int], list[tuple[int, int, int, int]]] = {}
    trees_placed = 0
    if trees:
        vegetation_surface = np.where(water_present | ocean, _BLK_WATER, surf_block)
        overlays, trees_placed = _vegetation_hash(
            surf_y, vegetation_surface, slope, forest_noise, full_biome, max_y, seed, precip_mm
        )

    # Clean stale world files to avoid half-upgraded save conflicts (e.g. MC 26.x migration)
    if clean and save_dir.exists():
        for stale in (
            save_dir / "region",
            save_dir / "dimensions",
            save_dir / "datapacks" / "dreamulator_tall",
            save_dir / "level.dat",
            save_dir / "level.dat_old",
        ):
            if stale.is_dir():
                shutil.rmtree(stale)
            elif stale.is_file():
                stale.unlink()

    regions: dict[tuple[int, int], dict[tuple[int, int], bytes]] = {}
    for cz in range(chunks_z):
        for cx in range(chunks_x):
            rx, rz = cx >> 5, cz >> 5
            seal = _water_seal(surf_y, water_top, cx, cz)
            chunk_nbt = _encode_chunk_nbt(
                cx,
                cz,
                surf_y[cz * 16 : (cz + 1) * 16, cx * 16 : (cx + 1) * 16],
                surf_block[cz * 16 : (cz + 1) * 16, cx * 16 : (cx + 1) * 16],
                biome_map[cz * 4 : (cz + 1) * 4, cx * 4 : (cx + 1) * 4],
                max_section_y=max_section_y,
                data_version=data_version,
                overlay_blocks=overlays.get((cx, cz)),
                seal=seal,
                seed=seed,
                water_top_y=water_top[cz * 16 : (cz + 1) * 16, cx * 16 : (cx + 1) * 16],
            )
            regions.setdefault((rx, rz), {})[(cx & 31, cz & 31)] = chunk_nbt

        if on_rows:
            on_rows(cz + 1, chunks_z)

    save_dir.mkdir(parents=True, exist_ok=True)
    region_dir = (
        save_dir / "dimensions" / "minecraft" / "overworld" / "region"
        if uses_dimensions_layout
        else save_dir / "region"
    )
    for (rx, rz), chunk_map in regions.items():
        _write_region_file(region_dir / f"r.{rx}.{rz}.mca", chunk_map)

    if use_tall:
        _write_tall_datapack(save_dir)

    sx = blocks_x // 2
    sz = blocks_z // 2
    # Prefer dry ground near the centre, including for elevated lake windows.
    if water_present[sz, sx] and not water_present.all():
        rows, cols = np.nonzero(~water_present)
        nearest = int(np.argmin((rows - sz) ** 2 + (cols - sx) ** 2))
        sx, sz = int(cols[nearest]), int(rows[nearest])
    sy = int(water_top[sz, sx]) + 6
    _write_level_dat(
        save_dir / "level.dat",
        world_name,
        (sx, sy, sz),
        tall_world=use_tall,
        data_version=data_version,
        version_name=version_name,
    )

    preview_path: str | None = None
    if write_preview:
        prev_file = save_dir / "preview.png"
        _write_preview_png(prev_file, surf_y, surf_block, overlays, water_top_y=water_top)
        preview_path = str(prev_file)

    summary = MinecraftExportSummary(
        save_dir=str(save_dir),
        world_name=world_name,
        blocks_x=blocks_x,
        blocks_z=blocks_z,
        chunks_x=chunks_x,
        chunks_z=chunks_z,
        regions_written=len(regions),
        spawn_xyz=(sx, sy, sz),
        vertical_scale_m_per_block=round(v_scale, 3),
        sea_level_y=SEA_LEVEL_Y,
        max_y=max_y,
        tall_world=use_tall,
        trees_placed=trees_placed,
        mc_version=version_name,
        preview_path=preview_path,
        world=world,
        branch=branch,
        lat=lat,
        lon=lon,
        span_km=span_km,
        span_km_y=span_km_y if span_km_y is not None else span_km,
        tier=tier,
        profile=profile,
        conditioning_sha256=conditioning_sha256,
        seed=seed,
        horizontal_m_per_block=(
            round(span_km * 1000.0 / blocks_x, 3) if span_km is not None else None
        ),
        climate_driven_biomes=climate_driven,
        rivers_cells=int(hydrology.channels.sum()) if hydrology is not None else 0,
        lake_cells=int(hydrology.lakes.sum()) if hydrology is not None else 0,
        terrain_water_revision=joint.revision if joint else None,
        requested_tier=joint.requested_tier if joint else None,
        source_spacing_m=joint.source_spacing_m if joint else None,
    )
    (save_dir / "dreamulator_mc.json").write_text(
        json.dumps(summary.__dict__, indent=2), encoding="utf-8"
    )
    return summary
