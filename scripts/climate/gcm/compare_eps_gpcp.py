"""Compare Earth-like first-orbit EPS precipitation with the independent GPCP climatology."""

from __future__ import annotations

import argparse
import calendar
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.gcm.seasonal_validation import DAY_S
from scripts.climate.gcm.collect_eps_seasonal_days import collect_days
from scripts.climate.gcm.make_eps_seasonal_manifest import manifest
from scripts.climate.gcm.verify_eps_stock_pair import digest, read_json, verify_stock_pair

if TYPE_CHECKING:
    from numpy.typing import ArrayLike, NDArray

LATITUDES = 32
LONGITUDES = 64
GPCP_SOURCE = "https://downloads.psl.noaa.gov/Datasets/gpcp/precip.mon.ltm.1981-2010.nc"
GPCP_PERIOD = [1981, 2010]
GPCP_UNITS = "mm/day (equivalent to kg/m²/day of liquid water)"


def orbit_zonal_mean(rates: ArrayLike, interval_s: int, orbit_s: int) -> NDArray[np.float64]:
    values = np.asarray(rates, dtype=np.float64)
    if interval_s <= 0 or orbit_s <= 0 or values.ndim != 2 or values.shape[1] != LATITUDES:
        raise ValueError("Invalid rate profiles or time window")
    count = (orbit_s + interval_s - 1) // interval_s
    covered = values[:count]
    if len(covered) != count:
        raise ValueError("Precipitation output does not cover a complete orbit")
    if not np.isfinite(covered).all() or (covered < 0).any():
        raise ValueError("Precipitation rates must be finite and nonnegative")
    durations = np.minimum(interval_s, orbit_s - np.arange(count) * interval_s)
    return np.average(covered, axis=0, weights=durations)


def native_daily_rates(
    archive: Path, boundary: dict[str, Any], step_s: int, stride: int
) -> NDArray[np.float64]:
    interval_s = step_s * stride
    if interval_s <= 0 or DAY_S % interval_s:
        raise ValueError("Native precipitation windows must divide the browser reporting day")
    per_day = DAY_S // interval_s
    with np.load(archive, allow_pickle=False) as data:
        np.testing.assert_allclose(data["lat"], boundary["latitudesDeg"], rtol=0, atol=1e-8)
        np.testing.assert_allclose(data["lon"], boundary["longitudesDeg"], rtol=0, atol=1e-8)
        time = data["time"]
        if time.ndim != 1 or not time.size or time.size % per_day:
            raise ValueError("Expected complete native precipitation reporting days")
        np.testing.assert_array_equal(time, np.arange(1, time.size + 1) * stride - 1)
        shape = (time.size, LATITUDES, LONGITUDES)
        convective = data["prc"]
        large_scale = data["prl"]
        if convective.shape != shape or large_scale.shape != shape:
            raise ValueError("Native precipitation fields must cover the full T21 grid")
        total = np.add(convective, large_scale, dtype=np.float64)
    if not np.isfinite(total).all() or (total < 0).any():
        raise ValueError("Native total precipitation must be finite and nonnegative")
    return total.reshape(-1, per_day, LATITUDES, LONGITUDES).mean(axis=(1, 3)) * (DAY_S * 1000)


def observation_zonal_mean(
    record: dict[str, Any], latitudes: NDArray[np.float64], weights: NDArray[np.float64]
) -> NDArray[np.float64]:
    if (
        record["source"] != GPCP_SOURCE
        or record["version"] != "GPCP V2.3"
        or record["period"] != GPCP_PERIOD
        or record["units"] != GPCP_UNITS
    ):
        raise ValueError("Expected the NOAA PSL GPCP 1981–2010 reference prepared on T21")
    np.testing.assert_allclose(record["latitudeDeg"], latitudes, rtol=0, atol=1e-8)
    rates = np.asarray(record["zonalMonthlyRate"], dtype=np.float64)
    days = np.asarray(record["meanCalendarDaysByMonth"], dtype=np.float64)
    expected_days = [
        np.mean([calendar.monthrange(year, month)[1] for year in range(1981, 2011)])
        for month in range(1, 13)
    ]
    if rates.shape != (12, LATITUDES) or not np.isfinite(rates).all() or (rates < 0).any():
        raise ValueError("Expected all GPCP monthly rates and their calendar durations")
    np.testing.assert_array_equal(days, expected_days)
    annual = np.average(rates, axis=0, weights=days)
    np.testing.assert_allclose(annual @ weights, record["globalAnnualRate"], rtol=0, atol=1e-12)
    return annual


def compare_profiles(
    reference: NDArray[np.float64], model: NDArray[np.float64], weights: NDArray[np.float64]
) -> dict[str, Any]:
    difference = model - reference
    return {
        "globalRate": float(model @ weights),
        "globalBias": float(difference @ weights),
        "zonalRmsError": float(np.sqrt(difference**2 @ weights)),
        "zonalRate": model.tolist(),
        "zonalBias": difference.tolist(),
    }


