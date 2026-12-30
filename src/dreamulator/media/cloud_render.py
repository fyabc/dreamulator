"""Procedural cloud texture — layer L2 of the orbital weather-globe chain.

Requirement spec: the orbital weather-globe requirement notes.
The L1 weather pack has landed: annual cloud fractions arrive on the mesh
(frozen GCM climates), and the per-6-hour pack frames drive the conditioning
through :mod:`dreamulator.media.weather_conditioning` — one frame supplies
the cover field, the two-shell vertical split and the sub-solar point.
Per-frame winds and real cyclone tracks are still ahead: the winds still come
from the mesh's annual fields and the track set is synthetic.  Engine worlds
without GCM cloud fields keep the **placeholder cover field** derived from
annual precipitation and sea-level-pressure anomaly.  The texture synthesis
itself — spherical fBm, wind-flow domain warp, cirrus streak taps — is the
permanent part; only ``large_scale_cover`` is a placeholder.

Design notes:

* All noise is sampled in 3D at the pixel's unit-sphere position, so the
  equirectangular output is seamless at the antimeridian and has no polar
  pinch — the two classic failure modes of 2D noise on a map grid.
* The noise kernel is the terrain pipeline's per-point Perlin fBm
  (``map.noise_kernels.fbm_on_points``, numba-parallel).  The
  ``opensimplex`` package used elsewhere in the repo only offers
  grid-product sampling (``noise3array`` builds the full z×y×x volume),
  which cannot do the per-pixel domain warps this module needs.
* Wind-flow warp follows flow noise (Perlin & Neyret 2001): the sampling
  position is displaced along the smoothed surface wind, so cloud streaks
  bend with the circulation instead of lying on a static lattice.
* Cloud typing is deliberately minimal for the prototype: one billow layer
  (fair-weather cumulus / stratocumulus texture, thresholded by the cover
  field) and one cirrus layer (double-tap streaks elongated along the wind,
  strengthening with wind speed).  Cyclone morphology is layer L3
  (``media/cyclone_render.py``), composited by :func:`clouds_globe` when a
  track set is supplied.
* The globe preview is layer L5.  The legacy :func:`render_globe_preview`
  remains the fallback; the physical path is
  ``media/atmosphere_render.py`` (single-scattering Rayleigh/Mie/ozone shell,
  star-spectrum colour, layered cloud shell), selected by passing an
  :class:`AtmosphereModel` to :func:`clouds_globe`.

Epistemic status (per engine discipline §9): the noise machinery is a
standard graphics technique; the cover-field coefficients in
``large_scale_cover`` are observation-fitted placeholders used only for
engine worlds (no GCM cloud fields).  Frozen GCM climates use the model's own
``cloud_total_frac``, and the two-shell split uses the GCM low/mid versus high
cloud fractions; both are model output, not fitted tuning.  The per-frame
pack conditioning (time mean + Gaussian smoothing) is numerical stabilisation
of a model field, agreed with the GCM side — see
:mod:`dreamulator.media.weather_conditioning`.
"""

from __future__ import annotations

import json
import math
from dataclasses import asdict, dataclass
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.map.noise_kernels import fbm_on_points, worley_on_points
from dreamulator.media.atmosphere_render import (
    CIRRUS_ALTITUDE_KM,
    CLOUD_ALTITUDE_KM,
    atmosphere_summary,
)

if TYPE_CHECKING:
    from collections.abc import Sequence
    from pathlib import Path

    from dreamulator.map.models import SurfaceGrid
    from dreamulator.media.atmosphere_render import AtmosphereModel, EclipseShadow
    from dreamulator.media.cyclone_render import Cyclone
    from dreamulator.media.weather_conditioning import WeatherFrame

# ---------------------------------------------------------------------------
# Texture constants (lengths in km on the planet surface)
# ---------------------------------------------------------------------------

#: Shape layer of the billow texture: sets WHICH pixels are cloudy.  Long
#: base wavelength + low gain → continent-scale coherent masses; threshold
#: crossings of a full-bandwidth fBm are dominated by the highest octaves
#: and read as uniform crumble at disk scale (proto3/proto4 lesson).
BILLOW_WAVELENGTH_KM = 1800.0
BILLOW_OCTAVES = 4
BILLOW_GAIN = 0.45

#: Billow elongation: the shape field is averaged over two taps ± this arc
#: length along the wind (scaled by wind speed), stretching cloud masses into
#: flow-following bands — the Blue-Marble reference shows streaks/bands
#: dominating over isotropic blobs (user QA proto9).
BILLOW_STREAK_KM = 300.0  # cloud streets / frontal bands stretch along the flow
BILLOW_STREAK_REF_WIND_M_S = 10.0

#: Detail layer: fine fBm that ERODES cloud edges (Frostbite 2016 convention:
#: shape noise defines the mass, high-frequency noise carves the margins) —
#: subtractive near alpha≈0.5, leaving cores intact.  Gives frayed,
#: cauliflower-edged cloud boundaries instead of smooth cutouts.  The
#: wavelength must be a TEXTURE scale (~15 px at the 16K target grid): at
#: 220 km the "detail" was a mid-scale structure and carved visible swirl
#: notches across every mid-alpha deck (proto13 lesson).
DETAIL_WAVELENGTH_KM = 18.0
DETAIL_OCTAVES = 4
DETAIL_ERODE = 0.32

#: System-size diversity: a very-low-frequency field CROSSFADES between two
#: billow fields of different scales (big coherent systems ↔ small clusters),
#: so system size varies regionally (user QA proto10).  Crossfade, NOT a
#: spatially-varying coordinate multiplier — multiplying sample coords by a
#: field shears iso-contours into full-disk marbling (proto11–14 lesson).
SIZE_MOD_WAVELENGTH_KM = 6000.0
SIZE_SMALL_FACTOR = 3.2  # small-cluster scale = billow base / 3.2 (~560 km)

#: Deck layer: very-low-frequency (λ≈4200 km) continuous cloud SHEETS gated
#: by the cover field — the big frontal/deck systems spanning thousands of
#: km that the billow bands alone don't form (user QA proto19: no
#: planet-scale cloud systems).  Combined with the cluster layer by alpha
#: over-blend; the deck wins where both fire.
DECK_WAVELENGTH_KM = 7000.0
DECK_OCTAVES = 2
#: Deck sheet area gate: fraction of locally cloudy area (superlinear in
#: cover — deserts get ~none, storm tracks get coherent sheets).
DECK_AREA_SHARE = 0.6
DECK_AREA_EXP = 1.2
#: Deck brightness boost over the cluster alpha_max.
DECK_THICK_BOOST = 1.35
#: Deck thickness truncation (flatter than the cluster exponential).
DECK_EXP_EPS = 0.05
#: Planet-scale shield layer (very large coherent frontal systems).
SHIELD_WAVELENGTH_KM = 9000.0
SHIELD_OCTAVES = 2
SHIELD_AREA_SHARE = 0.20
SHIELD_THICK_BOOST = 1.45

FBM_GAIN = 0.5
FBM_LACUNARITY = 2.0

#: Persistence of the VISIBLE density layers (billow/detail/deck/cirrus/
#: haze).  Observed cloud radiance fields have a 1D power spectrum of
#: k^-5/3 (Cahalan & Joseph 1989, via Davis et al. 1997), i.e. a 2D slope
#: of 8/3, which for fBm means persistence 2^(-1/3) ~ 0.79; the graphics
#: default 0.5 (2D slope 4) starves mid frequencies — measured 2-3x power
#: deficit vs Blue Marble at 20-200 cycles/disk.  0.70 is the engineering
#: compromise (the observed slope is of radiance, post tau->R saturation).
#: See docs/knowledge/climatology/cloud_field_statistics.md.
DENSITY_GAIN = 0.80

#: Synoptic "weather-system" modulation: the conditioning cover field varies
#: only at mesh-cell scale (~50 km, smoothed), and thresholding it directly
#: fragments everything into uniform crumble — real skies organise into
#: coherent cloud systems (cyclones, fronts, ITCZ segments) of 1000s of km
#: with clear slots between.  A low-frequency fBm multiplies the cover field
#: (locally 0.2×–2.6×) so cloud bunches into systems at this scale.
SYNOPTIC_WAVELENGTH_KM = 2800.0
SYNOPTIC_OCTAVES = 2
SYNOPTIC_BASE = 0.2
SYNOPTIC_AMP = 2.4

#: Low-frequency fBm vector warp: bends cloud bands into swirls at synoptic
#: scale (~3500 km, the demo moon's storm-track eddy scale — the slow rotation
#: gives a deformation radius ~3× Earth's).
WARP_WAVELENGTH_KM = 3500.0
WARP_AMPLITUDE_KM = 150.0  # global swirl warp read as liquid marble (proto59 QA);
#: real flow organisation is straight streets/bands, swirls only near cyclones
WARP_OCTAVES = 2

#: Wind advection warp: sampling positions are displaced downwind by this
#: many km per (m/s) of surface wind, so texture streaks follow the flow.
WIND_WARP_KM_PER_M_S = 28.0

#: Cirrus streaks: the noise field is sampled twice, ± this arc length along
#: the wind (scaled by wind speed relative to CIRRIUS_REF_WIND), and averaged.
CIRRUS_STREAK_KM = 380.0
CIRRUS_REF_WIND_M_S = 12.0
CIRRUS_WAVELENGTH_KM = 1400.0
CIRRUS_OCTAVES = 3

#: Cover-field thresholds (placeholder for the L1 GCM layer pack — see module
#: docstring).  ``p_norm`` below the floor maps to clear sky; calibrated on
#: a GCM branch's field distribution for a global mean cover ≈ 0.24 (cirrus
#: adds a thin haze on top — Earth-for-reference satellite means run ≈ 0.67
#: including thin high cloud, but the opaque low fraction is ~0.3).
COVER_PRECIP_FLOOR = 0.50  # p_norm ≈ 0.53 ↔ ~1300 mm/yr
COVER_PRECIP_SPAN = 0.35
COVER_DP_CENTRE_HPA = 0.55  # c_dyn = clip(CENTRE - dp/SPAN, 0, 1)
COVER_DP_SPAN_HPA = 12.0
COVER_DYN_FLOOR = 0.35  # moisture leg scaled by (FLOOR + (1-FLOOR)·c_dyn)
#: Hard ceiling on the locally-modulated cover: even the ITCZ core keeps
#: ~10% clear breaks — without it the synoptic multiplier saturates whole
#: tropical belts at 1.0 and they render as solid white (user QA proto8).
COVER_LOCAL_MAX = 0.90

