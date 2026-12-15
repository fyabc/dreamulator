"""Tests for the pure-Python Minecraft Java Anvil (1.18+) world exporter."""

from __future__ import annotations

import gzip
import struct
import zlib
from typing import TYPE_CHECKING

import numpy as np
import pytest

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


def test_rectangular_export_blocks_and_provenance(tmp_path: Path) -> None:
    elev = np.full((32, 64), 120.0, dtype=np.float32)
    summary = export_elevation_to_minecraft(
        elev,
        tmp_path / "mc_rect",
        lat=10.0,
        lon=40.0,
        span_km=5.76,
        span_km_y=2.88,
        tier="90m",
        trees=False,
    )
    assert summary.blocks_x == 64
    assert summary.blocks_z == 32
    assert summary.chunks_x == 4
    assert summary.chunks_z == 2
    assert summary.span_km == 5.76
    assert summary.span_km_y == 2.88
    # Isotropic pitch: horizontal scale derives from the x axis.
    assert summary.horizontal_m_per_block == 90.0
    import json

    passport = json.loads(
        (tmp_path / "mc_rect" / "dreamulator_mc.json").read_text(encoding="utf-8")
    )
    assert passport["span_km_y"] == 2.88
    assert (tmp_path / "mc_rect" / "region" / "r.0.0.mca").is_file()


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


def _read_nbt(data: bytes) -> dict:
    """Minimal big-endian NBT reader, enough for one chunk compound."""
    pos = 0

    def read(fmt: str):
        nonlocal pos
        val = struct.unpack_from(">" + fmt, data, pos)[0]
        pos += struct.calcsize(fmt)
        return val

    def text() -> str:
        nonlocal pos
        n = read("H")
        s = data[pos : pos + n].decode("utf-8")
        pos += n
        return s

    def payload(tag: int):
        nonlocal pos
        if tag == 1:
            return read("b")
        if tag == 3:
            return read("i")
        if tag == 4:
            return read("q")
        if tag == 8:
            return text()
        if tag == 9:
            item_tag, n = read("b"), read("i")
            return [payload(item_tag) for _ in range(n)]
        if tag == 10:
            out: dict = {}
            while True:
                t = read("b")
                if t == 0:
                    return out
                name = text()
                out[name] = payload(t)
        if tag == 12:
            n = read("i")
            vals = list(struct.unpack_from(">" + "q" * n, data, pos))
            pos += 8 * n
            return vals
        raise AssertionError(f"unsupported NBT tag {tag}")

    assert read("b") == 10
    text()
    return payload(10)


def _unpack_heightmap(longs: list[int], bits: int) -> np.ndarray:
    per = 64 // bits
    out: list[int] = []
    for v in longs:
        uv = v & 0xFFFFFFFFFFFFFFFF
        out.extend((uv >> (bits * i)) & ((1 << bits) - 1) for i in range(per))
    return np.asarray(out[:256], dtype=np.int32)


def test_chunk_writes_heightmaps_and_requests_relight() -> None:
    from dreamulator.map.minecraft_export import MIN_Y, _encode_chunk_nbt

    surf = np.full((16, 16), 70, dtype=np.int32)
    surf[4, 4] = 90
    surf[8, 8] = 50  # submerged column: water above, terrain below
    sb = np.full((16, 16), 5, dtype=np.uint8)
    biome = np.zeros((4, 4), dtype=np.uint8)
    water_top = np.full((16, 16), 62, dtype=np.int32)
    raw = _encode_chunk_nbt(0, 0, surf, sb, biome, max_section_y=19, water_top_y=water_top)
    root = _read_nbt(raw)
    # Missing stored light must be declared, not claimed as done.
    assert root["isLightOn"] == 0
    hm = root["Heightmaps"]
    bits = (384).bit_length()
    motion = _unpack_heightmap(hm["MOTION_BLOCKING"], bits)
    surface = _unpack_heightmap(hm["WORLD_SURFACE"], bits)
    np.testing.assert_array_equal(motion, (surf - MIN_Y + 1).ravel())
    np.testing.assert_array_equal(surface, (np.maximum(surf, water_top) - MIN_Y + 1).ravel())
    np.testing.assert_array_equal(_unpack_heightmap(hm["OCEAN_FLOOR"], bits), motion)


def test_auto_fit_caps_vertical_exaggeration(tmp_path: Path) -> None:
    elev = np.full((256, 256), 1331.0, dtype=np.float32)
    elev[:32, :] = -20.0
    summary = export_elevation_to_minecraft(elev, tmp_path / "cap", span_km=23.04, trees=False)
    # h_scale = 90 m/block; auto-fit alone would give ~6 m/block (E~15).
    assert summary.vertical_scale_m_per_block == pytest.approx(45.0, abs=0.1)
    loose = export_elevation_to_minecraft(
        elev, tmp_path / "loose", span_km=23.04, trees=False, max_exaggeration=15.0
    )
    assert loose.vertical_scale_m_per_block < summary.vertical_scale_m_per_block


def test_shallow_sea_keeps_water_at_coarse_vertical_scale(tmp_path: Path) -> None:
    from PIL import Image

    elev = np.full((64, 64), -10.0, dtype=np.float32)
    out = tmp_path / "shallow"
    export_elevation_to_minecraft(elev, out, span_km=5.76, trees=False)
    img = np.asarray(Image.open(out / "preview.png").convert("RGB")).astype(int)
    water = img[:, :, 2] > img[:, :, 1] + 5
    assert water.mean() > 0.9
