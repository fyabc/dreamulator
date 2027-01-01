"""Per-stage intermediate caching for the terrain generation pipeline.

Each pipeline stage writes its result to ``_cache/`` alongside a manifest
that records input fingerprints.  On subsequent runs, stages whose inputs
have not changed are skipped and loaded from disk instead.

This is an **internal implementation detail** of the pipeline — cache files
are binary (pickle) and should not be hand-edited.  To force a full rebuild,
delete the ``_cache/`` directory.
"""

from __future__ import annotations

import hashlib
import json
import logging
import pickle
from dataclasses import asdict, dataclass
from dataclasses import field as dc_field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from dreamulator.models.simulation import ComputationManifest, StepRecord

if TYPE_CHECKING:
    from dreamulator.map.pipeline_types import TerrainPipelineConfig

logger = logging.getLogger(__name__)

_CACHE_DIR = "_cache"
_MANIFEST_FILE = "manifest.json"


# ── helpers ───────────────────────────────────────────────────────────


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _file_sha256(path: Path) -> str:
    """SHA-256 of a file, or empty string if it doesn't exist."""
    if not path.exists():
        return ""
    return _sha256_hex(path.read_bytes())


def _config_fingerprint(config: TerrainPipelineConfig, stages: list[str]) -> str:
    """Deterministic fingerprint of the configuration fields relevant to *stages*.

    Serialises a subset of config fields to sorted JSON so that field order is
    stable even if the Pydantic model serialises keys in a different order
    between runs.
    """
    # Fields that each stage reads from config (declared here for visibility).
    # Terrain uses None → all fields minus _TERRAIN_FP_EXCLUDES.
    stage_fields: dict[str, list[str] | None] = {
        "mesh": [
            "num_nodes",
            "radius_km",
            "seed",
        ],
        "plates": [
            "num_plates",
            "plate_size_factor_min",
            "plate_size_factor_max",
            "plate_weight_exponent",
            "plate_area_power_law",
            "plate_area_scatter",
            "plate_area_target_shares",
            "plate_cut_warp",
            "plate_cut_warp_scale_km",
            "plate_sliver_max_area",
            "plate_sliver_max_aspect",
            "plate_max_slivers",
            "plate_micro_spacing_km",
            "plate_wedge_max_segment_km",
            "plate_wedge_length_km",
            "plate_wedge_width_km",
            "plate_max_wedges",
            "plate_min_area",
            "plate_algorithm",
            "anchor_weight",
            "target_land_fraction",
            "plate_speed_mean_cm_yr",
            "continental_plate_speed_factor",
            "coherent_motion",
            "convection_harmonics",
            "convection_harmonic_amp",
            "convection_harmonic_amp_auto",
            "internal_heating_fraction",
            "tidally_locked",
            "sub_planet_longitude_deg",
            "sub_planet_latitude_deg",
            "continental_fraction_min",
            "continental_fraction_max",
            "crust_shelf_budget_fraction",
            "crust_boundary_divergent_avoid",
            "crust_boundary_convergent_bonus",
            "crust_boundary_influence_km",
            "lat_bias",
            "crust_noise_freq_scale",
            "continent_seeding_enabled",
            "continent_count",
            "continent_size_variety",
            "continent_seed_jitter",
            "continent_sampling",
            "continent_seed_weight",
            "continent_coast_warp",
            "continent_coast_warp_freq",
            "continent_coast_detail_amplitude",
            "continent_coast_detail_scale_km",
            "crust_thickness_field_enabled",
            "crust_nucleus_peak_thickness_km",
            "crust_nucleus_min_thickness_km",
            "crust_nucleus_profile_power",
            "crust_nucleus_harmonics",
            "crust_nucleus_mid_harmonic_gain",
            "crust_nucleus_clip_bay_strength",
            "crust_nucleus_local_warp_amplitude",
            "crust_nucleus_local_warp_scale_factor",
            "crust_nucleus_harmonic_floor",
            "crust_nucleus_subcore_count",
            "crust_nucleus_subcore_strength",
            "crust_nucleus_subcore_radius",
            "crust_nucleus_satellite_count",
            "crust_nucleus_satellite_min",
            "crust_nucleus_satellite_max",
            "crust_nucleus_satellite_strength_min",
            "crust_nucleus_satellite_strength_max",
            "crust_nucleus_satellite_radius",
            "crust_nucleus_satellite_offset",
            "crust_microcontinent_min",
            "crust_microcontinent_max",
            "crust_microcontinent_area_min",
            "crust_microcontinent_area_max",
            "crust_microcontinent_sampling",
            "crust_nucleus_elongation",
            "crust_nucleus_radius_factor",
            "crust_nucleus_aspect_min",
            "crust_nucleus_aspect_max",
            "crust_nucleus_warp_angle",
            "crust_nucleus_warp_radial",
            "crust_nucleus_edge_warp",
            "crust_nucleus_edge_warp_scale_km",
            "crust_nucleus_coast_meander",
            "crust_nucleus_coast_meander_scale_km",
            "crust_plate_quota",
            "crust_connected_per_plate",
            "crust_rift_margins",
            "crust_rift_noise_km",
            "crust_rift_noise_scale_km",
            "crust_rift_max_km",
            "crust_rift_thickness_km",
            "crust_rift_cob_thickness_km",
            "crust_rift_taper_km",
            "crust_rift_max_coast_km",
            "crust_rift_max_asymmetry_km",
            "crust_rift_max_beta",
            "crust_rift_max_loss_fraction",
            "crust_rift_max_loss_surface_fraction",
            "continent_min_area_fraction",
            "continent_plate_coherence",
            "continent_plate_group_min_area_fraction",
            "continent_plate_max_per_group",
            "continent_plate_min_share_fraction",
            "continent_rift_max_thickness_km",
            "plate_micro_restore",
            "plate_micro_restore_fraction",
            "plate_micro_restore_spacing_km",
            "plate_micro_restore_aspect",
            "plate_micro_min_aspect",
            "plate_core_protection_thickness_km",
            "plate_passive_margin_width_km",
            "crust_kinematic_inference",
            "crust_kinematic_exponent",
            "seed",
        ],
        "tectonics": [
            "tectonic_steps",
            "tectonic_dt_my",
            "tectonic_duration_my",
            "tectonic_output_time_my",
            "initial_boundary_age_my",
            "tectonic_mode",
            "tectonic_algorithm",
            "resample_every",
            "convergence_rate_mm_yr",
            "trench_arc",
            "rift_base_rate",
            "rift_rate_per_my",
            "rift_min_pieces",
            "rift_max_pieces",
            "boundary_warp",
            "boundary_warp_detail",
            "boundary_warp_detail_freq",
            "roster_boundary_warp_band_km",
            "roster_boundary_roughness",
            "roster_boundary_roughness_scale_km",
            "roster_boundary_roughness_scales_km",
            "roster_boundary_roughness_types",
            "roster_boundary_swap_passes",
            "subduction_polarities",
            "ridge_segment_length_km",
            "ridge_en_echelon_offset_km",
            "boundary_shape_wobble_km",
            "boundary_shape_wobble_scale_km",
            "boundary_shape_bend_km",
            "boundary_shape_bend_scale_km",
            "boundary_convergent_sagitta",
            "boundary_convergent_arc_length_km",
            "boundary_divergent_max_offset_km",
            "boundary_post_shape_smooth_rounds",
            "seed",
        ],
        "boundaries": [
            "boundary_inner_sigma",
            "boundary_outer_sigma",
            "boundary_convergent_arc_length_km",
            "boundary_convergent_segment_gap_km",
            "boundary_convergent_segment_length_jitter",
            "ocean_crust_max_age_myr",
            "ocean_crust_age_scale",
            "seed",
        ],
        "terrain": None,  # None = all fields except _TERRAIN_FP_EXCLUDES (see below)
        "truth": [
            "advanced",
            "seed",
            "radius_km",
            "sea_level_offset_m",
            "truth_width",
            "truth_height",
            "truth_block_px",
            "truth_face_pixels",
            "truth_min_nodes",
        ],
    }

    if config.plate_algorithm == "material":
        plate_fields = stage_fields["plates"]
        assert plate_fields is not None
        plate_fields.extend(("radius_km", "tectonic_mode"))
        boundary_fields = stage_fields["boundaries"]
        assert boundary_fields is not None
        boundary_fields.extend(
            ("truth_width", "truth_height", "island_arc_center_offset_km", "subduction_polarities")
        )

    # sort keys for deterministic serialisation
    cfg_dict = asdict(config)
    cfg_dict["anchor_weight"] = config.effective_anchor_weight
    relevant: dict[str, Any] = {}
    if "plates" in stages and config.plate_algorithm == "material":
        relevant["continental_taper"] = config.advanced.continental_taper
    if "boundaries" in stages and config.plate_algorithm == "material":
        relevant["arc_offset_variation"] = config.advanced.arc_offset_variation
    for stage in stages:
        fields = stage_fields.get(stage, [])
        if fields is None:
            # Terrain is the most-tuned stage; an allowlist kept going stale
            # (dead field names silently skipped), so fingerprint everything
            # except the fields that only affect post-terrain stages.
            for field in cfg_dict:
                if field not in _TERRAIN_FP_EXCLUDES:
                    relevant[field] = cfg_dict[field]
            continue
        for field in fields:
            if field in cfg_dict:
                relevant[field] = cfg_dict[field]
    return _sha256_hex(json.dumps(relevant, sort_keys=True, default=str).encode())


