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
    settlement_id_for_site,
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
    assert doc.schema_version == "settlements-v3"
    assert doc.summary.n_settlements > 0
    assert doc.summary.violations == 0
    assert validate_settlement_document(doc, mesh, config) == []
    assert all(
        record.id == settlement_id_for_site("p_test", record.lon, record.lat)
        and is_settlement_id(record.id)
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


def test_naming_presets_are_local_deterministic_and_keep_authored_names() -> None:
    from dreamulator.engine.settlement_names import assign_names

    mesh = _mesh(_chain(20))
    cfg = _fast_config()
    cfg.naming = "geographic"
    doc = build_settlement_document(mesh, "p", "Test", cfg, seed=42)
    assert doc.naming and doc.naming.seed == 42
    names = {r.id: r.name for r in doc.settlements}
    assert len(names) > 2 and len(set(names.values())) == len(names)
    assert all(r.name and r.name_source == "geographic" for r in doc.settlements)
    doc.settlements.reverse()
    assign_names(doc, 42, "geographic")
    assert {r.id: r.name for r in doc.settlements} == names
    # A supplied name reserves its spelling even if its site is processed last.
    first, other = doc.settlements[:2]
    first.name, first.name_source = other.name, None
    assign_names(doc, 42, "geographic")
    assert first.name == names[other.id] and other.name != first.name
    assert first.name_source == "provided"
    assert all(r.name == names[r.id] for r in doc.settlements[2:])
    other.locked = True
    locked_name = other.name
    assign_names(doc, 42, "syllabic")
    assert other.name == locked_name and first.name == names[other.id]
    generated = doc.settlements[2:]
    assert all(r.name and r.name.isascii() and r.name_source == "syllabic" for r in generated)
    before = [r.name for r in generated]
    assign_names(doc, 43, "syllabic")
    assert [r.name for r in generated] != before
    assert validate_settlement_document(doc, mesh, _fast_config()) == []
    with pytest.raises(ValidationError):
        SettlementConfig.model_validate({"naming": "unknown"})


def test_regional_names_respect_islands_lakes_and_supplied_names() -> None:
    from dreamulator.engine.settlement_names import assign_names

    cells = _chain(20)
    cells[7].is_lake = True
    cells[14].water_class = "ocean"
    mesh = _mesh(cells)
    overrides = SettlementOverridesDocument.model_validate(
        {"overrides": [{"cell_id": 2, "name": "月城"}]}
    )
    doc = build_settlement_document(
        mesh, "p", "Test", _fast_config(), overrides, seed=71, cradle_regions=[[1], [8], [15]]
    )
    assert doc.naming and doc.naming.style == "regional"
    regions = doc.naming.regions
    assert len({r.tradition for r in regions}) == 3
    assert sorted(r.cell_ids for r in regions) == [list(range(i, i + 6)) for i in (1, 8, 15)]
    assert all(r.origin_id == r.center_id for r in regions)
    covered = {i: r.center_id for r in regions for i in r.cell_ids}
    assert all(s.naming_center_id == covered[s.cell_id] for s in doc.settlements)
    assert any(
        s.name == "月城" and s.name_source == "provided" and s.name_basis is None
        for s in doc.settlements
    )
    assign_names(doc, 71, "geographic")
    assert all(s.naming_center_id is None for s in doc.settlements)
    assert doc.naming and not doc.naming.regions


def test_coastal_contact_preserves_local_centers_and_cannot_relay() -> None:
    from dreamulator.engine.settlement_allocation import naming_graph_for_document
    from dreamulator.engine.settlement_names import assign_names

    # Three islands in a chain. Only the first is a cradle. The middle
    # island can borrow a tradition but cannot carry it to the third.
    cells = _chain(5)
    for i in (2, 4):
        cells[i] = _cell(
            i, lon=cells[i].lon, water_class="ocean", agri=None, neighbors=[i - 1, i + 1]
        )
    mesh = _mesh(cells)
    doc = build_settlement_document(
        mesh, "p", "Test", _fast_config(), seed=13, cradle_regions=[[1]]
    )
    assert doc.naming and doc.naming.version == 3
    regions = {r.cell_ids[0]: r for r in doc.naming.regions}
    assert set(regions) == {1, 3, 5}
    first, middle, last = regions[1], regions[3], regions[5]
    assert middle.cell_ids == [3] and middle.center_id == next(
        r.id for r in doc.settlements if r.cell_id == 3
    )
    assert middle.coastal_contact_id == middle.origin_id == first.center_id
    assert middle.tradition == first.tradition and middle.endings[:2] == first.endings[:2]
    # One voyage stops at the intervening port. Both legs remain available
    # for indirect contact, including at the independently anchored far end.
    assert {s.cell_id: s.naming_port_count for s in doc.settlements} == {1: 1, 3: 2, 5: 1}
    assert first.relative_influence and last.relative_influence
    assert first.relative_influence / last.relative_influence == pytest.approx(2**0.5, rel=1e-3)
    assert last.coastal_contact_id is None and last.origin_id == last.center_id
    before = doc.naming.model_dump()
    doc.settlements.reverse()
    assign_names(doc, 13, "regional", mesh=mesh, land=naming_graph_for_document(mesh, doc))
    assert doc.naming.model_dump() == before


@pytest.mark.parametrize("lake,limit", [(True, 200.0), (False, 1.0)])
def test_coastal_contact_excludes_lakes_and_out_of_range_sites(lake: bool, limit: float) -> None:
    cells = _chain(3)
    cells[2] = _cell(
        2,
        lon=cells[2].lon,
        water_class="land" if lake else "ocean",
        is_lake=lake,
        agri=None,
        neighbors=[1, 3],
    )
    config = _fast_config()
    config.center_place.orders[-1].service_range_km = limit
    doc = build_settlement_document(
        _mesh(cells), "p", "Test", config, seed=13, cradle_regions=[[1]]
    )
    assert doc.naming and len(doc.naming.regions) == 2
    assert all(
        r.coastal_contact_id is None and r.origin_id == r.center_id for r in doc.naming.regions
    )


def test_naming_diffusion_uses_parallel_paths_and_fixed_power() -> None:
    import numpy as np
    from scipy.sparse import csr_matrix

    from dreamulator.engine.naming_diffusion import _compete

    # From cell 1, a direct edge to 0 has conductance 0.8. Two independent
    # two-edge paths to 4 each contribute 0.5. The shorter route loses at
    # equal power but wins if its origin has four times the population.
    edges = csr_matrix(([0.8, 1, 1, 1, 1], ([0, 1, 1, 2, 3], [1, 2, 3, 4, 4])), shape=(5, 5))
    graph = {0: edges + edges.T}
    seeds = np.array([0, 4])
    kind = np.zeros(5, int)
    equal = _compete(graph, seeds, kind, np.ones(5), {})
    weighted = _compete(graph, seeds, kind, np.sqrt([4, 1, 1, 1, 1]), {})
    assert equal.tolist() == [0, 4, 4, 4, 4]
    assert weighted.tolist() == [0, 0, 4, 4, 4]
    # A local center may never claim a different origin's territory.
    child = _compete(graph, seeds, kind, np.ones(5), {}, weighted)
    assert np.array_equal(child, weighted)


def test_naming_profiles_use_relative_exposure_and_local_support() -> None:
    import numpy as np

    from dreamulator.engine.naming_diffusion import _traits

    exposure = np.array([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]], float)
    sites = np.arange(4)
    assert _traits(sites, sites, np.ones(4), exposure).tolist() == [1, 2, 3, 0]
    parent = np.zeros(4, int)
    assert _traits(parent, sites, np.ones(4), exposure)[0] == 0
    assert _traits(parent, sites, np.array([1, 1, 5, 1]), exposure)[0] == 3
    assert not _traits(sites, sites, np.ones(4), np.zeros_like(exposure)).any()


