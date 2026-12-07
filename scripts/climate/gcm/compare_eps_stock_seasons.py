"""Compare paired browser and native stock EPS report windows and complete seasons."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import struct
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any

import numpy as np
from numpy.polynomial.legendre import Legendre, leggauss

from dreamulator.gcm.seasonal_validation import (
    DAY_S,
    paired_zonal_statistics,
    seasonal_windows,
)
from scripts.climate.gcm.collect_eps_seasonal_days import collect_days
from scripts.climate.gcm.compare_eps_stock_ocean import (
    OceanArchiveClock,
    paired_ocean_snapshots,
    read_native_ocean_snapshots,
)
from scripts.climate.gcm.make_eps_seasonal_manifest import diagnostic_value
from scripts.climate.gcm.stock_window_budgets import read_continuous_budgets, window_budget
from scripts.climate.gcm.verify_eps_stock_pair import read_json, verify_stock_pair

if TYPE_CHECKING:
    from numpy.typing import NDArray

LATITUDES, LONGITUDES, LEVELS, TRUNCATION = 32, 64, 10, 21
LATITUDE_SINES, AREA = (values[::-1] for values in leggauss(LATITUDES))
SIGMA = (np.arange(LEVELS) + 0.5) / LEVELS
GRID_CODES = (
    141,
    142,
    143,
    144,
    146,
    147,
    164,
    169,
    174,
    176,
    177,
    178,
    179,
    182,
    184,
    210,
    211,
    230,
)
SPECTRAL_CODES = (130, 138)
SPECTRAL_WIDTH = (TRUNCATION + 1) * (TRUNCATION + 2)
SPECTRAL_FIELDS = ("temperatureK", "eastWindMPerS")


def native_report_days(report: str, step_s: int) -> int:
    steps = int(diagnostic_value(report, r"^\* Timesteps / write\s*:\s*(\d+)"))
    low_io = int(diagnostic_value(report, r"^\s*NLOWIO\s*=\s*(\d+)"))
    output = int(diagnostic_value(report, r"^\s*NOUTPUT\s*=\s*(\d+)"))
    if low_io <= 0 or output <= 0 or steps <= 0 or step_s <= 0 or steps * step_s % DAY_S:
        raise ValueError("Expected native low-I/O means covering whole 86400-second days")
    return steps * step_s // DAY_S


def native_tail_steps(report: str, step_s: int, report_days: int, native_days: int) -> int | None:
    steps = int(diagnostic_value(report, r"^\s*N_RUN_STEPS\s*=\s*(\d+)"))
    days = int(diagnostic_value(report, r"^\s*N_RUN_DAYS\s*=\s*(\d+)"))
    if not steps and not days:
        return None
    total_steps = steps + days * (DAY_S // step_s)
    tail = total_steps - native_days * DAY_S // step_s
    if not 0 <= tail < report_days * DAY_S // step_s:
        raise ValueError("Native report count does not match the configured integration length")
    return tail


def native_zonal_basis(radius_m: float) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
    if not math.isfinite(radius_m) or radius_m <= 0:
        raise ValueError("Expected a positive finite radius")
    degrees = range(TRUNCATION + 1)
    polynomials = [Legendre.basis(degree) for degree in degrees]
    scalar = np.array(
        [
            math.sqrt(2 * degree + 1) * polynomial(LATITUDE_SINES)
            for degree, polynomial in enumerate(polynomials)
        ]
    )
    east_from_vorticity = np.zeros_like(scalar)
    for degree in range(1, TRUNCATION + 1):
        east_from_vorticity[degree] = (
            radius_m
            * math.sqrt(2 * degree + 1)
            / (degree * (degree + 1))
            * np.sqrt(1 - LATITUDE_SINES**2)
            * polynomials[degree].deriv()(LATITUDE_SINES)
        )
    return scalar, east_from_vorticity


def read_native_profiles(
    raw: Path,
    raw_sha256: str,
    step_s: int,
    radius_m: float,
    paired_days: int,
    *,
    report_days: int = 1,
) -> tuple[list[dict[str, NDArray[np.float64]]], int]:
    if not 0 < step_s < DAY_S or DAY_S % step_s or min(report_days, paired_days) < 1:
        raise ValueError("Expected complete native reporting intervals of whole days")
    steps_per_report = report_days * DAY_S // step_s
    scalar, east_from_vorticity = native_zonal_basis(radius_m)
    wanted = {(code, 0) for code in GRID_CODES} | {
        (code, level) for code in SPECTRAL_CODES for level in range(1, LEVELS + 1)
    }
    observed_sha256 = hashlib.sha256()
    profiles: list[dict[str, NDArray[np.float64]]] = []
    group: dict[tuple[int, int], NDArray[np.float64]] = {}
    window = 1

    def finish_window() -> None:
        if group.keys() != wanted:
            missing = sorted(wanted - group.keys())
            raise ValueError(f"Incomplete native fields for report window {window}: {missing}")
        if window * report_days > paired_days:
            return

        def grid(code: int) -> NDArray[np.float64]:
            return group[code, 0].reshape(LATITUDES, LONGITUDES).mean(axis=1)

        def zonal(code: int, basis: NDArray[np.float64]) -> NDArray[np.float64]:
            order_zero = slice(0, 2 * (TRUNCATION + 1), 2)
            coefficients = [group[code, level][order_zero] for level in range(1, LEVELS + 1)]
            return np.stack(coefficients) @ basis

        profiles.append(
            {
                "rainKgPerM2PerDay": (grid(142) + grid(143)) * (1_000 * DAY_S),
                "evaporationKgPerM2PerDay": -grid(182) * (1_000 * DAY_S),
                "snowfallKgPerM2PerDay": grid(144) * (1_000 * DAY_S),
                "meanCloudCover": grid(164),
                "skinTemperatureK": grid(169),
                "absorbedSolarWPerM2": grid(178),
                "outgoingLongwaveWPerM2": -grid(179),
                "netTopRadiationWPerM2": grid(178) + grid(179),
                "netSurfaceHeatWPerM2": grid(176) + grid(177) + grid(146) + grid(147),
                "columnVaporKgPerM2": grid(230),
                "snowWaterKgPerM2": grid(141) * 1_000,
                "seaIceAreaFraction": grid(210),
                "seaIceThicknessM": grid(211),
                "visibleSurfaceAlbedo": grid(174),
                "nearInfraredSurfaceAlbedo": grid(184),
                "temperatureK": zonal(130, scalar),
                "eastWindMPerS": zonal(138, east_from_vorticity),
            }
        )

    with raw.open("rb") as stream:

        def record(expected: int | None = None, *, eof: bool = False) -> bytes:
            marker = stream.read(4)
            if not marker and eof:
                return b""
            if len(marker) != 4:
                raise ValueError("Truncated native record marker")
            (size,) = struct.unpack("<I", marker)
            if not 0 < size <= 1_048_576 or (expected is not None and size != expected):
                raise ValueError(f"Unexpected native record length: {size}")
            payload = stream.read(size)
            if len(payload) != size or stream.read(4) != marker:
                raise ValueError("Truncated native record or mismatched record markers")
            observed_sha256.update(marker + payload + marker)
            return payload

        config = struct.unpack("<8i", record(32))
        if config[:2] != (333, 0) or config[4:] != (LONGITUDES, LATITUDES, LEVELS, TRUNCATION):
            raise ValueError("Expected a native T21, ten-layer archive")
        interfaces = np.frombuffer(record(LATITUDES * LONGITUDES * 4), dtype="<f4", count=LEVELS)
        if not np.array_equal(interfaces, (np.arange(1, LEVELS + 1) / LEVELS).astype("<f4")):
            raise ValueError("Native archive does not use the paired sigma levels")
        while header := record(32, eof=True):
            code, level, _, _, width, height, step, _ = struct.unpack("<8i", header)
            payload = record()
            if step == (window + 1) * steps_per_report - 1:
                finish_window()
                group.clear()
                window += 1
            if step != window * steps_per_report - 1:
                raise ValueError(f"Unexpected native reporting step {step} in window {window}")
            if code not in GRID_CODES and code not in SPECTRAL_CODES:
                continue
            shape = (LONGITUDES, LATITUDES) if code in GRID_CODES else (SPECTRAL_WIDTH, 1)
            key = code, level
            if (
                key not in wanted
                or key in group
                or (width, height) != shape
                or len(payload) != width * height * 4
            ):
                raise ValueError(f"Unexpected native field {key} for window {window}")
            values = np.frombuffer(payload, dtype="<f4").astype(np.float64)
            if not np.isfinite(values).all():
                raise ValueError(f"Nonfinite native field {key} for window {window}")
            group[key] = values
        finish_window()
    if observed_sha256.hexdigest() != raw_sha256:
        raise ValueError("Native raw stream differs from the verified archive checksum")
    return profiles, window * report_days


def paired_windows(
    days: Path,
    native: list[dict[str, NDArray[np.float64]]],
    manifest: dict[str, Any],
    *,
    report_days: int = 1,
) -> dict[str, Any]:
    calendar = manifest["stockCalendar"]
    step_s, start_step = calendar["stepS"], calendar["startStep"]
    if not 0 < step_s < DAY_S or DAY_S % step_s or not native or report_days < 1:
        raise ValueError("Expected paired complete report windows with a subdaily native time step")
    report_s = report_days * DAY_S
    paired_days = len(native) * report_days
    keys = native[0].keys()
    browser: dict[str, list[NDArray[np.float64]]] = {key: [] for key in keys}
    total = {key: np.zeros_like(native[0][key], dtype=np.float64) for key in keys}
    latitudes = np.rad2deg(np.arcsin(LATITUDE_SINES))
    for day in range(1, paired_days + 1):
        report = read_json(days / f"day-{day:06d}.json")
        circulation = report["circulation"]
        first_s, until_s = (day - 1) * DAY_S, day * DAY_S - step_s
        if circulation["window"] != {
            "fromElapsedS": first_s,
            "untilElapsedS": until_s,
            "firstStockStep": start_step + first_s // step_s,
            "untilStockStep": start_step + until_s // step_s,
        }:
            raise ValueError(f"Browser day {day} does not match the native spectral accumulation")
        report_latitudes = np.asarray(report["latitudeDeg"], dtype=np.float64)
        report_sigma = np.asarray(circulation["sigma"], dtype=np.float64)
        if (
            report_latitudes.shape != latitudes.shape
            or report_sigma.shape != SIGMA.shape
            or not np.allclose(report_latitudes, latitudes, rtol=0, atol=1e-10)
            or not np.allclose(report_sigma, SIGMA, rtol=0, atol=1e-14)
        ):
            raise ValueError(f"Browser day {day} does not use the paired Gaussian and sigma grids")
        for key in keys:
            spectral = key in SPECTRAL_FIELDS
            section = circulation if spectral else report["zonal"]
            field = np.asarray(section[key], dtype=np.float64)
            if field.shape != native[0][key].shape or not np.isfinite(field).all():
                raise ValueError(f"Invalid browser field {key} for day {day}")
            if report_days == 1:
                browser[key].append(field)
                continue
            total[key] += field * (DAY_S - step_s if spectral else DAY_S)
            if day % report_days == 0:
                browser[key].append(total[key] / (report_s - step_s if spectral else report_s))
                total[key].fill(0)
            elif spectral:
                endpoint = np.asarray(section.get("finalStep", {}).get(key), dtype=np.float64)
                if endpoint.shape != field.shape or not np.isfinite(endpoint).all():
                    raise ValueError(
                        f"Missing or invalid final-step browser field {key} for day {day}"
                    )
                total[key] += endpoint * step_s

    window_profiles = {
        key: (np.stack([sample[key] for sample in native]), np.stack(browser[key])) for key in keys
    }
    return compare_profile_windows(window_profiles, manifest, report_days=report_days)


def compare_profile_windows(
    window_profiles: dict[str, tuple[NDArray[np.float64], NDArray[np.float64]]],
    manifest: dict[str, Any],
    *,
    report_days: int,
) -> dict[str, Any]:
    """Compare aligned native-cadence zonal profiles without assuming their solver origin."""
    if not window_profiles:
        raise ValueError("Expected paired zonal profiles")
    first_shape = next(iter(window_profiles.values()))[0].shape
    count = first_shape[0] if first_shape else 0
    calendar = manifest["stockCalendar"]
    step_s = calendar["stepS"]
    if count < 1 or report_days < 1 or not 0 < step_s < DAY_S or DAY_S % step_s:
        raise ValueError("Expected complete zonal report windows with a subdaily time step")
    for key, profiles in window_profiles.items():
        shape = (count, LEVELS, LATITUDES) if key in SPECTRAL_FIELDS else (count, LATITUDES)
        if any(profile.shape != shape or not np.isfinite(profile).all() for profile in profiles):
            raise ValueError(f"Invalid paired zonal profiles for {key}")
    report_s = report_days * DAY_S

    def statistics(
        weights: NDArray[np.float64],
        spectral_weights: NDArray[np.float64],
        profiles: dict[str, tuple[NDArray[np.float64], NDArray[np.float64]]] = window_profiles,
    ) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, (observed, computed) in profiles.items():
            if key in SPECTRAL_FIELDS:
                result[key] = (
                    [
                        paired_zonal_statistics(
                            observed[:, level], computed[:, level], spectral_weights, AREA
                        )
                        for level in range(LEVELS)
                    ]
                    if spectral_weights.sum() > 0
                    else None
                )
            else:
                result[key] = paired_zonal_statistics(observed, computed, weights, AREA)
        return result

    until_s = report_s * count
    report_starts = np.arange(count, dtype=np.float64) * report_s

    def period(start_s: float, end_s: float) -> dict[str, Any]:
        overlap_start = np.maximum(report_starts, start_s)
        weights = np.maximum(0, np.minimum(report_starts + report_s, end_s) - overlap_start)
        spectral_weights = np.maximum(
            0, np.minimum(report_starts + report_s - step_s, end_s) - overlap_start
        )
        complete = start_s >= 0 and end_s <= until_s
        return {
            "startS": start_s,
            "endS": end_s,
            "coveredS": float(weights.sum()),
            "circulationCoveredS": float(spectral_weights.sum()),
            "complete": complete,
            **({"metrics": statistics(weights, spectral_weights)} if complete else {}),
        }

    seasons = seasonal_windows(
        start_step=calendar["startStep"],
        step_s=calendar["stepS"],
        steps_per_orbit=calendar["stepsPerOrbit"],
        eccentricity=manifest["eccentricity"],
        periapsis_longitude_deg=manifest["periapsisSolarLongitudeDeg"],
        epoch_mean_anomaly_deg=manifest["epochMeanAnomalyDeg"],
        covered_from_s=0,
        covered_until_s=until_s,
    )
    orbit_s = step_s * calendar["stepsPerOrbit"]
    orbits = range(0, until_s - orbit_s + 1, orbit_s)
    drift = []
    if orbit_s % report_s == 0:
        reports_per_orbit = orbit_s // report_s
        weights = np.full(reports_per_orbit, report_s, dtype=np.float64)
        for index, start in enumerate(orbits[1:], start=1):
            boundary = start // report_s
            first = slice(boundary - reports_per_orbit, boundary)
            second = slice(boundary, boundary + reports_per_orbit)
            changes = {
                key: (observed[second] - observed[first], computed[second] - computed[first])
                for key, (observed, computed) in window_profiles.items()
            }
            drift.append(
                {
                    "fromOrbit": index,
                    "toOrbit": index + 1,
                    "metrics": statistics(weights, weights - step_s, changes),
                }
            )
    return {
        "pairedDays": count * report_days,
        "nativeReportDays": report_days,
        "pairedReportWindows": count,
        "sigma": SIGMA.tolist(),
        "commonPrefixCirculationCoveredS": count * (report_s - step_s),
        "commonPrefixMetrics": statistics(
            np.full(count, report_s, dtype=np.float64),
            np.full(count, report_s - step_s, dtype=np.float64),
        ),
        "seasons": [
            {"longitudeDeg": season.longitude_deg, **period(season.start_s, season.end_s)}
            for season in seasons
        ],
        "orbits": [
            {"orbit": index + 1, **period(start, start + orbit_s)}
            for index, start in enumerate(orbits)
        ],
        "orbitDrift": drift,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("stock", "boundary", "seasonal", "capture", "request", "checkpoints"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--native-segment", type=int)
    args = parser.parse_args()
    try:
        pair = verify_stock_pair(
            args.stock,
            args.boundary,
            args.seasonal,
            args.capture,
            args.request,
            native_segment=args.native_segment,
        )
        suffix = f"{pair.get('nativeSegment', 0):05d}"
        request = read_json(args.request)
        manifest = json.loads(request["comparison"])["manifest"]
        with TemporaryDirectory(prefix="eps-stock-seasons-") as temporary:
            days = Path(temporary) / "days"
            count = collect_days(args.checkpoints, args.request, days)
            receipt = read_json(days / "checkpoint-receipt.json")
            if (
                receipt["integrationPlan"].get("mode") != "stock-coupled"
                or receipt["adapter"].get("isFallbackAdapter") is not False
            ):
                raise ValueError("Expected a stock-coupled checkpoint on non-fallback WebGPU")
            diagnostics = (args.stock / f"MOST_DIAG.{suffix}").read_bytes()
            if hashlib.sha256(diagnostics).hexdigest() != pair["nativeDiagnosticsSha256"]:
                raise ValueError("Native diagnostics differ from the verified archive checksum")
            report_text = diagnostics.decode("utf-8")
            calendar = pair["stockCalendar"]
            step_s = calendar["stepS"]
            report_days = native_report_days(report_text, step_s)
            native, native_days = read_native_profiles(
                args.stock / f"MOST.{suffix}",
                pair["nativeRawSha256"],
                step_s,
                manifest["radiusM"],
                count,
                report_days=report_days,
            )
            if not native:
                raise ValueError(f"Need at least {report_days} browser days for one paired window")
            paired_days = len(native) * report_days
            tail_steps = native_tail_steps(report_text, step_s, report_days, native_days)
            clock = OceanArchiveClock.from_report(report_text, calendar["startStep"], step_s)
            land = np.asarray(json.loads(request["surface"])["landMask"])
            ocean = land.reshape(LATITUDES, LONGITUDES) == 0
            ocean_sha256, snapshots = read_native_ocean_snapshots(
                args.stock / "ocean_output",
                clock,
                ocean,
                native_days,
                paired_days,
                tail_steps=tail_steps or 0,
            )
            atmosphere = paired_windows(days, native, manifest, report_days=report_days)
            budgets: dict[str, Any] = {"unavailable": "Checkpoint lacks a full daily report chain"}
            if "reportChainSha256" in receipt:
                daily_budgets = read_continuous_budgets(days, paired_days)
                budgets = {
                    "commonPrefix": window_budget(daily_budgets, 0, paired_days * DAY_S),
                    "seasons": [
                        {
                            "longitudeDeg": period["longitudeDeg"],
                            **window_budget(daily_budgets, period["startS"], period["endS"]),
                        }
                        for period in atmosphere["seasons"]
                        if period["complete"]
                    ],
                    "orbits": [
                        {
                            "orbit": period["orbit"],
                            **window_budget(daily_budgets, period["startS"], period["endS"]),
                        }
                        for period in atmosphere["orbits"]
                    ],
                }
            report = {
                "nativePair": pair,
                "browserCheckpoint": receipt,
                "nativeDays": native_days,
                "nativeUnreportedTailSteps": tail_steps,
                "browserDays": count,
                "browserUnpairedDays": count - paired_days,
                "browserBudgets": budgets,
                "oceanSnapshots": {
                    "nativeOceanSha256": ocean_sha256,
                    **paired_ocean_snapshots(
                        days,
                        snapshots,
                        paired_days,
                        AREA * ocean.mean(axis=1),
                        season_windows=tuple(
                            (season["startS"], season["endS"])
                            for season in atmosphere["seasons"]
                            if season["complete"]
                        ),
                        orbit_windows=tuple(
                            (orbit["startS"], orbit["endS"]) for orbit in atmosphere["orbits"]
                        ),
                    ),
                },
                **atmosphere,
            }
        print(json.dumps(report, indent=2, allow_nan=False))
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
