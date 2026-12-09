"""Unit checks for the Clausius–Clapeyron lift-drying scale."""

import math

import numpy as np
import pytest

from dreamulator.engine.climate_physics import cc_lift_drying_scale


class TestCcLiftDryingScale:
    def test_anchor_288k(self):
        h = float(cc_lift_drying_scale(np.array([14.85]), np.array([6.5]))[0])
        assert h == pytest.approx(2353.0, rel=2e-3)

    def test_monotone_in_temperature_and_lapse(self):
        warm = cc_lift_drying_scale(np.array([25.0]), np.array([6.5]))[0]
        cool = cc_lift_drying_scale(np.array([5.0]), np.array([6.5]))[0]
        assert warm > cool  # warmer → weaker drying per lift

        steep = cc_lift_drying_scale(np.array([14.85]), np.array([9.8]))[0]
        gentle = cc_lift_drying_scale(np.array([14.85]), np.array([4.5]))[0]
        assert steep < gentle  # steeper lapse → stronger drying

    def test_two_km_lift_condenses_majority(self):
        """φ = 1 − exp(−2000/2353) ≈ 0.57 — a 2 km lift condenses most of
        the transiting moisture, in-family with the retired 0.4 heuristic."""
        h = float(cc_lift_drying_scale(np.array([14.85]), np.array([6.5]))[0])
        phi_2km = 1.0 - math.exp(-2000.0 / h)
        assert 0.4 < phi_2km < 0.75
