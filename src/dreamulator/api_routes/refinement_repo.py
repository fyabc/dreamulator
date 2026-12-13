"""Read-only status and coverage endpoints for the fixed-grid refinement repository."""

from __future__ import annotations

import io
import json
import shutil
from datetime import datetime
from typing import TYPE_CHECKING, Any

import numpy as np
from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel

from dreamulator.map.refinement_grid import conditioning_dir_for, store_dir_for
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


class ConditioningInfo(BaseModel):
    tier_id: str
    prepared: bool
    stale: bool
    global_prepared: bool = False
    built_at: str | None = None
    truth_sha256: str | None = None
    climate_sha256: str | None = None
    charts: list[ChartCoverage] = []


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
    conditioning: list[ConditioningInfo] = []


def _conditioning_entries(pdir: Path) -> list[ConditioningInfo]:
    """Prepared conditioning fields per tier, with a cheap input-mtime staleness flag.

    The exact fingerprint check happens when a refinement runs; this flag only
    tells the inspector that the inputs changed after the field was prepared.
    """
    from dreamulator.map.refinement_grid import load_blocks_manifest, make_global_grid

    entries: list[ConditioningInfo] = []
    inputs = [pdir / "terrain" / "truth.json", pdir / "climate" / "climate_monthly.npz"]
    input_mtime = max((p.stat().st_mtime for p in inputs if p.is_file()), default=0.0)
    for spec in REFINEMENT_TIERS.values():
        if spec.tier_id == "truth":
            continue
        cdir = conditioning_dir_for(pdir, spec.tier_id)
        manifest_path = cdir / "conditioning.json"
        blocks_manifest = load_blocks_manifest(cdir)
        global_prepared = manifest_path.is_file()
        if not global_prepared and blocks_manifest is None:
            entries.append(ConditioningInfo(tier_id=spec.tier_id, prepared=False, stale=False))
            continue
        manifest = (
            json.loads(manifest_path.read_text(encoding="utf-8"))
            if global_prepared
            else blocks_manifest
        )
        assert manifest is not None
        built_at = manifest.get("built_at")
        stale = False
        if built_at:
            try:
                stale = input_mtime > datetime.fromisoformat(str(built_at)).timestamp()
            except ValueError:
                stale = True
        else:
            stale = input_mtime > manifest_path.stat().st_mtime
        charts: list[ChartCoverage] = []
        if blocks_manifest is not None:
            grid = make_global_grid(
                float(blocks_manifest["radius_km"]), coarse_km=float(blocks_manifest["coarse_km"])
            )
            tile_cells = int(blocks_manifest["tile_cells"])
            for chart_id, pairs in blocks_manifest.get("blocks", {}).items():
                chart = grid.chart(chart_id)
                boxes: list[TileCoverageBox] = []
                for row, col in pairs:
                    r0, c0 = row * tile_cells, col * tile_cells
                    r1, c1 = r0 + tile_cells, c0 + tile_cells
                    corners_r = np.array([r0 - 0.5, r0 - 0.5, r1 - 0.5, r1 - 0.5])
                    corners_c = np.array([c0 - 0.5, c1 - 0.5, c0 - 0.5, c1 - 0.5])
                    lats, lons = chart.cell_to_latlon(corners_r, corners_c)
                    boxes.append(
                        TileCoverageBox(
                            tile_row=row,
                            tile_col=col,
                            lat_min=round(float(lats.min()), 4),
                            lat_max=round(float(lats.max()), 4),
                            lon_min=round(float(lons.min()), 4),
                            lon_max=round(float(lons.max()), 4),
                        )
                    )
                charts.append(
                    ChartCoverage(
                        chart_id=chart_id, kind=chart.kind, tiles_count=len(boxes), tile_boxes=boxes
                    )
                )
        entries.append(
            ConditioningInfo(
                tier_id=spec.tier_id,
                prepared=True,
                stale=stale,
                global_prepared=global_prepared,
                built_at=built_at,
                truth_sha256=manifest.get("truth_sha256"),
                climate_sha256=manifest.get("climate_sha256"),
                charts=charts,
            )
        )
    return entries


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
    conditioning = _conditioning_entries(pdir)
    requested = next((entry for entry in conditioning if entry.tier_id == tier), None)
    cond_ready = bool(requested and requested.prepared and not requested.stale)
    repo_dir = store_dir_for(pdir, tier, get_tier(tier).coarse_km)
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
        conditioning=conditioning,
    )


