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


def test_straight_contact_endpoints_stay_on_the_chord_under_rotation():
    from types import SimpleNamespace

    from scipy.spatial.transform import Rotation

    from dreamulator.map.models import EulerPole, TectonicPlate
    from dreamulator.map.tectonic_simulator import _shape_boundary_segments

    pole = EulerPole(x=0, y=1, z=0, omega_rad_yr=0)
    plates = [TectonicPlate(id=name, name=name, euler_pole=pole) for name in ("first", "last")]
    mapping = dict.fromkeys(range(9), "first")
    mapping[9] = "last"
    along = np.linspace(-0.3, 0.3, 9)
    across = np.array([0, 1, -1, 1, -1, 1, -1, 1, 0]) * 0.01
    row = np.column_stack((np.cos(along), np.sin(along), across))
    points = np.vstack((row, [1, 0, 0.1]))
    points /= np.linalg.norm(points, axis=1, keepdims=True)
    for rotation in Rotation.random(12, random_state=42):
        cells = []
        for index, (east, north, up) in enumerate(rotation.apply(points)):
            neighbors = [other for other in range(9) if abs(other - index) == 1] + [9]
            cells.append(SimpleNamespace(x=east, y=north, z=up, neighbors=neighbors))
        cells[-1].neighbors = list(range(9))
        mesh = SimpleNamespace(num_cells=len(cells), cells=cells)
        result = _shape_boundary_segments(
            mesh, mapping, plates, 6371.0, rng=np.random.default_rng(42), wobble_km=0
        )
        assert result[0] == result[8] == "first"
        assert {index for index in range(9) if result[index] == "last"} == {1, 3, 5, 7}


@pytest.mark.parametrize("remove_late", [False, True])
def test_dissolved_plate_cannot_inherit_a_reused_id(monkeypatch, remove_late):
    from dreamulator.map import plate_generator, tectonic_simulator

    cfg = _cfg(tectonic_mode="quick", plate_micro_restore=False, plate_micro_min_aspect=2.0)
    mesh = generate_cvt_mesh(cfg)
    plates, _ = generate_plates(mesh, cfg)
    survivor = plates[-1]
    expected = survivor.euler_pole.model_copy()

    def collapse(grid, mapping):
        return dict.fromkeys(mapping, survivor.id)

    def merge_round(grid, mapping, aspect):
        return (collapse(grid, mapping), len(plates) - 1) if remove_late else (mapping, 0)

    if not remove_late:
        monkeypatch.setattr(tectonic_simulator, "_remove_plate_necks", collapse)
    monkeypatch.setattr(plate_generator, "_merge_round_microplates", merge_round)
    final, owners = run_tectonic_evolution(mesh, plates, cfg)
    assert len(final) == 1
    assert final[0].id == "plate_000"
    assert final[0].euler_pole == expected
    assert final[0].cell_ids == list(range(mesh.num_cells))
    assert set(owners.values()) == {final[0].id}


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


def test_motion_records_must_be_unambiguous():
    from dreamulator.map.tectonic_simulator import occupied_plates

    cfg = _cfg()
    plates, _ = generate_plates(generate_cvt_mesh(cfg), cfg)
    active = {plate.id for plate in plates}
    for invalid in (plates[:-1], [*plates, plates[0]], [*plates[:-1], plates[0]]):
        with pytest.raises(ValueError, match="motion record"):
            occupied_plates(invalid, active)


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
