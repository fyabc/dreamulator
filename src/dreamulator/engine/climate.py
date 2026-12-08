"""Climate engine — EBM temperature, geostrophic wind, precipitation, ocean currents.

Reads planet parameters from the geological layer and stellar parameters from the
astronomy layer, then computes gridded climate data using the spherical CVT mesh.

Output files (written to ``layers/climate/derived/``):
    - climate_summary.yaml  — per-cell temperature, precipitation, Köppen codes
    - maps/{planet_id}/temperature.png  — equirectangular temperature raster
    - maps/{planet_id}/precipitation.png — equirectangular precipitation raster
    - maps/{planet_id}/koppen.json       — Köppen classification per cell
    - maps/{planet_id}/climate_metadata.json — export metadata
"""

from __future__ import annotations

import json
import logging
import shutil
import subprocess
import time
from functools import cached_property
from typing import TYPE_CHECKING

import numpy as np
import yaml
from rich.console import Console

from dreamulator.browser_creation import CREATION
from dreamulator.climate_input import ClimateInput
from dreamulator.climate_support import (
    ClimateBuildChoice,
    legacy_radiation_blocker,
    stellar_synchronization_blocker,
)
from dreamulator.climate_trial import CLIMATE_FORCING_FILENAME, BranchClimateForcing
from dreamulator.engine.base import BaseEngine, EngineResult
from dreamulator.engine.physical_inputs import (
    load_planets,
    resolve_and_apply_physical_parameters,
    stellar_epoch_mean_anomaly_deg,
)
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.models.branch import BranchMetadata, ClimateSource
from dreamulator.models.layers import Layer
from dreamulator.models.planet import Planet  # noqa: TCH001 — used at runtime

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.models import CVTMesh

logger = logging.getLogger(__name__)
_console = Console()

_SOLVER_NOTICES = {
    "climate_legacy_sub_planet": "the saved parent-planet warming is active",
    "climate_legacy_radiation": "a saved albedo or greenhouse override is active",
    "fast_zero_co2": "the fast core cannot represent explicit zero CO₂",
    "fast_runtime": "the fast core needs Node.js 22.18 or newer",
    "climate_invalid_forcing": "the climate forcing file is invalid",
}


