"""Geological planet listing shared by the API and the static exporter."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import yaml

from dreamulator.map.manager import MapManager
from dreamulator.resolver import LayerResolver

if TYPE_CHECKING:
    from pathlib import Path


def _catalog_body_to_planet(body: dict[str, Any]) -> dict[str, Any]:
    """Map a merged system-catalog body to the geological ``planets.yaml`` shape."""
    raw_physical = body.get("physical")
    physical: dict[str, Any] = raw_physical if isinstance(raw_physical, dict) else {}
    result: dict[str, Any] = {
        "id": body["id"],
        "name": body.get("name") or body["id"],
        "orbits": body.get("parent_id") or "",
        "planet_type": body.get("body_type") or body.get("planet_type") or "planet",
    }
    for source, target in (
        ("mass_earth", "mass"),
        ("radius_earth", "radius"),
        ("rotation_period_days", "rotation_period_days"),
        ("axial_tilt_deg", "axial_tilt_deg"),
        ("albedo", "albedo"),
    ):
        value = physical.get(source)
        if value is not None:
            result[target] = value
    for key in ("atmosphere", "hydrosphere", "lithosphere"):
        value = body.get(key)
        if isinstance(value, dict) and value:
            result[key] = value
    magnetic = body.get("magnetic_field_strength_ut")
    if magnetic is not None:
        result["magnetic_field_strength"] = magnetic
    return result


def _load_catalog_bodies(world_dir: Path, branch: str | None) -> dict[str, dict[str, Any]]:
    resolver = LayerResolver(world_dir, branch)
    derived = resolver.find_derived_dir("astronomy")
    if derived is None:
        return {}
    path = derived / "system_catalog.yaml"
    if not path.is_file():
        return {}
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError):
        return {}
    bodies = data.get("bodies") if isinstance(data, dict) else None
    if not isinstance(bodies, list):
        return {}
    return {
        str(body["id"]): body
        for body in bodies
        if isinstance(body, dict) and body.get("id") is not None
    }


def geological_planets(world_dir: Path, branch: str | None = None) -> list[dict[str, Any]]:
    """Return authored geological planets plus map-bearing bodies from the catalog.

    ``planets.yaml`` is the authored geological list (normally the simulated
    primary planet).  Reference worlds additionally carry map datasets for
    other bodies (e.g. Earth's Mars/Venus/Moon/Titan); those are added from
    the merged system catalog so the geological tab covers every body with
    map data.  Authored entries keep precedence and order.
    """
    resolver = LayerResolver(world_dir, branch)
    planets_data = resolver.load_layer_yaml("geological", "planets.yaml")
    if isinstance(planets_data, dict) and isinstance(planets_data.get("planets"), list):
        result = [dict(planet) for planet in planets_data["planets"] if isinstance(planet, dict)]
    elif isinstance(planets_data, list):
        result = [dict(planet) for planet in planets_data if isinstance(planet, dict)]
    else:
        result = []

    seen = {str(planet.get("id")) for planet in result if planet.get("id") is not None}
    map_planets = MapManager(world_dir, branch).list_planets_with_maps()
    catalog = _load_catalog_bodies(world_dir, branch)
    for planet_id in map_planets:
        if planet_id in seen:
            continue
        seen.add(planet_id)
        body = catalog.get(planet_id)
        if body is not None:
            result.append(_catalog_body_to_planet(body))
        else:
            result.append(
                {
                    "id": planet_id,
                    "name": planet_id,
                    "orbits": "",
                    "planet_type": "planet",
                }
            )
    return result
