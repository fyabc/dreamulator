"""Run the normal world pipeline with a browser-provided climate grid solver."""

from __future__ import annotations

import json
from dataclasses import asdict
from typing import TYPE_CHECKING

import yaml

from dreamulator import __version__
from dreamulator.climate_trial import (
    BROWSER_TRIAL_MAX_CELLS,
    TrialUnavailableError,
    browser_trial_manifest,
    resolve_trial_source,
)
from dreamulator.engine import get_all_engines
from dreamulator.engine.climate import ClimateEngine
from dreamulator.engine.galaxy_physics import world_galaxy_neighborhood
from dreamulator.engine.pipeline import run_pipeline
from dreamulator.engine.sky_background import enrich_sky_background
from dreamulator.io.loader import load_world
from dreamulator.map.export import defer_cvt_mesh_packing
from dreamulator.map.manager import MapManager
from dreamulator.models.layers import LAYER_ORDER, Layer, get_layer_index
from dreamulator.resolver import LayerResolver
from dreamulator.world_creation import BROWSER_MAX_TERRAIN_FACE, MIN_BUILD_CELLS
from dreamulator.world_parameters import grid_engine, grid_precision, validate_build_grid

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from dreamulator.engine.progress import PipelineEvent
    from dreamulator.map.fast_climate import FastGridSolver


def write_browser_trial(world: Path, planet: str, map_metadata: dict[str, object]) -> None:
    """Write the trial inputs the static browser client reads for a built planet."""
    planet_dir = world / "maps" / planet
    manifest: dict[str, object] = {"version": 1}
    try:
        source = resolve_trial_source(world, planet, None)
        manifest["climateInput"] = source.physical_input().model_dump(by_alias=True)
        manifest["worldParameters"] = source.world_parameters().model_dump(mode="json")
        grid = map_metadata.get("simulation_grid")
        cells = (
            grid.get("num_cells")
            if isinstance(grid, dict)
            else map_metadata.get("voronoi_num_cells")
        )
        if not isinstance(cells, int) or isinstance(cells, bool) or cells < 1:
            from dreamulator.map.export import load_cvt_mesh, read_cvt_mesh_cell_count

            cells = read_cvt_mesh_cell_count(source.mesh_path) or int(
                load_cvt_mesh(source.mesh_path)["num_cells"]
            )
        if cells > BROWSER_TRIAL_MAX_CELLS:
            raise TrialUnavailableError("browser_grid_limit")
        try:
            mesh = source.mesh_path.relative_to(planet_dir).as_posix()
        except ValueError:
            try:
                mesh = source.mesh_path.resolve().relative_to(planet_dir.resolve()).as_posix()
            except ValueError as error:
                raise TrialUnavailableError("build_mesh") from error
        ready = json.dumps(
            browser_trial_manifest(source, cells=cells, mesh=mesh),
            allow_nan=False,
            separators=(",", ":"),
        )
    except TrialUnavailableError as error:
        ready = json.dumps({**manifest, "reason": str(error)})
    except (OSError, TypeError, ValueError, KeyError):
        ready = json.dumps({**manifest, "reason": "build_inputs"})
    planet_dir.mkdir(parents=True, exist_ok=True)
    (planet_dir / "climate_trial.json").write_text(ready, encoding="utf-8")


def browser_plan(world: Path, inherited_seeds: dict[str, int] | None = None) -> str:
    """Read only portable receipts and authored inputs. Worker file times have no meaning."""
    from dreamulator.world_layer_status import compute_build_plan

    return compute_build_plan(
        world, published=True, inherited_seeds=inherited_seeds
    ).model_dump_json()


