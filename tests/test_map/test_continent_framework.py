"""Tests for derived continent blocks and margin classes."""

from __future__ import annotations

import numpy as np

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
