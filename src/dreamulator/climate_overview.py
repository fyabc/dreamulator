"""Small, branch-aware climate statistics shared by the API and static export."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

import yaml

from dreamulator.map.koppen_product import has_observed_koppen
from dreamulator.map.layout import PlanetLayout
from dreamulator.map.manager import MapManager
from dreamulator.map.models import sanitize_nonfinite
from dreamulator.resolver import LayerResolver

if TYPE_CHECKING:
    from pathlib import Path

_FIELDS = (
    "planet",
    "temperature_C",
    "precipitation_mm",
    "koppen_classes",
    "seasonal_range_C",
    "climate_solver",
    "climate_source",
)


def climate_overview(world_dir: Path, branch: str | None = None) -> dict[str, Any] | None:
    """Read the published statistics without opening meshes, rasters or trial files."""
    derived = LayerResolver(world_dir, branch).find_derived_dir("climate")
    if derived and (path := derived / "climate_summary.yaml").is_file():
        raw = yaml.safe_load(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            return {key: sanitize_nonfinite(raw[key]) for key in _FIELDS if key in raw} or None

    # The observation importer records actual raster extrema. Generated PNG bounds
    # are encoding limits and must never stand in for missing model statistics.
    maps = MapManager(world_dir, branch)
    for planet in maps.list_planets_with_maps():
        for directory in maps.map_overlay_dirs(planet):
            metadata = PlanetLayout.for_planet(directory, planet).read_path("climate_metadata_json")
            if not metadata:
                continue
            if has_observed_koppen(directory):
                return _observations(planet, metadata)
            break
    return None


def _observations(planet: str, metadata: Path) -> dict[str, Any]:
    raw = json.loads(metadata.read_text(encoding="utf-8"))
    result: dict[str, Any] = {
        "planet": {"id": planet},
        "climate_source": "observed",
        "source": raw.get("source"),
        "koppen_classes": raw.get("koppen_classes", []),
    }
    for field, key in (
        ("temperature_C", "temperature_range_c"),
        ("precipitation_mm", "precipitation_range_mm"),
    ):
        bounds = raw.get(key)
        if isinstance(bounds, list) and len(bounds) == 2:
            result[field] = {"global": {"min": bounds[0], "max": bounds[1]}}
    return {key: sanitize_nonfinite(value) for key, value in result.items()}
