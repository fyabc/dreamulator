"""Aggregate stock EPS budgets over whole days from one verified report chain."""

from __future__ import annotations

import math
from typing import TYPE_CHECKING, Any

from scripts.climate.gcm.collect_eps_seasonal_days import DAY_S
from scripts.climate.gcm.verify_eps_stock_pair import read_json

if TYPE_CHECKING:
    from pathlib import Path

WATER_SUMS = (
    "nominalAtmosphereWaterExchangeKgPerM2",
    "spectralClockWaterAdjustmentKgPerM2",
    "filterPairSourceKgPerM2",
    "signedFixerSourceKgPerM2",
    "absoluteFixerSourceKgPerM2",
    "atmosphereWaterResidualKgPerM2",
)
ENERGY_SUMS = (
    "externalInputJPerM2",
    "radiativeAndSurfaceFluxJPerM2",
    "snowfallPhaseExportJPerM2",
    "surfaceSublimationPhaseAdjustmentJPerM2",
    "spectralClockAdjustmentJPerM2",
    "humidityRepairLatentJPerM2",
    "timeFilterJPerM2",
    "adiabaticAndHumidityRepairJPerM2",
    "diabaticAndDissipationJPerM2",
    "residualJPerM2",
    "decompositionErrorJPerM2",
)
GROUND_SUMS = ("glacierHeatRemovedJPerM2", "thinIceAdditionalHeatJPerM2", "cutoffIceHeatJPerM2")
GROUND_MAXIMA = (
    "maximumLandWaterResidualKgPerM2",
    "maximumIceSnowResidualKgPerM2",
    "maximumMixedLayerHeatResidualJPerM2",
    "maximumLandHeatResidualJPerM2",
    "maximumIceHeatResidualJPerM2",
)
ATMOSPHERE_MAXIMA = ("maximumSpectralVaporResidualKgPerM2", "maximumColumnWaterResidualKgPerM2")
WATER_STOCK = ("initialPairMeanKgPerM2", "finalPairMeanKgPerM2")
ENERGY_STOCK = ("initialPairMeanJPerM2", "finalPairMeanJPerM2")
BOUNDARY_FLUXES = (
    "evaporationKgPerM2",
    "rainKgPerM2",
    "absorbedSolarWPerM2",
    "outgoingLongwaveWPerM2",
    "netSurfaceHeatWPerM2",
)


def verify_daily_budget(sample: dict[str, float], fluxes: dict[str, float], day: int) -> None:
    def check(field: str, *terms: float, independent_reductions: bool = False) -> None:
        if not all(map(math.isfinite, terms)):
            raise ValueError(f"Nonfinite budget term on day {day}: {field}")
        scale = max(1.0, abs(sample[field]), *(abs(term) for term in terms))
        tolerance = 1e-11 * scale if independent_reductions else 16 * math.ulp(scale)
        if abs(sample[field] - math.fsum(terms)) > tolerance:
            raise ValueError(f"Budget identity failed on day {day}: {field}")

    check(
        "nominalAtmosphereWaterExchangeKgPerM2",
        fluxes["evaporationKgPerM2"],
        -fluxes["rainKgPerM2"],
        independent_reductions=True,
    )
    check(
        "radiativeAndSurfaceFluxJPerM2",
        fluxes["absorbedSolarWPerM2"] * DAY_S,
        -fluxes["outgoingLongwaveWPerM2"] * DAY_S,
        -fluxes["netSurfaceHeatWPerM2"] * DAY_S,
        independent_reductions=True,
    )
    if sample["absoluteFixerSourceKgPerM2"] < abs(sample["signedFixerSourceKgPerM2"]):
        raise ValueError(f"Absolute humidity repair is smaller than its net amount on day {day}")
    check(
        "atmosphereWaterResidualKgPerM2",
        sample[WATER_STOCK[1]],
        -sample[WATER_STOCK[0]],
        -sample["nominalAtmosphereWaterExchangeKgPerM2"],
        -sample["spectralClockWaterAdjustmentKgPerM2"],
        -sample["filterPairSourceKgPerM2"],
        -sample["signedFixerSourceKgPerM2"] / 2,
    )
    check(
        "externalInputJPerM2",
        sample["radiativeAndSurfaceFluxJPerM2"],
        sample["snowfallPhaseExportJPerM2"],
        sample["surfaceSublimationPhaseAdjustmentJPerM2"],
        sample["spectralClockAdjustmentJPerM2"],
    )
    energy_change = (sample[ENERGY_STOCK[1]], -sample[ENERGY_STOCK[0]], -sample["timeFilterJPerM2"])
    check(
        "residualJPerM2",
        *energy_change,
        -sample["externalInputJPerM2"],
        -sample["humidityRepairLatentJPerM2"],
    )
    check(
        "decompositionErrorJPerM2",
        *energy_change,
        -sample["adiabaticAndHumidityRepairJPerM2"],
        -sample["diabaticAndDissipationJPerM2"],
    )