@router.post("/{world_name}/maps/{planet_id}/refinement-repo/prepare")
def prepare_refinement_conditioning(
    world_name: str,
    planet_id: str,
    tier: str = "90m",
    scope: str = "global",
    lat: float | None = None,
    lon: float | None = None,
    span_km: float | None = None,
    branch: str | None = None,
) -> dict[str, object]:
    """Materialize conditioning of one tier: whole planet, or just a selection's blocks."""
    from dreamulator.map.refinement_grid import (
        build_global_conditioning,
        conditioning_dir_for,
        store_dir_for,
    )
    from dreamulator.map.refinement_store import RefinementStore

    try:
        tier_spec = get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if tier_spec.tier_id == "truth":
        raise HTTPException(
            status_code=422, detail="The truth tier is a source field, not conditioning"
        )
    if scope not in ("global", "window"):
        raise HTTPException(status_code=422, detail="scope must be 'global' or 'window'")
    planet_dir = _planet_dir(world_name, planet_id, branch)
    cond_dir = conditioning_dir_for(planet_dir, tier_spec.tier_id)
    if scope == "window":
        if lat is None or lon is None or span_km is None:
            raise HTTPException(status_code=422, detail="window scope needs lat, lon and span_km")
        repo_dir = store_dir_for(planet_dir, tier_spec.tier_id, tier_spec.coarse_km)
        store = (
            RefinementStore.open(repo_dir)
            if (repo_dir / "store.json").is_file()
            else RefinementStore(
                repo_dir,
                make_global_grid_for(planet_dir, tier_spec.coarse_km),
                planet_id=planet_dir.name,
                conditioning_sha256="",
                pixels_per_cell=tier_spec.pixels_per_cell,
            )
        )
        written = store.ensure_conditioning_blocks(
            planet_dir,
            lat,
            lon,
            span_km,
            tier_id=tier_spec.tier_id,
            output_m=tier_spec.output_m,
            cond_dir=cond_dir,
        )
        return {
            "world": world_name,
            "planet_id": planet_id,
            "tier": tier_spec.tier_id,
            "scope": "window",
            "blocks_written": written,
            "conditioning_ready": True,
        }
    _, _, manifest = build_global_conditioning(
        planet_dir, output_dir=cond_dir, coarse_km=tier_spec.coarse_km
    )
    return {
        "world": world_name,
        "planet_id": planet_id,
        "tier": tier_spec.tier_id,
        "scope": "global",
        "conditioning_ready": True,
        "truth_sha256": str(manifest.get("truth_sha256", "")),
    }


def make_global_grid_for(planet_dir: Path, coarse_km: float) -> Any:
    """Grid of a planet from its truth radius, for opening a store before any refine."""
    from dreamulator.map.refinement_grid import make_global_grid

    meta = json.loads((planet_dir / "terrain" / "truth.json").read_text(encoding="utf-8"))
    return make_global_grid(float(meta["radius_km"]), coarse_km=coarse_km)


