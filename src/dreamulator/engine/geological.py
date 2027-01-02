"""Geological engine — wraps the terrain generation pipeline as a DAG engine.

This enables ``dreamulator build --only geological`` to run the full terrain
pipeline (CVT mesh → plates → tectonics → boundaries → terrain synthesis →
ice sheets → export) through the standard BaseEngine interface.  Climate is a
separate DAG engine and is not a terrain stage.
"""

from __future__ import annotations

import json
import logging
from typing import TYPE_CHECKING, Any

from dreamulator.engine.base import BaseEngine, EngineResult
from dreamulator.models.layers import Layer

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.models import ElevationImportSource
    from dreamulator.map.pipeline_types import TerrainImportRecipe, TerrainPipelineConfig

logger = logging.getLogger(__name__)

# Sections that TerrainPipelineConfig.from_dict flattens without a prefix, so
# ``target_land_fraction`` under any of them lands on the config field.
_CONFIG_FLAT_SECTIONS = ("planet", "terrain", "plates", "noise", "climate", "export")


def _yaml_authors_land_fraction(path: Path) -> bool:
    """True when a terrain_config YAML sets ``target_land_fraction`` anywhere
    that ``TerrainPipelineConfig.from_dict`` would pick it up (top level or an
    unprefixed section)."""
    import yaml

    with open(path, encoding="utf-8") as f:
        data = yaml.safe_load(f) or {}
    if not isinstance(data, dict):
        return False
    if "target_land_fraction" in data:
        return True
    return any(
        isinstance(data.get(sec), dict) and "target_land_fraction" in data[sec]
        for sec in _CONFIG_FLAT_SECTIONS
    )


