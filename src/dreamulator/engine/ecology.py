"""Ecology engine — Whittaker biome classification, Miami NPP, domestication tags.

Reads the simulation grid with climate data (temperature, precipitation, elevation)
already populated, and computes per-cell ecology properties.

Output files (written to ``layers/ecology/derived/``):
    - ecology_summary.yaml — per-cell biome, NPP, and domesticable tags summary
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.models import CubeSurfaceGrid, CVTMesh, SurfaceGrid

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
from dreamulator.map.grid_columns import cell_column, set_cell_column
from dreamulator.map.water_bodies import resolve_land_mask
from dreamulator.models.layers import Layer


class EcologyEngine(BaseEngine):
    """Compute per-cell ecology: biome, NPP, domestication, soil, province.

    Requires climate data (temperature, precipitation) already computed on the
    simulation grid by the ClimateEngine.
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
        """Run ecology classification on the simulation grid.

        Steps:
            1. Load simulation grid from geological derived data.
            2. Verify climate fields (temperature_C, precipitation_mm) exist.
            3. Resolve planet + PAR ratio from stellar forcing.
            4. Per cell: biome / NPP / domesticable tags + soil order/fertility.
            5. Partition land cells into biogeographic realms → provinces.
            6. Write ecology_summary.yaml and update the mesh file.

        Returns
        -------
        EngineResult
        """
        warnings: list[str] = []

        self.report_step("read_ecology")
        planet, pwarnings = load_planet_for_engine(self)
        warnings.extend(pwarnings)
        planet_id = planet.id if planet is not None else None
        from dreamulator.map.export import save_surface_grid
        from dreamulator.map.layout import PlanetLayout

        try:
            mesh, name, provenance, geological_lakes = load_environment(self, planet_id)
        except (ValueError, OSError, KeyError) as error:
            return EngineResult(
                engine_name=self.name, success=False, warnings=[*warnings, str(error)]
            )

        # ---- 2. Verify climate data present ----
        n_cells = mesh.num_cells
        cells_with_temp = np.count_nonzero(~np.isnan(cell_column(mesh.cells, "temperature_C")))
        cells_with_precip = np.count_nonzero(~np.isnan(cell_column(mesh.cells, "precipitation_mm")))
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
        set_cell_column(
            mesh.cells, "biogeographic_province", np.asarray(province_ids, dtype=object)
        )

        # ---- 6. Write the combined mesh only to the active build scope ----
        self.report_step("save_ecology")
        layout = PlanetLayout.for_planet(self.maps_output_dir / name, name)
        summary = _build_ecology_summary(
            mesh, biome_counts, planet_id, planet.name if planet else None, province_meta
        )
        if geological_lakes is not None:
            set_cell_column(mesh.cells, "is_lake", geological_lakes)
        save_surface_grid(layout.path("mesh_combined", for_write=True), mesh)

        # ---- 7. Write summary YAML ----
        summary.update(provenance)
        import yaml

        # Write to this build's layer output (root or branch scope), matching
        # the declared output file and the pipeline's dirty check.
        yaml_path = self.output_path("ecology_summary.yaml")
        yaml_path.parent.mkdir(parents=True, exist_ok=True)
        yaml_path.write_text(
            yaml.dump(summary, allow_unicode=True, default_flow_style=False, sort_keys=False),
            encoding="utf-8",
        )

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


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _planet_dir(path: Path) -> Path:
    return path.parent.parent if path.parent.name == "mesh" else path.parent


def load_environment(
    engine: BaseEngine, planet_id: str | None
) -> tuple[CVTMesh | CubeSurfaceGrid, str, dict[str, str], np.ndarray | None]:
    """Resolve the active planet and verify native columns for both downstream engines."""
    from dreamulator.map.export import load_surface_grid
    from dreamulator.map.models import CubeSurfaceGrid

    source = _environment_source(engine, planet_id)
    mesh = load_surface_grid(source)
    # The pre-climate closed-basin mask belongs to the fixed geological
    # baseline. Use the routed lakes in memory only, for this downstream pass.
    geological_lakes = (
        cell_column(mesh.cells, "is_lake", bool).copy()
        if isinstance(mesh, CubeSurfaceGrid)
        else None
    )
    provenance = (
        _verify_native_climate(engine, mesh, source) if isinstance(mesh, CubeSurfaceGrid) else {}
    )
    return mesh, _planet_dir(source).name, provenance, geological_lakes


def _environment_source(engine: BaseEngine, planet_id: str | None) -> Path:
    """Resolve branch precedence before selecting exactly one planet."""
    from dreamulator.engine.climate import geological_mesh_candidates

    candidates, _ = geological_mesh_candidates(
        engine.layer_derived_dirs,
        engine.layer_input_dirs,
        engine.maps_output_dir,
        planet_id=planet_id,
        world_dir=engine.world_dir,
    )
    if not planet_id and len({_planet_dir(path).name for path in candidates}) > 1:
        raise ValueError("Ambiguous simulation grid: select a planet in planets.yaml")
    for path in candidates:
        if not planet_id or _planet_dir(path).name == planet_id:
            return path
    raise FileNotFoundError(f"No simulation grid found for {planet_id or 'ecology'}")


