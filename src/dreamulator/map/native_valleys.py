"""Subdivide parent relief into competing tributaries with shared downhill profiles."""

from __future__ import annotations

from dataclasses import dataclass
from itertools import product

import numpy as np
from scipy import ndimage, sparse
from scipy.spatial import Delaunay, cKDTree

from . import _kernel_runtime as numba
from . import native_repair, prog_erosion, river_routing, world_hydrology
from .native_spline import NativeSpline, inherit_detail
from .pipeline_types import DEFAULT_ADVANCED, ValleySettings

Bridge = tuple[int, list[np.ndarray], int]


def ocean_mask(grid: np.ndarray, coastal: bool) -> np.ndarray:
    edge = np.zeros(grid.shape, dtype=bool)
    if not coastal:
        return edge
    edge[[0, -1], :] = True
    edge[:, [0, -1]] = True
    return np.asarray(
        ndimage.binary_propagation(edge & (grid <= 0), structure=np.ones((3, 3)), mask=grid <= 0)
    )


def candidates(
    shape: tuple[int, int], origin: np.ndarray, seed: int, period: int | None = None
) -> np.ndarray:
    points = []
    for row in range(shape[0]):
        stream = np.random.PCG64([seed, origin[0] + row])
        start = int(origin[1]) if period is None else int(origin[1]) % period
        stream.advance(3 * start)
        samples = np.random.Generator(stream).random((shape[1], 3))
        if period is not None and start + shape[1] > period:
            count = start + shape[1] - period
            wrapped = np.random.PCG64([seed, origin[0] + row])
            samples[-count:] = np.random.Generator(wrapped).random((count, 3))
        selected = np.flatnonzero(samples[:, 0] < 0.5)
        points.append(
            np.column_stack((np.full(len(selected), row), selected)) + samples[selected, 1:] - 0.5
        )
    return np.vstack(points)


def downhill(points: np.ndarray, height: np.ndarray, sea: np.ndarray, spacing: float) -> np.ndarray:
    offsets, neighbours = Delaunay(points).vertex_neighbor_vertices
    nodes = np.repeat(np.arange(len(points)), np.diff(offsets))
    lengths = np.linalg.norm(points[nodes] - points[neighbours], axis=1)
    slope = (height[nodes] - height[neighbours]) / lengths
    valid = (slope > 0) & ~sea[nodes] & (lengths < 4 * spacing)
    edges = np.flatnonzero(valid)
    best = edges[np.lexsort((neighbours[edges], -slope[edges], nodes[edges]))]
    sources, first = np.unique(nodes[best], return_index=True)
    target = np.full(len(points), -1, dtype=np.int64)
    target[sources] = neighbours[best[first]]
    return target


