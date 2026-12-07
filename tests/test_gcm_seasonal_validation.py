import hashlib
from pathlib import Path

import numpy as np
import pytest

from dreamulator.gcm.seasonal_validation import (
    DAY_S,
    daily_overlap_seconds,
    paired_zonal_statistics,
    regular_to_gaussian_zonal,
    seasonal_windows,
)
from scripts.climate.gcm.make_eps_seasonal_manifest import (
    INTERNAL_AQUAPLANET_BOUNDARY,
    read_cloud_thresholds,
    read_convective_cloud_rainfall_day_s,
    read_initial_sea_temperature,
    read_land_snow_albedo,
    read_open_ocean_albedo,
    read_sea_ice_albedo,
    read_shortwave_optics,
    read_shortwave_rayleigh_scale,
    uses_internal_aquaplanet,
)


def test_circular_orbit_respects_epoch_phase_and_integer_clock() -> None:
    windows = seasonal_windows(
        start_step=34560,
        step_s=900,
        steps_per_orbit=35064,
        eccentricity=0,
        periapsis_longitude_deg=20,
        epoch_mean_anomaly_deg=70,
        covered_from_s=0,
        covered_until_s=366 * DAY_S,
    )
    assert [window.longitude_deg for window in windows] == [0, 90, 180, 270, 0]
    assert windows[1].start_s == pytest.approx(5.25 * DAY_S)
    assert all(
        window.end_s - window.start_s == pytest.approx(365.25 * DAY_S / 4) for window in windows
    )
    assert windows[-1].end_s > 366 * DAY_S


def test_eccentric_seasons_preserve_duration_without_equal_quarters() -> None:
    windows = seasonal_windows(
        start_step=0,
        step_s=900,
        steps_per_orbit=9600,
        eccentricity=0.2,
        periapsis_longitude_deg=0,
        epoch_mean_anomaly_deg=0,
        covered_from_s=0,
        covered_until_s=100 * DAY_S,
    )
    assert [window.longitude_deg for window in windows] == [0, 90, 180, 270]
    durations = [window.end_s - window.start_s for window in windows]
    assert durations[0] < 25 * DAY_S < durations[1]
    assert sum(durations) == pytest.approx(100 * DAY_S)
    overlaps = np.array(
        [
            daily_overlap_seconds(
                first_day=0, day_count=100, start_s=window.start_s, end_s=window.end_s
            )
            for window in windows
        ]
    )
    np.testing.assert_allclose(overlaps.sum(axis=0), DAY_S)


def test_averages_profiles_before_calculating_error_and_ignores_uncovered_rows() -> None:
    durations = daily_overlap_seconds(
        first_day=3, day_count=4, start_s=3.5 * DAY_S, end_s=5 * DAY_S
    )
    np.testing.assert_array_equal(durations, [DAY_S / 2, DAY_S, 0, 0])
    reference = [[0, 0, np.nan], [0, 0, np.nan], [np.nan] * 3, [np.nan] * 3]
    candidate = [[-2, 2, np.nan], [1, 2, np.nan], [np.nan] * 3, [np.nan] * 3]
    result = paired_zonal_statistics(reference, candidate, durations, area=[3, 1, 0])
    assert result == {"native": 0, "browser": 0.5, "bias": 0.5, "zonalRms": 1}


def test_rejects_missing_samples_in_covered_rows() -> None:
    with pytest.raises(ValueError, match="finite values"):
        paired_zonal_statistics([[np.nan]], [[0]], [DAY_S], [1])


def test_remapping_preserves_global_integrals_and_hemisphere_orientation() -> None:
    source = np.array([[1, 2, 0, 0], [3, 3, 3, 3]])
    result = regular_to_gaussian_zonal(source, 32)
    gaussian_weights = np.polynomial.legendre.leggauss(32)[1][::-1] / 2
    source_weights = -np.diff(np.cos(np.linspace(0, np.pi, 5))) / 2
    np.testing.assert_allclose(result @ gaussian_weights, source @ source_weights, atol=1e-14)
    np.testing.assert_allclose(result[1], 3, atol=1e-14)
    np.testing.assert_allclose(result[0, 16:], 0, atol=1e-14)


