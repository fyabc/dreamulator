"""Read-only status and coverage endpoints for the fixed-grid refinement repository."""

from __future__ import annotations

import io
import json
import math
import shutil
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel

from dreamulator.map.refinement_grid import (
    make_global_grid_for,
    resolve_conditioning_dir,
    store_dir_for,
)
from dreamulator.map.refinement_store import RefinementStore, TileProvider
from dreamulator.map.refinement_tiers import (
    REFINEMENT_TIERS,
    get_tier,
    make_truth_tile_provider,
)
from dreamulator.world_manager import WorldManager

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
    stale: bool = False
    stale_reason: str | None = None


class ChartCoverage(BaseModel):
    chart_id: str
    kind: str
    tiles_count: int
    stale_tiles: int = 0
    tile_boxes: list[TileCoverageBox]


class ConditioningInfo(BaseModel):
    tier_id: str
    prepared: bool
    stale: bool
    stale_reason: str | None = None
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
    stale_tiles: int = 0
    tiers: list[TierInfo]
    charts: list[ChartCoverage]
    conditioning: list[ConditioningInfo] = []


def _current_fingerprint(pdir: Path, coarse_km: float) -> dict[str, Any] | None:
    """Current input fingerprint, or ``None`` when truth/climate are unavailable."""
    from dreamulator.map.refinement_grid import conditioning_fingerprint_fast

    try:
        return conditioning_fingerprint_fast(pdir, coarse_km=coarse_km)
    except (FileNotFoundError, OSError, ValueError, KeyError, json.JSONDecodeError):
        return None


