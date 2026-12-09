#!/usr/bin/env python3
"""Compare the saved model’s latitude profiles with ERA5 temperature and GPCP rain.

Rebuild the desired world branch with dreamulator build before scoring new code.
"""

from __future__ import annotations

import argparse
import time
from pathlib import Path

import numpy as np


def _find_project_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _zonal_means(
    mesh, field: str, band_deg: float
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Zonal-mean of `field` in latitude bands: (combined, land, ocean, centers)."""
    n_bands = int(round(180.0 / band_deg))
    comb_sum = np.zeros(n_bands)
    comb_cnt = np.zeros(n_bands, dtype=int)
    land_sum = np.zeros(n_bands)
    land_cnt = np.zeros(n_bands, dtype=int)
    ocean_sum = np.zeros(n_bands)
    ocean_cnt = np.zeros(n_bands, dtype=int)
    centers = np.array([90.0 - band_deg * (b + 0.5) for b in range(n_bands)])

    for c in mesh.cells:
        v = getattr(c, field, None)
        if v is None:
            continue
        b = int(np.clip((90.0 - c.lat) / band_deg, 0, n_bands - 1))
        comb_sum[b] += v
        comb_cnt[b] += 1
        if c.elevation >= 0.0:
            land_sum[b] += v
            land_cnt[b] += 1
        else:
            ocean_sum[b] += v
            ocean_cnt[b] += 1

    def _mean(s, c):
        return np.where(c > 0, s / np.maximum(c, 1), np.nan)

    return (
        _mean(comb_sum, comb_cnt),
        _mean(land_sum, land_cnt),
        _mean(ocean_sum, ocean_cnt),
        centers,
    )


def _ref_at_centers(ref_2deg: np.ndarray, centers: np.ndarray) -> np.ndarray:
    """Look up the 2°-band reference (index i → latitude 90−2i, 90N→90S) at `centers`."""
    idx = np.clip(np.round((90.0 - centers) / 2.0).astype(int), 0, len(ref_2deg) - 1)
    return ref_2deg[idx]


def _report(
    name: str,
    sim: np.ndarray,
    land: np.ndarray,
    ocean: np.ndarray,
    ref: np.ndarray,
    centers: np.ndarray,
    unit: str,
) -> dict:
    valid = ~np.isnan(sim)
    diff = sim[valid] - ref[valid]
    rmse = float(np.sqrt(np.mean(diff**2)))
    bias = float(np.mean(diff))
    r = float(np.corrcoef(sim[valid], ref[valid])[0, 1])

    print(f"\n--- {name} ({unit}) ---")
    print(f"  combined: RMSE={rmse:.1f}  bias={bias:+.1f}  corr={r:.3f}")
    print(f"  {'lat':>6} {'comb':>8} {'ref':>8} {'bias':>8} {'land':>8} {'ocean':>8}")
    for i in range(len(centers)):
        if not np.isnan(sim[i]):
            lv = f"{land[i]:>8.1f}" if not np.isnan(land[i]) else f"{'-':>8}"
            ov = f"{ocean[i]:>8.1f}" if not np.isnan(ocean[i]) else f"{'-':>8}"
            print(
                f"  {centers[i]:>5.0f} {sim[i]:>8.1f} {ref[i]:>8.1f} "
                f"{sim[i] - ref[i]:>+8.1f} {lv} {ov}"
            )

    verdict = (
        "shape OK (amplitude/calibration issue)"
        if abs(r) > 0.9
        else "shape WRONG (physics/engine issue)"
    )
    print(f"  -> {verdict}")
    return {"rmse": round(rmse, 1), "bias": round(bias, 1), "corr": round(r, 3), "verdict": verdict}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--world", default="earth")
    parser.add_argument("--planet", default="planet_earth")
    parser.add_argument("--world-dir", default="data/worlds")
    parser.add_argument("--branch", default="climate-dev", help="use an empty string for root")
    parser.add_argument("--band", type=float, default=5.0)
    parser.add_argument("--rebuild", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    t_start = time.time()

    from dreamulator.validate_climate import _ZONAL_PRECIP_REF, _ZONAL_TEMP_REF

    if args.rebuild:
        parser.error(
            "Build separately with dreamulator build WORLD --only climate --force, "
            "then rerun this diagnostic."
        )

    from dreamulator.validate_climate import load_saved_model_climate

    world_dir = _find_project_root() / args.world_dir / args.world
    try:
        mesh, _, scope, metadata = load_saved_model_climate(
            world_dir, args.planet, args.branch or None
        )
    except (OSError, ValueError) as error:
        parser.error(str(error))
    solver = metadata.get("climate_solver") or "unknown solver"
    print(f"Saved climate from {scope.name} ({solver}).")

    if any(c.temperature_C is None or c.precipitation_mm is None for c in mesh.cells):
        parser.error("The saved climate lacks complete annual temperature and rain fields.")

    # Temperature
    t_comb, t_land, t_ocean, centers = _zonal_means(mesh, "temperature_C", args.band)
    t_ref = _ref_at_centers(_ZONAL_TEMP_REF, centers)
    _report("Temperature", t_comb, t_land, t_ocean, t_ref, centers, "°C")

    # Precipitation
    p_comb, p_land, p_ocean, _ = _zonal_means(mesh, "precipitation_mm", args.band)
    p_ref = _ref_at_centers(_ZONAL_PRECIP_REF, centers)
    _report("Precipitation", p_comb, p_land, p_ocean, p_ref, centers, "mm/yr")

    print(f"\n(total {time.time() - t_start:.1f}s, saved-result mode)")


if __name__ == "__main__":
    main()
