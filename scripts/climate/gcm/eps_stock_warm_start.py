"""Validate the native restart clock and the independently encoded browser warm state."""

import base64
import hashlib
import json
import math
import struct
from pathlib import Path
from typing import Any, BinaryIO

import numpy as np
from numpy.typing import NDArray

T21_POINTS = 32 * 64
T21_LEVELS = 10
T21_DEGREES = 22
T21_MODES = T21_DEGREES * (T21_DEGREES + 1) // 2


def _restart_record(stream: BinaryIO) -> bytes | None:
    marker = stream.read(4)
    if not marker:
        return None
    if len(marker) != 4:
        raise ValueError("Truncated native restart marker")
    (size,) = struct.unpack("<I", marker)
    if not 0 < size <= 1_048_576:
        raise ValueError("Unexpected T21 native restart record length")
    payload = stream.read(size)
    if len(payload) != size or stream.read(4) != marker:
        raise ValueError("Truncated native restart or mismatched markers")
    return payload


def _restart_fields(path: Path, wanted: set[str]) -> dict[str, bytes]:
    seen = set()
    fields = {}
    with path.open("rb") as stream:
        while (header := _restart_record(stream)) is not None:
            if len(header) != 16:
                raise ValueError("Invalid native restart variable header")
            name = header.decode("ascii").strip()
            data = _restart_record(stream)
            if not name or name in seen or data is None:
                raise ValueError("Missing or duplicate variable in native restart")
            seen.add(name)
            if name in wanted:
                fields[name] = data
    if fields.keys() != wanted:
        raise ValueError("Expected a complete T21 ten-layer native restart")
    return fields


def native_restart_step(path: Path) -> int:
    dimensions = {"nlat": 32, "nlon": 64, "nlev": T21_LEVELS, "nrsp": 2 * T21_MODES}
    coupling = {"naccua", "naccuo"}
    raw = _restart_fields(path, {*dimensions, *coupling, "nstep", "naccuout"})
    if any(len(data) != 4 for data in raw.values()):
        raise ValueError("Invalid native restart integer width")
    fields = {name: struct.unpack("<i", data)[0] for name, data in raw.items()}
    if any(fields[name] != size for name, size in dimensions.items()):
        raise ValueError("Expected a complete T21 ten-layer native restart")
    if fields["nstep"] < 0 or fields["naccuout"] != 0:
        raise ValueError("Native warm restart must begin at a clean diagnostic window boundary")
    if any(fields[name] != 0 for name in coupling):
        raise ValueError("Native warm restart has unapplied sea coupling fluxes")
    return fields["nstep"]


def verify_warm_land(path: Path, config: dict[str, Any], surface: dict[str, Any]) -> None:
    land = np.asarray(config["dls"]) == 1
    if not land.any():
        return
    raw = _restart_fields(path, {"dtsl", "dtsm", "dalbcl1", "dalbcl2"})
    skin = np.asarray(surface["dts"])
    for key in ("dtsl", "dtsm"):
        saved = np.frombuffer(raw[key], "<f8")
        if saved.shape != (T21_POINTS,) or not np.array_equal(saved[land], skin[land]):
            raise ValueError(f"Native warm land skin history cannot be represented: {key}")
    for band, key in enumerate(("dalbcl1", "dalbcl2")):
        monthly = np.frombuffer(raw[key], "<f8").reshape(14, T21_POINTS)
        if not np.all(monthly[:, land] == config["dgroundalb"][band]):
            raise ValueError(f"Native warm land uses unsupported variable background albedo: {key}")


def _check_field(
    observed: Any,
    expected: Any,
    name: str,
    *,
    encoded: bool = False,
    mask: NDArray[np.bool_] | None = None,
) -> None:
    if encoded:
        if not isinstance(observed, dict) or observed.keys() != {"float64Bytes"}:
            raise ValueError(f"Browser warm checkpoint requires an encoded array: {name}")
        observed = np.frombuffer(base64.b64decode(observed["float64Bytes"], validate=True), "<f8")
    actual = np.asarray(observed)
    reference = np.asarray(expected, dtype=np.float64)
    if (
        actual.dtype.kind not in "fiu"
        or actual.shape != reference.shape
        or not np.isfinite(actual).all()
        or not np.allclose(
            actual if mask is None else actual[mask],
            reference if mask is None else reference[mask],
            rtol=4e-15,
            atol=0,
        )
    ):
        raise ValueError(f"Browser warm checkpoint differs from native state: {name}")


def _check_spectrum(
    observed: dict[str, Any], packed: Any, name: str, *, unit: float = 1, planetary: float = 0
) -> None:
    modes = np.asarray(packed, dtype=np.float64).reshape(T21_MODES, 2)
    real, imaginary = np.zeros(T21_MODES), np.zeros(T21_MODES)
    scale = unit * math.sqrt(2 * math.pi)
    cursor = 0
    for order in range(T21_DEGREES):
        for degree in range(order, T21_DEGREES):
            target = degree * (degree + 1) // 2 + order
            background = planetary if (degree, order) == (1, 0) else 0
            real[target] = (modes[cursor, 0] - background) * scale
            if order:
                imaginary[target] = modes[cursor, 1] * scale
            cursor += 1
    _check_field(observed["real"], real, f"{name}.real", encoded=True)
    _check_field(observed["imaginary"], imaginary, f"{name}.imaginary", encoded=True)


