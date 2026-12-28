"""Tectonic plate time evolution — Cortial et al. (2019) §4–5.

Implements the full procedural tectonic simulation from
*Cortial, Y., Peytavie, A., Galin, E., & Guérin, E. (2019).
Procedural Tectonic Planets. Computer Graphics Forum, 38(2), 1–11.*
https://doi.org/10.1111/cgf.13614

Algorithm: centroid rotation + re-Voronoi (Cortial 2019 original)
-----------------------------------------------------------------
Each time step:
    1. Rotate plate centroids around their Euler poles (Rodrigues).
    2. Find nearest CVT cells → new seeds.
    3. Re-run spherical Voronoi partition → shifted boundaries.
    4. Accumulate convergence / divergence across the plate boundaries
       (drives orogen and rift widths in terrain synthesis).

Cortial's per-step elevation effects (subduction uplift, collision orogeny,
ridge profile, erosion) are not run: terrain synthesis rebuilds every cell's
elevation from the crust, the boundaries and the accumulated convergence, so
an evolved elevation would be overwritten unread.

Time-step auto-scaling
----------------------
The time step δt is automatically scaled so that the fastest plate
moves ~3 CVT cells per step, regardless of mesh resolution:
    δt = 3 · √(4πR²/N) / v_max_km_My
At 4K cells δt ≈ 10 My; at 100K cells δt ≈ 2 My.
Set ``tectonic_dt_my`` explicitly to override.

"""

from __future__ import annotations

import contextlib
import logging
from collections import Counter, deque
from typing import TYPE_CHECKING, Any

import numpy as np

from .models import EulerPole, SurfaceGrid, TectonicPlate

if TYPE_CHECKING:
    from collections.abc import Callable

    from .pipeline_types import TerrainPipelineConfig
    from .subduction_polarity import SubductionPolarity

logger = logging.getLogger(__name__)

# =============================================================================
# Constants
# =============================================================================

# Duration mode (tectonic_duration_my > 0): the fastest plate moves at most this
# many cells per step, so a re-partition every step tracks its motion
# (numerical stabilisation, same 3-cell rule as the legacy auto δt).
_CELLS_PER_STEP = 3.0
# Rift cooldown: a newborn fragment waits this long before it may rift again
# (5 legacy steps of 1.62 My; Gondwana's fragments re-rifted on ~10 My scales).
# Closure class: numerical stabilisation.
_RIFT_COOLDOWN_MY = 8.0

# =============================================================================
# Helpers
# =============================================================================


def _bfs_distance(
    mesh: SurfaceGrid,
    sources: set[int],
    max_dist_km: float,
    cell_spacing_km: float,
    *,
    adj_offsets: np.ndarray | None = None,
    adj_nbrs: np.ndarray | None = None,
) -> dict[int, float]:
    """BFS graph-distance (km) from *sources*, clamped to *max_dist_km*.

    ``cell_spacing_km`` is the mean cell spacing ``√(4πR²/n)`` (the centre-to-
    centre hop length).  It was previously named ``cell_radius_km`` and doubled
    (``* 2.0``) as if it were a radius, which over-estimated distances by 2×.

    When *adj_offsets*/*adj_nbrs* are provided, neighbour iteration uses
    pre-flattened numpy arrays instead of Pydantic per-cell attribute access.
    """
    from collections import deque

    step_km = cell_spacing_km
    dist: dict[int, float] = {}
    q: deque[int] = deque()
    for cid in sources:
        dist[cid] = 0.0
        q.append(cid)

    if adj_offsets is not None and adj_nbrs is not None:
        n = len(adj_offsets) - 1
        while q:
            cid = q.popleft()
            d = dist[cid]
            if d >= max_dist_km:
                continue
            nd = d + step_km
            if nd >= max_dist_km:
                continue
            for ei in range(adj_offsets[cid], adj_offsets[cid + 1]):
                nid = int(adj_nbrs[ei])
                if 0 <= nid < n and nid not in dist:
                    dist[nid] = nd
                    q.append(nid)
    else:
        while q:
            cid = q.popleft()
            d = dist[cid]
            if d >= max_dist_km:
                continue
            nd = d + step_km
            if nd >= max_dist_km:
                continue
            for nid in mesh.cells[cid].neighbors:
                if nid not in dist:
                    dist[nid] = nd
                    q.append(nid)
    return dist


def _plate_velocity_cm_yr(
    plate: TectonicPlate,
    pos: np.ndarray,
    radius_km: float,
) -> np.ndarray:
    """Compute plate surface velocity (cm/yr) at position *pos* (unit vector).

    v = ω × pos · R   (Cortial 2019 eq. for geodetic movement)
    """
    ep = plate.euler_pole
    return _euler_velocity_cm_yr(np.array([ep.x, ep.y, ep.z]), ep.omega_rad_yr, pos, radius_km)


def _euler_velocity_cm_yr(
    axis: np.ndarray, omega: float | np.ndarray, pos: np.ndarray, radius_km: float
) -> np.ndarray:
    return np.asarray(np.cross(axis, pos) * omega * (radius_km * 1e5))


# =============================================================================
# Per-step elevation effects
# =============================================================================


def _codes_from_map(
    n: int,
    cell_plate_map: dict[int, str],
    codes_out: dict[str, int],
    *,
    missing: int = -1,
    assign_new: bool = True,
) -> np.ndarray:
    """Array-fill a cell→plate code map without a per-cell ``dict.get``.

    Iterating the map's values in bulk and scattering into the key positions
    is faster than calling ``m.get(i, "")`` for every cell id and keeps the
    same code assignment order as the old loop (first appearance wins).
    """
    codes = np.full(n, missing, dtype=np.int64)
    if not cell_plate_map:
        return codes
    keys = np.fromiter(cell_plate_map.keys(), dtype=np.int64, count=len(cell_plate_map))
    values = list(cell_plate_map.values())
    if assign_new:
        codes[keys] = np.fromiter(
            (codes_out.setdefault(pid, len(codes_out)) for pid in values),
            dtype=np.int64,
            count=len(values),
        )
    else:
        codes[keys] = np.fromiter(
            (codes_out.get(pid, missing) for pid in values),
            dtype=np.int64,
            count=len(values),
        )
    return codes


def _accumulate_convergence(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    plates: list[TectonicPlate],
    radius_km: float,
    interval_my: float,
    s_arr: np.ndarray,
    e_arr: np.ndarray,
    *,
    cell_xyz: np.ndarray | None = None,
    adj_offsets: np.ndarray | None = None,
    adj_nbrs: np.ndarray | None = None,
) -> None:
    """Accumulate cumulative convergence/divergence (km) at boundary cells.

    For each cell adjacent to a different plate, compute the relative-velocity
    normal component ``v_n`` (cm/yr); where ``v_n > 0`` (converging) add the
    shortening over *interval_my* into ``s_arr``, and where ``v_n < 0``
    (rifting) add the extension into ``e_arr``.  These are the time-integrated
    ``S = ∫ v_n dt`` (convergence) and ``E = ∫ |v_n| dt`` (divergence) that drive
    the orogen and rift widths in terrain synthesis (critical taper / distributed
    extension, proposal §3.6).

    Vectorised over the cross-plate edges: the normal toward a neighbour plate is
    the sum of the offsets to that plate's neighbouring cells; velocities are
    ``ω × pos · R`` of each side's Euler pole.
    """
    n = mesh.num_cells
    if cell_xyz is None:
        cell_xyz = np.array([[c.x, c.y, c.z] for c in mesh.cells], dtype=np.float64)
    if adj_offsets is None or adj_nbrs is None:
        counts = np.array([len(c.neighbors) for c in mesh.cells], dtype=np.int64)
        adj_offsets = np.concatenate([[0], np.cumsum(counts)])
        adj_nbrs = np.array([nid for c in mesh.cells for nid in c.neighbors], dtype=np.int64)
    plate_index = {p.id: k for k, p in enumerate(plates)}
    code = _codes_from_map(n, cell_plate_map, plate_index, missing=-1, assign_new=False)
    src = np.repeat(np.arange(n), np.diff(adj_offsets).astype(np.intp, copy=False))
    dst = adj_nbrs
    cross = (code[src] >= 0) & (code[dst] >= 0) & (code[src] != code[dst])
    src, dst = src[cross], dst[cross]
    if src.size == 0:
        return
    # One group per (cell, neighbour plate): the edge order is cell-major, so
    # np.unique keeps the per-cell sums in neighbour order.
    key = src * len(plates) + code[dst]
    groups, inv = np.unique(key, return_inverse=True)
    normal = np.zeros((groups.size, 3))
    np.add.at(normal, inv, cell_xyz[dst] - cell_xyz[src])
    cid = groups // len(plates)
    other = groups % len(plates)
    norm = np.linalg.norm(normal, axis=1)
    ok = norm >= 1e-12
    cid, other, normal = cid[ok], other[ok], normal[ok] / norm[ok, None]
    axes = np.array(
        [[p.euler_pole.x, p.euler_pole.y, p.euler_pole.z] for p in plates], dtype=np.float64
    )
    omega = np.array([p.euler_pole.omega_rad_yr for p in plates], dtype=np.float64)
    radius_cm = radius_km * 1e5
    pos = cell_xyz[cid]
    own = code[cid]
    # same arithmetic order as _plate_velocity_cm_yr: (ω̂ × pos) · ω · R
    v_own = np.cross(axes[own], pos) * omega[own][:, None] * radius_cm
    v_oth = np.cross(axes[other], pos) * omega[other][:, None] * radius_cm
    v_n = np.einsum("ij,ij->i", v_own - v_oth, normal)  # cm/yr, positive = convergent
    interval_yr = interval_my * 1e6  # years since the last resample
    conv = v_n > 0.0
    np.add.at(s_arr, cid[conv], v_n[conv] * interval_yr / 1e5)  # cm/yr × yr ÷ (cm/km) → km
    np.add.at(e_arr, cid[~conv & (v_n < 0.0)], -v_n[~conv & (v_n < 0.0)] * interval_yr / 1e5)


# =============================================================================
# Main loop
# =============================================================================


# ---------------------------------------------------------------------------
# Strategy registry
# ---------------------------------------------------------------------------
#
# Accepted ``tectonic_algorithm`` values.  New forward algorithms register here
# and share the boundary-shaping / cleanup tail in ``run_tectonic_evolution``.


_TECTONIC_ALGORITHMS: dict[str, str] = {
    "cortial2019": "cortial2019",
}

#: Generation modes for the shared forward simulation.  ``quick`` stops at
#: t = 0 (no steps); ``evolving`` runs to the configured snapshot time.
_TECTONIC_MODES = ("quick", "evolving")


def _resolve_tectonic_mode(config: TerrainPipelineConfig) -> str:
    """Return ``quick`` or ``evolving`` for the configured generation mode.

    ``tectonic_algorithm: static`` was the pre-unification one-shot solver;
    it now selects quick mode so existing world files keep their behaviour.
    """
    if (config.tectonic_algorithm or "").strip() == "static":
        logger.warning("tectonic_algorithm 'static' is deprecated; use tectonic_mode: quick")
        return "quick"
    mode = (config.tectonic_mode or "evolving").strip()
    if mode not in _TECTONIC_MODES:
        raise ValueError(f"Unknown tectonic mode '{mode}'. Available: {list(_TECTONIC_MODES)}")
    return mode


def occupied_plates(plates: list[TectonicPlate], active_ids: set[str]) -> list[TectonicPlate]:
    """Discard dissolved bodies before their identifiers can be reused."""
    active = [plate for plate in plates if plate.id in active_ids]
    if len(active) != len(active_ids) or {plate.id for plate in active} != active_ids:
        raise ValueError("Each occupied plate must have exactly one motion record")
    return active


