"""Climate physics — pure functions for EBM, wind, precipitation, and ocean currents.

All functions are deterministic (no RNG, no I/O).  They operate on numpy arrays
and are designed to be applied to the CVT mesh node fields (elevation, latitude,
longitude, land/ocean mask).

References:
    - Energy Balance Model: https://en.wikipedia.org/wiki/Energy_balance_model
    - Atmospheric Circulation: https://en.wikipedia.org/wiki/Atmospheric_circulation
    - Orographic Lift: https://en.wikipedia.org/wiki/Orographic_lift
    - Köppen Climate Classification: https://en.wikipedia.org/wiki/K%C3%B6ppen_climate_classification
"""

from __future__ import annotations

import numpy as np

# ---------------------------------------------------------------------------
# Physical constants
# ---------------------------------------------------------------------------

# Stefan-Boltzmann constant (W / m² / K⁴)
SIGMA_SB: float = 5.670374419e-8

# Solar constant at 1 AU (W / m²)
SOLAR_CONSTANT: float = 1361.0

# Earth's equilibrium blackbody temperature without atmosphere (K)
EARTH_BLACKBODY_TEMP_K: float = 255.0

# Earth mean surface temperature with greenhouse (K) → 288 K = 15 °C
EARTH_SURFACE_TEMP_K: float = 288.0

# Air density at sea level (kg / m³)
AIR_DENSITY: float = 1.225

# Specific heat capacity of air (J / kg / K)
CP_AIR: float = 1005.0


# ---------------------------------------------------------------------------
# 1. Temperature — Energy Balance Model (EBM)
# ---------------------------------------------------------------------------


def equilibrium_temperature(
    stellar_luminosity_sol: float = 1.0,
    orbital_distance_au: float = 1.0,
    albedo: float = 0.3,
) -> float:
    """Planet equilibrium blackbody temperature (K) from stellar irradiance.

    T_eq = (L_* / (16 π σ d²))^(1/4)

    Args:
        stellar_luminosity_sol: Stellar luminosity in solar units (1.0 = Sun).
        orbital_distance_au: Semi-major axis in AU.
        albedo: Bond albedo (0–1).  Earth ≈ 0.306.

    Returns:
        Equilibrium temperature in Kelvin.
    """
    # Stellar flux at planet distance
    flux = SOLAR_CONSTANT * stellar_luminosity_sol / (orbital_distance_au**2)
    # Absorbed flux (after albedo)
    absorbed = flux * (1.0 - albedo) / 4.0  # factor 1/4 for sphere vs disk
    return float((absorbed / SIGMA_SB) ** 0.25)


def surface_temperature(
    teq_kelvin: float,
    greenhouse_warming_K: float = 33.0,
) -> float:
    """Surface temperature with greenhouse effect.

    T_surface = T_eq + greenhouse_warming

    Args:
        teq_kelvin: Equilibrium (blackbody) temperature in K.
        greenhouse_warming_K: Additional greenhouse warming in K.  Earth ≈ 33 K.

    Returns:
        Mean surface temperature in Kelvin.
    """
    return teq_kelvin + greenhouse_warming_K


def latitude_temperature(
    t_surface_mean_c: np.ndarray | float,
    lat_rad: np.ndarray,
    lat_gradient_c: float = 40.0,
) -> np.ndarray:
    """Apply latitude-dependent temperature gradient.

    T(lat) = T_eq - ΔT_lat × sin²(lat)

    where T_eq = T_mean + ΔT_lat / 3 (because the area-weighted mean of
    sin²(φ) over the sphere is 1/3).  This gives equator ≈ 30 °C and
    pole ≈ -15 °C when T_mean = 15 °C and ΔT = 45 °C.  Earth's actual
    equator-to-pole ΔT is ~40–50 °C; the default 40 is a calibration value.

    The sin²(φ) dependence comes from the latitudinal distribution of
    annual-mean insolation.

    Args:
        t_surface_mean_c: **Global mean** surface temperature (°C).
        lat_rad: Latitude in radians, shape (N,).
        lat_gradient_c: Equator-to-pole temperature difference (°C).
            Earth ≈ 45 °C.

    Returns:
        Temperature at each latitude (°C), shape (N,).
    """
    t_surface = np.asarray(t_surface_mean_c, dtype=np.float64)
    # Convert global mean to equatorial baseline
    t_equator = t_surface + lat_gradient_c / 3.0
    return np.asarray(t_equator - lat_gradient_c * np.sin(lat_rad) ** 2)


def moist_lapse_rate(
    temperature_c: np.ndarray,
    *,
    gamma_max: float = 6.5,
    gamma_min: float = 4.5,
    t_mid_c: float = 10.0,
    t_width_c: float = 8.0,
) -> np.ndarray:
    """Temperature-dependent moist-adiabatic lapse rate (°C / km).

    Warm air holds more moisture → more latent heat release during ascent →
    lower effective lapse rate.  A logistic between the warm (moist) and
    cold (dry) limits, bounded to [Γ_min, Γ_max] by construction:

        Γ(T) = Γ_min + (Γ_max − Γ_min) · σ((T_mid − T) / T_width)

        T =  27 °C → 4.7 °C/km  (tropical sea-level reference)
        T =  10 °C → 5.5 °C/km
        T =   0 °C → 6.1 °C/km
        T = −20 °C → 6.5 °C/km  (polar / ice sheet — standard value)

    The station-implied effective surface lapse splits along temperature,
    not latitude (2026-09-11 highland diagnostic, earth climate-dev):
    tropical highlands ~4.2–5.2 °C/km (Quito/Cusco/Addis/Altiplano), mid
    and high latitude ~6+ — matching this curve.  This replaces both the
    constant 6.5 and the former hard [15°, 35°] subtropical band (whose
    edges printed artificial step lines across Tibet/Andes/Rockies).  The
    former exponential interpolation was inverted (warm → steep) and went
    unphysical (Γ < 0 below ~−12 °C), forcing callers to clip.

    For planets with different gravity the limits scale with g/g⊕ because
    the dry adiabatic lapse rate Γ_d = g / cp.  Pass ``gamma_max`` and
    ``gamma_min`` scaled accordingly.

    Args:
        temperature_c: Surface air temperature (°C), shape (N,).
        gamma_max: Lapse rate in the cold (dry) limit (°C/km).
        gamma_min: Lapse rate in the warm (moist) limit (°C/km).
        t_mid_c: Mid-transition temperature (°C): Γ = (Γ_min+Γ_max)/2 here.
        t_width_c: Logistic transition width (°C).

    Returns:
        Moist adiabatic lapse rate for each cell (°C/km), shape (N,).
    """
    delta = gamma_max - gamma_min
    _z = np.clip((t_mid_c - temperature_c) / t_width_c, -50.0, 50.0)
    _sig = 1.0 / (1.0 + np.exp(-_z))
    return np.asarray(gamma_min + delta * _sig)


# Clausius–Clapeyron lift-drying constants: R_v (J/(kg·K)) and L_v (J/kg).
_R_VAPOR = 461.0
_LATENT_HEAT = 2.5e6


def cc_lift_drying_scale(
    temperature_c: np.ndarray,
    gamma_c_per_km: np.ndarray,
) -> np.ndarray:
    """CC lift-drying scale height H_cc (m) for orographic condensation.

    Air lifted by Δz cools Γ·Δz; Clausius–Clapeyron gives the saturation
    mixing-ratio ratio ``q_sat(T−ΓΔz)/q_sat(T) = exp(−Δz/H_cc)`` with

        H_cc = R_v·T² / (L_v·Γ)

    (288 K, Γ = 6.5 °C/km → ≈ 2353 m).  The fraction of the *transported
    moisture flux* that condenses over a Δz lift is ``φ = 1 − exp(−Δz/H_cc)``
    — one conservative mechanism that yields both windward orographic rain
    (the condensed share rains out) and the leeward rain shadow (the arriving
    air is drier).  No free parameters: R_v, L_v are physical constants and
    Γ comes from ``moist_lapse_rate``.

    Args:
        temperature_c: Temperature of the *source* (upwind) column, °C.
        gamma_c_per_km: Lapse rate along the lift, °C/km (moist for saturated
            ascent; the dry-adiabatic choice for unsaturated air is a caller
            decision).

    Returns:
        Scale height in metres, same shape as the inputs.
    """
    t_k = np.asarray(temperature_c, dtype=np.float64) + 273.15
    gamma_c_per_m = np.asarray(gamma_c_per_km, dtype=np.float64) / 1000.0
    return _R_VAPOR * t_k**2 / (_LATENT_HEAT * gamma_c_per_m)


def altitude_lapse_rate(
    temperature_c: np.ndarray,
    elevation_m: np.ndarray,
    lapse_rate_c_km: float | np.ndarray = 6.5,
) -> np.ndarray:
    """Correct temperature for altitude using the (moist) adiabatic lapse rate.

    T(h) = T_surface − Γ × h

    When ``lapse_rate_c_km`` is a scalar the conventional constant-Γ
    correction is applied.  Pass the output of ``moist_lapse_rate()`` to
    use a temperature-dependent lapse rate (tropical highlands stay warmer,
    polar mountains get the standard dry-adiabatic correction).

    Args:
        temperature_c: Surface-level temperature (°C), shape (N,).
        elevation_m: Elevation in metres, shape (N,).
        lapse_rate_c_km: Lapse rate in °C per km — scalar or per-cell array.

    Returns:
        Altitude-corrected temperature (°C), shape (N,).
    """
    return temperature_c - lapse_rate_c_km * (elevation_m / 1000.0)


# ---------------------------------------------------------------------------
# 1b. Slow-rotation meridional transport (3A.3a)
# ---------------------------------------------------------------------------


def lat_gradient_from_omega(
    rotation_period_days: float = 1.0,
    earth_gradient_c: float = 45.0,
) -> float:
    """Equator-to-pole temperature gradient scaled by rotation rate.

    On slower-rotating planets the Hadley cell widens and strengthens,
    transporting more heat poleward — the equator-to-pole ΔT shrinks.
    Fitted to Kaspi & Showman (2015, *ApJ* 804:60) Fig. 8a:

        ΔT(Ω) = ΔT⊕ × Ω^0.3

    where Ω = 1 / rotation_period_days (Ω⊕ = 1).

    Args:
        rotation_period_days: Rotation period in Earth days (1.0 = Earth,
            P = 24 h).  Larger values = slower rotation.
        earth_gradient_c: Earth reference equator-to-pole ΔT (°C).
            Default 45.0 (observed Earth ΔT ~45–50 °C).

    Returns:
        Equator-to-pole temperature difference in °C.

    Examples:
        Earth  (P=1.0):  45.0 × 1.0^0.3     = 45.0 °C
        demo moon (P=3.23): 45.0 × 3.23^(-0.3) ≈ 31.6 °C
        Venus  (P=243):  45.0 × 243^(-0.3)  ≈  8.7 °C
    """
    omega_ratio = 1.0 / rotation_period_days  # Ω / Ω⊕
    return float(earth_gradient_c * omega_ratio**0.3)


def hadley_extent_from_rotation(
    delta_theta_fraction: float,
    *,
    radius_km: float = 6371.0,
    gravity_m_s2: float = 9.81,
    rotation_period_days: float = 1.0,
    troposphere_height_m: float = 1.0e4,
) -> float:
    """Hadley-cell half-width from the Held-Hou thermal-Rossby-number scaling.

    The axisymmetric (eddy-free) equinox solution (Held & Hou 1980; Lindzen &
    Hou 1988; see also Guendelman & Kaspi 2019, GRL, "An axisymmetric limit
    for the width of the Hadley cell on planets") closes as

        R_t = 2 g H Δ_H / (Ω² a²) ,      φ_H ≈ R_t^(1/2)

    where Δ_H is the *fractional* meridional contrast of the radiative-
    equilibrium temperature (Δθ_eq/θ₀) and the O(1) proportionality constant
    is 1 (edge-matching closure; the full equal-area solution shifts it by
    O(20%)).  The cap at 90° is the global-cell regime — for R_t ≳ 2.5 the
    axisymmetric cell fills the hemisphere.

    Known limitation (why the demo world keeps an explicit override): the solstitial
    winter cell goes global far more readily than the equinox scaling
    predicts (Faulk et al. 2017: global cross-equatorial cell at Ω ≤ Ω⊕/8),
    and the demo moon's weak obliquity (9°) shrinks Δ_H — the axisymmetric formula
    gives ~60° where the GCM evidence (ExoPlaSim PoC mass streamfunction,
    single-signed to the pole at Ω = 0.318) shows a global cell.  Worlds in
    that regime set ``hadley_extent_deg: 90`` explicitly (escape hatch).

    Args:
        delta_theta_fraction: Fractional radiative-equilibrium contrast
            Δθ_eq/θ₀ (dimensionless, ~0.13–0.25 for terrestrial forcings).
        radius_km: Planet radius (km).
        gravity_m_s2: Surface gravity (m/s²).
        rotation_period_days: Sidereal rotation period (days).
        troposphere_height_m: Hadley-cell depth (troposphere height, m).

    Returns:
        Hadley-cell half-width in degrees, capped at 90.
    """
    omega = 2.0 * np.pi / (rotation_period_days * 86400.0)  # rad/s
    a = radius_km * 1000.0  # m
    r_t = 2.0 * gravity_m_s2 * troposphere_height_m * delta_theta_fraction / (omega**2 * a**2)
    phi = min(0.5 * np.pi, np.sqrt(r_t))
    return float(np.degrees(phi))


