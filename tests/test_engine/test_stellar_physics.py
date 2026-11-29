"""Tests for stellar_physics pure computation module."""

import pytest

from dreamulator.engine.stellar_physics import (
    apply_age_metallicity,
    compute_stellar_parameters,
    condensation_lines,
    effective_temperature,
    equilibrium_temperature,
    evolution_progress,
    habitable_zone_boundaries,
    habitable_zone_center,
    instellation,
    instellation_earth_units,
    invert_mass_from_luminosity,
    kepler_orbital_period,
    main_sequence_lifetime,
    mass_luminosity_zams,
    mass_radius_zams,
    polar_circle_latitude_deg,
    polar_day_fraction_of_year,
    solar_day_days,
)


class TestMassLuminosityZAMS:
    """Test the four-segment Kippenhahn mass-luminosity relation."""

    def test_low_mass_star(self):
        """Fully convective low-mass star (M < 0.43)."""
        L = mass_luminosity_zams(0.2)
        expected = 0.23 * 0.2**2.3
        assert pytest.approx(expected, rel=1e-6) == L

    def test_solar_mass(self):
        """Solar-type star (0.43 ≤ M < 2): L = M^4."""
        assert mass_luminosity_zams(1.0) == pytest.approx(1.0, rel=1e-6)

    def test_mid_mass(self):
        """Mid-mass star (2 ≤ M < 55)."""
        L = mass_luminosity_zams(5.0)
        expected = 1.4 * 5.0**3.5
        assert pytest.approx(expected, rel=1e-6) == L

    def test_high_mass(self):
        """Very massive star (M ≥ 55), radiation-pressure dominated."""
        L = mass_luminosity_zams(60.0)
        expected = 32000.0 * 60.0
        assert pytest.approx(expected, rel=1e-6) == L

    def test_boundary_continuity_low(self):
        """Continuity at M = 0.43 boundary."""
        L_below = 0.23 * 0.43**2.3
        L_above = 0.43**4.0
        # These should be approximately equal (piecewise continuity)
        assert L_below == pytest.approx(L_above, rel=0.05)

    def test_boundary_continuity_mid(self):
        """Continuity at M = 2 boundary."""
        L_below = 2.0**4.0  # = 16
        L_above = 1.4 * 2.0**3.5
        assert L_below == pytest.approx(L_above, rel=0.05)


class TestMassRadiusZAMS:
    """Test the modified Demircan & Kahraman mass-radius relation."""

    def test_solar_radius(self):
        """M=1 → R=1 (by design of modified relation)."""
        assert mass_radius_zams(1.0) == pytest.approx(1.0, rel=1e-6)

    def test_low_mass(self):
        R = mass_radius_zams(0.5)
        expected = 0.5**0.945
        assert pytest.approx(expected, rel=1e-6) == R

    def test_high_mass(self):
        R = mass_radius_zams(3.0)
        expected = 1.25 * 3.0**0.555
        assert pytest.approx(expected, rel=1e-6) == R


class TestMainSequenceLifetime:
    def test_sun(self):
        assert main_sequence_lifetime(1.0) == pytest.approx(10.0, rel=1e-6)

    def test_massive_star_short_lived(self):
        t = main_sequence_lifetime(10.0)
        assert t < 0.1  # ~31 Myr

    def test_low_mass_long_lived(self):
        t = main_sequence_lifetime(0.2)
        assert t > 100  # > 100 Gyr


class TestEvolutionProgress:
    def test_sun(self):
        tau = evolution_progress(4.6, 1.0)
        assert tau == pytest.approx(0.46, rel=0.01)

    def test_newborn(self):
        assert evolution_progress(0.0, 1.0) == 0.0

    def test_clamped_at_one(self):
        """Star past MS lifetime is clamped to τ=1."""
        assert evolution_progress(100.0, 1.0) == 1.0


