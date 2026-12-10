"""Fast 4K viewing preview generated after the ecology build.

The full 16K display raster is a deliberate, slower export.  This preview
samples the 8K elevation truth and the biome-coloured mesh at 4096x2048,
which is enough to show the truth terrain immediately in the map and globe
viewers.  It writes the same ``display/`` contract and map.yaml keys as the
full command, with ``display_preview: true``; a later full ``map display``
replaces it and clears the flag.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import yaml

from .display_raster import DisplayConfig, generate_display_raster, read_display_meta
from .terrain_truth import read_truth

if TYPE_CHECKING:
    from pathlib import Path

    from .models import CVTMesh

PREVIEW_WIDTH = 4_096
PREVIEW_HEIGHT = 2_048


def generate_display_preview(
    planet_dir: Path,
    planet_id: str,
    mesh: CVTMesh,
    *,
    sea_level_m: float | None = None,
    radius_km: float | None = None,
    seed: int,
    workers: int | None = None,
) -> dict[str, Any] | None:
    """Render the 4K truth-backed preview unless a larger display already exists."""
    truth = read_truth(planet_dir)
    if truth is None:
        return None
    existing = read_display_meta(planet_dir)
    if existing is not None and int(existing.get("width", 0)) > PREVIEW_WIDTH:
        return existing
    config = DisplayConfig(
        width=PREVIEW_WIDTH,
        height=PREVIEW_HEIGHT,
        block_px=2_048,
        seed=seed,
    )
    meta = generate_display_raster(
        mesh,
        config,
        planet_dir / "display",
        levels=(0,),
        workers=workers,
        sea_level_m=float(truth.meta["sea_level_m"]) if sea_level_m is None else sea_level_m,
        radius_km=float(truth.meta["radius_km"]) if radius_km is None else radius_km,
        truth=truth,
    )
    map_yaml = planet_dir / "map.yaml"
    if map_yaml.is_file():
        data: dict[str, Any] = yaml.safe_load(map_yaml.read_text(encoding="utf-8")) or {}
        data.update(
            {
                "display_color": f"display/{meta['colour']['file']}",
                "display_width": meta["width"],
                "display_height": meta["height"],
                "display_levels": meta["written_levels"],
                "display_palette": meta["palette"],
                "display_elevation_min_m": meta["elevation_min_m"],
                "display_elevation_max_m": meta["elevation_max_m"],
                "display_preview": True,
            }
        )
        map_yaml.write_text(
            yaml.safe_dump(data, sort_keys=False, allow_unicode=True), encoding="utf-8"
        )
    return meta
