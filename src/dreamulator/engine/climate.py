"""Build world climate from the shared fast core or a pinned GCM result.

Reads planet parameters from the geological layer and stellar parameters from the
astronomy layer, then computes gridded climate data on a spherical simulation grid.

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
from collections import Counter
from functools import cached_property
from typing import TYPE_CHECKING

import numpy as np
import yaml
from rich.console import Console

from dreamulator.climate_input import ClimateInput
from dreamulator.climate_support import (
    ClimateBuildChoice,
    fast_climate_blocker,
)
from dreamulator.climate_trial import CLIMATE_FORCING_FILENAME, BranchClimateForcing
from dreamulator.engine.base import BaseEngine, EngineResult
from dreamulator.engine.physical_inputs import (
    load_planets,
    resolve_and_apply_physical_parameters,
    stellar_epoch_mean_anomaly_deg,
)
from dreamulator.gcm.fields import GCM_FIELDS_FILENAME, local_gcm_pin
from dreamulator.map.grid_columns import cell_column
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.models.branch import BranchMetadata, ClimateSource
from dreamulator.models.layers import Layer
from dreamulator.models.planet import Planet  # noqa: TCH001 — used at runtime

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.fast_climate import FastGridSolver
    from dreamulator.map.models import CubeSurfaceGrid, CVTMesh

logger = logging.getLogger(__name__)
_console = Console()

_SOLVER_NOTICES = {
    "climate_legacy_sub_planet": "the fast core cannot apply the saved parent-planet warming",
    "climate_invalid_period": "climate requires positive, finite rotation and orbital periods",
    "climate_stellar_synchronous": "the fast core cannot model stellar synchronous rotation",
    "climate_fast_orbit_range": "this spin and orbit are outside fast climate coverage",
    "climate_fast_radiation_range": "explicit daylight requires reference atmospheric conditions",
    "climate_fast_epoch_longitude": "set substellar_longitude_at_epoch_deg for explicit daylight",
    "fast_zero_co2": "the fast core cannot represent explicit zero CO₂",
    "fast_runtime": "the fast core needs Node.js 22.18 or newer",
    "climate_invalid_forcing": "the climate forcing file is invalid",
}
_APPROXIMATION_NOTICES = {
    "climate_fast_water_approximation": "did not close every seasonal water budget",
    "climate_fast_orbit_approximation": "used daily-mean climate for an unvalidated spin and orbit",
    "climate_fast_radiation_approximation": "used daily-mean climate for this atmosphere",
    "climate_fast_epoch_approximation": "assumed a substellar longitude of 0° at the epoch",
    "climate_fast_convergence_approximation": (
        "used daily-mean climate after daylight failed to converge"
    ),
}


class ClimateEngine(BaseEngine):
    """Compute temperature, precipitation, wind, and ocean currents.

    Requires astronomy-derived stellar parameters and geological terrain
    data (elevation and simulation grid) as inputs.
    """

    name = "climate"
    layer = Layer.CLIMATE
    consumed_parameters = frozenset(
        {
            "planet.axial_tilt_deg",
            "planet.rotation_period_days",
            "planet.substellar_longitude_at_epoch_deg",
            "planet.co2_mole_fraction",
            "planet.o2_mole_fraction",
            "planet.ar_mole_fraction",
            "planet.ch4_mole_fraction",
            "planet.h2_mole_fraction",
            "planet.he_mole_fraction",
            "planet.ne_mole_fraction",
            "planet.kr_mole_fraction",
            "planet.so2_mole_fraction",
            "planet.nh3_mole_fraction",
            "planet.surface_pressure_atm",
        }
    )
    _output_steps = ("save_climate", "export_climate", "summarize_climate")
    progress_steps = ("reading", "fast_climate", *_output_steps)
    fast_grid_solver: FastGridSolver | None = None
    requires = ["astronomy", "geological"]  # geological data is loaded via maps, not DAG
    input_files = [
        "stellar.yaml",  # → astronomy input (star luminosity, orbits)
        "stellar_derived.yaml",  # → astronomy derived (computed stellar params)
        "planets.yaml",  # → geological input (planet physical parameters)
    ]
    optional_input_files = [
        "terrain_config.yaml",  # → geological input (climate tuning knobs; defaults ok)
        "elevation_imports.yaml",  # authored elevation contract, including the sea datum
        GCM_FIELDS_FILENAME,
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
            3. Load simulation grid and elevation from geological derived directory.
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

        # Resolve inputs before opening the mesh or making any result writable.
        climate_source = self._climate_source()
        climate_warning: str | None = None
        physical_input: ClimateInput | None = None
        node: str | None = None
        try:
            config, config_warnings = self.resolve_config(planet)
            warnings.extend(config_warnings)
            if climate_source is not ClimateSource.GCM:
                overrides = parameters or {}
                unsupported = sorted(set(overrides) - {"lapse_rate_c_km"})
                if unsupported:
                    raise ValueError(
                        f"Unsupported fast climate overrides: {', '.join(unsupported)}"
                    )
                if "lapse_rate_c_km" in overrides:
                    lapse_rate = overrides["lapse_rate_c_km"]
                    if not isinstance(lapse_rate, (int, float)):
                        raise ValueError("The lapse rate must be a number in K/km")
                    config.lapse_rate_c_km = float(lapse_rate)
                physical_input = self.physical_input(config, planet)
                node, blocker = self._fast_selection(
                    config, physical_input, external_grid_solver=self.fast_grid_solver is not None
                )
                if blocker:
                    return EngineResult(
                        engine_name=self.name,
                        success=False,
                        warnings=[*warnings, f"Cannot build climate: {_SOLVER_NOTICES[blocker]}."],
                        metadata={"climate_solver": "orogen", "climate_solver_reason": blocker},
                    )
        except (OSError, ValueError, yaml.YAMLError) as error:
            return EngineResult(
                engine_name=self.name, success=False, warnings=[*warnings, str(error)]
            )

        mesh, mesh_source, mwarnings = _load_geological_grid(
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
                warnings=warnings
                + ["No simulation grid found in geological derived data", recovery],
            )

        # ---- 5. Climate: pinned GCM result, or simulate ----
        # A climate_source: gcm branch is frozen to an imported ExoPlaSim result:
        # never simulated (``force`` included), only written onto the inherited
        # mesh so the downstream layers build from the GCM climate.
        climate_solver = "orogen"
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
            if pinned.get("source") == "ourwebeps":
                physical_input = self.physical_input(config, planet)
                if pinned.get("climate_input") != physical_input.model_dump(by_alias=True):
                    return EngineResult(
                        engine_name=self.name,
                        success=False,
                        warnings=[
                            *warnings,
                            "Pinned EPS inputs changed. Run EPS for the current inputs.",
                        ],
                    )
            from dreamulator.map.fast_climate import write_coast_distance

            write_coast_distance(mesh, config)
            gcm_provenance = pinned
            phase_timings: dict[str, float] = {}
        else:
            from dreamulator.map.fast_climate import simulate_fast_climate, solve_fast_climate

            assert physical_input is not None
            self.report_step("fast_climate")
            try:
                if self.fast_grid_solver is None:
                    assert node is not None
                    phase_timings = simulate_fast_climate(
                        mesh,
                        config,
                        planet,
                        self.seed,
                        node,
                        climate_input=physical_input,
                        mesh_path=mesh_source,
                    )
                else:
                    phase_timings = solve_fast_climate(
                        mesh,
                        config,
                        planet,
                        self.seed,
                        self.fast_grid_solver,
                        climate_input=physical_input,
                        mesh_path=mesh_source,
                    )
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                return EngineResult(
                    engine_name=self.name, success=False, warnings=[*warnings, str(error)]
                )
            climate_warning = getattr(mesh, "_fast_climate_route", {}).get("warning")
            if climate_warning in _APPROXIMATION_NOTICES:
                message = _APPROXIMATION_NOTICES[climate_warning]
                warnings.append(
                    f"Fast climate {message}. Results may be inaccurate. Try EPS where available."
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
        geology = self.layer_derived_dirs.get("geological")
        if (
            geology
            and geology.parent.name == "geological"
            and geology.parent.parent.name == "layers"
        ):
            upstream = geology.parents[2] / "maps" / planet.id
            if upstream != layout.root and upstream.is_dir():
                _inherit_water_surface(upstream, layout.root)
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

        water_files: list[str] = []
        if self._needs_global_water(layout.read_path("truth_json")):
            from dreamulator.map.published_terrain import pyramid_root
            from dreamulator.map.terrain_pyramid import build_world_hydrology

            solver_step = "pinned_climate" if climate_solver == "gcm" else "fast_climate"
            self.report_step(
                "global_hydrology",
                plan=(
                    "reading",
                    solver_step,
                    *self._output_steps[:-1],
                    "global_hydrology",
                    "summarize_climate",
                ),
            )
            _console.print("  [dim]Build global rivers and lakes from monthly climate[/dim]")
            water_start = time.perf_counter()
            try:
                revision = build_world_hydrology(layout.root)
            except (MemoryError, OSError, ValueError) as error:
                return EngineResult(
                    engine_name=self.name,
                    success=False,
                    warnings=[*warnings, f"Global hydrology: {error}"],
                )
            phase_timings["global_hydrology"] = time.perf_counter() - water_start
            summary_water = {"hydrology_revision": revision}
            pointer = pyramid_root(layout.root) / "current"
            water_files.append((pointer.relative_to(self.maps_output_dir.parent)).as_posix())
        else:
            summary_water = {}

        # ---- 7. Write summary YAML ----
        self.report_step("summarize_climate")
        summary = climate_summary(mesh, planet, config)
        summary.update(summary_water)
        summary["climate_source"] = climate_source.value
        summary["climate_solver"] = climate_solver
        if physical_input is not None:
            summary["climate_input"] = physical_input.model_dump(by_alias=True)
            summary["fast_climate"] = getattr(mesh, "_fast_climate_route", None)
        if gcm_provenance is not None:
            summary["gcm_provenance"] = gcm_provenance
        self._write_yaml("climate_summary.yaml", summary)

        n_cells = mesh.num_cells
        n_land = np.count_nonzero(cell_column(mesh.cells, "elevation") >= 0.0)
        koppen_counts = dict(Counter(filter(None, cell_column(mesh.cells, "koppen_class", object))))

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
                *water_files,
            ],
            warnings=warnings,
            metadata={
                "planet_id": planet.id,
                "planet_name": planet.name,
                "num_cells": mesh.num_cells,
                "num_land_cells": n_land,
                "koppen_class_counts": koppen_counts,
                "phase_timings": phase_timings,
                **summary_water,
                "climate_source": climate_source.value,
                "climate_solver": climate_solver,
                "climate_warning": climate_warning,
            },
        )

    def _needs_global_water(self, truth: Path | None) -> bool:
        """Run the same drainage steps regardless of the climate runtime."""
        if truth is None:
            return False
        meta = json.loads(truth.read_bytes())
        return meta.get("source") == "generated" or bool(meta.get("retained_path"))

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

        require_fast = self._climate_source() is not ClimateSource.GCM
        try:
            summary = yaml.safe_load(summary_path.read_text(encoding="utf-8"))
        except (OSError, yaml.YAMLError):
            return False
        if not isinstance(summary, dict):
            return False
        if require_fast:
            if summary.get("climate_solver") != "orogen":
                return False
            route = summary.get("fast_climate")
            if route is not None and (
                not isinstance(route, dict)
                or (
                    route.get("route") in ("fixed-star", "moving-star")
                    and route.get("version") not in (2, 3)
                )
            ):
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
                return not summary.get("hydrology_revision")
            try:
                truth_hash = json.loads(truth_meta.read_text(encoding="utf-8")).get("sha256")
                recorded = json.loads(climate_meta.read_text(encoding="utf-8")).get(
                    "derived_from_truth"
                )
                if self._needs_global_water(truth_meta):
                    from dreamulator.map.terrain_pyramid import TerrainPyramid

                    revision = summary.get("hydrology_revision")
                    return bool(revision and TerrainPyramid(planet).revision == revision)
            except (OSError, ValueError, KeyError):
                return False
            if recorded is None or recorded == truth_hash:
                return True
        return False

    @staticmethod
    def _fast_selection(
        config: TerrainPipelineConfig,
        physical_input: ClimateInput,
        *,
        external_grid_solver: bool = False,
    ) -> tuple[str | None, str | None]:
        """Check the resolved forcing and locate the shared climate runtime."""
        blocker = fast_climate_blocker(
            config.rotation_period_days,
            config.orbital_period_days,
            physical_input.co2_mole_fraction,
            physical_input,
        )
        if blocker or external_grid_solver:
            return None, blocker
        from dreamulator.map.fast_climate import fast_climate_runtime

        node = fast_climate_runtime()
        return (node, None) if node is not None else (None, "fast_runtime")

    def climate_build_choice(self) -> ClimateBuildChoice:
        """Describe the model and whether its inputs permit a new build."""
        if self._climate_source() is ClimateSource.GCM:
            return ClimateBuildChoice(solver="gcm")
        try:
            planet_path = self.find_input("planets.yaml")
            planets = load_planets(planet_path)[0] if planet_path else []
            if planets:
                config, _ = self.resolve_config(planets[0])
                _, reason = self._fast_selection(config, self.physical_input(config, planets[0]))
            else:
                reason = "climate_invalid_forcing"
        except (OSError, ValueError, yaml.YAMLError):
            reason = "climate_invalid_forcing"
        return ClimateBuildChoice(solver="orogen", reason=reason, blocked=reason is not None)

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

    def physical_input(self, config: TerrainPipelineConfig, planet: Planet) -> ClimateInput:
        """Capture the resolved physical conditions and any required compatibility settings."""
        co2 = planet.atmosphere.composition.get("CO2") if planet.atmosphere else None
        gas = planet.atmosphere.composition if planet.atmosphere else {}
        earthlike = not gas or (
            gas.get("N2", 0) > gas.get("O2", 0)
            and gas.get("O2", 0) > 0
            and gas.get("N2", 0) + gas.get("O2", 0) >= 0.95
        )
        return ClimateInput.from_config(
            config,
            co2,
            stellar_epoch_mean_anomaly_deg(self, planet.id),
            substellar_longitude_at_epoch_deg=planet.substellar_longitude_at_epoch_deg,
            background_atmosphere=None if earthlike else "other",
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

    def _update_source_mesh(self, mesh: CVTMesh | CubeSurfaceGrid, target: Path) -> None:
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
        from ..map.export import save_surface_grid
        from ..map.models import CubeSurfaceGrid

        if isinstance(mesh, CubeSurfaceGrid):
            save_surface_grid(target, mesh)
            return
        try:
            save_surface_grid(target, mesh)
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
                        save_surface_grid(canonical, mesh)
                        logger.info("Updated source mesh with climate data: %s", canonical)
                        return
                    except Exception as e:
                        logger.warning("Failed to update %s: %s", mesh_path, e)

        logger.warning("No source mesh file found to update with climate data")

    def resolve_config(self, planet: Planet) -> tuple[TerrainPipelineConfig, list[str]]:
        """Resolve climate forcing and elevation datum without writing world data."""
        from dreamulator.map.elevation_input import SOURCE_MANIFEST, load_elevation_sources

        path = self.find_input("terrain_config.yaml")
        config = (
            TerrainPipelineConfig.from_yaml(path, world_seed=self.seed)
            if path
            else TerrainPipelineConfig()
        )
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
        """Read the local pin or the imported climate branch's metadata."""
        if local_gcm_pin(self.maps_output_dir.parent):
            return ClimateSource.GCM
        branch = self._branch_name()
        if branch is None:
            return ClimateSource.ENGINE
        branch_yaml = self.world_dir / "branches" / branch / "branch.yaml"
        try:
            data = yaml.safe_load(branch_yaml.read_text(encoding="utf-8")) or {}
        except (OSError, yaml.YAMLError):
            return ClimateSource.ENGINE
        return BranchMetadata.model_validate(data).climate_source

    def find_input(self, relative_path: str) -> Path | None:
        """Limit pinned fields to the build scope and retain inherited forcing."""
        if relative_path == GCM_FIELDS_FILENAME:
            if self._climate_source() is ClimateSource.GCM:
                path = self.maps_output_dir.parent / "layers" / "climate" / "input" / relative_path
                return path if path.is_file() else None
            return None
        if relative_path == CLIMATE_FORCING_FILENAME and local_gcm_pin(self.maps_output_dir.parent):
            from dreamulator.resolver import LayerResolver

            return LayerResolver(self.world_dir, self._branch_name()).find_input_file(
                Layer.CLIMATE, relative_path
            )
        return super().find_input(relative_path)

    def _apply_pinned_gcm_climate(self, mesh: CVTMesh | CubeSurfaceGrid) -> dict[str, object] | str:
        """Write the branch's pinned GCM field set onto ``mesh``.

        Returns the field set's provenance, or an error message when the field
        set is missing, does not match its tracked provenance, or was computed
        on a different mesh (the parent terrain changed since the GCM run).
        """
        from dreamulator.gcm.fields import (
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
                "--mesh-nodes 153600 --seed 42"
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


def _inherit_water_surface(upstream: Path, planet: Path) -> None:
    """Give a climate fork its own water root on the inherited elevation surface."""
    from ..map.layout import PlanetLayout

    source = PlanetLayout.for_planet(upstream)
    target = PlanetLayout.for_planet(planet)
    manifest = source.read_path("truth_json")
    if manifest is None:
        if target.exists("truth_json"):
            raise ValueError("The inherited terrain is no longer registered")
        return
    terrain = json.loads(manifest.read_bytes())
    if terrain.get("source") != "generated" and not terrain.get("retained_path"):
        return
    if not terrain.get("retained_path"):
        key = "truth_cube" if "cube" in terrain else "truth_tif"
        raster = source.read_path(key)
        if raster is None:
            raise ValueError("Missing inherited terrain")
        destination = target.path(key, for_write=True)
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(raster, destination)
    path = target.path("truth_json", for_write=True)
    path.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(manifest, path)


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


def _load_geological_grid(
    layer_derived_dirs: dict[str, Path],
    layer_input_dirs: dict[str, Path] | None = None,
    maps_dir: Path | None = None,
    *,
    planet_id: str | None = None,
    world_dir: Path | None = None,
) -> tuple[CVTMesh | CubeSurfaceGrid | None, Path | None, list[str]]:
    from ..map.export import load_surface_grid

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
            return load_surface_grid(mesh_path), mesh_path, []
        except Exception as e:
            return None, None, [f"Failed to load simulation grid from {mesh_path}: {e}"]

    return None, None, ["No loadable mesh file found"]


def climate_summary(
    mesh: CVTMesh | CubeSurfaceGrid,
    planet: Planet,
    config: TerrainPipelineConfig,
) -> dict[str, object]:
    """Build a structured summary of the climate simulation.

    Args:
        mesh: Simulation grid with populated climate fields.
        planet: Planet object.
        config: TerrainPipelineConfig used for the simulation.

    Returns:
        Dict suitable for YAML serialization.
    """
    cells = mesh.cells
    elev = cell_column(cells, "elevation")
    temp = cell_column(cells, "temperature_C")
    precip = cell_column(cells, "precipitation_mm")

    land_mask = elev >= 0.0
    ocean_mask = ~land_mask

    # Seasonal temperature range (hottest − coldest month) — the statistic the
    # harness interrogation cites (e.g. "季节温差中位数 ~0.8°C" for a 9°-obliquity
    # / 67-day-year world). See harness.md §5.2.
    hot = cell_column(cells, "temperature_hottest_month_C")
    cold = cell_column(cells, "temperature_coldest_month_C")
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
    koppen_counts = Counter(
        code for code in cell_column(cells, "koppen_class", object) if code and code != "Ocean"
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
        },
    }