class TestAgeMetallicity:
    def test_solar_normalisation(self):
        """M=1, t=4.6 Gyr → L=1.0, R=1.0 (solar normalisation)."""
        tau = evolution_progress(4.6, 1.0)
        L, R = apply_age_metallicity(1.0, 1.0, tau, z=1.0)
        assert pytest.approx(1.0, rel=0.01) == L
        assert pytest.approx(1.0, rel=0.01) == R

    def test_low_metallicity_hotter(self):
        """Low metallicity → slightly higher luminosity, smaller radius."""
        L_low, R_low = apply_age_metallicity(1.0, 1.0, 0.0, z=0.1)
        L_solar, R_solar = apply_age_metallicity(1.0, 1.0, 0.0, z=1.0)
        assert L_low > L_solar  # z^-0.1 > 1 for z < 1
        assert R_low < R_solar  # z^0.05 < 1 for z < 1


class TestEffectiveTemperature:
    def test_sun(self):
        T = effective_temperature(1.0, 1.0)
        assert pytest.approx(5772.0, rel=1e-6) == T

    def test_hotter_star(self):
        """Higher L/R² → higher T."""
        T = effective_temperature(10.0, 2.0)
        assert T > 5772.0


class TestInvertMassFromLuminosity:
    def test_solar(self):
        M = invert_mass_from_luminosity(1.0)
        assert pytest.approx(1.0, rel=1e-3) == M

    def test_low_luminosity(self):
        M = invert_mass_from_luminosity(0.01)
        assert 0.1 < M < 0.5

    def test_high_luminosity(self):
        M = invert_mass_from_luminosity(1000.0)
        assert M > 2.0

    @pytest.mark.parametrize("mass_in", [0.2, 0.5, 1.0, 2.5, 10.0])
    def test_roundtrip_with_age(self, mass_in):
        """Forward (with age) → inverse roundtrip should recover mass exactly."""
        p = compute_stellar_parameters(mass=mass_in, age_gyr=3.0)
        M_out = invert_mass_from_luminosity(p["luminosity"], age_gyr=3.0)
        assert M_out == pytest.approx(mass_in, rel=1e-4)

    def test_age_matters(self):
        """Same luminosity at different ages → different masses."""
        M_young = invert_mass_from_luminosity(1.0, age_gyr=1.0)
        M_old = invert_mass_from_luminosity(1.0, age_gyr=8.0)
        # Older star must be less massive to have the same luminosity
        # (because age brightening makes even lower-mass stars reach L=1)
        assert M_young != pytest.approx(M_old, rel=0.01)


class TestComputeStellarParameters:
    def test_sun_exact(self):
        """M=1, t=4.6 Gyr, Z=0 → L=1, R=1, T=5772."""
        p = compute_stellar_parameters(mass=1.0, age_gyr=4.6, metallicity_dex=0.0)
        assert p["luminosity"] == pytest.approx(1.0, rel=0.01)
        assert p["radius"] == pytest.approx(1.0, rel=0.01)
        assert p["temperature"] == pytest.approx(5772.0, rel=0.01)
        assert p["input_mode"] == "mass"

    def test_m_dwarf(self):
        """M=0.45 M dwarf — should give low luminosity and temperature."""
        p = compute_stellar_parameters(mass=0.45, age_gyr=5.0)
        assert p["luminosity"] < 0.1
        assert p["temperature"] < 4000
        assert p["ms_lifetime_gyr"] > 50

    def test_luminosity_input_mode(self):
        """Provide only luminosity → engine inverts to mass, roundtrip is exact."""
        p = compute_stellar_parameters(luminosity=1.0, age_gyr=4.6)
        assert p["mass"] == pytest.approx(1.0, rel=1e-4)
        assert p["luminosity"] == pytest.approx(1.0, rel=1e-4)
        assert p["input_mode"] == "luminosity"

    @pytest.mark.parametrize(
        "mass_in,age", [(0.2, 1.0), (0.45, 5.0), (1.0, 4.6), (2.5, 0.5), (5.0, 0.1)]
    )
    def test_luminosity_roundtrip_exact(self, mass_in, age):
        """Forward → luminosity-only input should recover the same mass."""
        forward = compute_stellar_parameters(mass=mass_in, age_gyr=age)
        inverse = compute_stellar_parameters(luminosity=forward["luminosity"], age_gyr=age)
        assert inverse["mass"] == pytest.approx(mass_in, rel=1e-4)
        assert inverse["luminosity"] == pytest.approx(forward["luminosity"], rel=1e-4)

    def test_both_mode(self):
        """Provide both mass and luminosity."""
        p = compute_stellar_parameters(mass=1.0, luminosity=1.0, age_gyr=4.6)
        assert p["input_mode"] == "both"
        assert p["luminosity"] == 1.0  # User override

    def test_neither_raises(self):
        with pytest.raises(ValueError, match="(?i)at least one"):
            compute_stellar_parameters()

    def test_metallicity_effect(self):
        """Low metallicity → higher temperature."""
        p_solar = compute_stellar_parameters(mass=1.0, metallicity_dex=0.0)
        p_poor = compute_stellar_parameters(mass=1.0, metallicity_dex=-1.0)
        assert p_poor["temperature"] > p_solar["temperature"]


