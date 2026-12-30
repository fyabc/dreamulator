"""Plate boundary detection and classification.

Pipeline:
    1. Identify boundary cells (neighbours belong to different plates)
    2. Compute relative plate velocity at each boundary cell
    3. Decompose into normal (convergent/divergent) and tangential (transform)
    4. Classify boundary type
    5. BFS distance-from-boundary for all cells

See ``docs/design/pipelines/geology/geological-pipeline.md`` §6 for algorithm details.

Key formulas:
    v(P) = ω × P          (rigid-body velocity from Euler pole)
    v_rel = v_A(P) - v_B(P)
    v_n = v_rel · n̂       (normal component)
    v_t = |v_rel - v_n·n̂| (tangential component)
"""

from __future__ import annotations

import logging
from collections import deque
from typing import TYPE_CHECKING

import numpy as np

from .distance import geodesic_bfs_with_source
from .grid_columns import cell_column, neighbor_reader, set_cell_column

if TYPE_CHECKING:
    from .models import SurfaceGrid, TectonicPlate
    from .pipeline_types import TerrainPipelineConfig

logger = logging.getLogger(__name__)

# Threshold for boundary classification (cm/year).  Below this the normal
# component is "negligible" → transform (crust-conservative).  Earth's slowest
# subduction / spreading is ~1 cm/yr (Alpine Fault oblique transform ~0.5,
# Cascadia slow subduction ~3), so |v_n| < 1 cm/yr marks a transform.
_CONVERGENT_THRESHOLD = 1.0  # cm/yr
# Relative motion this tangential is a transform fault even when the normal
# component exceeds the absolute threshold: Earth's oblique transforms (Alpine,
# San Andreas) are nearly pure strike-slip, while oblique convergent margins
# still keep a substantial normal component and remain convergent.
_TRANSFORM_TANGENTIAL_FRACTION = 0.86


# ---------------------------------------------------------------------------
# Velocity computation
# ---------------------------------------------------------------------------


def plate_velocity_at(
    point_xyz: np.ndarray,
    plate: TectonicPlate,
) -> np.ndarray:
    """Compute velocity of a point due to plate rotation.

    v(P) = ω × P, where ω = euler_pole_axis * omega_rad_yr.

    Args:
        point_xyz: (3,) unit sphere coordinates of the point.
        plate: TectonicPlate with euler_pole.

    Returns:
        Velocity vector (3,) in rad/year * unit_sphere ≈ surface speed.
    """
    ep = plate.euler_pole
    omega_vec = np.array([ep.x, ep.y, ep.z]) * ep.omega_rad_yr
    return np.cross(omega_vec, point_xyz)


def compute_relative_velocity(
    point_xyz: np.ndarray,
    plate_a: TectonicPlate,
    plate_b: TectonicPlate,
) -> np.ndarray:
    """Compute relative velocity of plate A w.r.t. plate B at a point.

    v_rel = v_A(P) - v_B(P)

    Args:
        point_xyz: (3,) unit sphere coordinates.
        plate_a: First plate.
        plate_b: Second plate.

    Returns:
        Relative velocity vector (3,).
    """
    return np.asarray(plate_velocity_at(point_xyz, plate_a) - plate_velocity_at(point_xyz, plate_b))


def compute_boundary_normal(
    cell_xyz: np.ndarray,
    neighbor_xyz: np.ndarray,
) -> np.ndarray:
    """Compute approximate boundary normal at a cell.

    The boundary normal points from the cell toward its neighbor on the
    other plate.  On the sphere, this is the great-circle direction.

    Args:
        cell_xyz: (3,) position of the cell on unit sphere.
        neighbor_xyz: (3,) position of the neighbor on the other plate.

    Returns:
        Unit normal vector (3,) tangent to the sphere at cell_xyz.
    """
    # Direction toward neighbor
    direction = neighbor_xyz - cell_xyz * np.dot(cell_xyz, neighbor_xyz)
    norm = np.linalg.norm(direction)
    if norm < 1e-12:
        return np.zeros(3)
    return np.asarray(direction / norm)


# ---------------------------------------------------------------------------
# Boundary detection
# ---------------------------------------------------------------------------


