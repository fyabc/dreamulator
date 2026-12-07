"""Record paired static inputs and the effective settings of a native seasonal run."""

import argparse
import hashlib
import json
import math
import re
from pathlib import Path
from typing import Any

from scripts.climate.gcm.eps_stock_warm_start import native_restart_step

INTERNAL_AQUAPLANET_BOUNDARY = {"format": "dreamulator-eps-t21-native-aqua-v1"}
MASK_AND_TERRAIN = {
    "nativeMask": "N032_surf_0172.sra",
    "nativeTopography": "N032_surf_0129.sra",
}


def diagnostic_value(report: str, name_pattern: str) -> str:
    match = re.search(name_pattern, report, flags=re.MULTILINE)
    if match is None:
        raise ValueError(f"Missing stock diagnostic {name_pattern}")
    return match[1]


def read_cloud_thresholds(report: str) -> list[float]:
    profile = diagnostic_value(report, r"^\s*RCRIT\s*=\s*([^\n]+)")
    multiplier, slope = (
        float(diagnostic_value(report, rf"^\s*{name}\s*=\s*([^,\s]+)").lower().replace("d", "e"))
        for name in ("RCRITMOD", "RCRITSLOPE")
    )
    thresholds: list[float] = []
    for item in profile.strip().rstrip(",").split(","):
        count, marker, value = item.partition("*")
        repeat = int(count) if marker else 1
        threshold = float((value if marker else count).replace("D", "E").replace("d", "e"))
        if not 1 <= repeat <= 10 - len(thresholds) or not math.isfinite(threshold):
            raise ValueError("Invalid cloud threshold in native T21 profile")
        thresholds.extend([threshold] * repeat)
    if len(thresholds) != 10:
        raise ValueError("Expected ten cloud thresholds in native T21 profile")
    effective = [
        base * multiplier * (1 - 2 * slope * (5 - level) / 10)
        for level, base in enumerate(thresholds, start=1)
    ]
    if any(not 0 <= threshold < 1 for threshold in effective):
        raise ValueError("Invalid effective cloud threshold in native T21 profile")
    return effective


def read_convective_cloud_rainfall_day_s(report: str) -> float:
    value = diagnostic_value(report, r"^\s*\*\s*Solar\s+day\s*:\s*(\S+)\s+\[s\]")
    seconds = float(value)
    if not math.isfinite(seconds) or seconds <= 0:
        raise ValueError("Invalid effective solar day in native diagnostics")
    return seconds


def read_land_snow_albedo(report: str, *, warm: bool = False) -> tuple[float, float]:
    vegetation = diagnostic_value(report, r"^\s*NVEG\s*=\s*(\d+)")
    simple_albedo = diagnostic_value(report, r"^\s*NSIMPLEALBEDO\s*=\s*(\d+)")
    if (
        vegetation != "0"
        or simple_albedo != "1"
        or (not warm and not re.search(r"Init dforest\s+\[code = 212\] internally", report))
    ):
        raise ValueError(
            "Seasonal snow albedo requires an internally initialized, static forest "
            "and shared shortwave-band albedo"
        )

    def bounded_values(pattern: str) -> list[float]:
        values = [
            float(item.replace("D", "E").replace("d", "e"))
            for item in re.findall(pattern, report, flags=re.MULTILINE)
        ]
        if not values or any(not 0 <= value <= 1 for value in values):
            raise ValueError("Invalid native snow albedo or forest fraction")
        return values

    (forest_fraction,) = bounded_values(r"^\s*RINIFOR\s*=\s*([^,\s]+)")
    cold = bounded_values(r"^\s*Snow max:\s*(\S+)")
    warm = bounded_values(r"^\s*Snow min:\s*(\S+)")
    if (
        len(cold) != 2
        or len(warm) != 2
        or cold[0] != cold[1]
        or warm[0] != warm[1]
        or cold[0] < warm[0]
    ):
        raise ValueError("Expected equal native snow endpoints in both shortwave bands")
    open_fraction = 1 - forest_fraction
    forest_cold = 0.5 * cold[0]
    forest_warm = 0.75 * forest_cold
    return (
        open_fraction * warm[0] + forest_fraction * forest_warm,
        open_fraction * cold[0] + forest_fraction * forest_cold,
    )


