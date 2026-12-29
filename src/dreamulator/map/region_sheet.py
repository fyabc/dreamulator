"""Bounded presentation raster and native river vectors for a published window."""

from __future__ import annotations

import gzip
import hashlib
import json
import math
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .cube_grid import CubeGrid
    from .cube_pair import CubePair
    from .manager import MapManager
    from .terrain_pyramid import TerrainPyramid

import msgpack
import numpy as np

from .channel_width import hydraulic_width_m
from .pyramid_view import project_view, river_segments, spacing_m
from .water_snapshot import WaterSnapshot


def _river_packet(lines: np.ndarray, flow: np.ndarray, regime: np.ndarray) -> dict[str, bytes]:
    return {
        "segments": lines[..., ::-1].astype("<f4").tobytes(),
        "flow": flow.astype("<f4").tobytes(),
        "width_m": hydraulic_width_m(flow).astype("<f4").tobytes(),
        "regime": regime.astype("u1").tobytes(),
    }


def window_side(span_km: float, spacing: float) -> int:
    """Shared sample count for the long side of a projected region."""
    return min(1024, max(256, math.ceil(span_km * 1000 / spacing)))


def region_sheet(payload: bytes, digest: str, *, flight: MapManager | None = None) -> bytes:
    """Project one verified cut. Never enumerate or extend coverage from neighbouring tiles."""
    if hashlib.sha256(payload).hexdigest() != digest:
        raise ValueError("Invalid window digest")
    parent = json.loads(payload)["parent"]
    data = WaterSnapshot(payload, revision=digest, parent=parent).registered_view()
    view = data["view"]
    w, h = view["span_km"], view["span_km_y"]
    spacing = spacing_m(data)
    side = window_side(max(w, h), spacing)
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
        **_river_packet(lines, flow, regime),
    }
    packet["lake_levels"] = fields["lake_level_m"][mask == 2].astype("<f4").tobytes()
    if flight is None and has_ground(data):
        packet["ground"] = True
        packet["lod"] = True
    if flight is not None:
        packet["radius"] = data["grid"]["radius_km"]
        if data.get("pair") and "face_pixels" in data["grid"] and side <= 512:
            # Reserve an unblended collar for inlets crossing the cut. Otherwise the
            # coarse land surface can close a strait before the fine data ends.
            ocean = fields["ocean"]
            coastal = ocean[[0, -1]].any() or ocean[:, [0, -1]].any()
            scale = 3 if coastal else 2
            packet["surround"] = _flight_ground(flight, data, width, height, scale)
    return bytes(msgpack.packb(packet, use_bin_type=True))


def has_ground(data: dict[str, Any]) -> bool:
    return bool(data.get("pair") and "face_pixels" in data["grid"] and data["tier"] != "truth")


def _ground_source(manager: MapManager, data: dict[str, Any]) -> tuple[TerrainPyramid, CubePair]:
    from .cube_pair import CubePair
    from .terrain_pyramid import TerrainPyramid

    scope = manager.world_dir
    if manager.branch:
        scope = scope / "branches" / manager.branch
    store = TerrainPyramid.for_preview(scope / "maps" / data["planet"], data["parent"])
    grid = store.grid
    if grid is None or store.elevation_m is None:
        raise ValueError("Missing cube root")
    pair = CubePair.open(store, data["pair"])
    return store, pair


def _level_samples(
    pair: CubePair,
    depth: int,
    size: int,
    faces: np.ndarray,
    coords: np.ndarray,
    *,
    sea: np.ndarray | None = None,
    lakes: np.ndarray | None = None,
) -> np.ndarray:
    """Use identical native four-point support for regional and flight views."""
    from .cube_drainage import _indices
    from .cube_grid import interpolate

    level = pair.manifest["levels"][depth - 2]
    with np.load(pair.directory / level["file"], allow_pickle=False) as archive:
        pixels = archive["pixels"]
        ground = archive["ground_m"]
        if sea is not None:
            from .world_hydrology import OCEAN

            # A dry cell routed to a lake is not part of its surface.
            cols, rows = np.moveaxis(np.minimum((coords * size).astype(np.int64), size - 1), -1, 0)
            slots = _indices(pixels, (faces * size + rows) * size + cols)
            body = archive["receiving_body"][slots]
            local = (slots >= 0) & (archive["outside_parent"][slots] < 0)
            sea[:] = local & (body == OCEAN)
            if lakes is not None:
                lakes[:] = local & (body < 0) & (body != OCEAN)

    def sample(ids: np.ndarray) -> np.ndarray:
        slots = _indices(pixels, ids)
        return np.where(slots < 0, np.nan, ground[slots])

    return interpolate(faces, coords, size, sample)


