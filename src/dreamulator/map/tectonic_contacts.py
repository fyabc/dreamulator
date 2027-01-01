"""Resolve directed material and motion intervals on continuous plate boundaries."""

from __future__ import annotations

from dataclasses import dataclass
from enum import IntEnum
from typing import TYPE_CHECKING

import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

from .boundary_detector import classify_boundary
from .plate_drift import contact_motion_sections
from .plate_transport import _unit
from .raster_transects import great_circle_spans
from .subduction_polarity import SubductionPolarity, polarity_at_age

if TYPE_CHECKING:
    from collections.abc import Iterator

    from .tectonic_initialization import InitialTectonics
    from .terrane_atlas import TerraneAtlas


class ContactKind(IntEnum):
    COLLISION = 0
    CONTINENTAL_ARC = 1
    ISLAND_ARC = 2
    RIDGE = 3
    RIFT = 4
    TRANSFORM = 5


class PolarityBasis(IntEnum):
    NONE = 0
    PLATE_AREA = 1
    PAIR_SPEED = 2
    CRUST = 3
    ARC_HOST = 4
    AUTHOR = 5
    OBSERVATION = 6


@dataclass(frozen=True)
class ContactRegister:
    """An interval belongs to a single edge and pixel, not necessarily a unique pixel."""

    edge_vertices: np.ndarray
    edge_plates: np.ndarray
    parent_edge: np.ndarray
    pixel: np.ndarray
    arcs_xyz: np.ndarray
    toward_second_xyz: np.ndarray
    length_km: np.ndarray
    closing_cm_yr: np.ndarray
    sliding_cm_yr: np.ndarray
    probe_km: np.ndarray
    probe_plates: np.ndarray
    probe_sources: np.ndarray
    probe_labels: np.ndarray
    arc_source: np.ndarray
    kind: np.ndarray
    upper_side: np.ndarray
    polarity_basis: np.ndarray
    arc_xyz: np.ndarray
    arc_reachable: np.ndarray

    @property
    def sides(self) -> np.ndarray:
        return np.take(self.edge_plates, self.parent_edge, axis=0)

    @property
    def centres(self) -> np.ndarray:
        return _unit(self.arcs_xyz.sum(axis=1))

    def crust_pair(self, scale: int) -> np.ndarray:
        """Report OO, OC, CO, CC as 0..3, or 4 where a two-probe pair is ambiguous."""
        band = slice(2 * scale, 2 * scale + 2)
        host = self.probe_plates[:, band]
        land = self.probe_sources[:, band] > 0
        valid = (host == self.sides[:, None]).all(axis=(1, 2))
        stable = valid & (land[:, 0] == land[:, 1]).all(axis=1)
        return np.where(stable, 2 * land[:, 0, 0] + land[:, 0, 1], 4)


def joined_sections(
    contacts: ContactRegister, sections: list[np.ndarray], *, directed: bool
) -> Iterator[np.ndarray]:
    """Join touching intervals of the same plate pair, stopping at gaps and junctions."""
    vertices: dict[tuple[object, ...], list[int]] = {}
    for number, part in enumerate(sections):
        first = part[0]
        pair = contacts.edge_plates[contacts.parent_edge[first]]
        upper = contacts.upper_side[first] if directed else int(pair[0] > pair[1])
        for xyz in (contacts.arcs_xyz[first, 0], contacts.arcs_xyz[part[-1], 1]):
            key = (pair[upper], pair[1 - upper], *xyz.round(9))
            vertices.setdefault(key, []).append(number)
    edges = [pair for pair in vertices.values() if len(pair) == 2]
    rows, cols = np.array(edges, dtype=int).reshape(-1, 2).T
    graph = coo_matrix((np.ones(len(rows)), (rows, cols)), shape=(len(sections),) * 2)
    count, labels = connected_components(graph, directed=False)
    for group in range(count):
        yield np.concatenate([sections[index] for index in np.flatnonzero(labels == group)])