def run_tectonic_evolution(
    mesh: SurfaceGrid,
    plates: list[TectonicPlate],
    config: TerrainPipelineConfig,
    *,
    progress_callback: Callable[[int, int], object] | None = None,
    raster_bias: np.ndarray | None = None,
) -> tuple[list[TectonicPlate], dict[int, str]]:
    """Run the tectonic stage on the shared forward path.

    Both generation modes run the same pipeline (initial partition → forward
    simulation → boundary shaping → enclave cleanup); they differ only in how
    long the simulation runs:

    - ``tectonic_mode: quick`` stops at t = 0, so the present-day plate
      partition is shaped but no convergence accumulates.
    - ``tectonic_mode: evolving`` runs to ``tectonic_output_time_my`` when set,
      otherwise to ``tectonic_duration_my`` (or ``tectonic_steps``).

    ``tectonic_algorithm: ""`` skips the stage entirely (plates-only path).

    Args:
        mesh: CVT mesh (cells modified in-place — elevation).
        plates: Initial tectonic plates with Euler poles.
        config: Pipeline configuration.
        progress_callback: Optional ``(step: int, total: int) -> None``
            callable for progress reporting.

    Returns:
        (plates, cell_plate_map).
    """
    algo = config.tectonic_algorithm
    # Backward compatibility: auto-select if YAML overrides default to ""
    evolves = config.tectonic_steps > 0 or config.tectonic_duration_my > 0.0
    if not algo and evolves:
        algo = "cortial2019"

    # Coast-attraction cost (§5 方案 2): with authored geography, plate
    # boundaries are pinned to continental margins through the whole evolution
    # (re-samples + final warp), matching the fixed coastline that
    # ``reapply_after_tectonics`` re-stamps at the end.
    from .geography import build_geography_coast_cost

    coast = build_geography_coast_cost(mesh, config, raster_bias=raster_bias)
    coast_cost = coast[0] if coast is not None else None
    if not algo:
        # No tectonic stage — reconstruct cell map from plate data
        cell_map: dict[int, str] = {}
        for p in plates:
            for cid in p.cell_ids:
                cell_map[cid] = p.id
        if config.boundary_warp > 0:
            # Weight by current area so the warp preserves the (possibly
            # skewed) size distribution of the initial partition.
            weights = {p.id: float(max(len(p.cell_ids), 1)) for p in plates}
            cell_map = warp_boundaries(
                mesh, cell_map, config, plate_weights=weights, coast_cost=coast_cost
            )
            _rebuild_plate_cells(mesh, cell_map, plates)
        return plates, cell_map

    if algo not in _TECTONIC_ALGORITHMS and algo != "static":
        raise ValueError(
            f"Unknown tectonic algorithm '{algo}'. Available: {sorted(_TECTONIC_ALGORITHMS.keys())}"
        )
    mode = _resolve_tectonic_mode(config)
    from .plate_generator import uses_material_plates

    if uses_material_plates(config):
        cell_map = {cell_id: plate.id for plate in plates for cell_id in plate.cell_ids}
        _seed_initial_boundary_state(
            mesh, cell_map, plates, config.initial_boundary_age_my, config.radius_km
        )
        return plates, cell_map
    plates_out, cell_map, plate_weight, arc_state = _evolve_cortial2019(
        mesh,
        plates,
        config,
        progress_callback=progress_callback,
        coast_cost=coast_cost,
        quick=mode == "quick",
    )
    cell_map = _smooth_partition(
        mesh,
        cell_map,
        protected_cells=_small_plate_mask(mesh, cell_map),
    )
    # Split each boundary into sub-segments and shape each by type
    # (convergent → arc, divergent → en-echelon chain, transform → straight)
    # — Earth's boundaries are segmented, not single uniform curves.
    cell_map = _shape_boundary_segments(
        mesh,
        cell_map,
        plates_out,
        config.radius_km,
        rng=np.random.default_rng(config.seed + 9100),
        ridge_segment_length_km=config.ridge_segment_length_km,
        ridge_en_echelon_offset_km=config.ridge_en_echelon_offset_km,
        sagitta=float(config.boundary_convergent_sagitta),
        arc_length_km=float(config.boundary_convergent_arc_length_km),
        divergent_max_offset_km=float(config.boundary_divergent_max_offset_km),
        wobble_km=config.boundary_shape_wobble_km,
        wobble_scale_km=config.boundary_shape_wobble_scale_km,
        bend_km=config.boundary_shape_bend_km,
        bend_scale_km=config.boundary_shape_bend_scale_km,
    )
    if config.boundary_post_shape_smooth_rounds > 0:
        counts = Counter(cell_map.values())
        small_limit = max(20, int(round(0.005 * mesh.num_cells)))
        small_ids = {pid for pid, count in counts.items() if count < small_limit}
        protected_cells = np.array(
            [cell_map.get(i) in small_ids for i in range(mesh.num_cells)],
            dtype=np.bool_,
        )
        cell_map = _smooth_partition(
            mesh,
            cell_map,
            rounds=int(config.boundary_post_shape_smooth_rounds),
            protected_cells=protected_cells,
        )
    # Noise-warp the FINAL partition AFTER shaping (Cortial 2019 §3) — the
    # warp re-partitions from centroids with a noise-warped distance, so
    # placing it last keeps its irregular arcs instead of having the
    # straighten/bow pass flatten them back into great circles.  A final
    # majority-vote pass clears the warp's cell-lattice dog-teeth.
    # In quick mode the one-shot roster carries the intended plate shapes
    # (elongated slivers, interlocking outlines).  A global re-partition from
    # plate centroids rounds them back into compact Voronoi cells, so for a
    # roster snapshot only cells near a boundary are allowed to move while the
    # plate interiors (and slivers) are locked; this roughens the edges without
    # destroying the roster's shapes.
    locked_cells: dict[int, str] | None = None
    roster = bool(config.plate_area_target_shares) or config.plate_area_power_law > 0.0
    if mode == "quick" and roster:
        band_km = float(config.roster_boundary_warp_band_km)
        if band_km <= 0.0:
            locked_cells = dict(cell_map)
        else:
            n = mesh.num_cells
            hop_km = float(np.sqrt(4.0 * np.pi * config.radius_km**2 / n))
            boundary = {
                cid
                for cid, cell in enumerate(mesh.cells)
                if any(cell_map.get(nb) != cell_map[cid] for nb in cell.neighbors)
            }
            depth: dict[int, int] = {c: 0 for c in boundary}
            queue = deque(boundary)
            band = max(1, int(round(band_km / hop_km)))
            while queue:
                u = queue.popleft()
                if depth[u] >= band:
                    continue
                for nb in mesh.cells[u].neighbors:
                    if 0 <= nb < n and nb not in depth:
                        depth[nb] = depth[u] + 1
                        queue.append(nb)
            locked_cells = {cid: pid for cid, pid in cell_map.items() if cid not in depth}
    # With every cell locked the warp is a no-op, and the smoothing that
    # follows it would erase the type-aware boundary shaping (a majority vote
    # removes the bow crests and one-cell ridge steps).  Quick roster mode
    # therefore skips both; the pre-shaping smoothing already removed the
    # roster's lattice teeth.
    fully_locked = locked_cells is not None and len(locked_cells) >= mesh.num_cells
    if config.boundary_warp > 0 and not fully_locked:
        cell_map = warp_boundaries(
            mesh,
            cell_map,
            config,
            plate_weights=plate_weight,
            coast_cost=coast_cost,
            locked_cells=locked_cells,
        )
        cell_map = _smooth_partition(
            mesh,
            cell_map,
            protected_cells=_small_plate_mask(mesh, cell_map),
        )
    cell_map = _merge_plate_enclaves(mesh, cell_map)
    cell_map, removed_ids = _merge_enclosed_plates(mesh, cell_map)
    if removed_ids:
        plates_out = [p for p in plates_out if p.id not in removed_ids]
    if mode == "quick" and roster and _roughen_boundaries(mesh, cell_map, config, plates_out):
        from .plate_generator import _merge_disconnected_components

        cell_map = _smooth_partition(mesh, cell_map, rounds=1)
        # A long chain of swaps can strand a one-cell lobe across the boundary;
        # keep every plate a single connected region after roughening.
        cell_map, stranded = _merge_disconnected_components(mesh, cell_map)
        if stranded:
            logger.info("  Boundary swaps: merged %d stranded fragments", stranded)
        cell_map = _merge_plate_enclaves(mesh, cell_map)
    # Remove hairline necks and slender protrusions from the plates big enough
    # to read as continents.  Earth's large plates have no connections
    # narrower than the 200 km scale (erosion-split test), while the carved
    # and shaped outlines can grow chain-like lobes joined by a few cells.
    # A morphological opening reassigns the thin cells to their majority
    # neighbour; any lobe that loses its connection is cleaned up by the
    # connectivity pass below.
    cell_map = _remove_plate_necks(mesh, cell_map)
    # Final guarantee: every plate is a single connected region.  Shaping,
    # enclosure cleanup and rifting can strand a lobe that survives the
    # size-thresholded enclave merge; keeping only the largest component and
    # reassigning the rest to its majority neighbour removes the exclaves
    # without moving the main partition.
    from .plate_generator import (
        _cohere_plates_to_continents,
        _merge_disconnected_components,
        _merge_round_microplates,
        _protect_thick_crust_cores,
        _restore_ocean_microplates,
    )

    cell_map, stranded = _merge_disconnected_components(mesh, cell_map)
    if stranded:
        logger.info("  Merged %d stranded plate fragments", stranded)
    # Re-apply the continental constraint after boundary shaping.  Shape
    # wobble, ridge staircases and neck removal can create fresh cuts through
    # continental crust; dissolve those into the nearest retained plate while
    # keeping only the thin rift/suture boundaries selected by the coherence
    # pass.
    if getattr(config, "continent_plate_coherence", False):
        cell_map, groups, changed = _cohere_plates_to_continents(
            mesh,
            cell_map,
            float(config.continent_plate_group_min_area_fraction),
            max_plates_per_group=int(config.continent_plate_max_per_group),
            min_plate_share_fraction=float(config.continent_plate_min_share_fraction),
            max_rift_thickness_km=float(config.continent_rift_max_thickness_km),
        )
        if changed:
            logger.info(
                "  Final continental repair: %d groups, %d cells reassigned",
                groups,
                changed,
            )
            cell_map, stranded = _merge_disconnected_components(mesh, cell_map)
            if stranded:
                logger.info("  Final continental repair: merged %d fragments", stranded)
    # Boundary shaping, swaps and neck removal can still cut a thick craton
    # core after the plate-generation protection pass.  Re-apply the core
    # constraint on the final partition, then restore single-component
    # topology.  Thin shelves and margins are deliberately not protected.
    core_protection_km = float(getattr(config, "plate_core_protection_thickness_km", 0.0) or 0.0)
    if core_protection_km > 0.0:
        cell_map, cores, protected = _protect_thick_crust_cores(
            mesh,
            cell_map,
            core_protection_km,
        )
        if protected:
            logger.info(
                "  Final plate cores: protected %d components, %d cells reassigned",
                cores,
                protected,
            )
            cell_map, stranded = _merge_disconnected_components(mesh, cell_map)
            if stranded:
                logger.info("  Final plate cores: merged %d stranded fragments", stranded)
    # Boundary shaping and continental repair can absorb several small ocean
    # plates.  Restore them on the final map, after all geometry changes, and
    # create their plate records from the donor's Euler pole.  Doing this in
    # the plate stage alone loses them to later shaping and cleanup.
    active_ids = set(cell_map.values())
    plates_out = occupied_plates(plates_out, active_ids)
    if getattr(config, "plate_micro_restore", False) and len(plates_out) < int(config.num_plates):
        cell_map, _restored = _restore_ocean_microplates(
            mesh,
            cell_map,
            int(config.num_plates),
            target_fraction=float(config.plate_micro_restore_fraction),
            spacing_km=float(config.plate_micro_restore_spacing_km),
            radius_km=float(config.radius_km),
            seed=int(config.seed),
            target_aspect=float(config.plate_micro_restore_aspect),
        )
        by_id = {plate.id: plate for plate in plates_out}
        for new_id in sorted(set(cell_map.values()) - active_ids):
            votes: Counter[str] = Counter()
            for cid, pid in cell_map.items():
                if pid != new_id:
                    continue
                for nb in mesh.cells[cid].neighbors:
                    other = cell_map.get(nb)
                    if other is not None and other in by_id:
                        votes[other] += 1
            if not votes:
                continue
            donor = by_id[votes.most_common(1)[0][0]]
            plates_out.append(
                TectonicPlate(
                    id=new_id,
                    name=f"Plate {len(plates_out) + 1}",
                    type=donor.type,
                    cell_ids=[],
                    euler_pole=EulerPole(
                        x=donor.euler_pole.x,
                        y=donor.euler_pole.y,
                        z=donor.euler_pole.z,
                        omega_rad_yr=donor.euler_pole.omega_rad_yr,
                    ),
                )
            )
            by_id[new_id] = plates_out[-1]
        if _restored:
            logger.info("  Final ocean microplates: added %d plates", _restored)
    if getattr(config, "plate_micro_min_aspect", 0.0) > 1.0:
        cell_map, _round_removed = _merge_round_microplates(
            mesh,
            cell_map,
            float(config.plate_micro_min_aspect),
        )
    # Canonical IDs: merges and cleanup consume plate ids in an order that can
    # depend on internal iteration order, so the same geometric partition can
    # come back with different plate_XXX labels across runs.  Renaming by
    # area (largest first, ties by smallest cell id) makes the labels a pure
    # function of the final geometry, which keeps the frontend's plate names
    # reproducible.
    areas: dict[str, float] = {}
    first_cell: dict[str, int] = {}
    for cid, pid in cell_map.items():
        areas[pid] = areas.get(pid, 0.0) + float(mesh.cells[cid].area_km2)
        first_cell[pid] = min(first_cell.get(pid, cid), cid)
    order = sorted(areas, key=lambda pid: (-areas[pid], first_cell[pid]))
    rename = {pid: f"plate_{i:03d}" for i, pid in enumerate(order)}
    plates_out = occupied_plates(plates_out, set(rename))
    if any(old != new for old, new in rename.items()):
        cell_map = {cid: rename[pid] for cid, pid in cell_map.items()}
        for plate in plates_out:
            plate.id = rename[plate.id]
        plates_out.sort(key=lambda plate: plate.id)
    _rebuild_plate_cells(mesh, cell_map, plates_out)
    return plates_out, cell_map


def _rodrigues_rotate(
    xyz: np.ndarray,
    axis: np.ndarray,
    angle_rad: float,
) -> np.ndarray:
    """Rodrigues rotation of a point on the unit sphere."""
    axis = axis / np.linalg.norm(axis)
    cos_a, sin_a = np.cos(angle_rad), np.sin(angle_rad)
    return np.asarray(
        xyz * cos_a + np.cross(axis, xyz) * sin_a + axis * np.dot(axis, xyz) * (1.0 - cos_a)
    )


def _auto_compute_dt(
    mesh: SurfaceGrid,
    config: TerrainPipelineConfig,
    plates: list[TectonicPlate] | None = None,
) -> float:
    """Scale δt so the fastest plate moves ~3 cells per step.

    δt = 3 · cell_size_km / v_max_km_My, cell_size_km = √(4πR² / N).  In
    duration mode (``tectonic_duration_my > 0``) v_max is the world's actual
    fastest plate (max ω·R over the Euler poles); otherwise the legacy 10 cm/yr
    assumption with a 1 My floor is kept for step-count configurations.
    """
    if config.tectonic_dt_my > 0.0:
        return config.tectonic_dt_my  # user override

    cell_km = np.sqrt(4.0 * np.pi * config.radius_km**2 / mesh.num_cells)
    if config.tectonic_duration_my > 0.0 and plates:
        v_max_km_my = max(p.euler_pole.omega_rad_yr * config.radius_km * 1e6 for p in plates)
        if v_max_km_my > 0.0:
            return float(_CELLS_PER_STEP * cell_km / v_max_km_my)
    v_max_km_my = 100.0  # 10 cm/yr → 100 km/My
    dt_my = _CELLS_PER_STEP * cell_km / v_max_km_my
    return float(max(1.0, dt_my))


def _evolution_steps(
    mesh: SurfaceGrid,
    config: TerrainPipelineConfig,
    plates: list[TectonicPlate],
    *,
    quick: bool = False,
) -> tuple[int, float]:
    """(number of steps, δt in My): from the snapshot time if set, else the step count.

    ``quick`` is the present-day snapshot at t = 0, so it never steps.
    """
    dt_my = _auto_compute_dt(mesh, config, plates)
    if quick:
        return 0, dt_my
    duration = config.tectonic_duration_my
    if config.tectonic_output_time_my is not None:
        duration = config.tectonic_output_time_my
    if duration > 0.0:
        return int(np.ceil(duration / dt_my)), dt_my
    return config.tectonic_steps, dt_my


def _plate_speeds(
    plate_ids: list[str],
    plate_weight: dict[str, float],
    fallback_areas: list[int] | None = None,
    *,
    exponent: float = 1.0,
) -> np.ndarray:
    """Per-plate expansion speed for the weighted re-partition.

    Speed = the persistent size weight normalised to mean 1 (only ratios
    matter).  A plate missing a weight — should not happen, the roster is
    reconciled after every rift/cleanup — falls back to its current area.
    ``exponent`` compresses the weights before normalisation: the
    multiplicative (Apollonius) Voronoi area grows superlinearly with speed,
    so raw birth-area weights keep amplifying the largest plate over a run.
    """
    w = np.array(
        [
            max(
                plate_weight.get(
                    pid,
                    float(max(fallback_areas[i], 1)) if fallback_areas else 1.0,
                ),
                1.0,
            )
            for i, pid in enumerate(plate_ids)
        ],
        dtype=np.float64,
    )
    if exponent != 1.0:
        w = np.power(w, max(0.0, float(exponent)))
    mean = float(w.mean())
    return w / mean if mean > 0 else w


