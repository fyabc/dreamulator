"""Closed below-sea basin fill: fill to spill, leave only a small lake area."""

from __future__ import annotations

import numpy as np
import pytest

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.terrain_synthesizer import _fill_closed_water_basins


def _basin_mesh() -> tuple:
    cfg = TerrainPipelineConfig(num_nodes=3000, seed=3, lloyd_iterations=1, radius_km=1500.0)
    mesh = generate_cvt_mesh(cfg)
    xyz = mesh.cell_xyz / np.linalg.norm(mesh.cell_xyz, axis=1, keepdims=True)
    north = xyz[:, 1]
    elevation = np.full(mesh.num_cells, -4000.0)  # global ocean south of 60°
    elevation[north > np.cos(np.radians(60.0))] = 100.0
    rim = (north <= np.cos(np.radians(20.0))) & (north > np.cos(np.radians(40.0)))
    elevation[rim] = 400.0
    basin = north > np.cos(np.radians(20.0))
    elevation[basin] = -200.0
    return cfg, mesh, elevation, basin, rim


def test_closed_basin_is_filled_to_spill_with_a_small_lake() -> None:
    cfg, mesh, elevation, basin, rim = _basin_mesh()
    before = elevation.copy()
    out = _fill_closed_water_basins(mesh, elevation, 0.0, cfg)

    spill = float(np.min(before[rim]))
    assert spill == pytest.approx(400.0)
    lake = np.array([c.is_lake for c in mesh.cells])
    filled = basin & ~lake
    assert filled.sum() > 0 and lake.sum() > 0
    np.testing.assert_allclose(out[filled], spill, atol=1e-6)
    np.testing.assert_allclose(out[lake], spill - cfg.lake_depth_m, atol=1e-6)
    # Only the configured area fraction of the basin stays under water.
    assert lake.sum() == pytest.approx(cfg.closed_basin_lake_fraction * basin.sum(), abs=1)
    # The global ocean is not part of the closed basin and stays untouched.
    ocean = ~basin & ~rim & (before < 0.0)
    np.testing.assert_array_equal(out[ocean], before[ocean])


def test_open_ocean_without_closed_basins_is_a_noop() -> None:
    cfg, mesh, _elevation, _basin, _rim = _basin_mesh()
    # One below-sea component with no rim is the global ocean.
    flat = np.full(mesh.num_cells, -2000.0)
    flat[0] = 500.0
    before = flat.copy()
    out = _fill_closed_water_basins(mesh, flat, 0.0, cfg)
    np.testing.assert_array_equal(out, before)
    assert not any(c.is_lake for c in mesh.cells)