def _flight_ground(
    manager: MapManager, data: dict[str, Any], width: int, height: int, scale: int
) -> bytes:
    """A bounded terrain-only skirt. Never extend a registered river or lake into it."""
    from .cube_grid import interpolate, inverse
    from .cube_snapshot import TIERS
    from .pyramid_view import _geometry
    from .td_canvas import unit_vectors

    store, pair = _ground_source(manager, data)
    grid = store.grid
    assert grid is not None and store.elevation_m is not None
    view = data["view"]
    cols, rows = width * scale, height * scale
    x = (np.arange(cols) + 0.5 - cols / 2) * view["span_km"] / width
    y = (rows / 2 - np.arange(rows) - 0.5) * view["span_km_y"] / height
    lat, lon = _geometry(data).xy_to_latlon(*np.meshgrid(x, y))
    faces, coords = inverse(unit_vectors(lat, lon))
    root = store.elevation_m.ravel()
    result = interpolate(faces, coords, grid.level(1).size, lambda ids: root[ids])
    for depth in range(2, TIERS.index(data["tier"]) + 2):
        fine = _level_samples(pair, depth, grid.level(depth).size, faces, coords)
        # Missing stencils retain the verified parent, including at face corners.
        np.copyto(result, fine, where=np.isfinite(fine))
    return result.astype("<f4").tobytes()


def _context_level(
    pair: CubePair, data: dict[str, Any], depth: int, grid: CubeGrid
) -> dict[str, Any]:
    """Bound the per-window working set even when a pair retains distant cores."""
    from scipy.ndimage import distance_transform_edt

    from .cube_grid import Tile, direction, inverse
    from .cube_snapshot import TIERS
    from .pyramid_view import _geometry
    from .td_canvas import unit_vectors

    size = grid.level(depth).size
    radius = data["grid"]["radius_km"]
    step = math.pi * radius / (2 * size)
    half = min(512, size)
    # Avoid projecting a million mostly empty cells for a small, coarse parent.
    geometry = _geometry(data)
    vertices = []
    for address in pair.manifest["levels"][depth - 2]["tiles"]:
        face, x0, y0, x1, y1 = grid.bounds(Tile(*address))
        vertices.append(
            direction(face, np.array([x0, x1, x0, x1]) / size, np.array([y0, y0, y1, y1]) / size)
        )
    x, y, z = np.concatenate(vertices).T
    east, north = geometry.latlon_to_xy(np.degrees(np.arcsin(z)), np.degrees(np.arctan2(y, x)))

    def axis(values: np.ndarray) -> tuple[int, np.ndarray]:
        first = max(-half, math.floor(float(values.min()) / step) - 3)
        last = min(half, math.ceil(float(values.max()) / step) + 3)
        return first, (np.arange(first, last) + 0.5) * step

    x0, x_axis = axis(east)
    y0, y_axis = axis(-north)
    lat, lon = geometry.xy_to_latlon(*np.meshgrid(x_axis, -y_axis))
    faces, coords = inverse(unit_vectors(lat, lon))
    sea = np.empty_like(faces, dtype=bool)
    lakes = np.empty_like(sea)
    z = _level_samples(pair, depth, size, faces, coords, sea=sea, lakes=lakes)
    valid = np.isfinite(z)
    rows, cols = np.nonzero(valid)
    if not rows.size:
        raise ValueError("Missing joint terrain around window")
    left, top = int(cols.min()), int(rows.min())
    crop = np.s_[top : rows.max() + 1, left : cols.max() + 1]
    z, valid = z[crop], valid[crop]
    # Only the outer few samples blend with the next coarser layer. Holes stay
    # transparent, including incomplete interpolation stencils at a face seam.
    distance = distance_transform_edt(np.pad(valid, 1))[1:-1, 1:-1]
    alpha = np.minimum(distance / 8, 1)
    low, high = float(z[valid].min()), float(z[valid].max())
    quantum = (high - low) / 65535
    values = np.zeros(z.shape, dtype="<u2")
    if quantum:
        values[valid] = np.rint((z[valid] - low) / quantum).astype("<u2")
    return {
        "tier": TIERS[depth - 1],
        "step": step,
        "left": left + x0,
        "top": top + y0,
        "width": z.shape[1],
        "height": z.shape[0],
        "low": low,
        "quantum": quantum,
        "values": values.tobytes(),
        "marine": np.packbits(sea[crop], bitorder="little").tobytes(),
        "lakes": _pack_lakes(lakes[crop] & valid),
        "alpha": np.rint(alpha * 255).astype("u1").tobytes(),
    }


def _pack_lakes(mask: np.ndarray) -> bytes:
    return np.packbits(mask, bitorder="little").tobytes() if mask.any() else b""


