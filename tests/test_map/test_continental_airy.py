"""Continental Airy anomaly: thickness/density response and craton damping."""

from __future__ import annotations

from types import SimpleNamespace
from typing import TYPE_CHECKING

import numpy as np
import pytest

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.terrain_synthesizer import (
    _airy_convergence_uplift,
    _airy_rift_subsidence,
    _continental_airy_anomaly,
    _convergence_thickening_km,
    _rift_root_from_valley,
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


def test_convergence_thickening_decays_and_caps() -> None:
    m, _lat = _polar_cap_mesh()
    source = int(np.flatnonzero([c.lat > 60.0 for c in m.cells])[0])
    contract = SimpleNamespace(retained_km={source: 1000.0})
    config = _config(
        tectonic_base_thickness_km=32.0,
        convergence_thickening_width_km=200.0,
        convergence_thickening_max_km=40.0,
    )
    thick = _convergence_thickening_km(m, config, contract)
    assert thick[source] == pytest.approx(40.0)  # capped
    positive = thick[thick > 0.0]
    assert positive.size > 1
    assert np.any((positive > 0.0) & (positive < 40.0))
    # Beyond three sigma (600 km) the root has died out.
    xyz = m.cell_xyz / np.linalg.norm(m.cell_xyz, axis=1, keepdims=True)
    far = np.arccos(np.clip(xyz @ xyz[source], -1.0, 1.0)) * 1500.0 > 700.0
    assert np.all(thick[far] == 0.0)


def test_convergence_airy_is_not_craton_damped() -> None:
    m, _lat = _polar_cap_mesh()
    config = _config(
        tectonic_base_thickness_km=32.0,
        continental_airy_craton_damping=0.0,
    )
    base_thickness = np.full(m.num_cells, 32.0)
    conv = np.full(m.num_cells, 10.0)
    core = np.ones(m.num_cells, dtype=bool)
    anomaly = _continental_airy_anomaly(
        m,
        config,
        core,
        thickness_km=base_thickness,
        convergence_thickness_km=conv,
    )
    continental = np.array([c.crust_type == "continental" for c in m.cells])
    expected = (3300.0 - 2800.0) / 3300.0 * 10.0 * 1000.0
    np.testing.assert_allclose(anomaly[continental], expected, atol=1e-6)
    uplift = _airy_convergence_uplift(m, conv, config)
    np.testing.assert_allclose(uplift[continental], anomaly[continental])


def test_rift_root_preserves_valley_volume_and_broadens() -> None:
    m, _lat = _polar_cap_mesh()
    source = int(np.flatnonzero([c.lat > 60.0 for c in m.cells])[0])
    m.cells[source].boundary_type = "divergent"
    direct = np.zeros(m.num_cells)
    direct[source] = -1000.0
    config = _config(rift_thinning_width_km=200.0)
    thin = _rift_root_from_valley(m, config, direct)
    assert thin[source] > 0.0
    # The root spreads beyond the single source cell.
    assert np.count_nonzero(thin) > 1
    contrast = (3300.0 - 2800.0) / 3300.0
    root = thin * contrast * 1000.0
    areas = np.array([c.area_km2 for c in m.cells])
    direct_volume = float(areas[source] * 1000.0)
    root_volume = float(np.sum(areas * root))
    assert root_volume == pytest.approx(direct_volume, rel=1e-9)


def test_rift_airy_lowers_the_base_and_is_not_damped() -> None:
    m, _lat = _polar_cap_mesh()
    config = _config(continental_airy_craton_damping=0.0)
    base_thickness = np.full(m.num_cells, 32.0)
    thin = np.full(m.num_cells, 5.0)
    core = np.ones(m.num_cells, dtype=bool)
    anomaly = _continental_airy_anomaly(
        m,
        config,
        core,
        thickness_km=base_thickness,
        rift_thinning_km=thin,
    )
    continental = np.array([c.crust_type == "continental" for c in m.cells])
    expected = -(3300.0 - 2800.0) / 3300.0 * 5.0 * 1000.0
    np.testing.assert_allclose(anomaly[continental], expected, atol=1e-6)
    subsidence = _airy_rift_subsidence(m, thin, config)
    np.testing.assert_allclose(subsidence[continental], -expected)
