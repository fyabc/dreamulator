#!/usr/bin/env python3
"""Summarize the latitude profile of horizontal divergence from saved surface winds.

Rebuild the desired world branch with dreamulator build before scoring new code.
"""

from __future__ import annotations

import argparse
import time
from pathlib import Path

import numpy as np


def _find_project_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _surface_divergence(
    nodes_xyz: np.ndarray,
    wind: np.ndarray,
    neighbors: list[list[int]],
    areas_ster: np.ndarray,
) -> np.ndarray:
    """Finite-volume surface divergence ∇·u (1/radian) on the CVT graph.

    ``div_i = (1/A_i) ∮ u · n̂ dl``, discretised over the Voronoi edges as the
    net outward flux of the edge-averaged wind.  Positive = outward flux
    (divergence → sinking / dry); negative = inward flux (convergence → rising
    / rain).  ``areas_ster`` is each cell's area in steradians (area_km2/R²).

    Args:
        nodes_xyz: Unit sphere coordinates, shape (N, 3).
        wind: Surface wind vectors (m/s), shape (N, 3).
        neighbors: Per-cell neighbour index lists.
        areas_ster: Per-cell area in steradians, shape (N,).

    Returns:
        Surface divergence in 1/radian, shape (N,).
    """
    n = len(nodes_xyz)
    div = np.zeros(n, dtype=np.float64)
    for i in range(n):
        xi = nodes_xyz[i]
        for j in neighbors[i]:
            if j < 0 or j >= n:
                continue
            xj = nodes_xyz[j]
            # tangent unit vector from i toward j (outward edge normal)
            d = xj - xi
            d = d - float(np.dot(d, xi)) * xi
            dn = float(np.linalg.norm(d))
            if dn < 1e-12:
                continue
            d = d / dn
            # edge length (angular, unit sphere)
            length = float(np.arccos(np.clip(float(np.dot(xi, xj)), -1.0, 1.0)))
            # outward flux of the edge-averaged wind
            flux = 0.5 * (float(np.dot(wind[i], d)) + float(np.dot(wind[j], d))) * length
            div[i] += flux
        div[i] /= areas_ster[i]
    return div


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--world", default="earth")
    parser.add_argument("--planet", default="planet_earth")
    parser.add_argument("--world-dir", default="data/worlds")
    parser.add_argument("--branch", default="climate-dev", help="use an empty string for root")
    parser.add_argument("--n-band", type=int, default=9, help="latitude bands for the report")
    parser.add_argument("--radius", type=float, default=6371.0, help="planet radius in km")
    parser.add_argument("--rebuild", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    t_start = time.time()

    if args.rebuild:
        parser.error(
            "Build separately with dreamulator build WORLD --only climate --force, "
            "then rerun this diagnostic."
        )

    from dreamulator.validate_climate import load_saved_model_climate

    world_dir = _find_project_root() / args.world_dir / args.world
    try:
        mesh, _, scope, metadata = load_saved_model_climate(
            world_dir, args.planet, args.branch or None
        )
    except (OSError, ValueError) as error:
        parser.error(str(error))
    solver = metadata.get("climate_solver") or "unknown solver"
    print(f"Saved climate from {scope.name} ({solver}).")

    from dreamulator.map.ocean_circulation import east_north_basis

    if any(c.wind_east_m_s is None or c.wind_north_m_s is None for c in mesh.cells):
        parser.error("The saved climate does not contain a complete annual wind field.")
    lat_deg = np.array([c.lat for c in mesh.cells], dtype=np.float64)
    nodes_xyz = np.array([[c.x, c.y, c.z] for c in mesh.cells], dtype=np.float64)
    neighbors = [list(c.neighbors) for c in mesh.cells]
    we = np.array([c.wind_east_m_s for c in mesh.cells], dtype=np.float64)
    wn = np.array([c.wind_north_m_s for c in mesh.cells], dtype=np.float64)
    east, north = east_north_basis(nodes_xyz)
    wind = we[:, None] * east + wn[:, None] * north

    areas_ster = np.array([c.area_km2 for c in mesh.cells], dtype=np.float64) / (args.radius**2)
    div = _surface_divergence(nodes_xyz, wind, neighbors, areas_ster)

    # Zonal-mean divergence in latitude bands.
    print("\nSurface-wind divergence div(u) (m/s per radian)")
    print(f"{'lat':>6} {'divergence':>12}   sign")
    for b in range(args.n_band):
        lo = -90.0 + b * (180.0 / args.n_band)
        hi = lo + 180.0 / args.n_band
        m = (lat_deg >= lo) & (lat_deg < hi)
        if m.sum() == 0:
            continue
        d = float(div[m].mean())
        sign = "convergence (rising/rain)" if d < 0 else "divergence (sinking/dry)"
        print(f"{(lo + hi) / 2:>+6.1f} {d:>+12.3e}   {sign}")

    print(f"\n(total {time.time() - t_start:.1f}s, saved-result mode)")


if __name__ == "__main__":
    main()
