"""Report same-input EPS column errors and compare native FP64 perturbation controls."""

import argparse
import hashlib
import json
import math
from io import BytesIO
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray

from scripts.climate.gcm.compare_eps_stock_seasons import (
    compare_profile_windows,
    native_report_days,
    read_native_profiles,
)
from scripts.climate.gcm.eps_stock_warm_start import (
    T21_DEGREES,
    T21_LEVELS,
    T21_MODES,
    _restart_record,
    native_restart_step,
)
from scripts.climate.gcm.make_eps_seasonal_manifest import native_archive_start_step

REFERENCE_AMPLITUDE_FRACTION = 1e-5
CONTROL_FORMAT = "dreamulator-eps-fp64-perturbation-v1"


def _error_metrics(
    fp32: NDArray[np.float64], webgpu: NDArray[np.float64], threshold: float
) -> dict[str, Any]:
    return {
        "fp32Rms": float(np.sqrt(np.mean(fp32**2))),
        "webgpuRms": float(np.sqrt(np.mean(webgpu**2))),
        "fp32PointsOff": int(np.count_nonzero(np.abs(fp32) > threshold)),
        "webgpuPointsOff": int(np.count_nonzero(np.abs(webgpu) > threshold)),
    }


def column_errors(
    native_fp64: NDArray[np.float64],
    native_fp32: NDArray[np.float64],
    webgpu: NDArray[np.float64],
) -> dict[str, Any]:
    """Compare matching fields with columns on the final axis."""
    if (
        native_fp64.ndim not in (1, 2)
        or native_fp64.size == 0
        or native_fp64.shape != native_fp32.shape
        or native_fp64.shape != webgpu.shape
        or not all(np.isfinite(field).all() for field in (native_fp64, native_fp32, webgpu))
    ):
        raise ValueError("Expected matching finite [column] or [level, column] fields")
    scale = float(np.sqrt(np.mean(native_fp64**2)))
    threshold = REFERENCE_AMPLITUDE_FRACTION * scale
    fp32_delta = native_fp32 - native_fp64
    webgpu_delta = webgpu - native_fp64
    squared_by_column = np.sum(webgpu_delta.reshape(-1, webgpu.shape[-1]) ** 2, axis=0)
    total = float(squared_by_column.sum())
    worst = int(np.argmax(squared_by_column))
    share = float(squared_by_column[worst] / total) if total else 0.0
    result = {
        "scale": scale,
        "pointErrorThreshold": threshold,
        "full": _error_metrics(fp32_delta, webgpu_delta, threshold),
        "worstColumn": {"index": worst, "webgpuSquaredErrorShare": share} if total else None,
        "withoutDominantColumn": None,
    }
    if webgpu.shape[-1] > 1 and share > 0.5:
        keep = np.arange(webgpu.shape[-1]) != worst
        result["withoutDominantColumn"] = _error_metrics(
            fp32_delta[..., keep], webgpu_delta[..., keep], threshold
        )
    return result


