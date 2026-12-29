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


def test_browser_save_preserves_region_water_climate_and_zip_layout(tmp_path: Path) -> None:
    import json
    from zipfile import ZipFile

    from dreamulator.map.minecraft_browser import export_browser_region

    job = {
        "width": 64,
        "height": 32,
        "sea": 25,
        "trees": False,
        "climate": True,
        "water": True,
        "levels": True,
        "spacing": 30.0,
        "tier": "30m",
        "revision": "test",
        "exaggeration": 2,
        "origin": {"world": "../not-a-path", "branch": None},
        "frame": {"centerLat": 20, "centerLon": 10, "extentKmX": 6.4, "extentKmY": 3.2},
    }
    for key, value in (("temperature", 12), ("rain", 600), ("height", 126), ("levels", 129)):
        np.full((32, 64), value, dtype="<f4").tofile(tmp_path / key)
    mask = np.zeros((32, 64), dtype="u1")
    mask[:, :2] = 1
    mask[14:18, 30:34] = 2
    mask.tofile(tmp_path / "mask")
    np.array([0, -3.2, 0, 3.2, 100, 0], dtype="<f4").tofile(tmp_path / "rivers")
    rows = []
    export_browser_region(tmp_path, job, lambda n, total: rows.append(n))
    assert rows == [1, 2]
    with ZipFile(tmp_path / "world.zip") as z:
        assert z.testzip() is None
        folder = "Dreamulator_20.0000_10.0000_64x32/"
        assert all(name.startswith(folder) for name in z.namelist())
        assert gzip.decompress(z.read(folder + "level.dat"))[0] == 10
        assert z.read(folder + "region/r.0.0.mca")
        assert z.read(folder + "preview.png").startswith(b"\x89PNG")
        meta = json.loads(z.read(folder + "dreamulator_mc.json"))
        assert meta["climate_driven_biomes"] and meta["trees_placed"] == 0
        assert meta["rivers_cells"] == 58
        assert meta["lake_cells"] == 16
        x, _, z_pos = meta["spawn_xyz"]
        assert mask[z_pos, x] == 0 and z_pos != 16
        assert meta["source_spacing_m"] == 30
        assert meta["north_south_m_per_block"] == 100


def test_reaches_have_metric_width_face_connections_and_stable_junctions() -> None:
    from scipy.ndimage import label

    from dreamulator.map.minecraft_export import channel_ids

    segs = np.array([[[1.5, 1.5], [13.5, 13.5]], [[0, 8.5], [16, 8.5]]])
    flow = np.array([0.001, 10])
    ids = channel_ids(16, 16, segs, flow, (20, 10))
    assert label(ids > 0)[1] == 1
    assert np.flatnonzero(ids[:, 5] == 2).tolist() == [7, 8, 9]
    assert ids[8, 8] == 2
    assert np.array_equal(ids, channel_ids(16, 16, segs[:, ::-1], flow, (20, 10)))
    # An explicit width takes precedence over the hydraulic estimate.
    thin = channel_ids(16, 16, segs, flow, (20, 10), np.array([1, 1]))
    assert (thin[:, 5] == 2).sum() == 1 and label(thin > 0)[1] == 1
    assert (thin[0] == 0).all()


