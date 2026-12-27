"""Adapt a selected, north-first region to the survey renderer without a pack directory."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import numpy as np

from .carto_render import SURVEY_RANGE_M, render_carto, survey_title
from .satellite_color import ColorizeInputs

if TYPE_CHECKING:
    from pathlib import Path


def render_window(
    height_m: np.ndarray,
    sea: np.ndarray,
    lake: np.ndarray | None,
    frame: dict[str, Any],
    rivers: dict[str, Any] | None,
    layers: tuple[str, ...],
    out: Path,
    *,
    font_path: Path | None = None,
    title: str | None = None,
    contours: bool = False,
    hillshade_exaggeration: int = 1,
) -> dict[str, object]:
    """Frame distances are kilometres. Pack river vertices arrive as centre-origin (y, x)."""
    w = float(frame["extentKmX"])
    h = float(frame["extentKmY"])
    lat, lon = float(frame["centerLat"]), float(frame["centerLon"])
    dy = h / height_m.shape[0]
    zeros = np.zeros_like(height_m)
    segments = flows = regimes = None
    if rivers and rivers["segs"]:
        segments = np.asarray(rivers["segs"], dtype=float)[..., ::-1] + [w / 2, h / 2]
        flows = np.asarray(rivers["flows"], dtype=float)
        if rivers.get("regimes"):
            regimes = np.asarray(rivers["regimes"], dtype=np.uint8)
    inputs = ColorizeInputs(
        height_m=height_m,
        km_per_px=dy,
        sea_water=sea,
        sea_depth_m=np.maximum(-height_m, 0),
        biome_codes=zeros,
        biome_legend={},
        rivers=zeros,
        river_depth_m=zeros,
        flow=zeros,
        wear=zeros,
        deposits=zeros,
        ice_m=zeros,
        npp_gc_m2_yr=zeros,
        lake=lake,
        river_segments=segments,
        river_segment_flows=flows,
        river_segment_regimes=regimes,
        km_per_deg=float(np.deg2rad(1) * frame["radiusKm"]),
        projection=frame.get("projection") or "equirect",
    )
    return render_carto(
        inputs,
        out,
        SURVEY_RANGE_M,
        res=height_m.shape[0],
        width_km=w,
        dpi=None,
        center_lat=lat,
        center_lon=lon,
        title=survey_title(lat, lon) if title is None else title,
        contours=contours,
        hillshade_exaggeration=hillshade_exaggeration,
        layers=layers,
        font_path=font_path,
    )
