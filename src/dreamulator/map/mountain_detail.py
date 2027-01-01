"""Concentrate short ridges on exposed ranges, protecting resolved drainage corridors."""

from __future__ import annotations

import sys
from typing import TYPE_CHECKING

import numpy as np
from scipy.ndimage import distance_transform_edt

from . import cube_grid, cube_hydrology, material_landscape
from ._material_blocks import relief_blocks
from ._material_relief import Packets, blur, expand, smoothstep
from .mountain_relief import LIMIT_M, SPACING_KM, BeltFields, Exchange, reduce_cube, sample_strike
from .noise_kernels import fbm_on_points
from .prog_erosion import flow_accumulation

if TYPE_CHECKING:
    from collections.abc import Callable


def _valleys(height: np.ndarray, area: np.ndarray, radius: float, workers: int = 1) -> np.ndarray:
    """Use contributing area on the settled surface, not the later climate water budget."""
    size = height.shape[1] // 2
    areas = cube_grid.face_areas_km2(size, radius)
    if sys.platform == "emscripten":
        level = (reduce_cube(height * area, 2) / areas).ravel()
    else:
        level = material_landscape._drainage_height(height, area, areas).ravel()
    ocean = level <= 0
    if not ocean.any() or ocean.all():
        return np.full((6, size, size), SPACING_KM, np.float32)
    filled, order, receiver = cube_hydrology._root_flood(level, ocean, size, 0.0, workers=workers)
    del level, filled
    flux = flow_accumulation(order, receiver, np.tile(areas.ravel(), 6) * ~ocean)
    channels = ((flux >= (SPACING_KM / 2) ** 2) & ~ocean).reshape(6, size, size)
    del order, receiver, flux, ocean
    pitch = np.sqrt(areas.mean())
    pad = min(size, int(np.ceil(SPACING_KM / pitch)) + 2)
    distance = np.empty_like(channels, dtype=np.float32)

    def measure(block: slice) -> None:
        face = block.start
        field = distance_transform_edt(~cube_grid.padded_face(channels, face, pad)) * pitch
        distance[face] = np.minimum(field[pad:-pad, pad:-pad], SPACING_KM)

    relief_blocks(6, min(workers, 3), measure, size=1)
    return distance


