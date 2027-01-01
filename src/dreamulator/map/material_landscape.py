"""Regional relief on the native cube, independent of the downstream simulation mesh."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from . import cube_grid, cube_hydrology, prog_erosion
from ._erosion_kernels import _accumulate_into
from ._kernel_runtime import njit
from ._material_blocks import relief_blocks
from ._material_routing import (
    disperse_outflow,
    incision_graph,
    remaining_space,
    spread_deposit,
    transport,
)
from ._surface_process_kernels import _spl
from .display_raster import _encode_dem
from .noise_kernels import fbm_on_points
from .orogen_profile import _REFERENCE_CRUST_KM, _RHO_CRUST, _RHO_MANTLE, _TIBET_PLATEAU_M
from .paleo_orogens import DECAY_MYR, RESIDUAL_CREST_M, residual_crest_m
from .pipeline_types import DEFAULT_ADVANCED, TerrainAdvanced
from .surface_process import SurfaceProcessParams

if TYPE_CHECKING:
    from .display_raster import ElevationRange
    from .models import CubeWorkGrid
    from .ridge_surface import RidgeSurface


def _regional_mean(
    points: np.ndarray, areas: np.ndarray, features: np.ndarray, radius_km: float, workers: int = 1
) -> np.ndarray:
    """Area-weighted Gaussian over two solver spacings, including adjacent cube faces."""
    sigma = 2 * np.sqrt(areas.mean()) / radius_km
    tree = cKDTree(points)
    output = np.empty_like(features, dtype=float)

    def evaluate(batch: slice) -> None:
        weights = (
            cKDTree(points[batch])
            .sparse_distance_matrix(tree, 3 * sigma, output_type="coo_matrix")
            .tocsr()
        )
        weights.data = np.exp(-0.5 * (weights.data / sigma) ** 2) * areas[weights.indices]
        output[batch] = (weights @ features) / weights.sum(axis=1).A

    relief_blocks(len(points), workers, evaluate, size=8192)
    return output


def sample_fields(fields: np.ndarray, points: np.ndarray, size: int) -> np.ndarray:
    result = np.empty((len(points), fields.shape[1]))
    for start in range(0, len(points), 150000):
        batch = slice(start, start + 150000)
        faces, coords = cube_grid.inverse(points[batch])
        result[batch] = cube_grid.interpolate(
            faces, coords, size, fields.__getitem__, channels=fields.shape[1]
        )
    return result


def provinces(
    height: np.ndarray,
    owner: np.ndarray,
    core: np.ndarray,
    reworked: np.ndarray,
    points: np.ndarray,
    areas: np.ndarray,
    radius_km: float,
    workers: int = 1,
) -> tuple[np.ndarray, float, float] | None:
    """Approximate exposure of old belts from reworked fractions, not absolute crust ages."""
    positive = height[(height > 0) & (owner > 0)]
    if not positive.size:
        return None
    typical, crest = np.percentile(positive, (50, 95))
    totals = np.bincount(owner, weights=areas)
    changed = np.bincount(owner, weights=areas * reworked)
    fraction = changed[owner] / totals[owner]
    inheritance = np.sqrt(fraction)
    fields = np.column_stack(
        [inheritance, reworked, core, height > 0, np.clip(height / typical, 0, 1)]
    )
    support, overprint, stable, exposed, level = _regional_mean(
        points, areas, fields, radius_km, workers
    ).T
    strength = support * (1 - 0.5 * stable) + overprint
    weight = exposed * level
    capacity = residual_crest_m(DECAY_MYR, crest)
    excess = np.maximum(0, height - typical)
    inherited = strength * weight * (excess / np.hypot(excess, capacity))
    return (
        np.column_stack([inherited, strength, weight]),
        float(typical),
        capacity,
    )


def _fabric(mesh: CubeWorkGrid, surface: RidgeSurface) -> np.ndarray:
    """Use the original accretion axis as an inherited strike, not a measured rock fabric."""
    state = surface.state
    atlas = state.atlas
    axes = cube_grid.from_engine_xyz(atlas.sources.seeds.axes @ atlas.rotation.T)
    strike = np.vstack([np.zeros(3), axes])[state.owner]
    neighbours = mesh.cells.neighbors
    adjacent = state.owner[neighbours]
    joins = ((adjacent != state.owner[:, None]) & (adjacent > 0)).mean(axis=1)
    damage = np.maximum(state.reworked.astype(float), joins) * (state.owner > 0)
    intact = state.core * (1 - damage)
    return np.column_stack([damage, intact, strike])


def settle_basins(
    deposit: np.ndarray, height: np.ndarray, depth: np.ndarray, areas: np.ndarray
) -> np.ndarray:
    """Fill a common fraction of available depth in each edge-connected inland basin."""
    wet = (height > 0) & (depth > 0)
    if not wet.any():
        return deposit
    labels, _ = cube_hydrology.components(wet.reshape(6, *areas.shape), areas, diagonal=False)
    index = labels.ravel()[wet]
    weights = np.broadcast_to(areas, labels.shape)[wet.reshape(labels.shape)]
    trapped = np.bincount(index, weights=deposit[wet] * weights)
    capacity = np.bincount(index, weights=depth[wet] * weights)
    settled = deposit.copy()
    settled[wet] = depth[wet] * (trapped[index] / capacity[index])
    return settled


def _highland_runoff(height: np.ndarray, areas: np.ndarray) -> np.ndarray:
    """Reduce local source water over broad high ground, not incoming discharge."""
    from ._material_relief import blur, smoothstep
    from .mountain_collision import SPACING_KM

    regional = blur(height.reshape(6, *areas.shape), SPACING_KM / np.sqrt(areas.mean()))
    extent = smoothstep(2 * np.minimum(height.ravel(), regional.ravel()) / _TIBET_PLATEAU_M - 1)
    return np.asarray(1 + extent)


def _plain_shield(cover: np.ndarray, flow: np.ndarray) -> np.ndarray:
    """Let rivers draining more than a grading patch cut through its sediment cover."""
    from .mountain_relief import SPACING_KM

    reference = SPACING_KM**2 * prog_erosion.RUNOFF_REFERENCE_MM * 1000
    return np.asarray(cover / (1 + flow / reference))


def dissection(
    height: np.ndarray,
    areas: np.ndarray,
    points: np.ndarray,
    radius_km: float,
    years: float,
    seed: int,
    *,
    erodibility: np.ndarray | None = None,
    plain_cover: np.ndarray | None = None,
    sediment: dict[str, float] | None = None,
    lowstand_m: float = 0.0,
    channel_deposit: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Return cut and spill depth, or cut and deposited thickness when collecting a ledger."""
    params = SurfaceProcessParams()
    size = len(areas)
    base = height.ravel()
    ocean = base <= 0
    if lowstand_m > 0:
        shifted = base + lowstand_m
        labels, totals = cube_hydrology.components(
            (shifted <= 0).reshape(6, size, size), areas, diagonal=True
        )
        if totals.any():
            base = shifted
            ocean = labels.ravel() == totals.argmax()
        del labels, totals, shifted
    filled, order, receiver = incision_graph(base, ocean, cube_hydrology.halo(size), points, seed)
    flow = np.tile(areas.ravel(), 6)
    flow *= prog_erosion.RUNOFF_REFERENCE_MM * 1000
    flow[ocean] = 0
    if np.max(height) > _TIBET_PLATEAU_M / 2:
        flow /= _highland_runoff(height, areas)
    _accumulate_into(order, receiver, flow)
    if plain_cover is not None:
        exposure = 1 - _plain_shield(plain_cover, flow)
        erodibility = exposure if erodibility is None else erodibility * exposure
        del exposure
    length = np.zeros(len(receiver))
    for start in range(0, len(order), 250000):
        indices = order[start : start + 250000]
        chord = np.linalg.norm(points[indices] - points[receiver[indices]], axis=1)
        length[indices] = 2 * radius_km * 1000 * np.arcsin(chord / 2)
    adjusted = filled.copy()
    _spl(
        adjusted.reshape(-1, size),
        ocean,
        ~ocean,
        order,
        receiver,
        flow,
        years,
        params.k,
        params.m_exp,
        0.0,
        length,
        erodibility,
    )
    del flow, length
    cut = np.subtract(base, adjusted, out=adjusted)
    np.maximum(cut, 0, out=cut)
    cut[ocean] = 0
    depth = np.subtract(filled, base, out=filled)
    if sediment is None:
        return cut, depth
    weights = np.tile(areas.ravel(), 6)
    depth = remaining_space(order, receiver, base, cut, depth)
    deposit, terminal = transport(order, receiver, weights, cut, depth)
    del order, receiver
    if lowstand_m > 0:
        terminal = disperse_outflow(terminal, ocean, size)
    wet = np.flatnonzero(terminal > 0)
    room = -base[wet] * weights[wet]
    retained = room * (terminal[wet] / (room + terminal[wet]))
    deposit[wet] = retained / weights[wet]
    if channel_deposit is not None:
        channel_deposit[:] = deposit
    if lowstand_m > 0:
        deposit = spread_deposit(deposit, depth, weights, ~ocean & (height.ravel() <= 0), size)
    deposit = settle_basins(deposit, height.ravel(), depth, areas)
    sediment.update(
        cut_km3=float(cut @ weights / 1000),
        basin_km3=float(deposit[~ocean] @ weights[~ocean] / 1000),
        outlet_km3=float(retained.sum() / 1000),
        export_km3=float((terminal[wet] - retained).sum() / 1000),
    )
    return cut, deposit


