"""Run the shared TypeScript climate core on a world mesh using an offline Node process."""

from __future__ import annotations

import json
import subprocess
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any

import numpy as np
from rich.console import Console
from scipy.sparse import csr_matrix

from dreamulator.climate_input import ClimateInput
from dreamulator.engine.climate_physics import koppen_classify
from dreamulator.engine.climate_seasonality import seasonal_precip_extremes, warm_cold_half_precip
from dreamulator.gcm.to_mesh import band_ocean_anomaly

from .cube_grid import area_fraction
from .export import build_export_tree
from .grid_columns import cell_column, set_cell_column
from .models import CubeSurfaceGrid, CVTMesh
from .node_runtime import node_ts_runtime
from .water_bodies import graph_distance_to_coast, resolve_land_mask

if TYPE_CHECKING:
    from collections.abc import Callable

    from dreamulator.models.planet import Planet

    from .models import SurfaceGrid
    from .pipeline_types import TerrainPipelineConfig

_COLUMNS = 360
_ROWS = 180
_MONTHS = 12
_PACKAGE = Path(__file__).resolve().parents[1]
_console = Console()
type FastGridSolver = Callable[[np.ndarray, dict[str, object]], tuple[np.ndarray, dict[str, Any]]]


def fast_climate_runtime() -> str | None:
    """Find a Node runtime that can directly load the bundled TypeScript sources."""
    return node_ts_runtime()


def _core_path() -> Path:
    packaged = _PACKAGE / "_node_climate" / "climate-core" / "fastClimateExchange.ts"
    if packaged.is_file():
        return packaged
    checkout = _PACKAGE.parents[1] / "frontend" / "src" / "climate-core" / "fastClimateExchange.ts"
    if checkout.is_file():
        return checkout
    raise ValueError("The shared TypeScript climate module is missing from this installation")


def _footprints(mesh: SurfaceGrid) -> csr_matrix:
    """Both projections use the same footprint areas, including split polar cells."""
    if isinstance(mesh, CubeSurfaceGrid):
        from .cube_remap import geographic_overlaps

        return geographic_overlaps(mesh.face_size, _ROWS)
    return _sampled_footprints(mesh)


