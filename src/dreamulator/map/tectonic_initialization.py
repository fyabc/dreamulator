"""Generate a shared, solver-grid-independent plate and continental material proposal."""

from __future__ import annotations

import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from itertools import batched
from typing import TYPE_CHECKING

import numpy as np

from dreamulator.map.sphere_points import fibonacci_sphere
from dreamulator.utils.resources import worker_budget

from .grid_columns import set_cell_column
from .models import EulerPole, SurfaceGrid, TectonicPlate
from .pipeline_types import TerrainPipelineConfig, lonlat_to_xyz
from .plate_drift import fit_plate_drift
from .plate_fan import independent_directions, solve_plate_fan
from .plate_generator import (
    _compound_nucleus_field,
    _convection_harmonics,
    _local_nucleus_warp,
    _nucleus_frame,
    _plate_type_from_cells,
    coherent_poloidal_axis,
    coherent_velocity_field,
    continent_seed_indices,
    plate_area_targets,
)
from .plate_outlines import curved_plates
from .terrane import TerranePartition, triangle_area_sr
from .terrane_assembly import TerraneSeeds, assemble_terranes, attach_terranes
from .terrane_atlas import TerraneAtlas, anchored_crust, place_crust
from .terrane_placement import _transport

if TYPE_CHECKING:
    from .terrane import MaterialMesh

_CRUST_STREAM = 0x43525553
CONTACT_SPACING_KM = 225.0


@dataclass(frozen=True)
class ContinentalCores:
    """Initial equal-area caps set the group budgets, not the final coastline."""

    centres: np.ndarray
    shares: np.ndarray
    target: float


@dataclass(frozen=True)
class CrustSources:
    """A source keeps its parent identity even where later contacts rework the material."""

    seeds: TerraneSeeds
    groups: np.ndarray
    is_core: np.ndarray
    names: tuple[str, ...]

    def graded(self, strength: float) -> CrustSources:
        """Taper elongated groups without exchanging material between cores and margins."""
        if not strength:
            return self
        shares = self.seeds.shares.copy()
        contrast = 1 - 0.25**strength
        for group in np.unique(self.groups):
            members = np.flatnonzero(self.groups == group)
            if len(members) < 3:
                continue
            weights = self.seeds.shares[members]
            factors = _axial_weights(self.seeds.centres[members], weights, contrast)
            proposed = weights * factors
            for core in (False, True):
                subset = self.is_core[members] == core
                if subset.sum() > 1:
                    shares[members[subset]] = proposed[subset] * (
                        weights[subset].sum() / proposed[subset].sum()
                    )
        return replace(self, seeds=replace(self.seeds, shares=shares))

    def taper(self, points: np.ndarray) -> np.ndarray:
        """Blend the outward half of axial satellites toward a wedge in the equal-area chart."""
        seeds = self.seeds
        selected = np.flatnonzero(~self.is_core & (seeds.parents >= 0))
        centres = seeds.centres[selected]
        axes = seeds.axes[selected]
        transverse = np.cross(centres, axes)
        host = seeds.centres[seeds.parents[selected]]
        along = (host * axes).sum(axis=1)
        across = (host * transverse).sum(axis=1)
        axial = along**2 / np.maximum(along**2 + across**2, 1e-15)
        outward = np.maximum(-(points @ axes.T) * np.sign(along), 0)
        aspect = seeds.aspect[selected]
        extension = outward**2 * (1 - 1 / aspect) / aspect
        flanks = 2 * outward * abs(points @ transverse.T) / np.sqrt(aspect)
        result = np.zeros((len(points), len(self.names)))
        result[:, selected] = (
            (extension - flanks) * axial / np.maximum(2 * (1 + points @ centres.T), 1e-12)
        )
        return result


def _axial_weights(points: np.ndarray, weights: np.ndarray, contrast: float) -> np.ndarray:
    """Decrease shares towards the farther end of the equal-area principal axis."""
    centre = weights @ points
    length = np.linalg.norm(centre)
    if length <= np.finfo(float).eps * weights.sum():
        return np.ones_like(weights)
    centre /= length
    radial = points @ centre
    if np.any(1 + radial <= np.finfo(float).eps):
        return np.ones_like(weights)
    chart = points - radial[:, None] * centre
    chart *= np.sqrt(2 / (1 + radial))[:, None]
    values, vectors = np.linalg.eigh(np.cov(chart.T, aweights=weights, ddof=0))
    if values[-1] <= 1e-14:
        return np.ones_like(weights)
    distance = chart @ vectors[:, -1]
    distance -= np.average(distance, weights=weights)
    position = distance / distance[np.argmax(abs(distance))]
    eccentricity = np.sqrt(np.clip(1 - values[-2] / values[-1], 0, 1))
    return np.asarray(1 - contrast * eccentricity * position)


