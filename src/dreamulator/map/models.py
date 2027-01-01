"""Map data models — metadata, Voronoi cells, tectonic plates, map layers."""

from __future__ import annotations

import math
from datetime import datetime
from enum import StrEnum
from typing import Any, Literal

import numpy as np
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    InstanceOf,
    TypeAdapter,
    field_serializer,
    model_validator,
)

from dreamulator.result_contract import TERRAIN_AUTHORITIES, result_metadata

from .grid_columns import CellColumns, GridColumns, IndexRows
from .mesh_columns import MeshColumns, SharedAdjacency

# ---------------------------------------------------------------------------
# JSON safety
# ---------------------------------------------------------------------------


def sanitize_nonfinite(value: Any) -> Any:
    """Recursively replace non-finite floats (NaN / ±Inf) with None.

    JSON has no representation for NaN/Infinity; Python's :mod:`json` emits them
    as the non-standard literals ``NaN``/``Infinity``, which a browser's
    ``JSON.parse`` rejects — silently breaking every client that reads the file.
    The concrete trigger: a mesh with no plate boundaries (e.g. an imported
    real-Earth elevation) gets ``distance_to_boundary_km = inf`` for *every*
    cell, which made ``cvt_mesh.json`` unparseable in the browser and took down
    the whole map view (Köppen / coastlines / highlights all depend on it).
    Sanitising at the serialization boundary guarantees strict-JSON output.
    """
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {k: sanitize_nonfinite(v) for k, v in value.items()}
    if isinstance(value, list):
        return [sanitize_nonfinite(v) for v in value]
    return value


# ---------------------------------------------------------------------------
# Projection & metadata
# ---------------------------------------------------------------------------


class MapProjection(StrEnum):
    """Supported map projections."""

    EQUIRECTANGULAR = "equirectangular"


class Terrain720m(StrEnum):
    """Generator used only when creating a new native intermediate surface."""

    VALLEYS = "valleys"
    SPLINE = "spline"


DEFAULT_TERRAIN_720M = Terrain720m.VALLEYS


class ValleyRecipe(StrEnum):
    HEADWARD = "headward-v1"
    GRADED = "graded-v1"
    SELECTIVE = "selective-v1"


DEFAULT_VALLEY_RECIPE = ValleyRecipe.SELECTIVE


class WaterMode(StrEnum):
    SIMPLE = "simple"
    STRICT = "strict"
    DISPLAY = "display"


DEFAULT_CUBE_WATER = WaterMode.SIMPLE


class FineTerrain(StrEnum):
    SPLINE = "spline"
    TD = "td"


class ElevationMapping(BaseModel):
    """How an imported image's values become metres: the import contract.

    Decoded values ``v`` are fractions of the image's full scale (grey level / 255 for 8-bit,
    / 65535 for 16-bit).  Three modes:

    - ``range``: the image carries the sea floor; metres = ``min_m`` + v · (``max_m`` − ``min_m``),
      land where metres > ``sea_level_m``.  This is the convention of the map's own
      ``elevation.png`` (normalised PNG plus ``map.yaml`` min/max), so a map's export comes back
      unchanged.
    - ``threshold``: a land-only map; v ≤ ``sea_level`` is sea and land rises from 0 m at the
      threshold to ``max_m`` at full scale along ``curve`` (``linear``, or ``gamma`` with
      exponent ``gamma``).  The image has no depth, so every sea cell is set to ``seafloor_m``
      and the result is marked as carrying an assumed sea floor.
    - ``metres``: a float TIFF whose values already are metres; land where > ``sea_level_m``.
    """

    model_config = ConfigDict(allow_inf_nan=False)

    mode: Literal["range", "threshold", "metres"] = "range"
    min_m: float = Field(default=-11_000.0, description="range: metres at value 0")
    max_m: float = Field(default=9_000.0, description="range/threshold: metres at full scale")
    sea_level: float = Field(
        default=0.0, ge=0.0, lt=1.0, description="threshold: sea at or below this fraction"
    )
    sea_level_m: float = Field(default=0.0, description="range/metres: land above this height")
    curve: Literal["linear", "gamma"] = "linear"
    gamma: float = Field(default=1.0, gt=0.0, description="threshold: exponent of the curve")
    seafloor_m: float = Field(
        default=-3800.0,
        lt=0.0,
        description="threshold: depth given to every sea cell (an assumption: the image has none)",
    )

    @model_validator(mode="after")
    def validate_scale(self) -> ElevationMapping:
        if self.mode == "range" and self.max_m <= self.min_m:
            raise ValueError("range mapping needs max_m > min_m")
        if self.mode == "threshold" and self.max_m <= 0.0:
            raise ValueError("threshold mapping needs max_m > 0")
        return self


