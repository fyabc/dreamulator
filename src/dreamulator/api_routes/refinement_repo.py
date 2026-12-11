"""Read-only status and coverage endpoints for the fixed-grid refinement repository."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from dreamulator.map.refinement_store import RefinementStore
from dreamulator.map.refinement_tiers import REFINEMENT_TIERS, get_tier
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path

router = APIRouter(prefix="/api/worlds", tags=["refinement-repo"])
_manager = WorldManager()


class TierInfo(BaseModel):
    tier_id: str
    coarse_km: float
    output_m: float
    description: str


class TileCoverageBox(BaseModel):
    tile_row: int
    tile_col: int
    lat_min: float
    lat_max: float
    lon_min: float
    lon_max: float


class ChartCoverage(BaseModel):
    chart_id: str
    kind: str
    tiles_count: int
    tile_boxes: list[TileCoverageBox]


class RefinementRepoStatus(BaseModel):
    world: str
    planet_id: str
    tier: str
    profile: str
    conditioning_ready: bool
    store_initialized: bool
    total_tiles: int
    tiers: list[TierInfo]
    charts: list[ChartCoverage]


def _planet_dir(world_name: str, planet_id: str, branch: str | None) -> Path:
    try:
        world_dir = _manager.world_dir(world_name)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=f"World not found: {world_name}") from exc
    maps_dir = world_dir / "branches" / branch / "maps" if branch else world_dir / "maps"
    target = maps_dir / planet_id
    if not target.is_dir():
        raise HTTPException(status_code=404, detail=f"Planet not found: {planet_id}")
    return target


@router.get(
    "/{world_name}/maps/{planet_id}/refinement-repo/status",
    response_model=RefinementRepoStatus,
)
def get_refinement_repo_status(
    world_name: str,
    planet_id: str,
    tier: str = "90m",
    profile: str = "default",
    branch: str | None = None,
) -> RefinementRepoStatus:
    """Return conditioning readiness, fixed tiers, and per-chart tile coverage boxes."""
    try:
        get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    pdir = _planet_dir(world_name, planet_id, branch)
    cond_ready = (pdir / "refinement" / "conditioning" / "conditioning.json").is_file()
    repo_dir = pdir / "refinement" / "store"
    store_ready = (repo_dir / "store.json").is_file()

    tiers = [
        TierInfo(
            tier_id=spec.tier_id,
            coarse_km=spec.coarse_km,
            output_m=spec.output_m,
            description=spec.description,
        )
        for spec in REFINEMENT_TIERS.values()
    ]

    charts: list[ChartCoverage] = []
    total_tiles = 0
    if store_ready:
        store = RefinementStore.open(repo_dir)
        coverage = store.coverage_summary(tier, profile)
        for spec in store.grid.charts:
            coords = coverage.get(spec.chart_id, [])
            boxes: list[TileCoverageBox] = []
            for tr, tc in coords:
                r0, c0, r1, c1 = store.tile_bounds_cells(tr, tc)
                corners_r = np.array([r0, r0, r1 - 1, r1 - 1], dtype=np.float64)
                corners_c = np.array([c0, c1 - 1, c0, c1 - 1], dtype=np.float64)
                lats, lons = spec.cell_to_latlon(corners_r, corners_c)
                boxes.append(
                    TileCoverageBox(
                        tile_row=tr,
                        tile_col=tc,
                        lat_min=round(float(lats.min()), 4),
                        lat_max=round(float(lats.max()), 4),
                        lon_min=round(float(lons.min()), 4),
                        lon_max=round(float(lons.max()), 4),
                    )
                )
            total_tiles += len(boxes)
            charts.append(
                ChartCoverage(
                    chart_id=spec.chart_id,
                    kind=spec.kind,
                    tiles_count=len(boxes),
                    tile_boxes=boxes,
                )
            )

    return RefinementRepoStatus(
        world=world_name,
        planet_id=planet_id,
        tier=tier,
        profile=profile,
        conditioning_ready=cond_ready,
        store_initialized=store_ready,
        total_tiles=total_tiles,
        tiers=tiers,
        charts=charts,
    )
