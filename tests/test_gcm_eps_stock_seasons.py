import hashlib
import json
import math
import struct
from pathlib import Path

import numpy as np
import pytest

from scripts.climate.gcm.compare_eps_stock_seasons import (
    DAY_S,
    LATITUDE_SINES,
    SIGMA,
    compare_profile_windows,
    native_report_days,
    native_tail_steps,
    paired_windows,
    read_native_profiles,
)


def native_archive(path: Path, radius_m: float, fault: str = "", *, report_steps: int = 96) -> str:
    def record(payload: bytes) -> bytes:
        marker = struct.pack("<I", len(payload))
        return marker + payload + marker

    metadata = np.zeros(64 * 32, dtype="<f4")
    metadata[:10] = np.arange(1, 11) / 10
    raw = bytearray(record(struct.pack("<8i", 333, 0, 101, 0, 64, 32, 10, 21)))
    raw += record(metadata.tobytes())
    east_equator = 20
    for day in (1, 2):
        step = day * report_steps - 1
        if fault == "step" and day == 2:
            step += 1
        spectral = np.zeros((506,), dtype="<f4")
        for level in range(1, 11):
            spectral[0] = 240 + level + day
            spectral[2] = 4 / math.sqrt(3)
            spectral[44] = 50
            raw += record(struct.pack("<8i", 130, level, 101, 0, 506, 1, step, 0))
            raw += record(spectral.tobytes())
            vorticity = np.zeros_like(spectral)
            vorticity[2] = 2 * east_equator / (radius_m * math.sqrt(3))
            raw += record(struct.pack("<8i", 138, level, 101, 0, 506, 1, step, 0))
            raw += record(vorticity.tobytes())
        grid_fields = {
            141: 0.01,
            142: 1e-8,
            143: 2e-8,
            144: 1e-9,
            146: -21,
            147: -31,
            164: 0.5,
            169: 285,
            174: 0.3,
            176: 130,
            177: -46,
            178: 140,
            179: -230,
            182: -1e-8,
            184: 0.4,
            210: 0.125,
            211: 0.25,
            230: 3,
        }
        if fault == "missing" and day == 2:
            del grid_fields[179]
        for code, value in grid_fields.items():
            raw += record(struct.pack("<8i", code, 0, 101, 0, 64, 32, step, 0))
            raw += record(np.full((2048,), value, dtype="<f4").tobytes())
    if fault == "marker":
        raw[-1] ^= 1
    path.write_bytes(raw)
    return hashlib.sha256(raw).hexdigest()


def test_reconstructs_the_paired_zonal_fields_from_raw_spectra(tmp_path: Path) -> None:
    radius_m = 6_371_000
    raw = tmp_path / "MOST.00000"
    sha256 = native_archive(raw, radius_m)
    profiles, native_days = read_native_profiles(raw, sha256, 900, radius_m, 1)
    assert native_days == 2
    assert len(profiles) == 1
    assert profiles[0]["rainKgPerM2PerDay"] == pytest.approx(np.full(32, 2.592))
    assert profiles[0]["outgoingLongwaveWPerM2"] == pytest.approx(np.full(32, 230))
    assert profiles[0]["netTopRadiationWPerM2"] == pytest.approx(np.full(32, -90))
    assert profiles[0]["netSurfaceHeatWPerM2"] == pytest.approx(np.full(32, 32))
    assert profiles[0]["evaporationKgPerM2PerDay"] == pytest.approx(np.full(32, 0.864))
    assert profiles[0]["snowfallKgPerM2PerDay"] == pytest.approx(np.full(32, 0.0864))
    assert profiles[0]["snowWaterKgPerM2"] == pytest.approx(np.full(32, 10))
    assert profiles[0]["seaIceAreaFraction"] == pytest.approx(np.full(32, 0.125))
    assert profiles[0]["seaIceThicknessM"] == pytest.approx(np.full(32, 0.25))
    assert profiles[0]["columnVaporKgPerM2"] == pytest.approx(np.full(32, 3))
    assert profiles[0]["visibleSurfaceAlbedo"] == pytest.approx(np.full(32, 0.3))
    assert profiles[0]["nearInfraredSurfaceAlbedo"] == pytest.approx(np.full(32, 0.4))
    assert profiles[0]["temperatureK"][0] == pytest.approx(242 + 4 * LATITUDE_SINES)
    assert profiles[0]["eastWindMPerS"][-1] == pytest.approx(20 * np.sqrt(1 - LATITUDE_SINES**2))
    with pytest.raises(ValueError, match="checksum"):
        read_native_profiles(raw, "0" * 64, 900, radius_m, 1)


