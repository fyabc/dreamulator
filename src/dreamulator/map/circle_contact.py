"""Directed spherical circle arcs and instantaneous rigid-motion integrals."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .plate_drift import ContactFlux


@dataclass(frozen=True)
class CircleContact:
    """Positive sweeps around directed axes, with the second plate to the left."""

    sweep_rad: np.ndarray
    length_km: np.ndarray
    area_correction_sr: np.ndarray
    flux: ContactFlux


def _dot(first: np.ndarray, second: np.ndarray) -> np.ndarray:
    return np.asarray(np.sum(first * second, axis=-1))


def _normal_integrals(
    radial: np.ndarray, tangent: np.ndarray, sweep: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Integrate radial*sin(angle) - tangent*cos(angle) between successive zeros."""
    root = np.arctan2(tangent, radial) % np.pi
    cuts = np.column_stack((np.zeros_like(root), root, root + np.pi, sweep))
    cuts = np.minimum(cuts, sweep[:, None])
    middle = (cuts[:, :-1] + cuts[:, 1:]) / 2
    speed = radial[:, None] * np.sin(middle) - tangent[:, None] * np.cos(middle)
    signed = 2 * np.sin(np.diff(cuts, axis=1) / 2) * speed
    return np.maximum(signed, 0).sum(axis=1), np.maximum(-signed, 0).sum(axis=1)


def _endpoints(endpoints_xyz: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    points = np.asarray(endpoints_xyz, dtype=float)
    tolerance = 64 * np.finfo(float).eps
    if points.ndim != 3 or points.shape[1:] != (2, 3):
        raise ValueError("Expected two 3D endpoints per arc")
    if not np.all(abs(np.linalg.norm(points, axis=-1) - 1) <= tolerance):
        raise ValueError("Endpoints must be unit vectors")
    first, last = points.transpose(1, 0, 2)
    if np.any(np.linalg.norm(first + last, axis=1) <= tolerance):
        raise ValueError("Split antipodal chords before computing an area correction")
    if np.any(np.linalg.norm(first - last, axis=1) <= tolerance):
        raise ValueError("A finite arc requires distinct endpoints")
    return first, last


def minor_circle_axes(
    endpoints_xyz: np.ndarray, geodesic_curvature_per_km: np.ndarray, *, radius_km: float
) -> np.ndarray:
    """Find the minor-arc pole. Positive curvature bends towards position cross tangent.

    The axis lies in the chord bisector plane. At unit sphere plane height h,
    geodesic curvature times planet radius is h / sqrt(1 - h**2).
    """
    first, last = _endpoints(endpoints_xyz)
    curvature = np.asarray(geodesic_curvature_per_km, dtype=float)
    if curvature.shape != (len(first),) or not np.isfinite(curvature).all():
        raise ValueError("Expected one finite geodesic curvature per arc")
    if not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("Expected a positive finite radius")
    middle = first + last
    diameter = np.linalg.norm(middle, axis=1)
    middle /= diameter[:, None]
    normal = np.cross(middle, last - first)
    normal /= np.linalg.norm(normal, axis=1, keepdims=True)
    scaled = curvature * radius_km
    component = 2 * (scaled / np.hypot(1, scaled)) / diameter
    if not np.all(abs(component) <= 1 + 64 * np.finfo(float).eps):
        raise ValueError("The requested curvature cannot span the chord")
    component = np.clip(component, -1, 1)[:, None]
    return np.asarray(component * middle + np.sqrt(1 - component**2) * normal)


def _frame(
    first: np.ndarray, last: np.ndarray, axes: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    tolerance = 64 * np.finfo(float).eps
    if axes.shape != first.shape or not np.all(abs(np.linalg.norm(axes, axis=1) - 1) <= tolerance):
        raise ValueError("Expected one directed unit axis per arc")
    height = _dot(axes, first)
    if np.any(abs(_dot(axes, last) - height) > tolerance):
        raise ValueError("Endpoints do not lie on the same circle")
    east = np.cross(axes, first)
    circle_radius = np.linalg.norm(east, axis=1)
    last_radius = np.linalg.norm(np.cross(axes, last), axis=1)
    if np.any(abs(circle_radius - last_radius) > tolerance):
        raise ValueError("Endpoints disagree on the circle radius")
    if np.any(circle_radius <= tolerance):
        raise ValueError("A finite arc requires endpoints away from the axis")
    east /= circle_radius[:, None]
    outward = np.cross(east, axes)
    sweep = np.arctan2(_dot(last - first, east), _dot(last, outward)) % (2 * np.pi)
    return height, circle_radius, east, outward, sweep


def sample_circle(
    endpoints_xyz: np.ndarray, directed_axes_xyz: np.ndarray, fractions: np.ndarray
) -> np.ndarray:
    """Evaluate each oriented circle at common fractions of its true arc length."""
    first, last = _endpoints(endpoints_xyz)
    axes = np.asarray(directed_axes_xyz, dtype=float)
    stations = np.asarray(fractions, dtype=float)
    if stations.ndim != 1 or not np.all((stations >= 0) & (stations <= 1)):
        raise ValueError("Expected a vector of fractions in [0, 1]")
    _, radius, east, outward, sweep = _frame(first, last, axes)
    angles = sweep[:, None, None] * stations[None, :, None]
    shift = np.sin(angles) * east[:, None] - 2 * np.sin(angles / 2) ** 2 * outward[:, None]
    points = first[:, None] + radius[:, None, None] * shift
    points[:, stations == 1] = last[:, None]
    return np.asarray(points)


def circle_contact(
    endpoints_xyz: np.ndarray,
    directed_axes_xyz: np.ndarray,
    relative_omega_rad_yr: np.ndarray,
    *,
    radius_km: float,
) -> CircleContact:
    """Integrate right-minus-left rotation on arcs shorter than one revolution.

    The directed unit axis encodes the sense of traversal by the right-hand rule.
    Positive normal velocity closes the contact. The area correction adds the
    signed lens between the arc and its minor great-circle chord to the left face.
    A major arc and the minor chord can bound a hemisphere. Signed areas are
    modulo 4*pi; use a consistent area branch when summing a global ring.
    Antipodal endpoints have no unique chord and must be split before use.
    """
    first, last = _endpoints(endpoints_xyz)
    axes = np.asarray(directed_axes_xyz, dtype=float)
    omega = np.asarray(relative_omega_rad_yr, dtype=float)
    if axes.shape != (len(first), 3) or axes.shape != omega.shape:
        raise ValueError("Expected a directed axis and relative rotation per arc")
    if not np.isfinite(radius_km) or radius_km <= 0 or not np.isfinite(omega).all():
        raise ValueError("Expected finite rotation and positive finite radius")
    height, circle_radius, east, outward, sweep = _frame(first, last, axes)
    half = sweep / 2
    correction = 2 * np.arctan2(height * np.sin(half), np.cos(half)) - height * sweep
    transverse = np.cross(omega, axes)
    radial = -_dot(transverse, east)
    tangent = _dot(transverse, outward)
    closing, opening = _normal_integrals(radial, tangent, sweep)
    mean_radial = (radial * np.cos(half) + tangent * np.sin(half)) * np.sinc(half / np.pi)
    sliding = circle_radius * _dot(omega, axes) - height * mean_radial
    scale = circle_radius * radius_km**2 * 1e6
    flux = ContactFlux(closing * scale, opening * scale, sliding * radius_km * 1e5)
    return CircleContact(sweep, circle_radius * sweep * radius_km, correction, flux)