def continental_cores(config: TerrainPipelineConfig) -> ContinentalCores:
    if config.geography is not None:
        raise ValueError("Automatic continental cores cannot replace authored geography")
    budget, locations, weights = (
        np.random.default_rng([config.seed, _CRUST_STREAM, index]) for index in range(3)
    )
    fraction = budget.uniform(config.continental_fraction_min, config.continental_fraction_max)
    target = min(0.75, fraction + max(0.0, config.crust_shelf_budget_fraction))
    if not target > 0:
        raise ValueError("Continental assembly requires a positive crust budget")
    probes = fibonacci_sphere(16384)
    policy = config.continent_sampling or {}
    indices = continent_seed_indices(
        probes,
        locations,
        config.continent_count,
        strategy=policy.get("strategy", "random"),
        farthest_jitter=config.continent_seed_jitter,
        sampling=policy,
    )
    spread = 2 * max(0.0, config.continent_size_variety)
    sizes = np.exp(weights.uniform(-spread, spread, len(indices)))
    return ContinentalCores(probes[indices], target * sizes / sizes.sum(), target)


def propose_plates(config: TerrainPipelineConfig) -> MaterialMesh:
    """Recenter exterior sites once before bending the shared arcs at fixed area."""
    rng = np.random.default_rng(config.seed + 1)
    shares = plate_area_targets(config, config.num_plates, rng)
    initial = solve_plate_fan(independent_directions(len(shares), rng), shares)
    fan = solve_plate_fan(initial.interior_directions(), shares)
    return curved_plates(fan, config.radius_km, config.seed)


def _body_draw(config: TerrainPipelineConfig, group: int) -> tuple[np.random.Generator, int]:
    rng = np.random.default_rng([config.seed, _CRUST_STREAM, 3, group])
    count = rng.integers(config.crust_nucleus_satellite_min, config.crust_nucleus_satellite_max + 1)
    return rng, int(count)


def core_budgets(config: TerrainPipelineConfig, cores: ContinentalCores) -> np.ndarray:
    """Measure exclusive group areas on equal-area probes; discard the trial outlines."""
    height = 768
    latitude = np.rad2deg(np.arcsin(1 - (np.arange(height) + 0.5) * 2 / height))
    longitude = (np.arange(2 * height) + 0.5) * 180 / height - 180
    xyz = np.stack(lonlat_to_xyz(*np.meshgrid(longitude, latitude)), axis=-1).reshape(-1, 3)
    scores = np.full(len(xyz), -np.inf)
    owner = np.zeros(len(xyz), dtype=np.int32)
    radius = config.crust_nucleus_satellite_radius
    offset = config.crust_nucleus_satellite_offset

    def outline(group: int) -> np.ndarray:
        rng, count = _body_draw(config, group)
        field, _ = _compound_nucleus_field(
            config.radius_km,
            xyz,
            rng,
            cores.centres[group],
            2 * np.sqrt(cores.shares[group]),
            other_centers=np.empty((0, 3)),
            harmonics=config.crust_nucleus_harmonics,
            mid_gain=config.crust_nucleus_mid_harmonic_gain,
            harmonic_floor=config.crust_nucleus_harmonic_floor,
            clip_bay_strength=config.crust_nucleus_clip_bay_strength,
            local_warp_amplitude=config.crust_nucleus_local_warp_amplitude,
            local_warp_scale_factor=config.crust_nucleus_local_warp_scale_factor,
            aspect_min=config.crust_nucleus_aspect_min,
            aspect_max=config.crust_nucleus_aspect_max,
            elongation=config.crust_nucleus_elongation,
            warp_angle=config.crust_nucleus_warp_angle,
            warp_radial=config.crust_nucleus_warp_radial,
            lobe_count=count,
            lobe_radius_min=radius * 0.85,
            lobe_radius_max=radius * 1.15,
            lobe_offset_min=offset * 0.85,
            lobe_offset_max=offset * 1.25,
            lobe_strength_min=config.crust_nucleus_satellite_strength_min,
            lobe_strength_max=config.crust_nucleus_satellite_strength_max,
            subcore_count=config.crust_nucleus_subcore_count,
            subcore_radius=config.crust_nucleus_subcore_radius,
        )
        return field

    def merge(group: int, field: np.ndarray) -> None:
        owner[field > scores] = group
        np.maximum(scores, field, out=scores)

    groups = range(len(cores.centres))
    workers = (
        1 if sys.platform == "emscripten" else worker_budget(256 * 2**20, cap=min(3, len(groups)))
    )
    if workers == 1:
        for group in groups:
            merge(group, outline(group))
    else:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for batch in batched(groups, workers):
                for group, field in zip(batch, pool.map(outline, batch), strict=True):
                    merge(group, field)
    land = scores >= np.quantile(scores, 1 - cores.target)
    counts = np.bincount(owner[land], minlength=len(cores.centres))
    return np.asarray(counts / land.sum() * cores.target)


