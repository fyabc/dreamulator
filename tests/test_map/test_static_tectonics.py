"""Static (present-day) tectonic solution and multi-seed plate shapes."""

from __future__ import annotations

import numpy as np

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_generator import generate_plates
from dreamulator.map.tectonic_simulator import run_tectonic_evolution


def _cfg(**overrides):
    base = dict(num_nodes=4000, seed=13, lloyd_iterations=2, num_plates=8)
    base.update(overrides)
    return TerrainPipelineConfig(**base)


def test_multi_seed_plates_keep_plate_count_and_cover_all_cells():
    cfg = _cfg(plate_subseeds=3)
    mesh = generate_cvt_mesh(cfg)
    plates, cell_map = generate_plates(mesh, cfg)
    assert len(plates) == 8
    assert len(cell_map) == mesh.num_cells
    assert set(cell_map.values()) == {p.id for p in plates}


def test_static_solution_sets_effective_convergence():
    cfg = _cfg(tectonic_algorithm="static", static_relief_duration_my=30.0)
    mesh = generate_cvt_mesh(cfg)
    plates, _ = generate_plates(mesh, cfg)
    out_plates, cell_map = run_tectonic_evolution(mesh, plates, cfg)
    assert len(out_plates) == len(plates)
    assert len(cell_map) == mesh.num_cells
    conv = np.array([c.cumulative_convergence_km for c in mesh.cells])
    div = np.array([c.cumulative_divergence_km for c in mesh.cells])
    assert (conv >= 0.0).all() and (div >= 0.0).all()
    assert conv.max() > 0.0
