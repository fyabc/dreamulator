"""Terrain generation pipeline orchestrator.

Runs the geological stages on an independent cube or the simulation grid:
    1. Surface grid construction
    2. Plate and material partition
    3. Tectonic time evolution (Cortial et al. 2019: centroid rotation +
       subduction + collision)
    4. Boundary detection (velocity decomposition + classification)
    5. Terrain synthesis (bimodal base + boundary effects + fBm noise)
    6. Polar ice sheets (appended post-pass; coastline untouched)
    7. Export (equirectangular raster + PNG + JSON)

The global hydrology layer consumes the completed root and climate. The provisional
drainage used for geological incision does not define the published river network.

See ``docs/design/pipelines/geology/geological-pipeline.md`` for the algorithm
reference of the seven terrain stages and ``climate-pipeline.md`` for the
separate climate layer.
"""

from __future__ import annotations

import hashlib
import logging
import math
import pickle
import time
from copy import deepcopy
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING

import numpy as np
from rich.console import Console

from .boundary_detector import detect_boundaries
from .export import export_equirectangular, save_outputs
from .geography import sample_raster_at_cells
from .grid_columns import GridColumns, cell_column, set_cell_column
from .material_grid import material_grid
from .plate_generator import generate_plate_state
from .terrain_cache import (
    CacheConfig,
    TerrainCache,
    build_stage_fingerprint,
)
from .terrain_source_export import (
    TerrainSourceTrace,
    capture_source_field,
    material_source_fields,
    validate_terrane_provenance,
)
from .terrain_synthesizer import synthesize_terrain

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from .continent_framework import ContinentFramework
    from .island_catalog import IslandCatalog
    from .models import SurfaceGrid, TectonicPlate
    from .orogen_contract import OrogenContract
    from .pipeline_types import TerrainPipelineConfig
    from .ridge_relays import RidgeRelays
    from .ridge_surface import SeafloorInputs
    from .tectonic_contacts import ContactRegister
    from .tectonic_initialization import InitialTectonics

logger = logging.getLogger(__name__)
_console = Console(highlight=False)

# Canonical terrain stage order and display labels for stdout
TERRAIN_STAGES: tuple[str, ...] = (
    "mesh",
    "plates",
    "tectonics",
    "boundaries",
    "terrain",
    "ice",
    "export",
)
VALID_STAGES = frozenset(TERRAIN_STAGES)
_STAGE_LABELS: dict[str, str] = {
    "mesh": "Surface grid",
    "plates": "Plate Tectonics",
    "tectonics": "Tectonic Evolution",
    "boundaries": "Boundary Detection",
    "terrain": "Terrain Synthesis",
    "ice": "Polar Ice Sheets",
    "export": "Export",
}
_STAGE_NAMES: dict[str, str] = {
    stage: f"{index}/{len(TERRAIN_STAGES)}  {_STAGE_LABELS[stage]}"
    for index, stage in enumerate(TERRAIN_STAGES, start=1)
}


def _stage_begin(stage: str, on_progress: Callable[[str], None] | None) -> None:
    """Print and report the start of an uncached computation."""
    if on_progress is not None:
        on_progress(stage)
    name = _STAGE_NAMES.get(stage, stage)
    _console.print(f"[bold bright_cyan]>>[/] [bold]{name}[/]")


