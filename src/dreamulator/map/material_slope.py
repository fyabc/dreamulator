"""Resolve submerged shelf fronts without moving the final shoreline."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.ndimage import distance_transform_edt
from scipy.spatial import cKDTree

from . import cube_grid
from ._material_blocks import relief_blocks
from ._material_relief import blur, expand, smoothstep
from .noise_kernels import fbm_on_points
from .terrain_synthesizer import _COAST_RING_FLOOR_M, _CONTINENTAL_SLOPE_M_PER_KM
from .trench_flexure import AXIS_DEFLECTION_M

if TYPE_CHECKING:
    from .display_raster import DisplayFields
    from .models import CubeWorkGrid
    from .ridge_surface import RidgeSurface

_MARGIN_MEDIAN_M_PER_KM = 1000 * float(np.tan(np.radians(2.17)))
_MARGIN_UPPER_M_PER_KM = 1000 * float(np.tan(np.radians(6.60)))


@dataclass(frozen=True)
class ShelfSlope:
    """Carry only the base displacement through tectonics and coastal erosion."""

    pixels: np.ndarray
    base: np.ndarray
    shift_m: np.ndarray
    reach: float
    block: int = 4

    def apply(self, codes: np.ndarray, step: float, sea_code: float, shelf_m: float) -> None:
        current = codes.flat[self.pixels].astype(float)
        water = (sea_code - current) * step
        relief = (current - self.base) * step
        weight = smoothstep(1 - abs(relief) / AXIS_DEFLECTION_M)
        size = codes.shape[1] // self.block
        blocks = codes.reshape(6, size, self.block, size, self.block)
        deep = sea_code + (_COAST_RING_FLOOR_M - AXIS_DEFLECTION_M / 4) / step
        guarded = (blocks.max((2, 4)) >= sea_code) | (blocks.min((2, 4)) <= deep)
        pad = min(size, int(np.ceil(self.reach)) + 1)
        clearance = np.ones_like(guarded, np.float32)
        for face in range(6):
            mask = cube_grid.padded_face(guarded, face, pad)
            if mask.any():
                distance = distance_transform_edt(~mask)[pad:-pad, pad:-pad]
                clearance[face] = smoothstep((distance - np.sqrt(2)) / self.reach)
        weight *= _upsample(clearance, self.block).flat[self.pixels]
        weight[(current >= sea_code) | (current <= deep)] = 0
        change = weight * np.minimum(self.shift_m, np.maximum(water - shelf_m, 0))
        codes.flat[self.pixels] = np.clip(current + np.rint(change / step), 0, 65535)


def _upsample(values: np.ndarray, block: int) -> np.ndarray:
    while block > 1:
        values = expand(values)
        block //= 2
    return values


def shelf_slope(
    mesh: CubeWorkGrid,
    surface: RidgeSurface,
    depth: np.ndarray,
    codes: np.ndarray,
    fields: DisplayFields,
    workers: int,
) -> ShelfSlope | None:
    """Resolve a slope only where the work grid spans a shelf-to-basin step."""
    config = surface.config
    radius = config.radius_km
    lowstand = config.shelf_break_depth_m
    # Resolve at least one sample between adjacent work-grid centers, even
    # when the native product cannot afford four pixels per slope block.
    block = 4
    while block > 1 and codes.shape[1] // block <= mesh.face_size:
        block //= 2
    size = codes.shape[1] // block
    if (
        config.shelf_width_km <= 0
        or lowstand <= 0
        or size <= mesh.face_size
        or codes.shape[1] % block
    ):
        return None
    pitch = radius * np.sqrt(2 * np.pi / 3) / mesh.face_size
    shallow = (depth > 0) & (depth <= 2 * lowstand)
    subduction = surface.seafloor.subduction
    safe = np.ones(len(depth), bool) if subduction is None else subduction.native_m >= 0
    neighbours = mesh.cells.neighbors
    relief = depth[neighbours] - depth[:, None]
    slope = _CONTINENTAL_SLOPE_M_PER_KM
    near, side = np.nonzero(
        (shallow & safe)[:, None] & safe[neighbours] & (relief > pitch * slope / 2)
    )
    if not len(near):
        return None
    far = neighbours[near, side]
    coast = mesh.cell_xyz[near]
    basin = mesh.cell_xyz[far]
    middle = coast + basin
    middle /= np.linalg.norm(middle, axis=1, keepdims=True)
    normal = basin - coast
    normal /= np.linalg.norm(normal, axis=1, keepdims=True)
    crust = surface.state.owner > 0
    across = crust[near] & ~crust[far]
    atlas = surface.state.atlas
    samples = atlas.margin_samples(np.sqrt(2 * np.pi / 3) / codes.shape[1])
    margin = cKDTree(samples) if len(samples) else None
    edges = cKDTree(middle)
    shape = (6, size, size)
    support = np.zeros(shape, np.float32)
    geometry = np.zeros((3, *shape), np.float32)

    def profile(block: slice) -> None:
        pixel = np.arange(block.start, block.stop)
        points = cube_grid.to_engine_xyz(cube_grid.pixel_directions(pixel, size))
        distance = edges.query(points, distance_upper_bound=2 * pitch / radius)[0]
        ids = np.flatnonzero(np.isfinite(distance))
        if not len(ids):
            return
        points = points[ids]
        local = (
            cKDTree(points)
            .sparse_distance_matrix(edges, 2 * pitch / radius, output_type="coo_matrix")
            .tocsr()
        )
        local.data = (1 - (local.data * radius / (2 * pitch)) ** 2) ** 3
        local.data /= np.repeat(local.sum(axis=1).A1, np.diff(local.indptr))
        direction = local @ normal
        signed = ((points - local @ middle) * direction).sum(axis=1) * radius
        agreement = np.linalg.norm(direction, axis=1)
        signed /= np.maximum(agreement, 1e-12)
        if margin is not None:
            chord = margin.query(points, distance_upper_bound=2 * pitch / radius)[0]
            use = np.flatnonzero(np.isfinite(chord))
            inside = atlas.sources_at(points[use]) > 0
            offset = 2 * radius * np.arcsin(chord[use] / 2) * np.where(inside, -1, 1)
            blend = (local @ across)[use] * smoothstep(2 - abs(offset) / pitch)
            signed[use] += blend * (offset - signed[use])
        upper = local @ depth[near]
        drop = local @ (depth[far] - depth[near])
        weight = smoothstep(2 - distance[ids] * radius / pitch) * smoothstep(agreement)
        support.flat[pixel[ids]] = weight
        for plane, field in zip(geometry, (signed, upper, drop), strict=True):
            plane.flat[pixel[ids]] = weight * field

    relief_blocks(support.size, workers, profile)
    sigma = size / mesh.face_size / 2
    mass = blur(support, sigma, workers=workers)
    support = blur(support, sigma / 2, workers=workers)
    active = np.flatnonzero(support > 0)
    signed, upper, drop = (
        blur(plane, sigma, workers=workers).flat[active] / mass.flat[active] for plane in geometry
    )
    first, east, north = (cube_grid.pixel_directions(active, size) * (radius / pitch)).T
    bend = fbm_on_points(first, east, north, config.seed + 731, 2)
    regional = fbm_on_points(first / 4, east / 4, north / 4, config.seed + 733, 2)
    spread = _MARGIN_UPPER_M_PER_KM / _MARGIN_MEDIAN_M_PER_KM
    gradient = _MARGIN_MEDIAN_M_PER_KM * spread ** np.clip(regional / 0.25, -1, 1)
    fraction = smoothstep(0.5 + (signed + pitch * bend / 2) * gradient / drop)
    target = np.zeros_like(support)
    target.flat[active] = support.flat[active] * (upper + drop * fraction)
    support = _upsample(support, block)
    target = _upsample(target, block)
    step = (fields.elevation_max_m - fields.elevation_min_m) / 65535
    sea = config.sea_level_offset_m
    pixels = np.flatnonzero(support).astype(np.int32)
    base = codes.flat[pixels]
    water = sea - fields.elevation_min_m - base * step
    delta = water * support.flat[pixels] - target.flat[pixels]
    keep = (water > 0) & (abs(delta) >= step / 2)
    return ShelfSlope(
        pixels[keep], base[keep], delta[keep].astype(np.float32), size / mesh.face_size, block
    )