def diffuse_heat_graph(
    temperature_c: np.ndarray,
    neighbors: list[list[int]],
    *,
    diffusion_passes: int = 3,
    diffusion_strength: float | np.ndarray = 0.15,
    land_mask: np.ndarray | None = None,
) -> np.ndarray:
    """Graph-Laplacian heat diffusion — emulates atmospheric heat transport.

    Smooths temperature gradients across the CVT neighbour graph.  Each pass
    nudges every cell toward the mean of its neighbours:

        T_i ← (1 − α_i) T_i + α_i · mean(T_neighbors)

    When ``diffusion_strength`` is an array, α varies per cell.  A natural
    choice is α ∝ wind_speed: faster winds → stronger eddy heat transport.
    This peaks at mid-latitudes (storm tracks), where baroclinic instability
    drives the strongest poleward heat flux — zero additional free parameters.

    Args:
        temperature_c: Surface air temperature (°C), shape (N,).
        neighbors: Per-cell neighbour lists (cell indices not IDs).
        diffusion_passes: Number of Laplacian smoothing iterations.
        diffusion_strength: Per-pass blend factor α in [0, 1].
            Scalar → same everywhere; array → per-cell (e.g. ∝ wind speed).
        land_mask: Optional boolean mask, shape (N,).

    Returns:
        Temperature after diffusion (°C), shape (N,).
    """
    t = temperature_c.astype(np.float64, copy=True)
    n = len(t)
    alpha = np.broadcast_to(np.asarray(diffusion_strength, dtype=np.float64), n)

    for _pass in range(diffusion_passes):
        t_new = t.copy()
        for i in range(n):
            nbrs = neighbors[i]
            if not nbrs:
                continue
            nbr_mean = np.mean(t[nbrs])
            a = float(alpha[i])
            t_new[i] = (1.0 - a) * t[i] + a * nbr_mean
        t = t_new

    # Maritime moderation: ocean cells warm adjacent coastal land.
    if land_mask is not None:
        ocean_mask = ~land_mask
        for i in range(n):
            if not land_mask[i]:
                continue
            nbrs = neighbors[i]
            ocean_nbrs = [j for j in nbrs if ocean_mask[j]]
            if not ocean_nbrs:
                continue
            ocean_mean = np.mean(t[ocean_nbrs])
            t[i] = 0.7 * t[i] + 0.3 * ocean_mean

    return t


# ---------------------------------------------------------------------------
# 1c. Ice-albedo feedback (3A.3)
# ---------------------------------------------------------------------------


def ice_albedo_feedback(
    temperature_c: np.ndarray,
    *,
    base_albedo: float = 0.306,
    ice_albedo: float = 0.7,
    ice_threshold_c: float = -10.0,
    max_cooling_c: float = 8.0,
    transition_width_c: float = 4.0,
    n_iterations: int = 3,
) -> np.ndarray:
    """Ice-albedo positive feedback — ice reflects more sunlight → colder → more ice.

    Ice- and snow-covered surfaces have a much higher albedo (≈ 0.6–0.8) than
    bare land or ocean (≈ 0.1–0.3).  The reduced absorption of shortwave
    radiation cools the surface, which can expand the ice cover and close a
    positive feedback loop.

    The per-cell cooling is **limited** to ``max_cooling_c`` because
    atmospheric heat transport from lower latitudes partially compensates
    for the local radiative deficit.  (Applying the pure Stefan–Boltzmann
    scaling T ∝ (1–α)^(1/4) to individual cells would give 20–50 K of
    cooling — far exceeding observed ice-sheet effects of 2–8 K.)

    Algorithm (2–3 iterations):

        ice_frac = sigmoid((T_thresh − T) / transition_width)
        T        = T − max_cooling × ice_frac  (if T dropped below threshold)

    The cooling is applied cumulatively across iterations so cells that
    cross the threshold mid-way continue to cool, mimicking runaway
    ice-albedo feedback with a bounded ceiling.

    Args:
        temperature_c: Surface air temperature (°C), shape (N,).
        base_albedo: Planet base Bond albedo.  Unused; reserved for future
            global-mean feedback coupling.
        ice_albedo: Reference ice/snow albedo.  Unused; reserved.
        ice_threshold_c: Temperature below which ice cover begins.
        max_cooling_c: Maximum additional cooling from full ice cover (°C).
            Typical 3–8 °C per GCM studies of LGM vs pre-industrial.
        transition_width_c: Sigmoid transition width (°C).
        n_iterations: Feedback iterations.

    Returns:
        Temperature after ice-albedo feedback (°C), shape (N,).
    """
    del base_albedo, ice_albedo  # reserved for global-mean coupling
    t = temperature_c.astype(np.float64, copy=True)

    for _ in range(n_iterations):
        # Sigmoid: 0 in warm cells, 1 in cold (ice-covered) cells
        ice_frac = 1.0 / (1.0 + np.exp((t - ice_threshold_c) / transition_width_c))
        # Apply cooling proportional to ice fraction, bounded by max_cooling
        t -= max_cooling_c * ice_frac

    return t


def _blackbody_fraction_below(temp_k: float, wavelength_um: float) -> float:
    """Fraction of blackbody (Planck) energy emitted below ``wavelength_um``.

    The fraction is the incomplete Planck integral, a universal function of the
    dimensionless variable ``x = hc/(λkT)``:

        f(λ,T) = 1 − (15/π⁴) ∫₀ˣ t³/(eᵗ − 1) dt

    (15/π⁴ normalises by ∫₀^∞ t³/(eᵗ−1) dt = π⁴/15.)  Evaluated by trapezoidal
    quadrature over t ∈ [0, x].

    Args:
        temp_k: Blackbody temperature (K).
        wavelength_um: Wavelength (µm).

    Returns:
        Fraction of energy emitted below the wavelength, in [0, 1].
    """
    x = 0.01438777 / (wavelength_um * 1e-6 * temp_k)  # h·c/k (m·K)
    if x <= 0.0:
        return 1.0
    t = np.linspace(0.0, x, 256)
    with np.errstate(divide="ignore", invalid="ignore"):
        integrand = t**3 / np.expm1(t)
    integrand[0] = 0.0  # t³/(eᵗ−1) → 0 as t → 0
    integral = float(np.trapezoid(integrand, t))
    return float(max(0.0, min(1.0, 1.0 - 15.0 / np.pi**4 * integral)))


# Spectral ice-albedo model constants (two-band approximation, see
# ``spectral_ice_albedo``).  Ice/snow reflect strongly below ~1.1 µm and absorb
# in the near-IR; these are physically-motivated reference values, not a
# verbatim Shields et al. (2012) data table.
_ICE_BREAK_WAVELENGTH_UM: float = 1.1  # ice albedo transitions high→low near 1.1 µm
_ICE_NIR_ALBEDO: float = 0.2  # snow/ice albedo in the near-IR (λ > 1.1 µm)


def spectral_ice_albedo(
    stellar_temp_k: float,
    *,
    ice_albedo_visible: float = 0.7,
) -> float:
    """Effective snow/ice albedo under a stellar spectrum (Shields et al. 2012).

    Snow/ice reflect strongly in the visible (λ ≲ 1.1 µm) but absorb in the
    near-IR, so the effective ice albedo depends on the host star's spectral
    energy distribution: a Sun-like star (5772 K) emits ~76% of energy below
    1.1 µm and sees the full visible albedo; an M dwarf (3300–3900 K) emits much
    of its energy in the IR and sees a lower albedo.  This suppresses the
    ice-albedo feedback around M dwarfs (Shields et al. 2012, *Astrobiology*
    12:1023 — snow 0.8→0.6, ice 0.5→0.3 from solar to a 3300 K blackbody).

    Two-band model — a **project simplification**, not a verbatim Shields
    formula (which uses resolved spectral albedo curves and non-Planckian M
    dwarf spectra):

        α_eff = α_vis · f_vis + α_nir · (1 − f_vis)

    with α_vis = ``ice_albedo_visible``, α_nir = ``_ICE_NIR_ALBEDO``, and f_vis
    = ``_blackbody_fraction_below`` below ``_ICE_BREAK_WAVELENGTH_UM``.  The
    result is normalised so the Sun (5772 K) returns ``ice_albedo_visible``
    exactly, preserving Earth's behaviour.

    Args:
        stellar_temp_k: Host star effective temperature (K).
        ice_albedo_visible: Snow/ice albedo under a Sun-like spectrum
            (broadband visible-band value, default 0.7).

    Returns:
        Effective snow/ice albedo under the stellar spectrum.
    """
    ratio = _ICE_NIR_ALBEDO / ice_albedo_visible
    f_vis = _blackbody_fraction_below(stellar_temp_k, _ICE_BREAK_WAVELENGTH_UM)
    f_vis_sun = _blackbody_fraction_below(5772.0, _ICE_BREAK_WAVELENGTH_UM)
    weight = f_vis * (1.0 - ratio) + ratio
    weight_sun = f_vis_sun * (1.0 - ratio) + ratio
    return float(ice_albedo_visible * weight / weight_sun)


# ---------------------------------------------------------------------------
# 2. Wind — geostrophic wind + Hadley/Ferrel/Polar cells
# ---------------------------------------------------------------------------


def coriolis_parameter(
    lat_rad: np.ndarray,
    rotation_period_days: float = 1.0,
) -> np.ndarray:
    """Coriolis parameter f = 2Ω sin(φ).

    Args:
        lat_rad: Latitude in radians, shape (N,).
        rotation_period_days: Sidereal rotation period in days.

    Returns:
        Coriolis parameter f (rad/s), shape (N,).
    """
    omega = 2.0 * np.pi / (rotation_period_days * 86400.0)  # rad/s
    return np.asarray(2.0 * omega * np.sin(lat_rad))


def pressure_from_temperature(
    temperature_c: np.ndarray,
    elevation_m: np.ndarray,
    gravity_m_s2: float = 9.81,
    surface_pressure_hpa: float = 1013.25,
) -> np.ndarray:
    """Approximate surface pressure from temperature and elevation.

    Uses the barometric formula (hydrostatic equilibrium, isothermal
    approximation) plus a thermal-low contribution.

    P(h) = P₀ exp(-h / H) - δP_T(θ)

    where H ≈ 8500 m × (9.81/g) is the scale height (isothermal,
    Earth-composition air; H ∝ 1/g) and δP_T is the thermal pressure
    reduction (warmer air → lower pressure).

    The thermal-low term is keyed to the surface **potential temperature**
    θ = T + Γ_d·z (dry adiabatic lapse rate Γ_d = g/c_p), not the raw surface
    temperature.  An elevated surface (Tibetan plateau, Andes, Ethiopia) has a
    cold surface but a warm column — the elevated heat source — which raw T
    misreads as a cold anomaly.  θ reduces every surface to a common reference
    level, so the plateau's warm θ correctly lowers the pressure.

    Args:
        temperature_c: Surface temperature in °C, shape (N,).
        elevation_m: Elevation in metres, shape (N,).
        gravity_m_s2: Surface gravity (m/s²).  Sets the scale height and the
            dry adiabatic lapse rate Γ_d = g/c_p.
        surface_pressure_hpa: Sea-level pressure P₀ (hPa).

    Returns:
        Approximate surface pressure in hPa, shape (N,).
    """
    # Barometric formula
    scale_height_m = 8500.0 * (9.81 / gravity_m_s2)
    p_barometric = surface_pressure_hpa * np.exp(-elevation_m / scale_height_m)

    # Thermal low: warm air (potential temperature θ = T + Γ_d·z) expands →
    # lower pressure.  Γ_d = g/c_p is derived (not tuned), ~9.76 K/km on Earth.
    theta_c = temperature_c + (gravity_m_s2 / CP_AIR) * elevation_m
    theta_min, theta_max = theta_c.min(), theta_c.max()
    if theta_max - theta_min < 1e-6:
        return p_barometric

    theta_normalized = (theta_c - theta_min) / (theta_max - theta_min)
    p_thermal = p_barometric - 20.0 * theta_normalized

    return np.asarray(np.clip(p_thermal, 0.5 * surface_pressure_hpa, 1.07 * surface_pressure_hpa))


#: Zonal-mean sea-level pressure belts, as departures from the global mean (hPa),
#: anchored on the **Southern** Hemisphere's observed profile (NCEP annual mean):
#: equatorial trough −2, subtropical high +5 at the Hadley edge, subpolar low −27,
#: polar high +2.  The southern profile is the anchor because that hemisphere is
#: ocean-dominated, so it carries the belt structure a landless world would have;
#: the land–sea contrast then supplies the longitudinal structure *and* the
#: hemispheric asymmetry (the observed northern subpolar low is only −2, filled in
#: by the continental highs).  Epistemic class: observation fit, calibration
#: domain Earth, scaled to other worlds by rotation and cell width below.
PRESSURE_TROUGH_HPA: float = -2.0
PRESSURE_SUBTROPICAL_HIGH_HPA: float = 5.0
PRESSURE_SUBPOLAR_LOW_HPA: float = -27.0
PRESSURE_POLAR_HIGH_HPA: float = 2.0

#: Global-mean sea-level pressure of a 1-atmosphere world (hPa); other worlds
#: scale with their own surface pressure.
PRESSURE_GLOBAL_MEAN_HPA: float = 1013.25


