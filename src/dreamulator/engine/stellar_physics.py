"""Stellar physics — pure computation functions for mass-luminosity-radius relations,
habitable zones, instellation, and condensation lines.

All functions are pure (no IO, no RNG) and independently testable.

References:
    - Kippenhahn, R., Weigert, A., & Weiss, A. (2012). Stellar Structure and Evolution.
      Springer-Verlag. (Classical four-segment MLR)
    - Demircan, O., & Kahraman, G. (1991). Ap&SS, 181(2), 313-322. (MRR)
    - Gough, D. O. (1981). Solar Physics, 74(1), 21-34. (Solar age evolution)
    - Eker, Z., et al. (2018). MNRAS, 479(4), 5491-5504. (Metallicity effects)
    - Kopparapu, R. K., et al. (2013). ApJ, 765(2), 131. (Habitable zones)
    - Prša, A., et al. (2016). AJ, 151(5), 123. (IAU 2015 solar constants)
    - Carroll, B. W., & Ostlie, D. A. (2017). An Introduction to Modern Astrophysics.
      Cambridge University Press. (Main-sequence lifetime)
"""

from __future__ import annotations

import math

# Fractional deviation at which an authored luminosity or temperature needs review.
CONSISTENCY_THRESHOLD: float = 0.20

# ---------------------------------------------------------------------------
# IAU 2015 Resolution B3 solar reference constants
# Ref: Prša et al. (2016), AJ, 151(5), 123
# ---------------------------------------------------------------------------
AU_KM = 149_597_870.7
SOLAR_RADIUS_KM = 695_700.0
T_SUN_K: float = 5772.0  # Nominal solar effective temperature (K)
L_SUN_W: float = 3.828e26  # Nominal solar luminosity (W)
S_EARTH_W_M2: float = 1361.0  # Solar constant at 1 AU (W/m²)
AU_M: float = 1.496e11  # 1 AU in metres
SIGMA_SB: float = 5.670374419e-8  # Stefan-Boltzmann constant (W m⁻² K⁻⁴)
EARTH_RADIUS_KM = 6371.0
EARTH_MASS_SOL: float = 1.0 / 332946.0  # Earth mass in solar masses (M☉/M⊕)

# Solar age for normalisation (Gyr)
_TAU_SUN: float = 0.46  # Sun's evolution progress at 4.6 Gyr

# Radius age-correction denominator (ensures M=1, t=4.6 → R=1)
_R_AGE_DENOM: float = 1.0 + 0.3 * _TAU_SUN  # = 1.138


# ===================================================================
# Mass–Luminosity Relation (ZAMS)
# Ref: Kippenhahn & Weigert (2012), Stellar Structure and Evolution
# Modified: 0.43–1.0 M☉ segment steepened M^4 → M^4.5 (empirical low-mass MLR,
# Delfosse et al. 2000); plain M^4 over-predicts L by 20–42% for 0.5–0.7 M☉.
# ===================================================================


def mass_luminosity_zams(mass: float) -> float:
    """Zero-age main-sequence luminosity from mass (modified Kippenhahn MLR).

    Args:
        mass: Stellar mass in solar masses (M☉).

    Returns:
        Luminosity in solar luminosities (L☉).
    """
    if mass < 0.5127:  # = 0.23^(1/2.2); where 0.23 M^2.3 meets M^4.5 (continuity)
        return 0.23 * math.pow(mass, 2.3)
    elif mass < 1.0:
        return math.pow(mass, 4.5)  # steeper than M^4; empirical low-mass MLR (Delfosse 2000)
    elif mass < 2.0:
        return math.pow(mass, 4.0)
    elif mass < 55.0:
        return 1.4 * math.pow(mass, 3.5)
    else:
        return 32000.0 * mass


# ===================================================================
# Mass–Radius Relation (ZAMS)
# Ref: Demircan & Kahraman (1991), Ap&SS, 181(2), 313-322
# Modified: removed statistical inflation coefficient so M=1 → R=1
# ===================================================================


