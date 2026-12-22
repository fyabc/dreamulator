"""Built-in city style presets (G4 phase 2)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

BlockShape = Literal["grid", "voronoi"]


@dataclass(frozen=True)
class PlannedGridStyle:
    """Parameters of a built-in city style preset."""

    name: str
    urban_style: str
    block_shape: BlockShape
    density_ppha_range: tuple[float, float]
    block_size_m_range: tuple[float, float]
    street_width_m_range: tuple[float, float]
    main_street_width_ratio: float
    max_parcel_area_m2: float
    min_parcel_area_m2: float
    min_parcel_span_m: float
    building_setback_m: float
    max_build_slope_deg: float
    site_max_slope_deg: float
    river_clearance_margin_m: float
    river_green_belt_m: float
    min_channel_discharge_m3s: float
    default_stories: int
    grid_angle_deg: float


STYLE_PRESETS: dict[str, PlannedGridStyle] = {
    "voronoi": PlannedGridStyle(
        name="voronoi",
        urban_style="modern_mixed",
        block_shape="voronoi",
        density_ppha_range=(100.0, 200.0),
        block_size_m_range=(70.0, 110.0),
        street_width_m_range=(6.0, 10.0),
        main_street_width_ratio=1.6,
        max_parcel_area_m2=320.0,
        min_parcel_area_m2=70.0,
        min_parcel_span_m=6.0,
        building_setback_m=2.0,
        max_build_slope_deg=15.0,
        site_max_slope_deg=5.0,
        river_clearance_margin_m=20.0,
        river_green_belt_m=25.0,
        min_channel_discharge_m3s=1.0,
        default_stories=2,
        grid_angle_deg=0.0,
    ),
    "planned_grid": PlannedGridStyle(
        name="planned_grid",
        urban_style="modern_mixed",
        block_shape="grid",
        density_ppha_range=(80.0, 150.0),
        block_size_m_range=(70.0, 120.0),
        street_width_m_range=(8.0, 12.0),
        main_street_width_ratio=1.6,
        max_parcel_area_m2=320.0,
        min_parcel_area_m2=70.0,
        min_parcel_span_m=7.0,
        building_setback_m=2.0,
        max_build_slope_deg=15.0,
        site_max_slope_deg=5.0,
        river_clearance_margin_m=20.0,
        river_green_belt_m=25.0,
        min_channel_discharge_m3s=1.0,
        default_stories=2,
        grid_angle_deg=0.0,
    ),
}


def get_style(name: str) -> PlannedGridStyle:
    """Return a built-in style preset by name."""
    try:
        return STYLE_PRESETS[name]
    except KeyError as exc:
        valid = ", ".join(sorted(STYLE_PRESETS))
        raise ValueError(f"Unknown city style '{name}'. Supported styles: {valid}") from exc
