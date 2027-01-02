"""Portable attachments in the browser world-data archive and project folder."""

from __future__ import annotations

import json
import re
import struct
from typing import TYPE_CHECKING, Any

from dreamulator.saved_trial import BROWSER_RESULT_ID, SavedTrial
from dreamulator.world_creation import MAX_TRIAL_CELLS

if TYPE_CHECKING:
    from pathlib import Path

# Match worldDataArchive.ts. Keep the original names so references survive a round trip.
_ENTRY = re.compile(
    rf"experiments/climate/{BROWSER_RESULT_ID}/(?:result\.json|mesh|monthly|yearly|elevation|terrain)"
    rf"|experiments/temperature/{BROWSER_RESULT_ID}\.(?:json|f32)"
    rf"|packs/browser-{BROWSER_RESULT_ID}/input/(?:meta\.json|height\.meters\.npy|original\.png)"
)


def stage_extra(root: Path, name: str, size: int) -> Path:
    if not _ENTRY.fullmatch(name):
        raise ValueError("Unknown browser attachment")
    limit = 64 * 2**20 + 128 if name.endswith((".npy", "/mesh")) else 32 * 2**20
    if name.endswith(".json"):
        limit = 16 * 1024
    if not 0 < size <= limit:
        raise ValueError("Invalid browser attachment size")
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True)
    return target


def _ids(meta: dict[str, Any], name: str, limit: int) -> list[str]:
    ids = meta.get(name, [])
    if (
        not isinstance(ids, list)
        or len(ids) > limit
        or not all(isinstance(key, str) and re.fullmatch(BROWSER_RESULT_ID, key) for key in ids)
        or len(set(ids)) != len(ids)
    ):
        raise ValueError(f"Invalid browser {name} index")
    return ids


def _metadata(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_bytes())
    if not isinstance(data, dict):
        raise ValueError("Invalid browser attachment metadata")
    return data


def _region(root: Path, key: str, world: str, sources: set[str]) -> set[str]:
    prefix = f"packs/browser-{key}/input"
    folder = root / prefix
    info = _metadata(folder / "meta.json")
    grid, source, layer = info.get("grid"), info.get("source"), info.get("browser")
    if not isinstance(grid, dict) or not isinstance(source, dict) or not isinstance(layer, dict):
        raise ValueError("Invalid browser region")
    width, height = grid.get("w"), grid.get("h")
    if (
        source.get("world") != world
        or type(width) is not int
        or type(height) is not int
        or width != height
        or not 1 <= width <= 4096
    ):
        raise ValueError("Invalid browser region grid")
    raster = folder / "height.meters.npy"
    with raster.open("rb") as stream:
        header = stream.read(128)
    if (
        not header.startswith(b"\x93NUMPY\x01\x00v\x00")
        or f"'shape': ({height}, {width}),".encode() not in header
        or b"'descr': '<f4'" not in header
        or raster.stat().st_size != 128 + width * height * 4
    ):
        raise ValueError("Invalid region height array")
    files = {f"{prefix}/meta.json", f"{prefix}/height.meters.npy"}
    if layer.get("kind") == "elevation-source":
        sources.add(key)
        if "original" in layer:
            original = layer["original"]
            if (
                not isinstance(original, dict)
                or original.get("bytes") != (folder / "original.png").stat().st_size
            ):
                raise ValueError("Invalid original region image")
            files.add(f"{prefix}/original.png")
    elif (
        layer.get("kind") != "elevation-result"
        or not isinstance(layer.get("source_id"), str)
        or layer["source_id"] not in sources
    ):
        raise ValueError("Missing region source")
    return files


def check_extras(root: Path, meta: dict[str, Any], actual: dict[str, tuple[int, str]]) -> None:
    """Require complete, enumerated sets before making any of the project visible."""
    present = {p for p in actual if p.startswith(("experiments/", "packs/"))}
    if present and meta.get("version") != 2:
        raise ValueError("Re-export the browser project with attachment checksums")
    expected: set[str] = set()
    for key in _ids(meta, "climate_trials", 8):
        prefix = f"experiments/climate/{key}"
        trial = SavedTrial.model_validate_json((root / prefix / "result.json").read_bytes())
        if (
            trial.id != key
            or trial.surface.planet_id != trial.planet
            or not 0 < trial.cells <= MAX_TRIAL_CELLS
            or trial.saved_at.tzinfo is None
        ):
            raise ValueError("Invalid browser climate result")
        for name in ("result.json", "mesh", "monthly", "yearly", "elevation"):
            expected.add(f"{prefix}/{name}")
        if f"{prefix}/terrain" in present:
            expected.add(f"{prefix}/terrain")
    for key in _ids(meta, "temperature_drafts", 24):
        base = f"experiments/temperature/{key}"
        draft = _metadata(root / f"{base}.json")
        grid = (root / f"{base}.f32").read_bytes()
        if (
            not isinstance(draft.get("params"), dict)
            or not isinstance(draft.get("planet"), str)
            or len(grid) != 180 * 90 * 4
            or any(not 0 <= n <= 1 for (n,) in struct.iter_unpack("<f", grid))
        ):
            raise ValueError("Invalid browser temperature draft")
        expected.update((f"{base}.json", f"{base}.f32"))
    sources: set[str] = set()
    for key in _ids(meta, "layers", 128):
        expected.update(_region(root, key, meta["id"], sources))
    if present != expected:
        raise ValueError("Incomplete or undeclared browser attachments")
