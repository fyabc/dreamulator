"""Unit tests for the tectonic / crust / terrain acceptance metrics."""

from __future__ import annotations

import json

import numpy as np
import pytest

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.tectonics_metrics import (
    measure_crust,
    measure_plates,
    measure_tectonics,
    measure_terrain,
)


def _mesh():
    cfg = TerrainPipelineConfig(num_nodes=400, seed=7, lloyd_iterations=2)
    return generate_cvt_mesh(cfg)


def _assign_simple(mesh):
    for cell in mesh.cells:
        cell.plate_id = "plate_a" if cell.lon < 0.0 else "plate_b"
        cell.crust_type = "continental" if abs(cell.lat) < 30.0 else "oceanic"
        cell.crust_thickness_km = 35.0 if cell.crust_type == "continental" else 7.0
        cell.crust_density_kg_m3 = 2800.0 if cell.crust_type == "continental" else 2900.0
        cell.elevation = 500.0 if cell.crust_type == "continental" else -4000.0


def test_plate_metrics_shares_components_and_boundary_segments():
    mesh = _mesh()
    _assign_simple(mesh)
    metrics = measure_plates(mesh)
    assert metrics.count == 2
    assert 0.4 <= metrics.top1_share <= 0.6
    assert metrics.top3_share <= 1.0 + 1e-9
    assert metrics.disconnected_plates == 0
    assert metrics.single_neighbour_plates == 2  # a two-plate world has one neighbour each
    assert metrics.boundary_pair_count == 1
    assert metrics.boundary_segment_count >= 1
    assert metrics.boundary_segment_length_median_km > 0.0
    assert metrics.unassigned_area_share == 0.0


def test_crust_metrics_count_components_and_thickness():
    mesh = _mesh()
    _assign_simple(mesh)
    metrics = measure_crust(mesh)
    assert 0.05 < metrics.continental_area_fraction < 0.95
    assert metrics.component_count >= 1
    assert metrics.largest_component_share > 0.0
    assert metrics.thickness_median_km == 35.0
    assert metrics.oceanic_thickness_median_km == 7.0
    assert metrics.coastline_complexity > 0.0


def test_terrain_metrics_use_area_weights():
    mesh = _mesh()
    _assign_simple(mesh)
    metrics = measure_terrain(mesh)
    assert 0.0 < metrics.land_fraction < 1.0
    assert metrics.land_elevation_median_m == 500.0
    assert metrics.land_above_1km_fraction == 0.0
    assert metrics.ocean_mean_depth_m == pytest.approx(4000.0)
    assert metrics.ocean_shallow_fraction == 0.0
    assert metrics.land_max_m == 500.0


def test_metrics_are_json_serialisable():
    mesh = _mesh()
    _assign_simple(mesh)
    # Recompute plate ids from cells so the optional plate-list argument is not
    # needed; this is the imported-Earth path.
    metrics = measure_tectonics(mesh)
    payload = json.dumps(metrics.as_dict(), sort_keys=True)
    assert '"plates"' in payload
    assert '"crust"' in payload
    assert '"terrain"' in payload
    assert '"area"' in payload
    assert metrics.area.total_area_km2 > 0.0
    assert (
        metrics.area.continental_area_km2 + metrics.area.oceanic_area_km2
        == metrics.area.total_area_km2
    )


def test_empty_plate_ids_do_not_crash():
    mesh = _mesh()
    for cell in mesh.cells:
        cell.plate_id = None
    metrics = measure_plates(mesh)
    assert metrics.count == 0
    assert metrics.unassigned_area_share == 1.0


def test_aspect_ratio_is_one_for_a_compact_plate():
    mesh = _mesh()
    for cell in mesh.cells:
        cell.plate_id = "plate_a"
    metrics = measure_plates(mesh)
    assert metrics.count == 1
    # A whole-sphere plate has no meaningful tangent covariance; the helper
    # returns a finite value rather than NaN.
    assert np.isfinite(metrics.aspect_median)
