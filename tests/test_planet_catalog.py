"""Geological planet listing: authored planets plus map-bearing catalog bodies."""

from __future__ import annotations

from typing import TYPE_CHECKING

import yaml

from dreamulator.planet_catalog import geological_planets

if TYPE_CHECKING:
    from pathlib import Path


def _write(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(payload, allow_unicode=True), encoding="utf-8")


def test_geological_planets_adds_map_bodies_from_catalog(tmp_path: Path, monkeypatch) -> None:
    world = tmp_path / "earth"
    _write(
        world / "layers/geological/input/planets.yaml",
        {
            "planets": [
                {
                    "id": "planet_earth",
                    "name": "Earth",
                    "orbits": "star_sol",
                    "planet_type": "terrestrial",
                    "mass": 1.0,
                    "radius": 1.0,
                }
            ]
        },
    )
    _write(
        world / "layers/astronomy/derived/system_catalog.yaml",
        {
            "bodies": [
                {
                    "id": "planet_mars",
                    "name": "Mars",
                    "body_type": "planet",
                    "parent_id": "star_sol",
                    "physical": {
                        "mass_earth": 0.107,
                        "radius_earth": 0.532,
                        "rotation_period_days": 1.026,
                        "axial_tilt_deg": 25.19,
                        "albedo": 0.17,
                    },
                },
                {
                    "id": "satellite_moon",
                    "name": "Moon",
                    "body_type": "natural_satellite",
                    "parent_id": "planet_earth",
                    "physical": {"mass_earth": 0.0123, "radius_earth": 0.273},
                },
            ]
        },
    )
    monkeypatch.setattr(
        "dreamulator.planet_catalog.MapManager.list_planets_with_maps",
        lambda _self: ["planet_earth", "planet_mars", "satellite_moon"],
    )

    planets = geological_planets(world)

    assert [planet["id"] for planet in planets] == [
        "planet_earth",
        "planet_mars",
        "satellite_moon",
    ]
    mars = planets[1]
    assert mars["name"] == "Mars"
    assert mars["orbits"] == "star_sol"
    assert mars["planet_type"] == "planet"
    assert mars["mass"] == 0.107
    assert mars["radius"] == 0.532
    assert mars["albedo"] == 0.17


def test_geological_planets_keeps_map_body_without_catalog_entry(
    tmp_path: Path, monkeypatch
) -> None:
    world = tmp_path / "world"
    _write(world / "layers/geological/input/planets.yaml", {"planets": []})
    monkeypatch.setattr(
        "dreamulator.planet_catalog.MapManager.list_planets_with_maps",
        lambda _self: ["planet_x"],
    )
    assert geological_planets(world) == [
        {"id": "planet_x", "name": "planet_x", "orbits": "", "planet_type": "planet"}
    ]