def zonal_pressure_profile(
    lat_rad: np.ndarray,
    *,
    itcz_lat_deg: float = 0.0,
    hadley_extent_deg: float = 30.0,
    polar_cell_start_deg: float = 60.0,
    rotation_period_days: float = 1.0,
    surface_pressure_hpa: float = PRESSURE_GLOBAL_MEAN_HPA,
) -> np.ndarray:
    """Zonal-mean sea-level pressure (hPa) from the three-cell geometry.

    The belts sit where the circulation puts them — trough at the ITCZ, high at
    the Hadley edge, low where the polar cell begins, high at the pole — so their
    *positions* come from the same quantities as ``hadley_cell_wind`` and are not
    free.  Their amplitudes are the Earth-anchored constants above.

    Scaling to other worlds follows geostrophy: a belt's pressure contrast is
    Δp ~ ρ f u L, and the engine's zonal wind already scales as u ∝ Ω^(1/3)
    (``hadley_cell_wind``), so with f ∝ Ω and the belt width L given by the cell
    geometry the amplitude scales as Ω^(4/3) times the width in radians, which is
    1 for Earth by construction.  A faster rotator therefore gets stronger but
    narrower belts, and a slower one weaker, wider ones.

    Args:
        lat_rad: Latitudes in radians, shape (N,).
        itcz_lat_deg: Annual-mean ITCZ latitude (the trough's position).
        hadley_extent_deg: Hadley cell edge (the subtropical high's position).
        polar_cell_start_deg: Polar cell start (the subpolar low's position).
        rotation_period_days: Rotation period in Earth days (1.0 = Earth).
        surface_pressure_hpa: The world's global-mean sea-level pressure.

    Returns:
        Sea-level pressure in hPa, shape (N,).
    """
    lat_deg = np.degrees(np.asarray(lat_rad, dtype=np.float64)) - float(itcz_lat_deg)
    h = float(hadley_extent_deg)
    p_start = float(polar_cell_start_deg)
    # Ω^(4/3) from f·u, times the belt width relative to Earth's 30° Hadley cell.
    omega_ratio = 1.0 / max(float(rotation_period_days), 1e-9)
    amplitude = omega_ratio ** (4.0 / 3.0) * (h / 30.0)

    absolute = np.abs(lat_deg)
    profile = np.zeros_like(lat_deg)

    # Trough → subtropical high over the Hadley cell, then high → subpolar low
    # over the Ferrel cell, then low → polar high: raised cosines between the
    # anchors, so the profile is smooth and its extrema land on the cell edges.
    def blend(start: float, end: float, low: float, high: float) -> None:
        span = max(end - start, 1e-9)
        band = (absolute >= start) & (absolute <= end)
        t = (absolute[band] - start) / span
        profile[band] = low + (high - low) * 0.5 * (1.0 - np.cos(np.pi * t))

    blend(0.0, h, PRESSURE_TROUGH_HPA, PRESSURE_SUBTROPICAL_HIGH_HPA)
    blend(h, p_start, PRESSURE_SUBTROPICAL_HIGH_HPA, PRESSURE_SUBPOLAR_LOW_HPA)
    blend(p_start, 90.0, PRESSURE_SUBPOLAR_LOW_HPA, PRESSURE_POLAR_HIGH_HPA)
    return np.asarray(float(surface_pressure_hpa) + amplitude * profile, dtype=np.float64)


def thermal_pressure_anomaly(
    delta_t_c: np.ndarray,
    elevation_m: np.ndarray,
    reference_t_c: np.ndarray,
    *,
    lapse_rate_c_per_km: np.ndarray | float = 6.5,
    surface_pressure_hpa: float = PRESSURE_GLOBAL_MEAN_HPA,
    projection_fraction: float = 0.3,
) -> np.ndarray:
    """Sea-level pressure anomaly from a surface temperature contrast (hPa).

    Sea-level pressure responds to the *column's* temperature departure, not the
    surface's, so a surface contrast at elevation ``z`` is first extrapolated down
    the lapse rate: ``ΔT_column = ΔT + Γ·z``.  A surface whose cold is merely the
    lapse-rate consequence of its elevation leaves the column ambient and produces
    no anomaly; a genuinely cold airmass produces the full high; and an elevated
    surface warmer than the ambient profile produces a *stronger* low than the
    same contrast at sea level (the summer plateau heat low).  The treatment is
    the same for both signs, which is the point: warm and cold are one hydrostatic
    statement, so a seasonal cycle leaves no annual-mean bias.

    This is deliberately **not** the monsoon forcing of
    ``monsoon_circulation.pressure_anomaly_monthly``: that field derates warm
    anomalies by elevation because the monsoon's heat source is the lowland
    non-orographic heating (Boos & Kuang 2010), which is a claim about where the
    circulation is driven from rather than about sea-level pressure.  Keeping the
    two apart is what removes the contradiction — one field cannot answer both.

    Args:
        delta_t_c: Surface temperature departure from the reference (K), shape (N,)
            or (N, M).
        elevation_m: Surface elevation (m), shape (N,); negatives are clipped to 0.
        reference_t_c: Reference temperature the departure is taken against (°C),
            broadcastable to ``delta_t_c``; sets the hydrostatic sensitivity.
        lapse_rate_c_per_km: Lapse rate used for the column extrapolation (K/km),
            scalar or per cell — pass the same field the temperature stage used.
        surface_pressure_hpa: The world's global-mean sea-level pressure.
        projection_fraction: Share of the column's hydrostatic response that
            appears at the surface.  Epistemic class: observation fit (the heat
            low's finite depth), calibration domain Earth.

    Returns:
        Pressure anomaly in hPa, same shape as ``delta_t_c`` (negative = low).
    """
    dt = np.asarray(delta_t_c, dtype=np.float64)
    z = np.maximum(np.asarray(elevation_m, dtype=np.float64), 0.0)
    lapse = np.asarray(lapse_rate_c_per_km, dtype=np.float64) * np.ones(z.shape)
    if dt.ndim == 2:
        z = z[:, None]
        lapse = lapse[:, None]
    dt_column = dt + lapse * z / 1000.0
    reference_k = np.maximum(np.asarray(reference_t_c, dtype=np.float64) + 273.15, 200.0)
    return np.asarray(
        -float(surface_pressure_hpa) * float(projection_fraction) * dt_column / reference_k,
        dtype=np.float64,
    )


def hadley_cell_wind(
    lat_rad: np.ndarray,
    mesh_nodes_xyz: np.ndarray,
    hadley_extent_deg: float = 30.0,
    polar_cell_start_deg: float = 60.0,
    rotation_period_days: float = 1.0,
    itcz_lat_deg: float = 0.0,
) -> np.ndarray:
    """Three-cell atmospheric circulation: zonal + meridional surface winds.

    Cell boundaries (parameterized, roadmap 3A.3a):
        0°–H: Hadley cell  → surface equatorward + easterly (trade winds)
        H°–P°: Ferrel cell → surface poleward + westerly
        P°–90°: Polar cell  → surface equatorward + easterly

    Earth reference: H=30°, P=60°.  Slow rotators (weak Coriolis) have an
    expanded Hadley cell.

    Wind speeds scale with rotation rate as Ω^(-1/3) (Hill et al. 2019,
    J. Atmos. Sci. 76, doi:10.1175/JAS-D-18-0180.1 — both Hadley cell
    width and strength scale identically with Ω).  The scaling factor is
    (P_planet / P_earth)^(1/3).

    Meridional (N-S) surface wind direction follows the three-cell model:
    Hadley and Polar cells transport air equatorward at the surface; the
    Ferrel cell transports air poleward.  This is the primary source of
    ∂τ_north/∂x_east in the wind-stress curl that drives ocean gyres.

    References:
        Hill, S. A., S. Bordoni, and J. L. Mitchell (2019). "Constraints
        from invariant subtropical vertical velocities on the scalings of
        Hadley cell strength and downdraft width with rotation rate."
        J. Atmos. Sci., 76, doi:10.1175/JAS-D-18-0180.1.
        Held, I. M., and A. Y. Hou (1980). "Nonlinear axially symmetric
        circulations in a nearly inviscid atmosphere." J. Atmos. Sci.,
        37, 515–533.

    Args:
        lat_rad: Latitude in radians, shape (N,).
        mesh_nodes_xyz: Unit sphere coordinates, shape (N, 3).
        hadley_extent_deg: Hadley cell poleward boundary H (°).
        polar_cell_start_deg: Polar cell equatorward boundary P (°).
        rotation_period_days: Rotation period in Earth days (1.0 = Earth).
            Used for Ω^(-1/3) wind-speed scaling.
        itcz_lat_deg: Latitude of the ITCZ (thermal equator) in degrees.  The
            cell structure is symmetric about this latitude rather than the
            geographic equator, so a nonzero ITCZ shifts the circulation and
            reverses the meridional surface wind across it (seasonal monsoon).

    Returns:
        Wind velocity vectors (m/s) tangent to sphere, shape (N, 3).
    """
    n = len(lat_rad)
    # Effective latitude relative to the ITCZ.  Shifting the ITCZ north/south
    # (e.g. ±14° with the seasonal thermal equator) drags the whole circulation
    # with it — the seasonal wind reversal that drives monsoons.
    lat_deg = np.degrees(lat_rad) - itcz_lat_deg
    h = float(hadley_extent_deg)
    p = float(polar_cell_start_deg)

    # ── Ω^(-1/3) wind-speed scaling (Hill et al. 2019) ──
    omega_scale = rotation_period_days ** (1.0 / 3.0)  # (P/P⊕)^(1/3)

    # ── Zonal (E-W) wind ──
    # positive = eastward (westerly), negative = westward (easterly)
    zonal_speed = np.zeros(n, dtype=np.float64)
    # Base speeds (Earth, Ω=Ω⊕); scaled by omega_scale for other rotators.
    Z_HADLEY = -5.0 * omega_scale  # peak easterly (trade winds) at equator
    Z_FERREL = 8.0 * omega_scale  # peak westerly at cell centre
    Z_POLAR = -3.0 * omega_scale  # peak easterly at pole

    # Hadley: equator → H — easterly, peak at equator
    hadley_mask = np.abs(lat_deg) < h
    zonal_speed[hadley_mask] = Z_HADLEY * np.cos(np.pi * lat_deg[hadley_mask] / (2.0 * h))

    # Ferrel: H → P — westerly, peak at cell centre.  Degenerate (zero-width)
    # when P ≤ H (single-Hadley-cell slow rotators): skipped rather than
    # dividing by (P − H) = 0.
    ferrel_mask = (
        (np.abs(lat_deg) >= h) & (np.abs(lat_deg) < p) if p > h else np.zeros(n, dtype=bool)
    )
    if p > h:
        zonal_speed[ferrel_mask] = Z_FERREL * np.cos(
            np.pi * (np.abs(lat_deg[ferrel_mask]) - (h + p) / 2.0) / (p - h)
        )

    # Polar: P → 90° — easterly, peak at pole.  Degenerate when P ≥ 90 (no
    # polar cap — the single cell runs to the pole): skipped to avoid dividing
    # by (90 − P) = 0.  (The ITCZ shift lat_deg = lat − itcz can push the
    # opposite-pole cells past |lat_deg| = 90, which would otherwise hit this.)
    polar_mask = np.abs(lat_deg) >= p if p < 90.0 else np.zeros(n, dtype=bool)
    if p < 90.0:
        zonal_speed[polar_mask] = Z_POLAR * np.cos(
            np.pi * (90.0 - np.abs(lat_deg[polar_mask])) / (2.0 * (90.0 - p))
        )

    # ── Meridional (N-S) wind ──
    # positive = northward, negative = southward
    # Base magnitude (Earth); scaled by omega_scale.
    M = 1.5 * omega_scale  # m/s, peak meridional surface wind

    merid_speed = np.zeros(n, dtype=np.float64)

    # Hadley: surface branch flows equatorward
    #   NH (lat>0): equatorward = south → negative (−M)
    #   SH (lat<0): equatorward = north → positive (+M)
    #   Profile: soft-shouldered sine, peaks at h/2.
    # The plain sin(π·|lat|/h) reverses over ~2 cells at the equator; the coarse
    # CVT mesh amplifies that reversal's finite-volume divergence ~100× into a
    # spurious ITCZ spike.  A soft shoulder u = M·sin(πt)·(s + (1−s)·sin(πt))
    # (t = |lat|/h) has slope s·π at the equator instead of π, so s < 1 widens the
    # convergence band without a hard dead zone (which would split the ITCZ).
    _shoulder = 0.2  # meridional wind factor at the equator (1.0 = plain sine)
    _t = np.abs(lat_deg[hadley_mask]) / h
    _sin_t = np.sin(np.pi * _t)
    merid_speed[hadley_mask] = (
        -np.sign(lat_deg[hadley_mask]) * M * _sin_t * (_shoulder + (1.0 - _shoulder) * _sin_t)
    )

    # Ferrel: surface branch flows poleward (opposite of Hadley)
    #   NH: poleward = north → positive (+M)
    #   SH: poleward = south → negative (−M)
    if p > h:
        merid_speed[ferrel_mask] = (
            np.sign(lat_deg[ferrel_mask])
            * M
            * 0.6  # Ferrel meridional is weaker than Hadley
            * np.sin(np.pi * (np.abs(lat_deg[ferrel_mask]) - h) / (p - h))
        )

    # Polar: surface branch flows equatorward (same direction as Hadley)
    #   NH: south → negative; SH: north → positive
    if p < 90.0:
        merid_speed[polar_mask] = (
            -np.sign(lat_deg[polar_mask])
            * M
            * 0.5  # polar meridional is weaker still
            * np.sin(np.pi * (90.0 - np.abs(lat_deg[polar_mask])) / (90.0 - p))
        )

    # ── Combine zonal + meridional into 3D tangent vectors ──
    # Vectorized basis (was a per-cell Python loop — the seasonal-mean
    # circulation evaluates this 12 times, so it must be cheap):
    # local north = (0,1,0) projected to the tangent plane, local east =
    # r̂ × north — the *physical* east (direction of increasing longitude),
    # identical to ``map/ocean_circulation.east_north_basis``.  (Tech debt 24
    # root unification, 2026-09-13: this used to compose on ``north × r̂`` =
    # physical WEST — the mirrored convention whose storage/consumer flips are
    # now removed.  ``zonal_speed`` > 0 = eastward (westerly) is literal.)
    wind = np.zeros((n, 3), dtype=np.float64)
    nonzero = (np.abs(zonal_speed) >= 1e-9) | (np.abs(merid_speed) >= 1e-9)
    if nonzero.any():
        node = mesh_nodes_xyz[nonzero]
        north_tangent = np.array([0.0, 1.0, 0.0]) - node[:, 1:2] * node
        north_norm = np.linalg.norm(north_tangent, axis=1)
        pole = north_norm < 1e-9
        north_tangent[~pole] /= north_norm[~pole, None]
        east = np.cross(node, north_tangent)
        east_norm = np.linalg.norm(east, axis=1)
        valid = ~pole & (east_norm >= 1e-9)
        east[valid] /= east_norm[valid, None]
        idx = np.flatnonzero(nonzero)[valid]
        wind[idx] = (
            east[valid] * zonal_speed[idx, None] + north_tangent[valid] * merid_speed[idx, None]
        )

    return wind


