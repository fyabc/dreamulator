"""Tests for the plate-boundary segment / junction graph."""

from __future__ import annotations

import numpy as np
import pytest

from dreamulator.map.boundary_network import extract_boundary_network, trace_boundary_paths
from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig


def _mesh(num_nodes: int = 600):
    return generate_cvt_mesh(TerrainPipelineConfig(num_nodes=num_nodes, seed=7, lloyd_iterations=2))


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


def test_contact_loops_do_not_jump_between_isolated_cells():
    mesh = _mesh()
    islands = {0, mesh.num_cells - 1}
    owners = {cell.id: "a" if cell.id in islands else "b" for cell in mesh.cells}
    paths = trace_boundary_paths(mesh, owners, radius_km=1.0)
    assert len(paths) == 2
    assert {path.cells[0][0] for path in paths} == islands
    for path in paths:
        assert path.plates == ("a", "b")
        assert path.vertices[0] == path.vertices[-1]
        assert len(set(path.vertices)) == len(path.cells) == len(path.lengths_km)
        assert set(path.vertices) == set(mesh.regions[path.cells[0][0]])
        points = np.asarray(mesh.vertices)[list(path.vertices)]
        angles = np.arccos(np.sum(points[1:] * points[:-1], axis=1))
        np.testing.assert_allclose(path.lengths_km, angles, atol=1e-12)
    reverse = dict(reversed(list(owners.items())))
    assert trace_boundary_paths(mesh, reverse, radius_km=1.0) == paths
    doubled = trace_boundary_paths(mesh, owners, radius_km=2.0)
    for original, scaled in zip(paths, doubled, strict=True):
        assert original.vertices == scaled.vertices
        np.testing.assert_array_equal(np.asarray(original.lengths_km) * 2, scaled.lengths_km)


def test_contact_paths_stop_at_junction_and_missing_neighbor():
    mesh = _mesh()
    vertex = mesh.regions[0][0]
    ids = [cid for cid, region in enumerate(mesh.regions) if vertex in region]
    owners = dict(zip(ids, ("c", "a", "b"), strict=True))
    paths = trace_boundary_paths(mesh, owners, radius_km=6371.0)
    assert {path.plates for path in paths} == {("a", "b"), ("b", "c"), ("a", "c")}
    assert len(paths) == 3
    for path in paths:
        assert vertex in path.vertices and len(path.cells) == 1
        left, right = path.cells[0]
        assert (owners[left], owners[right]) == path.plates
        assert set(path.vertices) == set(mesh.regions[left]).intersection(mesh.regions[right])
    del owners[ids[0]]
    assert len(trace_boundary_paths(mesh, owners, radius_km=6371.0)) == 1
    assert trace_boundary_paths(mesh, {}, radius_km=6371.0) == []
    with pytest.raises(ValueError, match="radius_km"):
        trace_boundary_paths(mesh, owners, radius_km=0.0)
    mesh.vertices[vertex] = [0.0, 0.0, 0.0]
    with pytest.raises(ValueError, match="coordinates"):
        trace_boundary_paths(mesh, owners, radius_km=6371.0)
    mesh.regions = []
    with pytest.raises(ValueError, match="Voronoi"):
        trace_boundary_paths(mesh, owners, radius_km=6371.0)