def read_common_band_albedo(report: str, field: str) -> float:
    record = diagnostic_value(report, rf"^\s*{field}\s*=\s*([^\n]+)")
    bands = record.strip().rstrip(",").split(",")
    if len(bands) == 1 and "*" in bands[0]:
        count, value = bands[0].split("*", maxsplit=1)
        if count.strip() != "2":
            raise ValueError(f"Expected exactly two native albedo bands in {field}")
        bands = [value, value]
    values = [float(band.replace("D", "E").replace("d", "e")) for band in bands]
    if len(values) != 2 or not 0 <= values[0] == values[1] <= 1:
        raise ValueError(f"Expected equal, bounded native albedo in {field}")
    return values[0]


def read_sea_ice_albedo(report: str, *, broadband: bool = False) -> tuple[float, float]:
    at_reference = read_common_band_albedo(report, "DICEALBMN")
    maximum = read_common_band_albedo(report, "DICEALBMX")
    if maximum < at_reference:
        raise ValueError("Native sea ice albedo maximum must be at least its reference value")
    if broadband and (at_reference, maximum) != (0.5, read_namelist_real(report, "ALBICE")):
        raise ValueError("Broadband and band-specific native sea ice albedos differ")
    return at_reference, maximum


def read_namelist_real(report: str, name: str) -> float:
    field = diagnostic_value(report, rf"^\s*{name}\s*=\s*([^,\s]+)")
    return float(field.lower().replace("d", "e"))


def read_open_ocean_albedo(report: str) -> float:
    spectral = diagnostic_value(report, r"^\s*NSTARTEMP\s*=\s*(\d+)")
    angle_dependent = [
        diagnostic_value(report, rf"^\s*{name}\s*=\s*(\d+)") for name in ("NECHAM", "NECHAM6")
    ]
    if spectral not in {"0", "1"} or angle_dependent != ["0", "0"]:
        raise ValueError("Seasonal comparisons require fixed open-ocean albedo")
    albedo = read_common_band_albedo(report, "DOCEANALB")
    if spectral == "0" and albedo != read_namelist_real(report, "ALBSEA"):
        raise ValueError("Broadband and band-specific native open-ocean albedos differ")
    return albedo


def read_shortwave_rayleigh_scale(report: str, *, default_spectrum: bool = False) -> float:
    enabled = diagnostic_value(report, r"^\s*NRSCAT\s*=\s*(\d+)")
    if enabled == "0":
        return 0.0
    layered = diagnostic_value(report, r"^\s*NEWRSC\s*=\s*(\d+)")
    if enabled != "1" or layered != "0":
        raise ValueError("Seasonal comparisons require column Rayleigh scattering")
    coefficient = 1.0
    if not default_spectrum:
        value = diagnostic_value(report, r"^\s*Rayleigh scattering coefficient:\s*(\S+)")
        coefficient = float(value.lower().replace("d", "e"))
    if not math.isfinite(coefficient) or coefficient < 0:
        raise ValueError("Invalid effective Rayleigh scattering coefficient")
    return coefficient * (100_000 / 101_100)


def read_shortwave_optics(report: str) -> dict[str, float]:
    spectrum_enabled = diagnostic_value(report, r"^\s*NSTARTEMP\s*=\s*(\d+)")
    star_file = diagnostic_value(report, r"^\s*NSTARFILE\s*=\s*(\d+)")
    if spectrum_enabled not in {"0", "1"} or star_file != "0":
        raise ValueError("Unsupported native shortwave spectrum configuration")
    default_spectrum = spectrum_enabled == "0"
    if default_spectrum and diagnostic_value(report, r"^\s*NAQUA\s*=\s*(\d+)") != "1":
        raise ValueError("The default native spectrum is paired only for all-ocean runs")
    visible = (
        0.517
        if default_spectrum
        else float(diagnostic_value(report, r"Energy fraction below 0\.75 microns:\s*(\S+)"))
    )
    if not 0 < visible < 1:
        raise ValueError("Invalid native shortwave visible fraction")
    ice_at_reference, ice_maximum = read_sea_ice_albedo(report, broadband=default_spectrum)
    return {
        "shortwaveVisibleFraction": visible,
        "shortwaveRayleighSpectralScale": read_shortwave_rayleigh_scale(
            report, default_spectrum=default_spectrum
        ),
        "openOceanAlbedo": read_open_ocean_albedo(report),
        "seaIceAlbedoAt273K": ice_at_reference,
        "maximumSeaIceAlbedo": ice_maximum,
    }


