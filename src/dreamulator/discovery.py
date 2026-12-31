"""Small, read-only comparisons for the world introduction. Never part of simulation inputs."""

from __future__ import annotations

import contextlib
import math
from heapq import nsmallest
from typing import TYPE_CHECKING, Any

import msgpack
import numpy as np
import yaml
from scipy.spatial import cKDTree

if TYPE_CHECKING:
    from collections.abc import Iterator
    from pathlib import Path

Site = dict[str, Any]
Choice = tuple[float, float, int, int]


def _number(v: Any) -> bool:
    return isinstance(v, (int, float)) and math.isfinite(v)


def _rain(path: Path, grid: dict[str, Any], annual: dict[int, float]) -> dict[int, list[float]]:
    data = msgpack.unpackb(path.read_bytes())
    if (
        data.get("grid_id") != grid.get("id")
        or data.get("num_cells") != grid["num_cells"]
        or data.get("months") != 12
        or data.get("month_0") != "vernal_equinox"
    ):
        return {}
    cells = list(annual)
    quantized = data.get("dtype") == "int16"
    # Each quantized month can differ by half a bin. Reject unrelated years on the same grid.
    tolerance = 6 * abs(data["p_scale"]) if quantized else 0
    rows = np.frombuffer(data["p_monthly"], dtype="<i2" if quantized else "<f4")
    rain = rows.reshape(grid["num_cells"], 12)[cells]
    if quantized:
        rain = (rain.astype(float) * data["p_scale"] + data["p_offset"]).astype(np.float32)
    return {
        cell: row.tolist()
        for cell, row in zip(cells, rain, strict=True)
        if np.isfinite(row).all()
        and row.min() >= 0
        and row.sum() > 0
        and math.isclose(float(row.sum()), annual[cell], rel_tol=1e-5, abs_tol=tolerance + 0.001)
    }


def wet_share(row: list[float]) -> float:
    """The year is cyclic. Use the same twelve decoded values as the map."""
    wrap = row + row[:2]
    return max(sum(wrap[i : i + 3]) for i in range(12)) / sum(row)


def _contrasts(
    sites: list[Site],
    cities: list[int],
    xyz: np.ndarray,
    radius: float,
    shares: dict[int, float],
    rain: bool,
) -> list[Choice]:
    # A sliding window, bounded shortlist and no all-pairs matrix, including in Pyodide.
    key = "temperature" if rain else "lat"
    ordered = sorted(cities, key=lambda i: sites[i][key])

    def candidates() -> Iterator[Choice]:
        for k, i in enumerate(ordered):
            a = sites[i]
            if rain and i not in shares:
                continue
            for other in range(k + 1, len(ordered)):
                j = ordered[other]
                b = sites[j]
                delta = b[key] - a[key]
                if delta > 0.5 or (not rain and delta == 0.5):
                    break
                if a["cell"] == b["cell"]:
                    continue
                if rain:
                    if j not in shares:
                        continue
                    low, high = sorted((a["rainfall"], b["rainfall"]))
                    diff = abs(shares[i] - shares[j])
                    if low >= 500 and low >= high * 0.95 and diff >= 0.3:
                        yield (-diff, 0.0, i, j) if shares[i] > shares[j] else (-diff, 0.0, j, i)
                else:
                    gap = abs(a["temperature"] - b["temperature"])
                    if gap < 10:
                        continue
                    km = 2 * radius * math.asin(min(1, math.dist(xyz[i], xyz[j]) / 2))
                    if km < 600:
                        yield (
                            (-gap, km, i, j)
                            if a["temperature"] > b["temperature"]
                            else (-gap, km, j, i)
                        )

    return nsmallest(256, candidates())


