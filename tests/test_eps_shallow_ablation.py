import numpy as np
import pytest

from scripts.climate.gcm.compare_eps_shallow_ablation import (
    LATITUDE_COUNT,
    LAYER_COUNT,
    LAYER_FIELDS,
    ZONAL_FIELDS,
    Report,
    compare,
)


def _report(shallow: bool, *days: int) -> Report:
    nodes, _ = np.polynomial.legendre.leggauss(LATITUDE_COUNT)
    latitudes = np.rad2deg(np.arcsin(nodes[::-1])).tolist()
    plan = {
        "engine": "a" * 64,
        "browser": "test-browser",
        "launchArgs": [],
        "endianness": 1,
        "suite": "cumulus-convection",
        "hardware": True,
        "software": False,
        "cpuSpectral": False,
        "stepS": 900,
        "reconstructVerticalVapor": True,
        "verticalMomentumMixing": False,
        "syntheticTerrain": False,
        "seaIce": True,
        "snow": True,
        "precipitationEvaporation": True,
        "aquaplanetStartup": "native-comparison",
    }
    if shallow:
        plan["shallowConvection"] = True
    samples = []
    for day in days:
        profile = [float(day + (2 if shallow else 0))] * LATITUDE_COUNT
        samples.append(
            {
                "day": day,
                "shallowConvectionAreaFraction": 0.1 if shallow else 0,
                "zonal": {name: profile for name in ZONAL_FIELDS},
                "zonalLayers": {name: [profile] * LAYER_COUNT for name in LAYER_FIELDS},
            }
        )
    return {
        "adapter": {"isFallbackAdapter": False, "vendor": "test-gpu"},
        "integrationPlan": plan,
        "shallowConvection": shallow,
        "days": len(days),
        "cases": [{"stepS": 900, "latitudesDeg": latitudes, "samples": samples}],
    }


def test_compares_matching_daily_windows_across_checkpoint_segments() -> None:
    result = compare([_report(False, 1, 2)], [_report(True, 1), _report(True, 2)], window_days=1)
    assert result["fullWindow"]["meanShallowAreaFraction"] == pytest.approx(0.1)
    effects = result["fullWindow"]["effects"]
    assert effects["rainKgPerM2PerDay"]["offMean"] == pytest.approx(1.5)
    assert effects["rainKgPerM2PerDay"]["onMinusOffMean"] == pytest.approx(2.0)
    assert effects["temperatureK"]["zonalMeanRms"] == pytest.approx([2.0] * LAYER_COUNT)
    assert [window["firstDay"] for window in result["windows"]] == [1, 2]


@pytest.mark.parametrize("key,value", [("engine", "b" * 64), ("snow", False)])
def test_rejects_unmatched_source_or_physics(key: str, value: str | bool) -> None:
    on = _report(True, 1)
    on["integrationPlan"][key] = value
    with pytest.raises(ValueError, match="only difference"):
        compare([_report(False, 1)], [on])


def test_rejects_incomplete_window_and_missing_provenance() -> None:
    with pytest.raises(ValueError, match="contiguous"):
        compare([_report(False, 1, 2)], [_report(True, 1, 3)])
    on = _report(True, 1)
    del on["integrationPlan"]["seaIce"]
    with pytest.raises(ValueError, match="fingerprinted"):
        compare([_report(False, 1)], [on])


def _seasonal_report(switch: str, on: bool, first_stock_step: int = 34560) -> Report:
    report = _report(False, 1)
    report["integrationPlan"].update(
        suite="mixed-surface",
        seasonalComparisonSha256="b" * 64,
        sharedBoundarySha256="c" * 64,
    )
    if on:
        report["integrationPlan"][switch] = report[switch] = True
    sample = report["cases"][0]["samples"][0]
    sample["window"] = {
        "fromElapsedS": 0,
        "untilElapsedS": 86400,
        "firstStockStep": first_stock_step,
        "untilStockStep": first_stock_step + 96,
    }
    for field in ("surfaceSkinTemperatureK", "evaporationKgPerM2PerDay"):
        sample["zonal"][field] = [2.0 if on else 1.0] * LATITUDE_COUNT
    if switch == "dryConvectiveAdjustment" and on:
        sample["dryAdjustmentAreaFraction"] = 0.2
    return report


@pytest.mark.parametrize(
    "switch", ["dryConvectiveAdjustment", "radiationPreWetThermodynamics", "verticalMomentumMixing"]
)
def test_seasonal_pair_scores_only_the_selected_switch(switch: str) -> None:
    on = _seasonal_report(switch, True)
    off = _seasonal_report(switch, False)
    result = compare([off], [on], switch=switch)
    assert result["switch"] == switch
    effects = result["fullWindow"]["effects"]
    assert effects["evaporationKgPerM2PerDay"]["onMinusOffMean"] == pytest.approx(1)
    assert result["fullWindow"].get("meanDryAdjustmentAreaFraction") == (
        pytest.approx(0.2) if switch == "dryConvectiveAdjustment" else None
    )


def test_rejects_mismatched_seasonal_inputs_and_stock_steps() -> None:
    switch = "radiationPreWetThermodynamics"
    off = _seasonal_report(switch, False)
    on = _seasonal_report(switch, True, first_stock_step=34561)
    with pytest.raises(ValueError, match="same stock steps"):
        compare([off], [on], switch=switch)
    on["integrationPlan"]["sharedBoundarySha256"] = "d" * 64
    with pytest.raises(ValueError, match="only difference"):
        compare([off], [on], switch=switch)