def crust_sources(
    config: TerrainPipelineConfig, cores: ContinentalCores, budgets: np.ndarray
) -> CrustSources:
    """Split primary material into peers while retaining each satellite's own area."""
    if (
        budgets.shape != cores.shares.shape
        or np.any(budgets < 0)
        or not np.isclose(budgets.sum(), cores.target, rtol=0, atol=1e-12)
    ):
        raise ValueError("Source budgets must partition the continental area")
    lower, upper = config.crust_nucleus_aspect_min, config.crust_nucleus_aspect_max
    groups, frames, shares, aspects, positions, names, primary = [], [], [], [], [], [], []
    active = np.flatnonzero(budgets > 0)
    for slot, group in enumerate(map(int, active)):
        rng, count = _body_draw(config, group)
        axis, _, aspect = _nucleus_frame(cores.centres[group], rng, lower, upper)
        frames.append(axis)
        relative_area = config.crust_nucleus_satellite_radius**2
        if count and relative_area and relative_area < 1 / 128:
            raise ValueError("Satellite radius requires more than 128 primary pieces per core")
        weights = np.r_[1, np.full(count if relative_area else 0, relative_area)]
        amounts = budgets[group] * weights / weights.sum()
        pieces = max(1, round(amounts[0] / amounts[1])) if len(amounts) > 1 else 1
        for member, amount in enumerate(amounts):
            parts = pieces if not member else 1
            for index in range(parts):
                key = f"core-{group:02d}-body-{member:02d}"
                names.append(f"{key}-part-{index:02d}" if parts > 1 else key)
                draw = np.random.default_rng(
                    [config.seed, _CRUST_STREAM, 5 if index else 4, group, index or member]
                )
                positions.append(draw.random())
                elongated = (
                    aspect
                    if not (index or member)
                    else np.exp(draw.uniform(np.log(lower), np.log(upper)))
                )
                aspects.append(elongated)
                groups.append(slot)
                shares.append(amount / parts)
                primary.append(not member)
    seeds = attach_terranes(
        cores.centres[active],
        np.array(frames),
        np.array(groups),
        np.array(shares),
        np.array(aspects),
        np.array(positions),
        samples=512,
        primary=np.array(primary),
    )
    return CrustSources(seeds, active[groups], np.array(primary), tuple(names))


@dataclass(frozen=True)
class InitialTectonics:
    """Continuous plate outlines, fitted rotations and material provenance at solver sites."""

    outlines: MaterialMesh
    atlas: TerraneAtlas
    omega_rad_yr: np.ndarray
    codes: np.ndarray
    owner: np.ndarray
    core: np.ndarray
    reworked: np.ndarray

    @property
    def terrane_id(self) -> np.ndarray:
        return np.take(np.asarray(("", *self.atlas.sources.names)), self.owner)

    def assign(self, mesh: SurfaceGrid) -> tuple[list[TectonicPlate], dict[int, str]]:
        """Retain subcell plates in the continuous model even when no site samples them."""
        crust = np.full(len(self.owner), "oceanic", dtype=object)
        crust[self.owner != 0] = "continental"
        set_cell_column(mesh.cells, "crust_type", crust)
        plates = []
        mapping = {}
        for index, pole in enumerate(self.omega_rad_yr):
            magnitude = float(np.linalg.norm(pole))
            axis = pole / magnitude if magnitude else np.array([0.0, 0.0, 1.0])
            members = np.flatnonzero(self.codes == index).tolist()
            key = f"plate_{index:03d}"
            plates.append(
                TectonicPlate(
                    id=key,
                    name=key,
                    type=_plate_type_from_cells(mesh, members),
                    cell_ids=members,
                    euler_pole=EulerPole(x=axis[0], y=axis[1], z=axis[2], omega_rad_yr=magnitude),
                )
            )
            mapping.update(dict.fromkeys(members, key))
        set_cell_column(
            mesh.cells,
            "plate_id",
            np.asarray([plate.id for plate in plates], dtype=object)[self.codes],
        )
        return plates, mapping


