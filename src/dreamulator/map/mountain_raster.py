"""Resolve the shared mountain load into sparse, area-weighted fold belts on the sphere."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.ndimage import gaussian_filter, map_coordinates
from scipy.spatial import Delaunay, cKDTree

from . import cube_grid, mountain_collision
from ._kernel_runtime import njit
from ._material_blocks import relief_blocks
from .cube_grid import face_areas_km2
from .display_raster import _encode_dem
from .fold_fronts import fold_exchange, rank_exchange, shortening_fronts
from .orogen_profile import _PRO_SLOPE_DEG, _REFERENCE_CRUST_KM
from .orogen_surface import MountainSources, section_load
from .plate_transport import _unit
from .ridge_surface import _positions, _strip_pixels, _window

if TYPE_CHECKING:
    from .display_raster import DisplayFields
    from .ridge_surface import RidgeSurface

_FOLD_SPACING_KM = mountain_collision.SPACING_KM


@dataclass(frozen=True)
class Receipts:
    pixel: np.ndarray
    section: np.ndarray
    height_m: np.ndarray
    side: np.ndarray


def _receipts(
    sources: MountainSources, radius: float, shape: tuple[int, ...], *, workers: int = 1
) -> Receipts:
    """Enumerate only the pixels in finite strips, including strips crossing the date line."""
    rows = np.flatnonzero(sources.peak_m > 0).tolist()
    if not rows:
        return Receipts(np.empty(0, int), np.empty(0, int), np.empty(0), np.empty(0))
    extent = sources.extent_km

    def section(row: int) -> list[Receipts]:
        strips: list[Receipts] = []
        start, end = sources.toe_km[row], extent[row]
        width = sources.length_km[row] / 2 + 4 * _REFERENCE_CRUST_KM
        count = max(1, int(np.ceil((end - start) / (2 * width))))
        bounds = np.linspace(start, end, count + 1)
        for left, right in zip(bounds[:-1], bounds[1:], strict=True):
            reach = sources.reach_km(row, max(abs(left), abs(right)))
            phase = (left + right) / (2 * radius)
            centre = sources.centre[row] * np.cos(phase) + sources.normal[row] * np.sin(phase)
            cap = min(np.pi, np.hypot(reach, (right - left) / 2) / radius)
            candidates = _window(centre, cap, shape)
            if len(shape) == 3:
                candidates = _strip_pixels(
                    candidates, shape[1], sources.normal[row], left / radius, right / radius
                )
            slots, height, across = section_load(
                sources, row, _positions(candidates, shape), radius, strip=(left, right)
            )
            strips.append(
                Receipts(
                    candidates[slots],
                    np.full(len(slots), row, dtype=np.int32),
                    height,
                    np.where(across < 0, -1, 1).astype(np.int8),
                )
            )
        return strips

    sections = relief_blocks(len(rows), workers, lambda batch: section(rows[batch.start]), size=1)
    pixels, owners, loads, directions = [], [], [], []
    for strips in sections:
        for strip in strips:
            pixels.append(strip.pixel)
            owners.append(strip.section)
            loads.append(strip.height_m)
            directions.append(strip.side)
    del sections
    columns = []
    for parts in (pixels, owners, loads, directions):
        columns.append(np.concatenate(parts))
        parts.clear()
    return Receipts(*columns)


def _pixel_index(ids: np.ndarray, count: int) -> tuple[np.ndarray, np.ndarray]:
    """Match sorted unique IDs and their inverse without sorting dense overlap lists."""
    if count > 2 * len(ids):
        return np.unique(ids, return_inverse=True)
    lookup = np.zeros(count, dtype=np.int32 if count <= np.iinfo(np.int32).max else np.intp)
    lookup[ids] = 1
    pixels = np.flatnonzero(lookup)
    lookup[pixels] = np.arange(len(pixels), dtype=lookup.dtype)
    return pixels, lookup[ids]


def _material_limit(
    surface: RidgeSurface, points: np.ndarray, pitch: float, workers: int = 1
) -> np.ndarray:
    """Limit recoverable load by the flank slope times distance to the continuous crust edge."""
    atlas = surface.state.atlas
    radius = surface.config.radius_km
    coast = atlas.margin_samples(pitch / radius)
    if not len(coast):
        return np.full(len(points), np.inf if atlas.source.any() else 0.0)
    sources = surface.seafloor.mountains
    assert sources is not None
    slope = 1000 * np.tan(np.radians(_PRO_SLOPE_DEG))
    reach = float(sources.cap_m.max()) / slope
    land = np.empty(len(points), dtype=bool)

    def locate(batch: slice) -> None:
        land[batch] = atlas.sources_at(points[batch]) > 0

    relief_blocks(len(points), workers, locate, size=500000)
    distance = cKDTree(coast).query(
        points[land], distance_upper_bound=reach / radius, workers=max(1, workers)
    )[0]
    limit = np.zeros(len(points))
    limit[land] = distance * radius * slope
    return limit


@njit(cache=True)
def _separated_points(
    cover: np.ndarray, order: np.ndarray, points: np.ndarray, spacing: float
) -> np.ndarray:
    """Accept candidates in draw order, linking accepted points in each occupied bin."""
    heads = {(cell[0], cell[1]): -1 for cell in cover}
    previous = np.empty(len(order), dtype=np.int64)
    accepted = np.zeros(len(order), dtype=np.bool_)
    for index, slot in enumerate(order):
        column, row = cover[slot]
        point = points[index]
        blocked = False
        for offset in range(9):
            key = (column + offset // 3 - 1, row + offset % 3 - 1)
            if key not in heads:
                continue
            other = heads[key]
            while other >= 0:
                horizontal = point[0] - points[other, 0]
                vertical = point[1] - points[other, 1]
                if horizontal**2 + vertical**2 < spacing**2:
                    blocked = True
                    break
                other = previous[other]
            if blocked:
                break
        if not blocked:
            accepted[index] = True
            previous[index] = heads[column, row]
            heads[column, row] = index
    return accepted


def _candidates(query: np.ndarray, rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray]:
    """Seed a separated network in the footprint, rather than its whole bounding rectangle."""
    spacing = _FOLD_SPACING_KM / 1.5
    cells = np.floor(query / spacing).astype(np.int64)
    origin = cells.min(axis=0) - 1
    stride = cells[:, 1].max() - origin[1] + 2
    packed = np.unique((cells - origin) @ np.array([stride, 1]))
    offsets = np.arange(-1, 2)
    covered = np.unique(packed[:, None, None] + offsets[:, None] * stride + offsets)
    cover = np.column_stack(np.divmod(covered, stride)) + origin
    order = rng.permutation(len(cover) * 12) % len(cover)
    draws = (cover[order] + rng.random((len(order), 2))) * spacing
    points = draws[_separated_points(cover, order, draws, spacing)]
    if len(points) < 3:
        return points, np.empty((0, 2), dtype=int)
    triangles = np.sort(Delaunay(points).simplices, axis=1)
    pairs = triangles[:, [[0, 1], [0, 2], [1, 2]]].reshape(-1, 2)
    packed = np.unique(pairs[:, 0].astype(np.int64) * len(points) + pairs[:, 1])
    edges = np.column_stack(np.divmod(packed, len(points))).astype(triangles.dtype)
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
    workers: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Resolve one plate pair, with receipts still in stable source-section order."""
    config = surface.config
    boundaries = np.r_[0, np.flatnonzero(group[1:] != group[:-1]) + 1, len(group)]
    rows = group[boundaries[:-1]]
    counts = np.diff(boundaries)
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
    fraction = volume / total[index]

    def weighted_sum(vectors: np.ndarray, weights: np.ndarray) -> np.ndarray:
        return np.column_stack(
            [
                np.bincount(
                    index,
                    weights=np.repeat(vectors[:, axis], counts) * weights,
                    minlength=len(points),
                )
                for axis in range(2)
            ]
        )

    moment = weighted_sum(tensor, fraction)
    facing = weighted_sum(outward, fraction * side)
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
        workers=workers,
    )
    contrast, gate = _zones(query, total, area)
    available = room * (1 - config.orogen_relief_localization * (1 - gate))
    change = np.empty_like(volume)

    def exchange(batch: slice) -> None:
        section = slice(boundaries[batch.start], boundaries[batch.stop])
        slots = index[section]
        change[section] = fold_exchange(
            volume[section], available[slots], fronts.factor[slots], contrast[slots]
        )

    relief_blocks(len(rows), workers, exchange, size=1)
    endpoints = vertices.reshape(-1, 2)[edges[fronts.selected]]
    lines = _front_endpoints(endpoints, pole, basis, config.radius_km)
    delta = config.orogen_relief_strength * change / area[index]
    if sources.collision[rows[0]]:
        height = np.bincount(index, weights=load + delta, minlength=len(points))
        signal = mountain_collision.splay_field(
            sources, rows, points, config.radius_km, height, area
        )
        if signal is not None:
            delta += config.orogen_relief_strength * mountain_collision.transfer(
                group, index, area, load, room, delta, signal
            )
    return delta, lines


