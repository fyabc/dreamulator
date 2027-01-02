"""Shared resolution of physical forcing parameters for engines.

Both the geological engine (terrain pipeline) and the climate engine need
the same physical parameters: stellar luminosity, orbital distance, planet
radius / axial tilt / rotation, and atmospheric pressure.  Historically each
engine resolved these independently, so the two climate passes could diverge
(the geological engine silently ran with Earth defaults while the climate
engine read ``planets.yaml``).  This module is the single resolution path
used by both engines.

Satellite handling
------------------
A body whose ``orbits`` field points at a planet rather than a star (e.g.
the tidally locked moon of the demo world, which orbits the gas giant) is walked up
the ``orbits`` table in ``stellar.yaml`` until the host star is found.

For the received stellar flux we use the **host planet's heliocentric
distance**, ignoring the satellite's own orbit around the planet.  With
``eps = a_moon / a_planet``, the time-averaged insolation correction is
``1/(1 - eps**2) - 1 ~ eps**2`` and the instantaneous extremes are
``~ +/-2*eps`` (both from averaging ``1/d^2`` over the moon's orbit).
For the demo world (eps = 0.00494/0.2795 = 0.0177) the mean error is +0.03% and the
78-hour oscillation is +/-3.5% — far below climate-model and
geomorphic-erosion resolution, and smaller than the host planet's own
eccentricity modulation.  Moon orbits are Hill-sphere bounded (stable orbits
< ~0.4 R_H), so eps stays < ~0.05 and the mean approximation keeps < 0.25%
error for every physically plausible moon.
"""

from __future__ import annotations

import logging
import math
from contextlib import suppress
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

import yaml

from dreamulator.engine.planet_dynamo import (
    dipole_field_at_distance_ut,
    dipole_moment_am2,
    estimate_magnetic_field_ut,
)
from dreamulator.engine.satellite_dynamics import (
    PROGRADE_SAFETY_LINE_RH,
    PROGRADE_STABILITY_LIMIT_RH,
    RETROGRADE_SAFETY_LINE_RH,
    RETROGRADE_STABILITY_LIMIT_RH,
    SAFE_SEPARATION_MUTUAL_HILL,
    hill_radius_km,
    j2_apsidal_precession_period_yr,
    laplace_radius_km,
    mutual_hill_separation,
    spin_precession_period_yr,
    synchronous_orbit_radius_km,
    tidal_e_damping_timescale_yr,
    tidal_migration_rate_m_yr,
)
from dreamulator.engine.sky_geometry import AU_KM
from dreamulator.engine.stellar_physics import (
    EARTH_MASS_SOL,
    EARTH_RADIUS_KM,
    equilibrium_temperature,
    habitable_zone_boundaries,
    habitable_zone_center,
    instellation,
    instellation_earth_units,
    kepler_orbital_period,
    main_sequence_lifetime,
    polar_circle_latitude_deg,
    solar_day_days,
    surface_gravity,
)
from dreamulator.models.planet import PlanetType
from dreamulator.models.stellar import ReferenceEpoch

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence
    from pathlib import Path

    from dreamulator.engine.base import BaseEngine
    from dreamulator.map.pipeline_types import TerrainPipelineConfig
    from dreamulator.models.planet import Planet

logger = logging.getLogger(__name__)

# Maximum parent-chain depth when walking body -> ... -> star.
_MAX_PARENT_DEPTH = 8

# Fallbacks when stellar/orbital data is unavailable (Earth-like).
DEFAULT_LUMINOSITY_SOL = 1.0
DEFAULT_ORBITAL_DISTANCE_AU = 1.0

# Config fields that carry physical (planet/stellar) parameters, as opposed
# to terrain-generation knobs.  Used by the geological engine to detect
# terrain_config values overridden by canonical layer inputs.
PHYSICAL_CONFIG_FIELDS = (
    "stellar_luminosity_sol",
    "orbital_distance_au",
    "orbital_period_days",
    "axial_tilt_deg",
    "rotation_period_days",
    "radius_km",
    "gravity_m_s2",
    "surface_pressure_hpa",
    "eccentricity",
)

# Reference surface pressure for 1 atm, in hPa.
_ONE_ATM_HPA = 1013.25
# Earth's orbital period (days); fallback when the host star's mass is
# unknown and Kepler's third law cannot be applied.
_EARTH_ORBITAL_PERIOD_DAYS = 365.25

# A satellite whose sidereal rotation period is within this fraction of its
# orbital period around its parent counts as synchronous: tides hold it in
# Cassini state 1, with its spin axis close to its own orbit normal.
_SYNCHRONOUS_TOLERANCE = 0.05

# Solar mass in Earth masses (IAU nominal values), for Kepler periods about a star.
_SUN_MASS_EARTH = 332946.0

# Equatorial-orbit convention (Cassini-state fossil): a prograde satellite
# within this many degrees of the parent's axial tilt counts as lying in the
# equatorial plane and fixes the spin-axis azimuth (see
# ``_annotate_satellite_dynamics``).
_EQUATORIAL_TOLERANCE_DEG = 2.0


def load_planets(path: Path) -> tuple[list[Planet], list[str]]:
    """Load planets from a ``planets.yaml`` file.

    Args:
        path: Path to the YAML file.

    Returns:
        (planets, warnings); malformed entries are skipped with a warning.
    """
    from dreamulator.models.planet import Planet

    with path.open("r", encoding="utf-8") as f:
        data = yaml.safe_load(f)

    planets_raw = data.get("planets", []) if isinstance(data, dict) else []
    planets: list[Planet] = []
    warnings: list[str] = []
    for pdata in planets_raw:
        if not isinstance(pdata, dict):
            continue
        try:
            planets.append(Planet(**pdata))
        except Exception as e:
            warnings.append(f"Failed to parse planet {pdata.get('id', '?')}: {e}")

    return planets, warnings


def load_planet_for_engine(
    engine: BaseEngine,
    planet_id: str | None = None,
) -> tuple[Planet | None, list[str]]:
    """Locate ``planets.yaml`` through the engine's layer search path.

    Args:
        engine: Engine whose ``find_input`` resolves layer files.
        planet_id: Preferred planet; falls back to the first planet when
            absent or unmatched.

    Returns:
        (planet, warnings); ``(None, [])`` when planets.yaml is absent.
    """
    path = engine.find_input("planets.yaml")
    if path is None:
        return None, []
    planets, warnings = load_planets(path)
    if not planets:
        return None, warnings
    if planet_id is not None:
        for planet in planets:
            if planet.id == planet_id:
                return planet, warnings
    return planets[0], warnings


@dataclass
class _StellarIndex:
    """Parsed lookup tables over stellar.yaml / stellar_derived.yaml."""

    luminosities: dict[str, float] = field(default_factory=dict)  # star id -> L/L_sun
    masses: dict[str, float] = field(default_factory=dict)  # star id -> M/M_sun
    ages: dict[str, float] = field(default_factory=dict)  # star id -> age/Gyr
    radii: dict[str, float] = field(default_factory=dict)  # star id -> R/R_sun
    temperatures: dict[str, float] = field(default_factory=dict)  # star id -> T_eff/K
    ms_lifetimes: dict[str, float] = field(default_factory=dict)  # star id -> Gyr
    evolution_progresses: dict[str, float] = field(default_factory=dict)  # star id -> [0,1]
    body_masses: dict[str, float] = field(default_factory=dict)  # body id -> M/M_earth
    body_radii: dict[str, float] = field(default_factory=dict)  # body id -> R_km
    body_tilt: dict[str, float] = field(default_factory=dict)  # body id -> axial tilt (deg)
    # Rotational / tidal dynamics authored on stellar.yaml bodies:
    # body id -> {"j2": …, "k2_over_q": …, "c_over_mr2": …, "love_k2": …, "love_h2": …}
    body_dynamics: dict[str, dict[str, float]] = field(default_factory=dict)
    orbits: dict[str, dict[str, Any]] = field(default_factory=dict)  # body id -> entry
    star_ids: set[str] = field(default_factory=set)


def _read_mapping(engine: BaseEngine, relative_path: str) -> dict[str, Any] | None:
    path = engine.find_input(relative_path)
    if path is None:
        return None
    try:
        with path.open("r", encoding="utf-8") as f:
            data = yaml.safe_load(f)
    except (OSError, yaml.YAMLError) as e:
        logger.warning("Failed to read %s: %s", path, e)
        return None
    return data if isinstance(data, dict) else None


def _first_float(star: dict[str, Any], *keys: str) -> float | None:
    """First numeric value among *keys* of a star mapping, else None."""
    for key in keys:
        value = star.get(key)
        if value is None:
            continue
        try:
            return float(value)
        except (TypeError, ValueError):
            logger.warning("Non-numeric %s for star %s", key, star.get("id"))
    return None


