"""Tests for the voxel (Minecraft-style) repository API endpoints."""

from __future__ import annotations

import gzip
import hashlib
import json
import struct
from typing import TYPE_CHECKING

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from dreamulator.api_routes import voxel
from dreamulator.map import voxel_numpy
from dreamulator.map.refinement_grid import make_global_grid, store_dir_for
from dreamulator.map.refinement_store import RefinementStore
from dreamulator.map.refinement_tiers import get_tier, make_truth_tile_provider
from dreamulator.map.voxel_core import recipe_constants
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path

_R = recipe_constants()
_SIDE = int(_R["format"]["chunkSide"])
_SEA = int(_R["seaLevelY"])
_PREFIX = "/api/worlds/sample/maps/planet_test/refinement-repo"


def _make_planet(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, with_tile: bool) -> Path:
    manager = WorldManager(tmp_path / "worlds")
    world_dir = manager.create_world("sample", seed=42)
    planet_dir = world_dir / "maps" / "planet_test"
    (planet_dir / "terrain").mkdir(parents=True)
    raw = np.full((64, 128), 25000, dtype=np.uint16)
    Image.fromarray(raw).save(planet_dir / "terrain" / "truth.tif")
    meta = {
        "version": 1,
        "radius_km": 6371.0,
        "encoding": {"dtype": "uint16", "offset_m": -2000.0, "scale_m": 0.1},
        "sha256": hashlib.sha256(raw.tobytes()).hexdigest(),
    }
    (planet_dir / "terrain" / "truth.json").write_text(json.dumps(meta), encoding="utf-8")
    monkeypatch.setattr(voxel, "_manager", manager)

    if with_tile:
        tier = get_tier("90m")
        grid = make_global_grid(6371.0, coarse_km=tier.coarse_km, tile_stride_cells=4)
        repo_dir = store_dir_for(planet_dir, "90m", tier.coarse_km)
        store = RefinementStore(
            repo_dir,
            grid,
            planet_id="planet_test",
            tile_cells=4,
            pixels_per_cell=tier.pixels_per_cell,
        )
        # Cover a 32×32-block window at (0,0): query the window with the truth
        # provider and persist the refined-equivalent tiles into the store.
        provider = make_truth_tile_provider(planet_dir, pixels_per_cell=tier.pixels_per_cell)
        store.query_window(
            0.0,
            0.0,
            32 * tier.output_m / 1000.0,
            tier_id="90m",
            profile_id="default",
            provider=provider,
            output_px=32,
            output_px_y=32,
        )
    return planet_dir


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    _make_planet(tmp_path, monkeypatch, with_tile=True)
    app = FastAPI()
    app.include_router(voxel.router)
    return TestClient(app)


def _decode_chunk(raw: bytes) -> dict[str, object]:
    magic, version, lod, flags, cx, cz, count, _reserved = struct.unpack("<IHBBiiHH", raw[:20])
    assert magic == 0x31435856
    assert version == _R["format"]["version"]
    return {"lod": lod, "flags": flags, "cx": cx, "cz": cz, "overlays": count}


