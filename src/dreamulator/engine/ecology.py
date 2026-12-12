"""Ecology engine — Whittaker biome classification, Miami NPP, domestication tags.

Reads the CVT mesh with climate data (temperature, precipitation, elevation)
already populated, and computes per-cell ecology properties.

Output files (written to ``layers/ecology/derived/``):
    - ecology_summary.yaml — per-cell biome, NPP, and domesticable tags summary
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.models import CVTMesh

from dreamulator.engine.base import BaseEngine, EngineResult
from dreamulator.engine.ecology_physics import (
    classify_cell_ecology,
    classify_soil,
)
from dreamulator.engine.physical_inputs import (
    load_planet_for_engine,
    resolve_stellar_forcing,
)
from dreamulator.map.biogeography import partition_biogeographic_provinces
from dreamulator.map.water_bodies import resolve_land_mask
from dreamulator.models.layers import Layer

logger = logging.getLogger(__name__)


class EcologyEngine(BaseEngine):
    """Compute per-cell ecology: biome, NPP, domestication, soil, province.

    Requires climate data (temperature, precipitation) already computed on the
    CVT mesh by the ClimateEngine.
    """

    name = "ecology"
    layer = Layer.ECOLOGY
    progress_steps = ("read_ecology", "biosphere", "provinces", "save_ecology")
    requires = ["climate", "geological"]  # geological for mesh, climate for T/P
    input_files: list[str] = []
    optional_input_files = ["terrain_config.yaml", "climate_summary.yaml"]
    output_files = [
        "ecology_summary.yaml",
    ]

    # Miami NPP assumes Earth-like sunshine.  The PAR ratio corrects for a
    # star's flux at the planet's orbit (S/S_earth = luminosity / distance²);
    # it is derived in run() from resolve_stellar_forcing and defaults to 1.0
    # when stellar data is unavailable.

    def run(
        self, parameters: dict[str, object] | None = None, *, force: bool = False
    ) -> EngineResult:  # noqa: ARG002
        """Run ecology classification on the CVT mesh.

        Steps:
            1. Load CVT mesh from geological derived data.
            2. Verify climate fields (temperature_C, precipitation_mm) exist.
            3. Resolve planet + PAR ratio from stellar forcing.
            4. Per cell: biome / NPP / domesticable tags + soil order/fertility.
            5. Partition land cells into biogeographic realms → provinces.
            6. Write ecology_summary.yaml and update the mesh file.
            7. Render the satellite preview using the completed biomes.

        Returns
        -------
        EngineResult
        """
        warnings: list[str] = []

        # ---- 1. Load CVT mesh ----
        self.report_step("read_ecology")
        mesh, mwarnings = _load_cvt_mesh(self)
        warnings.extend(mwarnings)
        if mesh is None:
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=warnings + ["No CVT mesh found"],
            )

        # ---- 2. Verify climate data present ----
        n_cells = mesh.num_cells
        cells_with_temp = sum(1 for c in mesh.cells if c.temperature_C is not None)
        cells_with_precip = sum(1 for c in mesh.cells if c.precipitation_mm is not None)
        if cells_with_temp == 0 or cells_with_precip == 0:
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=warnings
                + [
                    f"Climate data missing: {cells_with_temp}/{n_cells} cells have "
                    f"temperature, {cells_with_precip}/{n_cells} have precipitation. "
                    "Run the climate engine first.",
                ],
            )

        # ---- 3. Resolve planet + PAR ratio (needed before classification) ----
        planet, pwarnings = load_planet_for_engine(self)
        warnings.extend(pwarnings)
        planet_id = planet.id if planet is not None else None
        par_ratio = 1.0  # Earth-normal default
        if planet is not None:
            luminosity, distance, _, swarnings = resolve_stellar_forcing(self, planet)
            warnings.extend(swarnings)
            if luminosity is not None and distance is not None:
                par_ratio = luminosity / distance**2

        # ---- 4. Classify every cell (biome / NPP / domesticable / soil) ----
        # Authoritative land/ocean split: water_class (connectivity fallback
        # for legacy meshes), never a bare elevation sign and never crust_type
        # (that is the plate split, not the surface water split).
        self.report_step("biosphere", 0, n_cells)
        is_land_arr = resolve_land_mask(mesh.cells)
        biome_counts: dict[str, int] = {}
        for i, cell in enumerate(mesh.cells):
            if self.on_step and i and i % 1024 == 0:
                self.report_step("biosphere", i, n_cells)
            is_ocean = not is_land_arr[i]
            eco = classify_cell_ecology(
                temperature_c=cell.temperature_C,
                precipitation_mm=cell.precipitation_mm,
                elevation_m=cell.elevation,
                is_ocean=is_ocean,
                is_lake=cell.is_lake,
                par_ratio=par_ratio,
            )
            cell.biome = eco.biome.value
            cell.npp_gc_m2_yr = eco.npp_gc_m2_yr
            cell.domesticable_tags = eco.domesticable_tags

            soil_type, soil_fertility = classify_soil(
                temperature_c=cell.temperature_C,
                precipitation_mm=cell.precipitation_mm,
                elevation_m=cell.elevation,
                crust_type=cell.crust_type,
                is_ocean=is_ocean or cell.is_lake,
            )
            cell.soil_type = soil_type
            cell.soil_fertility = soil_fertility

            biome_counts[eco.biome.value] = biome_counts.get(eco.biome.value, 0) + 1

        # ---- 5. Biogeographic partition (realm → province) ----
        self.report_step("biosphere", n_cells, n_cells)
        self.report_step("provinces")
        province_ids, province_meta = partition_biogeographic_provinces(mesh)
        for cell, pid in zip(mesh.cells, province_ids, strict=True):
            cell.biogeographic_province = pid

        # ---- 6. Write ecology data back to source mesh ----
        self.report_step("save_ecology")
        _write_mesh_with_ecology(mesh, self.maps_output_dir, planet_id)

        # ---- 7. Write summary YAML ----
        summary = _build_ecology_summary(
            mesh, biome_counts, planet_id, planet.name if planet else None, province_meta
        )
        import yaml

        # Write to this build's layer output (root or branch scope), matching
        # the declared output file and the pipeline's dirty check.
        yaml_path = self.output_path("ecology_summary.yaml")
        yaml_path.parent.mkdir(parents=True, exist_ok=True)
        yaml_path.write_text(
            yaml.dump(summary, allow_unicode=True, default_flow_style=False, sort_keys=False),
            encoding="utf-8",
        )

        if planet_id is not None:
            self._render_display_preview(mesh, planet_id)

        return EngineResult(
            engine_name=self.name,
            success=True,
            warnings=warnings,
            output_files=[
                str(yaml_path),
            ],
            metadata={
                "n_cells": n_cells,
                "biome_counts": biome_counts,
            },
        )

    def _render_display_preview(self, mesh: CVTMesh, planet_id: str) -> None:
        """Render the optional preview after the new biomes have been saved."""
        from dreamulator.map.display_preview import generate_display_preview
        from dreamulator.map.layout import PlanetLayout
        from dreamulator.map.pipeline_types import TerrainPipelineConfig

        planet_dir = self.maps_output_dir / planet_id
        try:
            if PlanetLayout.for_planet(planet_dir, planet_id).read_path("truth_tif") is None:
                return
            config_path = self.find_input("terrain_config.yaml")
            if (
                config_path is not None
                and not TerrainPipelineConfig.from_yaml(config_path).display_preview
            ):
                return
            self.report_step("display_preview")
            preview = generate_display_preview(planet_dir, planet_id, mesh, seed=mesh.seed)
            if preview is not None:
                logger.info("Display preview ready: %s", preview.get("width"))
        except Exception as error:  # noqa: BLE001 - preview must not fail the build
            logger.warning("Display preview failed: %s", error)


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _write_mesh_with_ecology(mesh: CVTMesh, maps_output_dir: Path, planet_id: str | None) -> None:
    """Write the ecology-populated mesh back to the canonical mesh file.

    Overwrites the existing mesh file in place so the frontend and downstream
    engines see the ecology fields. Targets the specific planet directory
    (matching the climate engine's ``_update_source_mesh``), falling back to a
    glob only when the planet id is unknown.
    """
    from ..map.export import iter_mesh_files, save_cvt_mesh
    from ..map.layout import PlanetLayout, planet_root_for

    if planet_id is not None:
        layout = PlanetLayout.for_planet(maps_output_dir / planet_id, planet_id)
        target = layout.path("mesh_combined", for_write=True)
        legacy = layout.root / "cvt_mesh.json"
        if target.exists() or legacy.exists():
            save_cvt_mesh(target, mesh)  # also removes the legacy twin
            logger.info("Updated mesh with ecology data: %s", target)
            return

    for mesh_path in iter_mesh_files(maps_output_dir):
        layout = PlanetLayout.for_planet(planet_root_for(mesh_path))
        save_cvt_mesh(layout.path("mesh_combined", for_write=True), mesh)
        logger.info("Updated mesh with ecology data: %s", layout.path("mesh_combined"))


def _load_cvt_mesh(engine: EcologyEngine) -> tuple[CVTMesh | None, list[str]]:
    """Load the CVT mesh, reusing the same logic as the climate engine."""
    from dreamulator.engine.climate import _load_cvt_mesh_from_geological

    mesh, _source, warnings = _load_cvt_mesh_from_geological(
        engine.layer_derived_dirs,
        engine.layer_input_dirs,
        maps_dir=engine.maps_output_dir,
        world_dir=engine.world_dir,
    )
    return mesh, warnings


def _build_ecology_summary(
    mesh: CVTMesh,
    biome_counts: dict[str, int],
    planet_id: str | None,
    planet_name: str | None,
    province_meta: dict[str, dict[str, object]],
) -> dict[str, object]:
    """Build a YAML-safe summary of ecology outputs."""
    from collections import Counter

    n_cells = mesh.num_cells
    # Water-split stats follow the authoritative water_class (with lake cells
    # broken out), not crust_type — crust_type is the plate split and can
    # disagree with the surface water split (a lake sits on continental crust).
    is_land_arr = resolve_land_mask(mesh.cells)
    lake_cells = [c for c in mesh.cells if c.is_lake]
    land_cells = [c for i, c in enumerate(mesh.cells) if is_land_arr[i] and not c.is_lake]
    ocean_cells = [c for i, c in enumerate(mesh.cells) if not is_land_arr[i] and not c.is_lake]

    # Land NPP stats
    land_npp = [c.npp_gc_m2_yr for c in land_cells if c.npp_gc_m2_yr is not None]
    ocean_npp = [c.npp_gc_m2_yr for c in ocean_cells if c.npp_gc_m2_yr is not None]

    # Soil + biogeography stats
    soil_orders = Counter(c.soil_type for c in land_cells if c.soil_type is not None)
    soil_fertility = Counter(c.soil_fertility for c in land_cells if c.soil_fertility is not None)
    realms = {p["realm"] for p in province_meta.values()}

    return {
        "planet": {
            "id": planet_id or "unknown",
            "name": planet_name or "unknown",
        },
        "n_cells": n_cells,
        "n_land": len(land_cells),
        "n_ocean": len(ocean_cells),
        "n_lake": len(lake_cells),
        "biome_counts": biome_counts,
        "npp_gc_m2_yr": {
            "land": {
                "mean": sum(land_npp) / len(land_npp) if land_npp else None,
                "min": min(land_npp) if land_npp else None,
                "max": max(land_npp) if land_npp else None,
            },
            "ocean": {
                "mean": sum(ocean_npp) / len(ocean_npp) if ocean_npp else None,
            },
        },
        "soil": {
            "orders": dict(soil_orders),
            "fertility": dict(soil_fertility),
        },
        "biogeography": {
            "n_realms": len(realms),
            "n_provinces": len(province_meta),
        },
        "domesticable_highlights": {
            "high_large_herbivores": sum(
                1 for c in land_cells if "large_herbivores_high" in c.domesticable_tags
            ),
            "high_staple_crops": sum(
                1 for c in land_cells if "staple_crops_high" in c.domesticable_tags
            ),
            "high_draft_animals": sum(
                1 for c in land_cells if "draft_animals_high" in c.domesticable_tags
            ),
        },
    }
