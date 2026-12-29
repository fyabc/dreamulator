import numpy as np
import pytest

from dreamulator.gcm.eps_archive import EpsClimateArchive, _aligned_fields
from dreamulator.gcm.to_mesh import SECONDS_PER_EARTH_MONTH


def _archive(seconds_per_step: int = 900) -> EpsClimateArchive:
    points = 32 * 64
    duration = 35065  # The orbital year is not divisible by twelve model months.
    edges = [index * duration // 12 for index in range(13)]
    mu, _ = np.polynomial.legendre.leggauss(32)
    return EpsClimateArchive.model_validate(
        {
            "format": "dreamulator-eps-climate-v1",
            "runId": "test-orbit",
            "solverVersion": "ourwebeps-stock-map-v2",
            "resolution": 21,
            "stepsPerOrbit": duration,
            "secondsPerStep": seconds_per_step,
            "forcing": {
                "rotationPeriodDays": 1,
                "orbitalPeriodDays": duration * seconds_per_step / 86400,
                "stellarFluxWPerM2": 1361,
                "eccentricity": 0.0167,
                "obliquityDeg": 23.44,
                "seaLevelPressurePa": 101325,
                "co2MoleFraction": 0.000362,
                "periapsisSolarLongitudeDeg": 281,
                "epochMeanAnomalyDeg": 12,
            },
            "source": {
                "meshSha256": "1" * 64,
                "comparisonSha256": "2" * 64,
                "surfaceSha256": "3" * 64,
                "radiusM": 6371000,
                "gravityMPerS2": 9.81,
            },
            "grid": {
                "latitudeDeg": np.degrees(np.arcsin(mu[::-1])).tolist(),
                "longitudeCount": 64,
                "firstLongitudeDeg": 0,
                "elevationM": [0] * points,
                "landMask": [0] * points,
            },
            "months": [
                {
                    "fromStep": start,
                    "untilStep": end,
                    "airTemperature2mK": [273.15 + index] * points,
                    "precipitationMm": [(end - start) * seconds_per_step * 1e-5] * points,
                    "seaLevelPressureHpa": [1000] * points,
                    "lowestLayerWindEastMs": [-4] * points,
                    "lowestLayerWindNorthMs": [2] * points,
                }
                for index, (start, end) in enumerate(zip(edges[:-1], edges[1:], strict=True))
            ],
        }
    )


@pytest.mark.parametrize("seconds_per_step", [900, 2700])
def test_alignment_conserves_precipitation_and_orbital_mean(seconds_per_step: int) -> None:
    archive = _archive(seconds_per_step)
    start, fields = _aligned_fields(archive)
    assert start == 0
    widths = np.array([month.until_step - month.from_step for month in archive.months])
    expected_temperature = np.average(np.arange(12), weights=widths)
    assert fields[:, 0, 0, 0].mean() == pytest.approx(expected_temperature)
    assert fields[:, 1, 0, 0].sum() == pytest.approx(12 * SECONDS_PER_EARTH_MONTH * 1e-5)
    np.testing.assert_allclose(fields[:, 2, 0, 0], 1000)
    np.testing.assert_allclose(fields[:, 3, 0, 0], -4)


def test_alignment_rejects_an_incomplete_window() -> None:
    archive = _archive()
    archive.months[-1].until_step -= 1
    with pytest.raises(ValueError, match="twelve consecutive complete model months"):
        _aligned_fields(archive)


def test_legacy_and_custom_eps_surface() -> None:
    archive = _archive()
    assert archive.forcing.eps_surface["mixed_layer_depth_m"] == 50
    data = archive.model_dump(by_alias=True)
    surface = data["forcing"]["epsSurface"]
    surface["mixed_layer_depth_m"] = 20
    assert EpsClimateArchive.model_validate(data).forcing.eps_surface["mixed_layer_depth_m"] == 20
    surface["maximum_ice_albedo"] = 0.01
    with pytest.raises(ValueError):
        EpsClimateArchive.model_validate(data)


def test_initial_temperature_is_optional_eps_provenance() -> None:
    data = _archive().model_dump(by_alias=True, exclude_none=True)
    assert "initialization" not in data["source"]
    data["source"]["initialization"] = {"strategy": "custom", "temperatureK": 260}
    saved = EpsClimateArchive.model_validate(data)
    assert saved.source.initialization is not None
    assert saved.source.initialization.temperature_k == 260
    data["source"]["initialization"]["temperatureK"] = -1
    with pytest.raises(ValueError):
        EpsClimateArchive.model_validate(data)
