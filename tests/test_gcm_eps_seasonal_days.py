import hashlib
import json
from pathlib import Path

import pytest

from scripts.climate.gcm.collect_eps_seasonal_days import collect_days


def write_json(path: Path, data: object) -> bytes:
    content = (json.dumps(data) + "\n").encode("utf-8")
    path.write_bytes(content)
    return content


@pytest.fixture
def run_paths(tmp_path: Path) -> tuple[Path, Path, Path]:
    checkpoints = tmp_path / "checkpoints"
    checkpoints.mkdir()
    manifest = tmp_path / "manifest.json"
    manifest_bytes = write_json(manifest, {"stockCalendar": {"stepS": 900, "startStep": 50}})
    for day in (1, 2, 3):
        write_json(
            checkpoints / f"day-{day:06d}.json",
            {
                "day": day,
                "window": {
                    "fromElapsedS": (day - 1) * 86_400,
                    "untilElapsedS": day * 86_400,
                    "firstStockStep": 50 + (day - 1) * 96,
                    "untilStockStep": 50 + day * 96,
                },
            },
        )
    plan = {
        "formatVersion": 1,
        "stepS": 900,
        "seasonalComparisonSha256": hashlib.sha256(manifest_bytes).hexdigest(),
    }
    last_sample = (checkpoints / "day-000002.json").read_bytes()
    payload = json.dumps(
        {
            "planText": json.dumps(plan),
            "day": 2,
            "sampleDigest": hashlib.sha256(last_sample).hexdigest(),
            "adapter": {"vendor": "fixture"},
        }
    )
    write_json(
        checkpoints / "latest.json",
        {"sha256": hashlib.sha256(payload.encode("utf-8")).hexdigest(), "payload": payload},
    )
    return checkpoints, manifest, tmp_path / "comparison"


def test_ignores_report_written_before_its_checkpoint(run_paths: tuple[Path, Path, Path]) -> None:
    checkpoints, _, output = run_paths
    assert collect_days(*run_paths) == 2
    expected = (checkpoints / "day-000002.json").read_bytes()
    assert (output / "day-000002.json").read_bytes() == expected
    assert not (output / "day-000003.json").exists()


def test_rejects_modified_last_sample(run_paths: tuple[Path, Path, Path]) -> None:
    checkpoints, _, output = run_paths
    write_json(checkpoints / "day-000002.json", {"day": 2})
    with pytest.raises(ValueError, match="daily statistics checksum"):
        collect_days(*run_paths)
    assert not output.exists()


def test_does_not_publish_a_run_with_a_missing_day(run_paths: tuple[Path, Path, Path]) -> None:
    checkpoints, _, output = run_paths
    (checkpoints / "day-000001.json").unlink()
    with pytest.raises(FileNotFoundError, match="day-000001.json"):
        collect_days(*run_paths)
    assert not output.exists()


def test_rejects_different_manifest(run_paths: tuple[Path, Path, Path]) -> None:
    _, manifest, output = run_paths
    write_json(manifest, {"stockCalendar": {"stepS": 450, "startStep": 50}})
    with pytest.raises(ValueError, match="manifest do not match"):
        collect_days(*run_paths)
    assert not output.exists()


def test_rejects_an_earlier_sample_with_the_wrong_clock(run_paths: tuple[Path, Path, Path]) -> None:
    checkpoints, _, output = run_paths
    write_json(checkpoints / "day-000001.json", {"day": 1, "window": {"firstStockStep": 51}})
    with pytest.raises(ValueError, match="elapsed window: day-000001.json"):
        collect_days(*run_paths)
    assert not output.exists()


def test_stock_reports_are_bound_to_original_request(run_paths: tuple[Path, Path, Path]) -> None:
    checkpoints, manifest, output = run_paths
    request = manifest.with_name("request.json")
    inputs = {
        "start": "cold",
        "comparison": json.dumps({"manifest": json.loads(manifest.read_bytes())}),
    }
    request_bytes = write_json(request, inputs)
    latest = checkpoints / "latest.json"
    record = json.loads(json.loads(latest.read_bytes())["payload"])
    record["planText"] = json.dumps(
        {
            "formatVersion": 1,
            "mode": "stock-coupled",
            "stepS": 900,
            "requestSha256": hashlib.sha256(request_bytes).hexdigest(),
        }
    )
    payload = json.dumps(record)
    write_json(
        latest, {"sha256": hashlib.sha256(payload.encode("utf-8")).hexdigest(), "payload": payload}
    )

    reserialized = request.with_name("reserialized.json")
    reserialized.write_text(json.dumps(inputs, indent=2), encoding="utf-8")
    for wrong_input in (manifest, reserialized):
        with pytest.raises(ValueError, match="stock request do not match"):
            collect_days(checkpoints, wrong_input, output)
        assert not output.exists()
    assert collect_days(checkpoints, request, output) == 2


@pytest.mark.parametrize("change", [None, "earlier_report", "missing_chain"])
def test_version_two_binds_all_committed_reports(
    run_paths: tuple[Path, Path, Path], change: str | None
) -> None:
    checkpoints, _, output = run_paths
    latest = checkpoints / "latest.json"
    record = json.loads(json.loads(latest.read_bytes())["payload"])
    plan = json.loads(record["planText"])
    plan["formatVersion"] = 2
    record["planText"] = json.dumps(plan)
    chain = "0" * 64
    for day in (1, 2):
        sample_file = checkpoints / f"day-{day:06d}.json"
        sample_digest = hashlib.sha256(sample_file.read_bytes()).hexdigest()
        chain = hashlib.sha256((chain + sample_digest).encode("ascii")).hexdigest()
    if change != "missing_chain":
        record["reportChainSha256"] = chain
    payload = json.dumps(record)
    write_json(latest, {"payload": payload, "sha256": hashlib.sha256(payload.encode()).hexdigest()})
    if change == "earlier_report":
        earlier = checkpoints / "day-000001.json"
        report = json.loads(earlier.read_bytes())
        report["rainKgPerM2PerDay"] = 900
        write_json(earlier, report)
    if change:
        with pytest.raises(ValueError, match="daily report chain does not match"):
            collect_days(*run_paths)
        assert not output.exists()
    else:
        assert collect_days(*run_paths) == 2
        assert not (output / "day-000003.json").exists()
        receipt = json.loads((output / "checkpoint-receipt.json").read_bytes())
        assert receipt["reportChainSha256"] == chain
