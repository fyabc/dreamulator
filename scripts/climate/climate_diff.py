#!/usr/bin/env python3
"""Climate build diff tool — compare two demo climate outputs.

Usage:
    uv run python scripts/climate/climate_diff.py \\
        data/worlds/demo/maps/satellite_demo \\
        data/worlds/demo/maps/satellite_demo

Compares the two most recent mesh files and reports:
- Global summaries (T, P, Köppen counts)
- Top-N cells with largest precipitation / temperature changes
- Band averages by latitude

Useful for verifying small climate modifications where frontend
visualisation is too coarse to see the difference.
"""

import argparse
import json
from collections import Counter
from pathlib import Path

import numpy as np


def load(path: str) -> tuple[dict[str, np.ndarray], dict, str]:
    from dreamulator.map.export import find_mesh_file, load_surface_grid
    from dreamulator.map.grid_columns import cell_column
    from dreamulator.map.layout import PlanetLayout

    mesh_file = find_mesh_file(Path(path))
    if mesh_file is None:
        raise FileNotFoundError(f"no mesh file under {path}")
    mesh = load_surface_grid(mesh_file)
    cells = {
        key: cell_column(mesh.cells, key)
        for key in ("temperature_C", "precipitation_mm", "lat", "lon", "area_km2")
    }
    cells["biome"] = cell_column(mesh.cells, "biome", object)
    cells["water_class"] = cell_column(mesh.cells, "water_class", object)
    cells["elevation"] = cell_column(mesh.cells, "elevation")
    # Köppen counts
    koppen_file = PlanetLayout.for_planet(Path(path)).read_path("koppen_json")
    kc = Counter()
    if koppen_file is not None:
        koppen = json.loads(koppen_file.read_text(encoding="utf-8"))
        kc.update(koppen.get("cells", {}).values())
    return cells, kc, getattr(mesh, "grid_id", "cvt")


def main():
    p = argparse.ArgumentParser(description="Diff two demo climate builds")
    p.add_argument("old", help="Path to old build (e.g. data/worlds/demo/maps/satellite_demo)")
    p.add_argument("new", help="Path to new build (e.g. data/worlds/demo/maps/satellite_demo)")
    p.add_argument("--top", type=int, default=10, help="Top-N cells to show (default 10)")
    p.add_argument("--band-width", type=float, default=10.0, help="Latitude band width (deg)")
    args = p.parse_args()

    old_cells, old_k, old_id = load(args.old)
    new_cells, new_k, new_id = load(args.new)
    lat, lon = old_cells["lat"], old_cells["lon"]
    if (
        old_id != new_id
        or not np.array_equal(lat, new_cells["lat"])
        or not np.array_equal(lon, new_cells["lon"])
    ):
        p.error("Cell-by-cell comparisons require the same grid and cell order")
    t_old, t_new = old_cells["temperature_C"], new_cells["temperature_C"]
    p_old, p_new = old_cells["precipitation_mm"], new_cells["precipitation_mm"]
    water = old_cells["water_class"]
    land = np.where(np.isin(water, ["land", "ocean"]), water == "land", old_cells["elevation"] >= 0)
    ocean = ~land

    def mean(values, mask=None):
        valid = np.isfinite(values)
        if mask is not None:
            valid &= mask
        if not valid.any():
            return np.nan
        return np.average(values[valid], weights=old_cells["area_km2"][valid])

    # ── global ──
    print("=" * 60)
    print("  AREA-WEIGHTED GLOBAL SUMMARY")
    print("=" * 60)
    dt = t_new - t_old
    dp = p_new - p_old
    print(f"  Temperature  : {mean(t_old):.2f} -> {mean(t_new):.2f} °C  (Δ={mean(dt):+.3f})")
    print(f"  T (land)     : {mean(t_old, land):.2f} -> {mean(t_new, land):.2f} °C")
    print(f"  T (ocean)    : {mean(t_old, ocean):.2f} -> {mean(t_new, ocean):.2f} °C")
    print(
        f"  T min/max    : {np.nanmin(t_old):.1f}/{np.nanmax(t_old):.1f} -> "
        f"{np.nanmin(t_new):.1f}/{np.nanmax(t_new):.1f}"
    )
    print(f"  Precipitation: {mean(p_old):.0f} -> {mean(p_new):.0f} mm/yr  (Δ={mean(dp):+.1f})")
    print(f"  P (land)     : {mean(p_old, land):.0f} -> {mean(p_new, land):.0f} mm/yr")

    # ── Köppen ──
    if old_k and new_k:
        all_keys = sorted(set(old_k) | set(new_k))
        print("\n  Koppen changes (>10 cells):")
        for k in all_keys:
            dk = new_k.get(k, 0) - old_k.get(k, 0)
            if abs(dk) >= 10:
                print(f"    {k:>6s}: {old_k.get(k, 0):>5d} -> {new_k.get(k, 0):<5d}  ({dk:+d})")

    # ── Biomes ──
    b_old = Counter(code or "(none)" for code in old_cells["biome"])
    b_new = Counter(code or "(none)" for code in new_cells["biome"])
    all_b = sorted(set(b_old) | set(b_new))
    print("\n  Biome changes (>10 cells):")
    for k in all_b:
        db = b_new.get(k, 0) - b_old.get(k, 0)
        if abs(db) >= 10:
            print(f"    {k:>25s}: {b_old.get(k, 0):>5d} -> {b_new.get(k, 0):<5d}  ({db:+d})")

    # ── Band averages ──
    bw = args.band_width
    print(f"\n{'=' * 60}")
    print(f"  BAND AVERAGES ({bw} deg)")
    print(f"{'=' * 60}")
    for lo in range(-90, 90, int(bw)):
        hi = lo + bw
        mask = (lat >= lo) & (lat < hi)
        if not mask.any():
            continue
        dt_band = float(mean(dt, mask))
        dp_band = float(mean(dp, mask))
        if abs(dt_band) > 0.01 or abs(dp_band) > 0.5:
            print(
                f"  {int(lo):+4d} to {int(hi):+4d} deg: dT={dt_band:+.2f} C dP={dp_band:+.0f} mm/yr"
            )

    # ── Top-N precipitation changes ──
    print(f"\n{'=' * 60}")
    print(f"  TOP {args.top} PRECIPITATION CHANGES")
    print(f"{'=' * 60}")
    abs_dp = np.abs(dp)
    top_idx = np.argsort(abs_dp)[-args.top :][::-1]
    for i in top_idx:
        print(
            f"  lat={lat[i]:.1f} lon={lon[i]:.1f}  "
            f"P: {p_old[i]:.0f} -> {p_new[i]:.0f} mm/yr  (Δ={dp[i]:+.0f})  "
            f"T: {t_old[i]:.1f} -> {t_new[i]:.1f} °C"
        )

    # ── Top-N temperature changes ──
    print(f"\n  TOP {args.top} TEMPERATURE CHANGES")
    abs_dt = np.abs(dt)
    top_idx = np.argsort(abs_dt)[-args.top :][::-1]
    for i in top_idx:
        print(
            f"  lat={lat[i]:.1f} lon={lon[i]:.1f}  "
            f"T: {t_old[i]:.1f} -> {t_new[i]:.1f} °C  (Δ={dt[i]:+.2f})  "
            f"P: {p_old[i]:.0f} -> {p_new[i]:.0f} mm/yr"
        )


if __name__ == "__main__":
    main()
