"""API tests for GET /api/worlds/{world}/settlements (G4 phase 1A)."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from fastapi import FastAPI
from fastapi.testclient import TestClient

from dreamulator.api_routes import worlds as worlds_module
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path

import pytest


def _settlement(cell_id: int, name: str | None = None) -> dict[str, object]:
    return {
        "id": f"civ/settlement/s{cell_id:016x}",
        "cell_id": cell_id,
        "lon": 10.0,
        "lat": 20.0,
        "cell_lon": 10.0,
        "cell_lat": 20.0,
        "site": {"lon": 10.0, "lat": 20.0, "precision": "cell_centroid", "elevation_m": 100.0},
        "name": name,
        "tier": "town",
        "population": 2000,
        "supported_population": 20000,
        "rural_population": 18000,
        "functions": ["farm"],
        "primary_function": "farm",
        "water_source": {
            "kind": "ocean",
            "basis": "mesh_shore",
            "cell_id": 0,
            "distance_km": None,
            "evidence": {"water_cell_id": 0},
        },
        "hinterland": {
            "cell_count": 1,
            "area_km2": 1000.0,
            "cell_ids": [cell_id],
            "capacity_persons": 20000,
        },
        "scores": {},
        "parent": None,
        "source": "generated",
    }


def _document(cell_id: int, name: str | None = None) -> dict[str, object]:
    return {
        "schema": "settlements-v3",
        "planet": {"id": "planet_x", "name": "Planet X"},
        "algorithm": {"name": "capacity_central_place_allocation", "version": 1},
        "config": {},
        "inputs": {"mesh_cells_sha256": "abc", "hydrology": []},
        "summary": {
            "n_settlements": 1,
            "total_population": 2000,
            "total_supported_population": 20000,
            "by_tier": {"town": 1},
            "by_function": {"farm": 1},
            "excluded_candidates": {},
            "rank_size_slope": None,
            "violations": 0,
        },
        "settlements": [_settlement(cell_id, name)],
    }


def _write(path: Path, payload: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload), encoding="utf-8")


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    worlds_dir = tmp_path / "worlds"
    world = worlds_dir / "test-world"
    world.mkdir(parents=True)
    (world / "world.yaml").write_text("seed:\n  seed: 1\n", encoding="utf-8")
    _write(world / "layers" / "civilization" / "derived" / "settlements.json", _document(1, "Root"))
    branch_root = world / "branches" / "fork"
    (branch_root / "layers" / "civilization" / "derived").mkdir(parents=True)
    (branch_root / "branch.yaml").write_text(
        "name: fork\nfork_layer: civilization\n", encoding="utf-8"
    )
    _write(
        branch_root / "layers" / "civilization" / "derived" / "settlements.json",
        _document(2, "Branch"),
    )
    monkeypatch.setattr(worlds_module, "_manager", WorldManager(worlds_dir))
    app = FastAPI()
    app.include_router(worlds_module.router)
    return TestClient(app)


def test_root_settlements(client: TestClient) -> None:
    response = client.get("/api/worlds/test-world/settlements")
    assert response.status_code == 200
    assert response.json()["settlements"][0]["name"] == "Root"


def test_build_names_are_read_only_and_joined_by_planet(client: TestClient, tmp_path: Path) -> None:
    from dreamulator.city.catalog import apply_settlement_names

    root = tmp_path / "worlds" / "test-world"
    (root / "world.yaml").write_text(
        "metadata:\n  name: test-world\n  created: '2026-01-01'\n"
        "  modified: '2026-01-01'\nseed:\n  seed: 42\n",
        encoding="utf-8",
    )
    path = root / "layers/civilization/derived/settlements.json"
    _write(path, _document(12, "Riverport"))
    original = path.read_bytes()
    data = client.get("/api/worlds/test-world/settlements").json()
    name = data["settlements"][0]["name"]
    assert name == "Riverport"
    assert path.read_bytes() == original
    catalog = {
        "cities": [
            {
                "planet": planet,
                "settlement_id": "civ/settlement/s000000000000000c",
                "settlement": {},
            }
            for planet in ("planet_x", "elsewhere")
        ]
    }
    apply_settlement_names(catalog, data)
    assert catalog["cities"][0]["settlement"] == {"name": name}
    data["settlements"][0].update(name_zh="河港", naming_center_id="center")
    data["naming"] = {"regions": [{"center_id": "center", "tradition": "fjord"}]}
    apply_settlement_names(catalog, data)
    assert catalog["cities"][0]["settlement"] == {
        "name": name,
        "name_zh": "河港",
        "tradition": "fjord",
    }
    assert catalog["cities"][1]["settlement"] == {}


def test_branch_settlements(client: TestClient) -> None:
    response = client.get("/api/worlds/test-world/settlements?branch=fork")
    assert response.status_code == 200
    assert response.json()["settlements"][0]["name"] == "Branch"


def test_missing_settlements_returns_null(client: TestClient, tmp_path: Path) -> None:
    empty = tmp_path / "worlds" / "empty-world"
    empty.mkdir(parents=True)
    (empty / "world.yaml").write_text("seed:\n  seed: 1\n", encoding="utf-8")
    response = client.get("/api/worlds/empty-world/settlements")
    assert response.status_code == 200
    assert response.json() is None


@pytest.mark.parametrize("kind", ["roads", "districts", "shipping"])
def test_network_read_is_branch_scoped(client: TestClient, tmp_path: Path, kind: str) -> None:
    root = tmp_path / "worlds" / "test-world"
    endpoint = f"/api/worlds/test-world/civilization/{kind}"
    assert client.get(endpoint).json() is None
    for base, branch in ((root, "root"), (root / "branches/fork", "fork")):
        _write(
            base / f"layers/civilization/derived/{kind}.json",
            {"key": branch, "schema": kind + "-v1"},
        )
    assert client.get(endpoint).json()["key"] == "root"
    assert client.get(endpoint + "?branch=fork").json()["key"] == "fork"
    assert client.get("/api/worlds/test-world/civilization/other").status_code == 422