#: Cloud optical look: within-cloud alpha follows the density field
#: continuously — alpha = alpha_max·core^γ with alpha_max = 1−exp(−k·cov).
#: γ > 1 concentrates opacity in dense cores (distinct clouds with
#: translucent fringes); γ < 1 spreads it into a uniform grey wash
#: (proto16 lesson: 0.6 read as greasy haze everywhere).  k=4 gives thin
#: systems (cov≈0.25) peak ≈0.63, wet systems ≈0.86, ITCZ cores ≈0.97.
#: A faint veil (15% × cov) fringes just below the threshold.
#: Truncation of the exponential alpha law.  Fitted to the Blue Marble
#: reference histogram slope (log-count vs linear alpha decays with scale
#: theta ~ 0.15): eps = exp(-alpha_max/theta) at a typical alpha_max ~0.75
#: gives ~0.007.  eps=1e-4 (proto24-26) made the median alpha 0.075*amax -
#: the whole field starved thin and the mid-tone/gradient metrics collapsed.
ALPHA_EXP_EPS = 0.008
#: Cap on per-region peak alpha: the reference histogram has little mass
#: above ~0.85 excess luminance even in cyclone cores.
ALPHA_MAX_CAP = 0.85
#: Element edge softness (fraction of band sigma): crisp element boundaries
#: — wide spatial ramps read as fog (user QA proto32).
EDGE_SOFTNESS_SIGMA = 0.50
#: Meso-scale field (lambda ~1200 km) whose rank drives per-element optical
#: thickness through the exponential inverse CDF.
MESO_WAVELENGTH_KM = 1200.0
MESO_OCTAVES = 2
#: Fringe veil amplitude just outside element edges (small — wide veils are
#: the fog artefact).
VEIL_AMP = 0.10
#: Multiplicative grain amplitude inside cloud masses.
GRAIN_AMP = 0.18
#: Mesoscale cellular convection (MCC, Agee et al. 1973): marine low-cloud
#: regimes organise into open cells (bright walls, clear centres, ~40-80 km)
#: and closed cells (bright centres, ~5-50 km).  Ridged noise gives the cell
#: walls; a low-frequency field mixes open/closed.  Pure fBm grain lacks this
#: geometric organisation (second research pass, 2026-10-19).
MCC_WAVELENGTH_KM = 60.0
MCC_OCTAVES = 2
MCC_AMP = 0.55
MCC_GATE_LO = 0.15
MCC_GATE_HI = 0.50
#: Worley cellular shaping of convective/trade elements: convex crisp blobs
#: with clear inter-cell gaps (the shape language of real cumulus aggregates,
#: reference crop 2) — Perlin iso-contours yield wavy interlocked shapes
#: instead.  Second research pass 2026-10-19.
WORLEY_WAVELENGTH_KM = 80.0
WORLEY_MIX = 0.60
#: Sub-grid broken-cloud layer (partial pixel coverage at satellite scale).
SUB_WAVELENGTH_KM = 250.0
SUB_OCTAVES = 3
SUB_AREA_FACTOR = 1.5
SUB_MAX_ALPHA = 0.18
#: Compact bright-core layer (convective towers / comma heads); area set by
#: the 97-99.5% quantiles of the smoothed density within the gated regime.
CORE_ALPHA = 0.97
#: Spatial coherence scale of bright cores (km).
CORE_SMOOTH_KM = 60.0
#: Intermittency cascade (multifractal cloud model, Lovejoy & Schertzer):
#: a multiplicative field applied to the density BEFORE the rank/threshold
#: mapping, so cloud masks break into discrete sub-elements with dark
#: gaps at every scale below ~600 km.  Without it mid-scale masses are
#: smooth airbrushed blobs (user QA proto40 vs real satellite crops:
#: convective clusters are aggregates of crisp cells, sheets carry
#: cellular substructure).
CASCADE_WAVELENGTH_KM = 600.0
CASCADE_STREAK_KM = 180.0
MESO_STREAK_KM = 300.0
CASCADE_OCTAVES = 5  # Rossow et al. 2002: cloud structure at all scales down to km
CASCADE_GAIN = 0.65
CASCADE_FLOOR = 0.45
CASCADE_AMP = 1.10
CASCADE_POWER = 1.2
LOWCLOUD_OPACITY_K = 5.0
LOWCLOUD_CORE_GAMMA = 1.0
#: Cirrus: thin veil concentrated in and around cloudy systems (strong cover
#: gating — an ungated widespread veil aliases into full-disk marbling under
#: the preview emboss, proto11 lesson), stronger along fast winds.  Never
#: occludes.
CIRRUS_THRESHOLD_LO = 0.66
CIRRUS_THRESHOLD_HI = 0.92
CIRRUS_BASE_ALPHA = 0.14
CIRRUS_WIND_ALPHA = 0.40

#: High-shell cirrus recipe: the combined-layer cirrus above is deliberately
#: near-invisible (it only contributes a few percent to the calibrated total).
#: The L5 two-shell renderer needs a readable high veil for parallax, so a
#: separate, slightly thicker cirrus field is generated here and placed on the
#: 9 km shell; it does NOT enter the legacy combined ``alpha``.
CIRRUS_HIGH_THRESHOLD_LO = 0.46
CIRRUS_HIGH_THRESHOLD_HI = 0.72
CIRRUS_HIGH_BASE_ALPHA = 0.45
CIRRUS_HIGH_WIND_ALPHA = 0.35
#: Contrast curve applied to the high-shell cirrus: percentile stretch +
#: gamma + gain.  The raw recipe is a broad veil; this keeps the brighter
#: streaks, removes the uniform milkiness, and raises local contrast (the
#: A/B 2026-10-22 selection).
CIRRUS_HIGH_CONTRAST_LO_Q = 60
CIRRUS_HIGH_CONTRAST_HI_Q = 98
CIRRUS_HIGH_CONTRAST_POWER = 1.4
CIRRUS_HIGH_CONTRAST_GAIN = 0.55

#: Diffuse haze floor: a very thin (≤5%) fine-textured veil everywhere, weakly
#: gated by cover — real imagery has micro-texture even in "clear" sky (dust,
#: thin cirrus, sub-visible cloud); without it our clear regions are
#: gradient-free and read as detail-poor vs the reference (p50 |∇luma| 0.014
#: vs 0.025, cloud-compare metric).
HAZE_WAVELENGTH_KM = 120.0
HAZE_OCTAVES = 4
HAZE_MAX_ALPHA = 0.08

#: Preview-shading knobs (module-level so diagnostics can monkeypatch them).
#: Relief gain: alpha-gradient → cloud-top normal strength.
PREVIEW_RELIEF = 8.0
PREVIEW_EMBOSS_SMOOTH_PX = 3.0
PREVIEW_THICK_BASE = 0.80
PREVIEW_THICK_AMP = 0.40

#: Cloud tint (sRGB, straight alpha).  Slightly warm white — the K-dwarf
#: illumination shift is a render-time (L5) concern, not baked in here.
CLOUD_RGB = (252, 250, 245)

#: Neighbour-averaging rounds on the mesh graph before rasterising the
#: conditioning fields — removes Voronoi plateaus uniformly in km (a
#: pixel-space blur would over-smooth the poles on an equirect grid).
MESH_SMOOTH_ROUNDS = 2

#: Row-band height for chunked texture synthesis (bounds peak memory).
BAND_ROWS = 256


# ---------------------------------------------------------------------------
# Conditioning fields (placeholder for the L1 GCM layer pack)
# ---------------------------------------------------------------------------


def smooth_mesh_field(mesh: SurfaceGrid, values: np.ndarray, rounds: int) -> np.ndarray:
    """Diffusive smoothing on the cell adjacency graph (uniform in km).

    Each round sets ``v_i ← (2·v_i + Σ_neighbours v) / (2 + degree)`` —
    a graph-Laplacian step weighted toward self so two rounds approximate a
    Gaussian of ~one cell pitch without washing out the Hadley banding.
    """
    from dreamulator.map.plate_generator import mesh_adjacency_csr

    offsets, flat = mesh_adjacency_csr(mesh)
    if not flat.size:
        # Some historical observation grids store edges only in the archive adjacency map.
        from dreamulator.map.models import CVTMesh

        if not isinstance(mesh, CVTMesh) or not mesh.adjacency:
            return values.astype(np.float64, copy=True)
        rows = [mesh.adjacency.get(str(i), []) for i in range(mesh.num_cells)]
        offsets = np.cumsum([0, *map(len, rows)])
        flat = np.asarray([j for row in rows for j in row], dtype=np.int64)
    deg = np.diff(offsets).astype(np.float64)

    out = values.astype(np.float64, copy=True)
    for _ in range(rounds):
        sums = np.zeros_like(out)
        connected = deg > 0
        sums[connected] = np.add.reduceat(out[flat], offsets[:-1][connected])
        out = (2.0 * out + sums) / (2.0 + deg)
    return out


def large_scale_cover(precip_mm: np.ndarray, dp_hpa: np.ndarray) -> np.ndarray:
    """Placeholder cloud-cover field ∈ [0, 1] from precipitation + Δp.

    Moisture leg: log-scaled annual precipitation (same normalisation as the
    frontend precip layer) above a floor.  Dynamics leg: low SLP anomaly
    (ascent) amplifies, subtropical highs (subsidence) suppress — the legs
    combine multiplicatively (cloud needs both moisture AND ascent), not
    additively, or subtropical deserts stay hazy.  Coefficients are
    observation-fitted placeholders — to be replaced by the GCM layer pack's
    per-layer cloud fraction when it lands.
    """
    p_norm = np.log10(np.clip(precip_mm, 0.0, None) + 1.0) / math.log10(30001.0)
    c_moist = np.clip((p_norm - COVER_PRECIP_FLOOR) / COVER_PRECIP_SPAN, 0.0, 1.0)
    c_dyn = np.clip(COVER_DP_CENTRE_HPA - dp_hpa / COVER_DP_SPAN_HPA, 0.0, 1.0)
    cover = c_moist * (COVER_DYN_FLOOR + (1.0 - COVER_DYN_FLOOR) * c_dyn)
    return np.asarray(np.clip(cover, 0.0, 1.0), dtype=np.float64)


# ---------------------------------------------------------------------------
# Sphere sampling helpers
# ---------------------------------------------------------------------------


def _band_xyz(width: int, lat_rad: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Unit-sphere xyz for one row band, matching map.export's convention:
    x = cos φ·cos λ, y = sin φ, z = cos φ·sin λ (λ ∈ [−π, π] left to right)."""
    lon = (np.arange(width, dtype=np.float64) + 0.5) / width * (2.0 * math.pi) - math.pi
    cos_lat = np.cos(lat_rad)[:, None]
    x = cos_lat * np.cos(lon)[None, :]
    y = np.broadcast_to(np.sin(lat_rad)[:, None], x.shape)
    z = cos_lat * np.sin(lon)[None, :]
    return (
        np.ascontiguousarray(x.ravel()),
        np.ascontiguousarray(np.asarray(y, dtype=np.float64).ravel()),
        np.ascontiguousarray(z.ravel()),
    )


def _tangent_wind3(
    width: int,
    lat_rad: np.ndarray,
    u_east: np.ndarray,
    v_north: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Project per-pixel (east, north) wind [m/s] into 3D tangent vectors."""
    lon = (np.arange(width, dtype=np.float64) + 0.5) / width * (2.0 * math.pi) - math.pi
    sin_lon = np.sin(lon)[None, :]
    cos_lon = np.cos(lon)[None, :]
    sin_lat = np.sin(lat_rad)[:, None]
    cos_lat = np.cos(lat_rad)[:, None]
    # east = (−sin λ, 0, cos λ); north = (−sin φ·cos λ, cos φ, −sin φ·sin λ)
    wx = u_east * (-sin_lon) + v_north * (-sin_lat * cos_lon)
    wy = v_north * cos_lat
    wz = u_east * cos_lon + v_north * (-sin_lat * sin_lon)
    return (
        np.ascontiguousarray(wx.ravel()),
        np.ascontiguousarray(wy.ravel()),
        np.ascontiguousarray(wz.ravel()),
    )


def _smoothstep(lo: float | np.ndarray, hi: float | np.ndarray, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - lo) / (hi - lo), 0.0, 1.0)
    return np.asarray(t * t * (3.0 - 2.0 * t))


def _streak_pair(
    bx: np.ndarray,
    by: np.ndarray,
    bz: np.ndarray,
    dirx: np.ndarray,
    diry: np.ndarray,
    dirz: np.ndarray,
    elong: np.ndarray,
    seed: int,
    octaves: int,
    persistence: float,
) -> np.ndarray:
    """Sum of two fBm taps at ±elong along the wind (caller adds 0.5 base)."""
    d1 = fbm_on_points(
        bx + dirx * elong,
        by + diry * elong,
        bz + dirz * elong,
        seed=seed,
        octaves=octaves,
        persistence=persistence,
    )
    d2 = fbm_on_points(
        bx - dirx * elong,
        by - diry * elong,
        bz - dirz * elong,
        seed=seed,
        octaves=octaves,
        persistence=persistence,
    )
    return np.asarray(d1 + d2)


