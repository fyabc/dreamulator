"""Tests for G4 phase 1A settlement allocation (pure functions + engine wiring)."""

from __future__ import annotations

from typing import Any

import pytest
from pydantic import ValidationError

from dreamulator.engine.settlement_allocation import (
    build_settlement_document,
    compute_cell_capacity,
    validate_settlement_document,
)
from dreamulator.engine.water_evidence import mesh_water_evidence
from dreamulator.entity_ids import (
    entity_url_key,
    is_settlement_id,
    settlement_display_name,
    settlement_id_for_cell,
)
from dreamulator.map.models import CVTMesh, VoronoiCell
from dreamulator.models.civilization import SettlementType
from dreamulator.models.settlement import (
    CenterPlaceOrder,
    SettlementConfig,
    SettlementFunction,
    SettlementOverridesDocument,
    SettlementWaterBasis,
    SettlementWaterKind,
)


def _cell(
    cid: int,
    *,
    lon: float = 10.0,
    water_class: str = "land",
    is_lake: bool = False,
    agri: float | None = 80.0,
    temperature: float = 12.0,
    precipitation: float = 1500.0,
    neighbors: list[int] | None = None,
) -> VoronoiCell:
    return VoronoiCell(
        id=cid,
        lon=lon,
        lat=0.0,
        elevation=100.0 if water_class == "land" else -100.0,
        crust_type="continental" if water_class == "land" else "oceanic",
        water_class=water_class,
        is_lake=is_lake,
        area_km2=10_000.0,
        agriculture_score=agri,
        agricultural_core=bool(water_class == "land" and agri is not None and agri > 0),
        habitability_score=80.0 if agri else 0.0,
        temperature_C=temperature,
        precipitation_mm=precipitation,
        temperature_hottest_month_C=temperature + 10.0,
        soil_fertility="medium" if agri else None,
        neighbors=neighbors or [],
    )


def _mesh(cells: list[VoronoiCell]) -> CVTMesh:
    adjacency = {str(cell.id): list(cell.neighbors) for cell in cells}
    return CVTMesh(seed=42, num_cells=len(cells), cells=cells, adjacency=adjacency)


def _chain(n_land: int, *, ocean: bool = True) -> list[VoronoiCell]:
    """One ocean cell 0 followed by n_land connected land cells."""
    cells: list[VoronoiCell] = []
    if ocean:
        cells.append(_cell(0, lon=-175.0, water_class="ocean", agri=None, neighbors=[1]))
    start_id = 1 if ocean else 0
    for offset in range(n_land):
        cid = start_id + offset
        prev_id = cid - 1 if (offset > 0 or ocean) else None
        next_id = cid + 1 if offset < n_land - 1 else None
        neighbors = [nid for nid in (prev_id, next_id) if nid is not None]
        lon = -170.0 + 5.0 * offset
        cells.append(_cell(cid, lon=lon, neighbors=neighbors))
    return cells


def _fast_config(**overrides: Any) -> SettlementConfig:
    """Tiny spacing so synthetic chains exercise allocation, not spacing."""
    orders = [
        CenterPlaceOrder(
            id="high",
            tiers=[SettlementType.CITY, SettlementType.METROPOLIS],
            min_spacing_km=0.01,
            service_range_km=200.0,
        ),
        CenterPlaceOrder(
            id="low",
            tiers=[SettlementType.HAMLET, SettlementType.VILLAGE, SettlementType.TOWN],
            min_spacing_km=0.01,
            service_range_km=200.0,
        ),
    ]
    base: dict[str, Any] = {
        "center_place": {"orders": [order.model_dump() for order in orders]},
    }
    base.update(overrides)
    return SettlementConfig.model_validate(base)


# ---------------------------------------------------------------------------
# Capacity and water evidence
# ---------------------------------------------------------------------------


def test_capacity_formula_and_non_land_zero() -> None:
    cells = [
        _cell(0, water_class="ocean", agri=None, neighbors=[1]),
        _cell(1, agri=100.0, neighbors=[0, 2]),
        _cell(2, agri=50.0, neighbors=[1, 3]),
        _cell(3, is_lake=True, agri=None, neighbors=[2, 4]),
        _cell(4, agri=0.0, neighbors=[3]),
    ]
    mesh = _mesh(cells)
    config = SettlementConfig()
    capacity = compute_cell_capacity(mesh, config)
    # 10_000 km² × 1.0 × 0.4 × 100 / 1.1 = 363,636 people.
    assert int(capacity[1]) == 363_636
    assert int(capacity[2]) == 181_818
    assert int(capacity[0]) == 0
    assert int(capacity[3]) == 0
    assert int(capacity[4]) == 0


