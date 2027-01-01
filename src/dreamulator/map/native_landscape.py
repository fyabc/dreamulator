"""Regional terrain from one pinned parent surface and its boundary discharge."""

from __future__ import annotations

from functools import lru_cache
from itertools import product
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.utils.resources import worker_budget

from . import prog_erosion, surface_process, world_hydrology
from .models import ValleyRecipe
from .native_grade import restore_means, shape_trunks
from .native_spline import globe_support, inherit_detail, row_weights
from .native_valleys import ValleyFloor, ocean_mask, retreat, shape_valleys
from .pipeline_types import DEFAULT_ADVANCED, ValleySettings

if TYPE_CHECKING:
    from collections.abc import Callable

    from .terrain_pyramid import TerrainPyramid

Box = tuple[int, int, int, int]
SIDE = 16
HALO = 8
YEARS = int(ValleySettings.erosion_my * 1_000_000)
GENERATOR = "native-valleys-v1"


def settle_dry_basins(
    surface: np.ndarray,
    support: np.ndarray,
    weights: np.ndarray,
    native_rows: tuple[int, int],
) -> np.ndarray:
    """Finish a new inland surface against the elevation of the surrounding coarse outlets."""
    factor = weights.shape[1]
    frame = support.repeat(factor, axis=0).repeat(factor, axis=1)
    frame = np.ascontiguousarray(
        frame[factor - 1 : 1 - factor, factor - 1 : 1 - factor], dtype=float
    )
    land = np.ones(frame.shape, bool)
    parent = support[1:-1, 1:-1]
    top, rows = native_rows
    native = (top * factor - 1, rows * factor)
    ground = surface.astype(float)
    for _ in range(factor):
        frame[1:-1, 1:-1] = ground
        levels, _, _ = prog_erosion.priority_flood(frame, land, eps=0, native_rows=native)
        interior = levels[1:-1, 1:-1]
        if not np.any(interior > ground):
            break
        ground = inherit_detail(parent, interior, weights)
    return ground.astype("<f4")


def incoming_water(water: world_hydrology.WorldWater, box: Box) -> np.ndarray:
    top, left, bottom, right = box
    height, width = water.receiver.shape
    rows = np.arange(max(0, top - 2), min(height, bottom + 2))
    cols = np.arange(left - 2, right + 2) % width
    outside = ((rows < top) | (rows >= bottom))[:, None] | ((cols - left) % width >= right - left)
    sources = (rows[:, None] * width + cols)[outside]
    targets = water.receiver.ravel()[sources]
    north, east = np.divmod(targets, width)
    local = (east - left) % width
    keep = (north >= top) & (north < bottom) & (local < right - left)
    keep &= water.bodies.ravel()[targets] >= 0
    result = np.zeros((bottom - top, right - left))
    np.add.at(result, (north[keep] - top, local[keep]), water.discharge_m3s.ravel()[sources[keep]])
    return result


def valley_inlets(
    grid: np.ndarray, land: np.ndarray, incoming: np.ndarray, factor: int
) -> np.ndarray:
    """Route the parent import to low land away from the open outer frame."""
    interior = land.copy()
    interior[[0, -1], :] = False
    interior[:, [0, -1]] = False
    sources = np.zeros(grid.shape)
    for row, col in zip(*np.nonzero(incoming), strict=True):
        area = np.s_[row * factor : (row + 1) * factor, col * factor : (col + 1) * factor]
        eligible = interior[area]
        if not eligible.any():
            continue
        levels = grid[area]
        low = eligible & (levels == levels[eligible].min())
        sources[area][low] = incoming[row, col] / low.sum()
    return sources


def solve_domain(
    store: TerrainPyramid,
    seed: int,
    box: Box,
    factor: int,
    halo: int = HALO,
    rim: int = 1,
    *,
    diagnostics: dict[str, Any] | None = None,
) -> np.ndarray:
    """Compute one immutable domain. Only its neighbour-facing child rim is shared."""
    top, left, bottom, right = box
    rows = store.truth.height
    radius = store.meta["radius_km"]
    if top < halo or bottom + halo > rows or halo < 1 or not 0 <= rim < halo * factor:
        raise ValueError("Valley erosion needs a nonpolar domain with an intact outer halo")
    sea_level = float(store.meta["sea_level_m"])
    parent = store.truth.metres(globe_support(store.truth.values, box, halo)) - sea_level
    origin = (top - halo, left - halo)
    weights = row_weights(origin[0], len(parent), rows, factor)
    incoming = incoming_water(store.water, (*origin, bottom + halo, right + halo))
    bodies = globe_support(store.water.bodies, box, halo)
    north_m = np.pi * radius * 1000 / (rows * factor)
    pitch = np.array([north_m, north_m * np.sin(np.pi * (top + bottom) / (2 * rows))])
    if diagnostics is not None:
        diagnostics.update(halo=halo, box=list(box))
    grid = (
        erode_domain(
            parent,
            weights,
            origin,
            pitch,
            rows,
            radius,
            bodies,
            incoming,
            seed,
            diagnostics=diagnostics,
        )
        + sea_level
    )
    margin = halo * factor - rim
    return grid[margin:-margin, margin:-margin].astype("<f4")