def _conditioning_entries(pdir: Path) -> list[ConditioningInfo]:
    """Prepared conditioning fields per tier with fingerprint-based staleness.

    Staleness compares the manifest's exact input fingerprint
    (truth hash, climate digest, radius and grid geometry) against the current
    world inputs; timestamp comparisons are intentionally not used because
    touching files or copying derived data must not invalidate a valid field.
    """
    from dreamulator.map.refinement_grid import (
        fingerprint_matches,
        load_blocks_manifest,
        make_global_grid,
    )

    entries: list[ConditioningInfo] = []
    for spec in REFINEMENT_TIERS.values():
        if spec.tier_id == "truth":
            continue
        cdir = resolve_conditioning_dir(pdir, spec.tier_id)
        manifest_path = cdir / "conditioning.json"
        blocks_manifest = load_blocks_manifest(cdir)
        global_manifest: dict[str, Any] | None = None
        if manifest_path.is_file():
            try:
                loaded = json.loads(manifest_path.read_text(encoding="utf-8"))
                global_manifest = loaded if isinstance(loaded, dict) else None
            except (OSError, json.JSONDecodeError):
                global_manifest = None
        global_prepared = global_manifest is not None
        if not global_prepared and blocks_manifest is None:
            entries.append(ConditioningInfo(tier_id=spec.tier_id, prepared=False, stale=False))
            continue
        current_fp = _current_fingerprint(pdir, spec.coarse_km)
        valid_global = bool(
            global_manifest is not None
            and current_fp is not None
            and fingerprint_matches(global_manifest, current_fp)
        )
        valid_blocks = bool(
            blocks_manifest is not None
            and current_fp is not None
            and fingerprint_matches(blocks_manifest, current_fp)
        )
        prepared = valid_global or valid_blocks
        stale = not prepared
        stale_reason = (
            None
            if prepared
            else ("inputs_unavailable" if current_fp is None else "input_fingerprint_mismatch")
        )
        manifest = (
            global_manifest
            if valid_global
            else blocks_manifest
            if valid_blocks
            else global_manifest or blocks_manifest
        )
        assert manifest is not None
        built_at = manifest.get("built_at")
        blocks_stale = blocks_manifest is not None and not valid_blocks
        blocks_reason = "inputs_unavailable" if current_fp is None else "input_fingerprint_mismatch"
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
                    corners_r = np.array([r0 - 0.5, r1 - 0.5, r1 - 0.5, r0 - 0.5])
                    corners_c = np.array([c0 - 0.5, c0 - 0.5, c1 - 0.5, c1 - 0.5])
                    lats, lons = chart.cell_to_latlon(corners_r, corners_c)
                    boxes.append(
                        TileCoverageBox(
                            tile_row=row,
                            tile_col=col,
                            lat_min=round(float(lats.min()), 4),
                            lat_max=round(float(lats.max()), 4),
                            lon_min=round(float(lons.min()), 4),
                            lon_max=round(float(lons.max()), 4),
                            stale=blocks_stale,
                            stale_reason=blocks_reason if blocks_stale else None,
                        )
                    )
                charts.append(
                    ChartCoverage(
                        chart_id=chart_id,
                        kind=chart.kind,
                        tiles_count=len(boxes),
                        stale_tiles=len(boxes) if blocks_stale else 0,
                        tile_boxes=boxes,
                    )
                )
        entries.append(
            ConditioningInfo(
                tier_id=spec.tier_id,
                prepared=prepared,
                stale=stale,
                stale_reason=stale_reason,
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
    stale_tiles = 0
    if store_ready:
        from dreamulator.map.refinement_grid import tile_stale_reason

        store = RefinementStore.open(repo_dir)
        current_fp = _current_fingerprint(pdir, get_tier(tier).coarse_km)
        coverage = store.coverage_summary(tier, profile)
        for spec in store.grid.charts:
            coords = coverage.get(spec.chart_id, [])
            boxes: list[TileCoverageBox] = []
            stale_count = 0
            for tr, tc in coords:
                r0, c0, r1, c1 = store.tile_bounds_cells(tr, tc)
                corners_r = np.array([r0 - 0.5, r0 - 0.5, r1 - 0.5, r1 - 0.5], dtype=np.float64)
                corners_c = np.array([c0 - 0.5, c1 - 0.5, c0 - 0.5, c1 - 0.5], dtype=np.float64)
                lats, lons = spec.cell_to_latlon(corners_r, corners_c)
                stale, stale_reason = _tile_staleness(
                    store, tier, profile, spec.chart_id, tr, tc, current_fp, tile_stale_reason
                )
                if stale:
                    stale_count += 1
                boxes.append(
                    TileCoverageBox(
                        tile_row=tr,
                        tile_col=tc,
                        lat_min=round(float(lats.min()), 4),
                        lat_max=round(float(lats.max()), 4),
                        lon_min=round(float(lons.min()), 4),
                        lon_max=round(float(lons.max()), 4),
                        stale=stale,
                        stale_reason=stale_reason,
                    )
                )
            total_tiles += len(boxes)
            stale_tiles += stale_count
            charts.append(
                ChartCoverage(
                    chart_id=spec.chart_id,
                    kind=spec.kind,
                    tiles_count=len(boxes),
                    stale_tiles=stale_count,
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
        stale_tiles=stale_tiles,
        tiers=tiers,
        charts=charts,
        conditioning=conditioning,
    )


def _tile_staleness(
    store: RefinementStore,
    tier: str,
    profile: str,
    chart_id: str,
    tile_row: int,
    tile_col: int,
    current_fp: dict[str, Any] | None,
    stale_reason_for: Any,
) -> tuple[bool, str | None]:
    """Return ``(stale, reason)`` for one persisted tile.

    ``unreadable`` is reserved for missing/corrupt tile files; input drift is
    reported as ``conditioning_stale``/``fingerprint_missing``/``inputs_unavailable``.
    """
    base = store.root / "tiles" / tier / profile / chart_id
    stem = f"r{tile_row:04d}_c{tile_col:04d}"
    meta_path = base / f"{stem}.json"
    npz_path = base / f"{stem}.npz"
    if not meta_path.is_file() or not npz_path.is_file():
        return True, "unreadable"
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        provenance = meta.get("provenance") if isinstance(meta, dict) else None
    except (OSError, ValueError):
        return True, "unreadable"
    reason = stale_reason_for(provenance, current_fp)
    return reason is not None, reason


@router.post("/{world_name}/maps/{planet_id}/refinement-repo/prepare")
def prepare_refinement_conditioning(
    world_name: str,
    planet_id: str,
    tier: str = "90m",
    scope: str = "global",
    lat: float | None = None,
    lon: float | None = None,
    span_km: float | None = None,
    span_km_y: float | None = None,
    branch: str | None = None,
) -> dict[str, object]:
    """Materialize conditioning of one tier: whole planet, or just a selection's blocks."""
    from dreamulator.map.refinement_grid import (
        build_global_conditioning,
        resolve_conditioning_dir,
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
    cond_dir = resolve_conditioning_dir(planet_dir, tier_spec.tier_id)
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
            span_km_y=span_km_y,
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
        load_blocks_manifest,
        resolve_conditioning_dir,
    )

    try:
        get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    pdir = _planet_dir(world_name, planet_id, branch)
    cdir = resolve_conditioning_dir(pdir, tier)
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
    from dreamulator.map.refinement_grid import resolve_conditioning_dir

    try:
        get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    pdir = _planet_dir(world_name, planet_id, branch)
    cdir = resolve_conditioning_dir(pdir, tier)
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
    span_km_y: float | None = None,
    branch: str | None = None,
) -> dict[str, object]:
    """Refine a window into the unified refinement tile repository."""
    from dreamulator.map.refinement_grid import (
        build_global_conditioning,
        conditioning_fingerprint,
        fingerprint_matches,
        load_global_conditioning,
        resolve_conditioning_dir,
        store_dir_for,
    )
    from dreamulator.map.refinement_store import RefinementStore
    from dreamulator.map.refinement_tiers import get_tier, make_td_tile_provider

    tier_spec = get_tier(tier)
    planet_dir = _planet_dir(world_name, planet_id, branch)
    cond_dir = resolve_conditioning_dir(planet_dir, tier_spec.tier_id)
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
        RefinementStore.open(repo_dir, current_fingerprint=fingerprint)
        if (repo_dir / "store.json").is_file()
        else RefinementStore(
            repo_dir,
            grid,
            planet_id=planet_dir.name,
            conditioning_sha256=str(manifest.get("truth_sha256", "")),
            pixels_per_cell=tier_spec.pixels_per_cell,
            current_fingerprint=fingerprint,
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
        span_km_y=span_km_y,
    )
    cache_root = repo_dir / "td-cache" / tier_spec.tier_id / profile
    provider = make_td_tile_provider(
        planet_dir,
        cond_dir,
        cache_root,
        tier_id=tier_spec.tier_id,
        conditioning_fingerprint=fingerprint,
    )
    res = store.query_window(
        lat,
        lon,
        span_km,
        tier_id=tier_spec.tier_id,
        profile_id=profile,
        provider=provider,
        span_km_y=span_km_y,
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
    span_km_y: float | None = None,
    size_y: int | None = None,
    branch: str | None = None,
    persisted_only: bool = False,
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

    store = RefinementStore.open(
        repo_dir, current_fingerprint=_current_fingerprint(pdir, tier_spec.coarse_km)
    )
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
    out_px_y = max(64, min(1024, size_y)) if size_y is not None else None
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
            output_px_y=out_px_y,
            span_km_y=span_km_y,
            clip_to_available=persisted_only,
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
    span_km_y: float | None = None,
    size_y: int | None = None,
    branch: str | None = None,
) -> Response:
    """Preview the prepared conditioning elevation of a tier over a window (.npy)."""
    from dreamulator.map.refinement_grid import load_blocks_manifest, resolve_conditioning_dir
    from dreamulator.map.refinement_tiers import make_conditioning_tile_provider

    try:
        tier_spec = get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if tier_spec.tier_id == "truth":
        return Response(status_code=204)
    pdir = _planet_dir(world_name, planet_id, branch)
    cdir = resolve_conditioning_dir(pdir, tier_spec.tier_id)
    has_blocks = load_blocks_manifest(cdir) is not None
    has_chart = (cdir / "eq.npz").is_file()
    if not has_blocks and not has_chart:
        return Response(status_code=204)
    span_y = span_km if span_km_y is None else span_km_y
    if any(not math.isfinite(span) or span <= 0 for span in (span_km, span_y)):
        raise HTTPException(status_code=422, detail="Window spans must be positive and finite")
    out_px = max(64, min(1024, size))
    out_px_y = (
        max(64, min(1024, size_y))
        if size_y is not None
        else max(1, min(1024, round(out_px * span_y / span_km)))
    )
    coarse_x = max(2, round(span_km / tier_spec.coarse_km))
    coarse_y = max(1, round(span_y * coarse_x / span_km))
    # The conditioning preview must sample the input field, never reuse or
    # write persisted refinement tiles (which would show refined terrain).
    # Belt-native cells are anisotropic in ground km (E-W stretches with
    # 1/cos(lat)); registering them on the selection would stretch the
    # displayed grid. Sample square tangent coarse cells (pixels_per_cell=1,
    # bilinear between cell centres) in a throwaway store, then upscale per axis.
    with tempfile.TemporaryDirectory(prefix="dreamulator-cond-preview-") as tmp:
        preview_store = RefinementStore(
            Path(tmp),
            make_global_grid_for(pdir, tier_spec.coarse_km),
            planet_id=pdir.name,
            conditioning_sha256="",
            pixels_per_cell=1,
        )
        provider = make_conditioning_tile_provider(
            cdir,
            tier_id=tier_spec.tier_id,
            pixels_per_cell=1,
            tile_cells=preview_store.tile_cells,
        )
        try:
            res = preview_store.query_window(
                lat,
                lon,
                span_km,
                tier_id=tier_spec.tier_id,
                profile_id="default",
                provider=provider,
                cache_tiles=False,
                output_px=coarse_x,
                output_px_y=coarse_y,
                span_km_y=span_y,
            )
        except FileNotFoundError:
            return Response(status_code=204)
    side_y, side_x = res.elevation_m.shape
    factor_y = max(1, out_px_y // side_y)
    factor_x = max(1, out_px // side_x)
    elev = np.repeat(np.repeat(res.elevation_m, factor_y, 0), factor_x, 1)[:out_px_y, :out_px]
    buf = io.BytesIO()
    np.save(buf, elev.astype(np.float32))
    return Response(content=buf.getvalue(), media_type="application/octet-stream")


@router.get("/{world_name}/maps/{planet_id}/refinement-repo/hydrology-window")
def get_refinement_hydrology_window(
    world_name: str,
    planet_id: str,
    lat: float,
    lon: float,
    span_km: float = 120.0,
    tier: str | None = None,
    size: int = 512,
    span_km_y: float | None = None,
    size_y: int | None = None,
    branch: str | None = None,
    local_preview: bool = False,
    pair: str | None = None,
    allow_fallback: bool = False,
) -> Response:
    """Read joint terrain and water; only an explicit preview may route locally."""
    from dreamulator.map.refinement_tiers import make_truth_tile_provider
    from dreamulator.map.region_hydrology import (
        compute_region_hydrology,
        hydrology_dir_for,
        load_hydrology,
        sample_region_climate,
        sampled_climate_sha,
        store_hydrology,
        window_fingerprint,
    )

    if local_preview and (pair is not None or allow_fallback):
        raise HTTPException(status_code=422, detail="Joint options do not apply to local previews")
    if tier is None:
        tier = "90m" if local_preview else "truth"
    pdir = _planet_dir(world_name, planet_id, branch)
    if not local_preview:
        from dreamulator.map.pyramid_view import project_view, spacing_m
        from dreamulator.map.terrain_pyramid import TerrainPyramid

        try:
            pyramid = TerrainPyramid(pdir)
        except (OSError, KeyError, ValueError) as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        width = max(64, min(1024, size))
        height = max(64, min(1024, size_y if size_y is not None else width))
        extent_y = span_km_y if span_km_y is not None else span_km * height / width
        try:
            data = pyramid.around(
                lat,
                lon,
                span_km,
                tier=tier,
                span_km_y=extent_y,
                pair=pair,
                allow_fallback=allow_fallback,
            )
            raster = project_view(data, width, height)
        except OSError as exc:
            raise HTTPException(status_code=409, detail="Joint pair unavailable") from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        buffer = io.BytesIO()
        address = (
            {"face_pixels": data["grid"]["face_pixels"]}
            if "pixels" in data
            else {"global_width": data["global_width"]}
        )
        np.savez_compressed(buffer, allow_pickle=False, **raster, **address)
        return Response(
            content=buffer.getvalue(),
            media_type="application/octet-stream",
            headers={
                "X-Hydrology-Source": "terrain-pyramid",
                "X-Terrain-Revision": pyramid.revision,
                "X-Terrain-Tier": data["tier"],
                "X-Terrain-Fallback": data["fallback"] or "none",
                "X-Terrain-Spacing-M": str(spacing_m(data)),
            },
        )
    try:
        tier_spec = get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    repo_dir = store_dir_for(pdir, tier_spec.tier_id, tier_spec.coarse_km)
    current_fp = _current_fingerprint(pdir, tier_spec.coarse_km)
    store = (
        RefinementStore.open(repo_dir, current_fingerprint=current_fp)
        if (repo_dir / "store.json").is_file()
        else RefinementStore(
            repo_dir,
            make_global_grid_for(pdir, tier_spec.coarse_km),
            planet_id=pdir.name,
            conditioning_sha256="",
            pixels_per_cell=tier_spec.pixels_per_cell,
            current_fingerprint=current_fp,
        )
    )
    out_px = max(64, min(1024, size))
    out_px_y = max(64, min(1024, size_y)) if size_y is not None else None
    res = store.query_window(
        lat,
        lon,
        span_km,
        tier_id=tier_spec.tier_id,
        profile_id="default",
        provider=make_truth_tile_provider(pdir, pixels_per_cell=store.pixels_per_cell),
        output_px=out_px,
        output_px_y=out_px_y,
        span_km_y=span_km_y,
        persist_new_tiles=False,
    )
    elev = res.elevation_m
    cdir = resolve_conditioning_dir(pdir, tier_spec.tier_id)
    temp_c, precip_mm = sample_region_climate(
        store,
        cdir,
        lat,
        lon,
        span_km,
        tier_id=tier_spec.tier_id,
        output_px=out_px,
        output_px_y=out_px_y,
        span_km_y=span_km_y,
    )
    weighting = "climate" if temp_c is not None else "uniform"
    key = window_fingerprint(
        elev, lat, lon, span_km, sampled_climate_sha(temp_c, precip_mm), span_km_y=span_km_y
    )
    hdir = hydrology_dir_for(pdir, tier_spec.tier_id)
    hyd = load_hydrology(hdir, key)
    if hyd is None:
        hyd = compute_region_hydrology(
            elev,
            km_per_px=span_km / out_px,
            temp_c=temp_c,
            precip_mm=precip_mm,
        )
        store_hydrology(
            hdir,
            key,
            hyd,
            meta={
                "lat": lat,
                "lon": lon,
                "span_km": span_km,
                "span_km_y": span_km_y if span_km_y is not None else span_km,
                "tier": tier_spec.tier_id,
                "weighting": weighting,
                "size": out_px,
                "size_y": out_px_y if out_px_y is not None else out_px,
            },
        )
    buf = io.BytesIO()
    np.savez_compressed(
        buf,
        channels=hyd.channels,
        perennial=hyd.perennial,
        lakes=hyd.lakes,
        lake_level_m=hyd.lake_level_m.astype(np.float32),
        accumulation=hyd.accumulation.astype(np.float32),
        runoff_mm=hyd.runoff_mm.astype(np.float32),
    )
    return Response(
        content=buf.getvalue(),
        media_type="application/octet-stream",
        headers={"X-Hydrology-Weighting": weighting, "X-Hydrology-Source": "local-preview"},
    )