def test_reads_expanded_native_cloud_threshold_profile() -> None:
    identity = "\n RCRITMOD=1,\n RCRITSLOPE=0,"
    assert read_cloud_thresholds(" RCRIT=0.95, 8*8.5D-1, 0.95," + identity) == [
        0.95,
        *([0.85] * 8),
        0.95,
    ]
    with pytest.raises(ValueError, match="ten cloud thresholds"):
        read_cloud_thresholds("RCRIT=9*0.85," + identity)
    with pytest.raises(ValueError, match="Invalid effective cloud threshold"):
        read_cloud_thresholds("RCRIT=10*1," + identity)


def test_reads_cloud_thresholds_after_native_multiplier_and_vertical_slope() -> None:
    report = " RCRIT=10*0.85,\n RCRITMOD=0.9D0,\n RCRITSLOPE=0.1D0,"
    np.testing.assert_allclose(
        read_cloud_thresholds(report), 0.765 * np.linspace(0.92, 1.1, 10), rtol=0, atol=2e-16
    )
    with pytest.raises(ValueError, match="Invalid effective cloud threshold"):
        read_cloud_thresholds(report.replace("0.9D0", "1.2D0"))


def test_reads_runtime_solar_day_instead_of_namelist_default_or_integer_clock() -> None:
    report = "SOLAR_DAY=86400.0,\nTimesteps per day: 303\n* Solar    day: 273018.2 [s] *\n"
    assert read_convective_cloud_rainfall_day_s(report) == pytest.approx(273_018.2)
    with pytest.raises(ValueError, match="Missing stock diagnostic"):
        read_convective_cloud_rainfall_day_s(" SOLAR_DAY=86400.0,")
    with pytest.raises(ValueError, match="Invalid effective solar day"):
        read_convective_cloud_rainfall_day_s("* Solar    day      :  0.0 [s] *")


def test_reads_effective_snow_albedo_for_static_forest() -> None:
    report = (
        " NVEG=0,\n NSIMPLEALBEDO=1,\n RINIFOR=5.0D-1,\n"
        " * Init dforest    [code = 212] internally *\n"
        " Snow max: 0.8\n Snow min: 0.4\n Snow max: 0.8\n Snow min: 0.4\n"
    )
    assert read_land_snow_albedo(report) == pytest.approx((0.35, 0.60))
    assert read_land_snow_albedo(report.replace("5.0D-1", "0")) == pytest.approx((0.4, 0.8))
    with pytest.raises(ValueError, match="static forest"):
        read_land_snow_albedo(report.replace("NVEG=0", "NVEG=1"))
    with pytest.raises(ValueError, match="static forest"):
        read_land_snow_albedo(report.replace("internally", "from file"))
    with pytest.raises(ValueError, match="static forest"):
        read_land_snow_albedo(report.replace("NSIMPLEALBEDO=1", "NSIMPLEALBEDO=0"))
    with pytest.raises(ValueError, match="shortwave bands"):
        different_band = report.replace("Snow min: 0.4\n Snow max", "Snow min: 0.2\n Snow max")
        read_land_snow_albedo(different_band)


def test_reads_common_native_ice_albedo_from_either_fortran_array_notation() -> None:
    report = " DICEALBMN = 2*4.334774D-1,\n DICEALBMX = 0.6058144, 0.6058144,\n"
    assert read_sea_ice_albedo(report) == pytest.approx((0.4334774, 0.6058144))
    with pytest.raises(ValueError, match="exactly two"):
        read_sea_ice_albedo(report.replace("2*", "3*"))
    with pytest.raises(ValueError, match="equal, bounded"):
        read_sea_ice_albedo(report.replace("0.6058144, 0.6058144", "0.6058144, 0.7"))
    with pytest.raises(ValueError, match="maximum"):
        read_sea_ice_albedo(report.replace("0.6058144", "0.3"))


