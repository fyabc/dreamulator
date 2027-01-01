"""Read a closed EPS window and adopt it through the pinned GCM build path."""

from __future__ import annotations

import hashlib
import json
import math
import re
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, field_validator
from pydantic.alias_generators import to_camel

from dreamulator.branch_manager import BranchManager
from dreamulator.climate_publication import publish_current_climate, stage_climate_inputs
from dreamulator.climate_support import legacy_radiation_blocker
from dreamulator.climate_trial import (
    CLIMATE_FORCING_FILENAME,
    BranchClimateForcing,
    resolve_trial_source,
)
from dreamulator.gcm.earth_evaluation import orbit_phase_weights
from dreamulator.gcm.eps_raster import EpsTerrainError, FormalEpsRaster
from dreamulator.gcm.fields import GCM_FIELDS_FILENAME, GcmFieldSet, provenance_path, save_field_set
from dreamulator.gcm.to_mesh import (
    LAPSE_K_PER_M,
    SECONDS_PER_EARTH_MONTH,
    SLP_SMOOTHING_N0,
    project_orbital_climate,
    spectral_smooth,
)
from dreamulator.models.layers import Layer, get_layer_index
from dreamulator.parameter_lab import eps_surface_values, save_lab, validate_eps_surface
from dreamulator.parameter_registry import load_registry

if TYPE_CHECKING:
    from collections.abc import Callable
    from os import stat_result

    from dreamulator.climate_trial import TrialSource
    from dreamulator.engine.progress import PipelineEvent
    from dreamulator.map.models import SurfaceGrid

EPS_ARCHIVE_MAX_BYTES = 32 * 1024**2


class _ArchiveModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, extra="forbid", allow_inf_nan=False)


class _Forcing(_ArchiveModel):
    rotation_period_days: float = Field(gt=0)
    orbital_period_days: float = Field(gt=0)
    stellar_flux_w_per_m2: float = Field(gt=0)
    eccentricity: float = Field(ge=0, lt=1)
    obliquity_deg: float = Field(ge=0, le=180)
    sea_level_pressure_pa: float = Field(gt=0)
    co2_mole_fraction: float = Field(ge=0, le=1)
    co2_assumed_zero: Literal[True] | None = None
    dry_composition: dict[str, float] | None = None
    eps_surface: dict[str, float] = Field(
        default_factory=lambda: {spec.id[4:]: spec.default for spec in load_registry().eps_surface}
    )

    periapsis_solar_longitude_deg: float = Field(ge=0, lt=360)
    epoch_mean_anomaly_deg: float = Field(ge=0, lt=360)

    @field_validator("eps_surface", mode="before")
    @classmethod
    def _surface_settings(cls, value: dict[str, float]) -> dict[str, float]:
        return validate_eps_surface(value)


class _RasterSource(_ArchiveModel):
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    width: int = Field(gt=0, strict=True)
    height: int = Field(gt=0, strict=True)
    min_m: float
    max_m: float
    sea_level_m: float


class _InitialState(_ArchiveModel):
    """Record the effective starting condition without changing world inputs."""

    strategy: Literal["fast", "fixed288", "custom"]
    temperature_k: float = Field(gt=0)
    fallback: Literal["zeroCo2"] | None = None


class _Surface(_ArchiveModel):
    initialization: _InitialState | None = None
    mesh_sha256: str | None = Field(pattern=r"^[a-f0-9]{64}$")
    raster_source: _RasterSource | None = None
    comparison_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    surface_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    radius_m: float = Field(gt=0)
    gravity_m_per_s2: float = Field(gt=0)


class _Grid(_ArchiveModel):
    latitude_deg: list[float]
    longitude_count: Literal[64, 128]
    first_longitude_deg: Literal[0]
    elevation_m: list[float]
    land_mask: list[Literal[0, 1]]


class _Month(_ArchiveModel):
    from_step: int = Field(ge=0, strict=True)
    until_step: int = Field(gt=0, strict=True)
    air_temperature_2m_k: list[float] = Field(alias="airTemperature2mK")
    precipitation_mm: list[float]
    sea_level_pressure_hpa: list[float]
    lowest_layer_wind_east_ms: list[float]
    lowest_layer_wind_north_ms: list[float]


