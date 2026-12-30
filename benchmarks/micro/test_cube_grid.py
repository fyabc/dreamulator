"""Build the standard simulation grid, including topology and solid angles."""

import pytest

from dreamulator.map.material_grid import material_grid
from dreamulator.map.pipeline_types import TerrainPipelineConfig

pytestmark = pytest.mark.benchmark


def test_simulation_grid_160(benchmark):
    config = TerrainPipelineConfig()
    benchmark.pedantic(lambda: material_grid(config, 160), rounds=2, iterations=1)
