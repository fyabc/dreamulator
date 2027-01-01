"""Directed mountain cross sections sourced by finite material contacts."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree
from scipy.special import ndtr

from .grid_columns import cell_column
from .orogen_contract import (
    _RUN_TRANSFER_KM,
    DEFAULT_BREAKOFF_MY,
    DEFAULT_UPPER_PLATE_RATIO,
    MARGIN_CONSUMED_KM,
    MAX_POST_COLLISION_CONVERGENCE_KM,
)
from .orogen_profile import (
    _AIRY_THICKENING_PER_ELEVATION,
    _ALONG_STRIKE_KM,
    _PRO_SLOPE_DEG,
    _REFERENCE_CRUST_KM,
    _RETRO_SLOPE_DEG,
    andean_cap_m,
    collision_cap_m,
)
from .plate_transport import _unit
from .tectonic_contacts import ContactKind
from .trench_flexure import forearc_coordinates

if TYPE_CHECKING:
    from .models import SurfaceGrid
    from .orogen_contract import OrogenContract
    from .pipeline_types import TerrainPipelineConfig
    from .tectonic_contacts import ContactRegister


@dataclass(frozen=True)
class MountainSources:
    first: np.ndarray
    stop: np.ndarray
    centre: np.ndarray
    normal: np.ndarray
    length_km: np.ndarray
    collision: np.ndarray
    upper: np.ndarray
    lower: np.ndarray
    retained_km: np.ndarray
    escape: np.ndarray
    toe_km: np.ndarray
    cap_m: np.ndarray
    peak_m: np.ndarray
    front_km: np.ndarray
    plateau_km: np.ndarray
    rear_km: np.ndarray
    angular_spread: np.ndarray

    @property
    def extent_km(self) -> np.ndarray:
        return np.asarray(self.toe_km + self.front_km + self.plateau_km + self.rear_km)

    def reach_km(self, row: int, distance_km: float) -> float:
        sigma = np.hypot(_REFERENCE_CRUST_KM, distance_km * self.angular_spread[row])
        return float(self.length_km[row] / 2 + 4 * sigma)


def _angular_spread(
    centres: np.ndarray,
    normals: np.ndarray,
    length: np.ndarray,
    size: np.ndarray,
    lower: np.ndarray,
    upper: np.ndarray,
    radius: float,
) -> np.ndarray:
    """Use the RMS lateral displacement of adjacent section normals on the same pair.

    Parallel transport removes apparent rotation due to the curved reference sphere.
    The finite-length Gaussian is a moment approximation, not a second load source.
    """
    spread = np.zeros(len(centres))
    tree = cKDTree(centres)
    for row in np.flatnonzero(size > 0):
        near = np.asarray(tree.query_ball_point(centres[row], size[row] / radius), dtype=int)
        near = near[(lower[near] == lower[row]) & (upper[near] == upper[row])]
        relative = normals[near] @ centres[row] / (1 + centres[near] @ centres[row])
        moved = normals[near] - relative[:, None] * (centres[near] + centres[row])
        sine = moved @ np.cross(normals[row], centres[row])
        spread[row] = np.sqrt(np.average(sine**2, weights=length[near]))
    return spread


def _histories(
    mesh: SurfaceGrid,
    contract: OrogenContract,
    config: TerrainPipelineConfig,
    centres: np.ndarray,
    upper: np.ndarray,
    lower: np.ndarray,
    collision: np.ndarray,
    rate: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """Use local normal motion, transferring escape and authored history within each pair."""
    duration = np.full(len(rate), float(config.initial_boundary_age_my))
    breakoff = np.full(len(rate), DEFAULT_BREAKOFF_MY)
    ratio = np.full(len(rate), DEFAULT_UPPER_PLATE_RATIO)
    escape = np.zeros(len(rate))
    prior = np.zeros(len(rate))
    best = np.full(len(rate), _RUN_TRANSFER_KM / config.radius_km)
    sites = mesh.cell_xyz
    for segment in contract.segments:
        pair = {segment.retro_plate, segment.pro_plate}
        selected = np.flatnonzero(collision == (segment.kind == "collision"))
        index = np.array(
            [
                row
                for row in selected
                if {f"plate_{upper[row]:03d}", f"plate_{lower[row]:03d}"} == pair
            ],
            dtype=int,
        )
        if not len(index) or not segment.cell_ids:
            continue
        ids = np.asarray(segment.cell_ids)
        distance, nearest = cKDTree(sites[ids]).query(centres[index])
        valid = distance < best[index]
        rows = index[valid]
        best[rows] = distance[valid]
        cells = ids[nearest[valid]]
        escape[rows] = [contract.escape.get(int(cell), 0.0) for cell in cells]
        prior[rows] = [
            segment.cell_pre_collision_km.get(int(cell), segment.pre_collision_km) for cell in cells
        ]
        ratio[rows] = segment.upper_plate_ratio
        breakoff[rows] = segment.breakoff_my
        duration[rows] = (
            segment.onset_age_myr
            if segment.sources.get("onset_age_myr") == "author"
            else config.initial_boundary_age_my
        )
    convergence = 10 * rate * duration
    locked = np.minimum(convergence, MAX_POST_COLLISION_CONVERGENCE_KM)
    entering = np.maximum(0, locked - MARGIN_CONSUMED_KM - 10 * rate * breakoff)
    retained = np.where(collision, entering * (1 - escape) + ratio * prior, ratio * convergence)
    return retained, escape


_FLANK_RANKS = np.array([0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95])
_FLANK_DEG = np.array(
    [
        [
            0.150125192842196,
            0.17497479769203497,
            0.29670301875765065,
            0.7737581525732211,
            1.502269675698862,
            2.054673561529672,
            2.390950658946628,
        ],
        [
            0.298589127941868,
            0.3748341561950608,
            0.665895389977747,
            1.2902868405146195,
            1.9066561395340351,
            2.4119763616852516,
            2.9012073739246427,
        ],
        [
            0.4498472495786208,
            0.5116970716039969,
            0.8543440200117408,
            1.575104120789149,
            2.13334886395293,
            2.5166219530861023,
            3.0501106990333664,
        ],
    ]
)


def _flank_slopes(
    centre: np.ndarray,
    length: np.ndarray,
    groups: np.ndarray,
    peak_km: np.ndarray,
    config: TerrainPipelineConfig,
) -> np.ndarray:
    """Sample correlated wing angles from calibrated 1, 2 and 3 km relief profiles."""
    rng = np.random.default_rng([int(config.seed), 36004])
    signals = rng.standard_normal((len(centre), 2))
    correlated = np.empty_like(signals)
    for pair in np.unique(groups, axis=0):
        rows = np.flatnonzero(np.all(groups == pair, axis=1))
        coords = centre[rows]
        for start in range(0, len(rows), 256):
            block = rows[start : start + 256]
            distance = (
                np.linalg.norm(centre[block, None] - coords[None, :], axis=2) * config.radius_km
            )
            weights = np.exp(-0.5 * (distance / _ALONG_STRIKE_KM) ** 2)
            weights *= np.sqrt(length[rows])
            correlated[block] = (
                weights @ signals[rows] / np.linalg.norm(weights, axis=1, keepdims=True)
            )
    ranks = ndtr(correlated)
    low, middle, high = [np.interp(ranks, _FLANK_RANKS, angles) for angles in _FLANK_DEG]
    scale = np.clip(peak_km - 1, 0, 2)[:, None]
    angle = low + (middle - low) * np.minimum(scale, 1) + (high - middle) * np.maximum(scale - 1, 0)
    return np.asarray(np.tan(np.radians(angle)).T)


def _distributed_section(
    retained: np.ndarray, collision: np.ndarray, limit: np.ndarray, slopes: np.ndarray | None = None
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Share collision strain with the hinterland at fixed Airy cross-sectional area."""
    front, rear = (
        np.tan(np.radians([_PRO_SLOPE_DEG, _RETRO_SLOPE_DEG])) if slopes is None else slopes
    )
    half = 0.5 / front + 0.5 / rear
    area = retained * _REFERENCE_CRUST_KM / _AIRY_THICKENING_PER_ELEVATION
    peak = np.minimum(np.sqrt(area / half), limit)
    plateau = np.divide(
        np.maximum(0, area - peak**2 * half), limit, out=np.zeros_like(area), where=limit > 0
    )
    width = 2 * (half * peak + plateau)
    strain = np.divide(retained, width, out=np.zeros_like(area), where=collision & (width > 0))
    scale = np.sqrt(1 + strain / (2 * rear * half))
    peak /= scale
    back = peak * (1 + strain) / rear
    plateau *= scale
    if slopes is not None:
        plateau += (back - peak / rear) / 2
        back = peak / rear
    return peak, peak / front, plateau, back