class ClimateEngine(BaseEngine):
    """Compute temperature, precipitation, wind, and ocean currents.

    Requires astronomy-derived stellar parameters and geological terrain
    data (elevation raster + CVT mesh) as inputs.
    """

    name = "climate"
    layer = Layer.CLIMATE
    prefer_fast_solver: bool = False
    consumed_parameters = frozenset(
        {
            "planet.axial_tilt_deg",
            "planet.rotation_period_days",
            "planet.albedo",
            "planet.greenhouse_warming_k",
        }
    )
    _output_steps = ("save_climate", "export_climate", "summarize_climate")
    progress_steps = (
        "reading",
        "temperature",
        "wind",
        "ocean",
        "precipitation",
        "koppen",
        "writeback",
        *_output_steps,
    )
    requires = ["astronomy", "geological"]  # geological data is loaded via maps, not DAG
    input_files = [
        "stellar.yaml",  # → astronomy input (star luminosity, orbits)
        "stellar_derived.yaml",  # → astronomy derived (computed stellar params)
        "planets.yaml",  # → geological input (planet physical parameters)
    ]
    optional_input_files = [
        "terrain_config.yaml",  # → geological input (climate tuning knobs; defaults ok)
        "elevation_imports.yaml",  # authored elevation contract, including the sea datum
        "gcm_fields.msgpack.gz",  # → climate input of a climate_source: gcm branch
        CLIMATE_FORCING_FILENAME,
    ]
    output_files = [
        "climate_summary.yaml",
        "maps/{planet_id}/climate/temperature.png",
        "maps/{planet_id}/climate/precipitation.png",
        "maps/{planet_id}/climate/koppen.json",
        "maps/{planet_id}/climate/climate_metadata.json",
    ]

    def run(
        self, parameters: dict[str, object] | None = None, *, force: bool = False
    ) -> EngineResult:
        """Execute climate simulation.

        Steps:
            1. Load planet parameters (planets.yaml).
            2. Load stellar parameters (stellar_derived.yaml or stellar.yaml).
            3. Load CVT mesh + elevation from geological derived directory.
            4. Compute temperature, precipitation, Köppen classes.
            5. Export raster + JSON outputs.
            6. Write climate_summary.yaml.

        Args:
            parameters: Optional overrides for climate constants.

        Returns:
            EngineResult describing the outcome.
        """
        warnings: list[str] = []

        # Model-state vs obs-state separation (AGENTS.md「核心设计原则」): the
        # earth root is a real-data reference anchor — the climate engine never
        # writes model fields to it.  Model output lives on branches; the root's
        # climate fields come from import_earth_climate (real observation).
        if self._branch_name() is None and _is_reference_anchor(self.world_dir):
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=[
                    f"'{self.world_dir.name}' 是真实数据参照世界（reference_anchor=true）："
                    f"root 永不 build 模型层。temperature/precipitation/koppen 只写在分支上——"
                    f"用 `dreamulator build {self.world_dir.name} --branch <名>` 构建模型层；"
                    f"root 的真实观测由 import_earth_climate 写入。"
                ],
            )

        self.report_step("reading")
        # ---- 1. Load planet data ----
        planet_path = self.find_input("planets.yaml")
        if planet_path is None:
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=["planets.yaml not found"],
            )

        planets, pwarnings = load_planets(planet_path)
        warnings.extend(pwarnings)

        if not planets:
            return EngineResult(engine_name=self.name, success=False, warnings=warnings)

        # Use the first terrestrial planet
        planet = planets[0]

        # ---- 2-3. Resolve physical parameters (shared with geological engine) ----
        # Stellar luminosity and heliocentric distance come from the astronomy
        # layer (satellite-aware: moons resolve against their host star);
        # planet physics (tilt/rotation/radius/greenhouse) from planets.yaml.
        # Climate tuning knobs (lat_gradient_c, circulation cell boundaries,
        # precipitation efficiencies, ...) live in terrain_config.yaml — the
        # same file the geological engine's in-pipeline climate pass reads,
        # so the standalone climate build and the terrain pipeline cannot
        # diverge.  Canonical physical forcing (luminosity, distance, tilt,
        # rotation, greenhouse) is still resolved from planets.yaml/stellar
        # below and overrides anything in terrain_config.yaml.
        try:
            config, config_warnings = self.resolve_config(planet)
        except ValueError as e:
            return EngineResult(engine_name=self.name, success=False, warnings=warnings + [str(e)])
        warnings.extend(config_warnings)

        # ---- 4. Load CVT mesh with elevation ----
        mesh, mesh_source, mwarnings = _load_cvt_mesh_from_geological(
            self.layer_derived_dirs,
            self.layer_input_dirs,
            maps_dir=self.maps_output_dir,
            planet_id=planet.id,
            world_dir=self.world_dir,
        )
        warnings.extend(mwarnings)
        if mesh is None:
            recovery = self._dev_data_recovery_hint(config, planet.id)
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=warnings + ["No CVT mesh found in geological derived data", recovery],
            )

        # ---- 5. Climate: pinned GCM result, or simulate ----
        # A climate_source: gcm branch is frozen to an imported ExoPlaSim result:
        # never simulated (``force`` included), only written onto the inherited
        # mesh so the downstream layers build from the GCM climate.
        climate_source = self._climate_source()
        climate_solver = "ebm"
        physical_input: ClimateInput | None = None
        legacy_reason: str | None = None
        solver_reason: str | None = None
        gcm_provenance: dict[str, object] | None = None
        if climate_source is ClimateSource.GCM:
            climate_solver = "gcm"
            self.report_step(
                "pinned_climate", plan=("reading", "pinned_climate", *self._output_steps)
            )
            pinned = self._apply_pinned_gcm_climate(mesh)
            if isinstance(pinned, str):
                return EngineResult(
                    engine_name=self.name, success=False, warnings=[*warnings, pinned]
                )
            gcm_provenance = pinned
            phase_timings: dict[str, float] = {}
        else:
            # Override from parameters dict
            pars = parameters or {}
            for key in (
                "lapse_rate_c_km",
                "lat_gradient_c",
                "hadley_extent_deg",
                "polar_cell_start_deg",
                "greenhouse_warming_K",
                "evaporation_base_mm",
                "wind_blocking_height_m",
                "itcz_lag_days",
            ):
                if key in pars:
                    setattr(config, key, pars[key])

            blocker = stellar_synchronization_blocker(
                config.rotation_period_days, config.orbital_period_days
            )
            if blocker:
                reason = (
                    "The climate solver averages sunlight over a day and cannot model "
                    "stellar synchronous rotation."
                    if blocker == "climate_stellar_synchronous"
                    else "Climate requires positive, finite rotation and orbital periods."
                )
                return EngineResult(
                    engine_name=self.name, success=False, warnings=[*warnings, reason]
                )

            moisture_pass = 0

            def report_month(completed: int, total: int) -> None:
                nonlocal moisture_pass
                if completed == 0:
                    moisture_pass += 1
                self.report_step("precipitation", completed, total, pass_number=moisture_pass)

            def report_basin(completed: int, total: int) -> None:
                self.report_step("ocean", completed, total)

            node, solver_reason, required_fast = self._fast_runtime
            if solver_reason is not None:
                prefix = "Required fast core unavailable" if required_fast else "Using legacy EBM"
                fallback = f"{prefix}: {_SOLVER_NOTICES[solver_reason]}."
                warnings.append(fallback)
                logger.warning("%s", fallback)
            if required_fast and node is None:
                return EngineResult(engine_name=self.name, success=False, warnings=warnings)
            if node is not None:
                from dreamulator.map.fast_climate import simulate_fast_climate

                climate_solver = "orogen"
                self.report_step(
                    "fast_climate", plan=("reading", "fast_climate", *self._output_steps)
                )
                try:
                    physical_input = self.physical_input(config, planet)
                    phase_timings = simulate_fast_climate(
                        mesh, config, planet, self.seed, node, climate_input=physical_input
                    )
                except (OSError, ValueError, subprocess.SubprocessError) as error:
                    return EngineResult(
                        engine_name=self.name, success=False, warnings=[*warnings, str(error)]
                    )
            else:
                from dreamulator.map.climate_simulator import simulate_climate

                legacy_reason = legacy_radiation_blocker(
                    config.sub_planet_warming_c, *self._legacy_radiation_overrides(planet)
                )
                if legacy_reason:
                    physical_input = self.physical_input(config, planet)
                phase_timings = simulate_climate(
                    mesh,
                    config,
                    on_progress=self.report_step if self.on_step else None,
                    on_precipitation_month=report_month if self.on_step else None,
                    on_ocean_basin=report_basin if self.on_step else None,
                )

        # ---- 5b. Write climate data back to the source mesh file ----
        # The frontend reads the mesh (geological layer) and expects
        # koppen_class / temperature_C / precipitation_mm to be populated.
        self.report_step("save_climate")
        if climate_solver == "orogen":
            _console.print("  [dim]Save climate fields to the world mesh[/dim]")
        save_start = time.perf_counter()
        mesh_target = _materialize_writable_mesh(mesh_source, self.maps_output_dir, planet.id)
        self._update_source_mesh(mesh, mesh_target)
        if climate_solver == "orogen":
            phase_timings["save_mesh"] = time.perf_counter() - save_start

        # ---- 6. Export outputs ----
        from dreamulator.map.layout import PlanetLayout

        layout = PlanetLayout.for_planet(self.maps_output_dir / planet.id, planet.id)
        export_dir = layout.path("temperature_png").parent
        export_dir.mkdir(parents=True, exist_ok=True)

        from dreamulator.map.export import export_climate_layers

        self.report_step("export_climate")
        if climate_solver == "orogen":
            _console.print("  [dim]Export map layers and climate packs[/dim]")
        export_start = time.perf_counter()
        truth_meta_path = layout.read_path("truth_json")
        if truth_meta_path is None and mesh_source is not None:
            source_planet_dir = (
                mesh_source.parent.parent
                if mesh_source.parent.name == "mesh"
                else mesh_source.parent
            )
            truth_meta_path = PlanetLayout.for_planet(source_planet_dir, planet.id).read_path(
                "truth_json"
            )
        export_climate_layers(
            mesh,
            export_dir,
            config,
            climate_provenance=gcm_provenance,
            climate_solver=climate_solver,
            truth_meta_path=truth_meta_path,
        )
        if climate_solver == "orogen":
            phase_timings["export_products"] = time.perf_counter() - export_start

        if config.display_preview:
            self.report_step("display_preview")
            try:
                from dreamulator.map.display_preview import generate_display_preview

                preview = generate_display_preview(
                    self.maps_output_dir / planet.id,
                    planet.id,
                    mesh,
                    sea_level_m=float(config.sea_level_offset_m),
                    radius_km=float(config.radius_km),
                    seed=int(config.seed),
                )
                if preview is not None:
                    logger.info("Display preview ready: %s", preview.get("width"))
            except Exception as error:  # noqa: BLE001 - preview must not fail the build
                logger.warning("Display preview failed: %s", error)

        # ---- 7. Write summary YAML ----
        self.report_step("summarize_climate")
        summary = climate_summary(mesh, planet, config)
        summary["climate_source"] = climate_source.value
        summary["climate_solver"] = climate_solver
        if physical_input is not None:
            summary["climate_input"] = physical_input.model_dump(by_alias=True)
        if solver_reason or legacy_reason:
            summary["climate_compatibility_reason"] = solver_reason or legacy_reason
        if gcm_provenance is not None:
            summary["gcm_provenance"] = gcm_provenance
        self._write_yaml("climate_summary.yaml", summary)

        n_cells = mesh.num_cells
        n_land = sum(1 for c in mesh.cells if c.elevation >= 0.0)
        koppen_counts: dict[str, int] = {}
        for c in mesh.cells:
            if c.koppen_class:
                koppen_counts[c.koppen_class] = koppen_counts.get(c.koppen_class, 0) + 1

        logger.info(
            "Climate engine complete: %d cells, %d land, %d Köppen classes",
            n_cells,
            n_land,
            len(koppen_counts),
        )

        return EngineResult(
            engine_name=self.name,
            success=True,
            output_files=[
                f"maps/{planet.id}/climate/temperature.png",
                f"maps/{planet.id}/climate/precipitation.png",
                f"maps/{planet.id}/climate/koppen.json",
                f"maps/{planet.id}/climate/climate_metadata.json",
                "climate_summary.yaml",
            ],
            warnings=warnings,
            metadata={
                "planet_id": planet.id,
                "planet_name": planet.name,
                "num_cells": mesh.num_cells,
                "num_land_cells": n_land,
                "koppen_class_counts": koppen_counts,
                "phase_timings": phase_timings,
                "climate_source": climate_source.value,
                "climate_solver": climate_solver,
                "climate_solver_reason": solver_reason,
            },
        )

    def outputs_exist(self) -> bool:
        """Climate outputs span two directories: maps/ and layers/climate/derived/."""
        # climate_summary.yaml lives in layer_output_dir
        summary_path = self.output_path("climate_summary.yaml")
        if not summary_path.exists():
            return False
        # raster + JSON outputs live in maps/{planet_id}/
        if not self.maps_output_dir.exists():
            return False
        from ..map.layout import PlanetLayout, iter_planet_dirs

        require_fast = (
            self._climate_source() is not ClimateSource.GCM and self._fast_runtime[0] is not None
        )
        if require_fast:
            try:
                summary = yaml.safe_load(summary_path.read_text(encoding="utf-8"))
            except (OSError, yaml.YAMLError):
                return False
            if not isinstance(summary, dict) or summary.get("climate_solver") != "orogen":
                return False

        for planet in iter_planet_dirs(self.maps_output_dir):
            layout = PlanetLayout.for_planet(planet)
            if not layout.exists("temperature_png"):
                continue
            if require_fast and not all(
                layout.exists(key)
                for key in (
                    "precipitation_png",
                    "koppen_json",
                    "climate_metadata_json",
                    "climate_monthly_msgpack",
                    "climate_yearly_msgpack",
                )
            ):
                continue
            truth_meta = layout.read_path("truth_json")
            climate_meta = layout.read_path("climate_metadata_json")
            if truth_meta is None or climate_meta is None:
                return True
            try:
                truth_hash = json.loads(truth_meta.read_text(encoding="utf-8")).get("sha256")
                recorded = json.loads(climate_meta.read_text(encoding="utf-8")).get(
                    "derived_from_truth"
                )
            except (OSError, ValueError):
                return True
            if recorded is None or recorded == truth_hash:
                return True
        return False

    @cached_property
    def _fast_runtime(self) -> tuple[str | None, str | None, bool]:
        """Select the runtime for formal builds with a stable compatibility reason."""
        try:
            required = self.branch_forcing.solver == "orogen"
        except ValueError:
            return None, "climate_invalid_forcing", True
        if not self.prefer_fast_solver and not required:
            return None, None, False
        planet_path = self.find_input("planets.yaml")
        planets = load_planets(planet_path)[0] if planet_path else []
        planet = planets[0] if planets else None
        path = self.find_input("terrain_config.yaml")
        terrain = TerrainPipelineConfig.from_yaml(path) if path else TerrainPipelineConfig()
        legacy = legacy_radiation_blocker(
            terrain.sub_planet_warming_c, *self._legacy_radiation_overrides(planet)
        )
        if legacy:
            return None, legacy, required
        if planet and planet.atmosphere and planet.atmosphere.composition.get("CO2") == 0:
            return None, "fast_zero_co2", required
        from dreamulator.map.fast_climate import fast_climate_runtime

        node = fast_climate_runtime()
        if node is None:
            return None, "fast_runtime", required
        return node, None, required

    def climate_build_choice(self) -> ClimateBuildChoice:
        """Describe the model that will be used if this climate layer is rebuilt."""
        if self._climate_source() is ClimateSource.GCM:
            return ClimateBuildChoice(solver="gcm")
        try:
            node, reason, required = self._fast_runtime
        except (OSError, ValueError, yaml.YAMLError):
            return ClimateBuildChoice(
                solver="orogen", reason="climate_invalid_forcing", blocked=True
            )
        selection = ClimateBuildChoice(
            solver="orogen" if node or required else "ebm",
            reason=reason,
            blocked=required and node is None,
        )
        planet_path = self.find_input("planets.yaml")
        planets = load_planets(planet_path)[0] if planet_path else []
        if planets and not selection.blocked:
            try:
                config, _ = self.resolve_config(planets[0])
            except (OSError, ValueError, yaml.YAMLError):
                selection.reason = "climate_invalid_forcing"
                selection.blocked = True
                return selection
            blocker = stellar_synchronization_blocker(
                config.rotation_period_days, config.orbital_period_days
            )
            if blocker:
                selection.reason = blocker
                selection.blocked = True
        return selection

    @cached_property
    def branch_forcing(self) -> BranchClimateForcing:
        """Read the inherited climate forcing file without consulting derived results."""
        path = self.find_input(CLIMATE_FORCING_FILENAME)
        if path is None:
            return BranchClimateForcing()
        try:
            return BranchClimateForcing.model_validate(
                yaml.safe_load(path.read_text(encoding="utf-8"))
            )
        except (OSError, ValueError, yaml.YAMLError) as error:
            raise ValueError(f"Invalid climate forcing in {path.name}") from error

    def _legacy_radiation_overrides(
        self, planet: Planet | None
    ) -> tuple[float | None, float | None]:
        """Identify explicit climate overrides and settings from earlier legacy builds."""
        albedo = self.branch_forcing.albedo
        greenhouse = self.branch_forcing.greenhouse_warming_k
        if planet is None:
            return albedo, greenhouse
        restored_heightmap = (self.world_dir / CREATION).is_file()
        prior_legacy = self.branch_forcing.solver is None and self._has_legacy_summary()
        if restored_heightmap or prior_legacy:
            defaults = (
                (TerrainPipelineConfig.albedo,)
                if restored_heightmap
                else (TerrainPipelineConfig.albedo, Planet.model_fields["albedo"].default)
            )
            if albedo is None and planet.albedo not in defaults:
                albedo = planet.albedo
            atmosphere = planet.atmosphere
            if (
                greenhouse is None
                and atmosphere is not None
                and atmosphere.greenhouse_factor != TerrainPipelineConfig.greenhouse_warming_K
            ):
                greenhouse = atmosphere.greenhouse_factor
        return albedo, greenhouse

    def _has_legacy_summary(self) -> bool:
        """Check result provenance without requiring a model rebuild."""
        path = self.output_path("climate_summary.yaml")
        try:
            data = yaml.safe_load(path.read_text(encoding="utf-8"))
        except (OSError, yaml.YAMLError):
            return False
        return (
            isinstance(data, dict)
            and ("climate_solver" in data or "temperature_C" in data)
            and data.get("climate_source", ClimateSource.ENGINE) == ClimateSource.ENGINE
            and data.get("climate_solver", "ebm") == "ebm"
        )

    def physical_input(self, config: TerrainPipelineConfig, planet: Planet) -> ClimateInput:
        """Capture the resolved physical conditions and any required compatibility settings."""
        co2 = planet.atmosphere.composition.get("CO2") if planet.atmosphere else None
        albedo, greenhouse = self._legacy_radiation_overrides(planet)
        return ClimateInput.from_config(
            config,
            co2,
            stellar_epoch_mean_anomaly_deg(self, planet.id),
            legacy_albedo_override=albedo,
            legacy_greenhouse_override_k=greenhouse,
        )

    def output_paths(self) -> list[Path]:
        """Resolved climate outputs across derived/ and maps/ (for dirty check)."""
        paths: list[Path] = [self.output_path("climate_summary.yaml")]
        if self.maps_output_dir.exists():
            from ..map.layout import PlanetLayout, iter_planet_dirs

            for planet in iter_planet_dirs(self.maps_output_dir):
                path = PlanetLayout.for_planet(planet).read_path("temperature_png")
                if path is not None:
                    paths.append(path)
        return paths

    def _write_yaml(self, filename: str, data: dict[str, object]) -> None:
        """Write data as YAML to the output directory."""
        path = self.output_path(filename)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", encoding="utf-8") as f:
            yaml.dump(data, f, default_flow_style=False, allow_unicode=True, sort_keys=False)

    def _update_source_mesh(self, mesh: CVTMesh, target: Path) -> None:
        """Write climate-populated mesh back to the canonical mesh file.

        ``target`` is the mesh's writable location — for branch builds this is
        the branch-local copy materialized before saving the results, so
        branch climate fields never leak into the parent world's baseline
        mesh.  For root builds the target is the canonical
        ``maps/{planet_id}/cvt_mesh.msgpack.gz``; the legacy layer-based
        fallback is root-build compat only and is never reached from a branch.

        ``save_cvt_mesh`` keeps the float-truncation and non-finite→null
        semantics through its JSON intermediate, and removes any legacy
        ``cvt_mesh.json`` twin so the planet carries a single mesh.
        """
        from ..map.export import save_cvt_mesh

        try:
            save_cvt_mesh(target, mesh)
            logger.info("Updated source mesh with climate data: %s", target)
            return
        except Exception as e:
            logger.warning("Failed to update %s: %s", target, e)

        if self.maps_output_dir == self.world_dir / "maps":
            # Root build with a legacy layout (maps under layers/geological/
            # derived/maps/): keep the old write location working.
            from ..map.export import MESH_FILENAME, iter_mesh_files

            for layer_dirs in (self.layer_derived_dirs, self.layer_input_dirs):
                geo_dir = layer_dirs.get("geological")
                if not geo_dir:
                    continue
                for mesh_path in iter_mesh_files(geo_dir / "maps"):
                    try:
                        canonical = mesh_path.with_name(MESH_FILENAME)
                        save_cvt_mesh(canonical, mesh)
                        logger.info("Updated source mesh with climate data: %s", canonical)
                        return
                    except Exception as e:
                        logger.warning("Failed to update %s: %s", mesh_path, e)

        logger.warning("No source mesh file found to update with climate data")

    def resolve_config(self, planet: Planet) -> tuple[TerrainPipelineConfig, list[str]]:
        """Resolve climate forcing and elevation datum without writing world data."""
        from dreamulator.map.elevation_input import SOURCE_MANIFEST, load_elevation_sources

        path = self.find_input("terrain_config.yaml")
        config = TerrainPipelineConfig.from_yaml(path) if path else TerrainPipelineConfig()
        warnings = resolve_and_apply_physical_parameters(self, config, planet=planet)
        self.branch_forcing.apply(config)
        source = load_elevation_sources(self.find_input(SOURCE_MANIFEST)).get(planet.id)
        if source is not None:
            mapping = source.provenance.mapping
            assert mapping is not None
            config.sea_level_offset_m = 0.0 if mapping.mode == "threshold" else mapping.sea_level_m
        return config, warnings

    def _branch_name(self) -> str | None:
        """Branch this engine writes into (None for root-world builds)."""
        try:
            rel = self.maps_output_dir.relative_to(self.world_dir)
        except ValueError:
            return None
        parts = rel.parts
        if len(parts) >= 2 and parts[0] == "branches":
            return parts[1]
        return None

    def _climate_source(self) -> ClimateSource:
        """The branch's ``climate_source`` (root builds always simulate)."""
        branch = self._branch_name()
        if branch is None:
            return ClimateSource.ENGINE
        branch_yaml = self.world_dir / "branches" / branch / "branch.yaml"
        try:
            data = yaml.safe_load(branch_yaml.read_text(encoding="utf-8")) or {}
        except (OSError, yaml.YAMLError):
            return ClimateSource.ENGINE
        return BranchMetadata.model_validate(data).climate_source

    def _apply_pinned_gcm_climate(self, mesh: CVTMesh) -> dict[str, object] | str:
        """Write the branch's pinned GCM field set onto ``mesh``.

        Returns the field set's provenance, or an error message when the field
        set is missing, does not match its tracked provenance, or was computed
        on a different mesh (the parent terrain changed since the GCM run).
        """
        from dreamulator.gcm.fields import (
            GCM_FIELDS_FILENAME,
            StaleFieldSetError,
            apply_field_set,
            load_field_set,
        )

        path = self.find_input(GCM_FIELDS_FILENAME)
        if path is None:
            return (
                f"branch '{self._branch_name()}' pins its climate to a GCM result "
                f"(climate_source: gcm) but layers/climate/input/{GCM_FIELDS_FILENAME} is "
                "missing. Unpack the worlds-data release into data/worlds, or regenerate it "
                "with scripts/climate/gcm/gcm_to_mesh.py --emit-fields."
            )
        try:
            fs = load_field_set(path)
            match = apply_field_set(mesh, fs)
        except StaleFieldSetError as e:
            return f"pinned GCM climate refused: {e}"
        provenance = dict(fs.provenance)
        if match is None:
            logger.info("Applied pinned GCM climate from %s", path)
        else:
            # Same inputs built on another CPU: a few coastline cells may differ.
            provenance["mesh_match"] = match.describe()
            logger.warning(
                "Applied pinned GCM climate from %s to a mesh that differs within the "
                "platform tolerance: %s",
                path,
                match.describe(),
            )
        return provenance

    def _dev_data_recovery_hint(self, config: TerrainPipelineConfig, planet_id: str) -> str:
        """Recovery message for a missing mesh: prefer ``data fetch`` when indexed."""
        if config.elevation_source == "imported":
            from dreamulator.datapkg import fetch_hint

            hint = fetch_hint(
                self.world_dir.name, self._branch_name(), planet_id, config.terrain_import
            )
            if hint is not None:
                return hint
            return (
                "Restore imported terrain first (docs/usage/climate-validation-"
                "workflow.md), e.g.:\n"
                "  uv sync --extra validation\n"
                f"  uv run python scripts/earth/import_earth_elevation.py "
                f"--output-dir {self.maps_output_dir / planet_id} "
                "--mesh-nodes 200000 --seed 42"
            )
        return (
            "Generate terrain first: uv run dreamulator build <world> "
            "[--branch <branch>] (geological stage), or import real data "
            "(Earth) via scripts/earth/."
        )


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _mesh_candidates(base: Path, planet_id: str | None) -> list[Path]:
    """Mesh paths under a ``maps/`` root, exact planet match first.

    Excludes ``_``-prefixed scratch directories (_baseline_*/_cache_* …) —
    the climate engine must load the real planet mesh, not a stale baseline.
    Matches both mesh generations (canonical ``cvt_mesh.msgpack.gz`` and
    legacy ``cvt_mesh.json``), canonical first per planet.
    """
    from ..map.export import iter_mesh_files

    out: list[Path] = []
    if planet_id:
        for name in ("cvt_mesh.msgpack.gz", "cvt_mesh.json"):
            exact = base / planet_id / name
            if exact.exists():
                out.append(exact)
                break
    for p in iter_mesh_files(base):
        if p not in out:
            out.append(p)
    return out


