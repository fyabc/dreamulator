"""Finite trench profiles and a shared, flux-limited oceanic volcanic front."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree
from scipy.special import ndtr

from ._material_blocks import relief_blocks
from .grid_columns import cell_column
from .island_catalog import (
    _ARC_EXTRUSIVE_SHARE,
    _ARC_GROWTH_KM3_KM_MY,
    _ARC_HALF_WIDTH_KM,
    _ARC_SPACING_KM,
    _SUBMARINE_AIRY,
    IslandCatalog,
    Volcano,
    _cone,
    _lonlat,
)
from .plate_transport import _unit
from .tectonic_contacts import ContactKind, ContactRegister
from .trench_flexure import (
    AXIS_DEFLECTION_M,
    FOREARC_SLOPE_DEG,
    flexural_parameter_km,
    point_deflection_m,
)

if TYPE_CHECKING:
    from collections.abc import Iterator

    from .display_raster import DisplayFields
    from .models import SurfaceGrid
    from .pipeline_types import TerrainPipelineConfig
    from .ridge_surface import RidgeSurface


def _front(contacts: ContactRegister, config: TerrainPipelineConfig) -> np.ndarray:
    return np.asarray(
        (contacts.kind == ContactKind.ISLAND_ARC)
        & contacts.arc_reachable
        & (contacts.closing_cm_yr >= config.island_arc_min_rate_cm_yr)
    )


def _arc_feed(contacts: ContactRegister, active: np.ndarray) -> np.ndarray:
    """Redistribute an arc pair's fixed supply by local normal convergence."""
    selected = np.flatnonzero(active)
    feed = np.zeros(len(active))
    if not len(selected):
        return feed
    upper = contacts.upper_side[selected]
    ordered = np.take_along_axis(
        contacts.sides[selected], np.column_stack((upper, 1 - upper)), axis=1
    )
    group = np.unique(ordered, axis=0, return_inverse=True)[1]
    speed = np.maximum(contacts.closing_cm_yr[selected], 0)
    length = contacts.length_km[selected]
    total = np.bincount(group, weights=length)
    mean = np.bincount(group, weights=speed * length) / total
    relative = np.divide(speed, speed + mean[group], out=np.ones_like(speed), where=mean[group] > 0)
    feed[selected] = relative * (total / np.bincount(group, weights=length * relative))[group]
    return feed


def arc_edifices(
    mesh: SurfaceGrid, contacts: ContactRegister, config: TerrainPipelineConfig
) -> IslandCatalog:
    """Assign each interval's extrusive budget to a vent of the same upper/lower pair.

    Quick mode represents accumulated volcanic complexes, not the final year's cones.
    Poisson spacing is an observational prior. Density redistributes a fixed supply.
    """
    catalog = IslandCatalog()
    age = config.initial_boundary_age_my
    if age <= 0 or config.island_arc_density <= 0:
        return catalog
    active = _front(contacts, config)
    selected = np.flatnonzero(active)
    feed = _arc_feed(contacts, active)
    plates = contacts.sides[selected]
    upper = contacts.upper_side[selected]
    ordered = np.take_along_axis(plates, np.column_stack((upper, 1 - upper)), axis=1)
    pairs, group = np.unique(ordered, axis=0, return_inverse=True)
    hosts = cell_column(mesh.cells, "plate_id", object)
    ocean = cell_column(mesh.cells, "crust_type", object) == "oceanic"
    for number, (over, down) in enumerate(pairs):
        receivers = np.flatnonzero((hosts == f"plate_{over:03d}") & ocean)
        if not len(receivers):
            continue
        index = selected[group == number]
        length = contacts.length_km[index] * feed[index]
        rng = np.random.default_rng([config.seed, 0x415243, int(over), int(down)])
        rates = length * config.island_arc_density / _ARC_SPACING_KM
        centres = np.flatnonzero(rng.poisson(length / _ARC_HALF_WIDTH_KM))
        if len(centres):
            distance = cKDTree(contacts.arc_xyz[index[centres]]).query(contacts.arc_xyz[index])[0]
            focus = 1 / (1 + (distance * config.radius_km / _ARC_SPACING_KM) ** 2)
            rates *= focus / np.average(focus, weights=length)
        vents = np.flatnonzero(rng.poisson(rates))
        if not len(vents):
            continue
        points = contacts.arc_xyz[index[vents]]
        nearest = cKDTree(points).query(contacts.arc_xyz[index])[1]
        supply = np.bincount(nearest, weights=length, minlength=len(vents))
        volumes = supply * _ARC_GROWTH_KM3_KM_MY * _ARC_EXTRUSIVE_SHARE * age
        cells = receivers[cKDTree(mesh.cell_xyz[receivers]).query(points)[1]]
        for row, point, cell, volume in zip(index[vents], points, cells, volumes, strict=True):
            if volume <= 0:
                continue
            relief, radius = _cone(float(volume), config.gravity_m_s2)
            longitude, latitude = _lonlat(point)
            catalog.volcanoes.append(
                Volcano(
                    id=f"arc{row:06d}",
                    kind="arc",
                    source=f"contact:{row}",
                    cell=int(cell),
                    lon=longitude,
                    lat=latitude,
                    age_myr=0.0,
                    volume_km3=float(volume),
                    base_radius_km=float(radius),
                    relief_m=float(relief),
                )
            )
    return catalog


