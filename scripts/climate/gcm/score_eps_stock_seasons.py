"""Score a verified seasonal comparison against frozen native precision limits."""

import argparse
import hashlib
import json
import math
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from scripts.climate.gcm.collect_eps_seasonal_days import DAY_S


def _digest(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _flatten(metrics: dict[str, Any]) -> Iterator[tuple[str, dict[str, float]]]:
    for field, value in sorted(metrics.items()):
        if isinstance(value, list):
            for level, stats in enumerate(value, 1):
                yield f"{field}[{level}]", stats
        else:
            yield field, value


def _windows(rows: list[dict[str, Any]]) -> dict[tuple[float, float], dict[str, Any]]:
    indexed = {}
    for row in rows:
        window = (row["startS"], row["endS"])
        if window in indexed:
            raise ValueError("Duplicated browser comparison window")
        indexed[window] = row
    return indexed


def score_seasons(
    frozen_bytes: bytes,
    report_bytes: bytes,
    audit_bytes: bytes,
    *,
    completed_windows_only: bool = False,
) -> dict[str, Any]:
    frozen, report, audit = map(json.loads, (frozen_bytes, report_bytes, audit_bytes))
    if frozen["format"] != "dreamulator-eps-native-season-screen-v1":
        raise ValueError("Unsupported frozen seasonal screen format")
    audit_digest = _digest(json.dumps(audit, separators=(",", ":"), ensure_ascii=False).encode())
    entries = [chunk["file"] for chunk in audit["chunks"] if chunk["entry"] == "stockCoupled"]
    checkpoint = report["browserCheckpoint"]
    plan = checkpoint["integrationPlan"]
    ocean = report["oceanSnapshots"]
    paired_days = report["pairedDays"]
    if (
        _digest(audit_bytes) != frozen["workerAuditSha256"]
        or entries != [plan["workerBuild"]["entry"]]
        or plan["workerBuild"]["sha256"] != audit_digest
        or plan["workerBuild"]["viteVersion"] != audit["viteVersion"]
        or plan["mode"] != "stock-coupled"
        or plan["formatVersion"] != 2
        or not checkpoint.get("reportChainSha256")
        or checkpoint["adapter"]["isFallbackAdapter"] is not False
        or plan["requestSha256"] != frozen["nativePair"]["requestSha256"]
        or report["nativePair"] != frozen["nativePair"]
        or ocean["nativeOceanSha256"] != frozen["nativeOceanSha256"]
        or report["nativeReportDays"] != 1
        or not 0 < paired_days <= checkpoint["completedDays"]
        or (not completed_windows_only and paired_days < frozen["requiredDays"])
    ):
        raise ValueError("Comparison does not match the frozen native inputs, worker, and coverage")

    atmosphere = _windows([row for row in report["seasons"] if row["complete"]])
    oceans = _windows(ocean["seasons"])
    failures = []
    measurements = 0
    covered_longitudes = []
    pending_longitudes = []
    for longitude, expected in frozen["seasons"].items():
        start_s, end_s = expected["windowS"]
        if completed_windows_only and end_s > paired_days * DAY_S:
            pending_longitudes.append(int(longitude))
            continue
        window = (start_s, end_s)
        if not 0 <= start_s < end_s <= paired_days * DAY_S or not (
            window in atmosphere and window in oceans
        ):
            raise ValueError(f"Missing complete atmosphere and ocean coverage: {longitude} degrees")
        air, sea = atmosphere[window], oceans[window]
        if (
            air["longitudeDeg"] != int(longitude)
            or sea["snapshotWindowS"] != expected["oceanWindowS"]
        ):
            raise ValueError("Seasonal longitude or ocean time window differs from the reference")
        covered_longitudes.append(int(longitude))
        metrics = dict(
            _flatten({**air["metrics"], "mixedLayerTemperatureK": sea["mixedLayerTemperatureK"]})
        )
        if metrics.keys() != frozen["limits"].keys():
            raise ValueError("Browser seasonal metrics are incomplete or use a different grid")
        for field, limits in frozen["limits"].items():
            stats = metrics[field]
            if not math.isclose(
                stats["native"], expected["nativeMean"][field], rel_tol=1e-12, abs_tol=1e-12
            ):
                raise ValueError(f"Native mean differs from the reference at {longitude}°: {field}")
            measures = {"absoluteBias": abs(stats["bias"]), "zonalRms": stats["zonalRms"]}
            for measure, value in measures.items():
                limit = limits[measure]
                if not math.isfinite(value) or value < 0:
                    raise ValueError(f"Invalid measured difference: {field} {measure}")
                if not math.isfinite(limit) or limit < 0:
                    raise ValueError(f"Invalid frozen limit: {field} {measure}")
                measurements += 1
                if value > limit:
                    failures.append(
                        {
                            "longitudeDeg": int(longitude),
                            "field": field,
                            "measure": measure,
                            "value": value,
                            "limit": limit,
                        }
                    )
    if not covered_longitudes or not measurements:
        raise ValueError("No complete preregistered season with measurements has been reported yet")
    result = {
        "world": frozen["world"],
        "passedScreen": not failures,
        "measurements": measurements,
        "frozenSha256": _digest(frozen_bytes),
        "comparisonSha256": _digest(report_bytes),
        "checkpointSha256": checkpoint["checkpointSha256"],
        "failures": failures,
    }
    if completed_windows_only:
        result.update(
            passedScreen=None,
            completedWindowsPassed=not failures,
            coverage={
                "pairedDays": paired_days,
                "requiredDays": frozen["requiredDays"],
                "scoredLongitudesDeg": covered_longitudes,
                "pendingLongitudesDeg": pending_longitudes,
            },
        )
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("frozen_screen", type=Path)
    parser.add_argument("comparison", type=Path)
    parser.add_argument("worker_audit", type=Path)
    parser.add_argument("--completed-windows-only", action="store_true")
    args = parser.parse_args()
    result = score_seasons(
        args.frozen_screen.read_bytes(),
        args.comparison.read_bytes(),
        args.worker_audit.read_bytes(),
        completed_windows_only=args.completed_windows_only,
    )
    print(json.dumps(result, indent=2, allow_nan=False))
    raise SystemExit(2 if result["failures"] else 0)


if __name__ == "__main__":
    main()