class TestHabitableZone:
    def test_solar_hz(self):
        """Solar HZ boundaries should match Kopparapu (2013) values."""
        hz = habitable_zone_boundaries(1.0, 5772.0)
        assert hz["runaway_greenhouse_au"] == pytest.approx(0.951, rel=0.02)
        assert hz["max_greenhouse_au"] == pytest.approx(1.677, rel=0.02)
        assert hz["recent_venus_au"] < hz["runaway_greenhouse_au"]
        assert hz["early_mars_au"] > hz["max_greenhouse_au"]

    def test_dim_star_hz_closer(self):
        """Dimmer star → HZ closer in."""
        hz_sun = habitable_zone_boundaries(1.0, 5772.0)
        hz_m = habitable_zone_boundaries(0.03, 3500.0)
        assert hz_m["runaway_greenhouse_au"] < hz_sun["runaway_greenhouse_au"]


class TestInstellation:
    def test_solar_constant(self):
        """Earth receives ~1361 W/m² from the Sun."""
        S = instellation(1.0, 1.0)
        assert pytest.approx(1361.0, rel=0.01) == S

    def test_inverse_square(self):
        """Doubling distance → 1/4 flux."""
        S1 = instellation(1.0, 1.0)
        S2 = instellation(1.0, 2.0)
        assert pytest.approx(S1 / 4.0, rel=1e-6) == S2

    def test_earth_units(self):
        assert instellation_earth_units(1.0, 1.0) == pytest.approx(1.0, rel=1e-6)
        assert instellation_earth_units(4.0, 2.0) == pytest.approx(1.0, rel=1e-6)


class TestEquilibriumTemperature:
    def test_earth(self):
        """Earth's equilibrium temperature ≈ 255 K (full redistribution)."""
        T = equilibrium_temperature(1.0, 1.0, albedo=0.3, f_redist=16.0)
        assert pytest.approx(255.0, rel=0.02) == T

    def test_dayside_only(self):
        """Dayside-only redistribution → higher temperature."""
        T_full = equilibrium_temperature(1.0, 1.0, f_redist=16.0)
        T_day = equilibrium_temperature(1.0, 1.0, f_redist=8.0)
        assert T_day > T_full

    def test_zero_albedo(self):
        """No reflection → higher temperature."""
        T_albedo = equilibrium_temperature(1.0, 1.0, albedo=0.3)
        T_black = equilibrium_temperature(1.0, 1.0, albedo=0.0)
        assert T_black > T_albedo


