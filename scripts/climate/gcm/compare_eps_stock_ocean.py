"""Pair mixed-layer SST snapshots at the native ocean component's write steps."""

from __future__ import annotations

import hashlib
import struct
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.gcm.seasonal_validation import DAY_S, paired_zonal_statistics
from scripts.climate.gcm.make_eps_seasonal_manifest import diagnostic_value
from scripts.climate.gcm.verify_eps_stock_pair import read_json

if TYPE_CHECKING:
    from pathlib import Path

    from numpy.typing import NDArray

OCEAN_OUTPUT_STRIDE = 32
OCEAN_FIELDS = (901, 902, 903, 904, 905, 906, 910, 939, 972, 990)


@dataclass(frozen=True)
class OceanArchiveClock:
    start_step: int
    step_s: int
    steps_per_calendar_day: int
    seconds_per_calendar_day: int

    @classmethod
    def from_report(cls, report: str, start_step: int, step_s: int) -> OceanArchiveClock:
        ocean = diagnostic_value(report, r"^&OCEANMOD_NL[ \t]*\n([^/]+)")
        stride = int(diagnostic_value(ocean, r"^\s*NOUT\s*=\s*(\d+)"))
        days = int(diagnostic_value(report, r"^\s*\* Days per year:\s*(\d+)"))
        steps = int(diagnostic_value(report, r"^\s*\* Timesteps per calendar day:\s*(\d+)"))
        seconds = int(diagnostic_value(report, r"^\s*\* Sec per calendar day:\s*(\d+)"))
        if (
            stride != OCEAN_OUTPUT_STRIDE
            or days == 365
            or min(steps, seconds, step_s) <= 0
            or DAY_S % step_s
            or start_step < 0
        ):
            raise ValueError("Unsupported native ocean archive cadence or calendar")
        return cls(start_step, step_s, steps, seconds)

    def write_steps(self, days: int, tail_steps: int = 0) -> range:
        return range(
            -self.start_step % OCEAN_OUTPUT_STRIDE,
            days * DAY_S // self.step_s + tail_steps,
            OCEAN_OUTPUT_STRIDE,
        )

    def stamp(self, relative_step: int) -> tuple[int, int]:
        day, within_day = divmod(self.start_step + relative_step, self.steps_per_calendar_day)
        year, day_of_year = divmod(day, 360)
        month, day_of_month = divmod(day_of_year, 30)
        minutes = within_day * self.seconds_per_calendar_day // (60 * self.steps_per_calendar_day)
        hours, minute = divmod(minutes, 60)
        return (year + 1) * 10_000 + (month + 1) * 100 + day_of_month + 1, hours * 100 + minute


def read_native_ocean_snapshots(
    raw: Path,
    clock: OceanArchiveClock,
    mask: NDArray[np.bool_],
    native_days: int,
    paired_days: int,
    *,
    tail_steps: int = 0,
) -> tuple[str, dict[int, NDArray[np.float64]]]:
    if (
        mask.shape != (32, 64)
        or not mask.any()
        or not 0 < paired_days <= native_days
        or tail_steps < 0
    ):
        raise ValueError("Expected a T21 ocean mask and complete native days for pairing")
    ocean_counts = mask.sum(axis=1)
    observed_sha256 = hashlib.sha256()
    snapshots: dict[int, NDArray[np.float64]] = {}
    grid_bytes = mask.size * np.dtype("<f4").itemsize
    with raw.open("rb") as stream:

        def record(size: int) -> bytes:
            marker = struct.pack("<I", size)
            data = stream.read(size + 8)
            if len(data) != size + 8 or data[:4] != marker or data[-4:] != marker:
                raise ValueError("Truncated ocean archive or invalid record markers")
            observed_sha256.update(data)
            return data[4:-4]

        for step in clock.write_steps(native_days, tail_steps):
            date, time = clock.stamp(step)
            for code in OCEAN_FIELDS:
                header = struct.unpack("<8i", record(32))
                if header != (code, 0, date, time, 64, 32, 0, 0):
                    raise ValueError(f"Unexpected native ocean header at step {step}: {header}")
                payload = record(grid_bytes)
                if code == 972:
                    actual = np.frombuffer(payload, dtype="<f4").reshape(mask.shape)
                    if not np.array_equal(actual, ~mask):
                        raise ValueError("Native ocean land mask does not match the paired request")
                elif code == 939:
                    values = np.frombuffer(payload, dtype="<f4").reshape(mask.shape)
                    if not np.isfinite(values[mask]).all() or (values[mask] <= 0).any():
                        raise ValueError("Native ocean snapshot contains invalid temperatures")
                    elapsed_s = (step + 1) * clock.step_s
                    if elapsed_s <= paired_days * DAY_S:
                        zonal = np.sum(values, axis=1, where=mask, dtype=np.float64)
                        snapshots[elapsed_s] = np.divide(
                            zonal, ocean_counts, out=np.zeros_like(zonal), where=ocean_counts > 0
                        )
        if stream.read(1):
            raise ValueError("Native ocean archive has additional records beyond its paired run")
    return observed_sha256.hexdigest(), snapshots