# Fields excluded from the terrain-stage fingerprint: they only affect stages
# after terrain (rivers / ice / export), so changing them must not invalidate
# the terrain cache.
_TERRAIN_FP_EXCLUDES = frozenset(
    {
        "export_width",
        "export_height",
        "truth_enabled",
        "truth_face_pixels",
        "truth_width",
        "truth_height",
        "truth_min_nodes",
        "truth_block_px",
    }
)


# ── cache store / load ────────────────────────────────────────────────


def shared_mesh_cache_dir() -> Path | None:
    """Directory shared by all worlds for cached simulation grids, or None when disabled.

    A grid cache depends on the geometry, radius and seed, so worlds
    with the same mesh settings reuse one generation.  ``DREAMULATOR_MESH_CACHE`` overrides the
    location (an empty value disables sharing); the default is ``~/.cache/dreamulator/meshes``.
    """
    import os

    env = os.environ.get("DREAMULATOR_MESH_CACHE")
    if env is not None:
        return Path(env) if env.strip() else None
    return Path.home() / ".cache" / "dreamulator" / "meshes"


class TerrainCache:
    """Manages per-stage cached intermediate results."""

    def __init__(self, output_dir: Path) -> None:
        self.cache_dir = output_dir / _CACHE_DIR
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.manifest_path = self.cache_dir / _MANIFEST_FILE

    # ---- manifest -----------------------------------------------------

    def read_manifest(self) -> ComputationManifest | None:
        """Read the existing manifest, or None."""
        if not self.manifest_path.exists():
            return None
        try:
            return ComputationManifest.model_validate_json(
                self.manifest_path.read_text(encoding="utf-8")
            )
        except Exception:
            logger.warning("Corrupt cache manifest — ignoring", exc_info=True)
            return None

    def write_manifest(self, manifest: ComputationManifest) -> None:
        self.manifest_path.write_text(manifest.model_dump_json(indent=2), encoding="utf-8")

    # ---- stage cache --------------------------------------------------

    def _pickle_path(self, stage: str) -> Path:
        return self.cache_dir / f"{stage}.pkl"

    def has_valid(self, stage: str, fingerprint: str) -> bool:
        """True if *stage* has a cached result whose fingerprint matches.

        A mesh missing from this world's cache is taken from the shared mesh cache when another
        world already generated it.
        """
        manifest = self.read_manifest()
        if manifest is not None:
            for step in manifest.steps:
                if step.engine == stage:
                    if step.input_files.get("fingerprint", "") == fingerprint:
                        return True
                    break
        return stage == "mesh" and self._adopt_shared_mesh(fingerprint)

    def _adopt_shared_mesh(self, fingerprint: str) -> bool:
        import shutil

        shared = shared_mesh_cache_dir()
        if shared is None:
            return False
        src = shared / f"{fingerprint}.pkl"
        if not src.exists():
            return False
        try:
            shutil.copyfile(src, self._pickle_path("mesh"))
        except OSError:
            return False
        self._record("mesh", fingerprint)
        logger.info("Mesh taken from the shared mesh cache (%s).", src)
        return True

    def load(self, stage: str) -> Any:
        """Load cached data for *stage*.  Returns None on failure."""
        path = self._pickle_path(stage)
        if not path.exists():
            logger.info("Cache miss for stage '%s': file not found.", stage)
            return None
        try:
            with path.open("rb") as f:
                return pickle.load(f)
        except Exception:
            logger.warning("Failed to load cache for stage '%s'.", stage, exc_info=True)
            return None

    def save(self, stage: str, data: Any, fingerprint: str) -> None:
        """Save *data* for *stage* and update the manifest."""
        path = self._pickle_path(stage)
        with path.open("wb") as f:
            pickle.dump(data, f, protocol=pickle.HIGHEST_PROTOCOL)
        if stage == "mesh":
            self._share_mesh(path, fingerprint)
        self._record(stage, fingerprint)

    def _share_mesh(self, path: Path, fingerprint: str) -> None:
        import shutil

        shared = shared_mesh_cache_dir()
        if shared is None:
            return
        try:
            shared.mkdir(parents=True, exist_ok=True)
            tmp = shared / f"{fingerprint}.pkl.tmp"
            shutil.copyfile(path, tmp)
            tmp.replace(shared / f"{fingerprint}.pkl")
        except OSError:
            logger.warning("Could not write the shared mesh cache.", exc_info=True)

    def _record(self, stage: str, fingerprint: str) -> None:
        """Record *stage*'s fingerprint in the manifest."""
        # Update manifest
        manifest = self.read_manifest() or ComputationManifest(
            world_name="",
            seed=0,
            steps=[],
            generated=datetime_mock(),
        )
        # Remove previous record for this stage if present
        manifest.steps = [s for s in manifest.steps if s.engine != stage]
        now = datetime_mock()
        manifest.steps.append(
            StepRecord(
                engine=stage,
                input_files={"fingerprint": fingerprint},
                output_files={},
                parameters={},
                started=now,
                completed=now,
                success=True,
            )
        )
        manifest.generated = now
        self.write_manifest(manifest)


