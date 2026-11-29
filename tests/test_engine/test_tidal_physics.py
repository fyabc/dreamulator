"""Unit tests for tidal_physics.py — Peale & Cassen heating + plate-borne heat flux."""

from __future__ import annotations

import math

import pytest

from dreamulator.engine.tidal_physics import (
    AU_M,
    EARTH_MASS_KG,
    mean_motion_rad_s,
    ocean_equilibrium_tide_range_m,
    ocean_natural_period_h,
    plate_heat_flux_w_m2,
    resonance_factor,
    resonant_tidal_range_m,
    tidal_heat_flux_w_m2,
    tidal_heating_power_w,
    tidal_potential_scale_m,
)

# demo parameters (stellar.yaml + physical_params.md).
_MASS_GIANT_KG = 508.5 * EARTH_MASS_KG
_RADIUS_DEMO_M = 6817.0e3
_A_DEMO_M = 0.00494 * AU_M
_E_DEMO = 0.002
_K2_OVER_Q = 0.003


def _demo_flux_w_m2() -> float:
    n = mean_motion_rad_s(_MASS_GIANT_KG, _A_DEMO_M)
    power = tidal_heating_power_w(
        mass_primary_kg=_MASS_GIANT_KG,
        radius_m=_RADIUS_DEMO_M,
        semi_major_axis_m=_A_DEMO_M,
        eccentricity=_E_DEMO,
        mean_motion_rad_s=n,
        k2_over_q=_K2_OVER_Q,
    )
    return tidal_heat_flux_w_m2(power, _RADIUS_DEMO_M)


def test_mean_motion_kepler() -> None:
    n = mean_motion_rad_s(_MASS_GIANT_KG, _A_DEMO_M)
    period_days = 2.0 * math.pi / n / 86400.0
    assert period_days == pytest.approx(3.25, rel=0.01)


def test_tidal_heating_power_demo() -> None:
    n = mean_motion_rad_s(_MASS_GIANT_KG, _A_DEMO_M)
    power = tidal_heating_power_w(
        mass_primary_kg=_MASS_GIANT_KG,
        radius_m=_RADIUS_DEMO_M,
        semi_major_axis_m=_A_DEMO_M,
        eccentricity=_E_DEMO,
        mean_motion_rad_s=n,
        k2_over_q=_K2_OVER_Q,
    )
    # ~157 TW (Peale & Cassen 1978).
    assert power == pytest.approx(1.568e14, rel=0.01)


def test_tidal_heat_flux_demo() -> None:
    assert _demo_flux_w_m2() == pytest.approx(0.2685, rel=0.01)


def test_plate_heat_flux_earth_anchor() -> None:
    # Earth's mean plate speed and ~29% land reproduce its ~0.09 W/m² total.
    assert plate_heat_flux_w_m2(5.0, 0.29) == pytest.approx(0.0906, abs=0.001)


def test_plate_heat_flux_demo_below_budget() -> None:
    # 12.5 cm/yr over 72% ocean: ~0.13 W/m², under the 0.19 W/m² quiet-phase
    # heat flow (design-note 0017).
    q = plate_heat_flux_w_m2(12.5, 0.278)
    assert q == pytest.approx(0.133, abs=0.002)
    assert q < 0.19


def test_plate_heat_flux_scales_as_sqrt_speed() -> None:
    # Oceanic part ∝ √v: quadrupling the speed doubles it.
    ocean_1 = plate_heat_flux_w_m2(5.0, 0.0)
    ocean_4 = plate_heat_flux_w_m2(20.0, 0.0)
    assert ocean_4 == pytest.approx(2.0 * ocean_1)


# Tidal-range parameters (tidal_effects.md): the ~44 m resonant equilibrium tide.
_MASS_DEMO_KG = 1.2 * EARTH_MASS_KG
_GRAVITY_DEMO_M_S2 = 10.282
_OCEAN_DEPTH_DEMO_M = 4000.0
_TIDAL_PERIOD_H = 3.25 * 24.0  # 78 h


def test_tidal_potential_scale_demo() -> None:
    z = tidal_potential_scale_m(_MASS_GIANT_KG, _MASS_DEMO_KG, _RADIUS_DEMO_M, _A_DEMO_M)
    assert z == pytest.approx(2267.0, rel=0.01)


def test_ocean_equilibrium_tide_range_demo() -> None:
    z = tidal_potential_scale_m(_MASS_GIANT_KG, _MASS_DEMO_KG, _RADIUS_DEMO_M, _A_DEMO_M)
    rng = ocean_equilibrium_tide_range_m(z, _E_DEMO)
    # 19.0 m peak-to-trough (tidal_effects.md).
    assert rng == pytest.approx(19.0, rel=0.01)


def test_ocean_natural_period_demo() -> None:
    period_h = ocean_natural_period_h(_RADIUS_DEMO_M, _GRAVITY_DEMO_M_S2, _OCEAN_DEPTH_DEMO_M)
    # 58.7 h (tidal_effects.md).
    assert period_h == pytest.approx(58.7, rel=0.01)


def test_resonance_factor_demo() -> None:
    rf = resonance_factor(58.7, _TIDAL_PERIOD_H)
    # 2.3× (tidal_effects.md).
    assert rf == pytest.approx(2.3, rel=0.01)


def test_resonant_tidal_range_demo() -> None:
    rng = resonant_tidal_range_m(
        mass_primary_kg=_MASS_GIANT_KG,
        mass_satellite_kg=_MASS_DEMO_KG,
        radius_m=_RADIUS_DEMO_M,
        semi_major_axis_m=_A_DEMO_M,
        eccentricity=_E_DEMO,
        gravity_m_s2=_GRAVITY_DEMO_M_S2,
        ocean_depth_m=_OCEAN_DEPTH_DEMO_M,
        tidal_period_h=_TIDAL_PERIOD_H,
    )
    # ~44 m (tidal_effects.md).
    assert rng == pytest.approx(43.9, rel=0.01)
