"""Branch management preserves the base world's data and inherited branches."""

from __future__ import annotations

from typing import TYPE_CHECKING

from fastapi import FastAPI
from fastapi.testclient import TestClient

from dreamulator.api_routes import worlds as worlds_route
from dreamulator.branch_manager import BranchManager
from dreamulator.build_jobs import local_compute_slot
from dreamulator.models.layers import Layer
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path

    import pytest


def test_delete_branch_keeps_root_and_checks_dependents(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = WorldManager(tmp_path)
    world = manager.create_world("sample", template="minimal", seed=42)
    monkeypatch.setattr(worlds_route, "_manager", manager)
    app = FastAPI()
    app.include_router(worlds_route.router)
    client = TestClient(app)
    branches = BranchManager(world)
    parent = branches.create_branch("terrain", Layer.GEOLOGICAL)
    child = branches.create_branch("cooler", Layer.CLIMATE, parent="terrain")
    base = "/api/worlds/sample/branches"
    original = (world / "world.yaml").read_bytes()
    root_settings = world / "layers/geological/input/terrain_config.yaml"
    settings = root_settings.read_bytes()

    response = client.delete(f"{base}/terrain")
    assert response.status_code == 409
    assert response.json()["detail"] == "branch_has_children"
    assert parent.is_dir() and child.is_dir()

    with local_compute_slot:
        response = client.delete(f"{base}/cooler")
        assert response.status_code == 409
        assert response.json()["detail"] == "branch_busy"
        assert child.is_dir()

    assert client.delete(f"{base}/cooler").status_code == 204
    assert not child.exists()
    assert parent.is_dir()
    assert client.delete(f"{base}/cooler").status_code == 404
    assert [branch["name"] for branch in client.get(base).json()["data"]] == ["terrain"]
    assert (world / "world.yaml").read_bytes() == original
    assert root_settings.read_bytes() == settings


def test_create_branch_from_selected_parent_without_editing_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = WorldManager(tmp_path)
    world = manager.create_world("sample", template="minimal", seed=42)
    monkeypatch.setattr(worlds_route, "_manager", manager)
    branches = BranchManager(world)
    parent = branches.create_branch("terrain", Layer.GEOLOGICAL) / "branch.yaml"
    original = parent.read_bytes()
    app = FastAPI()
    app.include_router(worlds_route.router)
    client = TestClient(app)
    base = "/api/worlds/sample/branches"
    request = {"name": "cooler", "parent": "terrain", "fork_layer": "climate"}

    response = client.post(base, json=request)
    assert response.status_code == 201
    created = branches.get_branch("cooler")
    assert created.parent == "terrain"
    assert created.fork_layer is Layer.CLIMATE
    assert parent.read_bytes() == original
    assert list((branches.branch_dir("cooler") / "layers/climate/input").iterdir()) == []
    assert client.post(base, json=request).json()["detail"] == "branch_exists"
    assert (
        client.post(base, json={**request, "name": "new", "parent": "missing"}).status_code == 404
    )