class EpsClimateArchive(_ArchiveModel):
    """One complete orbit of native-grid means and precipitation totals."""

    format: Literal["dreamulator-eps-climate-v1"]
    run_id: str = Field(min_length=1, max_length=128)
    solver_version: Literal["ourwebeps-stock-map-v2"]
    resolution: Literal[21, 42]
    steps_per_orbit: int = Field(ge=12, strict=True)
    seconds_per_step: Literal[300, 600, 900, 1200, 1800, 2700]
    forcing: _Forcing
    source: _Surface
    grid: _Grid
    months: list[_Month] = Field(min_length=12, max_length=12)

    @classmethod
    def read(cls, path: Path) -> EpsClimateArchive:
        """Read a bounded result file, before allocating model arrays."""
        with path.open("rb") as stream:
            limit = EPS_ARCHIVE_MAX_BYTES
            content = stream.read(limit + 1)
        if len(content) > limit:
            raise ValueError("An EPS climate result must fit in 32 MiB")
        return cls.model_validate_json(content)


def _mesh_source_hash(mesh: SurfaceGrid, sea_level_m: float) -> str:
    """Hash the source columns and precision used by the split browser mesh."""
    samples = np.empty((mesh.num_cells, 5), dtype="<f4")
    from dreamulator.map.grid_columns import cell_column, cell_labels

    for i, name in enumerate(("lat", "lon", "area_km2")):
        samples[:, i] = cell_column(mesh.cells, name)
    above_sea = cell_column(mesh.cells, "elevation", np.float32).astype(float) - sea_level_m
    water = cell_labels(mesh.cells, "water_class")
    samples[:, 3] = np.where(
        water != "", water != "ocean", cell_column(mesh.cells, "is_lake", bool) | (above_sea > 0)
    )
    samples[:, 4] = above_sea
    return hashlib.sha256(samples.tobytes()).hexdigest()


def _validate_source(
    archive: EpsClimateArchive, source: TrialSource, *, apply_trial_spin: bool
) -> BranchClimateForcing:
    forcing = archive.forcing
    changes: dict[str, float] = {}
    if apply_trial_spin:
        if forcing.obliquity_deg != source.config.axial_tilt_deg:
            changes["axial_tilt_deg"] = forcing.obliquity_deg
        if forcing.rotation_period_days != source.config.rotation_period_days:
            changes["rotation_period_days"] = forcing.rotation_period_days
    override = BranchClimateForcing.model_validate(changes)
    if apply_trial_spin:
        override.apply(source.config)
    physical = source.physical_input()
    if legacy_radiation_blocker(
        physical.legacy_sub_planet_warming_k,
    ):
        raise ValueError("The source world requires radiation options unsupported by EPS")
    if forcing.dry_composition is not None:
        actual = forcing.dry_composition
        atmosphere = source.planet.atmosphere if source.planet else None
        formal = atmosphere.composition if atmosphere else {}
        if not formal or any(
            not math.isclose(actual.get(gas, 0), formal.get(gas, 0), abs_tol=1e-12)
            for gas in actual.keys() | formal.keys()
        ):
            raise ValueError("The archive's atmospheric mixture differs from the source world")
    expected = (
        (archive.source.radius_m, physical.radius_m),
        (archive.source.gravity_m_per_s2, physical.gravity_m_per_s2),
        (forcing.orbital_period_days * 86400, physical.orbital_period_s),
        (forcing.stellar_flux_w_per_m2, physical.stellar_flux_w_per_m2),
        (forcing.rotation_period_days * 86400, physical.rotation_period_s),
        (forcing.obliquity_deg, physical.obliquity_deg),
        (forcing.eccentricity, physical.eccentricity),
        (forcing.sea_level_pressure_pa, physical.sea_level_pressure_pa),
        (forcing.co2_mole_fraction, physical.co2_mole_fraction or 0),
        (forcing.periapsis_solar_longitude_deg, physical.periapsis_solar_longitude_deg),
        (forcing.epoch_mean_anomaly_deg, physical.epoch_mean_anomaly_deg or 0),
    )
    if any(
        not math.isclose(actual, wanted, abs_tol=1e-9, rel_tol=1e-12) for actual, wanted in expected
    ):
        raise ValueError("The archive's atmospheric or orbital input differs from the source world")
    if archive.steps_per_orbit != math.floor(
        physical.orbital_period_s / archive.seconds_per_step + 0.5
    ):
        raise ValueError("The archive calendar differs from the source orbit")
    return override


def _equinox_phase(forcing: _Forcing) -> float:
    """Find solar longitude zero in the archive's mean-anomaly time coordinate."""
    true = math.radians(-forcing.periapsis_solar_longitude_deg)
    e = forcing.eccentricity
    eccentric = math.atan2(math.sqrt(1 - e * e) * math.sin(true), e + math.cos(true))
    return (
        (eccentric - e * math.sin(eccentric) - math.radians(forcing.epoch_mean_anomaly_deg))
        / math.tau
    ) % 1