def _is_reference_anchor(world_dir: Path) -> bool:
    """True when the world is a real-data reference anchor (earth root).

    Such worlds are never built through the simulation pipeline for the model
    (climate + downstream) layers — their fields come from real observation
    (``import_earth_climate``), and model output lives on branches only.
    (AGENTS.md「模型态 vs obs 态分离」)
    """
    try:
        data = yaml.safe_load((world_dir / "world.yaml").read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError):
        return False
    return bool((data or {}).get("reference_anchor", False))


def _materialize_writable_mesh(
    mesh_source: Path | None, maps_output_dir: Path, planet_id: str
) -> Path:
    """Return a writable mesh path inside this build's maps directory.

    When the loaded mesh already lives under ``maps_output_dir`` (same build
    context), it is returned as-is.  When it was inherited from outside — the
    root world's mesh consumed by a branch build — a copy is materialized at
    ``maps_output_dir/<planet_id>/cvt_mesh.msgpack.gz`` so that subsequent
    field write-backs (climate/ecology/civilization) never modify the parent
    baseline mesh (M1-P0).  Byte-level copy: the sniffing loader handles
    either generation, and the next write-back converts to canonical.
    """
    from ..map.layout import PlanetLayout

    target = PlanetLayout.for_planet(maps_output_dir / planet_id, planet_id).path(
        "mesh_combined", for_write=True
    )
    if mesh_source is None or mesh_source == target:
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    # Copy when missing, and refresh a copy older than its source (the parent
    # terrain was rebuilt since the branch last materialized it).
    if not target.exists() or mesh_source.stat().st_mtime > target.stat().st_mtime:
        shutil.copyfile(mesh_source, target)
        logger.info(
            "Materialized branch mesh copy: %s (source: %s — parent mesh stays untouched)",
            target,
            mesh_source,
        )
    return target