def _verify_native_climate(
    engine: BaseEngine, mesh: CubeSurfaceGrid, source: Path
) -> dict[str, str]:
    """Reject stale climate columns even when both builds have identical dimensions."""
    import hashlib

    from dreamulator.map.export import load_climate_monthly
    from dreamulator.map.layout import PlanetLayout
    from dreamulator.map.truth_sampling import truth_mesh_sha256

    planet = _planet_dir(source)
    layout = PlanetLayout.for_planet(planet)
    # An ecology-only branch materializes a local mesh, but inherits both climate
    # products. Never combine a partial local pair with a parent's other file.
    path = layout.read_path("climate_monthly_msgpack")
    scientific = layout.read_path("climate_monthly_npz")
    if (
        path is None
        and scientific is None
        and planet.parent == engine.maps_output_dir
        and planet.parent != engine.world_dir / "maps"
        and not (planet / "climate").exists()
    ):
        for directory in engine.resolver.map_directories(engine.maps_output_dir)[1:]:
            planet = directory / planet.name
            if (planet / "climate").exists():
                break
        layout = PlanetLayout.for_planet(planet)
        path = layout.read_path("climate_monthly_msgpack")
        scientific = layout.read_path("climate_monthly_npz")
    if path is None or scientific is None:
        raise ValueError(
            "Native simulation grid requires scientific monthly climate. Rebuild climate first."
        )
    t, p = load_climate_monthly(planet, grid=mesh)
    if not np.isfinite(t).all() or not np.isfinite(p).all() or (p < 0).any():
        raise ValueError("Invalid monthly climate values for ecology")
    # Match the fast core's float32 reductions before comparing to the saved annual fields.
    for column, annual in (
        ("temperature_C", t.astype(np.float32).mean(axis=1)),
        ("precipitation_mm", p.astype(np.float32).sum(axis=1)),
    ):
        if not np.array_equal(annual, cell_column(mesh.cells, column)):
            raise ValueError(f"Stale annual climate field {column}. Rebuild climate first.")
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    provenance = {
        "grid_id": mesh.grid_id,
        "grid_terrain_sha256": truth_mesh_sha256(mesh),
        "source_monthly_sha256": digest,
    }
    manifest = layout.read_path("truth_json")
    if manifest is not None:
        import json

        terrain = json.loads(manifest.read_bytes())
        if "cube" in terrain or terrain.get("retained_path"):
            from dreamulator.map.published_terrain import pyramid_root
            from dreamulator.map.terrain_pyramid import TerrainPyramid

            revision = (pyramid_root(planet) / "current").read_text(encoding="utf-8").strip()
            bodies, _ = TerrainPyramid.siting_columns(planet, revision)
            lakes = _lake_cells(bodies, mesh.face_size)
            set_cell_column(mesh.cells, "is_lake", lakes)
            provenance["hydrology_revision"] = revision
    return provenance


def _lake_cells(bodies: np.ndarray, size: int) -> np.ndarray:
    """Use the terrain remapper's majority convention for inland standing water.

    The ocean mask remains geological. River reaches are lines, not submerged
    pixels, and settlement points still use the full resolution bodies.
    """
    from dreamulator.map.cube_grid import area_fraction
    from dreamulator.map.truth_sampling import _cube_overlaps
    from dreamulator.map.world_hydrology import OCEAN

    if bodies.ndim != 3 or bodies.shape != (6, bodies.shape[1], bodies.shape[1]):
        raise ValueError("Expected six registered hydrology faces")
    result = np.empty((6, size, size), dtype=bool)
    for strip in _cube_overlaps(bodies.shape[1], size):
        area = strip.reduce(strip.weight)
        for face in range(6):
            ids = bodies[face][strip.pixels]
            wet = strip.reduce(strip.weight * ((ids < 0) & (ids != OCEAN)))
            result[face, strip.rows] = area_fraction(wet, area) >= 0.5
    return result.ravel()


def _build_ecology_summary(
    mesh: SurfaceGrid,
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
    lakes = cell_column(mesh.cells, "is_lake", bool)
    land = is_land_arr & ~lakes
    ocean = ~is_land_arr & ~lakes
    npp = cell_column(mesh.cells, "npp_gc_m2_yr")
    valid_land = land & np.isfinite(npp)
    land_npp = npp[valid_land]
    areas = cell_column(mesh.cells, "area_km2")[valid_land]
    weighted_mean = (
        float(np.average(land_npp, weights=areas))
        if areas.size and np.isfinite(areas).all() and (areas > 0).all()
        else None
    )
    ocean_npp = npp[ocean & np.isfinite(npp)]

    def counts(key: str) -> dict[str, int]:
        return dict(Counter(v for v in cell_column(mesh.cells, key, object)[land] if v is not None))

    soil_orders = counts("soil_type")
    tags = cell_column(mesh.cells, "domesticable_tags", object)[land]
    realms = {p["realm"] for p in province_meta.values()}

    return {
        "planet": {
            "id": planet_id or "unknown",
            "name": planet_name or "unknown",
        },
        "n_cells": n_cells,
        "n_land": int(land.sum()),
        "n_ocean": int(ocean.sum()),
        "n_lake": int(lakes.sum()),
        "biome_counts": biome_counts,
        "npp_gc_m2_yr": {
            "land": {
                "area_weighted_mean": weighted_mean,
                "mean": float(land_npp.mean()) if land_npp.size else None,
                "min": float(land_npp.min()) if land_npp.size else None,
                "max": float(land_npp.max()) if land_npp.size else None,
            },
            "ocean": {
                "mean": float(ocean_npp.mean()) if ocean_npp.size else None,
            },
        },
        "soil": {
            "orders": soil_orders,
            "unclassified_land_cells": int(land.sum()) - sum(soil_orders.values()),
            "fertility": counts("soil_fertility"),
        },
        "biogeography": {
            "n_realms": len(realms),
            "n_provinces": len(province_meta),
        },
        "domesticable_highlights": {
            "high_large_herbivores": sum(1 for row in tags if "large_herbivores_high" in row),
            "high_staple_crops": sum(1 for row in tags if "staple_crops_high" in row),
            "high_draft_animals": sum(1 for row in tags if "draft_animals_high" in row),
        },
    }
