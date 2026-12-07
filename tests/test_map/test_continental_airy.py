"""Continental Airy anomaly: thickness/density response and craton damping."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
import pytest

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.terrain_synthesizer import (
    _continental_airy_anomaly,
    _tectonic_thickness_km,
)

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


def _polar_cap_mesh() -> tuple[CVTMesh, np.ndarray]:
    cfg = TerrainPipelineConfig(num_nodes=3000, seed=11, lloyd_iterations=1, radius_km=1500.0)
    m = generate_cvt_mesh(cfg)
    lat = np.array([c.lat for c in m.cells])
    for cell, la in zip(m.cells, lat, strict=True):
        cell.crust_type = "continental" if la > 0.0 else "oceanic"
    return m, lat


def test_tectonic_thickness_is_flat_inland_and_thin_at_the_coast() -> None:
    config = _config(
        tectonic_base_thickness_km=32.0,
        tectonic_margin_thickness_km=18.0,
        tectonic_margin_width_km=300.0,
    )
    m, lat = _polar_cap_mesh()
    thick = _tectonic_thickness_km(m, config)
    continental = np.array([c.crust_type == "continental" for c in m.cells])
    # Coast cells start half a cell spacing from the ocean seed.
    assert thick[continental].min() == pytest.approx(18.0, abs=2.0)
    assert thick[continental].max() == pytest.approx(32.0, abs=0.5)
    # The pole is far from the ocean; coast-adjacent land is thinned.
    pole = continental & (lat > 85.0)
    coastal_land = [
        i
        for i in np.flatnonzero(continental)
        if any(not continental[j] for j in m.cells[i].neighbors)
    ]
    assert np.all(thick[pole] > 31.0)
    assert np.all(thick[coastal_land] < 28.0)
    assert np.median(thick[coastal_land]) < 24.0
    assert np.all(thick[~continental] == 0.0)


def test_tectonic_thickness_without_ocean_is_the_base() -> None:
    config = _config(tectonic_base_thickness_km=30.0, tectonic_margin_thickness_km=15.0)
    m, _lat = _polar_cap_mesh()
    for cell in m.cells:
        cell.crust_type = "continental"
    thick = _tectonic_thickness_km(m, config)
    np.testing.assert_allclose(thick, 30.0)