def _remove_checkerboard(change: np.ndarray, land: np.ndarray) -> np.ndarray:
    """Project the alternating erosion component off overlapping interior 2x2 patches."""
    interior = land.copy()
    interior[[0, -1], :] = False
    interior[:, [0, -1]] = False
    valid = interior[:-1, :-1] & interior[1:, :-1] & interior[:-1, 1:] & interior[1:, 1:]
    mixed = np.diff(np.diff(change, axis=0), axis=1)
    amount = np.where(valid, mixed / 16, 0)
    correction = np.zeros_like(change)
    correction[:-1, :-1] -= amount
    correction[1:, 1:] -= amount
    correction[1:, :-1] += amount
    correction[:-1, 1:] += amount
    return correction


def erode_domain(
    parent: np.ndarray,
    weights: np.ndarray,
    origin: tuple[int, int],
    pitch: np.ndarray,
    rows: int,
    radius: float,
    bodies: np.ndarray,
    incoming: np.ndarray,
    seed: int,
    *,
    cell_areas_km2: np.ndarray | None = None,
    waves: np.ndarray | None = None,
    recipe: ValleyRecipe | None = None,
    settings: ValleySettings = DEFAULT_ADVANCED.valleys_720m,
    diagnostics: dict[str, Any] | None = None,
) -> np.ndarray:
    """Erode a supported domain in a local metric or on registered geographic rows."""
    factor = weights.shape[1]
    coastal = bool((bodies == world_hydrology.OCEAN).any())
    args = parent, weights, origin, pitch, rows, radius, coastal, seed, cell_areas_km2
    graded = recipe in (ValleyRecipe.GRADED, ValleyRecipe.SELECTIVE)
    floor = (
        ValleyFloor.fit(parent, weights, pitch, coastal)
        if recipe == ValleyRecipe.SELECTIVE
        else None
    )
    terrain = shape_valleys(*args, waves=waves, graded=graded, settings=settings, floor=floor)
    land = ~ocean_mask(terrain, coastal)
    inlets = valley_inlets(terrain, land, incoming, factor)
    area = float(np.prod(pitch))
    runoff_mm = prog_erosion.RUNOFF_REFERENCE_MM
    start = origin[0] * factor
    areas = cell_areas_km2
    if areas is None:
        areas = world_hydrology.pixel_areas_km2(rows * factor, radius)[
            start : start + len(land), None
        ]
    annual = areas * runoff_mm * 1000 * land + inlets * (12 * world_hydrology.MONTH_SECONDS)
    runoff = annual * 1000 / area
    neutral = np.zeros_like(runoff)
    params = surface_process.SurfaceProcessParams()
    result = surface_process.run_surface_process(
        terrain,
        land,
        runoff,
        neutral,
        neutral,
        np.sqrt(area),
        settings.erosion_my * 1_000_000,
        params,
        anchor=terrain,
        open_water_mm=neutral,
    )
    if result.terminal.any() or result.steps >= 100_000:
        raise ValueError("Unresolved regional erosion")
    for key in ("sediment_residual_rel", "topography_residual_rel"):
        if not 0 <= result.ledger[key] < 1e-8:
            raise ValueError(f"Unbalanced regional erosion: {key}")
    if diagnostics is not None:
        diagnostics.update(
            steps=result.steps,
            budget=result.ledger,
            pitch_m=float(np.sqrt(area)),
            external_m3s=float(inlets.sum()),
            mouth_export_m3s=float(incoming.sum() - inlets.sum()),
            water_cells=int((bodies < 0).sum()),
        )
    if waves is not None:
        result.h += _remove_checkerboard(result.h - terrain, land)
    reach = settings.retreat_my * 1_000_000 * params.k * (area * runoff_mm * 1e-3) ** params.m_exp
    _, cut, _ = retreat(
        result.h,
        origin[0],
        pitch,
        factor,
        rows,
        params.m_exp,
        reach,
        9,
        ocean_mask(result.h, coastal),
        local_metric=cell_areas_km2 is not None,
    )
    surface = inherit_detail(parent, result.h - cut, weights)
    if floor is not None:
        lowered = floor.bank_cut(surface, pitch, factor)
        surface += restore_means(-lowered, weights, floor.sea)
    return shape_trunks(surface, weights, params.m_exp) if graded else surface


