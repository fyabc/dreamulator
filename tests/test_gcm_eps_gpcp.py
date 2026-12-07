import hashlib
import json
from pathlib import Path

import numpy as np
import pytest

from dreamulator.gcm.seasonal_validation import DAY_S
from scripts.climate.gcm.compare_eps_gpcp import (
    LATITUDES,
    LONGITUDES,
    browser_daily_rates,
    compare_profiles,
    native_daily_rates,
    orbit_zonal_mean,
)


def test_first_orbit_weights_partial_final_day_and_ignores_extra_days() -> None:
    rates = np.repeat([[1.0], [6.0], [100.0]], LATITUDES, axis=1)
    orbit_s = DAY_S + DAY_S // 4
    np.testing.assert_allclose(orbit_zonal_mean(rates, DAY_S, orbit_s), 2.0)
    with pytest.raises(ValueError, match="complete orbit"):
        orbit_zonal_mean(rates[:1], DAY_S, orbit_s)


def test_native_rate_adds_total_convective_and_large_scale_precipitation(tmp_path: Path) -> None:
    archive = tmp_path / "native.npz"
    latitudes = np.linspace(90, -90, LATITUDES)
    longitudes = np.arange(LONGITUDES) * 360 / LONGITUDES
    shape = (4, LATITUDES, LONGITUDES)
    native_fields = {
        "lat": latitudes,
        "lon": longitudes,
        "prc": np.broadcast_to(np.array([0.0, 2.0, 4.0, 6.0])[:, None, None], shape)
        / (DAY_S * 1000),
        "prl": np.full(shape, 2.0 / (DAY_S * 1000)),
        "prsn": np.full(shape, 100.0 / (DAY_S * 1000)),
    }
    boundary = {"latitudesDeg": latitudes.tolist(), "longitudesDeg": longitudes.tolist()}
    np.savez(archive, **native_fields, time=np.arange(1, 5) * 48 - 1)
    profiles = native_daily_rates(archive, boundary, 900, 48)
    np.testing.assert_allclose(profiles, np.repeat([[3.0], [7.0]], LATITUDES, axis=1))

    np.savez(archive, **native_fields, time=np.array([47, 95, 148, 191]))
    with pytest.raises(AssertionError):
        native_daily_rates(archive, boundary, 900, 48)


@pytest.mark.parametrize("fallback", [False, True])
@pytest.mark.parametrize("stock_coupled", [False, True])
def test_observation_pair_requires_a_committed_hardware_day(
    tmp_path: Path, fallback: bool, stock_coupled: bool
) -> None:
    checkpoints = tmp_path / "checkpoints"
    checkpoints.mkdir()
    manifest_path = tmp_path / "manifest.json"
    surface = "{}"
    boundary_digest = hashlib.sha256(surface.encode()).hexdigest()
    manifest = {
        "boundarySha256": boundary_digest,
        "stockCalendar": {"stepS": 900, "startStep": 100},
    }
    manifest_bytes = json.dumps(manifest).encode()
    manifest_path.write_bytes(manifest_bytes)
    request = None
    stock_pair = None
    if stock_coupled:
        request = tmp_path / "request.json"
        effective = {**manifest, "boundarySha256": "effective-boundary"}
        request_bytes = json.dumps(
            {"comparison": json.dumps({"manifest": effective}), "surface": surface}
        ).encode()
        request.write_bytes(request_bytes)
        plan = {"mode": "stock-coupled", "requestSha256": hashlib.sha256(request_bytes).hexdigest()}
        stock_pair = {
            "format": "dreamulator-eps-stock-native-pair-v1",
            "requestSha256": plan["requestSha256"],
            "nativeSeasonalManifestSha256": hashlib.sha256(manifest_bytes).hexdigest(),
            "stockCalendar": manifest["stockCalendar"],
        }
    else:
        plan = {
            "hardware": True,
            "suite": "mixed-surface",
            "sharedBoundarySha256": boundary_digest,
            "seasonalComparisonSha256": hashlib.sha256(manifest_bytes).hexdigest(),
        }
    sample = json.dumps(
        {
            "day": 1,
            "rainKgPerM2": 3.0,
            "zonal": {
                "rainKgPerM2PerDay": [3.0] * LATITUDES,
                "snowfallKgPerM2PerDay": [1.0] * LATITUDES,
            },
            "window": {
                "fromElapsedS": 0,
                "untilElapsedS": DAY_S,
                "firstStockStep": 100,
                "untilStockStep": 196,
            },
        }
    ).encode()
    (checkpoints / "day-000001.json").write_bytes(sample)
    (checkpoints / "day-000002.json").write_text("uncommitted", encoding="utf-8")
    payload = json.dumps(
        {
            "planText": json.dumps({"formatVersion": 1, "stepS": 900, **plan}),
            "day": 1,
            "sampleDigest": hashlib.sha256(sample).hexdigest(),
            "adapter": {"isFallbackAdapter": fallback},
        }
    )
    (checkpoints / "latest.json").write_text(
        json.dumps({"sha256": hashlib.sha256(payload.encode()).hexdigest(), "payload": payload}),
        encoding="utf-8",
    )
    weights = np.full(LATITUDES, 1 / LATITUDES)
    if stock_pair is not None:
        for mismatch in (None, {**stock_pair, "requestSha256": "another-request"}):
            scratch = tmp_path / ("wrong-pair" if mismatch else "missing-pair")
            scratch.mkdir()
            with pytest.raises(ValueError, match="verified native pair"):
                browser_daily_rates(checkpoints, manifest_path, scratch, weights, request, mismatch)
    if fallback:
        with pytest.raises(ValueError, match="non-fallback"):
            browser_daily_rates(checkpoints, manifest_path, tmp_path, weights, request, stock_pair)
    else:
        profiles, receipt = browser_daily_rates(
            checkpoints, manifest_path, tmp_path, weights, request, stock_pair
        )
        assert receipt["completedDays"] == 1
        np.testing.assert_array_equal(profiles, np.full((1, LATITUDES), 3.0))


def test_opposing_latitude_errors_do_not_disappear_from_rms() -> None:
    result = compare_profiles(np.array([3.0, 3.0]), np.array([2.0, 4.0]), np.array([0.5, 0.5]))
    assert result["globalBias"] == 0.0
    assert result["zonalRmsError"] == 1.0
