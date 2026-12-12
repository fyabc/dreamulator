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
    # 64x64 synthetic rolling landmass + central peak + ocean corner
    yy, xx = np.mgrid[0:64, 0:64]
    elev = (
        180.0 + 600.0 * np.exp(-((xx - 32) ** 2 + (yy - 32) ** 2) / 500.0) - 350.0 * (xx < 12)
    ).astype(np.float32)

    save_dir = tmp_path / "mc_test"
    summary = export_elevation_to_minecraft(elev, save_dir, world_name="UnitTestWorld")

    assert summary.blocks_x == 64
    assert summary.blocks_z == 64
    assert summary.chunks_x == 4
    assert summary.chunks_z == 4
    assert summary.regions_written == 1
    assert summary.mc_version == "1.20.4"
    assert (save_dir / "dreamulator_mc.json").is_file()
    assert (save_dir / "preview.png").is_file()

    # Verify level.dat is valid gzipped NBT containing LevelName
    level_raw = gzip.decompress((save_dir / "level.dat").read_bytes())
    assert b"UnitTestWorld" in level_raw
    assert b"DataVersion" in level_raw

    # Verify r.0.0.mca header and zlib-compressed chunk payloads
    mca_path = save_dir / "region" / "r.0.0.mca"
    mca = mca_path.read_bytes()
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
    assert summary.trees_placed > 0
    assert not summary.tall_world


def test_export_real_scale_auto_enables_tall_datapack_and_cleans_stale(tmp_path: Path) -> None:
    yy, xx = np.mgrid[0:32, 0:32]
    elev = (900.0 * np.exp(-((xx - 16) ** 2 + (yy - 16) ** 2) / 80.0) + 50.0).astype(np.float32)

    save_dir = tmp_path / "mc_tall"
    stale_dir = save_dir / "dimensions" / "minecraft" / "overworld"
    stale_dir.mkdir(parents=True)
    (stale_dir / "stale.mca").write_bytes(b"stale")

    summary = export_elevation_to_minecraft(
        elev,
        save_dir,
        world_name="TallRealScale",
        real_scale=True,
        trees=False,
    )
    assert summary.tall_world is True
    assert summary.vertical_scale_m_per_block == 1.0
    assert summary.max_y == 1967
    assert summary.trees_placed == 0
    assert summary.mc_version == "1.20.4"
    assert not (save_dir / "dimensions").exists()
    assert (save_dir / "region" / "r.0.0.mca").is_file()
    assert (save_dir / "datapacks" / "dreamulator_tall" / "pack.mcmeta").is_file()
    assert (
        save_dir
        / "datapacks"
        / "dreamulator_tall"
        / "data"
        / "minecraft"
        / "dimension_type"
        / "overworld.json"
    ).is_file()
    level_raw = gzip.decompress((save_dir / "level.dat").read_bytes())
    assert b"file/dreamulator_tall" in level_raw