def test_water_evidence_shore_lake_proxy_and_dry() -> None:
    cells = [
        _cell(0, water_class="ocean", agri=None, neighbors=[1]),
        _cell(1, lon=20.0, neighbors=[0, 2, 3]),
        _cell(2, lon=30.0, precipitation=1500.0, neighbors=[1, 3]),
        _cell(3, lon=40.0, precipitation=120.0, neighbors=[1, 2, 5]),
        _cell(4, is_lake=True, agri=None, neighbors=[5]),
        _cell(5, lon=60.0, neighbors=[3, 4]),
    ]
    mesh = _mesh(cells)
    evidence = mesh_water_evidence(mesh, SettlementConfig())
    assert evidence[0] is None
    assert evidence[1] is not None and evidence[1].kind == SettlementWaterKind.OCEAN
    assert evidence[1].basis == SettlementWaterBasis.MESH_SHORE
    assert evidence[1].water_cell_id == 0
    assert evidence[2] is not None and evidence[2].kind == SettlementWaterKind.HUMID_RAINFED
    assert evidence[2].basis == SettlementWaterBasis.MESH_WATER_BALANCE_PROXY
    assert evidence[2].evidence["precipitation_mm"] == 1500.0
    assert evidence[3] is None  # too dry for the proxy and not a shore cell
    assert evidence[5] is not None and evidence[5].kind == SettlementWaterKind.LAKE

    surface_only = SettlementConfig.model_validate({"water": {"policy": "surface_only"}})
    strict = mesh_water_evidence(mesh, surface_only)
    assert strict[2] is None
    assert strict[1] is not None and strict[1].kind == SettlementWaterKind.OCEAN


# ---------------------------------------------------------------------------
# Allocation contract
# ---------------------------------------------------------------------------


def test_document_invariants_and_determinism() -> None:
    mesh = _mesh(_chain(6))
    config = _fast_config()
    doc = build_settlement_document(mesh, "p_test", "Test", config)
    assert doc.schema_version == "settlements-v2"
    assert doc.summary.n_settlements > 0
    assert doc.summary.violations == 0
    assert validate_settlement_document(doc, mesh, config) == []
    assert all(
        record.id == settlement_id_for_cell(record.cell_id) and is_settlement_id(record.id)
        for record in doc.settlements
    )

    capacity = compute_cell_capacity(mesh, config)
    assigned: list[int] = []
    for record in doc.settlements:
        assert record.water_source.basis in (
            SettlementWaterBasis.MESH_SHORE,
            SettlementWaterBasis.MESH_WATER_BALANCE_PROXY,
        )
        assert record.population <= record.supported_population
        share_limit = config.calibration.max_urban_share * record.supported_population
        assert record.population <= int(share_limit + 1e-9)
        assert record.tier == config.tiers.thresholds.tier_for(record.population)
        assert record.hinterland.capacity_persons == sum(
            int(capacity[cell_id]) for cell_id in record.hinterland.cell_ids
        )
        assigned.extend(record.hinterland.cell_ids)
    assert len(assigned) == len(set(assigned))

    first = doc.model_dump_json(by_alias=True)
    rebuilt = build_settlement_document(mesh, "p_test", "Test", config)
    assert first == rebuilt.model_dump_json(by_alias=True)


def test_admin_is_unique_per_connected_cradle() -> None:
    mesh = _mesh(_chain(21))
    doc = build_settlement_document(mesh, "p_test", "Test", _fast_config())
    assert doc.settlements
    assert all(record.parent is not None for record in doc.settlements)
    admins = [record for record in doc.settlements if SettlementFunction.ADMIN in record.functions]
    assert len(admins) == 1
    assert admins[0].population == max(record.population for record in doc.settlements)
    assert validate_settlement_document(doc, mesh, _fast_config()) == []