class ElevationImportProvenance(BaseModel):
    """Provenance of an externally imported elevation heightmap.

    Recorded in map.yaml by the import-elevation endpoint so an imported
    (authored / real-world) raster is distinguishable from pipeline-generated
    terrain — imported maps carry no plate/tectonic data.
    """

    source_format: str = Field(description="png-16bit / tiff-uint16 / tiff-float32 / jpeg-8bit")
    source_filename: str = ""
    source_resolution: list[int] = Field(default_factory=list)
    output_resolution: list[int] = Field(default_factory=list)
    was_resampled: bool = False
    range_normalized: list[float] = Field(default_factory=list)
    mapping: ElevationMapping | None = None
    range_m: list[float] = Field(default_factory=list)
    land_fraction: float | None = None
    seafloor_assumed: bool = False
    level_step_m: dict[str, float] | None = None
    notes: str | None = None
    imported_at: datetime = Field(default_factory=datetime.now)


class ElevationImportSource(BaseModel):
    """Retained image and its decoding contract, stored in geological input."""

    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    provenance: ElevationImportProvenance

    @model_validator(mode="after")
    def validate_contract(self) -> ElevationImportSource:
        if self.provenance.mapping is None:
            raise ValueError("retained elevation source needs an explicit mapping")
        size = self.provenance.output_resolution
        if len(size) != 2 or min(size) <= 0:
            raise ValueError("retained elevation source needs a positive [width, height]")
        return self

    @property
    def relative_path(self) -> str:
        return f"elevation_sources/{self.sha256}.bin"


class SimulationGridMetadata(BaseModel):
    """Addressing used by climate products in the simulation grid."""

    id: str
    face_size: int = Field(ge=2, strict=True)
    num_cells: int = Field(gt=0, strict=True)

    @model_validator(mode="after")
    def check_geometry(self) -> SimulationGridMetadata:
        from .cube_grid import SIMULATION_GRID

        if (
            self.id != f"{SIMULATION_GRID}:{self.face_size}"
            or self.num_cells != 6 * self.face_size**2
        ):
            raise ValueError("Simulation grid identity does not match its dimensions")
        return self


class TerrainProduct(BaseModel):
    """The actual elevation source, independent of the requested simulation preset."""

    source: Literal["material", "cortial2019", "heightmap", "observation"]
    authority: Literal["cube", "simulation", "raster", "retained"]
    face_pixels: int | None = Field(
        default=None, gt=0, strict=True, exclude_if=lambda value: value is None
    )
    cube_sha256: str | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$", exclude_if=lambda value: value is None
    )

    @model_validator(mode="after")
    def check_authority(self) -> TerrainProduct:
        native = self.authority == "cube"
        if native != (self.face_pixels is not None) or native != (self.cube_sha256 is not None):
            raise ValueError("Native terrain requires both face size and pixel digest")
        if self.authority not in TERRAIN_AUTHORITIES[self.source]:
            raise ValueError("Inconsistent terrain source and authority")
        return self


class MapMetadata(BaseModel):
    """Map metadata — stored in maps/<planet_id>/map.yaml."""

    planet_id: str = Field(description="Planet identifier (matches Planet.id)")
    projection: MapProjection = Field(
        default=MapProjection.EQUIRECTANGULAR,
        description="Map projection type",
    )
    width: int = Field(default=4096, gt=0, description="Raster width in pixels")
    height: int = Field(default=2048, gt=0, description="Raster height in pixels")
    elevation_min_m: float = Field(
        default=-11_000.0,
        description="Minimum elevation in metres (e.g. Mariana Trench)",
    )
    elevation_max_m: float = Field(
        default=9_000.0,
        description="Maximum elevation in metres (e.g. Everest)",
    )
    sea_level_m: float = Field(
        default=0.0,
        description="Sea level in metres (absolute)",
    )
    voronoi_seed: int | None = Field(
        default=None,
        description="RNG seed for Voronoi network generation (None = use world seed)",
    )
    simulation_grid: SimulationGridMetadata | None = Field(
        default=None, exclude_if=lambda v: v is None
    )
    terrain_product: TerrainProduct | None = Field(default=None, exclude_if=lambda v: v is None)
    voronoi_num_cells: int = Field(
        default=100_000,
        gt=0,
        description="Target number of Voronoi cells",
    )
    cvt_jitter_sigma: float = Field(
        default=0.3,
        ge=0,
        description="Random jitter applied to initial Fibonacci lattice (σ in cell radii)",
    )
    cvt_lloyd_iterations: int = Field(
        default=8,
        ge=0,
        description="Number of Lloyd relaxation iterations for CVT mesh",
    )
    pipeline_version: str | None = Field(
        default=None, description="Source pipeline for the map raster"
    )
    #: Set when the elevation raster was imported from an external tool
    #: (absent for pipeline-generated terrain).
    elevation_import: ElevationImportProvenance | None = None

    @model_validator(mode="after")
    def check_terrain_grid(self) -> MapMetadata:
        if self.pipeline_version == "3.0-eac" and not (
            self.simulation_grid and self.terrain_product
        ):
            raise ValueError("Six-face results require both grid and terrain provenance")
        if self.simulation_grid is not None:
            if (
                "voronoi_num_cells" in self.model_fields_set
                and self.voronoi_num_cells != self.simulation_grid.num_cells
            ):
                raise ValueError("Conflicting simulation cell counts")
            self.voronoi_num_cells = self.simulation_grid.num_cells
        elif self.terrain_product and self.terrain_product.authority == "simulation":
            raise ValueError("Simulation terrain requires a simulation grid")
        return self


