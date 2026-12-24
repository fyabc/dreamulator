"""Resolve the shared mountain load into sparse, area-weighted fold belts on the sphere."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.ndimage import gaussian_filter, map_coordinates
from scipy.spatial import Delaunay, cKDTree

from .display_raster import _encode_dem
from .fold_fronts import fold_exchange, rank_exchange, shortening_fronts
from .orogen_profile import _PRO_SLOPE_DEG, _REFERENCE_CRUST_KM
from .orogen_surface import MountainSources, section_load
from .plate_transport import _unit
from .ridge_surface import _positions, _window

if TYPE_CHECKING:
    from .display_raster import DisplayFields
    from .ridge_surface import RidgeSurface

_FOLD_SPACING_KM = 60.0


@dataclass(frozen=True)
class Receipts:
    pixel: np.ndarray
    section: np.ndarray
    height_m: np.ndarray
    side: np.ndarray


def _receipts(sources: MountainSources, radius: float, shape: tuple[int, int]) -> Receipts:
    """Enumerate only the pixels in finite strips, including strips crossing the date line."""
    pixels, owners, loads, directions = [], [], [], []
    for row in np.flatnonzero(sources.peak_m > 0).tolist():
        start, end = sources.toe_km[row], sources.extent_km[row]
        width = sources.length_km[row] / 2 + 4 * _REFERENCE_CRUST_KM
        count = max(1, int(np.ceil((end - start) / (2 * width))))
        bounds = np.linspace(start, end, count + 1)
        for left, right in zip(bounds[:-1], bounds[1:], strict=True):
            reach = sources.reach_km(row, max(abs(left), abs(right)))
            phase = (left + right) / (2 * radius)
            centre = sources.centre[row] * np.cos(phase) + sources.normal[row] * np.sin(phase)
            cap = min(np.pi, np.hypot(reach, (right - left) / 2) / radius)
            candidates = _window(centre, cap, shape)
            slots, height, across = section_load(
                sources, row, _positions(candidates, shape), radius
            )
            valid = (across >= left) & (across < right)
            pixels.append(candidates[slots[valid]])
            owners.append(np.full(valid.sum(), row, dtype=np.int32))
            loads.append(height[valid])
            directions.append(np.where(across[valid] < 0, -1, 1).astype(np.int8))
    if not pixels:
        return Receipts(np.empty(0, int), np.empty(0, int), np.empty(0), np.empty(0))
    return Receipts(*(np.concatenate(parts) for parts in (pixels, owners, loads, directions)))


def _material_limit(surface: RidgeSurface, points: np.ndarray, pitch: float) -> np.ndarray:
    """Limit recoverable load by the flank slope times distance to the continuous crust edge."""
    atlas = surface.state.atlas
    geometry = atlas.geometry
    land = atlas.source[geometry.neighbours] > 0
    edge = geometry.endpoints[land[:, 0] != land[:, 1]]
    if not len(edge):
        return np.full(len(points), np.inf if land.any() else 0.0)
    first, last = atlas.mesh.vertices[edge].transpose(1, 0, 2)
    radius = surface.config.radius_km
    length = np.linalg.norm(last - first, axis=1) * radius
    count = np.maximum(1, np.ceil(length / pitch).astype(int))
    row = np.repeat(np.arange(len(edge)), count)
    part = (np.arange(len(row)) - np.repeat(count.cumsum() - count, count)) / count[row]
    samples = _unit(first[row] + (last[row] - first[row]) * part[:, None])
    coast = atlas.margin.apply(atlas.joints.apply(samples)) @ atlas.rotation.T
    distance = cKDTree(coast).query(points)[0] * radius
    return np.asarray(
        np.where(
            atlas.sources_at(points) > 0, distance * 1000 * np.tan(np.radians(_PRO_SLOPE_DEG)), 0
        )
    )


def _candidates(query: np.ndarray, rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray]:
    """Seed a separated network in the footprint, rather than its whole bounding rectangle."""
    spacing = _FOLD_SPACING_KM / 1.5
    cells = np.unique(np.floor(query / spacing).astype(int), axis=0)
    offsets = np.mgrid[-1:2, -1:2].reshape(2, -1).T
    cover = np.unique((cells[:, None] + offsets).reshape(-1, 2), axis=0)
    grid: dict[tuple[int, int], list[np.ndarray]] = {}
    vertices = []
    for index in rng.permutation(len(cover) * 12):
        column, row = cover[index % len(cover)]
        point = (cover[index % len(cover)] + rng.random(2)) * spacing
        neighbours = (
            other
            for left in range(column - 1, column + 2)
            for top in range(row - 1, row + 2)
            for other in grid.get((left, top), ())
        )
        if any(
            (point[0] - other[0]) ** 2 + (point[1] - other[1]) ** 2 < spacing**2
            for other in neighbours
        ):
            continue
        vertices.append(point)
        grid.setdefault((column, row), []).append(point)
    points = np.asarray(vertices)
    if len(points) < 3:
        return points, np.empty((0, 2), dtype=int)
    triangles = np.sort(Delaunay(points).simplices, axis=1)
    edges = np.unique(triangles[:, [[0, 1], [0, 2], [1, 2]]].reshape(-1, 2), axis=0)
    length = np.linalg.norm(points[edges[:, 1]] - points[edges[:, 0]], axis=1)
    return points, edges[length <= 2 * spacing]


def _zones(
    query: np.ndarray, volume: np.ndarray, area: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Compare local crust-scale load to regional load in an equal-area projection."""
    step = _REFERENCE_CRUST_KM / 3
    xy = (query - query.min(axis=0)) / step
    shape = tuple(np.ceil(xy.max(axis=0)).astype(int) + 1)
    cells = tuple(np.rint(xy).astype(int).T)
    grid = np.zeros((*shape, 2))
    np.add.at(grid, cells, np.column_stack((volume, area)))
    fields = []
    for radius in (_REFERENCE_CRUST_KM, _FOLD_SPACING_KM):
        smooth = gaussian_filter(grid, (radius / step, radius / step, 0), mode="constant")
        density = np.divide(
            smooth[..., 0], smooth[..., 1], out=np.zeros(shape), where=smooth[..., 1] > 0
        )
        fields.append(map_coordinates(density, xy.T, order=1, mode="nearest"))
    local, regional = fields
    rank = rank_exchange(volume, regional)
    gate = 1 + 2 * np.divide(rank, volume, out=np.zeros_like(rank), where=volume > 0)
    return local - regional, np.clip(gate, 0, 1)


