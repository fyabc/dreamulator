"""Deterministic spherical sites for tectonic seeds and atlas sampling."""

import numpy as np

# Golden ratio for Fibonacci spiral
_PHI = (1 + np.sqrt(5)) / 2


# ---------------------------------------------------------------------------
# Point generation
# ---------------------------------------------------------------------------


def fibonacci_sphere(n: int) -> np.ndarray:
    """Generate *n* approximately uniform points on the unit sphere.

    Uses the Fibonacci spiral:
        φ_k = arccos(1 - 2(k + 0.5) / N)
        θ_k = 2π k / Φ

    Args:
        n: Number of points.

    Returns:
        Array of shape (n, 3) with unit vectors.
    """
    indices = np.arange(n, dtype=np.float64)
    phi = np.arccos(1 - 2 * (indices + 0.5) / n)  # polar angle [0, π]
    theta = 2 * np.pi * indices / _PHI  # azimuthal angle

    x = np.sin(phi) * np.cos(theta)
    y = np.cos(phi)  # y = up (north pole)
    z = np.sin(phi) * np.sin(theta)

    return np.column_stack([x, y, z])
