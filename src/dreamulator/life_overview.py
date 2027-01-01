"""Small presentation summaries for ecology and settlements, independent of authored notes."""

from __future__ import annotations

import json
import logging
from collections import Counter
from functools import lru_cache
from typing import TYPE_CHECKING, Any

import numpy as np
import yaml

from dreamulator.discovery import discover
from dreamulator.map.export import load_surface_grid
from dreamulator.map.grid_columns import cell_column, cell_labels
from dreamulator.map.manager import MapManager
from dreamulator.map.models import sanitize_nonfinite
from dreamulator.map.water_bodies import resolve_land_mask
from dreamulator.place_names import name_context, naming_traditions
from dreamulator.resolver import LayerResolver

if TYPE_CHECKING:
    from pathlib import Path

logger = logging.getLogger(__name__)


def _stamp(path: Path) -> tuple[int, int]:
    stat = path.stat()
    return stat.st_mtime_ns, stat.st_size


@lru_cache(maxsize=16)
def _areas(path: Path, stamp: tuple[int, int]) -> tuple[dict[str, float], dict[str, int]]:
    """Cache only totals. Do not retain a grid between requests."""
    cells = load_surface_grid(path).cells
    land = resolve_land_mask(cells) & ~cell_column(cells, "is_lake", bool)
    labels = cell_labels(cells, "biome")[land]
    areas = cell_column(cells, "area_km2")[land]
    if not np.all(np.isfinite(areas) & (areas > 0)):
        raise ValueError("Invalid surface areas")
    names, index = np.unique(labels, return_inverse=True)
    totals = np.bincount(index.ravel(), weights=areas)
    return (
        dict(zip(names.tolist(), totals.tolist(), strict=True)),
        dict(zip(names.tolist(), np.bincount(index.ravel()).tolist(), strict=True)),
    )


def _ecology(path: Path, maps: MapManager) -> dict[str, Any]:
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    planet = data["planet"]
    if (
        not planet["id"]
        or any(c in planet["id"] for c in ("/", "\\", ":"))
        or planet["id"] in (".", "..")
    ):
        raise ValueError("Invalid planet ID")
    counts = {k: n for k, n in data["biome_counts"].items() if k not in ("ocean", "lake") and n}
    result = {
        "planet": planet,
        "land_cells": data["n_land"],
        "provinces": data.get("biogeography", {}).get("n_provinces"),
        "npp": data.get("npp_gc_m2_yr", {}).get("land", {}).get("area_weighted_mean"),
        "biomes": counts,
        "basis": "cells",
    }
    mesh = maps.find_map_artifact(planet["id"], "mesh_combined")
    if mesh and counts:
        areas, mesh_counts = _areas(mesh, _stamp(mesh))
        if mesh_counts == counts:
            result.update(biomes=areas, basis="area")
    return result


def _sources(
    maps: MapManager,
) -> tuple[tuple[str, Path, Path | None, tuple[tuple[int, int], ...]], ...]:
    """Key the small cache by resolved map products, including branch overlays."""
    sources = []
    for planet in maps.list_planets_with_maps():
        meta = maps.find_map_artifact(planet, "map_yaml")
        if meta:
            monthly = maps.find_map_artifact(planet, "climate_monthly_msgpack")
            stamps = tuple(_stamp(f) for f in (meta, monthly) if f)
            sources.append((planet, meta, monthly, stamps))
    return tuple(sources)


@lru_cache(maxsize=16)
def _civilization(
    path: Path,
    stamp: tuple[int, int],
    districts_stamp: tuple[int, int] | None,
    sources: tuple[tuple[str, Path, Path | None, tuple[tuple[int, int], ...]], ...],
) -> dict[str, Any]:
    data = json.loads(path.read_bytes())
    sites = data["settlements"]
    regions = (data.get("naming") or {}).get("regions")
    traditions = naming_traditions(data)
    districts = None
    grid = data.get("grid") or {}
    key = grid.get("network_key")
    if key and districts_stamp:
        network = json.loads(path.with_name("districts.json").read_bytes())
        if network.get("key") == key and network.get("planet") == data["planet"]["id"]:
            districts = len(network["districts"])
    largest = sorted(sites, key=lambda site: (-site["population"], site["id"]))[:5]
    deck = None
    for planet, meta, monthly, _ in sources:
        if planet == data["planet"]["id"]:
            try:
                deck = discover(data, meta, monthly)
            except (OSError, ValueError, KeyError, TypeError, AttributeError, yaml.YAMLError):
                logger.warning("Discovery cards unavailable for %s", planet, exc_info=True)
            break
    return {
        "discover": sanitize_nonfinite(deck),
        "planet": data["planet"],
        "population": sum(site["population"] for site in sites),
        "supported_population": (data.get("summary") or {}).get("total_supported_population"),
        "capacity": grid.get("capacity_persons"),
        "tiers": dict(Counter(site["tier"] for site in sites)),
        "districts": districts,
        "regions": len(regions) if isinstance(regions, list) else None,
        "largest": [
            {
                **{k: site.get(k) for k in ("id", "name", "tier", "population")},
                **name_context(site, traditions),
            }
            for site in largest
        ],
    }


def life_overview(world_dir: Path, branch: str | None = None) -> dict[str, Any]:
    """Resolve the official products once per scope. A broken layer must not hide the other."""
    resolver = LayerResolver(world_dir, branch)
    result: dict[str, Any] = {"ecology": None, "civilization": None}
    for layer, filename in (
        ("ecology", "ecology_summary.yaml"),
        ("civilization", "settlements.json"),
    ):
        try:
            directory = resolver.find_derived_dir(layer)
            if not directory or not (path := directory / filename).is_file():
                continue
            if layer == "ecology":
                result[layer] = sanitize_nonfinite(_ecology(path, MapManager(world_dir, branch)))
            else:
                districts = directory / "districts.json"
                try:
                    sources = _sources(MapManager(world_dir, branch))
                except (OSError, ValueError, KeyError, TypeError, AttributeError, yaml.YAMLError):
                    logger.warning(
                        "Cannot read discovery sources for %s", world_dir.name, exc_info=True
                    )
                    sources = ()
                result[layer] = _civilization(
                    path, _stamp(path), _stamp(districts) if districts.is_file() else None, sources
                )
        except (OSError, ValueError, KeyError, TypeError, AttributeError, yaml.YAMLError):
            logger.warning("Cannot read %s summary for %s", layer, world_dir.name, exc_info=True)
            result[layer] = {"error": True}
    return result