def _remove_plate_necks(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    *,
    max_radius: int = 8,
    min_share: float = 0.01,
    min_lobe_fraction: float = 0.05,
) -> dict[int, str]:
    """Cut narrow necks that join a small lobe to a plate's main body.

    Eroding a plate from its boundary eventually separates a lobe connected
    through a thin neck; the first erosion radius where that happens gives
    the neck's half-width.  The lobe and the neck are then reassigned to the
    surrounding plate, leaving the main body compact.  Earth's plates show no
    such splits at the 200 km scale, so this removes a generator artefact
    rather than a real plate shape.  Only plates above ``min_share`` are
    processed; genuine long microplate slivers stay untouched.
    """
    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import connected_components

    from .plate_generator import mesh_adjacency_csr

    n = mesh.num_cells
    area = np.array([c.area_km2 for c in mesh.cells], dtype=np.float64)
    total = float(area.sum())
    offsets, neighbors = mesh_adjacency_csr(mesh)
    origins = np.repeat(np.arange(n, dtype=np.intp), np.diff(offsets).astype(np.intp))
    valid = (neighbors >= 0) & (neighbors < n)
    graph = csr_matrix(
        (np.ones(int(valid.sum()), dtype=np.uint8), (origins[valid], neighbors[valid])),
        shape=(n, n),
    )
    reciprocal = (graph != graph.T).nnz == 0
    by_plate: dict[str, list[int]] = {}
    for cid, pid in cell_map.items():
        by_plate.setdefault(pid, []).append(cid)
    new_map = dict(cell_map)
    for pid, cids in by_plate.items():
        cells = {int(cid) for cid in cids if new_map.get(cid) == pid}
        if total <= 0.0 or len(cells) < 200:
            continue
        if float(area[np.asarray(sorted(cells), dtype=np.int64)].sum()) / total < min_share:
            continue
        dist: dict[int, int] = {}
        queue: deque[int] = deque()
        for cid in cells:
            if any(new_map.get(nb) != pid for nb in mesh.cells[cid].neighbors if 0 <= nb < n):
                dist[cid] = 0
                queue.append(cid)
        while queue:
            u = queue.popleft()
            for nb in mesh.cells[u].neighbors:
                if nb in cells and nb not in dist:
                    dist[nb] = dist[u] + 1
                    queue.append(nb)
        remove: set[int] = set()
        min_lobe_cells = max(20, int(min_lobe_fraction * len(cells)))
        if reciprocal:
            cell_ids = np.fromiter(cells, dtype=np.intp, count=len(cells))
            depth = np.fromiter(
                (dist.get(cid, 0) for cid in cells), dtype=np.intp, count=len(cells)
            )
        for k in range(1, max_radius + 1):
            if reciprocal:
                # Reject radii without two large components in compiled code.
                # Rebuild the original traversal only when order can affect a cut.
                active = cell_ids[depth >= k]
                if active.size < 2 * min_lobe_cells:
                    break
                count, labels = connected_components(graph[active][:, active], directed=False)
                if count < 2 or np.count_nonzero(np.bincount(labels) >= min_lobe_cells) < 2:
                    continue
            eroded = {cid for cid in cells if dist.get(cid, 0) >= k}
            if not eroded:
                break
            seen: set[int] = set()
            comps: list[list[int]] = []
            for start in eroded:
                if start in seen:
                    continue
                comp = [start]
                seen.add(start)
                stack = [start]
                while stack:
                    u = stack.pop()
                    for nb in mesh.cells[u].neighbors:
                        if nb in eroded and nb not in seen:
                            seen.add(nb)
                            comp.append(nb)
                            stack.append(nb)
                comps.append(comp)
            if len(comps) < 2:
                continue
            comps.sort(key=len, reverse=True)
            if len(comps[1]) < min_lobe_cells:
                continue
            for comp in comps[1:]:
                region = set(comp)
                frontier = list(comp)
                for _ in range(k):
                    nxt: list[int] = []
                    for u in frontier:
                        for nb in mesh.cells[u].neighbors:
                            if nb in cells and nb not in region:
                                region.add(nb)
                                nxt.append(nb)
                    frontier = nxt
                remove |= region
            break
        if not remove:
            continue
        for cid in remove:
            if new_map.get(cid) != pid:
                continue
            votes: dict[str, int] = {}
            for nb in mesh.cells[cid].neighbors:
                other = new_map.get(nb)
                if other is not None and other != pid:
                    votes[other] = votes.get(other, 0) + 1
            if votes:
                new_map[cid] = max(votes, key=lambda key: votes[key])
    return new_map


def _seed_initial_boundary_state(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    plates: list[TectonicPlate],
    age_my: float,
    radius_km: float,
) -> None:
    """Seed t=0 with the boundary history that came before it.

    For every cross-plate boundary cell, the present Euler poles give the
    relative normal velocity.  Integrating it over ``age_my`` — the assumed
    time the boundary has already been active at t=0 — fills the cumulative
    convergence/divergence and convergent-run fields.  Quick mode therefore
    opens with mature orogen and rift widths rather than a zero-history start,
    and evolving mode begins from exactly the same inherited state and adds
    its own steps.  The cumulative values are capped at the orogen contract's
    3,000 km convergence and a 1,000 km divergence floor, so a fast boundary
    cannot manufacture an arbitrarily wide belt.
    """
    n = mesh.num_cells
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)
    sums: dict[str, np.ndarray] = {}
    for cid, pid in cell_map.items():
        acc = sums.get(pid)
        if acc is None:
            sums[pid] = xyz[cid].copy()
        else:
            acc += xyz[cid]
    centroids = {pid: sums[pid] / (float(np.linalg.norm(sums[pid])) or 1.0) for pid in sums}

    for cell in mesh.cells:
        cell.cumulative_convergence_km = 0.0
        cell.cumulative_divergence_km = 0.0
        cell.convergent_duration_my = 0.0
        cell.convergent_run_km = 0.0
    if age_my <= 0.0:
        return

    from .plate_generator import mesh_adjacency_csr

    plate_codes = {plate.id: i for i, plate in enumerate(plates)}
    codes = _codes_from_map(n, cell_map, plate_codes, assign_new=False)
    offsets, target_ids = mesh_adjacency_csr(mesh)
    source_ids = np.repeat(np.arange(n), np.diff(offsets).astype(np.intp, copy=False))
    numbered = (target_ids >= 0) & (target_ids < n)
    source_ids, target_ids = source_ids[numbered], target_ids[numbered]
    cross_plate = (
        (codes[source_ids] >= 0)
        & (codes[target_ids] >= 0)
        & (codes[source_ids] != codes[target_ids])
    )
    source_ids, target_ids = source_ids[cross_plate], target_ids[cross_plate]
    if not source_ids.size:
        return

    mid = xyz[source_ids] + xyz[target_ids]
    norm_mid = np.linalg.norm(mid, axis=1)
    valid_mid = norm_mid >= 1e-9
    mid = mid[valid_mid] / norm_mid[valid_mid, None]
    source_ids, target_ids = source_ids[valid_mid], target_ids[valid_mid]
    tangent = xyz[target_ids] - xyz[source_ids]
    tangent -= mid * np.einsum("ij,ij->i", mid, tangent)[:, None]
    norm_tangent = np.linalg.norm(tangent, axis=1)
    valid_tangent = norm_tangent >= 1e-9
    mid = mid[valid_tangent]
    tangent = tangent[valid_tangent] / norm_tangent[valid_tangent, None]
    source_ids, target_ids = source_ids[valid_tangent], target_ids[valid_tangent]
    first, second = codes[source_ids], codes[target_ids]

    centers = np.array([centroids.get(p.id, np.zeros(3)) for p in plates])
    normal = np.cross(mid, tangent)
    norm_normal = np.linalg.norm(normal, axis=1)
    normal /= np.where(norm_normal > 0.0, norm_normal, 1.0)[:, None]
    reverse = np.einsum("ij,ij->i", normal, centers[second] - centers[first]) < 0.0
    normal[reverse] *= -1.0
    axes = np.array([[p.euler_pole.x, p.euler_pole.y, p.euler_pole.z] for p in plates])
    rates = np.array([p.euler_pole.omega_rad_yr for p in plates])
    va = _euler_velocity_cm_yr(axes[first], rates[first, None], mid, radius_km)
    vb = _euler_velocity_cm_yr(axes[second], rates[second, None], mid, radius_km)
    velocity = np.einsum("ij,ij->i", va - vb, normal)

    convergence = np.zeros(n)
    divergence = np.zeros(n)
    np.maximum.at(convergence, source_ids, velocity)
    np.maximum.at(divergence, source_ids, -velocity)
    for index in np.flatnonzero(convergence > 0.1):
        km = min(3000.0, float(convergence[index]) * 10.0 * age_my)
        mesh.cells[index].cumulative_convergence_km = km
        mesh.cells[index].convergent_duration_my = age_my
        mesh.cells[index].convergent_run_km = km
    for index in np.flatnonzero(divergence > 0.1):
        mesh.cells[index].cumulative_divergence_km = min(
            1000.0, float(divergence[index]) * 10.0 * age_my
        )


