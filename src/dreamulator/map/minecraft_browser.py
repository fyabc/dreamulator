"""Translate the regional map worker's registered rasters to a Java save in memory."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any
from zipfile import ZIP_DEFLATED, ZipFile

import numpy as np

from .minecraft_export import PyramidWater, channel_ids, export_elevation_to_minecraft

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path


def export_browser_region(
    root: Path, job: dict[str, Any], on_rows: Callable[[int, int], None] | None = None
) -> None:
    """Read only known files in the disposable worker FS. Never use labels as filesystem paths."""
    width, height = job["width"], job["height"]
    if not all(16 <= n <= 1024 and n % 16 == 0 for n in (width, height)):
        raise ValueError("Expected complete chunks")
    frame, origin = job["frame"], job["origin"]
    sea = job["sea"]

    def field(name: str) -> np.ndarray:
        values = np.frombuffer((root / name).read_bytes(), dtype="<f4").reshape(height, width)
        if not np.isfinite(values).all():
            raise ValueError(f"Missing values in {name}")
        return values

    elevation = field("height") - sea
    water = None
    if job["water"]:
        mask = np.frombuffer((root / "mask").read_bytes(), dtype="u1").reshape(height, width)
        ocean, lakes = mask == 1, mask == 2
        levels = field("levels") - sea if job["levels"] else elevation
        # The map stores [north, east] in km, relative to the selection centre.
        lines = np.frombuffer((root / "rivers").read_bytes(), dtype="<f4").reshape(-1, 6)
        xy = lines[:, :4].reshape(-1, 2, 2)[:, :, ::-1]
        pixels = xy * [width / frame["extentKmX"], -height / frame["extentKmY"]]
        pixels += [width / 2, height / 2]
        bank_file = root / "widths"
        banks = np.frombuffer(bank_file.read_bytes(), dtype="<f4") if bank_file.exists() else None
        pitch = (1000 * frame["extentKmX"] / width, 1000 * frame["extentKmY"] / height)
        ids = channel_ids(width, height, pixels, lines[:, 4], pitch, banks)
        channels = (ids > 0) & (mask == 0)
        water = PyramidWater(
            ocean=ocean,
            channels=channels,
            perennial=channels & np.r_[False, lines[:, 5] == 0][ids],
            lakes=lakes,
            lake_level_m=np.where(lakes, levels, 0),
            discharge_m3s=np.r_[0.0, lines[:, 4]][ids],
            revision=job.get("revision"),
            requested_tier=job.get("tier"),
            source_spacing_m=job.get("spacing"),
        )
    save = root / "save"
    summary = export_elevation_to_minecraft(
        elevation,
        save,
        world_name=f"Dreamulator {frame['centerLat']:.3f}, {frame['centerLon']:.3f}",
        span_km=frame["extentKmX"],
        span_km_y=frame["extentKmY"],
        max_exaggeration=job["exaggeration"],
        world=origin["world"],
        branch=origin["branch"],
        lat=frame["centerLat"],
        lon=frame["centerLon"],
        tier=job.get("tier"),
        temp_c=field("temperature") if job["climate"] else None,
        precip_mm=field("rain") if job["climate"] else None,
        trees=job["trees"],
        hydrology=water,
        clean=False,
        on_rows=on_rows,
    )
    name = f"Dreamulator_{frame['centerLat']:.4f}_{frame['centerLon']:.4f}_{width}x{height}"
    passport = {
        **summary.__dict__,
        "save_dir": name,
        "preview_path": "preview.png",
        "source": origin,
        "frame": frame,
        "source_spacing_m": job.get("spacing"),
        "lake_levels_supplied": job["levels"],
        "north_south_m_per_block": frame["extentKmY"] * 1000 / height,
    }
    (save / "dreamulator_mc.json").write_text(json.dumps(passport, indent=2), encoding="utf-8")
    pack_save(root, name)


def pack_save(root: Path, name: str) -> None:
    save = root / "save"
    with ZipFile(root / "world.zip", "w", compression=ZIP_DEFLATED) as archive:
        for path in sorted(save.rglob("*")):
            if path.is_file():
                archive.write(path, name + "/" + path.relative_to(save).as_posix())