def _parent_mesh_is_newer(maps_dir: Path, parent: list[Path], planet_id: str | None) -> bool:
    """True when a branch without its own geology holds an older copy of the parent mesh.

    A branch that forked after the geological layer inherits the terrain; its
    ``maps/`` copy only exists so that climate write-backs stay in the branch.
    """
    if not parent or (maps_dir.parent / "layers" / "geological").exists():
        return False
    local = _mesh_candidates(maps_dir, planet_id)
    if not local:
        return False
    return parent[0].stat().st_mtime > local[0].stat().st_mtime


def geological_mesh_candidates(
    layer_derived_dirs: dict[str, Path],
    layer_input_dirs: dict[str, Path] | None = None,
    maps_dir: Path | None = None,
    *,
    planet_id: str | None = None,
    world_dir: Path | None = None,
) -> tuple[list[Path], list[Path]]:
    """Return the ordered mesh candidates and legacy directories searched."""
    from ..map.export import iter_mesh_files

    candidates: list[Path] = []
    if maps_dir is not None:
        candidates.extend(_mesh_candidates(maps_dir, planet_id))
    if world_dir is not None and (world_dir / "maps") != maps_dir:
        parent = _mesh_candidates(world_dir / "maps", planet_id)
        if maps_dir is not None and _parent_mesh_is_newer(maps_dir, parent, planet_id):
            # A branch that inherits its geology keeps a materialized copy of the
            # parent mesh; once the parent terrain is rebuilt that copy is stale,
            # so the parent mesh goes first (and is re-copied by
            # _materialize_writable_mesh).
            candidates = parent + candidates
        else:
            candidates.extend(parent)

    # Legacy layer-based locations (pre-migration layouts).
    legacy_dirs: list[Path] = []
    geo_derived = layer_derived_dirs.get("geological")
    if geo_derived is not None:
        legacy_dirs.append(geo_derived)
    if layer_input_dirs:
        geo_input = layer_input_dirs.get("geological")
        if geo_input is not None:
            legacy_dirs.append(geo_input)
    for d in legacy_dirs:
        for p in iter_mesh_files(d / "maps"):
            if p not in candidates:
                candidates.append(p)
    return candidates, legacy_dirs