def find_boundary_cells(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
) -> list[tuple[int, int, str, str]]:
    """Find all cell pairs that straddle a plate boundary.

    Args:
        mesh: The CVT mesh.
        cell_plate_map: Cell → plate mapping.

    Returns:
        List of (cell_id, neighbor_id, plate_of_cell, plate_of_neighbor)
        for each boundary edge.
    """
    boundary_edges: list[tuple[int, int, str, str]] = []

    for cell_id in range(mesh.num_cells):
        plate_a = cell_plate_map.get(cell_id)
        if plate_a is None:
            continue

        for neighbor_id in mesh.cells[cell_id].neighbors:
            plate_b = cell_plate_map.get(neighbor_id)
            if plate_b is not None and plate_a != plate_b:
                boundary_edges.append((cell_id, neighbor_id, plate_a, plate_b))

    return boundary_edges


def classify_boundary(
    v_n: float,
    v_t: float,
    v_total: float,
) -> str:
    """Classify a boundary segment from the normal velocity component.

    The type is set by the NORMAL component ``v_n`` (positive = plates
    approaching → convergent; negative = separating → divergent; small = sliding
    → transform).  The tangential component ``v_t`` does NOT override the type —
    it is carried separately as ``tangential_fraction`` for the leaky-transform
    refinement (§3.7), so an oblique-convergent boundary (``v_n`` large,
    ``v_t`` larger) is still convergent (it builds mountains), not transform.

    Args:
        v_n: Normal velocity component (positive = convergent).
        v_t: Tangential velocity component (unused — see above).
        v_total: Total velocity magnitude.

    Returns:
        "convergent", "divergent", or "transform".
    """
    if v_total < 1e-12:
        return "transform"
    if v_t / v_total >= _TRANSFORM_TANGENTIAL_FRACTION:
        return "transform"

    if v_n > _CONVERGENT_THRESHOLD:
        return "convergent"
    elif v_n < -_CONVERGENT_THRESHOLD:
        return "divergent"
    else:
        return "transform"


# ---------------------------------------------------------------------------
# Segment-based classification
# ---------------------------------------------------------------------------


def _cluster_cells(mesh: SurfaceGrid, cell_set: set[int]) -> list[list[int]]:
    """Cluster a set of cells into connected components via mesh adjacency."""
    segments: list[list[int]] = []
    unvisited = set(cell_set)
    while unvisited:
        start = unvisited.pop()
        segment = [start]
        stack = [start]
        while stack:
            cid = stack.pop()
            for nid in mesh.cells[cid].neighbors:
                if nid in unvisited:
                    unvisited.remove(nid)
                    segment.append(nid)
                    stack.append(nid)
        segments.append(segment)
    return segments


def _segment_normal_and_centroid(
    mesh: SurfaceGrid,
    segment: list[int],
    pb: str,
    cell_plate_map: dict[int, str],
) -> tuple[np.ndarray, np.ndarray] | None:
    """Mean boundary normal (toward ``pb``) + centroid for a (sub-)segment."""
    normals: list[np.ndarray] = []
    centroids: list[np.ndarray] = []
    for cid in segment:
        cell = mesh.cells[cid]
        cx = np.array([cell.x, cell.y, cell.z])
        centroids.append(cx)
        for nid in cell.neighbors:
            if cell_plate_map.get(nid) == pb:
                nb = mesh.cells[nid]
                nx = np.array([nb.x, nb.y, nb.z])
                d = nx - cx * float(np.dot(cx, nx))
                dn = float(np.linalg.norm(d))
                if dn > 1e-12:
                    normals.append(d / dn)
    if not normals:
        return None
    n_hat = np.mean(normals, axis=0)
    n_hat = n_hat / np.linalg.norm(n_hat)
    centroid = np.mean(centroids, axis=0)
    centroid = centroid / np.linalg.norm(centroid)
    return n_hat, centroid


