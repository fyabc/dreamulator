"""Distribute a volcanic catalogue on the native cube, without using parcel centres."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from .cube_hydrology import face_areas_km2
from .island_catalog import _SUBAERIAL_DECAY_MY, _present_relief_m
from .noise_kernels import noise_on_points
from .pipeline_types import lonlat_to_xyz
from .ridge_surface import _positions, _window

if TYPE_CHECKING:
    from collections.abc import Iterable, Iterator

    from .display_raster import DisplayFields
    from .island_catalog import IslandCatalog, Volcano
    from .ridge_surface import RidgeSurface
    from .tectonic_contacts import ContactRegister


def _families(catalog: IslandCatalog, contacts: ContactRegister) -> Iterable[list[Volcano]]:
    groups: dict[str | tuple[int, int], list[Volcano]] = {}
    pairs = contacts.sides
    for vent in catalog.volcanoes:
        key: str | tuple[int, int]
        if vent.kind == "arc":
            row = int(vent.source.split(":")[1])
            upper = contacts.upper_side[row]
            key = (pairs[row, upper], pairs[row, 1 - upper])
        elif vent.kind == "hotspot":
            key = vent.source
        else:
            continue
        groups.setdefault(key, []).append(vent)
    return groups.values()


def _links(
    group: list[Volcano], contacts: ContactRegister, radius_km: float
) -> Iterator[tuple[Volcano, np.ndarray, np.ndarray, np.ndarray]]:
    """Favor neighbours near first contact of their nominal bases on the same front."""
    points = np.array([lonlat_to_xyz(vent.lon, vent.lat) for vent in group])
    radii = np.array([vent.base_radius_km for vent in group])
    tree = cKDTree(points)
    furthest = radii.max()
    for index, vent in enumerate(group):
        centre = points[index]
        base = radii[index]
        near = np.array(tree.query_ball_point(centre, (base + furthest) * 2 / radius_km))
        delta = (points[near] - centre) * radius_km
        distance = np.linalg.norm(delta, axis=1)
        if vent.kind == "arc":
            normal = contacts.toward_second_xyz[int(vent.source.split(":")[1])]
            along = np.cross(centre, normal)
        elif len(near) > 1:
            along = delta[np.argmin(np.where(near == index, np.inf, distance))].copy()
            along -= (along @ centre) * centre
        else:
            along = np.zeros(3)
        along /= max(np.linalg.norm(along), 1e-12)
        separation = distance / np.maximum(base + radii[near], 1e-12)
        alignment = (delta @ along) / np.maximum(distance, 1e-12)
        reach = alignment * separation * np.maximum(2 - separation, 0)
        yield vent, centre, along, np.array([-reach.min(), reach.max()])


def _profile(radial: np.ndarray, area: np.ndarray, peak: float, volume: float) -> np.ndarray:
    """Integrate the standing volume before erosion and overlap, keeping the strength cap."""
    lower, upper = 0.0, 2.0
    for _ in range(20):
        scale = (lower + upper) / 2
        height = peak * np.maximum(0, 1 - radial / scale)
        if height @ area < volume:
            lower = scale
        else:
            upper = scale
    return np.asarray(height)


def apply_complexes(
    surface: RidgeSurface,
    codes: np.ndarray,
    fields: DisplayFields,
    catalog: IslandCatalog,
    change: np.ndarray,
) -> int:
    """Merge the intersecting flanks by envelope, not by stacking summit heights."""
    radius = surface.config.radius_km
    area = face_areas_km2(codes.shape[1], radius)
    step = (fields.elevation_max_m - fields.elevation_min_m) / 65535
    offset = fields.elevation_min_m - surface.config.sea_level_offset_m
    change.fill(0)
    for group in _families(catalog, surface.contacts):
        for vent, centre, tangent, links in _links(group, surface.contacts, radius):
            base = vent.base_radius_km
            summit = _present_relief_m(vent)
            if summit <= 0 or base <= 0:
                continue
            pixel = _window(centre, min(np.pi, 2.5 * base / radius), codes.shape)
            points = _positions(pixel, codes.shape)
            distance = radius * np.arccos(np.clip(points @ centre, -1, 1)) / base
            along = (points @ tangent) * radius / base
            across = (points @ np.cross(centre, tangent)) * radius / base
            if not np.any(tangent):
                across = distance
            stretch = 1 + np.where(along < 0, links[0], links[1])
            first, north, east = (points * (radius * 3 / base)).T
            texture = noise_on_points(first, north, east, surface.config.seed + 73)
            lateral = across * (1 + links.mean()) + texture * np.minimum(distance, 1) / 4
            radius_ratio = (2 * np.hypot(along / stretch, lateral) + distance) / 3
            volume = vent.volume_km3 * 1000 * summit / vent.relief_m
            relief = _profile(
                radius_ratio * (1 + texture / 3), area.ravel()[pixel % area.size], summit, volume
            )
            if vent.age_myr > 0:
                depth = np.maximum(0, -codes.flat[pixel].astype(float) * step - offset)
                relief -= (1 - np.exp(-vent.age_myr / _SUBAERIAL_DECAY_MY)) * np.maximum(
                    0, relief - depth
                )
            change[pixel] = np.maximum(change[pixel], relief)
    active = np.flatnonzero(change > 0)
    original = codes.flat[active]
    codes.flat[active] = np.minimum(65535, original + np.rint(change[active] / step))
    return int(np.count_nonzero(codes.flat[active] != original))