def datetime_mock() -> Any:
    """Import-safe datetime.now()."""
    from datetime import datetime as _dt

    return _dt.now()


# ── high-level API ────────────────────────────────────────────────────


@dataclass
class CacheConfig:
    """Controls which stages participate in caching."""

    enabled: bool = True
    stages: list[str] = dc_field(
        default_factory=lambda: ["mesh", "plates", "tectonics", "boundaries", "terrain", "truth"]
    )
    geography_hash: str = ""  # set by the pipeline before cache lookups


def build_stage_fingerprint(
    stage: str,
    config: TerrainPipelineConfig,
    *,
    geography_hash: str = "",
    upstream_fingerprints: dict[str, str] | None = None,
) -> str:
    """Build the input fingerprint for a single stage."""
    parts: list[str] = []
    parts.append(_config_fingerprint(config, [stage]))
    parts.append(f"schema-v{_STAGE_SCHEMA_VERSIONS.get(stage, 1)}")
    if geography_hash:
        parts.append(geography_hash)
    if upstream_fingerprints:
        for dep in _stage_dependencies(stage):
            if dep in upstream_fingerprints:
                parts.append(upstream_fingerprints[dep])
    return _sha256_hex("|".join(parts).encode())


# Per-stage cache payload schema versions (v2, 2026-09-17 demo-world landform-layer
# loss): stage pickles capture only part of a stage's in-place cell side
# effects.  When a payload format gains fields — or a stage gains a new
# in-place cell field — bump its version here so old pickles invalidate
# instead of silently replaying without the new fields (the exported mesh
# then drops them: inf distance → null, missing landform → None).
#   tectonics v2: + cumulative_convergence_km / cumulative_divergence_km
#   boundaries v2: + distance_to_boundary_km / convergence_rate_cm_yr /
#                  tangential_fraction
#   terrain v2:    + landform
_STAGE_SCHEMA_VERSIONS: dict[str, int] = {
    # v2: + the P0 crust-state fields on VoronoiCell (crust_thickness_km,
    # crust_density_kg_m3, …).  Old mesh pickles predate the Pydantic fields,
    # so they must not be replayed.
    "mesh": 3,
    # v2: + crust_type cell field (all-cache-hit corruption fix); v3 (debt 46): rotation
    # rates normalised to the mean plate speed; v4: oceanic specks inside continents filled
    # in the crust partition; v5: + crust_thickness_km / crust_density_kg_m3
    # (nucleated thickness field, random-world tectonics P1); v6: constrained random
    # continent sampling with field-level supercontinent rejection.
    "plates": 13,
    # v3: + elevation / crust_type; v4: full-distance rotation (debt 33);
    # v5: continental slowdown re-evaluated and rates renormalised every
    # re-partition (debt 46); v6: + convergent_duration_my / convergent_run_km
    # (history contract §3.3).
    "tectonics": 11,
    "boundaries": 11,
    # v3 (2026-09-30): deep-ocean floor clamp — continental-crust / coast-ring
    # Earth envelopes (_clamp_deep_ocean_floors in terrain_synthesizer).
    # v4 (2026-10-20): continental shelf on submerged continental crust with a
    # continental slope; the shelf no longer relabels crust_type.
    # v5 (debt 46): mid-ocean ridge morphology from the local opening rate.
    # v6 (debt 43 phase D): trenches from the flexure of the subducting plate, no
    # asymptotic ocean-depth compression.
    # v7 (debt 43): forearc wedge on ocean–continent margins, Andean φ default 0.026.
    # v8 (debt 43 phase E step 1): old orogens along plate_history sutures replace the
    # random interior belts; v9: their start crest is the world's typical collision crest.
    # v10 (phase E step 2): dynamic topography of the mantle flow; v11: no ridge bump or
    # plate offset on seafloor of known age; v12: Andean crest one flank length inland,
    # forearc wedge followed above sea level.  v14 (debt 48): contract plate-id ties no
    # longer follow the per-process hash seed.  v15 (debt 47): final sea-level trim; v16: the
    # sea-level solve interpolates between cell elevations (continuous in the inputs).
    # v17–v27 (2026-10-21): positive overlays as crustal fragments (polygon or roughened
    # outline, islands cut on the final surface, channels from shelf to fragment basins);
    # oceanic specks filled in the crust partition.  v28: one-octave island cut.
    # v29–v33 (debt 44 phase A): hotspot volcanoes from the island catalogue.
    # v45: the shelf retains the down-going plate's existing flexural footprint;
    # the forearc and final sea-level solve consume the resulting surface.
    # v47: craton cores damp continental undulation (continent framework).
    # v48: island arcs form gapped provinces with irregular along-chain spacing.
    # v49: large-scale hillslope diffusion before the basin fill.
    # v50: hillslope/export sediment deposited on the shelf, with the
    # sediment thickness in the stage payload.
    # Shore segments use stable cell IDs when angular distances tie.
    "terrain": 67,
    "truth": 23,
}


def _stage_dependencies(stage: str) -> list[str]:
    """Logical upstream stages that *stage* depends on."""
    _deps: dict[str, list[str]] = {
        "mesh": [],
        "plates": ["mesh"],
        "tectonics": ["plates"],
        "boundaries": ["plates", "tectonics"],
        "terrain": ["tectonics", "boundaries"],
        "truth": ["terrain"],
    }
    return _deps.get(stage, [])
