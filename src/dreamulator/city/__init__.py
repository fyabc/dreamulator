"""City block plan generation (G4 phase 2): 30 m tile frame, hydrology, site and grid."""

from .city_hydrology import (
    DEFAULT_CITY_RIVER_MIN_Q_M3S,
    CityHydrology,
    compute_city_hydrology,
    hydraulic_width_m,
    lake_summary,
    vectorize_rivers,
)
from .frame import SmoothElevation, TileFrame, TileRef, sample_tile_climate, tile_ref_for_site
from .plan import (
    CITY_PLAN_SCHEMA,
    GENERATOR_VERSION,
    build_city_plan,
    generate_city_plan,
    write_city_plan,
)
from .site import CityAnchor, refine_anchor
from .styles import STYLE_PRESETS, PlannedGridStyle, get_style

__all__ = [
    "CITY_PLAN_SCHEMA",
    "DEFAULT_CITY_RIVER_MIN_Q_M3S",
    "GENERATOR_VERSION",
    "STYLE_PRESETS",
    "CityAnchor",
    "CityHydrology",
    "PlannedGridStyle",
    "SmoothElevation",
    "TileFrame",
    "TileRef",
    "build_city_plan",
    "compute_city_hydrology",
    "generate_city_plan",
    "get_style",
    "hydraulic_width_m",
    "lake_summary",
    "refine_anchor",
    "sample_tile_climate",
    "tile_ref_for_site",
    "vectorize_rivers",
    "write_city_plan",
]