def _assign_segment_type(
    mesh: SurfaceGrid,
    segment: list[int],
    plate_a: TectonicPlate,
    plate_b: TectonicPlate,
    pb: str,
    cell_plate_map: dict[int, str],
    radius_cm: float,
    cell_result: dict[int, tuple[str, float, float]],
    boundary_cell_ids: set[int],
) -> None:
    """Classify one (sub-)segment and write its type/rate to its cells."""
    res = _segment_normal_and_centroid(mesh, segment, pb, cell_plate_map)
    if res is None:
        return
    n_hat, centroid = res

    v_rel = compute_relative_velocity(centroid, plate_a, plate_b)
    v_n = float(np.dot(v_rel, n_hat))
    v_t_vec = v_rel - v_n * n_hat
    v_t = float(np.linalg.norm(v_t_vec))
    v_total = float(np.linalg.norm(v_rel))
    v_n_cm = v_n * radius_cm
    v_t_cm = v_t * radius_cm
    v_total_cm = v_total * radius_cm
    btype = classify_boundary(v_n_cm, v_t_cm, v_total_cm)
    tangential_fraction = v_t_cm / v_total_cm if v_total_cm > 1e-12 else 0.0

    for cid in segment:
        boundary_cell_ids.add(cid)
        cell_result[cid] = (btype, v_n_cm, tangential_fraction)
        for nid in mesh.cells[cid].neighbors:
            if cell_plate_map.get(nid) == pb:
                boundary_cell_ids.add(nid)
                cell_result.setdefault(nid, (btype, v_n_cm, tangential_fraction))


# Below this length a boundary is treated as one coherent stretch (too short to
# have meaningful along-strike type variation); longer boundaries are sub-
# segmented by their local normal velocity.
_MIN_SUBSEGMENT_CELLS = 8


def _classify_boundary_segments(
    mesh: SurfaceGrid,
    boundary_edges: list[tuple[int, int, str, str]],
    plate_map: dict[str, TectonicPlate],
    cell_plate_map: dict[int, str],
    radius_cm: float,
    *,
    convergent_arc_length_km: float = 0.0,
    convergent_gap_km: float = 0.0,
    convergent_length_jitter: float = 0.25,
    seed: int = 0,
) -> tuple[set[int], dict[int, tuple[str, float, float]]]:
    """Classify boundary cells by plate-pair segments (continuous bands).

    Boundary cells are clustered into connected segments per plate-pair.  Each
    connected segment is then sub-segmented by its LOCAL normal velocity
    (projected onto the segment's mean normal, so the signal is smooth): a long
    boundary whose relative motion is convergent in one stretch, transform in
    another and divergent in a third (e.g. Pacific–North America) is split into
    those coherent stretches, each classified once with its own normal and
    centroid velocity.  This replaces both the noisy per-cell classification
    (red/green/yellow speckle) and the over-coarse whole-boundary classification
    (a 170-cell boundary collapsed to one type).

    Returns:
        ``(boundary_cell_ids, cell_result)`` where ``cell_result`` maps a cell
        id to ``(boundary_type, convergence_rate_cm_yr, tangential_fraction)``.
    """
    from collections import defaultdict

    # Group edges by unordered plate-pair; keep each edge oriented A→B.
    pair_edges: dict[tuple[str, str], list[tuple[int, int]]] = defaultdict(list)
    for cell_id, neighbor_id, pa, pb in boundary_edges:
        if pa < pb:
            pair_edges[(pa, pb)].append((cell_id, neighbor_id))
        else:
            pair_edges[(pb, pa)].append((neighbor_id, cell_id))

    cell_result: dict[int, tuple[str, float, float]] = {}
    boundary_cell_ids: set[int] = set()
    arc_rng = np.random.default_rng(int(seed) + 7331)

    for (pa, pb), edges in pair_edges.items():
        plate_a = plate_map[pa]
        plate_b = plate_map[pb]
        a_side = {cell_id for cell_id, _ in edges}

        for segment in _cluster_cells(mesh, a_side):
            norm = _segment_normal_and_centroid(mesh, segment, pb, cell_plate_map)
            if norm is None:
                continue
            n_hat, _ = norm

            # Short boundary → classify whole (too short for along-strike split).
            if len(segment) < 2 * _MIN_SUBSEGMENT_CELLS:
                _assign_segment_type(
                    mesh,
                    segment,
                    plate_a,
                    plate_b,
                    pb,
                    cell_plate_map,
                    radius_cm,
                    cell_result,
                    boundary_cell_ids,
                )
                continue

            # Long boundary → sub-segment by local normal velocity.  The signal
            # uses the segment's mean normal so it is smooth (v_rel varies with
            # position, the per-cell normal would be noisy); cells whose local
            # v_n falls in the same category cluster into one coherent stretch.
            def _category(
                cid: int,
                _pa: TectonicPlate = plate_a,
                _pb: TectonicPlate = plate_b,
                _n: np.ndarray = n_hat,
            ) -> str:
                cell = mesh.cells[cid]
                cx = np.array([cell.x, cell.y, cell.z])
                v_rel = compute_relative_velocity(cx, _pa, _pb)
                v_n_cm = float(np.dot(v_rel, _n)) * radius_cm
                if v_n_cm > _CONVERGENT_THRESHOLD:
                    return "convergent"
                if v_n_cm < -_CONVERGENT_THRESHOLD:
                    return "divergent"
                return "transform"

            for cat in ("convergent", "divergent", "transform"):
                cat_cells = {cid for cid in segment if _category(cid) == cat}
                for sub in _cluster_cells(mesh, cat_cells):
                    if not sub:
                        continue
                    _assign_segment_type(
                        mesh,
                        sub,
                        plate_a,
                        plate_b,
                        pb,
                        cell_plate_map,
                        radius_cm,
                        cell_result,
                        boundary_cell_ids,
                    )
                    if cat == "convergent":
                        _split_convergent_into_arcs(
                            mesh,
                            set(sub),
                            cell_result,
                            arc_length_km=convergent_arc_length_km,
                            gap_length_km=convergent_gap_km,
                            length_jitter=convergent_length_jitter,
                            radius_km=radius_cm / 1e5,
                            rng=arc_rng,
                        )

    return boundary_cell_ids, cell_result


