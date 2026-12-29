"""Keplerian editor constraints shared by local saves and browser previews."""

from __future__ import annotations

import math
from typing import Any

from . import stellar_physics as physics
from .satellite_dynamics import hill_radius_km
from .stellar_preview import preview_star
from .tidal_physics import EARTH_MASS_KG, GRAVITATIONAL_CONSTANT

Record = dict[str, Any]
ANGLES = (
    "inclination_deg",
    "longitude_ascending_node_deg",
    "argument_of_periapsis_deg",
    "mean_anomaly_epoch_deg",
)


def positive(value: float) -> float:
    if not math.isfinite(value) or value <= 0:
        raise ValueError("Expected a positive finite value")
    return value


def _size(values: Record, total: float, light: float | None) -> tuple[float, float]:
    basis = values["basis"]
    if basis == "apsides":
        near, far = positive(values["near"]), positive(values["far"])
        if near > far:
            raise ValueError("Reversed apsides")
        return (near + far) / 2, (far - near) / (far + near)
    if basis == "axis":
        axis = values["axis"]
    elif basis == "period":
        # Normalise against the same Kepler year as the catalog, including both masses.
        axis = (positive(values["period"]) / physics.kepler_orbital_period(1, total)) ** (2 / 3)
    elif basis == "flux" and light is not None:
        axis = math.sqrt(light / positive(values["flux"]))
    else:
        raise ValueError("Invalid orbit basis")
    return axis, values["eccentricity"]


def _body(system: Record, key: str) -> Record:
    return next((b for b in system["bodies"] if b["id"] == key), {})


def _orbit(system: Record, key: str) -> Record:
    found: list[Record] = [o for o in system["orbits"] if o["body_id"] == key]
    if len(found) != 1:
        raise ValueError("Unknown or ambiguous orbit")
    return found[0]


def _star(system: Record, key: str) -> Record:
    stars = [s for s in system["stars"] if s["id"] == key]
    if len(stars) != 1:
        raise ValueError("Missing primary")
    star = stars[0]
    return physics.compute_stellar_parameters(
        star.get("mass"),
        star.get("luminosity"),
        star.get("age_gyr", 4.6),
        star.get("metallicity", 0),
        star.get("temperature"),
    )


def fluid_roche_km(radius: float, primary_mass: float, mass: float) -> float:
    """Fluid Roche limit for a small secondary, with masses in matching units."""
    return float(2.44 * radius * (primary_mass / mass) ** (1 / 3))


def _solve(system: Record, orbit: Record, values: Record, star: Record | None) -> Record:
    key, parent_id = orbit["body_id"], orbit["parent_id"]
    body, parent = _body(system, key), _body(system, parent_id)
    mass = (body.get("mass_earth") or 0) * physics.EARTH_MASS_SOL
    primary = positive(
        star["mass"] if star else (parent.get("mass_earth") or 0) * physics.EARTH_MASS_SOL
    )
    light = star["luminosity"] if star else None
    axis, ecc = _size(values, primary + mass, light)
    positive(axis)
    if not 0 <= ecc < 1:
        raise ValueError("Not an ellipse")
    elements = {}
    for angle in ANGLES:
        value = values[angle]
        if not 0 <= value <= (180 if angle == "inclination_deg" else 360):
            raise ValueError("Angle outside supported range")
        elements[angle] = value
    elements.update(semi_major_axis_au=axis, eccentricity=ecc)
    basis = values["basis"]
    if basis != "axis":
        fields = ("near", "far") if basis == "apsides" else (basis,)
        elements["orbit_constraint"] = {"basis": basis, **{k: values[k] for k in fields}}
    near, far = axis * (1 - ecc), axis * (1 + ecc)
    overlaps = []
    for peer in system["orbits"]:
        if peer["body_id"] == key or peer["parent_id"] != parent_id:
            continue
        a, e = peer["semi_major_axis_au"], peer.get("eccentricity", 0)
        if a * (1 - e) <= far and a * (1 + e) >= near:
            overlaps.append(peer["body_id"])
    radius = body.get("radius_km") or 0
    parent_radius = (
        star["radius"] * physics.SOLAR_RADIUS_KM if star else parent.get("radius_km") or 0
    )
    near_km = near * physics.AU_KM
    # Fluid Roche limit in the small-secondary approximation, not a disruption forecast.
    roche = fluid_roche_km(radius, primary, mass) if mass and radius else 0
    result = dict(
        id=key,
        elements=elements,
        axis=axis,
        near=near,
        far=far,
        period=positive(physics.kepler_orbital_period(axis, primary + mass)),
        overlaps=overlaps,
        collision=near_km <= parent_radius + radius,
        tidal=near_km < roche,
        incomplete=not (mass and radius and parent_radius),
    )
    if light is not None:
        result.update(
            flux=physics.instellation_earth_units(light, axis),
            instellation_w_m2=physics.instellation(light, axis),
        )
    return result


