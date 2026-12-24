"""Tests for derived continent blocks and margin classes."""

from __future__ import annotations

import numpy as np
import pytest

from dreamulator.map.continent_framework import (
    MARGIN_ACTIVE,
    MARGIN_PASSIVE,
    build_continent_framework,
)
from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig


def _mesh(num_nodes: int = 3000):
    cfg = TerrainPipelineConfig(num_nodes=num_nodes, seed=11, lloyd_iterations=2)
    return generate_cvt_mesh(cfg)


def test_framework_finds_continents_and_margin_classes():
    mesh = _mesh()
    for cell in mesh.cells:
        cell.crust_type = "continental" if cell.lat > 0.0 else "oceanic"
        cell.boundary_type = "divergent"
    # An active margin strip near lon 0, crossing the equator coast.
    for cell in mesh.cells:
        if abs(cell.lon) < 15.0:
            cell.boundary_type = "convergent"

    fw = build_continent_framework(mesh, radius_km=6371.0, active_margin_km=500.0)
    assert fw.continents, "expected at least one major continent"
    assert len(fw.continents) == 1
    assert fw.continent_id[0] >= 0
    assert (fw.margin_code == MARGIN_ACTIVE).any()
    assert (fw.margin_code == MARGIN_PASSIVE).any()
    total = np.sum([c.passive_margin_cells + c.active_margin_cells for c in fw.continents])
    assert total > 0


def test_framework_is_independent_of_plate_ids():
    mesh = _mesh()
    for i, cell in enumerate(mesh.cells):
        cell.crust_type = "continental" if cell.lat > 0.0 else "oceanic"
        cell.boundary_type = "divergent"
        cell.plate_id = f"p{i % 7}"
    fw = build_continent_framework(mesh, radius_km=6371.0)
    ids = {cell.plate_id for cell in mesh.cells}
    assert len(ids) == 7
    # Continent entities are defined by crust connectivity, not by plate id.
    assert len(fw.continents) == 1


def test_material_cores_are_independent_of_emergence_and_distance():
    mesh = _mesh()
    for cell in mesh.cells:
        cell.crust_type = "continental" if cell.lat > 0 else "oceanic"
    latitude = np.array([cell.lat for cell in mesh.cells])
    land = latitude > 12
    inherited = (latitude > 0) & (latitude <= 25)
    proxy = build_continent_framework(mesh, radius_km=6371, land_mask=land)
    result = build_continent_framework(mesh, radius_km=6371, land_mask=land, craton_mask=inherited)
    assert np.any(inherited & ~land)
    assert np.any(proxy.craton_code != inherited)
    np.testing.assert_array_equal(result.continent_id, proxy.continent_id)
    np.testing.assert_array_equal(result.margin_code, proxy.margin_code)
    np.testing.assert_array_equal(result.craton_code, inherited)
    assert result.continents[0].craton_cells == np.count_nonzero(inherited & land)
    inherited[:] = False
    assert result.craton_code.any()
    empty = build_continent_framework(mesh, radius_km=6371, craton_mask=inherited)
    assert not empty.craton_code.any()


def test_material_cores_require_valid_cell_flags():
    mesh = _mesh()
    for invalid in (np.zeros(mesh.num_cells), np.zeros((mesh.num_cells, 1), dtype=bool)):
        with pytest.raises(ValueError, match="one boolean"):
            build_continent_framework(mesh, radius_km=6371, craton_mask=invalid)
    with pytest.raises(ValueError, match="continental crust"):
        build_continent_framework(mesh, radius_km=6371, craton_mask=np.ones(mesh.num_cells, bool))