def mass_radius_zams(mass: float) -> float:
    """Zero-age main-sequence radius from mass (modified Demircan & Kahraman 1991).

    Args:
        mass: Stellar mass in solar masses (M☉).

    Returns:
        Radius in solar radii (R☉).
    """
    if mass < 1.66:
        return math.pow(mass, 0.945)
    else:
        return 1.25 * math.pow(mass, 0.555)


# ===================================================================
# Main-sequence lifetime & evolution progress
# Ref: Carroll & Ostlie (2017)
# ===================================================================


def main_sequence_lifetime(mass: float) -> float:
    """Main-sequence lifetime in gigayears.

    Args:
        mass: Stellar mass in solar masses (M☉).

    Returns:
        Main-sequence lifetime in Gyr.
    """
    return 10.0 * math.pow(mass, -2.5)


def evolution_progress(age_gyr: float, mass: float) -> float:
    """Evolution progress τ ∈ [0, 1].

    0 = zero-age (just born), 1 = core hydrogen exhausted.

    Args:
        age_gyr: Stellar age in Gyr.
        mass: Stellar mass in solar masses (M☉).

    Returns:
        Evolution progress, clamped to [0, 1].
    """
    t_ms = main_sequence_lifetime(mass)
    return min(age_gyr / t_ms, 1.0)


# ===================================================================
# Age & metallicity corrections
# Ref: Gough (1981), Solar Physics, 74(1), 21-34 (age)
# Ref: Eker et al. (2018), MNRAS, 479(4), 5491 (metallicity)
# ===================================================================


def apply_age_metallicity(
    l_zams: float,
    r_zams: float,
    tau: float,
    z: float,
) -> tuple[float, float]:
    """Apply age evolution and metallicity corrections to ZAMS values.

    Age correction uses Gough (1981) linear evolution model, normalised to
    the Sun's current state (4.6 Gyr, τ=0.46) so that M=1 → L=1, R=1.

    Metallicity correction from stellar homology relations:
    low-Z stars are slightly hotter and smaller.

    Args:
        l_zams: Zero-age luminosity (L☉).
        r_zams: Zero-age radius (R☉).
        tau: Evolution progress [0, 1].
        z: Relative metallicity Z/Z☉ (1.0 = solar).

    Returns:
        (luminosity, radius) in solar units after corrections.
    """
    # Age correction (Gough 1981 inverse, normalised to L0 at tau=_TAU_SUN)
    l_age = l_zams / (1.0 + 0.4 * (1.0 - tau / _TAU_SUN))
    r_age = r_zams * (1.0 + 0.3 * tau) / _R_AGE_DENOM

    # Metallicity correction
    l_final = l_age * math.pow(z, -0.1)
    r_final = r_age * math.pow(z, 0.05)

    return l_final, r_final


# ===================================================================
# Stefan-Boltzmann effective temperature
# Ref: Prša et al. (2016), IAU 2015 Resolution B3
# ===================================================================


def effective_temperature(luminosity: float, radius: float) -> float:
    """Compute effective surface temperature from luminosity and radius.

    T_eff = T☉ × (L / R²)^0.25

    Args:
        luminosity: Luminosity in solar luminosities (L☉).
        radius: Radius in solar radii (R☉).

    Returns:
        Effective temperature in Kelvin.
    """
    return T_SUN_K * math.pow(luminosity / math.pow(radius, 2), 0.25)


# ===================================================================
# Luminosity → Mass inversion (hybrid mode)
# Inverts the Kippenhahn four-segment MLR
# ===================================================================