def test_open_ocean_albedo_comes_from_effective_spectral_boundary() -> None:
    report = """NSTARTEMP=1,
 NECHAM=0,
 NECHAM6=0,
 Overall ocean albedo: 0.0671256
 ALBSEA=0.19,
 DOCEANALB=2*1.0D-1,
"""
    assert read_open_ocean_albedo(report) == pytest.approx(0.1)
    with pytest.raises(ValueError, match="fixed open-ocean"):
        read_open_ocean_albedo(report.replace("NECHAM6=0", "NECHAM6=1"))
    with pytest.raises(ValueError, match="Broadband and band-specific"):
        read_open_ocean_albedo(report.replace("NSTARTEMP=1", "NSTARTEMP=0"))
    with pytest.raises(ValueError, match="equal, bounded"):
        read_open_ocean_albedo(report.replace("2*1.0D-1", "0.1, 0.19"))


def test_shortwave_optics_pairs_default_spectrum_only_with_matching_ocean_bands() -> None:
    report = """NAQUA=1,
 NSTARTEMP=0,
 NSTARFILE=0,
 NECHAM=0,
 NECHAM6=0,
 NRSCAT=1,
 NEWRSC=0,
 ALBSEA=0.1,
 ALBICE=0.7,
 DOCEANALB=2*1.0D-1,
 DICEALBMN=2*0.5,
 DICEALBMX=2*0.7,
"""
    expected = {
        "shortwaveVisibleFraction": 0.517,
        "shortwaveRayleighSpectralScale": 100_000 / 101_100,
        "openOceanAlbedo": 0.1,
        "seaIceAlbedoAt273K": 0.5,
        "maximumSeaIceAlbedo": 0.7,
    }
    assert read_shortwave_optics(report) == pytest.approx(expected)
    with pytest.raises(ValueError, match="all-ocean"):
        read_shortwave_optics(report.replace("NAQUA=1", "NAQUA=0"))
    with pytest.raises(ValueError, match="sea ice albedos differ"):
        read_shortwave_optics(report.replace("ALBICE=0.7", "ALBICE=0.6"))
    with pytest.raises(ValueError, match="spectrum configuration"):
        read_shortwave_optics(report.replace("NSTARFILE=0", "NSTARFILE=1"))

    stellar = report.replace("NSTARTEMP=0", "NSTARTEMP=1").replace("ALBICE=0.7", "ALBICE=0.6")
    stellar += "Energy fraction below 0.75 microns: 0.48\nRayleigh scattering coefficient: 0.9\n"
    expected.update(
        shortwaveVisibleFraction=0.48, shortwaveRayleighSpectralScale=0.9 * 100_000 / 101_100
    )
    assert read_shortwave_optics(stellar) == pytest.approx(expected)
    with pytest.raises(ValueError, match="visible fraction"):
        read_shortwave_optics(stellar.replace("0.48", "1.1"))


def test_rayleigh_scale_identifies_the_active_mode_and_reference_column() -> None:
    report = "NRSCAT=1,\n NEWRSC=0,\n Rayleigh scattering coefficient: 7.5789919819502582D-1\n"
    assert read_shortwave_rayleigh_scale(report) == pytest.approx(0.7496530150296992)
    assert read_shortwave_rayleigh_scale("NRSCAT=0,\n") == 0
    with pytest.raises(ValueError, match="column Rayleigh"):
        read_shortwave_rayleigh_scale(report.replace("NEWRSC=0", "NEWRSC=1"))
    with pytest.raises(ValueError, match="Invalid effective Rayleigh"):
        read_shortwave_rayleigh_scale(report.replace("7.5789919819502582D-1", "NaN"))
    with pytest.raises(ValueError, match="Missing stock diagnostic"):
        read_shortwave_rayleigh_scale("NRSCAT=1,\n NEWRSC=0,\n")


