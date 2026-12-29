"""City inputs from one registered cube window. Never route the cropped DEM."""

from __future__ import annotations

from collections import Counter
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.map.channel_width import hydraulic_width_m
from dreamulator.map.published_terrain import verified_window
from dreamulator.map.pyramid_view import project_view, river_segments, spacing_m
from dreamulator.map.region_sheet import window_side
from dreamulator.map.region_window import region_window
from dreamulator.map.terrain_pyramid import TerrainPyramid
from dreamulator.map.water_snapshot import CUBE_SCHEMA, WaterSnapshot

from .city_hydrology import CityHydrology, WindowWater, city_water_fields
from .frame import TileFrame, WindowRef
from .water_policy import city_window_mode

if TYPE_CHECKING:
    from pathlib import Path


def _river_chains(data: dict[str, Any]) -> list[dict[str, Any]]:
    """Join directed reaches up to junctions or regime changes, keeping every edge."""
    lines, flow, regime = river_segments(data)
    lines = (lines - data["view"]["span_km"] / 2) * 1000
    widths = hydraulic_width_m(flow)
    outgoing = {tuple(start): i for i, (start, _) in enumerate(lines)}
    incoming = Counter(tuple(end) for _, end in lines)
    next_edge: dict[int, int] = {}
    for i, (_, end) in enumerate(lines):
        j = outgoing.get(tuple(end))
        if j is not None and incoming[tuple(end)] == 1 and regime[i] == regime[j]:
            next_edge[i] = j
    chains = []
    heads = sorted(set(range(len(lines))) - set(next_edge.values()))
    for i in heads:
        edges = [i]
        while i in next_edge:
            i = next_edge[i]
            edges.append(i)
        points = [lines[edges[0], 0].tolist(), *lines[edges, 1].tolist()]
        # Discharge is attached to the upstream pixel. Extend it to the terminal point.
        samples = [*edges, i]
        chains.append(
            {
                "points_m": points,
                "discharge_m3s": flow[samples].tolist(),
                "width_m": widths[samples].tolist(),
                "perennial": not bool(regime[i]),
            }
        )
    if sum(len(line["points_m"]) - 1 for line in chains) != len(lines):
        raise ValueError("Invalid directed river network")
    return chains


def project_city_window(
    planet_dir: Path, digest: str, *, local_preview: bool
) -> tuple[TileFrame, dict[str, np.ndarray], dict[str, Any]]:
    """Verify the live inputs, registered digest and pair before spatial sampling."""
    try:
        store = TerrainPyramid(planet_dir)
        payload, header = verified_window(store, planet_dir.name, digest)
    except (KeyError, IndexError, AttributeError, TypeError, OverflowError) as exc:
        raise ValueError("Malformed registered city window") from exc
    if (
        header["schema"] != CUBE_SCHEMA
        or header["tier"] != "30m"
        or header["requested_tier"] != "30m"
        or header.get("fallback")
        or not header.get("pair")
    ):
        raise ValueError("City planning requires a joint 30m cube window without fallback")
    if not local_preview and city_window_mode(header) is None:
        raise ValueError(
            "Official cities require simple or strict water. Use --local-preview for display water."
        )
    parent = store.revision
    del header, store
    data = WaterSnapshot(payload, revision=digest, parent=parent).registered_view()
    view = data["view"]
    span = view["span_km"]
    if span != view["span_km_y"]:
        raise ValueError("Register a square city window")
    geom = region_window(view["lat"], view["lon"], span, data["grid"]["radius_km"])
    spacing = spacing_m(data)
    side = window_side(span, spacing)
    dx = span * 1000 / side
    if dx > spacing:
        raise ValueError("Register a smaller city window to preserve native detail")
    fields = project_view(data, side, side)
    if (
        fields["unresolved_basin"].any()
        or not np.isfinite(fields["lake_level_m"][fields["lakes"]]).all()
    ):
        raise ValueError("Unresolved water bodies in city window")
    ref = WindowRef(
        planet_dir,
        dx,
        geom,
        parent,
        data["pair"],
        data["state"],
        water_mode=data.get("water_mode", "strict"),
    )
    frame = TileFrame(ref, fields["elevation_m"], tile_sha256=digest)
    return frame, fields, data


def city_window_inputs(
    planet_dir: Path, digest: str, *, local_preview: bool, clearance_margin_m: float
) -> tuple[TileFrame, CityHydrology]:
    frame, fields, data = project_city_window(planet_dir, digest, local_preview=local_preview)
    water = WindowWater(
        ocean=fields["ocean"],
        lakes=fields["lakes"],
        lake_level_m=fields["lake_level_m"],
        channels=fields["channels"],
        sea_level_m=data["sea_level_m"],
        rivers=_river_chains(data),
    )
    return frame, city_water_fields(frame, water, fields["discharge_m3s"], clearance_margin_m)
