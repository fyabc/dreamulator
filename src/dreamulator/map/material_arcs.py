"""Oceanic arc fronts, conserved platform supply and inherited upper-plate fragments."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import replace
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree
from scipy.special import ndtr

from . import cube_grid, subduction_surface
from ._material_relief import smoothstep
from .grid_columns import cell_column
from .island_catalog import _ARC_HALF_WIDTH_KM, _SUBMARINE_AIRY, _lonlat
from .material_headlands import unit
from .noise_kernels import fbm_on_points
from .orogen_profile import _REFERENCE_CRUST_KM
from .pipeline_types import TerrainAdvanced, lonlat_to_xyz
from .ridge_surface import _positions, _window
from .tectonic_contacts import ContactKind, joined_sections
from .trench_flexure import AXIS_DEFLECTION_M

if TYPE_CHECKING:
    from collections.abc import Iterator

    from .island_catalog import IslandCatalog, Volcano
    from .models import SurfaceGrid
    from .pipeline_types import TerrainPipelineConfig
    from .ridge_surface import RidgeSurface
    from .subduction_surface import SubductionBands
    from .tectonic_contacts import ContactRegister
    from .terrane_atlas import TerraneAtlas


def noise(
    points: np.ndarray, radius: float, scale: float, seed: int, octaves: int = 3
) -> np.ndarray:
    coordinates = (points * (radius / scale)).T
    return fbm_on_points(coordinates[0], coordinates[1], coordinates[2], seed, octaves)


def fronts(
    contacts: ContactRegister,
    atlas: TerraneAtlas,
    radius: float,
    offset: float,
    seed: int,
    variation: float = TerrainAdvanced.arc_offset_variation,
) -> ContactRegister:
    active = (contacts.kind == ContactKind.ISLAND_ARC) & contacts.arc_reachable
    rows = np.flatnonzero(active)
    if not len(rows) or offset <= 0:
        return contacts
    centre = unit(contacts.arcs_xyz[rows].sum(axis=1))
    upper = contacts.upper_side[rows].astype(int)
    direction = contacts.toward_second_xyz[rows] * (2 * upper[:, None] - 1)
    host = contacts.sides[rows, upper]
    perturbation = noise(centre, radius, offset * 5, seed + 213, 2)
    distance = offset * (1 + variation * np.tanh(3 * perturbation))
    safe = np.full(len(rows), offset, dtype=float)
    allowed = np.ones(len(rows), bool)
    for fraction in np.linspace(0, 1, 26)[1:]:
        angle = ((offset + fraction * (distance - offset)) / radius)[:, None]
        target = centre * np.cos(angle) + direction * np.sin(angle)
        blocked = (atlas.plates_at(target) != host) | (atlas.sources_at(target) > 0)
        allowed &= ~blocked
        safe[allowed] = offset + fraction * (distance[allowed] - offset)
    angle = (safe / radius)[:, None]
    locations = contacts.arc_xyz.copy()
    locations[rows] = centre * np.cos(angle) + direction * np.sin(angle)
    return replace(contacts, arc_xyz=locations)


def migrate(
    bands: SubductionBands,
    contacts: ContactRegister,
    config: TerrainPipelineConfig,
    size: int,
    active: np.ndarray,
    feed: np.ndarray,
    sites: np.ndarray | None,
    tree: cKDTree | None,
    overlap: np.ndarray,
    shifted: np.ndarray,
) -> None:
    shape = (6, size, size)
    radius = config.radius_km
    width = _ARC_HALF_WIDTH_KM
    spread = width / np.sqrt(6)
    original = bands.platform_m
    area = cube_grid.face_areas_km2(size, radius).ravel()
    ids = np.flatnonzero(original)
    volume = original[ids] @ area[ids % area.size]
    if not volume:
        return
    overlap.fill(0)
    shifted.fill(0)
    for section in subduction_surface._sections(contacts, active):
        first = section[0]
        if not active[first]:
            continue
        axis = contacts.arc_xyz[section]
        weight = contacts.length_km[section]
        centre = unit(np.average(axis, axis=0, weights=weight))
        tangent = unit(np.cross(contacts.toward_second_xyz[first], centre))
        transverse = np.cross(centre, tangent)
        half = weight.sum() / 2
        reach = np.hypot(half + 4 * spread, width) / radius
        if sites is not None and tree is not None:
            index = np.asarray(tree.query_ball_point(centre, 2 * np.sin(reach / 2)), int)
            points = sites[index]
        else:
            index = _window(centre, reach, shape)
            points = _positions(index, shape)
        along = np.arctan2(points @ tangent, points @ centre) * radius
        across = np.arcsin(np.clip(points @ transverse, -1, 1)) * radius
        mass = ndtr((along + half) / spread) - ndtr((along - half) / spread)
        column = mass * np.maximum(0, 1 - abs(across) / width)
        shifted[index] += column * np.average(feed[section], weights=weight)
        overlap[index] += column
    ids = np.flatnonzero(shifted)
    if not len(ids):
        return
    original.fill(0)
    original[ids] = shifted[ids] / np.maximum(1, overlap[ids])
    original[ids] *= volume / (original[ids] @ area[ids % area.size])
    if sites is None:
        bands.footprint[ids] = True
    points = sites[ids] if sites is not None else _positions(ids, shape)
    focus(contacts, config, bands, ids, points, active, feed, area[ids % area.size])


def episodes(
    track: list[Volcano],
    rng: np.random.Generator,
    radius: float,
    scatter: float = TerrainAdvanced.hotspot_episode_scatter,
) -> tuple[np.ndarray, np.ndarray]:
    origin = np.array([lonlat_to_xyz(vent.lon, vent.lat) for vent in track])
    clock = np.array([vent.age_myr for vent in track])
    gaps = np.diff(clock) * rng.lognormal(0, scatter, len(track) - 1)
    ages = np.r_[clock[0], clock[0] + np.cumsum(gaps) * (np.ptp(clock) / gaps.sum())]
    ages[-1] = clock[-1]
    points = unit(np.column_stack([np.interp(ages, clock, coord) for coord in origin.T]))
    normal = unit(np.cross(points, np.gradient(points, axis=0)))
    drift = rng.normal(size=len(track))
    lateral = np.array([vent.base_radius_km for vent in track]) * drift / 3
    lateral[[0, -1]] = 0
    return unit(points + normal * (lateral / radius)[:, None]), ages


def plumes(catalog: IslandCatalog, mesh: SurfaceGrid, config: TerrainPipelineConfig) -> None:
    tracks: dict[str, list[Volcano]] = defaultdict(list)
    for vent in catalog.volcanoes:
        if vent.kind == "hotspot":
            tracks[vent.source].append(vent)
    if not any(len(track) >= 4 for track in tracks.values()):
        return
    tree = cKDTree(mesh.cell_xyz)
    hosts = cell_column(mesh.cells, "plate_id", object)
    ocean = cell_column(mesh.cells, "crust_type", object) == "oceanic"
    used = {vent.cell for track in tracks.values() for vent in track}
    for name, track in sorted(tracks.items()):
        if len(track) < 4 or track[-1].age_myr <= track[0].age_myr:
            continue
        rng = np.random.default_rng([config.seed, 0x4853, int(name[2:])])
        cells = {vent.cell for vent in track}
        for _ in range(12):
            positions, ages = episodes(
                track, rng, config.radius_km, config.advanced.hotspot_episode_scatter
            )
            new = tree.query(positions)[1]
            if len(set(new)) != len(track) or set(new) & (used - cells):
                continue
            if not np.all(ocean[new] & (hosts[new] == hosts[track[0].cell])):
                continue
            used.difference_update(cells)
            used.update(new)
            for vent, point, age, cell in zip(track, positions, ages, new, strict=True):
                vent.lon, vent.lat = _lonlat(point)
                vent.age_myr, vent.cell = float(age), int(cell)
            break


def sequences(contacts: ContactRegister, active: np.ndarray) -> Iterator[np.ndarray]:
    sections = [part for part in subduction_surface._sections(contacts, active) if active[part[0]]]
    yield from joined_sections(contacts, sections, directed=True)


def focus(
    contacts: ContactRegister,
    config: TerrainPipelineConfig,
    bands: SubductionBands,
    ids: np.ndarray,
    points: np.ndarray,
    active: np.ndarray,
    feed: np.ndarray,
    area: np.ndarray,
) -> None:
    radius = config.radius_km
    width = _ARC_HALF_WIDTH_KM
    platform = bands.platform_m
    tree = cKDTree(points)
    partitions = []
    coverage = np.zeros(len(ids))
    spread = width / np.sqrt(6)
    for rows in sequences(contacts, active):
        lengths = contacts.length_km[rows]
        if lengths.sum() < 2 * config.island_arc_center_offset_km:
            continue
        centres = contacts.arc_xyz[rows]
        tree_axis = cKDTree(centres)
        speed = contacts.closing_cm_yr[rows]
        normal = speed / np.maximum(np.hypot(speed, contacts.sliding_cm_yr[rows]), 1e-12)
        supply = lengths * feed[rows]
        density = tree_axis.sparse_distance_matrix(
            tree_axis, 3 * spread / radius, output_type="coo_matrix"
        )
        density.data = np.exp(-0.5 * (density.data * radius / spread) ** 2)
        flux = density @ (supply * speed * normal)
        peaks = np.flatnonzero(
            flux
            == np.array(
                [
                    flux[block].max()
                    for block in tree_axis.query_ball_tree(tree_axis, width / radius)
                ]
            )
        )
        if not len(peaks) or not flux.max():
            continue
        anchor = centres[peaks]
        distance, nearest = cKDTree(anchor).query(centres)
        distance *= radius
        fraction = normal**2 * np.exp(-0.5 * (distance / config.island_arc_center_offset_km) ** 2)
        power = np.bincount(nearest, weights=supply * fraction, minlength=len(peaks))
        donors = cKDTree(centres[::5]).sparse_distance_matrix(
            tree, 3 * spread / radius, output_type="coo_matrix"
        )
        donation = np.exp(-0.5 * (donors.data * radius / spread) ** 2)
        if not len(donation):
            continue
        index, local = np.unique(donors.col, return_inverse=True)
        support = np.bincount(local, donation)
        request = np.bincount(local, donation * fraction[::5][donors.row]) / support
        request *= np.minimum(1, support)
        request *= smoothstep(1 + bands.trench_m[ids[index]] / AXIS_DEFLECTION_M)
        axis = np.cross(anchor, contacts.toward_second_xyz[rows[peaks]])
        sites_near = cKDTree(anchor).sparse_distance_matrix(
            cKDTree(points[index]), 3 * width / radius, output_type="coo_matrix"
        )
        delta = (points[index[sites_near.col]] - anchor[sites_near.row]) * radius
        parallel = np.sum(delta * axis[sites_near.row], axis=1) ** 2
        transverse = np.maximum(0, np.sum(delta**2, axis=1) - parallel)
        length = np.clip(power / np.sqrt(2 * np.pi), spread, width)
        density = np.exp(
            -0.5 * (parallel / length[sites_near.row] ** 2 + transverse / _REFERENCE_CRUST_KM**2)
        )
        proposal = np.bincount(
            sites_near.col, density * (power / length)[sites_near.row], minlength=len(index)
        )
        if not proposal.max():
            continue
        coverage[index] += request
        partitions.append((index, request, proposal))
    before = platform[ids]
    changed = before.copy()
    for index, request, proposal in partitions:
        debit = before[index] * request / np.maximum(1, coverage[index])
        credit = debit * proposal
        if credit @ area[index] > 0:
            credit *= (debit @ area[index]) / (credit @ area[index])
            changed[index] += credit - debit
    platform[ids] = np.maximum(0, changed)


def shallow_margin(
    level: np.ndarray,
    rise: np.ndarray,
    points: np.ndarray,
    valid: np.ndarray,
    radius: float,
    config: TerrainPipelineConfig,
    width: float,
) -> np.ndarray:
    floor = -np.minimum(0, level)
    edge = np.ones(len(level))
    if not valid.all():
        clearance = cKDTree(points[~valid]).query(points)[0] * radius
        edge = smoothstep(clearance / width)
    excess = rise * edge - floor
    shelf = config.shelf_break_depth_m
    low = config.coastal_plain_max_elevation_m
    half = _REFERENCE_CRUST_KM * 1000 * _SUBMARINE_AIRY / 2
    basement = excess * (shelf / half + (1 - shelf / half) * smoothstep(-excess / half))
    relief = excess * (low / half + (0.65 - low / half) * smoothstep(excess / half))
    roughness = noise(points, radius, width, config.seed + 603, 4)
    texture = low * roughness * smoothstep(rise * edge / half)
    target = np.where(excess < 0, basement, relief) + texture
    return np.asarray(np.minimum(level + rise * edge, target))


def rear_branches(
    spine: np.ndarray,
    inward: np.ndarray,
    lengths: np.ndarray,
    points: np.ndarray,
    radius: float,
    width: float,
    config: TerrainPipelineConfig,
    rng: np.random.Generator,
) -> tuple[np.ndarray, np.ndarray, int]:
    count = rng.poisson(lengths.sum() / (3 * width))
    selected = rng.choice(len(spine), count, p=lengths / lengths.sum())
    anchors: list[np.ndarray] = []
    shelf = np.zeros(len(points))
    ridges = np.zeros(len(points))
    relief = noise(points, radius, width * 1.5, config.seed + 604, 4)
    phase = np.linspace(0, 1, 96)[:, None]
    for row in selected:
        origin = spine[row]
        if any(np.linalg.norm(anchor - origin) * radius < width * 1.5 for anchor in anchors):
            continue
        anchors.append(origin)
        along = unit(np.cross(origin, inward[row])) * rng.choice([-1, 1])
        across = unit(inward[row] - origin * (origin @ inward[row]))
        reach = rng.uniform(1.1, 2.1) * width
        run = rng.uniform(1.5, 3.5) * width
        path = unit(
            origin + (along * run * phase + across * reach * np.sin(phase * np.pi / 2)) / radius
        )
        distance, nearest = cKDTree(path).query(points)
        thickness = width * (1 - 0.5 * phase[nearest, 0])
        transverse = distance * radius / thickness
        shelf = np.maximum(shelf, smoothstep(2.1 - transverse))
        ridges = np.maximum(ridges, smoothstep(1 - transverse * 1.6))
    depth = config.shelf_break_depth_m
    low = config.coastal_plain_max_elevation_m
    crest = low * (ridges + 1.5 * relief) - 2 * depth
    return shelf, crest, len(anchors)


def fragments(
    codes: np.ndarray,
    radius: float,
    datum: float,
    step: float,
    trench: np.ndarray,
    surface: RidgeSurface,
) -> float:
    contacts, config = surface.contacts, surface.config
    active = subduction_surface._front(contacts, config)
    width = _ARC_HALF_WIDTH_KM
    area = cube_grid.face_areas_km2(codes.shape[1], radius).ravel()
    added = 0.0
    for rows in sequences(contacts, active):
        length = contacts.length_km[rows].sum()
        if length < 8 * width:
            continue
        normal = contacts.closing_cm_yr[rows]
        rate = np.average(
            normal / np.maximum(1e-12, np.hypot(normal, contacts.sliding_cm_yr[rows])),
            weights=contacts.length_km[rows],
        )
        rng = np.random.default_rng([config.seed, 0x41524348, int(rows[0])])
        chance = (length / (8 * width) - 0.75) * rate**2
        if rng.exponential() >= chance * config.advanced.arc_fragment_frequency / 2:
            continue
        axis = contacts.arc_xyz[rows]
        upper = contacts.upper_side[rows].astype(int)
        host = contacts.sides[rows[0], upper[0]]
        inward = contacts.toward_second_xyz[rows] * (2 * upper[:, None] - 1)
        spine = unit(axis + inward * (width / (2 * radius)))
        centre = unit(spine.mean(axis=0))
        limit = 4 * width
        cap = np.arccos(np.clip(spine @ centre, -1, 1)).max() + limit / radius
        index = _window(centre, cap, codes.shape)
        points = _positions(index, codes.shape)
        distance = cKDTree(spine).query(points)[0] * radius
        keep = distance < limit
        if not keep.any():
            continue
        index, points, distance = index[keep], points[keep], distance[keep]
        level = codes.flat[index].astype(float) * step + datum
        atlas = surface.state.atlas
        valid = (atlas.plates_at(points) == host) & (atlas.sources_at(points) == 0)
        breadth = width * np.clip(1 + noise(points, radius, 4 * width, config.seed + 601), 0.5, 1.5)
        relief = noise(points, radius, 2 * width, config.seed + 602, 5)
        support = smoothstep(1 - distance / (1.6 * breadth))
        rise = 1000 * _REFERENCE_CRUST_KM * _SUBMARINE_AIRY * support * (1 + 0.45 * relief)
        target = shallow_margin(level, rise, points, valid, radius, config, width)
        shelf, crest, _ = rear_branches(
            spine,
            inward,
            contacts.length_km[rows],
            points,
            radius,
            width,
            config,
            rng,
        )
        shelf *= smoothstep((limit - distance) / width)
        if not valid.all():
            shelf *= smoothstep(cKDTree(points[~valid]).query(points)[0] * radius / width)
        target = np.maximum(target, level + shelf * (crest - level))
        change = np.maximum(0, target - level) * smoothstep(1 + trench[index] / AXIS_DEFLECTION_M)
        change[~valid] = 0
        delta = np.minimum(np.rint(change / step), 65535 - codes.flat[index])
        codes.flat[index] += delta.astype("u2")
        added += float(delta @ area[index % area.size] * step / 1000)
    return added