def read_continuous_budgets(days: Path, count: int) -> list[dict[str, float]]:
    def select(report: dict[str, Any], keys: tuple[str, ...], day: int) -> dict[str, float]:
        values: dict[str, float] = {}
        for key in keys:
            value = report.get(key)
            if type(value) not in (int, float) or not math.isfinite(value):
                raise ValueError(f"Missing or nonfinite budget field {key} on day {day}")
            values[key] = value
        return values

    daily: list[dict[str, float]] = []
    for day in range(1, count + 1):
        report = read_json(days / f"day-{day:06d}.json")
        if not isinstance(report, dict):
            raise ValueError(f"Invalid daily budget report on day {day}")
        sample = select(
            report, WATER_STOCK + WATER_SUMS + ATMOSPHERE_MAXIMA + GROUND_SUMS + GROUND_MAXIMA, day
        )
        energy = report.get("atmosphereEnergy")
        if not isinstance(energy, dict):
            raise ValueError(f"Missing atmospheric energy budget on day {day}")
        sample.update(select(energy, ENERGY_STOCK + ENERGY_SUMS, day))
        if daily:
            for initial, final in (WATER_STOCK, ENERGY_STOCK):
                if sample[initial] != daily[-1][final]:
                    raise ValueError(f"Budget discontinuity on day {day}: {initial}")
        if any(sample[key] < 0 for key in GROUND_MAXIMA + ATMOSPHERE_MAXIMA):
            raise ValueError(f"Negative maximum absolute budget residual on day {day}")
        verify_daily_budget(sample, select(report, BOUNDARY_FLUXES, day), day)
        daily.append(sample)
    return daily


def window_budget(daily: list[dict[str, float]], start_s: float, end_s: float) -> dict[str, Any]:
    first = max(0, math.ceil(start_s / DAY_S))
    until = min(len(daily), math.floor(end_s / DAY_S))
    summary: dict[str, Any] = {
        "fromElapsedS": first * DAY_S if until > first else None,
        "untilElapsedS": until * DAY_S if until > first else None,
        "wholeDays": max(0, until - first),
    }
    if until <= first:
        return summary
    window = daily[first:until]
    elapsed_s = (until - first) * DAY_S

    def sums(keys: tuple[str, ...]) -> dict[str, float]:
        return {key: math.fsum(day[key] for day in window) for key in keys}

    def maxima(keys: tuple[str, ...]) -> dict[str, float]:
        return {key: max(day[key] for day in window) for key in keys}

    water = sums(WATER_SUMS)
    water.update(maxima(ATMOSPHERE_MAXIMA))
    water.update(
        {WATER_STOCK[0]: window[0][WATER_STOCK[0]], WATER_STOCK[1]: window[-1][WATER_STOCK[1]]}
    )
    water["changeKgPerM2"] = water[WATER_STOCK[1]] - water[WATER_STOCK[0]]
    water["maximumAbsoluteDailyResidualKgPerM2"] = max(
        abs(day["atmosphereWaterResidualKgPerM2"]) for day in window
    )
    water["sumAbsoluteDailyResidualKgPerM2"] = math.fsum(
        abs(day["atmosphereWaterResidualKgPerM2"]) for day in window
    )

    energy = sums(ENERGY_SUMS)
    energy.update(
        {ENERGY_STOCK[0]: window[0][ENERGY_STOCK[0]], ENERGY_STOCK[1]: window[-1][ENERGY_STOCK[1]]}
    )
    energy["changeJPerM2"] = energy[ENERGY_STOCK[1]] - energy[ENERGY_STOCK[0]]
    energy["meanSignedResidualWPerM2"] = energy["residualJPerM2"] / elapsed_s
    energy["maximumAbsoluteDailyResidualWPerM2"] = (
        max(abs(day["residualJPerM2"]) for day in window) / DAY_S
    )
    energy["meanAbsoluteDailyResidualWPerM2"] = (
        math.fsum(abs(day["residualJPerM2"]) for day in window) / elapsed_s
    )
    return {
        **summary,
        "atmosphereWater": water,
        "atmosphereEnergy": energy,
        "surfaceModules": {**sums(GROUND_SUMS), **maxima(GROUND_MAXIMA)},
    }
