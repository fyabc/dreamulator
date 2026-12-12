"""Tests for the pure-Python Minecraft Java Anvil (1.18+) world exporter."""

from __future__ import annotations

import gzip
import struct
import zlib
from typing import TYPE_CHECKING

import numpy as np

from dreamulator.map.minecraft_export import export_elevation_to_minecraft

if TYPE_CHECKING:
    from pathlib import Path


def test_export_elevation_to_minecraft_writes_valid_level_and_mca(tmp_path: Path) -> None:
    # 64x64 synthetic mountain + ocean
    yy, xx = np.mgrid[0:64, 0:64]
    elev = (1200.0 * np.exp(-((xx - 32) ** 2 + (yy - 32) ** 2) / 300.0) - 200.0).astype(np.float32)

    save_dir = tmp_path / "mc_test"
    summary = export_elevation_to_minecraft(elev, save_dir, world_name="UnitTestWorld")

    assert summary.blocks_x == 64
    assert summary.blocks_z == 64
    assert summary.chunks_x == 4
    assert summary.chunks_z == 4
    assert summary.regions_written == 1
    assert (save_dir / "dreamulator_mc.json").is_file()

    # Verify level.dat is valid gzipped NBT containing LevelName
    level_raw = gzip.decompress((save_dir / "level.dat").read_bytes())
    assert b"UnitTestWorld" in level_raw
    assert b"DataVersion" in level_raw

    # Verify r.0.0.mca header and zlib-compressed chunk payloads
    mca = (save_dir / "region" / "r.0.0.mca").read_bytes()
    assert len(mca) >= 8192
    assert len(mca) % 4096 == 0
    # Check chunk (0, 0) location entry
    offset = int.from_bytes(mca[0:3], "big")
    sector_count = mca[3]
    assert offset == 2
    assert sector_count >= 1
    chunk_start = offset * 4096
    payload_len, comp_type = struct.unpack(">IB", mca[chunk_start : chunk_start + 5])
    assert comp_type == 2  # zlib
    chunk_nbt = zlib.decompress(mca[chunk_start + 5 : chunk_start + 4 + payload_len])
    assert b"minecraft:grass_block" in chunk_nbt or b"minecraft:sand" in chunk_nbt
    assert b"minecraft:bedrock" in chunk_nbt
