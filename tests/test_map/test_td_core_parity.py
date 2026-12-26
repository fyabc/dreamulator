"""Parity between the shared TS TD core and the parity-pinned numpy adapter.

The core (`frontend/src/td-core/`) is the single source of TD window geometry and
conditioning constants. Python's numpy adapter (`refinement_store.tangent_plane_latlon`,
`refinement_grid` chart maps, `td_core._plan_window_numpy`) must agree with the core's
scalar reference, evaluated through the Node bridge. These tests pin that agreement
so the two ends cannot drift (multi-end principle 2/6). Skipped without Node >= 22.18.
"""

from __future__ import annotations

import json
import math
from typing import TYPE_CHECKING

import numpy as np
import pytest

from dreamulator.map import td_core
from dreamulator.map.node_runtime import node_ts_runtime
from dreamulator.map.refinement_grid import make_global_grid
from dreamulator.map.refinement_store import RefinementStore, tangent_plane_latlon

if TYPE_CHECKING:
    from pathlib import Path

pytestmark = pytest.mark.skipif(node_ts_runtime() is None, reason="Node >= 22.18 required")

RADIUS_KM = 6371.0
COARSE_KM = 23.0


@pytest.mark.parametrize(("radius_km", "middle"), [(6371.0, 7), (3389.5, 4), (1737.4, 2)])
def test_native_subdivision_plan(radius_km: float, middle: int) -> None:
    plan = td_core.native_subdivision_plan(radius_km, 4096)
    assert plan["meridional_source_sample_m"] == pytest.approx(np.pi * radius_km * 1000 / 4096)
    assert plan["subdivisions_per_native_pixel"] == {
        "overview": 1,
        "intermediate": middle,
        "90m": 8 * middle,
        "30m": 24 * middle,
    }


@pytest.mark.parametrize(
    ("lat", "lon", "span_x", "span_y", "coarse"),
    [
        (40, 23, 46, 46, 23),
        (39.99, 22.91, 62, 49, 23),
        (20, 179.9, 62, 52, 23),
        (25, 115, 65, 80, 23),
        (50, 17, 90, 64, 23),
        (89.9, 80, 65, 60, 23),
        (-89.9, -87, 73, 91, 23),
        (-50, 177, 46, 47, 7.86),
    ],
)
def test_repository_tile_coverage_matches_api(
    tmp_path: Path, lat: float, lon: float, span_x: float, span_y: float, coarse: float
) -> None:
    grid = make_global_grid(RADIUS_KM, coarse_km=coarse)
    store = RefinementStore(tmp_path / "repository", grid, planet_id="planet_earth")
    wanted = store.window_tiles(lat, lon, span_x, span_km_y=span_y)
    got = td_core._node_call(
        "repositoryWindowTiles",
        {
            "window": {
                "lat": lat,
                "lon": lon,
                "spanXKm": span_x,
                "spanYKm": span_y,
                "radiusKm": RADIUS_KM,
            },
            "coarseKm": coarse,
        },
    )
    assert {(tile["chartId"], tile["row"], tile["col"]) for tile in got} == {
        (chart, row, col) for chart, pairs in wanted.items() for row, col in pairs
    }


@pytest.mark.parametrize("tier", ["90m", "30m"])
def test_selection_jobs_match_repository(tmp_path: Path, tier: str) -> None:
    window = {"lat": -37.55, "lon": 16.875, "radiusKm": RADIUS_KM, "spanXKm": 55, "spanYKm": 58}
    request = {"window": window, "tier": tier, "runtime": {"kind": "browser"}, "saved": []}
    cold = td_core.plan_selection(request)
    grid = make_global_grid(RADIUS_KM, coarse_km=cold["coarseKm"])
    store = RefinementStore(tmp_path / "repository", grid, planet_id="planet_earth")
    wanted = store.window_tiles(window["lat"], window["lon"], 55, span_km_y=58)
    assert {(tile["chartId"], tile["row"], tile["col"]) for tile in cold["jobs"]} == {
        (chart, row, col) for chart, pairs in wanted.items() for row, col in pairs
    }
    partial = td_core.plan_selection({**request, "saved": cold["tiles"][:1]})
    assert partial["jobs"] == cold["tiles"][1:]


