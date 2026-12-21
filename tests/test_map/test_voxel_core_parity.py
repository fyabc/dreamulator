"""Parity between the shared TS voxel core and the parity-pinned numpy dual.

The TS core (`frontend/src/voxel-core/`) is canonical; `map/voxel_numpy.py` reproduces
it for the Minecraft exporter and parity tests. These tests pin the agreement (multi-end
principle 2/6):
hash RNG bit-exactness, fbm, window scalars, column stacks, climate biomes, chunk
fields, and VXC1 format cross-decode. Skipped without Node >= 22.18.
"""

from __future__ import annotations

import base64

import numpy as np
import pytest

from dreamulator.map import voxel_core, voxel_numpy
from dreamulator.map.node_runtime import node_ts_runtime

pytestmark = pytest.mark.skipif(node_ts_runtime() is None, reason="Node >= 22.18 required")


def test_recipe_mirror_matches_json() -> None:
    constants = voxel_core.recipe_constants()
    mirror = voxel_core.reference_evaluate(
        "hashDraw", [{"seed": 1, "salt": 1, "x": 0, "z": 0, "i": 0}]
    )
    assert isinstance(mirror, list)
    assert constants["schema"] == "voxel-recipe-v1"
    assert len(constants["palette"]) == 34
    assert len(constants["blockColors"]) == 34


def test_hash_draw_bit_exact() -> None:
    points = [
        {"seed": 42, "salt": 1001, "x": 17, "z": 23, "i": 0},
        {"seed": 42, "salt": 1003, "x": 100, "z": 200, "i": 0},
        {"seed": 7, "salt": 1006, "x": 3, "z": 5, "i": 0},
        {"seed": 42, "salt": 0, "x": 1234, "z": 5678, "i": 0},
    ]
    ts = voxel_core.reference_evaluate("hashDraw", points)
    for p, t in zip(points, ts, strict=True):
        n = voxel_numpy.hash_draw(p["seed"], p["salt"], p["x"], p["z"], p["i"])
        assert n == pytest.approx(t, abs=1e-12)


def test_ore_hash_bit_exact() -> None:
    points = [{"gx": 100, "y": 20, "gz": 200, "seed": 42}, {"gx": 5, "y": -30, "gz": 7, "seed": 42}]
    ts = voxel_core.reference_evaluate("oreHash", points)
    for p, t in zip(points, ts, strict=True):
        assert voxel_numpy.ore_hash(p["gx"], p["y"], p["gz"], p["seed"]) == t


def test_fbm_patch_matches() -> None:
    ts = voxel_core.reference_evaluate(
        "fbm", [{"height": 16, "width": 16, "seed": 142, "originX": 16, "originZ": 32}]
    )[0]
    np_out = voxel_numpy.fbm_value_noise_2d(16, 16, 142, 16, 32)
    np.testing.assert_allclose(np_out.ravel(), np.array(ts), atol=1e-5)


def test_window_scalars_match() -> None:
    rng = np.random.default_rng(0)
    elev = rng.uniform(-100, 800, size=(64, 64)).astype(np.float32)
    n = voxel_numpy.window_scalars(elev, 64, 64, span_km=10.0)
    points = [
        {
            "n": 64 * 64,
            "blocksZ": 64,
            "blocksX": 64,
            "spanKm": 10.0,
            **{f"e{i}": float(elev.ravel()[i]) for i in range(64 * 64)},
        }
    ]
    t = voxel_core.reference_evaluate("windowScalars", points)[0]
    assert n["vScale"] == pytest.approx(t["vScale"], abs=1e-9)
    assert n["maxY"] == t["maxY"]
    assert n["baseLandY"] == t["baseLandY"]
    assert n["effSnowline"] == t["effSnowline"]
    assert n["coniferY"] == t["coniferY"]
    assert n["beachBand"] == t["beachBand"]


def test_climate_biomes_match() -> None:
    t = [25, 25, -5, 15, 12, 20]
    p = [100, 2500, 800, 1000, 600, 300]
    e = [50, 50, 50, -50, 30, 80]
    sl = [0.1, 0.1, 0.1, 0.1, 0.5, 1.2]
    base = [3, 3, 3, 0, 3, 3]
    n = voxel_numpy_climate(t, p, e, sl, base)
    points = [
        {
            "n": 6,
            **{f"t{i}": t[i] for i in range(6)},
            **{f"p{i}": p[i] for i in range(6)},
            **{f"e{i}": e[i] for i in range(6)},
            **{f"sl{i}": sl[i] for i in range(6)},
            **{f"b{i}": base[i] for i in range(6)},
        }
    ]
    ts = voxel_core.reference_evaluate("climateBiomeIds", points)[0]
    assert list(n) == list(ts)


