"""Compare two browser T21 runs that differ by exactly one wet-physics switch."""

import argparse
import json
import re
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray

LATITUDE_COUNT = 32
LAYER_COUNT = 10
ZONAL_FIELDS = (
    "rainKgPerM2PerDay",
    "convectiveRainKgPerM2PerDay",
    "absorptionShortwaveWPerM2",
    "outgoingLongwaveWPerM2",
    "cloudCover",
    "precipitableWaterKgPerM2",
    "slabTemperatureK",
    "upperZonalWindMPerS",
)
LAYER_FIELDS = ("cloudFraction", "temperatureK", "specificHumidityKgPerKg")
SWITCHES = {
    "shallowConvection": ("shallowConvectionAreaFraction", "meanShallowAreaFraction"),
    "dryConvectiveAdjustment": ("dryAdjustmentAreaFraction", "meanDryAdjustmentAreaFraction"),
    "radiationPreWetThermodynamics": None,
    "verticalMomentumMixing": None,
}
REQUIRED_PLAN_FIELDS = {
    "browser",
    "launchArgs",
    "endianness",
    "engine",
    "stepS",
    "suite",
    "hardware",
    "software",
    "cpuSpectral",
    "reconstructVerticalVapor",
    "verticalMomentumMixing",
    "syntheticTerrain",
    "seaIce",
    "snow",
    "precipitationEvaporation",
    "aquaplanetStartup",
}
Report = dict[str, Any]
Array = NDArray[np.float64]


def _load_arm(
    reports: list[Report], switch: str, enabled: bool
) -> tuple[Report, Report, list[Report], Array]:
    if not reports:
        raise ValueError("Expected at least one report for each arm")
    first = reports[0]
    plan = first.get("integrationPlan", {})
    adapter = first.get("adapter", {})
    if (
        not REQUIRED_PLAN_FIELDS.issubset(plan)
        or not re.fullmatch(r"[a-f0-9]{64}", plan["engine"])
        or plan.get("suite") not in {"cumulus-convection", "mixed-surface"}
        or plan.get("stepS") not in {450, 900}
        or plan.get("hardware") is not True
        or adapter.get("isFallbackAdapter") is not False
        or plan.get(switch, False) is not enabled
    ):
        raise ValueError("Expected a fingerprinted, fixed-step, hardware T21 report")
    is_seasonal = plan["suite"] == "mixed-surface"
    if is_seasonal and any(
        not isinstance(plan.get(name), str) or not re.fullmatch(r"[a-f0-9]{64}", plan[name])
        for name in ("seasonalComparisonSha256", "sharedBoundarySha256")
    ):
        raise ValueError("Expected fingerprinted seasonal and surface inputs")
    nodes, weights = np.polynomial.legendre.leggauss(LATITUDE_COUNT)
    expected_latitudes = np.rad2deg(np.arcsin(nodes[::-1]))
    samples: list[Report] = []
    for report in reports:
        if report.get("integrationPlan") != plan or report.get("adapter") != adapter:
            raise ValueError("Run settings or adapter changed between segments")
        if report.get(switch, False) is not enabled:
            raise ValueError(f"Report and integration plan disagree on {switch}")
        (case,) = report["cases"]
        if case["stepS"] != plan["stepS"] or report["days"] != len(case["samples"]):
            raise ValueError("Report step or duration does not match the samples")
        latitudes = np.asarray(case["latitudesDeg"], dtype=np.float64)
        if latitudes.shape != expected_latitudes.shape or not np.allclose(
            latitudes, expected_latitudes, rtol=0, atol=1e-7
        ):
            raise ValueError("Expected the ordered T21 Gaussian latitudes")
        for sample in case["samples"]:
            if sample["day"] != len(samples) + 1:
                raise ValueError("Expected contiguous samples starting on day one")
            if is_seasonal:
                window = sample["window"]
                day_start = len(samples) * 86400
                first_step = (
                    samples[0]["window"]["firstStockStep"] if samples else window["firstStockStep"]
                )
                if window != {
                    "fromElapsedS": day_start,
                    "untilElapsedS": day_start + 86400,
                    "firstStockStep": first_step + day_start // plan["stepS"],
                    "untilStockStep": first_step + (day_start + 86400) // plan["stepS"],
                }:
                    raise ValueError("Expected complete seasonal windows in stock step order")
            samples.append(sample)
    paired_plan = {key: value for key, value in plan.items() if key != switch}
    return paired_plan, adapter, samples, weights[::-1] / 2