def terrain_wind_blocking(
    wind: np.ndarray,
    elevation_m: np.ndarray,
    blocking_height_m: float = 3000.0,
) -> np.ndarray:
    """Reduce wind speed over high-elevation terrain.

    Mountains above blocking_height_m reduce wind by up to 50%.

    Args:
        wind: Wind vectors (m/s), shape (N, 3).
        elevation_m: Elevation in metres, shape (N,).
        blocking_height_m: Height at which blocking reaches 50% reduction.

    Returns:
        Blocked wind vectors (m/s), shape (N, 3).
    """
    # Blocking factor: 1.0 at sea level → 0.5 above blocking_height_m
    blocking = 0.5 + 0.5 * np.exp(-np.maximum(elevation_m, 0.0) / blocking_height_m)
    # Only apply blocking to positive elevations
    mask = elevation_m > 0.0
    result = wind.copy()
    result[mask] = wind[mask] * blocking[mask, np.newaxis]
    return result


# ---------------------------------------------------------------------------
# 3. Precipitation — moisture transport + orographic rainfall
# ---------------------------------------------------------------------------


def saturation_specific_humidity(temperature_c: np.ndarray) -> np.ndarray:
    """Saturation specific humidity q_sat (kg/kg) — Bolton (1980).

    Clausius–Clapeyron saturation vapour pressure over liquid water, converted
    to a specific-humidity mixing ratio at ~1000 hPa.  Shared by the cold-trap
    saturation clamp (``column_water_saturation``) and the coastal
    moisture-flux estimate.
    """
    t_k = np.maximum(np.asarray(temperature_c, dtype=np.float64) + 273.15, 180.0)
    e_sat = 611.2 * np.exp(17.67 * (t_k - 273.15) / (t_k - 29.65))  # Pa
    return 0.622 * e_sat / 101325.0


def column_water_saturation(
    temperature_c: np.ndarray,
    *,
    vapor_scale_height_m: float = 2100.0,
    rho_air_kg_m3: float = 1.2,
    rho_water_kg_m3: float = 1000.0,
) -> np.ndarray:
    """Saturated column water vapour W_sat (mm) at the given temperature.

    ``W_sat = q_sat(T) · H_v · ρ_air / ρ_w`` with the water-vapour scale height
    ``H_v ≈ 2.1 km``.  The cold-trap clamp caps the moisture budget's column
    water at this value, so a cold air column cannot rain out more water than
    it can hold (Clausius–Clapeyron saturation × column height).  Warm columns
    have a large W_sat and are effectively unconstrained.
    """
    q_sat = saturation_specific_humidity(temperature_c)
    return q_sat * vapor_scale_height_m * rho_air_kg_m3 / rho_water_kg_m3 * 1000.0


#: Seconds in a reference year, for turning a surface flux into an annual depth.
_SECONDS_PER_YEAR: float = 365.25 * 86400.0

#: Moisture exchange coefficient of the bulk aerodynamic formula (the Dalton
#: number).  Observed over the open ocean at 1.1 to 1.5 × 10⁻³ and nearly
#: independent of wind speed and stability in the trade-wind regime
#: (Large and Pond 1982; the COARE algorithm's neutral value).  The engine's
#: own momentum drag coefficient is the same order, as the boundary-layer drag
#: rate's comment records.  Epistemic class: observational fit, calibration
#: domain the open ocean; it carries to other worlds unchanged because it is a
#: property of the turbulent surface layer, not of Earth's climate.
OCEAN_DALTON_NUMBER: float = 1.3e-3

#: Near-surface relative humidity over the open ocean.  Observed at 0.75 to
#: 0.85 almost everywhere and in every season, because evaporation and the
#: boundary layer's mixing with drier air above hold each other in balance
#: (the "80 per cent rule"; Peixoto and Oort 1992).  Epistemic class:
#: observational fit; a world with a very different hydrological cycle would
#: need its own value.
OCEAN_SURFACE_RELATIVE_HUMIDITY: float = 0.8

#: How much colder than the water the air just above it sits (K).  The ocean
#: loses heat to the air, so the air is the cooler of the two almost everywhere;
#: observed at 1 to 2 K over the open ocean, larger where cold air blows over
#: warm water.  It matters more than its size suggests: the humidity deficit
#: that drives evaporation is a difference of two saturation humidities, and
#: Clausius–Clapeyron makes 1.5 K worth about a third of the 20% that the
#: relative-humidity deficit contributes, so dropping it costs a quarter of the
#: evaporation (measured on Earth: an ocean mean of 865 against 640).  Epistemic
#: class: observational fit, calibration domain the open ocean; a prognostic
#: air-sea temperature difference would need a surface energy balance the engine
#: does not carry.
OCEAN_AIR_SEA_TEMPERATURE_DIFFERENCE_K: float = 1.5

#: Minimum wind speed the bulk formula sees (m/s).  A dead calm evaporates by
#: free convection rather than by turbulent transfer, which the bulk formula
#: with |U| → 0 would put at zero; the gustiness floor is the standard remedy
#: (Fairall et al. 1996 add a convective gustiness velocity).  Numerical
#: stabilisation of a formula outside its domain, not a tuning knob.
OCEAN_GUSTINESS_FLOOR_M_S: float = 2.0


def bulk_ocean_evaporation(
    sst_c: np.ndarray,
    wind_speed_m_s: np.ndarray,
    is_ocean: np.ndarray,
    *,
    dalton_number: float = OCEAN_DALTON_NUMBER,
    relative_humidity: float = OCEAN_SURFACE_RELATIVE_HUMIDITY,
    air_sea_temperature_difference_k: float = OCEAN_AIR_SEA_TEMPERATURE_DIFFERENCE_K,
    gustiness_floor_m_s: float = OCEAN_GUSTINESS_FLOOR_M_S,
    air_density_kg_m3: float = 1.2,
) -> np.ndarray:
    """Ocean evaporation from the bulk aerodynamic formula (mm/yr).

    Turbulent eddies carry water vapour away from the surface at a rate set by
    the wind that stirs them and by how far the air is from saturation:

        E = ρ_air · C_E · |U| · (q_sat(T_s) − q_air),

    and the air just above the water is both unsaturated and cooler than the
    water, so ``q_air = RH · q_sat(T_s − ΔT)`` and the deficit is

        q_sat(T_s) − RH · q_sat(T_s − ΔT).

    Both the temperature dependence (through Clausius–Clapeyron) and the wind
    dependence therefore come out of the formula rather than being fitted.
    Keeping ΔT is not a refinement: evaluating the air's humidity at the water's
    own temperature instead costs a quarter of the evaporation, because the
    deficit is a difference of two saturation humidities that Clausius–Clapeyron
    makes steep (measured on Earth, an ocean mean of 865 against 640 mm/yr,
    2026-11-03).

    This is why observed ocean evaporation peaks in the trade-wind belts, where
    the wind is strong, and dips along the equator, where it is weak despite the
    warmest water — a shape a temperature-only law has inverted.

    **Not yet wired into the product.**  Measured on Earth (2026-11-03), the
    formula under the engine's own wind scores worse than the temperature-only
    law it would replace (pattern correlation 0.33 against 0.80 globally),
    because the model wind is both too weak and shaped wrongly — strong on the
    equator, weak in the trades, the opposite of what evaporation needs.  Under
    the observed wind it wins where it matters, +0.35 in the tropics against the
    current law's −0.18, which is an anticorrelation.  So it is the surface
    wind's turn first; enabling this before that would stack two errors.  It
    still reaches only 72% of the observed ocean mean, the rest being the
    uniform air-sea difference (3 to 5 K over the western boundary currents) and
    the observed wind's own level (sigma 0.995, nearer 40 m than 10 m).

    Args:
        sst_c: Sea surface temperature (°C).
        wind_speed_m_s: Surface wind speed (m/s); a floor is applied.
        is_ocean: True where there is open water to evaporate from.
        dalton_number: Moisture exchange coefficient C_E.
        relative_humidity: Near-surface relative humidity.
        air_sea_temperature_difference_k: How much cooler the air is (K).
        gustiness_floor_m_s: Lowest wind speed the formula is evaluated at.
        air_density_kg_m3: Surface air density.

    Returns:
        Annual evaporation (mm/yr), zero off the ocean.
    """
    if not 0.0 <= relative_humidity < 1.0:
        raise ValueError(f"relative_humidity must lie in [0, 1), got {relative_humidity}")
    ocean = np.asarray(is_ocean, dtype=bool)
    speed = np.maximum(np.asarray(wind_speed_m_s, dtype=np.float64), gustiness_floor_m_s)
    sst = np.asarray(sst_c, dtype=np.float64)
    deficit = saturation_specific_humidity(sst) - relative_humidity * saturation_specific_humidity(
        sst - air_sea_temperature_difference_k
    )
    # kg/m²/s of water, then to mm/yr (1 kg/m² of water is 1 mm depth).
    flux = air_density_kg_m3 * dalton_number * speed * deficit
    return np.where(ocean, np.maximum(flux, 0.0) * _SECONDS_PER_YEAR, 0.0)


def evaporation_rate(
    temperature_c: np.ndarray,
    is_ocean: np.ndarray,
    base_mm: float = 1000.0,
) -> np.ndarray:
    """Surface evaporation rate based on temperature and water availability.

    Ocean evaporation is *energy-limited*, not set by the Clausius–Clapeyron
    saturation curve: the latent heat flux cannot exceed the available net
    surface radiation, so evaporation rises only ~2–3% per °C of warming
    (Trenberth et al. 2009; Held & Soden 2006) — not the ~7%/°C C–C rate,
    which applies to the *saturation vapour pressure*, a different quantity.

    Args:
        temperature_c: Temperature in °C, shape (N,).
        is_ocean: Boolean mask, True for ocean cells.
        base_mm: Base annual evaporation at 15 °C reference ocean (mm/yr).
            Calibrated so the global ocean-mean evaporation matches Earth's
            observed ~1143 mm/yr (Trenberth 2009; 1000 mm at ~18.7 °C mean SST).

    Returns:
        Annual evaporation in mm, shape (N,).
    """
    evap = np.zeros(len(temperature_c), dtype=np.float64)
    # Only ocean cells evaporate
    ocean_mask = np.asarray(is_ocean, dtype=bool)
    # ~3% per °C above 15 °C reference (energy-limited, not C–C)
    evap[ocean_mask] = base_mm * (1.0 + 0.03 * (temperature_c[ocean_mask] - 15.0))
    return np.maximum(evap, 0.0)