def forest(
    base: np.ndarray,
    sea: np.ndarray,
    pitch: np.ndarray,
    areas: np.ndarray,
    origin: np.ndarray,
    seed: int,
    period: int | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    pixels = candidates(base.shape, origin, seed, period)
    points = pixels * pitch
    ground = ndimage.map_coordinates(base, pixels.T, order=1, mode="nearest")
    submerged = ndimage.map_coordinates(sea, pixels.T, order=0, mode="nearest")
    target = downhill(points, ground, submerged, np.sqrt(pitch.prod()))
    land = np.column_stack(np.nonzero(~sea))
    owners = cKDTree(points).query(land * pitch)[1]
    area = areas[land[:, 0]] if areas.ndim == 1 else areas[tuple(land.T)]
    source = np.bincount(owners, area, minlength=len(points))
    support = river_routing.accumulate(target, source)
    if not np.isclose(support[target < 0].sum(), source.sum()):
        raise ValueError("Valley graph dropped contributing area")
    return points, target, support


@numba.njit(cache=True)
def envelopes(
    shape: tuple[int, int],
    pitch: np.ndarray,
    points: np.ndarray,
    target: np.ndarray,
    support: np.ndarray,
    width: np.ndarray,
    depth: np.ndarray,
    minimum: float,
) -> np.ndarray:
    surface = np.zeros(shape)
    for node, end in enumerate(target):
        if end < 0 or support[node] < minimum:
            continue
        north, east = points[node]
        vertical, horizontal = points[end] - points[node]
        length_sq = vertical**2 + horizontal**2
        radius = max(width[node], width[end])
        top = max(0, int(np.ceil((min(north, points[end, 0]) - radius) / pitch[0])))
        left = max(0, int(np.ceil((min(east, points[end, 1]) - radius) / pitch[1])))
        bottom = min(shape[0], int((max(north, points[end, 0]) + radius) / pitch[0]) + 1)
        right = min(shape[1], int((max(east, points[end, 1]) + radius) / pitch[1]) + 1)
        for row in range(top, bottom):
            for col in range(left, right):
                offset_y, offset_x = row * pitch[0] - north, col * pitch[1] - east
                phase = min(
                    1.0, max(0.0, (offset_y * vertical + offset_x * horizontal) / length_sq)
                )
                distance = np.hypot(offset_y - phase * vertical, offset_x - phase * horizontal)
                local_width = width[node] + phase * (width[end] - width[node])
                local_depth = depth[node] + phase * (depth[end] - depth[node])
                surface[row, col] = max(
                    surface[row, col], local_depth * (1 - distance / local_width)
                )
    return surface


def _perturb(
    base: np.ndarray, sea: np.ndarray, areas: np.ndarray, factor: int, waves: np.ndarray
) -> None:
    """Perturb the slope before routing, without changing parent means or the sea floor."""
    from .cube_refinement import aggregate

    drop = np.sqrt(
        ndimage.gaussian_filter(np.square(np.gradient(base.astype(float))).sum(axis=0), factor / 2)
    )
    mask = np.ones_like(base, dtype=float)
    if sea.any():
        distance = ndimage.distance_transform_edt(~sea)
        mask = np.sin(np.minimum(distance / factor, 1) * np.pi / 2) ** 2
    raw = drop * waves * mask
    weights = np.full((len(base) // factor, factor), 1 / factor)
    means = aggregate(raw, areas, factor)
    smooth = NativeSpline.fit(means, weights).render(0, 0, *means.shape)
    result = raw - smooth * mask
    total = aggregate(mask, areas, factor)
    residual = aggregate(result, areas, factor)
    offset = np.divide(residual, total, out=np.zeros_like(total), where=total > 0)
    result -= mask * offset.repeat(factor, axis=0).repeat(factor, axis=1)
    base += 0.5 * result


def _headward(
    base: np.ndarray,
    points: np.ndarray,
    pitch: np.ndarray,
    first: np.ndarray,
    support: np.ndarray,
    factor: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Grow tributaries uphill from outlets and established trunks by first arrival."""
    from .surface_process import SurfaceProcessParams

    spacing = np.sqrt(pitch.prod())
    cells = support / spacing**2
    fixed = (first < 0) | (cells >= 16 * factor**2)
    if fixed.all():
        return first, support
    height = ndimage.map_coordinates(base, (points / pitch).T, order=1, mode="nearest")
    offsets, lower = Delaunay(points).vertex_neighbor_vertices
    upper = np.repeat(np.arange(len(points)), np.diff(offsets))
    length = np.linalg.norm(points[upper] - points[lower], axis=1)
    uphill = ~fixed[upper] & (height[upper] > height[lower]) & (length < 4 * spacing)
    cost = length[uphill] / np.maximum(9, cells[upper[uphill]]) ** SurfaceProcessParams().m_exp
    graph = sparse.csr_matrix(
        (cost, (lower[uphill], upper[uphill])), shape=(len(points), len(points))
    )
    _, previous, _ = sparse.csgraph.dijkstra(
        graph, indices=np.flatnonzero(fixed), min_only=True, return_predecessors=True
    )
    target = np.where(fixed | (previous < 0), first, previous)
    draining = first >= 0
    local = support - np.bincount(first[draining], weights=support[draining], minlength=len(points))
    return target, river_routing.accumulate(target, np.maximum(local, 0))


@dataclass(frozen=True)
class ValleyFloor:
    """Use one unperturbed parent surface for both floor protection and bank retreat."""

    spline_m: np.ndarray
    relief_m: np.ndarray
    sea: np.ndarray

    @classmethod
    def fit(
        cls, parent: np.ndarray, weights: np.ndarray, pitch: np.ndarray, coastal: bool
    ) -> ValleyFloor:
        spline = NativeSpline.fit(parent, weights).render(0, 0, *parent.shape).astype(float)
        relief = cls.shoulders(spline, pitch, weights.shape[1])
        return cls(spline, relief, ocean_mask(spline, coastal))

    @staticmethod
    def shoulders(spline: np.ndarray, pitch: np.ndarray, factor: int) -> np.ndarray:
        step = np.sqrt(pitch.prod())
        radius = factor * step
        relief = np.zeros_like(spline)
        for angle in np.arange(8) * (np.pi / 8):
            offset = np.array([np.cos(angle), np.sin(angle)]) * radius / pitch
            first = ndimage.shift(spline, offset, order=1, mode="nearest")
            second = ndimage.shift(spline, -offset, order=1, mode="nearest")
            np.maximum(relief, np.minimum(first, second) - spline, out=relief)
        return np.asarray(ndimage.gaussian_filter(relief, step / (2 * pitch)))

    def protect(self, raw: np.ndarray, parent: np.ndarray, weights: np.ndarray) -> np.ndarray:
        """Offset only the predicted rise when restoring the excavated parent means."""
        rise = inherit_detail(parent, raw, weights) - self.spline_m
        return np.asarray(
            raw - np.where(self.sea, 0, np.minimum(self.relief_m, np.maximum(0, rise)))
        )

    def bank_cut(self, surface: np.ndarray, pitch: np.ndarray, factor: int) -> np.ndarray:
        """Spread incision only where inherited relief exceeds twice the local RMS detail."""
        delta = self.spline_m - surface
        depth = np.maximum(delta, 0)
        radius = factor * np.sqrt(pitch.prod()) / 2
        scatter = np.sqrt(ndimage.gaussian_filter(delta**2, radius / pitch))
        signal = np.maximum(0, self.relief_m - 2 * scatter)
        bed = np.where(self.sea, 0, np.minimum(depth, self.relief_m))
        bed *= np.divide(signal, self.relief_m, out=np.zeros_like(signal), where=self.relief_m > 0)
        lowered = np.zeros_like(bed)
        radius_sq = pitch.prod() * (factor / 2) ** 2
        for offset in product((-1, 0, 1), repeat=2):
            if offset == (0, 0):
                continue
            weight = max(0, 1 - np.sum((pitch * offset) ** 2) / radius_sq)
            drop = surface - np.roll(surface, offset, axis=(0, 1))
            target = weight * np.roll(bed, offset, axis=(0, 1))
            np.maximum(lowered, np.minimum(drop, target - depth), out=lowered)
        lowered[[0, -1], :] = 0
        lowered[:, [0, -1]] = 0
        return np.where(self.sea, 0, np.minimum(self.relief_m, lowered))


def geometry(
    parent: np.ndarray,
    weights: np.ndarray,
    top_left: tuple[int, int],
    pitch: np.ndarray,
    rows: int,
    radius: float,
    coastal: bool,
    seed: int,
    cell_areas_km2: np.ndarray | None = None,
    waves: np.ndarray | None = None,
    floor: ValleyFloor | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    factor = weights.shape[1]
    if floor is None:
        base = NativeSpline.fit(parent, weights).render(0, 0, *parent.shape)
        sea = ocean_mask(base, coastal)
    else:
        base = floor.spline_m.astype("f4")
        sea = floor.sea
    step = np.sqrt(pitch.prod())
    origin = np.asarray(top_left) * factor
    if cell_areas_km2 is None:
        areas = world_hydrology.pixel_areas_km2(rows * factor, radius)[
            origin[0] : origin[0] + len(base)
        ]
        period: int | None = 2 * rows * factor
    else:
        areas = cell_areas_km2
        period = None
    if waves is not None:
        _perturb(base, sea, areas * 1e6, factor, waves)
    points, target, support = forest(base, sea, pitch, areas * 1e6, origin, seed, period)
    if waves is not None:
        target, support = _headward(base, points, pitch, target, support, factor)
    gradients = np.gradient(base, *pitch)
    roughness = np.sqrt(
        ndimage.gaussian_filter(np.square(gradients).sum(axis=0), step * factor / (2 * pitch))
    )
    slope = ndimage.map_coordinates(roughness, (points / pitch).T, order=1, mode="nearest")
    return base, sea, pitch, points, target, support, slope


def thin(
    points: np.ndarray, target: np.ndarray, cells: np.ndarray, width: np.ndarray, factor: int
) -> np.ndarray:
    nodes = np.flatnonzero((target >= 0) & (cells >= 9))
    edges = points[target[nodes]] - points[nodes]
    centres = points[nodes] + edges / 2
    unit = edges / np.linalg.norm(edges, axis=1)[:, None]
    keep = np.zeros(len(target), dtype=bool)
    if not len(nodes):
        return keep
    pairs = cKDTree(centres).query_pairs(width[nodes].max(), output_type="ndarray")
    left, right = pairs.T
    parallel = np.sum(unit[left] * unit[right], axis=1) > np.cos(np.pi / 6)
    separation = np.linalg.norm(centres[left] - centres[right], axis=1)
    compete = parallel & (separation < np.minimum(width[nodes[left]], width[nodes[right]]))
    siblings = np.where(target >= 0, target, np.arange(len(target)))
    arms = np.stack([nodes, siblings[nodes], siblings[siblings[nodes]]], axis=1)
    nearby = pairs[compete]
    shared = (arms[nearby[:, 0], :, None] == arms[nearby[:, 1], None, :]).any(axis=(1, 2))
    rivals: list[list[int]] = [[] for _ in target]
    for first, second in nodes[nearby[~shared]]:
        rivals[first].append(second)
        rivals[second].append(first)
    for node in nodes[np.argsort(-cells[nodes], kind="stable")]:
        end = target[node]
        if cells[node] >= factor**2:
            keep[node] = True
        elif target[end] < 0 or keep[end]:
            keep[node] = not any(keep[other] for other in rivals[node])
    return keep


def bridges(
    base: np.ndarray,
    sea: np.ndarray,
    protected: np.ndarray,
    native: tuple[int, int] | None,
    pitch: np.ndarray,
    points: np.ndarray,
    target: np.ndarray,
    main: np.ndarray,
    factor: int,
) -> list[Bridge]:
    """Follow open flood receivers to a lower independent trunk within the search span."""
    nodes = np.flatnonzero(main)
    if not len(nodes):
        return []
    downstream = np.where(target < 0, np.arange(len(target)), target)
    for _ in range(len(target).bit_length()):
        downstream = downstream[downstream]
    ends = np.unique(target[nodes])
    sinks = ends[target[ends] < 0]
    tree = cKDTree(points[nodes])
    height = ndimage.map_coordinates(base, (points / pitch).T, order=1, mode="nearest")
    _, _, receiver = prog_erosion.priority_flood(base, ~sea, eps=0, native_rows=native)
    links = receiver.ravel()
    step = np.sqrt(pitch.prod())
    paths: list[Bridge] = []
    blocked = sea | protected
    for sink in sinks:
        pixel = np.rint(points[sink] / pitch).astype(int)
        if blocked[tuple(pixel)]:
            continue
        cursor = np.ravel_multi_index(pixel, base.shape)
        path: list[np.ndarray] = []
        distance = 0.0
        previous = points[sink]
        while links[cursor] >= 0:
            cursor = links[cursor]
            location = np.array(np.unravel_index(cursor, base.shape)) * pitch
            distance += float(np.linalg.norm(location - previous))
            if distance > factor * step or blocked.flat[cursor]:
                break
            previous = location
            choices = tree.query_ball_point(location, step)
            eligible = [nodes[index] for index in choices if height[nodes[index]] < height[sink]]
            eligible = [node for node in eligible if downstream[node] != sink]
            if eligible:
                end = min(
                    eligible, key=lambda node: (np.linalg.norm(points[node] - location), node)
                )
                paths.append((sink, path, end))
                break
            path.append(location)
    return paths


def extend(
    points: np.ndarray,
    target: np.ndarray,
    width: np.ndarray,
    depth: np.ndarray,
    paths: list[Bridge],
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    added = sum(len(path) for _, path, _ in paths)
    edges = np.pad(target, (0, added), constant_values=-1)
    locations = np.pad(points, ((0, added), (0, 0)))
    sizes = np.pad(np.column_stack((width, depth)), ((0, added), (0, 0)))
    offset = len(target)
    for start, path, end in paths:
        chain = np.r_[start, np.arange(offset, offset + len(path)), end]
        edges[chain[:-1]] = chain[1:]
        offset += len(path)
        if not path:
            continue
        locations[chain[1:-1]] = path
        distance = np.cumsum(np.linalg.norm(np.diff(locations[chain], axis=0), axis=1))
        fraction = distance[:-1, None] / distance[-1]
        sizes[chain[1:-1]] = sizes[start] + fraction * (sizes[end] - sizes[start])
    river_routing.accumulate(edges, np.ones(len(edges)))
    return locations, edges, sizes[:, 0], sizes[:, 1]


def samples(pixels: np.ndarray, shape: tuple[int, int]) -> sparse.csr_matrix:
    clipped = np.clip(pixels, 0, np.array(shape) - 1)
    origin = np.minimum(clipped.astype(int), np.array(shape) - 2)
    delta = clipped - origin
    corners = np.array([[0, 0], [0, 1], [1, 0], [1, 1]])
    columns = np.ravel_multi_index((origin[:, None] + corners).transpose(2, 0, 1), shape)
    weights = np.prod(np.where(corners, delta[:, None], 1 - delta[:, None]), axis=2)
    return sparse.csr_matrix(
        (weights.ravel(), columns.ravel(), np.arange(0, weights.size + 1, 4)),
        shape=(len(pixels), int(np.prod(shape))),
    )


def fit_banks(
    raw: np.ndarray,
    parent: np.ndarray,
    weights: np.ndarray,
    sea: np.ndarray,
    pitch: np.ndarray,
    points: np.ndarray,
    target: np.ndarray,
    main: np.ndarray,
) -> np.ndarray:
    """Constrain bilinear valley samples jointly and spread edits to adjacent banks."""
    nodes = np.flatnonzero(main)
    if not len(nodes):
        return raw
    sampler = samples(points / pitch, raw.shape)
    grades = sampler[nodes] - sampler[target[nodes]]
    indices = np.unique(grades.indices)
    indices = indices[~sea.ravel()[indices]]
    if not len(indices):
        return raw
    coords = np.column_stack(np.unravel_index(indices, raw.shape)) * pitch
    pixels = np.column_stack(np.nonzero(~sea))
    radius = 2 * np.sqrt(pitch.prod())
    kernel = cKDTree(pixels * pitch).sparse_distance_matrix(
        cKDTree(coords), radius, output_type="coo_matrix"
    )
    fraction = kernel.data / radius
    kernel.data = (1 - fraction) ** 4 * (1 + 4 * fraction)
    bank = kernel.tocsr()
    local = bank[np.searchsorted(np.flatnonzero(~sea), indices)]
    recover = sparse.linalg.factorized(local.tocsc())
    matrix = grades[:, indices]
    result = raw.copy()
    for _ in range(8):
        grid = inherit_detail(parent, result, weights)
        deficit = -(grades @ grid.ravel())
        if deficit.max() <= 0:
            break
        change = native_repair._solve_grades(
            matrix,
            deficit + native_repair._tolerance(grid),
            lambda vector: local @ vector,
            junction=True,
        )
        if change is None:
            raise ValueError("Non-finite valley profile")
        result[~sea] += bank @ recover(change)
    return result


@numba.njit(cache=True)
def principal_donors(links: np.ndarray, support: np.ndarray, levels: np.ndarray) -> np.ndarray:
    donors = np.full(links.size, -1, dtype=np.int64)
    for cell, target in enumerate(links):
        if target < 0:
            continue
        old = donors[target]
        if (
            old < 0
            or support[cell] > support[old]
            or (support[cell] == support[old] and levels[cell] < levels[old])
        ):
            donors[target] = cell
    return donors


@numba.njit(cache=True)
def profiles(
    links: np.ndarray,
    support: np.ndarray,
    levels: np.ndarray,
    points: np.ndarray,
    factor: int,
    exponent: float,
    blocked: np.ndarray,
    head_cells: int,
    reach: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    donors = principal_donors(links, support, levels)
    edges = np.full(links.size, -1, dtype=np.int64)
    depth = np.zeros(links.size)
    limited = np.zeros(links.size)
    heads = np.zeros(links.size, dtype=np.bool_)
    for node in range(links.size):
        if blocked[node] or not head_cells <= support[node] < factor**2:
            continue
        if donors[node] < 0 or support[donors[node]] >= head_cells:
            continue
        source = node
        while donors[source] >= 0 and not blocked[donors[source]]:
            source = donors[source]
        if source == node:
            continue
        channel = [source]
        distance = [0.0]
        cursor = source
        while support[cursor] < factor**2 and links[cursor] >= 0:
            end = links[cursor]
            if blocked[end] or levels[end] >= levels[cursor]:
                break
            step = np.hypot(points[end, 0] - points[cursor, 0], points[end, 1] - points[cursor, 1])
            distance.append(distance[-1] + step / support[cursor] ** exponent)
            channel.append(end)
            if donors[end] != cursor:
                break
            cursor = end
        if len(channel) < 3 or support[channel[-1]] <= support[node]:
            continue
        heads[node] = True
        drop = levels[source] - levels[channel[-1]]
        fraction = reach / (reach + distance[-1])
        for index in range(len(channel) - 1):
            cell = channel[index]
            edges[cell] = channel[index + 1]
            target = levels[source] - drop * distance[index] / distance[-1]
            depth[cell] = max(0.0, levels[cell] - target)
            limited[cell] = depth[cell] * fraction
    return edges, depth, limited, heads


def retreat(
    raw: np.ndarray,
    top: int,
    pitch: np.ndarray,
    factor: int,
    rows: int,
    exponent: float,
    reach: float,
    head_cells: int,
    sea: np.ndarray,
    *,
    local_metric: bool = False,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    native = None if local_metric else (top * factor, rows * factor)
    filled, _, links = prog_erosion.priority_flood(raw, ~sea, eps=0, native_rows=native)
    blocked = sea | (filled > raw)
    blocked[[0, -1], :] = True
    blocked[:, [0, -1]] = True
    links = links.ravel().copy()
    links[blocked.ravel()] = -1
    support = river_routing.accumulate(links, np.ones(raw.size)).ravel()
    points = np.indices(raw.shape).reshape(2, -1).T * pitch
    edges, depth, limited, heads = profiles(
        links, support, raw.ravel(), points, factor, exponent, blocked.ravel(), head_cells, reach
    )
    width = (
        np.sqrt(pitch.prod()) * np.sqrt(3.0) * np.cbrt(np.minimum(support, factor**2) / head_cells)
    )
    cut = envelopes(raw.shape, pitch, points, edges, support, width, depth, 1)
    partial = envelopes(raw.shape, pitch, points, edges, support, width, limited, 1)
    cut[blocked] = 0
    partial[blocked] = 0
    return cut, partial, heads.reshape(raw.shape)


def below_junction(target: np.ndarray, kept: np.ndarray) -> np.ndarray:
    """Start the initial cut downstream of the first surviving confluence."""
    links = np.where(kept, target, -1)
    donors = np.bincount(links[links >= 0], minlength=len(target))
    upstream = river_routing.accumulate(links, (donors >= 2).astype(float))
    return np.asarray(kept & (upstream > 0))


def complete_heads(
    points: np.ndarray,
    edges: np.ndarray,
    active: np.ndarray,
    width: np.ndarray,
    kept: np.ndarray,
    cells: np.ndarray,
) -> np.ndarray:
    """Extend just the strongest upstream arm of each group shorter than its diameter."""
    nodes = np.flatnonzero(active & (edges >= 0))
    terminal = np.where(active & (edges >= 0), edges, np.arange(len(edges)))
    for _ in range(len(edges).bit_length()):
        terminal = terminal[terminal]
    lengths = np.linalg.norm(points[edges[nodes]] - points[nodes], axis=1)
    remaining = np.zeros(len(edges))
    diameter = 2 * np.maximum(width[nodes], width[edges[nodes]])
    np.maximum.at(remaining, terminal[nodes], diameter)
    remaining -= np.bincount(terminal[nodes], lengths, minlength=len(edges))
    incoming = np.bincount(edges[nodes], minlength=len(edges))
    count = len(kept)
    heads = np.flatnonzero(active[:count] & kept & (incoming[:count] == 0))
    donors = principal_donors(np.where(kept, edges[:count], -1), cells, -cells)
    selected = active.copy()
    for head in heads[np.argsort(-cells[heads], kind="stable")]:
        root = terminal[head]
        while remaining[root] > 0 and donors[head] >= 0:
            donor = donors[head]
            selected[donor] = True
            remaining[root] -= np.linalg.norm(points[donor] - points[head])
            head = donor
        remaining[root] = 0
    return selected


def shape_valleys(
    parent: np.ndarray,
    weights: np.ndarray,
    top_left: tuple[int, int],
    pitch: np.ndarray,
    rows: int,
    radius: float,
    coastal: bool,
    seed: int,
    cell_areas_km2: np.ndarray | None = None,
    waves: np.ndarray | None = None,
    graded: bool = False,
    settings: ValleySettings = DEFAULT_ADVANCED.valleys_720m,
    floor: ValleyFloor | None = None,
) -> np.ndarray:
    """Use area to select tributaries, then fit banks on the parent-conserving surface."""
    if waves is not None and settings.slope_perturbation != 1:
        waves = waves * settings.slope_perturbation
    base, sea, _, points, target, support, slope = geometry(
        parent, weights, top_left, pitch, rows, radius, coastal, seed, cell_areas_km2, waves, floor
    )
    factor = weights.shape[1]
    step = np.sqrt(pitch.prod())
    cells = support / step**2
    width = step * np.clip(np.sqrt(3) * np.cbrt(cells / 9), 1, factor)
    depth = 4 * slope * step * np.clip(cells**0.25, 1, factor / 2)
    width *= settings.incision_width
    depth *= settings.incision_depth
    kept = thin(points, target, cells, width, factor)
    keep = below_junction(target, kept) if graded else kept
    main = keep & (cells >= factor**2)
    top = top_left[0]
    native = (top, rows) if cell_areas_km2 is None else None
    filled, _, _ = prog_erosion.priority_flood(
        parent, ~ocean_mask(parent, coastal), eps=0, native_rows=native
    )
    depth_m = filled.reshape(parent.shape) - parent
    labels, count = ndimage.label(depth_m > 0, np.ones((3, 3)))
    if cell_areas_km2 is None:
        areas = world_hydrology.pixel_areas_km2(rows, radius)[top : top + len(parent), None]
    else:
        areas = cell_areas_km2.reshape(len(parent), factor, -1, factor).sum(axis=(1, 3))
    sizes = np.bincount(
        labels.ravel(), np.broadcast_to(areas, parent.shape).ravel(), minlength=count + 1
    )
    deep = np.unique(labels[depth_m > prog_erosion.LAKE_MIN_FILL_M])
    lakes = world_hydrology.classify_lakes(sizes, deep)[labels] > 0
    protected = lakes.repeat(factor, 0).repeat(factor, 1)
    paths = bridges(
        base,
        sea,
        protected,
        (top * factor, rows * factor) if native else None,
        pitch,
        points,
        target,
        main,
        2 * factor if graded else factor,
    )
    locations, edges, sizes, depths = extend(points, target, width, depth, paths)
    extra = np.arange(len(edges)) >= len(target)
    extra[: len(target)] = edges[: len(target)] != target
    draw = np.pad(keep, (0, len(edges) - len(target))) | extra
    if graded:
        draw = complete_heads(locations, edges, draw, sizes, kept, cells)
    trunks = np.pad(main, (0, len(edges) - len(target))) | extra
    envelope = envelopes(base.shape, pitch, locations, edges, draw, sizes, depths, 1)
    raw = base - np.where(sea, 0, ndimage.gaussian_filter(envelope, step / (2 * pitch)))
    if floor is not None:
        raw = floor.protect(raw, parent, weights)
    raw = fit_banks(raw, parent, weights, sea, pitch, locations, edges, trunks)
    return inherit_detail(parent, raw, weights).astype("f4")
