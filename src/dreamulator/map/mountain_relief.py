"""Organize the existing shortening load into ranges before regional erosion."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

from . import cube_grid, cube_hydrology, material_landscape, mountain_collision, mountain_raster
from ._kernel_runtime import njit
from ._material_blocks import relief_blocks
from ._material_relief import blur, expand, smoothstep
from .mountain_collision import LIMIT_M as LIMIT_M
from .mountain_collision import SPACING_KM as SPACING_KM

if TYPE_CHECKING:
    from .models import CubeWorkGrid
    from .ridge_surface import RidgeSurface


def reduce_cube(values: np.ndarray, factor: int) -> np.ndarray:
    """Sum aligned rows of any face batch in the original pixel order."""
    faces, rows, cols = values.shape
    blocks = values.reshape(faces, rows // factor, factor, cols // factor, factor)
    return np.asarray(blocks.sum(axis=(2, 4)))


@njit(cache=True)
def _balance(
    request: np.ndarray, area: np.ndarray, slots: np.ndarray, parts: np.ndarray, count: int
) -> np.ndarray:
    """Accumulate each stencil corner in pixel order before combining its budgets."""
    gain = np.zeros(count)
    loss = np.zeros(count)
    for corner in range(len(slots)):
        raised = np.zeros(count)
        lowered = np.zeros(count)
        for index in range(len(request)):
            slot = slots[corner, index]
            share = area[index] * request[index] * parts[corner, index]
            if share > 0:
                raised[slot] += share
            else:
                lowered[slot] -= share
        gain += raised
        loss += lowered
    moved = np.minimum(gain, loss)
    positive = moved / np.maximum(gain, 1e-15)
    negative = moved / np.maximum(loss, 1e-15)
    approved = np.empty_like(area)
    for index in range(len(request)):
        ratios = positive if request[index] > 0 else negative
        fraction = 0.0
        for corner in range(len(slots)):
            fraction += ratios[slots[corner, index]] * parts[corner, index]
        approved[index] = request[index] * fraction
    return approved


@dataclass(frozen=True)
class Exchange:
    """Each native pixel shares four overlapping budgets, including across cube joins."""

    slots: np.ndarray
    parts: np.ndarray
    area: np.ndarray
    count: int

    @classmethod
    def build(cls, ids: np.ndarray, area: np.ndarray, cells: int) -> Exchange:
        slots = np.empty((4, len(ids)), np.int32)
        parts = np.empty((4, len(ids)), np.float32)
        weights = np.empty(len(ids), dtype=area.dtype)
        for start in range(0, len(ids), 250000):
            block = slice(start, start + 250000)
            cls._fill(ids[block], area, cells, slots[:, block], parts[:, block], weights[block])
        return cls(slots, parts, weights, 6 * cells**2)

    @staticmethod
    def _fill(
        ids: np.ndarray,
        area: np.ndarray,
        cells: int,
        slots: np.ndarray,
        parts: np.ndarray,
        weights: np.ndarray,
    ) -> None:
        size = len(area)
        faces, local = np.divmod(ids, size**2)
        weights[:] = area.ravel()[local]
        rows, cols = np.divmod(local, size)
        horizontal = (cols + 0.5) * (cells / size) - 0.5
        vertical = (rows + 0.5) * (cells / size) - 0.5
        left = np.floor(horizontal).astype(np.int32)
        top = np.floor(vertical).astype(np.int32)
        horizontal -= left
        vertical -= top
        for index, (across, down) in enumerate(((0, 0), (0, 1), (1, 0), (1, 1))):
            rows = top + down
            cols = left + across
            slots[index] = (faces * cells + rows) * cells + cols
            border = np.flatnonzero((rows < 0) | (rows >= cells) | (cols < 0) | (cols >= cells))
            for face in range(6):
                subset = border[faces[border] == face]
                if not len(subset):
                    continue
                side, col, row = cube_grid.unfolded_pixels(face, cells, cols[subset], rows[subset])
                slots[index, subset] = (side * cells + row) * cells + col
            parts[index] = (horizontal if across else 1 - horizontal) * (
                vertical if down else 1 - vertical
            )

    def balance(self, request: np.ndarray) -> np.ndarray:
        if request.shape != self.area.shape:
            raise ValueError("Expected one relief request per exchange site")
        return np.asarray(_balance(request, self.area, self.slots, self.parts, self.count))

    def recenter(self, request: np.ndarray, strength: np.ndarray) -> np.ndarray:
        weight = self.area * strength
        offset = np.zeros_like(weight)
        for slot, part in zip(self.slots, self.parts, strict=True):
            volume = np.bincount(slot, weights=part * self.area * request, minlength=self.count)
            support = np.bincount(slot, weights=weight * part, minlength=self.count)
            offset += part * (volume / np.maximum(support, 1e-15))[slot]
        bound = 2 * LIMIT_M
        return np.asarray(bound * np.tanh((request - strength * offset) / bound))

    def apply(self, codes: np.ndarray, ids: np.ndarray, delta: np.ndarray, step: float) -> float:
        codes.flat[ids] = np.clip(codes.flat[ids] + np.rint(delta / step), 0, 65535)
        return float(np.maximum(delta, 0) @ self.area / 1000)


def _tensor(directions: np.ndarray) -> np.ndarray:
    return np.asarray(directions[:, :, None] * directions[:, None, :])


def _smooth_tensor(moment: np.ndarray, size: int, sigma: float) -> None:
    for first in range(3):
        for second in range(first, 3):
            values = moment[:, first, second].reshape(6, size, size)
            component = blur(values, sigma).ravel()
            moment[:, first, second] = moment[:, second, first] = component


def _axis(
    points: np.ndarray, moment: np.ndarray, *, relative: bool
) -> tuple[np.ndarray, np.ndarray]:
    projection = np.eye(3) - _tensor(points)
    values, axes = np.linalg.eigh(projection @ moment @ projection)
    norm = values[:, 1:].sum(axis=1) if relative else values[:, 2]
    confidence = (values[:, 2] - values[:, 1]) / np.maximum(norm, 1e-9)
    return axes[:, :, 2], confidence


def sample_strike(strike: np.ndarray, points: np.ndarray, size: int) -> np.ndarray:
    """Interpolate unoriented axes, then choose one phase convention per wave packet."""
    faces, coords = cube_grid.inverse(points)

    def moments(ids: np.ndarray) -> np.ndarray:
        return _tensor(strike[ids]).reshape(-1, 9)

    moment = cube_grid.interpolate(faces, coords, size, moments, channels=9).reshape(-1, 3, 3)
    axes, confidence = _axis(points, moment, relative=False)
    dominant = np.argmax(np.abs(axes), axis=1)
    orientation = np.sign(axes[np.arange(len(axes)), dominant])
    return np.asarray(axes * (orientation * confidence)[:, None])


def _aligned(
    ground: np.ndarray, points: np.ndarray, direction: np.ndarray, radius: float, span_km: float
) -> np.ndarray:
    distance = np.arange(-3, 4) * span_km / 2
    weighting = np.exp(-0.5 * (distance / span_km) ** 2)
    result = np.zeros(len(points))
    for offset, weight in zip(distance / radius, weighting / weighting.sum(), strict=True):
        moved = np.cos(offset) * points + np.sin(offset) * direction
        sides, coords = cube_grid.inverse(moved)
        result += weight * cube_grid.interpolate(
            sides, coords, ground.shape[1], ground.ravel().__getitem__
        )
    return result


@dataclass(frozen=True)
class BeltFields:
    pressure: np.ndarray
    density: np.ndarray
    damage: np.ndarray
    core: np.ndarray
    strike: np.ndarray


def structure(
    mesh: CubeWorkGrid, surface: RidgeSurface, folds_xyz: np.ndarray, size: int, *, workers: int = 1
) -> BeltFields:
    """Combine undirected fold segments and inherited axes in the local tangent plane."""
    radius = surface.config.radius_km
    area, centres = cube_hydrology.geometry(size, radius)
    fabric = material_landscape._fabric(mesh, surface)
    material = material_landscape.sample_fields(fabric, centres, mesh.face_size)
    shape = (6, size, size)
    sources = surface.seafloor.mountains
    assert sources is not None
    receipts = mountain_raster._receipts(sources, radius, shape)
    retained = sources.retained_km / (sources.retained_km + SPACING_KM)
    pressure = np.bincount(
        receipts.pixel,
        weights=receipts.height_m * retained[receipts.section],
        minlength=len(centres),
    )
    folds = cube_grid.from_engine_xyz(folds_xyz)
    middle = folds.mean(axis=1)
    middle /= np.linalg.norm(middle, axis=1, keepdims=True)
    sides, coords = cube_grid.inverse(middle)
    cols, rows = np.clip((coords * size).astype(int), 0, size - 1).T
    slots = (sides.astype(int) * size + rows) * size + cols
    vector = folds[:, 1] - folds[:, 0]
    length = np.linalg.norm(vector, axis=1)
    strength = length * radius * SPACING_KM / area[rows, cols]
    density = np.bincount(slots, weights=strength, minlength=len(centres))
    prior = _tensor(material[:, 2:]).astype(np.float32)
    np.add.at(
        prior, slots, _tensor(vector / np.maximum(length[:, None], 1e-12)) * strength[:, None, None]
    )
    sigma = SPACING_KM / 2 / np.sqrt(area.mean())
    _smooth_tensor(prior, size, sigma)
    strike = np.empty((len(centres), 3), np.float32)

    def orient(block: slice) -> None:
        axes, confidence = _axis(centres[block].astype(np.float32), prior[block], relative=False)
        strike[block] = axes * confidence[:, None]

    relief_blocks(len(centres), workers, orient)
    return BeltFields(
        blur(pressure.reshape(shape), sigma),
        blur(density.reshape(shape), sigma),
        blur(material[:, 0].reshape(shape), sigma),
        blur(material[:, 1].reshape(shape), sigma),
        strike,
    )


def _proposal(
    height: np.ndarray, area: np.ndarray, fields: BeltFields, radius: float, workers: int
) -> np.ndarray:
    size = fields.density.shape[1]
    coarse, points = cube_hydrology.geometry(size, radius)
    sigma = SPACING_KM / np.sqrt(coarse.mean())
    mass = np.empty((6, size, size))
    base = np.empty_like(mass)
    for face, plane in enumerate(height):
        mass[face] = (area * (plane > 0)).reshape(size, 4, size, 4).sum(axis=(1, 3))
        base[face] = (area * np.maximum(plane, 0)).reshape(size, 4, size, 4).sum(axis=(1, 3))
    base /= coarse
    guide = blur(base, sigma / 3)
    prior = (_tensor(fields.strike) * mass.reshape(-1, 1, 1)).astype(np.float32)
    _smooth_tensor(prior, size, 2 * sigma)
    signal = np.zeros_like(guide)
    density = fields.density
    regional = blur(density, 2 * sigma)
    spread = np.sqrt(np.maximum(0, blur(density**2, 2 * sigma) - regional**2))
    sites = np.flatnonzero(blur(mass, sigma) > 0)

    def propose(block: slice) -> None:
        ids = sites[block]
        positions = points[ids]
        strike, coherence = _axis(positions, prior[ids], relative=True)
        along = _aligned(guide, positions, strike, radius, 2 * SPACING_KM)
        across = _aligned(guide, positions, np.cross(positions, strike), radius, 2 * SPACING_KM)
        support = np.minimum(fields.pressure.ravel()[ids], guide.ravel()[ids])
        contrast = _aligned(density, positions, strike, radius, SPACING_KM) - regional.ravel()[ids]
        concentration = contrast / np.hypot(contrast, np.maximum(spread.ravel()[ids], 1e-6))
        request = (
            2 * along - guide.ravel()[ids] - across + np.sqrt(LIMIT_M * support) * concentration
        )
        signal.ravel()[ids] = np.sqrt(coherence) * request

    relief_blocks(len(sites), workers, propose)
    return signal


def organize(
    codes: np.ndarray,
    fields: BeltFields,
    radius: float,
    offset: float,
    step: float,
    strength: float,
    *,
    plateaus: list[mountain_collision.Plateau] | None = None,
    workers: int = 1,
) -> float:
    """Exchange positive relief before incision. Neither water nor the sea datum can move."""
    height = codes * step + offset
    area = cube_hydrology.face_areas_km2(codes.shape[1], radius)
    if not (height > 0).any():
        return 0.0
    request = _proposal(height, area, fields, radius, workers)
    ids = np.flatnonzero(height > 0)
    original = height.ravel()[ids]
    del height
    signal = expand(expand(request)).ravel()[ids] * smoothstep(original / LIMIT_M)
    permitted = np.clip(signal * strength, -original / 2, (65535 - codes.ravel()[ids]) * step)
    del request, signal, original
    budget = Exchange.build(ids, area, max(1, round(radius * np.pi / (8 * SPACING_KM))))
    moved = budget.apply(codes, ids, budget.balance(permitted), step)
    del budget, ids, permitted
    if plateaus:
        moved += mountain_collision.settle(codes, plateaus, radius, offset, step, strength, workers)
    return moved
