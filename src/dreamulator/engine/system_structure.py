"""Initial orbit suggestions shared by the browser and local editor.

Presets are creative starting values, not mass-radius relations. Circular
coplanar trials screen radial overlap and pair spacing, not long-term stability.
"""

from __future__ import annotations

import math
import re
from typing import Any

from . import satellite_dynamics as dynamics
from . import stellar_physics as physics
from .orbit_preview import _body, _current, _orbit, _star, fluid_roche_km, positive, preview_orbit

Record = dict[str, Any]

# Type, Earth masses, Earth radii, rotation in days. Moons start synchronous.
PLANETS = {
    "rock": ("terrestrial", 1.0, 1.0, 1.0),
    "ocean": ("ocean_world", 1.5, 1.25, 1.2),
    "gas": ("gas_giant", 318.0, 11.2, 0.414),
    "ice": ("ice_giant", 17.0, 3.88, 0.67),
    "dwarf": ("dwarf", 0.0022, 0.187, 6.39),
}
MOONS = {
    "small": ("terrestrial", 0.0001, 0.06),
    "large": ("terrestrial", 0.0123, 0.273),
    "icy": ("ocean_world", 0.008, 0.245),
    "earthlike": ("terrestrial", 1.0, 1.0),
}


def _placement(
    system: Record, parent: str, mass: float, radius: float, giant: bool, moon: bool
) -> tuple[float, bool]:
    if moon:
        host = _orbit(system, parent)
        star = _star(system, host["parent_id"])
        primary = positive(_body(system, parent)["mass_earth"])
        if mass >= primary:
            raise ValueError("Moon must be smaller than the primary")
        parent_radius = positive(_body(system, parent)["radius_km"])
        hill = dynamics.hill_radius_km(
            host["semi_major_axis_au"] * physics.AU_KM,
            primary,
            star["mass"],
            host.get("eccentricity", 0),
        )
        upper = dynamics.PROGRADE_SAFETY_LINE_RH * hill / physics.AU_KM
        preferred = upper
    else:
        star = _star(system, parent)
        primary = star["mass"] / physics.EARTH_MASS_SOL
        parent_radius = star["radius"] * physics.SOLAR_RADIUS_KM
        preferred = (
            physics.condensation_lines(star["luminosity"])["water_snow_line_au"]
            if giant
            else physics.habitable_zone_center(star["luminosity"], star["temperature"])
        )
        upper = math.inf
    radius_km = radius * physics.EARTH_RADIUS_KM
    lower = max(parent_radius + radius_km, fluid_roche_km(radius_km, primary, mass)) / physics.AU_KM
    if upper <= lower:
        raise ValueError("No space for this satellite")
    if moon:
        preferred = math.sqrt(lower * upper)
    siblings = []
    for o in system["orbits"]:
        if o["parent_id"] != parent:
            continue
        a, e = o["semi_major_axis_au"], o.get("eccentricity", 0)
        siblings.append(
            (a * (1 - e), a * (1 + e), _body(system, o["body_id"]).get("mass_earth") or 0)
        )

    # Search in log distance, nearest first. The search window and step only
    # determine the proposal, not what the user can later enter in the editor.
    fallback = None
    for i in range(241):
        for sign in (1, -1):
            axis = preferred * 2 ** (sign * i / 24)
            if not lower < axis <= upper:
                continue
            separation = math.inf
            for near, far, other in siblings:
                if near <= axis <= far:
                    separation = 0
                    break
                edge = near if axis < near else far
                separation = min(
                    separation,
                    dynamics.mutual_hill_separation(
                        min(edge, axis), max(edge, axis), mass, other, primary
                    ),
                )
            if separation >= dynamics.SAFE_SEPARATION_MUTUAL_HILL:
                return axis, False
            if separation > dynamics.MIN_SEPARATION_MUTUAL_HILL and (
                not fallback or separation > fallback[0]
            ):
                fallback = (separation, axis)
    if fallback:
        return fallback[1], True
    raise ValueError("No available starting orbit")


def propose_body(system: Record, values: Record) -> Record:
    key, parent, preset = values["id"], values["parent"], values["preset"]
    name = values["name"].strip()
    moon = not any(s["id"] == parent for s in system["stars"])
    prefix = "satellite_" if moon else "planet_"
    if not re.fullmatch(prefix + "[0-9a-f]{16}", key):
        raise ValueError("Invalid identifier")
    if not name or not name.isprintable() or len(name) > 64:
        raise ValueError("Invalid name")
    if any(
        b["id"] == key or (b.get("name") or "").casefold() == name.casefold()
        for b in system["stars"] + system["bodies"]
    ) or any(o["body_id"] == key for o in system["orbits"]):
        raise ValueError("Body already exists")
    if moon:
        if preset not in MOONS or not _body(system, parent).get("planet_type"):
            raise ValueError("Invalid moon or parent")
        kind, mass, radius = MOONS[preset]
    else:
        if preset not in PLANETS:
            raise ValueError("Invalid planet")
        kind, mass, radius, spin = PLANETS[preset]
    axis, tight = _placement(system, parent, mass, radius, preset in ("gas", "ice", "dwarf"), moon)
    plane = _orbit(system, parent) if moon else {}
    orbit = dict(
        body_id=key,
        parent_id=parent,
        semi_major_axis_au=axis,
        eccentricity=0.0,
        inclination_deg=plane.get("inclination_deg", 0.0),
        longitude_ascending_node_deg=plane.get("longitude_ascending_node_deg", 0.0),
        argument_of_periapsis_deg=0.0,
        mean_anomaly_epoch_deg=0.0,
    )
    entry = dict(
        id=key,
        name=name,
        body_type="natural_satellite" if moon else "planet",
        spin_axis_ecliptic_longitude_deg=0.0,
    )
    physical = dict(id=key, name=name, mass_earth=mass, radius_km=radius * physics.EARTH_RADIUS_KM)
    trial = dict(system, orbits=[*system["orbits"], orbit], bodies=[*system["bodies"], physical])
    result = preview_orbit(trial, key, _current(orbit))
    if result["collision"] or result["overlaps"] or result.get("outside") or result["tidal"]:
        raise ValueError("Invalid suggested orbit")
    planet = dict(
        id=key,
        name=name,
        orbits=parent,
        planet_type=kind,
        mass=mass,
        radius=radius,
        rotation_period_days=result["period"] if moon else spin,
        axial_tilt_deg=0.0,
    )
    return dict(planet=planet, body=entry, orbit=orbit, period=result["period"], tight=tight)
