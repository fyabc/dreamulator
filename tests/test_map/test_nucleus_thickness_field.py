"""Tests for the P1 nucleated continental-crust thickness field."""

from __future__ import annotations

import numpy as np

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_generator import (
    _select_continent_seeds,
    assign_crust_types,
    continent_seed_indices,
    generate_plates,
)
from dreamulator.map.tectonics_metrics import measure_crust


def _mesh(num_nodes: int = 2500):
    return generate_cvt_mesh(TerrainPipelineConfig(num_nodes=num_nodes, seed=7, lloyd_iterations=2))


def _assign(mesh, *, coast_detail: float = 0.0):
    assign_crust_types(
        mesh,
        {},
        np.random.default_rng(3),
        continental_fraction_min=0.28,
        continental_fraction_max=0.36,
        lat_bias=0.33,
        crust_noise_freq_scale=6.0,
        continent_seeding_enabled=True,
        continent_count=6,
        continent_size_variety=0.4,
        continent_seed_weight=0.6,
        continent_coast_warp=0.12,
        continent_coast_warp_freq=16.0,
        coast_detail_amplitude=coast_detail,
        coast_detail_scale_km=150.0,
        thickness_field=True,
    )


def test_thickness_field_fills_target_fraction_and_writes_thickness():
    mesh = _mesh()
    _assign(mesh)
    fraction = sum(c.crust_type == "continental" for c in mesh.cells) / mesh.num_cells
    assert 0.27 <= fraction <= 0.37
    for cell in mesh.cells:
        assert cell.crust_thickness_km is not None
        assert cell.crust_density_kg_m3 is not None
        if cell.crust_type == "continental":
            assert 15.0 <= cell.crust_thickness_km <= 38.0
        else:
            assert cell.crust_thickness_km == 7.0


def test_thickness_field_has_multiple_continent_components():
    mesh = _mesh()
    _assign(mesh)
    metrics = measure_crust(mesh)
    assert 2 <= metrics.component_count <= 12
    assert metrics.large_component_count >= 1
    assert 0.2 <= metrics.largest_component_share <= 0.8


def test_thickness_field_is_deterministic_for_the_same_rng():
    mesh_a = _mesh()
    mesh_b = _mesh()
    _assign(mesh_a)
    _assign(mesh_b)
    assert [c.crust_type for c in mesh_a.cells] == [c.crust_type for c in mesh_b.cells]
    assert [c.crust_thickness_km for c in mesh_a.cells] == [
        c.crust_thickness_km for c in mesh_b.cells
    ]


def test_coast_detail_changes_shape_without_changing_the_area_target():
    mesh_plain = _mesh()
    mesh_detail = _mesh()
    _assign(mesh_plain, coast_detail=0.0)
    _assign(mesh_detail, coast_detail=0.04)
    plain = [c.crust_type for c in mesh_plain.cells]
    detail = [c.crust_type for c in mesh_detail.cells]
    assert plain != detail
    fraction = sum(t == "continental" for t in detail) / len(detail)
    assert 0.27 <= fraction <= 0.37


def test_generate_plates_runs_the_nucleated_field_end_to_end():
    cfg = TerrainPipelineConfig(
        num_nodes=4000,
        seed=13,
        lloyd_iterations=2,
        num_plates=8,
        crust_thickness_field_enabled=True,
        crust_kinematic_inference=True,
        continent_count=5,
        continent_coast_warp=0.12,
        continent_coast_warp_freq=16.0,
        continent_coast_detail_amplitude=0.04,
    )
    mesh = generate_cvt_mesh(cfg)
    plates, cell_map = generate_plates(mesh, cfg)
    assert plates
    assert len(cell_map) == mesh.num_cells
    assert all(c.crust_thickness_km is not None for c in mesh.cells)
    metrics = measure_crust(mesh)
    assert metrics.continental_area_fraction > 0.2
    assert metrics.component_count >= 2


def test_random_sampling_enforces_spacing_and_cluster_caps():
    mesh = _mesh(4000)
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz /= np.linalg.norm(xyz, axis=1, keepdims=True)
    sampling = {
        "random": {
            "min_separation_deg": 50.0,
            "cluster_radius_deg": 60.0,
            "max_cluster_seeds": 2,
        }
    }
    seeds = _select_continent_seeds(
        mesh,
        np.random.default_rng(11),
        6,
        strategy="random",
        farthest_jitter=0.0,
        sampling=sampling,
    )
    assert len(seeds) == 6
    assert seeds == continent_seed_indices(
        xyz,
        np.random.default_rng(11),
        6,
        strategy="random",
        farthest_jitter=0.0,
        sampling=sampling,
    )
    min_dot = np.cos(np.radians(50.0))
    cluster_dot = np.cos(np.radians(60.0))
    for i, a in enumerate(seeds):
        assert sum(float(xyz[a] @ xyz[b]) >= cluster_dot for b in seeds) <= 2
        for b in seeds[i + 1 :]:
            assert float(xyz[a] @ xyz[b]) <= min_dot
