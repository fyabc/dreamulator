import hashlib
import json
import struct
from pathlib import Path

import numpy as np
import pytest

from scripts.climate.gcm.compare_eps_stock_ocean import (
    OCEAN_FIELDS,
    OceanArchiveClock,
    compare_ocean_profiles,
    paired_ocean_snapshots,
    read_native_ocean_snapshots,
)


def test_ocean_clock_uses_native_timestamp_and_reports_after_coupling() -> None:
    report = """ * Days per year: 120 *
 * Timesteps per calendar day: 101 *
 * Sec per calendar day: 2181600 *
&OCEANMOD_NL
 NOUT=32,
 /"""
    clock = OceanArchiveClock.from_report(report, start_step=11520, step_s=900)
    assert list(clock.write_steps(1)) == [0, 32, 64]
    assert clock.stamp(0) == (10425, 3600)
    assert clock.stamp(96) == (10426, 600)
    offset_clock = OceanArchiveClock.from_report(report, start_step=11521, step_s=900)
    assert list(offset_clock.write_steps(1)) == [31, 63, 95]
    with pytest.raises(ValueError, match="cadence"):
        OceanArchiveClock.from_report(report.replace("NOUT=32", "NOUT=16"), 11520, 900)


def test_seasonal_ocean_averages_clip_and_interpolate_matched_snapshots(tmp_path: Path) -> None:
    timestamps = (900, 29_700, 58_500)
    native = {stamp: np.array([0, 280, 290]) for stamp in timestamps}
    profiles = ([800, 280, 290], [900, 282, 290], [1000, 284, 290])
    report = {
        "oceanSnapshots": [
            {"elapsedS": stamp, "mixedLayerTemperatureK": profile}
            for stamp, profile in zip(timestamps, profiles, strict=True)
        ]
    }
    (tmp_path / "day-000001.json").write_text(json.dumps(report), encoding="utf-8")
    seasons = paired_ocean_snapshots(
        tmp_path,
        native,
        1,
        np.array([0, 2, 1.0]),
        season_windows=((0.0, 44_100.0), (60_000.0, 86_400.0)),
    )["seasons"]
    assert seasons[0]["snapshotWindowS"] == [900, 44_100]
    assert seasons[0]["coveredS"] == 43_200
    assert seasons[0]["mixedLayerTemperatureK"]["bias"] == pytest.approx(1.0)
    assert seasons[1] == {"startS": 60_000.0, "endS": 86_400.0, "coveredS": 0.0}


def test_ocean_orbit_drift_intersects_relative_phase_before_comparing() -> None:
    timestamps = [2, 6, 10, 14, 18]
    elapsed = np.array(timestamps, dtype=np.float64)
    reference = (280 + elapsed)[:, None]
    candidate = (280 + 1.2 * elapsed)[:, None]
    comparison = compare_ocean_profiles(
        timestamps, reference, candidate, np.array([1.0]), orbit_windows=((0, 10), (10, 20))
    )
    (drift,) = comparison["orbitDrift"]
    assert drift["commonPhaseWindowS"] == [2, 8]
    assert drift["coveredS"] == 6
    assert drift["mixedLayerTemperatureChangeK"] == pytest.approx(
        {"native": 10, "browser": 12, "bias": 2, "zonalRms": 2}
    )
    with pytest.raises(ValueError, match="consecutive equal-length orbits"):
        compare_ocean_profiles(
            timestamps, reference, candidate, np.array([1.0]), orbit_windows=((0, 10), (11, 21))
        )


@pytest.mark.parametrize("fault", ["", "date", "mask", "tail", "valid_tail", "bad_tail_date"])
def test_reads_native_ocean_only_and_rejects_wrong_archive(tmp_path: Path, fault: str) -> None:
    clock = OceanArchiveClock(34560, 900, 96, 2073600)
    ocean = np.ones((32, 64), dtype=np.bool_)
    ocean[0, :] = False
    ocean[1:, 0] = False
    archive = tmp_path / "ocean_output"

    def record(payload: bytes) -> bytes:
        marker = struct.pack("<I", len(payload))
        return marker + payload + marker

    tail_steps = 1 if fault in {"valid_tail", "bad_tail_date"} else 0
    timestamps = [(20101, 0), (20101, 19200), (20101, 38400)]
    if tail_steps:
        timestamps.append((20103 if fault == "bad_tail_date" else 20102, 0))
    with archive.open("wb") as stream:
        for snapshot, (date, hour_minute) in enumerate(timestamps):
            if fault == "date" and snapshot == 2:
                date = 20102
            for code in OCEAN_FIELDS:
                stream.write(record(struct.pack("<8i", code, 0, date, hour_minute, 64, 32, 0, 0)))
                values = np.full(ocean.shape, 280 + snapshot, dtype="<f4")
                values[~ocean] = 0
                if code == 972:
                    values = (~ocean).astype("<f4")
                    if fault == "mask":
                        values[0, 0] = 0
                stream.write(record(values.tobytes()))
        if fault == "tail":
            stream.write(b"!")
    if fault and fault != "valid_tail":
        message = {
            "date": "header",
            "mask": "land mask",
            "tail": "additional",
            "bad_tail_date": "header",
        }[fault]
        with pytest.raises(ValueError, match=message):
            read_native_ocean_snapshots(archive, clock, ocean, 1, 1, tail_steps=tail_steps)
        return
    checksum, snapshots = read_native_ocean_snapshots(
        archive, clock, ocean, 1, 1, tail_steps=tail_steps
    )
    assert checksum == hashlib.sha256(archive.read_bytes()).hexdigest()
    assert list(snapshots) == [900, 29700, 58500]
    np.testing.assert_allclose(snapshots[58500], [0, *([282] * 31)])


def test_browser_ocean_snapshots_require_exact_post_step_matches(tmp_path: Path) -> None:
    path = tmp_path / "day-000001.json"
    report = {
        "oceanSnapshots": [
            {"elapsedS": 900, "mixedLayerTemperatureK": [400, 290, 280]},
            {"elapsedS": 29700, "mixedLayerTemperatureK": [400, 293, 278]},
        ]
    }
    area = np.array([0, 2.0, 1.0])
    native = {900: np.array([0, 289, 280]), 29700: np.array([0, 290, 279])}

    def save() -> None:
        path.write_text(json.dumps(report), encoding="utf-8")

    save()
    pairs = paired_ocean_snapshots(tmp_path, native, 1, area)
    assert pairs["snapshotMeanTemperatureK"]["bias"] == pytest.approx(7 / 6)
    assert pairs["maxGlobalTemperatureDifferenceK"] == pytest.approx(5 / 3)
    report["oceanSnapshots"][0]["elapsedS"] = 0
    save()
    with pytest.raises(ValueError, match="Unmatched"):
        paired_ocean_snapshots(tmp_path, native, 1, area)
    report["oceanSnapshots"].pop(0)
    save()
    with pytest.raises(ValueError, match="Incomplete"):
        paired_ocean_snapshots(tmp_path, native, 1, area)
