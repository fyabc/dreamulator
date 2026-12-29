"""Tests for the city plan catalog summary helper."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from dreamulator.city.catalog import (
    CITY_CATALOG_SCHEMA,
    city_catalog_from_derived_dir,
    summarize_city_plan,
)

if TYPE_CHECKING:
    from pathlib import Path


def _plan(settlement_id: str = "civ/settlement/050088") -> dict[str, object]:
    return {
        "schema": "city-plan-v1",
        "version": 1,
        "settlement_id": settlement_id,
        "settlement": {"id": settlement_id, "name": None, "tier": "metropolis"},
        "planet": "satellite_demo",
        "world": "demo",
        "anchor": {"lat": 29.89, "lon": 31.24, "elevation_m": 920.0, "water_kind": "channel"},
        "tile": {
            "tier_id": "30m",
            "chart_id": "mid_n",
            "tile_row": 85,
            "tile_col": 612,
            "dx_m": 30.71,
        },
        "recipe": {
            "style": "voronoi",
            "seed": 42,
            "population": 166727.0,
            "area_km2": 9.4,
            "city_radius_m": 1729.6,
            "land_use": {"share": {"residential": 0.44}},
        },
        "hydrology": {"lakes": {"polygon_count": 2}},
        "checks": {
            "passed": True,
            "violations": [],
            "invariants": {"parcel_over_steep_slope": 0},
            "block_count": 1497,
            "parcel_count": 34416,
            "building_count": 25610,
            "street_count": 1538,
            "bridge_count": 6,
            "village_count": 6,
            "lake_polygon_count": 2,
        },
        "content_sha256": "abc123",
    }


def test_summarize_city_plan_extracts_catalog_fields() -> None:
    entry = summarize_city_plan(_plan(), settlement_key="050088")
    assert entry["settlement_id"] == "civ/settlement/050088"
    assert entry["settlement_key"] == "050088"
    assert entry["planet"] == "satellite_demo"
    assert entry["world"] == "demo"
    assert entry["counts"] == {
        "blocks": 1497,
        "parcels": 34416,
        "buildings": 25610,
        "streets": 1538,
        "bridges": 6,
        "villages": 6,
        "lake_polygons": 2,
    }
    assert entry["anchor"]["lat"] == 29.89
    assert entry["checks"]["passed"] is True
    assert entry["content_sha256"] == "abc123"


def test_city_catalog_scans_derived_cities_dir(tmp_path: Path) -> None:
    derived = tmp_path / "layers" / "civilization" / "derived"
    cities = derived / "cities"
    cities.mkdir(parents=True)
    (cities / "050088.json").write_text(json.dumps(_plan()), encoding="utf-8")
    (cities / "050858.json").write_text(
        json.dumps(_plan("civ/settlement/050858")), encoding="utf-8"
    )
    (cities / "broken.json").write_text("not json", encoding="utf-8")
    catalog = city_catalog_from_derived_dir(derived)
    assert catalog["schema"] == CITY_CATALOG_SCHEMA
    assert [entry["settlement_key"] for entry in catalog["cities"]] == ["050088", "050858"]
    empty = city_catalog_from_derived_dir(None)
    assert empty == {"schema": CITY_CATALOG_SCHEMA, "cities": []}


def test_only_official_simple_and_strict_joint_plans_enter_the_catalog(tmp_path: Path) -> None:
    cities = tmp_path / "cities"
    cities.mkdir()
    for key, source, mode, verified in (
        ("strict", "joint-window", "strict", True),
        ("preview", "local-preview", "strict", True),
        ("display", "joint-window", "display", False),
        ("simple", "joint-window", "simple", False),
        ("trial", "local-preview", "simple", False),
        ("mismatch", "joint-window", "simple", True),
        ("incomplete", "joint-window", "strict", False),
    ):
        plan = _plan()
        plan["tile"] = {"window": "w", "pair": "p", "parent": "r"}
        plan["hydrology"] = {"source": source, "water_mode": mode, "strict_verified": verified}
        (cities / f"{key}.json").write_text(json.dumps(plan), encoding="utf-8")
    entries = city_catalog_from_derived_dir(tmp_path)["cities"]
    assert [entry["settlement_key"] for entry in entries] == ["simple", "strict"]
    assert all(entry["tile"]["window"] == "w" for entry in entries)
