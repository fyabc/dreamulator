"""Spherical CVT (Centroidal Voronoi Tessellation) mesh generation.

Pipeline:
    1. Fibonacci sphere spiral → uniform initial points
    2. Optional random jitter
    3. Lloyd relaxation iterations (Euclidean centroid → project to sphere)
    4. SphericalVoronoi computation
    5. Adjacency graph construction (Delaunay dual)
    6. Cell area computation (spherical polygon excess)

See ``docs/design/pipelines/geology/geological-pipeline.md`` §3 for algorithm details.
"""

from __future__ import annotations

import logging
from itertools import chain, pairwise
from typing import Any

import numpy as np
from scipy.sparse import csr_matrix
from scipy.spatial import ConvexHull, SphericalVoronoi, cKDTree

from .models import CVTMesh, VoronoiCell
from .pipeline_types import TerrainPipelineConfig, xyz_to_lonlat

logger = logging.getLogger(__name__)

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


def jitter_points(
    points: np.ndarray,
    sigma: float,
    rng: np.random.Generator,
) -> np.ndarray:
    """Apply random tangential displacement and re-project to sphere.

    Args:
        points: (n, 3) unit sphere points.
        sigma: Jitter magnitude as fraction of average cell spacing.
            Average cell spacing ≈ sqrt(4π / N).
        rng: Random number generator.

    Returns:
        Jittered points on unit sphere, shape (n, 3).
    """
    if sigma <= 0:
        return points.copy()

    n = len(points)
    avg_spacing = np.sqrt(4 * np.pi / n)
    noise_scale = sigma * avg_spacing

    # Random displacement in 3D
    noise = rng.standard_normal((n, 3)) * noise_scale

    # Add noise and re-project to unit sphere
    displaced = points + noise
    norms = np.linalg.norm(displaced, axis=1, keepdims=True)
    return np.asarray(displaced / np.maximum(norms, 1e-12))


# ---------------------------------------------------------------------------
# Lloyd relaxation
# ---------------------------------------------------------------------------


def lloyd_relaxation_step(points: np.ndarray) -> np.ndarray:
    """Move each generator to its mean Voronoi vertex on the unit sphere."""
    points = np.asarray(points, dtype=np.float64)
    # Match the unit-sphere generator checks used for the final Voronoi mesh.
    threshold = 1e-6
    if points.ndim != 2 or points.shape[1] != 3 or len(points) < 4:
        raise ValueError("Lloyd relaxation requires at least four 3-D points")
    if np.linalg.matrix_rank(points - points[0], tol=threshold) < 3:
        raise ValueError("Rank of input points must be at least 3")
    if cKDTree(points).query_pairs(threshold):
        raise ValueError("Duplicate generators present.")
    if np.abs(np.linalg.norm(points, axis=1) - 1.0).max() >= threshold:
        raise ValueError("Radius inconsistent with generators.")

    hull = ConvexHull(points)
    # The outward normal of a hull facet is its dual Voronoi vertex.
    # Accumulate it into each incident generator without ordering polygons.
    cells = hull.simplices.ravel()
    vertices = hull.equations[:, :3]
    count = np.bincount(cells, minlength=len(points))
    sums = np.stack(
        [
            np.bincount(cells, weights=np.repeat(vertices[:, axis], 3), minlength=len(points))
            for axis in range(3)
        ],
        axis=1,
    )
    good = np.flatnonzero(count)
    centroid = sums[good] / count[good, None]
    norm = np.linalg.norm(centroid, axis=1)
    keep = norm >= 1e-12
    result = points.copy()
    result[good[keep]] = centroid[keep] / norm[keep, None]
    return result


def lloyd_relaxation(
    points: np.ndarray,
    iterations: int,
) -> np.ndarray:
    """Run multiple Lloyd relaxation steps.

    Args:
        points: (n, 3) initial generator points.
        iterations: Number of relaxation steps.

    Returns:
        Relaxed points on unit sphere.
    """
    try:
        from dreamulator.utils.progress import make_progress

        _prog = make_progress()
        _task = _prog.add_task("  Lloyd relaxation", total=iterations)
        _prog.start()
        for i in range(iterations):
            logger.debug("Lloyd relaxation step %d/%d", i + 1, iterations)
            points = lloyd_relaxation_step(points)
            _prog.update(_task, completed=i + 1)
        _prog.stop()
    except ImportError:
        for i in range(iterations):
            logger.debug("Lloyd relaxation step %d/%d", i + 1, iterations)
            points = lloyd_relaxation_step(points)
    return points


# ---------------------------------------------------------------------------
# Adjacency graph
# ---------------------------------------------------------------------------


def _flatten_regions(regions: list[list[int]]) -> tuple[np.ndarray, np.ndarray]:
    """Flatten valid polygon rows in their original order."""
    valid = [region if -1 not in region else [] for region in regions]
    offsets = np.empty(len(valid) + 1, dtype=np.intp)
    offsets[0] = 0
    np.cumsum(np.fromiter(map(len, valid), dtype=np.intp, count=len(valid)), out=offsets[1:])
    vertices = np.fromiter(chain.from_iterable(valid), dtype=np.intp, count=int(offsets[-1]))
    return offsets, vertices