def map_metadata_result(data: dict[str, Any], *, has_mesh: bool | None = None) -> dict[str, Any]:
    """Serialize the shared API/static metadata result without dropping provenance.

    Known map fields use model validation and defaults. Additional generation
    fields remain available, while shared version/time declarations come from
    the result contract rather than potentially stale values in map.yaml.
    """
    metadata = MapMetadata.model_validate(data)
    extra = TypeAdapter(dict[str, Any]).dump_python(data, mode="json")
    result = {**extra, **metadata.model_dump(mode="json"), **result_metadata()}
    if metadata.simulation_grid:
        result.pop("cvt_jitter_sigma", None)
        result.pop("cvt_lloyd_iterations", None)
        result["voronoi_num_cells"] = metadata.simulation_grid.num_cells
    # An imported raster can be viewed before the first build. The on-disk
    # count is a target, while viewers use zero to skip fetching a missing mesh.
    if metadata.elevation_import is not None and has_mesh is False:
        result["voronoi_num_cells"] = 0
    return {key: sanitize_nonfinite(value) for key, value in result.items()}


# ---------------------------------------------------------------------------
# Voronoi network (spherical CVT)
# ---------------------------------------------------------------------------


class VoronoiCell(BaseModel):
    """A single cell in the spherical CVT Voronoi network."""

    id: int = Field(description="Unique cell identifier (0-based)")

    # Geographic coordinates (backward compatible)
    lon: float = Field(ge=-180, le=180, description="Centre longitude in degrees")
    lat: float = Field(ge=-90, le=90, description="Centre latitude in degrees")

    # 3D spherical coordinates (unit sphere)
    x: float = Field(default=0.0, description="Unit sphere x-coordinate")
    y: float = Field(default=0.0, description="Unit sphere y-coordinate (north)")
    z: float = Field(default=0.0, description="Unit sphere z-coordinate")

    # Geometric properties
    area_km2: float = Field(default=0.0, ge=0, description="Cell area in km²")

    # Elevation (absolute metres, no longer normalised)
    elevation: float = Field(
        default=0.0,
        description="Elevation in metres above planetary datum",
    )

    # Crust classification
    crust_type: str = Field(
        default="oceanic",
        description="Crust type: 'continental', 'oceanic', or 'transitional'",
    )

    # Crust state (history contract / random-world tectonics P0).  Optional so
    # imported Earth meshes and older caches remain valid; the plates stage
    # fills thickness and density when the nucleated crust field is enabled.
    crust_thickness_km: float | None = Field(
        default=None,
        description=(
            "Crustal thickness in km. Continental crust is 15–42 km, oceanic "
            "crust about 7 km; None means the world does not carry a thickness field."
        ),
    )
    crust_density_kg_m3: float | None = Field(
        default=None,
        description="Bulk crust density used by the isostatic terrain model.",
    )
    crust_age_myr: float | None = Field(
        default=None,
        description=(
            "Crust age in Myr. Oceanic crust records time since the ridge; "
            "continental crust may record its last rifting or collision event."
        ),
    )
    margin_type: str | None = Field(
        default=None,
        description="Margin type: 'passive', 'active', 'transform', 'collision', or None.",
    )
    margin_age_myr: float | None = Field(
        default=None,
        description="Age of the present continental margin in Myr.",
    )
    orogen_age_myr: float | None = Field(
        default=None,
        description="Age since the current orogeny started in Myr.",
    )
    shortening_km: float = Field(
        default=0.0,
        ge=0.0,
        description="Cumulative collision shortening recorded on this cell in km.",
    )
    extension_beta: float = Field(
        default=1.0,
        ge=1.0,
        description="Rift stretching factor β; crust thins as h0 / β.",
    )
    sediment_thickness_m: float = Field(
        default=0.0,
        ge=0.0,
        description="Sediment thickness on this cell in metres.",
    )

    # Distance to nearest plate boundary. Optional because meshes without any
    # plate boundary (e.g. imported real-Earth elevations) have no finite value;
    # such cells serialise as null (JSON has no Infinity — see sanitize_nonfinite).
    distance_to_boundary_km: float | None = Field(
        default=float("inf"),
        description="Distance to nearest plate boundary in km (None if no boundary)",
    )

    # Tectonic plate membership
    plate_id: str | None = Field(
        default=None,
        description="ID of the tectonic plate this cell belongs to",
    )

    # Tectonic boundary properties
    boundary_type: str | None = Field(
        default=None,
        description="Boundary type: 'convergent', 'divergent', 'transform', or None",
    )
    convergence_rate_cm_yr: float = Field(
        default=0.0,
        description="Convergence rate at boundary (cm/year, positive=convergent)",
    )
    tangential_fraction: float = Field(
        default=0.0,
        description=(
            "Tangential fraction of relative velocity at the boundary "
            "(v_t/v_total, [0,1]).  1.0 = pure strike-slip; lower = more oblique.  "
            "Drives leaky-transform pull-apart basins (§3.7)."
        ),
    )
    cumulative_convergence_km: float = Field(
        default=0.0,
        description=(
            "Cumulative convergence (shortening) accumulated at this cell during "
            "tectonic evolution, in km.  Drives the orogen width (critical taper, "
            "§3.6): a boundary that converged longer/faster gets a wider belt."
        ),
    )
    cumulative_divergence_km: float = Field(
        default=0.0,
        description=(
            "Cumulative divergence (extension) accumulated at this cell during "
            "tectonic evolution, in km.  Drives the continental rift-valley width "
            "(§3.6): a boundary that rifted longer/faster gets a wider rift sea."
        ),
    )
    relief_std_m: float | None = Field(
        default=None,
        description=(
            "Standard deviation of elevation inside the cell (m), land only — the cell "
            "value is a ~50 km mean (map/subgrid_relief.py; "
            "knowledge/geology/orogen_topography.md §1)."
        ),
    )
    peak_elevation_m: float | None = Field(
        default=None,
        description="Highest point inside the cell (m), land only: mean + 3.5 × relief_std_m.",
    )
    trench_axis_elevation_m: float | None = Field(
        default=None,
        description=(
            "Trench axis point depth inside the cell (m), axis cells of a subducting plate "
            "only — the cell value is the flexure profile's ~50 km mean "
            "(map/trench_flexure.py, knowledge/geology/orogen_topography.md §5)."
        ),
    )
    island_count: int = Field(
        default=0,
        description="Emergent islands of the sub-grid island catalogue centred in the cell.",
    )
    island_area_frac: float = Field(
        default=0.0,
        description="Emergent island area of the catalogue in the cell over the cell area (0–1).",
    )
    island_peak_m: float | None = Field(
        default=None,
        description="Highest catalogue island summit in the cell (m above sea level), if any.",
    )
    convergent_duration_my: float = Field(
        default=0.0,
        description=(
            "How long this cell has been continuously on a convergent boundary at the end "
            "of tectonic evolution, in Myr (reset whenever the boundary leaves it).  "
            "Source of the collision onset age in the history contract "
            "(history-contract.md §3.3)."
        ),
    )
    convergent_run_km: float = Field(
        default=0.0,
        description=(
            "Convergence accumulated during that continuous stretch, in km — the "
            "integrated convergence since collision onset (history-contract.md §3.3)."
        ),
    )

    # Climate properties (filled by climate simulator)
    temperature_C: float | None = Field(
        default=None,
        description="Mean annual temperature in °C",
    )
    precipitation_mm: float | None = Field(
        default=None,
        description="Annual precipitation in mm",
    )
    koppen_class: str | None = Field(
        default=None,
        description="Köppen climate classification code",
    )
    temperature_hottest_month_C: float | None = Field(
        default=None,
        description="Hottest-month mean temperature (°C)",
    )
    temperature_coldest_month_C: float | None = Field(
        default=None,
        description="Coldest-month mean temperature (°C)",
    )
    distance_to_coast_km: float | None = Field(
        default=None,
        description="Shortest graph-path distance to nearest ocean cell (km; 0 for ocean)",
    )

    # Ocean current properties (filled by climate simulator — stage 2.5)
    ocean_current_east_m_s: float | None = Field(
        default=None,
        description="Surface ocean current east component (m/s)",
    )
    ocean_current_north_m_s: float | None = Field(
        default=None,
        description="Surface ocean current north component (m/s)",
    )
    sst_anomaly_c: float | None = Field(
        default=None,
        description="SST anomaly from ocean heat transport (°C, rel. latitude profile)",
    )

    # Wind properties (filled by climate simulator — Stage 2)
    wind_east_m_s: float | None = Field(
        default=None,
        description="Surface wind east component (m/s, positive=eastward)",
    )
    wind_north_m_s: float | None = Field(
        default=None,
        description="Surface wind north component (m/s, positive=northward)",
    )

    # Annual-mean cloud cover (fraction 0–1).  Written only by a frozen GCM
    # climate (``climate_source: gcm``, ``gcm/to_mesh.py``); the climate engine
    # has no cloud model, so engine worlds leave these empty.  Levels follow the
    # ISCCP pressure convention (low > 680 hPa, mid 440–680 hPa, high < 440 hPa).
    cloud_total_frac: float | None = Field(
        default=None,
        description="Annual-mean total cloud cover (fraction, GCM climate only)",
    )
    cloud_low_frac: float | None = Field(
        default=None,
        description="Annual-mean low cloud cover, p > 680 hPa (fraction, GCM climate only)",
    )
    cloud_mid_frac: float | None = Field(
        default=None,
        description="Annual-mean mid cloud cover, 440–680 hPa (fraction, GCM climate only)",
    )
    cloud_high_frac: float | None = Field(
        default=None,
        description="Annual-mean high cloud cover, p < 440 hPa (fraction, GCM climate only)",
    )

    # Annual-mean sea-level pressure (hPa) — the persistent surface-pressure
    # field (subtropical highs, ITCZ low).  Filled by the real-Earth importer
    # Sources: the real-Earth importer (NCEP annual mean), the GCM projection,
    # and — since 2026-11-01 — the engine itself, which assembles it from the
    # zonal pressure belts plus the thermal term (``zonal_pressure_profile`` and
    # ``thermal_pressure_anomaly``).  Historically the engine wrote nothing here
    # and modelled pressure *anomalies*
    # (see ``pressure_anomaly_annual_hpa``), never absolute SLP.  The *monthly*
    # seasonal anomaly lives in the separate ``climate_monthly.msgpack``
    # (``pressure_monthly``).
    slp_annual_hpa: float | None = Field(
        default=None,
        description="Annual-mean sea-level pressure (hPa)",
    )

    # Annual-mean pressure anomaly (hPa) = the 12-month mean of the canonical
    # ΔP (SLP − same-month ocean band mean; M2-A0③) — the stationary land–sea
    # contrast (winter Siberian high vs summer thermal low asymmetry, dynamical
    # subtropical highs over oceans).  Written by both the climate engine
    # (mean of its monthly ΔP) and the real-Earth importer (obs mean), so the
    # frontend's annual pressure layer works for every world.
    pressure_anomaly_annual_hpa: float | None = Field(
        default=None,
        description="Annual-mean pressure anomaly (hPa, ocean-band reference)",
    )

    # SLP-reduction reliability mask (obs earth root only): on high ice-cap
    # cells (land, elevation ≥ 1500 m, warmest month < 0 °C) the reanalysis
    # "sea-level" pressure is a hypothetical reduction through kilometres of
    # ice and is not trustworthy — NCEP R1 reads +60..+69 hPa ΔSLP artefacts
    # over the East Antarctic plateau.  The frontend greys these cells out in
    # the SLP / ΔP / ΔSLP-deviation layers and validation diagnostics exclude
    # them.  Written by the real-Earth importer only; model worlds keep the
    # default (their ΔP is computed physics, not a reduction).
    slp_reduction_unreliable: bool = Field(
        default=False,
        description="High ice-cap cell: reanalysis SLP is a hypothetical reduction (masked)",
    )

    # Ecology properties (filled by ecology engine — P0)
    biome: str | None = Field(
        default=None,
        description="Whittaker biome classification (e.g. 'tropical_rainforest')",
    )
    npp_gc_m2_yr: float | None = Field(
        default=None,
        description="Net Primary Productivity in gC / m² / yr (Miami model)",
    )
    domesticable_tags: list[str] = Field(
        default_factory=list,
        description="Domestication potential tags (e.g. ['large_herbivores_high', ...])",
    )

    # Ecology properties (filled by ecology engine — P1a)
    soil_type: str | None = Field(
        default=None,
        description="USDA soil order (e.g. 'mollisol')",
    )
    soil_fertility: str | None = Field(
        default=None,
        description="Soil fertility grade: 'high' | 'medium' | 'low'",
    )
    biogeographic_province: str | None = Field(
        default=None,
        description="Biogeographic province id (e.g. '3.7' = realm.province)",
    )

    is_lake: bool = Field(
        default=False,
        description=(
            "True for an inland lake / ocean-like inland water body that is "
            "distinct from the global ocean (endorheic basins like the Caspian, "
            "or large exorheic lakes like the Great Lakes).  Set by the GSHHG "
            "importer (level-2 lakes), by terrain deposition fill and by "
            "``hydrology.mark_closed_basin_lakes``; "
            "the climate engine gives these cells a continental (freshwater) "
            "surface-temperature regime rather than the open-ocean profile."
        ),
    )
    # Authoritative land/ocean split for climate + frontend rendering.  For the
    # real Earth this is imported from GSHHG (see import_earth_watermask.py) and
    # folds large inland seas (Caspian) into "ocean", small lakes (Dead Sea) and
    # dry below-sea-level basins (Turpan) into "land".  Generated worlds derive
    # it from elevation connectivity + the same size split (water_bodies.py).
    water_class: str = Field(
        default="ocean",
        description="'ocean' or 'land' — the authoritative climate land/ocean split",
    )

    hotspot_id: str | None = Field(
        default=None,
        description=(
            "Hotspot chain ID (e.g. 'hs_0') if this cell is part of a volcanic hotspot chain"
        ),
    )
    landform: str | None = Field(
        default=None,
        description="Landform type: 'orogeny'/'basin' (interior belts), 'transform' (active)",
    )
    ice_thickness_m: float | None = Field(
        default=None,
        description=(
            "Ice thickness (m) where this cell carries glacier ice; None = ice-free. "
            "The surface elevation already includes it — bed = elevation − ice_thickness_m."
        ),
    )

    # Neighbours
    neighbors: list[int] = Field(
        default_factory=list,
        description="IDs of adjacent cells",
    )

    # Civilisation layer
    province_id: str | None = Field(
        default=None,
        description="ID of the province this cell belongs to",
    )

    # Habitability / agriculture (filled by civilization engine)
    # Two independent derived layers, distinguished by the settle-vs-farm line:
    #   - habitable_coast: annual T>0°C AND P>500mm AND coastal → settleable
    #     (includes cool-wet oceanic ET — Faroese/Inuit-type: liveable, not farmable).
    #   - agricultural_core: hottest-month T>10°C (Köppen C/D tree-line) → trees/crops.
    habitable_coast: bool | None = Field(
        default=None,
        description="宜居海岸: annual mean T>0°C, P>500mm, and within coast threshold",
    )
    agricultural_core: bool | None = Field(
        default=None,
        description="农业核心区: hottest-month mean T>10°C (Köppen C/D tree-line)",
    )
    # Graded counterparts (0–100) of the two booleans — drive the frontend's
    # progressive colour ramps (better discrimination on warm-wet worlds where
    # the hard thresholds are nearly everywhere satisfied).
    habitability_score: float | None = Field(
        default=None,
        description="宜居等级 (0–100): graded settleability from T/P/coast factors",
    )
    agriculture_score: float | None = Field(
        default=None,
        description="农业等级 (0–100): graded farm suitability, hard zero below tree-line",
    )


