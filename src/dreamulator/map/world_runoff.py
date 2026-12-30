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

from .export import find_mesh_file, load_climate_monthly, load_cvt_mesh_model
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

    @classmethod
    def read(cls, planet_dir: Path) -> ClimateRunoff:
        mesh = find_mesh_file(planet_dir)
        if mesh is None:
            raise FileNotFoundError("Build geological and climate layers before hydrology")
        temperature, rain = load_climate_monthly(planet_dir)
        positions = load_cvt_mesh_model(mesh, columnar=True).cell_xyz
        if temperature.shape != (len(positions), 12):
            raise ValueError("Climate samples do not match the planet's climate geometry")
        shares = monthly_runoff_shape(temperature, rain)
        demand = potential_evapotranspiration_hamon_monthly(temperature, REFERENCE_MONTH_DAYS)
        annual = annual_runoff_turc_pike(rain.sum(axis=1), demand.sum(axis=1))
        return cls(positions, annual[:, None] * shares, demand - rain)

    def sample(self, pixels: np.ndarray, width: int, *, lake: bool) -> np.ndarray:
        """Return twelve depths per requested pixel. No climate IDs enter the flow graph."""
        tree = cKDTree(self.positions)
        depths = self.lake_demand_mm if lake else self.runoff_mm
        result = np.empty((len(pixels), 12), dtype=np.float32)
        block = 131_072
        step = 360.0 / width
        for start in range(0, len(pixels), block):
            part = slice(start, start + block)
            rows, cols = np.divmod(pixels[part], width)
            xyz = lonlat_to_xyz((cols + 0.5) * step - 180, 90 - (rows + 0.5) * step)
            nearest = tree.query(np.column_stack(xyz))[1]
            result[part] = depths[nearest]
        if not np.isfinite(result).all() or (not lake and np.any(result < 0)):
            raise ValueError("Invalid monthly climate water depth")
        return result