def _load_cvt_mesh_from_geological(
    layer_derived_dirs: dict[str, Path],
    layer_input_dirs: dict[str, Path] | None = None,
    maps_dir: Path | None = None,
    *,
    planet_id: str | None = None,
    world_dir: Path | None = None,
) -> tuple[CVTMesh | None, Path | None, list[str]]:
    """Load the CVT mesh, planet-scoped, with parent-world inheritance."""
    from ..map.export import load_cvt_mesh_model

    candidates, legacy_dirs = geological_mesh_candidates(
        layer_derived_dirs, layer_input_dirs, maps_dir, planet_id=planet_id, world_dir=world_dir
    )

    if not candidates:
        searched = [
            str(maps_dir) if maps_dir is not None else "(no maps dir)",
            *([str(world_dir / "maps")] if world_dir is not None else []),
            *[str(d / "maps") for d in legacy_dirs],
        ]
        return None, None, [f"No mesh file found in: {searched}"]

    for mesh_path in candidates:
        try:
            # Sniffing loader: legacy JSON keeps the pydantic-core fast path,
            # msgpack unpacks via the C extension then validates.
            return load_cvt_mesh_model(mesh_path), mesh_path, []
        except Exception as e:
            return None, None, [f"Failed to load CVT mesh from {mesh_path}: {e}"]

    return None, None, ["No loadable mesh file found"]


