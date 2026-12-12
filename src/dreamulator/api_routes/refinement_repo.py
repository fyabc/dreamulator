"""Read-only status and coverage endpoints for the fixed-grid refinement repository."""

from __future__ import annotations

import io
from typing import TYPE_CHECKING, Any

import numpy as np
from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel

from dreamulator.map.refinement_store import RefinementStore, TileProvider
from dreamulator.map.refinement_tiers import (
    REFINEMENT_TIERS,
    get_tier,
    make_truth_tile_provider,
)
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
                corners_r = np.array([r0 - 0.5, r0 - 0.5, r1 - 0.5, r1 - 0.5], dtype=np.float64)
                corners_c = np.array([c0 - 0.5, c1 - 0.5, c0 - 0.5, c1 - 0.5], dtype=np.float64)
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


@router.get("/{world_name}/maps/{planet_id}/refinement-repo/window")
def get_refinement_repo_window(
    world_name: str,
    planet_id: str,
    lat: float,
    lon: float,
    span_km: float = 120.0,
    tier: str = "90m",
    profile: str = "default",
    size: int = 512,
    branch: str | None = None,
) -> Response:
    """Return a float32 .npy elevation window using persisted tiles with truth fallback.

    Returns 204 No Content when no persisted tiles exist for this tier/window so
    the client can immediately fall back to its local base truth raster.
    """
    try:
        tier_spec = get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if tier_spec.tier_id == "truth":
        return Response(status_code=204)

    pdir = _planet_dir(world_name, planet_id, branch)
    repo_dir = pdir / "refinement" / "store"
    if not (repo_dir / "store.json").is_file():
        return Response(status_code=204)

    store = RefinementStore.open(repo_dir)
    if not store.coverage_summary(tier_spec.tier_id, profile):
        return Response(status_code=204)

    truth_provider: TileProvider | None = None

    def read_only_provider(
        chart: Any,
        tile_row: int,
        tile_col: int,
        r0_cell: int,
        c0_cell: int,
        r1_cell: int,
        c1_cell: int,
    ) -> tuple[np.ndarray, dict[str, Any]]:
        nonlocal truth_provider
        if truth_provider is None:
            truth_provider = make_truth_tile_provider(pdir, pixels_per_cell=store.pixels_per_cell)
        return truth_provider(chart, tile_row, tile_col, r0_cell, c0_cell, r1_cell, c1_cell)

    # Query without writing fallback tiles into the persistent store:
    # check coverage first, then sample persisted tiles + in-memory truth fallback.
    out_px = max(64, min(1024, size))
    orig_put = store.put_tile

    def _noop_put(*_args: Any, **_kwargs: Any) -> Any:
        return None

    store.put_tile = _noop_put  # type: ignore[method-assign]
    try:
        res = store.query_window(
            lat,
            lon,
            span_km,
            tier_id=tier_spec.tier_id,
            profile_id=profile,
            provider=read_only_provider,
            output_px=out_px,
        )
    finally:
        store.put_tile = orig_put  # type: ignore[method-assign]

    if res.tiles_hit == 0:
        return Response(status_code=204)

    buf = io.BytesIO()
    np.save(buf, res.elevation_m.astype(np.float32))
    return Response(
        content=buf.getvalue(),
        media_type="application/octet-stream",
        headers={
            "X-Refinement-Tiles-Hit": str(res.tiles_hit),
            "X-Refinement-Charts-Used": ",".join(res.charts_used),
        },
    )
