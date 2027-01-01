"""Index and public summary helpers for generated city plans (city-plan-v1)."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pathlib import Path

from dreamulator.entity_ids import entity_url_key
from dreamulator.place_names import name_context, naming_traditions

CITY_CATALOG_SCHEMA = "city-catalog-v1"


def _as_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def is_local_preview(plan: dict[str, Any]) -> bool:
    """A custom profile can place a preview alongside published plans."""
    water = _as_dict(plan.get("hydrology"))
    if water.get("source") == "local-preview":
        return True
    if not _as_dict(plan.get("tile")).get("window"):
        return water.get("water_mode") is not None or water.get("source") == "joint-window"
    mode = water.get("water_mode")
    return not (
        water.get("source") == "joint-window"
        and mode in ("strict", "simple")
        and water.get("strict_verified") is (mode == "strict")
    )


def summarize_city_plan(
    plan: dict[str, Any], *, settlement_key: str | None = None
) -> dict[str, Any]:
    """Build one catalog entry from a city-plan-v1 document."""
    settlement = _as_dict(plan.get("settlement"))
    recipe = _as_dict(plan.get("recipe"))
    checks = _as_dict(plan.get("checks"))
    anchor = _as_dict(plan.get("anchor"))
    tile = _as_dict(plan.get("tile"))
    hydrology = _as_dict(plan.get("hydrology"))
    lakes = _as_dict(hydrology.get("lakes"))
    land_use = _as_dict(recipe.get("land_use"))
    settlement_id = str(settlement.get("id") or plan.get("settlement_id") or "")
    key = settlement_key or (entity_url_key(settlement_id) if settlement_id else "")
    return {
        "settlement_id": settlement_id,
        "settlement_key": key,
        "planet": plan.get("planet"),
        "world": plan.get("world"),
        "settlement": {
            "id": settlement_id,
            "name": settlement.get("name"),
            "tier": settlement.get("tier"),
        },
        "style": recipe.get("style"),
        "seed": recipe.get("seed"),
        "anchor": {
            "lat": anchor.get("lat"),
            "lon": anchor.get("lon"),
            "elevation_m": anchor.get("elevation_m"),
            "water_kind": anchor.get("water_kind"),
        },
        "tile": {
            "tier_id": tile.get("tier_id"),
            "chart_id": tile.get("chart_id"),
            "tile_row": tile.get("tile_row"),
            "tile_col": tile.get("tile_col"),
            "dx_m": tile.get("dx_m"),
            **{k: tile[k] for k in ("parent", "pair", "window") if k in tile},
        },
        "counts": {
            "blocks": checks.get("block_count", 0),
            "parcels": checks.get("parcel_count", 0),
            "buildings": checks.get("building_count", 0),
            "streets": checks.get("street_count", 0),
            "bridges": checks.get("bridge_count", 0),
            "villages": checks.get("village_count", 0),
            "lake_polygons": checks.get("lake_polygon_count", lakes.get("polygon_count", 0)),
        },
        "population": recipe.get("population"),
        "area_km2": recipe.get("area_km2"),
        "city_radius_m": recipe.get("city_radius_m"),
        "land_use_share": land_use.get("share", {}),
        "checks": {
            "passed": checks.get("passed"),
            "violations": checks.get("violations", []),
            "invariants": checks.get("invariants", {}),
        },
        "content_sha256": plan.get("content_sha256"),
        "schema": plan.get("schema"),
    }


def apply_settlement_names(catalog: dict[str, Any], document: dict[str, Any] | None) -> None:
    """Join current names by planet and ID without rewriting hashed city plans."""
    if not catalog["cities"] or not document:
        return
    planet = document.get("planet", {}).get("id")
    names = {row["id"]: row for row in document.get("settlements", [])}
    traditions = naming_traditions(document)
    if document.get("schema") == "settlements-v3":
        catalog["cities"] = [
            c for c in catalog["cities"] if c.get("planet") != planet or c["settlement_id"] in names
        ]
    for city in catalog["cities"]:
        site = names.get(city["settlement_id"])
        if site and city.get("planet") == planet:
            if site.get("name"):
                city["settlement"]["name"] = site["name"]
            city["settlement"].update(name_context(site, traditions))


def city_catalog_from_derived_dir(derived_dir: Path | None) -> dict[str, Any]:
    """Scan ``<civilization derived>/cities/*.json`` into a compact catalog."""
    entries: list[dict[str, Any]] = []
    if derived_dir is not None:
        cities_dir = derived_dir / "cities"
        if cities_dir.is_dir():
            for path in sorted(cities_dir.glob("*.json")):
                try:
                    plan = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                if not isinstance(plan, dict) or is_local_preview(plan):
                    continue
                entries.append(summarize_city_plan(plan, settlement_key=path.stem))
    entries.sort(key=lambda entry: str(entry.get("settlement_key", "")))
    return {"schema": CITY_CATALOG_SCHEMA, "cities": entries}
