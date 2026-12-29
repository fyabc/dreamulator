"""Compute an isolated climate result from a world's geological mesh."""

from __future__ import annotations

import hashlib
import json
import shutil
import sys
from dataclasses import asdict, dataclass, fields, replace
from pathlib import Path
from time import monotonic
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from dreamulator import __version__
from dreamulator.climate_input import ClimateInput
from dreamulator.climate_support import fast_climate_blocker

if TYPE_CHECKING:
    from collections.abc import Callable

    from dreamulator.map.fast_climate import FastGridSolver
    from dreamulator.map.pipeline_types import TerrainPipelineConfig
    from dreamulator.models.planet import Planet


# Unified with the frontend browser-build limit (maxWorldGridCells) and
# MAX_BUILD_CELLS: browser fast trials are validated up to 200k cells.
BROWSER_TRIAL_MAX_CELLS = 200_000
CLIMATE_FORCING_FILENAME = "climate_forcing.yaml"


def trial_mesh_bytes(cells: int) -> int:
    """Conservative grid allowance, independent of the host's minimum job budget."""
    return cells * 32 * 1024


class TrialUnavailableError(ValueError):
    """The selected map cannot be used as a local trial source."""


class SpinForcing(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    axial_tilt_deg: float | None = Field(default=None, ge=0, le=180)
    rotation_period_days: float | None = Field(default=None, gt=0)

    def apply(self, config: TerrainPipelineConfig) -> None:
        for name in SpinForcing.model_fields:
            if (value := getattr(self, name)) is not None:
                setattr(config, name, value)


class TrialForcing(SpinForcing):
    surface_pressure_hpa: float | None = Field(default=None, gt=0)
    co2_mole_fraction: float | None = Field(default=None, ge=0, le=1)

    @classmethod
    def from_config(cls, config: TerrainPipelineConfig, co2: float | None = None) -> TrialForcing:
        return cls(
            axial_tilt_deg=config.axial_tilt_deg,
            rotation_period_days=config.rotation_period_days,
            surface_pressure_hpa=config.surface_pressure_hpa,
            co2_mole_fraction=co2,
        )


class BranchClimateForcing(SpinForcing):
    """Persist the solver of a trial adopted as a branch."""

    solver: Literal["orogen"] | None = None

    @model_validator(mode="before")
    @classmethod
    def _read_old_branch(cls, data: object) -> object:
        if isinstance(data, dict):
            return {
                key: val
                for key, val in data.items()
                if key not in ("albedo", "greenhouse_warming_k")
            }
        return data


class TrialWorldParameters(BaseModel):
    """Authored world defaults for fields that saved climate can override."""

    axial_tilt_deg: float
    rotation_period_days: float


class TrialMemoryShortfall(BaseModel):
    cells: int
    available_bytes: int
    required_available_bytes: int


class TrialOptions(TrialForcing):
    """Effective defaults and the inputs needed to check model availability."""

    orbital_period_days: float
    climate_input: ClimateInput
    world_parameters: TrialWorldParameters
    memory_shortfall: TrialMemoryShortfall | None = None


class TrialRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    branch: str | None = Field(default=None, pattern=r"^[\w-][\w.-]*$")
    forcing: TrialForcing = Field(default_factory=TrialForcing)


class TrialProgress(BaseModel):
    stage: str
    started_at: float
    cells: int | None = None
    months_done: int | None = None
    months_total: int | None = None
    moisture_pass: int | None = None


class TrialInputs(BaseModel):
    solver: Literal["ebm", "orogen"] = "ebm"
    solver_version: str
    mesh_sha256: str
    config_sha256: str
    forcing: TrialForcing
    radius_km: float
    climate_input: ClimateInput | None = None
    fast_climate: dict[str, str | int] | None = None


@dataclass(frozen=True)
class TrialSource:
    config: TerrainPipelineConfig
    mesh_path: Path
    planet: Planet | None = None
    primary: bool = False
    co2_mole_fraction: float | None = None
    epoch_mean_anomaly_deg: float | None = None
    climate_input: ClimateInput | None = None

    def world_parameters(self) -> TrialWorldParameters:
        """Read the planet defaults independently of a pinned climate result."""
        planet = self.planet
        return TrialWorldParameters(
            axial_tilt_deg=planet.axial_tilt_deg if planet else self.config.axial_tilt_deg,
            rotation_period_days=planet.rotation_period_days
            if planet
            else self.config.rotation_period_days,
        )

    def with_forcing(self, forcing: TrialForcing) -> TrialSource:
        """Apply only this run's overrides. Never mutate the source or the saved atmosphere."""
        config = replace(self.config)
        forcing.apply(config)
        co2 = self.co2_mole_fraction
        updates: dict[str, float] = {}
        if forcing.surface_pressure_hpa is not None:
            config.surface_pressure_hpa = forcing.surface_pressure_hpa
            updates["sea_level_pressure_pa"] = forcing.surface_pressure_hpa * 100
        if forcing.co2_mole_fraction is not None:
            co2 = forcing.co2_mole_fraction
            updates["co2_mole_fraction"] = co2
        physical = self.climate_input.model_copy(update=updates) if self.climate_input else None
        return replace(self, config=config, co2_mole_fraction=co2, climate_input=physical)

    def physical_input(self) -> ClimateInput:
        """Use the resolved conditions with the rotation and tilt of this trial."""
        if self.climate_input is not None:
            return self.climate_input.model_copy(
                update={
                    "rotation_period_s": self.config.rotation_period_days * 86400,
                    "obliquity_deg": self.config.axial_tilt_deg,
                }
            )
        return ClimateInput.from_config(
            self.config, self.co2_mole_fraction, self.epoch_mean_anomaly_deg
        )


def browser_trial_manifest(source: TrialSource, *, cells: int, mesh: str) -> dict[str, object]:
    """The browser trial inputs shared by static export and browser world builds."""
    config = asdict(source.config)
    forcing = TrialForcing.from_config(source.config, source.co2_mole_fraction).model_dump(
        mode="json", exclude_none=True
    )
    co2 = source.co2_mole_fraction
    return {
        "version": 1,
        "climateInput": source.physical_input().model_dump(by_alias=True),
        "worldParameters": source.world_parameters().model_dump(mode="json"),
        "cells": cells,
        "mesh": mesh,
        "forcing": forcing,
        "config": config,
        **({"co2MoleFraction": co2} if co2 is not None else {}),
    }


def resolve_trial_source(world_dir: Path, planet_id: str, branch: str | None) -> TrialSource:
    """Use the formal input resolution and require existing astronomical and geological data."""
    from dreamulator.engine.climate import (
        ClimateEngine,
        _is_reference_anchor,
        geological_mesh_candidates,
    )
    from dreamulator.engine.physical_inputs import load_planets
    from dreamulator.io.loader import load_world
    from dreamulator.resolver import LayerResolver

    if branch is None and _is_reference_anchor(world_dir):
        raise TrialUnavailableError("reference_anchor")

    layers = LayerResolver(world_dir, branch).resolve_all_layers()
    inputs = {layer.value: source.input_dir for layer, source in layers.items() if source.input_dir}
    derived = {
        layer.value: source.derived_dir for layer, source in layers.items() if source.derived_dir
    }
    base = world_dir / "branches" / branch if branch is not None else world_dir
    engine = ClimateEngine(
        world_dir,
        0,
        layer_input_dirs=inputs,
        layer_derived_dirs=derived,
        layer_output_dir=base / "layers" / "climate" / "derived",
        maps_output_dir=base / "maps",
    )
    planet_path = engine.find_input("planets.yaml")
    if planet_path is None or engine.find_input("stellar_derived.yaml") is None:
        raise TrialUnavailableError("build_inputs")
    planets, _ = load_planets(planet_path)
    planet = next((candidate for candidate in planets if candidate.id == planet_id), None)
    if planet is None:
        raise TrialUnavailableError("body_not_supported")

    candidates, _ = geological_mesh_candidates(
        derived, inputs, base / "maps", planet_id=planet_id, world_dir=world_dir
    )
    mesh_path = next(
        (
            path
            for path in candidates
            if path.parent.name == planet_id
            or (path.parent.name == "mesh" and path.parent.parent.name == planet_id)
        ),
        None,
    )
    if mesh_path is None:
        raise TrialUnavailableError("build_mesh")
    config, _ = engine.resolve_config(planet)
    config.seed = load_world(world_dir).seed.seed
    co2 = planet.atmosphere.composition.get("CO2") if planet.atmosphere is not None else None
    return TrialSource(
        config,
        mesh_path,
        planet,
        planet is planets[0],
        co2,
        climate_input=engine.physical_input(config, planet),
    )


def trial_config_json(
    config: TerrainPipelineConfig, *, co2_mole_fraction: float | None = None
) -> str:
    settings = {
        field.name: value
        for field in fields(config)
        if (value := getattr(config, field.name)) is None
        or isinstance(value, (str, float, int, bool))
    }
    if co2_mole_fraction is not None:
        settings["co2_mole_fraction"] = co2_mole_fraction
    return json.dumps(settings, sort_keys=True, separators=(",", ":"))


def compute_trial(
    source: TrialSource,
    forcing: TrialForcing,
    output: Path,
    budget: int,
    *,
    diagnostic_pngs: bool = True,
    on_progress: Callable[[TrialProgress], None] | None = None,
    fast_grid_solver: FastGridSolver,
) -> None:
    """Run the production solver and exporter without touching the input files."""
    from dreamulator.map.export import (
        MESH_FILENAME,
        export_climate_layers,
        load_cvt_mesh_model,
        save_cvt_mesh,
    )

    progress = TrialProgress(stage="reading", started_at=monotonic())

    def publish() -> None:
        if on_progress is not None:
            on_progress(progress)
            return
        temp = output / "progress.tmp"
        temp.write_text(progress.model_dump_json(), encoding="utf-8")
        temp.replace(output / "progress.json")

    def phase(stage: str) -> None:
        progress.stage = stage
        progress.started_at = monotonic()
        progress.months_done = progress.months_total = progress.moisture_pass = None
        publish()

    source = source.with_forcing(forcing)
    physical = source.physical_input()
    rotation = physical.rotation_period_s / 86400
    year = physical.orbital_period_s / 86400
    co2 = physical.co2_mole_fraction
    blocker = fast_climate_blocker(rotation, year, co2, physical)
    if blocker:
        raise TrialUnavailableError(blocker)
    publish()
    with source.mesh_path.open("rb") as stream:
        mesh_sha256 = hashlib.file_digest(stream, "sha256").hexdigest()
    mesh = load_cvt_mesh_model(source.mesh_path, reset_dynamic=True, columnar=True)
    progress.cells = mesh.num_cells
    if trial_mesh_bytes(max(mesh.num_cells, len(mesh.cells))) > budget:
        raise TrialUnavailableError("memory_budget")

    config_json = trial_config_json(source.config, co2_mole_fraction=co2)
    trial_inputs = TrialInputs(
        solver="orogen",
        solver_version=__version__,
        mesh_sha256=mesh_sha256,
        config_sha256=hashlib.sha256(config_json.encode("utf-8")).hexdigest(),
        forcing=TrialForcing.from_config(source.config, co2),
        radius_km=source.config.radius_km,
        climate_input=physical,
    )
    (output / "inputs.json").write_text(
        trial_inputs.model_dump_json(by_alias=True), encoding="utf-8"
    )
    (output / "config.json").write_text(config_json, encoding="utf-8")

    from dreamulator.map.fast_climate import solve_fast_climate

    phase("fastPrepare")
    solve_fast_climate(
        mesh,
        source.config,
        source.planet,
        source.config.seed,
        fast_grid_solver,
        on_project=lambda: phase("fastProject"),
        climate_input=physical,
        mesh_path=source.mesh_path,
    )
    trial_inputs.fast_climate = getattr(mesh, "_fast_climate_route", None)
    (output / "inputs.json").write_text(
        trial_inputs.model_dump_json(by_alias=True), encoding="utf-8"
    )
    phase("export")
    save_cvt_mesh(output / MESH_FILENAME, mesh)
    export_climate_layers(
        mesh,
        output,
        source.config,
        diagnostic_pngs=diagnostic_pngs,
        climate_solver="orogen",
        truth_meta_path=output / "source-truth.json",
    )
    if source.primary and source.planet is not None:
        import yaml

        from dreamulator.engine.climate import climate_summary

        summary = climate_summary(mesh, source.planet, source.config)
        summary["climate_source"] = "engine"
        summary["climate_solver"] = "orogen"
        summary["climate_input"] = physical.model_dump(by_alias=True)
        summary["fast_climate"] = getattr(mesh, "_fast_climate_route", None)
        (output / "climate_summary.yaml").write_text(
            yaml.safe_dump(summary, allow_unicode=True), encoding="utf-8"
        )
    if not (output / "climate_monthly.msgpack").is_file():
        raise TrialUnavailableError("missing_result")


def _capture_surface(world: Path, planet: str, branch: str | None, output: Path) -> None:
    import yaml
    from pydantic import ValidationError

    from dreamulator.map.manager import MapManager
    from dreamulator.map.models import MapMetadata

    maps = MapManager(world, branch)
    metadata = maps.find_map_artifact(planet, "map_yaml")
    elevation = maps.find_map_artifact(planet, "exchange_png")
    truth = maps.find_map_artifact(planet, "truth_json")
    if truth is not None:
        shutil.copyfile(truth, output / "source-truth.json")
    if metadata is not None and elevation is not None:
        try:
            with metadata.open(encoding="utf-8") as stream:
                surface = MapMetadata.model_validate(yaml.safe_load(stream))
            if surface.planet_id == planet:
                shutil.copyfile(elevation, output / "elevation.png")
                (output / "surface.json").write_text(surface.model_dump_json(), encoding="utf-8")
        except (OSError, ValidationError, yaml.YAMLError):
            (output / "surface.json").unlink(missing_ok=True)


def _worker() -> None:
    world_dir, planet_id, directory, memory_bytes = sys.argv[1:]
    output = Path(directory)
    budget = int(memory_bytes)
    if sys.platform.startswith("linux"):
        import resource

        # Use RLIMIT_DATA rather than RLIMIT_AS: Node.js (V8) reserves a multi-GiB
        # virtual address space cage on 64-bit Linux regardless of actual RSS.
        current, hard = resource.getrlimit(resource.RLIMIT_DATA)
        limit = min(budget, current) if current != resource.RLIM_INFINITY else budget
        resource.setrlimit(resource.RLIMIT_DATA, (limit, hard))
    try:
        request = TrialRequest.model_validate_json((output / "request.json").read_bytes())
        world = Path(world_dir)
        source = resolve_trial_source(world, planet_id, request.branch)
        from dreamulator.map.fast_climate import fast_climate_runtime, node_grid_solver

        node = fast_climate_runtime()
        if node is None:
            raise TrialUnavailableError("fast_runtime")
        _capture_surface(world, planet_id, request.branch, output)
        compute_trial(
            source, request.forcing, output, budget, fast_grid_solver=node_grid_solver(node)
        )
    except (TrialUnavailableError, MemoryError) as error:
        reason = "memory_budget" if isinstance(error, MemoryError) else str(error)
        (output / "error.txt").write_text(reason, encoding="utf-8")
        raise SystemExit(1) from error


if __name__ == "__main__":
    _worker()
