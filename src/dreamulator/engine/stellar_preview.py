"""Pure main-sequence editor preview. Runs unchanged in Python and Pyodide."""

from __future__ import annotations

import math

from . import stellar_physics as physics


def preview_star(
    values: dict[str, float],
) -> dict[str, object]:
    """Resolve only the authored constraints. Never use a previous catalog as an input."""
    mass, light = values.get("mass"), values.get("luminosity")
    age, metals = values["age_gyr"], values["metallicity"]
    temperature = values.get("temperature")
    if not all(math.isfinite(x) for x in values.values()) or age <= 0:
        raise ValueError("Invalid stellar input")
    if mass is not None and not 0.08 <= mass <= 120:
        raise ValueError("Mass outside the supported main-sequence interval")
    if (light is not None and light <= 0) or (temperature is not None and temperature <= 0):
        raise ValueError("Non-positive stellar property")
    star = physics.compute_stellar_parameters(mass, light, age, metals, temperature)
    lum, temp = float(star["luminosity"]), float(star["temperature"])
    resolved = float(star["mass"])
    if min(lum, temp, float(star["radius"])) <= 0:
        raise ValueError("Stellar parameters below catalog precision")
    if mass is None and light is not None and abs(lum - light) > max(5.1e-7, light * 1e-6):
        raise ValueError("No consistent inverse in this segment of the relation")
    prediction = physics.compute_stellar_parameters(resolved, None, age, metals)
    automatic = (
        physics.compute_stellar_parameters(mass, light, age, metals) if temperature else star
    )
    predicted = float(prediction["luminosity"])
    baseline = float(automatic["temperature"])
    return {
        **star,
        "light_warning": abs(lum - predicted) > physics.CONSISTENCY_THRESHOLD * predicted,
        "temperature_warning": abs(temp - baseline) > physics.CONSISTENCY_THRESHOLD * baseline,
        "condensation_lines": physics.condensation_lines(lum),
        "predicted_luminosity": prediction["luminosity"],
        "predicted_temperature": automatic["temperature"],
        "habitable_zone": physics.habitable_zone_boundaries(lum, temp),
        "habitable_zone_center_au": physics.habitable_zone_center(lum, temp),
    }