def test_regional_dialects_share_roots_and_survive_reordering() -> None:
    from dreamulator.engine.settlement_allocation import naming_graph_for_document
    from dreamulator.engine.settlement_names import assign_names

    cells = [
        _cell(i, lon=-145 + i, neighbors=[n for n in (i - 1, i + 1) if 0 <= n < 280])
        for i in range(280)
    ]
    mesh = _mesh(cells)
    doc = build_settlement_document(mesh, "p", "Test", _fast_config(), seed=13, cradle_regions=[])
    assert doc.naming and len(doc.naming.regions) > 1
    centers = {r.center_id: r for r in doc.naming.regions}
    origins = {r.origin_id for r in centers.values()}
    assert 1 < len(origins) < len(centers)
    assert sum(centers[k].origin_population or 0 for k in origins) == sum(
        s.population for s in doc.settlements
    )
    assert sorted(i for r in centers.values() for i in r.cell_ids) == list(range(280))
    for region in centers.values():
        root = centers[region.origin_id]
        assert root.origin_id == root.center_id
        assert region.endings[:2] == root.endings[:2]
        assert region.origin_trait == root.origin_trait
        assert region.relative_influence == root.relative_influence
    assert len(set(s.name for s in doc.settlements)) == len(doc.settlements)
    before = {s.id: (s.name, s.naming_center_id) for s in doc.settlements}
    doc.settlements.reverse()
    assign_names(doc, 13, "regional", mesh=mesh, land=naming_graph_for_document(mesh, doc))
    assert before == {s.id: (s.name, s.naming_center_id) for s in doc.settlements}