def test_recipe_constants_match_json_single_source() -> None:
    constants = td_core.recipe_constants()
    json_path = td_core._recipe_path()
    assert constants == json.loads(json_path.read_text(encoding="utf-8"))
    recipe = td_core.conditioning_recipe("90m")
    assert recipe["coarseKm"] == constants["coarseKm"]["90m"]
    assert recipe["precipitationCvEpsilonMm"] == 1e-3
    assert recipe["seaLevelReference"] == "truth-cell"
    assert recipe["condSnr"] == [0.2, 0.2, 1.0, 0.2, 1.0]


def test_canvas_calibration_matches_recipe() -> None:
    from dreamulator.map.td_canvas_build import DEFAULT_GENERATION
    from dreamulator.map.td_canvas_worker import CHANNELS

    r = td_core.recipe_constants()
    assert DEFAULT_GENERATION["cond_snr"] == r["condSnr"]
    assert DEFAULT_GENERATION["seed"] == r["seed"]["default"]
    assert DEFAULT_GENERATION["edge_padding_cells"] == r["edgePaddingCells"]
    channels = {c[0]: c for c in CHANNELS}
    assert channels["heightmap"][3] == r["condDefaults"]["0"]
    assert channels["temperature_std"][2] == r["internalScales"]["temperature_std_c"]