def _sampled_footprints(mesh: SurfaceGrid) -> csr_matrix:
    """Estimate spherical CVT–climate overlaps with a 3 × 3 footprint per climate grid cell."""
    step = 3
    width, height = step * _COLUMNS, step * _ROWS
    longitude = np.radians(-180 + (np.arange(width) + 0.5) * 360 / width)
    latitude = np.radians(90 - (np.arange(height) + 0.5) * 180 / height)
    cosine = np.cos(latitude)[:, None]
    xyz = np.column_stack(
        (
            (cosine * np.cos(longitude)[None, :]).ravel(),
            np.repeat(np.sin(latitude), width),
            (cosine * np.sin(longitude)[None, :]).ravel(),
        )
    )
    _, cells = build_export_tree(mesh).query(xyz)
    grid = (np.arange(height) // step)[:, None] * _COLUMNS + (np.arange(width) // step)[None, :]
    latitude_edges = np.linspace(np.pi / 2, -np.pi / 2, height + 1)
    weights = np.repeat(-np.diff(np.sin(latitude_edges)), width)
    return csr_matrix((weights, (cells, grid.ravel())), shape=(mesh.num_cells, _ROWS * _COLUMNS))


def _forcing(
    config: TerrainPipelineConfig,
    planet: Planet | None,
    seed: int,
    co2_mole_fraction: float | None,
    climate_input: ClimateInput | None = None,
) -> dict[str, object]:
    """Pack the shared physical conditions with fast grid settings."""
    if co2_mole_fraction is None and planet is not None and planet.atmosphere is not None:
        co2_mole_fraction = planet.atmosphere.composition.get("CO2")
    physical = climate_input or ClimateInput.from_config(config, co2_mole_fraction)
    return {
        "columns": _COLUMNS,
        "seed": seed & 0xFFFFFFFF,
        "climateInput": physical.model_dump(by_alias=True),
    }


def _monthly_mesh_fields(
    monthly: np.ndarray,
    annual: np.ndarray,
    footprints: csr_matrix,
    mesh: SurfaceGrid,
    equinox_month: float,
) -> tuple[list[np.ndarray], np.ndarray]:
    """Map monthly means to surface cells and start the exported year at spring equinox."""
    areas = np.asarray(footprints.sum(axis=1)).ravel()
    empty = areas == 0
    # Only the sampled legacy operator can leave cells uncovered.
    nearest = np.empty(0, dtype=int)
    if empty.any():
        lat = mesh.cell_lat[empty]
        lon = mesh.cell_lon[empty]
        rows = np.minimum(_ROWS - 1, ((90 - lat) * _ROWS / 180).astype(int))
        columns = (((lon + 180) % 360) * _COLUMNS / 360).astype(int)
        nearest = rows * _COLUMNS + columns
    divisor = np.where(empty, 1.0, areas)[:, None]

    def project(values: np.ndarray) -> np.ndarray:
        mapped = np.asarray(footprints @ values.T) / divisor
        if nearest.size:
            mapped[empty] = values[:, nearest].T
        return mapped.astype(np.float32)

    if equinox_month == 0:
        return [project(field) for field in monthly], project(annual)
    phase_index = (np.arange(_MONTHS) + int(equinox_month)) % _MONTHS
    fraction = equinox_month % 1
    fields = [
        project((1 - fraction) * field[phase_index] + fraction * field[(phase_index + 1) % _MONTHS])
        for field in monthly
    ]
    return fields, project(annual)


def solve_fast_climate(
    mesh: SurfaceGrid,
    config: TerrainPipelineConfig,
    planet: Planet | None,
    seed: int,
    solve_grid: FastGridSolver,
    *,
    on_project: Callable[[], None] | None = None,
    co2_mole_fraction: float | None = None,
    climate_input: ClimateInput | None = None,
    mesh_path: Path | None = None,
) -> dict[str, float]:
    """Prepare the spherical overlaps and write the solver's result back to the simulation grid."""
    if mesh.num_cells == 0:
        raise ValueError("Quick climate requires a nonempty terrain mesh")
    start = time.perf_counter()
    is_land = resolve_land_mask(mesh.cells, config.sea_level_offset_m)
    height_km = cell_column(mesh.cells, "elevation") / 1000
    above_sea_km = np.maximum(height_km - config.sea_level_offset_m / 1000, 0)
    footprints = _footprints(mesh)
    area = np.asarray(footprints.sum(axis=0)).ravel()
    land_area = np.asarray(footprints.T @ is_land.astype(float)).ravel()
    land_height = np.asarray(footprints.T @ (above_sea_km * is_land)).ravel()
    surface = np.stack(
        (
            area_fraction(land_area, area),
            np.divide(land_height, land_area, out=np.zeros_like(land_area), where=land_area > 0),
            land_height / area,
        )
    )
    preparing = time.perf_counter() - start
    start = time.perf_counter()
    packed, metadata = solve_grid(
        surface, _forcing(config, planet, seed, co2_mole_fraction, climate_input)
    )
    exchange_seconds = time.perf_counter() - start
    if on_project is not None:
        on_project()
    start = time.perf_counter()
    mesh._fast_climate_route = {  # type: ignore[attr-defined]
        "route": metadata.get("route", "daily-mean"),
        "version": metadata.get("routeVersion", 1),
    }
    if isinstance(metadata.get("warning"), str):
        mesh._fast_climate_route["warning"] = metadata["warning"]  # type: ignore[attr-defined]
    points = _ROWS * _COLUMNS
    explicit = metadata.get("route") in ("fixed-star", "moving-star")
    monthly_size = 7 * _MONTHS * points
    expected_size = monthly_size + (2 if explicit else 1) * points
    if packed.size != expected_size or not np.isfinite(packed).all():
        raise ValueError("Invalid grid returned by the TypeScript climate core")
    fields = packed[:monthly_size].reshape(7, _MONTHS, points)
    carried_temperature = packed[monthly_size : monthly_size + points]
    reference_height = packed[-points:] if explicit else surface[1]
    anomaly = band_ocean_anomaly(
        fields[2].reshape(_MONTHS, _ROWS, _COLUMNS),
        (1 - surface[0]).reshape(_ROWS, _COLUMNS),
    ).reshape(_MONTHS, -1)
    monthly, static = _monthly_mesh_fields(
        np.concatenate((fields, anomaly[None]), axis=0),
        np.stack((reference_height, carried_temperature)),
        footprints,
        mesh,
        float(metadata["orogenEquinoxMonth"]),
    )
    t, p, slp, we, wn, oe, on, dp = monthly
    local_height, ocean_anomaly = static.T
    if isinstance(mesh, CVTMesh) and mesh_path is not None and mesh.land_mean_elevation_m is None:
        from .elevation_input import legacy_elevation_image, sample_legacy_land_elevation

        sample_legacy_land_elevation(mesh, legacy_elevation_image(mesh_path))
    target_height = above_sea_km
    if mesh.land_mean_elevation_m is not None:
        mean = np.asarray(mesh.land_mean_elevation_m, dtype=float)
        if mean.shape != (mesh.num_cells,) or np.isinf(mean).any():
            raise ValueError("Invalid land mean elevations for the climate mesh")
        target_height = np.where(
            is_land & np.isfinite(mean),
            np.maximum((mean - config.sea_level_offset_m) / 1000, 0),
            above_sea_km,
        )
    # The coarse field retains its original elevation reference.
    t += ((local_height - target_height) * config.lapse_rate_c_km)[:, None]
    p *= np.float32(365.25 * 86400 / (_MONTHS * float(metadata["rainMonthSeconds"])))
    np.maximum(p, 0, out=p)
    _write_mesh_fields(mesh, config, is_land, t, p, slp, we, wn, oe, on, dp, ocean_anomaly)
    seconds = float(metadata["seconds"])
    return {
        "prepare_grid": preparing,
        "solve_grid": seconds,
        "grid_exchange": max(0.0, exchange_seconds - seconds),
        "project_climate": time.perf_counter() - start,
    }


def node_grid_solver(node: str) -> FastGridSolver:
    """Create the same offline Node bridge for builds and climate trials."""

    def solve_grid(
        surface: np.ndarray, forcing: dict[str, object]
    ) -> tuple[np.ndarray, dict[str, Any]]:
        with TemporaryDirectory(prefix="dreamulator-climate-") as tmp:
            directory = Path(tmp)
            surface.astype("<f8", copy=False).tofile(directory / "surface.f64")
            (directory / "forcing.json").write_text(
                json.dumps(forcing, allow_nan=False), encoding="utf-8"
            )
            completed = subprocess.run(
                [node, str(_PACKAGE / "node_climate.mjs"), str(_core_path()), tmp],
                stdout=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
                check=False,
            )
            if completed.returncode:
                raise ValueError(f"Node quick climate exited with code {completed.returncode}")
            return np.fromfile(directory / "climate.f32", dtype="<f4"), json.loads(completed.stdout)

    return solve_grid


def simulate_fast_climate(
    mesh: SurfaceGrid,
    config: TerrainPipelineConfig,
    planet: Planet,
    seed: int,
    node: str,
    *,
    climate_input: ClimateInput | None = None,
    mesh_path: Path | None = None,
) -> dict[str, float]:
    """Run the shared mesh adapter with a local Node process as the grid solver."""
    _console.print(f"  [dim]Prepare 360 × 180 climate grid from {mesh.num_cells:,} cells[/dim]")

    def report_projection() -> None:
        _console.print(
            "  [dim]Project monthly climate to the world mesh and classify Köppen zones[/dim]"
        )

    timings = solve_fast_climate(
        mesh,
        config,
        planet,
        seed,
        node_grid_solver(node),
        on_project=report_projection,
        climate_input=climate_input,
        mesh_path=mesh_path,
    )
    timings["node_climate"] = timings.pop("solve_grid")
    timings["node_exchange"] = timings.pop("grid_exchange")
    return timings


def write_coast_distance(
    mesh: SurfaceGrid, config: TerrainPipelineConfig, is_land: np.ndarray | None = None
) -> None:
    """Populate the geographic input used by civilization for any climate source."""
    if is_land is None:
        is_land = resolve_land_mask(mesh.cells, config.sea_level_offset_m)
    coast, _ = graph_distance_to_coast(mesh.cells, is_land, radius_km=config.radius_km)
    set_cell_column(mesh.cells, "distance_to_coast_km", np.where(np.isfinite(coast), coast, np.nan))


def _write_mesh_fields(
    mesh: SurfaceGrid,
    config: TerrainPipelineConfig,
    is_land: np.ndarray,
    t: np.ndarray,
    p: np.ndarray,
    slp: np.ndarray,
    we: np.ndarray,
    wn: np.ndarray,
    oe: np.ndarray,
    on: np.ndarray,
    dp: np.ndarray,
    ocean_anomaly: np.ndarray,
) -> None:
    mean, cold, hot = t.mean(axis=1), t.min(axis=1), t.max(axis=1)
    annual = p.sum(axis=1)
    warm_rain, cold_rain = warm_cold_half_precip(t, p)
    dry_summer, wet_winter, dry_winter, wet_summer = seasonal_precip_extremes(t, p)
    codes = koppen_classify(
        t_mean_c=mean,
        t_cold_c=cold,
        t_hot_c=hot,
        p_annual_mm=annual,
        p_dry_mm=p.min(axis=1),
        p_wet_mm=p.max(axis=1),
        p_warm_mm=warm_rain,
        p_cold_mm=cold_rain,
        p_dry_summer_mm=dry_summer,
        p_wet_winter_mm=wet_winter,
        p_dry_winter_mm=dry_winter,
        p_wet_summer_mm=wet_summer,
        is_land=is_land,
        t_months_ge10=(t >= 10).sum(axis=1),
    )
    for key, value in (
        ("temperature_C", mean),
        ("precipitation_mm", annual),
        ("temperature_coldest_month_C", cold),
        ("temperature_hottest_month_C", hot),
        ("slp_annual_hpa", slp.mean(axis=1)),
        ("pressure_anomaly_annual_hpa", dp.mean(axis=1)),
        ("wind_east_m_s", we.mean(axis=1)),
        ("wind_north_m_s", wn.mean(axis=1)),
        ("ocean_current_east_m_s", np.where(is_land, 0, oe.mean(axis=1))),
        ("ocean_current_north_m_s", np.where(is_land, 0, on.mean(axis=1))),
        ("sst_anomaly_c", np.where(is_land, 0, ocean_anomaly)),
    ):
        set_cell_column(mesh.cells, key, value)
    set_cell_column(mesh.cells, "koppen_class", np.asarray(codes, dtype=str))
    write_coast_distance(mesh, config, is_land)
    for key, field in (
        ("_t_monthly_c", t),
        ("_p_monthly_mm", p),
        ("_pressure_monthly", dp),
        ("_wind_east_monthly", we),
        ("_wind_north_monthly", wn),
    ):
        object.__setattr__(mesh, key, field)
    _console.print(
        f"  Annual temperature {mean.min():.1f}–{mean.max():.1f} °C, "
        f"precipitation {annual.min():.0f}–{annual.max():.0f} mm/yr"
    )
