"""Tests for the plate-boundary segment / junction graph."""

from __future__ import annotations

from dreamulator.map.boundary_network import extract_boundary_network
from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig


def _mesh(num_nodes: int = 600):
    return generate_cvt_mesh(
        TerrainPipelineConfig(num_nodes=num_nodes, seed=7, lloyd_iterations=2)
    )


def test_two_plate_mosaic_has_one_pair_segment():
    mesh = _mesh()
    cmap = {c.id: ("a" if c.lon < 0.0 else "b") for c in mesh.cells}
    network = extract_boundary_network(mesh, cmap)
    assert network.pair_count == 1
    assert len(network.segments) >= 1
    assert network.junction_cells == 0
    assert network.longest_segment_km > 0.0
    assert network.total_length_km >= network.longest_segment_km


def test_three_plate_mosaic_has_junctions():
    mesh = _mesh()
    cmap = {}
    for cell in mesh.cells:
        if cell.lon < -45.0:
            cmap[cell.id] = "a"
        elif cell.lon < 45.0:
            cmap[cell.id] = "b"
        else:
            cmap[cell.id] = "c"
    network = extract_boundary_network(mesh, cmap)
    assert network.pair_count >= 2
    assert len(network.segments) >= 2
    assert network.junction_cells >= 1


def test_empty_map_is_safe():
    mesh = _mesh()
    network = extract_boundary_network(mesh, {})
    assert network.pair_count == 0
    assert network.segments == []
    assert network.longest_segment_km == 0.0
