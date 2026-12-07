import json
from pathlib import Path
from typing import Any

import pytest

from scripts.climate.gcm.stock_window_budgets import (
    ATMOSPHERE_MAXIMA,
    DAY_S,
    ENERGY_SUMS,
    GROUND_MAXIMA,
    GROUND_SUMS,
    WATER_SUMS,
    read_continuous_budgets,
    window_budget,
)


def reports() -> list[dict[str, Any]]:
    initial_water, initial_energy = 10.0, 1e9
    result = []
    for offset in (1.0, -1.0, 0.25):
        energy_residual = offset * DAY_S
        final_water = initial_water + 2 + offset
        final_energy = initial_energy + 110 + energy_residual
        result.append(
            {
                **dict.fromkeys(WATER_SUMS + ATMOSPHERE_MAXIMA + GROUND_SUMS + GROUND_MAXIMA, 0.0),
                "initialPairMeanKgPerM2": initial_water,
                "finalPairMeanKgPerM2": final_water,
                "nominalAtmosphereWaterExchangeKgPerM2": 1.0,
                "evaporationKgPerM2": 3.0,
                "rainKgPerM2": 2.0,
                "absorbedSolarWPerM2": 250.0,
                "outgoingLongwaveWPerM2": 240.0,
                "netSurfaceHeatWPerM2": 10.0,
                "spectralClockWaterAdjustmentKgPerM2": 0.25,
                "filterPairSourceKgPerM2": 0.25,
                "signedFixerSourceKgPerM2": 1.0,
                "absoluteFixerSourceKgPerM2": 1.25,
                "atmosphereWaterResidualKgPerM2": offset,
                "maximumLandWaterResidualKgPerM2": abs(offset) * 1e-12,
                "thinIceAdditionalHeatJPerM2": 2.0,
                "atmosphereEnergy": {
                    **dict.fromkeys(ENERGY_SUMS, 0.0),
                    "initialPairMeanJPerM2": initial_energy,
                    "finalPairMeanJPerM2": final_energy,
                    "externalInputJPerM2": 100.0,
                    "snowfallPhaseExportJPerM2": 105.0,
                    "surfaceSublimationPhaseAdjustmentJPerM2": -5.0,
                    "timeFilterJPerM2": 7.0,
                    "humidityRepairLatentJPerM2": 3.0,
                    "diabaticAndDissipationJPerM2": 103.0 + energy_residual,
                    "residualJPerM2": energy_residual,
                },
            }
        )
        initial_water, initial_energy = final_water, final_energy
    return result


def write_reports(directory: Path, samples: list[dict[str, Any]]) -> None:
    for day, report in enumerate(samples, start=1):
        (directory / f"day-{day:06d}.json").write_text(json.dumps(report), encoding="utf-8")


def test_reports_canceling_residuals_and_endpoints(tmp_path: Path) -> None:
    samples = reports()
    write_reports(tmp_path, samples)
    daily = read_continuous_budgets(tmp_path, len(samples))
    prefix = window_budget(daily, 0, 2 * DAY_S)

    assert prefix["wholeDays"] == 2
    water = prefix["atmosphereWater"]
    assert water["changeKgPerM2"] == 4
    assert water["filterPairSourceKgPerM2"] == 0.5
    assert water["absoluteFixerSourceKgPerM2"] == 2.5
    assert water["atmosphereWaterResidualKgPerM2"] == 0
    assert water["maximumAbsoluteDailyResidualKgPerM2"] == 1
    assert water["sumAbsoluteDailyResidualKgPerM2"] == 2
    energy = prefix["atmosphereEnergy"]
    assert energy["changeJPerM2"] == 220
    assert energy["externalInputJPerM2"] == 200
    assert energy["timeFilterJPerM2"] == 14
    assert energy["humidityRepairLatentJPerM2"] == 6
    assert energy["meanSignedResidualWPerM2"] == 0
    assert energy["maximumAbsoluteDailyResidualWPerM2"] == 1
    assert energy["meanAbsoluteDailyResidualWPerM2"] == 1
    assert prefix["surfaceModules"]["maximumLandWaterResidualKgPerM2"] == 1e-12
    assert prefix["surfaceModules"]["thinIceAdditionalHeatJPerM2"] == 4


def test_astronomical_window_only_uses_contained_complete_days(tmp_path: Path) -> None:
    samples = reports()
    write_reports(tmp_path, samples)
    daily = read_continuous_budgets(tmp_path, len(samples))
    period = window_budget(daily, 0.125, 3 * DAY_S - 0.125)
    assert period["wholeDays"] == 1
    assert period["fromElapsedS"] == DAY_S
    assert period["untilElapsedS"] == 2 * DAY_S
    assert period["atmosphereEnergy"]["meanSignedResidualWPerM2"] == -1
    assert window_budget(daily, 1, 2 * DAY_S - 1) == {
        "fromElapsedS": None,
        "untilElapsedS": None,
        "wholeDays": 0,
    }


@pytest.mark.parametrize("fault", ("water", "energy", "nan", "missing"))
def test_rejects_gaps_and_invalid_samples(tmp_path: Path, fault: str) -> None:
    samples = reports()
    second = samples[1]
    if fault == "water":
        second["initialPairMeanKgPerM2"] += 1
    elif fault == "energy":
        second["atmosphereEnergy"]["initialPairMeanJPerM2"] += 1
    elif fault == "nan":
        second["atmosphereEnergy"]["timeFilterJPerM2"] = float("nan")
    else:
        del second["filterPairSourceKgPerM2"]
    write_reports(tmp_path, samples)
    with pytest.raises(ValueError, match="day 2"):
        read_continuous_budgets(tmp_path, len(samples))


@pytest.mark.parametrize(
    ("section", "field", "error"),
    (
        (None, "rainKgPerM2", "nominalAtmosphereWaterExchangeKgPerM2"),
        (None, "absorbedSolarWPerM2", "radiativeAndSurfaceFluxJPerM2"),
        (None, "atmosphereWaterResidualKgPerM2", "atmosphereWaterResidualKgPerM2"),
        (None, "absoluteFixerSourceKgPerM2", "Absolute humidity repair"),
        ("atmosphereEnergy", "externalInputJPerM2", "externalInputJPerM2"),
        ("atmosphereEnergy", "residualJPerM2", "residualJPerM2"),
        ("atmosphereEnergy", "decompositionErrorJPerM2", "decompositionErrorJPerM2"),
    ),
)
def test_rejects_inconsistent_daily_budgets(
    tmp_path: Path, section: str | None, field: str, error: str
) -> None:
    samples = reports()
    report = samples[1] if section is None else samples[1][section]
    report[field] -= 0.5
    write_reports(tmp_path, samples)
    with pytest.raises(ValueError, match=error):
        read_continuous_budgets(tmp_path, len(samples))
