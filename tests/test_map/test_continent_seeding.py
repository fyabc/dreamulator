"""Unit tests for the experimental global continent-seeding crust field."""

from __future__ import annotations

import numpy as np

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_generator import assign_crust_types


def _mesh(num_nodes: int = 2500):
    cfg = TerrainPipelineConfig(num_nodes=num_nodes, seed=7, lloyd_iterations=2)
    return generate_cvt_mesh(cfg)


def _assign(mesh, **kwargs) -> None:
    rng = np.random.default_rng(3)
    assign_crust_types(
        mesh,
        {},
        rng,
        continental_fraction_min=0.28,
        continental_fraction_max=0.36,
        lat_bias=0.33,
        crust_noise_freq_scale=6.0,
        **kwargs,
    )


def test_seeding_fills_target_fraction_and_types():
    mesh = _mesh()
    _assign(
        mesh,
        continent_seeding_enabled=True,
        continent_count=6,
        continent_size_variety=0.4,
        continent_seed_weight=0.6,
    )
    types = {cell.crust_type for cell in mesh.cells}
    assert types == {"continental", "oceanic"}
    fraction = sum(c.crust_type == "continental" for c in mesh.cells) / len(mesh.cells)
    assert 0.27 <= fraction <= 0.37


def test_seeding_without_seed_bias_runs():
    mesh = _mesh()
    _assign(
        mesh,
        continent_seeding_enabled=True,
        continent_count=0,
        continent_size_variety=0.4,
        continent_seed_weight=0.6,
    )
    fraction = sum(c.crust_type == "continental" for c in mesh.cells) / len(mesh.cells)
    assert 0.27 <= fraction <= 0.37


def test_coast_warp_changes_the_pattern_without_breaking_the_fraction():
    mesh_plain = _mesh()
    mesh_warped = _mesh()
    _assign(mesh_plain, continent_seeding_enabled=True, continent_coast_warp=0.0)
    _assign(mesh_warped, continent_seeding_enabled=True, continent_coast_warp=0.2)
    plain = [c.crust_type for c in mesh_plain.cells]
    warped = [c.crust_type for c in mesh_warped.cells]
    assert plain != warped
    fraction = sum(t == "continental" for t in warped) / len(warped)
    assert 0.27 <= fraction <= 0.37


def test_seeding_is_deterministic_for_the_same_rng():
    mesh_a = _mesh()
    mesh_b = _mesh()
    _assign(mesh_a, continent_seeding_enabled=True)
    _assign(mesh_b, continent_seeding_enabled=True)
    assert [c.crust_type for c in mesh_a.cells] == [c.crust_type for c in mesh_b.cells]
