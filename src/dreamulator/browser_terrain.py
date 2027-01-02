"""Prepare browser map and regional inputs with the same codecs as the API."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from dreamulator.map.cube_display import display_source, encode_cube
from dreamulator.map.elevation_input import world_elevation_source
from dreamulator.map.export import MESH_FILENAME
from dreamulator.map.td_world_source import native_terrain_key, terrain_packet, write_native_terrain
from dreamulator.map.terrain_truth import (
    TruthRaster,
    ensure_truth_png,
    read_cube_codes,
    truth_pixel_sha256,
)

if TYPE_CHECKING:
    from pathlib import Path


def _projected(png: Path, truth: dict[str, Any]) -> TruthRaster:
    import numpy as np
    from PIL import Image

    with Image.open(png) as image:
        if image.size != (truth["width"], truth["height"]) or image.mode != "I;16":
            raise ValueError("Invalid projected terrain dimensions or encoding")
        values = np.asarray(image, dtype="<u2")
    if truth_pixel_sha256(values) != truth["sha256"]:
        raise ValueError("Projected terrain checksum mismatch")
    return TruthRaster(values, truth)


def prepare_terrain(world: Path, planet: str, metadata: str, task: str) -> str:
    """Read a resolved branch snapshot and write only the requested transport files."""
    directory = world / "maps" / planet
    meta = json.loads(metadata)
    truth = json.loads((directory / "terrain/truth.json").read_text(encoding="utf-8"))
    if not truth.get("sha256") or truth["sha256"] != meta["truth"]["hash"]:
        raise ValueError("Mismatched terrain revision")
    if task == "cube":
        display = display_source([directory], meta)
        if display is None:
            raise ValueError("Missing native cube")
        spec = display.source
        codes = read_cube_codes(directory, display.meta)
        for size in {spec["preview"], spec["size"]}:
            (world / f"{size}.bin").write_bytes(encode_cube(codes, size))
        return json.dumps(spec, allow_nan=False)
    if task == "truth":
        if not display_source([directory], meta) or not ensure_truth_png(directory):
            raise ValueError("Missing projected terrain")
        return "{}"
    if task != "conditioning":
        raise ValueError("Unknown terrain request")
    key = None
    raster = None
    if truth["encoding"].get("kind") == "retained_source":
        retained = world_elevation_source(world, None, planet)
        if (
            not retained
            or retained[0].sha256 != truth["sha256"]
            or retained[0].provenance.mapping is None
            or retained[0].provenance.mapping.model_dump(mode="json") != truth["mapping"]
        ):
            raise ValueError("Retained elevation does not match the selected build")
        key = native_terrain_key(retained[0])
        with (world / "native.bin.gz").open("wb") as stream:
            write_native_terrain(stream, retained)
    else:
        raster = _projected(directory / "terrain/truth.png", truth)
    mesh = directory / "mesh" / MESH_FILENAME
    (world / "td.msgpack").write_bytes(terrain_packet(directory, mesh, key, truth=raster))
    return "{}"
