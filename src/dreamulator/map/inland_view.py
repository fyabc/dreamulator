"""Cut a uniform native view out of an already verified inland drainage graph."""

from __future__ import annotations

import math
from graphlib import TopologicalSorter
from typing import TYPE_CHECKING, Any

import numpy as np

from .inland_review import TIERS, Box
from .lake_review import LAKE_REVIEW
from .water_snapshot import SCHEMA
from .world_hydrology import CHANNEL_Q_M3S, OCEAN, _river_ids

if TYPE_CHECKING:
    from .inland_pair import InlandPair
    from .terrain_pyramid import TerrainPyramid


def _reaches(
    links: np.ndarray, flow: np.ndarray, active: np.ndarray, minimum_m3s: float = CHANNEL_Q_M3S
) -> tuple[np.ndarray, dict[int, list[int]]]:
    channels = np.flatnonzero(flow >= minimum_m3s)
    downstream: TopologicalSorter[int] = TopologicalSorter()
    for source in channels:
        downstream.add(int(source))
        target = links[source]
        if target >= 0 and flow[target] >= minimum_m3s:
            downstream.add(int(source), int(target))
    order = np.fromiter(downstream.static_order(), dtype=np.int64)
    codes = np.zeros(len(links) + 1, dtype=np.int32)
    _river_ids(
        order, np.append(links, -1), codes, np.append(flow, 0.0), np.append(active, 0), minimum_m3s
    )
    upstream: dict[int, list[int]] = {}
    for source in channels:
        code, target_code = codes[source], codes[links[source]]
        if target_code and target_code != code:
            upstream.setdefault(int(target_code), []).append(int(code))
    return codes[:-1], upstream


