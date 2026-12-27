"""Formal plate catalogs for generated, imported and published planet maps."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from .models import TectonicPlate, sanitize_nonfinite

if TYPE_CHECKING:
    from collections.abc import Iterable
    from pathlib import Path


def read_plate_records(path: Path) -> list[dict[str, Any]]:
    """Accept the legacy wrapper, preserving fields unknown to this version on export."""
    data = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(data, dict):
        if data.get("schema") == "dreamulator.plates.v1":
            raise ValueError(f"{path} contains inferred plate candidates, not a planet catalog")
        data = data.get("plates")
    if not isinstance(data, list) or any(
        not isinstance(row, dict) or not isinstance(row.get("id"), str) for row in data
    ):
        raise ValueError(f"Invalid plate catalog: {path}")
    return data


def encode_plates(plates: Iterable[TectonicPlate | dict[str, Any]]) -> bytes:
    """Always write a JSON array, including [] for terrain without plate data."""
    rows = [p.model_dump(mode="json") if isinstance(p, TectonicPlate) else p for p in plates]
    return json.dumps(
        sanitize_nonfinite(rows), ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode("utf-8")


def write_plates(path: Path, plates: Iterable[TectonicPlate | dict[str, Any]]) -> None:
    path.write_bytes(encode_plates(plates))
