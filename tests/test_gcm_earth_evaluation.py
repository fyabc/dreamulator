"""Check the month and area contracts used for the Earth screening report."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
import pytest

from dreamulator.gcm.earth_evaluation import (
    march_equinox_means,
    observation_to_t21,
    score_error,
    t21_evaluation_grid,
    time_overlap,
)
from scripts.climate.gcm.earth_surface_reports import browser_surface_day
from scripts.climate.gcm.render_earth_evaluation import rectilinear_pixel_indices

if TYPE_CHECKING:
    from pathlib import Path


def test_equinox_bins_overlap_march_and_april_and_conserve_the_annual_mean() -> None:
    month_days = np.array([31, 28.25, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31])
    monthly = np.arange(12, dtype=float)
    phase_means = march_equinox_means(monthly, month_days)
    interval = month_days.sum() / 12
    assert phase_means[0] == pytest.approx(
        (12 * monthly[2] + (interval - 12) * monthly[3]) / interval
    )
    assert phase_means.mean() == pytest.approx(np.average(monthly, weights=month_days))


def test_interval_overlap_rejects_a_partial_season() -> None:
    with pytest.raises(ValueError, match="do not fully cover"):
        time_overlap(np.array([0.0, 1.0, 2.0]), np.array([0.5, 1.5, 2.5]))


def test_area_remap_transfers_a_discontinuity_across_the_periodic_seam() -> None:
    target = t21_evaluation_grid()
    values = np.array([[[0.0, 4.0], [0.0, 4.0]]])
    result = observation_to_t21(target, values, np.array([-90, 0, 90]), np.array([0, 180, 360]))
    np.testing.assert_allclose(result.reshape(32, 64)[:, 0], 2)
    np.testing.assert_allclose(result.reshape(32, 64)[:, 16], 0)
    np.testing.assert_allclose(result.reshape(32, 64)[:, 48], 4)
    assert np.average(result[0], weights=target.area_km2) == pytest.approx(2)


def test_native_raster_indexes_original_cells_on_both_sides_of_the_seam() -> None:
    indices = rectilinear_pixel_indices(np.array([-90, 0, 90]), np.array([0, 180, 360]), 4, 2)
    np.testing.assert_array_equal(indices, [[3, 3, 2, 2], [1, 1, 0, 0]])


def test_restart_orbit_preserves_the_equinox_bins_and_uses_only_one_complete_cycle() -> None:
    pytest.importorskip("netCDF4")
    from scripts.climate.score_earth_models import stock_orbit_weights

    manifest = {
        "format": "dreamulator-eps-seasonal-comparison-v6",
        "stockCalendar": {"stepS": 900, "startStep": 48, "stepsPerOrbit": 96 * 24},
        "eccentricity": 0.0,
        "periapsisSolarLongitudeDeg": 0.0,
        "epochMeanAnomalyDeg": 0.0,
    }
    weights, windows = stock_orbit_weights(manifest, 25, 1, orbit_start="restart")

    assert windows == [[0.0, 24.0]]
    expected_march = np.zeros(25)
    expected_march[[0, 1, 23]] = [0.5, 0.25, 0.25]
    np.testing.assert_allclose(weights[0, 0], expected_march, atol=1e-14, rtol=0)
    np.testing.assert_allclose(weights[0].mean(axis=0), np.r_[np.full(24, 1 / 24), 0.0])
    with pytest.raises(ValueError, match="found 0 complete orbits"):
        stock_orbit_weights(manifest, 23, 1, orbit_start="restart")
    with pytest.raises(ValueError, match="found 0 complete orbits"):
        stock_orbit_weights(manifest, 25, 1)


def test_error_metrics_weight_the_same_cells_in_both_fields() -> None:
    observed = np.tile(np.array([0.0, 4.0, 9.0]), (12, 1))
    modeled = observed + [2.0, 0.0, 50.0]
    area = np.array([1.0, 3.0, 0.0])
    score = score_error(modeled, observed, area)
    assert score.bias == pytest.approx(0.5)
    assert score.annual_rmse == pytest.approx(1.0)
    assert score.monthly_rmse == pytest.approx(1.0)
    assert score.amplitude_rmse == 0
    assert score.annual_pattern_r == pytest.approx(1)


def test_native_restart_reports_complete_orbits_and_retains_their_individual_means(
    tmp_path: Path,
) -> None:
    pytest.importorskip("netCDF4")
    from scripts.climate.score_earth_models import native_climate

    grid = t21_evaluation_grid()
    n_days = 48
    day_value = np.repeat([1.0, 3.0], 24)
    field = np.broadcast_to(day_value[:, None, None], (n_days, *grid.shape))
    zero = np.zeros_like(field)
    source = tmp_path / "native-daily.npz"
    lat = np.rad2deg(np.arcsin(np.polynomial.legendre.leggauss(32)[0][::-1]))
    np.savez_compressed(
        source,
        time=(np.arange(n_days) + 1) * 96 - 1,
        lat=lat,
        lon=grid.longitude[:64],
        tas=field + 273.15,
        prc=field / 86_400_000,
        prl=zero,
        lsm=zero,
        sic=zero,
        rst=zero,
        rlut=zero,
        psl=zero + 101_325.0,
    )
    manifest = {
        "format": "dreamulator-eps-seasonal-comparison-v6",
        "stockCalendar": {"stepS": 900, "startStep": 96 * 24, "stepsPerOrbit": 96 * 24},
        "eccentricity": 0.0,
        "periapsisSolarLongitudeDeg": 0.0,
        "epochMeanAnomalyDeg": 0.0,
    }

    fields, _, window = native_climate(grid, source, manifest, orbit_count=2)

    assert window["scored_orbits_elapsed_days"] == [[0.0, 24.0], [24.0, 48.0]]
    np.testing.assert_allclose(fields["temperature_c"], 2.0)
    np.testing.assert_allclose(fields["precipitation_mm_day"], 2.0)
    np.testing.assert_allclose(fields["slp_annual_hpa"], 1013.25)
    np.testing.assert_allclose(
        window["monthly_global_diagnostics_by_orbit"]["air_temperature_c"],
        np.broadcast_to(np.array([[1.0], [3.0]]), (2, 12)),
    )

    paired, _, paired_window = native_climate(grid, source, manifest, paired_days=25)
    assert paired_window["scored_orbits_elapsed_days"] == [[0.0, 24.0]]
    assert paired_window["archive_reported_days"] == 48
    np.testing.assert_allclose(paired["temperature_c"], 1.0)
    with pytest.raises(ValueError, match="found 1 complete orbits"):
        native_climate(grid, source, manifest, orbit_count=2, paired_days=25)


def test_browser_daily_fields_keep_the_area_budget_and_coordinate_order() -> None:
    grid = t21_evaluation_grid()
    mu, area = np.polynomial.legendre.leggauss(32)
    # Put a wet anomaly in one longitude to detect accidental zonal duplication.
    temperature = 275.0 + np.arange(32)[:, None] + np.zeros((32, 64))
    rain = np.ones((32, 64))
    rain[1, 2] = 5.0
    zonal = rain.mean(axis=1)
    sample = {
        "latitudeDeg": np.degrees(np.arcsin(mu[::-1])).tolist(),
        "surfaceClimate": {
            "longitudeDeg": grid.longitude[:64].tolist(),
            "airTemperature2MK": temperature.ravel().tolist(),
            "precipitationKgPerM2PerDay": rain.ravel().tolist(),
        },
        "zonal": {"rainKgPerM2PerDay": zonal.tolist()},
        "rainKgPerM2": float(zonal @ (area[::-1] / 2)),
    }

    t, p = browser_surface_day(sample, grid)
    assert t.reshape(grid.shape)[-1, 0] == pytest.approx(1.85)
    assert p.reshape(grid.shape)[30, 2] == 5.0
    sample["rainKgPerM2"] += 0.01
    with pytest.raises(AssertionError):
        browser_surface_day(sample, grid)
