"""Terrain pipeline configuration and spherical coordinate utilities.

Shared types used across all terrain pipeline modules (cube_grid, plate_generator,
boundary_detector, terrain_synthesizer, export, terrain_pipeline).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field, fields
from functools import lru_cache
from typing import TYPE_CHECKING, Any

import numpy as np
import yaml

from dreamulator.world_creation import GRID_PRESETS

if TYPE_CHECKING:
    from pathlib import Path

    from .geography import GeographySpec
    from .heat_pipe import TidalHeatHistory
    from .orogen_contract import CollisionOverride
    from .paleo_sutures import AuthorSuture
    from .subduction_polarity import SubductionPolarity


# ---------------------------------------------------------------------------
# Terrain Pipeline Configuration
# ---------------------------------------------------------------------------


class _TerrainConfigLoader(yaml.SafeLoader):
    """Read numeric exponents emitted when the browser saves an authored YAML file."""


# PyYAML's implicit float resolver requires a decimal point in the mantissa.
# Browser YAML settings may use forms like 2e-5 after an unrelated field edit.
_TerrainConfigLoader.add_implicit_resolver(  # type: ignore[no-untyped-call]
    "tag:yaml.org,2002:float", re.compile(r"^[-+]?[0-9]+[eE][-+]?[0-9]+$"), list("+-0123456789")
)


@dataclass
class TerrainImportRecipe:
    """Machine-readable declaration of an imported-terrain data source.

    Records *how* the base terrain (elevation + plates + crust + water class)
    was produced from real data, so the dev-data package system can publish and
    re-install it deterministically.  The compatibility fingerprint keys on
    this recipe (+ the mesh format version), NOT on the climate code revision —
    editing climate code must not invalidate the base terrain (audit
    github-data-bootstrap-evaluation §最低要求).
    """

    provider: str = "etopo1"
    dataset: str = "etopo1_ice_surface_grid_registered"
    resolution_w: int = 4096
    resolution_h: int = 2048
    mesh_nodes: int = GRID_PRESETS["standard"]
    seed: int = 42
    importer_version: int = 1

    @property
    def resolution(self) -> str:
        """``WxH`` string, e.g. ``4096x2048``."""
        return f"{self.resolution_w}x{self.resolution_h}"

    def to_dict(self) -> dict[str, Any]:
        """Canonical dict for manifest serialisation and fingerprinting."""
        return {
            "provider": self.provider,
            "dataset": self.dataset,
            "resolution_w": self.resolution_w,
            "resolution_h": self.resolution_h,
            "mesh_nodes": self.mesh_nodes,
            "seed": self.seed,
            "importer_version": self.importer_version,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> TerrainImportRecipe:
        """Build from a parsed YAML block (accepts ``resolution: [W, H]``)."""
        d = dict(data)
        res = d.pop("resolution", None)
        if isinstance(res, (list, tuple)) and len(res) == 2:
            d["resolution_w"] = int(res[0])
            d["resolution_h"] = int(res[1])
        known = {f.name for f in cls.__dataclass_fields__.values()}
        return cls(**{k: v for k, v in d.items() if k in known})


def _control(default: float = 1.0, low: float = 0.0, high: float = 3.0) -> float:
    return field(default=default, metadata={"bounds": (low, high)})


def _validate_controls(settings: TerrainAdvanced | ValleySettings, path: str) -> None:
    for item in fields(settings):
        if "bounds" not in item.metadata:
            continue
        low, high = item.metadata["bounds"]
        value = getattr(settings, item.name)
        if type(value) not in (float, int) or not low <= value <= high:
            raise ValueError(f"{path}.{item.name} must be a number in [{low}, {high}]")
        object.__setattr__(settings, item.name, float(value))


@dataclass(frozen=True)
class ValleySettings:
    """Author controls for the native cube valley solver, independent of tile geometry."""

    slope_perturbation: float = _control()
    incision_width: float = _control(low=0.25)
    incision_depth: float = _control()
    erosion_my: float = _control(4.0, high=20.0)
    retreat_my: float = _control(4.0, high=20.0)

    def __post_init__(self) -> None:
        _validate_controls(self, "advanced.valleys_720m")

    @classmethod
    def from_dict(cls, data: Any) -> ValleySettings:
        if not isinstance(data, dict):
            raise ValueError("advanced.valleys_720m must be a mapping")
        try:
            return cls(**data)
        except TypeError as error:
            raise ValueError(f"advanced.valleys_720m: {error}") from error


@dataclass(frozen=True)
class TerrainAdvanced:
    """Creative controls around the reference Material calibration, not physical constants."""

    continental_taper: float = _control(high=2.0)
    rift_opening_variation: float = _control(high=1.0)
    mountain_detail_strength: float = _control()
    inherited_relief_strength: float = _control()
    interior_roughness: float = _control()
    interior_scale_km: float = _control(90.0, 20.0, 500.0)
    plain_extent: float = _control()
    plain_roughness: float = _control()
    headland_strength: float = _control()
    coastal_relief_strength: float = _control()
    arc_offset_variation: float = _control(0.5, high=1.0)
    arc_fragment_frequency: float = _control()
    hotspot_episode_scatter: float = _control(0.65, high=2.0)
    seamount_density: float = _control()
    abyssal_relief_strength: float = _control()
    root_erosion_my: float = _control(4.0, high=20.0)
    spill_erosion_my: float = _control(4.0, high=20.0)
    valleys_720m: ValleySettings = field(default_factory=ValleySettings)

    def __post_init__(self) -> None:
        _validate_controls(self, "advanced")

    @property
    def root_erosion_years(self) -> float:
        """Preserve whole years in the landscape ledger without rounding shorter intervals."""
        years = self.root_erosion_my * 1_000_000
        return int(years) if years.is_integer() else years

    @classmethod
    def from_dict(cls, data: Any) -> TerrainAdvanced:
        if not isinstance(data, dict):
            raise ValueError("advanced must be a mapping")
        values = data.copy()
        if "valleys_720m" in values:
            values["valleys_720m"] = ValleySettings.from_dict(values["valleys_720m"])
        try:
            return cls(**values)
        except TypeError as error:
            raise ValueError(f"advanced: {error}") from error


DEFAULT_ADVANCED = TerrainAdvanced()


@dataclass
class TerrainPipelineConfig:
    """Complete configuration for the terrain generation pipeline.

    All physical quantities use SI-derived units with explicit suffixes.
    """

    # Identity
    seed: int = 42

    # Terrain data source.  "generated" (default) runs the full synthetic
    # pipeline (mesh → plates → tectonics → terrain).  "imported" declares that
    # the map data (elevation / plates / crust) was imported from real-world or
    # authored sources and is committed under maps/, so the geological engine
    # must NOT regenerate (or clobber) it — see engine/geological.py.
    elevation_source: str = "generated"

    # Imported-terrain recipe (see TerrainImportRecipe).  Present only when
    # ``elevation_source == "imported"``; declares the exact data source and
    # import parameters so the dev-data package system can publish/re-install
    # the base terrain by fingerprint.
    terrain_import: TerrainImportRecipe | None = None

    # Planetary physical parameters
    radius_km: float = 6371.0
    gravity_m_s2: float = 9.81
    rotation_period_days: float = 1.0
    orbital_period_days: float = 365.25
    surface_pressure_hpa: float = 1013.25

    # Requested simulation cell budget
    num_nodes: int = 100_000

    # Tectonic plates
    num_plates: int = 20
    # Log-uniform plate seed size factors: a wider range gives a few large
    # plates and several small ones (Earth-like area skew).  The old fixed
    # -0.8..0.8 range produced too many medium plates.
    plate_size_factor_min: float = -0.8
    plate_size_factor_max: float = 0.8
    # Exponent compressing the birth-area weight before it drives the weighted
    # re-partition.  The multiplicative (Apollonius) Voronoi area grows
    # superlinearly with speed, so raw weights amplify size skew over a run
    # (largest plate 9% -> 30%); <1 keeps the skew but stops the inflation.
    plate_weight_exponent: float = 1.0
    # One-shot plate roster: when > 0, the whole roster (major and minor
    # plates) is generated at once as a weighted Voronoi whose target areas
    # follow a normalized rank-size power law area_i ∝ i^-exponent (i = 1 is
    # the largest).  Earth's PB2002 areas follow this with an exponent near
    # 0.9 (one ~20% plate plus a long tail of small plates).  0 keeps the
    # legacy unweighted partition.
    plate_area_power_law: float = 0.0
    # Log-normal scatter on the target areas, so plate sizes are not a
    # deterministic function of rank.  0 = exact power law.
    plate_area_scatter: float = 0.15
    # Medium-scale warp of the recursive BSP cuts.  Each great-circle cut is
    # displaced by an fBm field (amplitude in radians at the full-sphere cut,
    # scaled down with the region size), so plate margins are born with bays
    # and headlands at ``plate_cut_warp_scale_km`` wavelengths instead of
    # being straight convex cuts.  0 keeps the cut straight.
    plate_cut_warp: float = 0.0
    plate_cut_warp_scale_km: float = 1500.0
    # Empirical target area distribution, sorted largest first and expressed
    # as percent of the surface (Earth's PB2002 areas are the reference).
    # When non-empty it replaces the power law above; the table is resampled
    # to ``num_plates`` ranks by interpolating its empirical quantile
    # function, so the same distribution works for any plate count.  Ranks
    # beyond the table's length clamp to its smallest share.
    plate_area_target_shares: list[float] | None = None
    # Small-plate slivers: target areas below this fraction of the surface are
    # not generated as convex BSP leaves but carved out of a large plate along
    # a boundary segment (elongated edge slivers, as oceanic microplates form).
    # 0 disables sliver carving.
    plate_sliver_max_area: float = 0.0
    # Maximum length/width ratio of a carved sliver.  Without a cap the
    # boundary-following growth makes one-cell-wide ribbons thousands of km
    # long; 4 keeps small plates in the range of Earth's microplates.
    plate_sliver_max_aspect: float = 4.0
    # Multi-scale boundary roughness: fBm wavelengths in km, cycled across the
    # roster boundary swap passes.  Spreading the passes over several scales
    # gives the boundary simultaneous cell-scale crenulation and larger
    # meanders, the way Earth's plate outlines behave, instead of a uniform
    # sawtooth at one wavelength.  Empty falls back to the single
    # ``roster_boundary_roughness_scale_km``.
    roster_boundary_roughness_scales_km: list[float] | None = None
    # Boundary types (``convergent``, ``divergent``, ``transform``) that the
    # fine swap roughening applies to.  Earth's jagged margins are mostly
    # ridge–transform staircases, while subduction margins are smooth arcs and
    # transforms are straight, so restricting the swaps to divergent boundaries
    # keeps the kinematic character instead of adding sawteeth everywhere.
    # Empty or None applies the swaps to every boundary.
    roster_boundary_roughness_types: list[str] | None = None
    # Quick roster snapshots roughen only the boundary band during the final
    # warp; plate interiors stay locked.  Band width in km (0 = skip the warp).
    roster_boundary_warp_band_km: float = 200.0
    # Quick roster: coherent boundary roughening.  Boundary cells whose fBm value
    # exceeds this threshold are moved to the neighbouring plate, turning smooth
    # great-circle arcs into bays/headlands.  0 disables.
    roster_boundary_roughness: float = 0.0
    # Wavelength of the roughening field (km).
    roster_boundary_roughness_scale_km: float = 400.0
    # Number of swap passes for the boundary perturbation (each pass uses a
    # new noise phase; adjacent boundary cells exchange owners, so plate areas
    # are conserved and no exclaves are created).
    roster_boundary_swap_passes: int = 3
    # Upper bound on the number of slivers carved per world.  Carving every
    # sub-2% plate dominated the plates stage (100+ BFS carves at 200k); the
    # 32 smallest plates keep the microplate character without the cost.
    plate_max_slivers: int = 32
    # Minimum great-circle spacing between microplate seats on major-plate
    # margins.  The roster places small plates at farthest-point seats along
    # the major boundaries, so they spread around the large plates instead of
    # clustering in whichever region the recursive split happened to leave
    # them.
    plate_micro_spacing_km: float = 1500.0
    # Cross-boundary wedges: carve a small plate across a long inter-plate
    # contact, splitting it into two shorter contacts.  The band follows the
    # boundary for `wedge_length_km` and reaches `wedge_width_km` into each
    # plate.  0 disables wedges.
    plate_wedge_max_segment_km: float = 0.0
    plate_wedge_length_km: float = 1200.0
    plate_wedge_width_km: float = 500.0
    plate_max_wedges: int = 16
    # Merge plates smaller than this fraction of the surface into their
    # majority neighbour after the roster is built.  Earth's smallest
    # recognised plates are ~0.06%; the generated tail contains many
    # sub-0.2% fragments that only add map clutter.  0 disables merging.
    plate_min_area: float = 0.0
    # Sub-seeds per plate: 1 = one convex Voronoi region per plate; 2–3 lets a
    # plate be a union of nearby Voronoi cells, producing concave/irregular
    # outlines without remeshing.  Authored geography keeps one seed per region.
    plate_subseeds: int = 1
    # Area-weighted mean surface speed of all plates (cm/yr) — a world input.
    # Plates carry only the conductive part of a world's heat loss; with
    # heat-pipe volcanism the total heat flux does not set plate speed (the
    # hybrid heat-pipe and plate regime), so the speed is authored and its plate-borne heat flux
    # is checked against ``plate_heat_flow_budget_w_m2``.  Earth ≈ 5 cm/yr.
    # Every plate-motion change (pole assignment, each tectonic resample)
    # renormalises the rotation rates to this mean.
    plate_speed_mean_cm_yr: float = 5.0
    # Present surface heat flux the plates must not exceed (W/m²); None skips
    # the check.  Plate-borne flux follows half-space cooling
    # (``tidal_physics.plate_heat_flux_w_m2``).
    plate_heat_flow_budget_w_m2: float | None = None
    # Derived, not authored: body rotates synchronously with its orbit about its
    # parent (``physical_inputs.resolve_tidal_lock``).  Anchors the coherent
    # plate-motion field to the sub-/anti-planet axis.
    tidally_locked: bool = False
    # ---- Coherent plate motion (2026-08) ----
    # Replace the per-plate *random* Euler-pole direction (Cortial 2019) with a
    # coherent poloidal velocity field derived from tidal-heating geometry
    # (docs/design/proposals/geology/geology-layer-improvement.md): a degree-2 zonal flow
    # anchored to the tidal axis (upwelling at the sub-/anti-planet points,
    # convergence at the 90° ring).  Each plate's Euler pole is the rigid
    # rotation that best fits the field over its cells (least squares), so the
    # resulting plate-motion directions are coherent rather than random — the
    # root cause of the ~70% transform-boundary excess.
    coherent_motion: bool = True
    # Convection diversity (§ 方向 3): superpose ``convection_harmonics`` extra
    # degree-2 TOROIDAL cells (``c·(âₖ × P)``, random axes, random amplitude) on
    # the dominant tidal POLOIDAL field.  Physically these are the ~15% internal
    # heating (radiogenic + secular cooling) whose multi-cell convection carries
    # vorticity (differential rotation) not tied to the tidal axis.  A purely
    # poloidal field is a gradient, so its rigid-rotation fit is forced ⊥ the
    # tidal axis for every plate → relative motion is pure shear → transform-
    # dominated, single-type boundaries.  The toroidal cells add the divergent-
    # rotation component that diversifies the fitted poles like Earth's.
    # ``convection_harmonic_amp`` is each cell's amplitude relative to the tidal
    # amplitude.  With ``convection_harmonic_amp_auto`` the value is derived
    # from plate-boundary density and internal heating (semi-derived closure,
    # Earth-calibrated to 0.3); the explicit value is a fallback/author override.
    convection_harmonics: int = 3
    convection_harmonic_amp: float = 0.3
    convection_harmonic_amp_auto: bool = True
    # Internal heating fraction Q_internal / Q_total for the semi-derived
    # closure.  Earth ≈ 0.37 (radiogenic ≈ 0.032 of 0.087 W/m² total); a
    # tidally dominated world such as the demo world is close to 1.
    internal_heating_fraction: float = 0.37
    # Continental plates move slower than oceanic ones: thicker, buoyant
    # lithosphere (crust ~35 km + ~150 km cratonic root vs ~7 km oceanic
    # crust) resists motion and continental collision dissipates the driving
    # force.  Earth: Africa ~2 cm/yr vs Pacific ~10 cm/yr ≈ 0.2–0.3.  Applied
    # as a linear slowdown by each plate's continental-cell fraction (§5.5).
    continental_plate_speed_factor: float = 0.3
    # Algorithm for initial plate partition:
    #   "cortial2019" — Poisson-disc + spherical Voronoi BFS (Cortial et al. 2019 §3)
    plate_algorithm: str = "cortial2019"
    # Fraction of boundary cells to randomly flip (0 = straight Voronoi
    # edges, 0.05–0.15 = natural organic boundaries).
    # Follows Cortial et al. (2019) "noise-warped geodetic distance".
    boundary_noise: float = 0.10
    # Voronoi boundary warp amplitude (Cortial et al. 2019 §3 "geodetic
    # distance + noise warp").  0 = straight geodesic Voronoi edges;
    # ~0.5–0.8 = irregular, jagged plate boundaries (realistic arcs/segments
    # instead of long straight lines).  Applied to the FINAL partition (after
    # tectonics) via a noise-weighted multi-source Dijkstra.
    boundary_warp: float = 0.0
    # Second, higher-frequency warp component superposed on ``boundary_warp``.
    # The base term bends a boundary at plate scale; this term adds ~500 km
    # direction changes so a single long arc reads as several short segments
    # (the scale contrast Earth's ridges and transform chains show).  0 = single
    # frequency.
    boundary_warp_detail: float = 0.0
    # Frequency multiplier of the detail warp relative to the base term.
    boundary_warp_detail_freq: float = 6.0
    # Trench arc curvature — Frank (1968) small-circle mechanism: a subducting
    # slab indents the surface as a rigid spherical cap, so the trench traces a
    # SMALL CIRCLE (island-arc curvature; radius ↔ slab dip ↔ convergence rate,
    # Tovish 1978).  Voronoi bisectors can never produce this, so convergent
    # oceanic boundaries are relaxed toward the arc after each tectonic
    # resample; the arc DEVELOPS over the evolution from the current kinematic
    # state (not authored).  0 = off; 1 = full dip-dependent sagitta
    # (0.10–0.30 × chord, bulging oceanward).
    trench_arc: float = 1.0
    # Mid-ocean ridge en-echelon segmentation (§3.2).  A divergent boundary is a
    # chain of straight ridge segments stepped by transform faults, not a single
    # straight line: segments are ~50–200 km long (ridge segmentation scale,
    # Frisch 2011), each offset ⊥ to the spreading direction (i.e. along the
    # ridge-normal) by a transform of random length.  In the final boundary-
    # shaping pass a divergent boundary is broken into ``ridge_segment_length_km``
    # segments; the offsets follow a RANDOM WALK (each transform adds a random
    # step of magnitude up to ``ridge_en_echelon_offset_km``), so consecutive
    # segments step coherently into a staircase rather than jittering iid.  The
    # walk is re-centred on the kinematic axis so the ridge does not wander off.
    # 0 = straight divergent boundary (no segmentation).
    ridge_segment_length_km: float = 150.0
    ridge_en_echelon_offset_km: float = 100.0
    # Medium-scale wobble of the shaped boundary.  Each sub-segment gets a
    # two-octave 1D displacement along its length, scaled by boundary type
    # (ridges 1.2x, arcs 0.8x, transforms 0.25x) and by the segment's chord,
    # so large plates acquire bays and headlands at 400-1,500 km wavelengths
    # without adding cell-scale sawteeth.  Zero disables the wobble.
    boundary_shape_wobble_km: float = 0.0
    boundary_shape_wobble_scale_km: float = 900.0
    # Very-low-frequency bend of a shaped boundary: one or two full sine
    # cycles along the segment, so the margin's overall strike changes
    # direction (the mid-Atlantic Ridge's large step) instead of only
    # rippling around a great circle.  Amplitude in km, wavelength in km.
    # Zero disables the bend.
    boundary_shape_bend_km: float = 0.0
    boundary_shape_bend_scale_km: float = 5000.0
    # Convergent main-bow sagitta as a fraction of the segment chord.  This is
    # the one broad curve per arc; 0.06 on a ~1,200 km arc gives an Earth-scale
    # curvature radius (~1,000-2,000 km) without the high-frequency wobble that
    # made the boundary look cusped.
    boundary_convergent_sagitta: float = 0.15
    # Maximum length of one convergent arc before it is split into the next
    # arc/cusp.  Earth's island arcs are ~1,000–2,000 km long; one 4,000 km bow
    # reads as a single smooth curve instead of an arc chain.
    boundary_convergent_arc_length_km: float = 0.0
    # Long convergent stretches are split into arcs separated by short
    # transform gaps.  Earth's subduction arcs are bounded by transforms and
    # triple junctions; without these gaps a single plate contact stays
    # convergent for tens of thousands of kilometres.  The gap is reclassified
    # as transform and its normal rate is zeroed.
    boundary_convergent_segment_gap_km: float = 0.0
    boundary_convergent_segment_length_jitter: float = 0.25
    # Cap on cumulative en-echelon offset along a divergent ridge.  0 leaves
    # the random walk unbounded (the old >180° meander failure).
    boundary_divergent_max_offset_km: float = 0.0
    # Majority-vote smoothing passes after boundary shaping.  This removes
    # cell-scale meanders and loops without erasing the long arc.
    boundary_post_shape_smooth_rounds: int = 0
    # Per-plate continental fraction range.  Each plate is assigned a random
    # continental cell ratio uniformly in [min, max].  Earth ≈ 0.29 land
    # (emergent), but the crust-type continental fraction should be higher
    # since some continental crust is submerged (continental shelves).
    #   0.1–0.5 → mostly ocean world (e.g. island chains)
    #   0.3–0.7 → Earth-like (balanced)
    #   0.6–0.9 → supercontinent / Pangaea-like
    continental_fraction_min: float = 0.28
    continental_fraction_max: float = 0.36
    # Extra continental area allocated to submerged shelves / passive margins.
    # Earth has ~33% continental crust but ~29% land; the difference is shelf.
    # This budget is added to the target continental fraction without changing
    # the authored land fraction, so sea-level calibration turns it into shelf.
    crust_shelf_budget_fraction: float = 0.0
    # Provisional pre-crust boundary affinity.  Divergent boundaries repel
    # continental nuclei; convergent boundaries attract them.  Applied as a
    # small field term before the continental-area quantile.
    crust_boundary_divergent_avoid: float = 0.0
    crust_boundary_convergent_bonus: float = 0.0
    crust_boundary_influence_km: float = 600.0
    # Latitude bias for crust-type assignment (0–1).  Higher values
    # concentrate continental crust near the equator.  Qualitatively,
    # faster-rotating planets have stronger Coriolis-driven latitude
    # banding → set higher (e.g. 0.8–0.9).  Tidally-locked or slowly
    # rotating bodies have weak latitude preference → set lower (0.3–0.5).
    lat_bias: float = 0.7

    # Crust-assignment noise frequency multiplier.  The per-plate base
    # frequency (2.0 / n_cells**0.15) makes the score field near-linear
    # within a plate, so crust/coast iso-contours come out as great-circle
    # straight lines; >1 adds smaller-scale wiggle (still far above the
    # single-cell checkerboard scale).
    crust_noise_freq_scale: float = 1.0

    # Continent seeding (experimental, default off).  Instead of drawing an
    # independent continental fraction inside every plate, score the whole
    # mesh with one continuous field: the distance to the nearest of N
    # farthest-point seeds, plus fBm and a latitude term.  Continental crust
    # then forms a few contiguous nuclei that cross plate boundaries, which is
    # how Earth's continents are assembled from several plates.  The seeds are
    # initial cratonic nuclei, not a static land mask; plate history still
    # builds the mountains on top.
    continent_seeding_enabled: bool = False
    # Number of continent-scale seeds (0 = pure global fBm, no seeds).
    # Earth has 6-7 continental-scale nuclei; this is an author input like
    # the plate count, not a physical constant.
    continent_count: int = 6
    # Sampling strategy for continent nuclei.  Nested per-strategy settings:
    #   {"strategy": "random|farthest|clustered", "random": {...},
    #    "farthest": {"jitter": ...}, "clustered": {...}}
    # Empty keeps the legacy farthest-point behavior.
    continent_sampling: dict[str, Any] = field(default_factory=dict)
    # Log-uniform size variation of the seeds: 0 = equal-sized continents,
    # 0.4 gives Earth-like size contrast, 0.8 often merges into a
    # supercontinent.
    continent_size_variety: float = 0.4
    # Randomly choose among the nearly-farthest seed cells instead of the
    # exact argmin.  This breaks the exact antipodal pairing of farthest-point
    # sampling, which otherwise gives paired continents the same cap distance
    # and nearly identical clipped shapes.
    continent_seed_jitter: float = 0.0
    # Weight of the seed-distance term against the combined latitude/fBm
    # term: 0 = no seeds, 0.6 keeps 5-7 major continents across world seeds,
    # 0.7 gives six near-equal continents.
    continent_seed_weight: float = 0.6
    # Coast roughness for the seeded field: add a high-frequency fBm term to
    # the seed-distance score.  The seed term alone is a smooth radial field,
    # so its contour is nearly circular; 0.1-0.2 breaks the coast into
    # fractal detail without changing the number of major continents.
    # 0 = smooth seed contour.
    continent_coast_warp: float = 0.0
    # Frequency multiplier of the coast-warp fBm relative to the base crust
    # noise.  Higher values add smaller bays and headlands instead of
    # continent-scale wobble: 4 gives broad lobes, 16 gives coastline detail.
    continent_coast_warp_freq: float = 4.0
    # Coast-detail perturbation for connected per-plate growth: a zero-mean
    # fBm at 50-300 km wavelengths added to the growth priority, so the quota
    # contour does not follow a smooth score isocline.  The quota (area) and
    # connectivity are unchanged.  0 disables it.
    continent_coast_detail_amplitude: float = 0.0
    continent_coast_detail_scale_km: float = 150.0
    # Nucleated crust thickness field (random-world tectonics P1).  When
    # enabled, continental crust is the area above a thickness contour of a
    # single global field built from continent-scale nuclei, and every cell
    # stores `crust_thickness_km`.  This replaces the per-plate fBm/quota
    # assignment; `crust_connected_per_plate` is ignored on this path.
    crust_thickness_field_enabled: bool = False
    # Peak thickness at a nucleus centre.  Earth cratons are 35–42 km.
    crust_nucleus_peak_thickness_km: float = 38.0
    # Thickness at the continent-ocean boundary (the threshold contour).
    crust_nucleus_min_thickness_km: float = 15.0
    # Radial profile exponent: 1 is linear, <1 keeps a broad craton plateau and
    # a short marginal taper.
    crust_nucleus_profile_power: float = 0.6
    # Each continent is a chain of sub-nuclei, not one radial disc.  More
    # sub-nuclei give more lobes and peninsulas; elongation controls how
    # stretched each chain is.
    crust_nucleus_harmonics: int = 12
    # Multiplier on the k>=2 Fourier amplitudes.  The low-order terms set the
    # overall elongation; this gain adds the mid-scale bays and peninsulas that
    # make a continent-ocean boundary read as Earth-like rather than elliptical.
    crust_nucleus_mid_harmonic_gain: float = 1.0
    # Carve broad bays into nuclei whose Fourier boundary is clipped by the
    # neighbour-distance cap.  Without this, a strongly elongated clipped
    # nucleus reads as a plain ellipse.  0 disables the correction.
    crust_nucleus_clip_bay_strength: float = 0.0
    # Local field noise for every nucleus, applied after the neighbour cap.
    # Its wavelength is scaled by that nucleus's own radius, so microcontinents
    # and satellites get the same shape perturbation as main continents.
    crust_nucleus_local_warp_amplitude: float = 0.0
    crust_nucleus_local_warp_scale_factor: float = 0.6
    # Minimum magnitude for Fourier orders 3–5.  Stops a nucleus from
    # collapsing to an ellipse when the random draw for those orders is near
    # zero; higher orders stay unforced to avoid star-shaped arms.
    crust_nucleus_harmonic_floor: float = 0.0
    # Interior craton sub-cores: each main nucleus gets this many secondary
    # thickness peaks.  They create internal highs and saddles without moving
    # the COB, so a continent is not one smooth dome.
    crust_nucleus_subcore_count: int = 0
    crust_nucleus_subcore_strength: float = 0.3
    crust_nucleus_subcore_radius: float = 0.35
    # Compound-continent satellites: small independent Fourier nuclei offset
    # from the main seed.  Their union gives an irregular multi-lobed outline
    # without the radial arms of a single high-harmonic star.
    crust_nucleus_satellite_count: int = 0
    crust_nucleus_satellite_min: int = 1
    crust_nucleus_satellite_max: int = 3
    crust_nucleus_satellite_strength_min: float = 0.55
    crust_nucleus_satellite_strength_max: float = 1.0
    crust_nucleus_satellite_radius: float = 0.45
    crust_nucleus_satellite_offset: float = 0.65
    # Independent microcontinents (Zealandia/Madagascar scale).  Count is
    # sampled in [min,max] and each area is sampled as a fraction of the
    # planet surface; 0 count disables the tail.
    crust_microcontinent_min: int = 0
    crust_microcontinent_max: int = 3
    crust_microcontinent_area_min: float = 0.001
    crust_microcontinent_area_max: float = 0.008
    # Nested microcontinent sampling policy:
    #   {"strategy": "tail|random", "count": {"min":..,"max":..},
    #    "area": {"min":..,"max":..}, "placement": "random"}
    crust_microcontinent_sampling: dict[str, Any] = field(default_factory=dict)
    crust_nucleus_elongation: float = 0.35
    crust_nucleus_radius_factor: float = 0.30
    # Each nucleus gets a random long/short-axis ratio.  A Fourier star with
    # only radial harmonics stays too circular; the tangent-plane stretch turns
    # the nucleus into an elongated body before harmonics add bays.
    crust_nucleus_aspect_min: float = 1.25
    crust_nucleus_aspect_max: float = 2.2
    crust_nucleus_warp_angle: float = 0.4
    crust_nucleus_warp_radial: float = 0.0
    # Edge-warp amplitude and wavelength of the field.  The warp makes the
    # thickness contour fractal instead of a smooth seed isocontour.
    crust_nucleus_edge_warp: float = 0.08
    crust_nucleus_edge_warp_scale_km: float = 600.0
    # Medium-scale coastline meander (bays and peninsulas at ~1,000–2,000 km),
    # independent of the radial Fourier lobes so it adds sinuosity without
    # creating star-shaped arms.
    crust_nucleus_coast_meander: float = 0.0
    crust_nucleus_coast_meander_scale_km: float = 1500.0
    # With the global crust field, assign continental crust per plate quota
    # (each plate's inferred fraction) rather than one global top-N: this keeps
    # the field continuous across plate boundaries while honouring the kinematic
    # lithology inference.  Requires crust_kinematic_inference.
    crust_plate_quota: bool = False
    # Connected per-plate continents: each plate's inferred continental
    # fraction is realised as ONE connected craton body grown inside that
    # plate.  A plate can therefore carry several assembled cratons, but not
    # two separate large landmasses on opposite margins, which the global
    # field otherwise allows.  Requires crust_kinematic_inference.
    crust_connected_per_plate: bool = False
    # Rift-drift margins: on divergent boundaries between two continental
    # plates, stretch the margin on both sides with one shared along-strike
    # distance profile, so the two margins are conjugate (South America/Africa
    # style) rather than independently grown.  The pre-rift coast is the more
    # seaward of the two current coasts; the less stretched side is thinned
    # back to it and loses the band between, while no new land is created.
    crust_rift_margins: bool = False
    crust_rift_noise_km: float = 300.0
    crust_rift_noise_scale_km: float = 900.0
    crust_rift_max_km: float = 4000.0
    # Crust thickness model for the conjugate margin pass: unstretched
    # continental thickness, the thickness at which thinned crust becomes
    # oceanic, and the inland width of the stretched margin beyond the new COB.
    # The rift axis stretches the margin (β = h0/h); the COB is the h = h_c
    # isocontour, so no binary coast line is moved and no land is created.
    crust_rift_thickness_km: float = 35.0
    crust_rift_cob_thickness_km: float = 15.0
    crust_rift_taper_km: float = 350.0
    crust_rift_max_coast_km: float = 500.0
    crust_rift_max_asymmetry_km: float = 600.0
    crust_rift_max_beta: float = 10.0
    # Per-pair cap on how much continental crust one conjugate margin pair
    # may remove, as a fraction of the pair's two plates' continental area.
    # 0 disables the pass; 0.1 keeps a single boundary from carving a whole sea.
    crust_rift_max_loss_fraction: float = 0.1
    # Absolute per-pair cap as a fraction of the planet's surface, so a pair
    # with a very large continental area still cannot carve a whole sea.
    crust_rift_max_loss_surface_fraction: float = 0.0025
    # Continent cleanup: continental components smaller than this fraction of
    # the surface are converted to oceanic crust (small continental fragments
    # are rare on Earth; most small islands are oceanic arcs/hotspots).  0 off.
    continent_min_area_fraction: float = 0.0
    # Continent-plate coherence: after the crust field is assigned, each large
    # continental component is welded to its dominant plate.  This removes
    # arbitrary plate boundaries through craton interiors; the remaining
    # boundaries follow the continent margin.  It is a geometric coherence
    # pass, not a kinematic reconstruction.
    continent_plate_coherence: bool = False
    continent_plate_group_min_area_fraction: float = 0.01
    # Maximum number of plates retained inside one large continental
    # component.  1 reproduces the original whole-continent weld; 2–3 keep
    # intracontinental collision/rift boundaries instead of erasing them.
    # Plates outside the retained set are merged into the nearest retained
    # plate inside the same component.
    continent_plate_max_per_group: int = 1
    # Minimum share of a continental component's area for a plate to be kept
    # as one of the intracontinental plates.  Smaller tags are merged into the
    # nearest retained plate, so raising the maximum does not keep slivers.
    continent_plate_min_share_fraction: float = 0.10
    # Only keep an intracontinental plate boundary when its mean crust
    # thickness is at most this value.  Thin boundaries are the weak zones
    # where a designed rift or suture can plausibly sit; thicker boundaries
    # are random cuts and are dissolved into the nearest retained plate.
    # 0 disables the filter and keeps the largest N plates regardless.
    continent_rift_max_thickness_km: float = 0.0
    # Restore oceanic microplates after continental welding.  The land
    # protection pass removes plates that lived inside continents; this pass
    # carves new small plates along major ocean margins until the roster is
    # back near ``num_plates``.  Off by default; random worlds with P2c on.
    plate_micro_restore: bool = False
    # Fraction of the surface targeted by each restored ocean microplate.
    plate_micro_restore_fraction: float = 0.002
    # Great-circle spacing between candidate microplate seats on major ocean
    # margins.  Smaller values place more, shorter bands.
    plate_micro_restore_spacing_km: float = 600.0
    # Length/width ratio targeted when carving restored ocean microplates.
    plate_micro_restore_aspect: float = 3.0
    # Small plates below this aspect are merged into their majority neighbour.
    # They would otherwise survive as round discs after carving/smoothing.
    plate_micro_min_aspect: float = 0.0
    # Thick-crust core protection.  When positive, every connected component
    # with crust at least this thick is assigned to its dominant plate before
    # the continent-coherence pass.  This keeps random plate boundaries out of
    # craton cores while still allowing boundaries through thinner shelves and
    # margins.  0 disables the protection.
    plate_core_protection_thickness_km: float = 0.0
    # Passive-margin buffer: where a provisional divergent boundary runs along
    # a continental edge, move the boundary oceanward by this many km so the
    # continental edge becomes a passive margin instead of an active rift.
    plate_passive_margin_width_km: float = 0.0

    # Crust inference from plate kinematics (observation-fit closure).
    # Continental lithosphere is buoyant and slows its plate, while spreading
    # ridges create oceanic crust, so fast plates and plates dominated by
    # divergent margins carry less continental crust, and slow
    # collision-dominated plates carry more.  When enabled, each plate's
    # continental fraction comes from its preliminary Euler pole, boundary mix
    # and plate area (plus per-plate random scatter) instead of a uniform draw;
    # the global seed field receives the same plate term.
    crust_kinematic_inference: bool = False
    # Exponential sensitivity of the per-plate continental fraction to the
    # kinematic score (0 = uniform fractions as before).
    crust_kinematic_exponent: float = 0.8

    # Sea level auto-calibration ("倒水")
    # True  = determine sea level from target land fraction (binary search on
    #         elevation × area distribution).  The elevation datum is shifted
    #         so the water surface becomes exactly 0 m, and the implied water
    #         budget is reported.
    # False = keep fixed bimodal base (continental_elevation_m /
    #         oceanic_elevation_m), sea level at 0 (current behavior).
    sea_level_auto: bool = True
    # Target emergent land fraction [0, 1] when sea_level_auto is True.
    # Earth ≈ 0.29 (29% of surface is dry land).
    #   < 0.1 → water world (only highlands emerge)
    #   0.25–0.35 → Earth-like balance
    #   > 0.5 → dry world (small seas, mostly land)
    target_land_fraction: float = 0.29
    # Sea level offset relative to the calibrated datum (metres). 0 = water
    # surface at exactly 0 m (default). −120 = glacial lowstand: cells in
    # (−120, 0] emerge as land.  Experimental knob for ice-age / critical-
    # strait scenarios; terrain post-processing and the climate land mask read
    # it, but frontend colour scales still assume a 0 m surface.
    sea_level_offset_m: float = 0.0
    # P2c plate-forced terrain correction, applied after the base boundary
    # profiles and before sea-level calibration.  Positive land-convergent
    # values raise collision belts; land-divergent values deepen rifts;
    # ocean-convergent values deepen trenches; ocean-divergent values raise
    # ridges.  All four default to 0 (no correction).
    plate_force_land_convergent_m: float = 0.0
    plate_force_land_divergent_m: float = 0.0
    plate_force_ocean_convergent_m: float = 0.0
    plate_force_ocean_divergent_m: float = 0.0
    plate_force_influence_km: float = 300.0
    # Along-strike modulation of the plate-force width.  Earth's O-C forearcs
    # and collision belts are not constant-width; 0 keeps a fixed Gaussian.
    plate_force_influence_variation: float = 0.0

    # ---- Authored geography (continent anchoring, map/geography.py) ----
    # GeographySpec loaded from geography.yaml by the engine. None = pure
    # procedural (per-plate crust fractions). When present, crust is assigned
    # from a per-cell land-bias field via global threshold instead.
    geography: GeographySpec | None = None
    # History contract, orogen part (history-contract.md §3.4): optional per-collision
    # overrides from plate_history.yaml (`collisions`, `andean_margins`), loaded by the
    # engine.  Empty = every segment uses the values derived from tectonic evolution.
    collision_overrides: list[CollisionOverride] = field(default_factory=list)
    # Plate-pair slab sides with explicit author/observation and age provenance.
    subduction_polarities: list[SubductionPolarity] = field(default_factory=list)
    # Paleo-sutures from plate_history.yaml (`sutures`), loaded by the engine: old orogens
    # stand along them (map/paleo_orogens.py).  Empty = no old orogens.
    paleo_sutures: list[AuthorSuture] = field(default_factory=list)
    # Blend weight of the authored land-bias field vs fBm texture when
    # geography is present: score = w*field + (1-w)*fbm.
    # 1.0 = hard anchors (sharp), 0.0 = pure noise (anchors ignored).
    anchor_weight: float | None = None
    # Low-frequency stochastic modulation of divergent-ridge and island-arc
    # uplift (0 = deterministic).  Multiplier range [1−v, 1+v]: some ridge/arc
    # segments emerge as main islands, neighbours stay submerged or become
    # satellite islets — hierarchical archipelagos instead of uniform chains.
    boundary_uplift_noise: float = 0.6
    # Multi-scale long-wavelength relief amplitude for continental interiors
    # (metres).  Analog of dynamic topography (mantle-driven ±500 m on Earth)
    # plus craton-scale swells; without it plate-interior continents are
    # unrealistically flat tablelands (demo-world feedback).
    continental_undulation_m: float = 600.0
    # Per-plate continental-crust floor (fraction of the plate's cells).
    # The global top-N crust threshold can leave whole plates (and their
    # neighbours) with near-zero continental crust — Earth has ~40% mostly-
    # oceanic plates, not 64%.  Plates whose mean authored bias < −0.3
    # (decisively authored ocean, e.g. the southern-ocean ring) are exempt;
    # the global land fraction is re-absorbed by sea-level calibration.
    crust_plate_floor: float = 0.10
    # Coastline attraction strength for the plate partition (§5 方案 2).  With
    # authored geography, a coastline is a plate boundary (continent ↔ ocean),
    # so the weighted Voronoi/Dijkstra partition's cell-entry cost is raised to
    # ``1 + geography_boundary_weight`` in a band around the coastline.  This
    # pins plate boundaries to continental margins instead of letting them run
    # through continent interiors / ocean basins.  0 disables the attraction.
    # Calibrated on the demo world: 1.5 gave ~29% initial coast alignment; 4.0 raises it
    # to ~38% without over-fragmenting the final plate roster (higher weights
    # barely change the post-evolution map — the tectonic centroid drift is the
    # real bottleneck — see proposal §5.7).
    geography_boundary_weight: float = 4.0

    # ---- Tectonic time evolution (Cortial et al. 2019 §4–5) ----
    # Algorithm for the forward simulation: "cortial2019" runs the Cortial
    # evolution; "" skips the tectonic stage (legacy plates-only path).
    tectonic_algorithm: str = "cortial2019"
    # Generation mode, both on the same forward path:
    #   "quick"    — present-day snapshot: shape the initial plate partition and
    #                stop at t = 0, so no time steps run.
    #   "evolving" — forward simulation for tectonic_duration_my (or
    #                tectonic_output_time_my when the user picks a snapshot).
    # Default "evolving": a world that declares a duration or step count runs
    # it, as before; quick must be opted into (the earthlike template does).
    tectonic_mode: str = "evolving"
    # Stop a forward evolution at this time (Myr) to model a user-selected
    # snapshot.  None = run the full tectonic_duration_my.  Ignored in quick
    # mode, which always stops at t = 0.
    tectonic_output_time_my: float | None = None
    # Number of time steps to simulate.  Cortial 2019 default: 125–250.
    tectonic_steps: int = 0
    # Time step duration in My.  0 = auto-scale from cell resolution
    # (Cortial 2019: δt = 2 My at 500K points; Dreamulator scales
    # automatically so the fastest plate moves ~3 cells/step).
    tectonic_dt_my: float = 0.0
    # Duration of the present tectonic configuration's evolution (My).  > 0
    # switches to duration mode: δt from the world's actual fastest plate
    # (≤ 3 cells per step), steps = duration / δt, a re-partition every step.
    # 0 keeps the step-count mode above.  Closure class: world history input.
    tectonic_duration_my: float = 0.0
    # Assumed time a boundary has already been active before t=0.  The shared
    # initial state integrates the present Euler-pole rates over this duration
    # to seed cumulative convergence/divergence, so the quick snapshot starts
    # with mature orogens and rifts instead of zero history and evolving
    # continues from the same inherited state.  0 keeps the old zero-history
    # start.
    initial_boundary_age_my: float = 0.0
    # ---- Plate rifting (Cortial 2019 §4.4) ----
    # Base Poisson rate λ₀ for plate rifting (Cortial 2019 §4.4).
    # P = λ·e^{-λ} where λ = λ₀ · A/A₀ (A₀ = world mean plate area).
    # 0 = disable rifting.  Per-step base probability × (A/A₀).
    #  With 3× cap boost + 10-step Voronoi interval, produces:
    #    0.01 → 30-40 plates at 100 steps, ~60 at 200 steps
    rift_base_rate: float = 0.01
    # Rifting rate per My (same λ semantics as rift_base_rate, but per unit
    # time so it does not depend on δt).  > 0 overrides rift_base_rate.
    rift_rate_per_my: float = 0.0
    # Number of sub-plates created per rifting event (2-4 in the paper).
    rift_min_pieces: int = 2
    rift_max_pieces: int = 3

    # Terrain synthesis
    # Algorithm selector:
    #   "cortial2019_gaussian" — symmetric Gaussian boundary effects
    #   "cortial2019_asymmetric" — asymmetric profiles + hotspots + landforms
    terrain_algorithm: str = "cortial2019_asymmetric"
    continental_elevation_m: float = 850.0
    # Broad inherited relief on continental crust at t=0 (world-start uplands):
    # zero-mean fBm at `initial_relief_scale_km`, amplitude in metres.  This is the
    # initial condition shared by quick and evolving modes, representing topography
    # inherited from the world's pre-history rather than built by the 76 Myr run.
    initial_relief_amplitude_m: float = 0.0
    initial_relief_scale_km: float = 2500.0
    initial_relief_craton_factor: float = 0.5
    # Skew the inherited field toward broad uplands with low plains between
    # them: 0 = zero-mean fBm, 1 = smoothstep(-0.1, 0.8, 1.6·fBm) as in the
    # World Orogen start-world base relief.  A positive-skewed field keeps the
    # land median low while creating a high plateau tail.
    initial_relief_skew: float = 0.0
    # Power applied to the skewed upland term; >1 makes plains broader and
    # uplands sharper (low land median, high plateau tail).
    initial_relief_skew_power: float = 1.0
    oceanic_elevation_m: float = -3800.0
    boundary_influence_km: float = 500.0
    # Per-type boundary widths (km), decoupled from boundary_influence_km (which
    # remains the propagation/influence radius).  Earth reference: divergent rift
    # ~30–80 km, transform fault ~1–5 km.  Convergent orogen width is now DERIVED
    # from the cumulative convergence (orogen_width_* below, §3.6), not a fixed
    # value.  The 51 km mesh floor clamps transform/divergent to ≥1 cell.
    divergent_width_km: float = 80.0
    transform_width_km: float = 51.0
    # Leaky transform (§3.7): a transform whose tangential fraction
    # (v_t/v_total) falls below this is oblique — it carries a normal
    # component that opens a pull-apart basin (Dead Sea −430 m, Salton
    # Trough −75 m).  Above the threshold it is treated as pure strike-slip
    # (roughness only).
    transform_leaky_threshold: float = 0.9
    # Maximum pull-apart basin depth (m) at the strongest obliquity
    # (v_t/v_total ≈ 0.7).  Scales linearly with obliquity.
    transform_leaky_basin_depth_m: float = 400.0
    # Orogen width from cumulative convergence (critical taper, Davis et al. 1983):
    # the belt width grows with the total shortening S = v_n × T (convergence rate
    # × evolution time), not a fixed value.  width = min(w_max, w_base + k × S),
    # with k depending on boundary type (continental collision ≫ subduction).
    # Earth reference: Tibet k ≈ 0.4 (1000 km width / 2500 km convergence), Andes
    # k ≈ 0.1–0.2 (200–700 km / ~3500 km).  See proposal §3.6.
    orogen_width_base_km: float = 150.0
    orogen_width_collision_rate: float = 0.35  # k for C-C collision
    orogen_width_subduction_rate: float = 0.15  # k for O-O / C-O subduction
    orogen_width_max_km: float = 1200.0
    # Continental rift-valley width from cumulative divergence (distributed
    # extension, East African Rift 50–200 km): the graben — and hence the rift
    # sea — widens with the cumulative divergence E = ∫ |v_n| dt.  See §3.6.
    rift_valley_base_km: float = 40.0
    rift_valley_rate: float = 0.06  # km of width per km of cumulative divergence
    rift_valley_max_km: float = 150.0
    # Horst-graben fault-block relief inside a continental rift (m).  Must exceed
    # the regional noise (~1200 m) to be visible; the old 600 m was buried. §3.8.
    rift_fault_block_amp_m: float = 1200.0
    # Intermontane basin (断陷) behind a wide, super-critical orogen: a depression
    # that forms by orogenic collapse (Davis 1983) on the overriding side of the
    # range, gated by belt width and along-strike chance. §3.8.
    intermontane_basin_depth_m: float = 800.0
    intermontane_basin_wide_km: float = 500.0  # belt width above which basins form
    # Dual-component boundary profile: narrow ridge (sharp crest) + wide shoulder
    # (plateau flanks).  Ridge sigma ~80 km gives recognisable linear ranges;
    # shoulder sigma defaults to boundary_influence_km for backward compatibility.
    # Set ridge_sigma_km = boundary_influence_km for the old single-Gaussian.
    boundary_ridge_sigma_km: float = 80.0  # narrow crest half-width (km)
    boundary_shoulder_strength: float = 0.3  # shoulder amplitude relative to ridge
    convergent_uplift_m: float = 4000.0
    divergent_depth_m: float = 2000.0
    # Continental rift sea gate: full divergence rate (|v_n| at the boundary,
    # cm/yr) above which a continental rift drops below sea level into a rift
    # sea (Red Sea stage); below it the rift stays a shallow graben above sea
    # level (East African Rift / Baikal).  The demo world's coherent motion gives a
    # bimodal divergence distribution (~2 and ~10 cm/yr); 6.0 splits the two.
    continental_rift_sea_rate_cm_yr: float = 6.0
    # Rift-sea along-axis shape (§3.6).  Propagating rifts show a systematic
    # along-strike stretching gradient (Vink 1982): incipient tips are narrow
    # grabens above sea level (Afar/Manda Hararo ~50 km), mature segments are
    # wide drowned seas (Red Sea 180–350 km).  A smooth low-frequency field u
    # ∈ [0,1] modulates the valley width (σ × (1 − m + 2m·u)) and tapers the
    # submergence depth toward tips, so one boundary hosts the Red Sea →
    # East-Africa phase mosaic instead of a uniform ribbon.  Epistemic class:
    # observational fit; calibration domain = Earth rift systems.
    rift_axis_modulation: float = 0.525  # width span: σ × [1−m, 1+m]
    # Lateral wander (± km) of the rift/orogen relief centre about the
    # kinematic boundary.  Rift axes localise on inherited weakness fabric,
    # stepping en-echelon between segments (Danakil step-over); orogenic
    # belts deflect in salients/recesses (Appalachian Pennsylvania salient
    # ~100 km).  Wavelength ~650 km (fBm base_freq 10).  Epistemic class:
    # observational fit; 0 = centre exactly on the boundary (old behaviour).
    rift_meander_km: float = 80.0
    orogen_meander_km: float = 70.0
    # Polar ice sheets — appended post-pass (after sea-level calibration,
    # pins, isostasy, smoothing and rivers; coastline untouched).  Thermal
    # gate: annual-mean TOA insolation below the threshold makes land
    # ice-eligible (Milankovitch control; computed from this world's
    # obliquity/luminosity/orbit so the gate latitude follows the star).
    # Continental-interior cells build a perfect-plastic dome
    # h(x) = sqrt(2τ·x/ρg) (Cuffey & Paterson 2010; τ 50–100 kPa observed);
    # maritime cells (adjacency-smoothed ocean share ≥ the threshold) get
    # local caps above the snow line only — Earth's Arctic-coast analog.
    # Calibration: Antarctic grounded-ice mean surface ~2048 m (Bedmap2).
    # Epistemic class: gate + dome = approximate derivation; snow line /
    # cap ceiling / maritime share = observational fit.  Limitation:
    # accumulation assumed sufficient; extreme poleward heat transport
    # would over-ice (cross-check: ice cells should stay < 0 °C annually).
    ice_sheet_enabled: bool = True
    # Dimensionless gate: q̄(lat)/q̄(equator) below this fraction → ice-eligible.
    # 0.50 crosses at ~67° on Earth (Antarctica in, Arctic-coast lands out)
    # and ~62° on the demo world (ε = 14.9° darkens its poles) — the gate latitude
    # follows each world's obliquity and stellar flux by construction.
    ice_sheet_insolation_fraction: float = 0.50
    ice_sheet_driving_stress_kpa: float = 40.0
    # Dome-eligible continental interior: farther than this from any sea
    # (Earth: Arctic-coast tundra < ~500 km from the Arctic Ocean; Dome A
    # ~1200 km inland).  Nearer in-gate land gets caps only.
    ice_maritime_distance_km: float = 700.0
    ice_cap_snowline_m: float = 1200.0
    ice_cap_max_m: float = 500.0
    # Per-plate random base elevation offset (creates inter-plate variation)
    plate_elevation_spread_m: float = 1500.0
    # Fraction of that offset retained by continental crust.  The offset is a
    # crude dynamic-topography term; applying it fully to a large continent
    # lowers an entire plate's land below sea level and shreds it into shallow
    # seas.  Oceanic cells keep the full offset.
    plate_offset_land_fraction: float = 0.1
    # First-order Airy isostasy for the continental base: thicker, lighter
    # crust floats higher.  The reference thickness is the area-weighted
    # continental mean, so enabling it redistributes relief without changing
    # the mean continental base.  Densities come from the crust-density field
    # and a 3300 kg/m3 mantle.
    continental_airy_enabled: bool = True
    # 0 = derive the reference from the mesh's area-weighted mean thickness.
    continental_airy_reference_thickness_km: float = 0.0
    # 1.0 = full density-contrast Airy.  The procedural thickness field is
    # relative (15–38 km), not an absolute Earth crust column; the mean base
    # still comes from continental_elevation_m.
    continental_airy_gain: float = 1.0
    # Cratons are cold, thick-rooted and resist vertical motion: their crustal
    # thickness variations are compensated by the lithospheric root and
    # long-term erosion rather than expressed as surface relief.  The Airy
    # anomaly inside craton cores is scaled by this factor (1 = no damping,
    # 0 = craton cores keep the mean base).  The calibrated default 0 treats
    # the cratonic root and long-term erosion as full compensation: craton
    # interiors stay low, while thin margins and orogens respond at full gain.
    continental_airy_craton_damping: float = 0.0
    # Tectonic isostatic thickness field, separate from the nucleated area
    # field.  The area field defines where continental crust is; its
    # inward-thickening profile would turn every craton into a dome if used
    # directly in Airy.  This field is flat at the cratonic base away from the
    # coast and tapers to a slightly thinner rift shoulder at the coast.  The
    # strong thinning of the submerged margin is handled by the shelf profile,
    # not by this land-side taper.  Closure class: observation fit (Earth
    # cratonic crust 30–40 km; land-side rifted shoulders stay within a few km
    # of the cratonic base, while the COB crust is 15–25 km under water).
    tectonic_thickness_field_enabled: bool = True
    tectonic_base_thickness_km: float = 32.0
    tectonic_margin_thickness_km: float = 30.0
    tectonic_margin_width_km: float = 200.0
    # Convergence thickening: retained shortening is converted to crustal
    # thickening and spread as a geodesic Gaussian around contact cells.
    # Peak Δt = L · t_base / (sqrt(2π)·σ); the cap represents the critical-wedge
    # strength limit beyond which shortening escapes laterally.  The Airy
    # uplift from this thickening is subtracted from the direct orogen relief
    # at combine time, so the mountain root and the mountain body are not
    # counted twice; the root kernel is broader, which widens the belt.
    # Closure class: observational fit (Earth collision shortening vs crust
    # thickness; Tibet as the capping case).
    convergence_thickening_enabled: bool = True
    convergence_thickening_width_km: float = 300.0
    convergence_thickening_max_km: float = 35.0
    # Rift thinning replaces the direct continental rift valley with an Airy
    # root of the same anomalous volume but a broader footprint.  The direct
    # valley is calibrated to Earth graben depths; spreading its negative
    # volume avoids adding an independent thinning that would shift the whole
    # land surface through the sea-level trim.  Observation fit: East African
    # and Red Sea rift widths, root broader than the graben.
    rift_thinning_enabled: bool = True
    rift_thinning_width_km: float = 200.0
    # Asymmetric mountain profile: 0=symmetric, 0.4=moderate, 1.0=extreme
    mountain_asymmetry: float = 0.4
    # Sub-grid island catalogue (map/island_catalog.py): hotspot chains, island arcs and
    # seamounts; the counts, spacings and sizes are derived or Earth-calibrated, not configured.
    # False = no catalogue (tests that need a bare surface), but hotspot chains
    # may still run independently below.
    island_catalog_enabled: bool = True
    # Hotspot chains are independent of the full island catalogue: fixed mantle
    # hotspots + plate backtracking build age-progressive seamount chains.
    # They remain available when the catalog is off and the procedural arc pass
    # is used.
    island_hotspot_chains_enabled: bool = True
    # How far back the present plate motion is traced for a hotspot chain (Myr).
    # Earth's Hawaii-Emperor chain spans ~80 Myr; short values give only a few
    # volcanoes.
    island_hotspot_backtrack_my: float = 60.0
    # Past plate motion is unknown in a procedural world.  A nonzero tilt of
    # the Euler axis at a random age produces the kind of bend seen in the
    # Hawaii-Emperor chain; 0 keeps a single small-circle track.
    island_hotspot_bend_angle_deg: float = 15.0
    # Relative jitter of the along-chain eruption interval (0 = regular).
    island_hotspot_spacing_jitter: float = 0.3
    # Effective along-chain centre spacing.  The flexural spacing (~45 km) is
    # much smaller than a 50 km cell; sampling it literally merges consecutive
    # cones into a continuous ridge.  Use a larger display spacing so the map
    # shows discrete islands with gaps, while the catalogue still records each
    # edifice.
    island_hotspot_spacing_km: float = 200.0
    # Fraction of oceanic hotspots that grow a long track.  Earth has 49
    # hotspots, but many are weak, continental, or leave only an isolated
    # volcano rather than a visible chain.
    island_hotspot_chain_probability: float = 0.55
    # Relative spread of chain age; 0 = every chain uses the full backtrack
    # window, 1 = chains can be as short as half of it.
    island_hotspot_age_variation: float = 0.6
    # Tidal heat history from tidal_heat_history.yaml (map/heat_pipe.py), loaded by the
    # engine: drives the heat-pipe volcanic provinces of a tidally heated body.  None = no
    # heat-pipe provinces.
    tidal_heat_history: TidalHeatHistory | None = None
    # Continental shelf on/off and target mean platform width (<= 0 disables
    # the stage).  Per-coast widths are drawn around this mean with a
    # log-normal spread; the COB/drowned margin can extend the result farther.
    # Active margins use 45% of the target mean, as on Earth.
    shelf_width_km: float = 150.0
    shelf_width_variation: float = 0.5
    # Shelf-break depth (m below sea level) ≈ the long-term lowstand: Earth's
    # mean break of 132 m (Shepard 1963) sits at the Last Glacial Maximum sea
    # level of −134 m (Lambeck et al. 2014).  Closure class: approximate
    # derivation; set per world from its own sea-level history.
    shelf_break_depth_m: float = 130.0
    # Coastal plain: width in km from coastline inland for gentle
    # elevation ramp-down.  Earth average: 50–100 km; wider passive
    # margins 100–200 km.
    coastal_plain_width_km: float = 100.0
    # Maximum elevation (m) for coastal plain smoothing.  Cells above this
    # are treated as coastal mountains (e.g. Andes, Big Sur) and left
    # largely untouched.  The smoothing effect fades linearly from full
    # strength at sea level to zero at this elevation.
    coastal_plain_max_elevation_m: float = 500.0
    # Run the coastal-plain pass once more after the final sea-level trim.
    # The trim/forearc can create new coastline cells after the first pass;
    # without this final pass a 3–5 km mountain can sit directly on the final
    # shoreline.
    final_coastal_smoothing_enabled: bool = True
    # Island arc height at O-O convergent boundaries (m); used only with the island catalogue
    # off (the catalogue builds arc crust and arc volcanoes, map/island_catalog.py).
    island_arc_height_m: float = 1500.0
    # Along-strike island-arc chains: width, gap and wavelength modulation.
    island_arc_width_km: float = 200.0
    island_arc_chain_scale_km: float = 1500.0
    # Along-strike spacing between volcanic centres inside one arc province.
    island_arc_spacing_km: float = 1000.0
    # Contiguous fraction of a margin that can host arcs.  The chain field
    # selects this fraction; the rest is left as a gap, so arcs form provinces
    # instead of a continuous row along every convergent boundary.
    island_arc_gap_fraction: float = 0.0
    # Minimum convergence rate (cm/yr) for an arc province.  Very slow
    # margins remain trenches without emergent volcanoes.
    island_arc_min_rate_cm_yr: float = 0.0
    # Distance of the volcanic arc axis from the trench boundary.  Arc centres
    # are sampled in the open ocean at this offset, not on the coastal cell.
    island_arc_center_offset_km: float = 250.0
    # User-facing creative multiplier for island-arc density.  1.0 leaves the
    # nominal configuration unchanged; >1 opens more of the margin to arcs
    # (smaller gap), packs provinces closer, and adds centres per province.
    island_arc_density: float = 1.0
    # Island arcs form provinces, not a continuous row along every margin.
    # Province seeds are spaced at least this far apart; each seed grows a
    # short chain of volcano centres of the requested length.
    island_arc_province_spacing_km: float = 2200.0
    island_arc_province_length_km: float = 900.0
    island_arc_province_centres_min: int = 2
    island_arc_province_centres_max: int = 6
    # Safety cap on the number of arc centres sampled per pass.
    island_arc_max_centres: int = 200
    island_arc_max_candidates: int = 3000
    # Weight of convergence rate in the arc-centre sampling.  Higher values
    # cluster volcanoes on fast/strong subduction instead of uniform spacing.
    island_arc_rate_weight: float = 1.0
    # Arc crust is thicker than abyssal ocean crust.  Shoal the local seafloor
    # toward this depth before adding the volcanic uplift, so island arcs do
    # not require 4–6 km of uplift from normal abyssal depth.
    island_arc_base_depth_m: float = 0.0
    island_arc_base_weight: float = 0.0
    # Include the subducting side as a narrow forearc/island chain.  Off by
    # default; on for worlds that need more emergent arcs.
    island_arc_include_subducting: bool = False
    # Extra arc uplift applied after the final sea-level trim.  It spends a
    # separate island-arc land budget and is not reabsorbed by the global solve.
    island_arc_post_height_m: float = 0.0
    # Interior lowlands: lower the deep continental interior (far from active
    # convergent boundaries) toward cratonic lowland elevation, so continents
    # read as "low plains + orogenic belts" instead of a uniform high plateau.
    # The bimodal continental base (850 m) has no interior-lowering stage, so
    # without this ~half of emergent land sits above 1000 m (Earth median land
    # ≈ 350–500 m).  Lowering is a smoothstep ramp from 0 at the convergent
    # (mountain-building) margin to full depth at *distance_scale_km* beyond
    # it, soft-clamped above *floor_m* (smooth maximum) so the calibrated
    # coastline is never crossed and the lowlands don't pile up at one value.
    interior_lowland_enabled: bool = True
    # Maximum lowering of the deep interior (m).  Applied only to continental
    # cells far from convergent boundaries (orogenic belts keep their relief).
    interior_lowland_depth_m: float = 600.0
    # Distance (km) from the nearest convergent boundary over which the
    # lowering ramps from 0 to full depth (smoothstep).
    interior_lowland_distance_scale_km: float = 1500.0
    # Where the ramp starts.  "orogen" (default): convergent boundary cells plus every
    # cell carrying orogen relief (active or old), so a plateau that widened hundreds of
    # km inland is an orogen and keeps the mean elevation its force-balance cap allows;
    # the craton begins where the orogen footprint ends.  "boundary": convergent boundary
    # cells only, which lowers wide plateau interiors by up to the full depth (legacy;
    # kept for worlds whose accepted terrain predates the fix).
    interior_lowland_origin: str = "orogen"
    # Zero-mean mesoscale relief on orogen-supported cells, metres of 150 km-scale relief
    # amplitude per km of orogen relief (orogen_mesoscale_relief.py).  Observation fit:
    # 75 brings plateau interiors to Tibet/Altiplano levels (240–304 m); range 50–100.
    # 0 disables (legacy, for worlds whose accepted terrain predates the stage).
    orogen_mesoscale_relief_m_per_km: float = 75.0
    orogen_relief_strength: float = 1.0
    orogen_relief_localization: float = 1.0
    # Additional band-passed relief on high plateaus that are not orogen cells.
    # Their smooth Airy/thickness cap otherwise reads as a flat tableland.
    plateau_mesoscale_threshold_m: float = 2500.0
    plateau_mesoscale_relief_m_per_km: float = 0.0
    # Along/cross-strike kernel width ratio of that relief at full strike coherence: ranges and
    # basins run parallel to the belt (Earth's 25–150 km band is strike-parallel, parallel
    # share 0.65). Numerical closure informed by internal ranges ~3–5x longer than wide;
    # 1 = isotropic.
    orogen_mesoscale_anisotropy: float = 3.0
    # Minimum post-lowering elevation above the calibrated sea surface (m).
    # 0 = sea level (the natural limit); cells below it are soft-clamped back so
    # the 0–100 m lowland band emerges naturally instead of piling at one value.
    # Orogenic/paleo-orogeny belts added downstream can still rise or carve below.
    interior_lowland_floor_m: float = 0.0
    # Depositional fill of below-sea-level interior basins.  The interior
    # lowlands can push the deep interior below the calibrated sea level; instead
    # of clamping those cells back to sea level (a flat, isolated 0 m floor),
    # deposit sediment to raise each closed basin to its spill level — the lowest
    # outlet to the global ocean — so it drains again (Landlab SinkFiller /
    # Tucker et al. 2001).  A fraction of basins are left below sea level as
    # endorheic lakes, marked later by hydrology.mark_closed_basin_lakes.
    deposition_enabled: bool = True
    # Fraction of below-sea-level basins left unfilled as endorheic lakes.
    lake_fraction: float = 0.2
    # Lake surface depth below the calibrated sea level (m).  Reference:
    # Caspian Sea −28 m, Dead Sea −430 m, Great Salt Lake −1280 m.
    lake_depth_m: float = 50.0
    # Fraction of a closed below-sea basin's area left as a lake after the
    # basin is filled to its spill level.  The remaining area becomes land;
    # large endorheic seas are filled rather than left as one giant lake.
    # Observation fit: Earth's endorheic basins are mostly sediment-filled,
    # with lakes occupying a small fraction of the basin floor.
    closed_basin_lake_fraction: float = 0.05

    # Large-scale hillslope diffusion on the surface grid
    # (mesh_surface_process.py).  The diffusivity is an *effective* value for
    # topography at the 100 km scale, not soil creep.  Calibration (observation
    # fit at the mesh scale): at Earth gravity and a 20 Myr history window,
    # 50 m²/yr attenuates sub-200 km roughness while keeping the 300+ km
    # mountain belts; the orogen-decay estimate of 300 m²/yr also erased the
    # 500 km scale and cut interior relief by half.  Flux scales with surface
    # gravity; a precipitation factor waits for a two-pass build because
    # terrain runs before climate.  0 disables the stage.
    hillslope_diffusion_enabled: bool = True
    hillslope_diffusivity_m2_yr: float = 50.0
    # Relaxation window in Myr.  0 derives it from the world's declared
    # tectonic history: evolving uses the simulated time, quick uses
    # initial_boundary_age_my (prior boundary history at the t=0 snapshot).
    surface_diffusion_time_myr: float = 0.0

    # Noise
    noise_scale: float = 2.0
    noise_octaves: int = 6
    noise_persistence: float = 0.5
    noise_lacunarity: float = 2.0
    # Anisotropic noise: stretch fBm along boundary strike direction.
    # 0 = isotropic; 0.3 = subtle ridges; 1.0 = strong linear features.
    noise_anisotropy: float = 0.3
    noise_amplitude_land_m: float = 900.0
    noise_amplitude_ocean_m: float = 450.0
    # Low-frequency regional noise (large-scale variation within plates)
    regional_noise_scale: float = 0.5  # much lower than detail noise_scale
    # Regional noise amplitudes should be ~1.5–2× the detail noise so
    # broad intra-plate swells are visible even on high-elevation plates
    # (plate_elevation_spread_m can push base elevation to 2000m+).
    regional_noise_amplitude_land_m: float = 1800.0
    # Damp high-frequency land noise away from active plate boundaries.  The
    # craton interiors should be broad low plains, not a white-noise field.
    interior_noise_floor: float = 0.35
    interior_noise_distance_scale_km: float = 1200.0
    regional_noise_amplitude_ocean_m: float = 1200.0

    # Climate simulation (Phase 3A: Energy Balance Model + wind + precipitation)
    # Stellar / orbital inputs for EBM
    stellar_luminosity_sol: float = 1.0  # L_sun (1.0 = Sun)
    stellar_temperature_k: float = 5772.0  # host star T_eff (K) for spectral ice albedo
    orbital_distance_au: float = 1.0  # AU
    axial_tilt_deg: float = 23.44  # obliquity
    # Atmosphere
    atmosphere_factor: float = 1.0  # greenhouse multiplier (1.0 = Earth, 0 = none)
    lapse_rate_c_km: float = 6.5  # moist adiabatic lapse rate (°C/km)
    # True = temperature-dependent Γ (moist_lapse_rate): warm ~4.7, cold 6.5
    # °C/km.  Default True (same physics for every world) — the station-implied
    # effective surface lapse splits along temperature, not latitude.  The
    # former subtropical hard band (subtropical_lapse_* + subtropical_dry_
    # warming_c) was removed 2026-09-11: its [15°, 35°] edges printed artificial
    # step lines across Tibet/Andes/Rockies, and both anchor values were wrong
    # (1.5 too shallow in-band, 6.5 too steep in the tropics).
    variable_lapse_rate: bool = True
    lat_gradient_c: float = 40.0  # equator-to-pole temperature difference (°C)
    # Circulation cell boundaries (3A.3a).  Earth: Hadley 0–30°, Ferrel 30–60°,
    # Polar 60–90°.  Slow rotators (weak Coriolis) get an expanded Hadley cell
    # and stronger meridional heat transport → smaller lat_gradient_c.
    # P3 (2026-09-16): hadley_extent_deg = 0 means *derive* — the Held-Hou
    # thermal-Rossby scaling φ_H ≈ R_t^(1/2) with Δ_H from the model's own
    # radiative-equilibrium contrast (climate_physics.hadley_extent_from_rotation).
    # An explicit value pins the extent: pin 30 to reproduce the Earth baseline
    # exactly; pin 90 for the GCM-evidenced global-cell regime (the demo world, whose
    # axisymmetric derivation only reaches ~60° — escape hatch, see the
    # function docstring).  The engine clamps polar_cell_start to ≥ extent.
    hadley_extent_deg: float = 0.0  # Hadley poleward boundary (°); 0 = derive (Held-Hou)
    polar_cell_start_deg: float = 60.0  # Polar cell equatorward boundary (°)
    # 3A.3a: slow-rotation meridional transport
    auto_lat_gradient: bool = False  # True = compute lat_gradient_c from Ω (Kaspi 2015)
    # Earth reference equator-to-pole ΔT used by the Ω-scaled gradient
    # (lat_gradient_from_omega).  A calibration value (~45–50 °C for Earth),
    # not a derived constant — lower it to flatten the gradient (warm poles).
    lat_gradient_earth_c: float = 45.0
    diffusive_heat_transport: bool = False  # True = graph Laplacian heat diffusion
    # 1D Energy Balance Model (North 1975 / climlab.EBM): replaces the sin² +
    # graph-diffusion temperature profile with the steady-state solution of
    #   0 = D d/dx[(1−x²) dT/dx] + Q(x)(1−α) − (A + B·T),   x = sin(φ)
    # solved spectrally in Legendre polynomials.  Q(x) is the annual-mean
    # insolation (obliquity/orbit-dependent), D the meridional diffusion
    # (rotation-scaled by the caller), (A + B·T) the linear OLR (Budyko 1969).
    # A is calibrated internally so the global-mean temperature matches the
    # equilibrium + greenhouse chain — it is not a free knob.
    ebm_1d: bool = False  # True = solve the 1D EBM (else legacy sin² + diffusion)
    ebm_olr_b_wm2k: float = 2.0  # linear OLR coefficient B (W/m²/K)
    ebm_diffusion_wm2k: float = 0.35  # meridional diffusion D (W/m²/K), Earth ΔT ≈ 41 °C
    # Land-only meridional transport (the atmospheric fraction).  The atmosphere
    # carries ~75–80% of Earth's poleward heat transport (the ocean ~20–25%,
    # Trenberth & Caron 2001), so land — with no ocean currents — sees only the
    # atmospheric ~75%: D_land ≈ 0.75·D_total.  A smaller D makes land follow the
    # local insolation more closely: warmer subtropics (BWh stays hot) and colder
    # poles — the annual-mean continentality contrast that the 1D EBM's zonal mean
    # washes out.
    ebm_diffusion_land_wm2k: float = 0.28
    # Held-Hou subsidence warming (4.2): the Hadley cell's descending branch
    # adiabatically warms the subtropical surface, so the diffusive EBM — whose
    # meridional transport is purely down-gradient (diffuses heat poleward OUT
    # of the warm subtropics) — under-heats the subtropics by ~6–7 °C (Sahara
    # 21 vs 27–28 observed).  Within the Hadley cell the overturning homogenises
    # the temperature toward the cell's area-weighted mean (Held & Hou 1980
    # "equal-area" constraint), so the land temperature is relaxed toward that
    # mean, tapering off at the cell edge.  Land-only (the ocean already carries
    # the SST profile).  1.0 = full homogenisation, 0 = off.
    subsidence_warming_c: float = 1.0
    # 3A.3: ice-albedo feedback
    ice_albedo_feedback: bool = False  # True = ice/snow → higher albedo → cooler
    ice_albedo_max_cooling_c: float = 8.0  # max additional cooling from full ice cover (°C)
    ice_albedo_threshold_c: float = -5.0  # T below which ice albedo activates
    # Wind
    wind_blocking_height_m: float = 3000.0  # mountains above this block wind
    # (Monsoon ΔP column coupling is no longer a config knob: since M4
    # 2026-09-14 the lowland projection factor is derived from cited
    # physical constants — BL-mean amplitude ratio and heat-low depth — in
    # engine/monsoon_circulation.py.)
    # ④ Stationary-wave response (subtropical-high longitudinal structure).
    # Linear steady barotropic vorticity solve on the model's own latent-
    # heating divergence (Sardeshmukh & Hoskins 1988 RWS; Rodwell & Hoskins
    # 2001).  ΔSLP = ρ·f·ψ' enters the pressure-anomaly field before the
    # existing smoothing → gradient → boundary-layer-wind chain; two-pass
    # fixed point, under-relaxed.  **v1 FALSIFIED 2026-09-13 → default
    # OFF**: the surface-T thermal-wind basic-state proxy falls below the
    # fidelity the mechanism needs — the R&H signature appeared only with
    # an unphysical polar basic state, and every guarded configuration
    # regressed global P (R² 0.354→0.20) with the Sahara *wetter*.  Code +
    # tests kept for v2 (needs a real upper-level basic state: two-layer
    # Gill / baroclinic).  Chain: proposal §2 「定常波响应」 + module docstrings.
    stationary_wave_enabled: bool = False
    # r⁻¹: literature convention (S&H 1988), same order as the moisture τ=9d — NOT a tuning knob
    stationary_wave_damping_days: float = 10.0
    stationary_wave_relaxation: float = 0.5  # fixed-point under-relaxation between the two passes
    # ④ v2 two-level Gill response (Lee, Wang & Mapes 2009, J. Climate 22:272,
    # doi:10.1175/2008JCLI2303.1): two-mode (barotropic + baroclinic) steady
    # linear model on the wave grid — solves the upper/lower structure directly
    # from the heating, structurally bypassing the surface-T thermal-wind proxy
    # that falsified v1 (resting basic state ⇒ exact Matsuno-Gill, paper Case-1;
    # the paper shows the baroclinic response is largely background-flow
    # insensitive).  Basic state = zonal means (surface wind + thermal-wind
    # shear) — zonal averaging removes the bin-noise/topography contamination
    # that killed v1.  Consumption: mid-level w from the baroclinic mode feeds a
    # LAND k_rain subsidence-drying gate (mass-conserving, §5-α-style; the wind
    # field stays pass-1 — v1's 1/f BL-wind amplification path is severed).
    # Solver: longitude-rFFT block-diagonal in zonal wavenumber k (zonal basic
    # state ⇒ operator longitude-independent).  Parameters c_g=60 m/s,
    # γ=(2d)⁻¹, r₁=(10d)⁻¹, r₀=(20d)⁻¹, A=1e6 m²/s are paper values (module
    # constants, not knobs).  Mutually exclusive with stationary_wave_enabled.
    stationary_wave_v2_enabled: bool = False  # flip to True after earth+demo acceptance
    # ── Wet monsoon-trough SLP closure (W-supply route round 1, 2026-09-24) ──
    # The deep-convective latent heating Q = L_v·P forces the validated
    # two-mode solver (stationary_wave_two_level); the baroclinic geopotential
    # φ̂ maps hydrostatically onto an SLP wet component (δp_s = c·φ̂, all-
    # constant derivation — see wet_trough_slp_anomaly) added to the thermal
    # ΔP before the smoothing → gradient → boundary-layer-wind chain, and the
    # moisture budget re-runs on the updated winds (damped Picard).  This is
    # the supply-route closure the prescribed-ΔP intervention confirmed as
    # the routing lever (2026-09-23, H1/H4): land AND ocean convective heating
    # enter Q.  Literature: Boos & Kuang 2013 (deep precipitating convection
    # maintains the monsoon trough), Chiang et al. 2001 (elevated heating
    # dominates the tropical surface-wind response), Gill 1980 (Rossby low NW
    # of off-equatorial heating — the Ganges wind-direction fix).  Mutually
    # exclusive with both ④ paths (one closure per round; the ④ v2 gate can
    # later compose off the same solve if both survive acceptance).
    # GW6 product candidate (round-6 acceptance 9✓/3✗, 2026-09-24): the four
    # monsoon boxes land within ±25% of obs for the first time (Ganges 0.95×),
    # W contrast 0.97→3.2-4.2 (gate-unlock criterion met), Sahara 435→327,
    # Köppen distribution match +9.7pp / Group R² 2.1×; demo-world regression all
    # guards pass.  **Default OFF = speed gate not met**: 6.4× baseline build
    # Default ON (2026-09-27 user ruling): the measured cost is 2.9× (1091 s
    # earth; the old 6.4× figure predates D1), which the user exempted from the
    # ≤2× release bar — S1-S4 speed work is registered at raised priority.
    # The loop has no fixed point: its gain exceeds one, the amplitude cap
    # bounds the pressure increment but not the precipitation, and the pass
    # count is a stopping point fitted on Earth (epistemic class: observation
    # fit, calibration domain Earth).  Two passes scored κ −4.3 pp; ten passes
    # lower the equal-weight Köppen class agreement from 26.0% to 18.3% and the
    # wet-season phase match from 48.7% to 37.6%, so three sits near the best
    # stopping point (2026-11-02, climate-engine-round.md §3.3).  The demo world's
    # same-physics regression PASS (island/mountains/ledger all held).  Known
    # accepted residual: the West-Africa corridor family (Sahara/Sahel
    # overshoot, spurious wet-trough over the Sahara, Guinea overshoot) is
    # registered as a single-layer-framework limitation — three independent
    # mechanism routes were falsified inside this framework.  Full record:
    # docs/design/proposals/climate/climate-layer-improvement.md §5 and
    # docs/design/profiling.md §2.1.
    wet_trough_enabled: bool = True
    wet_trough_relaxation: float = 0.5  # Picard under-relaxation of the ΔP wet increment
    wet_trough_iterations: int = 3  # moisture-budget re-solves after pass 1 (round-6 config)
    # Heating weight mode: "total" | "pickup".  "pickup" multiplies Q by the
    # NPH09 convective-pickup factor f(W/W_sat) — the deep-convective share
    # (a subsaturated drizzling column does not heat the free troposphere;
    # pre-registered ablation arm for the desert self-reference problem —
    # the model's Sahara P bias feeds a spurious −2.5 hPa trough, probe
    # 2026-09-24).
    wet_trough_heating_weight: str = "total"
    # Round 7: ω-gate composition off the SAME two-mode solve (registered as
    # the ④ v2 upgrade path — "a future ④ v2 gate can compose off the same
    # solve").  The wet trough's solver pass yields mid-level w for free;
    # subsidence_rainout_gate turns it into a mass-conserving land k_rain
    # suppression over the Rodwell–Hoskins descent tongue (Sahara/Sahel/Mid-
    # East, monsoon-heating west side).  The 2026-09-17 calibration found no
    # signal because the forcing was self-referential (model's own desert wet
    # bias as heating); the unlock precondition ("supply-side desert P bias
    # fixed") is met by the wet trough + pickup gate (round 6: Sahara 435→327,
    # GW6).  Knots unchanged for round 7 (conservative weak slope); re-calib
    # via diagnose_desert_wetness --wave-gate after the A/B shows the signal.
    wet_trough_omega_gate_enabled: bool = False  # round-7 experiment flag
    # ── Cross-equatorial monsoon couplet (D-line ④, 2026-09-29) ──
    # Ocean-side monsoon-regime SLP response to the land trough (Anderson
    # 1976 source-sink configuration): the winter-hemisphere descent-arm
    # high + the offshore trough extension, amplitude anchored to the
    # sector's own land-trough depth (15-30° summer band), shapes from the
    # observed Somali-sector anatomy.  Composed inside the wet-trough Picard
    # (recomputed each pass from the current trough state), blended by the
    # same equatorial-degeneracy taper (1−w_eq) as the wet increment.
    # Design/acceptance: docs/design/proposals/climate/climate-layer-improvement.md.
    monsoon_couplet_enabled: bool = False
    # The legacy uniform cross-equatorial westerly belt (ε_u·Ω·a, all
    # longitudes) — the couplet replaces it (H3: the belt's SCS contribution
    # moves to the couplet's offshore extension).  Default on until the
    # couplet passes acceptance, then retire.
    cross_equatorial_belt_enabled: bool = True
    monsoon_couplet_sector_width_deg: float = 40.0
    # Precipitation
    evaporation_base_mm: float = 1000.0  # annual evaporation at 15 °C ocean (energy-limited)
    itcz_lag_days: int = 30  # ITCZ lag behind subsolar point (thermal inertia)
    # Soil-water bucket (CLIM-02 bucket, astra §2.3): land ET draws on a
    # finite store with cross-month memory instead of the memoryless monthly
    # Budyko estimate.  Capacity = root-zone available water (an author-facing
    # world parameter; default = Manabe 1969's canonical 150 mm).  Snow store
    # is out of scope in v1 (all P enters as liquid).
    soil_bucket_enabled: bool = True
    soil_water_capacity_mm: float = 150.0
    # Mid-latitude storm-track amplitude (baroclinic cyclones), mm/yr at Earth
    # calibration (∇T=45°C, Ω=1, evap=1000).  The actual amplitude scales with
    # ∇T × Ω^0.3 × evap (see _compute_precipitation_monthly_budget).  Set to 0
    # to disable storm tracks (e.g. slow rotators in the single-Hadley-cell
    # regime, where baroclinic eddies do not form).
    storm_track_amplitude_mm: float = 900.0
    storm_track_kappa_enhancement: float = 3.0  # eddy diffusivity × at the storm peak
    # §5-α SST convection gate (WTG): k_rain × f(SST − 5°-band mean) over the
    # ocean — cold-anomaly water (upwelling / eastern boundary currents) has
    # its rainout efficiency collapsed and the moisture re-rains over the warm
    # pool (mass-conserving).  Knots are GPCP-calibrated constants in
    # climate_physics.sst_convection_gate; warm anomalies are never suppressed.
    sst_convection_gate_enabled: bool = True
    # §5-β convective pickup gate: k_rain × f(W/W_sat) everywhere (land AND
    # ocean).  The observed rainout efficiency τ = W/P varies by 15-20×
    # (deep-desert ~150 d vs convective regions 7-10 d) while the engine's
    # base is a uniform 1/9 d — the desert column rains out every nine days
    # and transit-ocean moisture leaks away en route.  Precipitation is a
    # critical phenomenon of column water (Neelin, Peters & Hales 2009, JAS
    # 66:2367: 〈P〉 = a(w−w_c)^β·H(w−w_c), β≈0.23, 95% of rain above 0.8w_c;
    # land criticality is lower than ocean — Schiro 2016 / Ahmed 2017), so
    # k_rain is suppressed below the criticality x = W/W_sat.  Land+ocean is
    # load-bearing: gated transit oceans keep their moisture, raising W
    # downstream until monsoon-land columns cross criticality and rain
    # (self-release = the SOC behaviour NPH09 document; land-only severs the
    # supply loop).  The gate applies iterate-once per solve (pass-1 W₀ sets
    # the factor, the month/annual solve is re-run — every solve stays
    # linear).  Knots and f_min = 9d/150d are module constants in
    # climate_physics.convective_pickup_gate (calibrated via
    # diagnose_desert_wetness --pickup-gate), not knobs.  Cold regions are
    # exempt by construction (x = W/W_sat ≈ 1); the §5-α SST gate covers the
    # cold-tongue family where x saturates (no overlap).
    # Round-6 recalibrated knots; calibration domain = the post-supply-fix W
    # regime, so the gate requires wet_trough_enabled (simulate_climate raises
    # otherwise — on the unfixed W field everything collocates at x≈0.16-0.18
    # and the ramp strangles the monsoon lands, the 2026-09-17 failure).
    # Default OFF together with the wet trough (same speed gate — see the
    # wet_trough_enabled comment).
    convective_pickup_gate_enabled: bool = False
    # Turbulent moisture diffusivity κ (m²/s) in the mass-conserving water-vapour
    # budget.  Atmospheric eddy diffusivity is ~1e6 m²/s; this spreads the ITCZ
    # rain belt to the observed ~10° width (diffusion length √(κτ) ≈ 900 km).
    # Calibrated down from the physical 1e6 (which over-transported ocean
    # moisture onto land ~2× the observed ~268 mm/yr).  Shared across worlds.
    moisture_diffusivity_m2s: float = 1e6
    # Sub-planet hemisphere warming (for satellites tidally locked to a gas giant)
    sub_planet_warming_c: float = (
        0.0  # °C warming on the sub-planet side (e.g. 1.0 for the demo world)
    )
    sub_planet_longitude_deg: float = 0.0  # longitude of the sub-planet point
    sub_planet_latitude_deg: float = 0.0  # latitude of the sub-planet point (0=equator)
    # Seasonality (3A.2): seasonal energy-balance model (North & Coakley 1979).
    # T_amp = ΔQ_ω(1−α) / sqrt(B_eff² + (ωC)²), with B_eff = B_rad + 6D — the
    # explicit meridional heat transport for the dominant quadrupole seasonal
    # mode, reusing ebm_olr_b_wm2k (B_rad) and ebm_diffusion_wm2k (D) — no
    # separate damping knob.  See engine/climate_seasonality.py + energy_balance.md §5.
    seasonal_land_heat_capacity: float = 2.0e7  # land+atmosphere (J/m²/K)
    seasonal_ocean_heat_capacity: float = 2.0e8  # ocean mixed layer 50 m (J/m²/K)
    # Inland-lake heat capacity (J/m²/K): a freshwater lake's seasonal epilimnion
    # (~10 m mixed layer) sits between the land's thin soil+atmosphere layer and
    # the ocean's 50 m mixed layer — continental amplitude, but moderated by the
    # water's thermal inertia.  ~4×10⁷ J/m²/K ≈ ρ_w·c_p·10 m.
    seasonal_lake_heat_capacity: float = 4.0e7
    # Directional maritime-moderation e-folding length (km).  Each land cell's
    # monthly temperature is relaxed toward its *upwind* ocean's monthly
    # temperature, decaying over this distance (4.1-B).  ~1500 km captures the
    # westerlies carrying the Atlantic's small-amplitude seasonal cycle into the
    # Eurasian interior (Moscow ~-25 → ~-12 °C winter).  0 disables the preset.
    maritime_advection_scale_km: float = 1500.0
    seasonal_coastal_scale_km: float = 250.0  # maritime-moderation e-folding length
    coastal_moderation_scale_km: float | None = None  # None = derived
    # (climate_seasonality.coastal_moderation_scale_km ≈ 420 km, BL-advection
    # picture); set explicitly to override the derivation for a world.
    # Seasonal ice-albedo feedback: a cell whose summer never melts keeps the
    # snow/ice albedo and reflects the summer insolation, shrinking its seasonal
    # amplitude — distinguishes the ice cap (EF, frozen) from the subarctic
    # (Dfc, melts each summer).
    seasonal_ice_albedo: bool = True
    ice_albedo_surface: float = 0.7  # snow/ice albedo
    seasonal_ice_threshold_c: float = 0.0  # summer T below which a cell stays frozen
    eccentricity: float = 0.0  # heliocentric orbit eccentricity (resolved from stellar.yaml)
    perihelion_day: float = 0.0  # day of perihelion passage (season phase reference)

    # Ocean
    ocean_currents_enabled: bool = True  # compute wind-driven surface currents (3A.3)
    ocean_drag_coefficient: float = 1.2e-3  # surface drag C_D
    ocean_mixed_layer_depth_m: float = 50.0  # H_ml (m)
    ocean_bottom_friction_s: float = 1e-6  # Stommel R (s⁻¹), tune for WBC ratio
    ocean_sst_advection_days: float = 70.0  # τ: surface SST adjustment time (days)
    ocean_temperature_diffusivity: float = 5.0  # D₀: wind-biased graph diffusion
    ocean_coastal_influence_km: float = 500.0
    ocean_upwelling_enabled: bool = True

    # Export
    export_width: int = 4096
    export_height: int = 2048

    # High-resolution elevation truth (map/terrain_truth.py).  Production
    # worlds (>= 100k cells) materialize it at the end of the geological
    # build; small development/test meshes skip it.
    truth_enabled: bool = True
    truth_face_pixels: int | None = None
    truth_width: int = 8_192
    truth_height: int = 4_096
    truth_block_px: int = 2_048
    truth_min_nodes: int = 100_000

    # Isostasy — physical elevation limits (see isostasy_elevation_limits.md)
    isostasy_enabled: bool = False  # clip elevations beyond continental / oceanic limits
    isostasy_max_continental_elevation_m: float = 9000.0  # Earth ~8848; lower for higher-g planets
    isostasy_max_ocean_depth_m: float = 11500.0  # Earth ~11034; can be deeper for higher-g planets

    # Ocean floor age-depth subsidence (plate-cooling model).
    # Replaces the uniform oceanic base elevation with a depth gradient: ocean
    # floor deepens with distance from mid-ocean ridges (divergent boundaries)
    # following depth = ridge_depth + coeff · sqrt(age).
    # age = max_age · d_ridge / (d_ridge + d_trench).
    ocean_age_depth_enabled: bool = False
    ocean_ridge_depth_m: float = 2500.0  # depth at mid-ocean ridge (age=0)
    ocean_subsidence_coeff: float = 350.0  # sqrt(age) multiplier, Earth ≈ 350
    ocean_max_age_myr: float = 100.0  # steady-state age (lithosphere equilibrates)
    # Quick-history ocean crust age cap.  The terrain age-depth model clamps
    # separately at ocean_max_age_myr.
    ocean_crust_max_age_myr: float = 180.0
    # Quick-history age scale: 1.0 is the literal distance / half-rate age;
    # values >1 stretch the surviving ocean floor older when the random ridge
    # network is denser than Earth's.
    ocean_crust_age_scale: float = 1.0
    ocean_max_age_depth_m: float = 5500.0  # max depth from cooling alone (no trench)

    advanced: TerrainAdvanced = DEFAULT_ADVANCED

    @property
    def effective_anchor_weight(self) -> float:
        from dreamulator.map.plate_generator import uses_material_plates

        if self.anchor_weight is not None:
            return self.anchor_weight
        return 0.35 if uses_material_plates(self) else 0.6

    @classmethod
    def from_yaml(cls, path: Path, *, world_seed: int | None = None) -> TerrainPipelineConfig:
        """Load configuration from a YAML file."""
        with open(path, encoding="utf-8") as f:
            data = yaml.load(f, Loader=_TerrainConfigLoader) or {}
        return cls.from_dict(data, world_seed=world_seed)

    @classmethod
    def from_dict(
        cls, data: dict[str, Any], *, world_seed: int | None = None
    ) -> TerrainPipelineConfig:
        """Create config from a dictionary (e.g. parsed YAML).

        Supports nested ``planet:``, ``terrain:``, ``plates:``, ``noise:``,
        ``climate:``, ``export:`` sections or flat keys. ``advanced:`` retains its hierarchy.
        ``use_world_seed: true`` inherits the world seed unless a seed is set.
        """
        flat: dict[str, Any] = {}

        # Flatten nested sections
        secs = (
            "planet",
            "terrain",
            "plates",
            "noise",
            "climate",
            "export",
            "isostasy",
            "ocean",
            "tidal",
        )
        for section in secs:
            if section in data and isinstance(data[section], dict):
                for k, v in data[section].items():
                    # Prefix section keys to match dataclass field names
                    if section in ("isostasy", "ocean", "tidal"):
                        flat[f"{section}_{k}"] = v
                    else:
                        flat[k] = v

        # Top-level keys override sections
        for k, v in data.items():
            if k not in secs:
                flat[k] = v

        # Map common aliases
        alias_map = {
            "num_cells": "num_nodes",
            "voronoi_num_cells": "num_nodes",
        }
        for old, new in alias_map.items():
            if old in flat:
                flat[new] = flat.pop(old)

        # Filter to known fields
        known = {f.name for f in cls.__dataclass_fields__.values()}
        filtered = {k: v for k, v in flat.items() if k in known}
        if world_seed is not None and flat.get("use_world_seed") is True and "seed" not in filtered:
            filtered["seed"] = world_seed

        # Convert the nested ``terrain_import:`` block into a TerrainImportRecipe.
        if isinstance(filtered.get("terrain_import"), dict):
            filtered["terrain_import"] = TerrainImportRecipe.from_dict(filtered["terrain_import"])
        if "advanced" in filtered and not isinstance(filtered["advanced"], TerrainAdvanced):
            filtered["advanced"] = TerrainAdvanced.from_dict(filtered["advanced"])

        return cls(**filtered)

    @classmethod
    def from_planet_config(cls, planet_data: dict[str, Any]) -> TerrainPipelineConfig:
        """Create config from a dreamulator Planet model dict.

        Extracts relevant fields from ``planets.yaml`` planet entries.
        """
        cfg = cls()
        if "radius_km" in planet_data:
            cfg.radius_km = planet_data["radius_km"]
        if "gravity_m_s2" in planet_data:
            cfg.gravity_m_s2 = planet_data["gravity_m_s2"]
        if "rotation_period_days" in planet_data:
            cfg.rotation_period_days = planet_data["rotation_period_days"]
        if "seed" in planet_data:
            cfg.seed = planet_data["seed"]
        # terrain sub-section
        terrain = planet_data.get("terrain", {})
        if isinstance(terrain, dict):
            for k, v in terrain.items():
                if k == "advanced":
                    cfg.advanced = TerrainAdvanced.from_dict(v)
                elif hasattr(cfg, k):
                    setattr(cfg, k, v)
        return cfg


# ---------------------------------------------------------------------------
# Spherical Coordinate Utilities
# ---------------------------------------------------------------------------


def lonlat_to_xyz(
    lon_deg: np.ndarray | float,
    lat_deg: np.ndarray | float,
    radius: float = 1.0,
) -> tuple[np.ndarray | float, np.ndarray | float, np.ndarray | float]:
    """Convert geographic coordinates (degrees) to 3D Cartesian on sphere.

    Convention: y-axis points north (up).

    Args:
        lon_deg: Longitude in degrees [-180, 180].
        lat_deg: Latitude in degrees [-90, 90].
        radius: Sphere radius.

    Returns:
        Tuple of (x, y, z).
    """
    lon = np.radians(lon_deg)
    lat = np.radians(lat_deg)
    cos_lat = np.cos(lat)
    x = radius * cos_lat * np.cos(lon)
    y = radius * np.sin(lat)
    z = radius * cos_lat * np.sin(lon)
    return x, y, z


@lru_cache(maxsize=4)
def raster_axes(height: int, width: int) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Return read-only separable unit-vector components at raster pixel centres."""
    longitude = (np.arange(width) + 0.5) * (360 / width) - 180
    latitude = 90 - (np.arange(height) + 0.5) * (180 / height)
    first, _, east = lonlat_to_xyz(longitude, 0.0)
    scale, north, _ = lonlat_to_xyz(0.0, latitude)
    axes = np.asarray(first), np.asarray(east), np.asarray(scale), np.asarray(north)
    for axis in axes:
        axis.setflags(write=False)
    return axes