class VoronoiNetwork(BaseModel):
    """Complete Voronoi network for a planet map.

    Legacy model — prefer CVTMesh for the new spherical CVT pipeline.
    Retained for backward compatibility with existing data files.
    """

    seed: int = Field(description="RNG seed used for generation")
    num_cells: int = Field(gt=0, description="Number of cells in the network")
    relaxation_iterations: int = Field(
        default=3,
        ge=0,
        description="Number of Lloyd relaxation iterations applied",
    )
    cells: list[VoronoiCell] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Euler pole (rigid body rotation on sphere)
# ---------------------------------------------------------------------------


class EulerPole(BaseModel):
    """Euler pole describing rigid-body rotation of a tectonic plate.

    The rotation axis is a unit vector (x, y, z) and the angular velocity
    is ``omega_rad_yr`` radians per year.  The velocity of any point P on
    the plate is: v(P) = ω × P, where ω = (x, y, z) * omega_rad_yr.
    """

    x: float = Field(description="Rotation axis unit vector x-component")
    y: float = Field(description="Rotation axis unit vector y-component")
    z: float = Field(description="Rotation axis unit vector z-component")
    omega_rad_yr: float = Field(
        description="Angular velocity in radians per year",
    )


# ---------------------------------------------------------------------------
# Tectonic plates
# ---------------------------------------------------------------------------