def _front_endpoints(
    xy_km: np.ndarray, pole: np.ndarray, basis: np.ndarray, radius_km: float
) -> np.ndarray:
    """Invert the local Lambert equal-area frame used to select the fold network."""
    scaled = xy_km / radius_km
    square = np.sum(scaled**2, axis=-1, keepdims=True)
    return np.asarray((1 - square / 2) * pole + np.sqrt(1 - square / 4) * (scaled @ basis))


def _folds(
    surface: RidgeSurface,
    sources: MountainSources,
    group: np.ndarray,
    index: np.ndarray,
    points: np.ndarray,
    area: np.ndarray,
    load: np.ndarray,
    side: np.ndarray,
    pitch: float,
    room: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    config = surface.config
    rows, inverse = np.unique(group, return_inverse=True)
    normal = sources.normal[rows]
    centres = sources.centre[rows]
    pole = _unit(sources.length_km[rows] @ centres)
    east = _unit(np.cross(pole, np.eye(3)[np.argmin(abs(pole))]))
    basis = np.stack((east, np.cross(pole, east)))
    query = (points @ basis.T) * (
        config.radius_km * np.sqrt(2 / np.maximum(1e-12, 1 + points @ pole))
    )[:, None]
    plates = surface.state.omega_rad_yr
    velocity = np.cross(plates[sources.lower[rows]] - plates[sources.upper[rows]], centres)
    axis = _unit(velocity) + normal
    depth = 2 * (1 + centres @ pole)
    projected = _unit((axis - centres * ((axis @ pole) / depth)[:, None]) @ basis.T)
    outward = _unit((normal - centres * ((normal @ pole) / depth)[:, None]) @ basis.T)
    tensor = np.column_stack(
        (projected[:, 0] ** 2 - projected[:, 1] ** 2, 2 * projected[:, 0] * projected[:, 1])
    )
    volume = load * area[index]
    total = np.bincount(index, weights=volume, minlength=len(area))
    moment = np.zeros((len(points), 2))
    facing = np.zeros_like(moment)
    fraction = volume / total[index]
    np.add.at(moment, index, tensor[inverse] * fraction[:, None])
    np.add.at(facing, index, outward[inverse] * (fraction * side)[:, None])
    rng = np.random.default_rng(
        [
            config.seed,
            int(sources.lower[rows[0]]),
            int(sources.upper[rows[0]]),
            int(sources.collision[rows[0]]),
        ]
    )
    vertices, edges = _candidates(query, rng)
    fronts = shortening_fronts(
        vertices,
        edges,
        rng.random(len(vertices)),
        query=query,
        amount=total,
        moment=moment,
        facing=facing,
        spacing_km=_FOLD_SPACING_KM,
        pitch_km=pitch,
    )
    contrast, gate = _zones(query, total, area)
    available = room * (1 - config.orogen_relief_localization * (1 - gate))
    change = np.zeros_like(volume)
    breaks = np.flatnonzero(np.diff(group)) + 1
    for start, stop in zip(np.r_[0, breaks], np.r_[breaks, len(group)], strict=True):
        slots = index[start:stop]
        change[start:stop] = fold_exchange(
            volume[start:stop], available[slots], fronts.factor[slots], contrast[slots]
        )
    endpoints = vertices.reshape(-1, 2)[edges[fronts.selected]]
    lines = _front_endpoints(endpoints, pole, basis, config.radius_km)
    return config.orogen_relief_strength * change / area[index], lines


def apply_mountains(
    surface: RidgeSurface,
    codes: np.ndarray,
    fields: DisplayFields,
    fold_fields: dict[str, np.ndarray] | None = None,
) -> dict[str, int | float]:
    sources = surface.seafloor.mountains
    native = surface.seafloor.native_orogen_m
    assert sources is not None and native is not None
    config = surface.config
    radius = config.radius_km
    pitch = np.pi * radius / codes.shape[0]
    if fold_fields is not None:
        fold_fields.update(
            fold_xyz=np.empty((0, 2, 3)),
            fold_plates=np.empty((0, 2), dtype=int),
            fold_collision=np.empty(0, dtype=bool),
        )
    receipts = _receipts(sources, radius, codes.shape)
    if not len(receipts.pixel):
        return {"pixels": 0, "sections": len(sources.first), "fold_fronts": 0}
    pixel, index = np.unique(receipts.pixel, return_inverse=True)
    points = _positions(pixel, codes.shape)
    area = pitch**2 * np.sqrt(np.maximum(0, 1 - points[:, 1] ** 2))
    limit = _material_limit(surface, points, pitch)
    rows = receipts.section
    ocean = ~sources.collision[rows]
    valid = limit[index] > 0
    if ocean.any():
        slots, inverse = np.unique(index[ocean], return_inverse=True)
        owner = surface.state.atlas.plates_at(points[slots])
        valid[ocean] &= owner[inverse] == sources.upper[rows[ocean]]
    load = np.where(valid, receipts.height_m, 0)
    gross = np.bincount(index, weights=load, minlength=len(pixel))
    cap = np.bincount(index, weights=load * sources.cap_m[rows], minlength=len(pixel))
    cap = np.divide(cap, gross, out=np.ones_like(cap), where=gross > 0)
    target = np.minimum(gross, np.minimum(cap, limit))
    scale = np.divide(target, gross, out=np.zeros_like(target), where=gross > 0)
    load *= scale[index]
    room = np.clip(1 - target / cap, 0, 1)
    keys = np.column_stack((sources.lower, sources.upper, sources.collision))
    pairs, group = np.unique(keys, axis=0, return_inverse=True)
    segments = []
    owners = []
    fronts = 0
    residual = 0.0
    if config.orogen_relief_strength > 0:
        for code in np.unique(group):
            selected = np.flatnonzero((group[rows] == code) & (load > 0))
            if not len(selected):
                continue
            slots, local = np.unique(index[selected], return_inverse=True)
            change, lines = _folds(
                surface,
                sources,
                rows[selected],
                local,
                points[slots],
                area[slots],
                load[selected],
                receipts.side[selected],
                pitch,
                room[slots],
            )
            fronts += len(lines)
            if fold_fields is not None and len(lines):
                segments.append(lines)
                owners.append(np.full(len(lines), code, dtype=int))
            residual += abs(float(change @ area[index[selected]])) / 1000
            np.add.at(target, index[selected], change)
    if fold_fields is not None and segments:
        identity = pairs[np.concatenate(owners)]
        fold_fields.update(
            fold_xyz=np.concatenate(segments),
            fold_plates=identity[:, :2],
            fold_collision=identity[:, 2].astype(bool),
        )
    linear = fields.c1.linear
    offset = fields.elevation_min_m
    step = (fields.elevation_max_m - offset) / 65535
    changed = 0
    for start in range(0, len(pixel), 65536):
        batch = slice(start, start + 65536)
        address = pixel[batch]
        faces, bary = linear.locate(points[batch])
        nodes = linear.faces[faces]
        recovery = np.minimum(limit[batch], gross[batch])[:, None]
        correction = target[batch, None] - np.minimum(native[nodes], recovery)
        delta = surface.seafloor.response(nodes, bary, correction)
        original = codes.flat[address]
        result = _encode_dem(original * step + offset + delta, fields)
        codes.flat[address] = result
        changed += int(np.count_nonzero(original != result))
    return {
        "pixels": changed,
        "sections": len(sources.first),
        "fold_fronts": fronts,
        "collision_receivers": int(len(np.unique(index[valid & ~ocean]))),
        "upper_receivers": int(len(np.unique(index[valid & ocean]))),
        "fold_residual_km3": residual,
    }
