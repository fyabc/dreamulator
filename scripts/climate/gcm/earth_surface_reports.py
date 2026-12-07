"""Read the browser surface fields that belong to a verified native Earth pair."""

from __future__ import annotations

import json
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.gcm.fields import file_sha256
from scripts.climate.gcm.collect_eps_seasonal_days import collect_days

if TYPE_CHECKING:
    from dreamulator.gcm.native_partition import GaussianParentPartition


def browser_surface_day(
    sample: dict[str, Any], grid: GaussianParentPartition
) -> tuple[np.ndarray, np.ndarray]:
    """Check native ordering and close each browser rain field against its daily budget."""
    mu, weights = np.polynomial.legendre.leggauss(grid.shape[0])
    surface = sample.get("surfaceClimate")
    if not isinstance(surface, dict):
        raise ValueError("Browser daily report is missing the native-grid surface climate fields")
    np.testing.assert_allclose(
        sample["latitudeDeg"], np.degrees(np.arcsin(mu[::-1])), atol=1e-8, rtol=0
    )
    np.testing.assert_allclose(
        surface["longitudeDeg"], grid.longitude[: grid.shape[1]], atol=1e-8, rtol=0
    )
    temperature, precip = (
        np.asarray(surface.get(name), dtype=np.float64)
        for name in ("airTemperature2MK", "precipitationKgPerM2PerDay")
    )
    points = grid.area_km2.size
    if (
        temperature.shape != (points,)
        or precip.shape != (points,)
        or not np.isfinite(temperature).all()
        or (temperature <= 0).any()
        or not np.isfinite(precip).all()
        or (precip < 0).any()
    ):
        raise ValueError("Expected finite temperatures and nonnegative rain on the full T21 grid")
    native_precip = precip.reshape(grid.shape)
    rain_by_latitude = native_precip.mean(axis=1)
    np.testing.assert_allclose(
        rain_by_latitude, sample["zonal"]["rainKgPerM2PerDay"], atol=1e-10, rtol=0
    )
    np.testing.assert_allclose(
        rain_by_latitude @ (weights[::-1] / 2), sample["rainKgPerM2"], atol=1e-10, rtol=0
    )
    return (temperature.reshape(grid.shape)[::-1].ravel() - 273.15, native_precip[::-1].ravel())


def read_paired_browser_surface(
    grid: GaussianParentPartition,
    checkpoints: Path,
    request: Path,
    pair_path: Path,
    native_manifest: Path,
    native_daily: Path,
) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
    """Verify the paired inputs and accept only fully committed non-fallback WebGPU days."""
    archive = json.loads(pair_path.read_text(encoding="utf-8"))
    pair = archive.get("stockPair", {})
    clock = json.loads(native_manifest.read_text(encoding="utf-8"))["stockCalendar"]
    if (
        archive.get("format") != "dreamulator-earth-native-fields-v1"
        or pair.get("format") != "dreamulator-eps-stock-native-pair-v1"
        or archive.get("nativeDailySha256") != file_sha256(native_daily)
        or pair.get("nativeSeasonalManifestSha256") != file_sha256(native_manifest)
        or pair.get("requestSha256") != file_sha256(request)
        or pair.get("stockCalendar") != clock
    ):
        raise ValueError(
            "Native fields, native manifest and browser request must match the pairing receipt"
        )
    with TemporaryDirectory(prefix=".earth-browser-days-") as scratch:
        verified = Path(scratch) / "verified"
        count = collect_days(checkpoints, request, verified)
        receipt = json.loads((verified / "checkpoint-receipt.json").read_text(encoding="utf-8"))
        if (
            receipt["integrationPlan"].get("mode") != "stock-coupled"
            or receipt["integrationPlan"].get("formatVersion") != 2
            or receipt["adapter"].get("isFallbackAdapter") is not False
        ):
            raise ValueError("Earth pairing requires version 2 stock-coupled real WebGPU reports")
        samples = []
        sea_level_pressure = []
        for day in range(1, count + 1):
            sample = json.loads((verified / f"day-{day:06d}.json").read_text(encoding="utf-8"))
            samples.append(browser_surface_day(sample, grid))
            pressure = sample["surfaceClimate"].get("seaLevelPressureHpa")
            if pressure is None:
                continue
            values = np.asarray(pressure, dtype=float)
            if (
                values.shape != grid.area_km2.shape
                or not np.isfinite(values).all()
                or (values <= 0).any()
            ):
                raise ValueError(
                    "Expected positive browser sea-level pressure on the full T21 grid"
                )
            sea_level_pressure.append(values.reshape(grid.shape)[::-1].ravel())
    temperature, precip = zip(*samples, strict=True)
    fields = {"temperature_c": np.stack(temperature), "precipitation_mm_day": np.stack(precip)}
    if sea_level_pressure:
        if len(sea_level_pressure) != count:
            raise ValueError(
                "Browser sea-level pressure must cover the whole verified report chain"
            )
        fields["slp_hpa"] = np.stack(sea_level_pressure)
    return fields, {
        "checkpoint": receipt,
        "native_pair": pair,
    }
