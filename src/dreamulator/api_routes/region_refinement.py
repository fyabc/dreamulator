"""Preflight and job endpoints for local-only region refinement."""

from __future__ import annotations

import math
import os
import subprocess
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, BackgroundTasks, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from dreamulator.api_routes.packs import _input_meta, _pack_dir
from dreamulator.branch_manager import BranchManager
from dreamulator.build_jobs import BuildBusyError, local_compute_slot
from dreamulator.map.elevation_input import native_elevation_spacing_km, world_elevation_source
from dreamulator.map.export import find_mesh_file
from dreamulator.map.manager import MapManager
from dreamulator.map.region_export import read_radius_km, region_window
from dreamulator.map.terrain_truth import raster_row_spacing_km, truth_grid
from dreamulator.media.terrain_blend import RefinementMode
from dreamulator.media.terrain_refine import (
    REFINE_FACTOR,
    TD_MAX_RESIDUAL_GAIN,
    TD_MAX_SEED,
    TD_MIN_RESIDUAL_GAIN,
    TD_SEED,
    TdUnavailableError,
    td_checkout,
    td_compute_device,
)
from dreamulator.region_jobs import (
    MAX_SPAN_KM,
    PACK_SIZES,
    RSS_LIMIT,
    RegionJob,
    RegionPlan,
    RegionWork,
    region_jobs,
)
from dreamulator.region_joint import JointRequest, plan_joint
from dreamulator.utils.resources import available_memory_bytes
from dreamulator.world_manager import WorldManager, _data_dir

router = APIRouter(prefix="/api/region-refinement", tags=["region-refinement"])
WorldId = Annotated[str, Field(pattern=r"^[\w][\w.-]{0,127}$")]


class ProcessingOptions(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    mode: RefinementMode = RefinementMode.REDRAW
    native_resolution_km: float | None = Field(default=None, gt=0)
    preserve_wavelength_km: float | None = Field(default=None, gt=0)
    river_threshold: int | None = Field(default=None, ge=1, le=2**31 - 1, strict=True)
    seed: int | None = Field(default=None, ge=0, le=TD_MAX_SEED, strict=True)
    residual_gain: float | None = Field(
        default=None, ge=TD_MIN_RESIDUAL_GAIN, le=TD_MAX_RESIDUAL_GAIN
    )


class RegionSelection(ProcessingOptions):
    kind: Literal["world"]
    world: WorldId
    planet: WorldId
    branch: WorldId | None = None
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)
    span_km: float = Field(gt=0)
    span_km_y: float | None = Field(default=None, gt=0)
    input_px: Literal[256, 512, 1024] = 512
    """Fixed repository tier; when set the job writes tiles into the global store."""
    tier: Literal["90m", "30m"] | None = None


class RegionPackSource(ProcessingOptions):
    kind: Literal["pack"]
    pack: str = Field(min_length=1, max_length=255)


RegionSource = Annotated[
    RegionSelection | RegionPackSource | JointRequest, Field(discriminator="kind")
]


def _configured_td() -> Path:
    """The TD checkout refinement uses; 503 with a plain message when there is none."""
    try:
        return td_checkout().path
    except TdUnavailableError as exc:
        raise HTTPException(503, exc.message) from exc


class RegionDevice(BaseModel):
    kind: Literal["gpu", "cpu", "unavailable"]
    name: str | None = None
    reason: str | None = None
    """Where the TD checkout came from: the DREAMULATOR_TD_DIR variable or an automatic search."""
    location: Literal["environment", "detected"] | None = None


def _device_unavailable(reason: str) -> RegionDevice:
    return RegionDevice(kind="unavailable", reason=reason)