def read_uniform_seasonal_surface(path: Path, code: int, expected_sha256: str | None) -> float:
    contents = path.read_bytes()
    if expected_sha256 is not None and hashlib.sha256(contents).hexdigest() != expected_sha256:
        raise ValueError(f"Native initial surface checksum differs for {path.name}")
    tokens = contents.decode("utf-8").split()
    header_length = 8
    record_length = header_length + 32 * 64
    if len(tokens) != 14 * record_length:
        raise ValueError(f"Expected fourteen complete T21 records in {path.name}")
    first_value = float(tokens[header_length])
    for start in range(0, len(tokens), record_length):
        header = tokens[start : start + header_length]
        if header[0] != str(code) or header[4:6] != ["64", "32"]:
            raise ValueError(f"Unexpected T21 surface header in {path.name}")
        values = tokens[start + header_length : start + record_length]
        if not math.isfinite(first_value) or any(float(value) != first_value for value in values):
            raise ValueError(f"Expected a finite, uniform initial surface in {path.name}")
    return first_value


def read_initial_sea_temperature(
    stock_path: Path, report: str, surface_digests: dict[str, str] | None, *, warm: bool = False
) -> float:
    values = []
    for field, code in (("yclsst", 169), ("xclicec", 210)):
        filename = f"N032_surf_{code:04d}.sra"
        if not warm and not re.search(
            rf"^\s*\* Read {field}\s+<{re.escape(filename)}>\s*\*", report, re.MULTILINE
        ):
            raise ValueError(f"Native diagnostics do not confirm reading {filename}")
        values.append(
            read_uniform_seasonal_surface(
                stock_path / filename,
                code,
                None if surface_digests is None else surface_digests[filename],
            )
        )
    temperature, ice_cover = values
    if ice_cover != 0:
        raise ValueError("Seasonal comparisons require zero initial sea ice")
    freezing_text = diagnostic_value(report, r"^\s*TFREEZE\s*=\s*([^,\s]+)")
    freezing = float(freezing_text.replace("D", "E").replace("d", "e"))
    if freezing != 271.25 or temperature < freezing:
        raise ValueError(
            "Native ice point or initial sea temperature is outside the paired configuration"
        )
    return int(temperature) if temperature.is_integer() else temperature


def uses_internal_aquaplanet(
    boundary: dict[str, Any], reference: dict[str, Any], report: str, *, warm: bool = False
) -> bool:
    mode = diagnostic_value(report, r"^\s*NAQUA\s*=\s*(\d+)")
    if boundary == INTERNAL_AQUAPLANET_BOUNDARY:
        if (
            mode != "1"
            or diagnostic_value(report, r"^\s*NDESERT\s*=\s*(\d+)") != "0"
            or not re.search(r"^\* AQUA planet mode - ignoring land data\s*\*$", report, re.M)
            or reference["parameters"].get("aquaplanet") is not True
            or (not warm and reference.get("first_segment", 0) != 0)
            or "surfaceSha256" in reference
        ):
            raise ValueError("Expected a native archive with an internally generated ocean")
        return True
    if mode != "0":
        raise ValueError("Native aquaplanet requires the internal ocean boundary declaration")
    if boundary.get("format") != "dreamulator-eps-t21-surface-v1" or any(
        boundary["sha256"][field] != reference["surfaceSha256"][filename]
        for field, filename in MASK_AND_TERRAIN.items()
    ):
        raise ValueError("Native run and browser boundary must identify the same mask and terrain")
    return False


def native_archive_start_step(report: str, warm_start_step: int | None) -> int:
    printed_step = diagnostic_value(report, r"Initial step number\s*:\s*([0-9]+|\*{6})[ \t]*$")
    if warm_start_step is None:
        return int(printed_step)
    if printed_step != str(warm_start_step) and not (
        printed_step == "******" and warm_start_step >= 1_000_000
    ):
        raise ValueError("Native archive diagnostics do not match the parent restart step")
    return warm_start_step


