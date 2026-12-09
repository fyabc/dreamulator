#!/usr/bin/env python3
"""Compare saved Köppen classes with the Beck reference in regional bins.

Rebuild the desired world branch with dreamulator build before scoring new code.
"""

from __future__ import annotations

import argparse
import time
from pathlib import Path

import numpy as np


def _find_project_root() -> Path:
    d = Path(__file__).resolve().parents[2]
    return d


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--world", default="earth")
    parser.add_argument("--planet", default="planet_earth")
    parser.add_argument("--world-dir", default="data/worlds")
    parser.add_argument(
        "--branch", default="climate-dev", help="branch whose mesh matches koppen_obs.json"
    )
    parser.add_argument("--lat-band", type=float, default=15.0)
    parser.add_argument("--lon-bin", type=float, default=30.0)
    parser.add_argument("--polar-bound", type=float, default=60.0)
    parser.add_argument("--top", type=int, default=10, help="number of best/worst bins to show")
    parser.add_argument("--rebuild", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    t_start = time.time()

    if args.rebuild:
        parser.error(
            "Build separately with dreamulator build WORLD --only climate --force, "
            "then rerun this diagnostic."
        )

    from dreamulator.validate_climate import load_saved_model_climate

    world_dir = _find_project_root() / args.world_dir / args.world
    try:
        mesh, map_dir, scope, metadata = load_saved_model_climate(
            world_dir, args.planet, args.branch or None
        )
    except (OSError, ValueError) as error:
        parser.error(str(error))
    solver = metadata.get("climate_solver") or "unknown solver"
    print(f"Saved climate from {scope.name} ({solver}).")

    from dreamulator.validate_climate import load_koppen_reference

    try:
        obs_cells, alignment = load_koppen_reference(mesh, map_dir / "koppen_obs.json")
    except ValueError as error:
        parser.error(str(error))
    print(f"Reference grid alignment: {alignment}.")

    if not any(cell.koppen_class for cell in mesh.cells):
        parser.error("The saved climate does not contain Köppen classes.")

    # Aggregate accuracy per grid bin
    # bin: (lat_band, lon_bin) for non-polar; ("N polar"/"S polar", None) for polar caps
    stats: dict[tuple, list[int]] = {}  # (lat_lo, lon_lo) -> [match, total]

    for c in mesh.cells:
        obs = obs_cells.get(str(c.id), "N/A")
        sim = c.koppen_class or "Ocean"
        if obs == "N/A" or sim == "Ocean":
            continue

        lat = c.lat
        if abs(lat) > args.polar_bound:
            key = ("N polar" if lat > 0 else "S polar", None)
        else:
            lat_lo = float(np.floor(lat / args.lat_band) * args.lat_band)
            lon_lo = float(
                np.floor(((c.lon + 180.0) % 360.0) / args.lon_bin) * args.lon_bin - 180.0
            )
            key = (lat_lo, lon_lo)

        if key not in stats:
            stats[key] = [0, 0]
        stats[key][1] += 1
        if obs == sim:
            stats[key][0] += 1

    # Report: sorted by accuracy
    rows = []
    for (lat_key, lon_key), (match, total) in stats.items():
        acc = match / total if total else 0.0
        rows.append((acc, match, total, lat_key, lon_key))

    rows.sort(key=lambda r: -r[0])

    print(
        f"\n=== Koppen spatial accuracy by grid (lat band {args.lat_band} deg, "
        f"lon bin {args.lon_bin} deg, polar merged |lat|>{args.polar_bound} deg) ===\n"
    )
    print(f"{'lat':>10} {'lon':>8} {'acc':>6} {'n':>6}")

    def _fmt(lat_key, lon_key):
        if lon_key is None:
            return f"{lat_key:>10} {'-':>8}"
        return f"{lat_key:>8.0f} {lon_key:>7.0f}"

    print("  - best bins -")
    for acc, _match, total, lat_key, lon_key in rows[: args.top]:
        print(f"  {_fmt(lat_key, lon_key)} {acc:>5.1%} {total:>6}")

    print("  - worst bins -")
    for acc, _match, total, lat_key, lon_key in rows[-args.top :]:
        print(f"  {_fmt(lat_key, lon_key)} {acc:>5.1%} {total:>6}")

    # Overall accuracy for reference
    total_match = sum(m for m, _ in stats.values())
    total_n = sum(t for _, t in stats.values())
    print(
        f"\n  Overall spatial accuracy: {total_match / total_n:.1%} ({total_match}/{total_n} cells)"
    )

    print(f"\n(total {time.time() - t_start:.1f}s, saved-result mode)")


if __name__ == "__main__":
    main()
