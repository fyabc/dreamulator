"""Read-only comparisons in the world overview."""

from __future__ import annotations

import json
import math
from typing import TYPE_CHECKING, Any

import msgpack
import numpy as np
import pytest

from dreamulator.discovery import discover, select_cards, wet_share

if TYPE_CHECKING:
    from pathlib import Path


def site(cell: int, lon: float, temp: float) -> dict[str, Any]:
    return dict(
        id=str(cell),
        cell=cell,
        lon=lon,
        lat=0,
        temperature=temp,
        rainfall=600,
        tier="city",
        population=100,
        height=200,
    )


def test_nearest_on_sphere_and_deterministic_tie() -> None:
    sites = [site(1, 179, 10), site(2, -179, 10), site(3, 0, 10)]
    expected = select_cards(sites, 1000, {})
    assert expected == select_cards(sites[::-1], 1000, {})
    assert expected[0]["kind"] == "distance"
    assert expected[0]["points"] == [sites[2], sites[0]]
    assert expected[0]["km"] == pytest.approx(math.radians(179) * 1000)


def test_signed_latitude_grid_and_radius() -> None:
    a, b = site(1, 179, 20), site(2, -179, 10)
    assert select_cards([a, b], 6000, {})[0]["kind"] == "temperature"
    assert select_cards([a, b], 19000, {})[0]["kind"] == "distance"
    a["lat"], b["lat"] = -5, 5
    assert select_cards([a, b], 1000, {})[0]["kind"] == "distance"
    a["lat"] = 5
    b["cell"] = 1
    assert select_cards([a, b], 1000, {})[0]["kind"] == "distance"
    assert not select_cards([], 1, {})
    assert select_cards([a], 1, {})[0]["count"] == 1


def test_discovery_matches_grid_and_climate_year(tmp_path: Path) -> None:
    wet = [200] + [0] * 9 + [200, 200]
    assert wet_share(wet) == 1
    meta = tmp_path / "map.yaml"
    monthly = tmp_path / "climate_monthly.msgpack"
    meta.write_text(
        json.dumps(
            dict(planet_id="p", radius_km=5000, simulation_grid=dict(id="grid", num_cells=2))
        ),
        encoding="utf-8",
    )
    rows = [
        dict(site(i, 10 * i, 20), cell_id=i, scores=dict(temperature_c=20, precipitation_mm=600))
        for i in range(2)
    ]
    data = dict(planet=dict(id="p"), inputs=dict(grid_id="grid"), settlements=rows)
    for n, (gid, start, row) in enumerate(
        [
            ("grid", "vernal_equinox", wet),
            ("stale", "vernal_equinox", wet),
            ("grid", "unknown", wet),
            ("grid", "vernal_equinox", [0] * 12),
            ("grid", "vernal_equinox", [20] * 12),
            ("grid", "vernal_equinox", wet[:-1]),
        ]
    ):
        monthly.write_bytes(
            msgpack.packb(
                dict(
                    grid_id=gid,
                    num_cells=2,
                    months=12,
                    month_0=start,
                    p_monthly=np.array(row + [50] * 12, dtype="<f4").tobytes(),
                )
            )
        )
        deck = discover(data, meta, monthly)
        assert deck and deck["count"] == 2
        assert deck["cards"][0]["kind"] == ("rain" if not n else "distance")
    data["inputs"]["grid_id"] = "other"
    assert discover(data, meta, None) is None