@pytest.mark.parametrize(
    ("fault", "message"),
    [("missing", "Incomplete"), ("marker", "markers"), ("step", "reporting step")],
)
def test_rejects_a_broken_native_record_outside_the_paired_window(
    tmp_path: Path, fault: str, message: str
) -> None:
    radius_m = 6_371_000
    raw = tmp_path / "MOST.00000"
    sha256 = native_archive(raw, radius_m, fault)
    with pytest.raises(ValueError, match=message):
        read_native_profiles(raw, sha256, 900, radius_m, 1)


@pytest.mark.parametrize("step_s", [450, 900])
def test_reads_five_day_cadence_and_retains_only_whole_paired_windows(
    tmp_path: Path, step_s: int
) -> None:
    radius_m = 6_371_000
    cadence = 5 * DAY_S // step_s
    raw = tmp_path / "MOST.00000"
    sha256 = native_archive(raw, radius_m, report_steps=cadence)
    diagnostics = f" NOUTPUT=1,\n NLOWIO=1,\n* Timesteps / write : {cadence} *"
    assert native_report_days(diagnostics, step_s) == 5
    with pytest.raises(ValueError, match="low-I/O"):
        native_report_days(diagnostics.replace("NLOWIO=1", "NLOWIO=0"), step_s)
    with pytest.raises(ValueError, match="whole"):
        native_report_days(diagnostics.replace(str(cadence), str(cadence + 1)), step_s)
    profiles, native_days = read_native_profiles(raw, sha256, step_s, radius_m, 9, report_days=5)
    assert native_days == 10
    assert len(profiles) == 1
    diagnostics += f"\n N_RUN_STEPS={2 * cadence + 33},\n N_RUN_DAYS=0,\n"
    assert native_tail_steps(diagnostics, step_s, 5, native_days) == 33
    with pytest.raises(ValueError, match="integration length"):
        native_tail_steps(diagnostics, step_s, 5, 5)


