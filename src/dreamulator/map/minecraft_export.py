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
import struct
import time
import zlib
from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

if TYPE_CHECKING:
    from pathlib import Path

DATA_VERSION = 3700  # Minecraft Java 1.20.4 (cleanly upgraded by 1.21+ / 26.x)
SEA_LEVEL_Y = 62
MIN_Y = -64
MAX_Y = 319
MIN_SECTION_Y = -4
MAX_SECTION_Y = 19  # 24 sections * 16 = 384 blocks (-64..319)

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
) -> bytes:
    """Encode a single 16x16 chunk (Y = -64..319) as uncompressed NBT bytes."""
    # Fixed compact palette:
    # 0=air, 1=bedrock, 2=deepslate, 3=stone, 4=dirt, 5=grass_block, 6=sand, 7=water, 8=snow_block
    palette = [
        "minecraft:air",
        "minecraft:bedrock",
        "minecraft:deepslate",
        "minecraft:stone",
        "minecraft:dirt",
        "minecraft:grass_block",
        "minecraft:sand",
        "minecraft:water",
        "minecraft:snow_block",
    ]

    w = _NbtWriter()
    w.begin_compound("")
    w.int_("DataVersion", DATA_VERSION)
    w.int_("xPos", cx)
    w.int_("yPos", MIN_SECTION_Y)
    w.int_("zPos", cz)
    w.string("Status", "minecraft:full")
    w.long_("LastUpdate", 0)
    w.long_("InhabitedTime", 0)
    w.byte("isLightOn", 1)

    # Sections (-4..19)
    n_sections = MAX_SECTION_Y - MIN_SECTION_Y + 1
    w.begin_list("sections", _TAG_COMPOUND, n_sections)
    # Precompute z, x grids (MC section index order: y*256 + z*16 + x)
    sy = surf_y.astype(np.int32)  # shape (16, 16) indexed [z, x]
    sb = surface_block_id.astype(np.uint8)  # shape (16, 16) indexed [z, x]
    max_sy = int(max(sy.max(), SEA_LEVEL_Y))

    for sec_y in range(MIN_SECTION_Y, MAX_SECTION_Y + 1):
        y0 = sec_y * 16
        w.byte("Y", sec_y)
        w.begin_compound("block_states")
        if y0 > max_sy:
            # Pure air section: single-entry palette, no data array needed
            w.begin_list("palette", _TAG_COMPOUND, 1)
            w.string("Name", "minecraft:air")
            w.end_compound()
        else:
            ys = np.arange(y0, y0 + 16, dtype=np.int32)[:, None, None]  # (16, 1, 1)
            sy3 = sy[None, :, :]  # (1, 16, 16)
            sb3 = sb[None, :, :]

            blocks = np.zeros((16, 16, 16), dtype=np.uint8)
            # Water above submerged terrain up to SEA_LEVEL_Y
            blocks[(ys > sy3) & (ys <= SEA_LEVEL_Y)] = 7
            # Surface block
            blocks = np.where(ys == sy3, sb3, blocks).astype(np.uint8)
            # Subsurface dirt (3 blocks below grass/sand) or stone
            sub = (ys < sy3) & (ys >= sy3 - 3)
            sub_block = np.where((sb3 == 5) | (sb3 == 6), np.uint8(4), np.uint8(3))
            blocks = np.where(sub, sub_block, blocks).astype(np.uint8)
            # Deep stone & deepslate
            blocks[(ys < sy3 - 3) & (ys >= 0)] = 3
            blocks[(ys < sy3 - 3) & (ys < 0)] = 2
            # Bedrock floor
            blocks[ys[:, 0, 0] <= MIN_Y + 2, :, :] = 1

            w.begin_list("palette", _TAG_COMPOUND, len(palette))
            for pname in palette:
                w.string("Name", pname)
                w.end_compound()
            w.long_array("data", _pack_palette_indices(blocks, len(palette)))
        w.end_compound()  # block_states

        # Biomes: single-entry palette
        w.begin_compound("biomes")
        w.begin_list("palette", _TAG_STRING, 1)
        w.string(None, "minecraft:plains")
        w.end_compound()  # biomes

        w.end_compound()  # section

    # Empty structures & block_entities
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