def apply_mountains(
    surface: RidgeSurface,
    codes: np.ndarray,
    fields: DisplayFields,
    fold_fields: dict[str, np.ndarray] | None = None,
    *,
    plateaus: list[mountain_collision.Plateau] | None = None,
    workers: int = 1,
) -> dict[str, int | float]:
    sources = surface.seafloor.mountains
    native = surface.seafloor.native_orogen_m
    assert sources is not None and native is not None
    config = surface.config
    radius = config.radius_km
    pitch = (
        np.sqrt(2 * np.pi / 3) * radius / codes.shape[1]
        if codes.ndim == 3
        else np.pi * radius / codes.shape[0]
    )
    if fold_fields is not None:
        fold_fields.update(
            fold_xyz=np.empty((0, 2, 3)),
            fold_plates=np.empty((0, 2), dtype=int),
            fold_collision=np.empty(0, dtype=bool),
        )
    receipts = _receipts(sources, radius, codes.shape, workers=workers)
    if not len(receipts.pixel):
        return {"pixels": 0, "sections": len(sources.first), "fold_fronts": 0}
    pixel, index = _pixel_index(receipts.pixel, codes.size)
    rows, load, side = receipts.section, receipts.height_m, receipts.side
    del receipts
    points = _positions(pixel, codes.shape)
    if codes.ndim == 3:
        size = codes.shape[1]
        area = face_areas_km2(size, radius).ravel()[pixel % (size * size)]
    else:
        area = pitch**2 * np.sqrt(np.maximum(0, 1 - points[:, 1] ** 2))
    limit = _material_limit(surface, points, pitch, workers)
    ocean = ~sources.collision[rows]
    valid = limit[index] > 0
    if ocean.any():
        slots, inverse = _pixel_index(index[ocean], len(pixel))
        owner = surface.state.atlas.plates_at(points[slots])
        valid[ocean] &= owner[inverse] == sources.upper[rows[ocean]]
        del slots, inverse, owner
    load[~valid] = 0
    collision_receivers = np.count_nonzero(np.bincount(index[valid & ~ocean]))
    upper_receivers = np.count_nonzero(np.bincount(index[valid & ocean]))
    del valid, ocean
    gross = np.bincount(index, weights=load, minlength=len(pixel))
    cap = np.bincount(index, weights=load * sources.cap_m[rows], minlength=len(pixel))
    cap = np.divide(cap, gross, out=np.ones_like(cap), where=gross > 0)
    target = np.minimum(gross, np.minimum(cap, limit))
    scale = np.divide(target, gross, out=np.zeros_like(target), where=gross > 0)
    load *= scale[index]
    room = np.clip(1 - target / cap, 0, 1)
    del scale, cap
    keys = np.column_stack((sources.lower, sources.upper, sources.collision))
    pairs, group = np.unique(keys, axis=0, return_inverse=True)
    segments = []
    owners = []
    fronts = 0
    residual = 0.0
    if config.orogen_relief_strength > 0:
        eligible = np.flatnonzero(load > 0)
        labels = group[rows[eligible]]
        order = np.argsort(labels, kind="stable")
        for indices in np.split(order, np.flatnonzero(np.diff(labels[order])) + 1):
            if not len(indices):
                continue
            code = labels[indices[0]]
            selected = eligible[indices]
            addresses = index[selected]
            slots, local = _pixel_index(addresses, len(pixel))
            if plateaus is not None and pairs[code, 2]:
                support = mountain_collision.footprint(
                    sources, rows[selected], local, points[slots], load[selected], radius
                )
                active = np.flatnonzero(support > 1e-5)
                if len(active):
                    sites = slots[active]
                    plateaus.append(
                        mountain_collision.Plateau(
                            cube_grid.from_engine_xyz(points[sites]), area[sites], support[active]
                        )
                    )
            change, lines = _folds(
                surface,
                sources,
                rows[selected],
                local,
                points[slots],
                area[slots],
                load[selected],
                side[selected],
                pitch,
                room[slots],
                workers,
            )
            fronts += len(lines)
            if fold_fields is not None and len(lines):
                segments.append(lines)
                owners.append(np.full(len(lines), code, dtype=int))
            residual += abs(float(change @ area[addresses])) / 1000
            np.add.at(target, addresses, change)
        del eligible, labels, order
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
    del index, rows, load, side, room, area

    def correct(batch: slice) -> int:
        address = pixel[batch]
        faces, bary = linear.locate(points[batch])
        nodes = linear.faces[faces]
        recovery = np.minimum(limit[batch], gross[batch])[:, None]
        correction = target[batch, None] - np.minimum(native[nodes], recovery)
        delta = surface.seafloor.response(nodes, bary, correction)
        original = codes.flat[address]
        result = _encode_dem(original * step + offset + delta, fields)
        codes.flat[address] = result
        return int(np.count_nonzero(original != result))

    changed = sum(relief_blocks(len(pixel), workers, correct, size=65536))
    return {
        "pixels": changed,
        "sections": len(sources.first),
        "fold_fronts": fronts,
        "collision_receivers": int(collision_receivers),
        "upper_receivers": int(upper_receivers),
        "fold_residual_km3": residual,
    }