def voxel_numpy_climate(t, p, e, sl, base):
    from dreamulator.map.mc_world_channels import climate_biome_ids

    return climate_biome_ids(
        np.array(t, dtype=np.float64),
        np.array(p, dtype=np.float64),
        np.array(e, dtype=np.float64),
        np.array(sl),
        base_biomes=np.array(base, dtype=np.uint8),
    )


def _synthetic_patch():
    halo = 6
    ps = 16 + 2 * halo
    rng = np.random.default_rng(3)
    elev = rng.uniform(-80, 600, size=(ps, ps)).astype(np.float32)
    scalars = voxel_numpy.window_scalars(elev, ps, ps, span_km=10.0)
    return elev, scalars, halo, ps


def test_chunk_fields_match() -> None:
    elev, scalars, halo, ps = _synthetic_patch()
    n = voxel_numpy.chunk_fields(elev, scalars, 2, 3, 42, halo, 3000.0, trees=True)
    params = {
        "elevPatch": elev.ravel().tolist(),
        "scalars": scalars,
        "cx": 2,
        "cz": 3,
        "seed": 42,
        "halo": halo,
        "riverOnset": 3000.0,
        "trees": True,
    }
    t = voxel_core.chunk_fields_ref(params)
    np.testing.assert_array_equal(n["surfY"].ravel(), np.array(t["surfY"]))
    np.testing.assert_array_equal(n["surfBlock"].ravel(), np.array(t["surfBlock"]))
    np.testing.assert_array_equal(n["waterTop"].ravel(), np.array(t["waterTop"]))
    np.testing.assert_array_equal(n["biome4"].ravel(), np.array(t["biome4"]))
    np.testing.assert_array_equal(n["border"], np.array(t["border"]))
    assert sorted(map(tuple, n["overlays"])) == sorted(map(tuple, t["overlays"]))


def test_vxc1_cross_decode() -> None:
    elev, scalars, halo, _ = _synthetic_patch()
    n = voxel_numpy.chunk_fields(elev, scalars, 2, 3, 42, halo, 3000.0, trees=True)
    raw = voxel_numpy.encode_vxc1(n, 2, 3, 0, 0)
    decoded = voxel_core.decode_chunk_base64(base64.b64encode(raw).decode())
    assert decoded["cx"] == 2 and decoded["cz"] == 3
    np.testing.assert_array_equal(n["surfY"].ravel(), np.array(decoded["surfY"]))
    np.testing.assert_array_equal(n["surfBlock"].ravel(), np.array(decoded["surfBlock"]))
    np.testing.assert_array_equal(n["waterTop"].ravel(), np.array(decoded["waterTop"]))
    np.testing.assert_array_equal(n["biome4"].ravel(), np.array(decoded["biome4"]))
    assert sorted(map(tuple, n["overlays"])) == sorted(map(tuple, decoded["overlays"]))


def test_vxc1_numpy_reader_roundtrip() -> None:
    elev, scalars, halo, _ = _synthetic_patch()
    n = voxel_numpy.chunk_fields(elev, scalars, 2, 3, 42, halo, 3000.0, trees=True)
    raw = voxel_numpy.encode_vxc1(n, 2, 3, 1, 7)
    d = voxel_numpy.decode_vxc1(raw)
    assert (d["cx"], d["cz"], d["lod"], d["flags"]) == (2, 3, 1, 7)
    np.testing.assert_array_equal(n["surfY"], d["surfY"])
    np.testing.assert_array_equal(n["surfBlock"], d["surfBlock"])
    np.testing.assert_array_equal(n["waterTop"], d["waterTop"])
    np.testing.assert_array_equal(n["biome4"].ravel(), d["biome4"])
    np.testing.assert_array_equal(n["border"], d["border"])
    np.testing.assert_array_equal(n["borderWater"], d["borderWater"])
    assert sorted(map(tuple, n["overlays"])) == sorted(map(tuple, d["overlays"]))


def test_overview_cross_decode() -> None:
    elev, scalars, halo, _ = _synthetic_patch()
    chunks = [
        voxel_numpy.encode_vxc1(
            voxel_numpy.chunk_fields(elev, scalars, cx, cz, 42, halo, 3000.0, trees=False),
            cx,
            cz,
            2,
            0,
        )
        for cz in range(2)
        for cx in range(3)
    ]
    bundle = voxel_numpy.encode_overview(chunks)
    decoded = voxel_core.decode_overview_base64(base64.b64encode(bundle).decode())
    assert decoded["count"] == 6
    coords = [(c["cz"], c["cx"], c["lod"]) for c in decoded["chunks"]]
    assert coords == [(cz, cx, 2) for cz in range(2) for cx in range(3)]