def _fit_motion(
    config: TerrainPipelineConfig, fine: MaterialMesh, atlas: TerraneAtlas
) -> np.ndarray:
    geometry = fine.partition()
    land = atlas.sources_at(geometry.centres, before_margin=True) > 0
    body = TerranePartition(fine, geometry, np.arange(len(land)), land, land.astype(int))
    axis = coherent_poloidal_axis(config)
    amplitude = 2 * config.plate_speed_mean_cm_yr
    harmonics = _convection_harmonics(
        np.random.default_rng([config.seed, 0x44524946]),
        amplitude,
        config.convection_harmonics,
        config.convection_harmonic_amp,
    )

    def flow(points: np.ndarray) -> np.ndarray:
        return coherent_velocity_field(points, axis, amplitude, harmonics)

    return fit_plate_drift(
        body,
        flow,
        radius_km=config.radius_km,
        mean_speed_cm_yr=config.plate_speed_mean_cm_yr,
        continental_factor=config.continental_plate_speed_factor,
    ).omega_rad_yr


def _margin_preference(
    config: TerrainPipelineConfig, vertices: np.ndarray, sources: CrustSources, budgets: np.ndarray
) -> np.ndarray | None:
    """Linearize squared-radius cost for a displacement relative to each parent radius."""
    bands = (
        (config.crust_nucleus_coast_meander, config.crust_nucleus_coast_meander_scale_km),
        (config.crust_nucleus_edge_warp, config.crust_nucleus_edge_warp_scale_km),
    )
    if not any(strength > 0 for strength, _ in bands):
        return None
    rng = np.random.default_rng([config.seed, _CRUST_STREAM, 6])
    shift = np.zeros(len(vertices))
    for strength, length_km in bands:
        shift += _local_nucleus_warp(
            config.radius_km, vertices, 1.0, rng, strength, length_km / config.radius_km
        )
    return np.asarray(2 * shift[:, None] * np.sqrt(sources.seeds.shares * budgets[sources.groups]))


def offshore_sources(
    config: TerrainPipelineConfig, sources: CrustSources, budgets: np.ndarray
) -> tuple[CrustSources, np.ndarray]:
    """Reserve part of automatic continental material for detached margin fragments."""
    policy = config.crust_microcontinent_sampling
    fraction = float(policy.get("material_fraction", 0.06))
    if not fraction or config.geography is not None:
        return sources, budgets
    if not 0 < fraction < 1:
        raise ValueError("material_fraction must be in [0, 1)")
    counts, areas = policy.get("count", {}), policy.get("area", {})
    minimum = int(counts.get("min", config.crust_microcontinent_min))
    maximum = int(counts.get("max", config.crust_microcontinent_max))
    low = float(areas.get("min", config.crust_microcontinent_area_min))
    high = float(areas.get("max", config.crust_microcontinent_area_max))
    if minimum == maximum == 0:
        return sources, budgets
    if not 0 <= minimum <= maximum <= 32 or not 0 < low <= high <= 1:
        raise ValueError("Expected 1 to 32 offshore fragments and positive ordered area weights")
    rng = np.random.default_rng([config.seed, _CRUST_STREAM, 7])
    count = int(rng.integers(max(1, minimum), maximum + 1))
    sizes = np.sort(rng.uniform(low, high, count))[::-1]
    sizes *= fraction * budgets.sum() / sizes.sum()
    seeds = sources.seeds
    probes = fibonacci_sphere(16384)
    retained = seeds.shares * (1 - fraction)
    distance = np.sqrt(seeds.costs(probes)) - np.sqrt(retained)
    nearest = np.argmin(distance, axis=1)
    clearance = distance[np.arange(len(probes)), nearest]
    available = np.full(len(probes), np.inf)
    centres = np.empty((count, 3))
    axes = np.empty_like(centres)
    hosts = np.empty(count, dtype=np.intp)
    for index, radius in enumerate(np.sqrt(sizes)):
        room = np.minimum(clearance, available)
        options = np.flatnonzero((room > 2 * radius) & (clearance < 3 * radius))
        slot = int(rng.choice(options)) if len(options) else int(room.argmax())
        host = nearest[slot]
        hosts[index] = host
        centres[index] = probes[slot]
        axes[index] = _transport(seeds.centres[host], centres[index]) @ seeds.axes[host]
        gap = np.linalg.norm(probes - centres[index], axis=1) / 2 - radius
        np.minimum(available, gap, out=available)
    fragments = TerraneSeeds(
        np.vstack([seeds.centres, centres]),
        np.vstack([seeds.axes, axes]),
        np.r_[seeds.aspect, seeds.aspect[hosts]],
        np.r_[retained, sizes],
        np.r_[seeds.parents, hosts],
    )
    result = CrustSources(
        fragments,
        np.r_[sources.groups, len(budgets) + np.arange(count)],
        np.r_[sources.is_core, np.zeros(count, bool)],
        sources.names + tuple(f"fragment-{index:02d}" for index in range(count)),
    )
    return result, np.r_[budgets * (1 - fraction), sizes]


