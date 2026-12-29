"""City eligibility is separate from strict hydraulic verification."""

from typing import Any


def accepts_city_water(state: str, mode: str) -> bool:
    # Simple repairs the channel, but shares the display state with unmodified terrain.
    return (state, mode) in (("accepted", "strict"), ("display", "simple"))


def city_window_mode(data: dict[str, Any]) -> str | None:
    """Strict snapshots omit the optional mode and verification fields."""
    mode = data.get("water_mode", "strict")
    if not accepts_city_water(data["state"], mode):
        return None
    if data.get("strict_verified", True) is not (mode == "strict"):
        return None
    return str(mode)
