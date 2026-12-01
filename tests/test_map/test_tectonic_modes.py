"""Quick/evolving tectonic modes and multi-seed plate shapes."""

from __future__ import annotations

import numpy as np
import pytest

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_generator import generate_plates
from dreamulator.map.tectonic_simulator import run_tectonic_evolution


def _cfg(**overrides):
    base = dict(num_nodes=4000, seed=13, lloyd_iterations=2, num_plates=8)
    base.update(overrides)
    return TerrainPipelineConfig(**base)


def _run(cfg):
    mesh = generate_cvt_mesh(cfg)
    plates, _ = generate_plates(mesh, cfg)
    return mesh, plates, run_tectonic_evolution(mesh, plates, cfg)


def test_multi_seed_plates_keep_plate_count_and_cover_all_cells():
    cfg = _cfg(plate_subseeds=3)
    mesh = generate_cvt_mesh(cfg)
    plates, cell_map = generate_plates(mesh, cfg)
    assert len(plates) == 8
    assert len(cell_map) == mesh.num_cells
    assert set(cell_map.values()) == {p.id for p in plates}


def test_quick_mode_is_present_day_snapshot():
    """Quick stops at t = 0: the shaped partition survives, no history builds."""
    cfg = _cfg(tectonic_mode="quick", tectonic_duration_my=30.0)
    mesh, plates, (out_plates, cell_map) = _run(cfg)
    assert len(out_plates) == len(plates)
    assert len(cell_map) == mesh.num_cells
    conv = np.array([c.cumulative_convergence_km for c in mesh.cells])
    div = np.array([c.cumulative_divergence_km for c in mesh.cells])
    assert (conv >= 0.0).all() and (div >= 0.0).all()
    assert conv.max() == 0.0 and div.max() == 0.0


def test_static_algorithm_alias_selects_quick_mode():
    """The pre-unification `static` algorithm keeps working as quick mode."""
    cfg = _cfg(tectonic_algorithm="static")
    mesh, _plates, (_out_plates, cell_map) = _run(cfg)
    assert len(cell_map) == mesh.num_cells
    assert all(c.cumulative_convergence_km == 0.0 for c in mesh.cells)


def test_evolving_snapshot_accumulates_convergence():
    """Evolving to a snapshot time runs the same path but accumulates history."""
    cfg = _cfg(
        tectonic_mode="evolving",
        tectonic_duration_my=30.0,
        tectonic_output_time_my=5.0,
    )
    mesh, _plates, (_out_plates, cell_map) = _run(cfg)
    assert len(cell_map) == mesh.num_cells
    conv = np.array([c.cumulative_convergence_km for c in mesh.cells])
    div = np.array([c.cumulative_divergence_km for c in mesh.cells])
    assert conv.max() > 0.0 or div.max() > 0.0


def test_unknown_tectonic_mode_raises():
    cfg = _cfg(tectonic_mode="turbo")
    mesh = generate_cvt_mesh(cfg)
    plates, _ = generate_plates(mesh, cfg)
    with pytest.raises(ValueError, match="tectonic mode"):
        run_tectonic_evolution(mesh, plates, cfg)
