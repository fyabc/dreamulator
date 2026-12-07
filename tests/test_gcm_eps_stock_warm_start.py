import base64
import hashlib
import json
import struct
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from scripts.climate.gcm.eps_stock_warm_start import (
    T21_LEVELS,
    T21_MODES,
    T21_POINTS,
    native_restart_step,
    verify_warm_checkpoint,
    verify_warm_land,
)
from scripts.climate.gcm.make_eps_seasonal_manifest import native_archive_start_step
from scripts.climate.gcm.verify_eps_stock_pair import warm_archive_parent


def write_restart(path: Path, variables: dict[str, bytes]) -> None:
    def record(value: bytes) -> bytes:
        size = struct.pack("<I", len(value))
        return size + value + size

    with path.open("wb") as output:
        for key, data in variables.items():
            output.write(record(key.encode("ascii").ljust(16)))
            output.write(record(data))


@pytest.mark.parametrize("fault", [None, "naccuout", "naccua", "naccuo", "nrsp", "marker"])
def test_restart_requires_a_clean_window_and_no_unapplied_coupling(
    tmp_path: Path, fault: str | None
) -> None:
    restart = tmp_path / "plasim_restart"
    fields = {
        "nlat": 32,
        "nlon": 64,
        "nrsp": 2 * T21_MODES,
        "nlev": T21_LEVELS,
        "nstep": 1_036_800,
        "naccuout": 0,
        "naccua": 0,
        "naccuo": 0,
        "naccuoce": 31,
    }
    if fault in fields:
        fields[fault] += 1
    write_restart(restart, {key: struct.pack("<i", value) for key, value in fields.items()})
    if fault == "marker":
        restart.write_bytes(restart.read_bytes()[:-1])
    if fault:
        with pytest.raises(ValueError, match="window|coupling|T21|markers"):
            native_restart_step(restart)
        return
    assert native_restart_step(restart) == 1_036_800

    previous = tmp_path / "MOST_REST.00029"
    previous.write_bytes(restart.read_bytes())
    archive = {"first_segment": 29, "segments": 2}
    assert warm_archive_parent(tmp_path, archive, tmp_path, 30) == (
        1_036_800,
        hashlib.sha256(previous.read_bytes()).hexdigest(),
    )
    with pytest.raises(ValueError, match="final native segment"):
        warm_archive_parent(tmp_path, archive, tmp_path, 29)
    previous.write_bytes(b"wrong parent restart")
    with pytest.raises(ValueError, match="parent restart"):
        warm_archive_parent(tmp_path, archive, tmp_path, 30)


def test_archive_clock_reads_fixed_width_overflow_only_with_matching_binary_clock() -> None:
    assert native_archive_start_step(" Initial step number : 829440 \n", 829_440) == 829_440
    assert native_archive_start_step(" Initial step number : ****** \n", 1_036_800) == 1_036_800
    for printed, step in (("******", 829_440), ("829441", 829_440)):
        with pytest.raises(ValueError, match="parent restart step"):
            native_archive_start_step(f" Initial step number : {printed}", step)


@pytest.mark.parametrize("fault", [None, "skin", "albedo"])
def test_warm_land_checks_both_native_skin_levels_and_every_background_month(
    tmp_path: Path, fault: str | None
) -> None:
    path = tmp_path / "plasim_restart"
    land = np.zeros(T21_POINTS)
    land[9] = 1
    skin = np.full(T21_POINTS, 267.5, dtype="<f8")
    previous = skin.copy()
    visible = np.full((14, T21_POINTS), 0.2, dtype="<f8")
    infrared = np.full((14, T21_POINTS), 0.3, dtype="<f8")
    if fault == "skin":
        previous[9] += 0.5
    if fault == "albedo":
        infrared[13, 9] += 0.01
    write_restart(
        path,
        {
            "dtsl": skin.tobytes(),
            "dtsm": previous.tobytes(),
            "dalbcl1": visible.tobytes(),
            "dalbcl2": infrared.tobytes(),
        },
    )
    config = {"dls": land, "dgroundalb": [0.2, 0.3]}
    if fault:
        with pytest.raises(ValueError, match=fault):
            verify_warm_land(path, config, {"dts": skin})
    else:
        verify_warm_land(path, config, {"dts": skin})


def encoded_field(count: int, value: float = 0) -> dict[str, str]:
    payload = np.full(count, value, dtype="<f8").tobytes()
    return {"float64Bytes": base64.b64encode(payload).decode("ascii")}


