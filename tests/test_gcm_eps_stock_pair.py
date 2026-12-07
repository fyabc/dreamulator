import hashlib
import json
import math
from pathlib import Path

import pytest

from scripts.climate.gcm.verify_eps_stock_pair import (
    STOCK_PHYSICS,
    STOCK_SPECTRAL_PROFILES,
    STOCK_TAU,
    _native_inputs,
    _verify_cold_start_clock,
    verify_cold_boundary,
    verify_cold_reservoirs,
    verify_effective_request,
    verify_native_physics,
    verify_native_sunlight,
)


@pytest.mark.parametrize(
    "mismatch",
    [None, "terrain", "forest", "glacier", "missing glacier", "clock", "forcing", "pressure"],
)
def test_stock_effective_inputs_are_verified_not_equated_to_nominal(
    mismatch: str | None,
) -> None:
    point_count = 32 * 64
    rotation = 8e-5
    velocity_scale = 500
    packed_terrain = [0.0] * ((21 + 1) * (21 + 2))
    packed_terrain[0] = 0.008
    spectral_terrain = packed_terrain[0] * velocity_scale**2 / math.sqrt(2)
    field = [1.0] * point_count
    bands = [0.1, 0.2]
    surface = {
        "landMask": field,
        "glacierFraction": field,
        "forestFraction": [0.5] * point_count,
        "routingGeopotentialM2PerS2": field,
        "runoffEastPerS": field,
        "runoffSouthPerS": [-1.0] * point_count,
        "mixedLayerDepthM": field,
        "soilWaterCapacityKgPerM2": [1000.0] * point_count,
        "landRoughnessM": field,
        "landOptics": {
            "bare": bands,
            "coldSnow": bands,
            "meltingSnow": bands,
            "meltingGlacier": [0.07, 0.11],
        },
        "oceanOptics": {"openWater": bands, "iceAt273K": bands, "maximumIce": bands},
        "spectralGeopotentialM2PerS2": [spectral_terrain] * point_count,
    }
    nominal = {
        "stockCalendar": {"stepS": 900, "startStep": 100},
        "boundarySha256": "nominal-surface",
        "radiusM": velocity_scale / rotation,
        "referencePressurePa": 100_000,
        "rotationPeriodDays": 0.91,
        "convectiveCloudRainfallDayS": 78_540.0,
        "stellarFluxWPerM2": 1300,
    }
    trace = {
        "format": "dreamulator-ourwebeps-native-warm-v1",
        "clock": {
            "nkits": 0,
            "nrestart": 0,
            "nstep": 100,
            "ww": rotation,
            "delt2": 1800 * rotation,
            "deltsec": 900,
            "deltsec2": 1800,
            "iceStepS": 900,
            "oceanStepS": 900,
            "solar_day": 78_539.8,
        },
        "scales": {
            "cv": velocity_scale,
            "ga": 9.8,
            "gascon": 287,
            "acpd": 1004,
            "psurf": 98_000,
            "t0": [3],
            "ct": 100,
        },
        "config": {
            "so": packed_terrain,
            "dforest": [0.5] * point_count,
            **dict.fromkeys(
                ("dls", "dglac", "doro", "duroff", "dvroff", "depth", "dwmax", "dz0clim"), field
            ),
            **dict.fromkeys(
                ("dgroundalb", "dsnowalbmx", "dsnowalbmn", "doceanalb", "dicealbmn", "dicealbmx"),
                bands,
            ),
        },
    }
    if mismatch == "terrain":
        surface["spectralGeopotentialM2PerS2"][0] += 0.1
    if mismatch == "forest":
        surface["forestFraction"][0] = 0
    if mismatch == "glacier":
        surface["landOptics"]["meltingGlacier"][0] = 0.05
    if mismatch == "missing glacier":
        del surface["landOptics"]["meltingGlacier"]
    surface_text = json.dumps(surface)
    comparison = {
        "format": "dreamulator-eps-stock-step-v2",
        "seaLevelPressurePa": 99_000 if mismatch == "pressure" else 100_000,
        "clock": {
            "startStep": 101 if mismatch == "clock" else 100,
            "nominalStepS": 900,
            "spectralStepS": 900,
            "landStepS": 900,
            "iceStepS": 900,
            "oceanStepS": 900,
        },
        "parameters": {
            "radiusM": velocity_scale / rotation,
            "gravityMPerS2": 9.8,
            "rotationRadPerS": rotation,
            "gasConstantJPerKgK": 287,
            "specificHeatJPerKgK": 1004,
            "referencePressurePa": 98_000,
            "referenceTemperatureK": 300,
        },
        "manifest": {
            **nominal,
            "boundarySha256": hashlib.sha256(surface_text.encode()).hexdigest(),
            "referencePressurePa": 98_000,
            "rotationPeriodDays": math.tau / rotation / 86_400,
            "convectiveCloudRainfallDayS": trace["clock"]["solar_day"],
            "stellarFluxWPerM2": 1400 if mismatch == "forcing" else 1300,
        },
    }
    request = {"comparison": json.dumps(comparison), "surface": surface_text, "start": "cold"}
    report = " Glacier min: 7.0D-02\n Glacier min: 0.11\n"
    if mismatch is None:
        verify_effective_request(request, nominal, trace, report=report)
        with pytest.raises(ValueError, match="two finalized native glacier albedos"):
            verify_effective_request(request, nominal, trace, report=" Glacier min: 0.07\n")
    else:
        reason = (
            "boundary"
            if mismatch in {"terrain", "forest", "glacier", "missing glacier"}
            else ("forcing" if mismatch == "forcing" else "clock or pressure")
        )
        with pytest.raises(ValueError, match=reason):
            verify_effective_request(request, nominal, trace, report=report)