def _streaked_fbm(
    bx: np.ndarray,
    by: np.ndarray,
    bz: np.ndarray,
    dirx: np.ndarray,
    diry: np.ndarray,
    dirz: np.ndarray,
    elong: np.ndarray,
    fscale: float,
    seed: int,
    octaves: int,
    persistence: float,
) -> np.ndarray:
    """fBm averaged over two taps ±elong·fscale along the wind direction.

    Streak-elongates the sampled field along the flow (cloud masses become
    bands).  Module-level with explicit arguments so the synthesis loop stays
    lint-clean (no closure over per-band locals).
    """
    e = elong * fscale
    xa, ya, za = bx * fscale, by * fscale, bz * fscale
    d1 = fbm_on_points(
        xa + dirx * e,
        ya + diry * e,
        za + dirz * e,
        seed=seed,
        octaves=octaves,
        persistence=persistence,
    )
    d2 = fbm_on_points(
        xa - dirx * e,
        ya - diry * e,
        za - dirz * e,
        seed=seed,
        octaves=octaves,
        persistence=persistence,
    )
    return np.asarray(0.5 * (d1 + d2))


# ---------------------------------------------------------------------------
# Texture synthesis
# ---------------------------------------------------------------------------


@dataclass
class CloudProducts:
    """Outputs of the equirectangular cloud synthesis.

    ``alpha`` is the combined opacity (low/mid + cirrus + haze).  The three
    components are kept separately so the L5 renderer can place the cirrus on
    a higher shell and get parallax at the limb; legacy callers use ``alpha``.
    """

    alpha: np.ndarray  # (h, w) float64 ∈ [0, 1] — combined effective opacity
    alpha_low: np.ndarray  # low/mid cloud + bright cores, no cirrus/haze
    alpha_cirrus: np.ndarray  # high cirrus streaks (legacy combined layer)
    alpha_cirrus_high: np.ndarray  # readable high-shell cirrus for L5 parallax
    alpha_haze: np.ndarray  # thin diffuse haze floor
    cover: np.ndarray  # (h, w) float64 ∈ [0, 1] — large-scale cover field
    width: int
    height: int