def _probe(
    atlas: TerraneAtlas,
    centres: np.ndarray,
    toward: np.ndarray,
    widths_rad: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    shape = (len(centres), len(widths_rad), 2)
    hosts = np.empty(shape, dtype=np.int32)
    owners = np.empty(shape, dtype=np.int32)
    labels = np.empty(shape, dtype=np.uint8)
    for slot, width in enumerate(widths_rad):
        phase = width * np.array([-1.0, 1.0])[None, :, None]
        points = (np.cos(phase) * centres[:, None] + np.sin(phase) * toward[:, None]).reshape(-1, 3)
        hosts[:, slot] = atlas.plates_at(points).reshape(-1, 2)
        owner, core, changed = atlas.sample(points)
        owners[:, slot] = owner.reshape(-1, 2)
        classes = np.where(changed, 2, np.where(core, 1, 3 * (owner > 0)))
        labels[:, slot] = classes.reshape(-1, 2)
    return hosts, owners, labels


def _classify(closing: np.ndarray, sliding: np.ndarray, land: np.ndarray) -> np.ndarray:
    motion = np.array(
        [
            classify_boundary(normal, abs(slip), speed)
            for normal, slip, speed in zip(
                closing, sliding, np.hypot(closing, sliding), strict=True
            )
        ]
    )
    kind = np.full(len(land), ContactKind.TRANSFORM, dtype=np.uint8)
    convergent = motion == "convergent"
    divergent = motion == "divergent"
    count = land.sum(axis=1)
    kind[convergent & (count == 2)] = ContactKind.COLLISION
    kind[convergent & (count == 1)] = ContactKind.CONTINENTAL_ARC
    kind[convergent & (count == 0)] = ContactKind.ISLAND_ARC
    kind[divergent & (count == 0)] = ContactKind.RIDGE
    kind[divergent & (count > 0)] = ContactKind.RIFT
    return kind


def _arc_sources(
    atlas: TerraneAtlas,
    centres: np.ndarray,
    normal: np.ndarray,
    sides: np.ndarray,
    subduction: np.ndarray,
    *,
    distance_rad: float,
    step_rad: float,
    reachable: np.ndarray | None = None,
) -> np.ndarray:
    """Look inland along the normal without crossing another plate or a second sea."""
    result = np.zeros_like(sides, dtype=np.int32)
    rows = np.flatnonzero(subduction)
    if not len(rows) or distance_rad <= 0:
        return result
    signs = np.array([-1.0, 1.0])[None, :, None]
    axis = centres[rows, None] * np.cos(distance_rad)
    targets = axis + normal[rows, None] * signs * np.sin(distance_rad)
    points = targets.reshape(-1, 3)
    owner = atlas.sources_at(points).reshape(-1, 2)
    hosts = atlas.plates_at(points).reshape(-1, 2)
    candidates = hosts == sides[rows]
    if reachable is None:
        candidates &= owner > 0
    row, side = np.nonzero(candidates)
    steps = max(1, int(np.ceil(distance_rad / step_rad)))
    phase = (np.arange(steps) + 0.5)[:, None] * (distance_rad / steps)
    batch_size = max(1, 250_000 // steps)
    for start in range(0, len(row), batch_size):
        batch = slice(start, start + batch_size)
        index = rows[row[batch]]
        column = side[batch]
        direction = normal[index] * (2 * column[:, None] - 1)
        path = centres[index, None] * np.cos(phase) + direction[:, None] * np.sin(phase)
        samples = path.reshape(-1, 3)
        plate = atlas.plates_at(samples).reshape(-1, steps)
        land = atlas.sources_at(samples).reshape(-1, steps) > 0
        same_plate = (plate == sides[index, column, None]).all(axis=1)
        target = owner[row[batch], column]
        strait = (land[:, :-1] & ~land[:, 1:]).any(axis=1) | (land[:, -1] & (target == 0))
        valid = same_plate & ~strait
        result[index, column] = np.where(valid, target, 0)
        if reachable is not None:
            reachable[index, column] = valid
    return result


def _polarity(
    kind: np.ndarray,
    sides: np.ndarray,
    land: np.ndarray,
    arc_source: np.ndarray,
    centres: np.ndarray,
    length: np.ndarray,
    area: np.ndarray,
    omega: np.ndarray,
    declarations: list[SubductionPolarity],
) -> tuple[np.ndarray, np.ndarray]:
    """Resolve a synthetic upper side without treating absolute speed as evidence."""
    upper = np.full(len(kind), -1, dtype=np.int8)
    basis = np.full(len(kind), PolarityBasis.NONE, dtype=np.uint8)
    collision = kind == ContactKind.COLLISION
    larger = (area[sides[:, 1]] > area[sides[:, 0]]) | (
        (area[sides[:, 1]] == area[sides[:, 0]]) & (sides[:, 1] < sides[:, 0])
    )
    upper[collision] = larger[collision]
    basis[collision] = PolarityBasis.PLATE_AREA
    rows = np.flatnonzero((kind == ContactKind.CONTINENTAL_ARC) | (kind == ContactKind.ISLAND_ARC))
    explicit = polarity_at_age(declarations)
    pairs, groups = np.unique(np.sort(sides[rows], axis=1), axis=0, return_inverse=True)
    for group, pair in enumerate(pairs):
        index = rows[groups == group]
        first, second = pair
        source = explicit.get((f"plate_{first:03d}", f"plate_{second:03d}"))
        if source is not None:
            down = first if source.down_going == f"plate_{first:03d}" else second
            upper[index] = sides[index, 0] == down
            basis[index] = PolarityBasis[source.source_kind.upper()]
            continue
        speeds = np.linalg.norm(np.cross(omega[pair], centres[index, None]), axis=2)
        mean = length[index] @ speeds
        upper[index] = sides[index, 1] == pair[np.argmin(mean)]
        basis[index] = PolarityBasis.PAIR_SPEED
        for material, reason in (
            (arc_source > 0, PolarityBasis.ARC_HOST),
            (land, PolarityBasis.CRUST),
        ):
            unique = index[material[index].sum(axis=1) == 1]
            upper[unique] = material[unique, 1]
            basis[unique] = reason
    return upper, basis


def register_contacts(
    state: InitialTectonics,
    *,
    shape: tuple[int, int],
    radius_km: float,
    arc_offset_km: float,
    polarities: list[SubductionPolarity] | None = None,
) -> ContactRegister:
    """Split at normal velocity reversals and pixel edges before observing the two sides."""
    mesh = state.outlines
    geometry = mesh.partition()
    owners = mesh.plate[geometry.neighbours]
    active = owners[:, 0] != owners[:, 1]
    endpoints = geometry.endpoints[active]
    pairs = owners[active]
    left, right = geometry.neighbours[active].T
    toward = geometry.centres[right] - geometry.centres[left]
    relative = state.omega_rad_yr[pairs[:, 0]] - state.omega_rad_yr[pairs[:, 1]]
    sections = contact_motion_sections(
        mesh.vertices[endpoints], toward, relative, radius_km=radius_km
    )
    first, last = sections.endpoints_xyz.transpose(1, 0, 2)
    spans = great_circle_spans(first, last, shape=shape, radius_km=radius_km)
    keep = spans.stop_km - spans.start_km > 1e-9
    section = spans.arc[keep]
    parent = sections.parent_edge[section]
    axis = _unit(np.cross(first, last - first))
    tangent = np.cross(axis, first)
    phase = np.stack((spans.start_km[keep], spans.stop_km[keep]), axis=1)[..., None] / radius_km
    arcs = first[section, None] * np.cos(phase) + tangent[section, None] * np.sin(phase)
    length = spans.stop_km[keep] - spans.start_km[keep]
    normal = axis[section] * np.sign(np.sum(axis[section] * toward[parent], axis=1))[:, None]
    centres = _unit(arcs.sum(axis=1))
    speed = np.sum(np.cross(relative[parent], centres) * normal, axis=1)
    closing = speed * radius_km * 1e5 * np.sinc(length / (2 * np.pi * radius_km))
    sliding = sections.sliding_cm_yr[section]
    integrated = np.bincount(section, weights=closing * length * 10, minlength=len(first))
    if not np.allclose(integrated, sections.net_closing_km2_myr, rtol=2e-11, atol=1e-6):
        raise ArithmeticError("Pixel spans do not conserve the signed contact flux")
    widths = np.sqrt(4 * np.pi / np.array([shape[0] * shape[1], 200_000])) * radius_km
    probes = (widths[:, None] * np.array([0.5, 1.0])).ravel()
    hosts, sources, labels = _probe(state.atlas, centres, normal, probes / radius_km)
    land = sources[:, 0] > 0
    outside = hosts[:, 0] != pairs[parent]
    if outside.any():
        land[outside] = state.atlas.sources_at(centres[np.nonzero(outside)[0]]) > 0
    kind = _classify(closing, sliding, land)
    reachable = np.zeros_like(land)
    arc_source = _arc_sources(
        state.atlas,
        centres,
        normal,
        pairs[parent],
        (kind == ContactKind.ISLAND_ARC) | (kind == ContactKind.CONTINENTAL_ARC),
        distance_rad=arc_offset_km / radius_km,
        step_rad=widths[0] / radius_km,
        reachable=reachable,
    )
    upper, basis = _polarity(
        kind,
        pairs[parent],
        land,
        arc_source,
        centres,
        length,
        np.bincount(mesh.plate, weights=geometry.area_sr),
        state.omega_rad_yr,
        polarities or [],
    )
    rows = np.arange(len(upper))
    kind[arc_source[rows, upper] > 0] = ContactKind.CONTINENTAL_ARC
    angle = arc_offset_km / radius_km
    arc_xyz = centres * np.cos(angle) + normal * (2 * upper[:, None] - 1) * np.sin(angle)
    arc_reachable = reachable[rows, upper]
    arc_xyz[~arc_reachable] = 0
    return ContactRegister(
        endpoints,
        pairs,
        parent,
        spans.pixel[keep],
        arcs,
        normal,
        length,
        closing,
        sliding,
        probes,
        hosts,
        sources,
        labels,
        arc_source,
        kind,
        upper,
        basis,
        arc_xyz,
        arc_reachable,
    )
