"""Reconstruct a shared parent surface while conserving spherical cell means."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.interpolate import BSpline
from scipy.linalg import solve_banded

PARENT_MEAN_TOLERANCE_M = 1e-4


class ParentMeanError(ValueError):
    """A native surface exceeds the permitted parent elevation drift."""


def row_weights(top: int, rows: int, global_rows: int, factor: int) -> np.ndarray:
    """Relative child areas within each parent row, indexed from the north pole."""
    if factor < 1 or rows < 1 or top < 0 or top + rows > global_rows:
        raise ValueError("Invalid native parent rows or subdivision")
    indices = np.arange(top * factor, (top + rows) * factor)
    areas = np.sin((indices + 0.5) * (np.pi / (global_rows * factor))).reshape(rows, factor)
    return np.asarray(areas / areas.sum(axis=1, keepdims=True))


def _globe_rows(top: int, rows: int, height: int) -> tuple[np.ndarray, np.ndarray]:
    indices = np.arange(top, top + rows) % (2 * height)
    reversed_rows = indices >= height
    return np.where(reversed_rows, 2 * height - 1 - indices, indices), reversed_rows


def globe_support(values: np.ndarray, box: tuple[int, int, int, int], halo: int) -> np.ndarray:
    """Read a chart halo across the meridian and through either pole."""
    north, west, south, east = box
    height, width = values.shape
    if halo < 0 or not (
        0 <= north < south <= height and 0 <= west < width and 0 < east - west <= width
    ):
        raise ValueError("Expected a native root rectangle and nonnegative halo")
    if min(north, west, height - south, width - east) >= halo:
        return values[north - halo : south + halo, west - halo : east + halo]
    rows, reflected = _globe_rows(north - halo, south - north + 2 * halo, height)
    if width % 2 and reflected.any():
        raise ValueError("A polar halo requires an even number of longitude cells")
    cols = np.arange(west - halo, east + halo)
    return np.asarray(values[rows[:, None], (cols + reflected[:, None] * (width // 2)) % width])


def support_weights(top: int, rows: int, height: int, factor: int) -> np.ndarray:
    """Keep spherical areas in chart order, including reflected subrows beyond a pole."""
    if top >= 0 and top + rows <= height:
        return row_weights(top, rows, height, factor)
    indices, reflected = _globe_rows(top, rows, height)
    first = int(indices.min())
    weights = row_weights(first, int(indices.max()) - first + 1, height, factor)[indices - first]
    weights[reflected] = weights[reflected, ::-1]
    return np.asarray(weights)


def _factor(weights: np.ndarray) -> int:
    if (
        weights.ndim != 2
        or not weights.size
        or not (weights > 0).all()
        or not np.allclose(weights.sum(axis=1), 1, rtol=1e-12, atol=1e-12)
    ):
        raise ValueError("Expected normalized positive child area weights")
    return int(weights.shape[1])


def parent_means(children_m: np.ndarray, weights: np.ndarray) -> np.ndarray:
    """Reduce complete groups of children, using spherical rather than display area."""
    factor = _factor(weights)
    rows = len(weights)
    if (
        children_m.ndim != 2
        or not children_m.size
        or children_m.shape[0] != rows * factor
        or children_m.shape[1] % factor
    ):
        raise ValueError("Expected complete native child groups")
    blocks = children_m.reshape(rows, factor, -1, factor)
    return np.asarray(np.einsum("rij,ri->rj", blocks.mean(axis=3, dtype=np.float64), weights))


def _basis(factor: int) -> np.ndarray:
    phase = (np.arange(factor) + 0.5) / factor - 0.5
    cubic = BSpline.basis_element(np.arange(-2.0, 3.0), extrapolate=False)
    return np.asarray(np.nan_to_num(cubic(phase[:, None] - np.arange(-2, 3))))


def _invert_axis(values: np.ndarray, averaged_basis: np.ndarray) -> np.ndarray:
    """Invert the five-diagonal cell-average operator with repeated outer coefficients."""
    if len(values) == 1:
        return values.copy()
    indices = np.arange(len(values))
    bands = np.zeros((5, len(values)))
    for slot, offset in enumerate(range(-2, 3)):
        columns = np.clip(indices + offset, 0, len(values) - 1)
        bands[2 + indices - columns, columns] += averaged_basis[:, slot]
    return np.asarray(solve_banded((2, 2), bands, values))


def _expand_axis(values: np.ndarray, start: int, end: int, basis: np.ndarray) -> np.ndarray:
    """Sample in parent-relative phases so changing crop origins cannot change rounding."""
    indices = np.arange(start, end)
    expanded = np.zeros((len(indices), len(basis), values.shape[1]))
    for slot, offset in enumerate(range(-2, 3)):
        source = values[np.clip(indices + offset, 0, len(values) - 1)]
        expanded += source[:, None, :] * basis[None, :, slot, None]
    return expanded.reshape(-1, values.shape[1])


@dataclass(frozen=True)
class NativeSpline:
    """Fit once per shared parent domain, then render arbitrary half-open parent boxes."""

    coefficients_m: np.ndarray
    factor: int

    @classmethod
    def fit(cls, target_means_m: np.ndarray, weights: np.ndarray) -> NativeSpline:
        """Target the parent elevation minus any separately supplied detail means."""
        if (
            target_means_m.ndim != 2
            or not target_means_m.size
            or not np.isfinite(target_means_m).all()
        ):
            raise ValueError("Expected a finite parent elevation grid")
        factor = _factor(weights)
        if len(weights) != len(target_means_m):
            raise ValueError("Expected child area weights for each parent row")
        basis = _basis(factor)
        vertical = _invert_axis(target_means_m, weights @ basis)
        horizontal = _invert_axis(vertical.T, basis.mean(axis=0, keepdims=True))
        return cls(horizontal.T, factor)

    def render(self, top: int, left: int, bottom: int, right: int) -> np.ndarray:
        rows, columns = self.coefficients_m.shape
        if not (0 <= top < bottom <= rows and 0 <= left < right <= columns):
            raise ValueError("Requested box is outside the shared parent domain")
        basis = _basis(self.factor)
        west = max(0, left - 2)
        strip = self.coefficients_m[:, west : right + 2]
        vertical = _expand_axis(strip, top, bottom, basis)
        result = _expand_axis(vertical.T, left - west, right - west, basis)
        return np.ascontiguousarray(result.T, dtype="<f4")


def inherit_detail(parent_m: np.ndarray, detail_m: np.ndarray, weights: np.ndarray) -> np.ndarray:
    """Add a smooth correction to the donor so each child group inherits its parent mean."""
    means = parent_means(detail_m, weights)
    if means.shape != parent_m.shape:
        raise ValueError("Detail does not cover the parent grid")
    correction = NativeSpline.fit(parent_m - means, weights)
    return np.asarray(detail_m + correction.render(0, 0, *parent_m.shape))
