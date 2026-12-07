"""Time- and area-weighted statistics for paired seasonal GCM runs."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

if TYPE_CHECKING:
    from numpy.typing import ArrayLike, NDArray

DAY_S = 86_400


@dataclass(frozen=True, slots=True)
class SeasonWindow:
    longitude_deg: int
    start_s: float
    end_s: float


def seasonal_windows(
    *,
    start_step: int,
    step_s: int,
    steps_per_orbit: int,
    eccentricity: float,
    periapsis_longitude_deg: float,
    epoch_mean_anomaly_deg: float,
    covered_from_s: float,
    covered_until_s: float,
) -> list[SeasonWindow]:
    """Return astronomical seasons that intersect the elapsed reporting window.

    The input clock is the paired integer orbit clock. Season boundaries use
    its continuous phase, so they can fall between two time steps or daily
    reports. The returned intervals are not clipped to the available data.
    """
    phases_and_window = (
        periapsis_longitude_deg,
        epoch_mean_anomaly_deg,
        covered_from_s,
        covered_until_s,
    )
    if (
        start_step < 0
        or min(step_s, steps_per_orbit) < 1
        or not 0 <= eccentricity < 1
        or not all(map(math.isfinite, phases_and_window))
        or not 0 <= covered_from_s < covered_until_s
    ):
        raise ValueError("Expected a bound orbit and nonempty elapsed window")
    period_s = step_s * steps_per_orbit
    absolute_start_s = (start_step % steps_per_orbit) * step_s
    first_orbit = math.floor((absolute_start_s + covered_from_s) / period_s) - 1
    last_orbit = math.floor((absolute_start_s + covered_until_s) / period_s) + 1
    minor_axis_ratio = math.sqrt((1 - eccentricity) * (1 + eccentricity))
    offsets = []
    for longitude_deg in range(0, 360, 90):
        true_anomaly = math.radians(longitude_deg - periapsis_longitude_deg)
        eccentric_anomaly = math.atan2(
            minor_axis_ratio * math.sin(true_anomaly), eccentricity + math.cos(true_anomaly)
        )
        mean_anomaly = eccentric_anomaly - eccentricity * math.sin(eccentric_anomaly)
        phase = ((math.degrees(mean_anomaly) - epoch_mean_anomaly_deg) % 360) / 360
        offsets.append((phase * period_s, longitude_deg))
    edges = [
        (orbit * period_s + offset_s - absolute_start_s, longitude_deg)
        for orbit in range(first_orbit, last_orbit + 1)
        for offset_s, longitude_deg in sorted(offsets)
    ]
    return [
        SeasonWindow(longitude_deg, start_s, end_s)
        for (start_s, longitude_deg), (end_s, _) in zip(edges, edges[1:], strict=False)
        if end_s > covered_from_s and start_s < covered_until_s
    ]


def daily_overlap_seconds(
    *, first_day: int, day_count: int, start_s: float, end_s: float
) -> NDArray[np.float64]:
    """Assign each complete 24-hour report its overlap with an analysis interval."""
    if (
        first_day < 0
        or day_count < 1
        or not math.isfinite(start_s)
        or not math.isfinite(end_s)
        or start_s >= end_s
    ):
        raise ValueError("Expected complete days and a finite analysis interval")
    start_days = (first_day + np.arange(day_count, dtype=np.float64)) * DAY_S
    overlap: NDArray[np.float64] = np.maximum(
        0, np.minimum(start_days + DAY_S, end_s) - np.maximum(start_days, start_s)
    )
    return overlap


def regular_to_gaussian_zonal(profiles: ArrayLike, gaussian_count: int) -> NDArray[np.float64]:
    """Remap north-first, equal-angle full-sphere zonal means by latitude-band overlap."""
    regular = np.asarray(profiles, dtype=np.float64)
    if regular.ndim < 1 or regular.shape[-1] < 1 or not np.isfinite(regular).all():
        raise ValueError("Expected finite north-first zonal means")
    if gaussian_count < 1:
        raise ValueError("Expected at least one Gaussian latitude band")
    areas = np.polynomial.legendre.leggauss(gaussian_count)[1][::-1]
    regular_edges = np.cos(np.linspace(0, math.pi, regular.shape[-1] + 1))
    gaussian_edges = np.concatenate(([1.0], 1 - np.cumsum(areas)))
    gaussian_edges[-1] = -1
    north = np.minimum(regular_edges[None, :-1], gaussian_edges[:-1, None])
    south = np.maximum(regular_edges[None, 1:], gaussian_edges[1:, None])
    coefficients = np.maximum(0, north - south) / areas[:, None]
    remapped: NDArray[np.float64] = regular @ coefficients.T
    return remapped


def paired_zonal_statistics(
    native: ArrayLike, browser: ArrayLike, seconds: ArrayLike, area: ArrayLike
) -> dict[str, float]:
    """Compare period means on the same latitude bands, excluding zero-area rows."""
    reference = np.asarray(native, dtype=np.float64)
    candidate = np.asarray(browser, dtype=np.float64)
    durations = np.asarray(seconds, dtype=np.float64)
    weights = np.asarray(area, dtype=np.float64)
    if (
        durations.ndim != 1
        or weights.ndim != 1
        or reference.shape != (durations.size, weights.size)
        or candidate.shape != reference.shape
        or not np.isfinite(durations).all()
        or not np.isfinite(weights).all()
        or (durations < 0).any()
        or (weights < 0).any()
        or durations.sum() <= 0
        or weights.sum() <= 0
    ):
        raise ValueError("Expected paired zonal profiles with positive time and area coverage")
    used_days = durations > 0
    used_rows = weights > 0
    values = np.stack(
        (reference[np.ix_(used_days, used_rows)], candidate[np.ix_(used_days, used_rows)])
    )
    if not np.isfinite(values).all():
        raise ValueError("Covered days and latitude bands must contain finite values")
    reference_mean, candidate_mean = np.average(values, weights=durations[used_days], axis=1)
    difference = candidate_mean - reference_mean
    area_weights = weights[used_rows] / weights.sum()
    return {
        "native": float(reference_mean @ area_weights),
        "browser": float(candidate_mean @ area_weights),
        "bias": float(difference @ area_weights),
        "zonalRms": float(np.sqrt(difference**2 @ area_weights)),
    }