class TestCondensationLines:
    def test_solar_snow_line(self):
        """Water snow line for Sun ≈ 2.7 AU."""
        lines = condensation_lines(1.0)
        assert lines["water_snow_line_au"] == pytest.approx(2.7, rel=0.1)

    def test_ordering(self):
        """Rock < water < CO₂ < CO."""
        lines = condensation_lines(1.0)
        assert lines["rock_line_au"] < lines["water_snow_line_au"]
        assert lines["water_snow_line_au"] < lines["co2_ice_line_au"]
        assert lines["co2_ice_line_au"] < lines["co_snow_line_au"]

    def test_scales_with_sqrt_luminosity(self):
        """Snow lines scale as √L."""
        lines_1 = condensation_lines(1.0)
        lines_4 = condensation_lines(4.0)
        ratio = lines_4["water_snow_line_au"] / lines_1["water_snow_line_au"]
        assert ratio == pytest.approx(2.0, rel=0.01)


class TestHabitableZoneCenter:
    def test_solar_hz_center(self):
        """Solar HZ center ≈ 1.26 AU (log-mean of 0.951 and 1.677 AU)."""
        d = habitable_zone_center(1.0, 5772.0)
        assert d == pytest.approx(1.263, rel=0.02)

    def test_demo_hz_center(self):
        """Demo-stub HZ center ≈ 0.27 AU."""
        d = habitable_zone_center(0.0357, 3858.0)
        assert d == pytest.approx(0.2689, rel=0.01)

    def test_between_boundaries(self):
        """HZ center must lie between inner and outer boundaries."""
        hz = habitable_zone_boundaries(1.0, 5772.0)
        d = habitable_zone_center(1.0, 5772.0)
        assert hz["runaway_greenhouse_au"] < d < hz["max_greenhouse_au"]


class TestKeplerOrbitalPeriod:
    def test_earth(self):
        """Earth: a=1 AU, M=1 M☉ → P=365.25 days."""
        P = kepler_orbital_period(1.0, 1.0)
        assert pytest.approx(365.25, rel=1e-4) == P

    def test_planet_giant(self):
        """planet_giant: a=0.2795 AU, M=0.4499 M☉ → P≈80.45 days."""
        P = kepler_orbital_period(0.2795, 0.4499)
        assert pytest.approx(80.45, rel=0.01) == P

    def test_scales_correctly(self):
        """Doubling semi-major axis → P increases by 2^1.5 ≈ 2.83."""
        P1 = kepler_orbital_period(1.0, 1.0)
        P2 = kepler_orbital_period(2.0, 1.0)
        assert pytest.approx(2.0**1.5, rel=1e-4) == P2 / P1


class TestSolarDay:
    """Solar (synodic) day: 1/P_solar = |1/P_sidereal − 1/P_year|."""

    def test_earth(self):
        """Earth: sidereal 1 d, year 365.25 d → solar day ≈ 1.0027 d."""
        P = solar_day_days(1.0, 365.25)
        assert pytest.approx(1.0 / (1.0 - 1.0 / 365.25), rel=1e-9) == P
        assert pytest.approx(1.0027, rel=1e-3) == P

    def test_demo_locked_moon(self):
        """Demo: locked to planet_giant at 3.25 d, heliocentric year 67 d → 3.42 d.

        Regression anchor: docs/knowledge/astrophysics/sidereal_solar_day.md
        and demo physical_params.md both give 3.42 d (82.0 h).
        """
        P = solar_day_days(3.25, 67.0)
        assert pytest.approx(3.42, rel=1e-2) == P

    def test_moon_synodic_month(self):
        """The Moon: 27.32 d sidereal month, 365.25 d year → 29.53 d."""
        P = solar_day_days(27.32, 365.25)
        assert pytest.approx(29.53, rel=1e-2) == P

    def test_mercury_3_2_resonance(self):
        """Mercury: 58.65 d rotation, 88 d year → 176 d solar day."""
        P = solar_day_days(58.65, 88.0)
        assert pytest.approx(176.0, rel=0.01) == P

    def test_star_locked_body_has_infinite_solar_day(self):
        """P_sidereal == P_year (tidally locked to the star) → None."""
        assert solar_day_days(16.6, 16.6) is None

    def test_slow_prograde_rotator(self):
        """Rotation slower than the year: frequency difference still positive."""
        P = solar_day_days(100.0, 50.0)
        assert pytest.approx(100.0, rel=1e-9) == P  # |1/100 − 1/50| = 1/100