def test_export_writes_river_blocks_and_seals_only_void_edges(tmp_path: Path) -> None:
    from dreamulator.map.minecraft_export import PyramidWater, channel_ids

    q = np.array([10])
    ids = channel_ids(16, 16, np.array([[[0, 8.5], [16, 8.5]]]), q, (10, 10))
    empty = np.zeros_like(ids, dtype=bool)
    water = PyramidWater(empty, ids > 0, ids > 0, empty, ids * 0, ids * 10, None, None, None)
    summary = export_elevation_to_minecraft(
        np.full((16, 16), 10),
        tmp_path,
        span_km=0.16,
        hydrology=water,
        trees=False,
        max_exaggeration=64,
    )
    assert summary.rivers_cells == 48
    level = _read_nbt(gzip.decompress((tmp_path / "level.dat").read_bytes()))["Data"]
    layers = level["WorldGenSettings"]["dimensions"]["minecraft:overworld"]["generator"][
        "settings"
    ]["layers"]
    assert layers == [{"block": "minecraft:air", "height": 1}]
    settings = level["WorldGenSettings"]["dimensions"]["minecraft:overworld"]["generator"][
        "settings"
    ]
    assert settings["biome"] == "minecraft:the_void"
    assert settings["structure_overrides"] == [] and not settings["features"]
    region = (tmp_path / "region/r.0.0.mca").read_bytes()
    assert sum(bool(region[i]) for i in range(3, 4096, 4)) == 1
    start = int.from_bytes(region[:3], "big") * 4096
    chunk = _read_nbt(zlib.decompress(region[start + 5 :]))
    section = next(s for s in chunk["sections"] if s["Y"] == 4)
    states = section["block_states"]
    palette = [item["Name"] for item in states["palette"]]
    # y = 72 is the water surface. Read the encoded block indices from the actual Anvil file.
    bits = max(4, (len(palette) - 1).bit_length())
    per = 64 // bits

    def block(z: int, x: int = 5, y: int = 72) -> str:
        idx = (y - 64) * 256 + z * 16 + x
        return palette[(states["data"][idx // per] >> ((idx % per) * bits)) & ((1 << bits) - 1)]

    assert [z for z in range(16) if block(z) == "minecraft:water"] == [7, 8, 9]
    for edge in (0, 15):
        assert block(8, edge) == "minecraft:barrier"
        assert block(8, edge, 73) == "minecraft:air"
        assert block(3, edge) != "minecraft:barrier"


def test_flat_dry_lowlands_can_grow_trees(tmp_path: Path) -> None:
    land = np.full((64, 64), 5)
    summary = export_elevation_to_minecraft(land, tmp_path, span_km=64)
    assert summary.trees_placed > 0
    sea = export_elevation_to_minecraft(-land, tmp_path / "sea", span_km=64)
    assert sea.trees_placed == 0


def test_seal_handles_corners_chunk_seams_and_higher_adjacent_water() -> None:
    from dreamulator.map.minecraft_export import _water_seal

    land = np.full((48, 64), -32)
    water = np.full_like(land, 62)
    for cz in range(3):
        for cx in range(4):
            cap = _water_seal(land, water, cx, cz)
            if cz == 1 and cx in (1, 2):
                assert cap is None
                continue
            assert cap is not None
            rows, cols = np.mgrid[cz * 16 : cz * 16 + 16, cx * 16 : cx * 16 + 16]
            rim = (rows == 0) | (rows == 47) | (cols == 0) | (cols == 63)
            assert np.all(cap[rim] == 62)
            assert np.all(cap[~rim] < -32)
    water[1, 16] = 103
    left = _water_seal(land, water, 0, 0)
    assert left is not None and left[0, 15] == 103
    assert _water_seal(land, land, 0, 0) is None


def test_shores_distinguish_rock_cold_estuary_and_inland_banks() -> None:
    from dreamulator.map.minecraft_export import (
        _BLK_CLAY,
        _BLK_GRAVEL,
        _BLK_SAND,
        _BLK_STONE,
        PyramidWater,
        _shore_materials,
    )

    elev = np.ones((16, 32))
    elev[:, :5] = -1
    ocean = elev < 0
    t = np.full_like(elev, 12)
    t[:2] = -5
    lakes = np.zeros_like(ocean)
    lakes[9:12, 23:25] = True
    channels = np.zeros_like(ocean)
    channels[7, 5:18] = True
    hyd = PyramidWater(ocean, channels, channels, lakes, elev, channels * 100, None, None, None)
    shore = _shore_materials(elev, ocean, (100, 50), t, hyd)
    assert shore[0, 5] == _BLK_GRAVEL
    assert shore[3, 7] == _BLK_SAND and shore[3, 8] == 0
    assert shore[6, 5] == _BLK_CLAY and shore[7, 14] == _BLK_GRAVEL
    assert shore[9, 23] == _BLK_CLAY and shore[9, 22] == 0
    elev[12:, 5] = 40
    assert _shore_materials(elev, ocean, (100, 50), t, hyd)[13, 5] == _BLK_STONE
    assert not _shore_materials(abs(elev), np.zeros_like(ocean), (100, 50), None, None).any()
    # One shoreline sample at coarse spacing, not an arbitrary two-block strip.
    coarse = _shore_materials(elev, ocean, (550, 550), None, None)
    assert coarse[3, 5] == _BLK_SAND and coarse[3, 6] == 0


def test_street_spawn_can_disable_random_offset(tmp_path: Path) -> None:
    from dreamulator.map.minecraft_export import _write_level_dat

    path = tmp_path / "level.dat"
    for exact in (False, True):
        _write_level_dat(path, "Street", (25, 72, 16), exact_spawn=exact)
        data = _read_nbt(gzip.decompress(path.read_bytes()))["Data"]
        assert [data["Spawn" + axis] for axis in "XYZ"] == [25, 72, 16]
        assert data.get("GameRules", {}) == ({"spawnRadius": "0"} if exact else {})


def test_browser_city_registered_cut_and_street_spawn(tmp_path: Path) -> None:
    import json
    from zipfile import ZipFile

    from dreamulator.map import minecraft_export as mc
    from dreamulator.map.minecraft_city import export_browser_city

    pose = dict(
        corners=[[10, 10], [22, 10], [22, 18], [10, 18]],
        length=12,
        width=8,
        height=8,
        baseElevation=810,
        roof="gable",
        layout=[4, 3, 2, 0],
        roofColor=[155, 95, 65],
    )
    plan = {
        "anchor": {"pixel": [15.5, 15.5]},
        "poses": [pose],
        "hydrology": {"rivers": [dict(points_m=[[50, -130], [50, 130]], width_m=[8, 8])]},
        "streets": {"lines": [{"points": [[-150, 0], [150, 0]], "width_m": 12}]},
        "surroundings": {"farmland": []},
        "parcels": [],
    }
    job = dict(
        size=256,
        width=32,
        height=32,
        dx=10,
        dy=10,
        east=0,
        north=0,
        sea=0,
        spacing=10,
        name="Port",
        world="test",
        branch=None,
        city="port",
        planet="p",
        window="b" * 64,
        source="a" * 64,
        trees=False,
    )
    geometry = tmp_path / "geometry"
    geometry.write_text(json.dumps(plan), encoding="utf-8")
    np.full((32, 32), 810, dtype="<f4").tofile(tmp_path / "height")
    np.full((32, 32), np.nan, dtype="<f4").tofile(tmp_path / "levels")
    palette = tuple(mc._PALETTE)
    with pytest.raises(ValueError, match="extent"):
        export_browser_city(tmp_path, dict(job, east=100))
    with pytest.raises(ValueError, match="fingerprint"):
        export_browser_city(tmp_path, dict(job, source="../invalid"))
    with pytest.raises(ValueError, match="size"):
        export_browser_city(tmp_path, dict(job, size=2048))
    for poses, code in [([], "CITY_EMPTY"), ([dict(pose, height=500)], "CITY_HEIGHT")]:
        geometry.write_text(json.dumps(dict(plan, poses=poses)), encoding="utf-8")
        with pytest.raises(ValueError, match=code):
            export_browser_city(tmp_path, job)
    geometry.write_text(json.dumps(plan), encoding="utf-8")
    progress = []
    export_browser_city(tmp_path, job, lambda row, count: progress.append((row, count)))
    assert palette == mc._PALETTE
    assert progress[-1] == (16, 16)
    with ZipFile(tmp_path / "world.zip") as archive:
        assert archive.testzip() is None
        prefix = archive.namelist()[0].split("/")[0] + "/"
        meta = json.loads(archive.read(prefix + "dreamulator_mc.json"))
        assert meta["buildings"] == 1
        assert meta["source"] == job["source"]
        assert meta["horizontal_m_per_block"] == meta["vertical_scale_m_per_block"] == 1
        assert meta["spawn_xyz"] == [128, 810 - meta["datum_m"], 128]
        level = _read_nbt(gzip.decompress(archive.read(prefix + "level.dat")))["Data"]
        assert level["GameRules"]["spawnRadius"] == "0"
        assert [level["Spawn" + axis] for axis in "XYZ"] == meta["spawn_xyz"]
        region = archive.read(prefix + "region/r.0.0.mca")
        assert sum(region[i] > 0 for i in range(3, 4096, 4)) == 256


def test_city_regions_use_world_chunk_coordinates_and_seal_only_outer_edges(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from dreamulator.map import minecraft_city as city

    ground = np.zeros((1024, 1024), dtype=np.int32)
    top = np.full_like(ground, 2)
    coords = set()
    progress = []

    def capture(cx: int, cz: int, *_: object, **options: object) -> bytes:
        assert (options["seal"] is not None) == (cx in (0, 63) or cz in (0, 63))
        coords.add((cx, cz))
        return bytes((cx, cz))

    monkeypatch.setattr(city.mc, "_encode_chunk_nbt", capture)
    for rz in range(2):
        for rx in range(2):
            chunks = city._chunks(
                rx, rz, ground, ground, top, {}, lambda row, total: progress.append((row, total))
            )
            for (x, z), encoded in chunks:
                assert 0 <= x < 32 and 0 <= z < 32
                assert encoded == bytes((rx * 32 + x, rz * 32 + z))
    assert len(coords) == 4096
    assert progress == [(row, 128) for row in range(1, 129)]
