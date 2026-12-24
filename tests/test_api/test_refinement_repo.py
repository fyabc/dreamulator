"""Tests for the fixed-grid refinement repository API endpoints."""

from __future__ import annotations

import io
import json
from typing import TYPE_CHECKING

import numpy as np
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from dreamulator.api_routes import refinement_repo
from dreamulator.map.refinement_grid import make_global_grid
from dreamulator.map.refinement_store import RefinementStore
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path

    import pytest


def test_refinement_repo_status_empty_and_with_tiles(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = WorldManager(tmp_path / "worlds")
    world_dir = manager.create_world("sample", seed=42)
    planet_dir = world_dir / "maps" / "planet_test"
    planet_dir.mkdir(parents=True)
    monkeypatch.setattr(refinement_repo, "_manager", manager)

    app = FastAPI()
    app.include_router(refinement_repo.router)
    client = TestClient(app)

    url = "/api/worlds/sample/maps/planet_test/refinement-repo/status"
    res = client.get(url)
    assert res.status_code == 200
    body = res.json()
    assert body["conditioning_ready"] is False
    assert body["store_initialized"] is False
    assert body["total_tiles"] == 0
    assert [t["tier_id"] for t in body["tiers"]] == ["truth", "90m", "30m"]

    assert client.get(url, params={"tier": "invalid"}).status_code == 422

    # Populate one tile on eq chart
    grid = make_global_grid(6371.0)
    store = RefinementStore(
        planet_dir / "refinement" / "store",
        grid,
        planet_id="planet_test",
        tile_cells=4,
        pixels_per_cell=16,
    )
    store.put_tile("90m", "default", "eq", 10, 5, np.zeros((64, 64), dtype=np.float32))

    res2 = client.get(url, params={"tier": "90m"})
    assert res2.status_code == 200
    body2 = res2.json()
    assert body2["store_initialized"] is True
    assert body2["total_tiles"] == 1
    eq_cov = next(c for c in body2["charts"] if c["chart_id"] == "eq")
    assert eq_cov["tiles_count"] == 1
    box = eq_cov["tile_boxes"][0]
    assert box["tile_row"] == 10 and box["tile_col"] == 5
    assert box["lat_min"] < box["lat_max"]


def test_hydrology_reads_prepared_90m_climate_and_reports_absence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = WorldManager(tmp_path / "worlds")
    planet = manager.create_world("coast", seed=42) / "maps" / "planet_test"
    (planet / "terrain").mkdir(parents=True)
    Image.fromarray(np.full((8, 16), 500, dtype=np.uint16)).save(planet / "terrain/truth.tif")
    (planet / "terrain/truth.json").write_text(
        json.dumps(
            {
                "radius_km": 6371.0,
                "encoding": {"offset_m": 0.0, "scale_m": 1.0},
                "sha256": "same-truth",
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(refinement_repo, "_manager", manager)
    app = FastAPI()
    app.include_router(refinement_repo.router)
    client = TestClient(app)
    url = "/api/worlds/coast/maps/planet_test/refinement-repo/hydrology-window"
    params = {"lat": 0, "lon": 0, "span_km": 92, "span_km_y": 46, "size": 128, "size_y": 64}
    missing = client.get(url, params=params)
    assert missing.status_code == 409 and "hydrology-build" in missing.json()["detail"]
    params["local_preview"] = 1
    absent = client.get(url, params=params)
    assert absent.status_code == 200
    assert absent.headers["X-Hydrology-Source"] == "local-preview"
    assert absent.headers["X-Hydrology-Weighting"] == "uniform"

    cdir = planet / "refinement/conditioning/truth"
    cdir.mkdir(parents=True)
    (cdir / "conditioning.json").write_text(json.dumps({"coarse_km": 23}), encoding="utf-8")
    chart = make_global_grid(6371.0).chart("eq")
    shape = (chart.height, chart.width)
    sums = []
    for rain in (1500, 600):
        np.savez(
            cdir / "eq.npz",
            elevation_m=np.full(shape, 500, dtype=np.float32),
            temperature_sea_level_c=np.full(shape, 10, dtype=np.float32),
            precipitation_mm=np.full(shape, rain, dtype=np.float32),
        )
        response = client.get(url, params=params)
        assert response.status_code == 200
        assert response.headers["X-Hydrology-Weighting"] == "climate"
        with np.load(io.BytesIO(response.content)) as channels:
            assert channels["runoff_mm"].shape == (64, 128)
            sums.append(channels["runoff_mm"].sum())
    assert sums[0] > sums[1] > 0
    preview = client.get(
        url.replace("hydrology-window", "conditioning-window"),
        params={k: v for k, v in params.items() if k != "size_y"},
    )
    assert preview.status_code == 200
    elevation = np.load(io.BytesIO(preview.content))
    assert elevation.shape == (64, 128)
    np.testing.assert_allclose(elevation, 500, rtol=0, atol=1e-4)
    (cdir / "eq.npz").unlink()
    partial = client.get(url, params=params)
    assert partial.status_code == 200
    assert partial.headers["X-Hydrology-Weighting"] == "uniform"
    assert not list((planet / "refinement/store").rglob("*.npz"))


def _minimal_stale_fixture(tmp_path: Path) -> tuple[TestClient, Path, object, dict[str, object]]:
    """Planet with truth metadata + monthly climate and a matching 90m conditioning."""
    from dreamulator.map.refinement_grid import conditioning_fingerprint_fast

    manager = WorldManager(tmp_path / "worlds")
    world_dir = manager.create_world("sample", seed=42)
    planet = world_dir / "maps" / "planet_test"
    (planet / "terrain").mkdir(parents=True)
    (planet / "climate").mkdir(parents=True)
    (planet / "terrain" / "truth.tif").write_bytes(b"truth-raster")
    (planet / "terrain" / "truth.json").write_text(
        json.dumps({"radius_km": 6371.0, "sha256": "truth-v1"}), encoding="utf-8"
    )
    np.savez(
        planet / "climate" / "climate_monthly.npz",
        t_monthly_c=np.full((4, 12), 15.0, dtype=np.float32),
        p_monthly_mm=np.full((4, 12), 80.0, dtype=np.float32),
    )
    fingerprint = conditioning_fingerprint_fast(planet, coarse_km=23.0)
    cdir = planet / "refinement" / "conditioning" / "90m"
    cdir.mkdir(parents=True)
    (cdir / "conditioning.json").write_text(
        json.dumps({**fingerprint, "built_at": "2020-01-01T00:00:00+00:00"}), encoding="utf-8"
    )
    app = FastAPI()
    app.include_router(refinement_repo.router)
    return TestClient(app), planet, manager, fingerprint


def test_status_staleness_uses_fingerprint_not_mtime(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os

    client, planet, manager, fingerprint = _minimal_stale_fixture(tmp_path)
    monkeypatch.setattr(refinement_repo, "_manager", manager)
    url = "/api/worlds/sample/maps/planet_test/refinement-repo/status"
    fresh = client.get(url, params={"tier": "90m"}).json()
    assert fresh["conditioning_ready"] is True
    assert fresh["conditioning"][0]["stale"] is False
    assert fresh["conditioning"][0]["stale_reason"] is None

    # Touching only the mtime must not mark a valid field stale.
    future = 1_900_000_000.0
    os.utime(planet / "terrain" / "truth.json", (future, future))
    still = client.get(url, params={"tier": "90m"}).json()
    assert still["conditioning_ready"] is True
    assert still["conditioning"][0]["stale"] is False

    # Changing the truth hash marks the conditioning stale and reports why.
    (planet / "terrain" / "truth.json").write_text(
        json.dumps({"radius_km": 6371.0, "sha256": "truth-v2"}), encoding="utf-8"
    )
    stale = client.get(url, params={"tier": "90m"}).json()
    assert stale["conditioning_ready"] is False
    assert stale["conditioning"][0]["stale"] is True
    assert stale["conditioning"][0]["stale_reason"] == "input_fingerprint_mismatch"
    assert stale["conditioning"][0]["truth_sha256"] == fingerprint["truth_sha256"]


def test_status_marks_individual_tiles_stale_and_unreadable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, planet, manager, fingerprint = _minimal_stale_fixture(tmp_path)
    monkeypatch.setattr(refinement_repo, "_manager", manager)
    store = RefinementStore(
        planet / "refinement" / "store" / "90m",
        make_global_grid(6371.0),
        planet_id="planet_test",
        tile_cells=4,
        pixels_per_cell=16,
    )
    tile = np.zeros((64, 64), dtype=np.float32)
    store.put_tile(
        "90m", "default", "eq", 10, 5, tile, provenance={"conditioning_fingerprint": fingerprint}
    )
    store.put_tile(
        "90m",
        "default",
        "eq",
        10,
        6,
        tile,
        provenance={"tier": "truth", "algorithm": "truth-resample", "truth_sha256": "truth-v1"},
    )
    store.put_tile("90m", "default", "eq", 10, 7, tile, provenance={"seed": 42})
    store.put_tile(
        "90m", "default", "eq", 10, 8, tile, provenance={"conditioning_fingerprint": fingerprint}
    )
    (store.root / "tiles" / "90m" / "default" / "eq" / "r0010_c0008.npz").unlink()

    url = "/api/worlds/sample/maps/planet_test/refinement-repo/status"
    body = client.get(url, params={"tier": "90m"}).json()
    assert body["total_tiles"] == 4
    boxes = {b["tile_col"]: b for c in body["charts"] for b in c["tile_boxes"]}
    assert boxes[5]["stale"] is False
    assert boxes[6]["stale"] is False
    assert boxes[7]["stale"] is True and boxes[7]["stale_reason"] == "fingerprint_missing"
    assert boxes[8]["stale"] is True and boxes[8]["stale_reason"] == "unreadable"
    assert body["stale_tiles"] == 2
    assert sum(c["stale_tiles"] for c in body["charts"]) == 2

    # Input drift turns fingerprint-stamped and truth-resample tiles stale too.
    (planet / "terrain" / "truth.json").write_text(
        json.dumps({"radius_km": 6371.0, "sha256": "truth-v2"}), encoding="utf-8"
    )
    drifted = client.get(url, params={"tier": "90m"}).json()
    boxes = {b["tile_col"]: b for c in drifted["charts"] for b in c["tile_boxes"]}
    assert boxes[5]["stale"] is True and boxes[5]["stale_reason"] == "conditioning_stale"
    assert boxes[6]["stale"] is True and boxes[6]["stale_reason"] == "conditioning_stale"
    assert drifted["stale_tiles"] == 4
