"""Sample an immutable material root for simulation and legacy map consumers."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy.spatial import cKDTree

from . import cube_grid
from .boundary_detector import detect_boundaries
from .continent_framework import build_continent_framework
from .grid_columns import cell_column, set_cell_column
from .hydrology import mark_closed_basin_lakes
from .layout import PlanetLayout
from .models import CubeWorkGrid
from .orogen_contract import build_orogen_contract, resolve_contract_polarities
from .pipeline_types import lonlat_to_xyz
from .tectonic_simulator import run_tectonic_evolution
from .terrain_truth import read_truth
from .truth_sampling import (
    apply_truth_stats,
    coast_report,
    cube_area_mean,
    sample_cube_to_grid,
    sample_truth_to_mesh,
    truth_mesh_sha256,
)
from .water_bodies import compute_land_mask

if TYPE_CHECKING:
    from pathlib import Path

    from .island_catalog import IslandCatalog
    from .models import CVTMesh
    from .pipeline_types import TerrainPipelineConfig
    from .terrain_pipeline import TerrainPipelineResult


def _project_islands(mesh: CVTMesh | CubeWorkGrid, catalogue: IslandCatalog) -> None:
    if not catalogue.volcanoes:
        return
    coordinates = np.array([(vent.lon, vent.lat) for vent in catalogue.volcanoes])
    points = np.column_stack(lonlat_to_xyz(*coordinates.T))
    indices = (
        cube_grid.cell_index(cube_grid.from_engine_xyz(points), mesh.face_size)
        if isinstance(mesh, CubeWorkGrid)
        else cKDTree(mesh.cell_xyz).query(points)[1]
    )
    for vent, index in zip(catalogue.volcanoes, indices, strict=True):
        vent.cell = int(index)
        cell = mesh.cells[index]
        if vent.kind == "hotspot":
            cell.hotspot_id = vent.source
        if vent.emergent_area_km2 <= 0 or 2 * np.sqrt(vent.emergent_area_km2 / np.pi) > np.sqrt(
            cell.area_km2
        ):
            continue
        cell.island_count += 1
        cell.island_area_frac = min(
            1.0, cell.island_area_frac + vent.emergent_area_km2 / cell.area_km2
        )
        cell.island_peak_m = max(cell.island_peak_m or 0, vent.summit_m)


def project_to_simulation(
    result: TerrainPipelineResult,
    mesh: CVTMesh | CubeWorkGrid,
    config: TerrainPipelineConfig,
    output_dir: Path,
    meta: dict[str, Any],
    *,
    codes: np.ndarray | None = None,
) -> None:
    """Rebuild cell-indexed records only after the immutable elevation product exists."""
    original = result.initial_tectonics
    work = result.mesh
    if original is None or work is None:
        raise ValueError("Missing material root")
    if isinstance(mesh, CubeWorkGrid):
        if not isinstance(work, CubeWorkGrid) or codes is None:
            raise ValueError("Native simulation requires the Material work grid and cube")
        from .cube_remap import back_project
        from .terrain_truth import decode_metres, downsample_area_mean

        width, height = config.export_width, config.export_height
        raster_height = 4 * ((max(height, (width + 1) // 2) + 3) // 4)
        exchange = back_project(codes, raster_height)
        if exchange.shape != (height, width):
            exchange = downsample_area_mean(exchange, width, height)
        result.elevation_grid = decode_metres(exchange, meta)
        meta["derived"]["exchange"] = {
            "width": width,
            "height": height,
            "resampler": "eac-area-mean-v1",
        }
        stats = sample_cube_to_grid(codes, meta, mesh.face_size)
        nearest = (
            np.arange(mesh.num_cells)
            if mesh.face_size == work.face_size
            else cube_grid.cell_index(cube_grid.from_engine_xyz(mesh.cell_xyz), work.face_size)
        )
        meta["derived"]["simulation_grid"] = {
            "id": mesh.grid_id,
            "num_cells": mesh.num_cells,
            "source_sha256": meta["cube"]["sha256"],
            "resampler": "eac-overlap-v1",
        }
    else:
        truth = read_truth(output_dir)
        if truth is None or truth.meta["sha256"] != meta["sha256"]:
            raise ValueError("Missing material root or inconsistent truth")
        stats = sample_truth_to_mesh(mesh, truth, sea_level_m=config.sea_level_offset_m)
        nearest = cKDTree(work.cell_xyz).query(mesh.cell_xyz)[1]
    atlas = original.atlas
    owner, core, reworked = atlas.sample(mesh.cell_xyz)
    state = replace(
        original, codes=atlas.plates_at(mesh.cell_xyz), owner=owner, core=core, reworked=reworked
    )
    plates, mapping = state.assign(mesh)
    plates, mapping = run_tectonic_evolution(mesh, plates, config)
    result.boundary_cell_ids = detect_boundaries(mesh, plates, mapping, config)
    contract = build_orogen_contract(
        mesh,
        plates,
        config.radius_km,
        config.collision_overrides,
        max_onset_myr=config.tectonic_duration_my or None,
        subduction_polarities=config.subduction_polarities,
    )
    resolve_contract_polarities(mesh, plates, contract, config.radius_km, stage="terrain-crust")
    for name in (
        "elevation",
        "sediment_thickness_m",
        "landform",
        "trench_axis_elevation_m",
        "ice_thickness_m",
    ):
        values = cell_column(work.cells, name, object if name == "landform" else float)
        if (
            isinstance(mesh, CubeWorkGrid)
            and isinstance(work, CubeWorkGrid)
            and mesh.face_size != work.face_size
            and name in ("sediment_thickness_m", "ice_thickness_m")
        ):
            if name == "ice_thickness_m":
                values = np.nan_to_num(values, nan=0.0)
            projected = cube_area_mean(
                values.reshape(6, work.face_size, work.face_size), mesh.face_size
            ).ravel()
            if name == "ice_thickness_m":
                projected[projected == 0] = np.nan
        else:
            projected = values[nearest]
        set_cell_column(mesh.cells, name, projected)
    if result.island_catalog is not None:
        _project_islands(mesh, result.island_catalog)
    previous = compute_land_mask(mesh.cells, config.sea_level_offset_m)
    apply_truth_stats(mesh, stats, sea_level_m=config.sea_level_offset_m)
    mark_closed_basin_lakes(mesh, config.sea_level_offset_m)
    result.continent_framework = build_continent_framework(
        mesh, radius_km=config.radius_km, craton_mask=core
    )
    result.mesh = mesh
    result.plates = plates
    result.orogen_contract = contract
    result.initial_tectonics = state
    result.terrane_id = state.terrane_id
    result.terrane_core_origin_mask = core
    result.terrane_reworked_mask = reworked
    meta["derived"]["mesh"] = truth_mesh_sha256(
        mesh, source=meta.get("cube", {}).get("sha256", meta["sha256"])
    )
    meta["coast"] = coast_report(mesh, stats, previous_land=previous).as_dict()
    PlanetLayout.for_planet(output_dir).path("truth_json", for_write=True).write_text(
        json.dumps(meta, indent=2), encoding="utf-8"
    )
