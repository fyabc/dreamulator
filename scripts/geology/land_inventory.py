#!/usr/bin/env python3
"""Rank land components into continents, subcontinents and island classes.

Usage::

    uv run python scripts/geology/land_inventory.py \
        data/worlds/myworld/maps/planet_gaia \
        --terrain-png exports/terrain-review/myworld-hotspots-v4/terrain.png \
        --out-dir exports/terrain-review/myworld-land-inventory --plot
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt
import numpy as np

from dreamulator.map.export import find_mesh_file, load_cvt_mesh_model
from dreamulator.map.land_inventory import inventory_counts, inventory_land

_COLORS = {
    "continent": "#ff5b4a",
    "subcontinent": "#ff9b2f",
    "large_island": "#ffd84a",
    "medium_island": "#5ce1e6",
    "small_island": "#d76cff",
    "islet": "#bbbbbb",
}
_SHORT = {
    "continent": "C",
    "subcontinent": "S",
    "large_island": "L",
    "medium_island": "M",
    "small_island": "m",
    "islet": "i",
}


def _plot(mesh_path: Path, terrain_png: Path | None, regions, out: Path) -> None:
    mesh = load_cvt_mesh_model(mesh_path)
    fig, ax = plt.subplots(figsize=(18, 9))
    if terrain_png and terrain_png.exists():
        ax.imshow(
            np.asarray(plt.imread(terrain_png)),
            extent=(-180, 180, -90, 90),
            origin="upper",
            aspect="auto",
        )
    else:
        ax.scatter(
            [c.lon for c in mesh.cells],
            [c.lat for c in mesh.cells],
            c=["#6c8f55" if c.elevation >= 0 else "#1a4a6b" for c in mesh.cells],
            s=0.3,
            linewidths=0,
        )
    for index, region in enumerate(regions):
        color = _COLORS[region.kind]
        ax.scatter(
            [region.lon],
            [region.lat],
            s=70,
            marker="o",
            facecolors="none",
            edgecolors=color,
            linewidths=1.5,
            zorder=5,
        )
        if region.kind in ("continent", "subcontinent", "large_island") or index < 20:
            ax.annotate(
                f"{_SHORT[region.kind]}{index + 1}",
                (region.lon, region.lat),
                xytext=(4, 4),
                textcoords="offset points",
                color=color,
                fontsize=7,
                weight="bold",
                zorder=6,
            )
    ax.set_xlim(-180, 180)
    ax.set_ylim(-90, 90)
    ax.set_xticks(np.arange(-180, 181, 30))
    ax.set_yticks(np.arange(-90, 91, 30))
    ax.grid(alpha=0.15, linewidth=0.5)
    ax.set_xlabel("longitude")
    ax.set_ylabel("latitude")
    ax.set_title("Land inventory: continents, subcontinents and islands")
    fig.tight_layout()
    fig.savefig(out, dpi=160)
    plt.close(fig)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("map", type=Path)
    ap.add_argument("--out-dir", type=Path, default=Path("exports/land-inventory"))
    ap.add_argument("--terrain-png", type=Path, default=None)
    ap.add_argument("--sea-level-m", type=float, default=0.0)
    ap.add_argument("--min-area-km2", type=float, default=1.0e4)
    ap.add_argument("--plot", action="store_true")
    args = ap.parse_args()
    mesh_path = find_mesh_file(args.map)
    if mesh_path is None:
        raise SystemExit(f"no CVT mesh under {args.map}")
    mesh = load_cvt_mesh_model(mesh_path)
    regions = inventory_land(mesh, args.sea_level_m, min_area_km2=args.min_area_km2)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "mesh": str(mesh_path),
        "sea_level_m": args.sea_level_m,
        "counts": inventory_counts(regions),
        "regions": [
            {
                "id": r.region_id + 1,
                "kind": r.kind,
                "area_km2": round(r.area_km2, 1),
                "lon": round(r.lon, 3),
                "lat": round(r.lat, 3),
                "cell_count": r.cell_count,
                "bbox": [
                    round(r.lon_min, 2),
                    round(r.lon_max, 2),
                    round(r.lat_min, 2),
                    round(r.lat_max, 2),
                ],
            }
            for r in regions
        ],
    }
    (args.out_dir / "land_inventory.json").write_text(
        json.dumps(payload, indent=2), encoding="utf-8"
    )
    if args.plot:
        _plot(
            mesh_path,
            args.terrain_png,
            regions,
            args.out_dir / "land_inventory_map.png",
        )
    counts = payload["counts"]
    print(
        f"continents={counts['continent']} subcontinents={counts['subcontinent']} "
        f"large={counts['large_island']} medium={counts['medium_island']} "
        f"small={counts['small_island']} -> {args.out_dir}"
    )


if __name__ == "__main__":
    main()
