"""Verify an Earth EPS pair and bind the extracted native daily fields to its raw archive."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np

from dreamulator.gcm.fields import file_sha256
from dreamulator.gcm.seasonal_validation import DAY_S
from scripts.climate.gcm.verify_eps_stock_pair import verify_stock_pair


def main() -> None:
    """Write the native fields and their pairing receipt together after all checks pass."""
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("stock", "boundary", "manifest", "capture", "request", "output"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--native-segment", type=int)
    args = parser.parse_args()
    if args.output.exists():
        raise FileExistsError(args.output)
    from exoplasim import pyburn

    pair = verify_stock_pair(
        args.stock,
        args.boundary,
        args.manifest,
        args.capture,
        args.request,
        native_segment=args.native_segment,
    )
    clock = pair["stockCalendar"]
    step_s = clock["stepS"]
    if step_s < 1 or DAY_S % step_s:
        raise ValueError("Expected a whole number of stock steps per Earth reporting day")
    reference = json.loads((args.stock / "reference.json").read_text(encoding="utf-8"))
    stride = int(reference["parameters"]["otherargs"]["NSTPW@plasim_namelist"])
    if stride * step_s != DAY_S:
        raise ValueError("Earth pairing requires native 24-hour surface reports")
    raw = args.stock / f"MOST.{args.native_segment or 0:05d}"
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".earth-native-", dir=args.output.parent) as scratch:
        staging = Path(scratch) / "paired"
        staging.mkdir()
        daily = staging / "native-daily.npz"
        pyburn.postprocess(
            str(raw),
            str(daily),
            variables=["167", "142", "143", "172", "178", "179", "210", "151"],
            times=None,
            timeaverage=False,
        )
        if file_sha256(raw) != pair["nativeRawSha256"]:
            raise ValueError("Native raw output changed during field extraction")
        with np.load(daily, allow_pickle=False) as archive:
            count = len(archive["time"])
            if count < 1:
                raise ValueError("Native archive has no complete daily surface reports")
            np.testing.assert_array_equal(archive["time"], np.arange(1, count + 1) * stride - 1)
        receipt = {
            "format": "dreamulator-earth-native-fields-v1",
            "nativeDailySha256": file_sha256(daily),
            "nativeDays": count,
            "stockPair": pair,
        }
        (staging / "pair.json").write_text(
            json.dumps(receipt, indent=2, allow_nan=False) + "\n", encoding="utf-8"
        )
        staging.rename(args.output)


if __name__ == "__main__":
    main()