def invert_mass_from_luminosity(
    luminosity: float,
    age_gyr: float = 4.6,
    metallicity_dex: float = 0.0,
) -> float:
    """Derive stellar mass from luminosity, age, and metallicity via numerical root-finding.

    The forward relation L(M, age, Z) includes age-evolution and metallicity
    corrections that make analytic inversion impractical (the equation
    a·M^b·(1 + c·M^2.5) = target has no closed-form solution).

    Instead, we solve f(M) = L_forward(M) - L_target = 0 using Brent's method,
    which is guaranteed to converge for monotonic functions on a bracketed
    interval.  L(M) is monotonically increasing, so this is safe.

    Args:
        luminosity: Target luminosity in solar luminosities (L☉).
        age_gyr: Stellar age in Gyr (default 4.6).
        metallicity_dex: Metallicity [Fe/H] in dex (default 0.0 = solar).

    Returns:
        Estimated mass in solar masses (M☉).
    """
    from numpy import float64
    from scipy.optimize import brentq

    z = math.pow(10.0, metallicity_dex)

    def forward_l(mass: float) -> float:
        l_z = mass_luminosity_zams(mass)
        tau = min(age_gyr / main_sequence_lifetime(mass), 1.0)
        l_out, _ = apply_age_metallicity(l_z, 1.0, tau, z)
        return l_out

    def f(mass: float) -> float:
        return forward_l(mass) - luminosity

    # Bracket: [0.08 M☉ (hydrogen-burning limit), 120 M☉ (upper MS)]
    root = brentq(f, 0.08, 120.0, xtol=1e-8, rtol=float64(1e-10), full_output=False)
    return float(root)


# ===================================================================
# Comprehensive stellar parameter computation (hybrid entry point)
# ===================================================================


def compute_stellar_parameters(
    mass: float | None = None,
    luminosity: float | None = None,
    age_gyr: float = 4.6,
    metallicity_dex: float = 0.0,
    temperature: float | None = None,
) -> dict[str, float | str]:
    """Compute full stellar parameters using hybrid input mode.

    Provide mass, luminosity, or both:
    - mass only: forward computation of L, R, T_eff.
    - luminosity only: invert to get mass, then compute R, T_eff.
    - both: mass takes priority; reported input_mode is "both".

    An authored ``temperature`` acts as a T_eff override (same dependent-
    variable pattern as luminosity): the (L, R, T) triple is kept
    Stefan-Boltzmann-consistent by re-deriving the radius from the adopted
    L and T, so an override shifts R away from the mass-radius relation —
    that deviation is the consistency metric the engine checks.  Use case:
    slightly hotter/bluer spectrum than the MLR prediction (the demo star,
    +2% — shifts NIR fraction down, which matters for GCM greenhouse and
    Kopparapu HZ thresholds).

    Args:
        mass: Stellar mass (M☉), or None.
        luminosity: Stellar luminosity (L☉), or None.
        age_gyr: Age in gigayears (default 4.6).
        metallicity_dex: Metallicity [Fe/H] in dex (default 0.0 = solar).
        temperature: Authored effective temperature (K), or None to compute.

    Returns:
        Dict with keys: mass, luminosity, radius, temperature,
        ms_lifetime_gyr, evolution_progress, metallicity_z, input_mode.

    Raises:
        ValueError: If neither mass nor luminosity is provided.
    """
    if mass is None and luminosity is None:
        raise ValueError("At least one of mass or luminosity must be provided")

    # Determine input mode and resolve mass
    if mass is not None and luminosity is not None:
        input_mode = "both"
    elif mass is not None:
        input_mode = "mass"
    else:
        input_mode = "luminosity"
        assert luminosity is not None
        mass = invert_mass_from_luminosity(luminosity, age_gyr, metallicity_dex)

    # Convert [Fe/H] to relative metallicity
    z = math.pow(10.0, metallicity_dex)

    # ZAMS base values
    l_zams = mass_luminosity_zams(mass)
    r_zams = mass_radius_zams(mass)

    # Evolution progress
    tau = evolution_progress(age_gyr, mass)

    # Apply corrections
    l_final, r_final = apply_age_metallicity(l_zams, r_zams, tau, z)

    # Authored luminosity wins as override (both mode); then an authored
    # temperature re-derives the radius via Stefan-Boltzmann so the
    # (L, R, T) triple stays self-consistent: R = √L / (T/T☉)².
    if input_mode == "both" and luminosity is not None:
        l_final = luminosity
    t_eff = effective_temperature(l_final, r_final)
    if temperature is not None and temperature > 0:
        r_final = math.sqrt(l_final) / (temperature / T_SUN_K) ** 2
        t_eff = temperature

    t_ms = main_sequence_lifetime(mass)

    return {
        "mass": round(mass, 6),
        "luminosity": round(l_final, 6),
        "radius": round(r_final, 6),
        "temperature": round(t_eff, 1),
        "ms_lifetime_gyr": round(t_ms, 4),
        "evolution_progress": round(tau, 4),
        "metallicity_z": round(z, 6),
        "input_mode": input_mode,
    }