def _root_lakes(store: TerrainPyramid, data: dict[str, Any]) -> dict[str, Any]:
    """Sample registered lake beds within the river cap, at half a root pitch."""
    from .cube_grid import inverse
    from .pyramid_view import _geometry
    from .region_rivers import root_angle
    from .td_canvas import unit_vectors
    from .world_hydrology import OCEAN

    grid = store.grid
    assert grid is not None
    size = grid.level(1).size
    geometry = _geometry(data)
    radius = root_angle(size) * grid.radius_km
    half = min(512, 2 * size)
    step = radius / half
    axis = (np.arange(-half, half) + 0.5) * step
    mask = np.zeros((len(axis), len(axis)), dtype=bool)
    bodies = store.water.bodies
    for row in range(0, len(axis), 64):
        x, y = np.meshgrid(axis, -axis[row : row + 64])
        inside = x**2 + y**2 <= radius**2
        lat, lon = geometry.xy_to_latlon(x[inside], y[inside])
        faces, uv = inverse(unit_vectors(lat, lon))
        cols, rows = np.minimum((uv * size).astype(np.int64), size - 1).T
        body = bodies[faces, rows, cols]
        mask[row : row + 64][inside] = (body < 0) & (body != OCEAN)
    return {"size": len(axis), "step": step, "bits": _pack_lakes(mask)}


def region_overview(manager: MapManager, planet: str, parent: str) -> bytes:
    """One transferable river network and native water masks per checked root."""
    from .cube_grid import FRAMES
    from .published_terrain import pyramid_root
    from .region_rivers import overview_rivers
    from .terrain_pyramid import TerrainPyramid
    from .world_hydrology import OCEAN

    if any(
        not value or value in {".", ".."} or any(c in value for c in "/\\:")
        for value in (planet, manager.branch or "base")
    ):
        raise ValueError("Invalid overview planet")
    scope = manager.world_dir
    if manager.branch:
        scope = scope / "branches" / manager.branch
    directory = scope / "maps" / planet
    if (pyramid_root(directory) / "current").read_text(encoding="utf-8").strip() != parent:
        raise ValueError("Stale overview")
    store = TerrainPyramid.for_preview(directory, parent)
    grid = store.grid
    if grid is None:
        raise ValueError("Missing cube root")
    size = grid.level(1).size
    packet = {
        "version": 1,
        "parent": parent,
        "radius": grid.radius_km,
        "size": size,
        "frames": FRAMES.tolist(),
        "lakes": b"".join(
            np.packbits((face < 0) & (face != OCEAN), bitorder="little").tobytes()
            for face in store.water.bodies
        ),
        **overview_rivers(store.water, size),
    }
    return gzip.compress(msgpack.packb(packet, use_bin_type=True), compresslevel=3, mtime=0)


def region_ground(
    manager: MapManager, payload: bytes, digest: str, *, tier: str | None = None
) -> bytes:
    """Display context for one registered cut. The sheet remains independently usable."""
    from .cube_snapshot import TIERS
    from .region_rivers import river_chart

    if hashlib.sha256(payload).hexdigest() != digest:
        raise ValueError("Invalid window digest")
    data = json.loads(payload)
    if not has_ground(data):
        raise ValueError("Missing cube terrain")
    store, pair = _ground_source(manager, data)
    grid = store.grid
    assert grid is not None
    depth = TIERS.index(data["tier"]) + 1
    if grid.level(depth).size != data["grid"]["face_pixels"]:
        raise ValueError("Inconsistent window and terrain grids")
    if tier is not None:
        if tier not in TIERS[1:depth]:
            raise ValueError("Invalid display tier")
        depth = TIERS.index(tier) + 1
    lines, flow, seasonal, tiers = river_chart(store, pair, data, depth)
    # Split assets carry one elevation band and the complete graph at its
    # display resolution. Coarser bands stay usable while zooming back in.
    start = depth if tier else 2
    levels = [_context_level(pair, data, d, grid) for d in range(start, depth + 1)]
    packet = {
        "version": 1,
        "digest": digest,
        "parent": data["parent"],
        "pair": data["pair"],
        "radius": grid.radius_km,
        "levels": levels,
        **({"root_lakes": _root_lakes(store, data)} if start == 2 else {}),
        **({"lod": tier} if tier else {}),
        "rivers": {
            "tier": TIERS[depth - 1],
            "depths": tiers.tobytes(),
            "spacing_m": [
                math.pi * grid.radius_km * 1000 / (2 * grid.level(d).size)
                for d in range(1, depth + 1)
            ],
            **_river_packet(lines, flow, seasonal),
        },
    }
    return bytes(msgpack.packb(packet, use_bin_type=True))