class PlateType(StrEnum):
    """Classification of tectonic plates."""

    OCEANIC = "oceanic"
    CONTINENTAL = "continental"
    MIXED = "mixed"


class TectonicPlate(BaseModel):
    """A tectonic plate — a group of Voronoi cells."""

    id: str = Field(description="Unique plate identifier")
    name: str = Field(description="Display name")
    type: PlateType = Field(default=PlateType.MIXED)
    cell_ids: list[int] = Field(
        default_factory=list,
        description="IDs of Voronoi cells belonging to this plate",
    )
    euler_pole: EulerPole = Field(
        description="Euler pole describing plate rotation",
    )
    growth_speed_multiplier: float = Field(
        default=1.0,
        gt=0,
        description="Speed multiplier for flood-fill plate growth",
    )


# ---------------------------------------------------------------------------
# CVT Mesh — top-level container for the spherical CVT pipeline output
# ---------------------------------------------------------------------------


class SurfaceGrid(BaseModel):
    """Spherical solver cells, their physical areas and shared polygon vertices."""

    model_config = {"arbitrary_types_allowed": True}

    seed: int = Field(description="RNG seed used for generation")
    num_cells: int = Field(gt=0, description="Number of cells in the mesh")

    cells: list[VoronoiCell] | InstanceOf[CellColumns] = Field(default_factory=list)
    land_mean_elevation_m: list[float | None] | None = Field(
        default=None,
        description="Land-only area-mean elevation in cell order, when the source provides it",
    )
    adjacency: InstanceOf[SharedAdjacency] | dict[str, list[int]] = Field(
        default_factory=dict,
        description="Cell adjacency graph (cell_id as string → neighbor IDs)",
    )

    # SphericalVoronoi vertex data for polygon rendering
    vertices: list[list[float]] | np.ndarray = Field(default_factory=list)
    regions: list[list[int]] | np.ndarray | InstanceOf[IndexRows] = Field(default_factory=list)

    # ---- lazily cached coordinate arrays (set via property) ----
    _xyz: np.ndarray | None = None
    _lon: np.ndarray | None = None
    _lat: np.ndarray | None = None

    @property
    def cell_xyz(self) -> np.ndarray:
        """(n, 3) array of cell positions on the unit sphere, computed once."""
        if isinstance(self.cells, GridColumns):
            return self.cells.xyz
        if isinstance(self.cells, MeshColumns):
            return np.column_stack([self.cells.column(axis) for axis in ("x", "y", "z")])
        if self._xyz is None:
            self._xyz = np.array([[c.x, c.y, c.z] for c in self.cells], dtype=np.float64)
        return self._xyz

    @property
    def cell_lon(self) -> np.ndarray:
        """(n,) array of cell longitudes in degrees."""
        if isinstance(self.cells, CellColumns):
            return self.cells.column("lon")
        if self._lon is None:
            self._lon = np.array([c.lon for c in self.cells], dtype=np.float64)
        return self._lon

    @property
    def cell_lat(self) -> np.ndarray:
        """(n,) array of cell latitudes in degrees."""
        if isinstance(self.cells, CellColumns):
            return self.cells.column("lat")
        if self._lat is None:
            self._lat = np.array([c.lat for c in self.cells], dtype=np.float64)
        return self._lat