def _index_stellar_data(engine: BaseEngine) -> _StellarIndex:
    """Index star parameters and orbit entries from the astronomy layer.

    ``stellar_derived.yaml`` (engine-computed) overrides ``stellar.yaml``
    (authored) for all star fields; orbit elements come from ``stellar.yaml``.
    """
    input_data = _read_mapping(engine, "stellar.yaml")
    derived_data = _read_mapping(engine, "stellar_derived.yaml")

    index = _StellarIndex()
    stellar_body_ids: set[str] = set()
    for source in (input_data, derived_data):
        if source is None:
            continue
        for star in source.get("stars") or []:
            if not isinstance(star, dict) or star.get("id") is None:
                continue
            star_id = str(star["id"])
            index.star_ids.add(star_id)
            luminosity = _first_float(star, "computed_luminosity", "luminosity")
            if luminosity is not None:
                index.luminosities[star_id] = luminosity
            mass = _first_float(star, "computed_mass", "mass")
            if mass is not None:
                index.masses[star_id] = mass
            age = _first_float(star, "age_gyr")
            if age is not None:
                index.ages[star_id] = age
            radius = _first_float(star, "computed_radius", "radius")
            if radius is not None:
                index.radii[star_id] = radius
            temperature = _first_float(star, "computed_temperature", "temperature")
            if temperature is not None:
                index.temperatures[star_id] = temperature
            lifetime = _first_float(star, "ms_lifetime_gyr")
            if lifetime is not None:
                index.ms_lifetimes[star_id] = lifetime
            progress = _first_float(star, "evolution_progress")
            if progress is not None:
                index.evolution_progresses[star_id] = progress
        for body in source.get("bodies") or []:
            if not isinstance(body, dict) or body.get("id") is None:
                continue
            body_id = str(body["id"])
            stellar_body_ids.add(body_id)
            mass_earth = _first_float(body, "mass_earth")
            if mass_earth is not None:
                index.body_masses[body_id] = mass_earth
            radius_km = _first_float(body, "radius_km")
            if radius_km is not None:
                index.body_radii[body_id] = radius_km
            tilt = _first_float(body, "axial_tilt_deg")
            if tilt is not None:
                index.body_tilt[body_id] = tilt
            dynamics = {
                key: value
                for key in ("j2", "k2_over_q", "c_over_mr2", "love_k2", "love_h2")
                if (value := _first_float(body, key)) is not None
            }
            if dynamics:
                index.body_dynamics[body_id] = dynamics

    if input_data is not None:
        for entry in input_data.get("orbits") or []:
            if isinstance(entry, dict) and entry.get("body_id") is not None:
                index.orbits[str(entry["body_id"])] = entry

    # planets.yaml is authoritative for the physical fields shared with
    # stellar.yaml bodies.  Overlay them here, not only in the catalog builder,
    # so every index consumer (sky geometry, tidal-lock checks, satellite
    # dynamics) sees the same values after stellar.yaml drops its duplicates.
    if stellar_body_ids:
        planets_path = engine.find_input("planets.yaml")
        if planets_path is not None:
            try:
                planets, _warnings = load_planets(planets_path)
            except (OSError, ValueError, yaml.YAMLError):
                planets = []
            for planet in planets:
                if planet.id not in stellar_body_ids:
                    continue
                index.body_masses[planet.id] = float(planet.mass)
                index.body_radii[planet.id] = float(planet.radius) * EARTH_RADIUS_KM
                if planet.axial_tilt_deg is not None:
                    index.body_tilt[planet.id] = float(planet.axial_tilt_deg)
    return index


def _walk_to_star(body_id: str, index: _StellarIndex) -> str | None:
    """Return the star id reached by following parent links from *body_id*."""
    current = body_id
    seen = {current}
    for _ in range(_MAX_PARENT_DEPTH):
        if current in index.star_ids:
            return current
        entry = index.orbits.get(current)
        parent_raw = entry.get("parent_id") if entry is not None else None
        if parent_raw is None:
            return None
        parent = str(parent_raw)
        if parent in index.star_ids:
            return parent
        if parent in seen:
            return None
        seen.add(parent)
        current = parent
    return None


def _heliocentric_distance_au(body_id: str, index: _StellarIndex) -> float | None:
    """Heliocentric distance of *body_id* from the orbits table.

    Returns the semi-major axis of the chain member that directly orbits the
    star.  A satellite's own orbit around its planet averages out (see the
    module docstring for the error analysis), so satellite links contribute
    nothing to the heliocentric distance.
    """
    current = body_id
    seen = {current}
    for _ in range(_MAX_PARENT_DEPTH):
        if current in index.star_ids:
            return None  # the body is itself a star; distance is undefined
        entry = index.orbits.get(current)
        if entry is None:
            return None
        parent_raw = entry.get("parent_id")
        if parent_raw is None:
            return None
        parent = str(parent_raw)
        if parent in index.star_ids:
            try:
                return float(entry["semi_major_axis_au"])
            except (KeyError, TypeError, ValueError):
                return None
        if parent in seen:
            return None
        seen.add(parent)
        current = parent
    return None


def _heliocentric_eccentricity(body_id: str, index: _StellarIndex) -> float | None:
    """Heliocentric-orbit eccentricity of *body_id* from the orbits table.

    Returns the eccentricity of the chain member that directly orbits the star.
    A satellite's own orbit around its planet drives only tidal heating, NOT the
    seasonal insolation cycle — so it must be ignored here.  Mirrors ``_heliocentric_distance_au``.
    """
    current = body_id
    seen = {current}
    for _ in range(_MAX_PARENT_DEPTH):
        if current in index.star_ids:
            return None  # the body is itself a star; eccentricity is undefined
        entry = index.orbits.get(current)
        if entry is None:
            return None
        parent_raw = entry.get("parent_id")
        if parent_raw is None:
            return None
        parent = str(parent_raw)
        if parent in index.star_ids:
            try:
                return float(entry["eccentricity"])
            except (KeyError, TypeError, ValueError):
                return None
        if parent in seen:
            return None
        seen.add(parent)
        current = parent
    return None


def _heliocentric_chain_member(body_id: str, index: _StellarIndex) -> str | None:
    """Id of the chain member that directly orbits the star, else None.

    Mirrors ``_heliocentric_distance_au`` / ``_heliocentric_eccentricity`` but
    returns the member *id* so callers can read its orbital elements (Ω, ω).
    """
    current = body_id
    seen = {current}
    for _ in range(_MAX_PARENT_DEPTH):
        if current in index.star_ids:
            return None
        entry = index.orbits.get(current)
        if entry is None:
            return None
        parent_raw = entry.get("parent_id")
        if parent_raw is None:
            return None
        parent = str(parent_raw)
        if parent in index.star_ids:
            return current
        if parent in seen:
            return None
        seen.add(parent)
        current = parent
    return None


def stellar_epoch_mean_anomaly_deg(engine: BaseEngine, body_id: str) -> float | None:
    """Read the epoch phase of the orbit carrying this body around its star."""
    index = _index_stellar_data(engine)
    member = _heliocentric_chain_member(body_id, index)
    if member is None:
        return None
    return _as_float(index.orbits[member].get("mean_anomaly_epoch_deg"))


def _equatorial_reference(parent_id: str, index: _StellarIndex) -> tuple[str, float] | None:
    """``(satellite_id, ascending_node_deg)`` of the equatorial reference, or None.

    Cassini-state equatorial-fossil convention: the prograde satellite within
    ``_EQUATORIAL_TOLERANCE_DEG`` of the parent's ``axial_tilt_deg`` — both
    measured against the heliocentric ecliptic — defines the equatorial plane.
    Returns None when the parent's tilt is unknown or no satellite matches
    (e.g. Earth: its moon is ecliptic at 5.1°, not equatorial at 23.4°).
    """
    tilt = index.body_tilt.get(parent_id)
    if tilt is None:
        return None
    best: tuple[float, str] | None = None
    for body_id, orbit in index.orbits.items():
        if str(orbit.get("parent_id")) != parent_id:
            continue
        i_deg = _as_float(orbit.get("inclination_deg"))
        if i_deg is None or i_deg >= 90.0:
            continue  # retrograde / polar captures are not equatorial fossils
        deviation = abs(i_deg - tilt)
        if best is None or deviation < best[0]:
            best = (deviation, body_id)
    if best is None or best[0] > _EQUATORIAL_TOLERANCE_DEG:
        return None
    node = _as_float(index.orbits[best[1]].get("longitude_ascending_node_deg")) or 0.0
    return best[1], node


def _spin_axis_longitude_deg(parent_id: str, index: _StellarIndex) -> float | None:
    """Ecliptic longitude the parent's north pole tilts toward, or None.

    The prograde equatorial-reference satellite's orbital normal projects to
    ``Ω − 90°`` (its −y component for Ω=0).  See ``_equatorial_reference``.
    """
    ref = _equatorial_reference(parent_id, index)
    if ref is None:
        return None
    _sat_id, node = ref
    return (node - 90.0) % 360.0


def _orbital_period_about_parent_days(body_id: str, index: _StellarIndex) -> float | None:
    """Kepler period of *body_id* about its direct parent (days), or None.

    Stars count through their solar masses, bodies through their Earth masses;
    None when the orbit or a mass is missing.
    """
    from dreamulator.engine.tidal_physics import AU_M, EARTH_MASS_KG, mean_motion_rad_s

    orbit = index.orbits.get(body_id)
    if orbit is None:
        return None
    parent = str(orbit.get("parent_id"))
    a_au = _as_float(orbit.get("semi_major_axis_au"))
    if parent in index.star_ids:
        star_mass = index.masses.get(parent)
        parent_mass = star_mass * _SUN_MASS_EARTH if star_mass is not None else None
    else:
        parent_mass = index.body_masses.get(parent)
    if a_au is None or parent_mass is None:
        return None
    mass = parent_mass + index.body_masses.get(body_id, 0.0)
    n = mean_motion_rad_s(mass * EARTH_MASS_KG, a_au * AU_M)
    return 2.0 * math.pi / n / 86400.0


def _synchronous_satellite_pole(
    body_id: str, rotation_days: float | None, index: _StellarIndex
) -> float | None:
    """Spin-axis azimuth of a synchronously rotating satellite, or None.

    A synchronous satellite sits in Cassini state 1: its spin axis stays within
    a small angle of its own orbit normal (the demo moon: about 1°), so the axis
    projects to the orbit normal's ecliptic longitude ``Ω − 90°``.  Returns
    None for bodies orbiting a star, for unknown masses or elements, or when
    the rotation is not within ``_SYNCHRONOUS_TOLERANCE`` of the orbital period.
    """
    orbit = index.orbits.get(body_id)
    if orbit is None or rotation_days is None:
        return None
    if str(orbit.get("parent_id")) in index.star_ids:
        return None
    node = _as_float(orbit.get("longitude_ascending_node_deg"))
    orbital_days = _orbital_period_about_parent_days(body_id, index)
    if node is None or orbital_days is None:
        return None
    if abs(rotation_days / orbital_days - 1.0) > _SYNCHRONOUS_TOLERANCE:
        return None
    return (node - 90.0) % 360.0


