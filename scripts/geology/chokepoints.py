#!/usr/bin/env python3
"""Inventory and overlay of straits and isthmuses on a CVT map.

A strait is a narrow water gap between two large land components.  An isthmus
is a narrow land neck: the detector erodes a coastal band of half the maximum
width and keeps land components that split into two substantial interiors.
The overlay marks straits as cyan circles and isthmuses as orange diamonds.

Usage::

    uv run python scripts/geology/chokepoints.py \
        data/worlds/myworld/maps/planet_gaia --out-dir exports/chokepoints \
        --terrain-png exports/terrain-review/myworld-hotspots-v4/terrain.png --plot
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt
import numpy as np
from matplotlib.patches import Patch

from dreamulator.map.chokepoints import detect_chokepoints
from dreamulator.map.export import find_mesh_file, load_cvt_mesh_model


def _load_terrain(path: Path) -> np.ndarray | None:
    if not path.exists():
        return None
    return np.asarray(plt.imread(path))


def _plot(
    mesh_path: Path,
    terrain_png: Path | None,
    chokepoints,
    out: Path,
    *,
    sea_level_m: float,
) -> None:
    mesh = load_cvt_mesh_model(mesh_path)
    terrain = _load_terrain(terrain_png) if terrain_png else None
    fig, ax = plt.subplots(figsize=(18, 9))
    if terrain is not None:
        ax.imshow(terrain, extent=(-180, 180, -90, 90), origin="upper", aspect="auto")
    else:
        lon = np.array([c.lon for c in mesh.cells])
        lat = np.array([c.lat for c in mesh.cells])
        elev = np.array([c.elevation for c in mesh.cells])
        colors = np.where(elev >= sea_level_m, "#6c8f55", "#1a4a6b")
        ax.scatter(lon, lat, c=colors, s=0.3, linewidths=0)
    for index, point in enumerate(chokepoints, start=1):
        color = "#35e0ff" if point.kind == "strait" else "#ff9b2f"
        marker = "o" if point.kind == "strait" else "D"
        ax.scatter(
            [point.lon],
            [point.lat],
            s=90,
            marker=marker,
            facecolors="none",
            edgecolors=color,
            linewidths=1.8,
            zorder=5,
        )
        ax.annotate(
            f"{'S' if point.kind == 'strait' else 'I'}{index}",
            (point.lon, point.lat),
            xytext=(5, 5),
            textcoords="offset points",
            color=color,
            fontsize=8,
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
    handles = [
        Patch(facecolor="none", edgecolor="#35e0ff", label="strait"),
        Patch(facecolor="none", edgecolor="#ff9b2f", label="isthmus"),
    ]
    ax.legend(handles=handles, loc="lower left")
    ax.set_title(
        f"Chokepoints: {sum(p.kind == 'strait' for p in chokepoints)} straits, "
        f"{sum(p.kind == 'isthmus' for p in chokepoints)} isthmuses"
    )
    fig.tight_layout()
    fig.savefig(out, dpi=160)
    plt.close(fig)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("map", type=Path, help="planet map directory containing the mesh")
    ap.add_argument("--out-dir", type=Path, default=Path("exports/chokepoints"))
    ap.add_argument("--terrain-png", type=Path, default=None, help="background terrain image")
    ap.add_argument("--max-width-km", type=float, default=300.0)
    ap.add_argument("--min-land-area-km2", type=float, default=1.0e5)
    ap.add_argument("--min-both-land-area-km2", type=float, default=4.0e5)
    ap.add_argument("--min-isthmus-piece-km2", type=float, default=1.0e6)
    ap.add_argument("--sea-level-m", type=float, default=0.0)
    ap.add_argument("--plot", action="store_true")
    args = ap.parse_args()

    mesh_path = find_mesh_file(args.map)
    if mesh_path is None:
        raise SystemExit(f"no CVT mesh under {args.map}")
    mesh = load_cvt_mesh_model(mesh_path)
    chokepoints = detect_chokepoints(
        mesh,
        sea_level_m=args.sea_level_m,
        max_width_km=args.max_width_km,
        min_land_area_km2=args.min_land_area_km2,
        min_both_land_area_km2=args.min_both_land_area_km2,
        min_isthmus_piece_km2=args.min_isthmus_piece_km2,
    )
    args.out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "mesh": str(mesh_path),
        "sea_level_m": args.sea_level_m,
        "max_width_km": args.max_width_km,
        "min_land_area_km2": args.min_land_area_km2,
        "min_both_land_area_km2": args.min_both_land_area_km2,
        "min_isthmus_piece_km2": args.min_isthmus_piece_km2,
        "chokepoints": [
            {
                "kind": p.kind,
                "lon": round(p.lon, 4),
                "lat": round(p.lat, 4),
                "width_km": round(p.width_km, 1),
                "depth_m": None if p.depth_m is None else round(p.depth_m, 1),
                "area_a_km2": round(p.area_a_km2, 1),
                "area_b_km2": round(p.area_b_km2, 1),
            }
            for p in chokepoints
        ],
    }
    (args.out_dir / "chokepoints.json").write_text(
        json.dumps(payload, indent=2), encoding="utf-8"
    )
    if args.plot:
        _plot(
            mesh_path,
            args.terrain_png,
            chokepoints,
            args.out_dir / "chokepoints_map.png",
            sea_level_m=args.sea_level_m,
        )
    print(
        f"{sum(p.kind == 'strait' for p in chokepoints)} straits, "
        f"{sum(p.kind == 'isthmus' for p in chokepoints)} isthmuses -> {args.out_dir}"
    )


if __name__ == "__main__":
    main()