def _ordered_boundary_cells(mesh: SurfaceGrid, cells: set[int]) -> list[int]:
    """Order a one-cell-wide boundary row into a path (best effort)."""
    if not cells:
        return []
    adjacency = {cid: [n for n in mesh.cells[cid].neighbors if n in cells] for cid in cells}
    start = min(
        (cid for cid in cells if len(adjacency[cid]) <= 1),
        default=min(cells),
    )
    ordered: list[int] = []
    seen: set[int] = set()
    current = start
    while current not in seen:
        seen.add(current)
        ordered.append(current)
        candidates = [n for n in adjacency[current] if n not in seen]
        if not candidates:
            break
        # At a branch, continue along the least-branched neighbour.
        current = min(candidates, key=lambda cid: len(adjacency[cid]))
    if len(ordered) < len(cells):
        ordered.extend(sorted(cells - seen))
    return ordered


def _split_convergent_into_arcs(
    mesh: SurfaceGrid,
    cells: set[int],
    cell_result: dict[int, tuple[str, float, float]],
    *,
    arc_length_km: float,
    gap_length_km: float,
    length_jitter: float,
    radius_km: float,
    rng: np.random.Generator,
) -> int:
    """Reclassify short contiguous gaps in a convergent row as transform.

    The arcs themselves keep their classified type.  The gaps are too short to
    be mistaken for independent plate contacts, but they are exactly the
    transform faults / arc junctions that segment Earth's subduction zones.
    Returns the number of gap cells reclassified.
    """
    if arc_length_km <= 0.0 or gap_length_km <= 0.0 or len(cells) < 8:
        return 0
    cell_km = float(np.sqrt(4.0 * np.pi * radius_km**2 / max(mesh.num_cells, 1)))
    arc_cells = max(6, int(round(arc_length_km / max(cell_km, 1e-9))))
    gap_cells = max(1, int(round(gap_length_km / max(cell_km, 1e-9))))
    if len(cells) <= arc_cells + gap_cells:
        return 0
    ordered = _ordered_boundary_cells(mesh, cells)
    jitter = max(0.0, float(length_jitter))
    changed = 0
    index = 0
    while index < len(ordered):
        arc = max(6, int(round(arc_cells * float(rng.uniform(1.0 - jitter, 1.0 + jitter)))))
        index += min(arc, len(ordered) - index)
        if index >= len(ordered):
            break
        gap = max(1, int(round(gap_cells * float(rng.uniform(0.7, 1.3)))))
        for cid in ordered[index : index + gap]:
            cell_result[cid] = ("transform", 0.0, 1.0)
            changed += 1
        index += gap
    return changed