def _write_level_dat(path: Path, world_name: str, spawn_xyz: tuple[int, int, int]) -> None:
    """Write gzip-compressed level.dat in Creative Peaceful mode at spawn_xyz."""
    sx, sy, sz = spawn_xyz
    w = _NbtWriter()
    w.begin_compound("")
    w.begin_compound("Data")
    w.int_("DataVersion", DATA_VERSION)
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
    w.int_("Id", DATA_VERSION)
    w.string("Name", "1.20.4")
    w.byte("Snapshot", 0)
    w.end_compound()

    # DataPacks (required by MC 1.19+ world loader)
    w.begin_compound("DataPacks")
    w.begin_list("Enabled", _TAG_STRING, 1)
    w.string(None, "vanilla")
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


def export_elevation_to_minecraft(
    elevation_m: np.ndarray,
    save_dir: Path,
    *,
    world_name: str = "Dreamulator Region",
    vertical_scale_m_per_block: float | None = None,
    snowline_y: int = 215,
) -> MinecraftExportSummary:
    """Export a 2D elevation raster ``(H, W)`` in meters to a playable MC Java save."""
    elev = np.asarray(elevation_m, dtype=np.float32)
    h_raw, w_raw = elev.shape
    # Trim to exact multiple of 16 blocks (chunk size)
    chunks_z = max(1, h_raw // 16)
    chunks_x = max(1, w_raw // 16)
    blocks_z = chunks_z * 16
    blocks_x = chunks_x * 16
    elev = elev[:blocks_z, :blocks_x]

    # Auto vertical scale: map max elevation cleanly into Y=62..285 (no clipping)
    max_elev = float(max(elev.max(), 100.0))
    v_scale = (
        float(vertical_scale_m_per_block)
        if vertical_scale_m_per_block is not None and vertical_scale_m_per_block > 0
        else max(1.0, max_elev / 220.0)
    )
    surf_y = np.rint(SEA_LEVEL_Y + elev / v_scale).astype(np.int32)
    surf_y = np.clip(surf_y, MIN_Y + 6, MAX_Y - 8)

    # Surface block classification (palette indices: 3=stone, 5=grass, 6=sand, 8=snow)
    gy, gx = np.gradient(surf_y.astype(np.float32))
    slope = np.hypot(gx, gy)
    surf_block = np.full((blocks_z, blocks_x), 5, dtype=np.uint8)  # grass_block
    surf_block[surf_y <= SEA_LEVEL_Y + 2] = 6  # sand (beach & seafloor)
    surf_block[slope > 1.8] = 3  # stone (steep cliffs)
    surf_block[surf_y >= snowline_y] = 8  # snow_block

    # Group chunks by 32x32 Anvil region
    regions: dict[tuple[int, int], dict[tuple[int, int], bytes]] = {}
    for cz in range(chunks_z):
        for cx in range(chunks_x):
            rx, rz = cx >> 5, cz >> 5
            chunk_nbt = _encode_chunk_nbt(
                cx,
                cz,
                surf_y[cz * 16 : (cz + 1) * 16, cx * 16 : (cx + 1) * 16],
                surf_block[cz * 16 : (cz + 1) * 16, cx * 16 : (cx + 1) * 16],
            )
            regions.setdefault((rx, rz), {})[(cx & 31, cz & 31)] = chunk_nbt

    save_dir.mkdir(parents=True, exist_ok=True)
    region_dir = save_dir / "region"
    for (rx, rz), chunk_map in regions.items():
        _write_region_file(region_dir / f"r.{rx}.{rz}.mca", chunk_map)

    sx = blocks_x // 2
    sz = blocks_z // 2
    sy = int(max(int(surf_y[sz, sx]), SEA_LEVEL_Y)) + 4
    _write_level_dat(save_dir / "level.dat", world_name, (sx, sy, sz))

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
    )
    (save_dir / "dreamulator_mc.json").write_text(
        json.dumps(summary.__dict__, indent=2), encoding="utf-8"
    )
    return summary