# ===================================================================
# Habitable Zone (Kopparapu et al. 2013)
# ===================================================================

# Polynomial coefficients: (S_eff_sun, a, b, c, d)
# Source: the official coefficient table distributed by R. Kopparapu's Penn
# State HZ calculator (HZ_coefficients.dat, personal.ems.psu.edu/~jfk4/ruk15/
# planets/) — the current standard reflecting Kopparapu et al. (2013, ApJ,
# 765, 131), its erratum (2014, ApJ, 770, 82) and the 1 M⊕ mass-dependent
# runaway-greenhouse update (Kopparapu et al. 2014, ApJL, 787, L29).
# T* = T_eff - 5780 K (note: 5780, not 5772 — per Kopparapu convention).
# Verified 2026-10-06 against the .dat file; the previous table matched no
# published version (RG intercept 1.0512 vs 1.107, c off 10×, RV a–d off
# ~33%), which pulled the solar inner edge to 0.976 AU — Earth's perihelion
# (0.983 AU) visually grazed it in the frontend.  Official: 0.950 AU.
# For planets above ~1 M⊕ the RG limit is slightly stronger (5 M⊕: Seff
# 1.188); using the 1 M⊕ row is the standard simplification (the demo moon at 1.2 M⊕
# shifts the inner edge <0.5%).
HABITABLE_ZONE_COEFFICIENTS: dict[str, tuple[float, float, float, float, float]] = {
    "recent_venus": (1.776, 2.136e-4, 2.533e-8, -1.332e-11, -3.097e-15),
    "runaway_greenhouse": (1.107, 1.332e-4, 1.580e-8, -8.308e-12, -1.931e-15),
    "max_greenhouse": (0.356, 6.171e-5, 1.698e-9, -3.198e-12, -5.575e-16),
    "early_mars": (0.320, 5.547e-5, 1.526e-9, -2.874e-12, -5.011e-16),
}

# Kopparapu uses T_ref = 5780 K (not IAU 5772 K)
_T_KOPPARAPU_REF: float = 5780.0


def habitable_zone_boundaries(luminosity: float, t_eff: float) -> dict[str, float]:
    """Compute habitable zone boundaries (Kopparapu et al. 2013).

    Args:
        luminosity: Stellar luminosity in L☉.
        t_eff: Stellar effective temperature in K.

    Returns:
        Dict mapping boundary name to distance in AU.
        Keys: recent_venus_au, runaway_greenhouse_au,
              max_greenhouse_au, early_mars_au.
    """
    t_star = t_eff - _T_KOPPARAPU_REF
    result: dict[str, float] = {}

    for name, (s0, a, b, c, d) in HABITABLE_ZONE_COEFFICIENTS.items():
        s_eff = s0 + a * t_star + b * t_star**2 + c * t_star**3 + d * t_star**4
        d_au = math.sqrt(luminosity / s_eff)
        result[f"{name}_au"] = round(d_au, 6)

    return result


def habitable_zone_center(luminosity: float, t_eff: float) -> float:
    """Compute conservative habitable zone center distance.

    Defined as the geometric mean of the inner (runaway greenhouse) and outer
    (maximum greenhouse) flux boundaries in flux-space, converted to distance:

        S_center = √(S_eff_inner × S_eff_outer)
        d_center = √(L / S_center)

    This log-mean flux center is the most physically meaningful midpoint,
    as it represents the average insolation level across the conservative HZ.

    Ref: Kopparapu, R. K., et al. (2013). ApJ, 765(2), 131.

    Args:
        luminosity: Stellar luminosity in L☉.
        t_eff: Stellar effective temperature in K.

    Returns:
        HZ center distance in AU.
    """
    hz = habitable_zone_boundaries(luminosity, t_eff)
    d_inner = hz["runaway_greenhouse_au"]
    d_outer = hz["max_greenhouse_au"]
    # Convert distances back to flux, take geometric mean, convert to distance
    s_inner = luminosity / (d_inner * d_inner)
    s_outer = luminosity / (d_outer * d_outer)
    s_center = math.sqrt(s_inner * s_outer)
    return round(math.sqrt(luminosity / s_center), 6)


