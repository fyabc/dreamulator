"""Finite opening of a local rift in the bisecting frame of a fixed relative pole."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.optimize import brentq

from .circle_contact import _endpoints

_TOLERANCE = 256 * np.finfo(float).eps


@dataclass(frozen=True)
class OpeningStrip:
    """Old material beyond each advected margin, before any capture or ridge jump."""

    minimum_years: float
    opened_km2: float
    west_excess_km2: float
    east_excess_km2: float
    signed_shift_km2: float


@dataclass(frozen=True)
class StripBirths:
    """Local indices into the supplied opening arcs, with -1 for unowned samples."""

    age_years: np.ndarray
    birth_xyz: np.ndarray
    flank: np.ndarray
    initial_segment: np.ndarray
    candidate_segment: np.ndarray


@dataclass(frozen=True)
class _Profile:
    """Longitude on each increasing-latitude branch of a great circle.

    Its derivative with respect to sine latitude increases strictly with the
    slope at fixed latitude. Two such branches therefore have a monotone
    difference: only their endpoints and at most one margin crossing matter.
    """

    levels: np.ndarray
    equator: np.ndarray
    slope: np.ndarray
    ends: np.ndarray
    longitude: np.ndarray
    indices: np.ndarray
    normals: np.ndarray

    def at(self, level: np.ndarray, index: np.ndarray) -> np.ndarray:
        argument = self.slope[index] * level / np.sqrt(1 - level**2)
        longitude = self.equator[index] + np.arcsin(np.clip(argument, -1, 1))
        for side in (0, 1):
            same = abs(level - self.levels[index + side]) <= _TOLERANCE
            longitude = np.where(same, self.longitude[index, side], longitude)
        return np.asarray(longitude)

    def locate(self, height: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        lower = np.searchsorted(self.levels, height - _TOLERANCE) - 1
        upper = np.searchsorted(self.levels, height + _TOLERANCE) - 1
        index = np.clip(lower, 0, len(self.indices) - 1)
        other = np.clip(upper, 0, len(self.indices) - 1)
        jump = (index != other) & (
            abs(self.longitude[index, 1] - self.longitude[other, 0]) > _TOLERANCE
        )
        return index, jump

    def on_arc(self, local: np.ndarray, index: np.ndarray) -> np.ndarray:
        normals = self.normals[index]
        cross_track = np.sum(normals * local, axis=1)
        increasing = np.cross(normals, local)[:, 2] > 0
        return np.asarray(increasing & (abs(cross_track) <= _TOLERANCE))


def _profile(edges: np.ndarray, frame: np.ndarray) -> _Profile:
    first, last = _endpoints(edges)
    if not len(first):
        raise ValueError("Expected at least one opening segment")
    start, end = first @ frame.T, last @ frame.T
    indices = np.arange(len(start))
    if start[0, 2] > end[-1, 2]:
        start, end = end[::-1], start[::-1]
        indices = indices[::-1]
    if np.any(end[:, 2] - start[:, 2] <= _TOLERANCE):
        raise ValueError("Opening segments must progress monotonically in pole latitude")
    if np.any(abs(end[:-1, 2] - start[1:, 2]) > _TOLERANCE):
        raise ValueError("Transform endpoints must have the same pole latitude")
    levels = np.r_[start[:, 2], end[-1, 2]]
    if np.any(abs(levels) >= 1 - _TOLERANCE):
        raise ValueError("An opening strip cannot touch the rotation pole")
    normals = np.cross(start, end - start)
    normals /= np.linalg.norm(normals, axis=1, keepdims=True)
    for points in (start, end):
        if np.any(np.cross(normals, points)[:, 2] <= _TOLERANCE):
            raise ValueError("An opening segment turns back in pole latitude")
    slope = normals[:, 2] / np.linalg.norm(normals[:, :2], axis=1)
    endpoints = np.stack((start, end), axis=1)
    longitude = np.arctan2(endpoints[:, :, 1], endpoints[:, :, 0])
    shift = np.arcsin(np.clip(slope * levels[:-1] / np.sqrt(1 - levels[:-1] ** 2), -1, 1))
    return _Profile(
        levels,
        longitude[:, 0] - shift,
        slope,
        endpoints[[0, -1], [0, 1]],
        longitude,
        indices,
        normals,
    )


def _integral(low: np.ndarray, high: np.ndarray, angles: np.ndarray) -> np.ndarray:
    """Integrate longitude against sine latitude on monotone minor great-circle arcs."""
    horizontal = np.sqrt((1 - low**2) * (1 - high**2))
    factor = (low + high) / (1 + low * high + horizontal)
    change = angles[:, 1] - angles[:, 0]
    sector = 2 * np.arctan(factor * np.tan(change / 2))
    return np.asarray(angles[:, 1] * high - angles[:, 0] * low - sector)


@dataclass(frozen=True)
class _Geometry:
    frame: np.ndarray
    speed: float
    source: _Profile
    target: _Profile
    cells: np.ndarray
    left: np.ndarray
    right: np.ndarray
    original: np.ndarray
    proposed: np.ndarray


def _geometry(
    initial_xyz: np.ndarray,
    candidate_xyz: np.ndarray,
    relative_omega_rad_yr: np.ndarray,
    years: float,
) -> _Geometry:
    omega = np.asarray(relative_omega_rad_yr, dtype=float)
    speed = float(np.linalg.norm(omega))
    if omega.shape != (3,) or not np.isfinite(speed) or speed <= 0:
        raise ValueError("Expected a nonzero finite relative rotation")
    if not np.isfinite(years) or years < 0:
        raise ValueError("Expected nonnegative finite duration")
    pole = omega / speed
    first, _ = _endpoints(initial_xyz)
    if not len(first):
        raise ValueError("Expected at least one opening segment")
    tangent = np.cross(pole, first[0])
    if np.linalg.norm(tangent) <= _TOLERANCE:
        raise ValueError("An opening strip cannot touch the rotation pole")
    tangent /= np.linalg.norm(tangent)
    frame = np.stack((np.cross(tangent, pole), tangent, pole))
    source, target = (_profile(edges, frame) for edges in (initial_xyz, candidate_xyz))
    if np.any(np.linalg.norm(source.ends - target.ends, axis=1) > _TOLERANCE):
        raise ValueError("Expected fixed rift endpoints")
    levels = np.sort(np.r_[source.levels, target.levels])
    levels = levels[np.r_[True, np.diff(levels) > _TOLERANCE]]
    low, high = levels[:-1], levels[1:]
    middle = (low + high) / 2
    cells = np.column_stack((low, high))
    left = np.searchsorted(source.levels, middle) - 1
    right = np.searchsorted(target.levels, middle) - 1
    original = source.at(cells, left[:, None])
    proposed = target.at(cells, right[:, None])
    half = speed * years / 2
    if np.ptp(np.stack((original, proposed))) + 2 * half >= np.pi:
        raise ValueError("Split the local opening strip before it spans half a turn")
    return _Geometry(frame, speed, source, target, cells, left, right, original, proposed)


def opening_strip(
    initial_xyz: np.ndarray,
    candidate_xyz: np.ndarray,
    relative_omega_rad_yr: np.ndarray,
    *,
    years: float,
    radius_km: float,
) -> OpeningStrip:
    """Compare two ordered lists of opening arcs, each shaped (count, 2, 3).

    Intervening jumps follow the common pole latitude and do not create crust.
    West and east refer to decreasing and increasing longitude about the supplied
    pole. In the bisecting frame the old margins move by half the relative angle.
    This bound excludes distributed strain and reassignment of existing material.
    """
    if not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("Expected positive finite radius")
    geometry = _geometry(initial_xyz, candidate_xyz, relative_omega_rad_yr, years)
    source, target = geometry.source, geometry.target
    left, right, cells = geometry.left, geometry.right, geometry.cells
    original, proposed = geometry.original, geometry.proposed
    low, high = cells.T
    half = geometry.speed * years / 2
    delta = proposed - original
    signed = _integral(low, high, proposed) - _integral(low, high, original)

    def excess(sign: int) -> float:
        def margin(level: float, index: int) -> float:
            height = np.asarray(level)
            offset = target.at(height, right[index]) - source.at(height, left[index])
            return float(sign * offset - half)

        outside = sign * delta > half
        full = outside.all(axis=1)
        total = np.sum(sign * signed[full] - half * (high[full] - low[full]))
        for index in np.flatnonzero(outside[:, 0] != outside[:, 1]):
            cut = brentq(margin, low[index], high[index], args=(index,), xtol=np.finfo(float).eps)
            interval = cells[index : index + 1].copy()
            interval[0, int(outside[index, 0])] = cut
            lower, upper = interval.T
            old = _integral(lower, upper, source.at(interval, left[index]))
            new = _integral(lower, upper, target.at(interval, right[index]))
            total += max(0.0, float((sign * (new - old) - half * (upper - lower))[0]))
        return float(max(0.0, total) * radius_km**2)

    return OpeningStrip(
        minimum_years=float(2 * np.max(abs(delta)) / geometry.speed),
        opened_km2=float((high[-1] - low[0]) * 2 * half * radius_km**2),
        west_excess_km2=excess(-1),
        east_excess_km2=excess(1),
        signed_shift_km2=float(signed.sum() * radius_km**2),
    )


def opening_births(
    initial_xyz: np.ndarray,
    candidate_xyz: np.ndarray,
    relative_omega_rad_yr: np.ndarray,
    points_xyz: np.ndarray,
    *,
    years: float,
) -> StripBirths:
    """Invert linear axis migration in relative-pole longitude at each latitude.

    Material rotates west (-1) or east (+1) at half the relative rate after
    birth. A current ridge has flank zero. Old crust, jumps, their exact traces
    and the two end latitudes have no unique birth here and return NaN.
    """
    geometry = _geometry(initial_xyz, candidate_xyz, relative_omega_rad_yr, years)
    half = geometry.speed * years / 2
    if np.max(abs(geometry.proposed - geometry.original)) > half + _TOLERANCE:
        raise ValueError("Axis migration would transfer old material")
    points = np.asarray(points_xyz, dtype=float)
    if (
        points.ndim != 2
        or points.shape[1:] != (3,)
        or not np.all(abs(np.linalg.norm(points, axis=1) - 1) <= _TOLERANCE)
    ):
        raise ValueError("Expected an array of unit sample points")
    count = len(points)
    result = StripBirths(
        np.full(count, np.nan),
        np.full_like(points, np.nan),
        np.zeros(count, dtype=np.int8),
        np.full(count, -1, dtype=np.intp),
        np.full(count, -1, dtype=np.intp),
    )
    if not years:
        return result
    source, target = geometry.source, geometry.target
    local = points @ geometry.frame.T
    levels = local[:, 2]
    active = np.flatnonzero(
        (levels > source.levels[0] + _TOLERANCE) & (levels < source.levels[-1] - _TOLERANCE)
    )
    height = levels[active]
    first, old_jump = source.locate(height)
    last, new_jump = target.locate(height)
    old = source.at(height, first)
    axis = target.at(height, last)
    longitude = np.arctan2(local[active, 1], local[active, 0])
    valid = (abs(longitude - old) < half - _TOLERANCE) & ~old_jump & ~new_jump
    rows = active[valid]
    distance = longitude[valid] - axis[valid]
    distance[target.on_arc(local[rows], last[valid])] = 0
    side = np.sign(distance)
    fraction = abs(distance) / (half - side * (axis[valid] - old[valid]))
    result.age_years[rows] = fraction * years
    result.flank[rows] = side
    result.initial_segment[rows] = source.indices[first[valid]]
    result.candidate_segment[rows] = target.indices[last[valid]]
    birth = longitude[valid] - side * half * fraction
    horizontal = np.sqrt(1 - levels[rows] ** 2)
    xyz = np.column_stack((horizontal * np.cos(birth), horizontal * np.sin(birth), levels[rows]))
    result.birth_xyz[rows] = xyz @ geometry.frame
    return result