def test_chinese_names_require_evidence_for_generics() -> None:
    from dreamulator.engine.settlement_names import assign_names

    mesh = _mesh(_chain(24))
    doc = build_settlement_document(mesh, "p", "Test", _fast_config(), seed=3)
    coast = next(s for s in doc.settlements if s.water_source.kind == "ocean")
    others = [s for s in doc.settlements if s.water_source.kind == "humid_rainfed"]
    assert others
    others[0].tier = SettlementType.VILLAGE
    seen = set()
    for seed in range(40):
        assign_names(doc, seed, "geographic")
        seen.add(coast.name_basis)
        seen.add(others[0].name_basis)
        for s in doc.settlements:
            assert s.name and s.name[-1] not in "台城市陵驿镇"
            if s.name_basis == "port":
                assert s is coast and SettlementFunction.PORT in s.functions
            if s in others:
                assert s.name_basis in ("stem", "village")
    assert {"stem", "port", "ocean", "village"} <= seen


def test_admin_is_unique_per_connected_cradle() -> None:
    mesh = _mesh(_chain(21))
    doc = build_settlement_document(mesh, "p_test", "Test", _fast_config())
    assert doc.settlements
    assert all(record.parent is not None for record in doc.settlements)
    admins = [record for record in doc.settlements if SettlementFunction.ADMIN in record.functions]
    assert len(admins) == 1
    assert admins[0].population == max(record.population for record in doc.settlements)
    assert validate_settlement_document(doc, mesh, _fast_config()) == []


def test_chinese_label_preserves_local_spelling_and_identifiers() -> None:
    mesh = _mesh(_chain(6))
    config = _fast_config()
    base = build_settlement_document(mesh, "p_test", "Test", config)
    first = base.settlements[0]
    overrides = SettlementOverridesDocument.model_validate(
        {"overrides": [{"id": first.id, "name_zh": " 荆平 "}]}
    )
    doc = build_settlement_document(mesh, "p_test", "Test", config, overrides)
    assert [(r.id, r.name, r.population) for r in doc.settlements] == [
        (r.id, r.name, r.population) for r in base.settlements
    ]
    assert doc.settlements[0].name_zh == "荆平"
    for invalid in ({"name_zh": " "}, {"name_zh": "月城", "exclude": True}):
        with pytest.raises(ValueError):
            SettlementOverridesDocument.model_validate({"overrides": [{"id": first.id, **invalid}]})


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
    misanchored.settlements[0].id = settlement_id_for_site("foreign", 0, 0)
    errors = validate_settlement_document(misanchored, mesh, config)
    assert any("id is not anchored to its founding site" in error for error in errors)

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
    sid = settlement_id_for_site("earth", -70, 40)
    key = entity_url_key(sid)
    assert sid == "civ/settlement/" + key
    assert settlement_id_for_site("earth", -70, 40) == sid
    assert settlement_id_for_site("earth", -70.01, 40) != sid
    assert is_settlement_id(sid)
    assert not is_settlement_id("settlement_c050088")
    assert key.startswith("s") and len(key) == 17
    assert entity_url_key("planet_earth") == "planet_earth"
    assert settlement_display_name(sid, None, "city") == "城市" + key
    assert settlement_display_name(sid, "", "town") == "镇" + key
    assert settlement_display_name(sid, "海港城", "city") == "海港城"
    assert settlement_display_name(sid, None, None) == key
