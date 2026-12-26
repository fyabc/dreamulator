"""Free drainage across an interior native refinement and its coarser surroundings."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy import sparse

from ._erosion_kernels import _angular_steps, _pf_core, routing_rows
from .native_spline import PARENT_MEAN_TOLERANCE_M, ParentMeanError, parent_means, row_weights
from .prog_erosion import LAKE_MIN_FILL_M, priority_flood
from .river_routing import two_ring_receivers
from .water_regions import water_components
from .world_hydrology import _areas, classify_lakes, pixel_areas_km2

if TYPE_CHECKING:
    from collections.abc import Iterator

    from .world_hydrology import WorldWater

Patch = tuple[tuple[int, int, int, int], np.ndarray]


class MarineRoutingError(ValueError):
    """A valid terrain candidate changes a registered coastal connection."""


class LakeRoutingError(ValueError):
    """A valid terrain candidate violates a registered lake interface."""


@dataclass(frozen=True)
class NestedDrainage:
    """Flat IDs index the parent, followed by the child. Covered parents are inactive."""

    receiver: np.ndarray
    order: np.ndarray
    filled_m: np.ndarray
    lakes: np.ndarray
    active: np.ndarray
    ocean: np.ndarray
    last_contacts: tuple[np.ndarray, np.ndarray, np.ndarray]

    def ring_contacts(
        self, size: int, packed_size: int, factor: int
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Map the last nested grid's contacts into the packed visit ledger."""
        coarse, fine, distance = self.last_contacts
        pixels = fine - (self.receiver.size - size)
        rim = coarse - (self.receiver.size - packed_size)
        if np.any(pixels < 0) or np.any(rim < 0) or np.any(rim >= packed_size - size):
            raise ValueError("Expected a nested child and its complete parent ring")
        return pixels, rim, self.filled_m[coarse], 1 / (distance * factor)

    def exterior_slopes(self, size: int, factor: int) -> dict[int, list[tuple[float, float]]]:
        """Fixed neighbour heights and inverse lengths in the last grid's row pitches."""
        coarse, fine, distance = self.last_contacts
        start = self.receiver.size - size
        if np.any(fine < start) or np.any(coarse >= start):
            raise ValueError("Expected a single last child for slope repair")
        result: dict[int, list[tuple[float, float]]] = {}
        for pixel, level, length in zip(
            fine - start, self.filled_m[coarse], distance * factor, strict=True
        ):
            result.setdefault(int(pixel), []).append((float(level), float(1 / length)))
        return result


@dataclass(frozen=True)
class NativeGrid:
    """Index one packed grid by its origin in root cells and pixels per root cell."""

    top: int
    left: int
    shape: tuple[int, int]
    factor: int


def review_exterior_spill(
    water: WorldWater,
    grid: NativeGrid,
    solution: NestedDrainage,
    lake: int,
    anchor: int,
) -> int:
    """Verify an unchanged root outlet outside the patch, even at tied spill elevations.

    The mixed flood establishes the minimum spill level. Its discovery order at
    other equally high saddles must not replace a valid exterior root interface.
    This check alone does not verify interior shore geometry or water budgets.
    """
    rows, cols = grid.shape
    height, width = water.bodies.shape
    if (
        grid.factor != 1
        or min(grid.top, grid.left) < 0
        or min(rows, cols) < 3
        or grid.top + rows > height
        or grid.left + cols > width
        or not 0 <= lake < len(water.lake_levels_m)
        or not 0 <= anchor < len(solution.lakes)
    ):
        raise ValueError("Invalid exterior spill registration")
    if water.lake_outflow_m3s[lake] <= 0:
        raise ValueError("Unresolved terminal basin has no registered spill")
    level = water.lake_levels_m[lake]
    group = solution.lakes[anchor]
    if not group or solution.filled_m[anchor] != level:
        raise LakeRoutingError("Lake lost its anchor or changed its minimum spill level")
    size = rows * cols
    active = solution.active[:size].reshape(grid.shape)
    original = water.bodies[grid.top : grid.top + rows, grid.left : grid.left + cols]
    wet = solution.lakes[:size].reshape(grid.shape) == group
    if not np.array_equal(wet, active & (original == -lake - 1)):
        raise LakeRoutingError("Lake changed outside the replacement")
    outlet = int(water.lake_outlets[lake])
    row, col = divmod(outlet, width)
    row -= grid.top
    col -= grid.left
    if not (0 < row < rows - 1 and 0 < col < cols - 1 and active[row, col]):
        raise LakeRoutingError("Spill control is not on verified exterior terrain")
    if not wet[row - 1 : row + 2, col - 1 : col + 2].any():
        raise LakeRoutingError("Registered spill is disconnected from the lake")
    pixel = outlet
    upstream_level = level
    for _ in range(water.receiver.size):
        if not 0 <= pixel < water.receiver.size:
            raise ValueError("Broken exterior spill path")
        global_row, global_col = divmod(pixel, width)
        row, col = global_row - grid.top, global_col - grid.left
        if 0 <= row < rows and 0 <= col < cols:
            local = row * cols + col
            if not active[row, col] or solution.filled_m[local] > upstream_level:
                raise LakeRoutingError("Registered spill path no longer drains on exterior terrain")
            upstream_level = solution.filled_m[local]
        if water.bodies.flat[pixel] < 0:
            if water.bodies.flat[pixel] == -lake - 1:
                raise ValueError("Registered spill returns to its own lake")
            return outlet
        pixel = int(water.receiver.flat[pixel])
    raise ValueError("Cycle in exterior spill path")