def _sections(contacts: ContactRegister, active: np.ndarray) -> Iterator[np.ndarray]:
    selected = np.flatnonzero(
        (contacts.kind == ContactKind.ISLAND_ARC) | (contacts.kind == ContactKind.CONTINENTAL_ARC)
    )
    if not len(selected):
        return
    breaks = (np.diff(selected) != 1) | (np.diff(contacts.parent_edge[selected]) != 0)
    breaks |= np.diff(contacts.upper_side[selected]) != 0
    breaks |= np.diff(active[selected])
    yield from np.split(selected, np.flatnonzero(breaks) + 1)


@dataclass(frozen=True)
class SubductionBands:
    trench_m: np.ndarray
    platform_m: np.ndarray
    axis_offset_m: np.ndarray
    footprint: np.ndarray


def subduction_bands(
    contacts: ContactRegister,
    config: TerrainPipelineConfig,
    *,
    sites: np.ndarray | None = None,
    shape: tuple[int, ...] | None = None,
    cube_size: int | None = None,
) -> SubductionBands:
    """Integrate finite contact lengths instead of switching nearest trench at junctions.

    Use the elastic length for end spreading, the wedge slope on the upper side,
    and a triangular Airy crust profile with its moment-matched along-strike spread.
    """
    from .ridge_surface import _positions, _window

    if (sites is None) == (shape is None):
        raise ValueError("Expected either sample sites or a raster shape")
    radius = config.radius_km
    count = len(sites) if sites is not None else int(np.prod(shape or ()))
    tree = cKDTree(sites) if sites is not None else None
    trench, platform, support, overlap = (np.zeros(count, dtype=np.float64) for _ in range(4))
    footprint = np.zeros(count, dtype=bool)
    axis = np.full(count if sites is not None else 0, np.nan)
    alpha = flexural_parameter_km(config.gravity_m_s2)
    slope = 1000 * np.tan(np.radians(FOREARC_SLOPE_DEG))
    active = _front(contacts, config)
    feed = _arc_feed(contacts, active)
    rise = 1000 * _SUBMARINE_AIRY * (1 - _ARC_EXTRUSIVE_SHARE) * _ARC_GROWTH_KM3_KM_MY
    rise *= max(0.0, config.initial_boundary_age_my) / _ARC_HALF_WIDTH_KM
    distance = config.island_arc_center_offset_km
    for section in _sections(contacts, active):
        first = section[0]
        left, right = contacts.arcs_xyz[[first, section[-1]], [0, 1]]
        middle = _unit(left + right)
        normal = contacts.toward_second_xyz[first] * (2 * contacts.upper_side[first] - 1)
        tangent = np.cross(normal, middle)
        half = contacts.length_km[section].sum() / 2
        trench_end = 1.5 * np.pi * alpha
        front = active[first] and rise > 0
        upper_end = max(AXIS_DEFLECTION_M / slope, distance + _ARC_HALF_WIDTH_KM if front else 0)
        spread = _ARC_HALF_WIDTH_KM / np.sqrt(6)
        along_end = half + 4 * max(alpha, spread)
        shift = (upper_end - trench_end) / (2 * radius)
        centre = middle * np.cos(shift) + normal * np.sin(shift)
        cap = min(np.pi, np.hypot(along_end, (trench_end + upper_end) / 2) / radius)
        if sites is not None and tree is not None:
            index = np.asarray(tree.query_ball_point(centre, 2 * np.sin(cap / 2)), dtype=int)
            points = sites[index]
        else:
            assert shape is not None
            index = _window(centre, cap, shape)
            points = _positions(index, shape)
        along = radius * np.arctan2(points @ tangent, points @ middle)
        across = radius * np.arcsin(np.clip(points @ normal, -1, 1))
        valid = (abs(along) < along_end) & (across > -trench_end) & (across < upper_end)
        index, along, across = index[valid], along[valid], across[valid]
        mass = ndtr((along + half) / alpha) - ndtr((along - half) / alpha)
        lower = across <= 0
        profile = np.minimum(0, slope * across - AXIS_DEFLECTION_M)
        profile[lower] = point_deflection_m(-across[lower], alpha)
        trench[index] += mass * profile
        support[index] += mass * np.abs(profile) / AXIS_DEFLECTION_M
        if sites is not None:
            half_cell = radius * np.sqrt(np.pi / count)
            crossed = (np.abs(across) <= half_cell) & (np.abs(along) <= half + half_cell)
            axis[index[crossed]] = -AXIS_DEFLECTION_M
            footprint[index[lower & (abs(along) <= half + half_cell)]] = True
        else:
            footprint[index] = True
        if front:
            mass = ndtr((along + half) / spread) - ndtr((along - half) / spread)
            intensity = np.average(feed[section], weights=contacts.length_km[section])
            column = mass * np.maximum(0, 1 - abs(across - distance) / _ARC_HALF_WIDTH_KM)
            platform[index] += column * intensity
            overlap[index] += column
    active_pixels = slice(None) if sites is not None else np.flatnonzero(footprint)
    trench[active_pixels] /= np.maximum(1, support[active_pixels])
    platform[active_pixels] /= np.maximum(1, overlap[active_pixels])
    platform[active_pixels] *= rise
    if sites is not None:
        axis -= trench
    bands = SubductionBands(trench, platform, axis, footprint)
    if cube_size is not None and distance > 0 and rise > 0:
        from .material_arcs import migrate

        if count != 6 * cube_size**2:
            raise ValueError("Arc redistribution requires all six cube faces")
        migrate(bands, contacts, config, cube_size, active, feed, sites, tree, overlap, support)
    return bands