def test_native_inputs_ignore_run_length_but_not_physics(tmp_path: Path) -> None:
    for name in ("most_plasim_t21_l10_p1.x", "N032_surf_0129.sra", "N032_surf_0172.sra"):
        (tmp_path / name).write_bytes(b"native inputs")
    namelist = tmp_path / "plasim_namelist"
    namelist.write_bytes(b"&inp\n N_RUN_STEPS = 1\n MPSTEP = 15\n/\n")
    captured = _native_inputs(tmp_path)
    namelist.write_bytes(b"&inp\n N_RUN_STEPS = 35064\n MPSTEP = 15\n/\n")
    assert _native_inputs(tmp_path) == captured
    namelist.write_bytes(b"&inp\n N_RUN_STEPS = 35064\n MPSTEP = 10\n/\n")
    assert _native_inputs(tmp_path) != captured


def test_internal_ocean_archive_does_not_require_fake_topography_files(tmp_path: Path) -> None:
    (tmp_path / "most_plasim_t21_l10_p1.x").write_bytes(b"native executable")
    (tmp_path / "plasim_namelist").write_bytes(b"&inp\n N_RUN_STEPS = 96\n NAQUA = 1\n/\n")
    (tmp_path / "N032_surf_0169.sra").write_bytes(b"initial sea temperature")
    assert set(_native_inputs(tmp_path, internal_aqua=True)) == {
        "most_plasim_t21_l10_p1.x",
        "plasim_namelist",
        "N032_surf_0169.sra",
    }
    with pytest.raises(FileNotFoundError):
        _native_inputs(tmp_path)


def test_native_sunlight_rejects_a_different_clock_configuration() -> None:
    report = """ NGENKEPLERIAN=1,
 NPERPETUAL=0,
 NCSTSOL=0,
 NFIXED=0,
 SLOWDOWN=1.0D0,
 DAWN=0.0,
 ROTSPD=0.25,
"""
    rotation = 0.25 * STOCK_TAU / 86_400
    verify_native_sunlight(report, rotation)
    with pytest.raises(ValueError, match="SLOWDOWN"):
        verify_native_sunlight(report.replace("1.0D0", "2.0D0"), rotation)
    with pytest.raises(ValueError, match="ROTSPD"):
        verify_native_sunlight(report, rotation * 1.02)