def _evolve_cortial2019(
    mesh: SurfaceGrid,
    plates: list[TectonicPlate],
    config: TerrainPipelineConfig,
    *,
    progress_callback: Callable[[int, int], object] | None = None,
    coast_cost: np.ndarray | None = None,
    quick: bool = False,
) -> tuple[list[TectonicPlate], dict[int, str], dict[str, float], dict[tuple[str, str], float]]:
    """Cortial et al. (2019) original — centroid rotation + re-Voronoi.

    Each step: rotate plate centroids → Voronoi → boundaries shift → elevation.

    Returns ``(plates, cell_plate_map, plate_weight, arc_state)``.
    ``plate_weight`` maps plate id → persistent size weight (area at birth,
    arbitrary scale): the re-partition uses it as a multiplicatively-weighted
    Voronoi so the skewed size distribution survives the Lloyd-style iteration
    instead of relaxing to near-equal areas (see ``voronoi_partition_warped``).
    ``arc_state`` carries the developed trench-arc sagittae so the final
    boundary warp can re-apply the arcs it re-straightens.  ``quick`` stops at
    t = 0 (no steps) and returns the initial partition with zero accumulated
    convergence.
    """
    from .plate_generator import continental_slowdown, voronoi_partition_warped

    num_steps, dt_my = _evolution_steps(mesh, config, plates, quick=quick)
    radius_km = config.radius_km
    rng = np.random.default_rng(config.seed)
    logger.info(
        "Tectonic evolution: seed=%d, steps=%d, rift_rate=%.4f/step",
        config.seed,
        num_steps,
        _rift_probability_per_step(config, dt_my),
    )

    # Initial cell→plate map
    cell_plate_map: dict[int, str] = {}
    for p in plates:
        for cid in p.cell_ids:
            cell_plate_map[cid] = p.id

    # Shared initial state: give t=0 the boundary history that preceded it.
    # Quick mode returns this seeded state; evolving starts from it and adds.
    _seed_initial_boundary_state(
        mesh,
        cell_plate_map,
        plates,
        float(config.initial_boundary_age_my),
        float(config.radius_km),
    )

    # Persistent per-plate size weights — area at birth.  The re-partition
    # divides space proportionally to these (multiplicatively weighted
    # Voronoi), so the birth-time size skew survives the Lloyd-style
    # centroid→Voronoi iteration instead of relaxing toward equal areas.
    plate_weight: dict[str, float] = {p.id: float(max(len(p.cell_ids), 1)) for p in plates}
    # Continental slowdown currently baked into each plate's rotation rate; it is
    # re-evaluated from the plate's cells at every re-partition (the crust stays
    # put while plate boundaries move).
    slowdown_applied: dict[str, float] = {
        p.id: continental_slowdown(mesh, p.cell_ids, config) for p in plates
    }
    # Developed trench-arc sagitta per (subducting, overriding) pair.
    arc_state: dict[tuple[str, str], float] = {}

    if num_steps <= 0:
        # Quick snapshot at t = 0: the inherited boundary state seeded above
        # is already written to the cells and is returned unchanged.
        return plates, cell_plate_map, plate_weight, arc_state

    # Cumulative convergence / divergence arrays for the whole evolution
    # (written back to cells once at the end) + cKDTree for nearest-cell
    # queries (was O(n) Python dot products per plate per step).
    from scipy.spatial import cKDTree

    _n = mesh.num_cells
    _cell_xyz = np.array([[c.x, c.y, c.z] for c in mesh.cells], dtype=np.float64)
    _tree = cKDTree(_cell_xyz)
    # Start from the shared t=0 state instead of zero: the inherited
    # convergence/divergence is the history before t=0, and the run fields
    # let the orogen contract treat the boundary as already active.
    s_arr = np.array([c.cumulative_convergence_km for c in mesh.cells], dtype=np.float64)
    e_arr = np.array([c.cumulative_divergence_km for c in mesh.cells], dtype=np.float64)
    # Continuous convergent stretch per cell (history contract §3.3): time and
    # convergence since the cell last became a convergent boundary; reset when
    # the boundary leaves it.
    run_my = np.array([c.convergent_duration_my for c in mesh.cells], dtype=np.float64)
    run_km = np.array([c.convergent_run_km for c in mesh.cells], dtype=np.float64)

    # Pre-build CSR adjacency for fast BFS (trench-arc relaxation).
    # Flattened neighbour lists: offsets[i]..offsets[i+1]-1 index into nbrs_flat.
    _adj_offsets = np.zeros(_n + 1, dtype=np.int64)
    for i, c in enumerate(mesh.cells):
        _adj_offsets[i + 1] = _adj_offsets[i] + len(c.neighbors)
    _adj_nbrs = np.zeros(_adj_offsets[-1], dtype=np.int64)
    _pos = 0
    for i, c in enumerate(mesh.cells):
        for nid in c.neighbors:
            if 0 <= nid < _n:
                _adj_nbrs[_pos] = nid
                _pos += 1
        _adj_offsets[i + 1] = _pos
    # Trim if any invalid neighbors were skipped
    _adj_nbrs = _adj_nbrs[: _adj_offsets[-1]]
    _cell_km = np.sqrt(4.0 * np.pi * radius_km**2 / _n)

    logger.info(
        "Tectonic evolution: %d steps × %.1f My = %.0f My total "
        "(cell ~%.0f km, δt auto-scaled to move ~3 cells/step)",
        num_steps,
        dt_my,
        num_steps * dt_my,
        np.sqrt(4.0 * np.pi * radius_km**2 / mesh.num_cells),
    )

    prev_cell_map = cell_plate_map
    # Thick craton cores stay locked to their current plate during every
    # re-partition.  Without this, a moving Voronoi boundary can sweep across a
    # core even though plate generation protected it.
    core_protection_cells: list[int] = []
    core_protection_km = float(getattr(config, "plate_core_protection_thickness_km", 0.0) or 0.0)
    if core_protection_km > 0.0:
        core_protection_cells = [
            cid
            for cid, cell in enumerate(mesh.cells)
            if float(getattr(cell, "crust_thickness_km", 0.0) or 0.0) >= core_protection_km
        ]
    # Crust is fixed during evolution; compute the continental mask once and
    # reuse it for every plate-speed refresh instead of rescanning 200k cells
    # each resample.
    continental_mask = np.fromiter(
        (c.crust_type == "continental" for c in mesh.cells),
        dtype=np.bool_,
        count=mesh.num_cells,
    )
    unit_xyz = _cell_xyz / np.maximum(np.linalg.norm(_cell_xyz, axis=1, keepdims=True), 1e-12)
    plate_birth_step: dict[str, int] = {p.id: 0 for p in plates}
    cooldown = max(1, num_steps // 20)  # ~5% of total run
    # Per-cell partition cost: unit by default; with authored geography this is
    # the coast-attraction cost (§5 方案 2) so re-sampling keeps plate boundaries
    # pinned to continental margins as the centroids move.
    partition_cost = (
        coast_cost if coast_cost is not None else np.ones(mesh.num_cells, dtype=np.float64)
    )
    # Re-partition the Voronoi every resample_every steps (so boundaries track
    # the moving centroids), and once immediately after a rifting event so
    # newborn fragments get a clean partition.  Between resamples cell
    # ownership is stable (Cortial 2019 strategy).
    # Duration mode re-partitions every step (the fastest plate moves at most
    # _CELLS_PER_STEP cells per step); the step-count mode keeps the legacy 10.
    resample_every = 1 if config.tectonic_duration_my > 0.0 else 10
    last_resample_step = -resample_every  # triggers a resample at step 0
    rifted_since_last_resample = False

    for step in range(num_steps):
        # 1. Rotate centroids → find new seeds (Stage 1.2: batched cKDTree
        #    query; was 20 plates × O(n) Python dot products per step)
        rotated_centroids: list[np.ndarray] = []
        for plate in plates:
            ep = plate.euler_pole
            axis = np.array([ep.x, ep.y, ep.z])
            omega = ep.omega_rad_yr
            # Cells (and so the centroid) only change at a re-partition: rotate
            # by every step elapsed since the last one, so the plates travel the
            # full nominal distance that _accumulate_convergence integrates.
            elapsed = max(1, step - last_resample_step)
            angle_rad = omega * dt_my * 1e6 * elapsed

            # Current centroid
            cids = plate.cell_ids
            if cids:
                sel = np.asarray(cids, dtype=np.int64)
                cx = np.mean(_cell_xyz[sel, 0])  # 1-D copies: same pairwise sums as before
                cy = np.mean(_cell_xyz[sel, 1])
                cz = np.mean(_cell_xyz[sel, 2])
                centroid = np.array([cx, cy, cz])
                centroid /= np.linalg.norm(centroid)
            else:
                centroid = np.array([1.0, 0.0, 0.0])  # fallback

            rotated_centroids.append(_rodrigues_rotate(centroid, axis, angle_rad))
        # Distinct seeds — duplicate seeds (two centroids rounding to the
        # same cell) make a plate lose all its cells and get removed by
        # _cleanup_empty (the artificial plate-count collapse).
        new_seeds = _assign_distinct_seeds(_tree, rotated_centroids) if rotated_centroids else []

        # 2. Re-run Voronoi (every N steps, or right after a rift)
        # Protect newborn plates: lock their cells so they survive long enough to grow
        needs_resample = step - last_resample_step >= resample_every or rifted_since_last_resample
        steps_since_resample = step - last_resample_step  # actual interval (steps)
        if needs_resample:
            locked: dict[int, str] = {}
            newborn_cooldown = cooldown * 5  # ~25 steps — give oceanic plates time to grow
            newborn_pids = [
                pid
                for pid, birth in plate_birth_step.items()
                if pid.startswith("oceanic") and step - birth < newborn_cooldown
            ]
            if newborn_pids:
                # Stage 1.2: one O(n) coding pass + np.where per newborn plate
                # (was an O(n) full scan PER newborn plate)
                pid_code: dict[str, int] = {}
                cur_codes = np.empty(_n, dtype=np.int64)
                for i in range(_n):
                    pid = cell_plate_map.get(i, "")
                    code = pid_code.get(pid)
                    if code is None:
                        code = pid_code[pid] = len(pid_code)
                    cur_codes[i] = code
                for pid in newborn_pids:
                    code = pid_code.get(pid)
                    if code is not None:
                        for cid in np.where(cur_codes == code)[0].tolist():
                            locked[cid] = pid
            if core_protection_cells:
                for cid in core_protection_cells:
                    core_pid = prev_cell_map.get(cid) or cell_plate_map.get(cid)
                    if core_pid:
                        locked[cid] = core_pid
            if locked:
                logger.info(
                    "  Voronoi: %d cells locked (%d core, %d oceanic newborn groups)",
                    len(locked),
                    len(core_protection_cells),
                    len(newborn_pids),
                )
            # Pass the real plate ids (new_seeds[i] ↔ plates[i]) so rifted
            # plates keep their identity; index-based naming would orphan cells.
            # Weighted by persistent plate size: unit-speed (plain) Voronoi of
            # moving centroids is Lloyd iteration and relaxes sizes toward
            # equal; speeds ∝ birth area pin the skewed distribution.
            new_cell_map = voronoi_partition_warped(
                mesh,
                new_seeds,
                [p.id for p in plates],
                partition_cost,
                plate_speed=_plate_speeds(
                    [p.id for p in plates],
                    plate_weight,
                    [len(p.cell_ids) for p in plates],
                    exponent=config.plate_weight_exponent,
                ),
                locked=locked,
                adj_offsets=_adj_offsets,
                adj_nbrs=_adj_nbrs,
            )
            # Frank (1968) trench arcs: the Voronoi bisector above is a
            # geodesic; relax convergent oceanic boundaries toward the
            # small-circle arc implied by the current kinematics so arcs
            # develop over the evolution.
            new_cell_map = _trench_arc_relaxation(
                mesh,
                new_cell_map,
                plates,
                radius_km,
                config.trench_arc,
                arc_state,
                subduction_polarities=getattr(config, "subduction_polarities", []),
                age_myr=(num_steps - step - 1) * dt_my,
                locked=locked,
                adj_offsets=_adj_offsets,
                adj_nbrs=_adj_nbrs,
            )
            last_resample_step = step
            rifted_since_last_resample = False
        else:
            new_cell_map = prev_cell_map

        # 3. Count cells that changed plate (Stage 1.2: vectorized;
        #    identical maps between resamples skip the scan entirely)
        if needs_resample and logger.isEnabledFor(logging.INFO):
            # Only the step log reads this count; skip the two 200k code
            # arrays when INFO logging is off (the CLI build default).
            get_previous = prev_cell_map.get
            n_changed = sum(1 for cid, pid in new_cell_map.items() if get_previous(cid) != pid)
        else:
            n_changed = 0

        # 4. Accumulate convergence / divergence over the elapsed interval
        if needs_resample:
            s_before = s_arr.copy()
            _accumulate_convergence(
                mesh,
                new_cell_map,
                plates,
                radius_km,
                steps_since_resample * dt_my,
                s_arr,
                e_arr,
                cell_xyz=_cell_xyz,
                adj_offsets=_adj_offsets,
                adj_nbrs=_adj_nbrs,
            )
            ds = s_arr - s_before
            converging = ds > 0.0
            run_my = np.where(converging, run_my + steps_since_resample * dt_my, 0.0)
            run_km = np.where(converging, run_km + ds, 0.0)

        # 5. Plate rifting + cleanup orphan cells
        n_before = len(plates)
        plates, new_cell_map = _rift_plates(
            mesh,
            new_cell_map,
            plates,
            config,
            rng,
            step=step,
            plate_birth_step=plate_birth_step,
            dt_my=dt_my,
        )
        if len(plates) != n_before:
            rifted_since_last_resample = True
        # Remove plates that ended up with 0 cells (Voronoi consolidation)
        plates, new_cell_map = _cleanup_empty(
            mesh,
            new_cell_map,
            plates,
            step=step,
            plate_birth_step=plate_birth_step,
            cooldown=cooldown,
        )

        # Keep size weights in sync with the plate roster: removed plates
        # drop their weight; newborn fragments get their BIRTH area (the rift
        # partition's weighted Dijkstra already made them unequal-sized).
        alive = {p.id for p in plates}
        for pid in [k for k in plate_weight if k not in alive]:
            del plate_weight[pid]
        for p in plates:
            if p.id not in plate_weight:
                plate_weight[p.id] = float(max(len(p.cell_ids), 1))

        # 6. Update for next step
        _rebuild_plate_cells(mesh, new_cell_map, plates, previous_map=prev_cell_map)
        prev_cell_map = new_cell_map
        if needs_resample or len(plates) != n_before:
            _refresh_plate_speeds(
                mesh,
                plates,
                config,
                slowdown_applied,
                continental=continental_mask,
                unit_xyz=unit_xyz,
            )

        if progress_callback is not None:
            # A faulty progress callback must never kill the simulation
            with contextlib.suppress(Exception):
                progress_callback(step + 1, num_steps)
        elif step % 10 == 0 or step == num_steps - 1:
            logger.info(
                "  Step %3d/%d: %d cells changed plate",
                step + 1,
                num_steps,
                n_changed,
            )

    # Finalise — write the accumulated convergence / divergence back to cells
    for c, s_km, e_km, r_my, r_km in zip(mesh.cells, s_arr, e_arr, run_my, run_km, strict=True):
        c.cumulative_convergence_km = float(s_km)
        c.cumulative_divergence_km = float(e_km)
        c.convergent_duration_my = float(r_my)
        c.convergent_run_km = float(r_km)
    logger.info(
        "Tectonic evolution complete: %d steps, %d plates, %d cells",
        num_steps,
        len(plates),
        mesh.num_cells,
    )
    return plates, prev_cell_map, plate_weight, arc_state


def _refresh_plate_speeds(
    mesh: SurfaceGrid,
    plates: list[TectonicPlate],
    config: TerrainPipelineConfig,
    slowdown_applied: dict[str, float],
    *,
    continental: np.ndarray | None = None,
    unit_xyz: np.ndarray | None = None,
) -> None:
    """Re-apply the continental slowdown from current cells and renormalise.

    Each plate's rate divides out the slowdown it carries and multiplies in the
    one of its current cells; rift fragments inherit their parent's (their rate
    was derived from it).  All rates are then rescaled to the world's mean plate
    speed, so rift perturbations cannot inflate speeds over the evolution.
    """
    from .plate_generator import continental_slowdown, normalise_plate_speeds

    alive = {p.id for p in plates}
    if continental is None:
        continental = np.fromiter(
            (c.crust_type == "continental" for c in mesh.cells),
            dtype=np.bool_,
            count=mesh.num_cells,
        )
    for p in plates:
        old = slowdown_applied.get(p.id)
        if old is None:
            old = slowdown_applied.get(p.id.rsplit("_", 1)[0], 1.0)
        new = continental_slowdown(mesh, p.cell_ids, config, continental=continental)
        if old > 1e-12:
            p.euler_pole.omega_rad_yr *= new / old
        slowdown_applied[p.id] = new
    for pid in [k for k in slowdown_applied if k not in alive]:
        del slowdown_applied[pid]
    normalise_plate_speeds(mesh, plates, config, unit_xyz=unit_xyz)


def _rift_probability_per_step(config: TerrainPipelineConfig, dt_my: float) -> float:
    """Base rifting probability per step: ``rift_rate_per_my · δt`` when the
    rate is given per My (independent of the step size), else the legacy
    per-step ``rift_base_rate``."""
    if config.rift_rate_per_my > 0.0:
        return config.rift_rate_per_my * dt_my
    return config.rift_base_rate


def _rift_plates(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    plates: list[TectonicPlate],
    config: TerrainPipelineConfig,
    rng: np.random.Generator,
    *,
    step: int = 0,
    plate_birth_step: dict[str, int] | None = None,
    dt_my: float = 1.62,
) -> tuple[list[TectonicPlate], dict[int, str]]:
    """Cortial 2019 §4.4 — probabilistic plate rifting.

    Larger plates are more likely to rift.  Cooldown prevents immediate
    re-rifting of fragments.  Cells are refreshed from the current map
    before partitioning to account for Voronoi boundary shifts.

    Returns updated (plates, cell_plate_map).
    """
    lambda_0 = _rift_probability_per_step(config, dt_my)
    if lambda_0 <= 0 or len(plates) < 2:
        return plates, cell_plate_map

    min_pieces = config.rift_min_pieces
    max_pieces = config.rift_max_pieces

    total_cells = mesh.num_cells
    cooldown = max(1, round(_RIFT_COOLDOWN_MY / dt_my))  # steps before a fragment may rift again
    # Refresh cell counts from current map (Voronoi may have shifted boundaries)
    grouped: dict[str, list[int]] = {}
    for cid, pid in cell_plate_map.items():
        grouped.setdefault(pid, []).append(cid)
    for plate in plates:
        plate.cell_ids = grouped.get(plate.id, [])
    plate_areas = {p.id: len(p.cell_ids) for p in plates}
    avg_cells = total_cells / len(plates)

    for plate in list(plates):  # iterate a copy because we may mutate
        n_cells = plate_areas[plate.id]
        if n_cells < avg_cells * 0.5:
            continue  # too small to rift (half the average size)

        # Cooldown: normal plates must wait; super-plates (>2× avg) skip cooldown.
        # Gondwana broke into 7 fragments over 4 phases in ~140 My — large plates
        # rift repeatedly until they reach a stable size.
        if plate_birth_step is not None:
            birth = plate_birth_step.get(plate.id, -cooldown)
            if step - birth < cooldown and n_cells <= avg_cells * 2:
                continue  # only small/normal plates respect cooldown

        # Super-plate boost: larger plates rift more often.
        # Capped at 3× to prevent runaway fragmentation.
        lam = lambda_0 * n_cells / avg_cells
        if n_cells > avg_cells * 2:
            boost = min(3.0, n_cells / avg_cells - 1.0)
            lam *= boost
        elif n_cells > avg_cells * 1.5:
            lam *= 1.3
        if config.rift_rate_per_my <= 0.0 and lam < 0.001:
            continue  # legacy per-step skip; per-My rates are small per step by design
        r = rng.random()
        if r >= lam:
            continue

        n_pieces = rng.integers(min_pieces, max_pieces + 1)
        logger.info(
            "  Rifting plate %s (%d cells, λ=%.3f, r=%.4f) → %d pieces",
            plate.name,
            n_cells,
            lam,
            r,
            n_pieces,
        )

        # Pick n_pieces random seed cells from the plate
        seed_ids = list(
            rng.choice(  # type: ignore[call-overload]
                np.asarray(plate.cell_ids), size=min(n_pieces, n_cells), replace=False
            )
        )
        # BFS from each seed to partition the plate's cells
        new_ids = _partition_cells(
            mesh,
            plate.cell_ids,
            seed_ids,
            rng,
            core_thickness_km=float(
                getattr(config, "plate_core_protection_thickness_km", 0.0) or 0.0
            ),
        )
        # Filter out empty partitions (can happen with edge-positioned seeds)
        new_ids = [g for g in new_ids if g]

        if len(new_ids) < 2:
            continue  # not enough non-empty pieces to split

        # Remove old plate, add new sub-plates
        plates.remove(plate)
        if plate_birth_step is not None:
            plate_birth_step.pop(plate.id, None)
        old_id = plate.id
        added = 0
        assigned_total = 0
        for i, new_id in enumerate(new_ids):
            if not new_id:
                continue  # skip empty partitions
            sub_name = f"{plate.name}_{chr(65 + i)}"
            sub_id = f"{old_id}_{chr(97 + i)}"
            # Perturb Euler pole so fragments have distinct motion.
            # Mild rotation (±10-20°) + ω variation (±15%) gives ~2-5 cm/yr
            # relative motion between adjacent fragments — detectable by the
            # boundary classifier (threshold 0.5 cm/yr) without causing the
            # sub-plates to drift so fast that Voronoi reassigns all their cells.
            perturb_axis = rng.standard_normal(3)
            perturb_axis /= np.linalg.norm(perturb_axis)
            angle_rad = rng.uniform(0.15, 0.35)  # ~10-20°
            parent_axis = np.array([plate.euler_pole.x, plate.euler_pole.y, plate.euler_pole.z])
            new_axis = parent_axis * np.cos(angle_rad) + np.cross(
                perturb_axis, parent_axis
            ) * np.sin(angle_rad)
            new_axis /= np.linalg.norm(new_axis)
            new_pole = EulerPole(
                x=float(new_axis[0]),
                y=float(new_axis[1]),
                z=float(new_axis[2]),
                omega_rad_yr=plate.euler_pole.omega_rad_yr * rng.uniform(0.85, 1.15),
            )
            sub_plate = TectonicPlate(
                id=sub_id,
                name=sub_name,
                type=plate.type,
                cell_ids=new_id,
                euler_pole=new_pole,
                growth_speed_multiplier=plate.growth_speed_multiplier,
            )
            plates.append(sub_plate)
            if plate_birth_step is not None:
                plate_birth_step[sub_id] = step
            for cid in new_id:
                cell_plate_map[cid] = sub_id
            added += 1
            assigned_total += len(new_id)
        # Safety: if total assigned != parent cells, revert the rift
        if assigned_total != n_cells:
            logger.warning(
                "  Rift partition lost cells: %d assigned, %d expected — reverting",
                assigned_total,
                n_cells,
            )
            # Restore parent plate (without the incomplete sub-plates)
            for _ in range(added):
                plates.pop()
            plate.cell_ids = list(plate.cell_ids)  # ensure mutable
            plates.append(plate)
            if plate_birth_step is not None:
                plate_birth_step[plate.id] = -cooldown  # don't try again soon
            for cid in plate.cell_ids:
                cell_plate_map[cid] = plate.id
            continue

    return plates, cell_plate_map


def _partition_cells(
    mesh: SurfaceGrid,
    plate_cells: list[int],
    seeds: list[int],
    rng: np.random.Generator,
    *,
    core_thickness_km: float = 0.0,
) -> list[list[int]]:
    """Partition *plate_cells* into *len(seeds)* groups via recursive plane cuts.

    A rift splits a plate along a roughly straight (small-circle) crack, so rift
    fragments are **convex blocks** — never a C-shape that wraps around a sibling
    fragment.  The previous weighted multi-source Dijkstra produced arbitrary
    non-convex fragments (a large fragment could half-enclose a small one — the
    "半包围" plate-shape artefact, §5.6); partitioning by signed distance to a
    random plane is convexity-preserving.

    Size skew is kept for the power-law plate-size distribution: the plane
    threshold is drawn logistically (so a cut can lop off a small sliver or a
    large block), and the *larger* piece is the one re-cut when more pieces are
    requested — the big plate keeps fragmenting, the small one is left alone.
    """
    n_seeds = len(seeds)
    if n_seeds <= 1:
        return [list(plate_cells)]

    pts = np.array([[mesh.cells[c].x, mesh.cells[c].y, mesh.cells[c].z] for c in plate_cells])

    def cut(idx: np.ndarray, k: int) -> list[np.ndarray]:
        """Split *idx* (indices into ``plate_cells``) into *k* convex fragments."""
        if k <= 1:
            return [idx]
        sub = pts[idx]
        nrm = rng.standard_normal(3)
        nrm /= np.linalg.norm(nrm)
        dots = sub @ nrm
        lo, hi = float(dots.min()), float(dots.max())
        if hi - lo < 1e-12:
            # Degenerate: cells coplanar with the normal — split arbitrarily.
            rng.shuffle(idx)
            half = len(idx) // 2
            return [idx[:half], idx[half:]] if half > 0 else [idx]
        # Logistic threshold ∈ ~(0.12, 0.88) — a sliver or a block, not a bisect.
        frac = float(1.0 / (1.0 + np.exp(-rng.uniform(-2.0, 2.0))))
        t = lo + (hi - lo) * frac
        left = idx[dots <= t]
        right = idx[dots > t]
        if left.size == 0 or right.size == 0:
            t = float(np.median(dots))
            left = idx[dots <= t]
            right = idx[dots > t]
        # Re-cut the larger piece (power-law: big fragments keep breaking up).
        if left.size >= right.size:
            return cut(left, k - 1) + [right]
        return [left] + cut(right, k - 1)

    groups = cut(np.arange(len(plate_cells)), n_seeds)

    if core_thickness_km > 0.0:
        core_local = [
            i
            for i, cid in enumerate(plate_cells)
            if float(getattr(mesh.cells[cid], "crust_thickness_km", 0.0) or 0.0)
            >= core_thickness_km
        ]
        if core_local:
            local_of = {cid: i for i, cid in enumerate(plate_cells)}
            group_of = np.empty(len(plate_cells), dtype=np.int64)
            for gi, group in enumerate(groups):
                group_of[group] = gi
            core_mask = np.zeros(len(plate_cells), dtype=np.bool_)
            core_mask[np.asarray(core_local, dtype=np.int64)] = True
            seen = np.zeros(len(plate_cells), dtype=np.bool_)
            for start in core_local:
                if seen[start]:
                    continue
                stack = [start]
                seen[start] = True
                split_groups: set[int] = set()
                while stack:
                    u = stack.pop()
                    split_groups.add(int(group_of[u]))
                    cid = plate_cells[u]
                    for nb in mesh.cells[cid].neighbors:
                        j = local_of.get(nb)
                        if j is not None and core_mask[j] and not seen[j]:
                            seen[j] = True
                            stack.append(j)
                if len(split_groups) > 1:
                    # A rift cut would slice a thick craton core.  Reject the
                    # whole partition; the caller treats one piece as "no rift".
                    return [list(plate_cells)]

    return [[plate_cells[i] for i in g] for g in groups]


def _cleanup_empty(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    plates: list[TectonicPlate],
    *,
    absorb: bool = False,
    cooldown: int = 5,
    step: int = 0,
    plate_birth_step: dict[str, int] | None = None,
) -> tuple[list[TectonicPlate], dict[int, str]]:
    """Remove plates with 0 cells; optionally absorb very tiny plates into neighbours.

    Threshold: < 0.15% of surface (~0.75 M km² for Earth).  This is half the
    size of the smallest recognised plate (Scotia: ~1.6 M km² = 0.31%).
    """
    if len(plates) <= 2:
        return plates, cell_plate_map

    removed = 0
    absorbed = 0
    tiny_threshold = max(1, int(mesh.num_cells * 0.0015))

    for plate in list(plates):
        if len(plates) <= 2:
            break  # never go below 2 plates
        n_cells = len(plate.cell_ids)
        # Newborn oceanic plates get double cooldown protection
        if plate_birth_step is not None and plate.id.startswith("oceanic"):
            birth = plate_birth_step.get(plate.id, 0)
            if step - birth < cooldown * 2:
                continue
        if n_cells == 0:
            plates.remove(plate)
            removed += 1
            continue

        if not absorb or n_cells >= tiny_threshold:
            continue

        # Absorb tiny plate into a neighbour
        neighbour_counts: dict[str, int] = {}
        for cid in plate.cell_ids:
            for nid in mesh.cells[cid].neighbors:
                npid = cell_plate_map.get(nid, "")
                if npid and npid != plate.id:
                    neighbour_counts[npid] = neighbour_counts.get(npid, 0) + 1
        if neighbour_counts:
            target = max(neighbour_counts, key=lambda k: neighbour_counts[k])
            for cid in plate.cell_ids:
                cell_plate_map[cid] = target
            plates.remove(plate)
            absorbed += 1

    if removed or absorbed:
        logger.debug("  Cleanup: %d empty removed, %d tiny absorbed", removed, absorbed)
    return plates, cell_plate_map


def _rebuild_plate_cells(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    plates: list[TectonicPlate],
    *,
    previous_map: dict[int, str] | None = None,
) -> None:
    """Rebuild each plate's cell list from the current cell→plate map.

    ``previous_map`` lets the caller skip pydantic attribute reads: only cells
    whose owner changed need ``plate_id`` written.
    """
    plate_cells: dict[str, list[int]] = {p.id: [] for p in plates}
    for cid, pid in cell_plate_map.items():
        if pid in plate_cells:
            plate_cells[pid].append(cid)
    cells = mesh.cells
    for p in plates:
        p.cell_ids = sorted(plate_cells.get(p.id, []))
    if previous_map is None:
        for p in plates:
            for cid in p.cell_ids:
                if cells[cid].plate_id != p.id:  # validated assignment is slow; skip no-ops
                    cells[cid].plate_id = p.id
    else:
        get_previous = previous_map.get
        for cid, pid in cell_plate_map.items():
            if get_previous(cid) != pid:
                cells[cid].plate_id = pid


def _assign_distinct_seeds(
    tree: Any,
    centroids: list[np.ndarray],
    k: int = 8,
) -> list[int]:
    """Map each centroid to a DISTINCT nearest cell.

    Duplicate seeds are the root cause of plate loss during re-partitioning:
    when two rotated centroids round to the same cell, one plate claims the
    shared cell and the other gets nothing, then is removed by
    ``_cleanup_empty`` (the artificial 20→6 collapse).  Querying the k nearest
    cells and greedily picking an unused one keeps every plate alive.
    """
    if not centroids:
        return []
    _, idx = tree.query(np.array(centroids), k=k)
    idx = np.atleast_2d(idx)
    used: set[int] = set()
    seeds: list[int] = []
    for i in range(idx.shape[0]):
        chosen = int(idx[i, 0])
        for j in range(idx.shape[1]):
            cand = int(idx[i, j])
            if cand not in used:
                chosen = cand
                break
        used.add(chosen)
        seeds.append(chosen)
    return seeds


def _trench_arc_relaxation(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    plates: list[TectonicPlate],
    radius_km: float,
    strength: float,
    arc_state: dict[tuple[str, str], float],
    locked: dict[int, str] | None = None,
    smooth_rng: np.random.Generator | None = None,
    *,
    adj_offsets: np.ndarray | None = None,
    adj_nbrs: np.ndarray | None = None,
    subduction_polarities: list[SubductionPolarity] | None = None,
    age_myr: float = 0.0,
) -> dict[int, str]:
    """Bend subduction boundaries into small-circle arcs (Frank 1968).

    A subducting slab peels off the surface as a rigid spherical cap; its edge
    (the trench) is the intersection of that cap with the sphere — a SMALL
    CIRCLE.  That geometry is the origin of island-arc curvature (Frank 1968),
    with arc radius correlated to slab dip and convergence rate (Tovish 1978;
    Heuret & Lallemand 2005).  A Voronoi re-partition can NEVER produce it —
    bisectors of point seeds are geodesics/Apollonius arcs — so after each
    resample every convergent oceanic boundary segment is relaxed toward the
    small-circle arc implied by the CURRENT kinematic state:

        convergence rate (Euler poles) → slab dip (Tovish) → sagitta
        sagitta develops gradually (arc_state relaxation) → the arc EMERGES
        over the evolution instead of being authored up front.

    The arc bulges OCEANWARD (into the subducting plate), as real trenches do
    (Japan, Aleutians, Tonga).  Collision (continent–continent) segments are
    left to the orogeny model.
    """
    if strength <= 0.0:
        return cell_plate_map

    locked = locked or {}
    plate_dict = {p.id: p for p in plates}
    new_map = dict(cell_plate_map)

    cell_km = np.sqrt(4.0 * np.pi * radius_km**2 / mesh.num_cells)

    if adj_offsets is None or adj_nbrs is None:
        from .plate_generator import mesh_adjacency_csr

        adj_offsets, adj_nbrs = mesh_adjacency_csr(mesh)
    n_cells = mesh.num_cells
    pid_list = sorted(set(cell_plate_map.values()))
    pid_code = {pid: k for k, pid in enumerate(pid_list)}
    codes = _codes_from_map(n_cells, cell_plate_map, pid_code, assign_new=False)
    row_of = np.repeat(np.arange(n_cells), np.diff(adj_offsets).astype(np.intp, copy=False))

    # ---- boundary cells grouped by plate pair ----------------------------
    # each cell joins the pair formed with its first neighbour of another plate
    # (neighbour order), cells in ascending id order
    differ = np.flatnonzero((codes[adj_nbrs] != codes[row_of]) & (codes[adj_nbrs] >= 0))
    first_rows, first_at = np.unique(row_of[differ], return_index=True)
    pair_cells: dict[tuple[str, str], list[int]] = {}
    for cid, k in zip(first_rows.tolist(), differ[first_at].tolist(), strict=True):
        pid, npid = pid_list[codes[cid]], pid_list[codes[adj_nbrs[k]]]
        key = (pid, npid) if pid < npid else (npid, pid)
        pair_cells.setdefault(key, []).append(cid)

    # Local width of each plate (area / boundary length, in cells).  The arc
    # sagitta is capped by this below: an arc deeper than a quarter of the
    # retreat plate's width would pinch small plates into braided slivers
    # (interweave regression, 2026-08-06).
    area_counts = np.bincount(codes[codes >= 0], minlength=len(pid_list))
    area_cells = {pid: int(area_counts[k]) for k, pid in enumerate(pid_list)}
    boundary_len: dict[str, int] = {}
    for (pa, pb), cells in pair_cells.items():
        boundary_len[pa] = boundary_len.get(pa, 0) + len(cells)
        boundary_len[pb] = boundary_len.get(pb, 0) + len(cells)
    widths = {pid: area_cells.get(pid, 0) / max(1, boundary_len.get(pid, 1)) for pid in area_cells}

    total_flipped = 0
    for (pa, pb), cells in pair_cells.items():
        pla, plb = plate_dict.get(pa), plate_dict.get(pb)
        if pla is None or plb is None:
            continue
        bset = set(cells)
        # Connected segments within this pair's boundary
        while bset:
            start = next(iter(bset))
            seg = [start]
            bset.remove(start)
            q = [start]
            while q:
                u = q.pop()
                for v in mesh.cells[u].neighbors:
                    if v in bset:
                        bset.remove(v)
                        seg.append(v)
                        q.append(v)
            # Long boundaries are often bent (L/Z-shaped); a single chord
            # frame can't carry one arc — split at the corner into straighter
            # sub-segments, each developing its own arc.
            for sub_seg in _split_bent_segment(mesh, seg, depth=0):
                if len(sub_seg) < 12:
                    continue
                total_flipped += _relax_segment(
                    mesh,
                    new_map,
                    sub_seg,
                    pla,
                    plb,
                    radius_km,
                    cell_km,
                    strength,
                    arc_state,
                    locked,
                    widths,
                    adj_offsets=adj_offsets,
                    adj_nbrs=adj_nbrs,
                    subduction_polarities=subduction_polarities,
                    age_myr=age_myr,
                )

    if total_flipped == 0 and smooth_rng is None:
        return new_map

    # Enclave guard: arc flips can sever thin boundary protrusions into
    # flying islands.  Absorb any disconnected fragment < 600 cells into its
    # surrounding majority plate.  Only merges DISCONNECTED fragments of the
    # same plate — standalone microplates (single component) are untouched.
    from collections import deque

    # only plates split into several pieces need the walk below; find them at once
    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import connected_components

    pid_list2 = sorted(set(new_map.values()))
    code2 = {pid: k for k, pid in enumerate(pid_list2)}
    codes2 = _codes_from_map(n_cells, new_map, code2, assign_new=False)
    same = codes2[adj_nbrs] == codes2[row_of]
    graph = csr_matrix(
        (np.ones(int(same.sum()), dtype=np.int8), (row_of[same], adj_nbrs[same])),
        shape=(n_cells, n_cells),
    )
    _, comp_label = connected_components(graph, directed=False)
    pieces = np.zeros(len(pid_list2), dtype=np.int64)
    first_label: dict[int, int] = {}
    for c, lab in zip(codes2.tolist(), comp_label.tolist(), strict=True):
        if first_label.setdefault(c, lab) != lab:
            pieces[c] = 2
    split_plates = {pid_list2[k] for k in np.flatnonzero(pieces > 1).tolist()}

    if not split_plates:
        return new_map
    by_plate: dict[str, list[int]] = {}
    for cid, pid in new_map.items():
        by_plate.setdefault(pid, []).append(cid)
    nb_of = [c.neighbors for c in mesh.cells]
    for pid, cells in by_plate.items():
        if pid not in split_plates:
            continue  # a single piece: nothing to absorb
        cs = set(cells)
        seen: set[int] = set()
        comps: list[list[int]] = []
        for s in cs:
            if s in seen:
                continue
            comp = [s]
            seen.add(s)
            bq = deque([s])
            while bq:
                u = bq.popleft()
                for v in nb_of[u]:
                    if v in cs and v not in seen:
                        seen.add(v)
                        comp.append(v)
                        bq.append(v)
            comps.append(comp)
        if len(comps) < 2:
            continue
        comps.sort(key=len, reverse=True)
        for comp in comps[1:]:
            if len(comp) >= 600:
                continue
            votes: dict[str, int] = {}
            for cid in comp:
                for v in mesh.cells[cid].neighbors:
                    npid = new_map.get(v, "")
                    if npid and npid != pid:
                        votes[npid] = votes.get(npid, 0) + 1
            target = max(votes, key=lambda k: votes[k]) if votes else pid
            for cid in comp:
                new_map[cid] = target

    # Final boundary smoothing (only on the last application): dissolves
    # residual <3-cell braids left by the arc/Voronoi superposition while
    # preserving the wide arcs (majority-vote Laplacian, Cortial 2019 §3).
    if smooth_rng is not None:
        from .plate_generator import _relax_boundaries

        _relax_boundaries(mesh, new_map, 0.12, smooth_rng)
    return new_map


def _ordered_boundary_cells(mesh: SurfaceGrid, seg: list[int]) -> list[int] | None:
    """Return a simple contiguous ordering of a boundary cell set, if possible."""
    from collections import deque

    segset = set(seg)
    endpoints = [cid for cid in seg if sum(nb in segset for nb in mesh.cells[cid].neighbors) == 1]
    if not endpoints:
        return None
    order = [endpoints[0]]
    seen = {order[0]}
    queue = deque(order)
    while queue:
        u = queue.popleft()
        for nb in mesh.cells[u].neighbors:
            if nb in segset and nb not in seen:
                seen.add(nb)
                order.append(nb)
                queue.append(nb)
    return order if len(order) == len(seg) else None


def _split_bent_segment(
    mesh: SurfaceGrid,
    seg: list[int],
    depth: int,
) -> list[list[int]]:
    """Recursively split a boundary segment at its corner cell.

    A segment whose cells deviate from the endpoint chord by more than
    30% of the chord is bent; splitting at the farthest cell yields
    straighter sub-segments that each admit a small-circle arc fit.

    The split is CONTIGUOUS along the boundary polyline (BFS order from one
    endpoint): splitting by chord projection would interleave the arms of
    Z/U-shaped boundaries into both children, giving garbage chord frames
    and scattering arc flips into enclaves (regression of 2026-08-06).
    """
    if len(seg) < 24 or depth >= 2:
        return [seg]
    pts = mesh.cell_xyz[np.asarray(seg, dtype=np.int64)]
    d2 = _pairwise_sq(pts)
    i, j = np.unravel_index(int(np.argmax(d2)), d2.shape)
    e0, e1 = pts[i], pts[j]
    chord = float(np.sqrt(d2[i, j])) + 1e-12
    t3 = (e1 - e0) / chord
    m = (e0 + e1) / 2.0
    m /= np.linalg.norm(m)
    n = np.cross(m, t3)
    nn = np.linalg.norm(n)
    if nn < 1e-9:
        return [seg]
    n /= nn
    perp = (pts - e0) @ n
    k = int(np.argmax(np.abs(perp)))
    if abs(perp[k]) < 0.3 * chord:
        return [seg]

    # Order the polyline contiguously from endpoint seg[i] (BFS within seg).
    from collections import deque

    segset = set(seg)
    order: list[int] = [seg[int(i)]]
    seen = {order[0]}
    q: deque[int] = deque(order)
    while q:
        u = q.popleft()
        for v in mesh.cells[u].neighbors:
            if v in segset and v not in seen:
                seen.add(v)
                order.append(v)
                q.append(v)
    if len(order) != len(seg):
        return [seg]  # fragmented polyline — keep as one, arcs skipped safely
    try:
        idx = order.index(seg[int(k)])
    except ValueError:
        return [seg]
    if idx < 6 or idx > len(order) - 6:
        return [seg]
    a = order[: idx + 1]
    b = order[idx:]
    return _split_bent_segment(mesh, a, depth + 1) + _split_bent_segment(mesh, b, depth + 1)


def _relax_segment(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    seg: list[int],
    pla: TectonicPlate,
    plb: TectonicPlate,
    radius_km: float,
    cell_km: float,
    strength: float,
    arc_state: dict[tuple[str, str], float],
    locked: dict[int, str],
    widths: dict[str, float] | None = None,
    *,
    adj_offsets: np.ndarray | None = None,
    adj_nbrs: np.ndarray | None = None,
    subduction_polarities: list[SubductionPolarity] | None = None,
    age_myr: float = 0.0,
) -> int:
    """Relax one boundary segment toward its kinematic small-circle arc.

    The boundary bulges into the *retreat side*: for oceanic subduction that
    is the subducting plate (trench rollback, Japan/Aleutians); for
    continent–continent collision the orogen arcs convex toward the indenter
    (Himalaya, Alps), approximated by the faster-converging plate.
    """

    # Oceanic fraction per side decides the regime.
    def ocean_frac(pid: str) -> float:
        n = 0
        o = 0
        for cid in seg:
            if cell_map.get(cid) == pid:
                n += 1
                if mesh.cells[cid].crust_type == "oceanic":
                    o += 1
        return o / n if n else 0.0

    fa, fb = ocean_frac(pla.id), ocean_frac(plb.id)
    mid0 = _seg_mid(mesh, seg)
    va = float(np.linalg.norm(_plate_velocity_cm_yr(pla, mid0, radius_km)))
    vb = float(np.linalg.norm(_plate_velocity_cm_yr(plb, mid0, radius_km)))
    from .subduction_polarity import plate_pair, polarity_at_age

    declared = polarity_at_age(subduction_polarities or [], age_myr).get(plate_pair(pla.id, plb.id))
    if declared is not None and max(fa, fb) >= 0.6:
        retreat, other = (pla, plb) if declared.down_going == pla.id else (plb, pla)
    elif abs(fa - fb) > 0.2:
        # One side oceanic → subduction: boundary retreats into the oceanic
        # (subducting) plate.
        retreat, other = (pla, plb) if fa > fb else (plb, pla)
    elif max(fa, fb) >= 0.6:
        # Ocean–ocean: the faster plate subducts.
        retreat, other = (pla, plb) if va > vb else (plb, pla)
    else:
        # Continent–continent collision: orogen bulges toward the indenter
        # (faster plate).  Gentler arcs than trenches.
        retreat, other = (pla, plb) if va > vb else (plb, pla)

    # Endpoints (diameter of the segment) and chord frame
    pts = mesh.cell_xyz[np.asarray(seg, dtype=np.int64)]
    d2 = _pairwise_sq(pts)
    i, j = np.unravel_index(int(np.argmax(d2)), d2.shape)
    e0, e1 = pts[i], pts[j]
    chord = float(np.sqrt(d2[i, j]))
    if chord < 0.15:  # < ~1000 km — too short to carry a meaningful arc
        return 0
    t3 = (e1 - e0) / chord

    side_ret = np.array(
        [
            np.mean([mesh.cells[c].x for c in seg if cell_map.get(c) == retreat.id]),
            np.mean([mesh.cells[c].y for c in seg if cell_map.get(c) == retreat.id]),
            np.mean([mesh.cells[c].z for c in seg if cell_map.get(c) == retreat.id]),
        ]
    )
    side_oth = np.array(
        [
            np.mean([mesh.cells[c].x for c in seg if cell_map.get(c) == other.id]),
            np.mean([mesh.cells[c].y for c in seg if cell_map.get(c) == other.id]),
            np.mean([mesh.cells[c].z for c in seg if cell_map.get(c) == other.id]),
        ]
    )
    # Normal = perpendicular to the chord in the local tangent plane (a side-
    # mean difference can be parallel to the chord on bent segments).  Sign it
    # toward the other (non-retreat) side.
    mid0 = (e0 + e1) / 2.0
    mid0 /= np.linalg.norm(mid0)
    n_so = np.cross(mid0, t3)
    nn = np.linalg.norm(n_so)
    if nn < 1e-9:
        return 0
    n_so /= nn
    if (side_oth - side_ret) @ n_so < 0:
        n_so = -n_so

    # Convergence rate at the midpoint (cm/yr) → slab dip → target sagitta.
    mid = (e0 + e1) / 2.0
    mid /= np.linalg.norm(mid)
    v_ret = _plate_velocity_cm_yr(retreat, mid, radius_km)
    v_oth = _plate_velocity_cm_yr(other, mid, radius_km)
    approach = float((v_ret - v_oth) @ n_so)
    if approach < 0.5:
        return 0  # not convergent (transform/divergent) — no arc forcing
    # Tovish (1978): faster convergence → steeper dip → tighter arc.  The
    # sagitta/chord ratio is Frank-1968 observed ~0.07–0.08 (Aleutians 250 km /
    # 3000 km chord, Japan 150/2000, Kuril 120/1500); the old 0.10–0.30 ratio
    # over-deepened arcs ~3× (up to ~700 km on a 3400 km chord) and flipped far
    # too many cells, interweaving neighbouring divergent boundaries.
    dip_deg = float(np.clip(70.0 - 1.5 * approach, 30.0, 70.0))
    cc = max(fa, fb) < 0.6
    s_target = strength * (0.03 + 0.07 * (dip_deg - 30.0) / 40.0)
    if cc:
        s_target *= 0.7  # collision orogens arc gentler than trenches

    # Develop gradually: the arc grows over successive resamples instead of
    # appearing in one step (emergent in time, not authored).
    key = (retreat.id, other.id)
    cur = arc_state.get(key, 0.0)
    cur += (s_target - cur) * 0.3
    arc_state[key] = cur
    if cur < 0.01:
        return 0
    sag = cur * chord  # radians

    # Cap the arc on NARROW retreat plates (area/boundary ≈ half-strip-width).
    # An arc comparable to the plate width pinches a small plate sandwiched
    # between two larger ones into braided slivers with narrow necks
    # (interweave regression of 2026-08-06): the two flanking arcs bulge
    # toward each other and nearly touch across it.  Wide plates keep their
    # full kinematic arc.
    if widths is not None:
        half_w = widths.get(retreat.id, 1e9)
        if half_w < 12.0:
            cell_ang = float(np.sqrt(4.0 * np.pi / mesh.num_cells))
            sag = min(sag, 0.5 * half_w * cell_ang)
            if sag < 0.01:
                return 0

    # Flip band hugs the ACTUAL boundary (BFS from boundary cells of both
    # sides): on bent sub-segments the chord cuts across the bend interior,
    # and a chord-anchored lens would sever the bend tip into an enclave
    # (regression of 2026-08-06).  Kinks keep their raw corners — realistic.
    sources = set(seg)
    band = _bfs_distance(
        mesh,
        sources,
        1.5 * sag * radius_km,
        cell_km,
        adj_offsets=adj_offsets,
        adj_nbrs=adj_nbrs,
    )

    # each band cell decides from its own position, so the test runs on all at once
    cand = np.array(
        [cid for cid in band if not (locked and cid in locked) and cell_map.get(cid) == retreat.id],
        dtype=np.int64,
    )
    flipped = 0
    if cand.size:
        rel = mesh.cell_xyz[cand] - e0
        t = np.clip((rel @ t3) / chord, 0.0, 1.0)
        h = rel @ n_so  # >0 toward the other side
        h_arc = -4.0 * sag * t * (1.0 - t)  # parabola: 0 at ends, -sag mid
        hit = (h_arc < h) & (h < 0.0) & (t > 0.02) & (t < 0.98)
        for cid in cand[hit].tolist():
            cell_map[cid] = other.id
        flipped = int(hit.sum())
    if flipped:
        logger.info(
            "  Trench arc: %s→%s dip=%.0f° sag=%.0f km, %d cells retreated",
            retreat.id,
            other.id,
            dip_deg,
            sag * radius_km,
            flipped,
        )
    return flipped


def _pairwise_sq(pts: np.ndarray) -> np.ndarray:
    """Squared distances between all rows of an (m, 3) array, summed x, y, z in order."""
    dx = pts[:, None, 0] - pts[None, :, 0]
    dy = pts[:, None, 1] - pts[None, :, 1]
    dz = pts[:, None, 2] - pts[None, :, 2]
    out: np.ndarray = dx * dx + dy * dy + dz * dz
    return out


def _seg_mid(mesh: SurfaceGrid, seg: list[int]) -> np.ndarray:
    v = np.mean(
        [[mesh.cells[c].x, mesh.cells[c].y, mesh.cells[c].z] for c in seg],
        axis=0,
    )
    return np.asarray(v / np.linalg.norm(v))


def _small_plate_mask(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    limit_fraction: float = 0.005,
) -> np.ndarray:
    counts = Counter(cell_map.values())
    limit = max(20, int(round(limit_fraction * mesh.num_cells)))
    small = {pid for pid, count in counts.items() if count < limit}
    return np.array([cell_map.get(i) in small for i in range(mesh.num_cells)], dtype=np.bool_)


def _smooth_partition(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    rounds: int = 4,
    *,
    protected_cells: np.ndarray | None = None,
) -> dict[int, str]:
    """Majority-vote smoothing of the final partition (removes dog-teeth).

    The cell-lattice Voronoi re-partition makes boundaries staircase-zigzag
    (mean turn angle ~76° per cell step vs ~5–15° for real Earth boundaries).
    A cell whose strict neighbour majority belongs to another plate is a
    tooth and is reassigned; four rounds remove 1–2-cell teeth while keeping
    genuine corners and triple junctions (interior cells of a ≥2-cell-wide
    band never reach a strict opposite majority).  Two-hop voting was tried
    and rejected (blocky staircases, metric regressed 38.6° → 46.1°).
    """
    from .plate_generator import mesh_adjacency_csr

    n = mesh.num_cells
    pid_code: dict[str, int] = {}
    # Index by cell id, NOT by the map's insertion order: partitions seeded from
    # a list of plate seeds insert those seed cells first, so `.values()` order
    # does not match cell ids.  Misaligning them scrambles the whole partition.
    codes = np.fromiter(
        (pid_code.setdefault(cell_map[cid], len(pid_code)) for cid in range(n)),
        dtype=np.int64,
        count=n,
    )
    offsets, nbrs = mesh_adjacency_csr(mesh)
    row = np.repeat(np.arange(n), np.diff(offsets).astype(np.intp, copy=False))
    pos = np.arange(nbrs.size) - offsets[row]
    degree = np.diff(offsets)
    n_codes = len(pid_code)
    big = np.iinfo(np.int32).max

    for _ in range(rounds):
        nbr_codes = codes[nbrs]
        valid = nbr_codes >= 0
        votes = np.zeros((n, n_codes), dtype=np.int16)
        np.add.at(votes, (row[valid], nbr_codes[valid]), 1)
        top_n = votes.max(axis=1)
        # Tie-break by the neighbour order, matching Counter.most_common's
        # first-seen rule.
        first = np.full((n, n_codes), big, dtype=np.int32)
        np.minimum.at(first, (row[valid], nbr_codes[valid]), pos[valid].astype(np.int32))
        first[~(votes == top_n[:, None])] = big
        top_code = first.argmin(axis=1)
        change = (top_code != codes) & (2 * top_n.astype(np.int64) > degree)
        if protected_cells is not None:
            change &= ~protected_cells
        if not np.any(change):
            break
        codes[change] = top_code[change]

    if not np.any(
        codes != np.fromiter((pid_code[cell_map[cid]] for cid in range(n)), dtype=np.int64, count=n)
    ):
        return cell_map
    inv = {k: pid for pid, k in pid_code.items()}
    return {cid: inv[int(code)] for cid, code in enumerate(codes.tolist())}


def _shape_boundary_segments(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    plates: list[TectonicPlate],
    radius_km: float,
    *,
    sagitta: float = 0.15,
    arc_length_km: float = 0.0,
    divergent_max_offset_km: float = 0.0,
    rng: np.random.Generator,
    ridge_segment_length_km: float = 120.0,
    ridge_en_echelon_offset_km: float = 60.0,
    wobble_km: float = 150.0,
    wobble_scale_km: float = 900.0,
    bend_km: float = 0.0,
    bend_scale_km: float = 5000.0,
) -> dict[int, str]:
    """Split each boundary into sub-segments and shape each by type.

    Earth's plate boundaries are SEGMENTED, not single uniform curves: a
    convergent boundary is a chain of small-circle arcs, a divergent ridge is a
    chain of straight en-echelon segments stepped by transform faults, a
    transform is a straight fault.  This pass splits each boundary at its bends
    (``_split_bent_segment``), then for each sub-segment bows it (convergent,
    parabola of ``sagitta`` toward the oceanic / faster side), steps it into an
    en-echelon chain (divergent, §3.2) or straightens it (transform, ``sag=0``),
    by flipping the cells of a band around it.  A two-octave, zero-mean wobble
    along the segment adds medium-wavelength bays and headlands, scaled by
    boundary type (ridges most, arcs less, transforms least); cell-scale
    sawteeth are not added.
    """
    cell_km = float(np.sqrt(4.0 * np.pi * radius_km**2 / mesh.num_cells))
    plate_dict = {p.id: p for p in plates}
    plate_cells: dict[str, int] = {}
    for pid in cell_map.values():
        plate_cells[pid] = plate_cells.get(pid, 0) + 1
    # Wobbling both sides of a boundary can split a microplate into fragments
    # that the enclave cleanup then absorbs, eroding the observed plate-area
    # tail.  Boundaries of plates below this share keep a quarter of the
    # amplitude; the large-plate outlines still get the full medium-scale
    # relief.
    small_plate_limit = 0.008 * len(cell_map)
    new_map = dict(cell_map)

    pair_cells: dict[tuple[str, str], list[int]] = {}
    for cid, pid in cell_map.items():
        for nb in mesh.cells[cid].neighbors:
            npid = cell_map.get(nb, "")
            if npid and npid != pid:
                key = (pid, npid) if pid < npid else (npid, pid)
                pair_cells.setdefault(key, []).append(cid)
                break

    bowed = 0
    straightened = 0
    segmented = 0
    pair_n_segments: list[int] = []
    seg_totals: dict[str, int] = {"bow": 0, "en_echelon": 0, "straight": 0}
    for (pa, pb), cells in pair_cells.items():
        pla, plb = plate_dict.get(pa), plate_dict.get(pb)
        if pla is None or plb is None:
            continue
        # Trace one side of the contact.  `pair_cells` contains both cell rows;
        # ordering that thick band interleaves the two sides and turns the
        # "arc" into a zigzag.  The band relocation below still moves cells on
        # both sides, but the path frame comes from a single row.
        cells = [cid for cid in cells if cell_map.get(cid) == pa]
        if not cells:
            continue
        # Microplates are deliberately carved as edge blobs on major margins.
        # A full bow/en-echelon reshaping can shift the contact entirely past
        # the blob and detach it from its major, so microplate pairs keep the
        # carved base shape and receive only a gentle medium-scale wobble to
        # break their remaining straight (polygonal) edges.
        micro_pair = min(plate_cells.get(pa, 0), plate_cells.get(pb, 0)) < small_plate_limit
        n_seg_pair = 0
        bset = set(cells)
        while bset:
            start = next(iter(bset))
            bset.remove(start)
            seg = [start]
            stack = [start]
            while stack:
                u = stack.pop()
                for v in mesh.cells[u].neighbors:
                    if v in bset:
                        bset.remove(v)
                        seg.append(v)
                        stack.append(v)
            raw_segments = _split_bent_segment(mesh, seg, depth=0)
            if arc_length_km > 0.0:
                max_cells = max(8, int(round(arc_length_km / cell_km)))
                # A boundary is one continuous contact, not a chain of
                # independent short arcs.  `_split_bent_segment` breaks at
                # every strong bend; bowing each piece separately gives a
                # chain of tiny arcs and a curvature radius far below Earth's
                # subduction arcs.  Merge all raw pieces back into one ordered
                # path first, then cut it only at the arc-length budget.
                merged_cells: set[int] = set()
                for raw_seg in raw_segments:
                    merged_cells.update(raw_seg)
                merged_order = _ordered_boundary_cells(mesh, list(merged_cells))
                if merged_order is None:
                    merged_order = list(merged_cells)
                split_segments: list[list[int]] = []
                for start in range(0, len(merged_order), max_cells):
                    piece = merged_order[start : start + max_cells]
                    if len(piece) >= 8:
                        split_segments.append(piece)
                raw_segments = split_segments
            for sub_seg in raw_segments:
                if len(sub_seg) < 8:
                    continue
                pts = np.array(
                    [[mesh.cells[c].x, mesh.cells[c].y, mesh.cells[c].z] for c in sub_seg]
                )
                d2 = ((pts[:, None, :] - pts[None, :, :]) ** 2).sum(-1)
                i, j = np.unravel_index(int(np.argmax(d2)), d2.shape)
                start_id, end_id = sub_seg[i], sub_seg[j]
                e0, e1 = pts[i], pts[j]
                chord = float(np.sqrt(d2[i, j]))
                if chord < 0.1:
                    continue
                t3 = (e1 - e0) / chord
                mid = (e0 + e1) / 2.0
                mid /= float(np.linalg.norm(mid))
                n = np.cross(mid, t3)
                nn = float(np.linalg.norm(n))
                if nn < 1e-9:
                    continue
                n /= nn
                pb_cells = [c for c in sub_seg if cell_map.get(c) == pb]
                pa_cells = [c for c in sub_seg if cell_map.get(c) == pa]
                if not pb_cells and pa_cells:
                    # The path is one-sided; fetch the adjacent opposite row
                    # just for the oceanic-fraction / side-mean estimate.
                    pb_cells = list(
                        {
                            nb
                            for cid in pa_cells
                            for nb in mesh.cells[cid].neighbors
                            if cell_map.get(nb) == pb
                        }
                    )
                if not pb_cells or not pa_cells:
                    continue
                side_pb = np.mean(
                    [[mesh.cells[c].x, mesh.cells[c].y, mesh.cells[c].z] for c in pb_cells],
                    axis=0,
                )
                side_pa = np.mean(
                    [[mesh.cells[c].x, mesh.cells[c].y, mesh.cells[c].z] for c in pa_cells],
                    axis=0,
                )
                if (side_pb - side_pa) @ n < 0:
                    n = -n  # now n points toward pb
                # n toward pb → v_n > 0 = pa converging on pb
                va = _plate_velocity_cm_yr(pla, mid, radius_km)
                vb = _plate_velocity_cm_yr(plb, mid, radius_km)
                v_n = float((va - vb) @ n)

                if v_n > 0.5:
                    # convergent → bow toward oceanic / faster side
                    fa = sum(1 for c in pa_cells if mesh.cells[c].crust_type == "oceanic") / len(
                        pa_cells
                    )
                    fb = sum(1 for c in pb_cells if mesh.cells[c].crust_type == "oceanic") / len(
                        pb_cells
                    )
                    if abs(fa - fb) > 0.2:
                        bow_toward_pb = fb > fa
                    else:
                        bow_toward_pb = plb.euler_pole.omega_rad_yr > pla.euler_pole.omega_rad_yr
                    sag = sagitta
                    sign = 1.0 if bow_toward_pb else -1.0
                    mode = "bow"
                elif v_n < -0.5 and chord * radius_km >= 2.0 * ridge_segment_length_km:
                    # divergent → en-echelon segmented ridge (§3.2).  The ridge
                    # is a chain of straight segments stepped by transform
                    # faults: split the chord into ~segment-length chunks and
                    # offset each along the ridge-normal (⊥ spreading) by a
                    # RANDOM WALK (each transform adds a random step), so
                    # consecutive segments step coherently into a staircase
                    # rather than jittering iid.  Re-centred on the kinematic
                    # axis so the ridge does not drift off over a long ridge.
                    mode = "en_echelon"
                    n_chunks = max(2, int(round(chord * radius_km / ridge_segment_length_km)))
                    steps = rng.uniform(
                        -ridge_en_echelon_offset_km,
                        ridge_en_echelon_offset_km,
                        size=n_chunks - 1,
                    )
                    offsets = np.concatenate(([0.0], np.cumsum(steps)))
                    offsets -= offsets.mean()
                    if divergent_max_offset_km > 0.0:
                        cap = float(divergent_max_offset_km)
                        offsets = np.clip(offsets, -cap, cap)
                    offsets /= radius_km  # radians, to compare with h
                else:
                    # transform / short ridge → straighten (sag = 0)
                    mode = "straight"
                    sag = 0.0
                    sign = 1.0
                if micro_pair:
                    # Keep the carved base shape; the wobble below supplies all
                    # of the microplate's medium-scale relief.
                    mode = "straight"
                    sag = 0.0
                    sign = 1.0

                n_sub = n_chunks if mode == "en_echelon" else 1
                n_seg_pair += n_sub
                seg_totals[mode] += n_sub

                # Medium-scale wobble: two full cycles-plus sine components
                # along the segment.  Integer cycle counts give zero mean, so
                # the displacement moves the boundary without changing either
                # plate's area.  Ridges are the most jagged on Earth, arcs much
                # less, transforms nearly straight.
                chord_km = chord * radius_km
                if micro_pair:
                    # Microplates need shorter wavelengths and a slightly
                    # stronger relative amplitude; their boundaries are short,
                    # so a 1,200 km wave would barely bend them.
                    type_factor = 0.6
                    wave_scale = max(150.0, wobble_scale_km)
                    length_scale = max(0.35, min(1.0, chord_km / 1000.0))
                else:
                    # Convergent arcs should read as broad, low-frequency
                    # bows; most of their character comes from `sagitta`, not
                    # from medium-wave wobble.  Transform faults stay nearly
                    # straight.  Ridges keep the strongest segmentation.
                    type_factor = {"bow": 0.05, "en_echelon": 1.0, "straight": 0.10}[mode]
                    wave_scale = max(150.0, wobble_scale_km)
                    length_scale = min(1.0, max(0.25, chord_km / 1500.0))
                wobble_amp = type_factor * max(0.0, wobble_km) * length_scale / radius_km
                cycles_lo = max(1, int(round(chord_km / wave_scale)))
                cycles_hi = max(2, int(round(chord_km / max(150.0, wave_scale * 0.5))))
                phase_lo = float(rng.uniform(0.0, 2.0 * np.pi))
                phase_hi = float(rng.uniform(0.0, 2.0 * np.pi))
                # Very-low-frequency bend: one or two cycles along the whole
                # segment, so the margin's strike changes direction (the
                # mid-Atlantic Ridge's large step), not just ripples.
                bend_amp = 0.0
                cycles_bend = 0
                phase_bend = 0.0
                if not micro_pair and bend_km > 0.0:
                    bend_factor = {"bow": 0.05, "en_echelon": 1.0, "straight": 0.10}[mode]
                    bend_amp = bend_factor * max(0.0, bend_km) * length_scale / radius_km
                    cycles_bend = max(1, int(round(chord_km / max(500.0, float(bend_scale_km)))))
                    phase_bend = float(rng.uniform(0.0, 2.0 * np.pi))
                base_mean = sign * (2.0 / 3.0) * sag * chord if mode == "bow" else 0.0
                max_offset_km = (
                    float(np.max(np.abs(offsets))) * radius_km if mode == "en_echelon" else 0.0
                )
                band_km = max(
                    abs(base_mean) * radius_km + 2.0 * wobble_amp * radius_km,
                    max_offset_km + 2.0 * wobble_amp * radius_km,
                    (abs(bend_amp) + wobble_amp) * radius_km + 1.5 * cell_km,
                    1.5 * cell_km,
                )
                band = _bfs_distance(mesh, set(sub_seg), band_km + 1.5 * cell_km, cell_km)
                for cid in band:
                    if cell_map.get(cid) not in (pa, pb):
                        continue
                    if cid in (start_id, end_id):
                        t = 0.0 if cid == start_id else 1.0
                        h = 0.0
                    else:
                        cell = mesh.cells[cid]
                        rel = np.array([cell.x, cell.y, cell.z]) - e0
                        t = float(np.clip((rel @ t3) / chord, 0.0, 1.0))
                        h = float(rel @ n)
                    wobble = wobble_amp * (
                        0.65 * np.sin(2.0 * np.pi * cycles_lo * t + phase_lo)
                        + 0.35 * np.sin(2.0 * np.pi * cycles_hi * t + phase_hi)
                    )
                    if cycles_bend > 0:
                        wobble += bend_amp * np.sin(2.0 * np.pi * cycles_bend * t + phase_bend)
                    if mode == "bow":
                        h_shape = sign * 4.0 * sag * chord * t * (1.0 - t) - base_mean + wobble
                    elif mode == "en_echelon":
                        k = min(int(t * n_chunks), n_chunks - 1)
                        h_shape = offsets[k] + wobble
                    else:
                        h_shape = wobble
                    want_pb = h > h_shape
                    if want_pb != (cell_map.get(cid) == pb):
                        new_map[cid] = pb if want_pb else pa
                        if mode == "bow":
                            bowed += 1
                        elif mode == "en_echelon":
                            segmented += 1
                        else:
                            straightened += 1
            pair_n_segments.append(n_seg_pair)
    if bowed or straightened or segmented:
        logger.info(
            "  Boundary shaping: %d bowed, %d en-echelon, %d straightened",
            bowed,
            segmented,
            straightened,
        )
    if pair_n_segments:
        arr = np.array(pair_n_segments, dtype=float)
        logger.info(
            "  Boundary segments: %d pairs, per-pair mean %.1f median %.0f max %d "
            "(bow %d, en-echelon %d, straight %d)",
            len(arr),
            float(arr.mean()),
            float(np.median(arr)),
            int(arr.max()),
            seg_totals["bow"],
            seg_totals["en_echelon"],
            seg_totals["straight"],
        )
    return new_map


def _merge_plate_enclaves(mesh: SurfaceGrid, cell_map: dict[int, str]) -> dict[int, str]:
    """Reassign disconnected plate enclaves to the surrounding plate.

    The final boundary warp re-partitions from centroids and can carve
    single-cell exclaves ("dog-teeth"); rifting children (``plate_xxx_b``)
    may also leave enclaves; the boundary-shaping steps (trench arc /
    transform straighten / smooth) can sever a thin protrusion into a small
    enclave (2026-09: plate_014 +113 cells, plate_012_a +29 cells).  Connected
    components below the *surface* threshold ``max(50, 0.3% of the mesh)``
    (~600 cells at 200k, the smallest recognised plate — Scotia ≈ 0.31%) are
    merged into the neighbour-majority plate, restoring single-connectivity
    without moving the large-scale partition.  A plate must be one connected
    region; any non-largest component below this size is a fragment too small
    to be a tectonic plate, so it is absorbed by its surroundings.
    """
    from collections import Counter, deque

    by_plate: dict[str, list[int]] = {}
    for cid, pid in cell_map.items():
        by_plate.setdefault(pid, []).append(cid)

    merged = 0
    new_map = dict(cell_map)
    for pid, cids in by_plate.items():
        cellset = set(cids)
        seen: set[int] = set()
        comps: list[list[int]] = []
        for s in cids:
            if s in seen:
                continue
            comp = [s]
            seen.add(s)
            q: deque[int] = deque([s])
            while q:
                u = q.popleft()
                for v in mesh.cells[u].neighbors:
                    if v in cellset and v not in seen:
                        seen.add(v)
                        comp.append(v)
                        q.append(v)
            comps.append(comp)
        if len(comps) < 2:
            continue
        comps.sort(key=len, reverse=True)
        min_keep = max(50, int(0.003 * mesh.num_cells))
        for comp in comps[1:]:
            if len(comp) >= min_keep:
                continue
            votes: Counter[str] = Counter()
            for u in comp:
                for v in mesh.cells[u].neighbors:
                    p2 = new_map.get(v)
                    if p2 is not None and p2 != pid:
                        votes[p2] += 1
            target = votes.most_common(1)[0][0] if votes else pid
            for u in comp:
                new_map[u] = target
            merged += 1
    if merged:
        logger.info("  Enclave merge: %d disconnected fragments absorbed", merged)
    return new_map


def _merge_enclosed_plates(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    *,
    enclosure_deg: float = 240.0,
    max_size_frac: float = 0.02,
) -> tuple[dict[int, str], set[str]]:
    """Absorb plates that a single neighbour nearly fully encloses ("holes").

    Real plates are roughly convex Voronoi cells (``plate_tectonics.md``: the
    graph Voronoi is convex, so plates never enclose each other).  Tectonic
    evolution — rifting small fragments then re-partitioning from centroids —
    can pinch one plate into a concave pocket so a single neighbour wraps around
    it on almost every side (the "半包围" plate-shape artefact, §5.6).  Such a
    plate is topologically a *hole* in its neighbour, not a tectonic plate, and
    is absorbed into the enclosing plate.

    A plate *A* is absorbed when the boundary cells shared with a single
    neighbour *B* span more than ``enclosure_deg`` of azimuth around A's
    centroid (B wraps around >75% of A's horizon) **and** A is small (<
    ``max_size_frac`` of the surface) — a large plate legitimately ringed by
    several neighbours is never a hole.

    Returns ``(new_map, removed_ids)``.
    """
    n = mesh.num_cells
    by_plate: dict[str, list[int]] = {}
    for cid, pid in cell_map.items():
        by_plate.setdefault(pid, []).append(cid)

    xyz = np.array([[c.x, c.y, c.z] for c in mesh.cells])
    max_cells = max_size_frac * n

    new_map = dict(cell_map)
    removed: set[str] = set()

    for a_pid, a_cells in by_plate.items():
        if len(a_cells) > max_cells:
            continue
        ca = xyz[a_cells].mean(axis=0)
        norm = float(np.linalg.norm(ca))
        if norm < 1e-12:
            continue
        ca /= norm
        e1 = np.array([-ca[1], ca[0], 0.0])
        if np.linalg.norm(e1) < 1e-9:
            e1 = np.array([0.0, 0.0, 1.0])
        e1 /= np.linalg.norm(e1)
        e2 = np.cross(ca, e1)

        # Boundary cells of A grouped by neighbouring plate.  Read the LATEST
        # map (not the snapshot) so a neighbour already absorbed into a third
        # plate this pass is resolved to that plate (avoids orphaning A's cells).
        nb_angs: dict[str, list[float]] = {}
        for cid in a_cells:
            for nid in mesh.cells[cid].neighbors:
                npid = new_map.get(nid, "")
                if npid and npid != a_pid:
                    v = xyz[cid] - ca
                    nb_angs.setdefault(npid, []).append(float(np.arctan2(v @ e2, v @ e1)))

        ranked: list[tuple[float, str]] = []
        for b_pid, angs in nb_angs.items():
            if len(angs) < 2:
                continue
            s = np.sort(np.asarray(angs))
            gaps = np.diff(np.concatenate([s, s[:1] + 2.0 * np.pi]))
            span = float(2.0 * np.pi - gaps.max())
            ranked.append((span, b_pid))
        ranked.sort(reverse=True)
        if not ranked:
            continue
        best_span, best_pid = ranked[0]
        second_span = ranked[1][0] if len(ranked) > 1 else 0.0
        # A microplate deliberately placed on a major margin has the major on
        # one side and the adjacent plate on the other, so the second contact
        # spans a large azimuth too.  Only a true hole — one neighbour
        # wrapping nearly all the way around with no substantial second
        # contact — is absorbed.
        if best_span > np.radians(enclosure_deg) and second_span < np.radians(90.0):
            for cid in a_cells:
                new_map[cid] = best_pid
            removed.add(a_pid)
            logger.info(
                "  Enclosed plate %s (%d cells, %.0f° span) absorbed into %s",
                a_pid,
                len(a_cells),
                np.degrees(best_span),
                best_pid,
            )

    return new_map, removed


def _boundary_edge_type(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    plate_dict: dict[str, TectonicPlate],
    centroids: dict[str, np.ndarray],
    cid: int,
    nb: int,
    radius_km: float,
) -> str:
    """Classify one cross-plate edge by relative plate motion.

    Returns ``"convergent"`` when the two plates approach across the edge,
    ``"divergent"`` when they separate, and ``"transform"`` otherwise.  This
    mirrors the classification in ``_shape_boundary_segments`` so the two
    passes agree on which margins are ridges, arcs and faults.
    """
    pid_a = cell_map.get(cid, "")
    pid_b = cell_map.get(nb, "")
    pa = plate_dict.get(pid_a)
    pb = plate_dict.get(pid_b)
    ca = centroids.get(pid_a)
    cb = centroids.get(pid_b)
    if pa is None or pb is None or ca is None or cb is None:
        return "transform"
    a = np.array([mesh.cells[cid].x, mesh.cells[cid].y, mesh.cells[cid].z], dtype=np.float64)
    b = np.array([mesh.cells[nb].x, mesh.cells[nb].y, mesh.cells[nb].z], dtype=np.float64)
    norm_a = float(np.linalg.norm(a)) or 1.0
    norm_b = float(np.linalg.norm(b)) or 1.0
    a /= norm_a
    b /= norm_b
    mid = a + b
    norm_mid = float(np.linalg.norm(mid))
    if norm_mid < 1e-9:
        return "transform"
    mid /= norm_mid
    tangent = b - a
    tangent -= mid * float(np.dot(mid, tangent))
    norm_t = float(np.linalg.norm(tangent))
    if norm_t < 1e-9:
        return "transform"
    tangent /= norm_t
    normal = np.cross(mid, tangent)
    normal /= float(np.linalg.norm(normal)) or 1.0
    if float(np.dot(normal, cb - ca)) < 0.0:
        normal = -normal
    va = _plate_velocity_cm_yr(pa, mid, radius_km)
    vb = _plate_velocity_cm_yr(pb, mid, radius_km)
    v_n = float(np.dot(va - vb, normal))
    if v_n > 0.5:
        return "convergent"
    if v_n < -0.5:
        return "divergent"
    return "transform"


def _roughen_boundaries(
    mesh: SurfaceGrid,
    cell_map: dict[int, str],
    config: TerrainPipelineConfig,
    plates: list[TectonicPlate] | None = None,
) -> int:
    """Crenulate boundaries by swapping adjacent cells across the boundary.

    A multi-phase fBm field acts as a normal-displacement field: an A-cell
    whose noise exceeds its B-neighbour's by more than ``threshold`` swaps with
    that neighbour.  Swapping (rather than flipping one cell) conserves each
    plate's area and creates bays and headlands without leaving exclaves or
    isolated slivers.  Passes cycle through the configured wavelength ladder.
    ``roster_boundary_roughness_types`` restricts the swaps to the kinematic
    boundary types that are actually jagged on Earth (ridge–transform
    staircases); subduction arcs and transform faults keep their shaped
    geometry.  Returns the number of swaps.
    """
    threshold = float(config.roster_boundary_roughness)
    passes = max(0, int(config.roster_boundary_swap_passes))
    if threshold <= 0.0 or passes <= 0:
        return 0
    from .noise_kernels import fbm_on_points

    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)
    fallback_km = max(1.0, float(config.roster_boundary_roughness_scale_km))
    scales_km = [
        max(1.0, float(v)) for v in (config.roster_boundary_roughness_scales_km or [fallback_km])
    ]
    n = mesh.num_cells
    allowed_types = {str(t).lower() for t in (config.roster_boundary_roughness_types or [])}
    plate_dict: dict[str, TectonicPlate] | None = None
    centroids: dict[str, np.ndarray] = {}
    if allowed_types and plates:
        sums: dict[str, np.ndarray] = {}
        for cid, pid in cell_map.items():
            acc = sums.get(pid)
            if acc is None:
                sums[pid] = xyz[cid].copy()
            else:
                acc += xyz[cid]
        centroids = {pid: sums[pid] / (float(np.linalg.norm(sums[pid])) or 1.0) for pid in sums}
        plate_dict = {p.id: p for p in plates}
        logger.info("  Boundary roughening restricted to %s", sorted(allowed_types))
    swaps = 0
    for pass_index in range(passes):
        scale_km = scales_km[pass_index % len(scales_km)]
        base_freq = 2.0 * np.pi * float(config.radius_km) / scale_km
        noise = fbm_on_points(
            xyz[:, 0],
            xyz[:, 1],
            xyz[:, 2],
            config.seed + 5150 + pass_index * 101,
            octaves=2,
            lacunarity=2.0,
            persistence=0.5,
            base_freq=base_freq,
        )
        visited: set[int] = set()
        for cid in range(n):
            if cid in visited:
                continue
            pid = cell_map[cid]
            for nb in mesh.cells[cid].neighbors:
                if not (0 <= nb < n) or nb in visited:
                    continue
                other = cell_map.get(nb)
                if other is None or other == pid:
                    continue
                if noise[cid] - noise[nb] <= threshold:
                    continue
                if plate_dict is not None:
                    kind = _boundary_edge_type(
                        mesh, cell_map, plate_dict, centroids, cid, nb, float(config.radius_km)
                    )
                    if kind not in allowed_types:
                        continue
                cell_map[cid] = other
                cell_map[nb] = pid
                visited.add(cid)
                visited.add(nb)
                swaps += 1
                break
    if swaps:
        logger.info("  Boundary swaps: %d cells exchanged", swaps)
    return swaps