def _land_moments(
    height: np.ndarray, area: np.ndarray, workers: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Keep fine-grid weights and products local to aligned strips across the six faces."""
    size = height.shape[1] // 4
    pixels = np.empty((6, size, size))
    first = np.empty_like(pixels)
    second = np.empty_like(pixels)

    def accumulate(block: slice) -> None:
        rows = slice(4 * block.start, 4 * block.stop)
        surface = height[:, rows]
        mass = area[rows] * (surface > 0)
        pixels[:, block] = reduce_cube(mass, 4)
        first[:, block] = reduce_cube(mass * surface, 4)
        second[:, block] = reduce_cube(mass * surface**2, 4)

    relief_blocks(size, workers, accumulate, size=16)
    return pixels, first, second


def _context(
    height: np.ndarray, area: np.ndarray, fields: BeltFields, workers: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    pixels, first, second = _land_moments(height, area, workers)
    sigma = SPACING_KM / (8 * np.sqrt(area.mean()))
    support = np.maximum(blur(pixels, sigma, workers=workers), 1e-5)
    average = blur(first, sigma, workers=workers) / support
    spread = np.sqrt(np.maximum(blur(second, sigma, workers=workers) / support - average**2, 0))
    local = first / np.maximum(pixels, 1e-5) - average
    energy = blur(pixels * local**2, sigma / 2, workers=workers) / np.maximum(
        blur(pixels, sigma / 2, workers=workers), 1e-5
    )
    active = 1 - np.exp(-fields.pressure / LIMIT_M - fields.density)
    inherited = (1 + fields.damage - fields.core) / 2
    source = active + (1 - active) * inherited
    presence = smoothstep(spread / LIMIT_M) * np.sqrt(np.maximum(source, 0))
    reserve = LIMIT_M / np.hypot(np.sqrt(energy), LIMIT_M)
    focus = smoothstep(0.5 + local / (2 * LIMIT_M))
    envelope = blur(energy, 4 * sigma, workers=workers)
    concentration = (energy - envelope) / np.maximum(energy + envelope, 1e-5)
    presence *= 1 + active * concentration
    return average, presence * reserve, focus


def _contours(points: np.ndarray, surface: np.ndarray) -> np.ndarray:
    """Estimate tangent directions from the two local cube axes, including seam stencils."""
    sides, coords = cube_grid.inverse(points)
    size = surface.shape[1]
    gradients = []
    basis = []
    for offset in np.eye(2) / size:
        ends = [
            cube_grid.interpolate(sides, coords + sign * offset, size, surface.ravel().__getitem__)
            for sign in (-1, 1)
        ]
        gradients.append(ends[1] - ends[0])
        vectors = np.empty_like(points)
        for face in range(6):
            indices = sides == face
            vectors[indices] = cube_grid.direction(
                face, *(coords[indices] + offset).T
            ) - cube_grid.direction(face, *(coords[indices] - offset).T)
        basis.append(vectors)
    return np.asarray(gradients[0][:, None] * basis[1] - gradients[1][:, None] * basis[0])


def _pattern(
    ids: np.ndarray,
    size: int,
    seed: int,
    radius: float,
    wave: float,
    *,
    workers: int,
    strike: np.ndarray | None = None,
    surface: np.ndarray | None = None,
) -> np.ndarray:
    """Smooth the phase cusp and suppress isolated phase singularities."""
    rng = np.random.default_rng([seed, 35, int(wave)])
    frequency = min(radius / wave, size / 2)
    count = round(0.4 * 4 * np.pi * frequency**2)
    points = rng.normal(size=(count, 3))
    points /= np.linalg.norm(points, axis=1, keepdims=True)
    normal = np.empty_like(points)

    def orient(block: slice) -> None:
        if strike is not None:
            along = sample_strike(strike, points[block], size // 4)
            normal[block] = np.cross(points[block], along)
        else:
            assert surface is not None
            normal[block] = _contours(points[block], surface)

    relief_blocks(count, workers, orient)
    norm = np.linalg.norm(normal, axis=1)
    missing = norm < 1e-8
    normal[missing] = np.cross(points[missing], rng.normal(size=(missing.sum(), 3)))
    normal /= np.linalg.norm(normal, axis=1, keepdims=True)
    packets = Packets.build(points, normal, frequency)
    output = np.empty(len(ids), np.float32)

    def evaluate(block: slice) -> None:
        field = packets.evaluate(cube_grid.pixel_directions(ids[block], size)).astype(np.complex128)
        angle = np.abs(np.angle(field)) / np.pi
        rounded = np.sqrt((1 + 2 * np.sqrt(0.1)) * angle**2 + 0.1) - np.sqrt(0.1)
        radial = np.arctan(24 * np.abs(field)) * (2 / np.pi)
        output[block] = 0.5 + radial * (rounded - 0.5)

    relief_blocks(len(ids), workers, evaluate)
    return output


def inherited_relief(
    seeds: np.ndarray,
    area: np.ndarray,
    fabric: np.ndarray,
    support: np.ndarray,
    radius: float,
    workers: int,
    *,
    strength: float = 1.0,
) -> None:
    """Redistribute residual relief along old accretion axes before routing runoff."""
    from .mountain_relief import _aligned
    from .paleo_orogens import RESIDUAL_CREST_M

    size = len(area)
    source_size = round(np.sqrt(len(fabric) / 6))
    sites = np.flatnonzero(seeds > 0)
    gain = np.empty(len(sites))
    signal = np.empty(len(sites))
    ground = np.maximum(seeds.reshape(6, size, size), 0)
    sigma = SPACING_KM / np.sqrt(area.mean())
    local = blur(ground, sigma / 4, workers=workers)
    broad = blur(ground, sigma, workers=workers)
    residual = ground - broad
    deviation = np.sqrt(blur(residual**2, sigma, workers=workers))

    def expose(block: slice) -> None:
        ids = sites[block]
        points = cube_grid.pixel_directions(ids, size)
        weight = material_landscape.sample_fields(support[:, None], points, source_size)
        amplitude = deviation.ravel()[ids]
        scale = np.hypot(amplitude, RESIDUAL_CREST_M / 4)
        exposure = smoothstep(seeds[ids] / RESIDUAL_CREST_M) * amplitude / scale
        gain[block] = weight[:, 0] * exposure
        strike = sample_strike(fabric, points, source_size)
        along = _aligned(local, points, strike, radius, SPACING_KM)
        across = _aligned(local, points, np.cross(points, strike), radius, SPACING_KM)
        signal[block] = np.tanh((residual.ravel()[ids] + along - across) / scale)

    relief_blocks(len(sites), workers, expose)
    selected = gain > 0
    ids, weight = sites[selected], gain[selected]
    if not len(ids):
        return
    request = weight * RESIDUAL_CREST_M * signal[selected] * strength
    budget = Exchange.build(ids, area, max(1, round(radius * np.pi / (8 * SPACING_KM))))
    change = np.maximum(-0.5 * seeds[ids], budget.recenter(request, weight))
    seeds[ids] += budget.balance(change)


def _selected(
    fields: tuple[np.ndarray, ...],
    workers: int,
    weight: Callable[[np.ndarray, np.ndarray, np.ndarray], np.ndarray],
    minimum: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Keep only active weights, concatenating the blocks in original pixel order."""

    first, second, third = (field.ravel() for field in fields)

    def select(block: slice) -> tuple[np.ndarray, np.ndarray]:
        values = weight(first[block], second[block], third[block])
        selected = np.flatnonzero(values > minimum)
        return selected + block.start, values[selected]

    parts = relief_blocks(len(first), workers, select)
    return np.concatenate([ids for ids, _ in parts]), np.concatenate([part for _, part in parts])


def _requests(
    height: np.ndarray,
    area: np.ndarray,
    fields: BeltFields,
    seed: int,
    radius: float,
    distance: np.ndarray,
    trend: np.ndarray,
    rms: np.ndarray,
    workers: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    size = height.shape[1]
    average, capacity, focus = _context(height, area, fields, workers)
    pitch = np.sqrt(area.mean())

    def strength(load: np.ndarray, ground: np.ndarray, drains: np.ndarray) -> np.ndarray:
        valley = smoothstep((drains - pitch) / (SPACING_KM / 4))
        return np.asarray(load * smoothstep(ground / LIMIT_M) * valley)

    ids, slope = _selected((expand(expand(capacity)), height, distance), workers, strength, 1e-3)
    shoulders = expand(expand(focus)).ravel()[ids]
    relief = height.ravel()[ids] - expand(expand(average)).ravel()[ids]
    residual = height.ravel()[ids] - trend.ravel()[ids]
    slope *= 3 * (1 - smoothstep(rms.ravel()[ids] / LIMIT_M))
    phase = _pattern(ids, size, seed, radius, SPACING_KM / 2, strike=fields.strike, workers=workers)
    belts = slope * LIMIT_M * (2 * (phase - 0.4) + shoulders - 0.5)
    gain = slope * (0.5 + shoulders)
    contrast = gain * LIMIT_M * np.tanh((relief + 2 * residual) / LIMIT_M)
    finer = _pattern(ids, size, seed, radius, SPACING_KM / 4, surface=trend, workers=workers)
    return ids, belts + contrast, gain * LIMIT_M * (finer - 0.4) * 3, gain


def _spur_relief(
    ids: np.ndarray, trend: np.ndarray, radius: float, seed: int, workers: int
) -> np.ndarray:
    """Break up repeated downslope spurs with two octaves of spherical rock roughness."""
    size = trend.shape[1]
    phase = _pattern(ids, size, seed, radius, SPACING_KM / 3, surface=trend, workers=workers)
    frequency = min(radius / (SPACING_KM / 4), size / 2)

    def roughen(block: slice) -> None:
        points = cube_grid.pixel_directions(ids[block], size)
        first, east, north = (points * frequency).T
        roughness = fbm_on_points(first, east, north, seed + 38, 2, persistence=np.sqrt(0.5))
        phase[block] = 2 * (phase[block] - 0.4) + 6 * roughness

    relief_blocks(len(ids), workers, roughen)
    return phase


def delineate(
    codes: np.ndarray,
    fields: BeltFields,
    radius: float,
    offset: float,
    step: float,
    seed: int,
    strength: float,
    *,
    workers: int = 1,
) -> float:
    """Balance the belt-scale deficit separately from relief on dissected slopes."""
    height = (codes * step + offset).astype(np.float32)
    area = cube_hydrology.face_areas_km2(codes.shape[1], radius)
    pitch = np.sqrt(area.mean())
    sigma = (SPACING_KM / 5) / pitch
    distance = expand(_valleys(height, area, radius, workers))
    ground = np.maximum(height, 0)
    trend = blur(ground, sigma, workers=workers)
    ground -= trend
    np.square(ground, out=ground)
    rms = blur(ground, sigma, workers=workers)
    np.sqrt(rms, out=rms)
    del ground
    ids, broad, fine, gain = _requests(
        height, area, fields, seed, radius, distance, trend, rms, workers
    )
    cells = max(1, round(radius * np.pi / (4 * SPACING_KM)))
    budget = Exchange.build(ids, area, cells)
    floor = -height.ravel()[ids] * 0.8
    ceiling = (65535 - codes.ravel()[ids]) * step

    contrast, ravines = (
        budget.balance(np.clip(budget.recenter(request, gain) * strength, floor, ceiling))
        for request in (broad, broad + fine)
    )
    del broad, fine, gain, floor, ceiling
    ground = np.maximum(height, 0)
    ground.ravel()[ids] += contrast
    detail = blur(ground, sigma, workers=workers)
    np.subtract(ground, detail, out=detail)
    del ground
    np.square(detail, out=detail)
    remaining = np.sqrt(blur(detail, sigma, workers=workers).ravel()[ids])
    del detail
    missing = 1 - smoothstep(np.sqrt(2) * remaining / LIMIT_M)
    delta = contrast + budget.balance(missing * (ravines - contrast))
    moved = budget.apply(codes, ids, delta, step)
    del contrast, ravines, delta, budget, ids, remaining, missing
    shoulders = blur(trend, SPACING_KM / (2 * pitch), workers=workers)
    np.subtract(trend, shoulders, out=shoulders)
    np.square(shoulders, out=shoulders)
    np.square(rms, out=rms)
    local = blur(shoulders, sigma, workers=workers)
    local += rms
    np.sqrt(local, out=local)
    del rms, shoulders

    def support(relief: np.ndarray, ground: np.ndarray, drains: np.ndarray) -> np.ndarray:
        access = smoothstep((drains - pitch) / (SPACING_KM / 8)) * smoothstep(ground / LIMIT_M)
        exposure = relief / np.hypot(LIMIT_M / 2, relief)
        return np.asarray(access * exposure * smoothstep(relief / (LIMIT_M / 2)))

    sites, weights = _selected((local, height, distance), workers, support, 0.01)
    del distance, height, local
    if not len(sites):
        return moved
    request = weights * LIMIT_M * _spur_relief(sites, trend, radius, seed, workers)
    spurs = Exchange.build(sites, area, cells)
    present = codes.ravel()[sites].astype(float)
    lower = -0.8 * (present * step + offset)
    upper = (65535 - present) * step
    change = np.clip(spurs.recenter(request, weights) * strength, lower, upper)
    return moved + spurs.apply(codes, sites, spurs.balance(change), step)