def resolve_perihelion_day(
    engine: BaseEngine,
    planet: Planet | None,
    period_days: float | None,
) -> tuple[float | None, list[str]]:
    """Resolve the day of perihelion passage relative to the vernal equinox.

    The seasonal model's ``solar_declination`` anchors day 0 at the northern
    vernal equinox.  Perihelion happens when the star-orbiting chain member
    reaches longitude-of-perihelion ``ϖ = Ω + ω``; the equinox happens when the
    sun's longitude matches ``λ_pole − 90°`` (``λ_pole`` the spin-axis azimuth).
    The offset is ``φ = ϖ − λ_pole + 270°``, so ``perihelion_day = P·φ/360°``.

    The spin axis comes, in order of preference, from the body itself when it
    is a synchronously rotating satellite (its own orbit normal, Cassini state
    1 — the demo moon: ``φ = ϖ_giant − Ω_moon``), otherwise from the heliocentric
    chain member's equatorial reference satellite.  Returns ``None`` when
    neither applies (Earth: not a satellite, and its moon is ecliptic, not
    equatorial).  The caller then keeps ``config.perihelion_day`` at its default
    0 (perihelion at the vernal equinox), and a warning says so.
    """
    warnings: list[str] = []
    if planet is None or period_days is None:
        return None, warnings
    index = _index_stellar_data(engine)
    if not index.orbits:
        return None, warnings
    member = _heliocentric_chain_member(planet.id, index)
    if member is None:
        return None, warnings
    orbit = index.orbits.get(member) or {}
    omega = _as_float(orbit.get("argument_of_periapsis_deg"))
    node = _as_float(orbit.get("longitude_ascending_node_deg"))
    if omega is None:
        return None, warnings
    peri_longitude = (omega + (node or 0.0)) % 360.0
    pole = _synchronous_satellite_pole(
        planet.id, _as_float(getattr(planet, "rotation_period_days", None)), index
    )
    if pole is None:
        pole = _spin_axis_longitude_deg(member, index)
    if pole is None:
        warnings.append(
            f"Perihelion phase for '{planet.id}' is underivable: it is not a synchronous "
            f"satellite, and '{member}' has no equatorial reference satellite (prograde "
            f"orbit within {_EQUATORIAL_TOLERANCE_DEG:g}° of its axial tilt), so the "
            "spin-axis azimuth is unknown. The seasonal model keeps perihelion at the "
            "vernal equinox (perihelion_day = 0)."
        )
        return None, warnings
    offset = (peri_longitude - pole + 270.0) % 360.0
    perihelion_day = period_days * offset / 360.0
    return perihelion_day, warnings


def resolve_orbital_elements(
    engine: BaseEngine,
    planet: Planet | None,
) -> tuple[float | None, bool, list[str]]:
    """Resolve the heliocentric eccentricity and satellite status.

    The seasonal insolation cycle follows the heliocentric orbit, so its
    eccentricity (of the chain member directly orbiting the star) — not the
    satellite's own orbit eccentricity — drives the annual insolation
    variation.  ``is_satellite`` is informational: it is returned for a future
    compound-obliquity convention check, but this pass does **not** auto-apply
    any compound obliquity (``config.axial_tilt_deg`` is already the effective
    obliquity; see ``climate_seasonality.compute_effective_obliquity``).

    Args:
        engine: Engine whose ``find_input`` resolves layer files.
        planet: Target body (may orbit a star or a planet).

    Returns:
        ``(eccentricity, is_satellite, warnings)``.  ``eccentricity`` is None
        when no heliocentric orbit entry carries one (treated as circular).
    """
    warnings: list[str] = []
    if planet is None:
        return None, False, warnings

    index = _index_stellar_data(engine)
    if not index.star_ids and not index.orbits:
        return None, False, warnings

    eccentricity = _heliocentric_eccentricity(planet.id, index)
    if eccentricity is None and _heliocentric_distance_au(planet.id, index) is not None:
        warnings.append(f"Orbit of '{planet.id}' has no eccentricity; treating as circular (e=0)")

    entry = index.orbits.get(planet.id)
    parent = str(entry.get("parent_id")) if entry and entry.get("parent_id") is not None else None
    is_satellite = parent is not None and parent not in index.star_ids

    return eccentricity, is_satellite, warnings


def resolve_stellar_forcing(
    engine: BaseEngine,
    planet: Planet | None,
) -> tuple[float | None, float | None, float | None, list[str]]:
    """Resolve stellar luminosity, heliocentric distance, and year length.

    The orbital period follows from Kepler's third law
    ``P = 365.25 d × sqrt(a³/M)`` (a in AU, M in solar masses) using the
    resolved distance and the host star's mass.

    Args:
        engine: Engine whose ``find_input`` resolves layer files.
        planet: Target body (may orbit a star or a planet).

    Returns:
        ``(luminosity_sol, distance_au, period_days, warnings)``.
        Luminosity and distance are None together when the data is
        insufficient; callers must then keep coherent Earth-like defaults
        for **both** rather than mixing a resolved luminosity with a default
        distance (a physically incoherent forcing combination).  The period
        is None when the host star's mass is unknown even though luminosity
        and distance resolved.
    """
    warnings: list[str] = []
    if planet is None:
        return None, None, None, warnings

    index = _index_stellar_data(engine)
    if not index.star_ids and not index.orbits:
        # No stellar data at all — silent Earth-like defaults.
        return None, None, None, warnings

    star_id = _walk_to_star(planet.id, index)
    if star_id is None and planet.orbits in index.star_ids:
        # Legacy layout: planet.orbits names the star directly, with no
        # orbit-table entry for the planet itself.
        star_id = planet.orbits

    luminosity: float | None = None
    if star_id is not None:
        luminosity = index.luminosities.get(star_id)
        if luminosity is None:
            warnings.append(
                f"No luminosity for host star '{star_id}' of '{planet.id}'; "
                f"keeping default {DEFAULT_LUMINOSITY_SOL} L_sun"
            )
    else:
        warnings.append(
            f"Could not resolve host star for '{planet.id}'; "
            f"keeping default {DEFAULT_LUMINOSITY_SOL} L_sun"
        )

    distance = _heliocentric_distance_au(planet.id, index)
    if distance is None:
        warnings.append(
            f"No orbital elements for '{planet.id}'; "
            f"keeping default {DEFAULT_ORBITAL_DISTANCE_AU} AU"
        )

    if luminosity is None or distance is None:
        return None, None, None, warnings

    period: float | None = None
    mass = index.masses.get(star_id) if star_id is not None else None
    if mass is not None and mass > 0:
        period = _EARTH_ORBITAL_PERIOD_DAYS * (distance**3 / mass) ** 0.5
    else:
        warnings.append(
            f"No mass for host star '{star_id}' of '{planet.id}'; "
            f"keeping default {_EARTH_ORBITAL_PERIOD_DAYS}-day orbital period"
        )
    return luminosity, distance, period, warnings


def resolve_stellar_temperature(
    engine: BaseEngine,
    planet: Planet | None,
) -> float | None:
    """Resolve the host star's effective temperature (K) for the spectral ice albedo.

    Ice/snow albedo is spectrally dependent (high in the visible, low in the
    near-IR), so the effective ice albedo depends on the host star's spectral
    energy distribution (Shields et al. 2012).

    Resolution order (M2-A0: no silent Sun fallback):

    1. explicit/computed ``temperature`` / ``computed_temperature`` from
       ``stellar.yaml`` / ``stellar_derived.yaml`` (derived wins);
    2. Stefan–Boltzmann from luminosity + radius when both are known
       (``effective_temperature``; typical when the astronomy layer has run).

    Returns None only when neither path resolves — callers must then warn,
    not silently keep the Sun default.

    Args:
        engine: Engine whose ``find_input`` resolves the stellar-derived layer.
        planet: Target body (may orbit a star or a planet).

    Returns:
        Host star effective temperature (K), or None if unresolved.
    """
    if planet is None:
        return None
    index = _index_stellar_data(engine)
    if not index.star_ids and not index.orbits:
        return None
    star_id = _walk_to_star(planet.id, index)
    if star_id is None and planet.orbits in index.star_ids:
        star_id = planet.orbits
    if star_id is None:
        return None
    explicit = index.temperatures.get(star_id)
    if explicit is not None:
        return explicit
    # Stefan–Boltzmann fallback: T = T☉ (L / R²)^¼ in solar units.
    luminosity = index.luminosities.get(star_id)
    radius = index.radii.get(star_id)
    if luminosity is not None and radius is not None and luminosity > 0.0 and radius > 0.0:
        from dreamulator.engine.stellar_physics import effective_temperature

        computed = effective_temperature(luminosity, radius)
        logger.info(
            "Stellar temperature for '%s' derived via Stefan–Boltzmann: "
            "%.1f K (L=%.4g L☉, R=%.4g R☉)",
            star_id,
            computed,
            luminosity,
            radius,
        )
        return computed
    return None


def apply_physical_parameters(
    config: TerrainPipelineConfig,
    planet: Planet | None,
    stellar_luminosity_sol: float | None = None,
    orbital_distance_au: float | None = None,
    orbital_period_days: float | None = None,
    eccentricity: float | None = None,
    stellar_temperature_k: float | None = None,
    perihelion_day: float | None = None,
) -> None:
    """Write resolved physical parameters onto *config* in place.

    None values leave the corresponding config field untouched.
    """
    if stellar_luminosity_sol is not None:
        config.stellar_luminosity_sol = stellar_luminosity_sol
    if stellar_temperature_k is not None:
        config.stellar_temperature_k = stellar_temperature_k
    if orbital_distance_au is not None:
        config.orbital_distance_au = orbital_distance_au
    if orbital_period_days is not None:
        config.orbital_period_days = orbital_period_days
    if eccentricity is not None:
        config.eccentricity = eccentricity
    if perihelion_day is not None:
        config.perihelion_day = perihelion_day
    if planet is None:
        return
    # The `is not None` guards only cover Optional model variants; an explicit
    # 0.0 (e.g. a tidally locked body's axial tilt) must NOT be replaced with
    # an Earth-like fallback.
    if planet.axial_tilt_deg is not None:
        config.axial_tilt_deg = planet.axial_tilt_deg
    if planet.rotation_period_days is not None:
        config.rotation_period_days = planet.rotation_period_days
    config.radius_km = float(planet.radius) * EARTH_RADIUS_KM
    config.gravity_m_s2 = surface_gravity(float(planet.mass), float(planet.radius))
    if planet.atmosphere is not None:
        config.surface_pressure_hpa = planet.atmosphere.surface_pressure_atm * _ONE_ATM_HPA


