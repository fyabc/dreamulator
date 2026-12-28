"""Regional relief on the native cube, independent of the downstream simulation mesh."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from . import cube_grid, cube_hydrology, prog_erosion
from ._material_routing import incision_graph
from ._surface_process_kernels import _spl
from .display_raster import _encode_dem, _smoothstep
from .native_landscape import YEARS
from .noise_kernels import fbm_on_points
from .paleo_orogens import DECAY_MYR, RESIDUAL_CREST_M, residual_crest_m
from .surface_process import SurfaceProcessParams

if TYPE_CHECKING:
    from .display_raster import DisplayFields
    from .models import CubeWorkGrid
    from .ridge_surface import RidgeSurface


def _regional_mean(
    points: np.ndarray, areas: np.ndarray, features: np.ndarray, radius_km: float
) -> np.ndarray:
    """Area-weighted Gaussian over two solver spacings, including adjacent cube faces."""
    sigma = 2 * np.sqrt(areas.mean()) / radius_km
    tree = cKDTree(points)
    output = np.empty_like(features, dtype=float)
    for start in range(0, len(points), 8192):
        batch = slice(start, start + 8192)
        weights = (
            cKDTree(points[batch])
            .sparse_distance_matrix(tree, 3 * sigma, output_type="coo_matrix")
            .tocsr()
        )
        weights.data = np.exp(-0.5 * (weights.data / sigma) ** 2) * areas[weights.indices]
        output[batch] = (weights @ features) / weights.sum(axis=1).A
    return output


def sample_fields(fields: np.ndarray, points: np.ndarray, size: int) -> np.ndarray:
    result = np.empty((len(points), fields.shape[1]))
    for start in range(0, len(points), 150000):
        batch = slice(start, start + 150000)
        faces, coords = cube_grid.inverse(points[batch])
        for index, column in enumerate(fields.T):
            result[batch, index] = cube_grid.interpolate(faces, coords, size, column.take)
    return result


def provinces(
    height: np.ndarray,
    owner: np.ndarray,
    core: np.ndarray,
    reworked: np.ndarray,
    points: np.ndarray,
    areas: np.ndarray,
    radius_km: float,
) -> tuple[np.ndarray, float, float] | None:
    """Approximate exposure of old belts from reworked fractions, not absolute crust ages."""
    positive = height[(height > 0) & (owner > 0)]
    if not positive.size:
        return None
    typical, crest = np.percentile(positive, (50, 95))
    totals = np.bincount(owner, weights=areas)
    changed = np.bincount(owner, weights=areas * reworked)
    fraction = changed[owner] / totals[owner]
    inheritance = np.sqrt(fraction) * (1 - 0.5 * core)
    fields = np.column_stack(
        [inheritance, reworked, core, height > 0, np.clip(height / typical, 0, 1)]
    )
    support, overprint, stable, exposed, level = _regional_mean(points, areas, fields, radius_km).T
    strength = (support + overprint) * (1 - 0.5 * stable)
    weight = exposed * level
    return (
        np.column_stack([strength * weight, strength, weight]),
        float(typical),
        residual_crest_m(DECAY_MYR, crest),
    )


def dissection(
    height: np.ndarray,
    areas: np.ndarray,
    points: np.ndarray,
    radius_km: float,
    years: float,
    seed: int,
) -> tuple[np.ndarray, np.ndarray]:
    """One implicit stream-power step with reference runoff, preserving pre-existing pits."""
    params = SurfaceProcessParams()
    size = len(areas)
    base = height.ravel()
    ocean = base <= 0
    filled, order, receiver = incision_graph(base, ocean, cube_hydrology.halo(size), points, seed)
    annual = np.tile(areas.ravel(), 6) * (prog_erosion.RUNOFF_REFERENCE_MM * 1000)
    annual[ocean] = 0
    flow = prog_erosion.flow_accumulation(order, receiver, annual)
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
    )
    cut = np.maximum(base - adjusted, 0)
    cut[ocean] = 0
    return cut, filled - base


def regional_return(
    cut: np.ndarray, areas: np.ndarray, points: np.ndarray, radius_km: float, land: np.ndarray
) -> np.ndarray:
    cells = len(areas)
    size = cells // 5
    totals = (cut.reshape(6, cells, cells) * areas).reshape(6, size, 5, size, 5).sum(axis=(2, 4))
    broad_area, centres = cube_hydrology.geometry(size, radius_km)
    mean = (totals / broad_area).reshape(-1, 1)
    smooth = _regional_mean(centres, np.tile(broad_area.ravel(), 6), mean, radius_km)
    return sample_fields(smooth, points[land], size).ravel()


def coastal_weight(
    points: np.ndarray, land: np.ndarray, size: int, margin_rad: float
) -> np.ndarray:
    if margin_rad <= 0:
        return np.ones(land.sum())
    padded = cube_hydrology.halo(size)
    inside = land.reshape(6, size, size)
    coast = np.zeros_like(inside)
    for neighbour in (
        padded[:, 1:-1, :-2],
        padded[:, 1:-1, 2:],
        padded[:, :-2, 1:-1],
        padded[:, 2:, 1:-1],
    ):
        coast |= inside & ~land[neighbour]
    tree = cKDTree(points[coast.ravel()])
    chord = tree.query(points[land], distance_upper_bound=2 * margin_rad)[0]
    return _smoothstep(chord / (2 * margin_rad))


def _land_delta(mesh: CubeWorkGrid, surface: RidgeSurface, height: np.ndarray) -> np.ndarray:
    """Route on an area-restricted surface and return only the correction in metres."""
    config = surface.config
    radius = config.radius_km
    size = height.shape[1] // 2
    area, points = cube_hydrology.geometry(size, radius)
    fine = cube_hydrology.face_areas_km2(2 * size, radius)
    base = ((height * fine).reshape(6, size, 2, size, 2).sum(axis=(2, 4)) / area).ravel()
    land = base > 0
    state = surface.state
    regional_fields = provinces(
        np.array([cell.elevation for cell in mesh.cells]) - config.sea_level_offset_m,
        state.owner,
        state.core,
        state.reworked,
        cube_grid.from_engine_xyz(mesh.cell_xyz),
        np.array([cell.area_km2 for cell in mesh.cells]),
        radius,
    )
    if regional_fields is None or not land.any() or land.all():
        return np.zeros_like(base)
    fields, typical, capacity = regional_fields
    uplift, strength, weight = sample_fields(fields, points[land], mesh.face_size).T
    exposure = np.tanh(base[land] / typical)
    first, east, north = points[land].T
    noise = fbm_on_points(first, east, north, config.seed, 3, base_freq=radius / 90)
    seeds = base.copy()
    seeds[land] += capacity * uplift * exposure + np.maximum(
        -0.5 * base[land], noise * strength * weight * exposure * RESIDUAL_CREST_M
    )
    cut, _ = dissection(seeds, area, points, radius, YEARS, config.seed)
    regional = regional_return(cut, area, points, radius, land)
    delta = seeds - cut - base
    delta[land] += regional * exposure
    delta[land] *= coastal_weight(points, land, size, config.tectonic_margin_width_km / radius)
    return np.asarray(delta)


def apply_landscape(
    mesh: CubeWorkGrid, surface: RidgeSurface, codes: np.ndarray, fields: DisplayFields
) -> dict[str, int]:
    """Preserve the original shore and native fine detail when transferring regional relief."""
    from .material_seabed import seabed_delta

    size = codes.shape[1]
    if size % 10:
        raise ValueError("Material relief requires integral drainage and regional blocks")
    sea = surface.config.sea_level_offset_m
    step = (fields.elevation_max_m - fields.elevation_min_m) / 65535
    height = codes * step + (fields.elevation_min_m - sea)
    delta = _land_delta(mesh, surface, height)
    land = np.flatnonzero(height.ravel() > 0)
    for start in range(0, len(land), 150000):
        pixel = land[start : start + 150000]
        points = cube_grid.pixel_directions(pixel, size)
        change = sample_fields(delta[:, None], points, size // 2).ravel()
        current = height.flat[pixel]
        proposed = np.maximum(current + change, np.minimum(current, step))
        codes.flat[pixel] = _encode_dem(proposed + sea, fields)
    ocean, count = seabed_delta(surface, mesh, height)
    wet = np.flatnonzero(ocean)
    for start in range(0, len(wet), 250000):
        selected = wet[start : start + 250000]
        proposed = np.minimum(height.flat[selected] + ocean.flat[selected], -step)
        codes.flat[selected] = _encode_dem(proposed + sea, fields)
    return {
        "work_face_pixels": mesh.face_size,
        "drainage_face_pixels": size // 2,
        "years": YEARS,
        "seamounts": count,
        "seabed_pixels": len(wet),
    }
