"""Sample an immutable material root for simulation and legacy map consumers."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy.spatial import cKDTree

from .boundary_detector import detect_boundaries
from .continent_framework import build_continent_framework
from .hydrology import mark_closed_basin_lakes
from .layout import PlanetLayout
from .orogen_contract import build_orogen_contract, resolve_contract_polarities
from .pipeline_types import lonlat_to_xyz
from .tectonic_simulator import run_tectonic_evolution
from .terrain_truth import read_truth
from .truth_sampling import apply_truth_stats, coast_report, sample_truth_to_mesh, truth_mesh_sha256
from .water_bodies import compute_land_mask

if TYPE_CHECKING:
    from pathlib import Path

    from .island_catalog import IslandCatalog
    from .models import CVTMesh
    from .pipeline_types import TerrainPipelineConfig
    from .terrain_pipeline import TerrainPipelineResult


def _project_islands(mesh: CVTMesh, catalogue: IslandCatalog) -> None:
    if not catalogue.volcanoes:
        return
    coordinates = np.array([(vent.lon, vent.lat) for vent in catalogue.volcanoes])
    points = np.column_stack(lonlat_to_xyz(*coordinates.T))
    indices = cKDTree(mesh.cell_xyz).query(points)[1]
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
    mesh: CVTMesh,
    config: TerrainPipelineConfig,
    output_dir: Path,
    meta: dict[str, Any],
) -> None:
    """Rebuild cell-indexed records only after the immutable elevation product exists."""
    original = result.initial_tectonics
    work = result.mesh
    truth = read_truth(output_dir)
    if original is None or work is None or truth is None or truth.meta["sha256"] != meta["sha256"]:
        raise ValueError("Missing material root or inconsistent truth")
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
    nearest = cKDTree(work.cell_xyz).query(mesh.cell_xyz)[1]
    for cell, index in zip(mesh.cells, nearest, strict=True):
        source = work.cells[index]
        cell.elevation = source.elevation
        cell.sediment_thickness_m = source.sediment_thickness_m
        cell.landform = source.landform
        cell.trench_axis_elevation_m = source.trench_axis_elevation_m
        cell.ice_thickness_m = source.ice_thickness_m
    if result.island_catalog is not None:
        _project_islands(mesh, result.island_catalog)
    previous = compute_land_mask(mesh.cells, config.sea_level_offset_m)
    stats = sample_truth_to_mesh(mesh, truth, sea_level_m=config.sea_level_offset_m)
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
    meta["derived"]["mesh"] = truth_mesh_sha256(mesh)
    meta["coast"] = coast_report(mesh, stats, previous_land=previous).as_dict()
    PlanetLayout.for_planet(output_dir).path("truth_json", for_write=True).write_text(
        json.dumps(meta, indent=2), encoding="utf-8"
    )