def warp_boundaries(
    mesh: SurfaceGrid,
    cell_plate_map: dict[int, str],
    config: TerrainPipelineConfig,
    plate_weights: dict[str, float] | None = None,
    coast_cost: np.ndarray | None = None,
    locked_cells: dict[int, str] | None = None,
) -> dict[int, str]:
    """Re-partition as a noise-warped Voronoi of the current plate positions.

    Cortial et al. (2019) §3 "geodetic distance + noise warp".  Applied once to
    the FINAL partition (after tectonics) so straight geodesic boundaries become
    irregular, arc-like — making island arcs / mountain belts curve and segment
    instead of running unnaturally long and straight.  Plate shapes are preserved
    (the partition is still the Voronoi of the same plate centroids); only the
    boundaries are warped.

    ``plate_weights`` (plate id → persistent size weight) carries the size
    skew into the warp: without it this final re-partition would be an
    unweighted Voronoi and partially re-uniformise the plate areas that the
    weighted tectonic resamples preserved.
    """
    from .plate_generator import build_cell_cost, voronoi_partition_warped

    cell_xyz = np.array([[c.x, c.y, c.z] for c in mesh.cells], dtype=np.float64)
    cell_xyz /= np.maximum(np.linalg.norm(cell_xyz, axis=1, keepdims=True), 1e-12)

    present = sorted(set(cell_plate_map.values()))
    plate_ids: list[str] = []
    areas: list[int] = []
    seeds: list[int] = []
    for pid in present:
        cids = [cid for cid, p in cell_plate_map.items() if p == pid]
        if not cids:
            continue
        ids = np.asarray(cids, dtype=np.int64)
        ctr = cell_xyz[ids].mean(axis=0)
        norm = float(np.linalg.norm(ctr)) or 1.0
        ctr /= norm
        # The seed must lie INSIDE its own plate.  A plate can be severed into
        # disconnected pieces by boundary shaping, in which case the mean
        # centroid falls inside a neighbour; picking the nearest cell of the
        # plate itself (not the nearest mesh cell) keeps every seed distinct and
        # prevents two plates from sharing one seed and collapsing into one.
        seeds.append(int(cids[int(np.argmax(cell_xyz[ids] @ ctr))]))
        plate_ids.append(pid)
        areas.append(len(cids))
    cost = build_cell_cost(
        mesh,
        config.seed + 7777,
        config.boundary_warp,
        detail_amplitude=config.boundary_warp_detail,
        detail_freq_ratio=config.boundary_warp_detail_freq,
    )
    if coast_cost is not None:
        # Coast attraction + noise warp: both are ≥1 multipliers, so the coast
        # band stays high-cost (attracting boundaries) while the noise still
        # bends them into arcs (§5 方案 2).
        cost = cost * coast_cost
    speed = (
        _plate_speeds(
            plate_ids,
            plate_weights,
            areas,
            exponent=config.plate_weight_exponent,
        )
        if plate_weights is not None
        else None
    )
    warped = voronoi_partition_warped(
        mesh, seeds, plate_ids, cost, plate_speed=speed, locked=locked_cells
    )
    logger.info("  Boundary warp: %d plates, amplitude=%.2f", len(plate_ids), config.boundary_warp)
    return warped