def build_adjacency_graph(sv: Any) -> dict[int, list[int]]:
    """Return sorted neighbors, using the shared vertices of the triangulated dual."""
    n = len(sv.regions)
    offsets, vertices = _flatten_regions(sv.regions)
    incidence = csr_matrix(
        (np.ones(len(vertices), dtype=bool), vertices, offsets), shape=(n, len(sv.vertices))
    )
    incidence.sum_duplicates()
    adjacency = incidence @ incidence.T
    adjacency.setdiag(False)
    adjacency.eliminate_zeros()
    adjacency.sort_indices()
    neighbors = adjacency.indices.tolist()
    return {i: neighbors[a:b] for i, (a, b) in enumerate(pairwise(adjacency.indptr.tolist()))}


# ---------------------------------------------------------------------------
# Cell area computation
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Main entry point
# ---------------------------------------------------------------------------


def generate_cvt_mesh(config: TerrainPipelineConfig) -> CVTMesh:
    """Generate a complete CVT mesh for the given configuration.

    This is the main entry point for Stage 1 of the terrain pipeline.

    Args:
        config: Pipeline configuration.

    Returns:
        CVTMesh with cells, adjacency, vertices, and regions populated.
    """
    rng = np.random.default_rng(config.seed)
    n = config.num_nodes

    logger.info("Generating CVT mesh with %d nodes (seed=%d)", n, config.seed)

    # 1. Fibonacci sphere spiral
    logger.info("  Step 1/6: Fibonacci sphere spiral")
    points = fibonacci_sphere(n)

    # 2. Random jitter
    logger.info("  Step 2/6: Random jitter (σ=%.2f)", config.jitter_sigma)
    points = jitter_points(points, config.jitter_sigma, rng)

    # 3. Lloyd relaxation
    logger.info("  Step 3/6: Lloyd relaxation (%d iterations)", config.lloyd_iterations)
    if config.lloyd_iterations > 0:
        points = lloyd_relaxation(points, config.lloyd_iterations)

    # 4. SphericalVoronoi computation
    logger.info("  Step 4/6: SphericalVoronoi computation")
    sv: Any = SphericalVoronoi(points, radius=1.0, center=np.zeros(3))
    sv.sort_vertices_of_regions()

    # 5. Adjacency graph
    logger.info("  Step 5/6: Adjacency graph construction")
    adjacency = build_adjacency_graph(sv)

    # 6. Build CVTMesh
    logger.info("  Step 6/6: Building CVTMesh object")
    cells = _build_cells(points, sv, adjacency, config.radius_km)
    vertices = sv.vertices.tolist()
    regions = [list(r) if r and -1 not in r else [] for r in sv.regions]

    # Adjacency keys must be strings for JSON serialization
    adj_str = {str(k): v for k, v in adjacency.items()}

    mesh = CVTMesh(
        seed=config.seed,
        num_cells=n,
        jitter_sigma=config.jitter_sigma,
        lloyd_iterations=config.lloyd_iterations,
        cells=cells,
        adjacency=adj_str,
        vertices=vertices,
        regions=regions,
    )

    logger.info(
        "CVT mesh complete: %d cells, %d vertices, %d edges",
        n,
        len(vertices),
        sum(len(v) for v in adjacency.values()) // 2,
    )
    return mesh


def _build_cells(
    points: np.ndarray,
    sv: Any,
    adjacency: dict[int, list[int]],
    radius_km: float,
) -> list[VoronoiCell]:
    """Create VoronoiCell objects from generator points and SphericalVoronoi."""
    n = len(points)
    # Stage 1.4: vectorized spherical polygon areas via a flat triangle-fan
    # table across all cells (was a per-cell _spherical_polygon_area call
    # with an inner per-triangle numpy-scalar loop).
    offsets, vertices = _flatten_regions(sv.regions)
    counts = np.maximum(np.diff(offsets) - 2, 0)
    owner = np.repeat(np.arange(n, dtype=np.intp), counts)
    areas = np.zeros(n, dtype=np.float64)
    if len(owner) > 0:
        origin = offsets[owner]
        fan_start = (np.cumsum(counts) - counts)[owner]
        second = origin + np.arange(len(owner), dtype=np.intp) - fan_start + 1
        v0 = sv.vertices[vertices[origin]]
        v1 = sv.vertices[vertices[second]]
        v2 = sv.vertices[vertices[second + 1]]
        # Signed solid angle of each triangle (v0, v1, v2) — L'Huilier form
        numerator = np.einsum("ij,ij->i", v0, np.cross(v1, v2))
        denominator = (
            1.0
            + np.einsum("ij,ij->i", v0, v1)
            + np.einsum("ij,ij->i", v1, v2)
            + np.einsum("ij,ij->i", v0, v2)
        )
        tri_area = np.zeros(len(owner), dtype=np.float64)
        ok = np.abs(denominator) >= 1e-15
        tri_area[ok] = 2.0 * np.arctan2(numerator[ok], denominator[ok])
        areas = areas + np.bincount(owner, weights=tri_area, minlength=len(areas))
        areas = np.abs(areas) * radius_km**2

    lon, lat = xyz_to_lonlat(points[:, 0], points[:, 1], points[:, 2])
    return [
        VoronoiCell(
            id=i,
            lon=lon_deg,
            lat=lat_deg,
            x=x,
            y=y,
            z=z,
            area_km2=area,
            neighbors=adjacency.get(i, []),
        )
        for i, ((x, y, z), lon_deg, lat_deg, area) in enumerate(
            zip(
                points.tolist(),
                np.asarray(lon).tolist(),
                np.asarray(lat).tolist(),
                areas.tolist(),
                strict=True,
            )
        )
    ]
