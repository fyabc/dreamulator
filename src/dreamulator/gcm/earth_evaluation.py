"""Area- and time-weighted operations for modern Earth climate comparisons."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from dreamulator.engine.climate_physics import koppen_classify
from dreamulator.engine.climate_seasonality import seasonal_precip_extremes

from .area_remap import gaussian_rectilinear_coverage
from .native_partition import GaussianParentPartition, gaussian_parent_partition

EARTH_RADIUS_KM = 6371.22

#: Continents as longitude/latitude boxes, in the six-way split used by the
#: comparable implementations, so the equal-weight mean is comparable too.  A box
#: is (lat_min, lat_max, lon_min, lon_max); land cells outside every box (small
#: islands, Antarctica) are reported separately and do not enter the mean.
CONTINENTS: dict[str, tuple[float, float, float, float]] = {
    "North America": (15.0, 84.0, -170.0, -52.0),
    "South America": (-56.0, 15.0, -82.0, -34.0),
    "Europe": (35.0, 72.0, -11.0, 40.0),
    "Africa": (-35.0, 37.0, -18.0, 52.0),
    "Asia": (5.0, 78.0, 40.0, 180.0),
    "Australia": (-45.0, -10.0, 112.0, 154.0),
}

#: Ocean basins for equal-weight regional statistics, so a basin's share of
#: the sea does not set its share of the score: (lat_min, lat_max, lon_min,
#: lon_max).  A box whose lon_min exceeds lon_max crosses the date line.
OCEAN_BASINS: dict[str, tuple[float, float, float, float]] = {
    "N Atlantic": (5.0, 65.0, -80.0, 0.0),
    "S Atlantic": (-50.0, 5.0, -60.0, 20.0),
    "N Pacific": (5.0, 60.0, 120.0, -100.0),
    "S Pacific": (-50.0, 5.0, 160.0, -75.0),
    "Indian": (-45.0, 25.0, 40.0, 115.0),
    "Southern": (-70.0, -50.0, -180.0, 180.0),
}


def box_mask(
    lat: np.ndarray, lon: np.ndarray, box: tuple[float, float, float, float]
) -> np.ndarray:
    """Cells inside a lat/lon box; a box with lon_min > lon_max crosses the date line."""
    lat0, lat1, lon0, lon1 = box
    within_lat = (lat >= lat0) & (lat <= lat1)
    within_lon = (lon >= lon0) & (lon <= lon1) if lon0 <= lon1 else (lon >= lon0) | (lon <= lon1)
    return within_lat & within_lon


def time_overlap(source_edges: np.ndarray, target_edges: np.ndarray) -> np.ndarray:
    """Return target-by-source interval weights, rejecting incomplete time coverage."""
    source = np.asarray(source_edges, dtype=float)
    target = np.asarray(target_edges, dtype=float)
    for edges in (source, target):
        if (
            edges.ndim != 1
            or len(edges) < 2
            or not np.isfinite(edges).all()
            or not np.all(np.diff(edges) > 0)
        ):
            raise ValueError("Time edges must be finite and strictly increasing")
    widths = np.diff(target)
    overlap = np.maximum(
        0.0,
        np.minimum(target[1:, None], source[None, 1:])
        - np.maximum(target[:-1, None], source[None, :-1]),
    )
    if not np.allclose(overlap.sum(axis=1), widths, rtol=1e-11, atol=0):
        raise ValueError("Source intervals do not fully cover every target interval")
    return np.asarray(overlap / widths[:, None])


def orbit_phase_weights(
    source_edges: np.ndarray, start_s: float, period_s: float, equinox_s: float
) -> np.ndarray:
    """Bin one complete orbit from any start in twelve equinox-relative months."""
    end_s = start_s + period_s
    month_s = period_s / 12
    phase_origin = start_s + (equinox_s - start_s) % period_s
    boundaries = phase_origin + np.arange(-12, 13) * month_s
    edges = np.r_[start_s, boundaries[(boundaries > start_s) & (boundaries < end_s)], end_s]
    midpoints = (edges[:-1] + edges[1:]) / 2
    months = np.floor((midpoints - phase_origin) % period_s / month_s).astype(int)
    weights = np.zeros((12, len(source_edges) - 1))
    np.add.at(
        weights, months % 12, time_overlap(source_edges, edges) * np.diff(edges)[:, None] / month_s
    )
    np.testing.assert_allclose(weights.sum(axis=1), 1, atol=2e-12, rtol=0)
    return weights


def march_equinox_means(calendar_means: np.ndarray, days_per_month: np.ndarray) -> np.ndarray:
    """Rebin Jan-first climatology to equal time bins from March 20 at 00 UTC."""
    edges = np.concatenate(([0.0], np.cumsum(days_per_month)))
    if calendar_means.shape[0] != 12 or edges.size != 13:
        raise ValueError("Expected a complete January-first cycle")
    year_days = edges[-1]
    equinox_day = edges[2] + 19
    target = np.linspace(equinox_day, equinox_day + year_days, 13)
    weights = time_overlap(np.concatenate((edges[:-1], edges + year_days)), target)
    result = np.tensordot(weights, np.concatenate((calendar_means, calendar_means)), axes=1)
    np.testing.assert_allclose(
        result.mean(axis=0),
        np.average(calendar_means, axis=0, weights=days_per_month),
        rtol=1e-11,
        atol=1e-11,
    )
    return np.asarray(result)


def t21_evaluation_grid() -> GaussianParentPartition:
    """Use one integration footprint per T21 Gaussian grid cell."""
    mu, _ = np.polynomial.legendre.leggauss(32)
    return gaussian_parent_partition(
        np.degrees(np.arcsin(mu)),
        np.arange(64) * (360 / 64),
        radius_km=EARTH_RADIUS_KM,
        spacing_km=2 * np.pi * EARTH_RADIUS_KM,
    )


def observation_to_t21(
    target: GaussianParentPartition,
    values: np.ndarray,
    latitude_edges: np.ndarray,
    longitude_edges: np.ndarray,
) -> np.ndarray:
    """Transfer the observation footprint means to T21 by spherical area overlap."""
    coverage = gaussian_rectilinear_coverage(target, latitude_edges, longitude_edges)
    if values.shape[1:] != coverage.shape:
        raise ValueError("Observation field does not match its footprint coordinates")
    source_area = coverage.area_km2.ravel()
    result = coverage.overlap_km2.T @ values.reshape(len(values), -1).T
    np.testing.assert_allclose(
        coverage.source_covered_area_km2, target.area_km2, rtol=2e-12, atol=0
    )
    np.testing.assert_allclose(
        result.sum(axis=0), values.reshape(len(values), -1) @ source_area, rtol=2e-12, atol=1e-5
    )
    return np.asarray(result.T / target.area_km2)


@dataclass(frozen=True)
class ErrorMetrics:
    """Annual pattern and seasonal errors, using the same area in both fields."""

    mean_model: float
    mean_reference: float
    bias: float
    annual_rmse: float
    monthly_rmse: float
    amplitude_rmse: float
    annual_pattern_r: float | None


def score_error(model: np.ndarray, reference: np.ndarray, area: np.ndarray) -> ErrorMetrics:
    """Compare twelve equal-duration bins over a fixed, possibly fractional surface mask."""
    cells = area > 0
    if model.shape != reference.shape or model.shape != (12, area.size) or not cells.any():
        raise ValueError("Score inputs must share twelve bins and a nonempty common area")
    weight = area[cells] / area[cells].sum()
    model, reference = model[:, cells], reference[:, cells]
    if not np.isfinite(model).all() or not np.isfinite(reference).all():
        raise ValueError("All scored cells must have full monthly coverage")
    m_year, r_year = model.mean(axis=0), reference.mean(axis=0)
    m_mean, r_mean = float(m_year @ weight), float(r_year @ weight)
    m_departure, r_departure = m_year - m_mean, r_year - r_mean
    variance = ((m_departure**2) @ weight) * ((r_departure**2) @ weight)
    correlation = (
        float((m_departure * r_departure) @ weight / np.sqrt(variance)) if variance else None
    )
    return ErrorMetrics(
        mean_model=m_mean,
        mean_reference=r_mean,
        bias=m_mean - r_mean,
        annual_rmse=float(np.sqrt((m_year - r_year) ** 2 @ weight)),
        monthly_rmse=float(np.sqrt(np.mean((model - reference) ** 2 @ weight))),
        amplitude_rmse=float(
            np.sqrt((np.ptp(model, axis=0) - np.ptp(reference, axis=0)) ** 2 @ weight)
        ),
        annual_pattern_r=correlation,
    )


def koppen_from_monthly(
    t_monthly: np.ndarray, p_monthly: np.ndarray, is_land: np.ndarray
) -> np.ndarray:
    """Köppen codes from monthly temperature and precipitation (the engine's rules)."""
    p_dry_summer, p_wet_winter, p_dry_winter, p_wet_summer = seasonal_precip_extremes(
        t_monthly, p_monthly
    )
    order = np.argsort(t_monthly, axis=1)
    rows = np.arange(t_monthly.shape[0])[:, None]
    codes = koppen_classify(
        t_mean_c=t_monthly.mean(axis=1),
        t_cold_c=t_monthly.min(axis=1),
        t_hot_c=t_monthly.max(axis=1),
        p_annual_mm=p_monthly.sum(axis=1),
        p_dry_mm=p_monthly.min(axis=1),
        p_wet_mm=p_monthly.max(axis=1),
        p_warm_mm=p_monthly[rows, order[:, 6:]].sum(axis=1),
        p_cold_mm=p_monthly[rows, order[:, :6]].sum(axis=1),
        p_dry_summer_mm=p_dry_summer,
        p_wet_winter_mm=p_wet_winter,
        p_dry_winter_mm=p_dry_winter,
        p_wet_summer_mm=p_wet_summer,
        is_land=is_land,
        t_months_ge10=(t_monthly >= 10.0).sum(axis=1),
    )
    return np.array(codes, dtype=object)