def manifest(
    boundary_path: Path,
    stock_path: Path,
    *,
    native_segment: int | None = None,
    warm_start_step: int | None = None,
) -> dict[str, Any]:
    warm = native_segment is not None
    if warm != (warm_start_step is not None) or (native_segment is not None and native_segment < 0):
        raise ValueError("A warm manifest requires a native segment and parent restart step")
    reference = json.loads((stock_path / "reference.json").read_text(encoding="utf-8"))
    boundary_bytes = boundary_path.read_bytes()
    params = reference["parameters"]
    report = (stock_path / f"MOST_DIAG.{native_segment or 0:05d}").read_text(encoding="utf-8")
    internal_aqua = uses_internal_aquaplanet(
        json.loads(boundary_bytes), reference, report, warm=warm
    )
    start_step = native_archive_start_step(report, warm_start_step)
    initial_digests = (
        reference["initial_surface_sha256"]
        if internal_aqua
        else reference.get("initialSurfaceSha256")
    )
    step_s = round(params["timestep"] * 60)
    co2_mole_fraction = 1e-6 * float(diagnostic_value(report, r"^\s+CO2=\s*([0-9.]+)"))
    co2_mass_fraction = (
        co2_mole_fraction * 44.01 / (co2_mole_fraction * 44.01 + (1 - co2_mole_fraction) * 28.97)
    )
    continuum_text = diagnostic_value(report, r"^\s*TH2OC\s*=\s*([^,\s]+)")
    warm_snow_albedo, cold_snow_albedo = read_land_snow_albedo(report, warm=warm)
    optics = read_shortwave_optics(report)
    return {
        "format": "dreamulator-eps-seasonal-comparison-v6",
        "boundarySha256": hashlib.sha256(boundary_bytes).hexdigest(),
        "rotationPeriodDays": params["rotationperiod"],
        "orbitalPeriodDays": params["year"],
        "stellarFluxWPerM2": params["flux"],
        "eccentricity": params["eccentricity"],
        "obliquityDeg": params["obliquity"],
        "periapsisSolarLongitudeDeg": (params["lonvernaleq"] + 180) % 360,
        "epochMeanAnomalyDeg": params["meananomaly0"] % 360,
        "epochPrimeMeridianRightAscensionDeg": 180,
        "radiusM": 6371220 * params["radius"],
        "referencePressurePa": params["pressure"] * 100000,
        "carbonDioxideMassFraction": co2_mass_fraction,
        "shortwaveVisibleFraction": optics["shortwaveVisibleFraction"],
        "shortwaveRayleighSpectralScale": optics["shortwaveRayleighSpectralScale"],
        "openOceanAlbedo": optics["openOceanAlbedo"],
        "waterContinuumPerGPerCm2": float(continuum_text.replace("D", "E").replace("d", "e")),
        "criticalRelativeHumidityByLayer": read_cloud_thresholds(report),
        "convectiveCloudRainfallDayS": read_convective_cloud_rainfall_day_s(report),
        "warmLandSnowAlbedo": warm_snow_albedo,
        "coldLandSnowAlbedo": cold_snow_albedo,
        "seaIceAlbedoAt273K": optics["seaIceAlbedoAt273K"],
        "maximumSeaIceAlbedo": optics["maximumSeaIceAlbedo"],
        "initialLandTemperatureK": 273.16,
        "initialSeaTemperatureK": read_initial_sea_temperature(
            stock_path, report, initial_digests, warm=warm
        ),
        "stockCalendar": {
            "stepS": step_s,
            "startStep": start_step,
            "stepsPerOrbit": round(params["year"] * 86400 / step_s),
            "stepsPerSolarDay": int(diagnostic_value(report, r"Timesteps per day:\s*(\d+)")),
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("boundary", type=Path)
    parser.add_argument("stock", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--native-segment", type=int)
    parser.add_argument("--native-restart", type=Path)
    args = parser.parse_args()
    result = manifest(
        args.boundary,
        args.stock,
        native_segment=args.native_segment,
        warm_start_step=native_restart_step(args.native_restart) if args.native_restart else None,
    )
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(result, output, indent=2, allow_nan=False)
        output.write("\n")


if __name__ == "__main__":
    main()