@dataclass(frozen=True)
class SubductionInputs:
    native_m: np.ndarray
    axis_offset_m: np.ndarray
    edifice_m: np.ndarray
    hotspot_m: np.ndarray | None = None

    def apply(
        self,
        surface: RidgeSurface,
        codes: np.ndarray,
        fields: DisplayFields,
        *,
        workers: int = 1,
        bands: SubductionBands | None = None,
    ) -> dict[str, int]:
        from .display_raster import _encode_dem
        from .ridge_surface import _positions, _window

        if bands is None:
            bands = subduction_bands(surface.contacts, surface.config, shape=codes.shape)
        height = np.zeros(codes.size, dtype=np.float32)
        radius = surface.config.radius_km
        vents = 0
        if surface.catalog is not None and self.hotspot_m is None:
            for volcano in surface.catalog.volcanoes:
                if volcano.kind != "arc":
                    continue
                vents += 1
                row = int(volcano.source.split(":")[1])
                point = surface.contacts.arc_xyz[row]
                pixel = _window(point, volcano.base_radius_km / radius, codes.shape)
                distance = radius * np.arccos(
                    np.clip(_positions(pixel, codes.shape) @ point, -1, 1)
                )
                cone = volcano.relief_m * np.maximum(0, 1 - distance / volcano.base_radius_km)
                height[pixel] = np.maximum(height[pixel], cone)
                bands.footprint[pixel] = True
        active = np.flatnonzero(bands.footprint)
        linear = fields.c1.linear
        offset = fields.elevation_min_m
        step = (fields.elevation_max_m - offset) / 65535

        def evaluate(block: slice) -> int:
            pixel = active[block]
            faces, bary = linear.locate(_positions(pixel, codes.shape))
            nodes = linear.faces[faces]
            target = bands.trench_m[pixel] + bands.platform_m[pixel]
            change = surface.seafloor.response(nodes, bary, target[:, None] - self.native_m[nodes])
            original = codes.flat[pixel]
            result = _encode_dem(original * step + offset + change + height[pixel], fields)
            codes.flat[pixel] = result
            return int(np.count_nonzero(result != original))

        changed = sum(relief_blocks(len(active), workers, evaluate, size=65536))
        if self.hotspot_m is not None and surface.catalog is not None:
            from .volcanic_complexes import apply_complexes

            vents = sum(vent.kind == "arc" for vent in surface.catalog.volcanoes)
            changed += apply_complexes(surface, codes, fields, surface.catalog, height)
        return {
            "pixels": changed,
            "trench_pixels": int(np.count_nonzero(bands.trench_m)),
            "platform_pixels": int(np.count_nonzero(bands.platform_m)),
            "arc_vents": vents,
        }