def _aligned_fields(archive: EpsClimateArchive) -> tuple[int, np.ndarray]:
    """Align the complete orbit to vernal time bins, preserving precipitation totals."""
    nlon = archive.grid.longitude_count
    nlat = nlon // 2
    points = nlat * nlon
    if nlon != (64 if archive.resolution == 21 else 128):
        raise ValueError("The EPS grid does not match its resolution")
    mu, _ = np.polynomial.legendre.leggauss(nlat)
    if len(archive.grid.latitude_deg) != nlat or not np.allclose(
        archive.grid.latitude_deg, np.degrees(np.arcsin(mu[::-1])), atol=1e-7, rtol=0
    ):
        raise ValueError("The EPS result does not use the declared Gaussian latitudes")
    if len(archive.grid.elevation_m) != points or len(archive.grid.land_mask) != points:
        raise ValueError("The EPS terrain has an invalid size")
    start = archive.months[0].from_step
    period = archive.steps_per_orbit
    edges = start + np.arange(13, dtype=np.int64) * period // 12
    if start % period or any(
        (month.from_step, month.until_step) != (edges[i], edges[i + 1])
        for i, month in enumerate(archive.months)
    ):
        raise ValueError("The EPS result must have twelve consecutive complete model months")
    values = np.asarray(
        [
            [
                month.air_temperature_2m_k,
                month.precipitation_mm,
                month.sea_level_pressure_hpa,
                month.lowest_layer_wind_east_ms,
                month.lowest_layer_wind_north_ms,
            ]
            for month in archive.months
        ],
        dtype=np.float64,
    )
    if values.shape != (12, 5, points) or not np.isfinite(values).all():
        raise ValueError("EPS climate fields do not match the declared grid")
    if np.any(values[:, 0] <= 0) or np.any(values[:, 1] < 0) or np.any(values[:, 2] <= 0):
        raise ValueError("EPS climate contains invalid temperature, precipitation or pressure")
    # A total must become a rate before rotating its window. The mapped field set uses
    # the existing Earth-reference month convention for precipitation and Köppen.
    values[:, 0] -= 273.15
    values[:, 1] *= (SECONDS_PER_EARTH_MONTH / (np.diff(edges) * archive.seconds_per_step))[:, None]
    weights = orbit_phase_weights(edges, start, period, _equinox_phase(archive.forcing) * period)
    aligned = (weights @ values.reshape(12, -1)).reshape(12, 5, nlat, nlon)
    return start, aligned[..., ::-1, :]


def _project_windows(
    world: Path,
    planet: str,
    parent: str | None,
    source: TrialSource,
    first: EpsClimateArchive,
    additional: list[Path],
) -> tuple[GcmFieldSet, FormalEpsRaster | None, stat_result]:
    from dreamulator.map.export import load_surface_grid

    start, mean = _aligned_fields(first)
    mesh_digest = first.source.mesh_sha256
    raster = None
    verified_raster = None
    if mesh_digest is None:
        raster = FormalEpsRaster.resolve(world, planet, parent)
        png = raster.path.read_bytes()
        verified_raster = raster.version(png)
        version = first.source.raster_source
        matches = (
            version.model_dump() == verified_raster
            if version is not None
            else raster.matches_boundary(
                png,
                first.grid.latitude_deg,
                first.resolution,
                first.grid.longitude_count,
                first.grid.elevation_m,
                first.grid.land_mask,
            )
        )
        if not matches:
            raise EpsTerrainError(
                "eps_raster_mismatch",
                "The EPS terrain does not match the branch's official heightmap",
            )
        del png
    mesh_stat = source.mesh_path.stat()
    mesh = load_surface_grid(source.mesh_path)
    if mesh_digest is not None and mesh_digest != _mesh_source_hash(
        mesh, source.config.sea_level_offset_m
    ):
        raise EpsTerrainError(
            "eps_mesh_mismatch",
            "The archive terrain and land mask do not match the source world's model grid",
        )
    starts = {start}
    for path in additional:
        archive = EpsClimateArchive.read(path)
        for name in (
            "run_id",
            "solver_version",
            "resolution",
            "steps_per_orbit",
            "seconds_per_step",
            "forcing",
            "source",
            "grid",
        ):
            if getattr(archive, name) != getattr(first, name):
                raise ValueError("Every selected year must come from the same EPS run and inputs")
        subsequent, aligned = _aligned_fields(archive)
        if subsequent in starts:
            raise ValueError("The same EPS year was selected more than once")
        starts.add(subsequent)
        mean += aligned
    mean /= len(starts)
    tas, rain, pressure, east, north = mean.transpose(1, 0, 2, 3)
    lat = np.asarray(first.grid.latitude_deg[::-1])
    nlon = first.grid.longitude_count
    shape = (lat.size, nlon)
    pressure = spectral_smooth(pressure, lat, SLP_SMOOTHING_N0)
    provenance = {
        "source": "ourwebeps",
        "run_id": first.run_id,
        "solver_version": first.solver_version,
        "resolution": first.resolution,
        "seconds_per_step": first.seconds_per_step,
        "windows": [[step, step + first.steps_per_orbit] for step in sorted(starts)],
        "wind_source": "EPS lowest atmospheric layer (sigma 0.95)",
        "phase_origin": "northern vernal equinox (Keplerian input)",
        "precipitation_basis": "mm per reference year (365.25/12 days per month)",
        "slp_smoothing": f"Hoskins spectral filter, 0.1 at n = {SLP_SMOOTHING_N0}",
        "lapse_k_per_m": LAPSE_K_PER_M,
        "sea_level_m": source.config.sea_level_offset_m,
        "eps_source": first.source.model_dump(),
        "eps_surface": first.forcing.eps_surface,
        **({"verified_raster": verified_raster} if verified_raster is not None else {}),
        "climate_input": source.physical_input().model_dump(by_alias=True),
    }
    fields = project_orbital_climate(
        mesh,
        lat,
        np.arange(nlon) * (360 / nlon),
        tas_m=tas,
        pr_m=rain,
        psl_m=pressure,
        u_m=east,
        v_m=north,
        ocean_grid=np.asarray(first.grid.land_mask).reshape(shape)[::-1] == 0,
        zsurf=np.asarray(first.grid.elevation_m).reshape(shape)[::-1],
        sea_level_m=source.config.sea_level_offset_m,
        provenance=provenance,
    )

    return fields, raster, mesh_stat