class TestPolarGeometry:
    def test_polar_circle_earth(self):
        """Earth ε=23.44° → polar circles at ±66.56°."""
        assert polar_circle_latitude_deg(23.44) == pytest.approx(66.56)

    def test_polar_circle_demo(self):
        """Demo ε=9° → ±81° (physical_params.md)."""
        assert polar_circle_latitude_deg(9.0) == pytest.approx(81.0)

    def test_zero_tilt_no_polar_day(self):
        assert polar_circle_latitude_deg(0.0) == pytest.approx(90.0)
        assert polar_day_fraction_of_year(0.0, 90.0) == 0.0

    def test_pole_has_half_year_day(self):
        assert polar_day_fraction_of_year(23.44, 90.0) == pytest.approx(0.5)
        assert polar_day_fraction_of_year(9.0, -90.0) == pytest.approx(0.5)

    def test_polar_circle_boundary_is_zero(self):
        assert polar_day_fraction_of_year(23.44, 66.56) == pytest.approx(0.0, abs=1e-6)

    def test_below_polar_circle_is_zero(self):
        assert polar_day_fraction_of_year(23.44, 45.0) == 0.0

    def test_north_cape_matches_observation(self):
        """71.2°N (North Cape): ≈0.204 of the year ≈ 74 geometric days."""
        frac = polar_day_fraction_of_year(23.44, 71.2)
        assert frac == pytest.approx(0.204, abs=0.01)
        assert frac * 365.25 == pytest.approx(74.4, abs=1.0)

    def test_monotonic_in_latitude(self):
        fracs = [polar_day_fraction_of_year(23.44, lat) for lat in (67.0, 75.0, 85.0, 90.0)]
        assert fracs == sorted(fracs)


class TestTemperatureOverride:
    """Authored T_eff override (route-1 demo star: slightly hotter/bluer than MLR).

    The (L, R, T) triple must stay Stefan-Boltzmann consistent: an authored
    temperature re-derives the radius, R = sqrt(L) / (T/T_sun)^2.
    """

    def test_override_adopted_and_radius_rederived(self):
        p = compute_stellar_parameters(
            mass=0.65, luminosity=0.1216, age_gyr=5.9, temperature=4365.0
        )
        assert p["temperature"] == pytest.approx(4365.0)
        assert p["luminosity"] == pytest.approx(0.1216)
        expected_r = 0.1216**0.5 / (4365.0 / 5772.0) ** 2
        assert p["radius"] == pytest.approx(expected_r, rel=1e-4)

    def test_no_override_gives_sb_temperature(self):
        p = compute_stellar_parameters(mass=0.65, luminosity=0.1216, age_gyr=5.9)
        # SB prediction at the MLR radius (route-1 demo star: ~4328 K, i.e. the
        # authored 4365 is a +0.9% override — within the silent-accept band)
        assert p["temperature"] == pytest.approx(
            effective_temperature(p["luminosity"], p["radius"]), abs=0.2
        )
        assert p["temperature"] < 4365.0

    def test_metallicity_lowers_radius_raises_temperature(self):
        """Metal-poor (Z<1): L up, R down, T up (Eker 2018 scalings)."""
        p_solar = compute_stellar_parameters(mass=0.65, age_gyr=5.9, metallicity_dex=0.0)
        p_poor = compute_stellar_parameters(mass=0.65, age_gyr=5.9, metallicity_dex=-0.15)
        assert p_poor["luminosity"] > p_solar["luminosity"]
        assert p_poor["radius"] < p_solar["radius"]
        assert p_poor["temperature"] > p_solar["temperature"]