def split_runoff(
    source: np.ndarray, top: int, global_rows: int, factor: int, *, ocean: np.ndarray | None = None
) -> np.ndarray:
    """Distribute each parent's discharge over its dry child area without mixing sources."""
    if (
        source.ndim != 2
        or not source.size
        or source.dtype.kind not in "iuf"
        or not np.isfinite(source).all()
        or (source < 0).any()
    ):
        raise ValueError("Expected finite nonnegative runoff per parent")
    weights = row_weights(top, len(source), global_rows, factor)
    pieces = source[:, None, :] * weights[:, :, None] / factor
    values = np.repeat(pieces.reshape(-1, source.shape[1]), factor, axis=1)
    if ocean is not None:
        if ocean.shape != values.shape or ocean.dtype != np.bool_:
            raise ValueError("Expected a native child ocean mask")
        values[ocean] = 0
        remaining = values.reshape(len(source), factor, -1, factor).sum(axis=(1, 3))
        if np.any((source > 0) & (remaining == 0)):
            raise MarineRoutingError("An entire runoff source was drowned")
        share = np.divide(source, remaining, out=np.zeros_like(remaining), where=remaining > 0)
        values *= share.repeat(factor, 0).repeat(factor, 1)
    total = values.reshape(len(source), factor, -1, factor).sum(axis=(1, 3))
    if not np.allclose(total, source, rtol=1e-12, atol=1e-14):
        raise ValueError("Runoff did not close in each native parent")
    return values


def inherit_runoff(
    source: np.ndarray, top: int, global_rows: int, ocean_masks: list[np.ndarray]
) -> np.ndarray:
    """Preserve each ancestor's runoff as the dry shoreline moves between native grids."""
    if not ocean_masks or source.ndim != 2 or not source.size:
        raise ValueError("Expected runoff and at least one child ocean mask")
    for mask in ocean_masks:
        if mask.ndim != 2:
            raise ValueError("Expected a two-dimensional ocean mask")
        ratio, remainder = divmod(len(mask), len(source))
        if remainder or ratio <= 1 or mask.shape[1] != source.shape[1] * ratio:
            raise ValueError("Non-nested runoff grids")
        source = split_runoff(source, top, global_rows, ratio, ocean=mask)
        top *= ratio
        global_rows *= ratio
    return source


