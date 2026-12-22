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

    from .refinement_store import RefinementStore

HYDROLOGY_SCHEMA = "region-hydrology-v2"

SECONDS_PER_EARTH_YEAR = 365.25 * 86400.0


def river_threshold_cells_for_q(q_m3s: float, km_per_px: float) -> int:
    """Reference-cell channel threshold equivalent to one mean annual discharge.

    Inverse of the river-channel discharge conversion
    ``Q = A_ref * R0 * dx^2 / T_year``.  Passing a lower ``q_m3s`` than the
    cartographic onset (~2.1 m³/s) widens the channel network to smaller streams.
    """
    if not np.isfinite(q_m3s) or q_m3s <= 0:
        raise ValueError("q_m3s must be finite and positive")
    dx_m = km_per_px * 1000.0
    r0_m = RUNOFF_REFERENCE_MM / 1000.0
    cells = q_m3s * SECONDS_PER_EARTH_YEAR / (r0_m * dx_m * dx_m)
    return max(4, int(round(cells)))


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
    river_min_q_m3s: float | None = None,
) -> RegionHydrology:
    """Route water over the window with the canvas S2 family and a Turc–Pike weight.

    Temperature is the conditioning annual mean; the monthly Hamon cycle is
    approximated by repeating it (the conditioning grid carries no monthly cycle),
    a declared approximation shared with every consumer of this channel.

    ``river_min_q_m3s`` optionally overrides the channel-onset discharge; the
    default uses the cartographic threshold (Q ≈ 2.1 m³/s at any pixel size).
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
    threshold_cells = (
        river_threshold_cells(km_per_px)
        if river_min_q_m3s is None
        else river_threshold_cells_for_q(river_min_q_m3s, km_per_px)
    )
    channels = river_mask(acc, land, threshold_cells=threshold_cells)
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
    """Identity of available global and block conditioning for manifest lookups."""
    digest = hashlib.sha256()
    for name in ("conditioning.json", "blocks.json"):
        path = cond_dir / name
        if path.is_file():
            manifest = json.loads(path.read_text(encoding="utf-8"))
            manifest.pop("built_at", None)
            digest.update(name.encode())
            digest.update(json.dumps(manifest, sort_keys=True).encode())
    return digest.hexdigest()


def sample_region_climate(
    store: RefinementStore,
    cond_dir: Path,
    lat: float,
    lon: float,
    span_km: float,
    *,
    tier_id: str,
    output_px: int,
    output_px_y: int | None,
    span_km_y: float | None,
) -> tuple[np.ndarray, np.ndarray] | tuple[None, None]:
    """Read climate only when conditioning covers the full drainage window."""
    from .refinement_tiers import make_conditioning_tile_provider

    if not cond_dir.is_dir():
        return None, None
    channels = []
    try:
        for channel in ("temperature_sea_level_c", "precipitation_mm"):
            provider = make_conditioning_tile_provider(
                cond_dir,
                tier_id=tier_id,
                pixels_per_cell=store.pixels_per_cell,
                tile_cells=store.tile_cells,
                channel=channel,
            )
            channels.append(
                store.query_window(
                    lat,
                    lon,
                    span_km,
                    tier_id=tier_id,
                    profile_id="default",
                    provider=provider,
                    output_px=output_px,
                    output_px_y=output_px_y,
                    span_km_y=span_km_y,
                    cache_tiles=False,
                ).elevation_m
            )
    except FileNotFoundError:
        # A partially covered window must not mix climate weights with uniform weights.
        return None, None
    return channels[0], channels[1]


def sampled_climate_sha(temp_c: np.ndarray | None, precip_mm: np.ndarray | None) -> str:
    """Cache the climate actually used for routing, including absent coverage."""
    if temp_c is None or precip_mm is None:
        return ""
    digest = hashlib.sha256()
    digest.update(np.ascontiguousarray(temp_c, dtype="<f4"))
    digest.update(np.ascontiguousarray(precip_mm, dtype="<f4"))
    return digest.hexdigest()


def window_fingerprint(
    elev_m: np.ndarray,
    lat: float,
    lon: float,
    span_km: float,
    climate_sha: str = "",
    *,
    span_km_y: float | None = None,
    river_min_q_m3s: float | None = None,
) -> str:
    """Cache key of one window: elevation bytes + geometry + conditioning fingerprint.

    The conditioning sha makes a rebuilt climate field invalidate stored hydrology
    even when the elevation is unchanged. ``span_km_y`` distinguishes rectangular
    windows; it defaults to ``span_km`` so square keys stay stable. A non-default
    ``river_min_q_m3s`` extends the key so overridden channels never collide.
    """
    span_y = span_km if span_km_y is None else span_km_y
    q_tag = "" if river_min_q_m3s is None else f"|q{river_min_q_m3s:.6g}"
    digest = hashlib.sha256()
    digest.update(np.ascontiguousarray(elev_m, dtype="<f4").tobytes())
    digest.update(f"{lat:.4f}|{lon:.4f}|{span_km:.3f}|{span_y:.3f}|{climate_sha}{q_tag}".encode())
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