def response(weights: np.ndarray) -> np.ndarray:
    """Project one unit of slope mismatch onto the two adjacent parent cells."""
    factor = weights.shape[1]
    slopes = np.diff(np.eye(2 * factor), axis=0)
    constraints = np.zeros((4, 2 * factor))
    constraints[0, 0] = constraints[1, -1] = 1
    constraints[2, :factor], constraints[3, factor:] = weights
    system = np.block([[slopes.T @ slopes, constraints.T], [constraints, np.zeros((4, 4))]])
    return np.linalg.solve(system, np.r_[slopes[factor - 1], np.zeros(4)])[:-4]


def shared(
    box: Box, width: int, factor: int, side: int, fetch: Callable[[int, int], np.ndarray]
) -> np.ndarray:
    """Read one child of overlap for the true grades, not a second independently blended map."""
    top, left, bottom, right = box
    if (
        width % side
        or factor < 3
        or not (0 <= top < bottom <= width // 2 and 0 < right - left <= width)
    ):
        raise ValueError("Invalid regional terrain request")
    output = np.empty(((bottom - top) * factor, (right - left) * factor), dtype="f4")
    uniform = np.full((2, factor), 1 / factor)
    for row in range(top // side * side, bottom, side):
        for col in range(left // side * side, right, side):
            block = fetch(row, col % width).astype(float)
            core = block[1:-1, 1:-1].copy()
            for axis, direction in product((0, 1), (-1, 1)):
                face = (row, col)[axis] + (side if direction == 1 else 0)
                if not box[axis] <= face <= box[axis + 2]:
                    continue
                other = [row, col]
                other[axis] += direction * side
                other[1] %= width
                neighbour = fetch(*other).astype(float)
                first, second = (block, neighbour) if direction == 1 else (neighbour, block)
                first, second = np.moveaxis(first, axis, 0), np.moveaxis(second, axis, 0)
                mismatch = (first[-2:, 1:-1] - second[:2, 1:-1]).mean(axis=0)
                weights = uniform if axis else row_weights(face - 1, 2, width // 2, factor)
                delta = response(weights)[:, None] * mismatch
                along = np.moveaxis(core, axis, 0)
                if direction == 1:
                    along[-factor:] += delta[:factor]
                else:
                    along[:factor] += delta[factor:]
            north, west = max(top, row), max(left, col)
            south, east = min(bottom, row + side), min(right, col + side)
            output[
                (north - top) * factor : (south - top) * factor,
                (west - left) * factor : (east - left) * factor,
            ] = core[
                (north - row) * factor : (south - row) * factor,
                (west - col) * factor : (east - col) * factor,
            ]
    return output


def terrain_seed(store: TerrainPyramid) -> int:
    seed = (store.truth.meta.get("provisional") or {}).get("seed")
    return int(seed) if seed is not None else int(store.meta["pixels_sha256"][:16], 16)


def recipe(store: TerrainPyramid) -> dict[str, Any]:
    return {
        "generator": GENERATOR,
        "seed": terrain_seed(store),
        "halo": HALO,
        "side": SIDE,
        "years": YEARS,
    }


def landscape(store: TerrainPyramid, box: Box, factor: int) -> np.ndarray:
    """Generate only intersected domains and neighbours needed for shared slopes."""
    if store.truth.width != 2 * store.truth.height or not 3 <= factor <= 12:
        raise ValueError("Valleys need a 2:1 native grid and a 720m subdivision between 3 and 12")
    seed = terrain_seed(store)
    cells = ((SIDE + 2 * HALO) * factor) ** 2
    worker_budget(4096 * cells + 2**29, cap=1, memory_fraction=0.5)

    @lru_cache(maxsize=16)
    def fetch(row: int, col: int) -> np.ndarray:
        return solve_domain(store, seed, (row, col, row + SIDE, col + SIDE), factor)

    return shared(box, store.truth.width, factor, SIDE, fetch)
