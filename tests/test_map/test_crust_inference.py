"""Crust inference from plate kinematics."""

from __future__ import annotations

import numpy as np

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_generator import (
    generate_plates,
    infer_crust_kinematics,
)


def _cfg(**overrides):
    base = dict(
        num_nodes=4000,
        seed=19,
        lloyd_iterations=2,
        num_plates=10,
        continental_fraction_min=0.28,
        continental_fraction_max=0.36,
        continent_seeding_enabled=True,
        continent_count=3,
        crust_kinematic_inference=True,
    )
    base.update(overrides)
    return TerrainPipelineConfig(**base)


def test_inference_keeps_target_fraction_and_covers_all_cells():
    cfg = _cfg()
    mesh = generate_cvt_mesh(cfg)
    plates, cell_map = generate_plates(mesh, cfg)
    assert len(cell_map) == mesh.num_cells
    types = {cell.crust_type for cell in mesh.cells}
    assert types == {"continental", "oceanic"}
    fraction = sum(c.crust_type == "continental" for c in mesh.cells) / mesh.num_cells
    assert 0.26 <= fraction <= 0.38
    assert len(plates) == cfg.num_plates


def test_inference_is_deterministic_for_the_same_config():
    cfg = _cfg()
    mesh_a = generate_cvt_mesh(cfg)
    generate_plates(mesh_a, cfg)
    mesh_b = generate_cvt_mesh(cfg)
    generate_plates(mesh_b, cfg)
    assert [c.crust_type for c in mesh_a.cells] == [c.crust_type for c in mesh_b.cells]


def test_fast_plates_carry_less_continental_crust():
    """The closure must order continental fraction against plate speed."""
    cfg = _cfg()
    mesh = generate_cvt_mesh(cfg)
    plates, cell_map = generate_plates(mesh, cfg)
    kin = infer_crust_kinematics(mesh, cell_map, cfg, np.random.default_rng(cfg.seed + 5100))
    speeds = np.array([np.linalg.norm(kin.omega_fit[p.id]) for p in plates], dtype=np.float64)
    fractions = np.array([kin.plate_fractions[p.id] for p in plates], dtype=np.float64)
    order = np.argsort(speeds)
    n = len(order)
    slow = fractions[order[: max(1, n // 3)]].mean()
    fast = fractions[order[-max(1, n // 3) :]].mean()
    assert slow > fast


def test_disabled_inference_keeps_the_legacy_path_deterministic():
    cfg = _cfg(crust_kinematic_inference=False)
    mesh_a = generate_cvt_mesh(cfg)
    generate_plates(mesh_a, cfg)
    mesh_b = generate_cvt_mesh(cfg)
    generate_plates(mesh_b, cfg)
    assert [c.crust_type for c in mesh_a.cells] == [c.crust_type for c in mesh_b.cells]
    fraction = sum(c.crust_type == "continental" for c in mesh_a.cells) / mesh_a.num_cells
    assert 0.26 <= fraction <= 0.38