def select_cards(sites: list[Site], radius: float, rain: dict[int, list[float]]) -> list[Site]:
    if not sites:
        return []
    sites = sorted(sites, key=lambda s: s["id"])
    lon, lat = np.radians([(s["lon"], s["lat"]) for s in sites]).T
    xyz = np.column_stack((np.cos(lat) * np.cos(lon), np.cos(lat) * np.sin(lon), np.sin(lat)))
    cities = [
        i
        for i, s in enumerate(sites)
        if s["tier"] in ("city", "metropolis") and _number(s["temperature"])
    ]
    shares = {
        i: wet_share(rain[sites[i]["cell"]])
        for i in cities
        if sites[i]["cell"] in rain and _number(sites[i]["rainfall"])
    }
    pools = {
        "temperature": _contrasts(sites, cities, xyz, radius, shares, False),
        "rain": _contrasts(sites, cities, xyz, radius, shares, True),
    }
    if len(sites) > 1:
        tree = cKDTree(xyz)
        distances, neighbors = tree.query(xyz, k=2)
        isolated = []
        for i in np.argsort(-distances[:, 1], kind="stable")[:24]:
            chord = distances[i, 1]
            if chord <= 0:
                break
            near = tree.query_ball_point(xyz[i], np.nextafter(chord, np.inf))
            j = min(
                (j for j in near if j != i),
                default=int(neighbors[i, 1]),
                key=lambda j: (math.dist(xyz[i], xyz[j]), j),
            )
            isolated.append((-float(chord), 2 * radius * math.asin(min(1, chord / 2)), int(i), j))
        pools["distance"] = isolated

    cards: list[Site] = []
    used: set[int] = set()
    for _ in range(6):
        for kind, pairs in pools.items():
            for _, km, i, j in pairs:
                a, b = sites[i], sites[j]
                if a["cell"] in used or b["cell"] in used:
                    continue
                used.update((a["cell"], b["cell"]))
                pair = [a, b]
                if kind == "rain":
                    pair = [dict(s, months=rain[s["cell"]]) for s in pair]
                cards.append({"kind": kind, "points": pair, "km": km if kind != "rain" else None})
                break
    if len(cards) < 3:
        for key in ("population", "height"):
            valid = [s for s in sites if _number(s[key])]
            if valid:
                top = max(valid, key=lambda s: s[key])
                if top["cell"] not in used:
                    cards.append(
                        {
                            "kind": key,
                            "points": [top],
                            "count": len(valid),
                            "ties": sum(s[key] == top[key] for s in valid),
                        }
                    )
                    used.add(top["cell"])
    return cards


def discover(data: dict[str, Any], meta: Path, monthly: Path | None) -> dict[str, Any] | None:
    """Build the small presentation deck from an already decoded settlement document."""
    info = yaml.safe_load(meta.read_text(encoding="utf-8"))
    grid = info.get("simulation_grid") or {}
    radius = info.get("radius_km")
    if (
        info["planet_id"] != data["planet"]["id"]
        or not _number(radius)
        or radius <= 0
        or not grid.get("id")
        or grid["id"] != data.get("inputs", {}).get("grid_id")
    ):
        return None
    sites = []
    for row in data["settlements"]:
        cell = row["cell_id"]
        if not (
            isinstance(cell, int)
            and 0 <= cell < grid["num_cells"]
            and -180 <= row["lon"] <= 180
            and -90 <= row["lat"] <= 90
        ):
            continue
        scores = row.get("scores") or {}
        sites.append(
            {k: row.get(k) for k in ("id", "name", "lon", "lat", "population", "tier")}
            | dict(
                cell=cell,
                height=(row.get("site") or {}).get("elevation_m"),
                temperature=scores.get("temperature_c"),
                rainfall=scores.get("precipitation_mm"),
            )
        )
    rain = {}
    if monthly:
        annual = {
            s["cell"]: s["rainfall"]
            for s in sites
            if s["tier"] in ("city", "metropolis") and _number(s["rainfall"])
        }
        with contextlib.suppress(OSError, ValueError, KeyError, TypeError, AttributeError):
            rain = _rain(monthly, grid, annual)
    return {
        "version": 1,
        "count": len(sites),
        "grid": grid["id"],
        "cards": select_cards(sites, radius, rain),
    }