def first_contact(
    start: np.ndarray, dest: np.ndarray, shape: tuple[int, int], ratio: int
) -> np.ndarray:
    """Find the first child entered by exterior-to-interior coarse centre segments."""
    if (
        start.shape != dest.shape
        or start.ndim != 2
        or start.shape[1] != 2
        or start.dtype.kind not in "iu"
        or dest.dtype.kind not in "iu"
        or min(*shape, ratio) <= 0
        or ((start >= 0) & (start < shape)).all(axis=1).any()
        or (dest < 0).any()
        or (dest >= shape).any()
    ):
        raise ValueError("Expected an exterior donor and an interior target")
    origin = 2 * start.astype(np.int64) + 1
    delta = 2 * dest.astype(np.int64) + 1 - origin
    limits = 2 * np.asarray(shape)
    distance = abs(origin - np.clip(origin, 0, limits))
    speed = np.maximum(abs(delta), 1)
    axis = (distance[:, 1] * speed[:, 0] > distance[:, 0] * speed[:, 1]).astype(int)
    indices = np.arange(len(start)), axis
    numerator = distance[indices][:, None]
    divisor = speed[indices][:, None]
    point = (origin * divisor + delta * numerator) * ratio
    cells = (point - (delta < 0)) // (2 * divisor)
    return np.asarray(cells[:, 0] * shape[1] * ratio + cells[:, 1])


def contact_profiles(
    start: np.ndarray, landing: np.ndarray, shape: tuple[int, int], ratio: int
) -> Iterator[np.ndarray]:
    """Sample the interior part of each proposed coarse-to-fine approach."""
    points = np.column_stack(np.divmod(landing, shape[1])) + 0.5
    origin = (start + 0.5) * ratio
    for point, ray in zip(origin, points - origin, strict=True):
        steps = int(np.ceil(2 * abs(ray).max()))
        trace = np.floor(point + np.linspace(0, 1, steps + 1)[:, None] * ray).astype(int)
        inside = ((trace >= 0) & (trace < shape)).all(axis=1)
        pixels = trace[inside, 0] * shape[1] + trace[inside, 1]
        yield pixels[np.r_[True, np.diff(pixels) != 0]]


def _collapse_patches(
    solution: NestedDrainage,
    offset: int,
    child: np.ndarray,
    native: tuple[int, int],
    refinements: tuple[Patch, ...],
    peers: tuple[Patch, ...],
) -> tuple[np.ndarray, np.ndarray]:
    """Recover the outer receiving face from the finest active elevations and lakes."""
    grids = [child, *(field for _, field in (*refinements, *peers))]
    if len(solution.receiver) != offset + sum(grid.size for grid in grids):
        raise ValueError("Expected drainage on the supplied grids")
    wet = []
    for grid in grids:
        wet.append((solution.lakes[offset : offset + grid.size] > 0).reshape(grid.shape))
        offset += grid.size
    rows = [native]
    parents = [*range(len(refinements)), *([len(refinements) - 1] * len(peers))]
    for index, (bounds, patch) in zip(parents, (*refinements, *peers), strict=True):
        top, _, bottom, _ = bounds
        ratio = len(patch) // (bottom - top)
        first, total = rows[index]
        rows.append(((first + top) * ratio, total * ratio))
    for index in set(parents):
        grids[index] = grids[index].copy()
    for number in reversed(range(len(parents))):
        index = parents[number]
        (top, left, bottom, right), _ = (*refinements, *peers)[number]
        patch = grids[number + 1]
        ratio = len(patch) // (bottom - top)
        first, total = rows[index]
        weights = row_weights(first + top, bottom - top, total, ratio)
        grids[index][top:bottom, left:right] = parent_means(patch, weights)
        wet[index][top:bottom, left:right] = (
            wet[number + 1].reshape(bottom - top, ratio, right - left, ratio).any(axis=(1, 3))
        )
    return grids[0], wet[0]


