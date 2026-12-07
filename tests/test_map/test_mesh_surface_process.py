"""Mass-conserving hillslope diffusion on the CVT mesh."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
import pytest

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.mesh_surface_process import (
    EARTH_GRAVITY_M_S2,
    gravity_scaled_diffusivity,
    hillslope_diffusion,
)
from dreamulator.map.pipeline_types import TerrainPipelineConfig

if TYPE_CHECKING:
    from dreamulator.map.models import CVTMesh


@pytest.fixture(scope="module")
def mesh() -> CVTMesh:
    cfg = TerrainPipelineConfig(num_nodes=3000, seed=7, lloyd_iterations=2, radius_km=1500.0)
    return generate_cvt_mesh(cfg)


def _areas(mesh: CVTMesh) -> np.ndarray:
    return np.array([c.area_km2 for c in mesh.cells], dtype=np.float64) * 1e6


def test_zero_time_and_zero_diffusivity_are_noops(mesh: CVTMesh) -> None:
    rng = np.random.default_rng(0)
    elevation = rng.normal(500.0, 300.0, mesh.num_cells)
    for elapsed, diffusivity in ((0.0, 300.0), (10.0, 0.0)):
        result, budget, supply = hillslope_diffusion(
            mesh,
            elevation,
            radius_km=1500.0,
            diffusivity_m2_yr=diffusivity,
            elapsed_myr=elapsed,
            sea_level_m=0.0,
        )
        assert np.array_equal(result, elevation)
        assert not np.any(supply)
        assert budget.exported_volume_m3 == 0.0
        assert budget.residual_m3 == 0.0


def test_closed_system_peak_relaxes_and_conserves(mesh: CVTMesh) -> None:
    elevation = np.zeros(mesh.num_cells)
    elevation[0] = 1000.0
    sea_level = -1000.0  # every cell is land; no sea boundary to lose mass to
    result, budget, supply = hillslope_diffusion(
        mesh,
        elevation,
        radius_km=1500.0,
        diffusivity_m2_yr=300.0,
        elapsed_myr=10.0,
        sea_level_m=sea_level,
    )
    areas = _areas(mesh)
    initial = float(np.sum(areas * elevation))
    final = float(np.sum(areas * result))
    assert result[0] < elevation[0]
    assert all(result[j] > 0.0 for j in mesh.cells[0].neighbors)
    assert final == pytest.approx(initial, rel=1e-10)
    assert not np.any(supply)
    assert budget.exported_volume_m3 == pytest.approx(0.0, abs=1e-6)
    assert abs(budget.residual_m3) < 1e-6 * abs(initial)


def test_sea_cells_are_held_and_the_ledger_closes(mesh: CVTMesh) -> None:
    lat = np.array([c.lat for c in mesh.cells])
    elevation = np.where(lat > 0.0, 500.0, -4000.0)
    sea = elevation <= 0.0
    result, budget, supply = hillslope_diffusion(
        mesh,
        elevation,
        radius_km=1500.0,
        diffusivity_m2_yr=300.0,
        elapsed_myr=10.0,
        sea_level_m=0.0,
    )
    assert np.array_equal(result[sea], elevation[sea])
    assert not np.any(supply[~sea])
    assert supply.sum() == pytest.approx(budget.exported_volume_m3, rel=1e-12)
    assert budget.exported_volume_m3 > 0.0
    assert budget.land_cells == int(np.count_nonzero(~sea))
    assert budget.final_land_volume_m3 == pytest.approx(
        budget.initial_land_volume_m3 - budget.exported_volume_m3, rel=1e-9
    )
    assert abs(budget.residual_m3) < 1e-6 * abs(budget.initial_land_volume_m3)


def test_longer_time_relaxes_more(mesh: CVTMesh) -> None:
    elevation = np.zeros(mesh.num_cells)
    elevation[0] = 1000.0
    short, _, _ = hillslope_diffusion(
        mesh,
        elevation,
        radius_km=1500.0,
        diffusivity_m2_yr=300.0,
        elapsed_myr=2.0,
        sea_level_m=-1000.0,
    )
    long, _, _ = hillslope_diffusion(
        mesh,
        elevation,
        radius_km=1500.0,
        diffusivity_m2_yr=300.0,
        elapsed_myr=20.0,
        sea_level_m=-1000.0,
    )
    assert long[0] < short[0] < elevation[0]


def test_gravity_scales_diffusivity_linearly() -> None:
    double = gravity_scaled_diffusivity(300.0, 2.0 * EARTH_GRAVITY_M_S2)
    assert double == pytest.approx(600.0)
    with pytest.raises(ValueError):
        gravity_scaled_diffusivity(300.0, 0.0)