def _check_atmosphere(state: dict[str, Any], trace: dict[str, Any]) -> None:
    atmosphere, scales = trace["atmosphereBefore"], trace["scales"]
    rotation = trace["clock"]["ww"]
    for browser_time, native_time in (("current", "current"), ("previousFiltered", "filtered")):
        dry = state["dry"][browser_time]
        vapor = state["vapor"][browser_time]
        native = atmosphere[native_time]
        if len(vapor) != T21_LEVELS or len(dry["layers"]) != T21_LEVELS:
            raise ValueError(f"Invalid browser warm layers: {native_time}")
        _check_spectrum(dry["logSurfacePressureRatio"], native["logPressure"], f"{native_time}.ps")
        native_layers = {
            key: np.asarray(native[key]).reshape(T21_LEVELS, 2 * T21_MODES) for key in "zdtq"
        }
        for level, (layer, water) in enumerate(zip(dry["layers"], vapor, strict=True)):
            for key, field, value, units, planetary in (
                ("z", "vorticity", layer["vorticity"], rotation, scales["plavor"]),
                ("d", "divergence", layer["divergence"], rotation, 0),
                ("t", "temperature", layer["temperatureAnomalyK"], scales["ct"], 0),
                ("q", "vapor", water, 1, 0),
            ):
                _check_spectrum(
                    value,
                    native_layers[key][level],
                    f"{native_time}.{field}[{level}]",
                    unit=units,
                    planetary=planetary,
                )


def _check_surface(state: dict[str, Any], trace: dict[str, Any]) -> None:
    land_raw = np.asarray(trace["config"]["dls"])
    if land_raw.shape != (T21_POINTS,) or not np.isin(land_raw, [0, 1]).all():
        raise ValueError("Warm native capture does not use a binary T21 land mask")
    land = land_raw == 1
    surface = trace["surfaceBefore"]
    for field, source, scale in (
        ("skinTemperatureK", "xts", 1),
        ("mixedLayerTemperatureK", "xsst", 1),
        ("thicknessM", "xiced", 1),
        ("compactness", "xicecc", 1),
        ("atmosphereIceFraction", "xicec", 1),
        ("snowWaterKgPerM2", "xsnow", 1000),
        ("pendingHeatToIceWPerM2", "xoflux", 1),
    ):
        expected = np.asarray(surface[source]) * scale
        _check_field(state["ocean"][field], expected, field, encoded=True, mask=~land)
    _check_field(
        state["riverWaterKgPerM2"],
        np.asarray(surface["driver"]) * 1000,
        "river storage",
        encoded=True,
    )
    for point, (column, exchange) in enumerate(zip(state["land"], state["exchange"], strict=True)):
        if exchange["land"] is not bool(land[point]) or (column is not None) != land[point]:
            raise ValueError(f"Invalid browser warm land mask at point {point}")
        if column is not None:
            _check_field(column["skinTemperatureK"], surface["dts"][point], "land temperature")
            _check_field(
                column["soilTemperatureK"],
                surface["dsoilt"][point::T21_POINTS],
                "soil heat",
                encoded=True,
            )
            water = surface["dwatc"][point] * 1000
            _check_field(column["soilWaterKgPerM2"], water, "soil water")
            _check_field(column["snowWaterKgPerM2"], surface["dsnowz"][point] * 1000, "land snow")
            _check_field(exchange["availableWaterKgPerM2"], water, "land exchange water")
        elif "availableWaterKgPerM2" in exchange:
            raise ValueError("Browser warm ocean point has a land water store")
    if len(state["land"]) != T21_POINTS:
        raise ValueError("Invalid browser warm surface length")
    exchange = state["exchange"]
    for key, expected in (
        ("skinTemperatureK", surface["dt"][-T21_POINTS:]),
        ("saturationSpecificHumidityKgPerKg", surface["dq"][-T21_POINTS:]),
        ("wetness", surface["drhs"]),
        ("roughnessM", surface["dz0"]),
        ("albedo", np.asarray(surface["dsalb"]).reshape(T21_POINTS, 2)),
    ):
        _check_field([point[key] for point in exchange], expected, f"exchange.{key}")


def verify_warm_checkpoint(
    request: dict[str, Any], trace: dict[str, Any], restart_sha256: str
) -> None:
    saved = json.loads(request["checkpoint"])
    clock = json.loads(request["comparison"])["clock"]
    expected_inputs = {
        "clock": clock,
        "comparisonSha256": hashlib.sha256(request["comparison"].encode("utf-8")).hexdigest(),
        "surfaceSha256": hashlib.sha256(request["surface"].encode("utf-8")).hexdigest(),
        "warmStartSha256": restart_sha256,
    }
    if (
        saved.get("format") != "dreamulator-ourwebeps-stock-coupled-v1"
        or saved.get("inputs") != expected_inputs
        or saved.get("nextStep") != clock["startStep"]
        or saved["state"]["elapsedS"] != 0
    ):
        raise ValueError("Browser warm checkpoint does not identify the paired initial state")
    state = saved["state"]
    _check_atmosphere(state["atmosphere"], trace)
    _check_surface(state["surface"], trace)
    for key, native in (("layerFraction", "dcc"), ("liquidMassFraction", "dql")):
        layers = np.asarray(trace["surfaceBefore"][native]).reshape(T21_LEVELS, T21_POINTS)
        for level, (actual, expected) in enumerate(
            zip(state["radiationCloudHistory"][key], layers, strict=True)
        ):
            _check_field(actual, expected, f"cloud {key}[{level}]", encoded=True)