def _sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _label_native_control(value: Any) -> Any:
    if isinstance(value, dict):
        labels = {"native": "baseline", "browser": "perturbed"}
        return {labels.get(key, key): _label_native_control(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_label_native_control(item) for item in value]
    return value


def prepare_fp64_control(
    source: Path, output: Path, *, seed: int, coefficient_norm: float
) -> dict[str, Any]:
    """Perturb only the real degree-one temperature pattern in both native time levels."""
    if seed < 0 or not math.isfinite(coefficient_norm) or coefficient_norm <= 0:
        raise ValueError("Expected a non-negative seed and a positive finite coefficient norm")
    step = native_restart_step(source)
    original = source.read_bytes()
    modified = bytearray(original)
    direction = np.random.default_rng(seed).normal(size=3)
    offsets = direction / np.linalg.norm(direction) * coefficient_norm
    # ExoPlaSim packs real/imaginary pairs in order-major order. These are
    # degree one at orders zero and one. Degree zero is the global mean.
    indices = [2, 2 * T21_DEGREES, 2 * T21_DEGREES + 1]
    updated = set()
    with BytesIO(original) as stream:
        while (header := _restart_record(stream)) is not None:
            name = header.decode("ascii").strip()
            start = stream.tell() + 4
            raw = _restart_record(stream)
            if name not in ("st", "stm"):
                continue
            if raw is None or len(raw) != T21_LEVELS * 2 * T21_MODES * 8:
                raise ValueError("Expected FP64 T21 temperature spectra in st and stm")
            levels = np.frombuffer(raw, dtype="<f8").reshape(T21_LEVELS, -1).copy()
            before = levels[:, indices]
            after = before + offsets
            if not np.isfinite(levels).all() or not np.isfinite(after).all():
                raise ValueError("Temperature restart or perturbation contains nonfinite data")
            if not np.all(np.any(before != after, axis=1)):
                raise ValueError("Perturbation rounded away in a native temperature layer")
            levels[:, indices] = after
            modified[start : start + len(raw)] = levels.tobytes()
            updated.add(name)
    if updated != {"st", "stm"}:
        raise ValueError("Native restart is missing a temperature time level")

    # Exclusive creation prevents changing either archived input or an existing control.
    stream = output.open("xb")
    try:
        with stream:
            stream.write(modified)
    except OSError:
        output.unlink(missing_ok=True)
        raise
    return {
        "format": CONTROL_FORMAT,
        "initialStep": step,
        "sourceSha256": hashlib.sha256(original).hexdigest(),
        "perturbedSha256": hashlib.sha256(modified).hexdigest(),
        "seed": seed,
        "coefficientNormNativeUnits": coefficient_norm,
        "packedIndices": indices,
        "coefficientOffsetsNativeUnits": offsets.tolist(),
    }


def compare_fp64_control(
    baseline: Path,
    control: Path,
    receipt: dict[str, Any],
    manifest: dict[str, Any],
    *,
    days: int,
) -> dict[str, Any]:
    """Compare original and perturbed native report windows for a common case."""
    step = receipt["initialStep"]
    clock = manifest["stockCalendar"]
    if receipt["format"] != CONTROL_FORMAT or step != clock["startStep"]:
        raise ValueError("Perturbation receipt and scenario have different start states or clocks")
    config_files = (
        {item.name for pattern in ("*_namelist", "*.sra") for item in baseline.glob(pattern)},
        {item.name for pattern in ("*_namelist", "*.sra") for item in control.glob(pattern)},
    )
    if (
        not config_files[0]
        or config_files[0] != config_files[1]
        or any(_sha256(baseline / name) != _sha256(control / name) for name in config_files[0])
    ):
        raise ValueError("Both native arms need identical namelists and surface inputs")

    samples = []
    report_intervals = []
    provenances = []
    for arm, digest in (
        (baseline, receipt["sourceSha256"]),
        (control, receipt["perturbedSha256"]),
    ):
        restart = arm / "plasim_restart"
        if _sha256(restart) != digest or native_restart_step(restart) != step:
            raise ValueError(f"Native run input does not match the perturbation receipt: {arm}")
        header = (arm / "MOST_DIAG.00000").read_text(encoding="utf-8")
        native_archive_start_step(header, step)
        cadence = native_report_days(header, clock["stepS"])
        if days < 1 or days % cadence:
            raise ValueError("Select an integer number of complete native reports")
        archive = arm / "MOST.00000"
        checksum = _sha256(archive)
        profiles, _ = read_native_profiles(
            archive, checksum, clock["stepS"], manifest["radiusM"], days, report_days=cadence
        )
        if len(profiles) != days // cadence:
            raise ValueError("Native run does not cover all requested reports")
        samples.append(profiles)
        report_intervals.append(cadence)
        provenances.append(checksum)
    if report_intervals[0] != report_intervals[1]:
        raise ValueError("Native arms have different reporting cadences")
    baseline_profiles, control_profiles = samples
    fields = {
        field: (
            np.stack([window[field] for window in baseline_profiles]),
            np.stack([window[field] for window in control_profiles]),
        )
        for field in baseline_profiles[0]
    }
    statistics = compare_profile_windows(fields, manifest, report_days=report_intervals[0])
    return {
        "perturbation": receipt,
        "baselineArchiveSha256": provenances[0],
        "controlArchiveSha256": provenances[1],
        **_label_native_control(statistics),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    columns = sub.add_parser("column", help="report full and dominant-column residual errors")
    columns.add_argument("fields", type=Path, help="NPZ with native_fp64, native_fp32 and webgpu")
    restart = sub.add_parser("perturb", help="prepare a native FP64 restart for a control run")
    restart.add_argument("source", type=Path)
    restart.add_argument("output", type=Path)
    restart.add_argument("--seed", type=int, required=True)
    restart.add_argument(
        "--coefficient-norm", type=float, required=True, help="native restart units"
    )
    spread = sub.add_parser("spread", help="compare completed native baseline and perturbed runs")
    spread.add_argument("baseline", type=Path)
    spread.add_argument("control", type=Path)
    spread.add_argument("receipt", type=Path)
    spread.add_argument("manifest", type=Path)
    spread.add_argument("--days", type=int, required=True)
    args = parser.parse_args()

    try:
        if args.command == "column":
            with np.load(args.fields, allow_pickle=False) as file:
                result = column_errors(
                    file["native_fp64"].astype(np.float64),
                    file["native_fp32"].astype(np.float64),
                    file["webgpu"].astype(np.float64),
                )
        elif args.command == "perturb":
            result = prepare_fp64_control(
                args.source, args.output, seed=args.seed, coefficient_norm=args.coefficient_norm
            )
        else:
            result = compare_fp64_control(
                args.baseline,
                args.control,
                json.loads(args.receipt.read_text(encoding="utf-8")),
                json.loads(args.manifest.read_text(encoding="utf-8")),
                days=args.days,
            )
        print(json.dumps(result, indent=2, allow_nan=False))
    except (KeyError, OSError, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