class CVTMesh(SurfaceGrid):
    """Centroidal Voronoi grid for downstream simulation and map exchange."""

    cells: list[VoronoiCell] | InstanceOf[MeshColumns] = Field(
        default_factory=list, description="All Voronoi cells"
    )
    vertices: InstanceOf[np.ndarray] | list[list[float]] = Field(
        default_factory=list, description="Voronoi vertices as [x, y, z] on unit sphere"
    )
    regions: InstanceOf[IndexRows] | list[list[int]] = Field(
        default_factory=list,
        description="Per-cell vertex indices (cell i → vertices[regions[i][j]])",
    )
    jitter_sigma: float = Field(default=0.3, description="Jitter applied to initial lattice")
    lloyd_iterations: int = Field(default=8, description="Number of Lloyd relaxation iterations")

    @field_serializer("cells")
    def _serialize_cells(self, cells: list[VoronoiCell] | MeshColumns) -> list[VoronoiCell]:
        return cells.records() if isinstance(cells, MeshColumns) else cells

    @field_serializer("regions")
    def _serialize_regions(self, rows: list[list[int]] | IndexRows) -> list[list[int]]:
        if isinstance(rows, IndexRows):
            return [rows.read(index) for index in range(len(rows))]
        return rows

    @field_serializer("vertices")
    def _serialize_vertices(self, vertices: list[list[float]] | np.ndarray) -> list[list[float]]:
        return vertices.tolist() if isinstance(vertices, np.ndarray) else vertices

    @field_serializer("adjacency")
    def _serialize_adjacency(
        self, adjacency: dict[str, list[int]] | SharedAdjacency
    ) -> dict[str, list[int]]:
        return adjacency.materialize() if isinstance(adjacency, SharedAdjacency) else adjacency


