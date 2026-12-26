from __future__ import annotations

import hashlib
import json
import math
from typing import TYPE_CHECKING, Any

import pytest

from dreamulator.map.water_snapshot import SCHEMA, WaterSnapshot

if TYPE_CHECKING:
    from pathlib import Path


def snapshot(path: Path, state: str = "accepted", **changes: Any) -> WaterSnapshot:
    data = {
        "schema": SCHEMA,
        "parent": "base",
        "state": state,
        "tier": "90m",
        "grid": {"north_deg": 0.005, "west_deg": -0.005, "step_deg": 0.001, "radius_km": 6371},
        "elevation_m": [[0] * 10 for _row in range(10)],
        "water": [[None] * 10 for _row in range(10)],
        "bodies": {"main": {"kind": "perennial_river", "q_m3s": 12}},
    }
    data["water"][3] = ["main"] * 10
    payload = json.dumps({**data, **changes}).encode("utf-8")
    path.write_bytes(payload)
    return WaterSnapshot(path, revision=hashlib.sha256(payload).hexdigest(), parent="base")


QUERY: dict[str, Any] = {
    "lat": 0,
    "lon": 0,
    "radius_km": 0.3,
    "kinds": ["perennial_river"],
    "max_spacing_m": 120,
}


def test_bank_and_cross_window_lookup(tmp_path: Path) -> None:
    patch = snapshot(tmp_path / "water.json")
    east = patch.window(top=0, left=5, bottom=10, right=10, min_q_m3s=13)
    west = patch.window(top=0, left=0, bottom=10, right=5)
    assert east["visible"] == [] and west["visible"] == ["main"]
    assert east["bodies"] == west["bodies"]
    assert east["water"][3][0] == west["water"][3][-1] == "main"
    east["bodies"]["main"]["kind"] = "lake"
    result = patch.nearest(**QUERY)
    assert result["status"] == "found" and result["ref"] == "main"
    assert result["distance_km"] == pytest.approx(6371 * math.radians(0.001))
    assert patch.nearest(**{**QUERY, "lat": 0.0015})["distance_km"] == pytest.approx(0.0)
    assert patch.nearest(**{**QUERY, "kinds": ["lake"]})["status"] == "no_match"
    assert patch.nearest(**{**QUERY, "radius_km": 0.1})["status"] == "no_match"
    assert patch.nearest(**{**QUERY, "radius_km": 0.6})["status"] == "missing"
    assert patch.nearest(**{**QUERY, "max_spacing_m": 30})["status"] == "insufficient_precision"


def test_meridian_corner_has_one_deterministic_river_pixel(tmp_path: Path) -> None:
    width = 8192
    step = 360 / width
    latitude = 90 - 1834 * step
    cells = [[None] * 10 for _row in range(10)]
    cells[4][4] = cells[5][5] = "main"
    patch = snapshot(
        tmp_path / "water.json",
        grid={
            "north_deg": latitude + 5 * step,
            "west_deg": 180 - 5 * step,
            "step_deg": step,
            "radius_km": 6371,
        },
        water=cells,
        global_width=width,
        discharge_m3s=[[12.0] * 10 for _row in range(10)],
        receiver_pixel=[[-1] * 10 for _row in range(10)],
    )
    for lon in (-180, 180):
        result = patch.nearest(
            lat=latitude, lon=lon, radius_km=6, kinds=["perennial_river"], max_spacing_m=5000
        )
        assert result["pixel"] == 1834 * width - 1
        assert result["distance_km"] == 0
        assert result["nearest"] == {"lat": latitude, "lon": -180}


def test_snapshot_is_fail_closed(tmp_path: Path) -> None:
    path = tmp_path / "water.json"
    for state in ("preview", "simulated"):
        patch = snapshot(path, state)
        result = patch.nearest(**QUERY)
        assert result["status"] == state and result["distance_km"] is None
    assert patch.nearest(**QUERY, allow_simulation=True)["state"] == "simulated"
    assert WaterSnapshot(path, revision=patch.revision, parent="other").status == "stale"
    assert snapshot(path, elevation_m=[[1]]).status == "corrupt"
    assert snapshot(path, bodies={}).status == "corrupt"
    path.write_bytes(b"{}")
    assert WaterSnapshot(path, revision=patch.revision, parent="base").status == "corrupt"
    path.unlink()
    missing = WaterSnapshot(path, revision=patch.revision, parent="base")
    assert missing.nearest(**QUERY)["status"] == "missing"
    with pytest.raises(ValueError):
        patch.nearest(**{**QUERY, "lat": float("nan")})


def test_joint_lookup_distinguishes_local_flow_reach_end_and_ocean(tmp_path: Path) -> None:
    receiver = [[-1] * 10 for _row in range(10)]
    flow = [[0.0] * 10 for _row in range(10)]
    codes = [[None] * 10 for _row in range(10)]
    codes[5][3:7] = ["lake", "reach", "reach", "sea"]
    flow[5][3:7] = [0.0, 9.0, 12.0, 15.0]
    mouth = 90000 * 360000 + 180000
    receiver[5][4:6] = [mouth, mouth + 1]
    bodies = {
        "lake": {"kind": "lake", "level_m": 70, "q_m3s": 8, "downstream": "reach"},
        "reach": {"kind": "perennial_river", "q_m3s": 12, "downstream": "sea"},
        "sea": {"kind": "ocean", "level_m": 0},
    }
    patch = snapshot(
        tmp_path / "water.json",
        global_width=360000,
        bodies=bodies,
        water=codes,
        receiver_pixel=receiver,
        discharge_m3s=flow,
    )
    query = {**QUERY, "lat": -0.0005, "kinds": ["lake", "perennial_river", "ocean"]}
    lake, reach, outlet, sea = [
        patch.nearest(**{**query, "lon": lon}) for lon in (-0.0015, -0.0005, 0.0005, 0.0015)
    ]
    assert lake["body"] == bodies["lake"] and "pixel_q_m3s" not in lake
    assert reach["pixel_q_m3s"] == 9 and reach["body"]["q_m3s"] == 12
    assert reach["receiver_pixel"] == outlet["pixel"] == mouth
    assert outlet["pixel_q_m3s"] == 12 and outlet["receiver_pixel"] == sea["pixel"]
    assert sea["ocean_pixel_inflow_m3s"] == 15 and "pixel_q_m3s" not in sea
    assert "body" not in patch.nearest(**{**query, "max_spacing_m": 1})


def test_coarse_and_unknown_lakes_are_not_site_evidence(tmp_path: Path) -> None:
    path = tmp_path / "water.json"
    root = snapshot(path, tier="truth")
    assert root.nearest(**{**QUERY, "radius_km": 0.1})["status"] == "insufficient_precision"
    basin = snapshot(path, bodies={"main": {"kind": "unresolved_basin", "level_m": None}})
    assert basin.nearest(**{**QUERY, "kinds": ["lake"]})["status"] == "unresolved_basin"
    assert not basin.window(top=0, left=0, bottom=10, right=10)["visible"]
    assert snapshot(path, global_width=360000, receiver_pixel=[[1]]).status == "corrupt"
    assert snapshot(path, bodies=[]).status == "corrupt"