def paired_ocean_snapshots(
    days: Path,
    native: dict[int, NDArray[np.float64]],
    paired_days: int,
    ocean_area: NDArray[np.float64],
    *,
    season_windows: tuple[tuple[float, float], ...] = (),
    orbit_windows: tuple[tuple[float, float], ...] = (),
) -> dict[str, Any]:
    if not native:
        raise ValueError("No matched ocean snapshots in the report window")
    actual: dict[int, NDArray[np.float64]] = {}
    for day in range(1, paired_days + 1):
        for sample in read_json(days / f"day-{day:06d}.json")["oceanSnapshots"]:
            elapsed_s = sample["elapsedS"]
            if (
                type(elapsed_s) is not int
                or not (day - 1) * DAY_S < elapsed_s <= day * DAY_S
                or elapsed_s not in native
                or elapsed_s in actual
            ):
                raise ValueError(f"Unmatched or duplicate browser ocean snapshot at {elapsed_s} s")
            field = np.asarray(sample["mixedLayerTemperatureK"], dtype=np.float64)
            if field.shape != ocean_area.shape or not np.isfinite(field).all():
                raise ValueError(f"Invalid browser ocean temperature at {elapsed_s} s")
            actual[elapsed_s] = field
    if actual.keys() != native.keys():
        raise ValueError("Incomplete matched browser ocean snapshots")
    timestamps = sorted(native)
    reference = np.stack([native[elapsed_s] for elapsed_s in timestamps])
    candidate = np.stack([actual[elapsed_s] for elapsed_s in timestamps])
    return compare_ocean_profiles(
        timestamps,
        reference,
        candidate,
        ocean_area,
        season_windows=season_windows,
        orbit_windows=orbit_windows,
    )


def compare_ocean_profiles(
    timestamps: list[int],
    reference: NDArray[np.float64],
    candidate: NDArray[np.float64],
    ocean_area: NDArray[np.float64],
    *,
    season_windows: tuple[tuple[float, float], ...] = (),
    orbit_windows: tuple[tuple[float, float], ...] = (),
) -> dict[str, Any]:
    """Compare temperature on matched ocean snapshot times and latitudes."""
    if not timestamps or any(
        left >= right for left, right in zip(timestamps, timestamps[1:], strict=False)
    ):
        raise ValueError("Expected strictly ordered ocean snapshot times")
    metrics = paired_zonal_statistics(reference, candidate, np.ones(len(timestamps)), ocean_area)
    global_errors = (candidate - reference) @ (ocean_area / ocean_area.sum())
    return {
        "snapshots": len(timestamps),
        "firstElapsedS": timestamps[0],
        "lastElapsedS": timestamps[-1],
        "snapshotMeanTemperatureK": metrics,
        "maxGlobalTemperatureDifferenceK": float(np.abs(global_errors).max()),
        "seasons": [
            paired_ocean_window(timestamps, reference, candidate, ocean_area, start_s, end_s)
            for start_s, end_s in season_windows
        ],
        "orbits": [
            paired_ocean_window(timestamps, reference, candidate, ocean_area, start_s, end_s)
            for start_s, end_s in orbit_windows
        ],
        "orbitDrift": [
            {
                "fromOrbit": index,
                "toOrbit": index + 1,
                **paired_ocean_orbit_drift(
                    timestamps,
                    reference,
                    candidate,
                    ocean_area,
                    first,
                    second,
                ),
            }
            for index, (first, second) in enumerate(
                zip(orbit_windows, orbit_windows[1:], strict=False), 1
            )
        ],
    }


def paired_ocean_window(
    elapsed_s: list[int],
    native: NDArray[np.float64],
    browser: NDArray[np.float64],
    ocean_area: NDArray[np.float64],
    start_s: float,
    end_s: float,
) -> dict[str, Any]:
    """Compare period means without extrapolating beyond matched snapshots."""
    start = max(start_s, elapsed_s[0])
    end = min(end_s, elapsed_s[-1])
    window = {"startS": start_s, "endS": end_s, "coveredS": max(0.0, end - start)}
    if end <= start:
        return window
    return {
        **window,
        "snapshotWindowS": [start, end],
        "mixedLayerTemperatureK": paired_zonal_statistics(
            ocean_time_average(elapsed_s, native, start, end)[None, :],
            ocean_time_average(elapsed_s, browser, start, end)[None, :],
            [1.0],
            ocean_area,
        ),
    }


def ocean_time_average(
    timestamps: list[int], profiles: NDArray[np.float64], start: float, end: float
) -> NDArray[np.float64]:
    if not timestamps[0] <= start < end <= timestamps[-1]:
        raise ValueError("Cannot extrapolate mixed-layer temperature")
    times = [start, *(stamp for stamp in timestamps if start < stamp < end), end]
    samples = np.stack([np.interp(times, timestamps, row) for row in profiles.T])
    return np.trapezoid(samples, times, axis=1) / (end - start)


def paired_ocean_orbit_drift(
    timestamps: list[int],
    reference: NDArray[np.float64],
    candidate: NDArray[np.float64],
    ocean_area: NDArray[np.float64],
    first: tuple[float, float],
    second: tuple[float, float],
) -> dict[str, Any]:
    period = first[1] - first[0]
    if period <= 0 or first[1] != second[0] or second[1] - second[0] != period:
        raise ValueError("Expected consecutive equal-length orbits for the ocean drift comparison")
    phase_start = max(0.0, timestamps[0] - first[0])
    phase_end = min(period, timestamps[-1] - second[0])
    result: dict[str, Any] = {"coveredS": max(0.0, phase_end - phase_start)}
    if phase_end <= phase_start:
        return result

    def change(profiles: NDArray[np.float64]) -> NDArray[np.float64]:
        return ocean_time_average(
            timestamps, profiles, second[0] + phase_start, second[0] + phase_end
        ) - (ocean_time_average(timestamps, profiles, first[0] + phase_start, first[0] + phase_end))

    return {
        **result,
        "commonPhaseWindowS": [phase_start, phase_end],
        "mixedLayerTemperatureChangeK": paired_zonal_statistics(
            change(reference)[None, :],
            change(candidate)[None, :],
            [1.0],
            ocean_area,
        ),
    }
