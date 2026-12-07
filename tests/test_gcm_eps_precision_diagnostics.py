import struct
from pathlib import Path

import numpy as np
import pytest

from scripts.climate.gcm.eps_precision_diagnostics import column_errors, prepare_fp64_control
from scripts.climate.gcm.eps_stock_warm_start import (
    T21_LEVELS,
    T21_MODES,
    _restart_fields,
    native_restart_step,
)


def test_reports_dominant_column_without_discarding_full_error() -> None:
    reference = np.zeros((2, 3))
    fp32 = np.array([[0.0, 0.0, 1.0], [0.0, 0.0, 0.0]])
    gpu = np.array([[1.0, 4.0, 2.0], [0.0, 3.0, 0.0]])
    report = column_errors(reference, fp32, gpu)
    assert report["worstColumn"] == {
        "index": 1,
        "webgpuSquaredErrorShare": pytest.approx(25 / 30),
    }
    assert report["full"]["webgpuRms"] == pytest.approx(np.sqrt(30 / 6))
    assert report["full"]["webgpuPointsOff"] == 4
    reduced = report["withoutDominantColumn"]
    assert reduced["webgpuRms"] == pytest.approx(np.sqrt(5 / 4))
    assert reduced["fp32Rms"] == 0.5
    assert reduced["webgpuPointsOff"] == 2


def test_keeps_all_columns_when_no_column_dominates() -> None:
    reference = np.array([2.0, 2.0])
    report = column_errors(reference, reference, reference + 0.5)
    assert report["pointErrorThreshold"] == pytest.approx(2e-5)
    assert report["worstColumn"]["webgpuSquaredErrorShare"] == 0.5
    assert report["withoutDominantColumn"] is None
    assert column_errors(reference, reference, reference)["worstColumn"] is None
    with pytest.raises(ValueError, match="matching finite"):
        column_errors(reference, reference, np.array([1.0, np.nan]))


def _write_restart(path: Path, dtype: str = "<f8") -> dict[str, bytes]:
    metadata = {
        "nlat": 32,
        "nlon": 64,
        "nrsp": 2 * T21_MODES,
        "nlev": T21_LEVELS,
        "nstep": 96,
        "naccuout": 0,
        "naccua": 0,
        "naccuo": 0,
    }
    fields = {key: struct.pack("<i", value) for key, value in metadata.items()}
    fields["st"] = np.zeros((T21_LEVELS, 2 * T21_MODES), dtype=dtype).tobytes()
    fields["stm"] = np.full((T21_LEVELS, 2 * T21_MODES), 0.25, dtype=dtype).tobytes()
    fields["surface"] = b"untouched"

    def record(payload: bytes) -> bytes:
        size = struct.pack("<I", len(payload))
        return size + payload + size

    with path.open("wb") as stream:
        for name, data in fields.items():
            stream.write(record(name.encode("ascii").ljust(16)) + record(data))
    return fields


def test_native_control_changes_only_degree_one_of_both_temperature_levels(tmp_path: Path) -> None:
    source, destination, repeated = (tmp_path / name for name in ("source", "control", "repeat"))
    fields = _write_restart(source)
    original = source.read_bytes()
    receipt = prepare_fp64_control(source, destination, seed=64, coefficient_norm=1e-5)
    assert native_restart_step(destination) == receipt["initialStep"] == 96
    assert source.read_bytes() == original
    assert prepare_fp64_control(source, repeated, seed=64, coefficient_norm=1e-5) == receipt
    assert destination.read_bytes() == repeated.read_bytes()
    contents = _restart_fields(destination, set(fields))
    for name in ("st", "stm"):
        before = np.frombuffer(fields.pop(name), "<f8").reshape(T21_LEVELS, -1)
        after = np.frombuffer(contents.pop(name), "<f8").reshape(T21_LEVELS, -1)
        delta = after - before
        assert list(np.flatnonzero(delta[0])) == receipt["packedIndices"]
        assert np.array_equal(delta, np.broadcast_to(delta[0], delta.shape))
        assert np.linalg.norm(delta[0]) == pytest.approx(1e-5)
    assert fields == contents
    with pytest.raises(FileExistsError):
        prepare_fp64_control(source, source, seed=64, coefficient_norm=1e-5)


def test_rejects_single_precision_restart_and_rounded_away_perturbation(tmp_path: Path) -> None:
    source, destination = tmp_path / "source", tmp_path / "control"
    _write_restart(source, "<f4")
    with pytest.raises(ValueError, match="FP64"):
        prepare_fp64_control(source, destination, seed=64, coefficient_norm=1e-5)
    _write_restart(source)
    with pytest.raises(ValueError, match="rounded away"):
        prepare_fp64_control(source, destination, seed=64, coefficient_norm=1e-30)
    assert not destination.exists()