def xyz_to_lonlat(
    x: np.ndarray | float,
    y: np.ndarray | float,
    z: np.ndarray | float,
) -> tuple[np.ndarray | float, np.ndarray | float]:
    """Convert 3D Cartesian to geographic coordinates (degrees).

    Returns:
        Tuple of (lon_deg, lat_deg).
    """
    r = np.sqrt(x * x + y * y + z * z)
    lat = np.degrees(np.arcsin(np.clip(y / np.maximum(r, 1e-12), -1, 1)))
    lon = np.degrees(np.arctan2(z, x))
    return lon, lat


def angular_distance_xyz(
    xyz1: np.ndarray,
    xyz2: np.ndarray,
) -> np.ndarray:
    """Angular distance (radians) between unit vectors.

    Args:
        xyz1: Shape (..., 3).
        xyz2: Shape (..., 3).

    Returns:
        Angular distance in radians.
    """
    dot = np.clip(np.sum(xyz1 * xyz2, axis=-1), -1, 1)
    return np.asarray(np.arccos(dot))


def smooth_step(
    x: np.ndarray,
    edge0: float = 0.0,
    edge1: float = 1.0,
) -> np.ndarray:
    """Hermite smoothstep: 0 below edge0, 1 above edge1, smooth between."""
    t = np.clip((x - edge0) / (edge1 - edge0), 0, 1)
    return t * t * (3 - 2 * t)


def make_equirect_grid(
    width: int,
    height: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Create latitude/longitude grids for equirectangular projection.

    Returns:
        (lat_grid, lon_grid) each shape (height, width), in radians.
        lat: +π/2 (north) at row 0 → -π/2 (south) at row H-1.
        lon: -π at col 0 → +π at col W-1.
    """
    lon_1d = np.linspace(-np.pi, np.pi, width, endpoint=False)
    lat_1d = np.linspace(np.pi / 2, -np.pi / 2, height)
    lon_grid, lat_grid = np.meshgrid(lon_1d, lat_1d)
    return lat_grid, lon_grid