@router.get("/device")
def region_device() -> RegionDevice:
    try:
        checkout = td_checkout()
    except TdUnavailableError as exc:
        return _device_unavailable(exc.reason)
    except (OSError, ValueError):
        return _device_unavailable("td_config")
    try:
        name = td_compute_device(checkout.path)
    except (OSError, ValueError, subprocess.SubprocessError):
        return _device_unavailable("device_probe_failed")
    device = RegionDevice(kind="gpu", name=name) if name else RegionDevice(kind="cpu")
    device.location = checkout.source
    return device


def _environment(mode: RefinementMode, *, starting: bool) -> Path | None:
    td = _configured_td() if mode != RefinementMode.HYDROLOGY else None
    # Memory is checked when a job starts, not when its plan is previewed: a
    # running job holds much of it, and a plan only describes the run. The job
    # must be able to hold its whole budget.
    if starting:
        available = available_memory_bytes()
        if available is None or available < RSS_LIMIT:
            raise HTTPException(503, "Web refinement requires at least 8 GiB of available RAM")
    return td


def _check_region_write(world: Path, branch: str | None) -> None:
    from dreamulator.build_origin import ProtectedWriteError, check_write

    try:
        check_write(world, branch, "region")
    except ProtectedWriteError as exc:
        raise HTTPException(409, str(exc)) from exc


def _joint_plan(source: JointRequest, starting: bool) -> tuple[RegionPlan, RegionWork]:
    if starting and local_compute_slot.locked():
        raise HTTPException(409, "Another local compute job is already active")
    try:
        world = WorldManager().world_dir(source.world).resolve()
        if not world.is_relative_to(_data_dir().resolve()):
            raise FileNotFoundError(source.world)
        scope = world
        if source.branch:
            BranchManager(world).get_branch(source.branch)
            scope = world / "branches" / source.branch
        planet = scope / "maps" / source.planet
        if not planet.is_dir() or planet.resolve() != planet:
            raise FileNotFoundError(source.planet)
        if starting:
            _check_region_write(world, source.branch)
        joint, td = plan_joint(planet, source, RSS_LIMIT)
    except (OSError, KeyError, TypeError, ValueError, MemoryError) as exc:
        raise HTTPException(422, "Cannot use the selected terrain and water version") from exc
    if starting and joint.reason:
        raise HTTPException(422, f"Joint refinement unavailable: {joint.reason}")
    plan = RegionPlan(
        span_km=source.span_km,
        span_km_y=source.span_km_y,
        center_lat=source.lat,
        center_lon=source.lon,
        input_px=0,
        output_px=0,
        native_scale_km=None,
        joint=joint,
    )
    return plan, RegionWork(planet / "refinement", td, repo_planet=planet)


