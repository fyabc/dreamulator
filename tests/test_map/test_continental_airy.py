"""Continental Airy anomaly: thickness/density response and craton damping."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
import pytest

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.terrain_synthesizer import _continental_airy_anomaly

if TYPE_CHECKING:
    from dreamulator.map.models import CVTMesh


@pytest.fixture(scope="module")
def mesh() -> CVTMesh:
    cfg = TerrainPipelineConfig(num_nodes=3000, seed=7, lloyd_iterations=1, radius_km=1500.0)
    m = generate_cvt_mesh(cfg)
    lat = np.array([c.lat for c in m.cells])
    for cell, la in zip(m.cells, lat, strict=True):
        # A latitude ramp gives every thickness in a narrow, deterministic band.
        cell.crust_type = "continental" if la > -60.0 else "oceanic"
        cell.crust_thickness_km = 18.0 + 0.2 * (la + 90.0)
        cell.crust_density_kg_m3 = 2800.0
    return m


def _config(**overrides) -> TerrainPipelineConfig:
    base = {
        "num_nodes": 3000,
        "seed": 7,
        "lloyd_iterations": 1,
        "radius_km": 1500.0,
        "continental_airy_enabled": True,
        "continental_airy_gain": 1.0,
        "continental_airy_craton_damping": 1.0,
    }
    base.update(overrides)
    return TerrainPipelineConfig(**base)


def test_anomaly_is_the_area_weighted_density_contrast(mesh: CVTMesh) -> None:
    config = _config()
    anomaly = _continental_airy_anomaly(mesh, config)
    ids = [i for i, c in enumerate(mesh.cells) if c.crust_type == "continental"]
    thickness = np.array([mesh.cells[i].crust_thickness_km for i in ids])
    area = np.array([mesh.cells[i].area_km2 for i in ids])
    reference = float(np.average(thickness, weights=area))
    expected = (3300.0 - 2800.0) / 3300.0 * (thickness - reference) * 1000.0
    np.testing.assert_allclose(anomaly[ids], expected, atol=1e-9)
    ocean = [i for i, c in enumerate(mesh.cells) if c.crust_type == "oceanic"]
    assert np.all(anomaly[ocean] == 0.0)


def test_craton_damping_scales_only_core_cells(mesh: CVTMesh) -> None:
    config = _config(continental_airy_craton_damping=0.5)
    full = _continental_airy_anomaly(mesh, config)
    core = np.zeros(mesh.num_cells, dtype=bool)
    core[::3] = True
    damped = _continental_airy_anomaly(mesh, config, core)
    np.testing.assert_allclose(damped[core], 0.5 * full[core])
    np.testing.assert_allclose(damped[~core], full[~core])


def test_zero_damping_keeps_craton_interiors_at_the_base(mesh: CVTMesh) -> None:
    config = _config(continental_airy_craton_damping=0.0)
    core = np.array([c.crust_type == "continental" for c in mesh.cells])
    anomaly = _continental_airy_anomaly(mesh, config, core)
    assert np.all(anomaly[core] == 0.0)


def test_disabled_airy_is_zero(mesh: CVTMesh) -> None:
    config = _config(continental_airy_enabled=False)
    assert np.all(_continental_airy_anomaly(mesh, config) == 0.0)
