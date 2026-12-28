"""Bounded presentation raster and native river vectors for a published window."""

from __future__ import annotations

import hashlib
import json
import math
from typing import Any

import msgpack
import numpy as np

from .pyramid_view import project_view, river_segments, spacing_m
from .water_snapshot import WaterSnapshot


def region_sheet(payload: bytes, digest: str) -> bytes:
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
        "regime": regime.tobytes(),
    }
    return bytes(msgpack.packb(packet, use_bin_type=True))
