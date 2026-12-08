"""Capability checks for the physical inputs supported by climate entry points."""

import json
import math
from pathlib import Path

_STELLAR_SYNC_TOLERANCE: float = json.loads(
    Path(__file__).with_suffix(".json").read_text(encoding="utf-8")
)["stellarSyncRelativeTolerance"]


def stellar_synchronization_blocker(rotation_days: float, stellar_year_days: float) -> str | None:
    """Check the spin against the orbit receiving starlight, including for moons."""
    if not all(math.isfinite(value) and value > 0 for value in (rotation_days, stellar_year_days)):
        return "climate_invalid_period"
    if abs(rotation_days / stellar_year_days - 1) <= _STELLAR_SYNC_TOLERANCE:
        return "climate_stellar_synchronous"
    return None


def fast_climate_blocker(
    rotation_days: float, stellar_year_days: float, co2_mole_fraction: float | None
) -> str | None:
    """Apply the fast core's orbital and CO₂ restrictions before starting a run."""
    orbital_blocker = stellar_synchronization_blocker(rotation_days, stellar_year_days)
    if orbital_blocker:
        return orbital_blocker
    if co2_mole_fraction == 0:
        return "fast_zero_co2"
    return None