def _field(samples: list[Report], group: str, name: str, shape: tuple[int, ...]) -> Array:
    values = np.asarray([sample[group][name] for sample in samples], dtype=np.float64)
    if values.shape != (len(samples), *shape) or not np.isfinite(values).all():
        raise ValueError(f"Invalid daily profile: {group}.{name}")
    return values


def _effect(reference: Array, candidate: Array, weights: Array) -> Report:
    delta = candidate - reference
    mean_delta = delta.mean(axis=0)
    return {
        "offMean": (reference.mean(axis=0) @ weights).tolist(),
        "onMean": (candidate.mean(axis=0) @ weights).tolist(),
        "onMinusOffMean": (mean_delta @ weights).tolist(),
        "onMinusOffZonal": mean_delta.tolist(),
        "zonalMeanRms": np.sqrt(mean_delta**2 @ weights).tolist(),
    }


def compare(
    off_reports: list[Report],
    on_reports: list[Report],
    window_days: int = 5,
    *,
    switch: str = "shallowConvection",
) -> Report:
    if switch not in SWITCHES:
        raise ValueError(f"Unknown wet-physics switch: {switch}")
    off_plan, off_adapter, off, weights = _load_arm(off_reports, switch, enabled=False)
    on_plan, on_adapter, on, _ = _load_arm(on_reports, switch, enabled=True)
    if off_plan != on_plan or off_adapter != on_adapter:
        raise ValueError(f"The {switch} switch must be the only difference in run configuration")
    if not off or len(off) != len(on) or window_days < 1:
        raise ValueError("Expected identical nonempty daily windows and a positive window length")
    if any(
        before.get("window") != after.get("window") for before, after in zip(off, on, strict=True)
    ):
        raise ValueError("The pair must cover the same stock steps and elapsed windows")
    coverage_key = SWITCHES[switch]
    coverage = None
    if coverage_key is not None:
        field, _ = coverage_key
        coverage = np.asarray([sample[field] for sample in on])
        if not np.all((coverage >= 0) & (coverage <= 1 + 1e-12)):
            raise ValueError(f"{switch} coverage must be a finite area fraction")
        if any(sample.get(field, 0) != 0 for sample in off):
            raise ValueError(f"The control must not report active {switch}")
    zonal_fields = (
        ZONAL_FIELDS
        if off_plan["suite"] == "cumulus-convection"
        else (
            *(field for field in ZONAL_FIELDS if field != "slabTemperatureK"),
            "surfaceSkinTemperatureK",
            "evaporationKgPerM2PerDay",
        )
    )
    profiles = []
    for group, fields, shape in (
        ("zonal", zonal_fields, (LATITUDE_COUNT,)),
        ("zonalLayers", LAYER_FIELDS, (LAYER_COUNT, LATITUDE_COUNT)),
    ):
        for name in fields:
            profiles.append((name, _field(off, group, name, shape), _field(on, group, name, shape)))

    def window(start: int, end: int) -> Report:
        result = {
            "firstDay": start + 1,
            "lastDay": end,
            "effects": {
                name: _effect(before[start:end], after[start:end], weights)
                for name, before, after in profiles
            },
        }
        if coverage is not None and coverage_key is not None:
            result[coverage_key[1]] = float(coverage[start:end].mean())
        return result

    return {
        "scope": "Controlled browser ablation, not a native climate accuracy score",
        "integrationPlan": off_plan,
        "adapter": off_adapter,
        "switch": switch,
        "fullWindow": window(0, len(off)),
        "windows": [
            window(start, min(start + window_days, len(off)))
            for start in range(0, len(off), window_days)
        ],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--off", type=Path, required=True, nargs="+")
    parser.add_argument("--on", type=Path, required=True, nargs="+")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--window-days", type=int, default=5)
    parser.add_argument("--switch", choices=SWITCHES, default="shallowConvection")
    args = parser.parse_args()

    def load(paths: list[Path]) -> list[Report]:
        return [json.loads(path.read_text(encoding="utf-8")) for path in paths]

    result = compare(load(args.off), load(args.on), args.window_days, switch=args.switch)
    result["sources"] = {
        "off": [path.name for path in args.off],
        "on": [path.name for path in args.on],
    }
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(result, output, indent=2, allow_nan=False)
        output.write("\n")


if __name__ == "__main__":
    main()
