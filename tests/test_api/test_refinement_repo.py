"""Tests for the fixed-grid refinement repository API endpoints."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from fastapi import FastAPI
from fastapi.testclient import TestClient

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
