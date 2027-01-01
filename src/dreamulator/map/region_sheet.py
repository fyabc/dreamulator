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
            packet["surround"], packet["surround_water"] = _flight_ground(
                flight, data, width, height, scale
            )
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
    bodies: np.ndarray | None = None,
    datum: float | None = None,
) -> np.ndarray:
    """Use identical native four-point support for regional and flight views."""
    from .cube_drainage import _indices
    from .cube_grid import interpolate

    level = pair.manifest["levels"][depth - 2]
    with np.load(pair.directory / level["file"], allow_pickle=False) as archive:
        pixels = archive["pixels"]
        ground = archive["ground_m"]
        if sea is not None or bodies is not None:
            from .world_hydrology import OCEAN

            # A dry cell routed to a lake is not part of its surface.
            cols, rows = np.moveaxis(np.minimum((coords * size).astype(np.int64), size - 1), -1, 0)
            slots = _indices(pixels, (faces * size + rows) * size + cols)
            codes = np.where(archive["outside_parent"] < 0, archive["receiving_body"], 0)
            if "dry_budget_km2" in archive:
                codes[archive["dry_budget_km2"] >= 0] = 0
            body = codes[slots]
            local = slots >= 0
            if bodies is not None:
                bodies[:] = np.where(local, body, 0)
            if sea is not None:
                sea[:] = local & (body == OCEAN)
            if lakes is not None:
                lakes[:] = local & (body < 0) & (body != OCEAN)

    def sample(ids: np.ndarray) -> np.ndarray:
        slots = _indices(pixels, ids)
        z = np.where(slots < 0, np.nan, ground[slots])
        if bodies is not None:
            return np.column_stack((z, codes[slots] == OCEAN))
        return z

    if bodies is None:
        return interpolate(faces, coords, size, sample)
    assert datum is not None
    return _coastal_heights(interpolate(faces, coords, size, sample, channels=2), bodies, datum)


def _coastal_heights(samples: np.ndarray, bodies: np.ndarray, datum: float) -> np.ndarray:
    """Trace sea level only in mixed ocean/land stencils. Never flood inland basins."""
    from .world_hydrology import OCEAN

    heights, fraction = samples[..., 0], samples[..., 1]
    mixed = (fraction > 1e-7) & (fraction < 1 - 1e-7)
    coast = mixed & ((bodies == OCEAN) | (bodies >= 0))
    bodies[coast] = np.where(heights[coast] < datum, OCEAN, 0)
    return heights


def _flight_lake_levels(
    codes: np.ndarray, root_levels: np.ndarray, local_lakes: dict[str, Any]
) -> np.ndarray:
    """Resolve only the lakes visible in this flight, in mask order."""
    keys, inverse = np.unique(codes, return_inverse=True)
    levels = np.empty(len(keys))
    for index, code in enumerate(keys):
        if str(code) in local_lakes:
            lake = local_lakes[str(code)]
            level = lake.get("level_m") if isinstance(lake, dict) else None
            if not isinstance(level, (int, float)) or not math.isfinite(level):
                raise ValueError(f"Missing or invalid local lake level for lake/{-int(code)}")
            levels[index] = level
        elif 0 < -int(code) <= len(root_levels):
            levels[index] = root_levels[-int(code) - 1]
        else:
            raise ValueError(f"Missing local lake level for lake/{-int(code)}")
    if not np.isfinite(levels).all():
        raise ValueError("Invalid root lake level")
    return levels[inverse]


def _flight_ground(
    manager: MapManager, data: dict[str, Any], width: int, height: int, scale: int
) -> tuple[bytes, dict[str, bytes]]:
    """Use the cut's own pyramid for both the outer terrain and connected water."""
    from .cube_grid import interpolate, inverse
    from .cube_snapshot import TIERS
    from .pyramid_view import _geometry
    from .region_rivers import river_chart
    from .td_canvas import unit_vectors
    from .world_hydrology import OCEAN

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
    size = grid.level(1).size
    water = store.water
    codes = water.bodies.ravel()
    datum = data["sea_level_m"]
    samples = interpolate(
        faces,
        coords,
        size,
        lambda ids: np.column_stack((root[ids], codes[ids] == OCEAN)),
        channels=2,
    )
    col, row = np.moveaxis(np.minimum((coords * size).astype(np.int64), size - 1), -1, 0)
    bodies = water.bodies[faces, row, col]
    result = _coastal_heights(samples, bodies, datum)
    child = np.empty_like(bodies)
    source = np.ones(bodies.shape, dtype=np.uint8)
    depth = TIERS.index(data["tier"]) + 1
    for d in range(2, depth + 1):
        fine = _level_samples(pair, d, grid.level(d).size, faces, coords, bodies=child, datum=datum)
        # Missing stencils retain the same parent for both fields at face corners.
        valid = np.isfinite(fine)
        np.copyto(result, fine, where=valid)
        np.copyto(bodies, child, where=valid)
        source[valid] = d
    lakes = (bodies < 0) & (bodies != OCEAN)
    mask = np.where(lakes, 2, bodies == OCEAN).astype("u1")
    lake_source = source[lakes]
    lake_codes = bodies[lakes]
    levels = np.empty(len(lake_codes))
    for tier in np.unique(lake_source):
        audit = pair.manifest["levels"][int(tier) - 2]["audit"] if tier > 1 else {}
        selected = lake_source == tier
        levels[selected] = _flight_lake_levels(
            lake_codes[selected], water.lake_levels_m, audit.get("local_lakes", {})
        )

    # Keep whole reaches, including wide banks whose centreline misses the frame.
    lines, flow, seasonal, _ = river_chart(store, pair, data, depth)
    half = np.array([view["span_km"], view["span_km_y"]]) * scale / 2
    bounds = half + hydraulic_width_m(flow)[:, None] / 2000 + spacing_m(data) / 1000
    keep = ((lines.min(axis=1) <= bounds) & (lines.max(axis=1) >= -bounds)).all(axis=1)
    return result.astype("<f4").tobytes(), {
        "mask": mask.tobytes(),
        "lake_levels": levels.astype("<f4").tobytes(),
        **_river_packet(lines[keep], flow[keep], seasonal[keep]),
    }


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