def regional_return(
    cut: np.ndarray,
    deposits: tuple[np.ndarray, ...],
    areas: np.ndarray,
    points: np.ndarray,
    radius_km: float,
    land: np.ndarray,
    workers: int = 1,
) -> np.ndarray:
    """Share the area kernel and sampling stencil across the settled and channel budgets."""
    cells = len(areas)
    size = cells // 5
    broad_area, centres = cube_hydrology.geometry(size, radius_km)
    mean = np.empty((6 * size**2, len(deposits)))
    for index, layer in enumerate(deposits):
        volume = (cut - layer).reshape(6, cells, cells) * areas
        totals = volume.reshape(6, size, 5, size, 5).sum(axis=(2, 4))
        mean[:, index] = (totals / broad_area).ravel()
        del volume
    smooth = _regional_mean(centres, np.tile(broad_area.ravel(), 6), mean, radius_km, workers)
    return sample_fields(smooth, points[land], size)


@njit(cache=True)
def _drainage_height(
    height: np.ndarray, fine: np.ndarray, area: np.ndarray, step: float = 1.0, datum: float = 0.0
) -> np.ndarray:
    """Reduce 2×2 blocks in row pairs, preserving the NumPy reduction order."""
    size = len(area)
    result = np.empty((6, size, size))
    for face in range(6):
        for row in range(size):
            for col in range(size):
                total = 0.0
                for source_row in (2 * row, 2 * row + 1):
                    left = (height[face, source_row, 2 * col] * step + datum) * fine[
                        source_row, 2 * col
                    ]
                    right = (height[face, source_row, 2 * col + 1] * step + datum) * fine[
                        source_row, 2 * col + 1
                    ]
                    total += left + right
                result[face, row, col] = total / area[row, col]
    return result