# ---------------------------------------------------------------------------
# BFS distance from boundary
# ---------------------------------------------------------------------------


def compute_boundary_distance(
    mesh: SurfaceGrid,
    boundary_cell_ids: set[int],
    radius_km: float,
) -> None:
    """Compute distance from each cell to the nearest boundary cell via BFS.

    Modifies ``mesh.cells[*].distance_to_boundary_km`` in-place.

    Args:
        mesh: The CVT mesh.
        boundary_cell_ids: Set of cell IDs identified as boundary cells.
        radius_km: Planet radius in km (for converting angular to linear distance).
    """
    # BFS from all boundary cells simultaneously
    distances = [float("inf")] * mesh.num_cells
    xyz = mesh.cell_xyz
    neighbors = neighbor_reader(mesh.cells)
    queue: deque[int] = deque()

    for cid in boundary_cell_ids:
        distances[cid] = 0.0
        queue.append(cid)

    while queue:
        cell_id = queue.popleft()
        cell_xyz = xyz[cell_id]

        for neighbor_id in neighbors(cell_id):
            if distances[neighbor_id] == float("inf"):
                neighbor_xyz = xyz[neighbor_id]

                # Angular distance
                dot = min(1.0, max(-1.0, float(np.dot(cell_xyz, neighbor_xyz))))
                angular_dist = np.arccos(dot)
                linear_dist = angular_dist * radius_km

                new_dist = distances[cell_id] + linear_dist
                if new_dist < distances[neighbor_id]:
                    distances[neighbor_id] = new_dist
                    queue.append(neighbor_id)

    # Write back to cells
    set_cell_column(mesh.cells, "distance_to_boundary_km", np.asarray(distances))


# ---------------------------------------------------------------------------
# Boundary type propagation
# ---------------------------------------------------------------------------


def _propagate_boundary_type(
    mesh: SurfaceGrid,
    boundary_cell_ids: set[int],
    config: TerrainPipelineConfig,
    fields: dict[str, np.ndarray] | None = None,
) -> None:
    """Propagate boundary_type and convergence_rate from boundary cells outward.

    Boundary cells sit right on the plate edge.  Cells one hop away have
    ``distance_to_boundary_km`` set but ``boundary_type=None``, which causes
    the terrain synthesizer to skip them — producing sharp elevation cliffs.

    This BFS copies the nearest boundary cell's type and rate to all cells
    within the influence radius, so the Gaussian mountain/trench/rift profiles
    extend smoothly across the landscape.
    """
    sigma = config.boundary_influence_km
    max_dist = 1.2 * sigma  # same cutoff as terrain synthesizer

    # Multi-source geodesic BFS: each boundary cell "claims" nearby cells.
    source_boundary = geodesic_bfs_with_source(
        mesh, boundary_cell_ids, config.radius_km, max_dist_km=max_dist
    )
    if fields is not None:
        from .terrain_source_export import capture_source_field

        sources = np.full(mesh.num_cells, -1, dtype=np.int32)
        for receiver, (origin, _) in source_boundary.items():
            sources[receiver] = origin
        capture_source_field(fields, "boundaries.origin_cell_id", sources)

    propagated = 0
    for cid, (src_id, _d) in source_boundary.items():
        if cid == src_id:
            continue
        # Copy boundary properties from source if not already set
        src = mesh.cells[src_id]
        cell = mesh.cells[cid]
        if cell.boundary_type is None:
            cell.boundary_type = src.boundary_type
            propagated += 1
        if cell.convergence_rate_cm_yr == 0.0:
            cell.convergence_rate_cm_yr = src.convergence_rate_cm_yr
        if cell.tangential_fraction == 0.0:
            cell.tangential_fraction = src.tangential_fraction

    if propagated > 0:
        logger.info(
            "  Propagated boundary type to %d nearby cells (within %.0f km)",
            propagated,
            max_dist,
        )


# ---------------------------------------------------------------------------
# Main entry point
# ---------------------------------------------------------------------------