def test_manifest_204_without_tiles(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _make_planet(tmp_path, monkeypatch, with_tile=False)
    app = FastAPI()
    app.include_router(voxel.router)
    client = TestClient(app)
    res = client.get(f"{_PREFIX}/voxel-manifest", params={"lat": 0, "lon": 0, "span_km": 2.875})
    assert res.status_code == 204


def test_manifest_out_of_coverage_window_is_204_without_preparation(
    client: TestClient, tmp_path: Path
) -> None:
    """A window touching no persisted tile answers 204 before any heavy work.

    The tiles cover (0,0); a window at (60,100) must not build conditioning
    blocks or sample the truth before falling back to the browser engine.
    """
    res = client.get(f"{_PREFIX}/voxel-manifest", params={"lat": 60, "lon": 100, "span_km": 2.875})
    assert res.status_code == 204
    planet_dir = tmp_path / "worlds" / "sample" / "maps" / "planet_test"
    assert not (planet_dir / "refinement" / "voxel").exists()
    assert not (planet_dir / "refinement" / "conditioning").exists()


def test_manifest_truth_tier_is_204(client: TestClient) -> None:
    res = client.get(f"{_PREFIX}/voxel-manifest", params={"lat": 0, "lon": 0, "tier": "truth"})
    assert res.status_code == 204


def test_manifest_invalid_tier_is_422(client: TestClient) -> None:
    res = client.get(f"{_PREFIX}/voxel-manifest", params={"lat": 0, "lon": 0, "tier": "bogus"})
    assert res.status_code == 422


def test_manifest_window_cap_is_422(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(voxel, "_MAX_BLOCKS", 16)
    res = client.get(f"{_PREFIX}/voxel-manifest", params={"lat": 0, "lon": 0, "span_km": 2.875})
    assert res.status_code == 422
    assert "blocks per side" in res.json()["detail"]


def test_manifest_seed_range_is_422(client: TestClient) -> None:
    res = client.get(
        f"{_PREFIX}/voxel-manifest", params={"lat": 0, "lon": 0, "span_km": 2.875, "seed": -1}
    )
    assert res.status_code == 422


def test_manifest_chunk_overview_roundtrip(client: TestClient) -> None:
    res = client.get(
        f"{_PREFIX}/voxel-manifest",
        params={"lat": 0, "lon": 0, "span_km": 2.875, "trees": True, "seed": 42},
    )
    assert res.status_code == 200, res.text
    manifest = res.json()
    assert manifest["schema"] == "voxel-manifest-v1"
    assert manifest["blocksX"] == 32 and manifest["blocksZ"] == 32
    assert manifest["chunksX"] == 2 and manifest["chunksZ"] == 2
    assert manifest["lodLevels"] == 4
    assert manifest["lodGrids"][0] == [2, 2]
    assert manifest["seaLevelY"] == _SEA
    # Flat 500 m land: no climate conditioning prepared, no inland water.
    assert manifest["climateDriven"] is False
    assert manifest["hydrology"] is False
    fingerprint = manifest["fingerprint"]

    # LOD0 overview: 4 chunks, row-major (cz,cx).
    ov = client.get(f"{_PREFIX}/voxel-overview/0", params={"fingerprint": fingerprint})
    assert ov.status_code == 200
    assert ov.headers["content-type"].startswith("application/gzip")
    bundle = gzip.decompress(ov.content)
    count = struct.unpack("<I", bundle[:4])[0]
    assert count == 4
    offsets = [struct.unpack("<I", bundle[4 + i * 4 : 8 + i * 4])[0] for i in range(count)]
    chunks = []
    for i in range(count):
        end = offsets[i + 1] if i + 1 < count else len(bundle)
        chunks.append(bundle[offsets[i] : end])
    coords = [(_decode_chunk(c)["cz"], _decode_chunk(c)["cx"]) for c in chunks]
    assert coords == [(0, 0), (0, 1), (1, 0), (1, 1)]

    # A single LOD0 chunk matches the corresponding overview chunk byte-for-byte.
    single = client.get(f"{_PREFIX}/voxel-chunk/0/1/0", params={"fingerprint": fingerprint})
    assert single.status_code == 200
    assert gzip.decompress(single.content) == chunks[2]

    # The chunk decodes to the flat-land surface (surfY above sea, no water column).
    decoded = voxel_numpy.decode_vxc1(gzip.decompress(single.content))
    surf_y = np.asarray(decoded["surfY"]).reshape(16, 16)
    water_top = np.asarray(decoded["waterTop"]).reshape(16, 16)
    assert int(surf_y.min()) > _SEA
    assert not (water_top > surf_y).any()


def test_chunk_stale_fingerprint_is_409(client: TestClient) -> None:
    res = client.get(f"{_PREFIX}/voxel-chunk/0/0/0", params={"fingerprint": "deadbeefdeadbeef"})
    assert res.status_code == 409


def test_chunk_invalid_lod_is_422(client: TestClient) -> None:
    manifest = client.get(
        f"{_PREFIX}/voxel-manifest", params={"lat": 0, "lon": 0, "span_km": 2.875}
    ).json()
    res = client.get(
        f"{_PREFIX}/voxel-chunk/9/0/0", params={"fingerprint": manifest["fingerprint"]}
    )
    assert res.status_code == 422


def test_chunk_out_of_range_is_422(client: TestClient) -> None:
    manifest = client.get(
        f"{_PREFIX}/voxel-manifest", params={"lat": 0, "lon": 0, "span_km": 2.875}
    ).json()
    res = client.get(
        f"{_PREFIX}/voxel-chunk/0/5/0", params={"fingerprint": manifest["fingerprint"]}
    )
    assert res.status_code == 422


def test_overview_etag_304(client: TestClient) -> None:
    manifest = client.get(
        f"{_PREFIX}/voxel-manifest", params={"lat": 0, "lon": 0, "span_km": 2.875}
    ).json()
    fp = manifest["fingerprint"]
    first = client.get(f"{_PREFIX}/voxel-overview/3", params={"fingerprint": fp})
    etag = first.headers["etag"]
    second = client.get(
        f"{_PREFIX}/voxel-overview/3", params={"fingerprint": fp}, headers={"If-None-Match": etag}
    )
    assert second.status_code == 304