def mountain_sources(
    mesh: SurfaceGrid,
    contacts: ContactRegister,
    contract: OrogenContract,
    config: TerrainPipelineConfig,
    substrate_m: np.ndarray,
) -> MountainSources:
    """Partition at every kind, plate-edge or polarity change, without a CVT eligibility gate."""
    for value in (config.orogen_relief_strength, config.orogen_relief_localization):
        if type(value) not in (float, int) or not 0 <= value <= 1:
            raise ValueError("Orogen strength and localization must be numbers from 0 to 1")
    rows = np.flatnonzero(contacts.kind <= ContactKind.CONTINENTAL_ARC)
    breaks = (np.diff(rows) != 1) | (np.diff(contacts.parent_edge[rows]) != 0)
    breaks |= np.diff(contacts.upper_side[rows]) != 0
    breaks |= np.diff(contacts.kind[rows]) != 0
    starts = np.flatnonzero(np.r_[True, breaks])[: len(rows)]
    first = rows[starts]
    stop = rows[np.r_[starts[1:], len(rows)][: len(starts)] - 1] + 1
    centre = _unit(contacts.arcs_xyz[first, 0] + contacts.arcs_xyz[stop - 1, 1])
    side = contacts.upper_side[first]
    normal = contacts.toward_second_xyz[first] * (2 * side[:, None] - 1)
    sides = contacts.sides
    upper, lower = sides[first, side], sides[first, 1 - side]
    collision = contacts.kind[first] == ContactKind.COLLISION
    lengths = contacts.length_km[rows]
    length = np.add.reduceat(lengths, starts)
    rate = np.add.reduceat(lengths * contacts.closing_cm_yr[rows], starts) / length
    retained, escape = _histories(mesh, contract, config, centre, upper, lower, collision, rate)
    toe = np.zeros_like(length)
    ocean = cell_column(mesh.cells, "crust_type", object) == "oceanic"
    plates = cell_column(mesh.cells, "plate_id", object)
    sites = mesh.cell_xyz
    for code in np.unique(lower[~collision]):
        index = np.flatnonzero((lower == code) & ~collision)
        cells = np.flatnonzero(ocean & (plates == f"plate_{code:03d}"))
        if len(cells):
            nearest = cKDTree(sites[cells]).query(centre[index])[1]
            bottom = substrate_m[cells[nearest]]
            toe[index] = -forearc_coordinates(bottom, np.zeros_like(bottom))[1]
        else:
            toe[index] = config.island_arc_center_offset_km
    cap = np.where(
        collision, collision_cap_m(config.gravity_m_s2), andean_cap_m(config.gravity_m_s2)
    )
    limit = np.maximum(0, cap - config.continental_elevation_m) / 1000
    reference = _distributed_section(retained, collision, limit)[0]
    groups = np.column_stack((lower, upper, collision))
    slopes = _flank_slopes(centre, length, groups, reference, config)
    peak, front, plateau, rear = _distributed_section(retained, collision, limit, slopes)
    toe[collision] = -front[collision]
    spread = _angular_spread(centre, normal, length, rear, lower, upper, config.radius_km)
    return MountainSources(
        first,
        stop,
        centre,
        normal,
        length,
        collision,
        upper,
        lower,
        retained,
        escape,
        toe,
        cap,
        peak * 1000,
        front,
        plateau,
        rear,
        spread,
    )