def orographic_precipitation(
    moisture_in: np.ndarray,
    elev_diff_m: float,
    efficiency: float = 0.5,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute precipitation from orographic uplift.

    When moisture-laden air is forced to rise over terrain, it cools
    adiabatically and water vapour condenses.  The amount of precipitation
    is proportional to the elevation gain and available moisture.

    Args:
        moisture_in: Available moisture in the incoming air mass (mm).
        elev_diff_m: Elevation gain the air must traverse (m).  Positive = rising.
        efficiency: Fraction of moisture converted to rain per 1000 m of uplift.
            0.5 = 50% of moisture rains out per km of ascent.

    Returns:
        (precipitation_mm, moisture_out):
            precipitation_mm — rain/snow deposited at this location.
            moisture_out — remaining moisture in the air mass.
    """
    if elev_diff_m <= 0.0:
        # Descending or flat: no orographic precipitation, moisture conserved
        return np.zeros_like(moisture_in), moisture_in

    # Fraction of moisture that condenses
    rain_fraction = min(efficiency * (elev_diff_m / 1000.0), 0.9)
    rain = moisture_in * rain_fraction
    return rain, moisture_in - rain


def itcz_latitude(
    day_of_year: float,
    axial_tilt_deg: float = 23.44,
    lag_days: float = 30.0,
    orbital_period_days: float = 365.25,
) -> float:
    """Approximate ITCZ latitude for a given day of year.

    The ITCZ (Intertropical Convergence Zone) migrates with the thermal
    equator, which lags the subsolar point by 1–2 months due to ocean
    thermal inertia.

    Args:
        day_of_year: Day of year (0–365).
        axial_tilt_deg: Axial obliquity in degrees.
        lag_days: ITCZ lag behind subsolar point (days).
        orbital_period_days: Length of year in days.

    Returns:
        ITCZ latitude in degrees.
    """
    epsilon = np.radians(axial_tilt_deg)
    # Subsolar point
    solar_declination = epsilon * np.sin(2.0 * np.pi * (day_of_year - 80.0) / orbital_period_days)
    # ITCZ lags and is damped; +5.0° mean NH bias (more land → warmer) below
    itcz = (
        0.7 * solar_declination
        + np.sin(2.0 * np.pi * (day_of_year - 80.0 - lag_days) / orbital_period_days)
        * epsilon
        * 0.7
    )
    return float(np.degrees(itcz) + 5.0)  # mean NH offset


# ---------------------------------------------------------------------------
# 4. Ocean currents
# ---------------------------------------------------------------------------


def ekman_current_direction(
    wind: np.ndarray,
    lat_rad: np.ndarray,
) -> np.ndarray:
    """Compute surface ocean current direction from Ekman transport.

    Surface currents are deflected ~45° from the wind direction:
    - NH: right of wind
    - SH: left of wind

    Current speed ≈ 2% of wind speed.

    Args:
        wind: Wind vectors (m/s), shape (N, 3).
        lat_rad: Latitude in radians, shape (N,).

    Returns:
        Ocean current vectors (m/s), shape (N, 3).
    """
    n = len(wind)
    currents = np.zeros_like(wind)

    for i in range(n):
        wind_speed = np.linalg.norm(wind[i])
        if wind_speed < 1e-9:
            continue

        # Deflection angle: ±45° depending on hemisphere
        angle = np.sign(lat_rad[i]) * np.radians(45.0)

        # Rotate wind vector by deflection angle — simplified: rotate in the
        # east-north plane (a proper implementation would use the local normal)
        w_east = wind[i, 0]  # x → lon direction at given point
        w_north = -wind[i, 2]  # z → lat direction (subtle: depends on mesh convention)

        cos_a, sin_a = np.cos(angle), np.sin(angle)
        c_east = cos_a * w_east - sin_a * w_north
        c_north = sin_a * w_east + cos_a * w_north

        # Current speed ≈ 2% of wind speed
        speed_ratio = 0.02
        currents[i, 0] = c_east * speed_ratio
        currents[i, 2] = -c_north * speed_ratio

    return currents


# ---------------------------------------------------------------------------
# 5. Köppen climate classification
# ---------------------------------------------------------------------------


def dryness_offset_mm(
    p_warm_mm: float | np.ndarray,
    p_cold_mm: float | np.ndarray,
    p_annual_mm: float | np.ndarray,
) -> np.ndarray:
    """Köppen B-group dryness-threshold seasonal offset (Kottek et al. 2006).

    280 mm when >70% of the annual precipitation falls in the warm half of the
    year, 0 mm when >70% falls in the cold half, 140 mm otherwise (even
    distribution).  Vectorised single source for ``koppen_classify`` and the
    subsidence aridity gate (``subsidence_aridity_gate``).

    Args:
        p_warm_mm: Warm-half (6 warmest months) precipitation total, mm.
        p_cold_mm: Cold-half (6 coldest months) precipitation total, mm.
        p_annual_mm: Annual precipitation total, mm.

    Returns:
        Offset in mm, same broadcast shape as the inputs (0-d array for
        scalar inputs).
    """
    return np.asarray(
        np.where(
            np.asarray(p_warm_mm) > 0.7 * np.asarray(p_annual_mm),
            280.0,
            np.where(np.asarray(p_cold_mm) > 0.7 * np.asarray(p_annual_mm), 0.0, 140.0),
        )
    )


def dryness_threshold_mm(
    t_mean_c: float | np.ndarray,
    offset_mm: float | np.ndarray,
) -> np.ndarray:
    """Köppen B-group aridity threshold: ``max(20·T + offset, 1)`` mm/yr.

    The 1 mm floor keeps polar deserts (T ≤ −7 °C drives the empirical
    formula ≤ 0, while P ≈ 0 from numerical noise) classified as arid.

    Args:
        t_mean_c: Mean annual temperature, °C.
        offset_mm: Seasonal offset from ``dryness_offset_mm``, mm.

    Returns:
        Threshold in mm/yr, same broadcast shape as the inputs.
    """
    return np.asarray(np.maximum(20.0 * np.asarray(t_mean_c) + np.asarray(offset_mm), 1.0))


def _hamon_pet_mm_per_day(t_monthly_c: np.ndarray) -> np.ndarray:
    """Hamon (1961) daily PET rate per month, mm/day, same shape as input.

    Magnus saturation vapour pressure ``e_s = 0.6108·exp(17.27·T/(T+237.3))``
    kPa; daylength fixed at N = 12 h (see ``potential_evapotranspiration_hamon``
    for why).  Shared core of the annual and monthly accumulations so the two
    can never drift apart.
    """
    t = np.asarray(t_monthly_c, dtype=np.float64)
    es_kpa = 0.6108 * np.exp(17.27 * t / (t + 237.3))
    return 29.8 * 12.0 * es_kpa / (t + 273.15)


def potential_evapotranspiration_hamon_monthly(
    t_monthly_c: np.ndarray,
    days_per_month: float,
) -> np.ndarray:
    """Monthly Hamon (1961) potential evapotranspiration, mm per month.

    Same formula and daylength assumption as
    ``potential_evapotranspiration_hamon``, but returns the per-month
    accumulation (shape (N, 12)) instead of the window total — the monthly
    reference-demand rate consumed by the UCC descriptors' seasonal-deficit
    statistic (ucc-review §4.2).  ``annual == monthly.sum(axis=-1)`` holds by
    construction (both derive from ``_hamon_pet_mm_per_day``).

    Args:
        t_monthly_c: Monthly-mean temperature, °C, shape (N, 12).
        days_per_month: Days per month of the *target accumulation window* —
            same contract as the annual variant (pass the reference-year month
            365.25/12 so the rate matches the moisture budget's P basis).

    Returns:
        Monthly potential evapotranspiration, mm per month, shape (N, 12).
    """
    return np.asarray(_hamon_pet_mm_per_day(t_monthly_c) * days_per_month)


def potential_evapotranspiration_hamon(
    t_monthly_c: np.ndarray,
    days_per_month: float,
) -> np.ndarray:
    """Annual Hamon (1961) potential evapotranspiration, mm/yr.

    Daily form ``PET = 29.8 · N_h · e_s(T) / T_K`` mm/day (Hamon 1961;
    identical to the HEC-HMS ``ETo = c·(N/12)·ρ_sat`` with c = 0.165 mm per
    g/m³ and ρ_sat = 216.7·e_s[hPa]/T_K), Magnus saturation vapour pressure
    ``e_s = 0.6108·exp(17.27·T/(T+237.3))`` kPa.

    Daylength is taken as N = 12 h: the annual-mean daylength is 12 h at
    every latitude, and the consumer (``subsidence_aridity_gate``) acts only
    inside the Hadley band (|lat| ≲ 38°), where the seasonal N×T covariance
    contributes < 5% to the annual sum.  Below 0 °C the formula stays
    positive and small (T_K > 0 always), so no cold-side pathology.

    Args:
        t_monthly_c: Monthly-mean temperature, °C, shape (N, 12).
        days_per_month: Days per month of the *target accumulation window*.
            Pass the reference-year month (365.25/12) so PET is a rate per
            365.25-day reference year, matching the moisture budget's P basis
            — AI = P/PET then compares equal windows for every world.  Passing
            orbital_period/12 instead makes PET an orbital-year accumulation
            (correct only when P is accumulated the same way; for Earth the
            two coincide).  See climate-pipeline.md「时间基准约定」(M2-A0④).

    Returns:
        Annual potential evapotranspiration over the 12-month window, mm,
        shape (N,).
    """
    t = np.asarray(t_monthly_c, dtype=np.float64)
    pet_day = _hamon_pet_mm_per_day(t)
    return np.asarray(pet_day.sum(axis=-1) * days_per_month)


def soil_bucket_monthly(
    p_monthly: np.ndarray,
    e_pot_monthly: np.ndarray,
    capacity_mm: float,
    *,
    s_init_mm: float | np.ndarray | None = None,
    max_cycles: int = 100,
    tol_mm: float = 1e-9,
) -> tuple[np.ndarray, np.ndarray, int, float]:
    """Single-layer soil-water bucket at periodic steady state (Manabe 1969).

    Closes the monthly land water balance with a finite store (astra
    rethinking §2.3/§5.1: ``dS/dt = P − E − R``; the former Budyko-on-annual-P
    closure had no cross-month memory, so a dry season following a wet season
    evaporated at its climatological potential instead of drawing down the
    stored water — and a wet season's surplus never carried over).

    Per month, per cell (all quantities mm per month on the shared
    reference-month basis)::

        avail = S + P_m                 # store plus this month's input
        E_m   = min(E_pot_m, avail)     # energy-limited, water-capped
        S'    = avail − E_m
        R_m   = max(0, S' − C)          # runoff/drainage overflow
        S     = min(S', C)

    Exact per-cell monthly balance: ``P_m = E_m + R_m + ΔS``.  The annual
    The periodic steady state is solved directly: the annual map
    ``S₀ ↦ S₁₂`` is monotone with slope ≤ 1, so its fixed point is bracketed
    by ``[0, C]`` and found by bisection to ``tol_mm``.  The reported year
    therefore has ``ΣΔS = 0`` and ``ΣP = ΣE + ΣR`` per cell.  (Iterating the
    annual cycle instead converges at the map's own slope, which is exactly 1
    wherever a year neither empties nor fills the store, so those cells never
    closed.)

    No snow store in v1: all precipitation enters the bucket as liquid (a
    documented limitation where seasonal snowpack matters; the snow regime
    is a separate closure hypothesis).  Epistemic class (discipline #9):
    the scheme is a conservation-law discretisation; *capacity* is an
    author-facing world parameter (root-zone available water), default =
    Manabe's canonical 150 mm.

    Args:
        p_monthly: Precipitation, shape (N, 12), mm per month.
        e_pot_monthly: Potential evapotranspiration, shape (N, 12), mm/month.
        capacity_mm: Bucket capacity C (mm), > 0.
        s_init_mm: Fixed initial store (scalar or (N,)).  Default ``None``
            solves the periodic steady state; giving a value reports that one
            year as it runs, which is only for diagnosing the transient.
        max_cycles: Cap on bisection steps (about 40 reach 1e-9 mm from a
            150 mm capacity); a truncated solve is reported through the
            returned residual, never silently called converged.
        tol_mm: Target width of the bracket on the initial store (mm).

    Returns:
        (e_monthly, runoff_monthly, steps, max_delta_s): actual
        evapotranspiration and runoff (N, 12) mm/month, bisection steps used,
        and the max store change over the reported year (the residual, zero to
        the solver's tolerance at the periodic steady state).
    """
    p = np.asarray(p_monthly, dtype=np.float64)
    e_pot = np.asarray(e_pot_monthly, dtype=np.float64)
    if p.shape != e_pot.shape:
        raise ValueError(f"shape mismatch: P {p.shape} vs E_pot {e_pot.shape}")
    if capacity_mm <= 0.0:
        raise ValueError(f"capacity_mm must be > 0, got {capacity_mm}")

    n = p.shape[0]

    def run_year(start: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """One annual cycle from ``start``: (end store, E, runoff)."""
        store = start.copy()
        e_year = np.zeros_like(p)
        r_year = np.zeros_like(p)
        for m in range(p.shape[1]):
            avail = store + np.maximum(p[:, m], 0.0)
            e_m = np.minimum(e_pot[:, m], avail)
            s_new = avail - e_m
            r_year[:, m] = np.maximum(s_new - capacity_mm, 0.0)
            store = np.minimum(s_new, capacity_mm)
            e_year[:, m] = e_m
        return store, e_year, r_year

    # Periodic steady state solved directly instead of by repeated annual
    # cycles.  The annual map f(S₀) = S₁₂ is built from monotone
    # non-decreasing steps with slope ≤ 1 (each month adds, subtracts a
    # min(), and clips), so g(S₀) = f(S₀) − S₀ is non-increasing with
    # g(0) ≥ 0 and g(C) ≤ 0: the fixed point is bracketed by [0, C] and
    # bisection reaches it to the requested tolerance.  Iterating the cycle
    # instead converges at the map's own slope, which is exactly 1 wherever a
    # year neither empties nor fills the store — those cells never closed
    # (the demo world ran the 100-cycle cap out at a 0.57 mm residual).
    low = np.zeros(n)
    high = np.full(n, float(capacity_mm))
    cycles = 0
    while cycles < max_cycles and (n == 0 or float(np.max(high - low)) > tol_mm):
        cycles += 1
        mid = 0.5 * (low + high)
        end, _, _ = run_year(mid)
        above = end > mid  # the store still grows: the fixed point is above mid
        low = np.where(above, mid, low)
        high = np.where(above, high, mid)

    if s_init_mm is None:
        s_start = 0.5 * (low + high)
    else:
        # An explicit start skips the periodic solve and reports that year as is.
        s_start = np.broadcast_to(np.asarray(s_init_mm, dtype=np.float64), (n,)).copy()
    s_end, e_out, r_out = run_year(s_start)
    max_ds = float(np.abs(s_end - s_start).max()) if n else 0.0
    return e_out, r_out, cycles, max_ds


#: Default bucket capacity (mm) for consumers without a world config:
#: Manabe (1969)'s canonical 150 mm root-zone store — the same default as
#: ``TerrainPipelineConfig.soil_water_capacity_mm`` (map/pipeline_types.py).
SOIL_WATER_CAPACITY_MM: float = 150.0

#: Empirical allocation parameters for the WBM-inspired linear baseflow
#: reservoir.  Grogan et al. (2022) use a 0.5 recharge fraction and a
#: 0.025 d⁻¹ shallow-groundwater runoff coefficient (τ = 40 d) as model
#: defaults.  They are observation-calibration parameters, NOT universal
#: constants; the hydrology legs run the same values everywhere and report
#: sensitivity rather than tuning them to a particular climate class.
BASEFLOW_RECHARGE_FRACTION: float = 0.5
BASEFLOW_RESIDENCE_TIME_DAYS: float = 40.0


def route_runoff_with_baseflow(
    runoff_monthly: np.ndarray,
    *,
    days_per_month: float,
    recharge_fraction: float = BASEFLOW_RECHARGE_FRACTION,
    residence_time_days: float = BASEFLOW_RESIDENCE_TIME_DAYS,
) -> np.ndarray:
    """Route monthly runoff through quickflow and one linear groundwater store.

    This is a WBM-inspired conceptual baseflow model, not a groundwater
    distribution model.  A fraction ``f`` of each month's runoff production
    recharges a cell-local store; the rest is quickflow.  The store obeys
    ``dS/dt = recharge/days − S/τ`` and is integrated exactly over the
    month.  With ``a = exp(−days/τ)`` and ``c = τ/days · (1−a)``::

        S_m = a·S_(m−1) + c·G_m
        B_m = S_(m−1) + G_m − S_m
        stream_m = (1−f)·runoff_m + B_m

    The initial storage is the analytical periodic steady state for the
    twelve-month climatology, so the annual streamflow sum equals the input
    runoff sum exactly (to floating-point precision): baseflow only changes
    the seasonal distribution, never the annual water budget.  No negative
    storage or discharge clipping is needed.

    Args:
        runoff_monthly: Monthly runoff production, mm/month, shape (N, 12).
        days_per_month: Accumulation window length, days (use the same
            reference month as the input water balance).
        recharge_fraction: Fraction of runoff production entering the store.
        residence_time_days: Groundwater recession timescale τ, days.

    Returns:
        Monthly quickflow plus baseflow, mm/month, shape (N, 12).
    """
    if not 0.0 <= recharge_fraction <= 1.0:
        raise ValueError(f"recharge_fraction must be in [0, 1], got {recharge_fraction}")
    if residence_time_days <= 0.0 or days_per_month <= 0.0:
        raise ValueError("residence_time_days and days_per_month must be positive")
    runoff = np.maximum(np.nan_to_num(runoff_monthly, nan=0.0), 0.0)
    if runoff.ndim != 2 or runoff.shape[1] != 12:
        raise ValueError(f"runoff_monthly must have shape (N, 12), got {runoff.shape}")
    a = float(np.exp(-days_per_month / residence_time_days))
    c = float(
        residence_time_days / days_per_month * (-np.expm1(-days_per_month / residence_time_days))
    )
    recharge = runoff * recharge_fraction
    # S0 before month 1 of the periodic year.  Month j's recharge has decayed
    # by a**(12−j) when the year wraps back to this point.
    weights = a ** np.arange(11, -1, -1, dtype=np.float64)
    storage = c / (1.0 - a**12) * (recharge * weights).sum(axis=1)
    stream = np.empty_like(runoff)
    for m in range(12):
        next_storage = a * storage + c * recharge[:, m]
        baseflow = storage + recharge[:, m] - next_storage
        stream[:, m] = (1.0 - recharge_fraction) * runoff[:, m] + baseflow
        storage = next_storage
    return np.asarray(stream)


def runoff_monthly_mm(
    t_monthly_c: np.ndarray,
    p_monthly_mm: np.ndarray,
    capacity_mm: float = SOIL_WATER_CAPACITY_MM,
    *,
    days_per_month: float,
) -> np.ndarray:
    """Monthly Manabe-bucket land runoff, mm per month, shape (N, 12).

    Wraps :func:`soil_bucket_monthly` with a Hamon (1961) atmospheric demand
    so the result is a pure function of persisted monthly data (the
    simulator's in-build bucket uses ``evaporation_rate`` instead, which is
    not recoverable from files — this wrapper is deliberately independent of
    it).  Pass ``days_per_month=REFERENCE_MONTH_DAYS`` (365.25/12) so the
    demand basis matches the monthly-precipitation basis.
    """
    pet_m = potential_evapotranspiration_hamon_monthly(t_monthly_c, days_per_month)
    _e, r, _cycles, _ds = soil_bucket_monthly(p_monthly_mm, pet_m, capacity_mm)
    return r


def annual_runoff_mm(
    t_monthly_c: np.ndarray,
    p_monthly_mm: np.ndarray,
    capacity_mm: float = SOIL_WATER_CAPACITY_MM,
    *,
    days_per_month: float,
) -> np.ndarray:
    """Annual land runoff, mm/yr, shape (N,) — :func:`runoff_monthly_mm` summed.

    The per-month balance closes by the bucket contract (P = E + R + ΔS with
    ΔS = 0 at periodic steady state), so the annual sum needs no separate
    accounting.
    """
    return np.asarray(
        runoff_monthly_mm(
            t_monthly_c, p_monthly_mm, capacity_mm, days_per_month=days_per_month
        ).sum(axis=-1)
    )


def annual_runoff_turc_pike(
    p_annual_mm: np.ndarray,
    pet_annual_mm: np.ndarray,
    n: float = 2.0,
) -> np.ndarray:
    """Annual land runoff via the Turc–Pike (Budyko) curve, mm/yr.

    ``E/P = (1 + φ^{-n})^{-1/n}`` with the aridity index ``φ = PET/P``
    (Turc 1954 / Pike 1964, who used n = 2 — the literature default);
    runoff is the residual ``R = P − E``.  The curve interpolates the two
    Budyko limits: the water limit ``φ → ∞`` gives ``E → P``, ``R → 0``
    (hyperarid ~2% yield — wadi country), the energy limit ``φ → 0``
    gives ``E → PET``, ``R → P − PET``.  Used for the ANNUAL runoff
    weight: a single-layer monthly bucket underestimates annual yield in
    strongly seasonal climates (the wet-season surplus must exceed the
    whole storage capacity before any overflow — a 900 mm/yr Csa slope
    with 150 mm capacity yields exactly nothing, where Budyko and real
    rivers give R/P ≈ 0.2), so the bucket is reserved for the monthly
    regime shape and this curve carries the annual total.
    """
    p = np.asarray(p_annual_mm, dtype=np.float64)
    pet = np.asarray(pet_annual_mm, dtype=np.float64)
    phi = pet / np.maximum(p, 1e-9)
    e_over_p = (1.0 + phi ** (-n)) ** (-1.0 / n)
    runoff = p * (1.0 - e_over_p)
    return np.asarray(np.where(p > 0.0, np.maximum(runoff, 0.0), 0.0))


def aridity_index_keep(
    p_annual_mm: np.ndarray,
    pet_annual_mm: np.ndarray,
) -> np.ndarray:
    """UNEP (1992) aridity-index keep-fraction for the subsidence gate.

    ``AI = P / PET``; UNEP classes: hyper-arid < 0.05, arid 0.05-0.2,
    semi-arid 0.2-0.5, dry sub-humid 0.5-0.65, humid > 0.65.  Subsidence
    warming is kept through the semi-arid class (AI ≤ 0.5), released through
    the humid class (AI ≥ 0.65), linear across the dry sub-humid transition.
    Both knots are UNEP class boundaries — no tunable parameters.

    The exponential (Clausius-Clapeyron) PET makes AI robust where the
    linear Köppen threshold is not: over hot subsidence coasts the engine's
    precipitation is biased wet (no subsidence drying parameterisation yet),
    but a 3× wet bias at 27 °C still lands in the semi-arid class because
    PET there is ~1500 mm/yr.

    Args:
        p_annual_mm: Annual precipitation, mm, shape (N,).
        pet_annual_mm: Annual potential evapotranspiration, mm, shape (N,).

    Returns:
        Keep-fraction in [0, 1], shape (N,): 1 = arid, keep the warming;
        0 = humid, release it.
    """
    ai = np.asarray(p_annual_mm) / np.maximum(np.asarray(pet_annual_mm), 1e-9)
    return np.asarray(np.clip((0.65 - ai) / 0.15, 0.0, 1.0))


# Highland exemption for the subsidence gate (m).  The Stage-1 increment is
# defined on the sea-level-reduced temperature and physically belongs to the
# descent-branch boundary layer, which tops out near 850 hPa over the
# subtropics — ≈ 1.5 km in the standard atmosphere.  Surfaces above it
# (Tibet, Altiplano, Rockies) are decoupled from that layer and their
# temperature treatment is a separate registered open item (highland cold
# bias family), so the gate must not silently re-tune them.
_SUBSIDENCE_GATE_ELEV_MAX_M = 1500.0


def subsidence_aridity_gate(
    dt_subsidence_c: np.ndarray,
    p_annual_mm: np.ndarray,
    t_mean_c: np.ndarray,
    p_warm_mm: np.ndarray,
    p_cold_mm: np.ndarray,
    pet_annual_mm: np.ndarray,
    elevation_m: np.ndarray,
) -> np.ndarray:
    """Aridity-gated release of the Held-Hou subsidence warming (4.2-①).

    The subsidence homogenisation warms every land cell inside the Hadley
    cell, but physically the warming belongs to the *dry* descending branch:
    over humid subtropical margins (monsoon coasts) it is offset by moist
    convection and evaporative cooling, and the annual-mean surface sits at
    its local radiative-advection balance instead.  Since precipitation is
    only known after the temperature pass, the increment is archived at
    Stage 1 and *released* here: dry cells keep it, humid cells give it
    back.

    Only the **warming** (positive) component is gated.  Near the equator the
    archived increment is negative — there the homogenisation represents the
    ascent branch's moist-convective pull toward the cell mean, not subsidence
    warming — so it is kept everywhere regardless of aridity.

    Release requires **both** aridity indicators to say humid (keep = max of
    the two keep-fractions): the Köppen ratio ``r = P / threshold(T)`` (knots
    r = 0.5 BW/BS and r = 1 arid/humid) and the UNEP aridity index
    ``AI = P / PET_Hamon`` (knots 0.5 / 0.65, ``aridity_index_keep``).  The
    conjunction absorbs the engine's wet bias over hot subsidence coasts
    (Persian Gulf / Sahara Atlantic coast), where model P alone would
    misclassify true desert as humid and release the warming.  Cells above
    ``_SUBSIDENCE_GATE_ELEV_MAX_M`` always keep (highland exemption).
    All knots are existing Köppen / UNEP class boundaries — no new tunable
    parameters.

    Args:
        dt_subsidence_c: Archived Stage-1 subsidence increment, °C, shape
            (N,) — zero over ocean and outside the Hadley band.
        p_annual_mm: Annual precipitation, mm, shape (N,).
        t_mean_c: Mean annual temperature (pre-release), °C, shape (N,).
        p_warm_mm: Warm-half precipitation, mm, shape (N,).
        p_cold_mm: Cold-half precipitation, mm, shape (N,).
        pet_annual_mm: Annual Hamon potential evapotranspiration, mm, (N,).
        elevation_m: Cell elevation, m, shape (N,).

    Returns:
        Increment to *subtract* from the temperature fields, °C, shape (N,) —
        non-negative (never adds warming back).
    """
    offset = dryness_offset_mm(p_warm_mm, p_cold_mm, p_annual_mm)
    threshold = dryness_threshold_mm(t_mean_c, offset)
    r = np.asarray(p_annual_mm) / threshold
    keep_k = np.asarray(np.clip((1.0 - r) / 0.5, 0.0, 1.0))  # 1 dry … 0 humid
    keep_ai = aridity_index_keep(p_annual_mm, pet_annual_mm)
    keep = np.maximum(keep_k, keep_ai)
    keep = np.where(np.asarray(elevation_m) >= _SUBSIDENCE_GATE_ELEV_MAX_M, 1.0, keep)
    dt_warm = np.maximum(np.asarray(dt_subsidence_c), 0.0)
    return np.asarray((1.0 - keep) * dt_warm)


# §5-α SST convection gate knots.  Calibration: GPCP ocean cells, rainout
# efficiency e_rel = P_local / P_band-mean, binned by the SST anomaly
# ΔSST = SST − 5°-band mean (scripts/climate/diagnose_desert_wetness.py,
# archive mode, 2026-09-13).  The gate factor is e_rel normalised by its
# zero-anomaly value so the calibrated baseline (ΔSST = 0) is untouched:
#   tropical (|lat| ≤ 15°):   e_rel 0.94 @ 0 → 0.84 @ −1 → 0.60 @ −2  (WTG —
#     the free troposphere is horizontally uniform, so convective instability
#     follows the *local* anomaly; much more sensitive than mid-latitudes)
#   extratropical (|lat| ≥ 25°): 1.00 @ 0 → 0.82 @ −3 → 0.65 @ −5 → 0.24 @ −7
_SST_GATE_KNOTS_TROP_DSST: tuple[float, ...] = (0.0, -1.0, -2.0)
_SST_GATE_KNOTS_TROP_F: tuple[float, ...] = (1.0, 0.894, 0.638)
_SST_GATE_KNOTS_EXTR_DSST: tuple[float, ...] = (0.0, -3.0, -5.0, -7.0)
_SST_GATE_KNOTS_EXTR_F: tuple[float, ...] = (1.0, 0.82, 0.65, 0.24)
# Floor: the stratocumulus-drizzle residual — marine Sc decks over cold water
# still drizzle ~20% of what a warm pool rains per unit column water (the
# 0.1-0.3 tail range of the calibration; take 0.2).
_SST_GATE_F_MIN: float = 0.2


def sst_convection_gate(
    t_c: np.ndarray,
    lat_deg: np.ndarray,
    is_ocean: np.ndarray,
) -> np.ndarray:
    """Weak-temperature-gradient SST convection gate (§5-α): k_rain × f(ΔSST).

    Under WTG (Sobel et al. 2001) the tropical free troposphere is horizontally
    uniform, so ocean convective instability follows the *local* SST anomaly
    relative to its latitude band: warm-anomaly water deep-conveys (threshold
    family 26-28 °C, Johnson & Xie 2010), cold-anomaly water (upwelling /
    eastern boundary currents / the equatorial cold tongue) is stabilised from
    below (trade inversion, coastal fog deserts — Namib/Atacama type, Garreaud
    et al. 2002; cold tongue-ITCZ coupling, Xie & Philander 1994).  Rainout
    efficiency collapses over the cold anomaly and the moisture is exported
    horizontally to the warm pool / ITCZ where it rains out — a mass-conserving
    redistribution (the gate multiplies k_rain, so ΣP = ΣE holds for any gate
    field), not a sink.

    The returned factor is a piecewise-linear ramp through the calibrated
    knots (see the module constants above), clipped to [0.2, 1].  Positive
    anomalies give f = 1 exactly (structural safety: warm pools and western
    boundary currents — Bay of Bengal, South China Sea, Kuroshio, Gulf Stream
    — are never suppressed; only the *cold* side of the double-ITCZ bias
    family is addressed).  Land cells get f = 1 (v1: ocean-only gate; coastal
    land converges indirectly through the moisture-supply cutoff).  The
    tropical/extratropical branches blend linearly over 15-25°.

    Args:
        t_c: Sea-surface temperature field, °C, shape (N,) or (N, 12).  The
            anomaly is computed against the 5°-band, cos-weighted mean of the
            ocean cells in the same column (monthly fields are banded per
            month).
        lat_deg: Latitude in degrees, shape (N,).
        is_ocean: Ocean mask, shape (N,) — the band mean and the gate apply
            to ocean cells only.

    Returns:
        Gate factor in [0.2, 1.0], same shape as *t_c*.
    """
    t_arr = np.asarray(t_c, dtype=np.float64)
    monthly = t_arr.ndim == 2
    n_months = t_arr.shape[1] if monthly else 1
    flat = t_arr.reshape(t_arr.shape[0], n_months) if monthly else t_arr[:, None]

    abs_lat = np.abs(np.asarray(lat_deg, dtype=np.float64))
    lat_signed = np.asarray(lat_deg, dtype=np.float64)
    # Signed 5° latitude bands (36 bands, hemispheres NOT merged — a uniform
    # interhemispheric offset must not register as a zonal anomaly).
    band_idx = np.clip(((lat_signed + 90.0) / 5.0).astype(np.int64), 0, 35)

    dsst = np.zeros_like(flat)
    for b in range(36):
        m = (band_idx == b) & is_ocean
        if m.sum() < 3:
            continue  # band with no ocean (polar cap) — no anomaly defined
        w = np.cos(np.radians(lat_signed[m]))
        for j in range(n_months):
            dsst[m, j] = flat[m, j] - float(np.average(flat[m, j], weights=w))

    # Branch interpolation + latitudinal blend (tropical |lat|≤15, extratrop ≥25).
    # np.interp with increasing x: positive anomalies clamp to f(0)=1 (the
    # structural zero-suppression for warm pools); below the last knot the
    # measured slope is linearly extrapolated (the tropical calibration stops
    # at −2 °C — upwelling cores reach −4).
    def _ramp(x: np.ndarray, xs: tuple[float, ...], fs: tuple[float, ...]) -> np.ndarray:
        f = np.asarray(np.interp(x, xs[::-1], fs[::-1]))
        below = x < xs[-1]
        if below.any():
            slope = (fs[-1] - fs[-2]) / (xs[-1] - xs[-2])
            f = np.asarray(np.where(below, fs[-1] + (x - xs[-1]) * slope, f))
        return f

    w_trop = 1.0 - np.clip((abs_lat - 15.0) / 10.0, 0.0, 1.0)
    f_trop = _ramp(dsst, _SST_GATE_KNOTS_TROP_DSST, _SST_GATE_KNOTS_TROP_F)
    f_extr = _ramp(dsst, _SST_GATE_KNOTS_EXTR_DSST, _SST_GATE_KNOTS_EXTR_F)
    f = w_trop[:, None] * f_trop + (1.0 - w_trop[:, None]) * f_extr
    f = np.where(np.asarray(is_ocean)[:, None], f, 1.0)
    out = np.clip(f, _SST_GATE_F_MIN, 1.0)
    if monthly:
        return np.asarray(out)
    return np.asarray(out[:, 0])


# ④ v2 下沉干燥门结点（earth 标定 2026-09-17，diagnose_desert_wetness --wave-gate：
# GPCP 陆格 e_rel = P_local/P_5°带均值 vs 模型 w_mid 分 bin）。**标定轮结论：信号
# 弱且非单调**——上升 bin e_rel 0.95 vs 深下沉 bin 0.84-1.04（年尺度 n≈2e4 陆格），
# 远弱于 §5-α SST 门的单调曲线。根因 = 强迫自引用：模型沙漠湿偏差作为虚假加热
# 进入 Q（7 月撒哈拉模型 P 58 mm ≈ 恒河 56 mm），淹没 R&H 遥相关下沉（撒哈拉 7 月
# 模型 w 反为上升 +6e-4）；华南年尺度误下沉（obs e_rel 2.76 = 模型已欠雨）。结点
# 取实测弱信号的保守单调内插；**待沙漠 P 偏差修复（供给端）后重标定**——届时深
# 下沉 bin 应显现 e_rel→0.2-0.4 的真信号。自变量 = 下沉速度幅度 |w|（m/s）。
_SUBSIDENCE_GATE_KNOTS_W: tuple[float, ...] = (0.0, 1.0e-3, 3.0e-3)
_SUBSIDENCE_GATE_KNOTS_F: tuple[float, ...] = (1.0, 0.93, 0.85)
_SUBSIDENCE_GATE_F_MIN: float = 0.2


def subsidence_rainout_gate(
    w_mid_ms: np.ndarray,
    is_land: np.ndarray,
) -> np.ndarray:
    """Rodwell–Hoskins 下沉干燥门（④ v2 消费点）：k_rain × f(w_mid)。

    定常波斜压响应的下沉支（季风加热西侧的 Rossby 下沉舌——撒哈拉/中东沙漠的
    维持机制，Rodwell & Hoskins 1996/2001）自上方稳定层结 → 对流雨出效率坍缩，
    水汽被水平输出到上升区再雨出（质量守恒重分配：门乘 k_rain，ΣP = ΣE 对任意
    门场成立）。与 §5-α SST 门同构但驱动场换为动力垂直运动：

    - 上升（w_mid > 0）恒 f = 1（结构安全：上升永不压制）；
    - 下沉单调压制至 stratocumulus-drizzle 量级的 floor（海洋层积云甲板仍有
      ~20% 的弱雨出——与 §5-α 同一残余物理）；
    - 陆地 only（海洋归 §5-α SST 门，掩膜不相交 → 海岸无双压制）；下沉干燥
      的物理本体在大陆（沙漠），海上的冷舌/层积云已由 SST 门覆盖；
    - 逐月（w_mid 为 (N, 12)），与风暴/SST 门同钩子乘性复合。

    Args:
        w_mid_ms: 中层垂直速度 m/s（>0 上升），shape (N,) 或 (N, 12)
            （``stationary_wave_two_level.compute_omega_wave_anomaly`` 产物）。
        is_land: 陆地掩码，shape (N,)。

    Returns:
        门因子 [0.2, 1.0]，与输入同形。
    """
    w_arr = np.asarray(w_mid_ms, dtype=np.float64)
    monthly = w_arr.ndim == 2
    n_months = w_arr.shape[1] if monthly else 1
    flat = w_arr.reshape(w_arr.shape[0], n_months) if monthly else w_arr[:, None]

    dw = np.maximum(-flat, 0.0)  # 下沉幅度（上升 → 0 → f = 1）
    xs, fs = _SUBSIDENCE_GATE_KNOTS_W, _SUBSIDENCE_GATE_KNOTS_F
    f = np.asarray(np.interp(dw, xs, fs))
    above = dw > xs[-1]
    if above.any():
        slope = (fs[-1] - fs[-2]) / (xs[-1] - xs[-2])
        f = np.asarray(np.where(above, fs[-1] + (dw - xs[-1]) * slope, f))

    f = np.where(np.asarray(is_land)[:, None], f, 1.0)
    out = np.clip(f, _SUBSIDENCE_GATE_F_MIN, 1.0)
    if monthly:
        return np.asarray(out)
    return np.asarray(out[:, 0])


# §5-β 对流临界雨出门结点（骨架 = Neelin-Peters-Hales 2009 物理形态；f_min =
# 9d/150d 深沙漠观测 τ 比）。认识论类别 = 观测拟合；标定域 = **供给修复后的
# W 场体制**（湿槽闭合开启，W 对比度 ≥3）——旧体制（W 全域共位 0.16-0.18）下
# 本门不可标定（09-17 裁决：同 x 档内沙漠需 f~0.1、季风需 f~1 的共位方差在
# R² 上不可调和，「W 场供给对比是硬前置」）。
# **轮 6 重标定（2026-09-24，湿槽轮 5 之后）**：标定输入 = WT5 臂年 W₀
# （湿槽风场、无门——正是联合配置中门的输入场）分箱 vs GPCP，f_tau = 9d/τ_obs
# 盒聚合锚点：
#   撒哈拉（x 0.18）f_tau 0.08-0.10 → 深压；萨赫勒（x 0.26）f_tau 0.32 → 中压；
#   刚果（x 0.34）f_tau 2.92 → 全开；恒河/几内亚/亚马逊（x ≥ 0.53）f_tau ≥ 1.1
#   → 全开。分箱中位：x < 0.10 的 f_tau > 10 = 湿槽抽干的赤道暖低地共位残余
#   （门治不了，归供给侧）；0.15-0.25 沙漠峰 f_tau ~0.5；x ≥ 0.25 全部
#   f_tau ≥ 1.3 → 开放。旧结点（ramp 0.2→0.8）为旧共位 W 场形，在 WT5 体制下
#   把刚果/亚马逊/几内亚过压 2-3×（轮 5 GW5 刚果 835 的直接成因）。新结点 =
#   陡 ramp 穿沙漠峰（0.12-0.34）、x ≥ 0.34 全开、f_min 锚不变、单调。
#   单曲线纪律不变（陆洋同曲线；陆地临界偏低的 Schiro/Ahmed 语义由沙漠峰
#   位置 0.15-0.25 承载——那正是陆地干柱的 x 居留带）。
_PICKUP_GATE_KNOTS_X: tuple[float, ...] = (0.00, 0.12, 0.20, 0.28, 0.34)
_PICKUP_GATE_KNOTS_F: tuple[float, ...] = (0.06, 0.06, 0.15, 0.50, 1.00)
_PICKUP_GATE_F_MIN: float = 0.06  # = 9 d / 150 d（深沙漠观测 τ）
_PICKUP_GATE_WSAT_FLOOR_MM: float = 0.5  # 冰冻柱 W_sat→0 护栏（分母下限）


def convective_pickup_gate(
    w_column_mm: np.ndarray,
    temperature_c: np.ndarray,
) -> np.ndarray:
    """对流临界雨出门（§5-β）：k_rain × f(W/W_sat)。

    观测的对流雨出效率 τ = W/P 变化 15-20×（深撒哈拉 ~150 d、萨赫勒 ~28 d、对流
    区 7-10 d），而引擎的基底 k_rain 全局均匀 1/9 d——沙漠柱水汽 W≈7 mm 量级正确
    却被每 9 天雨出一遍（撒哈拉 P 343 vs obs 30 的机制内核），过境洋面的水汽也在
    传输中按 e^(−t/τ) 漏掉（孟加拉湾 W 29.5 vs 赤道印度洋 53.8 → 季风陆地被饿死）。
    本门把 τ 的临界结构装回去：**降水是柱水汽的临界现象**（Neelin, Peters & Hales
    2009, JAS 66:2367——热带海洋 〈P〉 = a(w−w_c)^β·H(w−w_c)，β≈0.23、95% 降水在
    0.8w_c 以上、临界以下→0；SST 只改出现频率不改抬升，故门变量取 x 不取 T）；
    陆地临界柱湿度偏低于海洋（Schiro et al. 2016 / Ahmed et al. 2017）——单曲线
    陆洋同形，陆地较低的临界由沙漠峰位置（ramp 0.12-0.34）承载；Holloway &
    Neelin 2009（探空印证柱水汽为低对流层湿度 proxy）。Betts-Miller 阈值族为
    参数化对应物。结点标定域 = 供给修复后的 W 体制（详见结点常数注释）。

    门变量 x = W/W_sat(T)（逐 cell T，``column_water_saturation``——冷阱同一函数，
    clamp 使 x ≤ 1 按构造成立）：冷区 x≈1（西伯利亚/中西欧）自动豁免、暖池 x=1.00
    结构性不动、副热带干柱 x~0.2 被压——无需纬度混合。纯压制器 f ∈ [f_min, 1]
    （f ≤ 1：增强由质量守恒再分配自然产生——沙漠不雨的水汽输出到基过临界的辐合
    区再雨出，ΣP = ΣE 对任意门场成立）。**作用于陆+洋全域**：过境洋面的适度压制
    → W 爬升 → 更多水汽抵达季风陆地 → 陆地基过临界 → 门开雨出（自释放回路 =
    NPH09 的自组织临界性；land-only 会切断该供给回路，禁止）。

    Args:
        w_column_mm: 柱水汽 W（mm），(N,) 或 (N, 12)（水分收支 pass-1 解出的 W₀）。
        temperature_c: 柱温代理（地表温度 °C），(N,)（对全部月共用）或 (N, 12)。

    Returns:
        门因子 [0.06, 1.0]，与 w_column_mm 同形。
    """
    w_arr = np.asarray(w_column_mm, dtype=np.float64)
    t_arr = np.asarray(temperature_c, dtype=np.float64)
    monthly = w_arr.ndim == 2
    n_months = w_arr.shape[1] if monthly else 1
    w_flat = w_arr if monthly else w_arr[:, None]
    if t_arr.ndim == 1:
        t_flat = np.broadcast_to(t_arr[:, None], (t_arr.shape[0], n_months))
    else:
        t_flat = t_arr
    w_sat = column_water_saturation(t_flat)
    x = np.clip(w_flat / np.maximum(w_sat, _PICKUP_GATE_WSAT_FLOOR_MM), 0.0, 1.0)
    f = np.asarray(np.interp(x, _PICKUP_GATE_KNOTS_X, _PICKUP_GATE_KNOTS_F))
    out = np.clip(f, _PICKUP_GATE_F_MIN, 1.0)
    if monthly:
        return np.asarray(out)
    return np.asarray(out[:, 0])


def koppen_classify(
    t_mean_c: np.ndarray,
    t_cold_c: np.ndarray,
    t_hot_c: np.ndarray,
    p_annual_mm: np.ndarray,
    p_dry_mm: np.ndarray,
    p_wet_mm: np.ndarray,
    is_land: np.ndarray,
    p_warm_mm: np.ndarray | None = None,
    p_cold_mm: np.ndarray | None = None,
    p_dry_summer_mm: np.ndarray | None = None,
    p_wet_winter_mm: np.ndarray | None = None,
    p_dry_winter_mm: np.ndarray | None = None,
    p_wet_summer_mm: np.ndarray | None = None,
    t_months_ge10: np.ndarray | None = None,
) -> list[str]:
    """Köppen climate classification for each cell.

    Five main groups:
        A: Tropical   — t_cold > 18 °C
        B: Arid       — precipitation below dryness threshold
        C: Temperate  — t_cold ∈ [-3, 18) °C, t_hot > 10 °C
        D: Continental — t_cold < -3 °C, t_hot > 10 °C
        E: Polar      — t_hot < 10 °C

    Sub-classification based on precipitation seasonality:
        f: fully humid (no dry season)
        s: dry summer (Mediterranean pattern)
        w: dry winter (monsoon pattern)
        m: monsoonal (tropical, short dry season)

    The C/D third letter (s/w/f) is season-aware when the four per-half
    extremes (``*_summer_*`` / ``*_winter_*``) are supplied: the year is split
    into the 6 warmest and 6 coldest months, and "s" is a dry *warm* half while
    "w" is a dry *cold* half (Kottek et al. 2006).  Without them it falls back
    to a season-blind wettest/driest-month heuristic.

    Args:
        t_mean_c: Mean annual temperature (°C), shape (N,).
        t_cold_c: Coldest month mean temperature (°C), shape (N,).
        t_hot_c: Hottest month mean temperature (°C), shape (N,).
        p_annual_mm: Annual precipitation (mm), shape (N,).
        p_dry_mm: Driest month precipitation (mm), shape (N,).
        p_wet_mm: Wettest month precipitation (mm), shape (N,).
        is_land: Boolean mask, True for land cells.
        p_warm_mm: Warm-half (6 warmest months) precipitation (mm), shape (N,).
            Optional; with ``p_cold_mm`` selects the B-group dryness-threshold
            offset (warm/cold-season wet).  None → "even" offset.
        p_cold_mm: Cold-half (6 coldest months) precipitation (mm), shape (N,).
        p_dry_summer_mm: Driest warm-half month (mm), shape (N,).  Optional;
            with the other three ``*_summer_*``/``*_winter_*`` args enables the
            season-aware s/w/f discrimination.
        p_wet_winter_mm: Wettest cold-half month (mm), shape (N,).
        p_dry_winter_mm: Driest cold-half month (mm), shape (N,).
        p_wet_summer_mm: Wettest warm-half month (mm), shape (N,).
        t_months_ge10: Count of months with mean temperature ≥ 10 °C, shape
            (N,) — the Kottek et al. (2006) criterion for the b/c third
            letter (b = ≥ 4 such months, c = 1–3).  Optional; without it the
            third letter falls back to warmest-month thresholds, under which
            'c' is structurally unreachable (the E-group gate has already
            caught t_hot < 10).  D-group 'd' (coldest month < −38 °C) also
            requires the monthly count to be meaningful and is skipped
            without it.

    Returns:
        List of Köppen codes (e.g. 'Cfa', 'BWh', 'ET', 'Am').  Ocean → 'Ocean'.
    """
    n = len(t_mean_c)
    classes: list[str] = []

    # Season-aware dry-summer / dry-winter flags (Kottek et al. 2006):
    #   s: driest warm-half month < wettest cold-half month / 3, and (C only)
    #      < 40 mm;   w: driest cold-half month < wettest warm-half month / 10.
    if (
        p_dry_summer_mm is not None
        and p_wet_winter_mm is not None
        and p_dry_winter_mm is not None
        and p_wet_summer_mm is not None
    ):
        dry_summer_d = np.asarray(p_dry_summer_mm < p_wet_winter_mm / 3.0)  # D group
        dry_summer_c = dry_summer_d & np.asarray(p_dry_summer_mm < 40.0)  # C group
        dry_winter = np.asarray(p_dry_winter_mm < p_wet_summer_mm / 10.0)
    else:
        # Season-blind heuristic: a strong wettest/driest-month contrast.
        dry_summer_c = np.asarray((p_wet_mm > 3.0 * p_dry_mm) & (p_dry_mm < 40.0))
        dry_summer_d = dry_summer_c
        dry_winter = np.asarray((p_dry_mm < 30.0) & (p_wet_mm < 10.0 * p_dry_mm))

    # Warm-month count for the b/c third letter (Kottek et al. 2006: b = ≥ 4
    # months at ≥ 10 °C, c = 1–3).  The former `elif t_hot > 10: b else: c`
    # made 'c' structurally unreachable (the E-group gate above has already
    # caught t_hot < 10), so observed Dfc/Dwc/Cfc cells (≈ 7300 on Earth)
    # could never be produced.
    warm4_b = np.asarray(t_months_ge10) >= 4 if t_months_ge10 is not None else None

    for i in range(n):
        if not is_land[i]:
            classes.append("Ocean")
            continue

        tc, th, ta = t_cold_c[i], t_hot_c[i], t_mean_c[i]
        pa, pd = p_annual_mm[i], p_dry_mm[i]

        # Group E: Polar
        if th < 10.0:
            if th > 0.0:
                classes.append("ET")  # Tundra
            elif th > -10.0:
                classes.append("EF")  # Ice cap
            else:
                classes.append("EF")
            continue

        # Group B: Arid — dryness threshold (Köppen 1936 / Kottek et al. 2006),
        # shared with the subsidence aridity gate: ``dryness_offset_mm`` picks
        # the seasonal offset from the warm/cold-half concentration (fallback
        # "even" 140 without monthly data), ``dryness_threshold_mm`` applies
        # 20·T + offset with the 1 mm polar-desert floor (see their docstrings).
        # ``<=`` + the floor make P≈0 polar desert arid, not "humid" (D).
        if p_warm_mm is not None and p_cold_mm is not None:
            offset = float(dryness_offset_mm(p_warm_mm[i], p_cold_mm[i], pa))
        else:
            offset = 140.0
        dryness_threshold = float(dryness_threshold_mm(ta, offset))

        if pa <= dryness_threshold:
            if ta > 18.0:
                if pa <= dryness_threshold / 2.0:
                    classes.append("BWh")  # Hot desert
                else:
                    classes.append("BSh")  # Hot steppe
            else:
                if pa <= dryness_threshold / 2.0:
                    classes.append("BWk")  # Cold desert
                else:
                    classes.append("BSk")  # Cold steppe
            continue

        # Group A: Tropical
        if tc > 18.0:
            if pd > 60.0:
                classes.append("Af")  # Tropical rainforest
            elif pd >= 100.0 - pa / 25.0:
                classes.append("Am")  # Tropical monsoon
            else:
                classes.append("Aw")  # Tropical savanna
            continue

        # Third-letter seasonality (s/w/f), shared by C and D.
        # Group C: Temperate
        if tc > -3.0:
            if dry_summer_c[i]:
                s = "s"  # dry summer (Mediterranean)
            elif dry_winter[i]:
                s = "w"  # dry winter
            else:
                s = "f"  # fully humid
            # Temperature letter (Kottek et al. 2006): a = warmest > 22 °C;
            # b = ≥ 4 months at ≥ 10 °C; c = 1–3 such months.  (The former
            # Csb extra `tc > 0` condition is dropped — non-standard, and 'c'
            # is now reachable by the proper month-count criterion.)
            if th > 22.0:
                t3 = "a"
            elif warm4_b is None:
                t3 = "b" if th > 10.0 else "c"  # legacy fallback
            elif warm4_b[i]:
                t3 = "b"
            else:
                t3 = "c"
            classes.append(f"C{s}{t3}")
            continue

        # Group D: Continental (tc ≤ −3, th ≥ 10 — the E gate caught th < 10)
        if dry_summer_d[i]:
            s = "s"
        elif dry_winter[i]:
            s = "w"
        else:
            s = "f"
        # 'd' (coldest month < −38 °C, e.g. Verkhoyansk) takes precedence —
        # it replaces the warm-summer letter entirely (Kottek et al. 2006;
        # requires monthly data, skipped in the legacy fallback).
        if warm4_b is not None and tc < -38.0:
            t3 = "d"
        elif th > 22.0:
            t3 = "a"
        elif warm4_b is None:
            t3 = "b" if th > 10.0 else "c"  # legacy fallback
        elif warm4_b[i]:
            t3 = "b"
        else:
            t3 = "c"
        classes.append(f"D{s}{t3}")

    return classes


# ---------------------------------------------------------------------------
# 6. Composite functions — convenience wrappers for common pipelines
# ---------------------------------------------------------------------------


def compute_mean_annual_temperature(
    elevation_m: np.ndarray,
    lat_rad: np.ndarray,
    *,
    stellar_luminosity_sol: float = 1.0,
    orbital_distance_au: float = 1.0,
    albedo: float = 0.306,
    greenhouse_warming_K: float = 33.0,
    lat_gradient_c: float = 40.0,
    lapse_rate_c_km: float = 6.5,
) -> np.ndarray:
    """End-to-end mean annual temperature computation.

    Combines EBM equilibrium temperature → latitude gradient →
    altitude correction into a single call.

    Args:
        elevation_m: Elevation in metres, shape (N,).
        lat_rad: Latitude in radians, shape (N,).
        stellar_luminosity_sol: Star luminosity (solar units).
        orbital_distance_au: Orbital distance in AU.
        albedo: Bond albedo (0–1).
        greenhouse_warming_K: Additional greenhouse warming (K).
        lat_gradient_c: Equator-to-pole temperature difference (°C).
        lapse_rate_c_km: Altitude lapse rate (°C/km).

    Returns:
        Mean annual temperature in °C, shape (N,).
    """
    teq = equilibrium_temperature(stellar_luminosity_sol, orbital_distance_au, albedo)
    t_surf_k = surface_temperature(teq, greenhouse_warming_K)
    t_surf_c = t_surf_k - 273.15  # K → °C
    t_lat = latitude_temperature(t_surf_c, lat_rad, lat_gradient_c)
    t_with_elev = altitude_lapse_rate(t_lat, elevation_m, lapse_rate_c_km)
    return t_with_elev
