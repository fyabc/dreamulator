"""Tier 3 — physical plausibility / monotonicity assertions.

From ``docs/design/pipelines/climate/climate-validation.md`` §7.4: pure-theory tests that
require no reference dataset. They cover the shared fast core and the seasonal insolation response.
"""

from __future__ import annotations

import numpy as np

from dreamulator.engine.climate_seasonality import compute_seasonal_climate
from tests.validation.conftest import build_validation_mesh, run_climate


def test_temperature_rises_with_luminosity():
    low = run_climate(
        build_validation_mesh(ocean_bands=(1, 3, 5, 7, 9)), stellar_luminosity_sol=0.5
    )
    high = run_climate(
        build_validation_mesh(ocean_bands=(1, 3, 5, 7, 9)), stellar_luminosity_sol=1.5
    )
    assert high["t_mean"] > low["t_mean"] + 5.0


def test_temperature_rises_with_carbon_dioxide():
    low = run_climate(build_validation_mesh(ocean_bands=(1, 3, 5, 7, 9)), co2=0.000362)["t_mean"]
    high = run_climate(build_validation_mesh(ocean_bands=(1, 3, 5, 7, 9)), co2=0.0014)["t_mean"]
    assert high > low


def test_high_obliquity_widens_seasonal_range():
    """Annual temperature range grows with axial tilt (insolation-driven seasonality)."""
    mesh = build_validation_mesh()
    lat_rad = np.radians(np.array([c.lat for c in mesh.cells]))
    t_mean = np.zeros(len(lat_rad))
    is_land = np.ones(len(lat_rad), dtype=bool)
    heat_cap = np.full(len(lat_rad), 2.0e7)
    r0 = compute_seasonal_climate(lat_rad, t_mean, is_land, heat_cap, obliquity_deg=0.0)
    r45 = compute_seasonal_climate(lat_rad, t_mean, is_land, heat_cap, obliquity_deg=45.0)
    range0 = (r0["T_hot"] - r0["T_cold"]).max()
    range45 = (r45["T_hot"] - r45["T_cold"]).max()
    assert range45 > range0 + 5.0