def test_native_physics_must_select_the_same_coupled_branches() -> None:
    report = "\n".join(f" {key} = {value}," for key, value in STOCK_PHYSICS.items())
    profiles = "\n".join(
        f" {key} = {', '.join(map(str, values))},"
        for key, values in STOCK_SPECTRAL_PROFILES.items()
        if key != "RESTIM"
    )
    report += f"\n&PLASIM_NL\n NHDIFF = 15,\n RESTIM = 10*0.0D0,\n{profiles}\n/"
    report += "\n&OCEANMOD_NL\n NHDIFF = 0,\n NPRINT = 0,\n DLAYER = 5D1     ,\n MLDEPTH = 50.,\n/"
    report += "\n * Init dalbcl1 [code = 175] internally *\n"
    report += " * Init dalbcl2 [code = 176] internally *\n"
    verify_native_physics(report + "\n NCLOUDS = 1,\n ACLLWR = 1D-1,")
    with pytest.raises(ValueError, match="NCLOUDS"):
        verify_native_physics(report + "\n NCLOUDS = 0,")
    with pytest.raises(ValueError, match="NCPL_ATMOS_ICE"):
        verify_native_physics(report.replace("NCPL_ATMOS_ICE = 1", "NCPL_ATMOS_ICE = 2"))
    with pytest.raises(ValueError, match="NO3"):
        verify_native_physics(report.replace("NO3 = 0,", ""))
    with pytest.raises(ValueError, match="NTSA"):
        verify_native_physics(report.replace("NTSA = 2,", "NTSA = 1,"))
    with pytest.raises(ValueError, match="NTSA"):
        verify_native_physics(report.replace("NTSA = 2,", ""))
    with pytest.raises(ValueError, match="RESTIM"):
        verify_native_physics(report.replace("10*0.0D0", "9*0, 5"))
    with pytest.raises(ValueError, match="NHDIFF"):
        verify_native_physics(report.replace("NHDIFF = 15", "NHDIFF = 14"))
    with pytest.raises(ValueError, match="ocean NHDIFF"):
        verify_native_physics(report.replace("NHDIFF = 0", "NHDIFF = 1"))
    with pytest.raises(ValueError, match="ocean NPRINT"):
        verify_native_physics(report.replace("NPRINT = 0,", "NPRINT = 2,"))
    with pytest.raises(ValueError, match="ocean NPRINT"):
        verify_native_physics(report.replace("NPRINT = 0,", "") + "\n NPRINT = 0,")
    for depths in ("50., 50.", "2*50.", "50.,\n 50."):
        with pytest.raises(ValueError, match="ocean DLAYER"):
            verify_native_physics(report.replace("DLAYER = 5D1     ,", f"DLAYER = {depths},"))
    with pytest.raises(ValueError, match="DSMAX"):
        verify_native_physics(report.replace("DSMAX = 5,", "DSMAX = 10,"))
    with pytest.raises(ValueError, match="dalbcl2 albedo"):
        verify_native_physics(report.replace("Init dalbcl2", "Read dalbcl2"))
    for name, replacement in (("NFIXER", 0), ("KBETA", 0), ("NRADICE", 0), ("ZUMIN", 2)):
        with pytest.raises(ValueError, match=name):
            verify_native_physics(report.replace(f"{name} = 1,", f"{name} = {replacement},"))
    for name, replacement in (("NSOL", 0), ("TPOFMT", 0.9)):
        with pytest.raises(ValueError, match=name):
            verify_native_physics(report.replace(f"{name} = 1,", f"{name} = {replacement},"))
        with pytest.raises(ValueError, match=name):
            verify_native_physics(report.replace(f"{name} = 1,", ""))
    aquaplanet = report.replace("KICK = 0,", "KICK = 1,").replace("NWATCINI = 1,", "NWATCINI = 0,")
    verify_native_physics(aquaplanet, internal_aqua=True)
    with pytest.raises(ValueError, match="KICK"):
        verify_native_physics(aquaplanet)