def inland_contacts(
    solution: NestedDrainage,
    parent: np.ndarray,
    child: np.ndarray,
    box: tuple[int, int, int, int],
    native_rows: tuple[int, int],
    refinement: Patch | None = None,
    *,
    inner: tuple[Patch, ...] = (),
    peers: tuple[Patch, ...] = (),
    parent_ocean: np.ndarray | None = None,
    sea_level_m: float | None = None,
    exterior_lake: int | None = None,
    fixed_water: np.ndarray | None = None,
) -> dict[str, int]:
    """Verify the means, resolve donors on the parent, then require downhill joint contacts."""
    north, west, south, east = box
    rows, cols = south - north, east - west
    ratio = len(child) // rows
    size = parent.size
    if refinement is None and (inner or peers):
        raise ValueError("Missing enclosing refinement")
    if (parent_ocean is None) != (sea_level_m is None) or (
        solution.ocean.any() and parent_ocean is None
    ):
        raise ValueError("Coastal contacts require the parent ocean and sea level")
    ground, wet = _collapse_patches(
        solution,
        size,
        child,
        ((native_rows[0] + north) * ratio, native_rows[1] * ratio),
        () if refinement is None else (refinement, *inner),
        peers,
    )
    weights = row_weights(native_rows[0] + north, rows, native_rows[1], ratio)
    aggregate = parent_means(ground, weights)
    if not np.allclose(
        aggregate, parent[north:south, west:east], atol=PARENT_MEAN_TOLERANCE_M, rtol=0
    ):
        raise ParentMeanError("Child ground does not reproduce its parent")
    surface = parent.astype(float, copy=True)
    blocked = (solution.lakes[:size] > 0).reshape(parent.shape)
    blocked[north:south, west:east] = wet.reshape(rows, ratio, cols, ratio).any(axis=(1, 3))
    land = np.ones(parent.shape, bool)
    if fixed_water is not None:
        land[fixed_water] = False
    if parent_ocean is not None and sea_level_m is not None:
        if parent_ocean.shape != parent.shape or parent_ocean.dtype != np.bool_:
            raise ValueError("Expected an aligned parent ocean")
        land[parent_ocean] = False
        surface[parent_ocean] = sea_level_m
    levels, order, base = priority_flood(surface, land, eps=0, native_rows=native_rows)
    chosen, _ = two_ring_receivers(
        levels, land, base, blocked, native_rows=native_rows, flood_order=order[order >= 0]
    )
    covering = ~solution.active[:size]
    band = np.zeros(parent.shape, bool)
    band[max(0, north - 3) : south + 3, max(0, west - 3) : east + 3] = True
    receiving = ~blocked.ravel()
    if exterior_lake is not None:
        if exterior_lake <= 0 or parent_ocean is not None:
            raise ValueError("Expected a registered exterior lake")
        receiving |= (
            ~covering
            & (solution.lakes[:size] == exterior_lake)
            & (levels.ravel() == solution.filled_m[:size])
        )
    sources = np.flatnonzero(
        band.ravel() & ~covering & ~blocked.ravel() & (chosen >= 0) & receiving[chosen]
    )
    donors = chosen[sources].copy()
    enters = covering[donors]
    old = solution.receiver[sources].copy()
    start = np.column_stack(np.divmod(sources[enters], parent.shape[1])) - (north, west)
    dest = np.column_stack(np.divmod(donors[enters], parent.shape[1])) - (north, west)
    landing = first_contact(start, dest, (rows, cols), ratio)
    donors[enters] = size + landing
    eligible = solution.filled_m[sources] > solution.filled_m[donors]
    for index, cells in zip(
        np.flatnonzero(enters), contact_profiles(start, landing, child.shape, ratio), strict=True
    ):
        profile = solution.filled_m[size + cells]
        if profile.max() >= solution.filled_m[sources[index]] or np.any(np.diff(profile) > 0):
            eligible[index] = False
    if not solution.active[donors[eligible]].all():
        raise ValueError("A receiving face is covered by a deeper refinement")
    solution.receiver[sources[eligible]] = donors[eligible]
    return {
        "proposed": int((old != donors).sum()),
        "applied": int(((old != donors) & eligible).sum()),
        "entries": int(enters.sum()),
        "blocked_entries": int((enters & ~eligible).sum()),
    }


