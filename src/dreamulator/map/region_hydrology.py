"""Regional hydrology channel of the refinement repository.

Window-scale drainage computed with the **same S2 family as the canvas chain**
(``prog_erosion``): priority-flood depression fill with eps grading, D8 receivers,
downstream-first accumulation, the cartographic channel-onset threshold and lake
masks. Runoff weight is Turc–Pike annual runoff from the repository
conditioning (precipitation + Hamon PET from mean temperature), normalised by the
fixed ``RUNOFF_REFERENCE_MM`` so the channel onset reads as an absolute minimum
discharge in every window, arid interiors included.

Products are stored per (tier, window, elevation fingerprint) under
``refinement/hydrology/<tier>/`` so repeated queries and the Minecraft exporter
reuse one computation; a changed elevation or climate fingerprint invalidates.

This replaces the retired window-level D8 heuristic: one routing family, one
water balance, shared with the canvas chain and (later) the global hydrology step.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

from dreamulator.engine.climate_physics import (
    annual_runoff_turc_pike,
    potential_evapotranspiration_hamon,
)
from dreamulator.map.prog_erosion import (
    RUNOFF_REFERENCE_MM,
    flow_accumulation,
    lake_mask,
    lake_mmu_cells,
    priority_flood,
    river_mask,
    river_threshold_cells,
)

if TYPE_CHECKING:
    from pathlib import Path

HYDROLOGY_SCHEMA = "region-hydrology-v2"


@dataclass(frozen=True)
class RegionHydrology:
    """Drainage products of one export/query window, raster-aligned to the DEM."""

    km_per_px: float
    filled_m: np.ndarray
    accumulation: np.ndarray
    channels: np.ndarray
    """Cartographic river network: land cells above the resolution-scaled channel
    onset (Q ≈ 2.1 m³/s mean annual discharge); arid reaches may carry no water."""
    perennial: np.ndarray
    """Channels in humid climates (P ≥ PET): sustained year-round under the
    annual-only regime approximation. Arid-climate channels are episodic."""
    lakes: np.ndarray
    lake_level_m: np.ndarray
    runoff_mm: np.ndarray
    receiver: np.ndarray


def compute_region_hydrology(
    elev_m: np.ndarray,
    *,
    km_per_px: float,
    temp_c: np.ndarray | None = None,
    precip_mm: np.ndarray | None = None,
    sea_level_m: float = 0.0,
) -> RegionHydrology:
    """Route water over the window with the canvas S2 family and a Turc–Pike weight.

    Temperature is the conditioning annual mean; the monthly Hamon cycle is
    approximated by repeating it (the conditioning grid carries no monthly cycle),
    a declared approximation shared with every consumer of this channel.
    """
    elev = np.asarray(elev_m, dtype=np.float64)
    land = elev > sea_level_m
    if temp_c is not None and precip_mm is not None:
        t = np.asarray(temp_c, dtype=np.float64)
        p = np.asarray(precip_mm, dtype=np.float64)
        monthly = np.repeat(t[:, :, None], 12, axis=2)
        pet = potential_evapotranspiration_hamon(monthly, 365.25 / 12.0)
        runoff = np.asarray(annual_runoff_turc_pike(p, pet), dtype=np.float64)
        weight = np.where(land, np.clip(runoff, 0.0, None) / RUNOFF_REFERENCE_MM, 0.0)
    else:
        runoff = np.zeros_like(elev)
        weight = land.astype(np.float64)
    filled, order, receiver = priority_flood(elev, land)
    acc = flow_accumulation(order, receiver, weight)
    channels = river_mask(acc, land, threshold_cells=river_threshold_cells(km_per_px))
    if temp_c is not None and precip_mm is not None:
        # Annual-only regime approximation (conditioning carries no monthly
        # cycle): humid-climate reaches sustain baseflow year-round, arid ones
        # flow episodically. The canvas monthly regime supersedes this once
        # monthly conditioning lands.
        perennial = channels & (p >= pet)
    else:
        perennial = channels.copy()
    lakes = lake_mask(filled, elev, min_cells=lake_mmu_cells(km_per_px))
    lake_level = np.where(lakes, filled, elev)
    return RegionHydrology(
        km_per_px=km_per_px,
        filled_m=filled,
        accumulation=np.asarray(acc, dtype=np.float64),
        channels=channels,
        perennial=perennial,
        lakes=lakes,
        lake_level_m=lake_level,
        runoff_mm=runoff,
        receiver=np.asarray(receiver, dtype=np.int32),
    )


def hydrology_dir_for(planet_dir: Path, tier_id: str) -> Path:
    return planet_dir / "refinement" / "hydrology" / tier_id


def conditioning_climate_sha(cond_dir: Path) -> str:
    """Fingerprint of the conditioning field backing a hydrology cache key."""
    manifest = cond_dir / "conditioning.json"
    if not manifest.is_file():
        return ""
    return str(json.loads(manifest.read_text(encoding="utf-8")).get("truth_sha256", ""))


def window_fingerprint(
    elev_m: np.ndarray,
    lat: float,
    lon: float,
    span_km: float,
    climate_sha: str = "",
    *,
    span_km_y: float | None = None,
) -> str:
    """Cache key of one window: elevation bytes + geometry + conditioning fingerprint.

    The conditioning sha makes a rebuilt climate field invalidate stored hydrology
    even when the elevation is unchanged. ``span_km_y`` distinguishes rectangular
    windows; it defaults to ``span_km`` so square keys stay stable.
    """
    span_y = span_km if span_km_y is None else span_km_y
    digest = hashlib.sha256()
    digest.update(np.ascontiguousarray(elev_m, dtype="<f4").tobytes())
    digest.update(f"{lat:.4f}|{lon:.4f}|{span_km:.3f}|{span_y:.3f}|{climate_sha}".encode())
    return digest.hexdigest()[:16]


def store_hydrology(
    out_dir: Path, key: str, hyd: RegionHydrology, *, meta: dict[str, object]
) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / f"{key}.npz"
    np.savez_compressed(
        path,
        filled_m=hyd.filled_m.astype(np.float32),
        accumulation=hyd.accumulation.astype(np.float32),
        channels=hyd.channels,
        perennial=hyd.perennial,
        lakes=hyd.lakes,
        lake_level_m=hyd.lake_level_m.astype(np.float32),
        runoff_mm=hyd.runoff_mm.astype(np.float32),
        receiver=hyd.receiver,
    )
    (out_dir / f"{key}.json").write_text(
        json.dumps({"schema": HYDROLOGY_SCHEMA, "km_per_px": hyd.km_per_px, **meta}, indent=2),
        encoding="utf-8",
    )
    return path


def load_hydrology(out_dir: Path, key: str) -> RegionHydrology | None:
    path = out_dir / f"{key}.npz"
    manifest = out_dir / f"{key}.json"
    if not path.is_file() or not manifest.is_file():
        return None
    meta = json.loads(manifest.read_text(encoding="utf-8"))
    if meta.get("schema") != HYDROLOGY_SCHEMA:
        return None
    with np.load(path) as d:
        return RegionHydrology(
            km_per_px=float(meta["km_per_px"]),
            filled_m=d["filled_m"].astype(np.float64),
            accumulation=d["accumulation"].astype(np.float64),
            channels=d["channels"],
            perennial=d["perennial"],
            lakes=d["lakes"],
            lake_level_m=d["lake_level_m"].astype(np.float64),
            runoff_mm=d["runoff_mm"].astype(np.float64),
            receiver=d["receiver"],
        )