def resolve_and_apply_physical_parameters(
    engine: BaseEngine,
    config: TerrainPipelineConfig,
    planet: Planet | None = None,
    planet_id: str | None = None,
) -> list[str]:
    """One-call physical-parameter resolution for engines.

    Loads ``planets.yaml`` / ``stellar.yaml`` / ``stellar_derived.yaml``
    through the engine's layer search path and applies luminosity, orbital
    distance, axial tilt, rotation, radius, and atmospheric pressure onto
    *config*.  Satellite bodies resolve against their host star (module
    docstring).

    Args:
        engine: Engine whose ``find_input`` resolves layer files.
        config: Configuration to update in place.
        planet: Pre-loaded planet; looked up via *planet_id* when omitted.
        planet_id: Preferred planet id when *planet* is omitted.

    Returns:
        Warnings suitable for ``EngineResult.warnings``.
    """
    warnings: list[str] = []
    if planet is None:
        planet, planet_warnings = load_planet_for_engine(engine, planet_id)
        warnings.extend(planet_warnings)

    luminosity, distance, period, stellar_warnings = resolve_stellar_forcing(engine, planet)
    warnings.extend(stellar_warnings)

    stellar_temperature_k = resolve_stellar_temperature(engine, planet)
    if stellar_temperature_k is None and planet is not None:
        # M2-A0: the Sun default is a *fallback*, never a silent substitution —
        # a K/M-dwarf world would get a ~1700+ K wrong spectral ice albedo with
        # no trace in the build log.  (Normal builds are unaffected: the
        # astronomy layer's derived temperature or the L+R fallback resolves
        # first; this fires on diagnostic paths that skip the astronomy build.)
        warnings.append(
            f"Stellar temperature unresolved for '{planet.id}'s host star; "
            "spectral ice albedo will use the Sun default 5772 K. Author a "
            "temperature in stellar.yaml or build the astronomy layer."
        )

    eccentricity, _is_satellite, orbital_warnings = resolve_orbital_elements(engine, planet)
    warnings.extend(orbital_warnings)

    perihelion_day, perihelion_warnings = resolve_perihelion_day(engine, planet, period)
    warnings.extend(perihelion_warnings)

    apply_physical_parameters(
        config,
        planet,
        luminosity,
        distance,
        period,
        eccentricity,
        stellar_temperature_k=stellar_temperature_k,
        perihelion_day=perihelion_day,
    )
    return warnings


def _as_float(value: Any) -> float | None:
    """Coerce a raw YAML value to float, or None when absent/non-numeric."""
    if value is None:
        return None
    with suppress(TypeError, ValueError):
        return float(value)
    return None


def check_body_field_consistency(
    bodies: Sequence[Mapping[str, Any]],
    planets: Sequence[Planet],
    *,
    rel_tol: float = 1e-3,
) -> list[str]:
    """Cross-check fields duplicated between stellar.yaml ``bodies`` and planets.yaml.

    planets.yaml is the authoritative source for shared physical fields (the
    engines consume it via ``apply_physical_parameters``); the ``bodies``
    section only supplements narrative and classification.  Divergences beyond
    *rel_tol* are reported so authors reconcile them.

    Args:
        bodies: Raw ``bodies`` entries from stellar.yaml.
        planets: Parsed Planet models from planets.yaml.
        rel_tol: Relative tolerance for the float comparison.

    Returns:
        One warning string per divergent field (empty when consistent).
    """
    warnings: list[str] = []
    planets_by_id = {p.id: p for p in planets}

    def close(a: float, b: float) -> bool:
        return abs(a - b) <= rel_tol * max(abs(a), abs(b), 1e-12)

    for body in bodies:
        body_id = body.get("id")
        if body_id is None:
            continue
        planet = planets_by_id.get(str(body_id))
        if planet is None:
            continue
        pairs = [
            ("mass_earth", _as_float(body.get("mass_earth")), float(planet.mass)),
            ("radius_km", _as_float(body.get("radius_km")), float(planet.radius) * EARTH_RADIUS_KM),
            (
                "rotation_period_days",
                _as_float(body.get("rotation_period_days")),
                float(planet.rotation_period_days),
            ),
            ("axial_tilt_deg", _as_float(body.get("axial_tilt_deg")), float(planet.axial_tilt_deg)),
            ("albedo", _as_float(body.get("albedo")), float(planet.albedo)),
        ]
        for field_name, body_value, planet_value in pairs:
            if body_value is None or close(body_value, planet_value):
                continue
            warnings.append(
                f"body '{body_id}': {field_name} differs between stellar.yaml bodies "
                f"({body_value}) and planets.yaml ({planet_value}); planets.yaml is "
                f"authoritative for engine runs"
            )
    return warnings


def overlay_catalog_atmosphere(catalog: dict[str, Any], planets: Path) -> bool:
    """Atmospheric composition is displayed in the catalog but consumed by climate."""
    values = {planet.id: planet for planet in load_planets(planets)[0]}
    changed = False
    for body in catalog.get("bodies", []):
        planet = values.get(body.get("id"))
        if not planet or planet.atmosphere is None:
            continue
        atmosphere = planet.atmosphere.model_dump(exclude_none=True)
        if body.get("atmosphere") != atmosphere:
            body["atmosphere"] = atmosphere
            changed = True
    return changed


