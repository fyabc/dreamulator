"""Shared runoff reference and channel onset, independent of the hydrology solver."""

from dreamulator.result_contract import REFERENCE_MONTH_DAYS

#: Reference land runoff anchoring the channel-onset threshold, mm/yr:
#: Earth's land-surface mean annual runoff ≈ 300 mm/yr (global land P
#: ≈ 800 mm/yr, R ≈ 306 — the literature value).  The runoff weight is
#: normalised by this FIXED reference, not the window's land mean, so the
#: river threshold reads as an absolute minimum mean discharge in every
#: window: a hyperarid window must not re-denominate its few trickles
#: into rivers (at its own R̄ ≈ 20 mm/yr the threshold would fall to
#: ~0.1 m³/s and wadis would sprawl — the 2026-10-17 desert-window lesson).
RUNOFF_REFERENCE_MM = 300.0
#: Channel-onset threshold, in reference-runoff-cell units on the PACK grid
#: (refine scales it by factor² for the finer raster).  Three layers of
#: rationale.  The ×factor² scaling keeps a window's network
#: resolution-invariant: the threshold counts cells, and cells per unit
#: area grow as res².  The 3000 base was calibrated 2026-10 against
#: Natural Earth-style sheet density — "the smallest permanently drawn
#: river".  With the runoff weight normalised by RUNOFF_REFERENCE_MM it
#: reads physically as a fixed minimum mean annual discharge
#: Q ≈ thr × R₀ × cell_area ≈ 2.1 m³/s at the 2048/550 km pack grid —
#: the headwater scale of the finest (0.09 mm) river symbol; denser
#: headwaters mean lowering it (halve it ≈ 1 m³/s).
RIVER_THRESHOLD_CELLS = 3000

#: Pixel size of the pack grid the channel-onset threshold was calibrated on
#: (2048 px over a 550 km window).
RIVER_THRESHOLD_PACK_KM_PER_PX = 550.0 / 2048.0


MONTH_SECONDS = REFERENCE_MONTH_DAYS * 86400
CHANNEL_Q_M3S = (
    RIVER_THRESHOLD_CELLS
    * RIVER_THRESHOLD_PACK_KM_PER_PX**2
    * RUNOFF_REFERENCE_MM
    * 1000
    / (12 * MONTH_SECONDS)
)
