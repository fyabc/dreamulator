"""Blend native terrain candidates without moving committed cores or parent means."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np

from dreamulator.map.native_spline import NativeSpline, inherit_detail, parent_means

if TYPE_CHECKING:
    from collections.abc import Callable, Set

NORMAL_PEAK = 0.75


def corner_field(height: int, width: int, active: list[tuple[int, int]]) -> np.ndarray:
    """Interpolate a tile's shared corner values at its actual pixel centres."""
    if len(active) == 4:
        return np.ones((height, width))

    def smooth(count: int) -> np.ndarray:
        phase = (np.arange(count) + 0.5) / count
        return np.asarray(phase * phase * (3 - 2 * phase))

    vertical = smooth(height)[:, None]
    horizontal = smooth(width)[None, :]
    field = np.zeros((height, width))
    for down, across in active:
        field += (vertical if down else 1 - vertical) * (horizontal if across else 1 - horizontal)
    return field


def adoption_field(
    shape: tuple[int, int],
    tile_px: int,
    core: Set[tuple[int, int]],
    origin: tuple[int, int],
) -> np.ndarray:
    """Interpolate shared core corners over one tile of support at pixel centers.

    Origin is the pixel location of tile (0, 0) in this crop. Include neighboring
    cores even if they lie outside the crop, so cropping cannot change the field.
    """
    if tile_px < 1 or min(shape) < 1:
        raise ValueError("Expected positive tile and crop dimensions")
    corners = {(row + dy, col + dx) for row, col in core for dy in (0, 1) for dx in (0, 1)}
    tiles = {(row - dy, col - dx) for row, col in corners for dy in (0, 1) for dx in (0, 1)}
    field = np.zeros(shape)
    for row, col in tiles:
        top, left = origin[0] + row * tile_px, origin[1] + col * tile_px
        north, south = max(0, top), min(shape[0], top + tile_px)
        west, east = max(0, left), min(shape[1], left + tile_px)
        if north >= south or west >= east:
            continue
        part = field[north:south, west:east]
        active = [(dy, dx) for dy in (0, 1) for dx in (0, 1) if (row + dy, col + dx) in corners]
        if len(active) == 4:
            part.fill(1)
            continue
        part[:] = corner_field(tile_px, tile_px, active)[
            north - top : south - top, west - left : east - left
        ]
    return field


def adopt_detail(
    parent_m: np.ndarray,
    base_m: np.ndarray,
    candidate_m: np.ndarray,
    adoption: np.ndarray,
    weights: np.ndarray,
) -> np.ndarray:
    """Apply adoption on the native latitude grid, retaining its float32 contract."""
    surface = blend_detail(
        parent_m,
        base_m,
        candidate_m,
        adoption,
        weights.shape[1],
        lambda values: parent_means(values, weights),
    )
    return np.asarray(surface, dtype="<f4")


def blend_detail(
    parent_m: np.ndarray,
    base_m: np.ndarray,
    candidate_m: np.ndarray,
    adoption: np.ndarray,
    factor: int,
    means: Callable[[np.ndarray], np.ndarray],
) -> np.ndarray:
    """Blend two mean-preserving surfaces, correcting only partially adopted pixels.

    Each parent distributes its mean deficit in proportion to a*(1-a). Groups
    with no adjustable pixels keep their input values, including float32 rounding.
    """
    if base_m.shape != candidate_m.shape or adoption.shape != base_m.shape:
        raise ValueError("Expected matching child grids")
    if not ((adoption >= 0) & (adoption <= 1)).all():
        raise ValueError("Expected adoption in [0, 1]")
    freedom = adoption * (1 - adoption)
    capacity = means(freedom)
    if capacity.shape != parent_m.shape:
        raise ValueError("Adoption does not cover the parent grid")
    if not all(np.isfinite(grid).all() for grid in (parent_m, base_m, candidate_m)):
        raise ValueError("Expected finite terrain grids")
    blend = base_m + adoption * (candidate_m.astype(np.float64) - base_m)
    deficit = parent_m - means(blend)
    offsets = np.divide(deficit, capacity, out=np.zeros_like(deficit), where=capacity > 0)
    blend += freedom * offsets.repeat(factor, 0).repeat(factor, 1)
    return np.where(adoption == 1, candidate_m, blend)


def shortwave_candidate(
    root: np.ndarray, base: np.ndarray, donor: np.ndarray, weights: np.ndarray, band: np.ndarray
) -> np.ndarray:
    """Keep the spline's long wavelengths and blend donor detail over one root-cell rim."""
    if min(root.shape) < 3:
        raise ValueError("Shortwave adoption requires a core and a transition rim")
    core = {(row, col) for row in range(1, len(root) - 1) for col in range(1, root.shape[1] - 1)}
    mask = adoption_field(donor.shape, weights.shape[1], core, (0, 0))
    detail = inherit_detail(parent_means(base, band), donor, band)
    return adopt_detail(root, base, detail, mask, weights)


def relief_scale(parent: np.ndarray, pitch: np.ndarray, ratio: int) -> np.ndarray:
    """Local P90 minus P10 relief for the inland correction budget, in metres."""
    if pitch.shape != (2,) or not np.isfinite(pitch).all() or min(pitch) <= 0 or ratio < 1:
        raise ValueError("Invalid relief measurement scale")
    rows, cols = np.maximum(1, np.rint(2000 / pitch).astype(int))
    relief = np.empty_like(parent, dtype=float)
    for row in range(0, len(parent), rows):
        for col in range(0, parent.shape[1], cols):
            box = np.s_[row : row + rows, col : col + cols]
            low, high = np.percentile(parent[box], [10, 90])
            relief[box] = max(20, high - low)
    return np.asarray(relief.repeat(ratio, 0).repeat(ratio, 1))


def detail_band(grid: np.ndarray, weights: np.ndarray) -> np.ndarray:
    means = parent_means(grid, weights)
    return np.asarray(grid - NativeSpline.fit(means, weights).render(0, 0, *means.shape))


def adjustment(
    before: np.ndarray, after: np.ndarray, scale: np.ndarray
) -> dict[str, float | str | None]:
    """Report both physical costs and the empirical inland trial envelope."""
    if before.shape != after.shape or before.shape != scale.shape or not (scale > 0).all():
        raise ValueError("Expected aligned terrain and positive relief")
    if not all(np.isfinite(grid).all() for grid in (before, after, scale)):
        raise ValueError("Non-finite terrain or relief")
    delta = after.astype(float) - before
    normalized = delta / scale
    rms = float(np.sqrt(np.mean(normalized**2)))
    peak = float(abs(normalized).max())
    tiers = (("normal", 0.15, NORMAL_PEAK), ("expanded", 0.30, 1.50))
    return {
        "rms_m": float(np.sqrt(np.mean(delta**2))),
        "peak_m": float(abs(delta).max()),
        "rms_relative": rms,
        "peak_relative": peak,
        "tier": next((name for name, mean, limit in tiers if rms <= mean and peak <= limit), None),
    }