def seam_crossings(
    receiver: np.ndarray, grids: tuple[NativeGrid, ...], split: int, *, horizontal: bool = False
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Return source IDs, intercepts in root cells and decreasing-coordinate flags."""
    if not grids or receiver.ndim != 1 or receiver.dtype.kind != "i":
        raise ValueError("Expected packed native receivers")
    sides = np.empty(receiver.size, dtype=bool)
    start = 0
    for grid in grids:
        rows, cols = grid.shape
        stop = start + rows * cols
        if min(rows, cols, grid.factor) <= 0 or stop > receiver.size:
            raise ValueError("Invalid native grid dimensions")
        section = sides[start:stop].reshape(grid.shape)
        if horizontal:
            section[:] = np.arange(rows)[:, None] >= (split - grid.top) * grid.factor
        else:
            section[:] = np.arange(cols) >= (split - grid.left) * grid.factor
        start = stop
    if start != receiver.size or (receiver < -1).any() or (receiver >= start).any():
        raise ValueError("Invalid packed receiver index")
    source = np.flatnonzero((receiver >= 0) & (sides != sides[receiver]))
    endpoints = np.stack((source, receiver[source]))
    positions = np.empty((*endpoints.shape, 2))
    start = 0
    for grid in grids:
        rows, cols = grid.shape
        stop = start + rows * cols
        match = (endpoints >= start) & (endpoints < stop)
        indices = np.column_stack(np.divmod(endpoints[match] - start, cols))
        positions[match] = (grid.top, grid.left) + (indices + 0.5) / grid.factor
        start = stop
    along, across = (1, 0) if horizontal else (0, 1)
    delta = positions[1] - positions[0]
    weight = (split - positions[0, :, across]) / delta[:, across]
    return source, positions[0, :, along] + weight * delta[:, along], sides[source]


def _contacts(
    shape: tuple[int, int], ratio: int, start: tuple[int, int], parent_width: int
) -> tuple[np.ndarray, np.ndarray]:
    height, width = shape
    rim = np.concatenate(
        (
            np.arange(width),
            np.arange((height - 1) * width, height * width),
            np.arange(1, height - 1) * width,
            np.arange(1, height - 1) * width + width - 1,
        )
    )
    rows, cols = np.divmod(rim, width)
    targets = []
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            outside = (
                (rows + dy < 0) | (rows + dy >= height) | (cols + dx < 0) | (cols + dx >= width)
            )
            north = start[0] + (rows[outside] + dy) // ratio
            east = start[1] + (cols[outside] + dx) // ratio
            targets.append(np.column_stack((north * parent_width + east, rim[outside])))
    pairs = np.unique(np.concatenate(targets), axis=0)
    return pairs[:, 0], pairs[:, 1]


def _distances(
    coarse: np.ndarray,
    fine: np.ndarray,
    parent_width: int,
    child_width: int,
    start: tuple[int, int],
    ratio: int,
    native_rows: tuple[int, int],
) -> np.ndarray:
    top, total = native_rows
    step = np.pi / total
    rows, cols = np.divmod(coarse, parent_width)
    child_rows, child_cols = np.divmod(fine, child_width)
    polar = (top + rows + 0.5) * step
    other = (top + start[0] + (child_rows + 0.5) / ratio) * step
    longitude = (cols + 0.5 - start[1] - (child_cols + 0.5) / ratio) * step
    chord = (
        np.sin((polar - other) / 2) ** 2
        + np.sin(polar) * np.sin(other) * np.sin(longitude / 2) ** 2
    )
    return np.asarray(2 * np.arcsin(np.sqrt(chord)) / step)


def _lakes(
    depths: list[np.ndarray],
    areas: list[np.ndarray],
    coarse: np.ndarray,
    fine: np.ndarray,
) -> np.ndarray:
    regions = water_components([depth > 0 for depth in depths], coarse, fine, diagonal=True)
    sizes = np.zeros(1 + max(int(region.max()) for region in regions))
    deep = []
    for merged, area, depth in zip(regions, areas, depths, strict=True):
        band = _areas(merged, area)
        sizes[: len(band)] += band
        deep.append(merged[depth > LAKE_MIN_FILL_M])
    ids = classify_lakes(sizes, np.concatenate(deep))
    return np.asarray(ids[np.concatenate([region.ravel() for region in regions])])


def _coastal_ocean(
    grids: list[np.ndarray],
    active: np.ndarray,
    coarse: np.ndarray,
    fine: np.ndarray,
    parent_ocean: np.ndarray,
    sea_level_m: float,
) -> np.ndarray:
    """Connect inundated cells to the known exterior by faces, never just corners."""
    if (
        not np.isfinite(sea_level_m)
        or parent_ocean.shape != grids[0].shape
        or parent_ocean.dtype != np.bool_
        or np.any(parent_ocean & (grids[0] > sea_level_m))
    ):
        raise ValueError("Invalid parent ocean or sea level")
    masks = []
    start = 0
    for grid in grids:
        stop = start + grid.size
        masks.append((grid <= sea_level_m) & active[start:stop].reshape(grid.shape))
        start = stop
    labels = water_components(masks, coarse, fine)
    anchors = parent_ocean.copy()
    anchors[1:-1, 1:-1] = False
    if not anchors.any():
        raise MarineRoutingError("Expand the coastal domain to reach the open sea")
    linked = np.unique(labels[0][anchors])
    ocean = np.isin(np.concatenate([region.ravel() for region in labels]), linked)
    parent = active[: parent_ocean.size]
    if not np.array_equal(ocean[: parent.size][parent], parent_ocean.ravel()[parent]):
        raise MarineRoutingError("Ocean connectivity changed outside the refined footprint")
    return ocean


def nested_drainage(
    parent_m: np.ndarray,
    child_m: np.ndarray,
    box: tuple[int, int, int, int],
    *,
    native_rows: tuple[int, int],
    radius_km: float,
    refinements: tuple[Patch, ...] = (),
    peers: tuple[Patch, ...] = (),
    parent_ocean: np.ndarray | None = None,
    sea_level_m: float | None = None,
    fixed_water: np.ndarray | None = None,
) -> NestedDrainage:
    """Flood nested grids together, opening the outer frame and connected ocean.

    Each refinement replaces an interior part of the preceding grid. Peers are
    disjoint rectangles sharing the last refinement's parent and scale. Output
    IDs concatenate complete grids in input order, including the inactive holes.
    D8 face and corner contacts use spherical centre distances across the interface.
    Two-ring extensions stay inside their native grid and avoid the interface rim.
    Fixed exterior water uses the supplied parent reference levels as open boundaries.
    This operator computes potential spills, not lake losses or external fluxes.
    """
    if (parent_ocean is None) != (sea_level_m is None):
        raise ValueError("Supply both the parent ocean mask and its sea level")
    if peers and not refinements:
        raise ValueError("Separated cores require one shared parent surface")
    patches = ((box, child_m), *refinements, *peers)
    parents = [*range(1 + len(refinements)), *([len(refinements)] * len(peers))]
    grids = [parent_m, *(patch for _, patch in patches)]
    if (
        not np.isfinite(radius_km)
        or radius_km <= 0
        or any(grid.ndim != 2 or not np.isfinite(grid).all() for grid in grids)
    ):
        raise ValueError("Expected finite native elevations and a positive radius")
    rows = [routing_rows(parent_m.shape, False, native_rows)]
    shape = (sum(map(len, grids)) + len(patches), max(grid.shape[1] for grid in grids))
    if shape[0] * shape[1] >= 2**31:
        raise ValueError("Nested routing exceeds the in-memory index range")
    dem = np.zeros(shape)
    land = np.full(shape, 2, dtype=np.uint8)
    starts = np.cumsum([0, *(grid.size for grid in grids)])
    steps = np.ones((shape[0], 5, 3))
    packed_ids = []
    masks = []
    contacts = []
    faces = []
    areas = []
    offset = 0
    for index, grid in enumerate(grids):
        top, total = rows[index]
        scale = total / native_rows[1]
        stop_row = offset + len(grid)
        dem[offset:stop_row, : grid.shape[1]] = grid
        mask = land[offset:stop_row, : grid.shape[1]]
        masks.append(mask)
        mask.fill(1)
        if not index:
            mask[[0, -1], :] = 0
            mask[:, [0, -1]] = 0
        steps[offset:stop_row] = _angular_steps(len(grid), top, total) / scale
        areas.append(pixel_areas_km2(total, radius_km)[top : top + len(grid)])
        packed_ids.append(
            (
                np.arange(offset, stop_row, dtype=np.int32)[:, None] * shape[1]
                + np.arange(grid.shape[1], dtype=np.int32)
            ).ravel()
        )
        offset = stop_row + 1
        if index == len(patches):
            break
        parent_index = parents[index]
        grid, mask = grids[parent_index], masks[parent_index]
        top, total = rows[parent_index]
        scale = total / native_rows[1]
        (north, west, south, east), patch = patches[index]
        if not (1 <= north < south < len(grid) - 1 and 1 <= west < east < grid.shape[1] - 1):
            raise ValueError("Expected a strictly interior child")
        ratio, extra = divmod(len(patch), south - north)
        if ratio < 2 or extra or patch.shape[1] != (east - west) * ratio:
            raise ValueError("Expected an integer subdivision on both axes")
        if index != parent_index and (
            total * ratio != rows[len(refinements) + 1][1]
            or (mask[north - 1 : south + 1, west - 1 : east + 1] == 2).any()
        ):
            raise ValueError("Expected separated cores of equal resolution with a parent gap")
        mask[north:south, west:east] = 2
        rows.append(((top + north) * ratio, total * ratio))
        coarse, fine = _contacts(patch.shape, ratio, (north, west), grid.shape[1])
        if parent_ocean is not None:
            outside_y, outside_x = np.divmod(coarse, grid.shape[1])
            inside_y, inside_x = np.divmod(fine, patch.shape[1])
            dy = outside_y - (north + inside_y // ratio)
            dx = outside_x - (west + inside_x // ratio)
            faces.append(abs(dy) + abs(dx) == 1)
        length = _distances(
            coarse, fine, grid.shape[1], patch.shape[1], (north, west), ratio, rows[parent_index]
        )
        contacts.append((coarse + starts[parent_index], fine + starts[index + 1], length / scale))
    coarse, fine, length = (np.concatenate(values) for values in zip(*contacts, strict=True))
    packed = np.concatenate(packed_ids)
    active = land.ravel()[packed] != 2
    ocean = np.zeros_like(active)
    if fixed_water is not None:
        if (
            parent_ocean is not None
            or fixed_water.shape != parent_m.shape
            or fixed_water.dtype != np.bool_
            or np.any(fixed_water.ravel() & ~active[: parent_m.size])
        ):
            raise ValueError("Expected fixed water only outside an inland refinement")
        masks[0][fixed_water] = 0
    if parent_ocean is not None and sea_level_m is not None:
        face = np.concatenate(faces)
        ocean = _coastal_ocean(grids, active, coarse[face], fine[face], parent_ocean, sea_level_m)
        dem.ravel()[packed[ocean]] = sea_level_m
        land.ravel()[packed[ocean]] = 0
    first, second = packed[coarse], packed[fine]
    edges = sparse.csr_matrix(
        (np.tile(length, 2), (np.r_[first, second], np.r_[second, first])),
        shape=(dem.size, dem.size),
    )
    filled = np.empty_like(dem)
    order = np.empty(dem.size, dtype=np.int32)
    links = np.full(dem.size, -1, dtype=np.int32)
    _pf_core(
        dem,
        land,
        0.0,
        filled,
        order,
        links,
        False,
        False,
        0,
        0,
        (edges.indptr, edges.indices, edges.data, steps),
    )
    mapping = np.full(dem.size + 1, -1, dtype=np.int32)
    mapping[packed] = np.arange(len(packed), dtype=np.int32)
    receiver = mapping[links[packed]]
    sequence = mapping[order[order >= 0]]
    levels = filled.ravel()[packed]
    parts = [
        levels[start : start + grid.size].reshape(grid.shape)
        for start, grid in zip(starts[:-1], grids, strict=True)
    ]
    for parent_index, (bounds, _) in zip(parents, patches, strict=True):
        grid, part = grids[parent_index], parts[parent_index]
        north, west, south, east = bounds
        part[north:south, west:east] = grid[north:south, west:east]
    if not np.isfinite(levels).all() or (receiver[sequence] < 0).any():
        raise ValueError("Disconnected native grid")
    depths = [part - grid for part, grid in zip(parts, grids, strict=True)]
    for start, depth in zip(starts[:-1], depths, strict=True):
        depth[ocean[start : start + depth.size].reshape(depth.shape)] = 0
    lakes = _lakes(depths, areas, coarse, fine)
    blocked = (lakes > 0) | ~active | ocean
    if fixed_water is not None:
        blocked[: parent_m.size] |= fixed_water.ravel()
    blocked[coarse] = True
    blocked[fine] = True
    for first_id, grid, native in zip(starts[:-1], parts, rows, strict=True):
        stop = first_id + grid.size
        section = receiver[first_id:stop]
        local = (section >= first_id) & (section < stop)
        local_order = sequence[(sequence >= first_id) & (sequence < stop)] - first_id
        extended, _ = two_ring_receivers(
            grid,
            ~blocked[first_id:stop].reshape(grid.shape),
            np.where(local, section - first_id, -1),
            native_rows=native,
            flood_order=local_order,
        )
        section[local] = extended[local] + first_id
    return NestedDrainage(receiver, sequence, levels, lakes, active, ocean, contacts[-1])
