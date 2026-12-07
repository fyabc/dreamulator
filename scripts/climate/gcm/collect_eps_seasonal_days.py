"""Copy complete EPS daily reports from one checkpoint into a comparison directory."""

import argparse
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory

DAY_S = 86_400


def collect_days(checkpoints: Path, comparison_input: Path, output: Path) -> int:
    if output.exists():
        raise FileExistsError(output)
    envelope = json.loads((checkpoints / "latest.json").read_text(encoding="utf-8"))
    payload = envelope["payload"]
    if (
        not isinstance(payload, str)
        or hashlib.sha256(payload.encode("utf-8")).hexdigest() != envelope["sha256"]
    ):
        raise ValueError("Checkpoint checksum does not match")
    record = json.loads(payload)
    plan = json.loads(record["planText"])
    last_day = record["day"]
    version = plan["formatVersion"]
    if type(version) is not int or version not in (1, 2):
        raise ValueError("Unsupported checkpoint version")
    if type(last_day) is not int or last_day < 1:
        raise ValueError("Expected a complete day in a supported checkpoint version")

    input_bytes = comparison_input.read_bytes()
    input_sha256 = hashlib.sha256(input_bytes).hexdigest()
    if plan.get("mode") == "stock-coupled":
        if plan["requestSha256"] != input_sha256:
            raise ValueError("Checkpoint and stock request do not match")
        manifest = json.loads(json.loads(input_bytes)["comparison"])["manifest"]
    else:
        if plan["seasonalComparisonSha256"] != input_sha256:
            raise ValueError("Checkpoint and comparison manifest do not match")
        manifest = json.loads(input_bytes)
    calendar = manifest["stockCalendar"]
    step_s = calendar["stepS"]
    start_step = calendar["startStep"]
    if (
        type(step_s) is not int
        or type(start_step) is not int
        or step_s != plan["stepS"]
        or step_s <= 0
        or DAY_S % step_s
        or start_step < 0
    ):
        raise ValueError("Invalid comparison calendar or checkpoint time step")

    with TemporaryDirectory(prefix=".eps-days-", dir=output.parent) as temporary:
        staging = Path(temporary) / "days"
        staging.mkdir()
        report_chain = "0" * 64
        for day in range(1, last_day + 1):
            filename = f"day-{day:06d}.json"
            sample_bytes = (checkpoints / filename).read_bytes()
            if version == 2 or day == last_day:
                digest = hashlib.sha256(sample_bytes).hexdigest()
                if day == last_day and digest != record["sampleDigest"]:
                    raise ValueError(
                        f"Checkpoint daily statistics checksum does not match: {filename}"
                    )
                if version == 2:
                    report_chain = hashlib.sha256(
                        (report_chain + digest).encode("ascii")
                    ).hexdigest()
            sample = json.loads(sample_bytes)
            start_s = (day - 1) * DAY_S
            end_s = day * DAY_S
            window = {
                "fromElapsedS": start_s,
                "untilElapsedS": end_s,
                "firstStockStep": start_step + start_s // step_s,
                "untilStockStep": start_step + end_s // step_s,
            }
            if sample["day"] != day or sample["window"] != window:
                raise ValueError(f"Daily report does not match its elapsed window: {filename}")
            (staging / filename).write_bytes(sample_bytes)
        if version == 2 and report_chain != record.get("reportChainSha256"):
            raise ValueError("Checkpoint daily report chain does not match")
        receipt = {
            "completedDays": last_day,
            "checkpointSha256": envelope["sha256"],
            "integrationPlan": plan,
            "adapter": record["adapter"],
        }
        if version == 2:
            receipt["reportChainSha256"] = report_chain
        (staging / "checkpoint-receipt.json").write_text(
            json.dumps(receipt, indent=2) + "\n", encoding="utf-8"
        )
        staging.rename(output)
    return last_day


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkpoints", type=Path)
    parser.add_argument(
        "comparison_input", type=Path, help="Stock request or legacy seasonal manifest"
    )
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        days = collect_days(args.checkpoints, args.comparison_input, args.output)
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(1, f"{error}\n")
    print(f"Collected {days} complete daily reports in {args.output}")


if __name__ == "__main__":
    main()
