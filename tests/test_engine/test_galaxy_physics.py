"""Tests for deterministic host galaxy and local stellar neighborhood generation."""

from __future__ import annotations

from dreamulator.engine.galaxy_physics import SCHEMA_VERSION, generate_galaxy_neighborhood


def test_galaxy_neighborhood_deterministic_and_earth_anchors() -> None:
    a = generate_galaxy_neighborhood(42, host_star_name="Demo Star", host_spectral_class="K")
    b = generate_galaxy_neighborhood(42, host_star_name="Demo Star", host_spectral_class="K")
    assert a == b
    assert a.schema_version == SCHEMA_VERSION
    assert len(a.neighbors) == 120
    assert len(a.bright_sky_stars) == 40
    assert all(s.distance_ly >= 40.0 and s.apparent_magnitude <= 3.0 for s in a.bright_sky_stars)
    assert all(3.5 <= s.distance_ly <= 35.0 for s in a.neighbors)
    assert [s.distance_ly for s in a.neighbors] == sorted(s.distance_ly for s in a.neighbors)

    earth = generate_galaxy_neighborhood(
        0, host_star_name="Sol", host_spectral_class="G", is_earth=True
    )
    assert earth.galaxy.name == "Milky Way"
    names = {s.name for s in earth.neighbors}
    assert "Proxima Centauri" in names
    assert "Sirius A" in names
    assert "Vega" in names
    sky_names = {s.name for s in earth.bright_sky_stars}
    assert {"Canopus", "Betelgeuse", "Rigel", "Polaris"}.issubset(sky_names)
