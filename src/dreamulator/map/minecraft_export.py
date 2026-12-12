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
from typing import TYPE_CHECKING

import numpy as np
from PIL import Image

if TYPE_CHECKING:
    from pathlib import Path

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

# 16-entry palette -> exactly 4 bits per block (zero extra storage vs 9 entries)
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
)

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
    tall_world: bool = False
    trees_placed: int = 0
    mc_version: str = "1.20.4"
    preview_path: str | None = None


def _pack_palette_indices(indices: np.ndarray, palette_len: int) -> np.ndarray:
    """Pack 4096 block palette indices into MC 1.16+ non-spanning 64-bit longs."""
    bits = max(4, (palette_len - 1).bit_length())
    per_long = 64 // bits
    n_longs = math.ceil(4096 / per_long)
    flat = np.asarray(indices, dtype=np.uint64).ravel()
    padded = np.zeros(n_longs * per_long, dtype=np.uint64)
    padded[:4096] = flat
    reshaped = padded.reshape(n_longs, per_long)
    shifts = np.arange(per_long, dtype=np.uint64) * np.uint64(bits)
    packed_u64 = np.bitwise_or.reduce(reshaped << shifts[None, :], axis=1)
    return np.asarray(packed_u64.view(np.int64), dtype=np.int64)


def _encode_chunk_nbt(
    cx: int,
    cz: int,
    surf_y: np.ndarray,
    surface_block_id: np.ndarray,
    *,
    max_section_y: int,
    data_version: int = DATA_VERSION,
    overlay_blocks: list[tuple[int, int, int, int]] | None = None,
) -> bytes:
    """Encode a single 16x16 chunk (Y = MIN_Y..max_y) as uncompressed NBT bytes."""
    w = _NbtWriter()
    w.begin_compound("")
    w.int_("DataVersion", data_version)
    w.int_("xPos", cx)
    w.int_("yPos", MIN_SECTION_Y)
    w.int_("zPos", cz)
    w.string("Status", "minecraft:full")
    w.long_("LastUpdate", 0)
    w.long_("InhabitedTime", 0)
    w.byte("isLightOn", 1)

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

    n_sections = max_section_y - MIN_SECTION_Y + 1
    w.begin_list("sections", _TAG_COMPOUND, n_sections)
    sy = surf_y.astype(np.int32)  # shape (16, 16) indexed [z, x]
    sb = surface_block_id.astype(np.uint8)  # shape (16, 16) indexed [z, x]
    max_sy = int(max(int(sy.max()), SEA_LEVEL_Y, max_overlay_y))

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
            # Water above submerged terrain up to SEA_LEVEL_Y
            blocks[(ys > sy3) & (ys <= SEA_LEVEL_Y)] = _BLK_WATER
            # Surface block
            blocks = np.where(ys == sy3, sb3, blocks).astype(np.uint8)
            # Subsurface dirt (3 blocks below grass/sand/podzol) or stone
            sub = (ys < sy3) & (ys >= sy3 - 3)
            is_soil = (sb3 == _BLK_GRASS) | (sb3 == _BLK_SAND) | (sb3 == _BLK_PODZOL)
            sub_block = np.where(is_soil, np.uint8(_BLK_DIRT), np.uint8(_BLK_STONE))
            blocks = np.where(sub, sub_block, blocks).astype(np.uint8)
            # Deep stone & deepslate
            blocks[(ys < sy3 - 3) & (ys >= 0)] = _BLK_STONE
            blocks[(ys < sy3 - 3) & (ys < 0)] = _BLK_DEEPSLATE
            # Bedrock floor
            blocks[ys[:, 0, 0] <= MIN_Y + 2, :, :] = _BLK_BEDROCK

            # Apply vegetation/tree overlays in this section
            for lx, ly, lz, blk in sec_overlays.get(sec_y, ()):
                if blocks[ly, lz, lx] == _BLK_AIR:
                    blocks[ly, lz, lx] = blk

            w.begin_list("palette", _TAG_COMPOUND, len(_PALETTE))
            for pname in _PALETTE:
                w.string("Name", pname)
                w.end_compound()
            w.long_array("data", _pack_palette_indices(blocks, len(_PALETTE)))
        w.end_compound()  # block_states

        # Biomes: single-entry palette
        w.begin_compound("biomes")
        w.begin_list("palette", _TAG_STRING, 1)
        w.string(None, "minecraft:plains")
        w.end_compound()  # biomes

        w.end_compound()  # section

    w.begin_list("block_entities", _TAG_COMPOUND, 0)
    w.end_compound()  # root
    return w.bytes()


