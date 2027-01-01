"""Tests for the G4 phase 2 M1 city plan slice (frame, hydrology, site, grid)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pytest
from shapely import STRtree
from shapely.geometry import LineString, Point, Polygon

from dreamulator.city import plan as city_plan
from dreamulator.city.city_hydrology import (
    CityHydrology,
    WindowWater,
    city_water_fields,
    hydraulic_width_m,
    smooth_river_centerline,
    vectorize_lakes,
    vectorize_ocean,
    vectorize_rivers,
)
from dreamulator.city.frame import SmoothElevation, TileFrame, TileRef
from dreamulator.city.plan import CITY_PLAN_SCHEMA, build_city_plan, generate_city_plan
from dreamulator.city.render import MAP_STYLES, get_map_style, road_classes_for_level
from dreamulator.city.site import refine_anchor
from dreamulator.city.styles import get_style
from dreamulator.map.refinement_grid import make_global_grid
from dreamulator.map.region_hydrology import RegionHydrology

PX_PER_CELL = 256
TILE_CELLS = 4
DX_M = 10.0


def test_city_does_not_route_local_water_by_default(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="matching 30m simple or strict water window"):
        build_city_plan(tmp_path, {"site": {"lat": 0.0, "lon": 0.0}})


def test_bridge_joins_both_banks_on_a_bending_road() -> None:
    river = {"points_m": [[-500, 0], [500, 0]], "width_m": [180, 180]}
    points = [[0, 300], [0, 40], [-60, -70], [-200, -250], [-3000, -4000]]
    road = {"class": "main", "width_m": 15, "points": points}
    (bridge,) = city_plan._detect_bridges([road], [river], 500)
    start, end = city_plan._bridge_ends(bridge)
    assert start.y >= 98.8 and end.y <= -98.8
    assert bridge["length_m"] > 198
    for point in (start, end):
        assert LineString(points).distance(point) < 0.2
        assert LineString(road["points"]).distance(point) < 0.2
    assert LineString(road["points"]).distance(Point(bridge["center"])) < 0.2


def test_road_ending_in_wide_channel_gets_no_bridge() -> None:
    river = {"points_m": [[-500, 0], [500, 0]], "width_m": [180, 180]}
    road = {"class": "main", "width_m": 15, "points": [[0, 200], [0, -40]]}
    assert not city_plan._detect_bridges([road], [river], 500)


def test_native_rivers_preserve_confluences_and_regime(monkeypatch: pytest.MonkeyPatch) -> None:
    from dreamulator.city import joint

    lines = np.array(
        [
            [[0, 0], [1, 1]],
            [[2, 0], [1, 1]],
            [[1, 1], [1, 2]],
            [[1, 2], [1, 3]],
            [[1, 3], [2, 4]],
        ]
    )
    flow = np.array([1, 2, 3, 4, 5])
    regimes = np.array([0, 1, 0, 0, 1])
    monkeypatch.setattr(joint, "river_segments", lambda _: (lines, flow, regimes))
    rivers = joint._river_chains({"view": {"span_km": 4}})
    assert [r["perennial"] for r in rivers] == [True, False, True, False]
    assert sum(len(r["points_m"]) - 1 for r in rivers) == len(lines)
    assert rivers[2]["points_m"][0] == rivers[1]["points_m"][-1] == [-1000, -1000]
    assert rivers[2]["discharge_m3s"] == [3, 4, 4]
    np.testing.assert_allclose(rivers[2]["width_m"], hydraulic_width_m(np.array([3, 4, 4])))


def _chart():
    grid = make_global_grid(6816.97, coarse_km=7.86, tile_stride_cells=48)
    return grid.chart("mid_n")


def _frame(
    shape: tuple[int, int] = (128, 128), *, elevation: np.ndarray | None = None
) -> TileFrame:
    chart = _chart()
    r0, c0 = 85 * TILE_CELLS, 612 * TILE_CELLS
    ref = TileRef(
        planet_dir=Path("synthetic"),
        tier_id="30m",
        chart_id=chart.chart_id,
        tile_row=85,
        tile_col=612,
        r0=r0,
        c0=c0,
        pixels_per_cell=PX_PER_CELL,
        tile_cells=TILE_CELLS,
        dx_m=DX_M,
        chart=chart,
        tile_npz=Path("synthetic/tile.npz"),
        tile_meta=Path("synthetic/tile.json"),
    )
    if elevation is None:
        elevation = np.full(shape, 100.0, dtype=np.float64)
    return TileFrame(ref, elevation)


def _fake_hydrology(frame: TileFrame) -> CityHydrology:
    """A synthetic channel along column 55 draining south, with flat land at 100 m."""
    h, w = frame.height, frame.width
    elevation = frame.elevation_m
    channels = np.zeros((h, w), dtype=bool)
    channels[10 : h - 10, 55] = True
    discharge = np.zeros((h, w), dtype=np.float64)
    width = np.zeros((h, w), dtype=np.float64)
    discharge[channels] = 1.5
    width[channels] = hydraulic_width_m(discharge[channels])
    dist = np.sqrt((np.arange(w)[None, :] - 55) ** 2 + np.zeros((h, 1))) * frame.dx_m
    clearance = dist - (float(width.max()) / 2.0 + 20.0)
    receiver = np.full(h * w, -1, dtype=np.int32)
    for r in range(10, h - 11):
        receiver[r * w + 55] = (r + 1) * w + 55
    lakes = np.zeros((h, w), dtype=bool)
    region = RegionHydrology(
        km_per_px=frame.dx_m / 1000.0,
        filled_m=elevation.copy(),
        accumulation=discharge.copy(),
        channels=channels,
        perennial=channels.copy(),
        lakes=lakes,
        lake_level_m=elevation.copy(),
        runoff_mm=np.zeros_like(elevation),
        receiver=receiver,
    )
    return CityHydrology(
        region=region,
        discharge_m3s=discharge,
        width_m=width,
        channel_distance_m=dist,
        channel_clearance_m=clearance,
        nearest_channel_elevation_m=np.full_like(elevation, 94.0),
        nearest_channel_discharge_m3s=np.full_like(elevation, 1.5),
        shore_distance_m=np.full_like(elevation, np.inf),
        shore_water_level_m=np.zeros_like(elevation),
        shore_is_lake=lakes,
        km_per_px=frame.dx_m / 1000.0,
    )


def test_preview_digest_includes_hydrology_source(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    frame = _frame()
    lat, lon = frame.px_to_latlon(70.0, 64.0)
    settlement = {
        "id": "civ/settlement/000070",
        "tier": "city",
        "population": 6000,
        "functions": ["farm"],
        "site": {"lat": lat, "lon": lon},
    }
    monkeypatch.setattr(city_plan, "tile_ref_for_site", lambda *a, **kw: frame.ref)
    monkeypatch.setattr(TileFrame, "load", lambda ref: frame)
    monkeypatch.setattr(city_plan, "sample_tile_climate", lambda *a: (None, None))
    monkeypatch.setattr(city_plan, "compute_city_hydrology", lambda f, **kw: _fake_hydrology(f))
    plan = build_city_plan(tmp_path, settlement, local_preview=True, style_name="planned_grid")
    assert plan["hydrology"]["source"] == "local-preview"
    digest = plan.pop("content_sha256")
    payload = json.dumps(plan, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    assert digest == hashlib.sha256(payload.encode("utf-8")).hexdigest()


def test_frame_coordinate_roundtrips() -> None:
    frame = _frame()
    lat, lon = frame.px_to_latlon(64.0, 64.0)
    col, row = frame.latlon_to_px(lat, lon)
    assert col == pytest.approx(64.0, abs=1e-6)
    assert row == pytest.approx(64.0, abs=1e-6)
    x, y = frame.px_to_local(80.0, 40.0)
    col2, row2 = frame.local_to_px(x, y)
    assert col2 == pytest.approx(80.0, abs=1e-9)
    assert row2 == pytest.approx(40.0, abs=1e-9)


def test_smooth_elevation_matches_quadratic_surface() -> None:
    rows, cols = np.mgrid[0:32, 0:32].astype(np.float64)
    elev = 100.0 + 0.05 * rows + 0.1 * cols + 0.002 * (rows - 16.0) ** 2
    frame = _frame((32, 32), elevation=elev)
    surface = SmoothElevation(frame)
    x_m, y_m = 25.0, -40.0
    col, row = frame.local_to_px(x_m, y_m)
    expected = 100.0 + 0.05 * row + 0.1 * col + 0.002 * (row - 16.0) ** 2
    assert surface.elevation(x_m, y_m) == pytest.approx(expected, abs=1e-6)
    slope, _aspect = surface.slope_aspect(x_m, y_m)
    dz_dcol = 0.1
    dz_drow = 0.05 + 0.004 * (row - 16.0)
    expected_slope = np.degrees(np.arctan(np.hypot(dz_dcol, dz_drow) / DX_M))
    assert slope == pytest.approx(expected_slope, rel=1e-3)


def test_hydraulic_width_law() -> None:
    assert hydraulic_width_m(np.array([0.0]))[0] == 0.0
    widths = hydraulic_width_m(np.array([2.1, 4.0, 10.0]))
    assert widths[0] == pytest.approx(13.48, abs=0.05)
    assert widths[1] == pytest.approx(18.61, abs=0.05)
    assert widths[2] == pytest.approx(29.42, abs=0.05)


def test_vectorize_rivers_traces_channel_chain() -> None:
    frame = _frame()
    chyd = _fake_hydrology(frame)
    rivers = vectorize_rivers(frame, chyd)
    assert len(rivers) == 1
    river = rivers[0]
    assert len(river["points_m"]) == 108
    assert river["perennial"] is True
    assert all(q == pytest.approx(1.5) for q in river["discharge_m3s"])
    assert all(w > 10.0 for w in river["width_m"])


def test_smooth_river_centerline_rounds_corners_within_corridor() -> None:
    pts = np.array([[0.0, 0.0], [30.0, 0.0], [60.0, 30.0]])
    widths = np.array([8.0, 10.0, 12.0])
    smooth, smooth_w = smooth_river_centerline(pts, widths, iterations=3)
    assert len(smooth) == len(pts) * 8
    assert np.allclose(smooth[0], pts[0])
    assert np.allclose(smooth[-1], pts[-1])
    assert smooth[:, 0].min() >= pts[:, 0].min() - 1e-9
    assert smooth[:, 0].max() <= pts[:, 0].max() + 1e-9
    assert smooth[:, 1].min() >= pts[:, 1].min() - 1e-9
    assert smooth[:, 1].max() <= pts[:, 1].max() + 1e-9
    assert float(smooth_w.min()) >= 8.0 - 1e-9
    assert float(smooth_w.max()) <= 12.0 + 1e-9
    corner_gap = float(np.hypot(smooth[:, 0] - 30.0, smooth[:, 1] - 0.0).min())
    assert corner_gap > 2.0


def _window_water(frame: TileFrame) -> WindowWater:
    z = frame.elevation_m
    return WindowWater(
        ocean=np.zeros_like(z, dtype=bool),
        lakes=np.zeros_like(z, dtype=bool),
        lake_level_m=np.zeros_like(z),
        channels=np.zeros_like(z, dtype=bool),
        sea_level_m=0.0,
        rivers=[],
    )


def test_tiny_tributary_does_not_mask_a_wide_bank() -> None:
    frame = _frame()
    water = _window_water(frame)
    water.channels[:, 55] = True
    water.channels[:, 50] = True
    q = np.zeros_like(frame.elevation_m)
    q[:, 55] = 0.01
    q[:, 50] = 10000
    for col, width in ((55, 1.2), (50, 314.55)):
        x = float(frame.px_to_local(col, 0)[0])
        water.rivers.append({"points_m": [[x, -500], [x, 500]], "width_m": [width, width]})
    fields = city_water_fields(frame, water, q, 20)
    assert fields.channel_distance_m[64, 62] == pytest.approx(70)
    assert fields.channel_clearance_m[64, 62] == pytest.approx(120 - 314.55 / 2 - 20)
    assert fields.channel_clearance_m[64, 76] > 0


def test_river_cuts_footprint_even_if_center_and_corners_are_dry() -> None:
    buildings = [
        {"footprint": [[0, 0], [20, 0], [20, 10], [0, 10]]},
        {"footprint": [[30, 0], [50, 0], [50, 10], [30, 10]]},
    ]
    river = {"points_m": [[4, -10], [4, 20]], "width_m": [2, 2]}
    city_plan._protect_banks(buildings, [river], 0, [], None)
    assert [b["footprint"][0] for b in buildings] == [[30, 0]]


@pytest.mark.parametrize("kind", ["ocean", "lake"])
def test_port_uses_declared_shore_and_has_a_street_to_the_quay(kind: str) -> None:
    frame = _frame(elevation=np.full((128, 128), 6.0))
    water = _window_water(frame)
    water.ocean[:, :20] = True
    water.lakes[:, 95:] = True
    chyd = city_water_fields(frame, water, np.zeros_like(frame.elevation_m), 20)
    lat, lon = frame.px_to_latlon(78, 64)
    settlement = {
        "id": "civ/settlement/harbor",
        "tier": "town",
        "population": 1800,
        "functions": ["farm", "port"],
        "water_source": {"kind": kind},
        "site": {"lat": lat, "lon": lon},
    }
    plan = generate_city_plan(
        frame,
        chyd,
        SmoothElevation(frame),
        settlement,
        style=get_style("voronoi"),
        seed=42,
        planet_id="synthetic",
    )
    assert plan["anchor"]["water_kind"] == kind
    assert plan["anchor"]["distance_to_water_m"] <= plan["recipe"]["city_radius_m"]
    quay, *piers = [Polygon(f["polygon"]) for f in plan["port"]["facilities"]]
    assert piers and all(p.intersects(quay) for p in piers)
    assert any(
        LineString(s["points"]).intersects(quay) and s["points"][0] == [0, 0]
        for s in plan["streets"]["lines"]
    )
    assert all(not Polygon(b["footprint"]).intersects(quay) for b in plan["buildings"])
    assert plan["checks"]["passed"]
    target = water.ocean if kind == "ocean" else water.lakes
    target[:] = False
    chyd = city_water_fields(frame, water, np.zeros_like(frame.elevation_m), 20)
    with pytest.raises(ValueError, match=f"No {kind} shore"):
        generate_city_plan(
            frame,
            chyd,
            SmoothElevation(frame),
            settlement,
            style=get_style("voronoi"),
            seed=42,
            planet_id="synthetic",
        )


def test_refine_anchor_picks_river_bank_candidate() -> None:
    frame = _frame()
    chyd = _fake_hydrology(frame)
    surface = SmoothElevation(frame)
    style = get_style("planned_grid")
    anchor = refine_anchor(frame, surface, chyd, (70.0, 64.0), functions=["farm"], style=style)
    site_lat, site_lon = frame.px_to_latlon(70.0, 64.0)
    assert anchor.water_kind == "channel"
    assert 100.0 <= anchor.distance_to_water_m <= 1000.0
    assert anchor.slope_deg <= style.site_max_slope_deg
    assert anchor.above_water_m >= 3.0
    assert anchor.moved_m <= 50.0
    assert anchor.distance_to_water_m <= 150.0
    assert anchor.lon == pytest.approx(site_lon, abs=0.01)
    assert anchor.lat == pytest.approx(site_lat, abs=0.01)


def test_generate_city_plan_synthetic_is_deterministic() -> None:
    frame = _frame()
    chyd = _fake_hydrology(frame)
    surface = SmoothElevation(frame)
    style = get_style("planned_grid")
    lat, lon = frame.px_to_latlon(70.0, 64.0)
    settlement = {
        "id": "civ/settlement/000070",
        "tier": "city",
        "population": 6000,
        "functions": ["farm"],
        "site": {"lat": lat, "lon": lon},
    }
    plan_a = generate_city_plan(
        frame, chyd, surface, settlement, style=style, seed=7, planet_id="synthetic"
    )
    plan_b = generate_city_plan(
        frame, chyd, surface, settlement, style=style, seed=7, planet_id="synthetic"
    )
    assert plan_a["schema"] == CITY_PLAN_SCHEMA
    assert plan_a["settlement"] == {
        "id": "civ/settlement/000070",
        "name": None,
        "tier": "city",
    }
    assert plan_a["content_sha256"] == plan_b["content_sha256"]
    assert plan_a["checks"]["passed"] is True
    assert plan_a["checks"]["violations"] == []
    assert all(count == 0 for count in plan_a["checks"]["invariants"].values())
    assert plan_a["checks"]["invariants"]["building_on_street"] == 0
    assert plan_a["checks"]["block_count"] > 0
    assert 0 < plan_a["checks"]["building_count"] <= plan_a["checks"]["parcel_count"]
    assert plan_a["checks"]["landmark_count"] >= 1
    assert plan_a["checks"]["river_count"] >= 1
    assert plan_a["checks"]["regional_road_count"] >= 2
    assert plan_a["checks"]["growth_face_count"] > 0
    assert plan_a["checks"]["city_road_count"] > 0
    assert plan_a["recipe"]["growth"]["city_road_length_m"] > 0.0
    assert plan_a["recipe"]["growth"]["complete"] is True
    assert plan_a["recipe"]["rural_transition"] == 0.85
    assert plan_a["recipe"]["growth"]["water_influence"] == 1.8
    assert plan_a["recipe"]["growth"]["score_weights"]["water"] == pytest.approx(0.36)
    land_use = plan_a["recipe"]["land_use"]
    assert land_use["targets"]["commercial"] == 0.09
    assert land_use["targets"]["public"] == 0.07
    assert land_use["targets"]["park"] == 0.08
    assert land_use["buildable_pool_area_m2"] > 0.0
    assert land_use["share"]["residential"] > 0.0
    assert plan_a["checks"]["ecological_parcel_count"] >= 0
    assert len(plan_a["landmarks"]) >= 2
    assert plan_a["surroundings"]["cell_m"] == 60.0
    assert plan_a["surroundings"]["extent_m"] > 0.0
    assert plan_a["checks"]["surroundings_green_count"] > 0
    assert plan_a["checks"]["surroundings_farmland_count"] > 0
    assert any(polygon.get("tone") in (0, 1) for polygon in plan_a["surroundings"]["farmland"])
    assert plan_a["villages"] == plan_b["villages"]
    assert plan_a["checks"]["village_count"] == len(plan_a["villages"])
    assert plan_a["checks"]["village_building_count"] == sum(
        int(v["building_count"]) for v in plan_a["villages"]
    )
    assert not any(line.get("ring") for line in plan_a["streets"]["lines"])
    assert any(
        line["class"] == "main" and "regional_source" in line for line in plan_a["streets"]["lines"]
    )
    assert plan_a["anchor"]["water_kind"] == "channel"
    assert plan_a["recipe"]["city_radius_clamped"] is False
    # every building lies inside its parcel's bounding box
    parcels = {p["id"]: p for p in plan_a["parcels"]}
    for building in plan_a["buildings"]:
        parcel = parcels[building["parcel_id"]]
        bx = [pt[0] for pt in building["footprint"]]
        by = [pt[1] for pt in building["footprint"]]
        px = [pt[0] for pt in parcel["polygon"]]
        py = [pt[1] for pt in parcel["polygon"]]
        assert min(bx) >= min(px) - 1e-6 and max(bx) <= max(px) + 1e-6
        assert min(by) >= min(py) - 1e-6 and max(by) <= max(py) + 1e-6
    plan_c = generate_city_plan(
        frame, chyd, surface, settlement, style=style, seed=8, planet_id="synthetic"
    )
    assert plan_c["content_sha256"] != plan_a["content_sha256"]
    plan_more_commercial = generate_city_plan(
        frame,
        chyd,
        surface,
        settlement,
        style=style,
        seed=7,
        planet_id="synthetic",
        commercial_share=0.24,
        industrial_share=0.10,
    )
    assert (
        plan_more_commercial["recipe"]["land_use"]["share"]["commercial"]
        > plan_a["recipe"]["land_use"]["share"]["commercial"]
    )


def test_rural_connector_uses_a_clear_lane_end_and_preserves_buildings() -> None:
    # The direct route from the centre cuts through a house. The left
    # exit misses a second house with its centreline but not its roadbed.
    streets = [
        {"class": "main", "points": [[-40, 0], [40, 0]], "width_m": 8},
        {
            "class": "street",
            "points": [[-20, 30], [20, 30]],
            "width_m": 6,
            "village": True,
            "village_id": "hamlet",
        },
    ]
    buildings = [
        {"footprint": [[-6, 12], [6, 12], [6, 24], [-6, 24]]},
        {"footprint": [[-18, 10], [-10, 10], [-10, 21], [-18, 21]]},
    ]
    original = json.dumps(buildings)
    city_plan._clear_streets(buildings, streets, 6)
    assert json.dumps(buildings) == original
    assert len(streets) == 3
    assert streets[-1]["rural_connector"]
    assert streets[-1]["points"] == [[20, 30], [20, 0]]


def test_unreachable_lane_does_not_force_a_road_through_a_house() -> None:
    streets = [
        {"class": "main", "points": [[-40, 0], [40, 0]], "width_m": 8},
        {
            "class": "street",
            "points": [[-10, 30], [10, 30]],
            "width_m": 6,
            "village": True,
            "village_id": "hamlet",
        },
    ]
    buildings = [{"footprint": [[-20, 8], [20, 8], [20, 20], [-20, 20]]}]
    city_plan._clear_streets(buildings, streets, 6)
    assert len(streets) == 2
    assert len(buildings) == 1


def test_fixed_street_reserves_round_end_and_joins_after_coordinate_rounding() -> None:
    streets = [{"class": "collector", "width_m": 10, "points": [[0, 0], [20, 0], [20, 20]]}]
    buildings = [
        {"id": "end", "footprint": [[-12, 1], [-3, 1], [-3, 10], [-12, 10]]},
        {"id": "bend", "footprint": [[22, -2], [31, -2], [31, -10], [22, -10]]},
        {"id": "covered", "footprint": [[4, -2], [10, -2], [10, 2], [4, 2]]},
        {"id": "touch", "footprint": [[4, 5], [9, 5], [9, 9], [4, 9]]},
    ]
    before = STRtree([Polygon(b["footprint"]) for b in buildings])
    conflicts = city_plan._street_conflicts(before, streets)
    assert set(conflicts) == {0, 1, 2}
    city_plan._clear_streets(buildings, streets, 10)
    assert [b["id"] for b in buildings] == ["end", "bend", "touch"]
    assert Polygon(buildings[-1]["footprint"]).area == 20
    for building in buildings:
        outline = Polygon(building["footprint"])
        assert outline.is_valid and outline.area > 1
        assert outline.distance(LineString(streets[0]["points"])) >= 5


def test_cut_building_keeps_largest_component_and_counts_once_per_building() -> None:
    streets = [
        {"class": "street", "width_m": 4, "points": [[4, -10], [4, 20]]},
        {"class": "street", "width_m": 4, "points": [[-5, 2], [25, 2]]},
    ]
    buildings = [{"id": "shop", "footprint": [[0, 0], [20, 0], [20, 10], [0, 10]]}]
    index = STRtree([Polygon(buildings[0]["footprint"])])
    conflicts = city_plan._street_conflicts(index, streets)
    assert len(conflicts) == 1
    assert len(conflicts[0]) == 2
    city_plan._clear_streets(buildings, streets, 4)
    assert buildings[0]["id"] == "shop"
    poly = Polygon(buildings[0]["footprint"])
    assert poly.bounds[0] > 6 and poly.bounds[1] > 4
    assert poly.area > 80


def test_city_streets_stop_at_river_banks() -> None:
    frame = _frame()
    chyd = _fake_hydrology(frame)
    height = frame.height
    channels = chyd.region.channels
    channels[:10, 55] = True
    channels[height - 10 :, 55] = True
    fresh = channels & (chyd.discharge_m3s == 0.0)
    chyd.discharge_m3s[fresh] = 1.5
    chyd.width_m[fresh] = hydraulic_width_m(chyd.discharge_m3s[fresh])
    receiver = chyd.region.receiver
    for r in list(range(0, 10)) + list(range(height - 10, height - 1)):
        receiver[r * frame.width + 55] = (r + 1) * frame.width + 55
    surface = SmoothElevation(frame)
    style = get_style("planned_grid")
    lat, lon = frame.px_to_latlon(70.0, 64.0)
    settlement = {
        "id": "civ/settlement/000071",
        "tier": "city",
        "population": 2000,
        "functions": ["farm"],
        "site": {"lat": lat, "lon": lon},
    }
    plan = generate_city_plan(
        frame, chyd, surface, settlement, style=style, seed=7, planet_id="synthetic"
    )
    river_lines = [
        LineString(
            smooth_river_centerline(
                np.asarray(river["points_m"], dtype=np.float64),
                np.asarray(river["width_m"], dtype=np.float64),
                iterations=3,
            )[0]
        )
        for river in plan["hydrology"]["rivers"]
    ]
    for street in plan["streets"]["lines"]:
        if street["class"] != "street":
            continue
        sline = LineString(street["points"])
        for rline in river_lines:
            inter = sline.intersection(rline)
            points = [inter] if inter.geom_type == "Point" else list(getattr(inter, "geoms", []))
            for point in points:
                if point.geom_type != "Point":
                    continue
                projection = float(sline.project(point))
                assert not (1.0 < projection < sline.length - 1.0)
    assert all(bridge["street_class"] in ("collector", "main") for bridge in plan["bridges"])
    assert len(plan["bridges"]) >= 1


def test_town_plan_preserves_tier_and_population() -> None:
    frame = _frame()
    chyd = _fake_hydrology(frame)
    surface = SmoothElevation(frame)
    style = get_style("planned_grid")
    lat, lon = frame.px_to_latlon(70.0, 64.0)
    settlement = {
        "id": "civ/settlement/000060",
        "tier": "town",
        "population": 2661,
        "functions": ["farm"],
        "site": {"lat": lat, "lon": lon},
    }
    plan = generate_city_plan(frame, chyd, surface, settlement, style=style, seed=1)
    assert plan["settlement"]["tier"] == "town"
    assert plan["recipe"]["population"] == 2661
    assert plan["checks"]["passed"] and plan["checks"]["building_count"] > 0
    for tier in ("village", "hamlet", "unknown"):
        with pytest.raises(ValueError, match="not supported"):
            generate_city_plan(
                frame, chyd, surface, {**settlement, "tier": tier}, style=style, seed=1
            )


def test_generate_voronoi_plan_is_deterministic_and_irregular() -> None:
    frame = _frame()
    chyd = _fake_hydrology(frame)
    surface = SmoothElevation(frame)
    style = get_style("voronoi")
    lat, lon = frame.px_to_latlon(70.0, 64.0)
    settlement = {
        "id": "civ/settlement/000080",
        "tier": "metropolis",
        "population": 8000,
        "functions": ["farm", "port"],
        "site": {"lat": lat, "lon": lon},
    }
    plan_a = generate_city_plan(
        frame, chyd, surface, settlement, style=style, seed=11, planet_id="synthetic"
    )
    plan_b = generate_city_plan(
        frame, chyd, surface, settlement, style=style, seed=11, planet_id="synthetic"
    )
    assert plan_a["recipe"]["block_shape"] == "voronoi"
    assert plan_a["content_sha256"] == plan_b["content_sha256"]
    assert plan_a["checks"]["passed"] is True
    assert plan_a["checks"]["block_count"] > 0
    assert 0 < plan_a["checks"]["building_count"] <= plan_a["checks"]["parcel_count"]
    assert plan_a["checks"]["landmark_count"] >= 1
    assert plan_a["checks"]["regional_road_count"] >= 2
    assert any(len(b["polygon"]) > 4 for b in plan_a["blocks"])
    area_ratio = plan_a["recipe"]["boundary_area_km2"] / plan_a["recipe"]["area_km2"]
    assert 0.5 <= area_ratio <= 1.6
    main_lines = [line for line in plan_a["streets"]["lines"] if line["class"] == "main"]
    assert main_lines
    assert all(len(line["points"]) >= 2 for line in main_lines)
    local_lines = [line for line in plan_a["streets"]["lines"] if line["class"] != "main"]
    assert any(line["class"] == "street" for line in local_lines)
    assert {"main", "collector", "street"} <= set(plan_a["streets"]["classes"])


def test_regional_roads_aim_at_neighbor_settlements() -> None:
    frame = _frame()
    chyd = _fake_hydrology(frame)
    surface = SmoothElevation(frame)
    style = get_style("voronoi")
    lat, lon = frame.px_to_latlon(70.0, 64.0)
    neighbor_lat, neighbor_lon = frame.px_to_latlon(120.0, 64.0)
    settlement = {
        "id": "civ/settlement/000070",
        "tier": "city",
        "population": 3000,
        "functions": ["farm"],
        "site": {"lat": lat, "lon": lon},
    }
    neighbors = [
        {
            "id": "civ/settlement/000120",
            "tier": "town",
            "population": 1500,
            "site": {"lat": neighbor_lat, "lon": neighbor_lon},
        }
    ]
    plan = generate_city_plan(
        frame,
        chyd,
        surface,
        settlement,
        style=style,
        seed=5,
        planet_id="synthetic",
        settlements=neighbors,
    )
    assert plan["recipe"]["neighbors"] == ["civ/settlement/000120"]
    neighbor_road = next(
        road for road in plan["recipe"]["regional_roads"] if road["source"] == "neighbor"
    )
    assert neighbor_road["destination_id"] == "civ/settlement/000120"
    assert neighbor_road["destination"] == "镇000120"
    assert all(road["destination"] for road in plan["recipe"]["regional_roads"])
    neighbor_line = next(
        line
        for line in plan["streets"]["lines"]
        if line["class"] == "main" and line.get("regional_source") == "neighbor"
    )
    assert neighbor_line["destination"] == "镇000120"
    assert neighbor_line["destination_id"] == "civ/settlement/000120"


def test_city_map_render_writes_png_and_svg(tmp_path: Path) -> None:
    pytest.importorskip("matplotlib")
    from dreamulator.city.render import render_city_map

    frame = _frame()
    chyd = _fake_hydrology(frame)
    surface = SmoothElevation(frame)
    style = get_style("voronoi")
    lat, lon = frame.px_to_latlon(70.0, 64.0)
    settlement = {
        "id": "civ/settlement/000090",
        "tier": "city",
        "population": 4000,
        "functions": ["farm"],
        "site": {"lat": lat, "lon": lon},
    }
    plan = generate_city_plan(
        frame, chyd, surface, settlement, style=style, seed=3, planet_id="synthetic"
    )
    png = tmp_path / "city.png"
    written = render_city_map(plan, png, dpi=72, also_svg=True)
    assert png.is_file() and png.stat().st_size > 5000
    svg = tmp_path / "city.svg"
    assert svg.is_file() and "<svg" in svg.read_text(encoding="utf-8")
    assert {p.suffix for p in written} == {".png", ".svg"}


def test_map_styles_registry() -> None:
    assert {"zh_plan", "zh_topo", "zh_street", "osm"} <= set(MAP_STYLES)
    assert get_map_style("zh_plan").label == "中国城市规划图"
    assert get_map_style("zh_topo").label == "中国城市规划图（地形预设）"
    with pytest.raises(ValueError, match="未知城市图样式"):
        get_map_style("no_such_style")


def test_road_classes_for_level() -> None:
    assert road_classes_for_level("street") == ("street", "collector", "main")
    assert road_classes_for_level("collector") == ("collector", "main")
    assert road_classes_for_level("main") == ("main",)
    with pytest.raises(ValueError, match="未知道路等级"):
        road_classes_for_level("highway")


def test_rural_transition_parameter_validation() -> None:
    frame = _frame()
    chyd = _fake_hydrology(frame)
    surface = SmoothElevation(frame)
    style = get_style("voronoi")
    lat, lon = frame.px_to_latlon(70.0, 64.0)
    settlement = {
        "id": "civ/settlement/000070",
        "tier": "city",
        "population": 4000,
        "functions": ["farm"],
        "site": {"lat": lat, "lon": lon},
    }
    with pytest.raises(ValueError, match="rural_transition"):
        generate_city_plan(
            frame,
            chyd,
            surface,
            settlement,
            style=style,
            seed=3,
            rural_transition=1.2,
        )
    plan = generate_city_plan(
        frame,
        chyd,
        surface,
        settlement,
        style=style,
        seed=3,
        rural_transition=0.8,
    )
    assert plan["recipe"]["rural_transition"] == 0.8


def test_vectorize_lakes_builds_local_metre_rings() -> None:
    frame = _frame((64, 64))
    chyd = _fake_hydrology(frame)
    chyd.region.lakes[10:14, 10:14] = True
    lakes = vectorize_lakes(frame, chyd)
    assert len(lakes) == 1
    lake = lakes[0]
    assert lake["id"] == "lake_00"
    assert lake["area_m2"] == pytest.approx(16 * DX_M * DX_M, rel=0.02)
    ring = np.asarray(lake["exterior"], dtype=np.float64)
    assert len(ring) >= 4
    assert ring[:, 0].min() < frame.px_to_local(10.0, 10.0)[0]
    assert ring[:, 0].max() > frame.px_to_local(13.0, 13.0)[0]
    assert lake["holes"] == []


def test_vectorize_lakes_empty_mask() -> None:
    frame = _frame((64, 64))
    chyd = _fake_hydrology(frame)
    assert vectorize_lakes(frame, chyd) == []


def test_vectorize_ocean_preserves_window_edges() -> None:
    elevation = np.full((64, 64), 100.0, dtype=np.float64)
    elevation[0:10, 0:20] = -5.0
    frame = _frame((64, 64), elevation=elevation)
    chyd = _fake_hydrology(frame)
    ocean = vectorize_ocean(frame, chyd)
    assert len(ocean) == 1
    assert ocean[0]["id"] == "ocean_00"
    assert ocean[0]["area_m2"] == pytest.approx(200 * DX_M * DX_M, rel=0.03)
    ring = np.array(ocean[0]["exterior"])
    for col, row in [(-0.5, -0.5), (19.5, -0.5), (-0.5, 9.5)]:
        assert (ring == frame.px_to_local(col, row)).all(axis=1).any()
    # Only the interior bend is rounded.
    assert not (ring == frame.px_to_local(19.5, 9.5)).all(axis=1).any()
