"""API galaxy neighborhood matches the shared world/branch generator."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient

from dreamulator.api_routes import worlds as worlds_route
from dreamulator.engine.galaxy_physics import world_galaxy_neighborhood
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path


@pytest.fixture
def workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, Path]:
    manager = WorldManager(tmp_path / "worlds")
    world = manager.create_world("galaxy-world", seed=7, template="earthlike")
    monkeypatch.setattr(worlds_route, "_manager", manager)
    api = FastAPI()
    api.include_router(worlds_route.router)
    return TestClient(api), world


def test_galaxy_neighborhood_endpoint_matches_shared_helper(
    workspace: tuple[TestClient, Path],
) -> None:
    client, world = workspace
    response = client.get("/api/worlds/galaxy-world/galaxy-neighborhood", params={"count": 30})
    assert response.status_code == 200, response.text
    assert response.json() == world_galaxy_neighborhood(world, count=30).model_dump(mode="json")

    branch = world / "branches" / "fork"
    (branch / "layers" / "astronomy" / "input").mkdir(parents=True)
    (branch / "branch.yaml").write_text(
        yaml.safe_dump({"name": "fork", "fork_layer": "astronomy"}), encoding="utf-8"
    )
    (branch / "layers" / "astronomy" / "input" / "stellar.yaml").write_text(
        yaml.safe_dump(
            {
                "stars": [
                    {
                        "id": "star_fork",
                        "name": "Fork Star",
                        "spectral_class": "M",
                        "mass": 0.5,
                        "luminosity": 0.1,
                        "radius": 0.5,
                        "temperature": 3500.0,
                    }
                ],
                "orbits": [],
                "bodies": [],
            }
        ),
        encoding="utf-8",
    )
    forked = client.get(
        "/api/worlds/galaxy-world/galaxy-neighborhood",
        params={"count": 20, "branch": "fork"},
    )
    assert forked.status_code == 200, forked.text
    assert forked.json() == world_galaxy_neighborhood(world, branch="fork", count=20).model_dump(
        mode="json"
    )
    assert client.get("/api/worlds/no-such/galaxy-neighborhood").status_code == 404


def test_temporary_astronomy_seed_drives_sky_and_galaxy(workspace: tuple[TestClient, Path]) -> None:
    from dreamulator.engine import get_all_engines
    from dreamulator.engine.pipeline import run_pipeline
    from dreamulator.engine.sky_background import enrich_sky_background

    client, world = workspace
    for seed in (0, 7):
        run_pipeline(get_all_engines(), world, seed, only_engine="astronomy")
        raw = yaml.safe_load((world / "layers/astronomy/derived/sky_background.yaml").read_bytes())
        expected = enrich_sky_background(raw, seed=seed, world_name=world.name)
        endpoint = "/api/worlds/galaxy-world/"
        assert client.get(endpoint + "sky/background").json() == expected
        assert client.get(endpoint + "galaxy-neighborhood").json()["seed"] == seed
