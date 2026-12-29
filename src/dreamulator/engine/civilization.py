"""Civilization engine — habitability & agriculture derived layers + sky culture.

Reads the CVT mesh with climate data (temperature, precipitation, distance-to-coast)
already populated by the ClimateEngine, and computes per-cell civilization inputs:

    - ``habitable_coast`` (宜居海岸) — settleable coastal land.
    - ``agricultural_core`` (农业核心区) — farmable land (Köppen C/D tree-line).

This is the first derived engine of the civilization layer: a thin bridge between
climate/ecology and the Phase 3C semi-structured civilisation model.  It is NOT
the 3C event-sourcing/state-machine engine — it only produces the two per-cell
land-suitability layers that ``civilizations.yaml`` anchors on (roadmap §七
"文明宜居/农业图层").  See ``docs/design/proposals/civilization/civilization-layer.md`` for 3C.

The engine also carries the sky-culture hook (the civilization consumer designed
into ``models/sky_background.py``): the optional authored input
``sky_culture.yaml`` names and connects background objects strictly by their
astronomy-layer ids, is validated against the derived sky catalogue at build
time (unknown references fail the build), and is always re-emitted as a derived
file so consumers can fetch it unconditionally.

Output files (written to ``layers/civilization/derived/``):
    - habitability_summary.yaml — per-cell habitable/agricultural counts + overlap
    - civilization_seed_candidates.yaml — derived seed-candidate regions (ranked
      by carrying capacity, features inherited from climate/ecology/geography)
    - settlements.json, roads.json, shipping.json and districts.json — settlement and network layers
    - sky_culture.yaml — validated star lore (cultures → asterisms → id edges)
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
from typing import TYPE_CHECKING, Any

import numpy as np
import yaml
from pydantic import ValidationError

from dreamulator.engine.base import BaseEngine, EngineResult
from dreamulator.engine.habitability import (
    agriculture_score,
    classify_agricultural_core,
    classify_habitable_coast,
    habitability_score,
)
from dreamulator.engine.physical_inputs import load_planet_for_engine
from dreamulator.engine.seed_discovery import discover_seed_candidates_with_regions
from dreamulator.engine.settlement_allocation import (
    build_settlement_document,
    validate_settlement_document,
)
from dreamulator.engine.sky_background import derive_sky_background
from dreamulator.engine.sky_culture import (
    collect_reference_ids,
    derive_sky_culture,
    validate_cultures,
)
from dreamulator.io.loader import load_yaml_model
from dreamulator.map.grid_columns import cell_column, neighbor_reader
from dreamulator.map.manager import MapManager
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.water_bodies import resolve_land_mask
from dreamulator.models.layers import Layer
from dreamulator.models.settlement import SettlementConfig, SettlementOverridesDocument
from dreamulator.models.sky_background import SkyBackgroundDerived, SkyBackgroundInput
from dreamulator.models.sky_culture import SkyCultureInput

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.models import CVTMesh
    from dreamulator.models.sky_culture import SkyCultureDerived

logger = logging.getLogger(__name__)


def _compute_near_freshwater(mesh: CVTMesh, is_land: np.ndarray, is_lake: np.ndarray) -> np.ndarray:
    """Per-cell flag: land cell adjacent to at least one lake cell.

    The freshwater bonus covers lakes of any ``water_class`` — a small lake
    (``water_class == "land"``) produces no coastline (the climate BFS uses
    the land mask), so without this flag its shore would get no water-access
    signal at all; a large inland sea (``water_class == "ocean"``) already
    reads as coastal, and the bonus simply adds the freshwater signal on top.
    """
    ids = cell_column(mesh.cells, "id", int).tolist()
    id_to_index = {cell_id: index for index, cell_id in enumerate(ids)}
    near = np.zeros(mesh.num_cells, dtype=bool)
    neighbors = neighbor_reader(mesh.cells)
    for index in np.flatnonzero(is_lake):
        for neighbor in neighbors(int(index)):
            position = id_to_index.get(neighbor)
            if position is not None and is_land[position] and not is_lake[position]:
                near[position] = True
    return near


class CivilizationEngine(BaseEngine):
    """Compute the two habitability/agriculture derived layers per cell.

    Requires climate data (temperature, precipitation, hottest-month temperature,
    distance-to-coast) already computed on the CVT mesh by the ClimateEngine, and
    runs after the EcologyEngine so its fields are also present downstream.
    """

    name = "civilization"
    layer = Layer.CIVILIZATION
    progress_steps = (
        "sky_culture",
        "read_habitability",
        "habitability",
        "settlement_seeds",
        "settlements",
        "save_civilization",
    )
    requires = ["ecology", "climate", "geological"]
    input_files: list[str] = []
    optional_input_files: list[str] = [
        "sky_culture.yaml",
        "climate_summary.yaml",
        "settlement_config.yaml",
        "settlement_overrides.yaml",
    ]
    output_files = [
        "habitability_summary.yaml",
        "civilization_seed_candidates.yaml",
        "settlements.json",
        "roads.json",
        "districts.json",
        "shipping.json",
        "sky_culture.yaml",
    ]

    def _load_sky_catalogue(self) -> SkyBackgroundDerived | None:
        """The astronomy layer's sky catalogue, for sky-culture id validation.

        ``find_input`` resolves derived-first, so a built world yields the
        derived file directly; on a fresh checkout it falls back to the
        authored input, which is derived here on the spot (the same two
        code paths the astronomy engine itself runs).
        """
        path = self.find_input("sky_background.yaml")
        if path is None:
            return None
        try:
            return load_yaml_model(path, SkyBackgroundDerived)
        except ValidationError:
            pass  # not the derived shape — find_input fell back to the input
        return derive_sky_background(load_yaml_model(path, SkyBackgroundInput))

    def _prepare_sky_culture(self) -> tuple[SkyCultureDerived, list[str], list[str]]:
        """Load and validate the authored sky culture (no IO beyond reads).

        Returns (derived, warnings, errors).  Errors are build-fatal (the
        author must fix the offending ids) and are reported in one batch; the
        only warning case is a culture with references that could not be
        validated because no sky catalogue exists anywhere in the layer chain.
        The caller writes the derived file on the success path only — a failed
        build never publishes derived data.
        """
        warnings: list[str] = []
        errors: list[str] = []
        source = SkyCultureInput()
        input_path = self.find_input("sky_culture.yaml")
        if input_path is not None:
            source = load_yaml_model(input_path, SkyCultureInput)
            if source.cultures:
                catalogue = self._load_sky_catalogue()
                if catalogue is None:
                    warnings.append(
                        "sky_culture.yaml: no sky_background catalogue found — "
                        "id references were NOT validated"
                    )
                else:
                    errors.extend(
                        validate_cultures(source.cultures, collect_reference_ids(catalogue))
                    )
        return derive_sky_culture(source), warnings, errors

    def _record_source_path(self, path: Path) -> str:
        """World-relative authored input path for provenance records."""
        try:
            return path.resolve().relative_to(self.world_dir.resolve()).as_posix()
        except ValueError:
            return path.name

    @staticmethod
    def _file_sha256(path: Path) -> str:
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()

    def _load_settlement_inputs(
        self,
    ) -> tuple[
        SettlementConfig,
        str,
        str | None,
        SettlementOverridesDocument | None,
        str | None,
        str | None,
        list[str],
    ]:
        """Load optional settlement config and overrides with explicit provenance."""
        errors: list[str] = []
        config = SettlementConfig()
        config_source = "default"
        config_sha: str | None = None
        overrides: SettlementOverridesDocument | None = None
        overrides_source: str | None = None
        overrides_sha: str | None = None

        config_path = self.find_input("settlement_config.yaml")
        if config_path is not None:
            try:
                raw_config = yaml.safe_load(config_path.read_text(encoding="utf-8"))
                if raw_config is None:
                    raw_config = {}
                if not isinstance(raw_config, dict):
                    raise ValueError("top level must be a mapping")
                config = SettlementConfig.model_validate(raw_config)
            except (OSError, yaml.YAMLError, ValidationError, ValueError) as exc:
                errors.append(f"settlement_config.yaml: {exc}")
            else:
                config_source = self._record_source_path(config_path)
                config_sha = self._file_sha256(config_path)

        overrides_path = self.find_input("settlement_overrides.yaml")
        if overrides_path is not None:
            try:
                raw_overrides = yaml.safe_load(overrides_path.read_text(encoding="utf-8"))
                if raw_overrides is None:
                    raw_overrides = {}
                if not isinstance(raw_overrides, dict):
                    raise ValueError("top level must be a mapping")
                overrides = SettlementOverridesDocument.model_validate(raw_overrides)
            except (OSError, yaml.YAMLError, ValidationError, ValueError) as exc:
                errors.append(f"settlement_overrides.yaml: {exc}")
            else:
                overrides_source = self._record_source_path(overrides_path)
                overrides_sha = self._file_sha256(overrides_path)

        return (
            config,
            config_source,
            config_sha,
            overrides,
            overrides_source,
            overrides_sha,
            errors,
        )

    def run(
        self, parameters: dict[str, object] | None = None, *, force: bool = False
    ) -> EngineResult:  # noqa: ARG002
        """Run habitability/agriculture classification on the CVT mesh.

        Steps:
            1. Load CVT mesh from geological derived data.
            2. Verify climate fields (temperature_C, precipitation_mm,
               temperature_hottest_month_C, distance_to_coast_km) exist.
            3. Resolve planet id/name for the summary.
            4. Per cell: habitable_coast / agricultural_core booleans.
            5. Write fields back to the mesh file + habitability_summary.yaml.

        Returns
        -------
        EngineResult
        """
        warnings: list[str] = []

        self.report_step("sky_culture")
        # ---- 0. Sky culture (mesh-independent; bad id references fail fast) ----
        culture_derived, culture_warnings, culture_errors = self._prepare_sky_culture()
        warnings.extend(culture_warnings)
        if culture_errors:
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=warnings + culture_errors,
            )

        # ---- 1. Load CVT mesh ----
        self.report_step("read_habitability")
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
        cells_with_temp = np.count_nonzero(~np.isnan(cell_column(mesh.cells, "temperature_C")))
        cells_with_precip = np.count_nonzero(~np.isnan(cell_column(mesh.cells, "precipitation_mm")))
        cells_with_t_hot = np.count_nonzero(
            ~np.isnan(cell_column(mesh.cells, "temperature_hottest_month_C"))
        )
        cells_with_dist = np.count_nonzero(
            ~np.isnan(cell_column(mesh.cells, "distance_to_coast_km"))
        )
        if not (cells_with_temp and cells_with_precip and cells_with_t_hot and cells_with_dist):
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=warnings
                + [
                    f"Climate data incomplete: T={cells_with_temp}, P={cells_with_precip}, "
                    f"t_hot={cells_with_t_hot}, dist_to_coast={cells_with_dist} / {n_cells}. "
                    "Run the climate engine first.",
                ],
            )

        # ---- 3. Resolve planet + config (sub-planet longitude drives the zone) ----
        planet, pwarnings = load_planet_for_engine(self)
        warnings.extend(pwarnings)
        planet_id = planet.id if planet is not None else None
        planet_name = planet.name if planet is not None else None

        terrain_config_path = self.find_input("terrain_config.yaml")
        config = (
            TerrainPipelineConfig.from_yaml(terrain_config_path)
            if terrain_config_path is not None
            else TerrainPipelineConfig()
        )
        sub_planet_longitude_deg = config.sub_planet_longitude_deg

        self.report_step("habitability", 0, n_cells)
        # ---- 4. Classify every cell ----
        counts: dict[str, int] = {
            "habitable_coast": 0,
            "agricultural_core": 0,
            "overlap": 0,
            "habitable_not_agricultural": 0,
            "agricultural_not_habitable": 0,
            "neither": 0,
        }
        n_land = 0
        # Authoritative land/ocean split (water_class, connectivity fallback)
        # — never a bare elevation sign.  Lake cells are water surface: no
        # settlement, no agriculture (their shores get the freshwater bonus
        # below, but the lake cell itself is uninhabitable).
        is_land_arr = resolve_land_mask(mesh.cells)
        is_lake_arr = cell_column(mesh.cells, "is_lake", bool)
        near_freshwater = _compute_near_freshwater(mesh, is_land_arr, is_lake_arr)
        for i, cell in enumerate(mesh.cells):
            if self.on_step and i and i % 1024 == 0:
                self.report_step("habitability", i, n_cells)
            is_ocean = not is_land_arr[i] or is_lake_arr[i]
            if not is_ocean:
                n_land += 1

            habitable = classify_habitable_coast(
                temperature_c=cell.temperature_C,
                precipitation_mm=cell.precipitation_mm,
                distance_to_coast_km=cell.distance_to_coast_km,
                is_ocean=is_ocean,
            )
            agricultural = classify_agricultural_core(
                temperature_hottest_month_c=cell.temperature_hottest_month_C,
                is_ocean=is_ocean,
            )
            cell.habitable_coast = habitable
            cell.agricultural_core = agricultural
            cell.habitability_score = habitability_score(
                temperature_c=cell.temperature_C,
                precipitation_mm=cell.precipitation_mm,
                is_ocean=is_ocean,
                near_freshwater=near_freshwater[i],
            )
            cell.agriculture_score = agriculture_score(
                temperature_hottest_month_c=cell.temperature_hottest_month_C,
                precipitation_mm=cell.precipitation_mm,
                soil_fertility=cell.soil_fertility,
                is_ocean=is_ocean,
            )

            if is_ocean:
                continue  # summary counts cover land cells only
            if habitable and agricultural:
                counts["overlap"] += 1
                counts["habitable_coast"] += 1
                counts["agricultural_core"] += 1
            elif habitable:
                counts["habitable_coast"] += 1
                counts["habitable_not_agricultural"] += 1
            elif agricultural:
                counts["agricultural_core"] += 1
                counts["agricultural_not_habitable"] += 1
            else:
                counts["neither"] += 1

        # ---- 4.5 Discover seed candidate regions (derived, deterministic) ----
        self.report_step("habitability", n_cells, n_cells)
        self.report_step("settlement_seeds")
        candidates, cradle_regions = discover_seed_candidates_with_regions(
            mesh, sub_planet_longitude_deg=sub_planet_longitude_deg
        )

        # ---- 4.6 Settlements and shared transport geography ----
        self.report_step("settlements")
        (
            settlement_config,
            config_source,
            config_sha,
            settlement_overrides,
            overrides_source,
            overrides_sha,
            settlement_input_errors,
        ) = self._load_settlement_inputs()
        if settlement_input_errors:
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=warnings + settlement_input_errors,
            )
        products: dict[str, Any] = {}
        scope = self.maps_output_dir.parent
        branch = scope.name if scope.parent == self.world_dir / "branches" else None
        try:
            settlement_doc = build_settlement_document(
                mesh,
                planet_id or "unknown",
                planet_name or "unknown",
                seed=self.seed,
                config=settlement_config,
                overrides=settlement_overrides,
                config_source=config_source,
                config_sha256=config_sha,
                overrides_source=overrides_source,
                overrides_sha256=overrides_sha,
                sub_planet_longitude_deg=sub_planet_longitude_deg,
                cradle_regions=cradle_regions,
                maps=MapManager(self.world_dir, branch),
                products=products,
                network_dir=self.output_path("settlements.json").parent,
            )
        except ValueError as exc:
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=warnings + [f"settlements: {exc}"],
            )
        settlement_errors = validate_settlement_document(settlement_doc, mesh, settlement_config)
        if settlement_errors:
            return EngineResult(
                engine_name=self.name,
                success=False,
                warnings=warnings + [f"settlements: {item}" for item in settlement_errors],
            )
        settlement_path = self.output_path("settlements.json")
        settlement_path.parent.mkdir(parents=True, exist_ok=True)
        settlement_payload = settlement_doc.model_dump_json(by_alias=True) + "\n"
        staging_path = settlement_path.with_name(f".{settlement_path.name}.tmp")
        staging_path.write_text(settlement_payload, encoding="utf-8")
        # Publish the manifest last. Readers reject layers with another key.
        for kind in ("roads", "districts", "shipping"):
            path = self.output_path(f"{kind}.json")
            stage = path.with_suffix(".json.tmp")
            content = json.dumps(products.get(kind), separators=(",", ":"), allow_nan=False)
            stage.write_text(content, encoding="utf8")
            os.replace(stage, path)
        os.replace(staging_path, settlement_path)

        # ---- 5. Write habitability data back to the source mesh ----
        self.report_step("save_civilization")
        _write_mesh_with_habitability(mesh, self.maps_output_dir, planet_id)

        # ---- 6. Write summary + seed-candidate YAML ----
        summary = _build_habitability_summary(mesh, counts, n_land, planet_id, planet_name)
        candidates_doc = _build_seed_candidates_doc(candidates, planet_id, planet_name)

        yaml_path = self.output_path("habitability_summary.yaml")
        yaml_path.parent.mkdir(parents=True, exist_ok=True)
        yaml_path.write_text(
            yaml.dump(summary, allow_unicode=True, default_flow_style=False, sort_keys=False),
            encoding="utf-8",
        )

        candidates_path = self.output_path("civilization_seed_candidates.yaml")
        candidates_path.write_text(
            yaml.dump(
                candidates_doc, allow_unicode=True, default_flow_style=False, sort_keys=False
            ),
            encoding="utf-8",
        )

        culture_path = self.output_path("sky_culture.yaml")
        culture_path.write_text(
            yaml.dump(
                culture_derived.model_dump(mode="json"),
                allow_unicode=True,
                default_flow_style=False,
                sort_keys=False,
                # Never fold long strings: fold points re-parse as spaces, which
                # corrupts CJK prose (the input file's single-line rule).
                width=4096,
            ),
            encoding="utf-8",
        )

        return EngineResult(
            engine_name=self.name,
            success=True,
            warnings=warnings,
            output_files=[
                str(yaml_path),
                str(candidates_path),
                str(settlement_path),
                str(self.output_path("roads.json")),
                str(self.output_path("districts.json")),
                str(self.output_path("shipping.json")),
                str(culture_path),
            ],
            metadata={
                "n_cells": n_cells,
                "n_land": n_land,
                "habitability_counts": counts,
                "n_seed_candidates": len(candidates),
                "n_settlements": settlement_doc.summary.n_settlements,
                "settlement_population": settlement_doc.summary.total_population,
            },
        )


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _write_mesh_with_habitability(
    mesh: CVTMesh, maps_output_dir: Path, planet_id: str | None
) -> None:
    """Write the habitability-populated mesh back to the canonical mesh file.

    Overwrites the existing mesh file in place (matching the climate and ecology
    engines) so the frontend and downstream engines see the new fields.
    """
    from ..map.export import iter_mesh_files, save_cvt_mesh
    from ..map.layout import PlanetLayout, planet_root_for

    if planet_id is not None:
        layout = PlanetLayout.for_planet(maps_output_dir / planet_id, planet_id)
        target = layout.path("mesh_combined", for_write=True)
        legacy = layout.root / "cvt_mesh.json"
        if target.exists() or legacy.exists():
            save_cvt_mesh(target, mesh)  # also removes the legacy twin
            logger.info("Updated mesh with habitability data: %s", target)
            return

    for mesh_path in iter_mesh_files(maps_output_dir):
        layout = PlanetLayout.for_planet(planet_root_for(mesh_path))
        save_cvt_mesh(layout.path("mesh_combined", for_write=True), mesh)
        logger.info("Updated mesh with habitability data: %s", layout.path("mesh_combined"))


def _load_cvt_mesh(engine: CivilizationEngine) -> tuple[CVTMesh | None, list[str]]:
    """Load the CVT mesh, reusing the same logic as the climate engine."""
    from dreamulator.engine.climate import _load_cvt_mesh_from_geological

    mesh, _source, warnings = _load_cvt_mesh_from_geological(
        engine.layer_derived_dirs,
        engine.layer_input_dirs,
        maps_dir=engine.maps_output_dir,
        world_dir=engine.world_dir,
    )
    return mesh, warnings


def _build_habitability_summary(
    mesh: CVTMesh,
    counts: dict[str, int],
    n_land: int,
    planet_id: str | None,
    planet_name: str | None,
) -> dict[str, object]:
    """Build a YAML-safe summary of the habitability/agriculture layers."""

    def land_frac(count: int) -> float | None:
        return round(count / n_land, 4) if n_land else None

    return {
        "planet": {
            "id": planet_id or "unknown",
            "name": planet_name or "unknown",
        },
        "n_cells": mesh.num_cells,
        "n_land": n_land,
        "habitable_coast": {
            "n_cells": counts["habitable_coast"],
            "land_fraction": land_frac(counts["habitable_coast"]),
        },
        "agricultural_core": {
            "n_cells": counts["agricultural_core"],
            "land_fraction": land_frac(counts["agricultural_core"]),
        },
        "overlap": {
            "n_cells": counts["overlap"],
            "land_fraction": land_frac(counts["overlap"]),
            "note": "habitable AND agricultural — coastal civilisation 'cradle'",
        },
        "habitable_not_agricultural": {
            "n_cells": counts["habitable_not_agricultural"],
            "land_fraction": land_frac(counts["habitable_not_agricultural"]),
            "note": "cool-wet oceanic ET (Faroese/Inuit-type) — settleable, not farmable",
        },
        "agricultural_not_habitable": {
            "n_cells": counts["agricultural_not_habitable"],
            "land_fraction": land_frac(counts["agricultural_not_habitable"]),
            "note": "inland warm land — farmable but outside the coastal threshold",
        },
        "neither": {
            "n_cells": counts["neither"],
            "land_fraction": land_frac(counts["neither"]),
        },
    }


def _build_seed_candidates_doc(
    candidates: list[dict[str, object]],
    planet_id: str | None,
    planet_name: str | None,
) -> dict[str, object]:
    """Build the YAML-safe seed-candidate document."""
    return {
        "planet": {
            "id": planet_id or "unknown",
            "name": planet_name or "unknown",
        },
        "n_candidates": len(candidates),
        "candidates": candidates,
    }