def test_overrides_apply_by_id_and_cell_and_exclude() -> None:
    mesh = _mesh(_chain(6))
    config = _fast_config()
    base = build_settlement_document(mesh, "p_test", "Test", config)
    first = base.settlements[0]
    last = base.settlements[-1]
    overrides = SettlementOverridesDocument.model_validate(
        {
            "overrides": [
                {
                    "id": first.id,
                    "name": "Harbor",
                    "note": "author seat",
                    "lock": True,
                    "functions": ["farm", "port"],
                },
                {"cell_id": last.cell_id, "exclude": True},
            ]
        }
    )
    doc = build_settlement_document(mesh, "p_test", "Test", config, overrides)
    assert last.cell_id not in {record.cell_id for record in doc.settlements}
    changed = next(record for record in doc.settlements if record.cell_id == first.cell_id)
    assert changed.name == "Harbor"
    assert changed.note == "author seat"
    assert changed.locked is True
    assert changed.source.value == "author"
    assert changed.functions == [SettlementFunction.FARM, SettlementFunction.PORT]
    assert validate_settlement_document(doc, mesh, config) == []


def test_override_unknown_target_and_invalid_port_are_rejected() -> None:
    mesh = _mesh(_chain(6))
    config = _fast_config()
    unknown = SettlementOverridesDocument.model_validate(
        {"overrides": [{"id": "civ/settlement/999999", "name": "Nowhere"}]}
    )
    with pytest.raises(ValueError, match="unknown id"):
        build_settlement_document(mesh, "p_test", "Test", config, unknown)

    base = build_settlement_document(mesh, "p_test", "Test", config)
    # Find a humidity-proxy settlement if present and force an invalid port.
    proxy = next(
        (
            r
            for r in base.settlements
            if r.water_source.basis == SettlementWaterBasis.MESH_WATER_BALANCE_PROXY
        ),
        None,
    )
    if proxy is not None:
        overrides = SettlementOverridesDocument.model_validate(
            {"overrides": [{"id": proxy.id, "functions": ["farm", "port"]}]}
        )
        doc = build_settlement_document(mesh, "p_test", "Test", config, overrides)
        errors = validate_settlement_document(doc, mesh, config)
        assert any("port function" in error for error in errors)


def test_validator_catches_tampering() -> None:
    mesh = _mesh(_chain(6))
    config = _fast_config()
    doc = build_settlement_document(mesh, "p_test", "Test", config)
    assert doc.settlements
    broken = doc.model_copy(deep=True)
    broken.settlements[0].population = broken.settlements[0].supported_population + 1
    errors = validate_settlement_document(broken, mesh, config)
    assert any("exceeds carrying-capacity share" in error for error in errors)

    misanchored = doc.model_copy(deep=True)
    misanchored.settlements[0].id = settlement_id_for_cell(
        misanchored.settlements[0].cell_id + 1000
    )
    errors = validate_settlement_document(misanchored, mesh, config)
    assert any("id is not anchored to its cell_id" in error for error in errors)

    duplicate = doc.model_copy(deep=True)
    if len(duplicate.settlements) > 1:
        duplicate.settlements[1].hinterland.cell_ids.append(
            duplicate.settlements[0].hinterland.cell_ids[0]
        )
        errors = validate_settlement_document(duplicate, mesh, config)
        assert any("multiple hinterlands" in error for error in errors)


def test_config_and_overrides_validation() -> None:
    with pytest.raises(ValidationError):
        SettlementConfig.model_validate({"calibration": {"f_arable": 0.9}})
    with pytest.raises(ValidationError):
        SettlementConfig.model_validate({"unknown_key": 1})
    with pytest.raises(ValidationError):
        SettlementConfig.model_validate({"tiers": {"thresholds": {"hamlet": 500, "village": 100}}})
    with pytest.raises(ValidationError):
        SettlementOverridesDocument.model_validate(
            {"overrides": [{"id": "civ/settlement/000001", "exclude": True, "name": "X"}]}
        )
    with pytest.raises(ValidationError):
        SettlementOverridesDocument.model_validate(
            {
                "overrides": [
                    {"id": "x", "cell_id": 1},
                    {"id": "x", "cell_id": 2},
                ]
            }
        )


def test_entity_ids_url_key_and_display_fallback() -> None:
    sid = settlement_id_for_cell(50088)
    assert sid == "civ/settlement/050088"
    assert is_settlement_id(sid)
    assert not is_settlement_id("settlement_c050088")
    assert entity_url_key(sid) == "050088"
    assert entity_url_key("planet_earth") == "planet_earth"
    assert settlement_display_name(sid, None, "city") == "城市050088"
    assert settlement_display_name(sid, "", "town") == "镇050088"
    assert settlement_display_name(sid, "海港城", "city") == "海港城"
    assert settlement_display_name(sid, None, None) == "050088"
