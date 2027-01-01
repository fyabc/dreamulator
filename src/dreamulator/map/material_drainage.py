"""Reconnect tributaries displaced by short ridges on the encoded native surface."""

from __future__ import annotations

import numpy as np

from ._kernel_runtime import njit
from .cube_hydrology import components, face_areas_km2, halo
from .pipeline_types import TerrainAdvanced


@njit(cache=True, inline="always")
def _neighbours(table: np.ndarray, cell: int) -> tuple[int, ...]:
    """Read neighbours in raster order, using the unfolded halo only at face seams."""
    size = table.shape[1] - 2
    face, local = divmod(cell, size**2)
    row, col = divmod(local, size)
    if 0 < row < size - 1 and 0 < col < size - 1:
        above, below = cell - size, cell + size
        return (above - 1, above, above + 1, cell - 1, cell + 1, below - 1, below, below + 1)
    halo_face = table[face]
    return (
        halo_face[row, col],
        halo_face[row, col + 1],
        halo_face[row, col + 2],
        halo_face[row + 1, col],
        halo_face[row + 1, col + 2],
        halo_face[row + 2, col],
        halo_face[row + 2, col + 1],
        halo_face[row + 2, col + 2],
    )


@njit(cache=True)
def _paths(
    bed: np.ndarray, terminals: np.ndarray, table: np.ndarray, floor: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Flood uint16 relief with a FIFO queue per spill elevation, lowest first."""
    head = np.full(65536, -1, np.int32)
    tail = head.copy()
    link = np.full(len(bed), -1, np.int32)
    parent = np.full(len(bed), -1, np.int32)
    level = bed.copy()
    order = np.empty(len(bed) - np.count_nonzero(terminals), np.int32)
    for cell in range(len(bed)):
        if terminals[cell]:
            level[cell] = floor
            continue
        for other in _neighbours(table, cell):
            if other >= 0 and terminals[other]:
                parent[cell] = other
                code = max(floor, int(bed[cell]))
                level[cell] = code
                if tail[code] < 0:
                    head[code] = cell
                else:
                    link[tail[code]] = cell
                tail[code] = cell
                break
    cursor = 0
    for code in range(len(head)):
        cell = head[code]
        while cell >= 0:
            order[cursor] = cell
            cursor += 1
            for other in _neighbours(table, cell):
                if other < 0 or terminals[other] or parent[other] >= 0:
                    continue
                parent[other] = cell
                target = max(code, int(bed[other]))
                level[other] = target
                if tail[target] < 0:
                    head[target] = other
                else:
                    link[tail[target]] = other
                tail[target] = other
            cell = link[cell]
    if cursor != len(order):
        raise ValueError("Unreachable terrain outlet")
    return order, parent, level


@njit(cache=True)
def _grade(bed: np.ndarray, order: np.ndarray, parent: np.ndarray, area: np.ndarray) -> float:
    """Pool adverse steps into their downstream reach at the area-weighted bed level."""
    group = np.arange(len(bed), dtype=np.int32)
    mass = np.zeros(len(bed))
    height = bed.astype(np.float64)
    for cell in order:
        mass[cell] = area[cell % area.size]
        lower = parent[cell]
        while mass[lower] > 0:
            while group[lower] != lower:
                group[lower] = group[group[lower]]
                lower = group[lower]
            if height[lower] <= height[cell]:
                break
            combined = mass[cell] + mass[lower]
            height[cell] += (height[lower] - height[cell]) * mass[lower] / combined
            mass[cell] = combined
            group[lower] = cell
            parent[cell] = parent[lower]
            lower = parent[cell]
    moved = 0.0
    for cell in order[::-1]:
        group[cell] = group[group[cell]]
        change = height[group[cell]] - bed[cell]
        moved += max(0.0, change) * area[cell % area.size]
        bed[cell] = np.rint(height[group[cell]])
    return moved


@njit(cache=True)
def _retain_storage(
    bed: np.ndarray,
    graded: np.ndarray,
    inherited: np.ndarray,
    order: np.ndarray,
    parent: np.ndarray,
    area: np.ndarray,
) -> float:
    """Scale cuts and fills together on each connected level reach, reusing parent for reach IDs."""
    proposed = np.zeros(len(bed))
    excess = np.zeros(len(bed))
    for cell in order:
        lower = parent[cell]
        reach = parent[lower] if graded[lower] == graded[cell] and parent[lower] >= 0 else cell
        parent[cell] = reach
        fill = float(graded[cell]) - bed[cell]
        if fill > 0:
            weight = area[cell % area.size]
            proposed[reach] += weight * fill
            excess[reach] += weight * max(0.0, fill - inherited[cell])
    moved = 0.0
    for cell in order:
        reach = parent[cell]
        if proposed[reach] > 0:
            change = (float(graded[cell]) - bed[cell]) * excess[reach] / proposed[reach]
            moved += max(change, 0.0) * area[cell % area.size]
            bed[cell] = np.rint(bed[cell] + change)
    return moved


def reconnect(
    codes: np.ndarray, before: np.ndarray, radius_km: float, offset_m: float, step_m: float
) -> float:
    """Reconnect displaced tributaries while allowing for pre-existing basin storage."""
    size = codes.shape[1]
    source = before.ravel()
    terminals = source <= -offset_m / step_m
    if not terminals.any() or terminals.all():
        return 0.0
    table = halo(size)
    inherited = _paths(source, terminals, table, 0)[2]
    np.subtract(inherited, source, out=inherited, where=~terminals)
    bed = codes.ravel()
    order, parent, graded = _paths(bed, terminals, table, 0)
    del table, terminals
    graded[:] = bed
    area = face_areas_km2(size, radius_km).ravel()
    _grade(graded, order, parent.copy(), area)
    moved = _retain_storage(bed, graded, inherited, order, parent, area)
    return float(moved * step_m / 1000)


@njit(cache=True)
def _spill_load(
    bed: np.ndarray, level: np.ndarray, order: np.ndarray, receiver: np.ndarray, area: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Stop propagating the spill correction below the mean contributing basin floor."""
    load = np.zeros(len(bed))
    moment = np.zeros(len(bed))
    for cell in order[::-1]:
        if bed[cell] < level[cell]:
            weight = area[cell % area.size]
            load[cell] += weight
            moment[cell] += bed[cell] * weight
        if load[cell] == 0:
            continue
        lower = receiver[cell]
        if level[lower] * load[cell] > moment[cell]:
            load[lower] += load[cell]
            moment[lower] += moment[cell]
        moment[cell] /= load[cell]
    return load, moment


def lower_outlets(
    codes: np.ndarray,
    radius_km: float,
    offset_m: float,
    step_m: float,
    *,
    erosion_my: float = TerrainAdvanced.spill_erosion_my,
) -> float:
    """Estimate incision by reference runoff over impounded terrain, not measured discharge."""
    from ._surface_process_kernels import _spl
    from .cube_grid import pixel_directions
    from .prog_erosion import RUNOFF_REFERENCE_MM
    from .surface_process import SurfaceProcessParams

    if not erosion_my:
        return 0.0
    size = codes.shape[1]
    sea = int(np.floor(-offset_m / step_m))
    area = face_areas_km2(size, radius_km)
    labels, extents = components(codes <= sea, area, False)
    if not extents.any() or np.all(codes <= sea):
        return 0.0
    ocean = labels.ravel() == extents.argmax()
    del labels
    bed = codes.ravel()
    order, receiver, level = _paths(bed, ocean, halo(size), sea)
    flow, bottom = _spill_load(bed, level, order, receiver, area.ravel())
    flow *= RUNOFF_REFERENCE_MM * 1000
    reaches = order[flow[order] > 0]
    del order
    distance = np.zeros(len(bed))
    for start in range(0, len(reaches), 250000):
        ids = reaches[start : start + 250000]
        delta = pixel_directions(ids, size) - pixel_directions(receiver[ids], size)
        distance[ids] = 2000 * radius_km * np.arcsin(np.linalg.norm(delta, axis=1) / 2)
    params = SurfaceProcessParams()
    potential = level.astype(float)
    _spl(
        potential.reshape(-1, size),
        ocean,
        ~ocean,
        reaches,
        receiver,
        flow,
        erosion_my * 1_000_000,
        params.k,
        params.m_exp,
        0.0,
        distance,
    )
    ids = reaches[bed[reaches] > sea]
    revised = np.maximum(sea + 1, np.rint(np.maximum(bottom[ids], potential[ids])))
    cut = np.maximum(0, bed[ids] - revised)
    bed[ids] = bed[ids] - cut
    return float(cut @ area.ravel()[ids % area.size] * step_m / 1000)
