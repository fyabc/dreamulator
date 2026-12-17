"""Capability checks for the physical inputs supported by climate entry points."""

from __future__ import annotations

import json
import math
import subprocess
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel

if TYPE_CHECKING:
    from collections.abc import Callable

    from dreamulator.climate_input import ClimateInput

_STELLAR_SYNC_TOLERANCE: float = json.loads(
    Path(__file__).with_suffix(".json").read_text(encoding="utf-8")
)["stellarSyncRelativeTolerance"]

_browser_router: Callable[[str], str] | None = None


def install_fast_climate_router(router: Callable[[str], str]) -> None:
    """Use the shared TypeScript router in a browser worker."""
    global _browser_router
    _browser_router = router
    _node_fast_route.cache_clear()


@lru_cache(maxsize=128)
def _node_fast_route(node: str, core: Path, payload: str) -> str | None:
    try:
        result = subprocess.check_output(
            [
                node,
                str(Path(__file__).with_name("node_climate.mjs")),
                str(core),
                "--route",
                payload,
            ],
            encoding="utf-8",
            timeout=10,
        )
        reason = json.loads(result).get("reason")
        return reason if isinstance(reason, str) else None
    except (OSError, ValueError, subprocess.SubprocessError):
        return "climate_invalid_forcing"


ClimateSolver = Literal["orogen", "gcm"]


class ClimateBuildChoice(BaseModel):
    """Selected climate solver and its compatibility or blocking reason."""

    solver: ClimateSolver
    reason: str | None = None
    blocked: bool = False


def stellar_synchronization_blocker(rotation_days: float, stellar_year_days: float) -> str | None:
    """Check the spin against the orbit receiving starlight, including for moons."""
    if not all(math.isfinite(value) and value > 0 for value in (rotation_days, stellar_year_days)):
        return "climate_invalid_period"
    if abs(rotation_days / stellar_year_days - 1) <= _STELLAR_SYNC_TOLERANCE:
        return "climate_stellar_synchronous"
    return None


def fast_climate_blocker(
    rotation_days: float,
    stellar_year_days: float,
    co2_mole_fraction: float | None,
    physical: ClimateInput | None = None,
) -> str | None:
    """Apply the fast core's capability limits before starting a run."""
    if physical is not None:
        legacy = legacy_radiation_blocker(
            physical.legacy_sub_planet_warming_k,
            physical.legacy_albedo_override,
            physical.legacy_greenhouse_override_k,
        )
        if legacy:
            return legacy
        payload = physical.model_dump_json(by_alias=True)
        if _browser_router is not None:
            reason = json.loads(_browser_router(payload)).get("reason")
            return reason if isinstance(reason, str) else None
        from dreamulator.map.fast_climate import _core_path, fast_climate_runtime

        node = fast_climate_runtime()
        if node is None:
            return "fast_zero_co2" if co2_mole_fraction == 0 else "fast_runtime"
        return _node_fast_route(node, _core_path(), payload)
    if not all(math.isfinite(value) and value > 0 for value in (rotation_days, stellar_year_days)):
        return "climate_invalid_period"
    if co2_mole_fraction == 0:
        return "fast_zero_co2"
    return None


def legacy_radiation_blocker(
    sub_planet_warming_k: float, albedo_override: float | None, greenhouse_override_k: float | None
) -> str | None:
    """Identify authored temperature or reflectivity settings that require the legacy solver."""
    if sub_planet_warming_k > 0:
        return "climate_legacy_sub_planet"
    if albedo_override is not None or greenhouse_override_k is not None:
        return "climate_legacy_radiation"
    return None
