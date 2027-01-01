"""Independent cubed-sphere solver sites for rapid material tectonics."""

from __future__ import annotations

import numpy as np
from scipy.spatial import cKDTree

from .cube_grid import FRAMES, direction, to_engine_xyz
from .cube_topology import components, geometry, halo
from .grid_columns import GridColumns
from .models import CubeWorkGrid
from .pipeline_types import TerrainPipelineConfig, xyz_to_lonlat

WORK_FACE_SIZE = 192


def shared_edges(mesh: CubeWorkGrid) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Pair west, east, north and south neighbours with corners ordered NW, NE, SE, SW."""
    neighbors = mesh.cells.neighbors
    origin, side = np.nonzero(neighbors > np.arange(mesh.num_cells)[:, None])
    target = neighbors[origin, side]
    return origin, target, *edge_vertices(mesh.regions, origin, side)


def edge_vertices(
    regions: np.ndarray, origin: np.ndarray, side: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Get shared vertex IDs for west, east, north and south edges."""
    first = regions[origin, np.array([0, 1, 0, 3])[side]]
    second = regions[origin, np.array([3, 2, 1, 2])[side]]
    return first, second


def _corners(size: int) -> tuple[np.ndarray, np.ndarray]:
    col, row = np.meshgrid(np.arange(size + 1), np.arange(size + 1))
    keys = np.concatenate(
        [
            (
                size * normal
                + (2 * col[..., None] - size) * right
                + (2 * row[..., None] - size) * down
            ).reshape(-1, 3)
            for normal, right, down in FRAMES
        ]
    )
    _, indices, inverse = np.unique(keys, axis=0, return_index=True, return_inverse=True)
    ids = inverse.reshape(6, size + 1, size + 1)
    regions = np.stack(
        [ids[:, :-1, :-1], ids[:, :-1, 1:], ids[:, 1:, 1:], ids[:, 1:, :-1]], axis=-1
    )
    vertices = np.concatenate(
        [direction(face, col / size, row / size).reshape(-1, 3) for face in range(6)]
    )
    return to_engine_xyz(vertices[indices]), regions.reshape(-1, 4).astype(np.int32)


def simulation_grid(config: TerrainPipelineConfig) -> CubeWorkGrid:
    """Create the shared surface for measured rasters and independent tools."""
    from dreamulator.build_precision import simulation_face_size

    return material_grid(config, simulation_face_size(config.num_nodes))


def material_grid(config: TerrainPipelineConfig, size: int = WORK_FACE_SIZE) -> CubeWorkGrid:
    """Share physical cell state with other solvers, not their site placement or topology."""
    if size < 2:
        raise ValueError("Material grid needs at least two cells per face edge")
    areas, points = geometry(size, config.radius_km)
    points = to_engine_xyz(points)
    lon, lat = xyz_to_lonlat(*points.T)
    padded = halo(size)
    neighbours = np.stack(
        [padded[:, 1:-1, :-2], padded[:, 1:-1, 2:], padded[:, :-2, 1:-1], padded[:, 2:, 1:-1]],
        axis=-1,
    ).reshape(-1, 4)
    vertices, regions = _corners(size)
    vertices.setflags(write=False)
    regions.setflags(write=False)
    cells = GridColumns(
        points, np.asarray(lon), np.asarray(lat), np.tile(areas.ravel(), 6), neighbours
    )
    return CubeWorkGrid(
        seed=config.seed,
        num_cells=len(cells),
        face_size=size,
        radius_km=config.radius_km,
        cells=cells,
        vertices=vertices,
        regions=regions,
    )


def _nearest_shore(
    middle: np.ndarray, land: np.ndarray, points: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Break equal unit-sphere chord distances by stable land cell ID."""
    tree = cKDTree(middle)
    chord, edges = tree.query(points, k=2)
    # An absolute bound accounts for cancellation when subtracting nearby
    # normalized vectors. Query all ties only for ambiguous edges.
    tolerance = 16 * np.finfo(float).eps
    tied = np.flatnonzero(chord[:, 1] <= chord[:, 0] + tolerance)
    nearest = edges[:, 0]
    if tied.size:
        candidates = tree.query_ball_point(points[tied], chord[tied, 0] + tolerance)
        for row, choices in zip(tied, candidates, strict=True):
            nearest[row] = min(choices, key=lambda edge: (land[edge], edge))
        chord[tied, 0] = np.linalg.norm(points[tied] - middle[nearest[tied]], axis=1)
    return chord[:, 0], land[nearest]


def coast_distance(
    mesh: CubeWorkGrid, ocean: np.ndarray, radius_km: float
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Measure from shared coastal edge midpoints, not four-connected grid paths."""
    neighbours = mesh.cells.neighbors
    land, column = np.nonzero(~ocean[:, None] & ocean[neighbours])
    sea = neighbours[land, column]
    distance = np.full(len(ocean), np.inf)
    source = np.full(len(ocean), -1, dtype=np.int64)
    if len(land):
        middle = mesh.cell_xyz[land] + mesh.cell_xyz[sea]
        middle /= np.linalg.norm(middle, axis=1, keepdims=True)
        chord, nearest = _nearest_shore(middle, land, mesh.cell_xyz[ocean])
        distance[ocean] = 2 * radius_km * np.arcsin(np.minimum(1, chord / 2))
        source[ocean] = nearest
    return distance, source, np.unique(sea)


def shelf_widths(
    mesh: CubeWorkGrid,
    config: TerrainPipelineConfig,
    ocean: np.ndarray,
    distance: np.ndarray,
    source: np.ndarray,
    area: np.ndarray,
    margin: np.ndarray,
    coast: np.ndarray,
    sampled: np.ndarray,
) -> np.ndarray:
    """Limit the sediment apron by island size, keeping connected drowned crust local."""
    size = mesh.face_size
    labels, sizes = components(
        (~ocean).reshape(6, size, size), area[: size**2].reshape(size, size), True
    )
    radius = np.sqrt(sizes[labels.ravel()[coast]] / np.pi)
    length = config.shelf_width_km / config.radius_km
    if length > 0:
        kernel = cKDTree(mesh.cell_xyz[coast])
        spread = kernel.sparse_distance_matrix(kernel, 2 * length, output_type="coo_matrix").tocsr()
        spread.data = np.exp(-2 * (spread.data / length) ** 2)
        sampled = (spread @ sampled) / spread.sum(axis=1).A1
    width = np.zeros_like(distance)
    width[coast] = np.minimum(sampled, radius)
    width[ocean] = width[source[ocean]]
    if margin.any():
        apron = width.copy()
        width[margin] = np.maximum(width[margin], distance[margin] + np.sqrt(area[margin] / np.pi))
        exterior = ocean & ~margin
        to_margin, _, _ = coast_distance(mesh, exterior, config.radius_km)
        width[exterior] = np.maximum(width[exterior], distance[exterior] - to_margin[exterior])
        width[ocean] = np.minimum(width[ocean], apron[ocean] + config.tectonic_margin_width_km)
    return width
