import hashlib
import json
from typing import Any

import pytest

from scripts.climate.gcm.score_eps_stock_seasons import DAY_S, score_seasons

SeasonalExample = tuple[dict[str, Any], dict[str, Any], bytes]


@pytest.fixture
def seasonal_screen() -> SeasonalExample:
    worker = {"chunks": [{"entry": "stockCoupled", "file": "stock.js"}], "viteVersion": "5.4"}
    compact_worker = json.dumps(worker, separators=(",", ":")).encode()
    audit = (json.dumps(worker, indent=2) + "\n").encode()
    thresholds = {
        "format": "dreamulator-eps-native-season-screen-v1",
        "world": "test-world",
        "workerAuditSha256": hashlib.sha256(audit).hexdigest(),
        "nativePair": {"requestSha256": "request", "nativeRawSha256": "native"},
        "nativeOceanSha256": "ocean",
        "requiredDays": 2,
        "seasons": {
            str(longitude): {
                "windowS": [start, start + DAY_S],
                "oceanWindowS": [start + 1000, start + DAY_S - 1000],
                "nativeMean": {"temperatureK[1]": 288.0, "mixedLayerTemperatureK": 290.0},
            }
            for longitude, start in ((0, 0), (90, DAY_S))
        },
        "limits": {
            field: {"absoluteBias": 0.25, "zonalRms": 0.5}
            for field in ("temperatureK[1]", "mixedLayerTemperatureK")
        },
    }
    report = {
        "browserCheckpoint": {
            "adapter": {"isFallbackAdapter": False},
            "checkpointSha256": "checkpoint",
            "reportChainSha256": "reports",
            "completedDays": 2,
            "integrationPlan": {
                "formatVersion": 2,
                "mode": "stock-coupled",
                "requestSha256": "request",
                "workerBuild": {
                    "entry": "stock.js",
                    "sha256": hashlib.sha256(compact_worker).hexdigest(),
                    "viteVersion": worker["viteVersion"],
                },
            },
        },
        "nativePair": thresholds["nativePair"].copy(),
        "nativeReportDays": 1,
        "pairedDays": 2,
        "seasons": [
            {
                "startS": start,
                "endS": start + DAY_S,
                "longitudeDeg": longitude,
                "complete": True,
                "metrics": {"temperatureK": [{"native": 288.0, "bias": -0.25, "zonalRms": 0.5}]},
            }
            for longitude, start in ((0, 0), (90, DAY_S))
        ],
        "oceanSnapshots": {
            "nativeOceanSha256": "ocean",
            "seasons": [
                {
                    "startS": start,
                    "endS": start + DAY_S,
                    "snapshotWindowS": [start + 1000, start + DAY_S - 1000],
                    "mixedLayerTemperatureK": {"native": 290.0, "bias": 0.1, "zonalRms": 0.2},
                }
                for start in (0, DAY_S)
            ],
        },
    }
    return thresholds, report, audit


def _score(
    thresholds: dict[str, Any], report: dict[str, Any], audit: bytes, *, partial: bool = False
) -> dict[str, Any]:
    return score_seasons(
        json.dumps(thresholds).encode(),
        json.dumps(report).encode(),
        audit,
        completed_windows_only=partial,
    )


def test_season_score_distinguishes_equality_and_bias_exceedance(
    seasonal_screen: SeasonalExample,
) -> None:
    thresholds, report, audit = seasonal_screen
    passed = _score(*seasonal_screen)
    assert passed["passedScreen"] is True
    assert passed["measurements"] == 8

    report["seasons"][1]["metrics"]["temperatureK"][0]["bias"] = -0.3
    failed = _score(thresholds, report, audit)
    assert failed["passedScreen"] is False
    assert failed["failures"] == [
        {
            "longitudeDeg": 90,
            "field": "temperatureK[1]",
            "measure": "absoluteBias",
            "value": 0.3,
            "limit": 0.25,
        }
    ]


def test_partial_season_score_does_not_pass_the_full_screen(
    seasonal_screen: SeasonalExample,
) -> None:
    thresholds, report, audit = seasonal_screen
    report["pairedDays"] = report["browserCheckpoint"]["completedDays"] = 1
    report["seasons"][1]["complete"] = False
    report["oceanSnapshots"]["seasons"].pop()
    with pytest.raises(ValueError, match="coverage"):
        _score(thresholds, report, audit)
    partial = _score(thresholds, report, audit, partial=True)
    assert partial["passedScreen"] is None
    assert partial["completedWindowsPassed"] is True
    assert partial["coverage"]["scoredLongitudesDeg"] == [0]
    assert partial["coverage"]["pendingLongitudesDeg"] == [90]


@pytest.mark.parametrize(
    ("mismatch", "message"),
    [
        ("build", "worker"),
        ("fallback", "worker"),
        ("native", "frozen native inputs"),
        ("duplicate", "Duplicated"),
        ("ocean", "ocean time window"),
        ("metric", "metrics are incomplete"),
        ("limit", "Invalid frozen limit"),
    ],
)
def test_score_rejects_unpaired_or_incomplete_inputs(
    seasonal_screen: SeasonalExample, mismatch: str, message: str
) -> None:
    thresholds, report, audit = seasonal_screen
    checkpoint = report["browserCheckpoint"]
    if mismatch == "build":
        checkpoint["integrationPlan"]["workerBuild"]["sha256"] = "other"
    elif mismatch == "fallback":
        checkpoint["adapter"]["isFallbackAdapter"] = True
    elif mismatch == "native":
        report["nativePair"]["nativeRawSha256"] = "other"
    elif mismatch == "duplicate":
        report["oceanSnapshots"]["seasons"].append(report["oceanSnapshots"]["seasons"][0])
    elif mismatch == "ocean":
        report["oceanSnapshots"]["seasons"][0]["snapshotWindowS"][1] -= 1
    elif mismatch == "metric":
        report["seasons"][0]["metrics"].clear()
    else:
        thresholds["limits"]["temperatureK[1]"]["absoluteBias"] = -1
    with pytest.raises(ValueError, match=message):
        _score(thresholds, report, audit)