class CubeSurfaceGrid(SurfaceGrid):
    """Equiangular simulation grid in native face, row and column order."""

    face_size: int = Field(ge=2, strict=True)
    radius_km: float = Field(gt=0, allow_inf_nan=False)

    @property
    def grid_id(self) -> str:
        from .cube_grid import SIMULATION_GRID

        return f"{SIMULATION_GRID}:{self.face_size}"

    def metadata(self) -> SimulationGridMetadata:
        return SimulationGridMetadata(
            id=self.grid_id, face_size=self.face_size, num_cells=self.num_cells
        )


class CubeWorkGrid(CubeSurfaceGrid):
    """Geological solver sites in native face, row and column order."""

    cells: InstanceOf[GridColumns]
    vertices: np.ndarray
    regions: np.ndarray


# ---------------------------------------------------------------------------
# Linear / point features (rivers, ridges, volcanoes, …)
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Map layer types
# ---------------------------------------------------------------------------


class MapLayerType(StrEnum):
    """Raster and vector map layer identifiers."""

    # Raster layers
    ELEVATION = "elevation"  # editable
    TERRAIN = "terrain"  # engine-derived
    TEMPERATURE = "temperature"  # engine-derived
    PRECIPITATION = "precipitation"  # engine-derived
    BIOMES = "biomes"  # engine-derived
    PLATES_RASTER = "plates_raster"  # engine-derived (plate IDs as raster)
    BOUNDARIES = "boundaries"  # engine-derived

    # Vector layers
    PLATES = "plates"  # editable
    PROVINCES = "provinces"  # editable (civilisation layer)
    FEATURES = "features"  # editable / derived
    CVT_MESH = "cvt_mesh"  # engine-derived (full CVT mesh JSON)