def build_system_catalog(
    engine: BaseEngine,
    computed_stars: Mapping[str, Mapping[str, float]] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """Merge stellar.yaml + planets.yaml into one machine-generated catalog.

    The authored celestial-body data is split across two layer inputs
    (astronomy ``stellar.yaml``: stars / orbits / narrative bodies; geological
    ``planets.yaml``: authoritative physical parameters + atmosphere /
    hydrosphere).  This catalog joins them per body — planets.yaml wins for
    shared fields, divergences are warned via ``check_body_field_consistency``
    — and attaches derived quantities (orbital periods, instellation, solar
    day, tidal-lock state, habitable-zone membership).  Consumers (frontend
    3D viewer, body-encyclopedia UI) read this single derived file instead of
    merging the two inputs themselves.

    Args:
        engine: Engine whose ``find_input`` resolves layer files.
        computed_stars: Optional in-memory stellar parameters from the
            astronomy engine (same shape the astronomy engine passes).

    Returns:
        ``(catalog, warnings)``.  Keys are omitted when the input data cannot
        support them.
    """
    warnings: list[str] = []
    input_data = _read_mapping(engine, "stellar.yaml")
    if input_data is None:
        warnings.append("stellar.yaml not found; system catalog is empty")
        return {}, warnings

    index = _index_stellar_data(engine)
    if computed_stars:
        # Same-build stellar parameters win over the on-disk
        # stellar_derived.yaml: the astronomy engine builds this catalog
        # BEFORE writing that file, so on a rebuild after input changes the
        # disk copy is one build stale (2026-10-06 bug: body instellation
        # came out with the pre-edit luminosity while the star section and
        # HZ used the new one).
        _computed_to_index = {
            "luminosity": index.luminosities,
            "mass": index.masses,
            "radius": index.radii,
            "temperature": index.temperatures,
            "age_gyr": index.ages,
            "ms_lifetime_gyr": index.ms_lifetimes,
            "evolution_progress": index.evolution_progresses,
        }
        for star_id, cs in computed_stars.items():
            index.star_ids.add(star_id)
            for key, table in _computed_to_index.items():
                value = cs.get(key)
                if value is not None:
                    table[star_id] = float(value)

    planets: list[Planet] = []
    planets_path = engine.find_input("planets.yaml")
    if planets_path is not None:
        planets, planet_warnings = load_planets(planets_path)
        warnings.extend(planet_warnings)
    else:
        warnings.append("planets.yaml not found; catalog has no planet-layer bodies")

    raw_bodies: list[dict[str, Any]] = [
        b for b in (input_data.get("bodies") or []) if isinstance(b, dict)
    ]
    warnings.extend(check_body_field_consistency(raw_bodies, planets))

    catalog: dict[str, Any] = {
        "stars": _catalog_stars(input_data, index, computed_stars),
        # Raw orbital elements pass through verbatim so consumers (3D viewer
        # position solving) need no other input; per-body derived periods are
        # in each body's ``orbit`` block.
        "orbits": [o for o in (input_data.get("orbits") or []) if isinstance(o, dict)],
    }
    if (epoch := input_data.get("reference_epoch")) is not None:
        catalog["reference_epoch"] = ReferenceEpoch.model_validate(epoch).model_dump(
            mode="json", exclude_none=True
        )
    entries = _catalog_bodies(input_data, raw_bodies, planets, index, computed_stars)
    warnings.extend(_annotate_satellite_dynamics(entries, index))
    warnings.extend(_annotate_magnetic_fields(entries, index, {p.id: p for p in planets}))
    catalog["bodies"] = entries
    if planets:
        # The target body is the focus planet of this world (frontend 3D viewer
        # highlights it). Its per-body entry in ``bodies`` already carries all
        # derived physics; no role-flattened ``target_parameters`` duplicate.
        catalog["target_body_id"] = planets[0].id
        sky = _catalog_sky(index, planets, computed_stars)
        if sky is not None:
            catalog["sky"] = sky
    if warnings:
        catalog["warnings"] = warnings
    return catalog, warnings


def _catalog_stars(
    input_data: dict[str, Any],
    index: _StellarIndex,
    computed_stars: Mapping[str, Mapping[str, float]] | None,
) -> list[dict[str, Any]]:
    """Star entries: authored identity + resolved/computed physics + HZ."""
    stars_out: list[dict[str, Any]] = []
    for star in input_data.get("stars") or []:
        if not isinstance(star, dict) or star.get("id") is None:
            continue
        star_id = str(star["id"])
        cs = (computed_stars or {}).get(star_id, {})

        entry: dict[str, Any] = {"id": star_id}
        if star.get("name") is not None:
            entry["name"] = star["name"]
        if star.get("spectral_class") is not None:
            entry["spectral_class"] = str(star["spectral_class"])
        if star.get("luminosity_class") is not None:
            entry["luminosity_class"] = str(star["luminosity_class"])
        if star.get("position") is not None:
            entry["position"] = star["position"]

        luminosity = cs.get("luminosity")
        if luminosity is None:
            luminosity = index.luminosities.get(star_id)
        mass = cs.get("mass")
        if mass is None:
            mass = index.masses.get(star_id)
        temperature = cs.get("temperature")
        if temperature is None:
            temperature = index.temperatures.get(star_id)
        radius = cs.get("radius")
        if radius is None:
            radius = index.radii.get(star_id)
        age = cs.get("age_gyr")
        if age is None:
            age = index.ages.get(star_id)
        lifetime = cs.get("ms_lifetime_gyr")
        if lifetime is None:
            lifetime = index.ms_lifetimes.get(star_id)
        if lifetime is None and mass is not None and mass > 0:
            lifetime = main_sequence_lifetime(mass)
        progress = cs.get("evolution_progress")
        if progress is None:
            progress = index.evolution_progresses.get(star_id)
        if progress is None and lifetime and age is not None and lifetime > 0:
            progress = min(age / lifetime, 1.0)

        if luminosity is not None:
            entry["luminosity_sol"] = round(luminosity, 6)
        if mass is not None:
            entry["mass_sol"] = round(mass, 6)
        if radius is not None:
            entry["radius_sol"] = round(radius, 6)
        if temperature is not None:
            entry["temperature_k"] = round(temperature, 1)
        if age is not None:
            entry["age_gyr"] = round(age, 3)
        if lifetime is not None:
            entry["ms_lifetime_gyr"] = round(lifetime, 4)
        if progress is not None:
            entry["evolution_progress"] = round(progress, 4)
        if luminosity is not None and temperature is not None:
            entry["habitable_zone"] = habitable_zone_boundaries(luminosity, temperature)
            entry["habitable_zone_center_au"] = habitable_zone_center(luminosity, temperature)
        stars_out.append(entry)
    return stars_out


def _catalog_bodies(
    input_data: dict[str, Any],
    raw_bodies: list[dict[str, Any]],
    planets: Sequence[Planet],
    index: _StellarIndex,
    computed_stars: Mapping[str, Mapping[str, float]] | None,
) -> list[dict[str, Any]]:
    """One merged entry per body (union of stellar bodies and planets.yaml)."""
    bodies_by_id: dict[str, dict[str, Any]] = {}
    for body in raw_bodies:
        if body.get("id") is not None:
            bodies_by_id[str(body["id"])] = body
    planets_by_id = {p.id: p for p in planets}

    all_ids = list(bodies_by_id)
    all_ids.extend(pid for pid in planets_by_id if pid not in bodies_by_id)

    star_masses: dict[str, float] = dict(index.masses)
    for star_id, cs in (computed_stars or {}).items():
        if cs.get("mass") is not None:
            star_masses[star_id] = cs["mass"]

    # planets.yaml is authoritative for masses/radii; bodies entries are
    # cross-checked against it (check_body_field_consistency), so backfill
    # bodies that only exist in planets.yaml (e.g. earth's planet_earth) —
    # otherwise satellites of such parents miss their Hill/stability and
    # tidal derived quantities.  Radius is R⊕ in planets.yaml → km here.
    for p in planets:
        index.body_masses[p.id] = float(p.mass)
        index.body_radii[p.id] = float(p.radius) * EARTH_RADIUS_KM
        if p.axial_tilt_deg is not None:
            index.body_tilt[p.id] = float(p.axial_tilt_deg)

    entries: list[dict[str, Any]] = []
    for body_id in all_ids:
        entries.append(
            _catalog_body_entry(
                body_id,
                bodies_by_id.get(body_id),
                planets_by_id.get(body_id),
                index,
                star_masses,
            )
        )
    return entries


def _orbit_a_km(elements: dict[str, Any] | None) -> float:
    """Semi-major axis in km from a raw orbit mapping (``inf`` when absent)."""
    a_au = _as_float((elements or {}).get("semi_major_axis_au"))
    return a_au * AU_KM if a_au is not None else float("inf")


def _annotate_satellite_dynamics(
    entries: list[dict[str, Any]],
    index: _StellarIndex,
) -> list[str]:
    """Sibling separations, spin-axis azimuth convention, stability warnings.

    Mutates ``entries`` in place: adjacent-satellite mutual-Hill separations
    land on each satellite's ``derived`` block. For parents without an explicit
    pole, the fallback convention uses the prograde satellite
    whose inclination is closest to the parent's ``axial_tilt_deg`` — both
    measured against the heliocentric ecliptic, the ``stellar.yaml`` reference
    plane — defines the equatorial plane, so its ascending node Ω fixes the
    pole azimuth.  The prograde orbital-normal vector
    ``n = (sin i sin Ω, −sin i cos Ω, cos i)`` projects onto the ecliptic at
    longitude ``Ω − 90°`` (its component along −y for Ω=0), so
    ``spin_axis_ecliptic_longitude_deg = (Ω − 90) % 360``.

    Returns catalog warnings (stability lines, sibling spacing, missing
    equatorial reference); these join ``EngineResult.warnings`` verbatim.
    """
    warnings: list[str] = []
    entries_by_id = {e["id"]: e for e in entries}

    satellites_by_parent: dict[str, list[str]] = {}
    for entry in entries:
        if entry.get("body_type") != "natural_satellite":
            continue
        parent_id = entry.get("parent_id")
        if parent_id is not None and parent_id in index.body_masses:
            satellites_by_parent.setdefault(str(parent_id), []).append(str(entry["id"]))

    for parent_id, sat_ids in satellites_by_parent.items():
        parent = entries_by_id.get(parent_id, {})
        m_primary = index.body_masses[parent_id]

        # Adjacent pairs in semi-major axis → mutual-Hill separation.
        ordered = sorted(sat_ids, key=lambda sid: _orbit_a_km(index.orbits.get(sid)))
        for inner, outer in zip(ordered, ordered[1:], strict=False):
            m_inner = index.body_masses.get(inner)
            m_outer = index.body_masses.get(outer)
            a_inner = _orbit_a_km(index.orbits.get(inner))
            a_outer = _orbit_a_km(index.orbits.get(outer))
            if m_inner is None or m_outer is None or a_inner == a_outer:
                continue
            sep = mutual_hill_separation(a_inner, a_outer, m_inner, m_outer, m_primary)
            inner_derived = entries_by_id[inner].setdefault("derived", {})
            inner_derived["mutual_hill_separation_to_outer"] = round(sep, 2)
            outer_derived = entries_by_id[outer].setdefault("derived", {})
            outer_derived["mutual_hill_separation_to_inner"] = round(sep, 2)
            if sep < SAFE_SEPARATION_MUTUAL_HILL:
                warnings.append(
                    f"satellites '{inner}'/'{outer}': mutual Hill separation {sep:.1f} < "
                    f"{SAFE_SEPARATION_MUTUAL_HILL:.0f} — safe for resonantly locked pairs only "
                    "(Gladman 1993; certified configurations may be exempt)"
                )

        tilt = index.body_tilt.get(parent_id)
        if tilt is None:
            continue
        derived = parent.get("derived", {})
        if "spin_axis_ecliptic_longitude_deg" not in derived:
            ref = _equatorial_reference(parent_id, index)
            if ref is not None:
                ref_sid, node = ref
                derived = parent.setdefault("derived", {})
                derived["equatorial_reference_satellite"] = ref_sid
                derived["spin_axis_ecliptic_longitude_deg"] = round((node - 90.0) % 360.0, 2)
            else:
                warnings.append(
                    f"planet '{parent_id}': no prograde satellite within "
                    f"{_EQUATORIAL_TOLERANCE_DEG:.0f}° of axial tilt {tilt:.1f}°; spin-axis "
                    "azimuth not derivable (equatorial-orbit convention)"
                )

        # Planetary spin-axis precession (needs the parent's authored j2 + C/MR²
        # and the full satellite list, so it lives here rather than in the
        # per-body entry).  Murray & Dermott §5.9, stellar torque omitted.
        p_dyn = index.body_dynamics.get(parent_id, {})
        if "j2" in p_dyn and "c_over_mr2" in p_dyn:
            spin_period = _as_float((parent.get("physical") or {}).get("rotation_period_days"))
            if spin_period is not None:
                sat_list: list[tuple[float, float]] = []
                for sid in sat_ids:
                    m_s = index.body_masses.get(sid)
                    # The spin-precession term needs each satellite's orbital
                    # period; resolve it via Kepler against the parent mass.
                    if m_s is None:
                        continue
                    a_s_au = _as_float((index.orbits.get(sid) or {}).get("semi_major_axis_au"))
                    if a_s_au is None:
                        continue
                    m_primary_sol = index.body_masses[parent_id] * EARTH_MASS_SOL
                    p_days = kepler_orbital_period(a_s_au, m_primary_sol)
                    sat_list.append((m_s, p_days))
                if sat_list:
                    _tilt = _as_float((parent.get("physical") or {}).get("axial_tilt_deg"))
                    if _tilt is not None:
                        _prec = spin_precession_period_yr(
                            p_dyn["j2"],
                            p_dyn["c_over_mr2"],
                            spin_period,
                            _tilt,
                            index.body_masses[parent_id],
                            sat_list,
                        )
                        if math.isfinite(_prec):
                            parent.setdefault("derived", {})["spin_precession_period_yr"] = round(
                                _prec, 1
                            )

    # Stability-line warnings for every satellite carrying an a/R_H ratio.
    for entry in entries:
        if entry.get("body_type") != "natural_satellite":
            continue
        derived = entry.get("derived") or {}
        ratio = derived.get("a_rh_ratio")
        if not isinstance(ratio, float):
            continue
        sid = str(entry["id"])
        if derived.get("prograde", True):
            limit, safety = PROGRADE_STABILITY_LIMIT_RH, PROGRADE_SAFETY_LINE_RH
        else:
            limit, safety = RETROGRADE_STABILITY_LIMIT_RH, RETROGRADE_SAFETY_LINE_RH
        if ratio > limit:
            warnings.append(
                f"satellite '{sid}': a/R_H = {ratio:.3f} exceeds the formal stability limit "
                f"{limit} r_H (Domingos et al. 2006)"
            )
        elif ratio > safety:
            warnings.append(
                f"satellite '{sid}': a/R_H = {ratio:.3f} beyond the engineering safety line "
                f"{safety} r_H (resonantly locked or certified configurations may be exempt)"
            )
    return warnings


def _annotate_magnetic_fields(
    entries: list[dict[str, Any]],
    index: _StellarIndex,
    planets_by_id: dict[str, Planet],
) -> list[str]:
    """Gas-giant dynamo estimates, authored-value consistency, satellite field.

    Mutates ``entries`` in place (same contract as ``_annotate_satellite_dynamics``):
    fast-rotating gas giants with mass/radius gain ``derived.magnetic_field_estimate_ut``
    (Christensen et al. 2009 energy-flux scaling, Jupiter-anchored; pure functions in
    ``engine/planet_dynamo.py``) and ``derived.magnetic_dipole_moment_am2`` (computed
    from the authored field when one exists, else from the estimate); satellites of a
    magnetized planet gain ``derived.parent_magnetic_field_at_orbit_ut`` (dipole r^-3
    falloff). Authored values stay authoritative — a deviation beyond the engine
    consistency threshold only warns (same epistemic pattern as the star
    mass–luminosity check). The gas-giant gate uses planets.yaml ``planet_type``
    (composition semantics); catalog ``body_type`` is orbital (planet vs satellite)
    and is only used as a fallback for raw stellar.yaml-only bodies.
    """
    warnings: list[str] = []
    by_id = {str(e["id"]): e for e in entries}
    # Maximum sidereal rotation period (days) still safely inside the scaling's
    # rapidly-rotating (saturated, dipole-dominated) regime; real gas giants
    # stay far below it. Same threshold intent as astronomy.py's _CONSISTENCY_THRESHOLD.
    fast_rotator_max_days = 3.0
    consistency_threshold = 0.20
    for entry in entries:
        planet = planets_by_id.get(str(entry["id"]))
        is_gas_giant = (planet is not None and planet.planet_type == PlanetType.GAS_GIANT) or str(
            entry.get("body_type")
        ) == "gas_giant"
        if not is_gas_giant:
            continue
        physical = entry.get("physical") or {}
        mass_earth = _as_float(physical.get("mass_earth"))
        radius_km = _as_float(physical.get("radius_km"))
        rotation = _as_float(physical.get("rotation_period_days"))
        if mass_earth is None or radius_km is None or rotation is None:
            continue
        if rotation > fast_rotator_max_days:
            continue
        star_id = _walk_to_star(str(entry["id"]), index)
        age_gyr = index.ages.get(star_id) if star_id is not None else None
        if age_gyr is None:
            continue
        estimate_ut = estimate_magnetic_field_ut(
            mass_earth,
            radius_km,
            age_gyr,
            luminosity_w=_as_float(physical.get("intrinsic_luminosity_w")),
        )
        authored_ut = _as_float(entry.get("magnetic_field_strength_ut"))
        effective_ut = authored_ut if authored_ut is not None else estimate_ut
        derived = entry.setdefault("derived", {})
        derived["magnetic_field_estimate_ut"] = round(estimate_ut, 1)
        derived["magnetic_dipole_moment_am2"] = float(
            f"{dipole_moment_am2(effective_ut, radius_km):.6g}"
        )
        if authored_ut is not None:
            deviation = abs(authored_ut - estimate_ut) / estimate_ut
            if deviation > consistency_threshold:
                warnings.append(
                    f"Planet '{entry['id']}': dynamo-scaling estimate = {estimate_ut:.0f} uT "
                    f"but planets.yaml authored {authored_ut:.0f} uT "
                    f"(deviation {deviation:.1%}). Using the authored value as override."
                )
    for entry in entries:
        if str(entry.get("body_type")) != "natural_satellite":
            continue
        parent = by_id.get(str(entry.get("parent_id")))
        if parent is None:
            continue
        field_ut = _as_float(parent.get("magnetic_field_strength_ut"))
        if field_ut is None:
            field_ut = _as_float((parent.get("derived") or {}).get("magnetic_field_estimate_ut"))
        parent_radius_km = _as_float((parent.get("physical") or {}).get("radius_km"))
        a_au = _as_float((entry.get("orbit") or {}).get("semi_major_axis_au"))
        if field_ut is None or parent_radius_km is None or a_au is None:
            continue
        entry.setdefault("derived", {})["parent_magnetic_field_at_orbit_ut"] = round(
            dipole_field_at_distance_ut(field_ut, parent_radius_km, a_au * AU_KM), 4
        )
    return warnings


def _catalog_body_entry(
    body_id: str,
    raw: dict[str, Any] | None,
    planet: Planet | None,
    index: _StellarIndex,
    star_masses: dict[str, float],
) -> dict[str, Any]:
    """Merge one body's authored data and attach derived orbital quantities."""
    raw = raw or {}
    entry: dict[str, Any] = {"id": body_id}

    name = raw.get("name")
    if name is None and planet is not None:
        name = planet.name
    if name is not None:
        entry["name"] = name
    body_type = raw.get("body_type")
    if body_type is None and planet is not None:
        body_type = str(planet.planet_type)
    if body_type is not None:
        entry["body_type"] = str(body_type)
    entry["in_planets_yaml"] = planet is not None

    # ---- Orbit (elements from stellar.yaml; period via Kepler) ----
    orbit_raw = index.orbits.get(body_id)
    parent_id: str | None = None
    if orbit_raw is not None and orbit_raw.get("parent_id") is not None:
        parent_id = str(orbit_raw["parent_id"])
        entry["parent_id"] = parent_id

    orbit: dict[str, Any] = {}
    a_au = _as_float(orbit_raw.get("semi_major_axis_au")) if orbit_raw else None
    ecc = _as_float(orbit_raw.get("eccentricity")) if orbit_raw else None
    inc = _as_float(orbit_raw.get("inclination_deg")) if orbit_raw else None
    if a_au is not None:
        orbit["semi_major_axis_au"] = round(a_au, 6)
    if ecc is not None:
        orbit["eccentricity"] = round(ecc, 6)
    if inc is not None:
        orbit["inclination_deg"] = round(inc, 2)

    parent_mass_sol: float | None = None
    if parent_id is not None:
        if parent_id in star_masses:
            parent_mass_sol = star_masses[parent_id]
        elif parent_id in index.body_masses:
            parent_mass_sol = index.body_masses[parent_id] * EARTH_MASS_SOL
    orbital_period: float | None = None
    if a_au is not None and parent_mass_sol is not None and parent_mass_sol > 0:
        # Two-body period uses the SUM of masses: negligible for ordinary moons
        # (m_sat/m_parent ~ 1e-3) but material for binary companions (~0.3).
        self_mass_earth = (
            float(planet.mass) if planet is not None else _as_float(raw.get("mass_earth"))
        )
        total_mass_sol = parent_mass_sol
        if self_mass_earth is not None:
            total_mass_sol += self_mass_earth * EARTH_MASS_SOL
        orbital_period = kepler_orbital_period(a_au, total_mass_sol)
        orbit["period_days"] = round(orbital_period, 4)
    if orbit:
        entry["orbit"] = orbit

    # ---- Physical parameters (planets.yaml authoritative; bodies fallback) ----
    mass_earth = float(planet.mass) if planet is not None else _as_float(raw.get("mass_earth"))
    radius_km = (
        float(planet.radius) * EARTH_RADIUS_KM
        if planet is not None
        else _as_float(raw.get("radius_km"))
    )
    rotation = (
        float(planet.rotation_period_days)
        if planet is not None
        else _as_float(raw.get("rotation_period_days"))
    )
    tilt = (
        float(planet.axial_tilt_deg) if planet is not None else _as_float(raw.get("axial_tilt_deg"))
    )
    albedo = float(planet.albedo) if planet is not None else _as_float(raw.get("albedo"))

    physical: dict[str, Any] = {}
    if mass_earth is not None:
        # 有效数字（.6g），保留极小质量（如 1.8e-9 M⊕）不被四舍五入为 0
        physical["mass_earth"] = float(f"{mass_earth:.6g}")
    if radius_km is not None:
        physical["radius_km"] = round(radius_km, 1)
        physical["radius_earth"] = round(radius_km / EARTH_RADIUS_KM, 4)
    if mass_earth is not None and radius_km is not None and radius_km > 0:
        radius_earth = radius_km / EARTH_RADIUS_KM
        physical["gravity_m_s2"] = round(surface_gravity(mass_earth, radius_earth), 3)
    if rotation is not None:
        physical["rotation_period_days"] = round(rotation, 4)
    if tilt is not None:
        physical["axial_tilt_deg"] = round(tilt, 2)
    if albedo is not None:
        physical["albedo"] = round(albedo, 4)
    if planet is not None and planet.intrinsic_luminosity_w is not None:
        physical["intrinsic_luminosity_w"] = float(f"{planet.intrinsic_luminosity_w:.6g}")
    if physical:
        entry["physical"] = physical

    # ---- Layered subsystems and narrative (only where authored) ----
    if planet is not None:
        if planet.atmosphere is not None:
            entry["atmosphere"] = planet.atmosphere.model_dump(exclude_none=True)
        if planet.hydrosphere is not None:
            entry["hydrosphere"] = planet.hydrosphere.model_dump(exclude_none=True)
        if planet.lithosphere is not None:
            entry["lithosphere"] = planet.lithosphere.model_dump(exclude_none=True)
        if planet.magnetic_field_strength is not None:
            entry["magnetic_field_strength_ut"] = planet.magnetic_field_strength
    if raw.get("description") is not None:
        entry["description"] = raw["description"]

    # ---- Derived: lock state, instellation, solar day, HZ membership ----
    derived: dict[str, Any] = {}
    for angle_key in ("spin_axis_ecliptic_longitude_deg", "prime_meridian_phase_at_epoch_deg"):
        value = _as_float(raw.get(angle_key))
        if value is not None:
            derived[angle_key] = value
    if rotation is not None and orbital_period is not None and orbital_period > 0:
        derived["tidally_locked"] = abs(rotation - orbital_period) <= 0.02 * orbital_period

    helio_distance = _heliocentric_distance_au(body_id, index)
    star_id = _walk_to_star(body_id, index)
    luminosity: float | None = None
    if star_id is not None:
        luminosity = index.luminosities.get(star_id)
    if helio_distance is not None and luminosity is not None:
        derived["instellation_w_m2"] = round(instellation(luminosity, helio_distance), 2)
        derived["instellation_earth_ratio"] = round(
            instellation_earth_units(luminosity, helio_distance), 4
        )
        if albedo is not None:
            derived["equilibrium_temperature_k"] = round(
                equilibrium_temperature(luminosity, helio_distance, albedo), 1
            )
    star_mass = star_masses.get(star_id) if star_id is not None else None
    year: float | None = None
    if helio_distance is not None and star_mass is not None and star_mass > 0:
        year = kepler_orbital_period(helio_distance, star_mass)
    if rotation is not None and year is not None:
        solar_day = solar_day_days(rotation, year)
        derived["solar_day_days"] = round(solar_day, 4) if solar_day is not None else None
        if solar_day is not None:
            derived["days_per_year"] = round(year / solar_day, 2)
    # Calendar facts (season length / polar circle): the "year" is the
    # heliocentric period, so a tidally-locked satellite's seasons follow its
    # parent planet's orbit. These make system_catalog the complete single
    # source for entity-addressed facts (guard/facts.py).
    if year is not None:
        derived["season_length_days"] = round(year / 4.0, 2)  # mean, circular orbit
        if tilt is not None:
            derived["polar_circle_latitude_deg"] = round(polar_circle_latitude_deg(tilt), 2)
            if tilt > 0:
                derived["polar_day_at_pole_days"] = round(year / 2.0, 2)
    temperature = index.temperatures.get(star_id) if star_id is not None else None
    if luminosity is not None and temperature is not None and helio_distance is not None:
        hz = habitable_zone_boundaries(luminosity, temperature)
        derived["in_conservative_habitable_zone"] = bool(
            hz["runaway_greenhouse_au"] <= helio_distance <= hz["max_greenhouse_au"]
        )
    # ---- Tidal range (satellites only): the resonant equilibrium tide ----
    # The ~44 m tidal range of the demo moon, engine-computed here so the
    # ecology / geography / climate_zones / civilization docs render it from
    # `entities.<id>.tidal_range_m` instead of hardcoding it (tech debt 19).
    _ocean_depth_m = (
        float(planet.hydrosphere.ocean_depth_km) * 1000.0
        if planet is not None and planet.hydrosphere is not None
        else None
    )
    if (
        str(body_type) == "natural_satellite"
        and parent_id is not None
        and parent_id in index.body_masses
        and mass_earth is not None
        and radius_km is not None
        and a_au is not None
        and ecc is not None
        and orbital_period is not None
        and "gravity_m_s2" in physical
        and _ocean_depth_m is not None
    ):
        from dreamulator.engine.tidal_physics import (
            AU_M,
            EARTH_MASS_KG,
            LOVE_NUMBER_H2,
            LOVE_NUMBER_K2,
            resonant_tidal_range_m,
        )

        _love = index.body_dynamics.get(body_id, {})
        _range_m = resonant_tidal_range_m(
            mass_primary_kg=float(index.body_masses[parent_id]) * EARTH_MASS_KG,
            mass_satellite_kg=float(mass_earth) * EARTH_MASS_KG,
            radius_m=float(radius_km) * 1000.0,
            semi_major_axis_m=float(a_au) * AU_M,
            eccentricity=float(ecc),
            gravity_m_s2=float(physical["gravity_m_s2"]),
            ocean_depth_m=_ocean_depth_m,
            tidal_period_h=float(orbital_period) * 24.0,
            k2=_love.get("love_k2", LOVE_NUMBER_K2),
            h2=_love.get("love_h2", LOVE_NUMBER_H2),
        )
        derived["tidal_range_m"] = round(_range_m, 1)

    # ---- Satellite-system dynamics (Hill geometry, synchronous orbit) ----
    # Quantities from engine/satellite_dynamics.py (the REBOUND-adjudication
    # module).  Zero-parameter geometry is unconditional; the k2/Q-, J2- and
    # C/MR²-dependent rates appear only when those inputs are authored on the
    # stellar.yaml bodies (single-sourced; see OrbitingBody.j2/k2_over_q/
    # c_over_mr2).
    a_km = a_au * AU_KM if a_au is not None else None
    own_hill_km: float | None = None
    if a_km is not None and mass_earth is not None and parent_mass_sol is not None:
        # The perturber is whatever the body orbits: the star for planets,
        # the planet for satellites — both are ``parent`` here.  Near-
        # periapsis Hill sphere (conservative) when the orbit carries an e.
        own_hill_km = hill_radius_km(a_km, mass_earth, parent_mass_sol, ecc or 0.0)
        derived["hill_radius_km"] = round(own_hill_km, 1)
    if rotation is not None and mass_earth is not None:
        _r_sync_km = synchronous_orbit_radius_km(mass_earth, rotation)
        derived["synchronous_orbit_radius_km"] = round(_r_sync_km, 1)
        if own_hill_km is not None and own_hill_km > 0:
            derived["synchronous_over_hill"] = round(_r_sync_km / own_hill_km, 2)
    if str(body_type) == "natural_satellite" and parent_id is not None and a_km is not None:
        # Stability metric a/R_H(parent) against the Domingos et al. (2006)
        # limits and the REBOUND-validated engineering safety lines.
        derived["prograde"] = bool(inc is None or inc < 90.0)
        _parent_mass_earth = index.body_masses.get(parent_id)
        _parent_a_au = _as_float((index.orbits.get(parent_id) or {}).get("semi_major_axis_au"))
        if _parent_mass_earth is not None and _parent_a_au is not None and star_mass is not None:
            _parent_ecc = _as_float((index.orbits.get(parent_id) or {}).get("eccentricity"))
            _parent_hill_km = hill_radius_km(
                _parent_a_au * AU_KM,
                _parent_mass_earth,
                star_mass,
                _parent_ecc or 0.0,
            )
            derived["a_rh_ratio"] = round(a_km / _parent_hill_km, 3)

    # ---- Constant-Q tidal evolution + J2 secular rates (authored params) ----
    _parent_dyn = index.body_dynamics.get(parent_id, {}) if parent_id else {}
    _self_dyn = index.body_dynamics.get(body_id, {})
    _parent_r_km = index.body_radii.get(parent_id) if parent_id else None
    if (
        str(body_type) == "natural_satellite"
        and parent_id is not None
        and a_km is not None
        and mass_earth is not None
        and orbital_period is not None
        and _parent_r_km is not None
    ):
        _m_primary = index.body_masses.get(parent_id)
        if _m_primary is not None:
            if "k2_over_q" in _parent_dyn:
                _mig = tidal_migration_rate_m_yr(
                    _parent_dyn["k2_over_q"],
                    mass_earth,
                    _m_primary,
                    _parent_r_km,
                    a_km,
                    orbital_period,
                )
                derived["tidal_migration_rate_m_yr"] = round(_mig, 8)
            if "k2_over_q" in _parent_dyn and "k2_over_q" in _self_dyn and radius_km is not None:
                _tau_e = tidal_e_damping_timescale_yr(
                    _parent_dyn["k2_over_q"],
                    _self_dyn["k2_over_q"],
                    mass_earth,
                    _m_primary,
                    _parent_r_km,
                    radius_km,
                    a_km,
                    orbital_period,
                )
                if math.isfinite(_tau_e):
                    derived["tidal_e_damping_timescale_yr"] = round(_tau_e, 1)
            if "j2" in _parent_dyn:
                _j2_period = j2_apsidal_precession_period_yr(
                    _parent_dyn["j2"],
                    _parent_r_km,
                    a_km,
                    orbital_period,
                    e=ecc or 0.0,
                    i_eq_deg=0.0 if inc is None or inc < 90.0 else 180.0,
                )
                derived["j2_apsidal_precession_period_yr"] = round(_j2_period, 1)
    if (
        str(body_type) != "natural_satellite"
        and "j2" in _self_dyn
        and radius_km is not None
        and helio_distance is not None
        and mass_earth is not None
        and star_mass is not None
    ):
        _r_l = laplace_radius_km(
            _self_dyn["j2"],
            radius_km,
            helio_distance * AU_KM,
            mass_earth,
            star_mass,
        )
        derived["laplace_radius_km"] = round(_r_l, 1)
    if derived:
        entry["derived"] = derived
    return entry


def _sky_observation(
    sky: Any,
    radius_km: float,
    albedo: float,
    observer_distance_au: float,
    m_star: float,
    star_flux_w_m2: float,
    star_body_distance_au: float,
    star_observer_distance_au: float,
    phase_angle_rad: float = 0.0,
) -> tuple[float, float, float]:
    """One-body sky observation: ``(angular_diameter_deg, apparent_magnitude, illuminance_w_m2)``.

    Assumes a Lambert reflected-body at full phase (``phase_angle_rad=0``) unless
    overridden.  The ``(D★/a)²`` distance-ratio term in the magnitude uses the
    body's own heliocentric distance (``star_body_distance_au``) against the
    observer's (``star_observer_distance_au``).
    """
    distance_km = observer_distance_au * sky.AU_KM
    angular = sky.angular_size(radius_km, distance_km)
    p = sky.geometric_albedo_from_bond(albedo)
    magnitude = sky.reflected_apparent_magnitude(
        star_magnitude=m_star,
        geometric_albedo=p,
        radius_km=radius_km,
        observer_distance_km=distance_km,
        star_body_distance_au=star_body_distance_au,
        star_observer_distance_au=star_observer_distance_au,
        phase_angle_rad=phase_angle_rad,
    )
    illuminance = sky.reflected_illuminance_w_m2(
        star_flux_w_m2=star_flux_w_m2,
        geometric_albedo=p,
        radius_km=radius_km,
        observer_distance_km=distance_km,
        phase_angle_rad=phase_angle_rad,
    )
    return angular, magnitude, illuminance


def _catalog_sky(
    index: _StellarIndex,
    planets: Sequence[Planet],
    computed_stars: Mapping[str, Mapping[str, float]] | None,
) -> dict[str, Any] | None:
    """Compute the sky view from the target body (``planets[0]``) for the doc templates.

    A ``sky`` catalog section holds each body's angular diameter, apparent
    magnitude, and full-phase illuminance *as seen from the target body*, plus
    the eclipse season and stellar parallax.  Document templates render these
    via ``{{ sky.<body_id>... }}`` so their headline numbers never drift from
    the derived data (方案 A — sky_phenomena.md / orbital_dynamics.md).
    Returns ``None`` when the observer's orbital chain cannot be resolved
    (no sky view to describe).
    """
    from dreamulator.engine import sky_geometry as sky

    if not planets:
        return None
    observer_id = planets[0].id

    obs_orbit = index.orbits.get(observer_id)
    if obs_orbit is None:
        return None
    a_obs_au = _as_float(obs_orbit.get("semi_major_axis_au"))
    obs_inclination_deg = _as_float(obs_orbit.get("inclination_deg"))
    parent_id = str(obs_orbit.get("parent_id")) if obs_orbit.get("parent_id") is not None else None
    if a_obs_au is None or parent_id is None:
        return None

    parent_orbit = index.orbits.get(parent_id)
    a_parent_au = _as_float(parent_orbit.get("semi_major_axis_au")) if parent_orbit else None
    if a_parent_au is None:
        return None

    star_id = _walk_to_star(observer_id, index)
    if star_id is None:
        return None

    star_lum = index.luminosities.get(star_id)
    star_radius_sol = index.radii.get(star_id)
    if computed_stars and star_id in computed_stars:
        cs = computed_stars[star_id]
        if cs.get("luminosity") is not None:
            star_lum = cs["luminosity"]
        if cs.get("radius") is not None:
            star_radius_sol = cs["radius"]
    if star_lum is None or star_radius_sol is None:
        return None

    # The observer's heliocentric distance is (to within the moon/planet ratio
    # error analysed in the module docstring) its host planet's distance.
    star_distance_au = a_parent_au
    star_distance_km = star_distance_au * sky.AU_KM
    star_radius_km = star_radius_sol * sky.SOLAR_RADIUS_KM
    m_star = sky.stellar_apparent_magnitude(star_lum, star_distance_au)
    star_flux_w_m2 = instellation(star_lum, star_distance_au)

    planets_by_id = {p.id: p for p in planets}
    bodies: dict[str, Any] = {}

    # The star itself: angular size + apparent magnitude from the observer.
    bodies[star_id] = {
        "radius_km": round(star_radius_km, 0),
        "distance_km": round(star_distance_km, 0),
        "angular_diameter_deg": round(sky.angular_size(star_radius_km, star_distance_km), 2),
        "apparent_magnitude": round(m_star, 2),
    }

    # The host planet (observer's parent): constant distance a_obs, full phase.
    parent = planets_by_id.get(parent_id)
    if parent is not None:
        angular, magnitude, illuminance = _sky_observation(
            sky,
            float(parent.radius) * EARTH_RADIUS_KM,
            float(parent.albedo),
            a_obs_au,
            m_star,
            star_flux_w_m2,
            star_body_distance_au=star_distance_au,
            star_observer_distance_au=star_distance_au,
        )
        bodies[parent_id] = {
            "distance_km": round(a_obs_au * sky.AU_KM, 0),
            "angular_diameter_deg": round(angular, 2),
            "apparent_magnitude_full": round(magnitude, 2),
            "illuminance_full_w_m2": round(illuminance, 2),
        }

    # Sibling satellites (same parent), their descendants (moons of moons, e.g.
    # binary companions), and heliocentric planets.
    for planet in planets:
        bid = planet.id
        if bid in (observer_id, parent_id) or bid == star_id:
            continue
        orbit = index.orbits.get(bid)
        if orbit is None:
            continue
        a_b_au = _as_float(orbit.get("semi_major_axis_au"))
        if a_b_au is None:
            continue
        b_parent = str(orbit.get("parent_id")) if orbit.get("parent_id") is not None else None
        radius_km = float(planet.radius) * EARTH_RADIUS_KM
        albedo = float(planet.albedo)

        # Hierarchical descent: a moon of a sibling satellite shares that
        # satellite's geocentric distance to within its mutual-orbit radius
        # (its own ``a`` is the mutual separation, orders of magnitude
        # smaller).  Walk the parent chain up to the ancestor that is a
        # direct child of the observer's host and adopt the ancestor's ``a``
        # as the effective geocentric distance.
        sibling = b_parent == parent_id
        a_eff_au = a_b_au
        if not sibling and b_parent is not None and b_parent != star_id:
            cur: str | None = b_parent
            seen: set[str] = {bid}
            while cur is not None and cur not in seen:
                seen.add(cur)
                anc = index.orbits.get(cur)
                if anc is None:
                    break
                anc_parent = str(anc["parent_id"]) if anc.get("parent_id") is not None else None
                if anc_parent == parent_id:
                    anc_a = _as_float(anc.get("semi_major_axis_au"))
                    if anc_a is not None:
                        sibling = True
                        a_eff_au = anc_a
                    break
                cur = anc_parent

        if sibling:
            # Sibling satellite: distance ranges [|a_b − a_obs|, a_b + a_obs].
            d_near_au = abs(a_eff_au - a_obs_au)
            d_far_au = a_eff_au + a_obs_au
            ang_near, magnitude, _ = _sky_observation(
                sky,
                radius_km,
                albedo,
                d_near_au,
                m_star,
                star_flux_w_m2,
                star_body_distance_au=star_distance_au,
                star_observer_distance_au=star_distance_au,
            )
            ang_far = sky.angular_size(radius_km, d_far_au * sky.AU_KM)
            bodies[bid] = {
                "distance_km_near": round(d_near_au * sky.AU_KM, 0),
                "distance_km_far": round(d_far_au * sky.AU_KM, 0),
                "angular_diameter_deg_near": round(ang_near, 2),
                "angular_diameter_deg_far": round(ang_far, 2),
                "apparent_magnitude_full": round(magnitude, 2),
            }
        elif b_parent == star_id:
            # Heliocentric planet: closest approach = |a_b − a_parent| (opposition
            # for outer planets, inferior conjunction for inner).  Inner planets
            # are brightest at greatest elongation (phase ≈ elongation); outer at
            # opposition (phase ≈ 0).
            if a_b_au > a_parent_au:
                d_near_au = a_b_au - a_parent_au
                angular, magnitude, _ = _sky_observation(
                    sky,
                    radius_km,
                    albedo,
                    d_near_au,
                    m_star,
                    star_flux_w_m2,
                    star_body_distance_au=a_b_au,
                    star_observer_distance_au=star_distance_au,
                )
                bodies[bid] = {
                    "distance_au_opposition": round(d_near_au, 3),
                    "angular_diameter_arcmin": round(angular * 60.0, 1),
                    "apparent_magnitude_opposition": round(magnitude, 1),
                }
            else:
                elongation_rad = math.asin(a_b_au / a_parent_au)
                d_elong_au = math.sqrt(a_parent_au**2 - a_b_au**2)
                angular, magnitude, _ = _sky_observation(
                    sky,
                    radius_km,
                    albedo,
                    d_elong_au,
                    m_star,
                    star_flux_w_m2,
                    star_body_distance_au=a_b_au,
                    star_observer_distance_au=star_distance_au,
                    phase_angle_rad=elongation_rad,
                )
                bodies[bid] = {
                    "elongation_deg": round(math.degrees(elongation_rad), 1),
                    "angular_diameter_arcmin": round(angular * 60.0, 1),
                    "apparent_magnitude_elongation": round(magnitude, 1),
                }
        # else: satellite of another planet — not part of this sky view.

    # Body views are flattened into the sky namespace keyed by stable id
    # (``sky.planet_giant.angular_diameter_deg``); the reserved ``eclipse`` and
    # ``parallax_deg`` keys hold the non-body phenomena.  ``observer_id`` is
    # kept for self-description (it also appears as ``target_body_id``).
    result: dict[str, Any] = {"observer_id": observer_id, **bodies}

    # Eclipse season (host planet occulting the star) + stellar parallax.
    parent_radius_km = float(parent.radius) * EARTH_RADIUS_KM if parent is not None else None
    observer_radius_km = (
        float(planets_by_id[observer_id].radius) * EARTH_RADIUS_KM
        if observer_id in planets_by_id
        else None
    )
    if (
        parent_radius_km is not None
        and observer_radius_km is not None
        and obs_inclination_deg is not None
        and star_radius_km > parent_radius_km
    ):
        umbra_length = sky.umbra_length_km(parent_radius_km, star_radius_km, star_distance_km)
        a_obs_km = a_obs_au * sky.AU_KM
        umbra_at_orbit = sky.umbra_radius_at_distance_km(parent_radius_km, umbra_length, a_obs_km)
        season_fraction = sky.eclipse_season_fraction(
            math.radians(obs_inclination_deg), umbra_at_orbit, observer_radius_km, a_obs_km
        )
        max_offset_km = a_obs_km * math.sin(math.radians(obs_inclination_deg))
        eclipse: dict[str, Any] = {
            "umbra_length_km": round(umbra_length, 0),
            "umbra_radius_at_orbit_km": round(umbra_at_orbit, 0),
            "max_vertical_offset_km": round(max_offset_km, 0),
            "eclipse_threshold_km": round(umbra_at_orbit + observer_radius_km, 0),
            "season_fraction": round(season_fraction, 3),
        }
        parent_mass_earth = index.body_masses.get(parent_id)
        if parent_mass_earth is not None and parent_mass_earth > 0:
            period_days = kepler_orbital_period(a_obs_au, parent_mass_earth * EARTH_MASS_SOL)
            orbit_speed_kmh = 2.0 * math.pi * a_obs_km / (period_days * 24.0)
            eclipse["orbit_speed_kmh"] = round(orbit_speed_kmh, 0)
            eclipse["max_total_eclipse_hours"] = round(2.0 * umbra_at_orbit / orbit_speed_kmh, 1)
        result["eclipse"] = eclipse

    result["parallax_deg"] = round(
        sky.stellar_parallax_deg(a_obs_au * sky.AU_KM, star_distance_km), 2
    )
    return result


def resolve_tidal_lock(
    engine: BaseEngine,
    config: TerrainPipelineConfig,
    planet_id: str | None = None,
) -> list[str]:
    """Derive ``config.tidally_locked`` and check the plate-borne heat flux.

    The body is tidally locked when its rotation period is within
    ``_SYNCHRONOUS_TOLERANCE`` of its Kepler period about its direct parent
    (orbit from ``stellar.yaml``, rotation from ``planets.yaml``).  A locked
    body anchors the coherent plate-motion field to its sub-/anti-planet axis.

    When ``config.plate_heat_flow_budget_w_m2`` is set, the heat flux carried
    by plates of ``config.plate_speed_mean_cm_yr`` (half-space cooling, see
    ``tidal_physics.plate_heat_flux_w_m2``) must not exceed it: plates carry
    only the conductive part of the heat budget (the hybrid heat-pipe and plate regime).

    Args:
        engine: Engine whose ``find_input`` resolves ``stellar.yaml``.
        config: Configuration to update in place.
        planet_id: Target body id; resolved from ``planets.yaml`` when omitted.

    Returns:
        Warnings suitable for ``EngineResult.warnings``.
    """
    from dreamulator.engine.tidal_physics import plate_heat_flux_w_m2

    warnings: list[str] = []
    budget = config.plate_heat_flow_budget_w_m2
    if budget is not None:
        q_plate = plate_heat_flux_w_m2(config.plate_speed_mean_cm_yr, config.target_land_fraction)
        logger.info(
            "Plate-borne heat flux %.3f W/m2 at mean plate speed %.1f cm/yr (budget %.3f)",
            q_plate,
            config.plate_speed_mean_cm_yr,
            budget,
        )
        if q_plate > budget:
            warnings.append(
                f"plates at {config.plate_speed_mean_cm_yr:.1f} cm/yr carry "
                f"{q_plate:.3f} W/m2, above the heat-flow budget {budget:.3f} W/m2"
            )

    planet, planet_warnings = load_planet_for_engine(engine, planet_id)
    warnings.extend(planet_warnings)
    if planet is None:
        return warnings
    rotation = _as_float(getattr(planet, "rotation_period_days", None))
    orbital_days = _orbital_period_about_parent_days(planet.id, _index_stellar_data(engine))
    if rotation is not None and orbital_days is not None:
        config.tidally_locked = abs(rotation / orbital_days - 1.0) <= _SYNCHRONOUS_TOLERANCE
    return warnings