class GeologicalEngine(BaseEngine):
    """Run the terrain generation pipeline as a DAG engine.

    Reads terrain_config.yaml from the geological input layer,
    runs the full pipeline, and writes outputs to geological derived.
    """

    name = "geological"
    layer = Layer.GEOLOGICAL
    consumed_parameters = frozenset({"planet.axial_tilt_deg", "planet.rotation_period_days"})
    _import_steps = ("prepare_terrain", "read_elevation", "mesh", "sample_elevation", "export")
    progress_steps = ("prepare_terrain",)
    requires: list[str] = ["astronomy"]
    # Both optional: absent terrain_config falls back to planet-derived
    # defaults; absent geography.yaml = unauthored (random) continents.
    input_files: list[str] = []
    optional_input_files = [
        "terrain_config.yaml",
        "planets.yaml",
        "geography.yaml",
        "geography_raster.png",
        "tidal_heat_history.yaml",
        "elevation_imports.yaml",
    ]
    output_files = [
        "maps/{planet_id}/terrain/exchange.png",
        "maps/{planet_id}/mesh/cvt_mesh.msgpack.gz",
        "maps/{planet_id}/geology/plates.json",
        "maps/{planet_id}/map.yaml",
    ]

    def __init__(self, world_dir: Path, seed: int, **kwargs: Any) -> None:
        super().__init__(world_dir, seed, **kwargs)
        from dreamulator.map.elevation_input import SOURCE_MANIFEST, load_elevation_sources

        self.optional_input_files = list(type(self).optional_input_files)
        try:
            sources = load_elevation_sources(self.find_input(SOURCE_MANIFEST))
        except ValueError:
            # Malformed contracts are reported as an EngineResult by run().
            sources = {}
        self.optional_input_files.extend(source.relative_path for source in sources.values())

    def run(
        self, parameters: dict[str, object] | None = None, *, force: bool = False
    ) -> EngineResult:
        """Execute the terrain generation pipeline.

        Args:
            parameters: Optional overrides (num_nodes, num_plates, seed, stages).
            force: If True, disable per-stage caching.

        Returns:
            EngineResult describing the outcome.
        """
        from dreamulator.map.terrain_pipeline import (
            TERRAIN_STAGES,
            resolve_terrain_stages,
            run_terrain_pipeline,
        )

        warnings: list[str] = []
        self.report_step("prepare_terrain")
        pars = parameters or {}

        stages_val = pars.get("stages")
        if isinstance(stages_val, str):
            requested = [stage.strip() for stage in stages_val.split(",")]
        elif isinstance(stages_val, list):
            requested = [str(stage) for stage in stages_val]
        else:
            requested = list(TERRAIN_STAGES)
        try:
            stage_list = resolve_terrain_stages(requested)
        except ValueError as error:
            return EngineResult(engine_name=self.name, success=False, warnings=[str(error)])

        # ---- Load configuration ----
        config, config_warnings = self._load_config(pars)
        warnings.extend(config_warnings)
        if config is None:
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=warnings + ["terrain_config.yaml not found in any layer input directory"],
            )

        # ---- Determine planet ID and output directory ----
        planet_id = str(pars.get("planet_id", "")) or self._detect_planet_id()
        output_dir = self.maps_output_dir / planet_id
        output_dir.mkdir(parents=True, exist_ok=True)

        # Authored image inputs are per planet. They take precedence over generated terrain
        # and can reconstruct a deleted mesh, unlike externally installed reference meshes.
        from dreamulator.map.elevation_input import SOURCE_MANIFEST, load_elevation_sources

        try:
            source = load_elevation_sources(self.find_input(SOURCE_MANIFEST)).get(planet_id)
            if source is not None:
                return self._build_elevation_import(config, planet_id, source, warnings)
        except ValueError as e:
            return EngineResult(engine_name=self.name, success=False, warnings=warnings + [str(e)])

        # ---- Imported data guard ----
        # Worlds whose terrain is imported from real data (earth: ETOPO1 +
        # PB2002) must not have it clobbered by the synthetic pipeline; the
        # climate engine runs on the imported mesh.  Imported maps are
        # gitignored regenerable products, so absence is an honest failure
        # with recovery instructions — not a silent success that surfaces
        # later as an unrelated "No CVT mesh" climate error (M1-P0/BUILD-01).
        if config.elevation_source == "imported":
            self.report_step("reuse_terrain", plan=("prepare_terrain", "reuse_terrain"))
            mesh_path = self._find_imported_mesh(planet_id)
            if mesh_path is None:
                expected = self.maps_output_dir / planet_id
                restore = self._dev_data_restore_hint(config.terrain_import, planet_id, expected)
                return EngineResult(
                    engine_name=self.name,
                    success=False,
                    warnings=warnings
                    + [
                        f"Imported terrain for planet '{planet_id}' not found "
                        f"(no mesh file under {expected}).\n"
                        "Imported maps are gitignored regenerable products; restore them "
                        f"before building:\n{restore}",
                    ],
                    metadata={"planet_id": planet_id, "elevation_source": "imported"},
                )
            logger.info(
                "Skipping terrain pipeline: elevation_source=imported (mesh: %s)", mesh_path
            )
            return EngineResult(
                engine_name=self.name,
                success=True,
                output_files=[
                    f"maps/{planet_id}/terrain/exchange.png",
                    f"maps/{planet_id}/mesh/cvt_mesh.msgpack.gz",
                    f"maps/{planet_id}/geology/plates.json",
                    f"maps/{planet_id}/map.yaml",
                ],
                warnings=warnings,
                metadata={"planet_id": planet_id, "elevation_source": "imported"},
            )

        if self.on_step:
            self.report_step("prepare_terrain", plan=("prepare_terrain", *stage_list))
        # ---- Run pipeline ----
        logger.info(
            "Running terrain pipeline: configured budget %d nodes, %d plates, seed=%d",
            config.num_nodes,
            config.num_plates,
            config.seed,
        )

        try:
            raster_path = self.find_input("geography_raster.png")
            raster = None
            if raster_path is not None:
                from dreamulator.map.geography import load_geography_raster

                raster = load_geography_raster(raster_path)

            # Compute geography.yaml hash for per-stage caching
            geography_hash = ""
            cache = None
            geography_path = self.find_input("geography.yaml")
            if geography_path is not None:
                from dreamulator.map.terrain_cache import _sha256_hex

                geography_hash = _sha256_hex(geography_path.read_bytes())
            # Enable per-stage caching when:
            #  1. Not using --force (explicit engine code rebuild)
            #  2. Not using --only or custom stage list
            # (cache only makes sense for the default full pipeline).
            if not force and stages_val is None:
                from dreamulator.map.terrain_cache import CacheConfig

                cache = CacheConfig(enabled=True, geography_hash=geography_hash)

            def report_tectonics(completed: int, total: int) -> None:
                self.report_step("tectonics", completed, total)

            result = run_terrain_pipeline(
                config,
                output_dir,
                stages=stage_list,
                geography_raster=raster,
                cache=cache,
                geography_hash=geography_hash,
                on_progress=self.report_step if self.on_step else None,
                on_tectonic_step=report_tectonics if self.on_step else None,
                on_truth_block=(
                    (lambda completed, total: self.report_step("truth", completed, total))
                    if self.on_step
                    else None
                ),
            )
        except RuntimeError as e:
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=[f"Pipeline error: {e}"],
            )

        # ---- Report ----
        logger.info(
            "Terrain pipeline complete in %.1fs: %s",
            result.elapsed_seconds,
            " -> ".join(result.stages_completed),
        )

        output_files = [
            f"maps/{planet_id}/terrain/exchange.png",
            f"maps/{planet_id}/mesh/cvt_mesh.msgpack.gz",
            f"maps/{planet_id}/geology/plates.json",
            f"maps/{planet_id}/geology/continents.json",
            f"maps/{planet_id}/map.yaml",
        ]

        if result.orogen_contract is not None:
            output_files.append(f"maps/{planet_id}/geology/orogen_contract.json")
        if result.island_catalog is not None:
            output_files.append(f"maps/{planet_id}/geology/island_catalog.json")
        if result.output_dir and result.contacts is not None:
            output_files.extend(
                f"maps/{planet_id}/geology/tectonics.{ext}" for ext in ("json", "npz")
            )
            if result.seafloor is not None and "ice" in result.stages_completed:
                output_files.extend(
                    f"maps/{planet_id}/geology/terrain_sources.{ext}" for ext in ("json", "npz")
                )
        if result.output_dir and "truth" in result.stages_completed:
            from dreamulator.map.terrain_truth import native_face_pixels

            output_files.append(f"maps/{planet_id}/terrain/truth.json")
            if native_face_pixels(
                config.truth_width, config.truth_height, config.truth_face_pixels
            ):
                output_files.append(f"maps/{planet_id}/terrain/truth.cube.npy")
            else:
                output_files.append(f"maps/{planet_id}/terrain/truth.tif")
        return EngineResult(
            engine_name=self.name,
            success=True,
            output_files=output_files,
            warnings=warnings,
            metadata={
                "planet_id": planet_id,
                "num_nodes": result.mesh.num_cells if result.mesh is not None else config.num_nodes,
                "num_plates": config.num_plates,
                "seed": config.seed,
                "stages_completed": result.stages_completed,
                "stage_timings": result.stage_timings,
                "elapsed_seconds": result.elapsed_seconds,
            },
        )

    def outputs_exist(self) -> bool:
        """Check if geological outputs already exist in maps/ directory."""
        import yaml

        from dreamulator.build_precision import (
            material_face_size,
            material_profile,
            simulation_face_size,
        )
        from dreamulator.map.elevation_input import SOURCE_MANIFEST, load_elevation_sources
        from dreamulator.map.export import find_mesh_file
        from dreamulator.map.geography import load_geography_spec
        from dreamulator.map.layout import PlanetLayout
        from dreamulator.map.models import MapMetadata
        from dreamulator.map.plate_generator import uses_material_plates
        from dreamulator.map.tectonic_archive import ARCHIVE_VERSION
        from dreamulator.map.terrain_truth import native_face_pixels

        try:
            sources = load_elevation_sources(self.find_input(SOURCE_MANIFEST))
        except ValueError:
            return False
        if any(self.find_input(source.relative_path) is None for source in sources.values()):
            return False
        if not self.output_paths():
            return False
        if self.find_input("terrain_config.yaml") is None:
            return True
        config, _ = self._load_terrain_config()
        config.geography = load_geography_spec(self.find_input("geography.yaml"))
        planet = self._detect_planet_id()
        if config.elevation_source == "imported" and planet not in sources:
            return True
        root = self.maps_output_dir / planet
        layout = PlanetLayout.for_planet(root)
        try:
            stored = MapMetadata.model_validate(
                yaml.safe_load((root / "map.yaml").read_text(encoding="utf-8"))
            )
        except (OSError, ValueError, yaml.YAMLError):
            return False
        grid, product = stored.simulation_grid, stored.terrain_product
        native = planet not in sources and material_profile(config)
        face_size = material_face_size if native else simulation_face_size
        if (
            grid is None
            or product is None
            or grid.face_size != face_size(config.num_nodes)
            or stored.planet_id != planet
            or find_mesh_file(root) is None
            or not layout.exists("exchange_png")
        ):
            return False
        if planet in sources:
            if product.authority != "retained" or not layout.exists("truth_json"):
                return False
            try:
                manifest = json.loads(layout.path("truth_json").read_bytes())
                return bool(
                    manifest["sha256"] == sources[planet].sha256
                    and manifest["derived"]["mesh"]
                    and manifest["water_face_pixels"]
                )
            except (OSError, ValueError, TypeError, KeyError):
                return False
        material = uses_material_plates(config)
        if product.source != ("material" if material else "cortial2019"):
            return False
        has_truth = native or (config.truth_enabled and grid.num_cells >= config.truth_min_nodes)
        pixels = (
            native_face_pixels(config.truth_width, config.truth_height, config.truth_face_pixels)
            if has_truth
            else None
        )
        if product.authority != ("cube" if pixels else "raster" if has_truth else "simulation"):
            return False
        if has_truth:
            try:
                truth = json.loads(layout.path("truth_json").read_bytes())
                if pixels:
                    if (
                        not layout.exists("truth_cube")
                        or product.face_pixels != pixels
                        or truth["cube"]["face_pixels"] != pixels
                        or truth["cube"]["sha256"] != product.cube_sha256
                    ):
                        return False
                elif not layout.exists("truth_tif"):
                    return False
            except (OSError, ValueError, TypeError, KeyError):
                return False
        if not material:
            return True
        manifest = layout.read_path("tectonics_json")
        if manifest is None:
            return False
        try:
            metadata = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False
        if not isinstance(metadata, dict) or metadata.get("version") != ARCHIVE_VERSION:
            return False
        required = [
            "tectonics_npz",
            "exchange_png",
            "map_yaml",
            "plates_json",
            "continents_json",
            "orogen_contract_json",
        ]
        if config.terrain_algorithm == "cortial2019_asymmetric":
            required.extend(["island_catalog_json", "terrain_sources_json", "terrain_sources_npz"])
        if native and metadata.get("cell_grid") != grid.id:
            return False
        return all(layout.exists(key) for key in required)

    def _build_elevation_import(
        self,
        config: TerrainPipelineConfig,
        planet_id: str,
        source: ElevationImportSource,
        warnings: list[str],
    ) -> EngineResult:
        from dreamulator.map.elevation_input import (
            imported_face_pixels,
            read_elevation_source,
            sample_elevation_import,
            validate_elevation_input_target,
        )
        from dreamulator.map.export import save_surface_grid
        from dreamulator.map.layout import PlanetLayout
        from dreamulator.map.manager import MapManager
        from dreamulator.map.material_grid import simulation_grid
        from dreamulator.map.models import MapMetadata, TerrainProduct

        self.report_step("read_elevation", plan=self._import_steps)
        validate_elevation_input_target(self.world_dir, self._branch_name())
        imported = read_elevation_source(source, self.find_input(source.relative_path))
        self.report_step("mesh")
        mesh = simulation_grid(config)
        self.report_step("sample_elevation")
        sample_elevation_import(mesh, imported)
        self.report_step("export")
        output_dir = self.maps_output_dir / planet_id
        layout = PlanetLayout.for_planet(output_dir, planet_id)
        mgr = MapManager(self.world_dir, self._branch_name())
        mapping = source.provenance.mapping
        assert mapping is not None
        metadata = MapMetadata(
            planet_id=planet_id,
            width=imported.metres.shape[1],
            height=imported.metres.shape[0],
            sea_level_m=0.0 if mapping.mode == "threshold" else mapping.sea_level_m,
            voronoi_seed=config.seed,
            voronoi_num_cells=mesh.num_cells,
            simulation_grid=mesh.metadata(),
            terrain_product=TerrainProduct(source="heightmap", authority="retained"),
            pipeline_version="3.0-eac",
            elevation_import=source.provenance,
        )
        mgr.save_map_metadata(planet_id, metadata)
        mgr.save_elevation_metres(planet_id, imported.metres)
        save_surface_grid(layout.path("mesh_combined", for_write=True), mesh)
        mgr.save_plates(planet_id, [])
        # The retained original image is the authority for imported worlds;
        # record it instead of duplicating a 16K raster.
        import json as _json

        from dreamulator.map.layout import LAYOUT_VERSION
        from dreamulator.map.truth_sampling import truth_mesh_sha256

        truth_meta = {
            "version": 1,
            "generator": "dreamulator.map.terrain_truth",
            "planet_id": planet_id,
            "projection": "equirectangular",
            "width": int(imported.metres.shape[1]),
            "height": int(imported.metres.shape[0]),
            "encoding": {"kind": "retained_source"},
            "elevation_min_m": float(imported.metres.min()),
            "elevation_max_m": float(imported.metres.max()),
            "sea_level_m": float(metadata.sea_level_m),
            "radius_km": float(config.radius_km),
            "source": "imported",
            "parent_hash": None,
            "sha256": source.sha256,
            "retained_path": source.relative_path,
            "mapping": mapping.model_dump(mode="json"),
            "water_face_pixels": config.truth_face_pixels
            or imported_face_pixels(metadata.width, metadata.height, mesh.face_size),
            "derived": {"mesh": truth_mesh_sha256(mesh, source=source.sha256)},
        }
        layout.path("truth_json", for_write=True).write_text(
            _json.dumps(truth_meta, indent=2), encoding="utf-8"
        )
        map_yaml = output_dir / "map.yaml"
        if map_yaml.is_file():
            import yaml as _yaml

            data = _yaml.safe_load(map_yaml.read_text(encoding="utf-8")) or {}
            data.pop("cvt_jitter_sigma", None)
            data.pop("cvt_lloyd_iterations", None)
            data["radius_km"] = mesh.radius_km
            data["truth"] = {
                "source": "imported",
                "hash": source.sha256,
                "path": source.relative_path,
                "width": truth_meta["width"],
                "height": truth_meta["height"],
                "sea_level_m": truth_meta["sea_level_m"],
            }
            data_model = data.get("data_model")
            if not isinstance(data_model, dict):
                data_model = {}
            data_model["layout_version"] = LAYOUT_VERSION
            data["data_model"] = data_model
            map_yaml.write_text(
                _yaml.safe_dump(data, sort_keys=False, allow_unicode=True), encoding="utf-8"
            )
        # An imported surface owns its grid. Drop obsolete network data.
        (output_dir / "voronoi.json").unlink(missing_ok=True)
        return EngineResult(
            engine_name=self.name,
            success=True,
            output_files=[
                f"maps/{planet_id}/terrain/exchange.png",
                f"maps/{planet_id}/terrain/truth.json",
                f"maps/{planet_id}/mesh/cvt_mesh.msgpack.gz",
                f"maps/{planet_id}/geology/plates.json",
                f"maps/{planet_id}/map.yaml",
            ],
            warnings=warnings + imported.warnings,
            metadata={
                "planet_id": planet_id,
                "elevation_source": "imported",
                "source_sha256": source.sha256,
                "num_nodes": mesh.num_cells,
                "radius_km": config.radius_km,
            },
        )

    def output_paths(self) -> list[Path]:
        """Resolved geological outputs: any mesh file under maps/.

        The planet id varies per world, so scan rather than enumerate
        (both generations — canonical ``cvt_mesh.msgpack.gz`` and legacy
        ``cvt_mesh.json`` — count as present).
        """
        from dreamulator.map.export import iter_mesh_files

        return iter_mesh_files(self.maps_output_dir)

    def preview_mesh_cells(
        self, *, inherited: bool = False, allow_truth: bool = True
    ) -> tuple[int | None, bool]:
        """Return the mesh size and whether the build reuses an existing mesh."""
        import yaml

        planet_id = self._detect_planet_id()
        if inherited:
            from dreamulator.engine.climate import geological_mesh_candidates

            candidates, _ = geological_mesh_candidates(
                self.layer_derived_dirs,
                self.layer_input_dirs,
                self.maps_output_dir,
                planet_id=planet_id,
                world_dir=self.world_dir,
            )
            mesh_path = next(iter(candidates), None)
        else:
            from dreamulator.map.elevation_input import SOURCE_MANIFEST, load_elevation_sources

            cfg, _ = self._load_terrain_config()
            sources = load_elevation_sources(self.find_input(SOURCE_MANIFEST))
            if cfg.elevation_source != "imported" or planet_id in sources:
                from dreamulator.build_precision import material_face_size, material_profile

                if allow_truth and planet_id not in sources and material_profile(cfg):
                    return 6 * material_face_size(cfg.num_nodes) ** 2, False
                from dreamulator.build_precision import simulation_face_size

                return 6 * simulation_face_size(cfg.num_nodes) ** 2, False
            mesh_path = self._find_imported_mesh(planet_id)

        if mesh_path is None:
            return None, True
        from dreamulator.map.layout import planet_root_for

        metadata_paths = [planet_root_for(mesh_path) / "map.yaml"]
        if (
            inherited
            and self._branch_name()
            and mesh_path.is_relative_to(self.maps_output_dir / planet_id)
        ):
            # Climate branches materialize the writable mesh without map.yaml.
            # Its immediate parent can be the mesh/ artifact directory.
            from dreamulator.map.export import find_mesh_file

            for directory in self.resolver.map_directories(self.maps_output_dir)[1:]:
                parent = directory / planet_id
                if find_mesh_file(parent) is not None and (parent / "map.yaml").is_file():
                    metadata_paths.append(parent / "map.yaml")
                    break
        for metadata_path in metadata_paths:
            if metadata_path.is_file():
                with metadata_path.open(encoding="utf-8") as stream:
                    metadata = yaml.safe_load(stream)
                if isinstance(metadata, dict):
                    grid = metadata.get("simulation_grid")
                    count = (
                        grid.get("num_cells")
                        if isinstance(grid, dict)
                        else metadata.get("voronoi_num_cells")
                    )
                    if type(count) is int and count > 0:
                        return count, True
        return None, True

    def _load_terrain_config(self) -> tuple[TerrainPipelineConfig, bool]:
        """Read terrain knobs and whether the land fraction is authored."""
        from dreamulator.map.pipeline_types import TerrainPipelineConfig

        # Try to find terrain_config.yaml
        config_path = self.find_input("terrain_config.yaml")
        # Whether target_land_fraction was authored explicitly; otherwise it
        # derives from the canonical planets.yaml hydrosphere below.
        land_fraction_authored = False
        if config_path is not None:
            cfg = TerrainPipelineConfig.from_yaml(config_path, world_seed=self.seed)
            land_fraction_authored = _yaml_authors_land_fraction(config_path)
        else:
            # Fall back to planets.yaml for basic parameters
            planets_path = self.find_input("planets.yaml")
            if planets_path is not None:
                import yaml

                with planets_path.open("r", encoding="utf-8") as f:
                    data = yaml.safe_load(f) or {}
                planets = data.get("planets", [])
                if planets:
                    cfg = TerrainPipelineConfig.from_planet_config(planets[0])
                    terrain_overrides = (
                        planets[0].get("terrain") if isinstance(planets[0], dict) else None
                    )
                    land_fraction_authored = (
                        isinstance(terrain_overrides, dict)
                        and "target_land_fraction" in terrain_overrides
                    )
                else:
                    cfg = TerrainPipelineConfig()
            else:
                cfg = TerrainPipelineConfig()
        from dreamulator.map.terrain_truth import native_face_pixels

        size = native_face_pixels(cfg.truth_width, cfg.truth_height, cfg.truth_face_pixels)
        if size is not None:
            from dreamulator.map.cube_grid import DEFAULT_FACE_PIXELS

            # Only legacy raster output is conditional on the environment
            # grid budget. A native root also supplies global drainage.
            cfg.truth_min_nodes = 0
            if size != DEFAULT_FACE_PIXELS:
                block = size * 4 // 5
                cfg.truth_width, cfg.truth_height, cfg.truth_block_px = 4 * block, 2 * block, block
        return cfg, land_fraction_authored

    def _load_config(
        self, pars: dict[str, object]
    ) -> tuple[TerrainPipelineConfig | None, list[str]]:
        """Resolve terrain knobs and the canonical physical forcing shared with climate."""
        from dreamulator.engine.physical_inputs import (
            PHYSICAL_CONFIG_FIELDS,
            resolve_and_apply_physical_parameters,
            resolve_tidal_lock,
        )
        from dreamulator.map.pipeline_types import TerrainPipelineConfig

        warnings: list[str] = []
        cfg, land_fraction_authored = self._load_terrain_config()

        # Apply parameter overrides (terrain knobs from CLI/API)
        for key in ("num_nodes", "num_plates", "seed", "tectonic_steps", "truth_enabled"):
            if key in pars:
                setattr(cfg, key, pars[key])

        # Authored geography (continent anchoring). Optional: absent → pure
        # procedural crust assignment. See map/geography.py.
        from dreamulator.map.geography import load_geography_spec

        cfg.geography = load_geography_spec(self.find_input("geography.yaml"))

        # History contract (history-contract.md §3.4): optional `collisions` /
        # `andean_margins` overrides and the `sutures` old orogens stand along.
        history_path = self.find_input("plate_history.yaml")
        if history_path is not None:
            from dreamulator.map.orogen_contract import load_collision_overrides
            from dreamulator.map.paleo_sutures import load_sutures
            from dreamulator.map.subduction_polarity import load_subduction_polarities

            cfg.collision_overrides = load_collision_overrides(history_path)
            cfg.paleo_sutures = load_sutures(history_path)
            cfg.subduction_polarities = load_subduction_polarities(history_path)

        # Tidal heat history (island-catalog.md §3.3): drives the heat-pipe provinces.
        from dreamulator.map.heat_pipe import load_tidal_heat_history

        cfg.tidal_heat_history = load_tidal_heat_history(self.find_input("tidal_heat_history.yaml"))

        # Canonical physical parameters from planets.yaml + stellar data
        # (satellite-aware stellar lookup — see physical_inputs docstring).
        planet_id = str(pars.get("planet_id") or "") or None
        before = {key: getattr(cfg, key) for key in PHYSICAL_CONFIG_FIELDS}
        warnings.extend(resolve_and_apply_physical_parameters(self, cfg, planet_id=planet_id))

        # Flag terrain_config physical values overridden by canonical inputs
        # (consistency-check pattern: warn only beyond a 20% divergence).
        defaults = TerrainPipelineConfig()
        for key in PHYSICAL_CONFIG_FIELDS:
            old = before[key]
            new = getattr(cfg, key)
            if old != new and old != getattr(defaults, key):
                rel = abs(old - new) / max(abs(new), 1e-9)
                if rel > 0.2:
                    warnings.append(
                        f"terrain_config {key}={old} differs from canonical "
                        f"planets/stellar value {new} ({rel:.0%}); using canonical value"
                    )

        # Sea-level calibration target derives from the canonical hydrosphere
        # (planets.yaml ``water_coverage``) unless authored explicitly.  An
        # authored value diverging by more than 20% is kept with a warning
        # (manual-override + consistency-check pattern).
        from dreamulator.engine.physical_inputs import load_planet_for_engine

        planet, planet_warnings = load_planet_for_engine(self, planet_id=planet_id)
        warnings.extend(planet_warnings)
        if planet is not None and planet.hydrosphere is not None:
            canonical_land = 1.0 - planet.hydrosphere.water_coverage
            if land_fraction_authored:
                authored = cfg.target_land_fraction
                rel = abs(authored - canonical_land) / max(canonical_land, 1e-9)
                if rel > 0.2:
                    warnings.append(
                        f"terrain_config target_land_fraction={authored} differs from "
                        f"canonical 1 - water_coverage = {canonical_land:.3f} "
                        f"({rel:.0%}); using authored value"
                    )
            else:
                cfg.target_land_fraction = canonical_land

        # Consistency: the emergent-land target must stay below the continental
        # crust supply.  Otherwise the sea-level calibration drops below the
        # craton base — all continental crust emerges at full height and
        # mid-ocean ridge crests surface as artificial land strips.
        crust_supply = (cfg.continental_fraction_min + cfg.continental_fraction_max) / 2.0
        if cfg.target_land_fraction > crust_supply:
            warnings.append(
                f"target_land_fraction ({cfg.target_land_fraction:.2f}) exceeds the "
                f"continental crust supply (~{crust_supply:.2f} from "
                f"continental_fraction_min/max); raise continental_fraction_* or lower "
                f"the land target to keep mid-ocean ridges submerged"
            )

        # Tidal lock (anchors the coherent plate-motion field) and the plate-borne
        # heat-flux check, after the land fraction is settled.
        warnings.extend(resolve_tidal_lock(self, cfg, planet_id=planet_id))

        return cfg, warnings

    def _detect_planet_id(self) -> str:
        """Auto-detect planet ID from planets.yaml or existing map directories.

        Returns:
            Planet ID string (e.g. 'satellite_demo', 'earth').
        """
        import yaml

        # Try planets.yaml first
        planets_path = self.find_input("planets.yaml")
        if planets_path is not None:
            with planets_path.open("r", encoding="utf-8") as f:
                data = yaml.safe_load(f) or {}
            planets = data.get("planets", [])
            if planets and isinstance(planets[0], dict) and "id" in planets[0]:
                return str(planets[0]["id"])

        # Fallback: check existing maps directories
        from dreamulator.map.export import find_mesh_file

        for layer_dirs in (self.layer_input_dirs, self.layer_derived_dirs):
            geo_dir = layer_dirs.get("geological")
            if geo_dir:
                maps_dir = geo_dir / "maps"
                if maps_dir.exists():
                    for d in maps_dir.iterdir():
                        if d.is_dir() and find_mesh_file(d) is not None:
                            return d.name

        return "earth"

    def _find_imported_mesh(self, planet_id: str) -> Path | None:
        """Locate an existing imported mesh for the planet.

        Checks this build's maps directory first (branch or root), then the
        the remaining parent chain, then a non-scratch glob
        fallback for single-planet worlds.  Returns None when nothing exists.
        """
        from dreamulator.map.export import find_mesh_file, iter_mesh_files

        for base in self.resolver.map_directories(self.maps_output_dir):
            exact = find_mesh_file(base / planet_id)
            if exact is not None:
                return exact
        for base in self.resolver.map_directories(self.maps_output_dir):
            meshes = iter_mesh_files(base)
            if meshes:
                return meshes[0]
        return None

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

    def _dev_data_restore_hint(
        self, recipe: TerrainImportRecipe | None, planet_id: str, expected: Path
    ) -> str:
        """Restore command for a missing imported mesh.

        Prefer a ``data fetch`` command when a matching package is in the
        committed index (with its version and size); otherwise fall back to the
        raw real-data importers.  The "available" claim is only made when the
        index actually has a matching entry (audit §用户体验建议).
        """
        world = self.world_dir.name
        branch = self._branch_name()

        from dreamulator.datapkg import fetch_hint

        hint = fetch_hint(world, branch, planet_id, recipe)
        if hint is not None:
            return hint

        lines = [
            "  uv sync --extra validation",
            f"  uv run python scripts/earth/import_earth_elevation.py "
            f"--output-dir {expected} --mesh-nodes 153600 --seed 42",
            f"  uv run dreamulator build {world}" + (f" --branch {branch}" if branch else ""),
            "See docs/usage/climate-validation-workflow.md for the full import workflow.",
        ]
        return "\n".join(lines)