def ridge_source_ids(mesh: SurfaceGrid, config: TerrainPipelineConfig) -> list[int]:
    """The influence zone of a continuous spreading axis is not itself newborn crust."""
    from .plate_generator import uses_material_plates

    source = (cell_column(mesh.cells, "crust_type", object) == "oceanic") & (
        cell_column(mesh.cells, "boundary_type", object) == "divergent"
    )
    if uses_material_plates(config):
        source &= cell_column(mesh.cells, "distance_to_boundary_km") == 0.0
    return [mesh.cells[index].id for index in np.flatnonzero(source)]


def _assign_quick_history(
    mesh: SurfaceGrid, config: TerrainPipelineConfig, fields: dict[str, np.ndarray] | None = None
) -> None:
    """Fill the P3 quick-history fields from present ridges and boundary rates.

    Oceanic crust age is geodesic distance from the nearest divergent boundary
    divided by that boundary's half-spreading rate.  Continental coastal cells
    get a margin type and the oldest adjacent ocean-floor age; collision ages
    reuse the tectonic-stage convergence duration where available.
    """
    from .distance import geodesic_bfs_with_source

    n = mesh.num_cells
    crust = cell_column(mesh.cells, "crust_type", object)
    oceanic = crust == "oceanic"
    ridges = ridge_source_ids(mesh, config)
    ages = np.full(n, np.nan, dtype=np.float64)
    age_sources = np.full(n, -1, dtype=np.int32) if fields is not None else None
    if ridges:
        reached = geodesic_bfs_with_source(
            mesh,
            ridges,
            config.radius_km,
            can_expand=lambda cid: bool(oceanic[cid]),
        )
        max_age = max(0.0, float(config.ocean_crust_max_age_myr))
        rates = cell_column(mesh.cells, "convergence_rate_cm_yr")
        for cid, (src, distance_km) in reached.items():
            if not oceanic[cid]:
                continue
            rate_cm_yr = abs(float(rates[src]))
            if age_sources is not None:
                age_sources[cid] = src
            half_rate_km_myr = max(0.05, 0.5 * rate_cm_yr) * 10.0
            ages[cid] = min(
                max_age,
                distance_km / half_rate_km_myr * max(0.1, float(config.ocean_crust_age_scale)),
            )
    if age_sources is not None:
        from .terrain_source_export import capture_source_field

        capture_source_field(fields, "boundaries.age_source_cell_id", age_sources)
        capture_source_field(fields, "boundaries.age_myr", ages)
    existing = cell_column(mesh.cells, "crust_age_myr")
    set_cell_column(mesh.cells, "crust_age_myr", np.where(np.isfinite(ages), ages, existing))

    # Margin types and ages on continental coast cells.
    duration = cell_column(mesh.cells, "convergent_duration_my")
    existing = cell_column(mesh.cells, "orogen_age_myr")
    set_cell_column(mesh.cells, "orogen_age_myr", np.where(duration > 0.0, duration, existing))
    for index in np.flatnonzero(crust == "continental"):
        cell = mesh.cells[index]
        ocean_neighbours = [nb for nb in cell.neighbors if oceanic[nb]]
        if not ocean_neighbours:
            continue
        across = [
            nb
            for nb in cell.neighbors
            if mesh.cells[nb].plate_id
            and mesh.cells[nb].plate_id != cell.plate_id
            and mesh.cells[nb].boundary_type
        ]
        kinds = {mesh.cells[nb].boundary_type for nb in across}
        if "convergent" in kinds:
            other_continental = any(
                mesh.cells[nb].boundary_type == "convergent"
                and mesh.cells[nb].crust_type == "continental"
                for nb in across
            )
            cell.margin_type = "collision" if other_continental else "active"
        elif "transform" in kinds:
            cell.margin_type = "transform"
        else:
            cell.margin_type = "passive"
        nearby = [ages[nb] for nb in ocean_neighbours if np.isfinite(ages[nb])]
        if nearby:
            cell.margin_age_myr = float(max(nearby))