@pytest.mark.parametrize(
    ("mismatch", "error"),
    [
        ("nkits", "three cold startup stages"),
        ("nstep", "formal calendar step"),
        ("nrestart", "formal calendar step"),
        ("deltsec", "cold startup deltsec with"),
        ("deltsec2", "cold startup deltsec2 with"),
        ("delt2", "cold startup delt2 with"),
    ],
)
def test_cold_start_clock_checks_each_native_substep(mismatch: str, error: str) -> None:
    traces = [
        {
            "clock": {
                "nkits": remaining,
                "nstep": 11_520,
                "nrestart": 0,
                "deltsec": 900 / 2**remaining,
                "deltsec2": 1800 / 2**remaining,
                "delt2": 0.041473170344422446 / 2**remaining,
            },
        }
        for remaining in (3, 2, 1, 0)
    ]
    _verify_cold_start_clock(traces)
    traces[1]["clock"][mismatch] += 1
    with pytest.raises(ValueError, match=error):
        _verify_cold_start_clock(traces)


@pytest.mark.parametrize("bad_field", [None, "current", "filtered", "dls", "doro", "so"])
def test_internal_ocean_requires_actual_zero_boundary_and_both_pressure_levels(
    bad_field: str | None,
) -> None:
    spectrum_count = 22 * 23
    first = {
        "atmosphereBefore": {
            time: {"logPressure": [0.0] * spectrum_count} for time in ("current", "filtered")
        },
        "config": {"dls": [0.0] * 2048, "doro": [0.0] * 2048, "so": [0.0] * spectrum_count},
    }
    formal = {"config": {name: values.copy() for name, values in first["config"].items()}}
    if bad_field is None:
        verify_cold_boundary(first, formal, internal_aqua=True)
        return
    if bad_field in first["atmosphereBefore"]:
        first["atmosphereBefore"][bad_field]["logPressure"][64] = 0.00001
    else:
        formal["config"][bad_field][0] = 1.0
    with pytest.raises(ValueError, match=bad_field):
        verify_cold_boundary(first, formal, internal_aqua=True)


@pytest.mark.parametrize("mismatch", [None, "dls", "xsst", "dsnowz", "dsoilt", "xiced", "dql"])
def test_stock_pair_checks_the_actual_first_short_step_surface(mismatch: str | None) -> None:
    points = 32 * 64
    land_k, ocean_k = 273.16, 271.5
    nominal = {"initialLandTemperatureK": land_k, "initialSeaTemperatureK": ocean_k}
    land = [1, 1, 0, *([1] * (points - 3))]
    glacier = [1, *([0] * (points - 1))]
    config = {"dls": land, "dglac": glacier}
    surface = {
        name: [0.0] * points
        for name in ("dwatc", "driver", "dicec", "xiced", "xicec", "xicecc", "xsnow", "xoflux")
    }
    land_temperatures = [land_k if is_land else 1e20 for is_land in land]
    surface.update(
        dts=land_temperatures,
        dsoilt=land_temperatures * 5,
        xts=[ocean_k] * points,
        xsst=[ocean_k] * points,
        dsnowz=[float(value * 5) for value in glacier],
        drhs=[
            float(not is_land or is_glacier)
            for is_land, is_glacier in zip(land, glacier, strict=True)
        ],
        dcc=[0.0] * (points * 10),
        dql=[0.0] * (points * 10),
    )
    first = {"config": config, "surfaceBefore": surface}
    formal = {"config": {**config, "dls": land.copy()}}
    if mismatch is None:
        verify_cold_reservoirs(nominal, first, formal)
        return
    if mismatch == "dls":
        formal["config"]["dls"][0] = 0
    else:
        point = 2 if mismatch in {"xsst", "xiced"} else 0
        surface[mismatch][point] += 1
    with pytest.raises(ValueError, match=mismatch):
        verify_cold_reservoirs(nominal, first, formal)
