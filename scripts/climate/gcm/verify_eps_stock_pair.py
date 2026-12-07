"""Verify an independently encoded stock-coupled request against a native seasonal archive."""

import argparse
import hashlib
import json
import math
import re
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray
from scipy.special import lpmv

from scripts.climate.gcm.eps_stock_warm_start import (
    native_restart_step,
    verify_warm_checkpoint,
    verify_warm_land,
)
from scripts.climate.gcm.make_eps_seasonal_manifest import (
    INTERNAL_AQUAPLANET_BOUNDARY,
    MASK_AND_TERRAIN,
    diagnostic_value,
    manifest,
)

LATITUDES = 32
LONGITUDES = 64
_EXECUTABLE = "most_plasim_t21_l10_p1.x"
_RUN_LENGTH = re.compile(rb"(?im)^[ \t]*N_RUN_STEPS[ \t]*=[ \t]*[0-9]+[ \t]*\r?\n")
STOCK_TAU = 2 * 3.14159265359
STOCK_PHYSICS = {
    "KICK": 0,
    "NDESERT": 0,
    "DTTL": 0,
    "ALR": 0.0065,
    "DTROP": 12_000,
    "DTTRP": 2,
    "TGR": 288,
    "PNU": 0.1,
    "NADV": 1,
    "NEQSIG": 1,
    "NQSPEC": 1,
    "NFIXER": 1,
    "NDHEAT": 1,
    "NFLUX": 1,
    "NHORDIF": 1,
    "NFILTER": 0,
    "NRDRAG": 0,
    "NVDIFF": 1,
    "NSHFL": 1,
    "NEVAP": 1,
    "NSTRESS": 1,
    "NTSA": 2,
    "ZUMIN": 1,
    "VDIFF_LAMM": 160,
    "VDIFF_B": 5,
    "VDIFF_C": 5,
    "VDIFF_D": 5,
    "NUDGE": 0,
    "NVEG": 0,
    "NSTRATOSPONGE": 0,
    "NSPONGE": 0,
    "L_AERO": 0,
    "NRAD": 1,
    "NSOL": 1,
    "NDCYCLE": 1,
    "NO3": 0,
    "NSWR": 1,
    "NLWR": 1,
    "NPBROADEN": 1,
    "TPOFMT": 1,
    "NCLOUDS": 1,
    "NSWRCL": 1,
    "NRADICE": 1,
    "TSWR1": 0.077,
    "TSWR2": 0.065,
    "TSWR3": 0.0055,
    "CLGRAY": -1,
    "ACLLWR": 0.1,
    "NPRL": 1,
    "NPRC": 1,
    "NCSURF": 1,
    "NDCA": 1,
    "NMOMENT": 0,
    "NSHALLOW": 1,
    "KBETA": 1,
    "NBETA": 3,
    "RHBETA": 0,
    "PDEEP": 999_999,
    "PDEEPTH": 70_000,
    "RKSHALLOW": 10,
    "CLWCRIT1": -0.1,
    "CLWCRIT2": 0,
    "NSTORAIN": 0,
    "NEVAPPREC": 1,
    "GAMMA": 0.01,
    "NCARBON": 0,
    "NGLACIER": 0,
    "NWETSOIL": 0,
    "NLANDT": 1,
    "NLANDW": 1,
    "DSMAX": 5,
    "DRHSFULL": 0.4,
    "NWATCINI": 1,
    "DWATCINI": 0,
    "DZTOP": 0.2,
    "SOILCAP": 2_400_000,
    "CHARNOCK": 0.018,
    "DZ0SEA": 1.5e-5,
    "DZ0ICE": 0.001,
    "DRHSSEA": 1,
    "DRHSICE": 1,
    "NCPL_ATMOS_ICE": 1,
    "NCPL_ICE_OCEAN": 1,
    "NFLUKO": 0,
    "NICE": 1,
    "NSEAICE": 1,
    "NSNOW": 1,
    "NTSKIN": 1,
    "XMIND": 0.1,
    "XMAXD": 9,
    "THICEC": 0.5,
    "TFREEZE": 271.25,
    "NOCEAN": 1,
    "NLSG": 0,
    "TAUNC": 0,
    "NLOWIO": 1,
}
STOCK_SPECTRAL_PROFILES = {
    "NDEL": (2,) * 10,
    "TDISSD": (0.2,) * 10,
    "TDISSZ": (1.1,) * 10,
    "TDISST": (5.6,) * 10,
    "TDISSQ": (0.1,) * 10,
    "RESTIM": (0,) * 10,
    "T0": (250,) * 10,
    "TFRC": (1_728_000, 8_640_000, *(0,) * 8),
}


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def digest(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def _native_inputs(directory: Path, *, internal_aqua: bool = False) -> dict[str, str]:
    names = {_EXECUTABLE, "plasim_namelist"}
    if not internal_aqua:
        names.update(MASK_AND_TERRAIN.values())
    names.update(
        path.name for pattern in ("*_namelist", "*.sra") for path in directory.glob(pattern)
    )
    result = {name: digest(directory / name) for name in sorted(names)}
    namelist = (directory / "plasim_namelist").read_bytes()
    physics, count = _RUN_LENGTH.subn(b"", namelist)
    if count != 1:
        raise ValueError("Native namelist must state one run length explicitly")
    result["plasim_namelist"] = hashlib.sha256(physics).hexdigest()
    return result


def _spectral_terrain(packed: list[float], velocity_scale: float) -> np.ndarray:
    truncation = 21
    if len(packed) != (truncation + 1) * (truncation + 2) or not np.isfinite(packed).all():
        raise ValueError("Expected a finite native T21 packed surface spectrum")
    nodes = np.polynomial.legendre.leggauss(LATITUDES)[0][::-1]
    longitude = np.arange(LONGITUDES)[None, :] * (math.tau / LONGITUDES)
    terrain = np.zeros((LATITUDES, LONGITUDES))
    coefficient_scale = math.sqrt(math.tau) * velocity_scale**2
    index = 0
    for order in range(truncation + 1):
        longitude_phase = np.exp(1j * order * longitude)
        for degree in range(order, truncation + 1):
            coefficient = complex(packed[index], packed[index + 1] if order else 0)
            normalization = math.sqrt(
                (2 * degree + 1)
                * math.factorial(degree - order)
                / (4 * math.pi * math.factorial(degree + order))
            )
            basis = normalization * lpmv(order, degree, nodes)[:, None] * longitude_phase
            terrain += (2 if order else 1) * coefficient_scale * (coefficient * basis).real
            index += 2
    return terrain.ravel()


def verify_native_sunlight(report: str, rotation_rad_per_s: float) -> None:
    expected = {
        "NGENKEPLERIAN": 1,
        "NPERPETUAL": 0,
        "NCSTSOL": 0,
        "NFIXED": 0,
        "SLOWDOWN": 1,
        "DAWN": 0,
        "ROTSPD": rotation_rad_per_s * 86_400 / STOCK_TAU,
    }
    for name, value in expected.items():
        field = diagnostic_value(report, rf"^\s*{name}\s*=\s*([^,\s]+)")
        rendered = field.lower().replace("d", "e")
        if not math.isclose(float(rendered), value, rel_tol=2e-14):
            raise ValueError(f"Unsupported native sunlight setting for this pair: {name}={field}")


def verify_native_physics(report: str, *, internal_aqua: bool = False, warm: bool = False) -> None:
    for name, expected in STOCK_PHYSICS.items():
        fields = re.findall(rf"^[ \t]*{name}[ \t]*=[ \t]*([^,\s]+)", report, re.MULTILINE)
        accepted = (0, 1) if internal_aqua and name in {"KICK", "NWATCINI"} else (expected,)
        if not fields or any(
            not any(
                math.isclose(float(field.lower().replace("d", "e")), value, rel_tol=2e-14)
                for value in accepted
            )
            for field in fields
        ):
            raise ValueError(
                f"Unsupported native physics setting: {name}={fields!r}; expected one of {accepted}"
            )
    atmosphere = diagnostic_value(report, r"^&PLASIM_NL[ \t]*\n([^/]+)")
    if int(diagnostic_value(atmosphere, r"^\s*NHDIFF\s*=\s*(\d+)")) != 15:
        raise ValueError("Unsupported native atmospheric NHDIFF; expected 15")
    ocean = diagnostic_value(report, r"^&OCEANMOD_NL[ \t]*\n([^/]+)")
    if int(diagnostic_value(ocean, r"^\s*NHDIFF\s*=\s*(\d+)")) != 0:
        raise ValueError("Unsupported native ocean NHDIFF; expected 0")
    if not re.search(r"^[ \t]*NPRINT[ \t]*=[ \t]*0[ \t]*,", ocean, re.MULTILINE):
        raise ValueError("Unsupported native ocean NPRINT; expected 0 for the stock SST update")
    layers = (
        diagnostic_value(ocean, r"^[ \t]*DLAYER[ \t]*=[ \t]*([^=]+?)(?=^[ \t]*[A-Z_]+[ \t]*=|\Z)")
        .strip()
        .removesuffix(",")
        .strip()
    )
    if not re.fullmatch(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?", layers):
        raise ValueError("Unsupported native ocean DLAYER; expected one mixed layer")
    if warm:
        updates = re.findall(r"^[ \t]*NEWSURF[ \t]*=[ \t]*([+-]?\d+)", report, re.MULTILINE)
        if not updates or any(int(value) != 0 for value in updates):
            raise ValueError("Native warm archives may not replace surface fields on restart")
    else:
        for name, code in (("dalbcl1", 175), ("dalbcl2", 176)):
            if not re.search(rf"Init {name}\s+\[code = {code}\] internally", report):
                raise ValueError(f"Stock land requires internally initialized {name} albedo")
    for name, expected_profile in STOCK_SPECTRAL_PROFILES.items():
        field = diagnostic_value(atmosphere, rf"^\s*{name}\s*=\s*([^\n]+)")
        values: list[float] = []
        for item in field.strip().rstrip(",").split(","):
            repeat, separator, component = item.partition("*")
            count = int(repeat) if separator else 1
            if not 0 < count <= len(expected_profile) - len(values):
                raise ValueError(f"Invalid native spectral profile: {name}")
            number = float((component if separator else repeat).lower().replace("d", "e"))
            values.extend([number] * count)
        if len(values) != len(expected_profile) or not all(
            math.isclose(actual, expected, rel_tol=2e-14)
            for actual, expected in zip(values, expected_profile, strict=True)
        ):
            raise ValueError(f"Unsupported native spectral profile: {name}")


def verify_effective_request(
    request: dict[str, Any],
    nominal: dict[str, Any],
    trace: dict[str, Any],
    *,
    report: str = "",
    warm_restart_sha256: str | None = None,
) -> None:
    warm = warm_restart_sha256 is not None
    if (
        request.get("start") != ("warm" if warm else "cold")
        or ("checkpoint" in request) != warm
        or ("warmStartSha256" in request) != warm
        or request.get("warmStartSha256") != warm_restart_sha256
        or trace.get("format") != "dreamulator-ourwebeps-native-warm-v1"
        or trace["clock"]["nrestart"] != int(warm)
        or trace["clock"]["nkits"] != 0
    ):
        raise ValueError("Seasonal comparison requires a matching capture at the first formal step")
    comparison = json.loads(request["comparison"])
    times, scales, config = (trace[key] for key in ("clock", "scales", "config"))
    nominal_clock = nominal["stockCalendar"]
    expected_clock = {
        "startStep": nominal_clock["startStep"],
        "nominalStepS": nominal_clock["stepS"],
        "spectralStepS": times["delt2"] / (2 * times["ww"]),
        "landStepS": times["deltsec"],
        "iceStepS": times["iceStepS"],
        "oceanStepS": times["oceanStepS"],
    }
    if (
        comparison["format"] != "dreamulator-eps-stock-step-v2"
        or comparison["clock"] != expected_clock
        or comparison.get("seaLevelPressurePa")
        != (None if warm else nominal["referencePressurePa"])
        or times["nstep"] != nominal_clock["startStep"]
        or times["deltsec"] != nominal_clock["stepS"]
        or times["deltsec2"] != 2 * times["deltsec"]
    ):
        raise ValueError("Stock request and native start do not share the same clock or pressure")
    parameters = {
        "radiusM": scales["cv"] / times["ww"],
        "gravityMPerS2": scales["ga"],
        "rotationRadPerS": times["ww"],
        "gasConstantJPerKgK": scales["gascon"],
        "specificHeatJPerKgK": scales["acpd"],
        "referencePressurePa": scales["psurf"],
        "referenceTemperatureK": scales["t0"][0] * scales["ct"],
    }
    actual = comparison["parameters"]
    if actual.keys() != parameters.keys() or not all(
        math.isclose(actual[key], value, rel_tol=2e-14) for key, value in parameters.items()
    ):
        raise ValueError("Stock request dynamics do not match the captured native constants")
    effective = {
        **nominal,
        "boundarySha256": hashlib.sha256(request["surface"].encode("utf-8")).hexdigest(),
        "radiusM": actual["radiusM"],
        "referencePressurePa": actual["referencePressurePa"],
        "rotationPeriodDays": math.tau / times["ww"] / 86_400,
        "convectiveCloudRainfallDayS": times["solar_day"],
    }
    if comparison["manifest"] != effective:
        raise ValueError("Stock request and native seasonal forcing do not match")
    terrain = _spectral_terrain(config["so"], scales["cv"])
    surface = json.loads(request["surface"])
    expected_surface = {
        "landMask": config["dls"],
        "glacierFraction": config["dglac"],
        "forestFraction": config["dforest"],
        "routingGeopotentialM2PerS2": config["doro"],
        "runoffEastPerS": config["duroff"],
        "runoffSouthPerS": [-rate for rate in config["dvroff"]],
        "mixedLayerDepthM": config["depth"],
        "soilWaterCapacityKgPerM2": [water * 1_000 for water in config["dwmax"]],
        "landRoughnessM": config["dz0clim"],
        "landOptics": {
            "bare": config["dgroundalb"],
            "coldSnow": config["dsnowalbmx"],
            "meltingSnow": config["dsnowalbmn"],
        },
        "oceanOptics": {
            "openWater": config["doceanalb"],
            "iceAt273K": config["dicealbmn"],
            "maximumIce": config["dicealbmx"],
        },
    }
    if "meltingGlacier" in surface["landOptics"] or any(
        land > 0.5 and glacier > 0.5
        for land, glacier in zip(config["dls"], config["dglac"], strict=True)
    ):
        bands = re.findall(r"^[ \t]*Glacier min:[ \t]+([^\s]+)", report, re.MULTILINE)
        if len(bands) != 2:
            raise ValueError("Expected two finalized native glacier albedos")
        expected_surface["landOptics"]["meltingGlacier"] = [
            float(value.lower().replace("d", "e")) for value in bands
        ]
    request_terrain = np.asarray(surface.pop("spectralGeopotentialM2PerS2"))
    if (
        surface != expected_surface
        or request_terrain.shape != terrain.shape
        or not np.allclose(request_terrain, terrain, rtol=0, atol=1e-8)
    ):
        raise ValueError("Stock request surface does not match the captured native boundary")


def _verify_cold_start_clock(traces: list[dict[str, Any]]) -> None:
    clocks = [trace["clock"] for trace in traces]
    if [clock["nkits"] for clock in clocks] != [3, 2, 1, 0]:
        raise ValueError("Expected the three cold startup stages and first formal native step")
    formal = clocks[-1]
    for clock in clocks:
        remaining = clock["nkits"]
        if clock["nrestart"] != 0 or clock["nstep"] != formal["nstep"]:
            raise ValueError("Native cold startup must preserve the formal calendar step")
        for field in ("deltsec", "deltsec2", "delt2"):
            if clock[field] != formal[field] / 2**remaining:
                raise ValueError(f"Incorrect native cold startup {field} with nkits={remaining}")


def verify_cold_boundary(
    first: dict[str, Any], formal: dict[str, Any], *, internal_aqua: bool = False
) -> None:
    spectrum_count = (21 + 1) * (21 + 2)
    for time in ("current", "filtered"):
        pressure = first["atmosphereBefore"][time]["logPressure"]
        if len(pressure) != spectrum_count or any(value != 0 for value in pressure):
            raise ValueError(f"Expected zero native {time} log-pressure spectrum at cold entry")
    if internal_aqua:
        for trace in (first, formal):
            for field, count in (
                ("dls", LATITUDES * LONGITUDES),
                ("doro", LATITUDES * LONGITUDES),
                ("so", spectrum_count),
            ):
                values = trace["config"][field]
                if len(values) != count or any(value != 0 for value in values):
                    raise ValueError(f"Expected zero {field} in native internal-ocean boundary")


def verify_cold_reservoirs(
    nominal: dict[str, Any], first: dict[str, Any], formal: dict[str, Any]
) -> None:
    config, surface = first["config"], first["surfaceBefore"]
    points = LATITUDES * LONGITUDES
    for name in ("dls", "dglac"):
        if config[name] != formal["config"][name] or len(config[name]) != points:
            raise ValueError(f"Native cold-start mask changes before the formal step: {name}")
    land = np.asarray(config["dls"]) > 0.5
    glacier = land & (np.asarray(config["dglac"]) > 0.5)

    def check(
        name: str,
        expected: float | NDArray[np.float64],
        *,
        levels: int = 1,
        mask: NDArray[np.bool_] | None = None,
        atol: float = 0,
    ) -> None:
        field = np.asarray(surface[name])
        if field.shape != (points * levels,):
            raise ValueError(f"Invalid native initial field shape: {name}")
        present = field if mask is None else field.reshape(levels, points)[:, mask]
        if not np.allclose(present, expected, rtol=0, atol=atol):
            raise ValueError(f"Native initial field does not match cold request: {name}")

    for name, levels in (("dts", 1), ("dsoilt", 5)):
        check(name, nominal["initialLandTemperatureK"], levels=levels, mask=land, atol=2e-12)
    for name in ("xts", "xsst"):
        check(name, nominal["initialSeaTemperatureK"], mask=~land, atol=2e-12)
    for name in ("dwatc", "driver", "dicec"):
        check(name, 0)
    check("dsnowz", np.where(glacier, STOCK_PHYSICS["DSMAX"], 0))
    check("drhs", np.where(~land | glacier, 1.0, 0.0))
    for name in ("xiced", "xicec", "xicecc", "xsnow", "xoflux"):
        check(name, 0, mask=~land)
    for name in ("dcc", "dql"):
        check(name, 0, levels=10)


def warm_archive_parent(
    stock: Path, reference: dict[str, Any], capture: Path, segment: int
) -> tuple[int, str]:
    first, count = reference["first_segment"], reference["segments"]
    if first < 0 or count <= 0 or segment != first + count - 1:
        raise ValueError("Use the final native segment with its matching ocean archive")
    restart = capture / "plasim_restart"
    signature = digest(restart)
    expected = (
        reference["parent_restart_sha256"]
        if segment == first
        else digest(stock / f"MOST_REST.{segment - 1:05d}")
    )
    if signature != expected:
        raise ValueError("Warm startup capture does not use the native segment's parent restart")
    return native_restart_step(restart), signature


def verify_stock_pair(
    stock: Path,
    boundary: Path,
    seasonal: Path,
    capture: Path,
    request: Path,
    *,
    native_segment: int | None = None,
) -> dict[str, Any]:
    reference_path = stock / "reference.json"
    reference = read_json(reference_path)
    warm_step, warm_sha = (
        (None, None)
        if native_segment is None
        else warm_archive_parent(stock, reference, capture, native_segment)
    )
    nominal = read_json(seasonal)
    if nominal != manifest(
        boundary, stock, native_segment=native_segment, warm_start_step=warm_step
    ):
        raise ValueError("Seasonal manifest does not match the native archive and boundary")
    internal_aqua = read_json(boundary) == INTERNAL_AQUAPLANET_BOUNDARY
    inputs = _native_inputs(stock, internal_aqua=internal_aqua)
    if inputs != _native_inputs(capture, internal_aqua=internal_aqua):
        raise ValueError(
            "Native archive and startup capture differ in executable or physics inputs"
        )
    surface_digests = reference["initial_surface_sha256" if internal_aqua else "surfaceSha256"]
    if any(inputs.get(name) != signature for name, signature in surface_digests.items()):
        raise ValueError("Native surface files differ from the recorded reference")
    if internal_aqua:
        recorded = {_EXECUTABLE: reference["executable_sha256"], **reference["namelist_sha256"]}
        if set(recorded) != {_EXECUTABLE, *(name for name in inputs if name.endswith("_namelist"))}:
            raise ValueError("Native archive does not identify all aquaplanet physics inputs")
        if any(digest(stock / name) != signature for name, signature in recorded.items()):
            raise ValueError("Native executable or namelists differ from the aquaplanet archive")
    request_data = read_json(request)
    diagnostics = stock / f"MOST_DIAG.{native_segment or 0:05d}"
    report = diagnostics.read_text(encoding="utf-8")
    if warm_sha is None:
        trace_path = capture / "cold-coupled.json"
        traces = read_json(trace_path)
        _verify_cold_start_clock(traces)
        trace = traces[-1]
        verify_effective_request(request_data, nominal, trace, report=report)
        verify_cold_boundary(traces[0], trace, internal_aqua=internal_aqua)
        verify_cold_reservoirs(nominal, traces[0], trace)
    else:
        trace_path = capture / "warm-coupled.json"
        trace = read_json(trace_path)
        verify_effective_request(
            request_data, nominal, trace, report=report, warm_restart_sha256=warm_sha
        )
        verify_warm_checkpoint(request_data, trace, warm_sha)
        if internal_aqua and any(trace["config"]["dls"]):
            raise ValueError("Native internal ocean restart unexpectedly contains land")
        verify_warm_land(capture / "plasim_restart", trace["config"], trace["surfaceBefore"])
    verify_native_sunlight(report, trace["clock"]["ww"])
    verify_native_physics(report, internal_aqua=internal_aqua, warm=warm_sha is not None)
    return {
        "format": "dreamulator-eps-stock-native-pair-v1",
        "requestSha256": digest(request),
        "nativeSeasonalManifestSha256": digest(seasonal),
        "nativeRawSha256": digest(stock / f"MOST.{native_segment or 0:05d}"),
        "nativeDiagnosticsSha256": digest(diagnostics),
        "nativeReferenceSha256": digest(reference_path),
        "nativeStartupCaptureSha256": digest(trace_path),
        "nativePhysicsInputsSha256": inputs,
        "stockCalendar": nominal["stockCalendar"],
        **(
            {"nativeSegment": native_segment, "nativeWarmRestartSha256": warm_sha}
            if warm_sha
            else {}
        ),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("stock", "boundary", "seasonal", "capture", "request"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--native-segment", type=int)
    args = parser.parse_args()
    receipt = verify_stock_pair(
        args.stock,
        args.boundary,
        args.seasonal,
        args.capture,
        args.request,
        native_segment=args.native_segment,
    )
    print(json.dumps(receipt, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
