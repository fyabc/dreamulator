"""Tests for the selection-window truth crop endpoint."""

from __future__ import annotations

import hashlib
import io
import json
from typing import TYPE_CHECKING

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from dreamulator.api_routes import maps
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path

_PREFIX = "/api/worlds/sample/maps/planet_test"
_FULL = np.arange(64 * 128, dtype=np.uint16).reshape(64, 128)


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    manager = WorldManager(tmp_path / "worlds")
    manager.create_world("sample", seed=42)
    planet_dir = tmp_path / "worlds" / "sample" / "maps" / "planet_test"
    (planet_dir / "terrain").mkdir(parents=True)
    Image.fromarray(_FULL).save(planet_dir / "terrain" / "truth.tif")
    meta = {
        "version": 1,
        "width": 128,
        "height": 64,
        "radius_km": 6371.0,
        "encoding": {"dtype": "uint16", "offset_m": -2000.0, "scale_m": 0.1},
        "sha256": hashlib.sha256(_FULL.tobytes()).hexdigest(),
    }
    (planet_dir / "terrain" / "truth.json").write_text(json.dumps(meta), encoding="utf-8")
    monkeypatch.setattr(maps, "_manager", manager)
    app = FastAPI()
    app.include_router(maps.router)
    return TestClient(app)


def test_crop_codes_and_bounds_match_the_full_truth(client: TestClient) -> None:
    res = client.get(f"{_PREFIX}/truth-window", params={"lat": 0, "lon": 0, "span_km": 2000})
    assert res.status_code == 200, res.text
    lon0, lat0, lon1, lat1 = (float(v) for v in res.headers["X-Truth-Bounds"].split(","))
    crop = np.asarray(Image.open(io.BytesIO(res.content)))
    # The bounds are pixel-centre lon/lat of the crop's corner pixels.
    c0 = round((lon0 + 180) / 360 * 128 - 0.5)
    c1 = round((lon1 + 180) / 360 * 128 - 0.5)
    r0 = round((90 - lat0) / 180 * 64 - 0.5)
    r1 = round((90 - lat1) / 180 * 64 - 0.5)
    assert crop.shape == (r1 - r0 + 1, c1 - c0 + 1)
    assert np.array_equal(crop, _FULL[r0 : r1 + 1, c0 : c1 + 1])
    # A 2000 km window at the equator spans about ±9 degrees plus margin.
    assert lon0 < -8 and lon1 > 8 and lat0 > 8 and lat1 < -8
    assert crop.size < _FULL.size


def test_antimeridian_window_falls_back_to_full_raster(client: TestClient) -> None:
    res = client.get(f"{_PREFIX}/truth-window", params={"lat": 0, "lon": 179.9, "span_km": 2000})
    assert res.status_code == 200
    assert "X-Truth-Bounds" not in res.headers
    full = np.asarray(Image.open(io.BytesIO(res.content)))
    assert full.shape == (64, 128)
    assert np.array_equal(full, _FULL)


def test_missing_truth_is_404(client: TestClient, tmp_path: Path) -> None:
    terrain = tmp_path / "worlds" / "sample" / "maps" / "planet_test" / "terrain"
    (terrain / "truth.tif").unlink()
    (terrain / "truth.json").unlink()
    res = client.get(f"{_PREFIX}/truth-window", params={"lat": 0, "lon": 0, "span_km": 200})
    assert res.status_code == 404