def _write_region_file(path: Path, chunks: dict[tuple[int, int], bytes]) -> None:
    """Write a standard 4 KiB-aligned Minecraft Anvil .mca region file."""
    locations = bytearray(4096)
    timestamps = bytearray(4096)
    body = bytearray()
    sector_offset = 2  # sectors 0 and 1 are the location & timestamp headers
    now = int(time.time())

    for (local_x, local_z), nbt_bytes in chunks.items():
        compressed = zlib.compress(nbt_bytes, level=6)
        payload = struct.pack(">IB", len(compressed) + 1, 2) + compressed  # 2 = zlib
        sectors = math.ceil(len(payload) / 4096)
        padded = payload + bytes(sectors * 4096 - len(payload))
        body.extend(padded)

        idx = 4 * ((local_x & 31) + (local_z & 31) * 32)
        locations[idx : idx + 3] = sector_offset.to_bytes(3, "big")
        locations[idx + 3] = min(255, sectors)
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

    # WorldGenSettings (flat void/bedrock generator outside our exported chunks)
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
    w.string("biome", "minecraft:plains")
    w.byte("features", 0)
    w.byte("lakes", 0)
    w.begin_list("layers", _TAG_COMPOUND, 1)
    w.string("block", "minecraft:bedrock")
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
    *,
    max_y: int,
    seed: int = 42,
) -> tuple[dict[tuple[int, int], list[tuple[int, int, int, int]]], int]:
    """Generate procedural oak/spruce trees and short grass grouped by chunk."""
    blocks_z, blocks_x = surf_y.shape
    rng = np.random.default_rng(seed)
    overlays: dict[tuple[int, int], list[tuple[int, int, int, int]]] = {}
    trees_placed = 0

    def _put(x: int, y: int, z: int, blk: int) -> None:
        if 0 <= x < blocks_x and 0 <= z < blocks_z and MIN_Y < y <= max_y:
            overlays.setdefault((x >> 4, z >> 4), []).append((x & 15, y, z & 15, blk))

    # Jittered 8x8 grid for trees (fast, natural spacing, no clumping)
    step = 8
    for gz in range(3, blocks_z - 3, step):
        for gx in range(3, blocks_x - 3, step):
            tx = int(gx + rng.integers(-2, 3))
            tz = int(gz + rng.integers(-2, 3))
            if not (2 <= tx < blocks_x - 2 and 2 <= tz < blocks_z - 2):
                continue
            sb = int(surf_block[tz, tx])
            if sb not in (_BLK_GRASS, _BLK_PODZOL):
                continue
            if float(slope[tz, tx]) > 1.6:
                continue
            ty = int(surf_y[tz, tx])
            if ty <= SEA_LEVEL_Y + 2 or ty >= max_y - 10:
                continue
            # Density modulation: ~45% on grass, ~60% in alpine conifer (podzol)
            prob = 0.60 if sb == _BLK_PODZOL else 0.45
            if float(rng.random()) > prob:
                continue

            trees_placed += 1
            if sb == _BLK_PODZOL:
                # Spruce tree: 5-7 block trunk + conical leaves
                trunk_h = int(rng.integers(5, 8))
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
                # Oak tree: 4-5 block trunk + rounded canopy
                trunk_h = int(rng.integers(4, 6))
                for dy in range(1, trunk_h + 1):
                    _put(tx, ty + dy, tz, _BLK_OAK_LOG)
                for dy in (trunk_h - 1, trunk_h):
                    for dz in range(-2, 3):
                        for dx in range(-2, 3):
                            if dx == 0 and dz == 0:
                                continue
                            if abs(dx) == 2 and abs(dz) == 2:
                                continue
                            _put(tx + dx, ty + dy, tz + dz, _BLK_OAK_LEAVES)
                for dz in range(-1, 2):
                    for dx in range(-1, 2):
                        if abs(dx) + abs(dz) <= 1 or (dx == 0 and dz == 0):
                            _put(tx + dx, ty + trunk_h + 1, tz + dz, _BLK_OAK_LEAVES)

    # Sparse short_grass tufts on flat grass_block
    grass_mask = (surf_block == _BLK_GRASS) & (slope < 0.8) & (surf_y > SEA_LEVEL_Y + 2)
    gz_idx, gx_idx = np.nonzero(grass_mask)
    if len(gx_idx) > 0:
        pick = rng.random(len(gx_idx)) < 0.08
        for x_val, z_val in zip(gx_idx[pick], gz_idx[pick], strict=False):
            x_i, z_i = int(x_val), int(z_val)
            _put(x_i, int(surf_y[z_i, x_i]) + 1, z_i, _BLK_SHORT_GRASS)

    return overlays, trees_placed