# ---------------------------------------------------------------------------
# Layer registry — unified tracking of all map layers per planet
# ---------------------------------------------------------------------------


class RasterLayerMeta(BaseModel):
    """Metadata for a raster map layer (PNG/TIFF heightmap-like)."""

    layer_type: MapLayerType = Field(description="Which layer this represents")
    source: Literal["editable", "engine-derived", "imported"] = Field(
        description="How this layer was created"
    )
    file_path: str = Field(
        description="Relative path from maps/<planet_id>/ (e.g. 'input/elevation.png')"
    )
    resolution: tuple[int, int] = Field(description="(width, height) in pixels")
    depends_on: list[str] = Field(
        default_factory=list,
        description="Layer type names this layer depends on",
    )
    stale: bool = Field(
        default=False,
        description="True if an upstream layer changed and this needs recomputation",
    )


class VectorLayerMeta(BaseModel):
    """Metadata for a vector map layer (JSON/GeoJSON)."""

    layer_id: str = Field(description="Identifier for this vector layer")
    format: Literal["geojson", "voronoi-json", "plates-json", "cvt-json"] = Field(
        description="File format"
    )
    file_path: str = Field(description="Relative path from maps/<planet_id>/")
    depends_on: list[str] = Field(
        default_factory=list,
        description="Layer type names this layer depends on",
    )
    stale: bool = Field(
        default=False,
        description="True if an upstream layer changed and this needs recomputation",
    )


class MapLayerRegistry(BaseModel):
    """Registry of all map layers for a planet.

    Stored as ``registry.yaml`` alongside the map data.  Tracks layer sources,
    dependencies, and staleness so that re-importing an elevation heightmap can
    cascade updates to all downstream layers.

    Dependency DAG::

        cvt_mesh (engine: CVT generation)
            ├── plates (engine: plate generator)
            │   ├── boundaries (engine: boundary detector)
            │   │   └── elevation (engine: terrain synthesiser)
            │   │       └── temperature (engine: climate simulator)
            │   │           └── biomes (engine: ecology engine)
            │   └── provinces (engine: voronoi → GeoJSON)
            │       └── civ_territory (manual: civmap painting)
    """

    planet_id: str = Field(description="Planet this registry belongs to")
    raster_layers: dict[str, RasterLayerMeta] = Field(
        default_factory=dict,
        description="Raster layers keyed by MapLayerType value",
    )
    vector_layers: dict[str, VectorLayerMeta] = Field(
        default_factory=dict,
        description="Vector layers keyed by layer_id",
    )

    def mark_downstream_stale(self, changed_layer: str) -> list[str]:
        """Mark all layers that depend on *changed_layer* as stale.

        Performs a transitive closure: if A depends on B and B depends on
        the changed layer, both A and B are marked stale.

        Returns:
            List of layer names that were marked stale.
        """
        # Build reverse dependency map
        all_layers: dict[str, list[str]] = {}
        for name, raster_meta in self.raster_layers.items():
            all_layers[name] = raster_meta.depends_on
        for name, vector_meta in self.vector_layers.items():
            all_layers[name] = vector_meta.depends_on

        # BFS to find all transitively affected layers
        affected: list[str] = []
        queue = [changed_layer]
        visited: set[str] = set()

        while queue:
            current = queue.pop(0)
            for name, deps in all_layers.items():
                if current in deps and name not in visited:
                    visited.add(name)
                    affected.append(name)
                    queue.append(name)

        # Apply stale flags
        for name in affected:
            if name in self.raster_layers:
                self.raster_layers[name].stale = True
            if name in self.vector_layers:
                self.vector_layers[name].stale = True

        return affected
