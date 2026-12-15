"""Climate channel mapping for the Minecraft exporter.

Biomes follow the engine climate (repository conditioning temperature/precipitation)
plus elevation/slope, instead of the elevation-only heuristic the exporter used to
invent. Thresholds are declared empirical values (Köppen-lite), not physics.

Hydrology is deliberately NOT computed here: a window-level D8/priority-flood
implementation was retired by author ruling (2026-12-14). Inland rivers/lakes will
come from the repository hydrology channel once regional hydrology lands, sharing
the canvas S2 routing family instead of a second lightweight implementation.
"""

from __future__ import annotations

import numpy as np

# Köppen-lite mapping thresholds: declared empirical values (deg C, mm/yr).
BIOME_DESERT = 8
BIOME_SAVANNA = 9
BIOME_JUNGLE = 10
BIOME_BADLANDS = 11
BIOME_SNOWY_PLAINS = 12


def climate_biome_ids(
    temp_c: np.ndarray,
    precip_mm: np.ndarray,
    elev_m: np.ndarray,
    slope: np.ndarray,
    *,
    sea_level_m: float = 0.0,
    base_biomes: np.ndarray,
) -> np.ndarray:
    """Override the elevation-heuristic biome map with climate-driven classes.

    ``base_biomes`` carries the ocean/beach/peaks/snow classes already derived from
    elevation; climate only reassigns the land classes so coastlines stay honest.
    """
    t = np.asarray(temp_c, dtype=np.float64)
    p = np.asarray(precip_mm, dtype=np.float64)
    e = np.asarray(elev_m, dtype=np.float64)
    out = np.array(base_biomes, copy=True)
    from .voxel_core import recipe_constants

    c = recipe_constants()["climateBiome"]
    land = (e > sea_level_m) & (out != 6) & (out != 7)  # not stony/snowy peaks
    out[land & (t <= c["freezeT"])] = BIOME_SNOWY_PLAINS
    out[land & (t > c["freezeT"]) & (t <= c["taigaT"])] = 5  # taiga
    dry = land & (t > c["taigaT"]) & (p < c["dryP"])
    out[dry & (slope > c["badlandsSlope"])] = BIOME_BADLANDS
    out[dry & (slope <= c["badlandsSlope"])] = BIOME_DESERT
    semi = land & (t > c["taigaT"]) & (p >= c["dryP"]) & (p < c["semiP"])
    out[semi & (t > c["hotT"])] = BIOME_SAVANNA
    out[semi & (t <= c["hotT"])] = 3  # dry plains
    wet = land & (t > c["hotT"]) & (p >= c["jungleP"])
    out[wet] = BIOME_JUNGLE
    temperate = land & (t > c["taigaT"]) & (t <= c["hotT"]) & (p >= c["semiP"])
    out[temperate & (p >= c["forestP"])] = 4  # forest
    out[temperate & (p < c["forestP"])] = 3  # plains
    return out
