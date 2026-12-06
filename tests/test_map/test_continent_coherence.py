"""Tests for the continent–plate coherence pass."""

from __future__ import annotations

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_generator import (
    _cohere_plates_to_continents,
    _protect_thick_crust_cores,
)


def test_large_continent_is_welded_to_dominant_plate():
    mesh = generate_cvt_mesh(
        TerrainPipelineConfig(num_nodes=1000, seed=7, lloyd_iterations=2)
    )
    cell_map: dict[int, str] = {}
    for cell in mesh.cells:
        cell.plate_id = "a" if cell.lon < 0.0 else "b"
        cell.crust_type = "continental" if abs(cell.lat) < 45.0 else "oceanic"
        cell_map[cell.id] = cell.plate_id

    land_ids = [c.id for c in mesh.cells if c.crust_type == "continental"]
    assert len({cell_map[c] for c in land_ids}) == 2

    updated, groups, changed = _cohere_plates_to_continents(mesh, cell_map, 0.01)
    assert groups == 1
    assert changed > 0
    assert len({updated[c] for c in land_ids}) == 1


def test_small_fragment_is_not_welded():
    mesh = generate_cvt_mesh(
        TerrainPipelineConfig(num_nodes=400, seed=7, lloyd_iterations=2)
    )
    cell_map: dict[int, str] = {}
    for cell in mesh.cells:
        cell.plate_id = "a" if cell.lon < 0.0 else "b"
        cell.crust_type = "continental" if cell.id == 0 else "oceanic"
        cell_map[cell.id] = cell.plate_id

    updated, groups, changed = _cohere_plates_to_continents(mesh, cell_map, 0.01)
    assert groups == 0
    assert changed == 0
    assert updated == cell_map


def test_thick_core_is_not_cut_by_plate_boundary():
    mesh = generate_cvt_mesh(
        TerrainPipelineConfig(num_nodes=1000, seed=7, lloyd_iterations=2)
    )
    cell_map: dict[int, str] = {}
    core_ids: set[int] = set()
    for cell in mesh.cells:
        cell.crust_type = "continental"
        cell.crust_thickness_km = 35.0 if abs(cell.lat) < 30.0 else 20.0
        cell.plate_id = "a" if cell.lon < 0.0 else "b"
        cell_map[cell.id] = cell.plate_id
        if cell.crust_thickness_km >= 30.0:
            core_ids.add(cell.id)

    assert len({cell_map[cid] for cid in core_ids}) == 2
    updated, groups, changed = _protect_thick_crust_cores(mesh, cell_map, 30.0)
    assert groups >= 1
    assert changed > 0
    assert len({updated[cid] for cid in core_ids}) == 1


def test_continent_coherence_keeps_three_plates():
    mesh = generate_cvt_mesh(
        TerrainPipelineConfig(num_nodes=1000, seed=7, lloyd_iterations=2)
    )
    cell_map: dict[int, str] = {}
    for cell in mesh.cells:
        cell.crust_type = "continental"
        if cell.lon < -60.0:
            pid = "a"
        elif cell.lon < 60.0:
            pid = "b"
        else:
            pid = "c"
        cell.plate_id = pid
        cell_map[cell.id] = pid

    updated, groups, changed = _cohere_plates_to_continents(
        mesh,
        cell_map,
        0.01,
        max_plates_per_group=3,
        min_plate_share_fraction=0.10,
    )
    assert groups == 1
    assert changed == 0
    assert len(set(updated.values())) == 3
