#!/usr/bin/env python3
"""Rank land components and draw an equal-area inventory map.

Land is coloured directly by component class on a Mollweide projection; the
current plate-boundary network is drawn on top.  No terrain background and no
centroid markers are used.

Usage::

    uv run python scripts/geology/land_inventory.py \
        data/worlds/myworld/maps/planet_gaia \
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
from matplotlib.lines import Line2D
from matplotlib.patches import Patch

from dreamulator.map.export import find_mesh_file, load_cvt_mesh_model
from dreamulator.map.land_inventory import inventory_counts, inventory_land

_COLORS = {
    "continent": "#d84a3a",
    "subcontinent": "#f08a24",
    "large_island": "#e3c23c",
    "medium_island": "#3aa6a6",
    "small_island": "#a15ac4",
    "islet": "#9aa0a6",
}
_BOUNDARY_COLORS = {
    "convergent": "#d62728",
    "divergent": "#2ca02c",
    "transform": "#e0b400",
}


def _split_dateline(
    lon1: float,
    lat1: float,
    lon2: float,
    lat2: float,
) -> list[list[tuple[float, float]]]:
    """Split a short edge crossing ±180° into two Mollweide segments."""
    dlon = ((lon2 - lon1 + 180.0) % 360.0) - 180.0
    lon2u = lon1 + dlon
    if -180.0 <= lon2u <= 180.0:
        return [[(lon1, lat1), (lon2u, lat2)]]
    if lon2u > 180.0:
        frac = (180.0 - lon1) / max(lon2u - lon1, 1e-12)
        lat_seam = lat1 + frac * (lat2 - lat1)
        return [
            [(lon1, lat1), (180.0, lat_seam)],
            [(-180.0, lat_seam), (lon2u - 360.0, lat2)],
        ]
    frac = (-180.0 - lon1) / min(lon2u - lon1, -1e-12)
    lat_seam = lat1 + frac * (lat2 - lat1)
    return [
        [(lon1, lat1), (-180.0, lat_seam)],
        [(180.0, lat_seam), (lon2u + 360.0, lat2)],
    ]


def _plate_boundary_segments(mesh) -> dict[str, list[list[tuple[float, float]]]]:
    """Great-circle edge segments between cells of different plates, by type."""
    verts = np.asarray(mesh.vertices, dtype=np.float64)
    verts /= np.maximum(np.linalg.norm(verts, axis=1, keepdims=True), 1e-12)
    # CVT convention: y is north and z is longitude (see xyz_to_lonlat).
    lon = np.degrees(np.arctan2(verts[:, 2], verts[:, 0]))
    lat = np.degrees(np.arcsin(np.clip(verts[:, 1], -1.0, 1.0)))
    segments: dict[str, list[list[tuple[float, float]]]] = {
        kind: [] for kind in _BOUNDARY_COLORS
    }
    seen: set[tuple[int, int]] = set()
    for cid, cell in enumerate(mesh.cells):
        pid = cell.plate_id
        if not pid:
            continue
        ri = set(mesh.regions[cid])
        for nb in cell.neighbors:
            if nb <= cid or mesh.cells[nb].plate_id == pid:
                continue
            shared = ri & set(mesh.regions[nb])
            if len(shared) != 2:
                continue
            a, b = sorted(shared)
            key = (a, b)
            if key in seen:
                continue
            seen.add(key)
            kinds = (mesh.cells[cid].boundary_type, mesh.cells[nb].boundary_type)
            btype = next((kind for kind in kinds if kind in _BOUNDARY_COLORS), "transform")
            for segment in _split_dateline(lon[a], lat[a], lon[b], lat[b]):
                segments[btype].append(
                    [
                        (float(np.radians(p[0])), float(np.radians(p[1])))
                        for p in segment
                    ]
                )
    return segments


def _plot(mesh_path: Path, regions, out: Path) -> None:
    mesh = load_cvt_mesh_model(mesh_path)
    n = mesh.num_cells
    lon = np.array([c.lon for c in mesh.cells], dtype=np.float64)
    lat = np.array([c.lat for c in mesh.cells], dtype=np.float64)
    kind = np.full(n, "", dtype=object)
    for region in regions:
        for cid in region.cell_ids:
            kind[cid] = region.kind
    land_cells = np.flatnonzero(kind != "")
    colors = [_COLORS[str(kind[cid])] for cid in land_cells]

    fig = plt.figure(figsize=(18, 9))
    ax = fig.add_subplot(111, projection="mollweide")
    ax.set_facecolor("#edf5fa")
    ax.grid(color="0.75", linewidth=0.5, alpha=0.7)
    ax.scatter(
        np.radians(lon[land_cells]),
        np.radians(lat[land_cells]),
        c=colors,
        s=1.4,
        linewidths=0,
        rasterized=True,
        zorder=2,
    )
    segments = _plate_boundary_segments(mesh)
    for btype, geometry in segments.items():
        if not geometry:
            continue
        # LineCollection's Mollweide path transform misplaces the short edge
        # chords.  Scatter the edge vertices with the same offset transform as
        # the land cells; at 200k resolution the dense vertices read as a thin
        # boundary line and stay in the correct projection position.
        points = np.asarray([p for segment in geometry for p in segment])
        ax.scatter(
            points[:, 0],
            points[:, 1],
            s=0.55,
            marker=".",
            color=_BOUNDARY_COLORS[btype],
            linewidths=0,
            alpha=0.9,
            rasterized=True,
            zorder=4,
        )
    ax.set_xticks(np.radians([-150, -120, -90, -60, -30, 0, 30, 60, 90, 120, 150]))
    ax.set_xticklabels(
        ["150W", "120W", "90W", "60W", "30W", "0", "30E", "60E", "90E", "120E", "150E"],
        fontsize=7,
    )
    ax.tick_params(axis="y", labelsize=7)
    handles = [
        Patch(facecolor=color, label=label.replace("_", " "))
        for label, color in _COLORS.items()
    ]
    for btype, color in _BOUNDARY_COLORS.items():
        handles.append(Line2D([], [], color=color, linewidth=0.9, label=f"{btype} boundary"))
    ax.legend(handles=handles, loc="lower left", fontsize=7, framealpha=0.9)
    ax.set_title("Land inventory (Mollweide equal-area) with coloured plate boundaries")
    fig.tight_layout()
    fig.savefig(out, dpi=180)
    plt.close(fig)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("map", type=Path)
    ap.add_argument("--out-dir", type=Path, default=Path("exports/land-inventory"))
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
        _plot(mesh_path, regions, args.out_dir / "land_inventory_map.png")
    counts = payload["counts"]
    print(
        f"continents={counts['continent']} subcontinents={counts['subcontinent']} "
        f"large={counts['large_island']} medium={counts['medium_island']} "
        f"small={counts['small_island']} -> {args.out_dir}"
    )


if __name__ == "__main__":
    main()
