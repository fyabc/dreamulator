"""Rigid plate motion integrated over spherical Voronoi contacts."""

from __future__ import annotations

import numpy as np


def contact_velocity_cm_yr(
    endpoints_xyz: np.ndarray,
    toward_second_xyz: np.ndarray,
    relative_omega_rad_yr: np.ndarray,
    *,
    radius_km: float,
) -> np.ndarray:
    """Return signed mean normal and tangential speeds for each minor great-circle arc.

    The two endpoints are unordered. The cell-centre difference B minus A orients
    the unit normal n towards B. For rotation A minus B, positive normal speed
    closes the contact. The tangent is n cross r at radial unit vector r.
    The mean radial vector is the midpoint direction times sinc(half the angle);
    the tangential speed is constant along the arc. No velocity threshold is applied.
    """
    points = np.asarray(endpoints_xyz, dtype=np.float64)
    toward = np.asarray(toward_second_xyz, dtype=np.float64)
    omega = np.asarray(relative_omega_rad_yr, dtype=np.float64)
    if points.ndim != 3 or points.shape[1:] != (2, 3):
        raise ValueError("Expected two 3D endpoints per contact")
    if toward.shape != (len(points), 3) or omega.shape != toward.shape:
        raise ValueError("Expected one direction and one rotation vector per contact")
    if not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("radius_km must be finite and positive")
    if not all(np.isfinite(values).all() for values in (points, toward, omega)):
        raise ValueError("Contact inputs must be finite")
    lengths = np.linalg.norm(points, axis=2, keepdims=True)
    if np.any(lengths == 0):
        raise ValueError("A contact endpoint cannot be at the planet centre")
    start, end = np.moveaxis(points / lengths, 1, 0)
    pole = np.cross(start, end)
    orientation = np.sign(np.sum(pole * toward, axis=1))
    if np.any(orientation == 0):
        raise ValueError("Cannot orient a degenerate or ambiguous contact")
    sine = np.linalg.norm(pole, axis=1)
    normal = pole * (orientation / sine)[:, None]
    angle = np.arctan2(sine, np.sum(start * end, axis=1))
    closing = -orientation * np.sum(omega * (end - start), axis=1) / angle
    sliding = np.sum(omega * normal, axis=1)
    return np.column_stack((closing, sliding)) * (radius_km * 1e5)