@pytest.mark.parametrize("fault", [None, "clock", "digest", "spectrum", "cloud", "ocean", "list"])
def test_warm_browser_start_is_matched_by_contents_not_just_digest(fault: str | None) -> None:
    clock = {"startStep": 829_440}
    comparison = json.dumps({"clock": clock})
    state = np.zeros(T21_POINTS)
    native_air = {field: np.zeros(2 * T21_MODES * T21_LEVELS) for field in "zdtq"}
    native_air["logPressure"] = np.zeros(2 * T21_MODES)
    trace = {
        "clock": {"ww": 1},
        "scales": {"plavor": 0, "ct": 1},
        "config": {"dls": state},
        "atmosphereBefore": {"current": native_air, "filtered": native_air},
        "surfaceBefore": {
            **dict.fromkeys(("xiced", "xicecc", "xicec", "xsnow", "xoflux", "driver"), state),
            **dict.fromkeys(("xts", "xsst", "dt"), np.full(T21_POINTS, 280)),
            **dict.fromkeys(("drhs", "dq", "dz0"), np.full(T21_POINTS, 0.5)),
            "dsalb": np.full(2 * T21_POINTS, 0.1),
            **dict.fromkeys(("dcc", "dql"), np.zeros(T21_LEVELS * T21_POINTS)),
        },
    }
    spectrum = {"real": encoded_field(T21_MODES), "imaginary": encoded_field(T21_MODES)}
    layer = dict.fromkeys(("vorticity", "divergence", "temperatureAnomalyK"), spectrum)
    dry = {"logSurfacePressureRatio": spectrum, "layers": [layer] * T21_LEVELS}
    supplies = [encoded_field(T21_POINTS)] * T21_LEVELS
    exchange = {
        "land": False,
        "skinTemperatureK": 280,
        "wetness": 0.5,
        "roughnessM": 0.5,
        "saturationSpecificHumidityKgPerKg": 0.5,
        "albedo": [0.1, 0.1],
    }
    checkpoint: dict[str, Any] = {
        "format": "dreamulator-ourwebeps-stock-coupled-v1",
        "nextStep": 829_440,
        "inputs": {
            "clock": clock,
            "comparisonSha256": hashlib.sha256(comparison.encode()).hexdigest(),
            "surfaceSha256": hashlib.sha256(b"{}").hexdigest(),
            "warmStartSha256": "a" * 64,
        },
        "state": {
            "elapsedS": 0,
            "atmosphere": {
                "dry": dict.fromkeys(("current", "previousFiltered"), dry),
                "vapor": dict.fromkeys(("current", "previousFiltered"), [spectrum] * T21_LEVELS),
            },
            "surface": {
                "riverWaterKgPerM2": encoded_field(T21_POINTS),
                "ocean": {
                    **dict.fromkeys(
                        ("skinTemperatureK", "mixedLayerTemperatureK"),
                        encoded_field(T21_POINTS, 280),
                    ),
                    **dict.fromkeys(
                        (
                            "thicknessM",
                            "compactness",
                            "atmosphereIceFraction",
                            "snowWaterKgPerM2",
                            "pendingHeatToIceWPerM2",
                        ),
                        encoded_field(T21_POINTS),
                    ),
                },
                "land": [None] * T21_POINTS,
                "exchange": [exchange] * T21_POINTS,
            },
            "radiationCloudHistory": {"layerFraction": supplies[:], "liquidMassFraction": supplies},
        },
    }
    if fault == "clock":
        checkpoint["nextStep"] += 1
    if fault == "digest":
        checkpoint["inputs"]["warmStartSha256"] = "b" * 64
    if fault == "spectrum":
        spectrum["real"] = encoded_field(T21_MODES, 1e-10)
    if fault == "cloud":
        checkpoint["state"]["radiationCloudHistory"]["layerFraction"][0] = encoded_field(
            T21_POINTS, 0.1
        )
    if fault == "ocean":
        checkpoint["state"]["surface"]["ocean"]["thicknessM"] = encoded_field(T21_POINTS, 0.1)
    if fault == "list":
        checkpoint["state"]["surface"]["riverWaterKgPerM2"] = state.tolist()
    request = {"checkpoint": json.dumps(checkpoint), "surface": "{}", "comparison": comparison}
    if fault:
        with pytest.raises(ValueError, match="initial state|differs|encoded array"):
            verify_warm_checkpoint(request, trace, "a" * 64)
    else:
        verify_warm_checkpoint(request, trace, "a" * 64)
