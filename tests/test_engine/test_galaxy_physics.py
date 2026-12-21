"""Tests for deterministic host galaxy and local stellar neighborhood generation."""

from __future__ import annotations

from typing import TYPE_CHECKING

import yaml

from dreamulator.engine.galaxy_physics import (
    SCHEMA_VERSION,
    generate_galaxy_neighborhood,
    world_galaxy_neighborhood,
)
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path


def test_galaxy_neighborhood_deterministic_and_earth_anchors() -> None:
    a = generate_galaxy_neighborhood(42, host_star_name="Demo Star", host_spectral_class="K")
    b = generate_galaxy_neighborhood(42, host_star_name="Demo Star", host_spectral_class="K")
    assert a == b
    assert a.schema_version == SCHEMA_VERSION
    assert len(a.neighbors) == 120
    assert len(a.bright_sky_stars) == 40
    assert all(s.distance_ly >= 40.0 and s.apparent_magnitude <= 3.0 for s in a.bright_sky_stars)
    assert all(3.5 <= s.distance_ly <= 35.0 for s in a.neighbors)
    assert [s.distance_ly for s in a.neighbors] == sorted(s.distance_ly for s in a.neighbors)

    earth = generate_galaxy_neighborhood(
        0, host_star_name="Sol", host_spectral_class="G", is_earth=True
    )
    assert earth.galaxy.name == "Milky Way"
    names = {s.name for s in earth.neighbors}
    assert "Proxima Centauri" in names
    assert "Sirius A" in names
    assert "Vega" in names
    sky_names = {s.name for s in earth.bright_sky_stars}
    assert {"Canopus", "Betelgeuse", "Rigel", "Polaris"}.issubset(sky_names)


def _write_stellar(world: Path, *, name: str, spectral_class: str) -> None:
    path = world / "layers" / "astronomy" / "input" / "stellar.yaml"
    path.write_text(
        yaml.safe_dump(
            {
                "stars": [
                    {
                        "id": "star_test",
                        "name": name,
                        "spectral_class": spectral_class,
                        "mass": 1.0,
                        "luminosity": 1.0,
                        "radius": 1.0,
                        "temperature": 5000.0,
                    }
                ],
                "orbits": [],
                "bodies": [],
            }
        ),
        encoding="utf-8",
    )


def test_world_galaxy_neighborhood_reads_branch_stellar_input(tmp_path: Path) -> None:
    manager = WorldManager(tmp_path / "worlds")
    world = manager.create_world("galaxy-world", seed=7, template="earthlike")
    _write_stellar(world, name="Root Star", spectral_class="K")
    root = world_galaxy_neighborhood(world, count=30)
    assert root.host_star_name == "Root Star"
    assert root.host_spectral_class == "K"
    assert root.seed == 7
    assert len(root.neighbors) == 30

    branch = world / "branches" / "fork"
    (branch / "layers" / "astronomy" / "input").mkdir(parents=True)
    (branch / "branch.yaml").write_text(
        yaml.safe_dump({"name": "fork", "fork_layer": "astronomy"}), encoding="utf-8"
    )
    _write_stellar(branch, name="Fork Star", spectral_class="M")
    forked = world_galaxy_neighborhood(world, branch="fork", count=20)
    assert forked.host_star_name == "Fork Star"
    assert forked.host_spectral_class == "M"
    assert len(forked.neighbors) == 20