def kepler_orbital_period(semi_major_axis_au: float, central_mass_solar: float) -> float:
    """Compute orbital period from Kepler's third law.

    P = 2π √(a³ / GM)

    In solar units this simplifies to:

        P_days = 365.25 × √(a_AU³ / M_star_M☉)

    Ref: Carroll, B. W., & Ostlie, D. A. (2017). An Introduction to Modern
         Astrophysics (2nd ed.). Cambridge University Press.

    Args:
        semi_major_axis_au: Semi-major axis in AU.
        central_mass_solar: Central body mass in solar masses (M☉).

    Returns:
        Orbital period in Earth days.
    """
    return 365.25 * math.sqrt(math.pow(semi_major_axis_au, 3) / central_mass_solar)


# ===================================================================
# Instellation & equilibrium temperature
# Ref: Seager, S. (2010). Exoplanet Atmospheres. Princeton University Press.
# ===================================================================


def instellation(luminosity: float, distance_au: float) -> float:
    """Compute stellar flux (instellation) at a given distance.

    Args:
        luminosity: Stellar luminosity in L☉.
        distance_au: Distance from star in AU.

    Returns:
        Flux in W/m².
    """
    l_watts = luminosity * L_SUN_W
    d_m = distance_au * AU_M
    return l_watts / (4.0 * math.pi * d_m * d_m)


def instellation_earth_units(luminosity: float, distance_au: float) -> float:
    """Compute instellation relative to Earth's solar constant.

    Args:
        luminosity: Stellar luminosity in L☉.
        distance_au: Distance from star in AU.

    Returns:
        Flux in units of S☉ (Earth's solar constant ≈ 1361 W/m²).
    """
    return luminosity / distance_au**2


def equilibrium_temperature(
    luminosity: float,
    distance_au: float,
    albedo: float = 0.3,
    f_redist: float = 16.0,
) -> float:
    """Compute planetary equilibrium temperature.

    T_eq = (L(1-A) / (f π σ d²))^0.25

    The redistribution factor f accounts for how absorbed stellar energy is
    distributed across the planetary surface before re-radiation.  With
    S = L/(4πd²) the two conventions are:
    - f = 16: full redistribution (uniform temperature, emission from 4πR²).
      Equivalent to T_eq = [S(1-A)/(4σ)]^0.25 (Earth: 255 K).
    - f = 8: no redistribution (dayside only, emission from 2πR²).
      Equivalent to T_eq = [S(1-A)/(2σ)]^0.25.

    Ref: Seager, S. (2010). Exoplanet Atmospheres. Princeton University Press.

    Args:
        luminosity: Stellar luminosity in L☉.
        distance_au: Distance from star in AU.
        albedo: Bond albedo (0–1, default 0.3 ≈ Earth).
        f_redist: Heat redistribution factor (16 = full, 8 = dayside only).

    Returns:
        Equilibrium temperature in Kelvin.
    """
    l_watts = luminosity * L_SUN_W
    d_m = distance_au * AU_M
    return math.pow(l_watts * (1.0 - albedo) / (f_redist * math.pi * SIGMA_SB * d_m * d_m), 0.25)


# ===================================================================
# Solar day, seasons, and polar day geometry
# Ref: docs/knowledge/astrophysics/sidereal_solar_day.md
# Ref: Murray & Dermott (1999), Solar System Dynamics (synodic periods)
# ===================================================================


