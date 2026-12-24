"""API tests for city plan catalog and document endpoints (city-plan-v1)."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from dreamulator.api_routes import worlds as worlds_module
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path


def _plan(settlement_id: str) -> dict[str, object]:
    return {
        "schema": "city-plan-v1",
        "version": 1,
        "settlement_id": settlement_id,
        "settlement": {"id": settlement_id, "name": None, "tier": "city"},
        "recipe": {"style": "voronoi", "seed": 42},
        "checks": {"passed": True, "violations": [], "invariants": {}, "building_count": 3},
        "content_sha256": "hash",
    }


def _write(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload), encoding="utf-8")


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    worlds_dir = tmp_path / "worlds"
    world = worlds_dir / "test-world"
    world.mkdir(parents=True)
    (world / "world.yaml").write_text("seed:\n  seed: 1\n", encoding="utf-8")
    _write(
        world / "layers" / "civilization" / "derived" / "cities" / "050088.json",
        _plan("civ/settlement/050088"),
    )
    _write(
        world / "layers" / "civilization" / "derived" / "cities" / "050089.json",
        {**_plan("civ/settlement/050089"), "hydrology": {"source": "local-preview"}},
    )
    branch = world / "branches" / "fork"
    branch.mkdir(parents=True)
    (branch / "branch.yaml").write_text("name: fork\nfork_layer: civilization\n", encoding="utf-8")
    _write(
        branch / "layers" / "civilization" / "derived" / "cities" / "050858.json",
        _plan("civ/settlement/050858"),
    )
    monkeypatch.setattr(worlds_module, "_manager", WorldManager(worlds_dir))
    app = FastAPI()
    app.include_router(worlds_module.router)
    return TestClient(app)


def test_city_catalog_root_and_branch(client: TestClient) -> None:
    root = client.get("/api/worlds/test-world/cities")
    assert root.status_code == 200
    assert [entry["settlement_key"] for entry in root.json()["cities"]] == ["050088"]
    fork = client.get("/api/worlds/test-world/cities?branch=fork")
    assert fork.status_code == 200
    assert [entry["settlement_key"] for entry in fork.json()["cities"]] == ["050858"]


def test_city_plan_document_and_missing(client: TestClient) -> None:
    response = client.get("/api/worlds/test-world/cities/050088")
    assert response.status_code == 200
    assert response.json()["settlement_id"] == "civ/settlement/050088"
    assert client.get("/api/worlds/test-world/cities/050089").status_code == 404
    assert client.get("/api/worlds/test-world/cities/999999").status_code == 404
    assert client.get("/api/worlds/test-world/cities/bad..key").status_code == 404


def test_empty_world_returns_empty_catalog(client: TestClient, tmp_path: Path) -> None:
    empty = tmp_path / "worlds" / "empty-world"
    empty.mkdir(parents=True)
    (empty / "world.yaml").write_text("seed:\n  seed: 1\n", encoding="utf-8")
    response = client.get("/api/worlds/empty-world/cities")
    assert response.status_code == 200
    assert response.json() == {"schema": "city-catalog-v1", "cities": []}
