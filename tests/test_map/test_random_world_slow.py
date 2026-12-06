"""Slow acceptance smoke test for the P0/P1 random-world contract.

Runs the earthlike template at 50k cells (a fraction of the 200k production
mesh) and checks the metrics that the 200k design baseline specifies: plate
area skew, six continent-scale nuclei, thickness coverage and coastline
complexity.  Marked slow because it rebuilds a CVT mesh.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_generator import generate_plates
from dreamulator.map.tectonics_metrics import measure_crust, measure_plates

pytestmark = pytest.mark.slow

_TEMPLATE = (
    Path(__file__).resolve().parents[2]
    / "data"
    / "templates"
    / "earthlike"
    / "layers"
    / "geological"
    / "input"
    / "terrain_config.yaml"
)


def test_earthlike_template_p1_contract_at_50k():
    base = TerrainPipelineConfig.from_yaml(_TEMPLATE)
    # The public earthlike template keeps the nucleated field off until P1 is
    # stable; this acceptance test enables it explicitly.
    cfg = TerrainPipelineConfig(
        **{
            **base.__dict__,
            "num_nodes": 50_000,
            "crust_thickness_field_enabled": True,
            "crust_connected_per_plate": False,
            "continent_seeding_enabled": False,
            "continent_size_variety": 0.6,
            "continent_coast_warp": 0.08,
            "continent_coast_warp_freq": 16.0,
            "continent_coast_detail_amplitude": 0.02,
            "continent_coast_detail_scale_km": 300.0,
            "crust_nucleus_harmonics": 12,
            "crust_nucleus_elongation": 0.35,
            "crust_nucleus_radius_factor": 0.30,
            "crust_nucleus_warp_angle": 0.4,
            "crust_nucleus_edge_warp": 0.08,
            "crust_nucleus_edge_warp_scale_km": 600.0,
            "continent_min_area_fraction": 0.0001,
        }
    )
    assert cfg.crust_thickness_field_enabled

    mesh = generate_cvt_mesh(cfg)
    plates, cell_map = generate_plates(mesh, cfg)
    assert len(cell_map) == mesh.num_cells
    assert all(c.crust_thickness_km is not None for c in mesh.cells)

    crust = measure_crust(mesh)
    assert 0.27 <= crust.continental_area_fraction <= 0.33
    assert 4 <= crust.large_component_count <= 10
    assert 0.2 <= crust.largest_component_share <= 0.6
    assert 30.0 <= crust.coastline_complexity <= 70.0
    assert crust.thickness_min_km is not None and crust.thickness_min_km >= 15.0
    assert crust.thickness_max_km is not None and crust.thickness_max_km <= 38.0

    plate_metrics = measure_plates(mesh, plates)
    assert 30 <= plate_metrics.count <= 80
    assert 0.15 <= plate_metrics.top1_share <= 0.30
    assert 0.5 <= plate_metrics.top5_share <= 0.8
    # P1 does not own plate topology; one disconnected plate may remain until P2.
    assert plate_metrics.disconnected_plates <= 1
    assert plate_metrics.single_neighbour_plates == 0