def browser_daily_rates(
    checkpoints: Path,
    seasonal: Path,
    scratch: Path,
    weights: NDArray[np.float64],
    stock_request: Path | None = None,
    stock_pair: dict[str, Any] | None = None,
) -> tuple[NDArray[np.float64], dict[str, Any]]:
    verified = scratch / "verified-days"
    count = collect_days(checkpoints, stock_request or seasonal, verified)
    receipt = read_json(verified / "checkpoint-receipt.json")
    plan = receipt["integrationPlan"]
    expected = read_json(seasonal)
    if stock_request is not None:
        if (
            stock_pair is None
            or stock_pair.get("format") != "dreamulator-eps-stock-native-pair-v1"
            or plan.get("mode") != "stock-coupled"
            or stock_pair["requestSha256"] != plan["requestSha256"]
            or stock_pair["nativeSeasonalManifestSha256"] != digest(seasonal)
            or stock_pair["stockCalendar"] != expected["stockCalendar"]
        ):
            raise ValueError("Stock checkpoint does not match the verified native pair")
        matching_surface = True
    else:
        matching_surface = (
            stock_request is None
            and plan.get("hardware") is True
            and plan.get("suite") == "mixed-surface"
            and plan.get("sharedBoundarySha256") == expected["boundarySha256"]
        )
    if receipt["adapter"].get("isFallbackAdapter") is not False or not matching_surface:
        raise ValueError("Expected a non-fallback mixed-surface WebGPU run with the same boundary")
    rates = []
    for day in range(1, count + 1):
        sample = read_json(verified / f"day-{day:06d}.json")
        daily = np.asarray(sample["zonal"]["rainKgPerM2PerDay"], dtype=np.float64)
        if daily.shape != (LATITUDES,) or not np.isfinite(daily).all() or (daily < 0).any():
            raise ValueError("Expected nonnegative precipitation on all T21 latitude bands")
        np.testing.assert_allclose(daily @ weights, sample["rainKgPerM2"], rtol=0, atol=1e-10)
        rates.append(daily)
    return np.asarray(rates, dtype=np.float64), receipt


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stock", type=Path, help="Native Earth run containing MOST.00000")
    parser.add_argument("surface", type=Path)
    parser.add_argument("seasonal", type=Path)
    parser.add_argument("gpcp", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--checkpoints", type=Path, help="Include one full-orbit WebGPU run")
    parser.add_argument(
        "--stock-request", type=Path, help="Initial request for stock-coupled checkpoints"
    )
    parser.add_argument(
        "--stock-capture", type=Path, help="Native cold-start capture used to prepare the request"
    )
    args = parser.parse_args()
    if (args.stock_capture is None) != (args.stock_request is None) or (
        args.stock_request is not None and args.checkpoints is None
    ):
        parser.error("--stock-request and --stock-capture must be used together with --checkpoints")
    from exoplasim import pyburn

    if args.output.exists():
        raise FileExistsError(args.output)
    seasonal = read_json(args.seasonal)
    if seasonal != manifest(args.surface, args.stock):
        raise ValueError("The supplied manifest does not match the native settings and surface")
    clock = seasonal["stockCalendar"]
    step_s = clock["stepS"]
    orbit_s = step_s * clock["stepsPerOrbit"]
    if not 365 * DAY_S <= orbit_s <= 366 * DAY_S:
        raise ValueError("The GPCP comparison requires a terrestrial 365 to 366 day orbit")
    boundary = read_json(args.surface)
    nodes, areas = np.polynomial.legendre.leggauss(LATITUDES)
    latitudes = np.rad2deg(np.arcsin(nodes[::-1]))
    weights = areas[::-1] / 2
    np.testing.assert_allclose(boundary["latitudesDeg"], latitudes, rtol=0, atol=1e-8)
    gpcp = read_json(args.gpcp)
    observation = observation_zonal_mean(gpcp, latitudes, weights)
    reference = read_json(args.stock / "reference.json")
    stride = int(reference["parameters"]["otherargs"]["NSTPW@plasim_namelist"])
    raw_output = args.stock / "MOST.00000"
    stock_pair = (
        verify_stock_pair(
            args.stock, args.surface, args.seasonal, args.stock_capture, args.stock_request
        )
        if args.stock_capture is not None
        else None
    )
    native_sha256 = stock_pair["nativeRawSha256"] if stock_pair else digest(raw_output)
    report: dict[str, Any] = {
        "format": "dreamulator-eps-gpcp-first-orbit-v1",
        "scope": "First orbit versus a 30-year Earth climatology; not an acceptance threshold",
        "units": GPCP_UNITS,
        "seasonalManifestSha256": digest(args.seasonal),
        "elapsedOrbitSeconds": orbit_s,
        "lastReportSecondsUsed": (orbit_s - 1) % DAY_S + 1,
        "latitudeDeg": latitudes.tolist(),
        "observation": {
            "source": gpcp["source"],
            "sourceSha256": gpcp["sourceSha256"],
            "preparedSha256": digest(args.gpcp),
            "period": gpcp["period"],
            "globalRate": float(observation @ weights),
            "zonalRate": observation.tolist(),
        },
    }
    with TemporaryDirectory(prefix=".eps-gpcp-", dir=args.output.parent) as directory:
        scratch = Path(directory)
        browser = None
        if args.checkpoints is not None:
            rates, receipt = browser_daily_rates(
                args.checkpoints, args.seasonal, scratch, weights, args.stock_request, stock_pair
            )
            browser = compare_profiles(
                observation, orbit_zonal_mean(rates, DAY_S, orbit_s), weights
            )
            browser["checkpoint"] = receipt
            if stock_pair is not None:
                browser["nativePair"] = stock_pair
        native_archive = scratch / "native-precipitation.npz"
        pyburn.postprocess(
            str(raw_output),
            str(native_archive),
            variables=["142", "143"],
            times=None,
            timeaverage=False,
        )
        if digest(raw_output) != native_sha256:
            raise ValueError("Native raw output changed during the comparison")
        rates = native_daily_rates(native_archive, boundary, step_s, stride)
        report["native"] = compare_profiles(
            observation, orbit_zonal_mean(rates, DAY_S, orbit_s), weights
        )
        report["native"]["rawOutputSha256"] = native_sha256
        report["browser"] = browser
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(report, output, indent=2, allow_nan=False)
        output.write("\n")


if __name__ == "__main__":
    main()
