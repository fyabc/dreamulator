"""Plan, build and register a rectangular six-face window for the local web app."""

from __future__ import annotations

import hashlib
import json
import math
import shutil
from typing import TYPE_CHECKING, Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from dreamulator.map.cube_drainage import MAX_ROUTE_PIXELS, water_coverage
from dreamulator.map.cube_pair import CubePair
from dreamulator.map.cube_refinement import CubeTerrain, adoption_tiles, td_coordinates
from dreamulator.map.cube_snapshot import TIERS, WindowSizeError
from dreamulator.map.cube_view import window_tiles
from dreamulator.map.models import DEFAULT_TERRAIN_720M, FineTerrain, Terrain720m, WaterMode
from dreamulator.map.native_e3 import E3Field, load_weights
from dreamulator.map.native_td import cube_generator
from dreamulator.map.published_terrain import pyramid_root
from dreamulator.map.terrain_pyramid import TerrainPyramid
from dreamulator.map.window_catalog import registered, revision_dir
from dreamulator.utils.resources import available_memory_bytes

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.cube_grid import CubeGrid, Tile

WorldId = Annotated[str, Field(pattern=r"^[\w][\w.-]{0,127}$")]
Digest = Annotated[str, Field(pattern="^[0-9a-f]{64}$")]


class JointRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    kind: Literal["joint"]
    world: WorldId
    planet: WorldId
    branch: WorldId | None = None
    root: Digest
    parent: Digest | None = None
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)
    span_km: float = Field(gt=0)
    span_km_y: float = Field(gt=0)
    tier: Literal["720m", "90m", "30m"]
    water_mode: WaterMode
    detail: FineTerrain = FineTerrain.SPLINE


class LevelCost(BaseModel):
    tier: str
    cores: int
    retained: int
    transition: int
    pixels: int
    faces: list[int]
    generator: str


class JointPlan(BaseModel):
    source: JointRequest
    levels: list[LevelCost] = []
    reuse: bool = False
    estimate_bytes: int = 0
    free_bytes: int = 0
    memory_bytes: int | None = None
    limit_bytes: int
    reason: str | None = None
    scale: float | None = None


def check_root(planet: Path, revision: str) -> None:
    root = pyramid_root(planet)
    if (root / "current").read_text(encoding="utf-8").strip() != revision:
        raise ValueError("The terrain and water root has changed")
    directory = revision_dir(root, revision)
    for path in (directory, directory / "pairs", directory / "windows"):
        if not path.resolve().is_relative_to(planet.resolve()):
            raise ValueError("Invalid refinement destination")


def _levels(
    grid: CubeGrid, source: JointRequest, base: CubePair | None, scale: float
) -> tuple[list[LevelCost], bool, dict[int, tuple[Tile, ...]]]:
    tiles = window_tiles(
        grid, source.tier, source.lat, source.lon, source.span_km * scale, source.span_km_y * scale
    )
    retained = set(base.cores() if base else ())
    inherited = {level["depth"]: level for level in base.manifest["levels"]} if base else {}
    plan = water_coverage(grid, tiles, retained=retained)
    levels = []
    for depth, core in plan.items():
        selected = adoption_tiles(grid, core)
        bounds = [grid.bounds(tile) for tile in selected]
        pixels = sum((x1 - x0) * (y1 - y0) for _, x0, y0, x1, y1 in bounds)
        if depth == 2:
            method = base.manifest["terrain_720m"] if base else DEFAULT_TERRAIN_720M
        elif depth in inherited:
            method = "td" if "td" in inherited[depth] else "spline"
        else:
            method = source.detail
        if method == "td" and cube_generator(grid, TIERS[depth - 1], base) in E3Field.GENERATORS:
            method = "e3"
        levels.append(
            LevelCost(
                tier=TIERS[depth - 1],
                cores=len(core),
                retained=len(retained.intersection(core)),
                transition=len(selected) - len(core),
                pixels=pixels,
                faces=sorted({face for face, *_ in bounds}),
                generator=method,
            )
        )
    return levels, retained.issuperset(tiles), plan


