"""A display graph over nested native river grids. Never changes the water ledger."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np

from .cube_drainage import _crossings, _indices, _parent_ids
from .cube_grid import cap_candidates, pixel_directions, pixel_stencils
from .prog_erosion import REGIME_ACTIVE_DISCHARGE_M3S
from .pyramid_view import _geometry, project_cube_pixels
from .td_canvas import unit_vectors

if TYPE_CHECKING:
    from .cube_drainage import CubeDrainage
    from .cube_grid import CubeLevel
    from .cube_pair import CubePair
    from .terrain_pyramid import TerrainPyramid
    from .world_hydrology import WorldWater


@dataclass
class _Layer:
    """Local pixel IDs and drawing-only receivers in the combined node array."""

    start: int
    pixels: np.ndarray
    receiver: np.ndarray
    channels: np.ndarray
    flow: np.ndarray
    seasonal: np.ndarray
    lake: np.ndarray | None = None


def root_angle(size: int) -> float:
    return min(math.pi / 2, 256 * math.pi / (2 * size))


def _root(water: WorldWater, size: int, view: dict[str, float]) -> _Layer:
    # Read only a cap of the memory-mapped world. Its radius covers the 720 m
    # context and a margin of global rivers, without downloading a global graph.
    from .world_hydrology import OCEAN

    center = unit_vectors(np.asarray(view["lat"]), np.asarray(view["lon"]))
    angle = root_angle(size)
    chord = 2 * math.sin(angle / 2)
    groups = []
    for ids in cap_candidates(center, angle, size):
        groups.append(ids[np.linalg.norm(pixel_directions(ids, size) - center, axis=1) <= chord])
    pixels = np.concatenate(groups)
    bodies = water.bodies.ravel()[pixels]
    receiver = _indices(pixels, water.receiver.ravel()[pixels])
    receiver[bodies < 0] = -1
    return _Layer(
        0,
        pixels,
        receiver,
        bodies > 0,
        water.discharge_m3s.ravel()[pixels],
        water.active_months.ravel()[pixels] < 12,
        (bodies < 0) & (bodies != OCEAN),
    )


def _attach(parent: _Layer, patch: CubeDrainage, level: CubeLevel) -> _Layer:
    """Replace whole parent cells, then use exactly the contacts used by route_tiles."""
    start = parent.start + len(parent.pixels)
    cells = _parent_ids(patch.pixels, level.size, level.ratio)
    covered = _indices(cells, parent.pixels) >= 0
    old = parent.receiver - parent.start
    local = (old >= 0) & (old < len(parent.pixels))
    donors = np.flatnonzero(local & ~covered)
    donors = donors[covered[old[donors]]]
    if donors.size:
        targets = parent.pixels[old[donors]]
        # Only the receiving parent pixels can supply a low contact. Retain
        # native index order for equal heights, including across cube faces.
        slots = np.flatnonzero(np.isin(cells, targets))
        rim = pixel_stencils(patch.pixels[slots], level.size).reshape(-1, 9)
        contact = _crossings(cells[slots], rim, patch.ground_m[slots], level.size, level.ratio)
        incoming = [
            contact[(int(t), int(s))] for t, s in zip(targets, parent.pixels[donors], strict=True)
        ]
        parent.receiver[donors] = start + slots[incoming]
    if parent.lake is not None:
        parent.lake[covered] = False
    parent.channels[covered] = False
    parent.receiver[covered] = -1

    # A return_index can skip a long exterior reach. The physical link is the
    # first outside parent pixel even when this flow later re-enters the patch.
    links = np.where(patch.receiver >= 0, patch.receiver + start, -1)
    exits = patch.outside_parent >= 0
    tail = _indices(parent.pixels, patch.outside_parent[exits])
    links[exits] = np.where(tail >= 0, parent.start + tail, -1)
    return _Layer(
        start,
        patch.pixels,
        links,
        patch.registered(),
        patch.discharge_m3s,
        np.asarray((patch.monthly_m3s < REGIME_ACTIVE_DISCHARGE_M3S).any(axis=1)),
    )


def _edges(layers: list[_Layer], sheet: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Keep positive downstream paths across a change in the channel threshold."""
    links = np.concatenate([layer.receiver for layer in layers])
    active = np.concatenate([layer.channels for layer in layers]) & (links >= 0)
    wet = np.concatenate([layer.flow > 0 for layer in layers]) & (links >= 0)
    # Only the surroundings can gain low-flow connectors. The original
    # sheet and its interpolation rim must retain their published mask.
    finest = layers[-1]
    slots = _indices(finest.pixels, sheet)
    if np.any(slots < 0):
        raise ValueError("Missing chart pixels")
    wet[finest.start + slots] = False
    pending = links[active]
    while pending.size:
        extra = pending[~active[pending] & wet[pending]]
        active[extra] = True
        pending = links[extra]
    sources = np.flatnonzero(active)
    return sources, links[sources]