def test_internal_ocean_boundary_checks_start_mode_and_rejects_external_terrain() -> None:
    report = "NAQUA=1,\n NDESERT=0,\n* AQUA planet mode - ignoring land data       *\n"
    reference = {"parameters": {"aquaplanet": True}}
    assert uses_internal_aquaplanet(INTERNAL_AQUAPLANET_BOUNDARY, reference, report)
    for invalid in ({"first_segment": 2}, {"surfaceSha256": {}}, {"parameters": {}}):
        with pytest.raises(ValueError, match="internally generated ocean"):
            uses_internal_aquaplanet(INTERNAL_AQUAPLANET_BOUNDARY, reference | invalid, report)
    assert uses_internal_aquaplanet(
        INTERNAL_AQUAPLANET_BOUNDARY, reference | {"first_segment": 2}, report, warm=True
    )
    with pytest.raises(ValueError, match="internally generated ocean"):
        uses_internal_aquaplanet(
            INTERNAL_AQUAPLANET_BOUNDARY, reference | {"surfaceSha256": {}}, report, warm=True
        )
    with pytest.raises(ValueError, match="internally generated ocean"):
        uses_internal_aquaplanet(
            INTERNAL_AQUAPLANET_BOUNDARY, reference, report.replace("NAQUA=1", "NAQUA=0")
        )
    with pytest.raises(ValueError, match="internal ocean boundary declaration"):
        uses_internal_aquaplanet({"format": "dreamulator-eps-t21-surface-v1"}, reference, report)


def write_seasonal_surface(path: Path, code: int, value: str) -> str:
    row = " ".join([value] * 8) + "\n"
    records = [f"{code} 0 2009{month:02d}01 -1 64 32 0 0\n" + row * 256 for month in range(14)]
    contents = "".join(records).encode("utf-8")
    path.write_bytes(contents)
    return hashlib.sha256(contents).hexdigest()


def test_seasonal_manifest_reads_prescribed_cold_start_from_native_files(tmp_path: Path) -> None:
    report = (
        " TFREEZE= 271.25,\n * Read xclicec <N032_surf_0210.sra> *\n"
        " * Read yclsst <N032_surf_0169.sra> *\n"
    )
    sea_name = "N032_surf_0169.sra"
    ice_name = "N032_surf_0210.sra"
    digests = {
        sea_name: write_seasonal_surface(tmp_path / sea_name, 169, "271.500"),
        ice_name: write_seasonal_surface(tmp_path / ice_name, 210, "0.000"),
    }
    assert read_initial_sea_temperature(tmp_path, report, digests) == pytest.approx(271.5)
    with pytest.raises(ValueError, match="do not confirm reading"):
        read_initial_sea_temperature(tmp_path, report.replace("Read yclsst", "Init yclsst"), None)

    write_seasonal_surface(tmp_path / sea_name, 169, "298.000")
    assert type(read_initial_sea_temperature(tmp_path, report, None)) is int
    with pytest.raises(ValueError, match="checksum differs"):
        read_initial_sea_temperature(tmp_path, report, digests)

    write_seasonal_surface(tmp_path / sea_name, 169, "271.000")
    with pytest.raises(ValueError, match="outside the paired configuration"):
        read_initial_sea_temperature(tmp_path, report, None)

    write_seasonal_surface(tmp_path / sea_name, 169, "271.500")
    write_seasonal_surface(tmp_path / ice_name, 210, "0.100")
    with pytest.raises(ValueError, match="zero initial sea ice"):
        read_initial_sea_temperature(tmp_path, report, None)

    write_seasonal_surface(tmp_path / ice_name, 210, "0.000")
    sea = tmp_path / sea_name
    text = sea.read_text(encoding="utf-8").replace("271.500", "272.000", 1)
    sea.write_text(text, encoding="utf-8")
    with pytest.raises(ValueError, match="finite, uniform initial surface"):
        read_initial_sea_temperature(tmp_path, report, None)