def plan_joint(planet: Path, source: JointRequest, limit: int) -> tuple[JointPlan, Path | None]:
    check_root(planet, source.root)
    store = TerrainPyramid.for_preview(planet, source.root)
    if store.grid is None:
        raise ValueError("This map has no six-face water root")
    base = CubePair.open(store, source.parent) if source.parent else None
    if base and base.water_mode != source.water_mode:
        raise ValueError("Cannot change water mode when extending a joint version")
    plan = JointPlan(
        source=source,
        limit_bytes=limit,
        free_bytes=shutil.disk_usage(planet).free,
        memory_bytes=available_memory_bytes(),
    )
    # Each suggestion is itself checked against the real halo, retained cores and
    # transition on every face. Never apply a smaller rectangle automatically.
    for n in range(18):
        scale = 2.0**-n
        if n and min(source.span_km, source.span_km_y) * scale < 0.1:
            break
        try:
            levels, reuse, coverage = _levels(store.grid, source, base, scale)
        except WindowSizeError:
            continue
        if not n:
            plan.levels = levels
        if any(level.pixels > MAX_ROUTE_PIXELS for level in levels):
            continue
        if n:
            plan.scale = scale
            break
        plan.reuse = reuse
        # Uncompressed pair arrays and an allowance for the JSON cut. TD's
        # transient model cache is separate from the saved result.
        plan.estimate_bytes = 0 if reuse else sum(level.pixels for level in levels) * 176
        step = (
            math.pi
            * store.grid.radius_km
            / (2 * store.grid.level(TIERS.index(source.tier) + 1).size)
        )
        plan.estimate_bytes += (
            math.ceil(math.pi * (math.hypot(source.span_km, source.span_km_y) / 2 / step + 2) ** 2)
            * 100
        )
        td = None
        if not reuse and any(level.generator == "e3" for level in levels):
            try:
                load_weights()
            except ValueError:
                plan.reason = "model"
                return plan, None
        external = [
            level
            for index, level in enumerate(levels)
            if level.generator == "td"
            and (
                source.water_mode != WaterMode.SIMPLE
                or any(parent.retained != parent.cores for parent in levels[: index + 1])
            )
        ]
        if not reuse and external:
            from dreamulator.map.native_td import check_td_domain
            from dreamulator.map.refinement_grid import make_global_grid
            from dreamulator.map.refinement_tiers import get_tier
            from dreamulator.media.terrain_refine import TdUnavailableError, td_checkout

            try:
                for level in external:
                    depth = TIERS.index(level.tier) + 1
                    belt = make_global_grid(
                        store.grid.radius_km, coarse_km=get_tier(level.tier).coarse_km
                    )
                    for tile in adoption_tiles(store.grid, coverage[depth]):
                        check_td_domain(*td_coordinates(store.grid, tile), belt.band_edges_deg[1])
            except ValueError:
                plan.reason = "domain"
                return plan, None
            try:
                td = td_checkout().path
            except (TdUnavailableError, OSError, ValueError):
                plan.reason = "model"
        if plan.free_bytes < plan.estimate_bytes:
            plan.reason = "disk"
        if plan.memory_bytes is None or plan.memory_bytes < limit:
            plan.reason = "memory"
        return plan, td
    plan.reason = "size"
    return plan, None


def _check_writer(planet: Path, source: JointRequest) -> None:
    from dreamulator.build_origin import check_write

    scope = planet.parent.parent
    world = scope.parent.parent if source.branch else scope
    check_write(world, source.branch, "region")


def run_joint(plan: JointPlan, planet: Path, staging: Path, td: Path | None) -> None:
    from dreamulator.map.native_td import TDField

    source = plan.source
    _check_writer(planet, source)
    check_root(planet, source.root)
    store = TerrainPyramid(planet, source.root, regional=True)
    if store.grid is None:
        raise ValueError("Missing cube root")
    base = CubePair.open(store, source.parent) if source.parent else None
    tiles = window_tiles(
        store.grid, source.tier, source.lat, source.lon, source.span_km, source.span_km_y
    )
    total = sum(level.cores + level.transition for level in plan.levels)

    def progress(depth: int) -> None:
        finished = sum(level.cores + level.transition for level in plan.levels[: depth - 2])
        (staging / "stage").write_text("terrain", encoding="utf-8")
        (staging / "progress.json").write_text(
            json.dumps(
                {"stage": TIERS[depth - 1], "done": finished, "total": total, "unit": "tiles"}
            ),
            encoding="utf-8",
        )

    if base and plan.reuse:
        pair = base
    else:
        fields = {
            TIERS.index(level.tier) + 1: TDField.for_cube(store, level.tier, td, staging, base)
            for level in plan.levels
            if level.generator in ("td", "e3")
        }
        terrain = CubeTerrain(
            store,
            Terrain720m(plan.levels[0].generator),
            fields=fields,
            water_mode=source.water_mode,
            valley_recipe=CubePair.recipe_for(base),
        )
        pair = CubePair.build(terrain, tiles, base=base, progress=progress, scratch=staging)
    (staging / "stage").write_text("hydrology", encoding="utf-8")
    store.export_view(
        source.lat,
        source.lon,
        source.span_km,
        span_km_y=source.span_km_y,
        tier=source.tier,
        output=staging / "window.json",
        publish=False,
        pair=pair.revision,
    )


def register_window(planet: Path, plan: JointPlan, staging: Path) -> str:
    source = plan.source
    _check_writer(planet, source)
    check_root(planet, source.root)
    path = staging / "window.json"
    payload = path.read_bytes()
    data = json.loads(payload)
    if (
        data["parent"] != source.root
        or data["tier"] != source.tier
        or data["fallback"]
        or data["planet"] != source.planet
        or data["view"] != source.model_dump(include={"lat", "lon", "span_km", "span_km_y"})
        or data.get("water_mode", "strict") != source.water_mode
    ):
        raise ValueError("Unexpected joint window")
    digest = hashlib.sha256(payload).hexdigest()
    windows = revision_dir(pyramid_root(planet), source.root) / "windows"
    windows.mkdir(exist_ok=True)
    path.replace(windows / f"{digest}.json")
    registered(windows.parent, digest, data, len(payload))
    return digest