def _spill_contacts(
    water: WorldWater, root: _Layer | None, size: int, drawn: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Extend visible outlets to an adjacent cell of the same overflowing lake.

    The budget records the first land cell, not a channel through the lake.
    Prefer a shared edge to a corner. Never cross into a replaced root cell.
    """
    outlets = water.lake_outlets if root is None else _indices(root.pixels, water.lake_outlets)
    live = (water.lake_outflow_m3s > 0) & np.isin(outlets, drawn)
    ids = np.flatnonzero(live)
    rim = pixel_stencils(water.lake_outlets[ids], size).reshape(-1, 9)
    rim = rim[:, [1, 3, 5, 7, 0, 2, 6, 8]]
    touching = (rim >= 0) & (water.bodies.ravel()[rim] == -ids[:, None] - 1)
    slots = rim
    if root is not None:
        slots = _indices(root.pixels, rim)
        assert root.lake is not None
        touching &= (slots >= 0) & root.lake[slots]
    rows = np.flatnonzero(touching.any(axis=1))
    lake = slots[rows, touching[rows].argmax(axis=1)]
    return lake, outlets[ids[rows]], water.lake_outflow_m3s[ids[rows]]


def river_chart(
    store: TerrainPyramid, pair: CubePair, data: dict[str, Any], depth: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Project each shared endpoint once, using its own level's pixel geometry."""
    grid = store.grid
    assert grid is not None
    layers = [_root(store.water, grid.level(1).size, data["view"])]
    for d in range(2, depth + 1):
        layers.append(_attach(layers[-1], pair.read(d), grid.level(d)))
    # The registered mask only applies at its own native resolution.
    sheet = data["pixels"] if grid.level(depth).size == data["grid"]["face_pixels"] else []
    sources, targets = _edges(layers, np.asarray(sheet, dtype=np.int64))
    lake, outlet, spill = _spill_contacts(
        store.water, layers[0], grid.level(1).size, sources[sources < len(layers[0].pixels)]
    )
    if lake.size:
        sources = np.concatenate([sources, lake])
        targets = np.concatenate([targets, outlet])
    nodes, inverse = np.unique(np.stack((sources, targets), axis=1), return_inverse=True)
    corners = inverse.reshape(-1, 2)
    positions = np.empty((len(nodes), 2))
    tiers = np.empty(len(nodes), dtype=np.uint8)
    flow = np.empty(len(nodes))
    seasonal = np.empty(len(nodes), dtype=bool)
    window = _geometry(data)
    for d, layer in enumerate(layers, 1):
        first, last = np.searchsorted(nodes, [layer.start, layer.start + len(layer.pixels)])
        slots = nodes[first:last] - layer.start
        x, y = project_cube_pixels(window, layer.pixels[slots], grid.level(d).size)
        positions[first:last] = np.column_stack((x, y))
        tiers[first:last] = d
        flow[first:last] = layer.flow[slots]
        seasonal[first:last] = layer.seasonal[slots]
    if lake.size:
        contacts = np.searchsorted(nodes, lake)
        flow[contacts] = spill
        seasonal[contacts] = layers[0].seasonal[outlet]
    # The height raster loses its last interpolation stencil at the rim. Use
    # actual native coverage up to the contact, including this last row.
    spans = [math.inf] + [
        512 * math.pi * grid.radius_km / (2 * grid.level(d).size) for d in range(1, depth + 1)
    ]
    inside = np.max(np.abs(positions), axis=1) <= np.asarray(spans)[tiers]
    corners = corners[inside[corners].all(axis=1)]
    heads = corners[:, 0]
    return positions[corners], flow[heads], seasonal[heads], tiers[corners]


def overview_rivers(water: WorldWater, size: int) -> dict[str, bytes]:
    """Shared global reaches in degrees. No per-window geometry or client-side routing."""
    source = np.flatnonzero(water.bodies.ravel() > 0)
    lake, outlet, spill = _spill_contacts(water, None, size, source)
    target = np.concatenate([water.receiver.ravel()[source], outlet])
    flow = np.concatenate([water.discharge_m3s.ravel()[source], spill])
    seasonal = water.active_months.ravel()[np.concatenate([source, outlet])] < 12
    nodes, edges = np.unique(
        np.stack([np.concatenate([source, lake]), target], axis=1), return_inverse=True
    )
    x, y, z = pixel_directions(nodes, size).T
    positions = np.degrees(np.column_stack([np.arcsin(z), np.arctan2(y, x)]))
    return {
        "positions": positions.astype("<f4").tobytes(),
        "edges": edges.astype("<u4").tobytes(),
        "flow": flow.astype("<f4").tobytes(),
        "regime": seasonal.astype("u1").tobytes(),
    }