def test_tangent_grid_parity_square_and_rectangular() -> None:
    cases = [
        (0.0, 10.0, 150.0, 64, None, None),
        (-44.02, 171.19, 200.0, 96, 120.0, 58),
        (25.0, 20.0, 100.0, 48, 60.0, 29),
    ]
    for lat0, lon0, span_x, n_x, span_y, n_y in cases:
        t_lat, t_lon = tangent_plane_latlon(
            lat0, lon0, RADIUS_KM, span_x, n_x, span_km_y=span_y, n_px_y=n_y
        )
        ny = n_x if n_y is None else n_y
        sy = span_x if span_y is None else span_y
        points = [
            {
                "lat0": lat0,
                "lon0": lon0,
                "radiusKm": RADIUS_KM,
                "spanXKm": span_x,
                "spanYKm": sy,
                "nX": n_x,
                "nY": ny,
                "ix": float(ix),
                "iy": float(iy),
            }
            for iy, ix in [
                (0, 0),
                (0, n_x - 1),
                (ny - 1, 0),
                (ny - 1, n_x - 1),
                (ny // 2, n_x // 2),
            ]
        ]
        ref = td_core.reference_evaluate("tangentGridPoint", points)
        for (iy, ix), r in zip(
            [(0, 0), (0, n_x - 1), (ny - 1, 0), (ny - 1, n_x - 1), (ny // 2, n_x // 2)],
            ref,
            strict=False,
        ):
            assert t_lat[iy, ix] == pytest.approx(r["lat"], abs=1e-7)
            assert t_lon[iy, ix] == pytest.approx(r["lon"], abs=1e-7)


def test_tangent_isotropy_guard_rejects_anisotropic() -> None:
    with pytest.raises(ValueError, match="isotropic pixel pitch"):
        tangent_plane_latlon(0.0, 0.0, RADIUS_KM, 100.0, 50, span_km_y=100.0, n_px_y=20)


def test_chart_cell_mapping_parity() -> None:
    grid = make_global_grid(RADIUS_KM, coarse_km=COARSE_KM)
    for chart_id, lat, lon in [
        ("eq", 5.0, 30.0),
        ("mid_s", -44.02, 171.19),
        ("pole_n", 80.0, -50.0),
    ]:
        chart = grid.chart(chart_id)
        row, col = chart.latlon_to_cell(np.array(lat), np.array(lon))
        ref = td_core.reference_evaluate(
            "latlonToCell",
            [
                {
                    "radiusKm": RADIUS_KM,
                    "coarseKm": COARSE_KM,
                    "chartId": chart_id,
                    "latDeg": lat,
                    "lonDeg": lon,
                }
            ],
        )[0]
        assert float(row) == pytest.approx(ref["row"], abs=1e-6)
        assert float(col) == pytest.approx(ref["col"], abs=1e-6)
        back_lat, back_lon = chart.cell_to_latlon(np.array(float(row)), np.array(float(col)))
        ref2 = td_core.reference_evaluate(
            "cellToLatlon",
            [
                {
                    "radiusKm": RADIUS_KM,
                    "coarseKm": COARSE_KM,
                    "chartId": chart_id,
                    "row": float(row),
                    "col": float(col),
                }
            ],
        )[0]
        assert float(back_lat) == pytest.approx(ref2["lat"], abs=1e-6)
        assert float(back_lon) == pytest.approx(ref2["lon"], abs=1e-6)


def test_boundary_weights_parity() -> None:
    grid = make_global_grid(RADIUS_KM, coarse_km=COARSE_KM)
    lats = [-60.0, -50.0, -25.0, 0.0, 25.0, 50.0, 60.0]
    weights = grid.boundary_weights(np.array(lats))
    for i, lat in enumerate(lats):
        ref = td_core.reference_evaluate(
            "boundaryWeights", [{"latDeg": lat, "radiusKm": RADIUS_KM}]
        )[0]
        for cid in weights:
            assert float(weights[cid][i]) == pytest.approx(ref[cid], abs=1e-6)


def test_condition_side_and_lapse_parity() -> None:
    sides = td_core.reference_evaluate(
        "conditionSide", [{"spanKm": s, "coarseKm": COARSE_KM} for s in (45.0, 120.0, 184.0, 200.0)]
    )
    assert sides == [2, 5, 8, 9]
    lapse = td_core.reference_evaluate(
        "lapseRate", [{"annualPrecipMm": p} for p in (0.0, 800.0, 3000.0)]
    )
    for p, r in zip((0.0, 800.0, 3000.0), lapse, strict=False):
        expected = max(-9.8, min(-4.0, -6.5 + 0.0015 * p)) / 1000.0
        assert r == pytest.approx(expected, abs=1e-12)
    sea = td_core.reference_evaluate(
        "seaLevelTemperature",
        [{"tMeanC": 15.0, "annualPrecipMm": 800.0, "referenceElevM": 1000.0}],
    )[0]
    assert sea == pytest.approx(15.0 - expected_lapse(800.0) * 1000.0, abs=1e-9)


def expected_lapse(p: float) -> float:
    return max(-9.8, min(-4.0, -6.5 + 0.0015 * p)) / 1000.0


def test_plan_window_node_matches_numpy_fallback() -> None:
    for window in [
        {"lat": -44.02, "lon": 171.19, "spanXKm": 200.0, "spanYKm": 120.0, "radiusKm": RADIUS_KM},
        {"lat": 14.2, "lon": 60.9, "spanXKm": 184.32, "spanYKm": 184.32, "radiusKm": RADIUS_KM},
        {"lat": 25.0, "lon": 20.0, "spanXKm": 150.0, "spanYKm": 90.0, "radiusKm": RADIUS_KM},
    ]:
        req = {"window": window, "coarseKm": COARSE_KM}
        node_plan = td_core._node_call("planWindow", req)
        np_plan = td_core._plan_window_numpy(req)
        assert node_plan["nX"] == np_plan["nX"]
        assert node_plan["nY"] == np_plan["nY"]
        assert node_plan["origin"] == np_plan["origin"]
        assert node_plan["charts"] == np_plan["charts"]
        assert node_plan["inputSizeX"] == np_plan["inputSizeX"]
        assert node_plan["inputSizeY"] == np_plan["inputSizeY"]
        assert node_plan["pitchKm"] == pytest.approx(np_plan["pitchKm"], abs=1e-9)


def test_rectangular_stage_plan_tiles_stay_square() -> None:
    req = {
        "window": {
            "lat": -44.02,
            "lon": 171.19,
            "spanXKm": 160.0,
            "spanYKm": 96.0,
            "radiusKm": RADIUS_KM,
        },
        "coarseKm": COARSE_KM,
        "stage": True,
    }
    plan = td_core._node_call("planWindow", req)
    stage = plan["stage"]
    assert stage["inputSizeX"] != stage["inputSizeY"]  # rectangular mosaic
    assert stage["sizeX"] == stage["inputSizeX"] * 256
    assert stage["sizeY"] == stage["inputSizeY"] * 256
    # Every decoder tile is the fixed square decoderSize; only the count differs per axis.
    assert stage["totals"]["decoder"] > 0
    assert math.isclose(stage["padded"]["right"] - stage["padded"]["left"], stage["sizeX"] + 96)
    assert math.isclose(stage["padded"]["bottom"] - stage["padded"]["top"], stage["sizeY"] + 96)