def _current(orbit: Record) -> Record:
    return {
        "basis": "axis",
        "axis": orbit["semi_major_axis_au"],
        "eccentricity": orbit.get("eccentricity", 0),
        **{a: orbit.get(a, 0) for a in ANGLES},
        **(orbit.get("orbit_constraint") or {}),
    }


def preview_orbit(system: Record, body_id: str, values: Record) -> Record:
    orbit = _orbit(system, body_id)
    parent_id = orbit["parent_id"]
    direct = any(s["id"] == parent_id for s in system["stars"])
    parent = orbit if direct else _orbit(system, parent_id)
    star = _star(system, parent["parent_id"])
    result = _solve(system, orbit, values, star if direct else None)
    if not direct:
        host = _solve(system, parent, _current(parent), star)
        hill = hill_radius_km(
            host["axis"] * physics.AU_KM,
            _body(system, parent_id)["mass_earth"],
            star["mass"],
            host["elements"]["eccentricity"],
        )
        result.update(
            year=host["period"], flux=host["flux"], outside=result["far"] * physics.AU_KM >= hill
        )
    return result


def preview_system_star(system: Record, star_id: str, values: dict[str, float]) -> Record:
    result = preview_star(values)
    result["orbits"] = [
        _solve(system, o, _current(o), result)
        for o in system["orbits"]
        if o["parent_id"] == star_id
    ]
    return result


def preview_body(system: Record, physical_id: str, values: Record) -> Record:
    """Re-evaluate the selected orbit and direct satellites at fixed author constraints."""
    mass, radius = positive(values["mass"]), positive(values["radius"])
    radius_km = positive(radius * physics.EARTH_RADIUS_KM)
    radius_m = radius_km * 1000
    mass_kg = mass * EARTH_MASS_KG
    bodies = [dict(b) for b in system["bodies"]]
    matches = [b for b in bodies if b["id"] == physical_id]
    if len(matches) != 1:
        raise ValueError("Unknown or ambiguous body")
    matches[0].update(mass_earth=mass, radius_km=radius_km)
    trial = dict(system, bodies=bodies, orbits=[dict(o) for o in system["orbits"]])
    affected = [_orbit(trial, physical_id)]
    affected.extend(o for o in trial["orbits"] if o["parent_id"] == physical_id)
    # Resolve all sibling distances before checking radial overlaps.
    for orbit in affected:
        current = _current(orbit)
        if current["basis"] == "period":
            result = preview_orbit(trial, orbit["body_id"], current)
            orbit["semi_major_axis_au"] = result["axis"]
    return dict(
        id=physical_id,
        **values,
        radius_km=radius_km,
        gravity=positive(physics.surface_gravity(mass, radius)),
        density=positive(mass_kg / (4 * math.pi * radius_m**3 / 3) / 1000),
        escape=positive(math.sqrt(2 * GRAVITATIONAL_CONSTANT * mass_kg / radius_m) / 1000),
        orbits=[preview_orbit(trial, o["body_id"], _current(o)) for o in affected],
    )
