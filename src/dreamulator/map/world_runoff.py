"""Adapt climate samples to monthly water depths on native terrain pixels."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from dreamulator.engine.climate_physics import (
    annual_runoff_turc_pike,
    potential_evapotranspiration_hamon_monthly,
)
from dreamulator.result_contract import REFERENCE_MONTH_DAYS

from .cube_grid import cell_index, from_engine_xyz
from .export import find_mesh_file, load_climate_monthly, load_surface_grid
from .layout import PlanetLayout
from .models import CubeSurfaceGrid
from .pipeline_types import lonlat_to_xyz
from .region_inputs import monthly_runoff_shape

if TYPE_CHECKING:
    from pathlib import Path


@dataclass(frozen=True)
class ClimateRunoff:
    """Annual Turc–Pike yield distributed by the regional monthly bucket model."""

    positions: np.ndarray
    runoff_mm: np.ndarray
    lake_demand_mm: np.ndarray
    face_size: int | None = None

    @classmethod
    def read(cls, planet_dir: Path) -> ClimateRunoff:
        mesh = find_mesh_file(planet_dir)
        if mesh is None:
            raise FileNotFoundError("Build geological and climate layers before hydrology")
        grid = load_surface_grid(mesh)
        native = isinstance(grid, CubeSurfaceGrid)
        if native and PlanetLayout.for_planet(planet_dir).read_path("climate_monthly_npz") is None:
            raise ValueError("Native hydrology requires scientific monthly climate")
        temperature, rain = load_climate_monthly(planet_dir, grid=grid if native else None)
        positions = grid.cell_xyz
        if temperature.shape != (len(positions), 12) or rain.shape != temperature.shape:
            raise ValueError("Climate samples do not match the planet's climate geometry")
        if not np.isfinite(temperature).all() or not np.isfinite(rain).all() or (rain < 0).any():
            raise ValueError("Invalid monthly climate for hydrology")
        shares = monthly_runoff_shape(temperature, rain)
        demand = potential_evapotranspiration_hamon_monthly(temperature, REFERENCE_MONTH_DAYS)
        annual = annual_runoff_turc_pike(rain.sum(axis=1), demand.sum(axis=1))
        size = grid.face_size if isinstance(grid, CubeSurfaceGrid) else None
        return cls(positions, annual[:, None] * shares, demand - rain, size)

    def sample(self, pixels: np.ndarray, width: int, *, lake: bool) -> np.ndarray:
        """Return twelve depths per requested pixel. No climate IDs enter the flow graph."""
        tree = cKDTree(self.positions) if self.face_size is None else None
        depths = self.lake_demand_mm if lake else self.runoff_mm
        result = np.empty((len(pixels), 12), dtype=np.float32)
        block = 131_072
        step = 360.0 / width
        for start in range(0, len(pixels), block):
            part = slice(start, start + block)
            rows, cols = np.divmod(pixels[part], width)
            xyz = lonlat_to_xyz((cols + 0.5) * step - 180, 90 - (rows + 0.5) * step)
            vectors = np.column_stack(xyz)
            if self.face_size is not None:
                indices = cell_index(from_engine_xyz(vectors), self.face_size)
            else:
                assert tree is not None
                indices = tree.query(vectors)[1]
            result[part] = depths[indices]
        if not np.isfinite(result).all() or (not lake and np.any(result < 0)):
            raise ValueError("Invalid monthly climate water depth")
        return result