def prepare_browser_eps(world: Path, planet: str, archive: Path, output: Path) -> None:
    """Project a closed orbit on a disposable baseline for an independent local copy."""
    source = resolve_trial_source(world, planet, None)
    if not source.primary:
        raise ValueError("Only the primary planet can supply the formal climate layer")
    first = EpsClimateArchive.read(archive)
    _validate_source(first, source, apply_trial_spin=True)
    fields, _, _ = _project_windows(world, planet, None, source, first, [])
    output.mkdir(parents=True, exist_ok=True)
    save_field_set(output / GCM_FIELDS_FILENAME, fields)
    forcing = BranchClimateForcing(
        axial_tilt_deg=source.config.axial_tilt_deg,
        rotation_period_days=source.config.rotation_period_days,
    )
    (output / CLIMATE_FORCING_FILENAME).write_text(
        forcing.model_dump_json(exclude_none=True), encoding="utf-8"
    )
    surface = {"planets": [{"id": planet, **first.forcing.eps_surface}]}
    (output / "eps.yaml").write_text(json.dumps(surface), encoding="utf-8")


def adopt_eps_climate(
    world: Path,
    planet: str,
    parent: str | None,
    branch: str | None,
    archives: list[Path],
    *,
    keep_source_parameters: bool = False,
    save_trial_parameters: bool = False,
    on_progress: Callable[[PipelineEvent], None] | None = None,
) -> Path:
    """Build pinned climate privately. A missing new name updates the source branch."""
    from dreamulator.engine import get_all_engines
    from dreamulator.engine.pipeline import run_pipeline
    from dreamulator.io.loader import load_world
    from dreamulator.map.layout import PlanetLayout
    from dreamulator.resolver import LayerResolver

    if (
        branch is not None and not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}", branch)
    ) or not archives:
        raise ValueError("Supply a valid target and at least one EPS climate result")
    if parent and not re.fullmatch(r"[\w-][\w.-]*", parent):
        raise ValueError("Invalid source branch name")
    if world.name == "earth" and parent is None:
        raise ValueError("Choose a model branch of Earth as the source")
    from dreamulator.build_origin import check_write

    current_branch = branch is None
    check_write(world, parent, "lab", fork=not current_branch)
    apply_trial_spin = save_trial_parameters or (not current_branch and not keep_source_parameters)
    active_branch = parent if current_branch else branch
    branches = BranchManager(world).branches_dir
    target = world if active_branch is None else branches / active_branch
    if not current_branch and (target.exists() or target.is_symlink()):
        raise FileExistsError("The selected climate branch already exists")
    if branches.is_symlink() or target.is_symlink():
        raise ValueError("Cannot write to the requested climate branch")
    if current_branch:
        fork = LayerResolver(world, parent).get_fork_layer()
        if fork is not None and get_layer_index(fork) > get_layer_index(Layer.CLIMATE):
            raise ValueError("The current branch inherits its climate")
    source = resolve_trial_source(world, planet, parent)
    if not source.primary:
        raise ValueError("Only the primary planet can supply the formal climate layer")
    first = EpsClimateArchive.read(archives[0])
    original_surface = eps_surface_values(world, parent, planet)
    surface_changes = {
        f"eps.{key}": value
        for key, value in first.forcing.eps_surface.items()
        if original_surface[key] != value
    }
    if surface_changes and not apply_trial_spin:
        raise ValueError("EPS surface settings differ from the source world")
    override = _validate_source(first, source, apply_trial_spin=apply_trial_spin)
    fields, raster, mesh_stat = _project_windows(world, planet, parent, source, first, archives[1:])

    branches.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix=".eps-adopt-", dir=branches) as temp:
        staging = Path(temp) / world.name
        stage_climate_inputs(world, staging, parent)
        if branch is None:
            branch_dir = staging if parent is None else staging / "branches" / parent
        else:
            branch_dir = BranchManager(staging).create_branch(
                branch, "climate", parent=parent, climate_source="gcm"
            )
        inputs = branch_dir / "layers" / "climate" / "input"
        inputs.mkdir(parents=True, exist_ok=True)
        extra_inputs: tuple[Path, ...] = ()
        if override.model_fields_set:
            from dreamulator.parameter_lab import _climate_forcing_path, _write_climate_forcing

            _write_climate_forcing(
                staging,
                active_branch,
                override.model_dump(exclude_none=True),
                _climate_forcing_path(staging, parent),
            )
            extra_inputs = tuple(
                path
                for path in (inputs / CLIMATE_FORCING_FILENAME, inputs / "terrain_config.yaml")
                if path.is_file()
            )
        if surface_changes:
            save_lab(staging, active_branch, planet, surface_changes, None, read_only=False)
            extra_inputs += (inputs / "eps.yaml",)
        field_path = inputs / GCM_FIELDS_FILENAME
        field_path.unlink(missing_ok=True)
        provenance_path(field_path).unlink(missing_ok=True)
        save_field_set(field_path, fields)
        del fields
        layout = PlanetLayout.for_planet(branch_dir / "maps" / planet, planet)
        mesh_target = layout.path("mesh_combined", for_write=True)
        shutil.copyfile(source.mesh_path, mesh_target)
        from dreamulator.climate_publication import stage_water_surface

        stage_water_surface(world, parent, planet, layout.root)
        results = run_pipeline(
            get_all_engines(),
            staging,
            load_world(world).seed.seed,
            branch=active_branch,
            only_engine="climate",
            start_layer=Layer.CLIMATE,
            force=True,
            on_progress=on_progress,
        )
        if not results or any(not result.success for result in results):
            raise ValueError(
                "Could not build the pinned EPS climate: "
                + "; ".join(warning for result in results for warning in result.warnings)
            )
        if any(
            not layout.exists(key)
            for key in ("mesh_combined", "climate_monthly_msgpack", "climate_yearly_msgpack")
        ):
            raise ValueError("The pinned climate build did not write all required products")
        current = resolve_trial_source(world, planet, parent)
        current_stat = current.mesh_path.stat()
        if (
            not current.primary
            or current.mesh_path != source.mesh_path
            or (current_stat.st_ino, current_stat.st_mtime_ns, current_stat.st_size)
            != (mesh_stat.st_ino, mesh_stat.st_mtime_ns, mesh_stat.st_size)
        ):
            raise ValueError("The source terrain changed while the EPS branch was building")
        _validate_source(first, current, apply_trial_spin=apply_trial_spin)
        if raster is not None and FormalEpsRaster.resolve(world, planet, parent) != raster:
            raise EpsTerrainError(
                "eps_raster_mismatch", "The official heightmap changed while saving EPS climate"
            )
        if current.config.sea_level_offset_m != source.config.sea_level_offset_m:
            raise ValueError("The source sea level changed while the EPS climate was building")
        if eps_surface_values(world, parent, planet) != original_surface:
            raise ValueError("The source EPS surface settings changed during adoption")
        if current.physical_input() != source.physical_input():
            raise ValueError("The source inputs changed while the EPS branch was building")
        check_write(world, parent, "lab", fork=not current_branch)
        if current_branch:
            publish_current_climate(
                branch_dir,
                target,
                Path(temp) / "previous",
                planet,
                (*extra_inputs, field_path, provenance_path(field_path)),
            )
        elif target.exists() or target.is_symlink():
            raise FileExistsError("The selected climate branch already exists")
        else:
            branch_dir.rename(target)
    return target
