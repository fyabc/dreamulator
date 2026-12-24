"""Local great-circle contacts permitted by two sets of plate samples."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np


@dataclass(frozen=True)
class ContactCone:
    """Open interval of normal angles, limiting speeds and one feasible oriented pole."""

    angles_rad: tuple[float, float]
    closing_cm_yr: tuple[float, float]
    pole_xyz: np.ndarray


def contact_cone(
    pairs_xyz: np.ndarray, relative_omega_rad_yr: np.ndarray, *, radius_km: float
) -> ContactCone | None:
    """Bound closing speeds for every straight separator of a local contact window.

    The first pair A, B sets the midpoint and the zero-angle normal towards B.
    All pairs must follow that side order and lie in the midpoint's hemisphere.
    Increasing angles rotate around the midpoint. Return None if the samples
    cannot be strictly separated, including numerically unresolved tangencies.

    Gnomonic projection turns each great circle into a line. Its normal must
    have positive dot product with every projected B minus every projected A.
    At the foot of the midpoint on that circle, the normal speed for rotation
    A minus B equals the midpoint velocity dotted with the unit tangent-plane
    normal, independent of the line's offset. It is not a material flux.
    """
    pairs = np.asarray(pairs_xyz, dtype=np.float64)
    omega = np.asarray(relative_omega_rad_yr, dtype=np.float64)
    if pairs.ndim != 3 or pairs.shape[1:] != (2, 3) or not len(pairs):
        raise ValueError("Expected a nonempty window of oriented 3D pairs")
    if omega.shape != (3,) or not np.isfinite(omega).all():
        raise ValueError("Expected a finite relative rotation vector")
    if not math.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("Expected a positive finite radius_km")
    norms = np.linalg.norm(pairs, axis=2, keepdims=True)
    if not np.isfinite(norms).all() or np.any(norms == 0):
        raise ValueError("Invalid cell centre")
    pairs = pairs / norms
    first, second = pairs[0]
    centre = first + second
    across = second - first
    tolerance = 64 * np.finfo(float).eps
    if min(np.linalg.norm(centre), np.linalg.norm(across)) <= tolerance:
        raise ValueError("Degenerate reference pair")
    centre /= np.linalg.norm(centre)
    along = np.cross(centre, across)
    along /= np.linalg.norm(along)
    basis = np.stack([np.cross(along, centre), along])
    depths = pairs @ centre
    if np.any(depths <= tolerance):
        raise ValueError("Samples must share the reference hemisphere")
    plane = (pairs @ basis.T) / depths[:, :, None]
    delta = plane[:, None, 1] - plane[None, :, 0]
    directions = np.arctan2(delta[..., 1], delta[..., 0])
    low = float(directions.max()) - math.pi / 2
    high = float(directions.min()) + math.pi / 2
    if high - low <= tolerance:
        return None
    middle = (low + high) / 2
    normal = np.array([math.cos(middle), math.sin(middle)])
    first_limit = (plane[:, 0] @ normal).max()
    second_limit = (plane[:, 1] @ normal).min()
    if second_limit - first_limit <= tolerance:
        return None
    pole = normal @ basis - centre * ((first_limit + second_limit) / 2)
    pole /= np.linalg.norm(pole)
    across_speed, along_speed = basis @ np.cross(omega, centre) * (radius_km * 1e5)
    limits = [
        across_speed * math.cos(angle) + along_speed * math.sin(angle) for angle in (low, high)
    ]
    direction = math.atan2(along_speed, across_speed)
    magnitude = math.hypot(across_speed, along_speed)
    if low <= direction <= high:
        limits.append(magnitude)
    if low <= direction - math.pi <= high or low <= direction + math.pi <= high:
        limits.append(-magnitude)
    return ContactCone((low, high), (float(min(limits)), float(max(limits))), pole)