def section_load(
    sources: MountainSources,
    row: int,
    points: np.ndarray,
    radius_km: float,
    *,
    strip: tuple[float, float] | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Integrate a finite section with lateral transport through a bend."""
    centre, normal = sources.centre[row], sources.normal[row]
    tangent = np.cross(normal, centre)
    across = radius_km * np.arcsin(np.clip(points @ normal, -1, 1))
    end = sources.extent_km[row]
    valid = (across > sources.toe_km[row]) & (across < end)
    if strip is not None:
        valid &= (across >= strip[0]) & (across < strip[1])
    selected = np.flatnonzero(valid)
    inside = points[selected]
    along = radius_km * np.arctan2(inside @ tangent, inside @ centre)
    width = np.hypot(_REFERENCE_CRUST_KM, across[selected] * sources.angular_spread[row])
    half = sources.length_km[row] / 2
    active = np.flatnonzero(abs(along) < half + 4 * width)
    slots = selected[active]
    inland = across[slots] - sources.toe_km[row]
    rise = np.minimum(1, inland / sources.front_km[row])
    fall = (end - across[slots]) / sources.rear_km[row]
    mass = ndtr((along[active] + half) / width[active]) - ndtr(
        (along[active] - half) / width[active]
    )
    return slots, sources.peak_m[row] * mass * np.minimum(rise, fall), across[slots]


def native_mountains(
    mesh: SurfaceGrid,
    sources: MountainSources,
    radius_km: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Supply the native terrain stages with the load resolved later on the raster."""
    sites = mesh.cell_xyz
    tree = cKDTree(sites)
    plates = cell_column(mesh.cells, "plate_id", object)
    land = cell_column(mesh.cells, "crust_type", object) != "oceanic"
    load = np.zeros(len(sites))
    capacity = np.zeros_like(load)
    for row in np.flatnonzero(sources.peak_m > 0):
        reach = max(-sources.toe_km[row], sources.extent_km[row])
        cap = np.hypot(reach, sources.reach_km(int(row), reach)) / radius_km
        index = np.asarray(tree.query_ball_point(sources.centre[row], cap), dtype=int)
        valid = land[index]
        if not sources.collision[row]:
            valid &= plates[index] == f"plate_{sources.upper[row]:03d}"
        index = index[valid]
        slots, height, _ = section_load(sources, int(row), sites[index], radius_km)
        load[index[slots]] += height
        capacity[index[slots]] += height * sources.cap_m[row]
    limit = np.divide(capacity, load, out=np.full_like(load, np.inf), where=load > 0)
    for cell in np.flatnonzero(load > 0):
        mesh.cells[cell].landform = "orogeny"
    return np.minimum(load, limit), limit
