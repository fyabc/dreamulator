"""Bounded presentation raster and native river vectors for a published window."""

from __future__ import annotations

import hashlib
import json
import math
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .manager import MapManager

import msgpack
import numpy as np

from .channel_width import hydraulic_width_m
from .pyramid_view import project_view, river_segments, spacing_m
from .water_snapshot import WaterSnapshot


def region_sheet(payload: bytes, digest: str, *, flight: MapManager | None = None) -> bytes:
    """Project one verified cut. Never enumerate or extend coverage from neighbouring tiles."""
    if hashlib.sha256(payload).hexdigest() != digest:
        raise ValueError("Invalid window digest")
    parent = json.loads(payload)["parent"]
    data = WaterSnapshot(payload, revision=digest, parent=parent).registered_view()
    view = data["view"]
    w, h = view["span_km"], view["span_km_y"]
    spacing = spacing_m(data)
    side = min(1024, max(256, math.ceil(max(w, h) * 1000 / spacing)))
    width, height = (max(1, round(side * span / max(w, h))) for span in (w, h))
    fields = project_view(data, width, height)
    mask = np.select([fields["ocean"], fields["lakes"]], [1, 2], default=0)
    lines, flow, regime = river_segments(data)
    lines -= np.array([w, h]) / 2
    packet: dict[str, Any] = {
        "version": 1,
        "planet": data["planet"],
        "digest": digest,
        "parent": parent,
        "pair": data.get("pair"),
        "tier": data["tier"],
        "display": data["state"] == "display",
        "view": view,
        "spacing": spacing,
        "sea": data["sea_level_m"],
        "width": width,
        "height": height,
        "elevation": fields["elevation_m"].astype("<f4").tobytes(),
        "mask": mask.astype("u1").tobytes(),
        "segments": lines[..., ::-1].astype("<f4").tobytes(),
        "flow": flow.astype("<f4").tobytes(),
        "width_m": hydraulic_width_m(flow).astype("<f4").tobytes(),
        "regime": regime.tobytes(),
    }
    if flight is not None:
        packet["radius"] = data["grid"]["radius_km"]
        packet["lake_levels"] = fields["lake_level_m"][mask == 2].astype("<f4").tobytes()
        if data.get("pair") and "face_pixels" in data["grid"] and side <= 512:
            packet["surround"] = _flight_ground(flight, data, width, height)
    return bytes(msgpack.packb(packet, use_bin_type=True))


def _flight_ground(manager: MapManager, data: dict[str, Any], width: int, height: int) -> bytes:
    """A bounded terrain-only skirt. Never extend a registered river or lake into it."""
    from .cube_drainage import _indices
    from .cube_grid import interpolate, inverse
    from .cube_pair import CubePair
    from .cube_snapshot import TIERS
    from .pyramid_view import _geometry
    from .td_canvas import unit_vectors
    from .terrain_pyramid import TerrainPyramid

    scope = manager.world_dir
    if manager.branch:
        scope = scope / "branches" / manager.branch
    store = TerrainPyramid.for_preview(scope / "maps" / data["planet"], data["parent"])
    grid = store.grid
    if grid is None or store.elevation_m is None:
        raise ValueError("Missing cube root")
    pair = CubePair.open(store, data["pair"])
    # Even margins keep every sample in the registered window exactly on the sheet lattice.
    view = data["view"]
    x = (np.arange(width * 2) + 0.5 - width) * view["span_km"] / width
    y = (height - np.arange(height * 2) - 0.5) * view["span_km_y"] / height
    lat, lon = _geometry(data).xy_to_latlon(*np.meshgrid(x, y))
    faces, coords = inverse(unit_vectors(lat, lon))
    root = store.elevation_m.ravel()
    result = interpolate(faces, coords, grid.level(1).size, lambda ids: root[ids])
    for depth in range(2, TIERS.index(data["tier"]) + 2):
        level = pair.manifest["levels"][depth - 2]
        with np.load(pair.directory / level["file"], allow_pickle=False) as archive:
            pixels = archive["pixels"]
            ground = archive["ground_m"]

        def sample(
            ids: np.ndarray, pixels: np.ndarray = pixels, ground: np.ndarray = ground
        ) -> np.ndarray:
            slots = _indices(pixels, ids)
            return np.where(slots < 0, np.nan, ground[slots])

        fine = interpolate(faces, coords, grid.level(depth).size, sample)
        # Missing stencils retain the verified parent, including at face corners.
        np.copyto(result, fine, where=np.isfinite(fine))
    return result.astype("<f4").tobytes()