def _plan(
    source: RegionSelection | RegionPackSource | JointRequest, *, starting: bool = False
) -> tuple[RegionPlan, RegionWork]:
    if isinstance(source, JointRequest):
        return _joint_plan(source, starting)
    spacing = source.native_resolution_km
    wavelength = source.preserve_wavelength_km
    if source.mode != RefinementMode.BLEND and (spacing is not None or wavelength is not None):
        raise HTTPException(422, "Native spacing and wavelength are only used by the blend mode")
    if source.mode != RefinementMode.REDRAW and source.residual_gain is not None:
        raise HTTPException(422, "Residual gain is only used by the redraw mode")
    if source.mode != RefinementMode.HYDROLOGY and source.river_threshold is not None:
        raise HTTPException(422, "River threshold requires an explicit local hydrology preview")
    # Another job holds the memory and the compute slot. Saying so is more
    # accurate than reporting a shortage of memory for a run that cannot start.
    if starting and local_compute_slot.locked():
        raise HTTPException(409, "Another local compute job is already active")
    td = _environment(source.mode, starting=starting)
    override = os.environ.get("DREAMULATOR_PACKS_DIR")
    native: float | None = None
    span_y: float | None = None
    if isinstance(source, RegionPackSource):
        pack = _pack_dir(source.pack)
        meta = _input_meta(pack)
        grid = meta["grid"]
        pixels = int(grid["w"])
        span = float(meta["span_km"])
        if (
            int(grid["h"]) != pixels
            or meta.get("projection") != "azimuthal_equidistant"
            or float(meta["extent_km"]["x"]) != span
            or float(meta["extent_km"]["y"]) != span
            or not (pack / "input" / "height.meters.npy").is_file()
            or not meta.get("refinement_inputs")
        ):
            raise HTTPException(
                422, "The regional map lacks a square elevation and stored refinement inputs"
            )
        input_dir = pack / "input"
        if input_dir.is_symlink() or any(path.is_symlink() for path in input_dir.rglob("*")):
            raise HTTPException(422, "The regional input must not contain symbolic links")
        size = sum(path.stat().st_size for path in input_dir.rglob("*") if path.is_file())
        if size > 512 * 2**20:
            raise HTTPException(422, "The regional input exceeds the web refinement disk budget")
        scale = meta.get("source", {}).get("px_km", meta.get("cell_pitch_km"))
        if isinstance(scale, (int, float)) and math.isfinite(scale) and scale > 0:
            native = float(scale)
        work = RegionWork(pack.parent, td, pack=pack)
    else:
        manager = WorldManager()
        try:
            world = manager.world_dir(source.world).resolve()
            if not world.is_relative_to(_data_dir().resolve()):
                raise FileNotFoundError(source.world)
            if source.branch is not None:
                BranchManager(world).get_branch(source.branch)
            if starting:
                _check_region_write(world, source.branch)
            maps = MapManager(world, source.branch)
            map_dir = maps._maps_dir(source.planet)
            meta_world = maps.get_map_metadata(source.planet)
        except FileNotFoundError as exc:
            raise HTTPException(404, "World or branch not found") from exc
        if map_dir is None or meta_world is None or find_mesh_file(map_dir) is None:
            raise HTTPException(422, "Build the world terrain before refining this selection")
        if maps.find_map_artifact(source.planet, "climate_monthly_msgpack") is None:
            raise HTTPException(422, "This selection needs monthly climate from a world build")
        radius = read_radius_km(map_dir, world)
        span = source.span_km
        span_y = source.span_km_y if source.span_km_y is not None else span
        try:
            region_window(source.lat, source.lon, span, radius)
            if span_y != span:
                region_window(source.lat, source.lon, span_y, radius)
            retained = world_elevation_source(world, source.branch, source.planet)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        pixels = source.input_px
        # Same preference as `region pack`, which cuts the selection: the truth
        # raster, then an imported source, then the pitch of the model mesh.
        # Search the branch overlay chain so inherited root truth is found.
        truth = None
        for candidate_dir in maps.map_overlay_dirs(source.planet):
            truth = truth_grid(candidate_dir)
            if truth is not None:
                break
        native = (
            raster_row_spacing_km(*truth, radius)
            if truth is not None
            else native_elevation_spacing_km(retained[0], radius)
            if retained is not None
            else round(radius * math.sqrt(4 * math.pi / meta_world.voronoi_num_cells), 2)
        )
        repo_tier = source.tier
        if repo_tier is None and span_y != span:
            raise HTTPException(
                422, "Rectangular selections refine into the repository; choose an output tier"
            )
        if repo_tier is not None:
            if source.mode not in (RefinementMode.REDRAW, RefinementMode.BLEND):
                raise HTTPException(422, "Repository refinement supports redraw and blend only")
            if source.residual_gain is not None or source.river_threshold is not None:
                raise HTTPException(
                    422, "Residual gain and river threshold apply to pack runs only"
                )
            if truth is None:
                raise HTTPException(422, "Build the world terrain truth before refining tiles")
        args = [
            source.world,
            "--planet",
            source.planet,
            "--lat",
            str(source.lat),
            "--lon",
            str(source.lon),
            "--span-km",
            str(span),
            "--out-res",
            str(pixels),
            "--data-dir",
            str(_data_dir().resolve()),
        ]
        if source.branch is not None:
            args.extend(("--branch", source.branch))
        if span_y != span:
            args.extend(("--span-km-y", str(span_y)))
        work = RegionWork(
            Path(override).resolve() if override else world / "packs",
            td,
            export_args=tuple(args),
            repo_planet=map_dir if repo_tier is not None else None,
        )
    if not 0 < span <= MAX_SPAN_KM:
        raise HTTPException(
            422, f"Choose a window no larger than {MAX_SPAN_KM} km for web refinement"
        )
    span_y = span if span_y is None else span_y
    if not 0 < span_y <= MAX_SPAN_KM:
        raise HTTPException(
            422, f"Choose a window no larger than {MAX_SPAN_KM} km for web refinement"
        )
    if not 2 <= pixels <= PACK_SIZES[-1]:
        raise HTTPException(
            422, "The input grid is too large for web refinement; use a smaller selection"
        )
    repo_tier = source.tier if isinstance(source, RegionSelection) else None
    if repo_tier is not None:
        from dreamulator.map.refinement_tiers import get_tier

        output_m = get_tier(repo_tier).output_m
        output_px = max(64, min(4096, round(span * 1000.0 / output_m)))
        output_px_y = max(64, min(4096, round(span_y * 1000.0 / output_m)))
    else:
        output_px = pixels * REFINE_FACTOR
        output_px_y = output_px
    pixel_km = span / output_px
    if source.mode == RefinementMode.BLEND and spacing is None:
        if native is None:
            raise HTTPException(422, "Enter a native elevation spacing in km for this map")
        spacing = native
    if spacing is not None and spacing <= pixel_km:
        raise HTTPException(422, "Native spacing must be larger than the output pixel spacing")
    if wavelength is not None and wavelength < 4 * pixel_km:
        raise HTTPException(422, "Preserve wavelength must be at least four output pixels")
    if spacing is not None and wavelength is None and not math.isfinite(4 * spacing):
        raise HTTPException(422, "Enter a smaller native spacing or set a preserve wavelength")
    return RegionPlan(
        span_km=span,
        span_km_y=span_y if span_y != span else None,
        input_px=pixels,
        output_px=output_px,
        output_px_y=output_px_y if output_px_y != output_px else None,
        native_scale_km=native,
        mode=source.mode,
        native_resolution_km=spacing,
        preserve_wavelength_km=wavelength,
        river_threshold=source.river_threshold,
        seed=source.seed if source.seed is not None else TD_SEED,
        residual_gain=(
            source.residual_gain if source.residual_gain is not None else TD_MIN_RESIDUAL_GAIN
        ),
        tier=repo_tier,
        center_lat=source.lat if isinstance(source, RegionSelection) else None,
        center_lon=source.lon if isinstance(source, RegionSelection) else None,
    ), work


@router.post("/plan")
def plan_refinement(source: RegionSource) -> RegionPlan:
    plan, _ = _plan(source)
    return plan


@router.post("/jobs", status_code=202)
def start_refinement(source: RegionSource, tasks: BackgroundTasks) -> RegionJob:
    plan, work = _plan(source, starting=True)
    try:
        job = region_jobs.reserve(plan)
    except BuildBusyError as exc:
        raise HTTPException(409, str(exc)) from exc
    tasks.add_task(region_jobs.execute, job.id, work)
    return job


@router.get("/jobs/{job_id}")
def get_refinement(job_id: str) -> RegionJob:
    try:
        return region_jobs.get(job_id)
    except KeyError as exc:
        raise HTTPException(404, "Refinement job not found") from exc


@router.post("/jobs/{job_id}/cancel")
def cancel_refinement(job_id: str) -> RegionJob:
    try:
        return region_jobs.get(job_id, cancel=True)
    except KeyError as exc:
        raise HTTPException(404, "Refinement job not found") from exc