def detect_boundaries(
    mesh: SurfaceGrid,
    plates: list[TectonicPlate],
    cell_plate_map: dict[int, str],
    config: TerrainPipelineConfig,
    *,
    fields: dict[str, np.ndarray] | None = None,
    tables: dict[str, np.ndarray] | None = None,
) -> list[int]:
    """Detect plate boundaries and compute boundary properties.

    This is the main entry point for Stage 3 of the terrain pipeline.

    For each boundary cell:
    - Computes convergence rate (v_n in cm/year)
    - Classifies boundary type (convergent/divergent/transform)

    For all cells:
    - Computes distance to nearest boundary (km)

    Args:
        mesh: The CVT mesh (modified in-place).
        plates: List of tectonic plates.
        cell_plate_map: Cell → plate mapping.
        config: Pipeline configuration.

    Returns:
        List of boundary cell IDs.
    """
    logger.info("Detecting plate boundaries")

    # Build plate lookup
    plate_map: dict[str, TectonicPlate] = {p.id: p for p in plates}

    # 1. Find boundary edges
    logger.info("  Step 1/5: Finding boundary edges")
    boundary_edges = find_boundary_cells(mesh, cell_plate_map)
    logger.info("  Found %d boundary edges", len(boundary_edges))

    # 2. Segment-based classification (continuous boundary-type bands)
    logger.info("  Step 2/5: Classifying boundary segments")
    # Convert radius to cm for velocity calculations
    radius_cm = config.radius_km * 1e5
    boundary_cell_ids, cell_result = _classify_boundary_segments(
        mesh,
        boundary_edges,
        plate_map,
        cell_plate_map,
        radius_cm,
        convergent_arc_length_km=config.boundary_convergent_arc_length_km,
        convergent_gap_km=config.boundary_convergent_segment_gap_km,
        convergent_length_jitter=config.boundary_convergent_segment_length_jitter,
        seed=config.seed,
    )

    # 3. Write boundary properties to cells
    logger.info("  Step 3/5: Writing boundary properties to cells")
    for cid in boundary_cell_ids:
        btype, rate, tangential_fraction = cell_result[cid]
        mesh.cells[cid].convergence_rate_cm_yr = rate
        mesh.cells[cid].boundary_type = btype
        mesh.cells[cid].tangential_fraction = tangential_fraction

    # 4. BFS distance from boundary
    logger.info("  Step 4/5: Computing boundary distances (BFS)")
    compute_boundary_distance(mesh, boundary_cell_ids, config.radius_km)

    # 5. Propagate boundary type + convergence rate to all cells within
    #    the influence radius (3σ).  Without this step, cells just off the
    #    plate edge have distance_to_boundary_km set but boundary_type=None,
    #    so the terrain synthesizer skips them — creating sharp cliffs where
    #    a boundary cell gets full uplift and its immediate neighbour gets
    #    none.
    logger.info("  Step 5/5: Propagating boundary types to nearby cells")
    if fields is not None:
        from .terrain_source_export import capture_source_field

        capture_source_field(
            tables,
            "boundaries.edges",
            np.asarray(
                [(left, right) for left, right, _, _ in boundary_edges if left < right],
                dtype=np.int32,
            ).reshape(-1, 2),
        )
        capture_source_field(
            fields,
            "boundaries.contact_type",
            np.array([cell.boundary_type or "" for cell in mesh.cells]),
        )
        capture_source_field(
            fields,
            "boundaries.rate_cm_yr",
            np.array([cell.convergence_rate_cm_yr for cell in mesh.cells], dtype=float),
        )
        capture_source_field(
            fields,
            "boundaries.continental_mask",
            np.array([cell.crust_type == "continental" for cell in mesh.cells]),
        )
        capture_source_field(
            fields, "boundaries.plate_id", np.array([cell.plate_id or "" for cell in mesh.cells])
        )
    _propagate_boundary_type(mesh, boundary_cell_ids, config, fields)

    _assign_quick_history(mesh, config, fields)
    # Summary
    n_convergent = sum(1 for c in boundary_cell_ids if mesh.cells[c].boundary_type == "convergent")
    n_divergent = sum(1 for c in boundary_cell_ids if mesh.cells[c].boundary_type == "divergent")
    n_transform = sum(1 for c in boundary_cell_ids if mesh.cells[c].boundary_type == "transform")
    logger.info(
        "Boundary detection complete: %d cells (%d convergent, %d divergent, %d transform)",
        len(boundary_cell_ids),
        n_convergent,
        n_divergent,
        n_transform,
    )

    return sorted(boundary_cell_ids)