def test_uses_overlap_weights_only_for_complete_seasons(tmp_path: Path) -> None:
    native = [{"rainKgPerM2PerDay": np.zeros(32), "temperatureK": np.full((10, 32), 280)}] * 3
    for day in range(1, 4):
        (tmp_path / f"day-{day:06d}.json").write_text(
            json.dumps(
                {
                    "latitudeDeg": np.rad2deg(np.arcsin(LATITUDE_SINES)).tolist(),
                    "zonal": {"rainKgPerM2PerDay": [day] * 32},
                    "circulation": {
                        "window": {
                            "fromElapsedS": (day - 1) * DAY_S,
                            "untilElapsedS": day * DAY_S - 900,
                            "firstStockStep": 24 + (day - 1) * 96,
                            "untilStockStep": 24 + day * 96 - 1,
                        },
                        "sigma": SIGMA.tolist(),
                        "temperatureK": [[280 + day] * 32] * 10,
                    },
                }
            ),
            encoding="utf-8",
        )
    manifest = {
        "stockCalendar": {"startStep": 24, "stepS": 900, "stepsPerOrbit": 600},
        "eccentricity": 0,
        "periapsisSolarLongitudeDeg": 0,
        "epochMeanAnomalyDeg": 0,
    }
    report = paired_windows(tmp_path, native, manifest)
    assert report["pairedDays"] == 3
    assert report["commonPrefixMetrics"]["rainKgPerM2PerDay"]["bias"] == pytest.approx(2)
    initial, full, final = report["seasons"]
    assert not initial["complete"] and "metrics" not in initial
    assert not final["complete"] and "metrics" not in final
    assert full["complete"] and full["coveredS"] == pytest.approx(1.5625 * DAY_S)
    assert full["circulationCoveredS"] == pytest.approx(1.5625 * DAY_S - 900)
    assert full["metrics"]["rainKgPerM2PerDay"]["bias"] == pytest.approx(2.56)
    assert len(full["metrics"]["temperatureK"]) == 10
    expected = (2 * (0.6875 * DAY_S - 900) + 3 * 0.875 * DAY_S) / (1.5625 * DAY_S - 900)
    assert full["metrics"]["temperatureK"][0]["zonalRms"] == pytest.approx(expected)
    assert not report["orbits"]
    path = tmp_path / "day-000003.json"
    sample = json.loads(path.read_text(encoding="utf-8"))
    sample["circulation"]["window"]["untilElapsedS"] = 3 * DAY_S
    path.write_text(json.dumps(sample), encoding="utf-8")
    with pytest.raises(ValueError, match="spectral accumulation"):
        paired_windows(tmp_path, native, manifest)


def test_orbit_comparison_excludes_the_partial_tail(tmp_path: Path) -> None:
    step_s = 900
    orbit_s = 5 * DAY_S // 2
    start_step = 36
    native = []
    for day in range(1, 7):
        rain = float(day)
        native.append({"rainKgPerM2PerDay": np.full(32, rain)})
        start_s, end_s = (day - 1) * DAY_S, day * DAY_S - step_s
        sample = {
            "latitudeDeg": np.rad2deg(np.arcsin(LATITUDE_SINES)).tolist(),
            "zonal": {"rainKgPerM2PerDay": [rain + 2] * 32},
            "circulation": {
                "window": {
                    "fromElapsedS": start_s,
                    "untilElapsedS": end_s,
                    "firstStockStep": start_step + start_s // step_s,
                    "untilStockStep": start_step + end_s // step_s,
                },
                "sigma": SIGMA.tolist(),
            },
        }
        (tmp_path / f"day-{day:06d}.json").write_text(json.dumps(sample), encoding="utf-8")

    manifest = {
        "stockCalendar": {
            "startStep": start_step,
            "stepS": step_s,
            "stepsPerOrbit": orbit_s // step_s,
        },
        "eccentricity": 0,
        "periapsisSolarLongitudeDeg": 0,
        "epochMeanAnomalyDeg": 0,
    }
    comparison = paired_windows(tmp_path, native, manifest)
    first, second = comparison["orbits"]
    assert (first["orbit"], second["orbit"]) == (1, 2)
    assert (first["startS"], first["endS"], second["startS"], second["endS"]) == (
        0,
        orbit_s,
        orbit_s,
        2 * orbit_s,
    )
    assert first["metrics"]["rainKgPerM2PerDay"]["native"] == pytest.approx(1.8)
    assert second["metrics"]["rainKgPerM2PerDay"]["native"] == pytest.approx(4.2)
    assert second["metrics"]["rainKgPerM2PerDay"]["bias"] == pytest.approx(2.0)
    assert not comparison["orbitDrift"]


