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
    # 64x64 synthetic rolling landmass + gentle hill + ocean strip
    yy, xx = np.mgrid[0:64, 0:64]
    elev = (
        60.0 + 90.0 * np.exp(-((xx - 38) ** 2 + (yy - 32) ** 2) / 260.0) - 100.0 * (xx < 10)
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


def test_provenance_passport_records_window_and_scales(tmp_path: Path) -> None:
    elev = np.full((32, 32), 120.0, dtype=np.float32)
    summary = export_elevation_to_minecraft(
        elev,
        tmp_path / "mc_prov",
        world="demo",
        branch="main",
        lat=10.0,
        lon=40.0,
        span_km=2.88,
        tier="90m",
        profile="default",
        conditioning_sha256="ab" * 32,
        seed=7,
        trees=False,
    )
    assert summary.world == "demo"
    assert summary.branch == "main"
    assert (summary.lat, summary.lon) == (10.0, 40.0)
    assert summary.span_km == 2.88
    assert summary.tier == "90m"
    assert summary.profile == "default"
    assert summary.conditioning_sha256 == "ab" * 32
    assert summary.seed == 7
    assert summary.horizontal_m_per_block == 90.0
    import json

    passport_path = tmp_path / "mc_prov" / "dreamulator_mc.json"
    passport = json.loads(passport_path.read_text(encoding="utf-8"))
    assert passport["horizontal_m_per_block"] == 90.0
    assert passport["lat"] == 10.0


def test_ore_pattern_depends_on_seed(tmp_path: Path) -> None:
    elev = np.full((32, 32), 400.0, dtype=np.float32)
    a = export_elevation_to_minecraft(elev, tmp_path / "a", seed=1, trees=False)
    b = export_elevation_to_minecraft(elev, tmp_path / "b", seed=2, trees=False)
    ma = (tmp_path / "a" / "region" / "r.0.0.mca").read_bytes()
    mb = (tmp_path / "b" / "region" / "r.0.0.mca").read_bytes()
    assert ma != mb
    assert a.blocks_x == b.blocks_x


def test_climate_biomes_override_elevation_heuristic() -> None:
    from dreamulator.map.mc_world_channels import BIOME_DESERT, BIOME_JUNGLE, climate_biome_ids

    base = np.full((8, 8), 3, dtype=np.uint8)  # plains heuristic
    elev = np.full((8, 8), 100.0)
    slope = np.zeros((8, 8))
    temp = np.full((8, 8), 25.0)
    precip = np.full((8, 8), 100.0)
    out = climate_biome_ids(temp, precip, elev, slope, base_biomes=base)
    assert (out == BIOME_DESERT).all()
    precip_wet = np.full((8, 8), 2500.0)
    out_wet = climate_biome_ids(temp, precip_wet, elev, slope, base_biomes=base)
    assert (out_wet == BIOME_JUNGLE).all()


def test_sector_overflow_raises_instead_of_truncating(tmp_path: Path) -> None:
    from dreamulator.map.minecraft_export import _write_region_file

    # An incompressible payload larger than 255 sectors must fail loudly.
    big = bytes(np.random.default_rng(0).integers(0, 256, 256 * 4096, dtype=np.uint8))
    try:
        _write_region_file(tmp_path / "r.0.0.mca", {(0, 0): big})
    except ValueError as exc:
        assert "sectors" in str(exc)
    else:  # pragma: no cover
        raise AssertionError("expected ValueError for >255-sector chunk")