def _cut(
    store: TerrainPyramid,
    pair: InlandPair,
    tier: str,
    requested: str,
    bounds: Box,
    coverage: Box,
    ground_start: int,
) -> dict[str, Any]:
    product = pair.tiers[tier]
    report = pair.report
    factor = report["tiers"][tier]["factor"]
    north, west, south, east = coverage
    top, left, bottom, right = bounds
    width = store.truth.width * factor
    start, begin = top - north * factor, left - west * factor
    stop, end = bottom - north * factor, right - west * factor
    rows, cols = (south - north) * factor, (east - west) * factor
    size = rows * cols
    ground = product.elevation_m.reshape(-1)[ground_start : ground_start + size].reshape(rows, cols)
    offset = len(product.receiver) - product.elevation_m.size + ground_start
    area = slice(offset, offset + size)
    links = product.receiver[area] - offset
    links = np.where((links >= 0) & (links < size), links, -1)
    flow = product.discharge_m3s[area]
    active = product.active_months[area]
    coastal = report["schema"] == "coastal-water-review-v1"
    lake = report["schema"] == LAKE_REVIEW
    wet = (product.receiver[area] < 0) & (coastal or lake)
    threshold = store.meta.get("river_q_m3s", {}).get(tier, store.meta["channel_q_m3s"])
    codes, upstream = _reaches(links, np.where(wet, 0.0, flow), active, threshold)
    codes[wet] = report["lake"]["code"] if lake else OCEAN
    selection = np.s_[start:stop, begin:end]
    local = codes.reshape(rows, cols)[selection]
    targets = links.reshape(rows, cols)[selection]
    if ((targets < 0) & (local >= 0)).any():
        raise ValueError("Mixed-resolution contact inside a uniform inland window")

    def pixel(index: int) -> int:
        row, col = divmod(int(index), cols)
        return int((north * factor + row) * width + (west * factor + col) % width)

    def ref(code: int) -> str:
        if code == OCEAN:
            return "ocean"
        if code < 0:
            return f"lake/{-code}"
        return f"river/{tier}/{pixel(code - 1)}"

    bodies = {}
    if (local == OCEAN).any():
        bodies["ocean"] = {"kind": "ocean", "level_m": store.meta["sea_level_m"]}
    if lake and (local < 0).any():
        code = report["lake"]["code"]
        bodies[ref(code)] = store._body(code)
    for code in np.unique(local[local > 0]):
        last = int(code) - 1
        target = links[last]
        months = int(active[last])
        bodies[ref(code)] = {
            "kind": "perennial_river" if months == 12 else "seasonal_river",
            "regime_basis": "model_monthly_runoff",
            "active_months": months,
            "q_m3s": float(flow[last]),
            "upstream": [ref(other) for other in upstream.get(code, [])],
            "downstream": ref(codes[target]) if target >= 0 and codes[target] else None,
        }

    def inside(indices: np.ndarray) -> np.ndarray:
        row, col = np.divmod(indices, cols)
        return np.asarray((start <= row) & (row < stop) & (begin <= col) & (col < end))

    sources = np.flatnonzero((codes > 0) & (links >= 0))
    visible = inside(sources)
    sections = [
        {
            "from_pixel": pixel(sources[index]),
            "to_pixel": pixel(links[sources[index]]),
            "direction": "out" if visible[index] else "in",
            "ref": ref(codes[sources[index]]),
            "q_m3s": float(flow[sources[index]]),
        }
        for index in np.flatnonzero(visible != inside(links[sources]))
    ]
    dest_rows, dest_cols = np.divmod(targets.astype(np.int64), cols)
    receivers = (dest_rows + north * factor) * width + (west * factor + dest_cols) % width
    receivers[targets < 0] = -1
    step = store.step / factor
    tiles = {f"{tier}/{side}": pair.revision for side in ("west", "east")}
    if lake:
        tiles = {f"{tier}/lake": pair.revision}
    elif coastal:
        tiles = {f"{tier}/coast": pair.revision}
    elif report["split"] is None:
        tiles = {f"{tier}/inland": pair.revision}
    elif tier in {"90m", "30m"} and not west < report["split"] < east:
        tiles = {f"{tier}/core": pair.revision}
    return {
        "schema": SCHEMA,
        "parent": store.revision,
        "pair": pair.revision,
        "state": "accepted",
        "tier": tier,
        "requested_tier": requested,
        "fallback": None if requested == tier else "no_joint_fine_coverage",
        "planet": store.meta["planet"],
        "sea_level_m": store.meta["sea_level_m"],
        "tiles": tiles,
        "resampling": "native",
        "river_sections": sections,
        "grid": {
            "north_deg": 90 - top * step,
            "west_deg": left % width * step - 180,
            "step_deg": step,
            "radius_km": store.meta["radius_km"],
        },
        "elevation_m": ground[selection].tolist(),
        "water": [[ref(code) if code else None for code in row] for row in local.tolist()],
        "bodies": bodies,
        "discharge_m3s": flow.reshape(rows, cols)[selection].tolist(),
        "receiver_pixel": receivers.tolist(),
        "global_width": width,
    }


def inland_window(
    store: TerrainPyramid,
    pair: InlandPair,
    requested: str,
    extent: tuple[float, float, float, float],
    *,
    halo: int,
    allow_fallback: bool = False,
) -> dict[str, Any] | None:
    """Require both the view halo and a two-ring buffer from any coarse contact."""
    tiers = TIERS[1 : TIERS.index(requested) + 1] if allow_fallback else (requested,)
    for tier in reversed(tiers):
        if tier not in pair.tiers:
            continue
        factor = pair.report["tiers"][tier]["factor"]
        regions = [pair.report["box"]]
        if tier == "90m" and "surface_box" in pair.report:
            regions = [pair.report["surface_box"]]
        if tier == "30m":
            regions = pair.report.get("fine_boxes", [pair.report["fine_box"]])
        top, left = (math.floor(value * factor) - halo for value in extent[:2])
        bottom, right = (math.ceil(value * factor) + halo for value in extent[2:])
        ground_start = 0
        for region in regions:
            north, west, south, east = region
            width = store.truth.width * factor
            offset = (west * factor - left + width - 1) // width * width
            if (
                north * factor + 2 <= top < bottom <= south * factor - 2
                and west * factor + 2 <= left + offset < right + offset <= east * factor - 2
                and max(bottom - top, right - left) <= 512
            ):
                return _cut(
                    store,
                    pair,
                    tier,
                    requested,
                    (top, left + offset, bottom, right + offset),
                    region,
                    ground_start,
                )
            ground_start += (south - north) * (east - west) * factor**2
    return None