@router.delete(
    "/{world_name}/maps/{planet_id}/refinement-repo/conditioning/{tier}/{chart_id}/{tile_row}/{tile_col}"
)
def delete_refinement_conditioning_block(
    world_name: str,
    planet_id: str,
    tier: str,
    chart_id: str,
    tile_row: int,
    tile_col: int,
    branch: str | None = None,
) -> dict[str, object]:
    """Drop one prepared conditioning block."""
    from dreamulator.map.refinement_grid import (
        conditioning_block_path,
        conditioning_dir_for,
        load_blocks_manifest,
    )

    try:
        get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    pdir = _planet_dir(world_name, planet_id, branch)
    cdir = conditioning_dir_for(pdir, tier)
    path = conditioning_block_path(cdir, chart_id, tile_row, tile_col)
    if not path.is_file():
        return {"deleted": False}
    path.unlink()
    manifest = load_blocks_manifest(cdir)
    if manifest is not None:
        pairs = [
            pair
            for pair in manifest.get("blocks", {}).get(chart_id, [])
            if pair != [tile_row, tile_col]
        ]
        manifest.setdefault("blocks", {})[chart_id] = pairs
        (cdir / "blocks.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return {"deleted": True, "chart_id": chart_id, "tile_row": tile_row, "tile_col": tile_col}


@router.delete("/{world_name}/maps/{planet_id}/refinement-repo/conditioning/{tier}")
def delete_refinement_conditioning(
    world_name: str,
    planet_id: str,
    tier: str,
    branch: str | None = None,
) -> dict[str, object]:
    """Drop a prepared conditioning field; tiles derived from it become stale."""
    from dreamulator.map.refinement_grid import conditioning_dir_for

    try:
        get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    pdir = _planet_dir(world_name, planet_id, branch)
    cdir = conditioning_dir_for(pdir, tier)
    if not cdir.is_dir():
        return {"deleted": False}
    if cdir == pdir / "refinement" / "conditioning":
        # Legacy root field: remove only its own files, keep per-tier subdirectories.
        for path in cdir.iterdir():
            if path.is_file():
                path.unlink()
    else:
        shutil.rmtree(cdir)
    return {"deleted": True, "tier": tier}


@router.delete("/{world_name}/maps/{planet_id}/refinement-repo/tiles")
def delete_refinement_tier_tiles(
    world_name: str,
    planet_id: str,
    tier: str = "90m",
    profile: str = "default",
    branch: str | None = None,
) -> dict[str, object]:
    """Delete every persisted tile of one tier, e.g. after conditioning changed."""
    try:
        tier_spec = get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    pdir = _planet_dir(world_name, planet_id, branch)
    repo_dir = store_dir_for(pdir, tier_spec.tier_id, tier_spec.coarse_km)
    if not (repo_dir / "store.json").is_file():
        return {"deleted": 0}
    store = RefinementStore.open(repo_dir)
    deleted = 0
    for chart_id, coords in store.coverage_summary(tier_spec.tier_id, profile).items():
        for row, col in coords:
            if store.delete_tile(tier_spec.tier_id, profile, chart_id, row, col):
                deleted += 1
    return {"deleted": deleted, "tier": tier_spec.tier_id}


@router.delete(
    "/{world_name}/maps/{planet_id}/refinement-repo/tiles/{chart_id}/{tile_row}/{tile_col}"
)
def delete_refinement_tile(
    world_name: str,
    planet_id: str,
    chart_id: str,
    tile_row: int,
    tile_col: int,
    tier: str = "90m",
    profile: str = "default",
    branch: str | None = None,
) -> dict[str, object]:
    """Delete one persisted refinement tile from the global repository."""
    try:
        get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    pdir = _planet_dir(world_name, planet_id, branch)
    repo_dir = store_dir_for(pdir, tier, get_tier(tier).coarse_km)
    if not (repo_dir / "store.json").is_file():
        raise HTTPException(status_code=404, detail="Refinement store not initialized")
    store = RefinementStore.open(repo_dir)
    try:
        deleted = store.delete_tile(tier, profile, chart_id, tile_row, tile_col)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"deleted": deleted, "chart_id": chart_id, "tile_row": tile_row, "tile_col": tile_col}


