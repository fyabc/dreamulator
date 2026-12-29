"""Mass-conserving surface processes on the CVT mesh (large-scale, coarse).

The global 200k mesh resolves ~50 km cell means, so this module implements only
the part of landscape evolution that lives above the mesh scale: linear
hillslope diffusion relaxes tectonic relief, and the mass it exports at the
coast is accounted for.  Channels, incision, river networks and lakes stay in
the canvas chain (:mod:`dreamulator.map.surface_process`); running that solver
on the mesh would fake sub-grid channels and duplicate the shelf/coastal-plain
code.

Finite-volume operator
----------------------
Each pair of neighbouring Voronoi cells exchanges volume through their shared
spherical edge.  With ``l_ij`` the length of that edge, ``d_ij`` the great-circle
distance between the two cell centres and ``D`` the diffusivity,

    Q_ij = D * l_ij / d_ij * (h_i - h_j)        [m^3/yr]

so ``dh_i/dt = (1/A_i) * sum_j Q_ij``.  One backward-Euler step

    (I + dt * L) h_new = h_old

is unconditionally stable; a single sparse solve replaces substepping, which
keeps the stage fast on the 200k mesh.  Sea cells are fixed at the sea datum
(Dirichlet): they are the base level the land drains to.  The land set is the
one at the start of the step, so coastal cells may drown as the shoreline
retreats; the final sea-level trim rebalances the land fraction afterwards.

The diffusivity is an *effective* large-scale value (observation fit from
orogen width versus age, ~10^2 m^2/yr at Earth gravity), not soil creep.  It
scales with surface gravity, which sets the shear stress available for
hillslope transport.  A precipitation factor is deliberately absent: terrain
synthesis runs before the climate stage, so no simulated rainfall exists yet;
coupling it requires a two-pass build and is tracked separately.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy import sparse
from scipy.sparse import linalg as spla

from .grid_columns import cell_column
from .models import CubeWorkGrid

if TYPE_CHECKING:
    from .models import SurfaceGrid

#: Reference gravity of the calibrating planet (m/s²).
EARTH_GRAVITY_M_S2 = 9.81


@dataclass(frozen=True)
class DiffusionBudget:
    """Volume ledger of one diffusion step.

    Volumes are signed above the sea datum over the initial land set, so a
    cell that drowns contributes a negative height.  ``residual_m3`` is
    ``final - initial + exported`` and closes to solver round-off.
    """

    initial_land_volume_m3: float
    final_land_volume_m3: float
    exported_volume_m3: float
    residual_m3: float
    diffusivity_m2_yr: float
    elapsed_myr: float
    land_cells: int
    sea_cells: int


def gravity_scaled_diffusivity(base_diffusivity_m2_yr: float, gravity_m_s2: float) -> float:
    """Scale the Earth-calibrated effective diffusivity by surface gravity."""
    if not np.isfinite(gravity_m_s2) or gravity_m_s2 <= 0:
        raise ValueError("surface gravity must be finite and positive")
    return float(base_diffusivity_m2_yr) * (gravity_m_s2 / EARTH_GRAVITY_M_S2)


def _shared_edges(mesh: SurfaceGrid) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Return ordered cell pairs and the two endpoints of their common edge."""
    n = len(mesh.cells)
    if isinstance(mesh, CubeWorkGrid):
        from .material_grid import shared_edges

        return shared_edges(mesh)
    regions = (
        [frozenset(r) for r in mesh.regions]
        if len(mesh.regions) == n
        else [frozenset() for _ in range(n)]
    )

    edge_i: list[int] = []
    edge_j: list[int] = []
    edge_a: list[int] = []
    edge_b: list[int] = []
    for i, cell in enumerate(mesh.cells):
        ri = regions[i]
        for j in cell.neighbors:
            if j <= i or j >= n:
                continue
            shared = ri.intersection(regions[j])
            if len(shared) == 2 and len(mesh.vertices):
                a, b = shared
            else:
                a = b = -1
            edge_i.append(i)
            edge_j.append(j)
            edge_a.append(a)
            edge_b.append(b)

    return (
        np.asarray(edge_i, dtype=np.intp),
        np.asarray(edge_j, dtype=np.intp),
        np.asarray(edge_a, dtype=np.intp),
        np.asarray(edge_b, dtype=np.intp),
    )