def _seed_land(
    base: np.ndarray,
    points: np.ndarray,
    source: np.ndarray,
    sites: np.ndarray,
    exposure: np.ndarray,
    capacity: float,
    size: int,
    radius: float,
    seed: int,
    workers: int,
    advanced: TerrainAdvanced = DEFAULT_ADVANCED,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Sample the inherited relief and rock strength only where land is exposed."""
    seeds = base.copy()
    relative = np.empty_like(exposure)
    stability = np.zeros_like(base)

    def evaluate(block: slice) -> None:
        ids = sites[block]
        locations = points[ids]
        sampled = sample_fields(source, locations, size)
        uplift, strength, weight, damage, intact = sampled[:, :5].T
        strike = sampled[:, 5:]
        strike -= locations * np.sum(locations * strike, axis=1, keepdims=True)
        first, east, north = locations.T
        frequency = radius / advanced.interior_scale_km
        noise = fbm_on_points(first, east, north, seed, 3, base_freq=frequency)
        disturbed = np.flatnonzero(damage > 0)
        for direction in (-1, 1):
            along = locations[disturbed] + direction * strike[disturbed] * (
                _REFERENCE_CRUST_KM / radius
            )
            first, east, north = along.T
            layer = fbm_on_points(first, east, north, seed, 3, base_freq=frequency)
            noise[disturbed] += damage[disturbed] * layer
        noise /= 1 + 2 * damage
        seeds[ids] += capacity * uplift * exposure[block] + np.maximum(
            -0.5 * base[ids],
            noise
            * strength
            * weight
            * exposure[block]
            * RESIDUAL_CREST_M
            * advanced.interior_roughness,
        )
        relative[block] = (1 + damage) / (1 + intact)
        stability[ids] = intact

    relief_blocks(len(sites), workers, evaluate)
    return seeds, relative, stability


def _grade_plains(
    base: np.ndarray,
    seeds: np.ndarray,
    area: np.ndarray,
    radius_km: float,
    stability: np.ndarray,
    advanced: TerrainAdvanced,
    workers: int,
) -> tuple[float, np.ndarray | None]:
    """Exchange local relief before routing and return moved volume in km³ and relative cover."""
    from ._material_relief import blur, smoothstep
    from .mountain_relief import SPACING_KM, Exchange

    if not advanced.plain_extent:
        return 0.0, None
    sigma = SPACING_KM / np.sqrt(area.mean())

    def regional(values: np.ndarray) -> np.ndarray:
        return blur(values, sigma, workers=workers)

    ground = np.maximum(base.reshape(6, *area.shape), 0)
    dry = regional(ground > 0)
    support = np.maximum(dry, 1e-6)
    mean = regional(ground) / support
    deviation = np.sqrt(np.maximum(0, regional(ground**2) / support - mean**2))
    stable = regional(stability.reshape(ground.shape))
    limit = RESIDUAL_CREST_M * advanced.plain_extent / 2
    weight = smoothstep(2 * dry - 1) * smoothstep(2 - mean / RESIDUAL_CREST_M)
    weight *= smoothstep(2 - 2 * deviation / np.maximum(limit * (1 + stable), 1e-6))
    weight *= smoothstep(2 - ground / RESIDUAL_CREST_M)
    weight *= smoothstep(ground / (RESIDUAL_CREST_M / 4))
    del dry, support, mean, deviation, stable
    ids = np.flatnonzero(weight)
    if not ids.size:
        return 0.0, None
    target = regional(weight * seeds.reshape(ground.shape))
    target /= np.maximum(regional(weight), 1e-8)
    cells = min(len(area), max(1, round(radius_km * np.pi / (4 * SPACING_KM))))
    exchange = Exchange.build(ids, area, cells)
    cover = weight.ravel().astype(float, copy=False)
    cover *= 1 - advanced.plain_roughness / 4
    change = exchange.balance(cover[ids] * (target.ravel()[ids] - seeds[ids]))
    seeds[ids] += change
    return float(np.maximum(change, 0) @ exchange.area / 1000), cover


def _land_delta(
    mesh: CubeWorkGrid,
    surface: RidgeSurface,
    codes: np.ndarray,
    step: float,
    datum: float,
    fabric: np.ndarray,
    sediment: dict[str, float],
    workers: int = 1,
) -> tuple[np.ndarray, np.ndarray]:
    """Return the settled displacement and the channel surface used for rock exposure."""
    config = surface.config
    radius = config.radius_km
    size = codes.shape[1] // 2
    area, points = cube_hydrology.geometry(size, radius)
    fine = cube_hydrology.face_areas_km2(2 * size, radius)
    base = _drainage_height(codes, fine, area, step, datum).ravel()
    del fine
    land = base > 0
    state = surface.state
    regional_fields = provinces(
        mesh.cells.column("elevation") - config.sea_level_offset_m,
        state.owner,
        state.core,
        state.reworked,
        cube_grid.from_engine_xyz(mesh.cell_xyz),
        mesh.cells.column("area_km2"),
        radius,
        workers,
    )
    if regional_fields is None or not land.any() or land.all():
        empty = np.zeros_like(base)
        return empty, empty
    fields, typical, capacity = regional_fields
    sites = np.flatnonzero(land)
    exposure = np.tanh(base[sites] / typical)
    seeds, relative, stability = _seed_land(
        base,
        points,
        np.column_stack([fields, fabric]),
        sites,
        exposure,
        capacity,
        mesh.face_size,
        radius,
        config.seed,
        workers,
        config.advanced,
    )
    from .mountain_detail import inherited_relief

    support = np.sqrt(np.clip(fields[:, 1], 0, 1)) * fields[:, 2]
    support *= state.owner > 0
    active = surface.seafloor.native_orogen_m
    if active is not None:
        support *= RESIDUAL_CREST_M / np.hypot(RESIDUAL_CREST_M, active)
    if config.advanced.inherited_relief_strength:
        inherited_relief(
            seeds,
            area,
            fabric[:, 2:],
            support,
            radius,
            workers,
            strength=config.advanced.inherited_relief_strength,
        )
    erodibility = np.ones_like(base)
    land_area = area.ravel()[sites % area.size]
    erodibility[sites] = relative / np.average(relative, weights=land_area)
    del relative, sites
    sediment["plain_exchange_km3"], plain_cover = _grade_plains(
        base, seeds, area, radius, stability, config.advanced, workers
    )
    del stability
    channel = np.empty_like(base)
    cut, deposit = dissection(
        seeds,
        area,
        points,
        radius,
        config.advanced.root_erosion_years,
        config.seed,
        erodibility=erodibility,
        plain_cover=plain_cover,
        sediment=sediment,
        lowstand_m=config.shelf_break_depth_m,
        channel_deposit=channel,
    )
    del erodibility, plain_cover

    layers = (deposit,) if np.array_equal(channel, deposit) else (deposit, channel)
    regional = regional_return(cut, layers, area, points, radius, land, workers)

    def displacement(index: int) -> tuple[np.ndarray, np.ndarray]:
        layer = layers[index]
        delta = np.asarray(seeds - cut + layer - base)
        rebound = regional[:, index] * exposure * (_RHO_CRUST / _RHO_MANTLE)
        delta[land] += rebound
        return delta, rebound

    delta, rebound = displacement(0)
    sediment["compensation_km3"] = float(rebound @ land_area / 1000)
    return delta, displacement(1)[0] if len(layers) > 1 else delta


def _apply_delta(height: np.ndarray, delta: np.ndarray) -> None:
    """Interpolate one signed displacement field across shorelines and cube seams."""
    size = height.shape[1] // 2
    faces = delta.reshape(6, size, size)
    for face in range(6):
        padded = cube_grid.padded_face(faces, face, 1)
        for row, vertical in enumerate((slice(None, -2), slice(2, None))):
            strip = (3 * padded[1:-1] + padded[vertical]) / 4
            height[face, row::2, ::2] += (3 * strip[:, 1:-1] + strip[:, :-2]) / 4
            height[face, row::2, 1::2] += (3 * strip[:, 1:-1] + strip[:, 2:]) / 4


def apply_landscape(
    mesh: CubeWorkGrid,
    surface: RidgeSurface,
    codes: np.ndarray,
    fields: ElevationRange,
    *,
    workers: int = 1,
) -> dict[str, int | float]:
    """Derive the final shoreline from the encoded surface after sediment transfer."""
    from .material_coast import coastal_relief
    from .material_lowlands import lowlands
    from .material_seabed import seabed_delta

    size = codes.shape[1]
    if size % 10:
        raise ValueError("Material relief requires integral drainage and regional blocks")
    sea = surface.config.sea_level_offset_m
    step = (fields.elevation_max_m - fields.elevation_min_m) / 65535
    datum = fields.elevation_min_m - sea
    fabric = _fabric(mesh, surface)
    ledger = {
        "cut_km3": 0.0,
        "basin_km3": 0.0,
        "outlet_km3": 0.0,
        "export_km3": 0.0,
        "compensation_km3": 0.0,
    }
    delta, channel = _land_delta(mesh, surface, codes, step, datum, fabric, ledger, workers)
    height = codes * step + datum
    exposure = height.copy()
    _apply_delta(exposure, channel)
    del channel
    for face, ground in enumerate(exposure):
        encoded = _encode_dem(ground + sea, fields)
        exposure[face] = np.minimum(height[face], encoded * step + (fields.elevation_min_m - sea))
    relief = coastal_relief(
        height,
        exposure,
        fabric[:, 2:],
        mesh.face_size,
        surface.config,
        workers=workers,
        reuse_level=True,
    )
    del exposure, ground
    _apply_delta(height, delta)
    del delta
    ocean, count = seabed_delta(surface, mesh, height, workers)
    height += ocean.reshape(height.shape)
    seabed_pixels = int(np.count_nonzero(ocean))
    del ocean
    shore = 0
    for face, ground in enumerate(height):
        initial_land = codes[face] * step + datum > 0
        encoded = _encode_dem(ground + sea, fields)
        codes[face] = np.clip(encoded + np.rint(relief[face] / step), 0, 65535)
        final_land = codes[face] * step + (fields.elevation_min_m - sea) > 0
        shore += int(np.count_nonzero(initial_land != final_land))
    del height, ground, initial_land, relief
    retreat = lowlands(codes, surface.config, fields.elevation_min_m - sea, step, workers)
    return {
        "coastal_export_km3": retreat,
        "work_face_pixels": mesh.face_size,
        "drainage_face_pixels": size // 2,
        "years": surface.config.advanced.root_erosion_years,
        "seamounts": count,
        "seabed_pixels": seabed_pixels,
        "shore_crossings": shore,
        **ledger,
    }