def _stage_end(elapsed: float) -> None:
    """Print elapsed time for the just-completed stage."""
    if elapsed < 1.0:
        timing = f"{elapsed * 1000:.0f}ms"
    elif elapsed < 60:
        timing = f"{elapsed:.1f}s"
    else:
        mins = int(elapsed // 60)
        secs = elapsed % 60
        timing = f"{mins}m {secs:.0f}s"
    _console.print(f"  [bold green]done[/] [dim italic]({timing})[/]")


@dataclass
class TerrainPipelineResult:
    """Result of a terrain pipeline run.

    In a full material build, mesh and its plate assignments describe simulation
    sites. Seafloor inputs retain the geological work grid used to form the root.
    """

    mesh: SurfaceGrid | None = None
    plates: list[TectonicPlate] = field(default_factory=list)
    boundary_cell_ids: list[int] = field(default_factory=list)
    elevation_grid: np.ndarray | None = None
    stages_completed: list[str] = field(default_factory=list)
    stage_timings: dict[str, float] = field(default_factory=dict)
    elapsed_seconds: float = 0.0
    output_dir: Path | None = None
    orogen_contract: OrogenContract | None = None
    island_catalog: IslandCatalog | None = None
    continent_framework: ContinentFramework | None = None
    terrane_id: np.ndarray | None = None
    terrane_core_origin_mask: np.ndarray | None = None
    terrane_reworked_mask: np.ndarray | None = None
    initial_tectonics: InitialTectonics | None = None
    contacts: ContactRegister | None = None
    ridges: RidgeRelays | None = None
    seafloor: SeafloorInputs | None = None

    def __getstate__(self) -> dict[str, object]:
        """Keep frozen fingerprints of snapshots without material attributes unchanged."""
        state = vars(self).copy()
        if self.initial_tectonics is None:
            state.pop("initial_tectonics", None)
        if self.contacts is None:
            state.pop("contacts", None)
        if self.ridges is None:
            state.pop("ridges", None)
        if self.seafloor is None:
            state.pop("seafloor", None)
        if self.terrane_core_origin_mask is None and self.terrane_reworked_mask is None:
            state.pop("terrane_core_origin_mask", None)
            state.pop("terrane_reworked_mask", None)
        return state


def resolve_terrain_stages(requested: list[str] | None) -> list[str]:
    """Resolve requested stages to an ordered list.

    If ``requested`` is None, returns the standard terrain stages.
    Otherwise validates and returns the requested stages in pipeline order.
    """
    if requested is None:
        return list(TERRAIN_STAGES)

    # Validate
    for s in requested:
        if s == "climate":
            raise ValueError(
                "Climate is a separate build layer. Run dreamulator build WORLD --only climate."
            )
        if s not in VALID_STAGES:
            raise ValueError(f"Unknown stage '{s}'. Valid stages: {sorted(VALID_STAGES)}")

    # Return in pipeline order, only including requested
    return [s for s in TERRAIN_STAGES if s in requested]


# Per-cell fields each cached stage writes in place (2026-09-17 demo-world
# landform-layer loss): stage pickles must capture these alongside their
# regular outputs, and cache hits must replay them onto the cells — otherwise
# an all-cache-hit rebuild exports a mesh with these fields empty.  When a
# stage gains a new in-place cell field, add it to the stage's save/replay
# payload here AND bump its _STAGE_SCHEMA_VERSIONS entry in terrain_cache.
_TECTONICS_CELL_FIELDS = (
    "cumulative_convergence_km",
    "cumulative_divergence_km",
    "convergent_duration_my",
    "convergent_run_km",
    "elevation",
    "crust_type",
)
_BOUNDARIES_CELL_FIELDS = (
    "distance_to_boundary_km",
    "convergence_rate_cm_yr",
    "tangential_fraction",
    "boundary_type",
    "crust_age_myr",
    "margin_type",
    "margin_age_myr",
    "orogen_age_myr",
)
# 2026-09-30 (user-reported all-cache-hit corruption): the plate path writes
# more in-place cell fields than the stage payloads captured — crust_type
# (base partition + geography re-anchor) and the tectonic-stage elevation
# baseline were silently lost on cache hits, so a plates/tectonics-hit +
# terrain-rerun build (first made reachable by terrain_only overlays, latent
# since the cache existed) synthesized terrain from crust-less cells and
# every authored continent vanished.  Payloads now capture + replay all
# in-place fields of their stage (schema versions bumped to invalidate the
# old pickles).
_PLATES_CELL_FIELDS = ("crust_type", "crust_thickness_km", "crust_density_kg_m3")
_TERRAIN_CELL_FIELDS = (
    "elevation",
    "crust_type",
    "boundary_type",
    "landform",
    "hotspot_id",
    "is_lake",
    "sediment_thickness_m",
)


def _cell_field_arrays(mesh: SurfaceGrid, fields: tuple[str, ...]) -> dict[str, np.ndarray]:
    """Snapshot per-cell field values for the stage cache (pickle-safe arrays)."""
    if isinstance(mesh.cells, GridColumns):
        return {name: mesh.cells.column(name).copy() for name in fields}
    return {f: np.array([getattr(c, f) for c in mesh.cells]) for f in fields}


def _replay_cell_fields(mesh: SurfaceGrid, arrays: dict[str, np.ndarray]) -> None:
    """Re-apply cached per-cell field values onto the live mesh cells."""
    for name, values in arrays.items():
        set_cell_column(mesh.cells, name, values)


def run_terrain_pipeline(
    config: TerrainPipelineConfig,
    output_dir: Path | None = None,
    *,
    stages: list[str] | None = None,
    geography_raster: np.ndarray | None = None,
    cache: CacheConfig | None = None,
    geography_hash: str = "",
    source_fields: dict[str, np.ndarray] | None = None,
    tectonic_state: TerrainPipelineResult | None = None,
    on_progress: Callable[[str], None] | None = None,
    on_tectonic_step: Callable[[int, int], None] | None = None,
    on_truth_block: Callable[[int, int], None] | None = None,
    root_only: bool = False,
    simulation_face_size: int | None = None,
) -> TerrainPipelineResult:
    """Run the terrain generation pipeline.

    Args:
        config: Pipeline configuration.
        output_dir: Directory for output files. If None, no files are saved.
        stages: Optional list of stages to run. If None, runs all seven terrain
            stages. Valid stages are listed in ``TERRAIN_STAGES``; climate is a
            separate engine layer and is rejected here.
        cache: Optional caching configuration. When enabled, intermediate
            results are saved to ``_cache/`` and re-used on subsequent runs
            when inputs haven't changed.
        geography_hash: SHA-256 of geography.yaml (optional). When provided
            and caching is enabled, geography-dependent stages are invalidated
            when the geography file changes.
        source_fields: Optional output mapping for frozen source-stage arrays.
            Capture reruns only terrain, while retaining valid upstream caches.
        tectonic_state: Explicit pre-terrain mesh, plates, boundaries and optional
            history contract. Explicit terrane IDs may carry paired core-origin and
            reworking masks. Neither mask overrides the continent framework used for
            synthesis. A private copy is consumed by the requested downstream
            stages. Callers retain and verify the source artifact's provenance.
            Requires an explicit downstream stage list and disabled stage caching.
        on_progress: Observe the start of each computed stage, excluding cache hits.
        on_tectonic_step: Observe completed tectonic iterations and their total.
        on_truth_block: Observe completed truth blocks and their total.
        simulation_face_size: Override the native simulation size in an isolated Material build.
        root_only: Generate a standalone material root without the downstream simulation grid.

    Returns:
        TerrainPipelineResult with generated data.
    """
    t_start = time.time()
    result = TerrainPipelineResult()
    trace = source_fields if isinstance(source_fields, TerrainSourceTrace) else None
    if trace is not None:
        trace.clear()
        trace.tables.clear()

    ordered = resolve_terrain_stages(stages)
    from dreamulator.build_precision import material_face_size, material_profile

    from .material_grid import WORK_FACE_SIZE
    from .terrain_truth import native_face_pixels

    independent = (
        output_dir is not None
        and tuple(ordered) == TERRAIN_STAGES
        and tectonic_state is None
        and material_profile(config)
    )
    automatic_grid = independent and not root_only and simulation_face_size is None
    if automatic_grid:
        simulation_face_size = material_face_size(config.num_nodes)
    if simulation_face_size is not None:
        if root_only or not independent or output_dir is None:
            raise ValueError("Native simulation requires a complete automatic Material cube build")

        if (
            not isinstance(simulation_face_size, int)
            or not 2 <= simulation_face_size <= WORK_FACE_SIZE
        ):
            raise ValueError("Invalid Material simulation face size")
        if not automatic_grid and (output_dir / "map.yaml").exists():
            import yaml

            existing = yaml.safe_load((output_dir / "map.yaml").read_text(encoding="utf-8"))
            if not isinstance(existing, dict) or existing.get("pipeline_version") != "3.0-eac":
                raise ValueError("Use a separate directory for native Material simulation")
    if root_only and not independent:
        raise ValueError("Standalone roots require a complete automatic material cube build")
    if root_only and output_dir is not None and (output_dir / "map.yaml").exists():
        raise ValueError("Use a separate directory for a standalone root")
    downstream = config
    from dreamulator.build_precision import simulation_face_size as budget_face_size

    work_face_size = WORK_FACE_SIZE if independent else budget_face_size(config.num_nodes)
    config = replace(config, num_nodes=6 * work_face_size**2)
    frozen_fingerprint = ""
    if tectonic_state is not None:
        if stages is None or any(
            s in ordered for s in ("mesh", "plates", "tectonics", "boundaries")
        ):
            raise ValueError("tectonic_state requires explicit downstream stages")
        if cache is not None and cache.enabled:
            raise ValueError("tectonic_state requires disabled stage caching")
        if tectonic_state.mesh is None or not tectonic_state.plates:
            raise ValueError("tectonic_state requires a mesh and plates")
        mesh = tectonic_state.mesh
        plate_ids = {p.id for p in tectonic_state.plates}
        if len(mesh.cells) != config.num_nodes or any(
            c.id != i or c.plate_id not in plate_ids for i, c in enumerate(mesh.cells)
        ):
            raise ValueError("tectonic_state cell count, ordering or plate assignment mismatch")
        area = sum(c.area_km2 for c in mesh.cells)
        if not np.isclose(area, 4 * np.pi * config.radius_km**2, rtol=1e-3):
            raise ValueError("tectonic_state radius differs from the requested terrain")
        validate_terrane_provenance(
            len(mesh.cells),
            tectonic_state.terrane_id,
            tectonic_state.terrane_core_origin_mask,
            tectonic_state.terrane_reworked_mask,
        )
        frozen_fingerprint = hashlib.sha256(pickle.dumps(tectonic_state, protocol=5)).hexdigest()
        result = deepcopy(tectonic_state)
        result.stages_completed = []
        result.stage_timings = {}
        result.elapsed_seconds = 0.0
        result.output_dir = None
        result.elevation_grid = None
        if "terrain" in ordered:
            result.island_catalog = None
    logger.info(
        "Starting terrain pipeline: %s (seed=%d, nodes=%d)",
        " → ".join(ordered),
        config.seed,
        config.num_nodes,
    )

    # ---- Initialise per-stage cache ----
    tc: TerrainCache | None = None
    use_cache = cache is not None and cache.enabled
    upstream_fps: dict[str, str] = {}  # upstream stage → fingerprint
    if frozen_fingerprint:
        upstream_fps["boundaries"] = frozen_fingerprint
    if use_cache and output_dir is not None:
        tc = TerrainCache(output_dir)
        _console.print(f"  [dim]Cache: {tc.cache_dir}[/dim]")

    if "mesh" in ordered:
        mesh_fp = build_stage_fingerprint("mesh", config, geography_hash="material-eac-v1")
        upstream_fps["mesh"] = mesh_fp
        mesh_cache_key = f"{mesh_fp}-columns-v1"
        if tc is not None and tc.has_valid("mesh", mesh_cache_key):
            _console.print("  [dim]mesh: cache hit, loading…[/dim]")
            t = time.time()
            result.mesh = tc.load("mesh")
            if result.mesh is not None:
                result.stages_completed.append("mesh")
                result.stage_timings["mesh"] = time.time() - t
                _stage_end(result.stage_timings["mesh"])
        if result.mesh is None:
            _stage_begin("mesh", on_progress)
            t = time.time()
            result.mesh = material_grid(config, work_face_size)
            result.stages_completed.append("mesh")
            result.stage_timings["mesh"] = time.time() - t
            _stage_end(result.stage_timings["mesh"])
            if tc is not None:
                tc.save("mesh", result.mesh, mesh_cache_key)

    if result.mesh is None:
        raise RuntimeError(
            "A surface grid is required for subsequent stages. Run 'mesh' stage first."
        )

    # Dense authored raster bias (Gleba-style probability map), sampled once
    # per mesh and shared by crust anchoring, uplift suppression and pins.
    raster_bias = (
        sample_raster_at_cells(result.mesh, geography_raster)
        if geography_raster is not None and config.geography is not None
        else None
    )

    # Plate-stage view of the authored geography (2026-09-30): terrain-only
    # overlays are invisible to plate seeds / crust partition / coast cost and
    # excluded from these stages' fingerprints, so editing them cannot
    # reshuffle the global plate realization (new ridges, islets, coasts).
    # The terrain stage below still consumes the full spec + full-file hash.
    if config.geography is not None:
        _plates_geo_hash = config.geography.plates_fingerprint()
        if geography_raster is not None and config.geography.raster_weight:
            raster_hash = hashlib.sha256(
                np.ascontiguousarray(geography_raster).tobytes()
            ).hexdigest()
            _plates_geo_hash += f":{geography_raster.shape}:{geography_raster.dtype}:{raster_hash}"
        _config_plates = replace(config, geography=config.geography.plate_view())
    else:
        _plates_geo_hash = geography_hash
        _config_plates = config

    # ---- Stage 2: Plate Tectonics ----
    if "plates" in ordered:
        plates_fp = build_stage_fingerprint(
            "plates",
            config,
            geography_hash=_plates_geo_hash,
            upstream_fingerprints=upstream_fps,
        )
        upstream_fps["plates"] = plates_fp
        if (
            tc is not None
            and tc.has_valid("plates", plates_fp)
            and (trace is None or trace.restore_stage(tc, "plates", plates_fp))
        ):
            _console.print("  [dim]plates: cache hit, loading…[/dim]")
            t = time.time()
            cached = tc.load("plates")
            if cached is not None:
                result.plates, cell_plate_map, plate_cell_fields, result.initial_tectonics = cached
                _replay_cell_fields(result.mesh, plate_cell_fields)
                result.stages_completed.append("plates")
                result.stage_timings["plates"] = time.time() - t
                _stage_end(result.stage_timings["plates"])
        if not result.plates:
            _stage_begin("plates", on_progress)
            t = time.time()
            result.plates, cell_plate_map, result.initial_tectonics = generate_plate_state(
                result.mesh,
                _config_plates,
                raster_bias=raster_bias,
                geography_raster=geography_raster,
                fields=trace,
            )
            result.stages_completed.append("plates")
            result.stage_timings["plates"] = time.time() - t
            _stage_end(result.stage_timings["plates"])
            if tc is not None:
                tc.save(
                    "plates",
                    (
                        result.plates,
                        cell_plate_map,
                        _cell_field_arrays(result.mesh, _PLATES_CELL_FIELDS),
                        result.initial_tectonics,
                    ),
                    plates_fp,
                )
                if trace is not None:
                    trace.save_stage(tc, "plates", plates_fp)
        if result.initial_tectonics is not None:
            result.terrane_id = result.initial_tectonics.terrane_id
            result.terrane_core_origin_mask = result.initial_tectonics.core
            result.terrane_reworked_mask = result.initial_tectonics.reworked
    else:
        # Reconstruct cell_plate_map from existing plate data
        cell_plate_map = {}
        for cell in result.mesh.cells:
            if cell.plate_id:
                cell_plate_map[cell.id] = cell.plate_id

    # ---- Stage 3: Tectonic Time Evolution (Cortial 2019) ----
    if "tectonics" in ordered:
        if not result.plates:
            raise RuntimeError(
                "Plates are required for tectonic evolution. Run 'plates' stage first."
            )
        tectonics_fp = build_stage_fingerprint(
            "tectonics",
            config,
            geography_hash=_plates_geo_hash,
            upstream_fingerprints=upstream_fps,
        )
        upstream_fps["tectonics"] = tectonics_fp
        if tc is not None and tc.has_valid("tectonics", tectonics_fp):
            _console.print("  [dim]tectonics: cache hit, loading…[/dim]")
            t = time.time()
            cached = tc.load("tectonics")
            if cached is not None:
                result.plates, cell_plate_map, cumulative_fields = cached
                _replay_cell_fields(result.mesh, cumulative_fields)
                result.stages_completed.append("tectonics")
                result.stage_timings["tectonics"] = time.time() - t
                _stage_end(result.stage_timings["tectonics"])
        if "tectonics" not in result.stages_completed:
            _stage_begin("tectonics", on_progress)
            t = time.time()
            from .tectonic_simulator import run_tectonic_evolution

            # Rich progress bar for long-running tectonic steps
            progress_cb = on_tectonic_step
            _progress = None
            try:
                from dreamulator.utils.progress import make_progress

                _progress = make_progress()
                task_id = _progress.add_task(
                    "  Tectonic steps",
                    total=config.tectonic_steps,
                )
                _progress.start()

                def _cb(step: int, total: int) -> None:
                    if on_tectonic_step is not None:
                        on_tectonic_step(step, total)
                    if _progress is not None:
                        # duration mode derives the step count inside the evolution
                        _progress.update(task_id, completed=step, total=total)

                progress_cb = _cb
            except ImportError:
                pass

            result.plates, cell_plate_map = run_tectonic_evolution(
                result.mesh,
                result.plates,
                _config_plates,
                progress_callback=progress_cb,
                raster_bias=raster_bias,
            )
            if _progress is not None:
                _progress.stop()

            # Re-anchor crust to authored geography (plate view — terrain-only
            # overlays must not restamp crust here; they act at terrain stage)
            if (
                result.initial_tectonics is None
                and config.geography is not None
                and config.geography.reapply_after_tectonics
            ):
                from .geography import apply_geography_crust

                apply_geography_crust(result.mesh, _config_plates, raster_bias=raster_bias)

            result.stages_completed.append("tectonics")
            result.stage_timings["tectonics"] = time.time() - t
            _stage_end(result.stage_timings["tectonics"])
            if tc is not None:
                tc.save(
                    "tectonics",
                    (
                        result.plates,
                        cell_plate_map,
                        _cell_field_arrays(result.mesh, _TECTONICS_CELL_FIELDS),
                    ),
                    tectonics_fp,
                )

    # Re-apply the plate assignment onto the mesh cells.  On cache hits the
    # (plates, cell_plate_map) pair is restored from the pickle, but the
    # in-place ``cell.plate_id = ...`` side effects of generate_plates /
    # run_tectonic_evolution are NOT replayed — and the mesh cache was saved
    # before the plates stage, so its cells carry plate_id=None.  Without this
    # the exported mesh file loses all per-cell plate assignments while
    # plates.json (written from result.plates) stays intact.  Idempotent on
    # fresh runs (the map matches the in-place values).
    if cell_plate_map:
        if isinstance(result.mesh.cells, GridColumns):
            indices = np.fromiter(cell_plate_map, dtype=np.intp)
            result.mesh.cells.column("plate_id")[indices] = np.fromiter(
                cell_plate_map.values(), dtype=object
            )
        else:
            for _cid, _pid in cell_plate_map.items():
                result.mesh.cells[_cid].plate_id = _pid

    # ---- Stage 4: Boundary Detection ----
    if "boundaries" in ordered:
        if not result.plates:
            raise RuntimeError(
                "Plates are required for boundary detection. Run 'plates' stage first."
            )
        boundaries_fp = build_stage_fingerprint(
            "boundaries",
            config,
            upstream_fingerprints=upstream_fps,
        )
        upstream_fps["boundaries"] = boundaries_fp
        if (
            tc is not None
            and tc.has_valid("boundaries", boundaries_fp)
            and (trace is None or trace.restore_stage(tc, "boundaries", boundaries_fp))
        ):
            _console.print("  [dim]boundaries: cache hit, loading…[/dim]")
            t = time.time()
            cached = tc.load("boundaries")
            if cached is not None:
                result.boundary_cell_ids, boundary_fields, result.contacts, result.ridges = cached
                _replay_cell_fields(result.mesh, boundary_fields)
                result.stages_completed.append("boundaries")
                result.stage_timings["boundaries"] = time.time() - t
                _stage_end(result.stage_timings["boundaries"])
        if "boundaries" not in result.stages_completed:
            _stage_begin("boundaries", on_progress)
            t = time.time()
            result.boundary_cell_ids = detect_boundaries(
                result.mesh,
                result.plates,
                cell_plate_map,
                config,
                fields=trace,
                tables=trace.tables if trace is not None else None,
            )
            if result.initial_tectonics is not None:
                from .material_arcs import fronts
                from .ridge_relays import ridge_relays
                from .tectonic_contacts import register_contacts

                result.contacts = register_contacts(
                    result.initial_tectonics,
                    shape=(config.truth_height, config.truth_width),
                    radius_km=config.radius_km,
                    arc_offset_km=config.island_arc_center_offset_km,
                    polarities=config.subduction_polarities,
                )
                result.contacts = fronts(
                    result.contacts,
                    result.initial_tectonics.atlas,
                    config.radius_km,
                    config.island_arc_center_offset_km,
                    config.seed,
                    variation=config.advanced.arc_offset_variation,
                )
                result.ridges = ridge_relays(
                    result.initial_tectonics,
                    result.contacts,
                    seed=config.seed,
                    radius_km=config.radius_km,
                )
            result.stages_completed.append("boundaries")
            result.stage_timings["boundaries"] = time.time() - t
            _stage_end(result.stage_timings["boundaries"])
            if tc is not None:
                tc.save(
                    "boundaries",
                    (
                        result.boundary_cell_ids,
                        _cell_field_arrays(result.mesh, _BOUNDARIES_CELL_FIELDS),
                        result.contacts,
                        result.ridges,
                    ),
                    boundaries_fp,
                )
                if trace is not None:
                    trace.save_stage(tc, "boundaries", boundaries_fp)

    # ---- Stage 5: Terrain Synthesis ----
    if "terrain" in ordered:
        if not result.plates:
            raise RuntimeError(
                "Plates are required for terrain synthesis. Run 'plates' stage first."
            )
        # History contract, orogen part (history-contract.md §3): convergent segments
        # and their shortening history, read from the tectonic-stage fields.
        from .orogen_contract import build_orogen_contract

        if result.orogen_contract is None:
            result.orogen_contract = build_orogen_contract(
                result.mesh,
                result.plates,
                config.radius_km,
                config.collision_overrides,
                max_onset_myr=config.tectonic_duration_my or None,
                subduction_polarities=config.subduction_polarities,
            )
        for _w in result.orogen_contract.warnings:
            logger.warning("  Collision history: %s", _w)
        for _w in result.orogen_contract.notes:
            logger.info("  Collision history: %s", _w)
        if result.initial_tectonics is not None and result.continent_framework is None:
            from .continent_framework import build_continent_framework

            material = result.initial_tectonics
            result.continent_framework = build_continent_framework(
                result.mesh,
                radius_km=config.radius_km,
                craton_mask=material.core,
            )
        terrain_fp = build_stage_fingerprint(
            "terrain",
            config,
            geography_hash=geography_hash,
            upstream_fingerprints=upstream_fps,
        )
        upstream_fps["terrain"] = terrain_fp
        if tc is not None and tc.has_valid("terrain", terrain_fp) and source_fields is None:
            _console.print("  [dim]terrain: cache hit, loading…[/dim]")
            t = time.time()
            cached_arrays = tc.load("terrain")
            if cached_arrays is not None:
                *cached_fields, _cat, result.seafloor = cached_arrays
                from .island_catalog import remember_synthesis_catalog

                remember_synthesis_catalog(_cat)
                terrain_fields = dict(zip(_TERRAIN_CELL_FIELDS, cached_fields, strict=True))
                for name in ("boundary_type", "landform", "hotspot_id"):
                    values = terrain_fields[name]
                    if values.dtype == object:
                        values[values == ""] = None
                _replay_cell_fields(result.mesh, terrain_fields)
                from .orogen_contract import resolve_contract_polarities

                resolve_contract_polarities(
                    result.mesh,
                    result.plates,
                    result.orogen_contract,
                    config.radius_km,
                    stage="terrain-crust",
                )
                result.stages_completed.append("terrain")
                result.stage_timings["terrain"] = time.time() - t
                _stage_end(result.stage_timings["terrain"])
        if result.mesh is not None and result.continent_framework is None:
            from .continent_framework import build_continent_framework

            result.continent_framework = build_continent_framework(
                result.mesh, radius_km=config.radius_km
            )
        if "terrain" not in result.stages_completed:
            _stage_begin("terrain", on_progress)
            t = time.time()
            _pre_framework = result.continent_framework
            upstream_sources = dict(trace) if trace is not None else None
            synthesis_fields = source_fields
            if result.ridges is not None and synthesis_fields is None:
                synthesis_fields = TerrainSourceTrace()
            mountains = synthesize_terrain(
                result.mesh,
                result.plates,
                config,
                raster_bias=raster_bias,
                orogen_contract=result.orogen_contract,
                source_fields=synthesis_fields,
                craton_core=_pre_framework.craton_code.astype(bool),
                terrane_id=result.terrane_id,
                contacts=result.contacts,
            )
            if (
                result.ridges is not None
                and synthesis_fields is not None
                and "crust_base_m" in synthesis_fields
            ):
                from .ridge_surface import SeafloorInputs

                result.seafloor = SeafloorInputs.capture(synthesis_fields, config, mountains)
            del synthesis_fields
            if trace is not None and upstream_sources is not None:
                trace.update(upstream_sources)
            if (
                result.terrane_core_origin_mask is not None
                and result.terrane_reworked_mask is not None
            ):
                capture_source_field(
                    source_fields, "terrane_core_origin_mask", result.terrane_core_origin_mask
                )
                capture_source_field(
                    source_fields, "terrane_reworked_mask", result.terrane_reworked_mask
                )
            result.stages_completed.append("terrain")
            result.stage_timings["terrain"] = time.time() - t
            _stage_end(result.stage_timings["terrain"])
            if tc is not None:
                # Only cache the fields that terrain synthesis modifies
                # (not the full CVTMesh with 200k Pydantic cells).
                from .island_catalog import peek_synthesis_catalog

                tc.save(
                    "terrain",
                    (
                        *_cell_field_arrays(result.mesh, _TERRAIN_CELL_FIELDS).values(),
                        peek_synthesis_catalog(),
                        result.seafloor,
                    ),
                    terrain_fp,
                )

        # water_class (land/ocean split) is geological — elevation + sea level +
        # ocean connectivity — not a climate field.  Write it here so the climate
        # engine and frontend read it directly, and a `--only geological` rebuild
        # no longer leaves it at the "ocean" default (coastline disappearance).
        from .water_bodies import compute_land_mask

        _is_land = compute_land_mask(result.mesh.cells, config.sea_level_offset_m)
        set_cell_column(
            result.mesh.cells,
            "water_class",
            np.take(np.array(["ocean", "land"], dtype=object), _is_land),
        )

        # Sub-grid relief and peak elevation of land cells (knowledge/geology/
        # orogen_topography.md §1): a deterministic function of the cell-mean field,
        # recomputed after a cache hit.
        from .subgrid_relief import subgrid_relief

        _std, _peak = subgrid_relief(result.mesh, config.radius_km, config.sea_level_offset_m)
        set_cell_column(result.mesh.cells, "relief_std_m", _std)
        set_cell_column(result.mesh.cells, "peak_elevation_m", _peak)

        # Trench axis point depth (knowledge/geology/orogen_topography.md §5): the axis
        # offset of the flexure profile below the final cell mean, ocean axis cells only.
        if (
            result.orogen_contract is not None
            and result.plates
            and config.terrain_algorithm == "cortial2019_asymmetric"
        ):
            from .trench_flexure import trench_relief

            if result.seafloor is not None and result.seafloor.subduction is not None:
                _axis = result.seafloor.subduction.axis_offset_m
            else:
                _, _axis, _ = trench_relief(
                    result.mesh,
                    result.plates,
                    result.orogen_contract,
                    config.radius_km,
                    config.gravity_m_s2,
                )
            elevation = cell_column(result.mesh.cells, "elevation")
            axis_depth = np.where(elevation <= config.sea_level_offset_m, elevation + _axis, np.nan)
            set_cell_column(result.mesh.cells, "trench_axis_elevation_m", axis_depth)

        # Sub-grid island catalogue (island-catalog.md): the catalogue of terrain synthesis (kept
        # in the terrain cache), summits and emergent areas on the final surface, summaries.
        if config.terrain_algorithm == "cortial2019_asymmetric" and result.plates:
            from .island_catalog import (
                build_island_catalog,
                summarise_islands,
                take_synthesis_catalog,
                volcano_cell_mean,
            )

            # the volcanoes whose volume terrain synthesis put into the cell means
            result.island_catalog = take_synthesis_catalog() or build_island_catalog(
                result.mesh, result.plates, config, orogen_contract=result.orogen_contract
            )
            _contrib = volcano_cell_mean(result.mesh, result.island_catalog, config.radius_km)
            _isl = summarise_islands(
                result.mesh, result.island_catalog, _contrib, config.sea_level_offset_m
            )
            for name in ("island_count", "island_area_frac", "island_peak_m"):
                set_cell_column(result.mesh.cells, name, _isl[name])
            peaks = cell_column(result.mesh.cells, "peak_elevation_m")
            volcanic = (_contrib > 0) & ~np.isnan(peaks)
            summits = np.fmax(_isl["island_peak_m"], -1e9)
            surface = cell_column(result.mesh.cells, "elevation")
            set_cell_column(
                result.mesh.cells,
                "peak_elevation_m",
                np.where(volcanic, np.maximum(surface, summits), peaks),
            )
            set_cell_column(
                result.mesh.cells, "hotspot_id", np.full(len(peaks), None, dtype=object)
            )
            for _v in result.island_catalog.volcanoes:
                if _v.kind == "hotspot":
                    result.mesh.cells[_v.cell].hotspot_id = _v.source

    # ---- Closed-basin lakes: below-sea-level basins cut off from the global ocean are
    #      lakes (climate, ecology, civilization and the land/ocean split read is_lake).
    #      Marked on the terrain surface, before the ice sheets stack onto land. ----
    if result.mesh is not None and ("ice" in ordered or "export" in ordered):
        from .hydrology import mark_closed_basin_lakes

        mark_closed_basin_lakes(result.mesh, config.sea_level_offset_m)

    # ---- Stage 6: Polar ice sheets (the calibrated coastline is untouched, ice only
    #      stacks onto land cells) ----
    if "ice" in ordered:
        _stage_begin("ice", on_progress)
        t = time.time()
        from .ice_sheets import apply_polar_ice_sheets

        if (
            source_fields is None
            and result.seafloor is not None
            and output_dir is not None
            and "export" in ordered
        ):
            trace = material_source_fields(result.mesh, result.seafloor)
            source_fields = trace
        if trace is not None:
            capture_source_field(trace, "before_ice_m", cell_column(result.mesh.cells, "elevation"))
            capture_source_field(
                trace,
                "sediment_m",
                cell_column(result.mesh.cells, "sediment_thickness_m"),
            )
        apply_polar_ice_sheets(result.mesh, config)
        if trace is not None:
            capture_source_field(
                trace, "provisional_m", cell_column(result.mesh.cells, "elevation")
            )
            capture_source_field(
                trace,
                "ice_m",
                cell_column(result.mesh.cells, "ice_thickness_m"),
            )
            capture_source_field(
                trace,
                "provisional_relief_m",
                cell_column(result.mesh.cells, "relief_std_m"),
            )
        result.stages_completed.append("ice")
        result.stage_timings["ice"] = time.time() - t
        _stage_end(result.stage_timings["ice"])

    # ---- Pre-export truth: High-resolution elevation truth (generated worlds) ----
    native_codes: np.ndarray | None = None
    truth_meta: dict[str, object] | None = None
    fold_fields: dict[str, np.ndarray] = {}
    if (
        "export" in ordered
        and output_dir is not None
        and result.mesh is not None
        and config.truth_enabled
        and (independent or config.num_nodes >= config.truth_min_nodes)
        and config.elevation_source != "imported"
        and "terrain" in result.stages_completed
        and "ice" in result.stages_completed
    ):
        from .layout import PlanetLayout
        from .terrain_truth import exchange_metres, read_cube_codes, read_truth
        from .truth_sampling import (
            TruthMeshStats,
            apply_truth_stats,
            coast_report,
            sample_truth_to_mesh,
            truth_mesh_sha256,
        )
        from .water_bodies import upgrade_large_endorheic_lakes

        layout = PlanetLayout.for_planet(output_dir)
        _stage_begin("truth", on_progress)
        t = time.time()
        cube_size = native_face_pixels(
            config.truth_width, config.truth_height, config.truth_face_pixels
        )
        truth_fp = build_stage_fingerprint("truth", config, upstream_fingerprints=upstream_fps)
        if simulation_face_size is not None:
            # Only the immutable root and its fold fields are shared between resolutions.
            # Never use cached CVT elevations, coast reports or the TIFF as simulation input.
            if tc is not None and (
                tc.has_valid("truth", truth_fp + "-native") or tc.has_valid("truth", truth_fp)
            ):
                cached = tc.load("truth")
                if isinstance(cached, tuple) and len(cached) in (2, 7):
                    try:
                        native_codes = read_cube_codes(output_dir, cached[0])
                    except (OSError, ValueError, KeyError):
                        pass
                    else:
                        truth_meta, fold_fields = cached[0], cached[-1]
        elif tc is not None and tc.has_valid("truth", truth_fp):
            _console.print("  [dim]truth: cache hit, loading…[/dim]")
            cached = tc.load("truth")
            if cached is not None:
                meta, elev, relief, peak, water_fraction, report, cached_folds = cached
                try:
                    truth = read_truth(output_dir)
                except (ValueError, KeyError, OSError):
                    truth = None
                if truth is not None:
                    if cube_size is not None:
                        try:
                            read_cube_codes(output_dir, truth.meta)
                            if truth.meta["cube"] != meta.get("cube"):
                                truth = None
                        except (KeyError, ValueError, OSError):
                            truth = None
                    if truth is not None and truth.meta.get("sha256") == meta.get("sha256"):
                        stats = TruthMeshStats(
                            elevation=elev,
                            relief_std=relief,
                            peak=peak,
                            water_fraction=water_fraction,
                            weight=np.zeros(len(result.mesh.cells), dtype=np.float64),
                        )
                        apply_truth_stats(result.mesh, stats, sea_level_m=config.sea_level_offset_m)
                        truth_meta = meta
                        fold_fields = cached_folds
                        truth_meta["coast"] = report
                        result.elevation_grid = exchange_metres(
                            truth, config.export_width, config.export_height
                        )
        if truth_meta is None:
            upgrade_large_endorheic_lakes(result.mesh.cells, config.sea_level_offset_m)
            from dreamulator.utils.progress import make_progress

            from .terrain_truth import materialize_truth

            truth_blocks = (config.truth_width // config.truth_block_px) * (
                config.truth_height // config.truth_block_px
            )
            if cube_size:
                truth_blocks = 6 * (cube_size // math.gcd(config.truth_block_px, cube_size)) ** 2
            progress = make_progress()
            task_id = progress.add_task("  Truth: preparing", total=truth_blocks)
            stage_labels = {
                "coast": "distance to coast",
                "fields": "C1 channels and detail",
                "blocks": "rendering blocks",
                "contacts": "resolving plate contacts",
                "ranges": "organizing mountain ranges",
                "landscape": "shaping regional relief",
                "range_detail": "distributing short ridges",
                "write": "writing truth",
            }

            def _truth_stage(stage: str) -> None:
                progress.update(task_id, description=f"  Truth: {stage_labels.get(stage, stage)}")
                if on_progress and stage in {
                    "contacts",
                    "ranges",
                    "landscape",
                    "range_detail",
                    "outlets",
                    "write",
                }:
                    on_progress(f"truth_{stage}")

            def _truth_progress(done: int, total: int) -> None:
                if on_truth_block is not None:
                    on_truth_block(done, total)
                progress.update(
                    task_id,
                    description="  Truth: rendering blocks",
                    completed=done,
                    total=total,
                )

            relief = None
            if (
                result.initial_tectonics is not None
                and result.contacts is not None
                and result.ridges is not None
                and result.seafloor is not None
            ):
                from .ridge_surface import RidgeSurface

                relief = RidgeSurface(
                    config,
                    result.initial_tectonics,
                    result.contacts,
                    result.ridges,
                    result.seafloor,
                    result.island_catalog,
                )
            progress.start()
            try:
                meta = materialize_truth(
                    result.mesh,
                    layout.path("truth_json", for_write=True).parent,
                    planet_id=layout.planet_id,
                    sea_level_m=config.sea_level_offset_m,
                    radius_km=config.radius_km,
                    seed=config.seed,
                    width=config.truth_width,
                    height=config.truth_height,
                    block_px=config.truth_block_px,
                    cube_size=cube_size,
                    write_tiff=cube_size is None,
                    on_progress=_truth_progress,
                    on_stage=_truth_stage,
                    ridge_surface=relief,
                    valleys_720m=config.advanced.valleys_720m,
                    fold_fields=fold_fields,
                )
                progress.update(task_id, description="  Truth: complete", completed=truth_blocks)
            finally:
                progress.stop()
            if simulation_face_size is not None:
                native_codes = read_cube_codes(output_dir, meta)
                truth_meta = meta
                if tc is not None:
                    tc.save("truth", (meta, fold_fields), truth_fp + "-native")
        if truth_meta is None:
            truth = read_truth(output_dir)
            if truth is None:  # pragma: no cover - materialize just wrote it
                raise RuntimeError("truth raster was not written")
            from .water_bodies import compute_land_mask

            previous_land = compute_land_mask(result.mesh.cells, config.sea_level_offset_m)
            if "cube" in meta:
                from .models import CubeSurfaceGrid
                from .truth_sampling import sample_cube_to_grid

                if not isinstance(result.mesh, CubeSurfaceGrid):
                    raise ValueError("Expected a cube simulation grid")
                stats = sample_cube_to_grid(
                    read_cube_codes(output_dir, meta), meta, result.mesh.face_size
                )
                meta["derived"]["simulation_grid"] = {
                    "id": result.mesh.grid_id,
                    "num_cells": result.mesh.num_cells,
                    "source_sha256": meta["cube"]["sha256"],
                    "resampler": "eac-overlap-v1",
                }
            else:
                stats = sample_truth_to_mesh(
                    result.mesh, truth, sea_level_m=config.sea_level_offset_m
                )
            apply_truth_stats(result.mesh, stats, sea_level_m=config.sea_level_offset_m)
            report = coast_report(result.mesh, stats, previous_land=previous_land).as_dict()
            if float(report["flipped_fraction"]) > 0.005:
                _console.print(
                    f"  [yellow]truth coast check: {report['flipped_cells']} cells "
                    f"({float(report['flipped_fraction']):.2%}) changed land/sea class[/yellow]"
                )
            meta["derived"]["mesh"] = truth_mesh_sha256(
                result.mesh, source=meta.get("cube", {}).get("sha256", meta["sha256"])
            )
            meta["derived"]["exchange"] = {
                "width": config.export_width,
                "height": config.export_height,
                "resampler": "area-mean-v1",
            }
            meta["coast"] = report
            layout.path("truth_json", for_write=True).write_text(
                __import__("json").dumps(meta, indent=2), encoding="utf-8"
            )
            truth_meta = meta
            result.elevation_grid = exchange_metres(
                truth, config.export_width, config.export_height
            )
            if tc is not None:
                tc.save(
                    "truth",
                    (
                        meta,
                        stats.elevation,
                        stats.relief_std,
                        stats.peak,
                        stats.water_fraction,
                        report,
                        fold_fields,
                    ),
                    truth_fp,
                )
        if trace is not None and simulation_face_size is None:
            capture_source_field(trace, "writeback_m", stats.elevation)
            capture_source_field(trace, "writeback_water_fraction", stats.water_fraction)
        result.stages_completed.append("truth")
        result.stage_timings["truth"] = time.time() - t
        _stage_end(result.stage_timings["truth"])

    if independent and not root_only:
        from .material_projection import project_to_simulation

        if truth_meta is None or output_dir is None:
            raise RuntimeError("Material root is incomplete")
        t = time.time()
        config = downstream

        if simulation_face_size is None or native_codes is None:
            raise RuntimeError("Missing native Material grid or elevations")
        config = replace(config, num_nodes=6 * simulation_face_size**2)
        project_to_simulation(
            result,
            material_grid(config, simulation_face_size),
            config,
            output_dir,
            truth_meta,
            codes=native_codes,
        )
        result.stage_timings["simulation_grid"] = time.time() - t

    # Canonical plate ids, last chance: downstream stages (terrain/ice) may
    # rebuild plate membership in an internal order, so the same geometric
    # partition can reach the export with different plate_XXX labels.  Name
    # each region by area (largest first, ties by smallest cell id) so the
    # final labels are a pure function of the geometry.
    plate_renames: dict[str, str] = {}
    if result.mesh is not None and result.plates and result.initial_tectonics is None:
        groups: dict[str, list[int]] = {}
        for cell in result.mesh.cells:
            if cell.plate_id:
                groups.setdefault(cell.plate_id, []).append(cell.id)
        if groups:
            from .tectonic_simulator import occupied_plates

            result.plates = occupied_plates(result.plates, set(groups))
            areas = {
                pid: sum(result.mesh.cells[cid].area_km2 for cid in cids)
                for pid, cids in groups.items()
            }
            first_cell = {pid: min(cids) for pid, cids in groups.items()}
            order = sorted(groups, key=lambda pid: (-areas[pid], first_cell[pid]))
            rename = {old: f"plate_{i:03d}" for i, old in enumerate(order)}
            if any(old != new for old, new in rename.items()):
                plate_renames = {old: new for old, new in rename.items() if old != new}
                if result.orogen_contract is not None:
                    from .orogen_contract import relabel_orogen_contract

                    result.orogen_contract = relabel_orogen_contract(result.orogen_contract, rename)
                for cell in result.mesh.cells:
                    if cell.plate_id in rename:
                        cell.plate_id = rename[cell.plate_id]
                if source_fields is not None and "plate_id" in source_fields:
                    capture_source_field(
                        source_fields,
                        "plate_id",
                        np.array([c.plate_id or "" for c in result.mesh.cells]),
                    )
                for plate in result.plates:
                    old_id = plate.id
                    plate.id = rename[old_id]
                    plate.cell_ids = groups[old_id]
                result.plates.sort(key=lambda plate: plate.id)

    # ---- Stage 7: Export ----
    if "export" in ordered:
        from .models import CubeSurfaceGrid

        if not root_only and not isinstance(result.mesh, CubeSurfaceGrid):
            raise RuntimeError("Map export requires the downstream simulation mesh")
        _stage_begin("export", on_progress)
        t = time.time()

        # Large endorheic lakes (Caspian analogues) are ocean-like for climate —
        # the same size split the GSHHG import applies on the real Earth.  Runs
        # after the closed-basin lakes are marked (is_lake): those are the
        # climate-relevant inland seas — terrain-stage deposition lakes alone
        # undercount them.
        from .water_bodies import upgrade_large_endorheic_lakes

        _n_upgraded = upgrade_large_endorheic_lakes(result.mesh.cells, config.sea_level_offset_m)
        if _n_upgraded:
            _console.print(f"  [dim]large endorheic lakes → ocean-like: {_n_upgraded} cells[/dim]")

        if result.elevation_grid is None:
            if root_only or result.mesh is None:
                raise RuntimeError("A standalone root requires an elevation product")
            result.elevation_grid = export_equirectangular(
                result.mesh,
                config.export_width,
                config.export_height,
                field="elevation",
            )

        if output_dir is not None:
            import json as _json

            from .continent_framework import (
                build_continent_framework,
                framework_to_json,
            )
            from .layout import PlanetLayout

            layout = PlanetLayout.for_planet(output_dir)
            if result.continent_framework is None:
                result.continent_framework = build_continent_framework(
                    result.mesh, radius_km=config.radius_km
                )
            layout.path("continents_json", for_write=True).write_text(
                _json.dumps(
                    framework_to_json(result.continent_framework),
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            if not root_only and isinstance(result.mesh, CubeSurfaceGrid):
                save_outputs(
                    result.mesh,
                    result.plates,
                    result.elevation_grid,
                    output_dir,
                    config,
                    planet_id=layout.planet_id,
                    truth_meta=truth_meta,
                )
            truth_hash = str(truth_meta["sha256"]) if truth_meta is not None else None
            if not isinstance(result.mesh, CubeSurfaceGrid):
                raise RuntimeError("Missing cube geometry")
            simulation_id = result.mesh.grid_id
            tectonics_hash = None
            if (
                result.initial_tectonics is not None
                and result.contacts is not None
                and result.ridges is not None
            ):
                from .tectonic_archive import save_tectonics

                tectonics_hash = save_tectonics(
                    layout,
                    config,
                    result.initial_tectonics,
                    result.contacts,
                    result.ridges,
                    result.seafloor.mountains if result.seafloor is not None else None,
                    fold_fields,
                    truth_hash,
                    cell_grid="material-eac-v1" if root_only else simulation_id,
                )
            else:
                layout.path("tectonics_npz").unlink(missing_ok=True)
                layout.path("tectonics_json").unlink(missing_ok=True)
            if result.orogen_contract is not None:
                from .orogen_contract import save_orogen_contract

                save_orogen_contract(
                    layout.path("orogen_contract_json", for_write=True),
                    result.orogen_contract,
                    mesh=result.mesh,
                    radius_km=config.radius_km,
                )
            if result.island_catalog is not None:
                import json as _json

                from .island_catalog import catalog_to_json

                layout.path("island_catalog_json", for_write=True).write_text(
                    _json.dumps(catalog_to_json(result.island_catalog), ensure_ascii=False),
                    encoding="utf-8",
                )
                layout.remove_legacy("orogen_contract_json")
                layout.remove_legacy("island_catalog_json")
            if source_fields:
                from .island_source import catalogue_geometry
                from .terrain_source_export import save_terrain_source_fields

                save_terrain_source_fields(
                    layout.path("terrain_sources_npz", for_write=True),
                    source_fields,
                    radius_km=config.radius_km,
                    source={
                        "terrain_fingerprint": upstream_fps.get("terrain"),
                        "grid": "material-eac-v1" if independent else simulation_id,
                        "tectonics_sha256": tectonics_hash,
                        "truth_sha256": truth_hash,
                        "plate_renames": plate_renames,
                        "seed": config.seed,
                        "sea_level_m": config.sea_level_offset_m,
                        "island_geometry": (
                            catalogue_geometry(result.island_catalog)
                            if result.island_catalog is not None
                            else None
                        ),
                        "polarity_stage": (
                            result.orogen_contract.polarity_stage
                            if result.orogen_contract is not None
                            else None
                        ),
                    },
                )
                layout.remove_legacy("terrain_sources_npz")
                layout.remove_legacy("terrain_sources_json")
            elif layout.path("terrain_sources_json").exists():
                import json as _source_json

                source_path = layout.path("terrain_sources_json")
                previous = _source_json.loads(source_path.read_text(encoding="utf-8"))
                source = previous.get("source", {})
                if (
                    source.get("terrain_fingerprint") != upstream_fps.get("terrain")
                    or source.get("plate_renames", {}) != plate_renames
                ):
                    layout.path("terrain_sources_npz").unlink(missing_ok=True)
                    source_path.unlink()
            result.output_dir = output_dir

        result.stages_completed.append("export")
        result.stage_timings["export"] = time.time() - t
        _stage_end(result.stage_timings["export"])

    result.elapsed_seconds = time.time() - t_start
    if result.elapsed_seconds < 60:
        total_timing = f"{result.elapsed_seconds:.1f}s"
    else:
        mins = int(result.elapsed_seconds // 60)
        secs = result.elapsed_seconds % 60
        total_timing = f"{mins}m {secs:.0f}s"
    _console.print(
        f"[bold green]Pipeline complete[/] "
        f"({' -> '.join(result.stages_completed)}) "
        f"[dim italic](total {total_timing})[/]",
    )

    return result