def test_orbit_drift_compares_second_minus_first_on_the_same_report_bins() -> None:
    step_s = 900
    steps_per_day = DAY_S // step_s
    manifest = {
        "stockCalendar": {"startStep": 0, "stepS": step_s, "stepsPerOrbit": 10 * steps_per_day},
        "eccentricity": 0,
        "periapsisSolarLongitudeDeg": 0,
        "epochMeanAnomalyDeg": 0,
    }
    native = np.broadcast_to(np.array([11.0, 13, 14, 16, 1000])[:, None], (5, 32))
    other = native + np.array([1, 1, 2, 2, -1000])[:, None]
    latitude_offsets = np.ones(32)
    latitude_offsets[16:] = -1
    first_temperature = np.broadcast_to(native[:, None, :] + 260, (5, 10, 32))
    second_temperature = first_temperature.copy()
    second_temperature[2:4, 3, :] += latitude_offsets
    comparison = compare_profile_windows(
        {
            "skinTemperatureK": (native, other),
            "temperatureK": (first_temperature, second_temperature),
        },
        manifest,
        report_days=5,
    )
    assert comparison["pairedDays"] == 25
    (drift,) = comparison["orbitDrift"]
    assert (drift["fromOrbit"], drift["toOrbit"]) == (1, 2)
    skin = drift["metrics"]["skinTemperatureK"]
    assert skin == pytest.approx({"native": 3, "browser": 4, "bias": 1, "zonalRms": 1})
    level = drift["metrics"]["temperatureK"][3]
    assert level == pytest.approx({"native": 3, "browser": 3, "bias": 0, "zonalRms": 1})
    assert drift["metrics"]["temperatureK"][2]["zonalRms"] == 0


def test_restores_daily_spectral_endpoints_except_at_the_native_boundary(tmp_path: Path) -> None:
    step_s = 900
    steps_per_day = DAY_S // step_s
    manifest = {
        "stockCalendar": {"startStep": 0, "stepS": step_s, "stepsPerOrbit": steps_per_day * 20},
        "eccentricity": 0,
        "periapsisSolarLongitudeDeg": 0,
        "epochMeanAnomalyDeg": 0,
    }
    fields = {"temperatureK": np.full((10, 32), 280), "eastWindMPerS": np.zeros((10, 32))}
    native = [{"rainKgPerM2PerDay": np.zeros(32), **fields}]

    def write_day(day: int, *, include_final: bool) -> None:
        final = {key: (field + day * 10).tolist() for key, field in fields.items()}
        (tmp_path / f"day-{day:06d}.json").write_text(
            json.dumps(
                {
                    "latitudeDeg": np.rad2deg(np.arcsin(LATITUDE_SINES)).tolist(),
                    "zonal": {"rainKgPerM2PerDay": [day] * 32},
                    "circulation": {
                        "window": {
                            "fromElapsedS": (day - 1) * DAY_S,
                            "untilElapsedS": day * DAY_S - step_s,
                            "firstStockStep": (day - 1) * steps_per_day,
                            "untilStockStep": day * steps_per_day - 1,
                        },
                        "sigma": SIGMA.tolist(),
                        **{key: (field + day).tolist() for key, field in fields.items()},
                        **({"finalStep": final} if include_final else {}),
                    },
                }
            ),
            encoding="utf-8",
        )

    for day in range(1, 6):
        write_day(day, include_final=True)
    report = paired_windows(tmp_path, native, manifest, report_days=5)
    assert report["pairedDays"] == 5
    assert report["pairedReportWindows"] == 1
    assert report["commonPrefixCirculationCoveredS"] == 5 * DAY_S - step_s
    assert report["commonPrefixMetrics"]["rainKgPerM2PerDay"]["bias"] == pytest.approx(3)
    expected = (sum(range(1, 6)) * (steps_per_day - 1) + 100) / (5 * steps_per_day - 1)
    for key in fields:
        assert report["commonPrefixMetrics"][key][0]["bias"] == pytest.approx(expected)
    assert report["seasons"][0]["complete"]
    assert report["seasons"][0]["circulationCoveredS"] == pytest.approx(5 * DAY_S - step_s)
    write_day(2, include_final=False)
    with pytest.raises(ValueError, match=r"final-step browser field .* day 2"):
        paired_windows(tmp_path, native, manifest, report_days=5)