def _automatic_atlas(config: TerrainPipelineConfig, fine: MaterialMesh) -> TerraneAtlas:
    cores = continental_cores(config)
    budgets = core_budgets(config, cores)
    sources = crust_sources(config, cores, budgets)
    sources, budgets = offshore_sources(config, sources, budgets)
    sources = sources.graded(config.advanced.continental_taper)
    preference = sources.taper(fine.vertices)
    preference *= config.advanced.continental_taper
    margins = _margin_preference(config, fine.vertices, sources, budgets)
    if margins is not None:
        preference += margins
    envelope = assemble_terranes(fine, sources.seeds, preference=preference).envelope
    return place_crust(envelope, sources, config.radius_km)


def _authored_atlas(
    config: TerrainPipelineConfig, fine: MaterialMesh, raster: np.ndarray | None
) -> TerraneAtlas:
    """Cut the continuous score first. Fit source identities inside the resulting land."""
    from .elevation_codec import lon_lat_to_pixel
    from .geography import plate_geography_at_xyz
    from .pipeline_types import xyz_to_lonlat

    spec = config.geography
    assert spec is not None
    bias = None
    if raster is not None and spec.raster_weight:
        height, width = raster.shape
        coordinates = np.column_stack(xyz_to_lonlat(*fine.vertices.T))
        pixels = np.array([lon_lat_to_pixel(lon, lat, width, height) for lon, lat in coordinates])
        bias = raster[pixels[:, 1], pixels[:, 0]]
    _, score = plate_geography_at_xyz(fine.vertices, config, raster_bias=bias)
    target = spec.land_fraction_target or config.target_land_fraction
    try:
        level = fine.threshold(score, target)
    except ValueError:
        if config.effective_anchor_weight < 1:
            raise
        tied = replace(config, anchor_weight=1 - np.finfo(float).eps ** 0.25)
        _, score = plate_geography_at_xyz(fine.vertices, tied, raster_bias=bias)
        level = fine.threshold(score, target)
    partition = fine.cut(score, level)
    land = partition.continental
    points = partition.geometry.centres[land]
    indices = continent_seed_indices(
        points,
        np.random.default_rng([config.seed, _CRUST_STREAM, 1]),
        min(config.continent_count, len(points)),
        strategy="farthest",
        farthest_jitter=0,
        sampling=None,
    )
    centres = points[indices]
    mesh = partition.mesh
    areas = triangle_area_sr(mesh.vertices[mesh.triangles[land]]) / (4 * np.pi)
    shares = np.bincount((points @ centres.T).argmax(axis=1), weights=areas, minlength=len(centres))
    cores = ContinentalCores(centres, shares, float(shares.sum()))
    sources = crust_sources(config, cores, shares)
    owner = np.zeros(len(land), dtype=np.intp)
    owner[land] = sources.seeds.costs(points).argmin(axis=1) + 1
    actual = np.bincount(owner[land], weights=areas, minlength=len(sources.names) + 1)[1:]
    sources = replace(sources, seeds=replace(sources.seeds, shares=actual))
    return anchored_crust(partition, sources, owner)


def initialize_tectonics(
    config: TerrainPipelineConfig, xyz: np.ndarray, *, geography_raster: np.ndarray | None = None
) -> InitialTectonics:
    """Fit the continuous world before sampling plate and crust ownership independently."""
    outlines = propose_plates(config)
    fine = outlines.refine(CONTACT_SPACING_KM / config.radius_km)
    spec = config.geography
    if spec and (
        spec.features
        or spec.hemisphere_land_bias
        or spec.land_fraction_target
        or (geography_raster is not None and spec.raster_weight)
    ):
        atlas = _authored_atlas(config, fine, geography_raster)
    else:
        atlas = _automatic_atlas(replace(config, geography=None) if spec else config, fine)
    omega = _fit_motion(config, fine, atlas)
    codes = atlas.plates_at(xyz)
    owner, core, reworked = atlas.sample(xyz)
    return InitialTectonics(outlines, atlas, omega, codes, owner, core, reworked)