def cloud_texture_equirect(
    cover_grid: np.ndarray,
    wind_east_grid: np.ndarray,
    wind_north_grid: np.ndarray,
    ocean_grid: np.ndarray | None = None,
    dp_grid: np.ndarray | None = None,
    *,
    radius_km: float,
    seed: int,
    high_wind: tuple[np.ndarray, np.ndarray] | None = None,
) -> CloudProducts:
    """Synthesise the procedural cloud opacity on an equirectangular grid.

    Two-pass synthesis.  Pass A stores the billow density on a global grid so
    the coverage threshold can be read off a GLOBAL rank distribution — the
    per-band thresholds left visible horizontal seams at band boundaries
    (native-resolution crop QA, proto60).  Pass B recomputes the modulation
    fields and assembles alpha; all texture blocks (erosion / grain / MCC /
    Worley) run AFTER the deck and shield max-blends so every layer receives
    them (proto60 showed flat untextured sheet patches).

    ``cover_grid``/``wind_*_grid`` are (h, w) fields already rasterised onto
    the output grid (conditioning from the mesh is the caller's job).  All
    noise is sampled on the unit sphere — seamless at the antimeridian, no
    polar pinch.  Deterministic given (fields, radius, seed).
    """
    height, width = cover_grid.shape
    if ocean_grid is None:
        ocean_grid = np.ones((height, width), dtype=np.float64)
    if dp_grid is None:
        dp_grid = np.zeros((height, width), dtype=np.float64)

    # Noise frequencies: cycles around the sphere for a given surface
    # wavelength — sampling at p·freq gives the wavelength at the equator.
    circ_km = 2.0 * math.pi * radius_km
    f_billow = circ_km / BILLOW_WAVELENGTH_KM
    f_detail = circ_km / DETAIL_WAVELENGTH_KM
    f_warp = circ_km / WARP_WAVELENGTH_KM
    f_cirrus = circ_km / CIRRUS_WAVELENGTH_KM
    f_synoptic = circ_km / SYNOPTIC_WAVELENGTH_KM
    f_size = circ_km / SIZE_MOD_WAVELENGTH_KM
    f_deck = circ_km / DECK_WAVELENGTH_KM
    f_meso = circ_km / MESO_WAVELENGTH_KM
    f_casc = circ_km / CASCADE_WAVELENGTH_KM
    f_mcc = circ_km / MCC_WAVELENGTH_KM
    f_worley = circ_km / WORLEY_WAVELENGTH_KM
    f_sub = circ_km / SUB_WAVELENGTH_KM
    warp_amp = WARP_AMPLITUDE_KM / radius_km  # radians of arc on unit sphere

    # Each noise layer gets its own seed offset (the kernels derive their
    # permutation tables from the seed; layers stay independent).
    seed_warp = seed + 11
    seed_synoptic = seed + 14
    seed_detail = seed + 15
    seed_cirrus = seed + 16
    seed_size = seed + 17
    seed_deck = seed + 19
    seed_meso = seed + 21
    seed_casc = seed + 22
    seed_mcc = seed + 24

    def _band_basis(row0: int, row1: int) -> dict[str, Any]:
        """Per-band geometry, wind, regime weights and flow displacement."""
        lat = (0.5 - (np.arange(row0, row1, dtype=np.float64) + 0.5) / height) * math.pi
        x, y, z = _band_xyz(width, lat)
        cov = np.ascontiguousarray(cover_grid[row0:row1].ravel())
        oce = np.ascontiguousarray(ocean_grid[row0:row1].ravel())
        dpg = np.ascontiguousarray(dp_grid[row0:row1].ravel())
        lat_abs = np.abs(90.0 - (np.arange(row0, row1, dtype=np.float64) + 0.5) / height * 180.0)
        wx, wy, wz = _tangent_wind3(
            width, lat, wind_east_grid[row0:row1], wind_north_grid[row0:row1]
        )
        wmag = np.sqrt(wx * wx + wy * wy + wz * wz)
        # Cloud-regime weights (ISCCP-style weather states; second research
        # pass 2026-10-19): each regime gets its own texture recipe via
        # spatially-varying knobs (elongation / cascade contrast / scale
        # bias / cellularity).  User QA proto56: real clouds are not one
        # shape-and-texture everywhere.
        lat_fac = np.broadcast_to(lat_abs[:, None], (row1 - row0, width)).ravel()
        trades = (
            oce
            * _smoothstep(35.0, 25.0, lat_fac)
            * np.clip(cov / 0.30, 0.0, 1.0)
            * np.clip(-wx / 3.0, 0.0, 1.0)
        )
        frontal = (
            oce
            * _smoothstep(30.0, 45.0, lat_fac)
            * np.clip(-dpg / 3.0, 0.0, 1.0)
            * np.clip(wmag / 8.0, 0.0, 1.0)
        )
        convect = np.clip((cov - 0.45) / 0.30, 0.0, 1.0)
        stratus = (
            oce * np.clip(dpg / 3.0, 0.0, 1.0) * np.clip(cov / 0.20, 0.0, 1.0) * (1.0 - convect)
        )
        jet = np.clip((wmag - 10.0) / 8.0, 0.0, 1.0)
        # Low-frequency vector warp (synoptic swirl).
        dx = fbm_on_points(
            x * f_warp,
            y * f_warp,
            z * f_warp,
            seed=seed_warp,
            octaves=WARP_OCTAVES,
            persistence=FBM_GAIN,
        )
        dy = fbm_on_points(
            x * f_warp,
            y * f_warp,
            z * f_warp,
            seed=seed_warp + 1,
            octaves=WARP_OCTAVES,
            persistence=FBM_GAIN,
        )
        dz = fbm_on_points(
            x * f_warp,
            y * f_warp,
            z * f_warp,
            seed=seed_warp + 2,
            octaves=WARP_OCTAVES,
            persistence=FBM_GAIN,
        )
        # Wind advection warp (flow noise): displace downwind ∝ wind speed.
        wind_disp = WIND_WARP_KM_PER_M_S / radius_km  # arc per (m/s)
        disp_x = dx * warp_amp + wx * wind_disp
        disp_y = dy * warp_amp + wy * wind_disp
        disp_z = dz * warp_amp + wz * wind_disp
        # Synoptic modulation: bunch the cover field into coherent systems.
        syn = 0.5 + 0.5 * fbm_on_points(
            (x + disp_x) * f_synoptic,
            (y + disp_y) * f_synoptic,
            (z + disp_z) * f_synoptic,
            seed=seed_synoptic,
            octaves=SYNOPTIC_OCTAVES,
            persistence=FBM_GAIN,
        )
        cov_local = np.clip(cov * (SYNOPTIC_BASE + SYNOPTIC_AMP * syn), 0.0, COVER_LOCAL_MAX)
        safe = np.maximum(wmag, 1e-6)
        return {
            "lat": lat,
            "x": x,
            "y": y,
            "z": z,
            "cov": cov,
            "cov_local": cov_local,
            "wmag": wmag,
            "wx": wx,
            "dirx": wx / safe,
            "diry": wy / safe,
            "dirz": wz / safe,
            "disp_x": disp_x,
            "disp_y": disp_y,
            "disp_z": disp_z,
            "trades": trades,
            "frontal": frontal,
            "convect": convect,
            "stratus": stratus,
            "jet": jet,
            "shape": (row1 - row0, width),
        }

    def _cascade(b: dict[str, Any]) -> tuple[np.ndarray, np.ndarray]:
        """Intermittency cascade field (casc_n in [0,1], cascade multiplier).

        Breaks masks into discrete sub-elements; half the wind displacement
        (full warp makes sub-elements anisotropic wisps).  Constant floor —
        a cover-dependent floor smoothed high-cover regions into uniform
        painted-smear sheets (proto46 QA).
        """
        x, y, z = b["x"], b["y"], b["z"]
        casc_elong = (
            (CASCADE_STREAK_KM / radius_km)
            * np.clip(b["wmag"] / BILLOW_STREAK_REF_WIND_M_S, 0.0, 1.5)
            * f_casc
        )
        casc_n = 0.5 + 0.25 * (
            _streak_pair(
                (x + b["disp_x"]) * f_casc,
                (y + b["disp_y"]) * f_casc,
                (z + b["disp_z"]) * f_casc,
                b["dirx"],
                b["diry"],
                b["dirz"],
                casc_elong,
                seed_casc,
                CASCADE_OCTAVES,
                CASCADE_GAIN,
            )
        )
        # Convective regimes get crisper cascade contrast (cauliflower),
        # trade/stratocumulus regimes softer (type diversity).
        casc_amp = CASCADE_AMP * np.clip(
            (0.75 + 0.60 * np.clip(b["cov_local"] / 0.5, 0.0, 1.0))
            * (
                1.0
                + 0.35 * b["convect"]
                + 0.30 * b["trades"]
                - 0.45 * b["stratus"]
                - 0.35 * b["frontal"]
            ),
            0.35,
            2.0,
        )
        cascade = CASCADE_FLOOR + casc_amp * np.power(np.clip(casc_n, 0.0, 1.0), CASCADE_POWER)
        return casc_n, cascade

    # ---------------- pass A: global density field ----------------
    density_g = np.empty((height, width), dtype=np.float32)
    sum_, sumsq_ = 0.0, 0.0
    for row0 in range(0, height, BAND_ROWS):
        row1 = min(row0 + BAND_ROWS, height)
        b = _band_basis(row0, row1)
        _, cascade = _cascade(b)
        # Size crossfade biased toward small clusters — big coherent systems
        # are the deck/shield layers' job, clusters supply the fine grain.
        size_mix = np.clip(
            0.1
            + 0.30 * b["trades"]
            - 0.30 * b["frontal"]
            + 1.2
            * (
                0.5
                + 0.5
                * fbm_on_points(
                    b["x"] * f_size,
                    b["y"] * f_size,
                    b["z"] * f_size,
                    seed=seed_size,
                    octaves=2,
                    persistence=FBM_GAIN,
                )
            ),
            0.0,
            1.0,
        )
        # Directional organisation: cloud streets (trades), frontal bands and
        # jet cirrus stretch along the flow; deep convection stays isotropic.
        elong_mult = np.clip(
            1.0 + 1.2 * b["trades"] + 0.8 * b["frontal"] + 1.0 * b["jet"] - 0.7 * b["convect"],
            0.25,
            3.0,
        )
        elong = (
            (BILLOW_STREAK_KM / radius_km)
            * np.clip(b["wmag"] / BILLOW_STREAK_REF_WIND_M_S, 0.0, 1.5)
            * elong_mult
            * f_billow
        )
        bx = (b["x"] + b["disp_x"]) * f_billow
        by = (b["y"] + b["disp_y"]) * f_billow
        bz = (b["z"] + b["disp_z"]) * f_billow
        d_big = _streaked_fbm(
            bx,
            by,
            bz,
            b["dirx"],
            b["diry"],
            b["dirz"],
            elong,
            1.0,
            seed,
            BILLOW_OCTAVES,
            DENSITY_GAIN,
        )
        d_small = _streaked_fbm(
            bx,
            by,
            bz,
            b["dirx"],
            b["diry"],
            b["dirz"],
            elong,
            SIZE_SMALL_FACTOR,
            seed + 18,
            BILLOW_OCTAVES,
            DENSITY_GAIN,
        )
        density = (0.5 + 0.5 * (d_big * (1.0 - size_mix) + d_small * size_mix)) * cascade
        band = density.reshape(b["shape"])
        density_g[row0:row1] = band.astype(np.float32)
        sum_ += float(density.sum())
        sumsq_ += float((density * density).sum())

    n_total = height * width
    g_mean = sum_ / n_total
    g_sigma = max(float(np.sqrt(max(sumsq_ / n_total - g_mean * g_mean, 0.0))), 1e-3)
    # Global rank distribution: threshold field is continuous across bands.
    sorted_g = np.sort(density_g.ravel())
    npts_g = sorted_g.size

    # ---------------- pass B: alpha assembly ----------------
    alpha = np.empty((height, width), dtype=np.float64)
    alpha_low = np.empty((height, width), dtype=np.float64)
    alpha_cirrus = np.empty((height, width), dtype=np.float64)
    alpha_cirrus_high = np.empty((height, width), dtype=np.float64)
    alpha_haze = np.empty((height, width), dtype=np.float64)
    for row0 in range(0, height, BAND_ROWS):
        row1 = min(row0 + BAND_ROWS, height)
        b = _band_basis(row0, row1)
        x, y, z = b["x"], b["y"], b["z"]
        disp_x, disp_y, disp_z = b["disp_x"], b["disp_y"], b["disp_z"]
        dirx, diry, dirz = b["dirx"], b["diry"], b["dirz"]
        wmag = b["wmag"]
        cov_local = b["cov_local"]
        casc_n, cascade = _cascade(b)
        density = density_g[row0:row1].ravel().astype(np.float64)
        npts = density.size

        # ELEMENT-based opacity: cover = the CLEAR fraction (pixels below the
        # per-pixel global-rank threshold stay sky — exact by construction);
        # thickness = exponential inverse-CDF over the rank of a MESO-scale
        # field, so the pooled alpha histogram stays log-linear (Blue Marble
        # QA) while individual elements keep crisp edges and coarse interiors.
        rank = np.clip((1.0 - np.clip(cov_local, 1e-4, 0.999)) * npts_g, 0, npts_g - 1).astype(
            np.int64
        )
        t = sorted_g[rank]
        mask = _smoothstep(
            t - EDGE_SOFTNESS_SIGMA * g_sigma, t + EDGE_SOFTNESS_SIGMA * g_sigma, density
        )
        meso_elong = (
            (MESO_STREAK_KM / radius_km)
            * np.clip(wmag / BILLOW_STREAK_REF_WIND_M_S, 0.0, 1.5)
            * f_meso
        )
        meso = 0.5 + 0.25 * (
            _streak_pair(
                (x + disp_x) * f_meso,
                (y + disp_y) * f_meso,
                (z + disp_z) * f_meso,
                dirx,
                diry,
                dirz,
                meso_elong,
                seed_meso,
                MESO_OCTAVES,
                DENSITY_GAIN,
            )
        )
        u_m = np.clip(np.searchsorted(np.sort(meso), meso) / npts, 0.0, 1.0)
        thick = np.log1p(-u_m * (1.0 - ALPHA_EXP_EPS)) / math.log(ALPHA_EXP_EPS)
        alpha_max = np.minimum(1.0 - np.exp(-LOWCLOUD_OPACITY_K * cov_local), ALPHA_MAX_CAP)
        a_low = alpha_max * thick * mask
        # Faint fringe just outside element edges (kept small — a wide veil
        # is exactly the fog artefact the user flagged).
        veil = (
            VEIL_AMP
            * cov_local
            * _smoothstep(t - 3.0 * g_sigma, t - EDGE_SOFTNESS_SIGMA * g_sigma, density)
        )
        a_low = np.clip(a_low + veil, 0.0, 1.0)

        # Deck layer: planet-scale bright sheets as a SEPARATE alpha layer,
        # max-blended (over-blending two exponentials piles a histogram
        # shelf, proto37 QA).  Coherent cascade-modulated mask at lambda
        # 7000 km, area superlinear in cover, thickness bright with internal
        # texture — the India-size systems of the reference.
        deck = (
            0.5
            + 0.5
            * fbm_on_points(
                (x + disp_x) * f_deck,
                (y + disp_y) * f_deck,
                (z + disp_z) * f_deck,
                seed=seed_deck,
                octaves=DECK_OCTAVES,
                persistence=DENSITY_GAIN,
            )
        ) * cascade
        deck_cov = np.clip(
            DECK_AREA_SHARE * np.power(np.clip(cov_local, 0.0, 1.0), DECK_AREA_EXP),
            0.0,
            0.85,
        )
        sd = max(float(deck.std()), 1e-3)
        rank_k = np.clip((1.0 - np.clip(deck_cov, 1e-4, 0.999)) * npts, 0, npts - 1).astype(
            np.int64
        )
        t_k = np.sort(deck)[rank_k]
        m_deck = _smoothstep(t_k - EDGE_SOFTNESS_SIGMA * sd, t_k + EDGE_SOFTNESS_SIGMA * sd, deck)
        u_k = np.clip(
            (np.searchsorted(np.sort(deck), deck) / npts - (1.0 - deck_cov))
            / np.maximum(deck_cov, 1e-4),
            0.0,
            1.0,
        )
        thick_k = np.log1p(-u_k * (1.0 - DECK_EXP_EPS)) / math.log(DECK_EXP_EPS)
        a_deck = (
            np.minimum(alpha_max * DECK_THICK_BOOST, ALPHA_MAX_CAP)
            * (0.35 + 0.65 * thick_k)
            * m_deck
        )
        a_low = np.maximum(a_low, a_deck)

        # Shield layer: the VERY large coherent systems (India-size frontal
        # shields / cyclone commas) that the fully cascade-shredded deck never
        # forms (proto47 QA).  Light cascade modulation keeps coherence while
        # retaining internal texture; the band-pass cover gate keeps it out of
        # the ITCZ (cellular convection regime) and the deserts.
        shield_f = circ_km / SHIELD_WAVELENGTH_KM
        shield = (
            0.5
            + 0.5
            * fbm_on_points(
                (x + disp_x) * shield_f,
                (y + disp_y) * shield_f,
                (z + disp_z) * shield_f,
                seed=seed + 23,
                octaves=SHIELD_OCTAVES,
                persistence=DENSITY_GAIN,
            )
        ) * (0.80 + 0.40 * np.clip(casc_n, 0.0, 1.0))
        band_gate = np.clip((cov_local - 0.20) / 0.20, 0.0, 1.0) * np.clip(
            (0.80 - cov_local) / 0.25, 0.0, 1.0
        )
        shield_cov = np.clip(SHIELD_AREA_SHARE * band_gate, 0.0, 0.60)
        ss = max(float(shield.std()), 1e-3)
        rank_s = np.clip((1.0 - np.clip(shield_cov, 1e-4, 0.999)) * npts, 0, npts - 1).astype(
            np.int64
        )
        t_s = np.sort(shield)[rank_s]
        m_shield = _smoothstep(
            t_s - EDGE_SOFTNESS_SIGMA * ss, t_s + EDGE_SOFTNESS_SIGMA * ss, shield
        )
        a_shield = (
            np.minimum(alpha_max * SHIELD_THICK_BOOST, ALPHA_MAX_CAP)
            * (0.35 + 0.65 * np.clip(0.25 + 0.75 * casc_n, 0.0, 1.0))
            * m_shield
        )
        a_low = np.maximum(a_low, a_shield)

        # ---- texture blocks: applied to the BLENDED field so every layer
        # ---- (cluster, deck, shield) receives erosion/grain/MCC/Worley.
        # Detail layer: edge erosion + interior carving (Frostbite
        # shape/erosion split; interior weight keeps sheet interiors from
        # reading as flat paint, native-crop QA proto60).
        detail = fbm_on_points(
            (x + disp_x) * f_detail,
            (y + disp_y) * f_detail,
            (z + disp_z) * f_detail,
            seed=seed_detail,
            octaves=DETAIL_OCTAVES,
            persistence=DENSITY_GAIN,
        )
        edge_weight = np.clip(0.35 + 0.65 * (1.0 - 2.0 * np.abs(a_low - 0.5)), 0.0, 1.0)
        a_low = np.clip(a_low - DETAIL_ERODE * (0.5 + 0.5 * detail) * edge_weight, 0.0, 1.0)
        # Multiplicative grain, stronger in bright cores (cloud-top relief).
        grain_amp = GRAIN_AMP * (0.6 + 0.8 * np.clip(a_low / 0.5, 0.0, 1.0))
        a_low = np.clip(a_low * (1.0 + grain_amp * detail), 0.0, ALPHA_MAX_CAP)

        # Marine cells share the displaced cloud coordinates. Blend two
        # spacings by region rather than scaling absolute positions (which
        # would tear the field). Cloudier decks favour filled centres.
        cell_x = (x + 0.5 * disp_x) * f_mcc
        cell_y = (y + 0.5 * disp_y) * f_mcc
        cell_z = (z + 0.5 * disp_z) * f_mcc
        mix_field = fbm_on_points(
            x * f_mcc / 6.0,
            y * f_mcc / 6.0,
            z * f_mcc / 6.0,
            seed=seed_mcc + 1,
            octaves=MCC_OCTAVES,
            persistence=FBM_GAIN,
        )
        coarse = worley_on_points(cell_x, cell_y, cell_z, seed=seed_mcc, jitter=0.85)
        small = worley_on_points(
            1.8 * cell_x,
            1.8 * cell_y,
            1.8 * cell_z,
            seed=seed_mcc + 2,
            jitter=0.9,
        )
        spacing = _smoothstep(-0.18, 0.18, mix_field)
        rim = _smoothstep(0.37, 0.68, coarse + spacing * (small - coarse))
        closed = _smoothstep(MCC_GATE_LO, MCC_GATE_HI, cov_local + 0.25 * mix_field)
        cell = (1.0 - 2.0 * rim) * (2.0 * closed - 1.0)
        gate = (
            _smoothstep(MCC_GATE_LO, MCC_GATE_LO + 0.10, cov_local)
            * _smoothstep(MCC_GATE_HI, MCC_GATE_HI - 0.15, cov_local)
            * (0.25 + 0.75 * b["stratus"])
        )
        a_low = np.clip(
            a_low * (1.0 + MCC_AMP * cell * gate * np.clip(a_low / 0.15, 0.0, 1.0)),
            0.0,
            ALPHA_MAX_CAP,
        )

        # Worley cellular shaping: carve gaps along cell rims in convective
        # and trade regimes so elements read as discrete convex blobs.
        w1 = worley_on_points(
            (x + disp_x) * f_worley,
            (y + disp_y) * f_worley,
            (z + disp_z) * f_worley,
            seed=seed + 25,
            jitter=0.85,
        )
        blob = np.power(np.clip(1.0 - w1 / 0.75, 0.0, 1.0), 0.7)
        w_regime = np.clip(b["trades"] + b["convect"], 0.0, 1.0)
        a_low = np.clip(
            a_low * (1.0 - WORLEY_MIX * w_regime * (1.0 - blob) * np.clip(a_low / 0.2, 0.0, 1.0)),
            0.0,
            ALPHA_MAX_CAP,
        )

        # Sub-grid broken cloud: unresolved small cumulus / thin margins that
        # at satellite pixel scale (2-10 km) produce PARTIAL coverage — the
        # physical source of the reference's abundant 0.02-0.2 opacity
        # population (histogram decomposition 2026-10-19: the element
        # restructure + fog-fix veil/haze cuts collapsed our low bins ~10x).
        # Textured (cascade-modulated, fine wavelength), NOT a smooth veil —
        # the smooth-veil version was the fog artefact.
        sub_d = (
            0.5
            + 0.5
            * fbm_on_points(
                (x + disp_x) * f_sub,
                (y + disp_y) * f_sub,
                (z + disp_z) * f_sub,
                seed=seed + 26,
                octaves=SUB_OCTAVES,
                persistence=DENSITY_GAIN,
            )
        ) * (0.6 + 0.8 * np.clip(casc_n, 0.0, 1.0))
        f_sub_frac = np.clip(cov_local * SUB_AREA_FACTOR, 1e-4, 0.85)
        rank_sub = np.clip((1.0 - f_sub_frac) * npts, 0, npts - 1).astype(np.int64)
        t_sub = np.sort(sub_d)[rank_sub]
        sd_sub = max(float(sub_d.std()), 1e-3)
        m_sub = _smoothstep(t_sub - 1.0 * sd_sub, t_sub + 1.0 * sd_sub, sub_d)
        a_sub = (
            SUB_MAX_ALPHA
            * m_sub
            * (0.3 + 0.7 * np.clip(casc_n, 0.0, 1.0))
            * np.clip((cov_local - 0.05) / 0.15, 0.0, 1.0)
        )
        a_low = 1.0 - (1.0 - a_low) * (1.0 - a_sub)

        # Compact bright cores: the top ~1% density rank in deep-cloud
        # regions — convective towers / comma heads.  Real imagery keeps a
        # small near-white population (excess >0.8) that our alpha cap and
        # exponential tail starved (proto64 QA: >0.8 fraction 0 vs ref 2e-4).
        # Coherent bright cores: rank on a ~25 km-SMOOTHED density so cores
        # are 50-100 km blobs (comma heads / MCS towers), not single-pixel
        # spikes that alias away at any preview scale (proto66 QA).
        from scipy.ndimage import gaussian_filter as _gf

        sig_px = max(CORE_SMOOTH_KM / (circ_km / width), 1.0)
        density_s = _gf(density.reshape(b["shape"]), sig_px).ravel()
        # Band-pass gate: bright cores belong to BROKEN-cloud regimes (isolated
        # towers over dark ocean, system margins) — cores embedded in shield
        # interiors get their local baseline lifted by the surrounding cloud
        # and never produce excess >0.8 (v3-8k fine-bin QA: 0.8-0.9 empty vs
        # ref 2.1e-4).
        gate_core = _smoothstep(0.08, 0.15, cov_local) * _smoothstep(0.32, 0.22, cov_local)
        # Cores = top quantiles of the smoothed density WITHIN the gated
        # regime, not band-global ranks: band-global top ranks fall inside
        # shields/ITCZ where the gate is zero, so cores never fired in
        # broken-cloud regimes (proto68-73 QA: >0.8 excess stayed empty).
        reg = gate_core > 0.5
        if int(reg.sum()) > 1000:
            q_lo_c = float(np.quantile(density_s[reg], 0.97))
            q_hi_c = float(np.quantile(density_s[reg], 0.995))
        else:
            q_lo_c, q_hi_c = 1.0, 0.0
        m_core = np.clip((density_s - q_lo_c) / max(q_hi_c - q_lo_c, 1e-6), 0.0, 1.0) * gate_core
        a_low = np.maximum(a_low, CORE_ALPHA * m_core)

        # Integrate wisps along the upper-level flow, with more stretch
        # where the two decks move differently. Annual maps supply one wind.
        shear = np.zeros_like(wmag)
        if high_wind is not None:
            high_u, high_v = high_wind
            u, v = high_u[row0:row1], high_v[row0:row1]
            shear = np.hypot(u - wind_east_grid[row0:row1], v - wind_north_grid[row0:row1]).ravel()
            wx, wy, wz = _tangent_wind3(width, b["lat"], u, v)
            wmag = np.sqrt(wx * wx + wy * wy + wz * wz)
            safe = np.maximum(wmag, 1e-6)
            dirx, diry, dirz = wx / safe, wy / safe, wz / safe
        scale = np.clip((wmag + 0.5 * shear) / CIRRUS_REF_WIND_M_S, 0.0, 2.0)
        streak = (CIRRUS_STREAK_KM / radius_km) * scale * (1.0 + b["jet"]) * f_cirrus
        cx = (x + disp_x) * f_cirrus
        cy = (y + disp_y) * f_cirrus
        cz = (z + disp_z) * f_cirrus
        density_c = np.full_like(cx, 0.5)
        for tap in (-1.0, -0.5, 0.0, 0.5, 1.0):
            density_c += 0.1 * fbm_on_points(
                cx + dirx * streak * tap,
                cy + diry * streak * tap,
                cz + dirz * streak * tap,
                seed=seed_cirrus,
                octaves=CIRRUS_OCTAVES,
                persistence=DENSITY_GAIN,
            )
        a_cir = (
            _smoothstep(CIRRUS_THRESHOLD_LO, CIRRUS_THRESHOLD_HI, density_c)
            * (CIRRUS_BASE_ALPHA + CIRRUS_WIND_ALPHA * np.clip(wmag / CIRRUS_REF_WIND_M_S, 0, 1))
            * (0.25 + 0.75 * cov_local)
        )
        # L5 high-shell cirrus: same noise field, thicker recipe, kept out of
        # the legacy combined alpha so the calibrated L2 histogram is unchanged.
        a_cir_high = (
            _smoothstep(CIRRUS_HIGH_THRESHOLD_LO, CIRRUS_HIGH_THRESHOLD_HI, density_c)
            * (
                CIRRUS_HIGH_BASE_ALPHA
                + CIRRUS_HIGH_WIND_ALPHA * np.clip(wmag / CIRRUS_REF_WIND_M_S, 0, 1)
            )
            * (0.20 + 0.80 * cov_local)
        )

        # Diffuse haze floor: thin fine-textured veil everywhere (weakly
        # cover-gated), gives clear sky the micro-texture the reference has.
        haze = fbm_on_points(
            (x + disp_x) * (circ_km / HAZE_WAVELENGTH_KM),
            (y + disp_y) * (circ_km / HAZE_WAVELENGTH_KM),
            (z + disp_z) * (circ_km / HAZE_WAVELENGTH_KM),
            seed=seed + 20,
            octaves=HAZE_OCTAVES,
            persistence=DENSITY_GAIN,
        )
        # Squared: patchy veil with dark gaps between — a uniform haze floor
        # lifts the clear-ocean luminance base and caps achievable excess
        # at ~0.75, erasing the >0.8 population (proto72 probe).
        a_haze = HAZE_MAX_ALPHA * (0.5 + 0.5 * haze) ** 2 * (0.50 + 0.50 * cov_local)

        alpha[row0:row1] = (1.0 - (1.0 - a_low) * (1.0 - a_cir) * (1.0 - a_haze)).reshape(
            row1 - row0, width
        )
        alpha_low[row0:row1] = a_low.reshape(row1 - row0, width)
        alpha_cirrus[row0:row1] = a_cir.reshape(row1 - row0, width)
        alpha_cirrus_high[row0:row1] = a_cir_high.reshape(row1 - row0, width)
        alpha_haze[row0:row1] = a_haze.reshape(row1 - row0, width)

    # Keep the high-shell cirrus streaky rather than a uniform veil.  The
    # percentile stretch is global so bands cannot introduce seams.
    lo_c = float(np.percentile(alpha_cirrus_high, CIRRUS_HIGH_CONTRAST_LO_Q))
    hi_c = float(np.percentile(alpha_cirrus_high, CIRRUS_HIGH_CONTRAST_HI_Q))
    alpha_cirrus_high = (
        np.clip((alpha_cirrus_high - lo_c) / max(hi_c - lo_c, 1e-6), 0.0, 1.0)
        ** CIRRUS_HIGH_CONTRAST_POWER
        * CIRRUS_HIGH_CONTRAST_GAIN
    )

    return CloudProducts(
        alpha=alpha,
        alpha_low=alpha_low,
        alpha_cirrus=alpha_cirrus,
        alpha_cirrus_high=alpha_cirrus_high,
        alpha_haze=alpha_haze,
        cover=cover_grid,
        width=width,
        height=height,
    )


