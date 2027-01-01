"""Redistribute coastal relief along fold strike and continue exposed tips on the upper plate."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from scipy.ndimage import gaussian_filter1d
from scipy.spatial import cKDTree

from . import cube_grid, mountain_relief
from ._material_relief import blur, expand, smoothstep
from .mountain_collision import LIMIT_M, SPACING_KM
from .orogen_profile import _ALONG_STRIKE_KM, _PRO_SLOPE_DEG, _REFERENCE_CRUST_KM
from .trench_flexure import AXIS_DEFLECTION_M

if TYPE_CHECKING:
    from .mountain_relief import BeltFields
    from .ridge_surface import RidgeSurface
    from .terrane_atlas import TerraneAtlas


def wedge(
    codes: np.ndarray,
    fields: BeltFields,
    radius: float,
    offset: float,
    step: float,
    protection: np.ndarray,
) -> float:
    size = fields.pressure.shape[1]
    area = cube_grid.face_areas_km2(codes.shape[1], radius)
    mean = mountain_relief.reduce_cube(codes.astype(float), 4) * (step / 16) + offset
    span = mountain_relief.SPACING_KM
    pitch = np.sqrt(area.mean()) * 4
    sigma = span / pitch
    water = blur((mean < 0).astype("f4"), sigma)
    strength = smoothstep(blur(fields.pressure, sigma) / (4 * mountain_relief.LIMIT_M))
    strength *= smoothstep(4 * water * (1 - water))
    regional = blur(mean, sigma)
    low = blur(mean, _REFERENCE_CRUST_KM / (2 * pitch))
    gradient = regional - low
    active = np.flatnonzero((strength > 0.001) & (abs(gradient) > 1))
    points = cube_grid.pixel_directions(active, size)
    along = fields.strike[active].astype(float)
    confidence = np.linalg.norm(along, axis=1)
    along /= np.maximum(confidence[:, None], 1e-10)
    oriented = np.zeros(len(active))
    for sign in (-1, 1):
        shifted = points + sign * span / radius * along
        faces, coords = cube_grid.inverse(shifted)
        oriented += cube_grid.interpolate(faces, coords, size, lambda ids: low.flat[ids]) / 2
    contrast = oriented - low.flat[active]
    share = np.minimum(1, confidence)
    gradient.flat[active] += share * (contrast - gradient.flat[active])
    request = expand(expand(gradient * strength)).ravel()
    slots = np.flatnonzero(abs(request) > step)
    if not len(slots):
        return 0.0
    ground = codes.flat[slots] * float(step) + offset
    change = request[slots] * smoothstep(1 + protection[slots] / AXIS_DEFLECTION_M)
    change = np.clip(
        change, -np.maximum(0, ground), np.maximum(0, -ground + mountain_relief.LIMIT_M)
    )
    budget = mountain_relief.Exchange.build(slots, area, max(1, round(radius * np.pi / (8 * span))))
    settled = budget.balance(change)
    return budget.apply(codes, slots, settled, step)


def unit(vector: np.ndarray) -> np.ndarray:
    return np.asarray(vector / np.maximum(np.linalg.norm(vector, axis=-1, keepdims=True), 1e-12))


def sample(grid: np.ndarray, points: np.ndarray) -> np.ndarray:
    return cube_grid.interpolate(
        *cube_grid.inverse(points), grid.shape[1], lambda indices: grid.flat[indices]
    )


def terminals(folds: dict[str, np.ndarray]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    edges = cube_grid.from_engine_xyz(folds["fold_xyz"]).reshape(-1, 3)
    pairs = np.repeat(folds["fold_plates"], 2, axis=0)
    identity = np.column_stack((pairs, edges.round(9)))
    _, inverse, counts = np.unique(identity, axis=0, return_inverse=True, return_counts=True)
    rows = np.flatnonzero(counts[inverse] == 1)
    ends = edges[rows]
    other = edges[rows ^ 1]
    direction = unit(ends * np.sum(other * ends, axis=1, keepdims=True) - other)
    return ends, direction, rows // 2


def roots(
    folds: dict[str, np.ndarray],
    fields: BeltFields,
    codes: np.ndarray,
    radius: float,
    datum: float,
    step: float,
    atlas: TerraneAtlas,
) -> dict[str, np.ndarray]:
    ends, axis, rows = terminals(folds)
    span = SPACING_KM
    pitch = span / 6
    offsets = np.arange(-4, 5) * pitch
    distances = np.arange(-18, 25) * pitch
    across = np.cross(ends, axis)

    def section(index: slice | np.ndarray, lateral: float) -> np.ndarray:
        points = ends[index, None] + distances[:, None] / radius * axis[index, None]
        points += lateral / radius * across[index, None]
        return sample(codes, unit(points)) * step + datum

    level = section(slice(None), 0)
    crossings = (level[:, :-1] > 0) & (level[:, 1:] <= 0)
    distance = np.where(crossings, abs(distances[:-1] + pitch / 2), np.inf)
    leaves = np.flatnonzero(distance.min(axis=1) < span * 1.5)
    index = distance[leaves].argmin(axis=1)
    left = level[leaves, index]
    shift = distances[index] + pitch * left / (left - level[leaves, index + 1])
    coast = unit(ends[leaves] + axis[leaves] * shift[:, None] / radius)
    outward = np.cross(across[leaves], coast)
    interior = unit(coast - outward * span / radius)
    pressure = sample(fields.pressure, interior)
    plates = atlas.plates_at(cube_grid.to_engine_xyz(interior))
    owners = folds["fold_plates"][rows[leaves]]
    collision = folds["fold_collision"][rows[leaves]]
    valid = (plates == owners[:, 1]) | (collision & (plates == owners[:, 0]))
    valid &= atlas.sources_at(cube_grid.to_engine_xyz(interior)) > 0
    valid &= pressure > LIMIT_M
    swath = np.stack([section(leaves, off) for off in offsets], axis=1)
    relative = (distances[None, :] - shift[:, None]) / span
    kernel = np.exp(-0.5 * ((offsets[None, :, None] / span) ** 2 + relative[:, None] ** 2))
    wet = (swath <= 0) * kernel
    along = (wet * relative[:, None]).sum(axis=(1, 2))
    lateral = (wet * offsets[None, :, None] / span).sum(axis=(1, 2))
    alignment = along / np.maximum(np.hypot(along, lateral), 1e-9)
    land = (relative < 0) & (relative >= -1.5)
    sea = (relative > 0) & (relative <= 1.5)
    inland = np.sum(np.maximum(0, level[leaves]) * land, axis=1) / land.sum(axis=1)
    valid &= ((level[leaves] < 0) & sea).sum(axis=1) > sea.sum(axis=1) / 2
    valid &= (inland > 2 * LIMIT_M) & (alignment > np.sqrt(0.5))
    strength = np.sqrt(np.minimum(pressure, inland) * inland) * alignment
    order = np.flatnonzero(valid)
    order = order[np.argsort(-strength[order], kind="stable")]
    tree = cKDTree(coast)
    blocked = np.zeros(len(coast), bool)
    selected = []
    for slot in order:
        if not blocked[slot]:
            selected.append(slot)
            blocked[tree.query_ball_point(coast[slot], span / radius)] = True
    keep = np.asarray(selected, int)
    return {
        "coast": coast[keep],
        "direction": outward[keep],
        "plate": plates[keep],
        "strength_m": strength[keep],
    }


def paths(
    roots: dict[str, np.ndarray],
    fields: BeltFields,
    codes: np.ndarray,
    radius: float,
    step: float,
    atlas: TerraneAtlas,
    boundary: cKDTree,
) -> dict[str, np.ndarray]:
    span = SPACING_KM
    along = np.arange(-span, _ALONG_STRIKE_KM + 1, span / 6)
    coast, axis = roots["coast"], roots["direction"]
    normal = np.cross(coast, axis)
    centre = coast[:, None] + along[:, None] / radius * axis[:, None]
    pitch = _REFERENCE_CRUST_KM
    edges = unit(
        centre[:, None] + np.array([-1, 1])[:, None, None] * normal[:, None, None] * pitch / radius
    )
    flanks = sample(codes, edges) * step
    contrast = gaussian_filter1d(flanks[:, 1] - flanks[:, 0], 2, axis=1)
    bend = pitch * smoothstep(along / span) * contrast / np.hypot(contrast, AXIS_DEFLECTION_M)
    centre = unit(centre + bend[..., None] * normal[:, None] / radius)
    owners = atlas.plates_at(cube_grid.to_engine_xyz(centre.reshape(-1, 3))).reshape(bend.shape)
    distance = boundary.query(centre)[0] * radius
    stop = (owners != roots["plate"][:, None]) | (distance < span / 6)
    first = np.min(np.where(stop, along, np.inf), axis=1)
    slope = 1000 * np.tan(np.radians(_PRO_SLOPE_DEG))
    reach = np.minimum(_ALONG_STRIKE_KM, span + roots["strength_m"] / slope)
    reach = np.minimum(reach, first)
    support = sample(fields.pressure, centre)
    width = pitch + (span - pitch) * support / (support + LIMIT_M)
    return {
        "along_km": along,
        "bend_km": bend,
        "width_km": width,
        "reach_km": reach,
    }


def profile(
    along: np.ndarray,
    across: np.ndarray,
    width: np.ndarray,
    reach: float,
    strength: float,
    floor: np.ndarray,
    local: np.ndarray,
) -> np.ndarray:
    phase = np.maximum(0, along / reach)
    envelope = smoothstep(1 + along / SPACING_KM) * smoothstep(2 * (1 - phase))
    section = across / width
    base = smoothstep(1 - section**2)
    ridge = np.exp(-0.5 * (across / (_REFERENCE_CRUST_KM / 2)) ** 2) * base
    submerged = np.maximum(0, -local)
    support = submerged * base
    relief = strength * (1 - np.minimum(1, phase)) * ridge
    requested = support + relief - np.maximum(floor - local, 0) * base / 2
    return np.asarray(np.maximum(0, requested) * envelope * smoothstep(1 - floor / strength))


def extend(
    codes: np.ndarray,
    fields: BeltFields,
    radius: float,
    datum: float,
    step: float,
    trench: np.ndarray,
    surface: RidgeSurface,
    folds: dict[str, np.ndarray],
) -> float:
    atlas = surface.state.atlas
    boundary = cKDTree(cube_grid.from_engine_xyz(surface.contacts.arcs_xyz.reshape(-1, 3)))
    tips = roots(folds, fields, codes, radius, datum, step, atlas)
    if not len(tips["coast"]):
        return 0.0
    tracks = paths(tips, fields, codes, radius, step, atlas, boundary)
    span = SPACING_KM
    size = codes.shape[1]
    active = np.flatnonzero(tracks["reach_km"] > span)
    if not len(active):
        return 0.0
    uplift = np.zeros(codes.size, np.float32)
    for index in active:
        coast = tips["coast"][index]
        axis = tips["direction"][index]
        normal = np.cross(coast, axis)
        reach = tracks["reach_km"][index]
        centre = unit(coast + axis * reach / (2 * radius))
        cap = np.hypot(reach / 2 + span, span + _REFERENCE_CRUST_KM) / radius
        slots = np.concatenate(list(cube_grid.cap_candidates(centre, cap, size)))
        points = cube_grid.pixel_directions(slots, size)
        along = (points @ axis) * radius
        cross = (points @ normal) * radius
        bend = np.interp(along, tracks["along_km"], tracks["bend_km"][index])
        width = np.interp(along, tracks["along_km"], tracks["width_km"][index])
        delta = cross - bend
        inside = (along > -span) & (along < reach) & (abs(delta) < width)
        slots, points = slots[inside], points[inside]
        ground = codes.flat[slots] * step + datum
        args = along[inside], delta[inside], width[inside], reach, tips["strength_m"][index], ground
        local = (
            np.mean(
                [
                    sample(codes, unit(points + shift / radius * normal))
                    for shift in (-span / 4, 0, span / 4)
                ],
                axis=0,
            )
            * step
            + datum
        )
        change = profile(*args, local) * surface.config.advanced.headland_strength
        owners = atlas.plates_at(cube_grid.to_engine_xyz(points))
        clearance = boundary.query(points)[0] * radius
        change *= smoothstep((clearance - span / 6) / _REFERENCE_CRUST_KM) * (
            owners == tips["plate"][index]
        )
        change *= smoothstep(1 + trench.flat[slots] / AXIS_DEFLECTION_M)
        uplift[slots] = np.maximum(uplift[slots], change)
    slots = np.flatnonzero(uplift >= step / 2)
    old = codes.flat[slots].astype(float)
    codes.flat[slots] = np.minimum(65535, old + np.rint(uplift[slots] / step))
    area = cube_grid.face_areas_km2(size, radius).ravel()
    return float(((codes.flat[slots] - old) * step) @ area[slots % area.size] / 1000)