def build_world(
    world: Path,
    solve_grid: FastGridSolver,
    report: Callable[[str], None],
    max_cells: int,
    producer_version: str = __version__,
    *,
    terrain_source: Path | None = None,
    resume: bool = False,
    adoption: str | None = None,
    start_layer: str | None = None,
    fork_layer: str | None = None,
    inherited_seeds: dict[str, int] | None = None,
    seed: int | None = None,
) -> str:
    """Build in a worker's isolated filesystem and return the map metadata for display."""
    config = load_world(world)
    effective_seed = config.seed.seed if seed is None else seed
    if type(effective_seed) is not int or effective_seed < 0:
        raise ValueError("Invalid seed")
    if adoption is not None and (
        adoption not in ("climate", "ecology")
        or (adoption == "climate") != (terrain_source is not None)
        or resume
        or world.parent.name != ".climate-copy-browser"
    ):
        raise ValueError("Invalid climate adoption stage")
    if (resume or terrain_source or adoption) and (start_layer or seed is not None):
        raise ValueError("Checkpoint and custom build options cannot be combined")
    # The browser flattens branch inputs into a temporary root. A cold worker
    # must reconstruct each inherited layer with its owner's seed.
    inherited = {
        layer.value: (inherited_seeds or {}).get(layer.value, config.seed.seed)
        for layer in LAYER_ORDER[: get_layer_index(fork_layer) if fork_layer else 0]
    }
    if any(type(value) is not int or value < 0 for value in inherited.values()):
        raise ValueError("Invalid inherited seed")
    terrain_seed = inherited.get(Layer.GEOLOGICAL.value, effective_seed)
    engine = grid_engine(LayerResolver(world), terrain_seed)
    cells, reuses_mesh = engine.preview_mesh_cells()
    requested = engine._load_terrain_config()[0].num_nodes
    if (
        cells is None
        or not MIN_BUILD_CELLS <= requested <= max_cells
        or not MIN_BUILD_CELLS <= cells <= max_cells
        or reuses_mesh
    ):
        raise ValueError(
            f"Browser builds require a reproducible grid of at most {max_cells:,} cells"
        )

    precision = grid_precision(engine)
    if precision.mode == "generated" and (
        not precision.terrain_face_pixels
        or (not precision.material_face_pixels and cells < (precision.truth_min_cells or 0))
    ):
        raise ValueError("Choose a terrain resolution to build global hydrology")
    if (precision.terrain_face_pixels or 0) > BROWSER_MAX_TERRAIN_FACE:
        raise ValueError(f"browser_native_grid_limit: {BROWSER_MAX_TERRAIN_FACE}")
    validate_build_grid(LayerResolver(world), terrain_seed, browser=True)

    class BrowserClimate(ClimateEngine):
        fast_grid_solver = staticmethod(solve_grid)

    def progress(event: PipelineEvent) -> None:
        report(json.dumps(asdict(event)))

    engines = get_all_engines()
    expected = {"astronomy", "geological", "climate", "ecology", "civilization"}
    if {engine.name for engine in engines} != expected or len(engines) != len(expected):
        raise RuntimeError("The browser runtime could not load the complete world pipeline")
    if start_layer is not None:
        if start_layer not in expected:
            raise ValueError("Unknown build layer")
        plan = json.loads(browser_plan(world, inherited))
        prefix = [
            s for s in plan["layers"] if get_layer_index(s["name"]) < get_layer_index(start_layer)
        ]
        if any(
            s["derived_fresh"] != "fresh"
            or (s["name"] not in inherited and effective_seed != config.seed.seed)
            for s in prefix
        ):
            raise ValueError("Missing or stale upstream results")
    pin = None
    if resume:
        from dreamulator.climate_copy import review_terrain_pin

        if terrain_source or review_terrain_pin(world, browser=True)["status"] != "ready":
            raise ValueError("Incomplete terrain checkpoint")
    if terrain_source is not None:
        from dreamulator.climate_copy import stage_browser_terrain

        pin = stage_browser_terrain(terrain_source, world, cells)
    if adoption == "ecology":
        from dreamulator.build_origin import PIN

        pin = json.loads((world / PIN).read_bytes())
    with defer_cvt_mesh_packing():
        results = run_pipeline(
            [BrowserClimate if engine is ClimateEngine else engine for engine in engines],
            world,
            effective_seed,
            start_layer=adoption or ("climate" if pin or resume else start_layer),
            only_engine="climate" if adoption == "climate" else None,
            staged_climate_copy=pin is not None,
            inherited_seeds=inherited,
            force=True,
            on_progress=progress,
            producer_version=producer_version,
        )
        for result in results:
            if not result.success:
                raise ValueError(f"{result.engine_name}: {', '.join(result.warnings)}")
    if pin:
        from dreamulator.climate_copy import verify_climate_copy

        verify_climate_copy(world, pin, climate_only=adoption == "climate")
    astronomy_derived = LayerResolver(world).get_derived_dir("astronomy")
    if astronomy_derived is not None:
        bg_path = astronomy_derived / "sky_background.yaml"
        if not pin and not resume and start_layer in (None, "astronomy") and bg_path.is_file():
            background = yaml.safe_load(bg_path.read_text(encoding="utf-8"))
            if isinstance(background, dict):
                enriched = enrich_sky_background(
                    background,
                    seed=inherited.get(Layer.ASTRONOMY.value, effective_seed),
                    world_name=world.name,
                )
                bg_path.write_text(
                    yaml.safe_dump(enriched, allow_unicode=True, sort_keys=False),
                    encoding="utf-8",
                )
        neighborhood = astronomy_derived / "galaxy_neighborhood.json"
        if not neighborhood.is_file() or (
            not pin and not resume and start_layer in (None, "astronomy")
        ):
            galaxy = world_galaxy_neighborhood(world)
            neighborhood.write_text(
                json.dumps(galaxy.model_dump(mode="json"), allow_nan=False, separators=(",", ":")),
                encoding="utf-8",
            )
    from dreamulator.map.cube_display import display_source

    maps = MapManager(world)
    metadata = {}
    for planet in config.planet_ids:
        if result_metadata := maps.get_map_metadata_result(planet):
            map_metadata = {**result_metadata, "browser_heightmap": True}
            if cube := display_source(maps.map_overlay_dirs(planet), map_metadata):
                map_metadata["cube_terrain"] = cube.source
            metadata[planet] = map_metadata
            write_browser_trial(world, planet, map_metadata)
    return json.dumps(metadata, allow_nan=False)