def climate_summary(
    mesh: CVTMesh,
    planet: Planet,
    config: TerrainPipelineConfig,
) -> dict[str, object]:
    """Build a structured summary of the climate simulation.

    Args:
        mesh: CVTMesh with populated climate fields.
        planet: Planet object.
        config: TerrainPipelineConfig used for the simulation.

    Returns:
        Dict suitable for YAML serialization.
    """
    cells = mesh.cells
    len(cells)

    # Extract arrays
    elev = np.array([c.elevation for c in cells], dtype=np.float64)
    temp = np.array(
        [(c.temperature_C if c.temperature_C is not None else np.nan) for c in cells],
        dtype=np.float64,
    )
    precip = np.array(
        [(c.precipitation_mm if c.precipitation_mm is not None else np.nan) for c in cells],
        dtype=np.float64,
    )

    land_mask = elev >= 0.0
    ocean_mask = ~land_mask

    # Seasonal temperature range (hottest − coldest month) — the statistic the
    # harness interrogation cites (e.g. "季节温差中位数 ~0.8°C" for a 9°-obliquity
    # / 67-day-year world). See harness.md §5.2.
    hot = np.array(
        [
            (c.temperature_hottest_month_C if c.temperature_hottest_month_C is not None else np.nan)
            for c in cells
        ],
        dtype=np.float64,
    )
    cold = np.array(
        [
            (c.temperature_coldest_month_C if c.temperature_coldest_month_C is not None else np.nan)
            for c in cells
        ],
        dtype=np.float64,
    )
    seasonal_range = hot - cold
    land_range = seasonal_range[land_mask]
    land_range = land_range[~np.isnan(land_range)]

    def _median_stats(arr: np.ndarray) -> dict[str, float]:
        if arr.size == 0:
            return {
                "median": float("nan"),
                "mean": float("nan"),
                "min": float("nan"),
                "max": float("nan"),
            }
        return {
            "median": float(np.median(arr)),
            "mean": float(np.mean(arr)),
            "min": float(np.min(arr)),
            "max": float(np.max(arr)),
        }

    seasonal_land_stats = _median_stats(land_range)

    # Global statistics
    def safe_stats(arr: np.ndarray, mask: np.ndarray | None = None) -> dict[str, float]:
        if mask is not None:
            arr = arr[mask]
        valid = arr[~np.isnan(arr)]
        if len(valid) == 0:
            return {"mean": float("nan"), "min": float("nan"), "max": float("nan")}
        return {
            "mean": float(np.mean(valid)),
            "min": float(np.min(valid)),
            "max": float(np.max(valid)),
        }

    # Köppen class distribution
    from collections import Counter

    koppen_counts = Counter(
        c.koppen_class for c in cells if c.koppen_class and c.koppen_class != "Ocean"
    )

    return {
        "planet": {
            "id": planet.id,
            "name": planet.name,
        },
        "temperature_C": {
            "global": safe_stats(temp),
            "land": safe_stats(temp, land_mask),
            "ocean": safe_stats(temp, ocean_mask),
        },
        "precipitation_mm": {
            "global": safe_stats(precip),
            "land": safe_stats(precip, land_mask),
            "ocean": safe_stats(precip, ocean_mask),
        },
        "koppen_classes": dict(koppen_counts),
        "seasonal_range_C": {
            "land": seasonal_land_stats,
        },
        "simulation_parameters": {
            "axial_tilt_deg": float(getattr(config, "axial_tilt_deg", 23.44)),
            "stellar_luminosity_sol": float(getattr(config, "stellar_luminosity_sol", 1.0)),
            "orbital_distance_au": float(getattr(config, "orbital_distance_au", 1.0)),
            "greenhouse_warming_K": float(getattr(config, "greenhouse_warming_K", 33.0)),
        },
    }