def _write_preview_png(
    path: Path,
    surf_y: np.ndarray,
    surf_block: np.ndarray,
    overlays: dict[tuple[int, int], list[tuple[int, int, int, int]]],
) -> None:
    """Render a top-down shaded Minecraft terrain overview as ``preview.png``."""
    h, w = surf_y.shape
    # Base RGB per surface block ID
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
        ],
        dtype=np.float32,
    )

    top_block = surf_block.copy()
    top_y = surf_y.copy()
    # Water covers submerged seafloor
    submerged = surf_y < SEA_LEVEL_Y
    top_block[submerged] = _BLK_WATER
    top_y[submerged] = SEA_LEVEL_Y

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
        depth = np.clip((SEA_LEVEL_Y - surf_y[submerged]).astype(np.float32) / 40.0, 0.0, 1.0)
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


def export_elevation_to_minecraft(
    elevation_m: np.ndarray,
    save_dir: Path,
    *,
    world_name: str = "Dreamulator Region",
    vertical_scale_m_per_block: float | None = None,
    real_scale: bool = False,
    tall_world: bool = False,
    trees: bool = True,
    snowline_y: int | None = None,
    seed: int = 42,
    clean: bool = True,
    mc_version: str = "1.20.4",
    write_preview: bool = True,
) -> MinecraftExportSummary:
    """Export a 2D elevation raster ``(H, W)`` in meters to a playable MC Java save."""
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
        v_scale = (
            float(vertical_scale_m_per_block)
            if vertical_scale_m_per_block is not None and vertical_scale_m_per_block > 0
            else max(1.0, max_elev / target_span)
        )

    max_y = TALL_MAX_Y if use_tall else DEFAULT_MAX_Y
    max_section_y = max_y >> 4

    surf_y = np.rint(SEA_LEVEL_Y + elev / v_scale).astype(np.int32)
    surf_y = np.clip(surf_y, MIN_Y + 6, max_y - 12)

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

    # Surface block classification
    gy, gx = np.gradient(surf_y.astype(np.float32))
    slope = np.hypot(gx, gy)
    surf_block = np.full((blocks_z, blocks_x), _BLK_GRASS, dtype=np.uint8)
    surf_block[surf_y >= conifer_y] = _BLK_PODZOL
    surf_block[surf_y <= SEA_LEVEL_Y + 2] = _BLK_SAND
    surf_block[(surf_y <= SEA_LEVEL_Y + 3) & (slope > 0.7)] = _BLK_GRAVEL
    surf_block[slope > 1.8] = _BLK_STONE
    surf_block[surf_y >= eff_snowline] = _BLK_SNOW

    overlays: dict[tuple[int, int], list[tuple[int, int, int, int]]] = {}
    trees_placed = 0
    if trees:
        overlays, trees_placed = _generate_vegetation_overlays(
            surf_y, surf_block, slope, max_y=max_y, seed=seed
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
            chunk_nbt = _encode_chunk_nbt(
                cx,
                cz,
                surf_y[cz * 16 : (cz + 1) * 16, cx * 16 : (cx + 1) * 16],
                surf_block[cz * 16 : (cz + 1) * 16, cx * 16 : (cx + 1) * 16],
                max_section_y=max_section_y,
                data_version=data_version,
                overlay_blocks=overlays.get((cx, cz)),
            )
            regions.setdefault((rx, rz), {})[(cx & 31, cz & 31)] = chunk_nbt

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
    sy = int(max(int(surf_y[sz, sx]), SEA_LEVEL_Y)) + 6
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
        _write_preview_png(prev_file, surf_y, surf_block, overlays)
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
    )
    (save_dir / "dreamulator_mc.json").write_text(
        json.dumps(summary.__dict__, indent=2), encoding="utf-8"
    )
    return summary