def solar_day_days(rotation_period_days: float, orbital_period_days: float) -> float | None:
    """Solar (synodic) day from sidereal rotation and heliocentric orbital period.

    For prograde rotation (the project-wide convention; the ``Planet`` model
    carries no retrograde flag):

        1/P_solar = |1/P_sidereal − 1/P_year|

    A satellite tidally locked to its *planet* still has a finite solar day,
    because the relevant "year" is the host planet's heliocentric period
    (the demo moon: 1/(1/3.25 − 1/67) ≈ 3.42 d).

    Args:
        rotation_period_days: Sidereal rotation period in days (> 0).
        orbital_period_days: Heliocentric orbital period in days (> 0).

    Returns:
        Mean solar day in Earth days, or None when the body is tidally locked
        to its star (P_sidereal == P_year): the solar day is infinite
        (permanent day/night hemispheres).
    """
    if abs(rotation_period_days - orbital_period_days) <= 1e-9 * orbital_period_days:
        return None
    frequency = abs(1.0 / rotation_period_days - 1.0 / orbital_period_days)
    return 1.0 / frequency


def polar_circle_latitude_deg(axial_tilt_deg: float) -> float:
    """Latitude of the polar circles: ``90° − ε``.

    Poleward of this latitude the body experiences at least one full day and
    one full night per year (for any non-zero obliquity).

    Args:
        axial_tilt_deg: Effective obliquity in degrees [0, 90].

    Returns:
        Polar-circle latitude in degrees (0 = pole, 90 = equator).
    """
    return 90.0 - axial_tilt_deg


def polar_day_fraction_of_year(axial_tilt_deg: float, latitude_deg: float) -> float:
    """Fraction of the year a latitude spends in polar day (midnight sun).

    Zero-eccentricity approximation: solar declination ``δ(t) = ε·sin(2πt/P)``,
    so polar day at latitude φ requires ``δ ≥ 90° − |φ|``.  The fraction of a
    cycle with ``sin θ > c`` is ``(π − 2·arcsin c)/(2π)``.

    Checks: pole (|φ| = 90°) with ε > 0 → 0.5 (half-year day, half-year
    night); polar circle (|φ| = 90° − ε) → 0; Earth's North Cape (71.2°N,
    ε = 23.44°) → ≈ 0.204 of the year ≈ 74 days (geometric; atmospheric
    refraction extends the observed midnight-sun season to ~76 days).

    Args:
        axial_tilt_deg: Effective obliquity in degrees.
        latitude_deg: Latitude in degrees (sign ignored; symmetric hemispheres).

    Returns:
        Fraction of the year in [0, 0.5]; 0 when no polar day occurs.
    """
    if axial_tilt_deg <= 0.0:
        return 0.0
    c = (90.0 - abs(latitude_deg)) / axial_tilt_deg
    if c >= 1.0:
        return 0.0
    return (math.pi - 2.0 * math.asin(c)) / (2.0 * math.pi)


# ===================================================================
# Condensation lines (passive irradiated disk model)
# Ref: Hayashi et al. (1981); Lecar et al. (2006)
# ===================================================================

# Condensation temperatures for common volatiles (K)
CONDENSATION_TEMPS: dict[str, float] = {
    "rock_line": 1500.0,  # Silicates / iron
    "water_snow_line": 170.0,  # H₂O ice
    "co2_ice_line": 70.0,  # CO₂ ice
    "co_snow_line": 20.0,  # CO ice
}

# Base disk temperature at 1 AU for L=1 L☉ (Hayashi et al. 1981)
_T_DISK_1AU: float = 280.0  # K


def condensation_lines(luminosity: float) -> dict[str, float]:
    """Compute condensation line distances for common volatiles.

    d_cond = (280 K / T_cond)² × √(L/L☉)  AU

    Based on passive irradiated protoplanetary disk model.

    Args:
        luminosity: Stellar luminosity in L☉.

    Returns:
        Dict mapping substance name to distance in AU.
    """
    sqrt_l = math.sqrt(luminosity)
    result: dict[str, float] = {}
    for name, t_cond in CONDENSATION_TEMPS.items():
        d = math.pow(_T_DISK_1AU / t_cond, 2) * sqrt_l
        result[f"{name}_au"] = round(d, 6)
    return result


def surface_gravity(mass_earth: float, radius_earth: float) -> float:
    """Surface acceleration in m/s² using the catalog's Earth normalisation."""
    return 9.81 * mass_earth / radius_earth**2