def _edge_conductances(
    mesh: SurfaceGrid,
    areas_m2: np.ndarray,
    radius_m: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Shared-edge conductance geometry for every undirected cell pair.

    Returns ``(i, j, k)`` with ``i < j`` and ``k = l_ij / d_ij`` (m), the
    geometric factor that turns a height difference into a volume flux.
    """
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)
    verts = np.asarray(mesh.vertices, dtype=np.float64)
    if verts.size:
        verts = verts / np.maximum(np.linalg.norm(verts, axis=1, keepdims=True), 1e-12)
    ei, ej, va, vb = _shared_edges(mesh)
    if ei.size == 0:
        return ei, ej, np.zeros(0, dtype=np.float64)
    has_vertices = va >= 0
    # The cell-size scale also handles legacy meshes without Voronoi vertices.
    length = np.sqrt(np.maximum(areas_m2[ei] * areas_m2[ej], 0.0))
    vertex_cosines = (
        np.einsum("ij,ij->i", verts[va[has_vertices]], verts[vb[has_vertices]])
        if has_vertices.any()
        else np.empty(0)
    )
    length[has_vertices] = radius_m * np.arccos(np.clip(vertex_cosines, -1.0, 1.0))
    cosang = np.clip(np.einsum("ij,ij->i", xyz[ei], xyz[ej]), -1.0, 1.0)
    dist = radius_m * np.arccos(cosang)
    conductance = np.divide(length, dist, out=np.zeros_like(length), where=dist > 0.0)
    return ei, ej, conductance


def hillslope_diffusion(
    mesh: SurfaceGrid,
    elevation_m: np.ndarray,
    *,
    radius_km: float,
    diffusivity_m2_yr: float,
    elapsed_myr: float,
    sea_level_m: float = 0.0,
) -> tuple[np.ndarray, DiffusionBudget, np.ndarray]:
    """Relax land relief with one implicit finite-volume diffusion step.

    Sea cells are held at ``sea_level_m`` and are not modified.  The returned
    elevation array is a new array; ``mesh`` is not touched.  The third array
    is the per-cell volume (m³) exchanged across land-sea faces, positive into
    the sea cell: it is the sediment supply later deposited on the shelf.
    """
    n = len(mesh.cells)
    h = np.asarray(elevation_m, dtype=np.float64)
    if h.shape != (n,):
        raise ValueError(f"elevation must have shape ({n},), got {h.shape}")
    if not np.isfinite(h).all():
        raise ValueError("elevation must be finite")
    if not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("radius_km must be finite and positive")
    if not np.isfinite(sea_level_m):
        raise ValueError("sea_level_m must be finite")
    if not np.isfinite(diffusivity_m2_yr) or diffusivity_m2_yr < 0:
        raise ValueError("diffusivity must be finite and nonnegative")
    if not np.isfinite(elapsed_myr) or elapsed_myr < 0:
        raise ValueError("elapsed time must be finite and nonnegative")

    areas_m2 = cell_column(mesh.cells, "area_km2") * 1e6
    if not np.isfinite(areas_m2).all() or np.any(areas_m2 <= 0.0):
        raise ValueError("every cell must have a positive area")

    land = h > sea_level_m
    n_land = int(np.count_nonzero(land))
    n_sea = n - n_land
    initial_volume = float(np.sum(areas_m2[land] * (h[land] - sea_level_m)))
    # An all-land world still diffuses (closed system); only an empty land
    # set, zero time or zero diffusivity make the step a no-op.
    noop = n_land == 0 or elapsed_myr <= 0.0 or diffusivity_m2_yr <= 0.0
    if noop:
        return (
            h.copy(),
            DiffusionBudget(
                initial_land_volume_m3=initial_volume,
                final_land_volume_m3=initial_volume,
                exported_volume_m3=0.0,
                residual_m3=0.0,
                diffusivity_m2_yr=float(diffusivity_m2_yr),
                elapsed_myr=float(elapsed_myr),
                land_cells=n_land,
                sea_cells=n_sea,
            ),
            np.zeros(n, dtype=np.float64),
        )

    radius_m = radius_km * 1000.0
    ei, ej, conductance = _edge_conductances(mesh, areas_m2, radius_m)
    if ei.size == 0:
        return (
            h.copy(),
            DiffusionBudget(
                initial_land_volume_m3=initial_volume,
                final_land_volume_m3=initial_volume,
                exported_volume_m3=0.0,
                residual_m3=0.0,
                diffusivity_m2_yr=float(diffusivity_m2_yr),
                elapsed_myr=float(elapsed_myr),
                land_cells=n_land,
                sea_cells=n_sea,
            ),
            np.zeros(n, dtype=np.float64),
        )

    k = diffusivity_m2_yr * conductance
    land_i = land[ei]
    land_j = land[ej]
    both_land = land_i & land_j
    mixed = land_i ^ land_j

    index = np.full(n, -1, dtype=np.int64)
    index[np.flatnonzero(land)] = np.arange(n_land, dtype=np.int64)
    dt_yr = elapsed_myr * 1e6

    # W_ij = k_ij / A_i: the row-scaled exchange matrix.  The diagonal degree
    # includes every face (land and sea); land-sea faces also feed the known
    # sea head into the right-hand side.
    rows = np.concatenate([index[ei[both_land]], index[ej[both_land]]])
    cols = np.concatenate([index[ej[both_land]], index[ei[both_land]]])
    vals = np.concatenate(
        [
            k[both_land] / areas_m2[ei[both_land]],
            k[both_land] / areas_m2[ej[both_land]],
        ]
    )
    exchange = sparse.coo_matrix((vals, (rows, cols)), shape=(n_land, n_land)).tocsr()

    degree = np.bincount(
        index[ei[both_land]], k[both_land] / areas_m2[ei[both_land]], minlength=n_land
    ) + np.bincount(index[ej[both_land]], k[both_land] / areas_m2[ej[both_land]], minlength=n_land)
    land_end = np.where(land_i[mixed], ei[mixed], ej[mixed])
    sea_faces = k[mixed] / areas_m2[land_end]
    degree += np.bincount(index[land_end], sea_faces, minlength=n_land)
    rhs_sea = np.bincount(index[land_end], sea_faces * sea_level_m, minlength=n_land)

    matrix = (sparse.diags(1.0 + dt_yr * degree) - dt_yr * exchange).tocsc()
    rhs = h[land] + dt_yr * rhs_sea
    solution = np.asarray(spla.spsolve(matrix, rhs), dtype=np.float64)

    result = h.copy()
    result[land] = solution

    delta = float(np.sum(areas_m2[land] * (solution - h[land])))
    face_flux = dt_yr * k[mixed] * (solution[index[land_end]] - sea_level_m)
    exported = float(np.sum(face_flux))
    final_volume = initial_volume + delta
    residual = delta + exported

    # Per-sea-cell supply: the volume that crossed the coast there.  Negative
    # values mean the sea fed material back into a drowned land cell.
    supply = np.zeros(n, dtype=np.float64)
    if mixed.any():
        sea_end = np.where(land_i[mixed], ej[mixed], ei[mixed])
        supply = np.asarray(np.bincount(sea_end, weights=face_flux, minlength=n), dtype=np.float64)

    return (
        result,
        DiffusionBudget(
            initial_land_volume_m3=initial_volume,
            final_land_volume_m3=final_volume,
            exported_volume_m3=exported,
            residual_m3=residual,
            diffusivity_m2_yr=float(diffusivity_m2_yr),
            elapsed_myr=float(elapsed_myr),
            land_cells=n_land,
            sea_cells=n_sea,
        ),
        supply,
    )