# ---------------------------------------------------------------------------
# Conditioning: mesh fields → equirect grids
# ---------------------------------------------------------------------------


def _mesh_field(mesh: SurfaceGrid, field: str) -> np.ndarray | None:
    """Cell values of an optional per-cell field, or ``None`` when absent.

    Frozen GCM climates fill the cloud-cover fields on every cell; engine
    worlds leave them empty.  A handful of missing cells are filled with the
    finite mean so the mesh smoothing pass does not spread NaNs; a field that
    is mostly empty is treated as absent.
    """
    values = np.array(
        [
            np.nan if getattr(cell, field, None) is None else float(getattr(cell, field))
            for cell in mesh.cells
        ],
        dtype=np.float64,
    )
    finite = np.isfinite(values)
    if not finite.any() or finite.mean() < 0.99:
        return None
    if not finite.all():
        values[~finite] = float(values[finite].mean())
    return values


def has_gcm_cloud_fields(mesh: SurfaceGrid) -> bool:
    """Whether the mesh carries the frozen GCM total-cloud field."""
    return _mesh_field(mesh, "cloud_total_frac") is not None


def shell_weights_from_shares(
    low_share: np.ndarray,
    high_share: np.ndarray,
    total: np.ndarray,
    *,
    mean_weights: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Two-shell multipliers in [0.25, 3] from local shares of the cloud total.

    A place whose share exceeds the global mean gets a thicker shell there and
    a thinner opposite shell.  Each weight is the local share divided by its
    global mean (``mean_weights`` are per-point weights for that mean: uniform
    on a CVT mesh, cos-latitude on a lat-lon grid), clipped, and faded toward
    one where ``total`` is too small for the split to mean anything.
    """
    valid = total > 1e-6
    w = np.ones_like(total) if mean_weights is None else mean_weights
    wsum = float(w[valid].sum())
    mean_low = float((w[valid] * low_share[valid]).sum() / wsum) if wsum > 0.0 else 0.5
    mean_high = 1.0 - mean_low
    low_weight = np.ones_like(total)
    high_weight = np.ones_like(total)
    if wsum > 0.0 and mean_low > 1e-6 and mean_high > 1e-6:
        low_weight[valid] = np.clip(low_share[valid] / mean_low, 0.25, 3.0)
        high_weight[valid] = np.clip(high_share[valid] / mean_high, 0.25, 3.0)
    # Near-clear cells carry no reliable vertical partition: fade to 1.
    confidence = np.clip((total - 0.05) / 0.25, 0.0, 1.0)
    low_weight = 1.0 + confidence * (low_weight - 1.0)
    high_weight = 1.0 + confidence * (high_weight - 1.0)
    return low_weight, high_weight


def vertical_split_weights(
    low_amount: np.ndarray,
    high_amount: np.ndarray,
    *,
    mean_weights: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Two-shell weights in [0.25, 3] from smoothed low/mid and high amounts.

    The layer fractions say where cloud sits (ISCCP 680/440 hPa levels), not
    how much of the total it is; their shares of the low+mid versus high total
    redistribute opacity between the two L5 shells via
    :func:`shell_weights_from_shares`.
    """
    total = low_amount + high_amount
    valid = total > 1e-6
    low_share = np.full_like(total, 0.5)
    high_share = np.full_like(total, 0.5)
    low_share[valid] = low_amount[valid] / total[valid]
    high_share[valid] = 1.0 - low_share[valid]
    return shell_weights_from_shares(low_share, high_share, total, mean_weights=mean_weights)


def cloud_vertical_weights(
    mesh: SurfaceGrid,
    indices: np.ndarray,
    *,
    smooth_rounds: int = MESH_SMOOTH_ROUNDS,
) -> tuple[np.ndarray, np.ndarray] | None:
    """Low/mid and high shell weights from the GCM annual vertical split.

    The layer fractions are smoothed on the mesh graph, then
    :func:`vertical_split_weights` turns the low+mid versus high amounts into
    per-shell multipliers.  Returns rasterised ``(low_weight, high_weight)``
    or ``None`` when the mesh carries no cloud fields.
    """
    low = _mesh_field(mesh, "cloud_low_frac")
    high = _mesh_field(mesh, "cloud_high_frac")
    if low is None or high is None:
        return None
    mid = _mesh_field(mesh, "cloud_mid_frac")
    low_amount = smooth_mesh_field(mesh, low, smooth_rounds)
    if mid is not None:
        low_amount = low_amount + smooth_mesh_field(mesh, mid, smooth_rounds)
    high_amount = smooth_mesh_field(mesh, high, smooth_rounds)
    low_amount = np.clip(low_amount, 0.0, 1.0)
    high_amount = np.clip(high_amount, 0.0, 1.0)
    low_weight, high_weight = vertical_split_weights(low_amount, high_amount)
    return low_weight[indices], high_weight[indices]


def pack_ocean_fraction(
    mesh: SurfaceGrid, lat_deg: np.ndarray, lon_deg: np.ndarray, sea_level_m: float
) -> np.ndarray:
    """Ocean flag (1/0) of the nearest mesh cell on a regular lat×lon grid.

    The weather pack's grid is coarser (T42 ≈ 2.8°) than the mesh cells, so
    nearest-cell sampling is enough: the result tells the tropical-cyclone
    genesis sampler where the surface is water.  ``lat_deg``/``lon_deg`` are
    the 1-D grid axes (ascending latitude), matching the pack convention.
    """
    from dreamulator.map.export import build_export_tree

    land = np.array([c.elevation >= sea_level_m for c in mesh.cells], dtype=np.float64)
    lat = np.radians(np.asarray(lat_deg, dtype=float))
    lon = np.radians(np.asarray(lon_deg, dtype=float))
    cos_lat = np.cos(lat)
    grid = np.stack(
        np.broadcast_arrays(
            (cos_lat[:, None] * np.cos(lon)[None, :]),
            np.sin(lat)[:, None] * np.ones_like(lon)[None, :],
            (cos_lat[:, None] * np.sin(lon)[None, :]),
        ),
        axis=-1,
    ).reshape(-1, 3)
    _, j = build_export_tree(mesh).query(grid)
    ocean = np.asarray(1.0 - land[j], dtype=np.float64)
    return ocean.reshape(lat_deg.size, lon_deg.size)


def conditioning_grids(
    mesh: SurfaceGrid,
    indices: np.ndarray,
    *,
    smooth_rounds: int = MESH_SMOOTH_ROUNDS,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Rasterise (cover, wind_east, wind_north, ocean, dp) onto the export grid.

    Fields are smoothed on the mesh adjacency graph first (uniform in km),
    then sampled nearest-cell — no Voronoi plateaus survive at output scale.
    ``indices`` comes from ``map.export.export_cell_index_grid``.  ``ocean``
    and ``dp`` (SLP anomaly, hPa) feed the cloud-regime weights.  The cover is
    the frozen GCM total cloud fraction (``cloud_total_frac``) when the mesh
    has it; engine worlds fall back to the precipitation/pressure placeholder.
    """

    def col(field: str, default: float = 0.0) -> np.ndarray:
        return np.array(
            [
                default if getattr(c, field, None) is None else float(getattr(c, field))
                for c in mesh.cells
            ],
            dtype=np.float64,
        )

    dp = smooth_mesh_field(mesh, col("pressure_anomaly_annual_hpa"), smooth_rounds)
    u = smooth_mesh_field(mesh, col("wind_east_m_s"), smooth_rounds)
    v = smooth_mesh_field(mesh, col("wind_north_m_s"), smooth_rounds)
    ocean = np.asarray([c.elevation < 0.0 for c in mesh.cells], dtype=np.float64)
    gcm_cover = _mesh_field(mesh, "cloud_total_frac")
    if gcm_cover is not None:
        # Frozen GCM climates carry the model's own total cloud cover; use it
        # instead of the precipitation/pressure placeholder.
        cover = np.clip(smooth_mesh_field(mesh, gcm_cover, smooth_rounds), 0.0, 1.0)
    else:
        precip = smooth_mesh_field(mesh, col("precipitation_mm"), smooth_rounds)
        cover = large_scale_cover(precip, dp)
    return cover[indices], u[indices], v[indices], ocean[indices], dp[indices]


# ---------------------------------------------------------------------------
# Globe preview (orthographic composite over a quick surface base)
# ---------------------------------------------------------------------------


#: Surface micro-texture for the placeholder base map: real full-disk imagery
#: carries surface detail (vegetation mottle, desert pattern, ocean colour
#: variation) at 10–100 km scales, which dominates the reference's mid-band
#: gradient statistics in clear-sky areas; a flat cell fill leaves our
#: gradient p50 at a quarter of the reference (cloud-compare metric).
SURFACE_LAND_TEX_KM = 60.0
SURFACE_LAND_TEX_AMP = 0.10
SURFACE_OCEAN_TEX_KM = 200.0
SURFACE_OCEAN_TEX_AMP = 0.06

#: Globe-preview ocean palette.  Full-disk references (Blue Marble) keep the
#: deep ocean much darker than the region satellite renderer's sea colours;
#: this palette is scoped to the L2/L5 globe base and leaves the carto/region
#: chain untouched (its surface is the authoritative canvas path anyway).
SURFACE_SEA_SHALLOW = (30, 80, 110)
SURFACE_SEA_DEEP = (7, 20, 37)


def surface_base_rgb(
    mesh: SurfaceGrid,
    indices: np.ndarray,
    sea_level_m: float,
    *,
    radius_km: float = 6371.0,
    seed: int = 99,
    texture: bool = True,
) -> np.ndarray:
    """Quick global surface base map (h, w, 3) float ∈ [0, 1].

    Biome colours on land (same table as the satellite chain), a two-stop
    bathymetric gradient at sea, flat ice white, plus a spherical-fBm
    luminance micro-texture (land finer/stronger than ocean).  Deliberately
    utilitarian — the look-dev subject here is the cloud layer, not the
    surface (the authoritative surface comes from the global-canvas chain,
    S5); the texture exists so preview gradient statistics are commensurable
    with real imagery.
    """
    from dreamulator.media.satellite_color import (
        BIOME_COLORS,
        ICE_COLOR,
        MISSING_COLOR,
    )

    n = mesh.num_cells
    rgb = np.zeros((n, 3), dtype=np.float64)
    for i, c in enumerate(mesh.cells):
        if c.elevation >= sea_level_m:
            name = c.biome if isinstance(c.biome, str) else None
            rgb[i] = BIOME_COLORS.get(name or "", MISSING_COLOR)
        else:
            depth = sea_level_m - c.elevation
            t = min(depth / 400.0, 1.0)
            shallow = np.array(SURFACE_SEA_SHALLOW, dtype=np.float64)
            deep = np.array(SURFACE_SEA_DEEP, dtype=np.float64)
            rgb[i] = shallow + (deep - shallow) * t
    ice = np.array([c.biome == "ice" for c in mesh.cells], dtype=bool)
    rgb[ice] = np.array(ICE_COLOR, dtype=np.float64)
    base = rgb[indices] / 255.0
    if not texture:
        return np.asarray(base, dtype=np.float64)

    height, width = indices.shape
    land = np.asarray([c.elevation >= sea_level_m for c in mesh.cells], dtype=bool)[indices]
    circ = 2.0 * math.pi * radius_km
    f_land = circ / SURFACE_LAND_TEX_KM
    f_ocean = circ / SURFACE_OCEAN_TEX_KM
    lon = ((np.arange(width, dtype=np.float64) + 0.5) / width) * (2.0 * math.pi) - math.pi
    mod = np.ones((height, width), dtype=np.float64)
    for row0 in range(0, height, 512):
        row1 = min(row0 + 512, height)
        lat = (0.5 - (np.arange(row0, row1, dtype=np.float64) + 0.5) / height) * math.pi
        cos_lat = np.cos(lat)[:, None]
        x = np.ascontiguousarray((cos_lat * np.cos(lon)[None, :]).ravel())
        y = np.ascontiguousarray(
            np.broadcast_to(np.sin(lat)[:, None], (row1 - row0, width)).ravel()
        )
        z = np.ascontiguousarray((cos_lat * np.sin(lon)[None, :]).ravel())
        t_land = fbm_on_points(
            x * f_land, y * f_land, z * f_land, seed=seed, octaves=4, persistence=DENSITY_GAIN
        )
        t_ocean = fbm_on_points(
            x * f_ocean,
            y * f_ocean,
            z * f_ocean,
            seed=seed + 1,
            octaves=3,
            persistence=DENSITY_GAIN,
        )
        band_land = land[row0:row1].ravel()
        tex = np.where(
            band_land,
            SURFACE_LAND_TEX_AMP * t_land,
            SURFACE_OCEAN_TEX_AMP * t_ocean,
        )
        mod[row0:row1] = (1.0 + tex).reshape(row1 - row0, width)
    return np.asarray(np.clip(base * mod[..., None], 0.0, 1.0), dtype=np.float64)


def render_globe_preview(
    surface_rgb: np.ndarray,
    cloud_alpha: np.ndarray,
    *,
    res: int = 1600,
    center_lon_deg: float = 90.0,
    center_lat_deg: float = 15.0,
    sun_lon_deg: float | None = None,
    sun_lat_deg: float = 20.0,
    cloud_rgb: tuple[int, int, int] = CLOUD_RGB,
) -> np.ndarray:
    """Orthographic globe view, compositing clouds over the surface base.

    Returns an (res, res, 3) uint8 sRGB image.  Lighting is a Lambert term
    with a soft terminator; a thin limb glow stands in for the atmosphere
    shell (Bruneton/Hillaire scattering is layer L5, out of prototype scope).
    """
    from scipy.ndimage import map_coordinates

    h, w = surface_rgb.shape[:2]
    lam_c = math.radians(center_lon_deg)
    phi_c = math.radians(center_lat_deg)
    if sun_lon_deg is None:
        sun_lon_deg = center_lon_deg - 25.0
    lam_s = math.radians(sun_lon_deg)
    phi_s = math.radians(sun_lat_deg)

    # Camera basis in the mesh xyz convention (x=cosφcosλ, y=sinφ, z=cosφsinλ).
    f = np.array(
        [math.cos(phi_c) * math.cos(lam_c), math.sin(phi_c), math.cos(phi_c) * math.sin(lam_c)]
    )
    r = np.array([-math.sin(lam_c), 0.0, math.cos(lam_c)])  # screen right = east
    u = np.cross(r, f)  # screen up = north
    sun = np.array(
        [math.cos(phi_s) * math.cos(lam_s), math.sin(phi_s), math.cos(phi_s) * math.sin(lam_s)]
    )

    half = res / 2.0
    py, px = np.mgrid[0:res, 0:res].astype(np.float64)
    vx = (px + 0.5 - half) / (half * 0.92)  # globe fills 92% of the frame
    vy = (half - py - 0.5) / (half * 0.92)
    rr = vx * vx + vy * vy
    disk = rr <= 1.0
    vz = np.sqrt(np.clip(1.0 - rr, 0.0, None))

    # View-space (vx, vy, vz) → world xyz.
    n_w = vx[..., None] * r + vy[..., None] * u + vz[..., None] * f
    lon = np.arctan2(n_w[..., 2], n_w[..., 0])
    lat = np.arcsin(np.clip(n_w[..., 1], -1.0, 1.0))
    col = (lon + math.pi) / (2.0 * math.pi) * w - 0.5
    row = (0.5 - lat / math.pi) * h - 0.5

    def sample(img: np.ndarray) -> np.ndarray:
        if img.ndim == 2:
            return np.asarray(
                map_coordinates(img, [row, col], order=1, mode="grid-wrap"), dtype=np.float64
            )
        chans = [
            map_coordinates(img[..., c], [row, col], order=1, mode="grid-wrap")
            for c in range(img.shape[2])
        ]
        return np.stack(chans, axis=-1)

    surf = sample(surface_rgb)
    a_cloud = np.clip(sample(cloud_alpha), 0.0, 1.0)[..., None]
    tint = np.array(cloud_rgb, dtype=np.float64) / 255.0

    # Lighting: soft-terminator Lambert, floor of 16% on the night side —
    # real full-disk imagery keeps the night hemisphere readable (user QA:
    # 6% reads as a black bite).  City lights are L5, not here.
    cos_i = np.zeros((res, res))
    cos_i[disk] = (n_w[..., 0] * sun[0] + n_w[..., 1] * sun[1] + n_w[..., 2] * sun[2])[disk]
    light = 0.16 + 0.84 * _smoothstep(-0.06, 0.22, cos_i)[..., None]

    # Clouds: lambert with a slight forward-scatter brightening (clouds are
    # brighter than lambertian near the limb on the day side).  Night-side
    # clouds get no additive lift — a floor term here reads as star-field
    # noise on the dark hemisphere.
    light_cloud = np.clip(light * 1.08, 0.0, 1.1)

    # Pseudo-3D cloud-top lighting (preview only — L5 does real volumetrics):
    # alpha as a cloud-top height proxy, screen-space normals from its
    # gradient, Lambert against the sun vector.  Much of the perceived
    # "texture" in real satellite imagery is this lighting (sunlit walls,
    # shadowed flanks), not the alpha pattern alone — second research pass
    # 2026-10-19.  Normals read a SMOOTHED alpha (σ a few tex px): responding
    # to the fine erosion notches marbles the whole disk (proto11/12 lesson).
    from scipy.ndimage import gaussian_filter

    h_tex = gaussian_filter(cloud_alpha, PREVIEW_EMBOSS_SMOOTH_PX)
    h0 = sample(h_tex)
    hx = np.asarray(
        map_coordinates(h_tex, [row, col + 1.0], order=1, mode="grid-wrap"), dtype=np.float64
    )
    hy = np.asarray(
        map_coordinates(h_tex, [row + 1.0, col], order=1, mode="grid-wrap"), dtype=np.float64
    )
    a_flat = np.clip(h0, 0.0, 1.0)
    s_scr = np.array([np.dot(sun, r), np.dot(sun, u), np.dot(sun, f)])
    s_scr = s_scr / max(np.linalg.norm(s_scr), 1e-9)
    nx = -(hx - h0) * PREVIEW_RELIEF
    ny = -(hy - h0) * PREVIEW_RELIEF
    nlen = np.sqrt(nx * nx + ny * ny + 1.0)
    shade = np.clip((nx * s_scr[0] + ny * s_scr[1] + s_scr[2]) / nlen, 0.0, 1.0)
    term = 0.40 + 1.10 * np.power(shade, 0.9)
    # Gate by local alpha: shading thin haze marbles the whole disk (proto11).
    gate = np.clip(a_flat / 0.15, 0.0, 1.0)
    thickness = PREVIEW_THICK_BASE + PREVIEW_THICK_AMP * a_flat
    light_cloud = np.clip(
        light_cloud * (1.0 + gate * (term * thickness - 1.0))[..., None], 0.0, 1.30
    )

    rgb = surf * light * (1.0 - a_cloud) + tint * light_cloud * a_cloud

    # Atmosphere limb glow: thin blue-ish shell fading with (1 − n·view).
    limb = np.zeros((res, res))
    limb[disk] = 1.0 - vz[disk]
    glow = np.clip(1.0 - limb / 0.06, 0.0, 1.0) ** 2
    atmo = np.array([0.45, 0.62, 0.85])
    rgb = rgb + atmo * glow[..., None] * 0.35 * np.clip(light, 0.0, 1.0)

    rgb[~disk] = 0.0
    return np.asarray(np.clip(rgb, 0.0, 1.0) * 255.0, dtype=np.uint8)


# ---------------------------------------------------------------------------
# Orchestration (CLI leg)
# ---------------------------------------------------------------------------


def cloud_erosion_field(alpha: np.ndarray, radius: int = 3) -> np.ndarray:
    """Local high-pass of the L2 cloud field, used to erode L3 templates.

    Frostbite's shape/erosion split keeps the large-scale cloud shape separate
    from the fine erosion detail.  The L2 texture already carries realistic
    erosion, grain, MCC cells and Worley texture; instead of inventing a second
    FBM hole field for every cyclone, the L3 template is multiplied by this
    local-contrast field.  Values are centred on 0.5: below-average pixels
    (thin cloud / holes) erode the template, above-average pixels keep it.
    """
    r = max(1, int(radius))
    k = 2 * r + 1
    horizontal = np.zeros_like(alpha, dtype=np.float64)
    for dx in range(-r, r + 1):
        horizontal += np.roll(alpha, dx, axis=1)
    horizontal /= k
    local = np.zeros_like(alpha, dtype=np.float64)
    for dy in range(-r, r + 1):
        local += np.roll(horizontal, dy, axis=0)
    local /= k
    detail = alpha - local
    scale = max(float(np.percentile(np.abs(detail), 85.0)), 1e-3)
    return np.clip(0.5 + detail / (2.0 * scale), 0.0, 1.0)


@dataclass(frozen=True)
class AmbientCloudLayers:
    low: np.ndarray
    cirrus: np.ndarray
    cover: np.ndarray
    ocean: np.ndarray
    model_split: bool
    wind_angle: np.ndarray


def ambient_cloud_layers(
    mesh: SurfaceGrid,
    indices: np.ndarray,
    *,
    radius_km: float,
    seed: int,
    cover_scale: float = 1.0,
    weather: WeatherFrame | None = None,
) -> AmbientCloudLayers:
    """Build the shared opacity shells before compositing cyclone tracks."""
    vertical_weights = cloud_vertical_weights(mesh, indices)
    if weather is not None:
        # A live weather-pack frame replaces the annual conditioning: the
        # cover and the two-shell split (classified by the visible cloud top)
        # come from the model's weather at this instant.
        vertical_weights = (weather.low_weight, weather.high_weight)
    cover, u, v, oce, dp = conditioning_grids(mesh, indices)
    if weather is not None:
        # The pack frame's own cloud field supersedes the annual cover.
        cover = weather.cover
        u, v = weather.wind_east, weather.wind_north
    cover = np.clip(cover * cover_scale, 0.0, 1.0)
    high = (weather.wind_east_high, weather.wind_north_high) if weather is not None else None
    products = cloud_texture_equirect(
        cover,
        u,
        v,
        oce,
        dp,
        radius_km=radius_km,
        seed=seed,
        high_wind=high,
    )
    east, north = high if high is not None else (u, v)
    angle = np.arctan2(north, east).astype(np.float32)
    # Low/mid cloud (including the thin haze floor) and high cirrus are
    # kept apart so the L5 renderer can put them on two shells.
    alpha_low = 1.0 - (1.0 - products.alpha_low) * (1.0 - products.alpha_haze)
    alpha_cirrus = products.alpha_cirrus_high
    # GCM vertical cloud split: shift opacity between the two shells where
    # the model puts cloud high or low.  This is applied to the ambient
    # texture only, before the L3 cyclone composite, so storm intensity is
    # not scaled down by the ambient low-cloud weight.
    if vertical_weights is not None:
        low_weight, high_weight = vertical_weights
        alpha_low = np.clip(alpha_low * low_weight, 0.0, 1.0)
        alpha_cirrus = np.clip(alpha_cirrus * high_weight, 0.0, 1.0)
    return AmbientCloudLayers(
        alpha_low, alpha_cirrus, products.cover, oce, vertical_weights is not None, angle
    )


def clouds_globe(
    mesh: SurfaceGrid,
    out_dir: Path,
    *,
    radius_km: float,
    sea_level_m: float = 0.0,
    width: int = 8192,
    height: int = 4096,
    seed: int = 7,
    globe_res: int = 1600,
    center_lon_deg: float = 90.0,
    center_lat_deg: float = 15.0,
    sun_lon_deg: float | None = None,
    sun_lat_deg: float | None = None,
    cover_scale: float = 1.0,
    cyclones: Sequence[Cyclone] | None = None,
    cyclone_seed: int = 41,
    cyclone_source: str | None = None,
    weather: WeatherFrame | None = None,
    atmosphere: AtmosphereModel | None = None,
    cloud_altitude_km: float = CLOUD_ALTITUDE_KM,
    cirrus_altitude_km: float = CIRRUS_ALTITUDE_KM,
    cirrus_shadow_strength: float = 0.6,
    eclipse_shadow: EclipseShadow | None = None,
    cloud_shadows: bool = True,
    sun_glint: bool = True,
    water_roughness: float = 0.08,
    multiple_scattering: bool = True,
    atmosphere_exposure: str = "white_balance",
    provenance: dict[str, str] | None = None,
    debug: bool = False,
) -> dict[str, Path]:
    """Run the full L2 prototype: texture + cover field + globe preview.

    ``cyclones`` optionally overlays L3 parametric cyclone templates on the
    texture (a synthetic track set is a QA placeholder until the L1 layer pack
    provides real tracks).  ``atmosphere`` switches the globe preview from the
    legacy limb-glow composite to the L5 physical atmosphere shell; the
    remaining atmosphere arguments configure that path.  ``debug`` adds the diagnostic
    images nothing downstream reads — the cover field and the two cyclone stages — which are
    tens of MB a run and are only looked at when the cloud or cyclone parameters are being
    tuned.  ``weather`` (a frame
    from :func:`media.weather_conditioning.load_weather_frame`) replaces the
    annual conditioning with the model's own weather at that instant: the
    cover field, the two-shell vertical split and — when the sun arguments are
    left at ``None`` — the sub-solar point all come from the pack frame.

    Writes ``clouds.png`` (RGBA straight-alpha equirect), ``cloud_cover.png``
    (8-bit greyscale placeholder cover field), ``surface.png`` (equirect
    surface base), ``globe.png`` (orthographic preview) and ``meta.json``
    (seed, parameters, source) to ``out_dir``.  ``cover_scale`` multiplies the
    conditioning cover field — 0 skips texture synthesis entirely (surface /
    biome QA mode: only ``surface.png`` + cloud-free ``globe.png``).
    """
    from PIL import Image

    from dreamulator.map.export import export_cell_index_grid, save_rgba_png

    # Sun defaults: a weather frame supplies the model's own sub-solar point;
    # the legacy default keeps the sun 25° west of the view centre.
    if weather is not None:
        sun_lon_deg = weather.subsolar_lon_deg if sun_lon_deg is None else sun_lon_deg
        sun_lat_deg = weather.subsolar_lat_deg if sun_lat_deg is None else sun_lat_deg
    if sun_lon_deg is None:
        sun_lon_deg = center_lon_deg - 25.0
    if sun_lat_deg is None:
        sun_lat_deg = 20.0

    indices = export_cell_index_grid(mesh, width, height)
    uses_gcm_cover = has_gcm_cloud_fields(mesh)
    out_dir.mkdir(parents=True, exist_ok=True)

    surface = surface_base_rgb(mesh, indices, sea_level_m, radius_km=radius_km)
    surf8 = np.asarray(np.clip(surface, 0.0, 1.0) * 255.0, dtype=np.uint8)
    Image.fromarray(surf8, "RGB").save(str(out_dir / "surface.png"))

    paths: dict[str, Path] = {"surface": out_dir / "surface.png"}
    ambient = None
    if cover_scale > 0.0:
        ambient = ambient_cloud_layers(
            mesh, indices, radius_km=radius_km, seed=seed, cover_scale=cover_scale, weather=weather
        )
        alpha_low, alpha_cirrus = ambient.low, ambient.cirrus
        alpha = alpha_low
        if cyclones:
            from dreamulator.media.cyclone_render import (
                cyclone_alpha,
                cyclone_clear,
                cyclone_envelope,
                warp_cyclone_texture,
            )

            # Synthetic tracks do not know the coastline; drop tropical
            # centres that land on a continent (L1 tracks never do).
            rows = np.clip(
                ((90.0 - np.array([c.lat_deg for c in cyclones])) / 180.0 * height), 0, height - 1
            ).astype(int)
            cols = np.clip(
                ((np.array([c.lon_deg for c in cyclones]) + 180.0) / 360.0 * width), 0, width - 1
            ).astype(int)
            cyclones = [
                c
                for c, r, q in zip(cyclones, rows, cols, strict=True)
                if c.kind != "tropical" or ambient.ocean[r, q] > 0.5
            ]
        if cyclones:
            alpha = warp_cyclone_texture(alpha, list(cyclones), radius_km=radius_km)
            # L3 supplies the comma shape; L2 supplies the erosion detail.
            erosion = cloud_erosion_field(alpha_low)
            template = cyclone_alpha(
                list(cyclones),
                height=height,
                width=width,
                radius_km=radius_km,
                seed=cyclone_seed,
                erosion=erosion,
            )
            clear = cyclone_clear(list(cyclones), height=height, width=width, radius_km=radius_km)
            envelope = cyclone_envelope(
                list(cyclones),
                height=height,
                width=width,
                radius_km=radius_km,
                seed=cyclone_seed,
            )
            # Inside a storm the ambient deck is modulated (not replaced) by the
            # template: band troughs thin the deck, crests brighten it, so the
            # cyclone reads without punching a clear moat in the cloud field.
            base = alpha * (1.0 - clear)
            # Extratropical comma: replace the deck with the textured template
            # inside the envelope instead of screen-brightening it.  Screen
            # pushes every bright template pixel to white; the lerp preserves
            # the template's L2-derived erosion holes and caps the head below
            # pure white.  Tropical storms keep the screen composite below.
            extratropical = [c for c in cyclones if c.kind == "extratropical"]
            if extratropical:
                extra_env = cyclone_envelope(
                    extratropical,
                    height=height,
                    width=width,
                    radius_km=radius_km,
                    seed=cyclone_seed,
                )
                extra_template = cyclone_alpha(
                    extratropical,
                    height=height,
                    width=width,
                    radius_km=radius_km,
                    seed=cyclone_seed,
                    erosion=erosion,
                )
                base = base * (1.0 - 0.90 * extra_env) + 0.90 * extra_env * extra_template
            # Tropical storms: screen the banded template over the ambient
            # deck; it raises cloud amount without a hard disk edge and keeps
            # the L2 texture.
            tropical = [c for c in cyclones if c.kind == "tropical"]
            if tropical:
                trop_env = cyclone_envelope(
                    tropical,
                    height=height,
                    width=width,
                    radius_km=radius_km,
                    seed=cyclone_seed,
                )
                trop_template = cyclone_alpha(
                    tropical,
                    height=height,
                    width=width,
                    radius_km=radius_km,
                    seed=cyclone_seed,
                )
                base = 1.0 - (1.0 - base) * (1.0 - 0.95 * trop_env * trop_template)
            alpha = np.clip(base, 0.0, 1.0)
            if debug:
                Image.fromarray((template * 255.0).astype(np.uint8), "L").save(
                    str(out_dir / "cyclone_template.png")
                )
                paths["cyclone_template"] = out_dir / "cyclone_template.png"
                Image.fromarray((envelope * 255.0).astype(np.uint8), "L").save(
                    str(out_dir / "cyclone_envelope.png")
                )
                paths["cyclone_envelope"] = out_dir / "cyclone_envelope.png"
        alpha_low = alpha
        layer_rgba = np.empty((height, width, 4), dtype=np.uint8)
        layer_rgba[..., 0] = CLOUD_RGB[0]
        layer_rgba[..., 1] = CLOUD_RGB[1]
        layer_rgba[..., 2] = CLOUD_RGB[2]
        layer_rgba[..., 3] = (np.clip(alpha_low, 0.0, 1.0) * 255.0).astype(np.uint8)
        save_rgba_png(layer_rgba, out_dir / "clouds_low.png")
        layer_rgba[..., 3] = (np.clip(alpha_cirrus, 0.0, 1.0) * 255.0).astype(np.uint8)
        save_rgba_png(layer_rgba, out_dir / "clouds_cirrus.png")
        # The merged ``clouds.png`` was the two shells composited — the same pixels again, at
        # 30 MB a 4K run and about 120 MB at 8K.  Consumers read the two shells; the ones that
        # still fall back to the merged file keep working on exports that have one.
        paths["clouds_low"] = out_dir / "clouds_low.png"
        paths["clouds_cirrus"] = out_dir / "clouds_cirrus.png"
        if debug:
            Image.fromarray((ambient.cover * 255.0).astype(np.uint8), "L").save(
                str(out_dir / "cloud_cover.png")
            )
            paths["cover"] = out_dir / "cloud_cover.png"
    else:
        alpha = np.zeros((height, width), dtype=np.float64)
        alpha_low = np.zeros((height, width), dtype=np.float64)
        alpha_cirrus = np.zeros((height, width), dtype=np.float64)

    if atmosphere is not None:
        from dreamulator.media.atmosphere_render import render_globe_atmosphere

        ocean_cells = np.array([c.elevation < sea_level_m for c in mesh.cells], dtype=bool)
        globe = render_globe_atmosphere(
            surface,
            alpha_low,
            cloud_alpha_high=alpha_cirrus,
            res=globe_res,
            center_lon_deg=center_lon_deg,
            center_lat_deg=center_lat_deg,
            sun_lon_deg=sun_lon_deg,
            sun_lat_deg=sun_lat_deg,
            model=atmosphere,
            cloud_altitude_km=cloud_altitude_km,
            cirrus_altitude_km=cirrus_altitude_km,
            cirrus_shadow_strength=cirrus_shadow_strength,
            eclipse_shadow=eclipse_shadow,
            cloud_shadows=cloud_shadows,
            ocean_mask=ocean_cells[indices].astype(np.float64),
            sun_glint=sun_glint,
            water_roughness=water_roughness,
            multiple_scattering=multiple_scattering,
            exposure=atmosphere_exposure,
        )
    else:
        globe = render_globe_preview(
            surface,
            alpha,
            res=globe_res,
            center_lon_deg=center_lon_deg,
            center_lat_deg=center_lat_deg,
            sun_lon_deg=sun_lon_deg,
            sun_lat_deg=sun_lat_deg,
        )
    Image.fromarray(globe, "RGB").save(str(out_dir / "globe.png"))
    paths["globe"] = out_dir / "globe.png"

    meta = {
        "chain": "L2 procedural cloud texture (prototype)",
        "spec": "orbital weather-globe L2 procedural cloud texture",
        "radius_km": radius_km,
        "sea_level_m": sea_level_m,
        "grid": [width, height],
        "seed": seed,
        "globe": {
            "res": globe_res,
            "center_lon_deg": center_lon_deg,
            "center_lat_deg": center_lat_deg,
            "sun_lon_deg": sun_lon_deg,
            "sun_lat_deg": sun_lat_deg,
        },
        "params": {
            "billow_wavelength_km": BILLOW_WAVELENGTH_KM,
            "billow_octaves": BILLOW_OCTAVES,
            "warp_wavelength_km": WARP_WAVELENGTH_KM,
            "warp_amplitude_km": WARP_AMPLITUDE_KM,
            "wind_warp_km_per_m_s": WIND_WARP_KM_PER_M_S,
            "cirrus_streak_km": CIRRUS_STREAK_KM,
            "cirrus_ref_wind_m_s": CIRRUS_REF_WIND_M_S,
        },
        "cover_field": (
            "GCM weather pack cloud_total (per-frame, time-averaged + Gaussian-smoothed)"
            if weather is not None
            else (
                "GCM cloud_total_frac (annual mean, ISCCP total)"
                if uses_gcm_cover
                else "PLACEHOLDER (precip + SLP-anomaly proxy) — replace with GCM layer pack"
            )
        ),
        "vertical_cloud_weights": (
            "weather pack low/mid vs high cloud fractions (per-frame)"
            if weather is not None
            else (
                "GCM low/mid vs high cloud fractions" if ambient and ambient.model_split else None
            )
        ),
        "weather_pack": weather.meta if weather is not None else None,
        "cover_scale": cover_scale,
        "cyclones": {
            "count": len(cyclones) if cyclones else 0,
            "source": cyclone_source
            or ("synthetic placeholder (L1 tracks pending)" if cyclones else None),
            "seed": cyclone_seed if cyclones else None,
            "tracks": [asdict(c) for c in cyclones] if cyclones else [],
        },
        "atmosphere": (
            {
                **atmosphere_summary(
                    atmosphere,
                    exposure=atmosphere_exposure,
                    sun_glint=sun_glint,
                    water_roughness=water_roughness,
                    multiple_scattering=multiple_scattering,
                ),
                "cloud_altitude_km": cloud_altitude_km,
                "cirrus_altitude_km": cirrus_altitude_km,
                "cirrus_shadow_strength": cirrus_shadow_strength,
                "cloud_shadows": cloud_shadows,
            }
            if atmosphere is not None
            else None
        ),
        "eclipse": asdict(eclipse_shadow) if eclipse_shadow is not None else None,
        "provenance": provenance or {},
    }
    with (out_dir / "meta.json").open("w", encoding="utf-8") as fh:
        json.dump(meta, fh, ensure_ascii=False, indent=2)

    paths["meta"] = out_dir / "meta.json"
    return paths