@router.post("/{world_name}/maps/{planet_id}/refinement-repo/refine")
def refine_refinement_window(
    world_name: str,
    planet_id: str,
    lat: float,
    lon: float,
    span_km: float = 120.0,
    tier: str = "90m",
    profile: str = "default",
    branch: str | None = None,
) -> dict[str, object]:
    """Refine a window into the unified refinement tile repository."""
    from dreamulator.map.refinement_grid import (
        build_global_conditioning,
        conditioning_dir_for,
        conditioning_fingerprint,
        fingerprint_matches,
        load_global_conditioning,
        store_dir_for,
    )
    from dreamulator.map.refinement_store import RefinementStore
    from dreamulator.map.refinement_tiers import get_tier, make_td_tile_provider

    tier_spec = get_tier(tier)
    planet_dir = _planet_dir(world_name, planet_id, branch)
    cond_dir = conditioning_dir_for(planet_dir, tier_spec.tier_id)
    fingerprint = conditioning_fingerprint(planet_dir, coarse_km=tier_spec.coarse_km)
    if (cond_dir / "conditioning.json").is_file():
        grid, _, manifest = load_global_conditioning(cond_dir)
        if not fingerprint_matches(manifest, fingerprint):
            grid, _, manifest = build_global_conditioning(
                planet_dir, output_dir=cond_dir, coarse_km=tier_spec.coarse_km
            )
    else:
        grid, _, manifest = build_global_conditioning(
            planet_dir, output_dir=cond_dir, coarse_km=tier_spec.coarse_km
        )

    repo_dir = store_dir_for(planet_dir, tier_spec.tier_id, tier_spec.coarse_km)
    store = (
        RefinementStore.open(repo_dir)
        if (repo_dir / "store.json").is_file()
        else RefinementStore(
            repo_dir,
            grid,
            planet_id=planet_dir.name,
            conditioning_sha256=str(manifest.get("truth_sha256", "")),
            pixels_per_cell=tier_spec.pixels_per_cell,
        )
    )
    store.ensure_conditioning_blocks(
        planet_dir,
        lat,
        lon,
        span_km,
        tier_id=tier_spec.tier_id,
        output_m=tier_spec.output_m,
        cond_dir=cond_dir,
    )
    cache_root = repo_dir / "td-cache" / tier_spec.tier_id / profile
    provider = make_td_tile_provider(
        planet_dir,
        cond_dir,
        cache_root,
        tier_id=tier_spec.tier_id,
    )
    res = store.query_window(
        lat,
        lon,
        span_km,
        tier_id=tier_spec.tier_id,
        profile_id=profile,
        provider=provider,
    )
    return {
        "world": world_name,
        "planet_id": planet_id,
        "tier": tier_spec.tier_id,
        "tiles_hit": res.tiles_hit,
        "tiles_computed": res.tiles_computed,
    }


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
    repo_dir = store_dir_for(pdir, tier_spec.tier_id, tier_spec.coarse_km)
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


@router.get("/{world_name}/maps/{planet_id}/refinement-repo/conditioning-window")
def get_refinement_conditioning_window(
    world_name: str,
    planet_id: str,
    lat: float,
    lon: float,
    span_km: float = 120.0,
    tier: str = "90m",
    size: int = 512,
    branch: str | None = None,
) -> Response:
    """Preview the prepared conditioning elevation of a tier over a window (.npy)."""
    from dreamulator.map.refinement_grid import conditioning_dir_for, load_blocks_manifest
    from dreamulator.map.refinement_tiers import make_conditioning_tile_provider

    try:
        tier_spec = get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if tier_spec.tier_id == "truth":
        return Response(status_code=204)
    pdir = _planet_dir(world_name, planet_id, branch)
    cdir = conditioning_dir_for(pdir, tier_spec.tier_id)
    has_blocks = load_blocks_manifest(cdir) is not None
    has_chart = (cdir / "eq.npz").is_file()
    if not has_blocks and not has_chart:
        return Response(status_code=204)
    repo_dir = store_dir_for(pdir, tier_spec.tier_id, tier_spec.coarse_km)
    store = (
        RefinementStore.open(repo_dir)
        if (repo_dir / "store.json").is_file()
        else RefinementStore(
            repo_dir,
            make_global_grid_for(pdir, tier_spec.coarse_km),
            planet_id=pdir.name,
            conditioning_sha256="",
            pixels_per_cell=tier_spec.pixels_per_cell,
        )
    )
    provider = make_conditioning_tile_provider(
        cdir,
        tier_id=tier_spec.tier_id,
        pixels_per_cell=store.pixels_per_cell,
        tile_cells=store.tile_cells,
    )
    out_px = max(64, min(1024, size))
    orig_put = store.put_tile
    orig_has = store.has_tile

    def _noop_put(*_args: Any, **_kwargs: Any) -> Any:
        return None

    def _no_tile(*_args: Any, **_kwargs: Any) -> bool:
        # The conditioning preview must sample the input field, never reuse
        # persisted refinement tiles (which would show refined terrain).
        return False

    store.put_tile = _noop_put  # type: ignore[method-assign]
    store.has_tile = _no_tile  # type: ignore[method-assign]
    try:
        res = store.query_window(
            lat,
            lon,
            span_km,
            tier_id=tier_spec.tier_id,
            profile_id="default",
            provider=provider,
            output_px=out_px,
        )
    finally:
        store.put_tile = orig_put  # type: ignore[method-assign]
        store.has_tile = orig_has  # type: ignore[method-assign]
    buf = io.BytesIO()
    np.save(buf, res.elevation_m.astype(np.float32))
    return Response(content=buf.getvalue(), media_type="application/octet-stream")
